import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import MiniSearch from 'minisearch'
import { parse as parseYaml } from 'yaml'
import { z } from 'zod'

export const ruleFrontmatterSchema = z.object({
  id: z.string().regex(/^[A-Z]{2,5}-\d{3}$/, 'id must look like ABC-001'),
  domain: z.string().min(1),
  title: z.string().min(1),
  tags: z.array(z.string()).default([]),
  updated_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'updated_at must be YYYY-MM-DD'),
})

export type Rule = z.infer<typeof ruleFrontmatterSchema> & {
  /** Markdown body, without frontmatter. */
  body: string
  /** Path relative to the knowledge dir, with forward slashes. */
  path: string
}

export const glossaryEntrySchema = z.object({
  term: z.string().min(1),
  aliases: z.array(z.string()).default([]),
  definition: z.string().min(1),
  related: z.array(z.string()).default([]),
})

export type GlossaryEntry = z.infer<typeof glossaryEntrySchema>

export type SearchHit = Pick<Rule, 'id' | 'domain' | 'title' | 'tags'> & {
  score: number
  snippet: string
}

export class KnowledgeError extends Error {
  override name = 'KnowledgeError'
}

/** Lowercase and strip accents, so "estorno"/"Estórno" and "cartão"/"cartao" match. */
export function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/

/** Returns null when the file has no frontmatter (e.g. a README), throws when it is invalid. */
export function parseRuleFile(content: string, path: string): Rule | null {
  const match = FRONTMATTER.exec(content)
  if (!match) return null
  const [, rawMeta = '', body = ''] = match
  let meta: unknown
  try {
    meta = parseYaml(rawMeta)
  } catch (err) {
    throw new KnowledgeError(`${path}: invalid YAML frontmatter (${(err as Error).message})`)
  }
  const parsed = ruleFrontmatterSchema.safeParse(meta)
  if (!parsed.success) {
    throw new KnowledgeError(`${path}: invalid frontmatter\n${z.prettifyError(parsed.error)}`)
  }
  return { ...parsed.data, body: body.trim(), path }
}

async function listMarkdownFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true })
  return entries
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => join(e.parentPath, e.name))
    .sort()
}

export class KnowledgeBase {
  readonly rules: ReadonlyMap<string, Rule>
  readonly glossary: readonly GlossaryEntry[]
  private readonly index: MiniSearch<Rule>

  constructor(rules: Rule[], glossary: GlossaryEntry[]) {
    const byId = new Map<string, Rule>()
    for (const rule of rules) {
      const prev = byId.get(rule.id)
      if (prev)
        throw new KnowledgeError(`duplicate rule id ${rule.id} (${prev.path}, ${rule.path})`)
      byId.set(rule.id, rule)
    }
    this.rules = byId
    this.glossary = glossary

    this.index = new MiniSearch<Rule>({
      idField: 'id',
      fields: ['id', 'title', 'tags', 'domain', 'body'],
      storeFields: ['id'],
      extractField: (doc, field) => {
        const value = doc[field as keyof Rule]
        return Array.isArray(value) ? value.join(' ') : String(value ?? '')
      },
      processTerm: (term) => {
        const t = normalize(term)
        return t.length > 1 ? t : null
      },
      searchOptions: {
        boost: { id: 5, title: 3, tags: 2, domain: 1.5 },
        prefix: true,
        fuzzy: 0.2,
        combineWith: 'OR',
      },
    })
    this.index.addAll(rules)
  }

  static async load(dir: string): Promise<KnowledgeBase> {
    let files: string[]
    try {
      files = await listMarkdownFiles(dir)
    } catch (err) {
      throw new KnowledgeError(`cannot read knowledge dir ${dir}: ${(err as Error).message}`)
    }
    const rules: Rule[] = []
    for (const file of files) {
      const rel = relative(dir, file).split('\\').join('/')
      const rule = parseRuleFile(await readFile(file, 'utf8'), rel)
      if (rule) rules.push(rule)
    }
    return new KnowledgeBase(rules, await loadGlossary(dir))
  }

  domains(): { domain: string; rule_count: number; rule_ids: string[] }[] {
    const map = new Map<string, string[]>()
    for (const rule of this.rules.values()) {
      map.set(rule.domain, [...(map.get(rule.domain) ?? []), rule.id])
    }
    return [...map.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([domain, ids]) => ({ domain, rule_count: ids.length, rule_ids: ids.sort() }))
  }

  getRule(id: string): Rule | undefined {
    return this.rules.get(id.trim().toUpperCase())
  }

  search(query: string, opts: { domain?: string | undefined; limit?: number } = {}): SearchHit[] {
    const limit = opts.limit ?? 5
    const domain = opts.domain ? normalize(opts.domain) : undefined
    const results = this.index.search(query, {
      ...(domain
        ? { filter: (r) => normalize(this.rules.get(r.id)?.domain ?? '') === domain }
        : {}),
    })
    return results.slice(0, limit).map((r) => {
      const rule = this.rules.get(r.id) as Rule
      return {
        id: rule.id,
        domain: rule.domain,
        title: rule.title,
        tags: rule.tags,
        score: Math.round(r.score * 100) / 100,
        snippet: snippet(rule.body, r.terms),
      }
    })
  }

  /** Matches term or alias (accent/case-insensitive, substring both ways). No term → all entries. */
  lookupGlossary(term?: string): GlossaryEntry[] {
    if (!term?.trim()) return [...this.glossary]
    const q = normalize(term.trim())
    const names = (e: GlossaryEntry) => [e.term, ...e.aliases].map(normalize)
    const exact = this.glossary.filter((e) => names(e).includes(q))
    if (exact.length) return exact
    return this.glossary.filter((e) => names(e).some((n) => n.includes(q) || q.includes(n)))
  }
}

async function loadGlossary(dir: string): Promise<GlossaryEntry[]> {
  let raw: string
  try {
    raw = await readFile(join(dir, 'glossary.yaml'), 'utf8')
  } catch {
    return []
  }
  const parsed = z.array(glossaryEntrySchema).safeParse(parseYaml(raw) ?? [])
  if (!parsed.success) {
    throw new KnowledgeError(`glossary.yaml: invalid\n${z.prettifyError(parsed.error)}`)
  }
  return parsed.data
}

/** Picks the body line that best matches the query terms, trimmed to ~maxLen chars. */
export function snippet(body: string, terms: string[], maxLen = 240): string {
  const lines = body
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^\|?[-\s|]+\|?$/.test(l))
  const normTerms = terms.map(normalize)
  let best = lines[0] ?? ''
  let bestScore = -1
  for (const line of lines) {
    const n = normalize(line)
    const score = normTerms.reduce((acc, t) => acc + (n.includes(t) ? 1 : 0), 0)
    if (score > bestScore) {
      best = line
      bestScore = score
    }
  }
  return best.length > maxLen ? `${best.slice(0, maxLen - 1)}…` : best
}
