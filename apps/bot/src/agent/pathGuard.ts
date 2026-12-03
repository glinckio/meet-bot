import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

/**
 * Paths the agent must never read, even inside the project repo.
 * Matched against each path segment (case-insensitive, forward slashes).
 */
const SENSITIVE_SEGMENT = [
  // Environment files: .env, .env.local, .env.production, prod.env, .envrc (direnv)
  /^\.env(\..*)?$/,
  /\.env$/,
  /^\.envrc$/,
  // Private keys, keystores and certificates
  /\.pem$/,
  /\.key$/,
  /\.p12$/,
  /\.pfx$/,
  /\.p8$/,
  /\.ppk$/,
  /\.jks$/,
  /\.keystore$/,
  /\.crt$/,
  /\.cer$/,
  /\.der$/,
  /^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/,
  // Credential and secret files
  // credentials.json, AWS "credentials", secrets/ dir, secrets.yaml… (not credentials.ts code)
  /^credentials?(\.(json|ya?ml|toml|ini|xml|txt|csv|cfg|conf|env))?$/,
  /^secrets?(\.(json|ya?ml|toml|ini|xml|txt|csv|cfg|conf|env))?$/,
  /^service[-_]?account.*\.json$/, // GCP service-account keys
  /^\.htpasswd$/,
  /^\.vault-token$/,
  // Package-manager and VCS credentials
  /^\.npmrc$/,
  /^\.yarnrc(\.yml)?$/,
  /^\.pypirc$/,
  /^\.netrc$/,
  /^_netrc$/,
  /^\.git-credentials$/,
  /^\.gitconfig$/,
  // Cloud / cluster / container credential directories and files
  /^\.ssh$/,
  /^\.aws$/,
  /^\.azure$/,
  /^\.gcloud$/,
  /^gcloud$/,
  /^\.kube$/,
  /^kubeconfig$/,
  /^\.docker$/,
  /^\.gnupg$/,
  // Terraform state and variables (both routinely hold secrets)
  /\.tfstate(\..*)?$/,
  /\.tfvars(\.json)?$/,
  /^\.terraformrc$/,
  /^terraform\.rc$/,
  /^\.terraform$/,
  // Not secret, but never useful and huge / internal
  /^node_modules$/,
  /^\.git$/,
]

const segments = (p: string): string[] =>
  p.replaceAll('\\', '/').toLowerCase().split('/').filter(Boolean)

export function isSensitivePath(p: string): boolean {
  return segments(p).some((seg) => SENSITIVE_SEGMENT.some((re) => re.test(seg)))
}

const isInside = (child: string, parent: string): boolean => {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** True when `p` (absolute or relative to `root`) resolves outside `root`, lexically. */
export function isOutsideRoot(p: string, root: string): boolean {
  return !isInside(resolve(root, p), resolve(root))
}

/**
 * Canonical filesystem path: symlinks/junctions resolved with realpath. For a path that does
 * not exist (yet), the deepest existing ancestor is resolved and the rest appended, so a
 * missing file under a symlinked directory still maps to where it would really live.
 */
export function canonicalPath(p: string): string {
  const abs = resolve(p)
  const rest: string[] = []
  let cur = abs
  for (;;) {
    try {
      const real = realpathSync.native(cur)
      return rest.length ? join(real, ...rest.reverse()) : real
    } catch {
      // A dangling symlink is not "missing": its target is unknown, treat it as unsafe below.
      if (isDanglingLink(cur)) throw new GuardError(`link sem destino: ${cur}`)
      const parent = dirname(cur)
      if (parent === cur) return abs // reached the filesystem root
      rest.push(basename(cur))
      cur = parent
    }
  }
}

function isDanglingLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink()
  } catch {
    return false
  }
}

class GuardError extends Error {}

const rootCache = new Map<string, string>()
const canonicalRoot = (root: string): string => {
  const key = resolve(root)
  let real = rootCache.get(key)
  if (!real) {
    real = canonicalPath(key)
    rootCache.set(key, real)
  }
  return real
}

export type GuardDecision = { allow: true } | { allow: false; reason: string }

const deny = (reason: string): GuardDecision => ({ allow: false, reason })

/**
 * Full check of one path the agent wants to touch: lexically inside the root, not sensitive,
 * and the same after resolving symlinks (so a link inside the repo cannot reach `/etc` or a
 * `.env`). Path authorization never relies on string prefixes.
 */
export function checkPath(p: string, root: string): GuardDecision {
  if (p.includes('\0')) return deny(`Acesso negado: caminho inválido.`)
  if (isOutsideRoot(p, root)) {
    return deny(`Acesso negado: ${p} está fora do repositório do projeto.`)
  }
  const lexical = relative(resolve(root), resolve(root, p))
  if (isSensitivePath(lexical)) {
    return deny(`Acesso negado: ${p} é um caminho sensível (segredos/dependências/.git).`)
  }
  let real: string
  let realRoot: string
  try {
    realRoot = canonicalRoot(root)
    real = canonicalPath(resolve(root, p))
  } catch {
    return deny(`Acesso negado: ${p} é um link sem destino.`)
  }
  if (!isInside(real, realRoot)) {
    return deny(`Acesso negado: ${p} aponta para fora do repositório do projeto.`)
  }
  if (isSensitivePath(relative(realRoot, real))) {
    return deny(`Acesso negado: ${p} aponta para um caminho sensível.`)
  }
  return { allow: true }
}

/**
 * Glob patterns can only be checked syntactically: deny those that target sensitive names
 * or climb out of the root. Wildcards like `**\/*.ts` are fine.
 */
export function isDangerousPattern(pattern: string): boolean {
  const norm = pattern.replaceAll('\\', '/')
  if (norm.split('/').includes('..') || isAbsolute(norm) || /^[a-z]:/i.test(norm)) return true
  // Strip wildcard-only segments, then check what is left literally.
  const literal = segments(norm).filter((s) => !/^[*?{}[\]]+$/.test(s))
  return literal.some((seg) => {
    const bare = seg.replace(/[*?]/g, '')
    return SENSITIVE_SEGMENT.some((re) => re.test(seg) || (bare.length > 0 && re.test(bare)))
  })
}

/** Leading segments of a glob before the first wildcard ("src/a/**\/*.ts" → "src/a"). */
export function literalBase(pattern: string): string {
  const out: string[] = []
  for (const seg of pattern.replaceAll('\\', '/').split('/')) {
    if (/[*?{}[\]]/.test(seg)) break
    out.push(seg)
  }
  return out.join('/')
}

/** Checks a Read/Grep/Glob call before it runs. */
export function checkToolCall(toolName: string, input: unknown, root: string): GuardDecision {
  const i = (input ?? {}) as Record<string, unknown>
  const str = (k: string) => (typeof i[k] === 'string' ? (i[k] as string) : undefined)

  const paths: string[] = []
  const patterns: string[] = []
  switch (toolName) {
    case 'Read': {
      const fp = str('file_path')
      if (!fp) return deny('Read sem file_path')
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
    const d = checkPath(p, root)
    if (!d.allow) return d
  }
  for (const g of patterns) {
    if (isDangerousPattern(g)) {
      return deny(`Acesso negado: o padrão ${g} mira caminhos sensíveis ou fora do repositório.`)
    }
    // The fixed part of a pattern is a real directory: it must not be a link to elsewhere.
    const base = literalBase(g)
    if (base) {
      const dir = paths[0] ? join(resolve(root, paths[0]), base) : base
      const d = checkPath(dir, root)
      if (!d.allow) {
        return deny(`Acesso negado: o padrão ${g} passa por um caminho não permitido.`)
      }
    }
  }
  return { allow: true }
}

/**
 * Removes lines / entries that mention a sensitive path from a tool output
 * (e.g. Grep across the repo hitting a `.env`). With `root`, entries naming an existing path
 * that resolves (through a symlink) outside the root or to a sensitive file are removed too.
 * Returns null when nothing changed.
 */
export function redactSensitive(
  output: unknown,
  root?: string,
): { value: unknown; removed: number } | null {
  let removed = 0
  const lineMentionsSensitive = (line: string) => {
    // Grep lines look like "path:line:content" or just "path"; check the path-ish prefix.
    const candidate = (line.split(/:\d+[:-]|:(?![\\/])/, 1)[0] ?? line).trim()
    if (isSensitivePath(withinRoot(candidate, root))) return true
    return root !== undefined && candidate !== '' && resolvesOutside(candidate, root)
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

/** Absolute paths inside `root` are checked from the root down (its own parents don't count). */
function withinRoot(candidate: string, root: string | undefined): string {
  if (root === undefined || !isAbsolute(candidate)) return candidate
  const abs = resolve(candidate)
  return isInside(abs, resolve(root)) ? relative(resolve(root), abs) : candidate
}

/** An existing path whose real location is outside `root` or sensitive. Missing paths: false. */
function resolvesOutside(candidate: string, root: string): boolean {
  if (candidate.length > 4096 || candidate.includes('\0')) return false
  const abs = resolve(root, candidate)
  try {
    lstatSync(abs)
  } catch {
    return false // not a path (or gone): nothing to leak
  }
  return !checkPath(abs, root).allow
}
