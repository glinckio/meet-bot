import { fileURLToPath } from 'node:url'
import type {
  HookCallback,
  PostToolUseHookInput,
  PreToolUseHookInput,
} from '@anthropic-ai/claude-agent-sdk'
import { KnowledgeBase } from '@meetbot/mcp-business-rules'
import { beforeAll, describe, expect, it } from 'vitest'
import { BLOCKED_TOOLS, buildQueryOptions } from '../src/agent/agent.js'
import { guardHooks } from '../src/agent/hooks.js'
import { buildSystemPrompt, buildUserPrompt } from '../src/agent/prompt.js'
import { answerJsonSchema, answerSchema } from '../src/agent/schema.js'
import { loadConfig } from '../src/config.js'

const KNOWLEDGE = fileURLToPath(new URL('../../../knowledge', import.meta.url))
const ROOT = '/repos/demo-shop'
const base = { session_id: 's', transcript_path: '', cwd: ROOT }
const signal = { signal: new AbortController().signal }

describe('query options (no API call)', () => {
  let kb: KnowledgeBase
  beforeAll(async () => {
    kb = await KnowledgeBase.load(KNOWLEDGE)
  })

  it('locks the agent to read-only tools, no prompts, no host settings', () => {
    const config = loadConfig({ REPOS_DIR: '/repos' })
    const o = buildQueryOptions(
      { config, kb, project: 'demo-shop' },
      ROOT,
      new AbortController(),
      [],
    )
    expect(o.tools).toEqual(['Read', 'Grep', 'Glob'])
    expect(o.allowedTools).toEqual(['Read', 'Grep', 'Glob', 'mcp__rules__*'])
    for (const t of ['Bash', 'Write', 'Edit', 'WebFetch', 'WebSearch']) {
      expect(o.disallowedTools).toContain(t)
    }
    expect(o.permissionMode).toBe('dontAsk')
    expect(o.settingSources).toEqual([])
    expect(o.strictMcpConfig).toBe(true)
    expect(o.persistSession).toBe(false)
    expect(o.cwd).toBe(ROOT)
    expect(o.model).toBe('claude-sonnet-5-5')
    expect(o.outputFormat).toEqual({ type: 'json_schema', schema: answerJsonSchema })
    expect(Object.keys(o.mcpServers ?? {})).toEqual(['rules'])
    expect(o.maxTurns).toBeGreaterThan(0)
    expect(o.maxBudgetUsd).toBeGreaterThan(0)
  })

  it('deep mode switches to the deep model', () => {
    const config = loadConfig({})
    const o = buildQueryOptions(
      { config, kb, project: 'x', deep: true },
      ROOT,
      new AbortController(),
      [],
    )
    expect(o.model).toBe('claude-opus-5-5')
  })

  it('blocked list never overlaps the allowed tools', () => {
    expect(BLOCKED_TOOLS.filter((t) => ['Read', 'Grep', 'Glob'].includes(t))).toEqual([])
  })
})

describe('guard hooks', () => {
  const denied: string[] = []
  const hooks = guardHooks(ROOT, { onDenied: (t, r) => denied.push(`${t}:${r}`) })
  const pre = hooks.PreToolUse[0]?.hooks[0] as HookCallback
  const post = hooks.PostToolUse[0]?.hooks[0] as HookCallback

  const preInput = (tool_name: string, tool_input: unknown): PreToolUseHookInput => ({
    ...base,
    hook_event_name: 'PreToolUse',
    tool_name,
    tool_input,
    tool_use_id: 't1',
  })

  it('matches only the read tools', () => {
    expect(hooks.PreToolUse[0]?.matcher).toBe('Read|Grep|Glob')
  })

  it('denies .env with a reason and reports it', async () => {
    const out = await pre(preInput('Read', { file_path: `${ROOT}/.env` }), 't1', signal)
    expect(out).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    })
    expect(denied.at(-1)).toMatch(/^Read:/)
  })

  it('returns no decision for allowed reads', async () => {
    expect(
      await pre(preInput('Read', { file_path: `${ROOT}/src/money.ts` }), 't2', signal),
    ).toEqual({})
  })

  it('post hook redacts sensitive grep hits', async () => {
    const input: PostToolUseHookInput = {
      ...base,
      hook_event_name: 'PostToolUse',
      tool_name: 'Grep',
      tool_input: { pattern: 'KEY' },
      tool_response: { filenames: ['src/a.ts', '.env'] },
      tool_use_id: 't3',
    }
    expect(await post(input, 't3', signal)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        updatedToolOutput: { filenames: ['src/a.ts'] },
      },
    })
  })
})

describe('prompts and schema', () => {
  it('system prompt names the bot, project and the rules-first policy', () => {
    const p = buildSystemPrompt({ botName: 'Jarvis', project: 'demo-shop', language: 'pt-BR' })
    expect(p).toContain('Jarvis')
    expect(p).toContain('demo-shop')
    expect(p).toMatch(/Regra de negócio primeiro/)
    expect(p).toMatch(/Nunca invente/)
  })

  it('user prompt includes who asked and the recent transcript', () => {
    const p = buildUserPrompt({
      question: 'qual o prazo?',
      askedBy: 'Ana',
      transcript: [
        {
          speaker: 'João',
          text: 'o estorno do pix demora',
          timestamp: Date.UTC(2026, 0, 1, 12, 0, 5),
        },
      ],
    })
    expect(p).toContain('<transcricao>\n[12:00:05] João: o estorno do pix demora\n</transcricao>')
    expect(p).toContain('Pergunta de Ana:\n<pergunta>\nqual o prazo?\n</pergunta>')
  })

  it('answer schema: chat optional, sources required', () => {
    expect(answerSchema.safeParse({ spoken: 'ok', sources: [] }).success).toBe(true)
    expect(answerSchema.safeParse({ spoken: 'ok' }).success).toBe(false)
    expect(answerJsonSchema).toMatchObject({ type: 'object', required: ['spoken', 'sources'] })
  })
})
