import { afterAll, describe, expect, it } from 'vitest'
import { buildServer } from '../src/server.js'

describe('GET /health', () => {
  const app = buildServer({ LOG_LEVEL: 'silent' })
  afterAll(() => app.close())

  it('returns 200 { ok: true }', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true })
  })

  it('returns 404 for unknown routes', async () => {
    const res = await app.inject({ method: 'GET', url: '/nope' })
    expect(res.statusCode).toBe(404)
  })
})
