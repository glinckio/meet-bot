import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { KnowledgeBase } from '../src/knowledge.js'
import { createBusinessRulesServer } from '../src/server.js'

const KNOWLEDGE_DIR = fileURLToPath(new URL('../../../knowledge', import.meta.url))

describe('MCP server (in-memory transport)', () => {
  const client = new Client({ name: 'test', version: '0' })

  beforeAll(async () => {
    const server = createBusinessRulesServer(await KnowledgeBase.load(KNOWLEDGE_DIR))
    const [clientT, serverT] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverT), client.connect(clientT)])
  })
  afterAll(() => client.close())

  it('exposes the 4 read-only tools with output schemas', async () => {
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual([
      'get_glossary',
      'get_rule',
      'list_domains',
      'search_rules',
    ])
    for (const t of tools) {
      expect(t.outputSchema).toBeDefined()
      expect(t.annotations?.readOnlyHint).toBe(true)
    }
  })

  it('list_domains', async () => {
    const r = await client.callTool({ name: 'list_domains', arguments: {} })
    const { domains } = r.structuredContent as { domains: { domain: string }[] }
    expect(domains.map((d) => d.domain)).toContain('frete')
  })

  it('search_rules with domain filter', async () => {
    const r = await client.callTool({
      name: 'search_rules',
      arguments: { query: 'prazo', domain: 'frete', limit: 3 },
    })
    const { results } = r.structuredContent as { results: { id: string; domain: string }[] }
    expect(results.length).toBeGreaterThan(0)
    expect(results.every((x) => x.domain === 'frete')).toBe(true)
    expect(results[0]?.id).toBe('FRE-002')
  })

  it('search_rules rejects invalid arguments', async () => {
    const r = await client.callTool({ name: 'search_rules', arguments: { query: '' } })
    expect(r.isError).toBe(true)
  })

  it('get_rule returns the full body', async () => {
    const r = await client.callTool({ name: 'get_rule', arguments: { id: 'cup-002' } })
    expect(r.isError).toBeFalsy()
    const rule = r.structuredContent as { id: string; body: string }
    expect(rule.id).toBe('CUP-002')
    expect(rule.body).toContain('R$ 50,00')
    expect(r.content).toEqual([{ type: 'text', text: expect.stringContaining('BEMVINDO10') }])
  })

  it('get_rule unknown id → isError with a hint', async () => {
    const r = await client.callTool({ name: 'get_rule', arguments: { id: 'XYZ-999' } })
    expect(r.isError).toBe(true)
    expect(JSON.stringify(r.content)).toMatch(/not found/)
  })

  it('get_glossary with and without term', async () => {
    const all = await client.callTool({ name: 'get_glossary', arguments: {} })
    const one = await client.callTool({ name: 'get_glossary', arguments: { term: 'reembolso' } })
    const allEntries = (all.structuredContent as { entries: unknown[] }).entries
    const oneEntries = (one.structuredContent as { entries: { term: string }[] }).entries
    expect(allEntries.length).toBeGreaterThan(5)
    expect(oneEntries.map((e) => e.term)).toEqual(['Estorno'])
  })
})
