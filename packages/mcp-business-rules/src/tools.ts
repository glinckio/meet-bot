import { z } from 'zod'
import type { KnowledgeBase } from './knowledge.js'

/**
 * Tool definitions as plain data + pure handlers, so they can be registered on an MCP server
 * (server.ts) or reused in-process (e.g. Claude Agent SDK custom tools).
 */

export class ToolError extends Error {
  override name = 'ToolError'
}

const ruleSummary = {
  id: z.string(),
  domain: z.string(),
  title: z.string(),
  tags: z.array(z.string()),
}

// ---------- list_domains ----------

export const listDomains = {
  name: 'list_domains',
  title: 'List business-rule domains',
  description:
    'Lists the business domains in the knowledge base (e.g. pedidos, frete, cupons) with how many ' +
    'rules each has and their IDs. Call this first to know what exists.',
  inputSchema: {},
  outputSchema: {
    domains: z.array(
      z.object({ domain: z.string(), rule_count: z.number(), rule_ids: z.array(z.string()) }),
    ),
  },
  handler: (kb: KnowledgeBase) => ({ domains: kb.domains() }),
} as const

// ---------- search_rules ----------

export const searchRules = {
  name: 'search_rules',
  title: 'Search business rules',
  description:
    'Full-text search over business rules (title, tags and body; accent-insensitive, typo-tolerant). ' +
    'Returns the best matches with a snippet. Use get_rule with an ID to read the full rule.',
  inputSchema: {
    query: z.string().min(1).describe('Words to search for, e.g. "prazo estorno pix"'),
    domain: z.string().optional().describe('Restrict to one domain (see list_domains)'),
    limit: z.number().int().min(1).max(20).optional().describe('Max results (default 5)'),
  },
  outputSchema: {
    results: z.array(z.object({ ...ruleSummary, score: z.number(), snippet: z.string() })),
  },
  handler: (kb: KnowledgeBase, args: { query: string; domain?: string; limit?: number }) => ({
    results: kb.search(args.query, { domain: args.domain, limit: args.limit ?? 5 }),
  }),
} as const

// ---------- get_rule ----------

export const getRule = {
  name: 'get_rule',
  title: 'Get a business rule',
  description:
    'Returns the full text (markdown) of one business rule by ID, e.g. "EST-002". ' +
    'Cite the ID when answering.',
  inputSchema: {
    id: z.string().min(1).describe('Rule ID, e.g. "FRE-001" (case-insensitive)'),
  },
  outputSchema: {
    ...ruleSummary,
    updated_at: z.string(),
    path: z.string(),
    body: z.string(),
  },
  handler: (kb: KnowledgeBase, args: { id: string }) => {
    const rule = kb.getRule(args.id)
    if (!rule) {
      const similar = kb.search(args.id, { limit: 3 }).map((h) => h.id)
      throw new ToolError(
        `Rule "${args.id}" not found.` +
          (similar.length ? ` Similar: ${similar.join(', ')}.` : '') +
          ' Use list_domains or search_rules to find IDs.',
      )
    }
    return {
      id: rule.id,
      domain: rule.domain,
      title: rule.title,
      tags: rule.tags,
      updated_at: rule.updated_at,
      path: rule.path,
      body: rule.body,
    }
  },
} as const

// ---------- get_glossary ----------

export const getGlossary = {
  name: 'get_glossary',
  title: 'Business glossary',
  description:
    'Looks up business terms (and their aliases) in the glossary. Without a term, returns the ' +
    'whole glossary. Each entry lists related rule IDs.',
  inputSchema: {
    term: z.string().optional().describe('Term or alias, e.g. "CD", "reembolso"'),
  },
  outputSchema: {
    entries: z.array(
      z.object({
        term: z.string(),
        aliases: z.array(z.string()),
        definition: z.string(),
        related: z.array(z.string()),
      }),
    ),
  },
  handler: (kb: KnowledgeBase, args: { term?: string }) => ({
    entries: kb.lookupGlossary(args.term),
  }),
} as const
