import Fastify, { type FastifyInstance } from 'fastify'
import type { Config } from './config.js'
import type { MeetingService } from './live/service.js'
import { meetingRoutes } from './routes/meetings.js'
import { recallRoutes } from './routes/recall.js'

export interface ServerDeps {
  service: MeetingService
}

export function buildServer(
  config: Pick<Config, 'LOG_LEVEL'> &
    Partial<Pick<Config, 'ADMIN_TOKEN' | 'RECALL_WEBHOOK_SECRET' | 'DEFAULT_PROJECT'>>,
  deps?: ServerDeps,
): FastifyInstance {
  const app = Fastify({
    logger: {
      level: config.LOG_LEVEL,
      // Never log credentials that may arrive in headers.
      redact: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-api-key"]',
        'req.headers["xi-api-key"]',
        'req.headers["webhook-signature"]',
        'req.headers["svix-signature"]',
      ],
    },
    // Behind Caddy: trust X-Forwarded-* from the reverse proxy.
    trustProxy: true,
  })

  // Docker HEALTHCHECK hits this every 30s; keep it out of info logs.
  app.get('/health', { logLevel: 'warn' }, async () => ({ ok: true }))

  if (deps) {
    app.register(recallRoutes, { service: deps.service, secret: config.RECALL_WEBHOOK_SECRET })
    app.register(meetingRoutes, {
      service: deps.service,
      adminToken: config.ADMIN_TOKEN,
      defaultProject: config.DEFAULT_PROJECT ?? 'demo-shop',
    })
  }

  return app
}
