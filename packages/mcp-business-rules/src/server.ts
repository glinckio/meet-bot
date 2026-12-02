import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { KnowledgeBase } from './knowledge.js'
import { getGlossary, getRule, listDomains, searchRules, ToolError } from './tools.js'

export const SERVER_NAME = 'business-rules'
export const SERVER_VERSION = '0.1.0'

/** Runs a handler and maps its result/ToolError to an MCP tool result. */
function respond(run: () => Record<string, unknown>): CallToolResult {
  try {
    const data = run()
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
    }
  } catch (err) {
    if (err instanceof ToolError) {
      return { isError: true, content: [{ type: 'text', text: err.message }] }
    }
    throw err
  }
}

export function createBusinessRulesServer(kb: KnowledgeBase): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        'Business rules and glossary of the product. Prefer these over guessing: start with ' +
        'search_rules (or list_domains), then get_rule for the full text, and cite rule IDs.',
    },
  )

  for (const tool of [listDomains, searchRules, getRule, getGlossary]) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      // biome-ignore lint/suspicious/noExplicitAny: args are validated by the SDK against inputSchema
      async (args: any) => respond(() => tool.handler(kb, args)),
    )
  }

  return server
}
