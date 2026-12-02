import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Verifies a request signed by Recall.ai (Standard Webhooks / Svix scheme):
 * HMAC-SHA256 over "<id>.<timestamp>.<raw body>" with the base64 key after "whsec_",
 * header "v1,<base64 sig>" (space-separated list). Also rejects stale timestamps (replay).
 */
export type Headers = Record<string, string | string[] | undefined>

export class SignatureError extends Error {
  override name = 'SignatureError'
}

const header = (h: Headers, name: string): string | undefined => {
  const v = h[name]
  return Array.isArray(v) ? v[0] : v
}

export function verifyRecallSignature(args: {
  secret: string | undefined
  headers: Headers
  rawBody: string
  /** Max clock skew, seconds. */
  toleranceSeconds?: number
  now?: number
}): void {
  const { secret, headers, rawBody } = args
  if (!secret?.startsWith('whsec_')) throw new SignatureError('verification secret not configured')

  const id = header(headers, 'webhook-id') ?? header(headers, 'svix-id')
  const ts = header(headers, 'webhook-timestamp') ?? header(headers, 'svix-timestamp')
  const sig = header(headers, 'webhook-signature') ?? header(headers, 'svix-signature')
  if (!id || !ts || !sig) throw new SignatureError('missing signature headers')

  const seconds = Number(ts)
  const now = (args.now ?? Date.now()) / 1000
  if (!Number.isFinite(seconds) || Math.abs(now - seconds) > (args.toleranceSeconds ?? 300)) {
    throw new SignatureError('timestamp outside tolerance')
  }

  const key = Buffer.from(secret.slice('whsec_'.length), 'base64')
  const expected = createHmac('sha256', key).update(`${id}.${ts}.${rawBody}`).digest()

  for (const part of sig.split(' ')) {
    const [version, value] = part.split(',')
    if (version !== 'v1' || !value) continue
    const given = Buffer.from(value, 'base64')
    if (given.length === expected.length && timingSafeEqual(given, expected)) return
  }
  throw new SignatureError('no matching signature')
}

/** Builds a valid signature header (tests and local tooling). */
export function signRecallPayload(secret: string, id: string, timestamp: number, rawBody: string) {
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64')
  const sig = createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest('base64')
  return {
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': `v1,${sig}`,
  }
}
