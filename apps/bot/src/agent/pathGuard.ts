import { isAbsolute, relative, resolve } from 'node:path'

/**
 * Paths the agent must never read, even inside the project repo.
 * Matched against each path segment (case-insensitive, forward slashes).
 */
const SENSITIVE_SEGMENT = [
  /^\.env(\..*)?$/, // .env, .env.local, .env.production…
  /\.pem$/,
  /\.key$/,
  /\.p12$/,
  /\.pfx$/,
  /^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/,
  /\.tfstate(\..*)?$/,
  /^secrets?$/, // secrets/ or secret/ directory
  /^node_modules$/,
  /^\.git$/,
]

const segments = (p: string): string[] =>
  p.replaceAll('\\', '/').toLowerCase().split('/').filter(Boolean)

export function isSensitivePath(p: string): boolean {
  return segments(p).some((seg) => SENSITIVE_SEGMENT.some((re) => re.test(seg)))
}

/** True when `p` (absolute or relative to `root`) resolves outside `root`. */
export function isOutsideRoot(p: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(root, p))
  return rel.startsWith('..') || isAbsolute(rel)
}

/**
 * Glob patterns can only be checked syntactically: deny those that target sensitive names
 * or climb out of the root. Wildcards like `**\/*.ts` are fine.
 */
export function isDangerousPattern(pattern: string): boolean {
  const norm = pattern.replaceAll('\\', '/')
  if (norm.split('/').includes('..') || isAbsolute(norm)) return true
  // Strip wildcard-only segments, then check what is left literally.
  const literal = segments(norm).filter((s) => !/^[*?{}[\]]+$/.test(s))
  return literal.some((seg) => {
    const bare = seg.replace(/[*?]/g, '')
    return SENSITIVE_SEGMENT.some((re) => re.test(seg) || (bare.length > 0 && re.test(bare)))
  })
}

export type GuardDecision = { allow: true } | { allow: false; reason: string }

/** Checks a Read/Grep/Glob call before it runs. */
export function checkToolCall(toolName: string, input: unknown, root: string): GuardDecision {
  const i = (input ?? {}) as Record<string, unknown>
  const str = (k: string) => (typeof i[k] === 'string' ? (i[k] as string) : undefined)

  const paths: string[] = []
  const patterns: string[] = []
  switch (toolName) {
    case 'Read': {
      const fp = str('file_path')
      if (!fp) return { allow: false, reason: 'Read sem file_path' }
      paths.push(fp)
      break
    }
    case 'Grep': {
      const p = str('path')
      if (p) paths.push(p)
      const g = str('glob')
      if (g) patterns.push(g)
      break
    }
    case 'Glob': {
      const p = str('path')
      if (p) paths.push(p)
      const g = str('pattern')
      if (g) patterns.push(g)
      break
    }
    default:
      return { allow: true }
  }

  for (const p of paths) {
    if (isOutsideRoot(p, root)) {
      return { allow: false, reason: `Acesso negado: ${p} está fora do repositório do projeto.` }
    }
    const rel = relative(resolve(root), resolve(root, p))
    if (isSensitivePath(rel)) {
      return {
        allow: false,
        reason: `Acesso negado: ${p} é um caminho sensível (segredos/dependências/.git).`,
      }
    }
  }
  for (const g of patterns) {
    if (isDangerousPattern(g)) {
      return {
        allow: false,
        reason: `Acesso negado: o padrão ${g} mira caminhos sensíveis ou fora do repositório.`,
      }
    }
  }
  return { allow: true }
}

/**
 * Removes lines / entries that mention a sensitive path from a tool output
 * (e.g. Grep across the repo hitting a `.env`). Returns null when nothing changed.
 */
export function redactSensitive(output: unknown): { value: unknown; removed: number } | null {
  let removed = 0
  const lineMentionsSensitive = (line: string) => {
    // Grep lines look like "path:line:content" or just "path"; check the path-ish prefix.
    const candidate = line.split(/:\d+[:-]|:/, 1)[0] ?? line
    return isSensitivePath(candidate.trim())
  }
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const lines = v.split('\n')
      const kept = lines.filter((l) => !lineMentionsSensitive(l))
      removed += lines.length - kept.length
      return kept.join('\n')
    }
    if (Array.isArray(v)) {
      const out: unknown[] = []
      for (const item of v) {
        if (typeof item === 'string' && lineMentionsSensitive(item)) {
          removed++
          continue
        }
        out.push(walk(item))
      }
      return out
    }
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, walk(val)]))
    }
    return v
  }
  const value = walk(output)
  return removed > 0 ? { value, removed } : null
}
