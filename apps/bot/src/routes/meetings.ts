import { createHash, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { type MeetingService, ServiceError } from '../live/service.js'
import { metrics } from '../metrics.js'
import { RecallError } from '../recall/client.js'

/** Teams meeting links only (v1). */
const TEAMS_HOSTS = /^(teams\.microsoft\.com|teams\.live\.com|[\w-]+\.teams\.microsoft\.com)$/i

export const startSchema = z.object({
  meetingUrl: z.string().refine((u) => {
    // Zod 4 runs refinements even after a failed format check, so parse defensively here.
    if (!URL.canParse(u)) return false
    const url = new URL(u)
    return url.protocol === 'https:' && TEAMS_HOSTS.test(url.hostname)
  }, 'must be an https Microsoft Teams meeting link'),
  project: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i, 'invalid project name')
    .optional(),
})

const digest = (s: string) => createHash('sha256').update(s).digest()

/** Constant-time Bearer check. No token configured → the API is disabled. */
export function checkBearer(header: string | undefined, token: string | undefined): boolean {
  if (!token) return false
  const given = /^Bearer\s+(.+)$/i.exec(header ?? '')?.[1]?.trim()
  if (!given) return false
  return timingSafeEqual(digest(given), digest(token))
}

/** Control API: POST/GET/DELETE /meetings, Bearer ADMIN_TOKEN. */
export async function meetingRoutes(
  app: FastifyInstance,
  opts: { service: MeetingService; adminToken: string | undefined; defaultProject: string },
): Promise<void> {
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    if (!opts.adminToken)
      return reply.code(503).send({ error: 'control API disabled (ADMIN_TOKEN not set)' })
    if (!checkBearer(req.headers.authorization, opts.adminToken)) {
      return reply.code(401).send({ error: 'unauthorized' })
    }
  })

  const fail = (reply: FastifyReply, err: unknown) => {
    if (err instanceof ServiceError) return reply.code(err.statusCode).send({ error: err.message })
    if (err instanceof RecallError) {
      metrics.inc('errors_total', { stage: 'recall' })
      reply.log.error({ status: err.status, error: err.message }, 'Recall API error')
      return reply.code(502).send({ error: err.message })
    }
    throw err
  }

  app.post('/meetings', async (req, reply) => {
    const parsed = startSchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: z.prettifyError(parsed.error) })
    try {
      const meeting = await opts.service.start({
        meetingUrl: parsed.data.meetingUrl,
        project: parsed.data.project ?? opts.defaultProject,
      })
      return reply.code(201).send(meeting)
    } catch (err) {
      return fail(reply, err)
    }
  })

  app.get<{ Params: { id: string } }>('/meetings/:id', async (req, reply) => {
    try {
      return await opts.service.status(req.params.id)
    } catch (err) {
      return fail(reply, err)
    }
  })

  // Operational counters and timings (see metrics.ts). Admin-only like the rest of this API.
  app.get('/metrics', async () => metrics.snapshot())

  app.delete<{ Params: { id: string } }>('/meetings/:id', async (req, reply) => {
    try {
      await opts.service.stop(req.params.id)
      return reply.code(202).send({ ok: true })
    } catch (err) {
      return fail(reply, err)
    }
  })
}
