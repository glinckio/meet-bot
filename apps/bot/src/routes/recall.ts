import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { MeetingService } from '../live/service.js'
import { metrics } from '../metrics.js'
import { statusEventSchema, transcriptEventSchema } from '../recall/events.js'
import { SignatureError, verifyRecallSignature } from '../recall/verify.js'
import { safeErrorMessage } from '../redact.js'

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string
  }
}

const headerValue = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)

/** Delivery id of a verified request (Standard Webhooks / Svix): same on every retry. */
export const deliveryId = (req: FastifyRequest): string | undefined =>
  headerValue(req.headers['webhook-id']) ?? headerValue(req.headers['svix-id'])

/**
 * Webhooks from Recall.ai. Every request is signature-verified against the raw body before
 * anything is parsed or acted on; failures get 401 and are dropped. Each delivery id is
 * processed once: retries and replays of an already-processed delivery get 200 and are
 * ignored (ids are kept in SQLite, so this survives restarts).
 */
export async function recallRoutes(
  app: FastifyInstance,
  opts: { service: MeetingService; secret: string | undefined },
): Promise<void> {
  // Keep the exact bytes for the HMAC (scoped to this plugin only).
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    ;(req as FastifyRequest).rawBody = body as string
    done(null, undefined)
  })

  const guard = (endpoint: string, handler: (body: unknown, req: FastifyRequest) => void) => {
    return async (req: FastifyRequest, reply: FastifyReply) => {
      let body: unknown
      try {
        verifyRecallSignature({
          secret: opts.secret,
          headers: req.headers,
          rawBody: req.rawBody ?? '',
        })
      } catch (err) {
        const reason = err instanceof SignatureError ? err.message : 'invalid signature'
        metrics.inc('webhook_rejected_total', { endpoint, reason })
        req.log.warn({ reason }, 'rejected Recall webhook')
        return reply.code(401).send({ error: 'unauthorized' })
      }
      try {
        body = JSON.parse(req.rawBody ?? 'null')
      } catch {
        // Signed but unparseable: retrying will not fix it.
        metrics.inc('webhook_rejected_total', { endpoint, reason: 'invalid body' })
        req.log.warn({ reason: 'invalid body' }, 'rejected Recall webhook')
        return reply.code(400).send({ error: 'invalid body' })
      }

      const id = deliveryId(req) as string // verified above: present
      if (!opts.service.claimWebhook(id)) {
        metrics.inc('webhook_duplicate_total', { endpoint })
        req.log.info({ webhookId: id }, 'duplicate Recall webhook ignored')
        return reply.code(200).send({ ok: true, duplicate: true })
      }

      const started = performance.now()
      try {
        handler(body, req)
      } catch (err) {
        // Let Recall retry: forget the id so the retry is processed.
        opts.service.releaseWebhook(id)
        metrics.inc('webhook_failed_total', { endpoint })
        metrics.inc('errors_total', { stage: 'webhook' })
        req.log.error(
          { webhookId: id, error: safeErrorMessage(err) },
          'Recall webhook processing failed',
        )
        return reply.code(500).send({ error: 'processing failed' })
      }
      metrics.inc('webhook_processed_total', { endpoint })
      metrics.observe('webhook_processing_ms', performance.now() - started, { endpoint })
      return reply.code(200).send({ ok: true })
    }
  }

  // Real-time endpoint (configured per bot): transcript.data
  app.post(
    '/recall/realtime',
    { logLevel: 'warn' },
    guard('realtime', (body, req) => {
      const parsed = transcriptEventSchema.safeParse(body)
      if (!parsed.success) {
        req.log.debug({ event: (body as { event?: unknown })?.event }, 'ignored realtime event')
        return
      }
      opts.service.onTranscript(parsed.data)
    }),
  )

  // Status webhooks (configured once in the Recall dashboard): bot.*
  app.post(
    '/recall/webhook',
    guard('status', (body, req) => {
      const parsed = statusEventSchema.safeParse(body)
      if (!parsed.success) {
        req.log.debug({ event: (body as { event?: unknown })?.event }, 'ignored webhook event')
        return
      }
      opts.service.onStatus(parsed.data)
    }),
  )
}
