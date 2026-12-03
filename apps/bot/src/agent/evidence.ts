import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { checkPath } from './pathGuard.js'

/**
 * The agent lists its own `sources`. A model saying it consulted something is not proof that
 * it exists, so every entry is checked here before it is shown, stored or trusted:
 * - rule IDs must exist in the knowledge base;
 * - file references must be inside the project repo, pass the same guard as the Read tool
 *   (no secrets, no symlink escapes), exist as files, and have line numbers within the file.
 * Anything else is reported as unverified, never presented as evidence.
 */

export type EvidenceKind = 'rule' | 'file'

export interface VerifiedSource {
  /** The reference as written by the agent (kept so the answer format does not change). */
  ref: string
  kind: EvidenceKind
  /** Normalized: rule ID, or repo-relative path (forward slashes). */
  target: string
  lines?: { start: number; end: number }
  /** File was actually opened with Read by the agent in this run. Rules: always true. */
  consulted: boolean
}

export type RejectReason =
  | 'malformed'
  | 'unknown-rule'
  | 'not-found'
  | 'not-a-file'
  | 'unauthorized'
  | 'bad-lines'

export interface RejectedSource {
  ref: string
  reason: RejectReason
}

export interface EvidenceReport {
  verified: VerifiedSource[]
  rejected: RejectedSource[]
}

export interface EvidenceContext {
  /** Project repo the agent ran in. */
  root: string
  /** Known rule IDs (upper case). */
  ruleIds: ReadonlySet<string> | { has(id: string): boolean }
  /** Paths given to the Read tool during the run (as the agent wrote them). */
  readPaths?: readonly string[]
}

const RULE_PREFIX = /^([A-Z][A-Z0-9]{1,9}-\d{1,6})(?![\w./-])/
/** "path", "path:12", "path:12-30", "path#L12-L30", "path (linha 12)" is not accepted. */
const FILE_REF = /^(?<path>[^:#\s][^:#]*?)(?:(?::|#L)(?<start>\d+)(?:-L?(?<end>\d+))?)?$/
const MAX_REF = 300
const MAX_SOURCES = 30

export function validateSources(sources: readonly string[], ctx: EvidenceContext): EvidenceReport {
  const verified: VerifiedSource[] = []
  const rejected: RejectedSource[] = []
  const seen = new Set<string>()
  const read = new Set(
    (ctx.readPaths ?? []).map((p) =>
      normalizeRel(relative(resolve(ctx.root), resolve(ctx.root, p))),
    ),
  )

  for (const raw of sources.slice(0, MAX_SOURCES)) {
    const ref = typeof raw === 'string' ? raw.trim().replace(/^`|`$/g, '') : ''
    if (!ref || ref.length > MAX_REF || seen.has(ref)) {
      if (ref && !seen.has(ref)) rejected.push({ ref: ref.slice(0, MAX_REF), reason: 'malformed' })
      continue
    }
    seen.add(ref)
    const r = checkOne(ref, ctx, read)
    if ('reason' in r) rejected.push(r)
    else verified.push(r)
  }
  for (const raw of sources.slice(MAX_SOURCES)) {
    rejected.push({ ref: String(raw).slice(0, MAX_REF), reason: 'malformed' })
  }
  return { verified, rejected }
}

function checkOne(
  ref: string,
  ctx: EvidenceContext,
  read: ReadonlySet<string>,
): VerifiedSource | RejectedSource {
  // "EST-002" or "EST-002 (estorno no Pix)": a rule reference, checked against the KB.
  const ruleId = RULE_PREFIX.exec(ref.toUpperCase())?.[1]
  if (ruleId) {
    return ctx.ruleIds.has(ruleId)
      ? { ref, kind: 'rule', target: ruleId, consulted: true }
      : { ref, reason: 'unknown-rule' }
  }

  const m = FILE_REF.exec(ref)
  const path = m?.groups?.path?.trim()
  if (!m || !path || /[\0\r\n]/.test(path)) return { ref, reason: 'malformed' }

  // Same rules as the Read tool: inside the repo, not sensitive, symlinks resolved.
  const guard = checkPath(path, ctx.root)
  if (!guard.allow) return { ref, reason: 'unauthorized' }

  const abs = resolve(ctx.root, path)
  let size: number
  try {
    const st = statSync(abs)
    if (!st.isFile()) return { ref, reason: 'not-a-file' }
    size = st.size
  } catch {
    return { ref, reason: 'not-found' }
  }

  const target = normalizeRel(relative(resolve(ctx.root), abs))
  const out: VerifiedSource = { ref, kind: 'file', target, consulted: read.has(target) }
  const { start, end } = m.groups ?? {}
  if (start !== undefined) {
    const s = Number(start)
    const e = end === undefined ? s : Number(end)
    if (!Number.isSafeInteger(s) || !Number.isSafeInteger(e) || s < 1 || e < s) {
      return { ref, reason: 'bad-lines' }
    }
    // Source files are small; huge files are not line-checked beyond existence.
    const total = size <= 5_000_000 ? countLines(abs) : Number.POSITIVE_INFINITY
    if (e > total) return { ref, reason: 'bad-lines' }
    out.lines = { start: s, end: e }
  }
  return out
}

function countLines(file: string): number {
  const text = readFileSync(file, 'utf8')
  if (!text) return 0
  const n = text.split('\n').length
  return text.endsWith('\n') ? n - 1 : n
}

const normalizeRel = (p: string) => (isAbsolute(p) ? p : p.replaceAll('\\', '/'))

/**
 * Marks references the validator rejected wherever the agent repeated them in its chat
 * markdown, so a fabricated "arquivo:linha" is never shown as if it were checked.
 */
export function annotateUnverified(markdown: string, rejected: readonly RejectedSource[]): string {
  let out = markdown
  for (const { ref } of rejected) {
    if (!ref || !out.includes(ref)) continue
    out = out.split(ref).join(`${ref} (referência não verificada)`)
  }
  return out
}
