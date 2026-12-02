import Fastify, { type FastifyInstance } from 'fastify'
import type { Config } from './config.js'

export function buildServer(config: Pick<Config, 'LOG_LEVEL'>): FastifyInstance {
  const app = Fastify({
    logger: { level: config.LOG_LEVEL },
    // Behind Caddy: trust X-Forwarded-* from the reverse proxy.
    trustProxy: true,
  })

  // Docker HEALTHCHECK hits this every 30s; keep it out of info logs.
  app.get('/health', { logLevel: 'warn' }, async () => ({ ok: true }))

  return app
}
