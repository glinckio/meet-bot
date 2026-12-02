import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import {
  getGlossary,
  getRule,
  KnowledgeBase,
  listDomains,
  SERVER_VERSION,
  searchRules,
  ToolError,
} from '@meetbot/mcp-business-rules'

/** Name the server is registered under; tools become mcp__rules__<tool>. */
export const RULES_SERVER = 'rules'

/**
 * The business-rules MCP tools, served in-process (no child process) by reusing the
 * package's pure handlers. Same tools the stdio server exposes to Claude Code/Desktop.
 */
export function createRulesServer(kb: KnowledgeBase) {
  const run = async (fn: () => unknown) => {
    try {
      return { content: [{ type: 'text' as const, text: JSON.stringify(fn()) }] }
    } catch (err) {
      if (err instanceof ToolError) {
        return { isError: true, content: [{ type: 'text' as const, text: err.message }] }
      }
      throw err
    }
  }
  const ro = { annotations: { readOnlyHint: true, openWorldHint: false } }

  return createSdkMcpServer({
    name: RULES_SERVER,
    version: SERVER_VERSION,
    tools: [
      tool(
        listDomains.name,
        listDomains.description,
        listDomains.inputSchema,
        () => run(() => listDomains.handler(kb)),
        ro,
      ),
      tool(
        searchRules.name,
        searchRules.description,
        searchRules.inputSchema,
        (args) => run(() => searchRules.handler(kb, stripUndefined(args))),
        ro,
      ),
      tool(
        getRule.name,
        getRule.description,
        getRule.inputSchema,
        (args) => run(() => getRule.handler(kb, args)),
        ro,
      ),
      tool(
        getGlossary.name,
        getGlossary.description,
        getGlossary.inputSchema,
        (args) => run(() => getGlossary.handler(kb, stripUndefined(args))),
        ro,
      ),
    ],
  })
}

export const loadKnowledge = (dir: string) => KnowledgeBase.load(dir)

function stripUndefined<T extends object>(o: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as never
}
