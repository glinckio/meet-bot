import { resolve } from 'node:path'
import { type Options, query, type SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import type { KnowledgeBase } from '@meetbot/mcp-business-rules'
import type { Config } from '../config.js'
import { buildAgentEnv } from './agentEnv.js'
import { annotateUnverified, type EvidenceReport, validateSources } from './evidence.js'
import { guardHooks, READ_TOOLS } from './hooks.js'
import { type AskContext, buildSystemPrompt, buildUserPrompt } from './prompt.js'
import { createRulesServer, RULES_SERVER } from './rulesServer.js'
import { type Answer, answerJsonSchema, answerSchema } from './schema.js'
import { JsonStringFieldStream, SentenceSplitter } from './stream.js'

/** Tool the SDK adds when `outputFormat` is set; the agent calls it with the final answer. */
const STRUCTURED_OUTPUT_TOOL = 'StructuredOutput'

/** What the agent is doing right now, for "let me check the rules…" while the room waits. */
export type AgentProgress = { kind: 'rules' | 'code'; tool: string }

export function progressOf(tool: string): AgentProgress | undefined {
  if (tool.startsWith('mcp__')) return { kind: 'rules', tool }
  if (tool === 'Read' || tool === 'Grep' || tool === 'Glob') return { kind: 'code', tool }
  return undefined
}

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

/** Why a run failed, for logs and metrics (never shown to the meeting). */
export type AgentErrorKind =
  | 'timeout'
  | 'context_window'
  | 'max_turns'
  | 'budget'
  | 'invalid_output'
  | 'api'
  | 'process'
  | 'no_result'

export interface AgentResult {
  status: AgentStatus
  answer: Answer
  /** Spoken text already handed to `onSpeech` while streaming (the caller says the rest). */
  streamedSpoken?: string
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
    errorKind?: AgentErrorKind
    /**
     * Sources the agent declared that did not check out (missing file, bad line range, unknown
     * rule, outside the repo…). They are removed from `answer.sources`.
     */
    unverifiedSources?: EvidenceReport['rejected']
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
> & {
  /** Whether answer details go to the meeting chat (else the agent skips writing them). */
  BOT_CHAT?: Config['BOT_CHAT']
}

export interface AskOptions {
  config: AgentConfig
  kb: KnowledgeBase
  project: string
  /** Use AGENT_DEEP_MODEL instead of AGENT_MODEL. */
  deep?: boolean
  /** Extra hook for tests/telemetry: every SDK message. */
  onMessage?: (msg: unknown) => void
  /** Called when the agent starts using a tool. */
  onProgress?: (p: AgentProgress) => void
  /**
   * Called with each whole sentence of the spoken answer as the agent writes it. Enables
   * streaming; the result's `streamedSpoken` says how much was delivered this way.
   */
  onSpeech?: (sentence: string) => void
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
      chat: (config.BOT_CHAT ?? 'all') === 'all',
      rules: rulesDigest(kb),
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
    includePartialMessages: Boolean(opts.onSpeech),
    abortController,
    // Allow-list only: the SDK REPLACES the child env with this, so no other secret leaks in.
    env: buildAgentEnv(),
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
  const readPaths: string[] = []
  const denied: string[] = []
  let result: SDKResultMessage | undefined
  let error: string | undefined
  const speech = createSpeechStream(opts.onSpeech)

  try {
    const q = query({
      prompt: buildUserPrompt(ctx),
      options: buildQueryOptions(opts, repoDir, abort, denied),
    })
    for await (const msg of q) {
      opts.onMessage?.(msg)
      if (msg.type === 'stream_event') {
        if (msg.parent_tool_use_id === null) speech.onEvent(msg.event)
      } else if (msg.type === 'assistant') {
        for (const block of msg.message.content) {
          if (block.type !== 'tool_use') continue
          toolCalls.push(block.name)
          const fp = (block.input as { file_path?: unknown } | undefined)?.file_path
          if (block.name === 'Read' && typeof fp === 'string') readPaths.push(fp)
          const p = progressOf(block.name)
          if (p) safely(() => opts.onProgress?.(p))
        }
      } else if (msg.type === 'result') {
        result = msg
      }
    }
  } catch (err) {
    // A single-shot query() throws after yielding an error result; keep what we got.
    error = err instanceof Error ? err.message : String(err)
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

  const streamed = speech.end()
  const streamedSpoken = streamed ? { streamedSpoken: streamed } : {}
  if (abort.signal.aborted) {
    return {
      status: 'timeout',
      answer: { spoken: FALLBACK.timeout, sources: [] },
      ...streamedSpoken,
      meta: { ...meta, errorKind: 'timeout' },
    }
  }
  let kind: AgentErrorKind | undefined
  if (result?.subtype === 'success' && !result.is_error) {
    const parsed = answerSchema.safeParse(result.structured_output)
    if (parsed.success) {
      const answer = verifyAnswer(parsed.data, repoDir, opts.kb, readPaths)
      return {
        status: 'ok',
        answer: answer.answer,
        ...streamedSpoken,
        meta: answer.rejected.length ? { ...meta, unverifiedSources: answer.rejected } : meta,
      }
    }
    error = `invalid structured output: ${parsed.error.message}`
    kind = 'invalid_output'
  } else if (result) {
    error = error ?? `agent ended with ${result.subtype}`
  }
  const message = error ?? 'no result message'
  return {
    status: 'error',
    answer: { spoken: FALLBACK.error, sources: [] },
    ...streamedSpoken,
    meta: { ...meta, error: message, errorKind: kind ?? classifyAgentError(message, result) },
  }
}

/**
 * Keeps only sources that check out (see evidence.ts) and flags rejected references the
 * agent repeated in the chat text. The answer keeps its shape.
 */
export function verifyAnswer(
  answer: Answer,
  repoDir: string,
  kb: Pick<KnowledgeBase, 'rules'>,
  readPaths: readonly string[] = [],
): { answer: Answer; rejected: EvidenceReport['rejected'] } {
  let report: EvidenceReport
  try {
    report = validateSources(answer.sources, { root: repoDir, ruleIds: kb.rules, readPaths })
  } catch {
    // Validation must never lose the answer; it just cannot vouch for any source.
    report = {
      verified: [],
      rejected: answer.sources.map((ref) => ({ ref, reason: 'malformed' as const })),
    }
  }
  const sources = report.verified.map((v) => v.ref)
  const chat =
    answer.chat !== undefined ? annotateUnverified(answer.chat, report.rejected) : undefined
  return {
    answer: { ...answer, sources, ...(chat !== undefined ? { chat } : {}) },
    rejected: report.rejected,
  }
}

/** Maps an SDK failure to a coarse category for logs/metrics. */
export function classifyAgentError(
  message: string,
  result?: Pick<SDKResultMessage, 'subtype'>,
): AgentErrorKind {
  const sub = result?.subtype as string | undefined
  if (sub === 'error_max_turns') return 'max_turns'
  if (sub === 'error_max_budget_usd') return 'budget'
  if (sub === 'error_max_structured_output_retries') return 'invalid_output'
  const m = message.toLowerCase()
  if (/prompt is too long|context (window|length)|too many tokens|max(imum)? context/.test(m)) {
    return 'context_window'
  }
  if (/budget/.test(m)) return 'budget'
  if (/max(imum)? turns/.test(m)) return 'max_turns'
  if (/exited with code|process exited|spawn|killed|sigterm|sigkill|enoent/.test(m)) {
    return 'process'
  }
  if (/\b[45]\d\d\b|overloaded|rate.?limit|api error|authentication|unauthorized/.test(m)) {
    return 'api'
  }
  if (message === 'no result message') return 'no_result'
  return result ? 'api' : 'process'
}

const safely = (fn: () => void) => {
  try {
    fn()
  } catch {
    // Listener errors must never break the agent loop.
  }
}

/** Minimal shape of the raw API stream events we read. */
interface StreamEventLike {
  type: string
  index?: number
  content_block?: { type: string; name?: string }
  delta?: { type: string; partial_json?: string }
}

/**
 * Follows the first StructuredOutput tool call in the stream and hands out whole sentences of
 * its "spoken" field. Later calls (a retry after failed validation) are ignored so nothing is
 * said twice.
 */
export function createSpeechStream(onSpeech: ((s: string) => void) | undefined) {
  let blockIndex: number | undefined
  let used = false
  const field = new JsonStringFieldStream('spoken')
  const splitter = new SentenceSplitter()
  let said = ''
  const emit = (s: string) => {
    said += (said ? ' ' : '') + s
    safely(() => onSpeech?.(s))
  }
  const finish = () => {
    if (blockIndex === undefined) return
    blockIndex = undefined
    const rest = splitter.flush()
    if (rest) emit(rest)
  }
  return {
    onEvent(raw: unknown) {
      if (!onSpeech) return
      const e = raw as StreamEventLike
      if (e.type === 'content_block_start' && e.content_block?.type === 'tool_use') {
        if (!used && e.content_block.name === STRUCTURED_OUTPUT_TOOL) {
          used = true
          blockIndex = e.index
        }
      } else if (
        e.type === 'content_block_delta' &&
        e.index === blockIndex &&
        e.delta?.type === 'input_json_delta' &&
        !field.done
      ) {
        const text = field.push(e.delta.partial_json ?? '')
        for (const s of splitter.push(text)) emit(s)
        if (field.done) finish()
      } else if (e.type === 'content_block_stop' && e.index === blockIndex) {
        finish()
      } else if (e.type === 'message_stop') {
        finish()
      }
    },
    /** Flushes anything pending and returns everything handed out. */
    end(): string {
      finish()
      return said
    },
  }
}

/**
 * The whole rule base as prompt text, so the agent can answer rule questions without a tool
 * round-trip. Undefined when it is too big to inline (the tools still work).
 */
export function rulesDigest(kb: KnowledgeBase, maxChars = 40_000): string | undefined {
  const parts: string[] = []
  for (const r of kb.rules.values()) {
    parts.push(`### ${r.id} · ${r.title} (${r.domain})\n${r.body}`)
  }
  if (kb.glossary.length) {
    const terms = kb.glossary.map((g) => `- **${g.term}**: ${g.definition}`)
    parts.push(`### Glossário\n${terms.join('\n')}`)
  }
  const text = parts.join('\n\n')
  return text && text.length <= maxChars ? text : undefined
}
