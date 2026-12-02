import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { MeetingService } from '../live/service.js'
import { statusEventSchema, transcriptEventSchema } from '../recall/events.js'
import { SignatureError, verifyRecallSignature } from '../recall/verify.js'

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string
  }
}

/**
 * Webhooks from Recall.ai. Every request is signature-verified against the raw body before
 * anything is parsed or acted on; failures get 401 and are dropped.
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

  const verified = (req: FastifyRequest): unknown => {
    verifyRecallSignature({
      secret: opts.secret,
      headers: req.headers,
      rawBody: req.rawBody ?? '',
    })
    return JSON.parse(req.rawBody ?? 'null')
  }

  const guard = (handler: (body: unknown, req: FastifyRequest) => void) => {
    return async (req: FastifyRequest, reply: import('fastify').FastifyReply) => {
      let body: unknown
      try {
        body = verified(req)
      } catch (err) {
        const reason = err instanceof SignatureError ? err.message : 'invalid body'
        req.log.warn({ reason }, 'rejected Recall webhook')
        return reply.code(401).send({ error: 'unauthorized' })
      }
      handler(body, req)
      return reply.code(200).send({ ok: true })
    }
  }

  // Real-time endpoint (configured per bot): transcript.data
  app.post(
    '/recall/realtime',
    { logLevel: 'warn' },
    guard((body, req) => {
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
    guard((body, req) => {
      const parsed = statusEventSchema.safeParse(body)
      if (!parsed.success) {
        req.log.debug({ event: (body as { event?: unknown })?.event }, 'ignored webhook event')
        return
      }
      opts.service.onStatus(parsed.data)
    }),
  )
}
