#!/usr/bin/env node
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { KnowledgeBase } from './knowledge.js'
import { createBusinessRulesServer, SERVER_VERSION } from './server.js'

// stdout is the JSON-RPC channel: every log goes to stderr.
const log = (msg: string) => process.stderr.write(`[business-rules] ${msg}\n`)

const { values } = parseArgs({
  options: {
    'knowledge-dir': { type: 'string', short: 'k' },
    help: { type: 'boolean', short: 'h' },
    version: { type: 'boolean', short: 'v' },
  },
})

if (values.help) {
  process.stderr.write(
    'Usage: mcp-business-rules --knowledge-dir <dir>\n' +
      '  or set KNOWLEDGE_DIR. Serves MCP over stdio.\n',
  )
  process.exit(0)
}
if (values.version) {
  process.stderr.write(`${SERVER_VERSION}\n`)
  process.exit(0)
}

const dir = values['knowledge-dir'] ?? process.env.KNOWLEDGE_DIR
if (!dir) {
  log('missing --knowledge-dir (or KNOWLEDGE_DIR)')
  process.exit(2)
}

try {
  const kb = await KnowledgeBase.load(resolve(dir))
  const server = createBusinessRulesServer(kb)
  await server.connect(new StdioServerTransport())
  log(`ready: ${kb.rules.size} rules, ${kb.glossary.length} glossary terms from ${resolve(dir)}`)
} catch (err) {
  log((err as Error).message)
  process.exit(1)
}
