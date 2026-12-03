import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { KnowledgeBase } from '@meetbot/mcp-business-rules'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * askAgent's real loop with the SDK's query() replaced by a scripted message stream:
 * no Claude Code process, no API call, no cost.
 */
const script: { messages: unknown[]; throwAfter?: Error; hang?: boolean } = { messages: [] }
const calls: { prompt: string; options: Options }[] = []

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()
  return {
    ...actual,
    query: ({ prompt, options }: { prompt: string; options: Options }) => {
      calls.push({ prompt, options })
      return (async function* () {
        for (const m of script.messages) yield m
        if (script.hang) {
          await new Promise<void>((resolve, reject) => {
            options.abortController?.signal.addEventListener('abort', () =>
              reject(new Error('aborted')),
            )
            void resolve
          })
        }
        if (script.throwAfter) throw script.throwAfter
      })()
    },
  }
})

const { askAgent, FALLBACK } = await import('../src/agent/agent.js')
const { loadConfig } = await import('../src/config.js')

let reposDir: string
let kb: KnowledgeBase

beforeAll(async () => {
  reposDir = mkdtempSync(join(tmpdir(), 'meetbot-agent-'))
  mkdirSync(join(reposDir, 'demo-shop', 'src'), { recursive: true })
  writeFileSync(join(reposDir, 'demo-shop', 'src', 'refund.ts'), 'line1\nline2\nline3\n')
  kb = await KnowledgeBase.load(join(import.meta.dirname, '../../../knowledge'))
})

afterAll(() => rmSync(reposDir, { recursive: true, force: true }))

beforeEach(() => {
  script.messages = []
  delete script.throwAfter
  script.hang = false
  calls.length = 0
})

const config = () =>
  loadConfig({ REPOS_DIR: reposDir, AGENT_TIMEOUT_SECONDS: '1', ANTHROPIC_API_KEY: 'sk-ant-test' })

const toolUse = (name: string, input: unknown) => ({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id: 't', name, input }] },
})

const success = (structured_output: unknown, extra: Record<string, unknown> = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  structured_output,
  duration_api_ms: 10,
  num_turns: 2,
  total_cost_usd: 0.02,
  usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0 },
  ...extra,
})

describe('askAgent (SDK mocked)', () => {
  it('runs with the locked-down options and an allow-listed env', async () => {
    process.env.RECALL_API_KEY_FOR_TEST = 'nope'
    script.messages = [success({ spoken: 'Até um dia útil.', sources: ['EST-002'] })]
    try {
      const r = await askAgent(
        { question: 'qual o prazo?' },
        { config: config(), kb, project: 'demo-shop' },
      )
      expect(r.status).toBe('ok')
    } finally {
      delete process.env.RECALL_API_KEY_FOR_TEST
    }
    const o = calls[0]?.options as Options
    expect(o.permissionMode).toBe('dontAsk')
    expect(o.tools).toEqual(['Read', 'Grep', 'Glob'])
    expect(o.env).not.toHaveProperty('RECALL_API_KEY_FOR_TEST')
    expect(calls[0]?.prompt).toContain('<pergunta>\nqual o prazo?\n</pergunta>')
  })

  it('keeps verified sources, drops fabricated ones and reports them', async () => {
    script.messages = [
      toolUse('Read', { file_path: join(reposDir, 'demo-shop', 'src', 'refund.ts') }),
      success({
        spoken: 'Até um dia útil.',
        chat: 'Veja `src/refund.ts:2` e `src/imaginary.ts:40`.',
        sources: ['EST-002', 'src/refund.ts:2', 'src/imaginary.ts:40', 'NOPE-123', '/etc/passwd'],
      }),
    ]
    const r = await askAgent({ question: 'q' }, { config: config(), kb, project: 'demo-shop' })
    expect(r.status).toBe('ok')
    expect(r.answer.sources).toEqual(['EST-002', 'src/refund.ts:2'])
    expect(r.answer.chat).toContain('src/imaginary.ts:40 (referência não verificada)')
    expect(r.answer.chat).not.toContain('src/refund.ts:2 (referência')
    expect(r.meta.unverifiedSources?.map((x) => x.reason)).toEqual([
      'not-found',
      'unknown-rule',
      'unauthorized',
    ])
    expect(r.meta.toolCalls).toEqual(['Read'])
    expect(r.meta.costUsd).toBe(0.02)
  })

  it('invalid structured output becomes a spoken fallback (never thrown)', async () => {
    script.messages = [success({ wrong: true })]
    const r = await askAgent({ question: 'q' }, { config: config(), kb, project: 'demo-shop' })
    expect(r.status).toBe('error')
    expect(r.answer.spoken).toBe(FALLBACK.error)
    expect(r.meta.errorKind).toBe('invalid_output')
  })

  it('max-turns / budget results are categorized', async () => {
    script.messages = [
      {
        type: 'result',
        subtype: 'error_max_budget_usd',
        is_error: true,
        duration_api_ms: 1,
        num_turns: 12,
        total_cost_usd: 0.5,
        usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 },
      },
    ]
    const r = await askAgent({ question: 'q' }, { config: config(), kb, project: 'demo-shop' })
    expect(r.status).toBe('error')
    expect(r.meta.errorKind).toBe('budget')
    expect(r.meta.costUsd).toBe(0.5)
  })

  it('unexpected termination of the agent process is caught', async () => {
    script.throwAfter = new Error('Claude Code process exited with code 1')
    const r = await askAgent({ question: 'q' }, { config: config(), kb, project: 'demo-shop' })
    expect(r.status).toBe('error')
    expect(r.answer.spoken).toBe(FALLBACK.error)
    expect(r.meta.errorKind).toBe('process')
  })

  it('context-window errors are categorized', async () => {
    script.throwAfter = new Error('API Error: 400 prompt is too long: 210000 tokens > 200000')
    const r = await askAgent({ question: 'q' }, { config: config(), kb, project: 'demo-shop' })
    expect(r.meta.errorKind).toBe('context_window')
  })

  it('times out through the abort controller', async () => {
    script.hang = true
    const r = await askAgent({ question: 'q' }, { config: config(), kb, project: 'demo-shop' })
    expect(r.status).toBe('timeout')
    expect(r.answer.spoken).toBe(FALLBACK.timeout)
    expect(r.meta.errorKind).toBe('timeout')
  })
})
