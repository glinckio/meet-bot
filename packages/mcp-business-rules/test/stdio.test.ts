import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const KNOWLEDGE_DIR = fileURLToPath(new URL('../../../knowledge', import.meta.url))
const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url))

// End-to-end: spawns the real CLI as a child process, like Claude Code / Claude Desktop do.
describe('CLI over stdio', () => {
  const client = new Client({ name: 'stdio-test', version: '0' })

  beforeAll(async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', CLI, '--knowledge-dir', KNOWLEDGE_DIR],
      stderr: 'pipe',
    })
    await client.connect(transport)
  }, 20_000)
  afterAll(() => client.close())

  it('handshakes and answers a tool call', async () => {
    expect(client.getServerVersion()?.name).toBe('business-rules')
    const r = await client.callTool({ name: 'get_rule', arguments: { id: 'FRE-001' } })
    expect((r.structuredContent as { title: string }).title).toMatch(/frete grátis/i)
  })
})
