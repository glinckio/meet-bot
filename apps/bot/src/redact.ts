/**
 * Masks credential-looking substrings in text that may reach logs or the events table
 * (provider error bodies, exception messages). Best effort and conservative: it targets known
 * key formats and "key: value" pairs, not ordinary words.
 */

const PATTERNS: [RegExp, string][] = [
  // Anthropic, ElevenLabs, generic "sk-" style keys
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, 'sk-ant-[REDACTED]'],
  [/\bsk_[A-Za-z0-9]{16,}/g, 'sk_[REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-[REDACTED]'],
  // Webhook signing secrets
  [/\bwhsec_[A-Za-z0-9+/=]{8,}/g, 'whsec_[REDACTED]'],
  // Authorization header values
  [/\b(Bearer|Token|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]'],
  // key=value / "key": "value" for secret-ish names
  [
    /(["']?\b(?:api[_-]?key|xi-api-key|authorization|token|secret|password|passwd|access[_-]?key)["']?\s*[:=]\s*["']?)[^"'\s,;}]{4,}/gi,
    '$1[REDACTED]',
  ],
  // Credentials embedded in URLs
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[REDACTED]@'],
]

export function redactSecrets(text: string): string {
  let out = text
  for (const [re, by] of PATTERNS) out = out.replace(re, by)
  return out
}

/** Error → short, redacted message safe for logs and the events table. */
export function safeErrorMessage(err: unknown, max = 300): string {
  const raw = err instanceof Error ? err.message : String(err)
  return redactSecrets(raw).slice(0, max)
}
