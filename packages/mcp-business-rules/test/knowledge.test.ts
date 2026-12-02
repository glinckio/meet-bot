import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { KnowledgeBase, KnowledgeError, normalize, parseRuleFile } from '../src/knowledge.js'

const KNOWLEDGE_DIR = fileURLToPath(new URL('../../../knowledge', import.meta.url))

describe('parseRuleFile', () => {
  it('returns null for markdown without frontmatter', () => {
    expect(parseRuleFile('# README', 'README.md')).toBeNull()
  })

  it('parses frontmatter and body', () => {
    const rule = parseRuleFile(
      '---\nid: ABC-001\ndomain: x\ntitle: T\ntags: [a]\nupdated_at: 2026-01-02\n---\n\nBody\n',
      'x/ABC-001.md',
    )
    expect(rule).toMatchObject({
      id: 'ABC-001',
      tags: ['a'],
      updated_at: '2026-01-02',
      body: 'Body',
    })
  })

  it('rejects invalid frontmatter with the file path in the message', () => {
    expect(() => parseRuleFile('---\nid: nope\n---\nx', 'bad.md')).toThrow(KnowledgeError)
    expect(() => parseRuleFile('---\nid: nope\n---\nx', 'bad.md')).toThrow(/bad\.md/)
  })
})

describe('KnowledgeBase (demo knowledge/)', () => {
  let kb: KnowledgeBase
  beforeAll(async () => {
    kb = await KnowledgeBase.load(KNOWLEDGE_DIR)
  })

  it('loads every rule and skips the README', () => {
    expect(kb.rules.size).toBeGreaterThanOrEqual(10)
    expect(kb.rules.size).toBeLessThanOrEqual(15)
    for (const rule of kb.rules.values()) {
      expect(rule.path).toBe(`${rule.domain}/${rule.id}.md`)
    }
  })

  it('lists domains with counts', () => {
    const domains = kb.domains()
    expect(domains.map((d) => d.domain)).toEqual([
      'cupons',
      'estorno',
      'frete',
      'pagamentos',
      'pedidos',
    ])
    expect(domains.reduce((n, d) => n + d.rule_count, 0)).toBe(kb.rules.size)
  })

  it('every rule ID referenced in a body or in the glossary exists', () => {
    const known = new Set(kb.rules.keys())
    const refs = [...kb.rules.values()].flatMap((r) => r.body.match(/\b[A-Z]{3}-\d{3}\b/g) ?? [])
    refs.push(...kb.glossary.flatMap((g) => g.related))
    expect(refs.filter((id) => !known.has(id))).toEqual([])
  })

  it('getRule is case-insensitive', () => {
    expect(kb.getRule('est-002')?.title).toMatch(/estorno/i)
    expect(kb.getRule('NOPE-999')).toBeUndefined()
  })

  it.each([
    ['prazo estorno pix', 'EST-002'],
    ['estórno cartão', 'EST-002'], // accents in the query
    ['frete gratis nordeste', 'FRE-001'],
    ['arrependimento 7 dias', 'EST-001'],
    ['parcelamento sem juros', 'PAG-001'],
    ['BEMVINDO10', 'CUP-002'],
    ['antifraud', 'PAG-002'], // prefix
    ['cancelamneto pedido', 'PED-002'], // typo
  ])('search "%s" → %s first', (query, id) => {
    expect(kb.search(query)[0]?.id).toBe(id)
  })

  it('search filters by domain and respects limit', () => {
    const hits = kb.search('cupom', { domain: 'cupons', limit: 2 })
    expect(hits).toHaveLength(2)
    expect(hits.every((h) => h.domain === 'cupons')).toBe(true)
    expect(kb.search('cupom', { domain: 'frete' }).every((h) => h.domain === 'frete')).toBe(true)
  })

  it('search returns a snippet that contains a query term', () => {
    const [hit] = kb.search('extravio')
    expect(hit?.id).toBe('FRE-003')
    expect(normalize(hit?.snippet ?? '')).toContain('extravio')
  })

  it('search with no match returns empty', () => {
    expect(kb.search('xyzzyqwerty')).toEqual([])
  })

  it('glossary lookup by term, alias, accents and substring', () => {
    expect(kb.lookupGlossary().length).toBe(kb.glossary.length)
    expect(kb.lookupGlossary('cd')[0]?.term).toBe('CD')
    expect(kb.lookupGlossary('reembolso')[0]?.term).toBe('Estorno')
    expect(kb.lookupGlossary('centro de distribuicao')[0]?.term).toBe('CD')
    expect(kb.lookupGlossary('volumoso')[0]?.related).toContain('FRE-001')
    expect(kb.lookupGlossary('inexistente')).toEqual([])
  })
})

describe('KnowledgeBase validation', () => {
  it('rejects duplicate ids', () => {
    const r = parseRuleFile(
      '---\nid: ABC-001\ndomain: x\ntitle: T\nupdated_at: 2026-01-01\n---\n',
      'a.md',
    )
    if (!r) throw new Error('fixture')
    expect(() => new KnowledgeBase([r, { ...r, path: 'b.md' }], [])).toThrow(/duplicate/)
  })

  it('fails clearly on a missing dir', async () => {
    await expect(KnowledgeBase.load('/definitely/not/here')).rejects.toThrow(KnowledgeError)
  })
})
