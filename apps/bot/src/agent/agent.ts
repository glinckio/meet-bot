import { resolve } from 'node:path'
import { type Options, query, type SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import type { KnowledgeBase } from '@meetbot/mcp-business-rules'
import type { Config } from '../config.js'
import { guardHooks, READ_TOOLS } from './hooks.js'
import { type AskContext, buildSystemPrompt, buildUserPrompt } from './prompt.js'
import { createRulesServer, RULES_SERVER } from './rulesServer.js'
import { type Answer, answerJsonSchema, answerSchema } from './schema.js'

/** Built-in tools explicitly blocked on top of the `tools` allow-list (defense in depth). */
export const BLOCKED_TOOLS = [
  'Bash',
  'BashOutput',
  'KillShell',
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
  'Task',
  'Agent',
  'TodoWrite',
  'Skill',
]

export const FALLBACK = {
  timeout: 'Não consegui confirmar a tempo. Vou mandar a resposta no chat depois.',
  error: 'Tive um problema para consultar agora. Pode repetir a pergunta daqui a pouco?',
} as const

export type AgentStatus = 'ok' | 'timeout' | 'error'

export interface AgentResult {
  status: AgentStatus
  answer: Answer
  meta: {
    model: string
    durationMs: number
    apiDurationMs?: number
    numTurns?: number
    costUsd?: number
    inputTokens?: number
    outputTokens?: number
    cacheReadTokens?: number
    toolCalls: string[]
    denied: string[]
    error?: string
  }
}

export type AgentConfig = Pick<
  Config,
  | 'BOT_NAME'
  | 'BOT_LANGUAGE'
  | 'REPOS_DIR'
  | 'AGENT_MODEL'
  | 'AGENT_DEEP_MODEL'
  | 'AGENT_TIMEOUT_SECONDS'
  | 'AGENT_EFFORT'
  | 'AGENT_MAX_TURNS'
  | 'AGENT_MAX_BUDGET_USD'
>

export interface AskOptions {
  config: AgentConfig
  kb: KnowledgeBase
  project: string
  /** Use AGENT_DEEP_MODEL instead of AGENT_MODEL. */
  deep?: boolean
  /** Extra hook for tests/telemetry: every SDK message. */
  onMessage?: (msg: unknown) => void
}

export function buildQueryOptions(
  opts: AskOptions,
  repoDir: string,
  abortController: AbortController,
  denied: string[],
): Options {
  const { config, kb, project } = opts
  return {
    cwd: repoDir,
    model: opts.deep ? config.AGENT_DEEP_MODEL : config.AGENT_MODEL,
    systemPrompt: buildSystemPrompt({
      botName: config.BOT_NAME,
      project,
      language: config.BOT_LANGUAGE,
    }),
    // Only these built-ins exist for the agent; MCP tools come from mcpServers.
    tools: [...READ_TOOLS],
    allowedTools: [...READ_TOOLS, `mcp__${RULES_SERVER}__*`],
    disallowedTools: BLOCKED_TOOLS,
    // Anything not pre-approved above is denied, never prompted.
    permissionMode: 'dontAsk',
    // Isolation: ignore ~/.claude settings, project CLAUDE.md and other MCP configs on the host.
    settingSources: [],
    strictMcpConfig: true,
    persistSession: false,
    mcpServers: { [RULES_SERVER]: createRulesServer(kb) },
    hooks: guardHooks(repoDir, { onDenied: (tool, reason) => denied.push(`${tool}: ${reason}`) }),
    maxTurns: config.AGENT_MAX_TURNS,
    maxBudgetUsd: config.AGENT_MAX_BUDGET_USD,
    effort: config.AGENT_EFFORT,
    outputFormat: { type: 'json_schema', schema: answerJsonSchema },
    abortController,
    env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'meetbot/0.1' },
  }
}

/** Asks the agent one question. Never throws: failures become a spoken fallback. */
export async function askAgent(ctx: AskContext, opts: AskOptions): Promise<AgentResult> {
  const { config } = opts
  const repoDir = resolve(config.REPOS_DIR, opts.project)
  const model = opts.deep ? config.AGENT_DEEP_MODEL : config.AGENT_MODEL
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), config.AGENT_TIMEOUT_SECONDS * 1000)
  const started = Date.now()
  const toolCalls: string[] = []
  const denied: string[] = []
  let result: SDKResultMessage | undefined
  let error: string | undefined

  try {
    const q = query({
      prompt: buildUserPrompt(ctx),
      options: buildQueryOptions(opts, repoDir, abort, denied),
    })
    for await (const msg of q) {
      opts.onMessage?.(msg)
      if (msg.type === 'assistant') {
        for (const block of msg.message.content) {
          if (block.type === 'tool_use') toolCalls.push(block.name)
        }
      } else if (msg.type === 'result') {
        result = msg
      }
    }
  } catch (err) {
    // A single-shot query() throws after yielding an error result; keep what we got.
    error = (err as Error).message
  } finally {
    clearTimeout(timer)
  }

  const meta: AgentResult['meta'] = {
    model,
    durationMs: Date.now() - started,
    toolCalls,
    denied,
    ...(result
      ? {
          apiDurationMs: result.duration_api_ms,
          numTurns: result.num_turns,
          costUsd: result.total_cost_usd,
          inputTokens: result.usage.input_tokens,
          outputTokens: result.usage.output_tokens,
          cacheReadTokens: result.usage.cache_read_input_tokens,
        }
      : {}),
  }

  if (abort.signal.aborted) {
    return { status: 'timeout', answer: { spoken: FALLBACK.timeout, sources: [] }, meta }
  }
  if (result?.subtype === 'success' && !result.is_error) {
    const parsed = answerSchema.safeParse(result.structured_output)
    if (parsed.success) return { status: 'ok', answer: parsed.data, meta }
    error = `invalid structured output: ${parsed.error.message}`
  } else if (result) {
    error = error ?? `agent ended with ${result.subtype}`
  }
  return {
    status: 'error',
    answer: { spoken: FALLBACK.error, sources: [] },
    meta: { ...meta, error: error ?? 'no result message' },
  }
}
