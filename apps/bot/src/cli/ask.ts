/**
 * Ask the agent from the terminal (no voice, no Teams). PAID: each call hits the Anthropic API.
 *
 *   pnpm ask "qual o prazo de estorno no Pix?"
 *   pnpm ask --deep --project demo-shop --as Ana "o código respeita a regra de parcelamento?"
 *   pnpm ask --json "..."            # machine-readable output (used by the eval script)
 */
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { askAgent } from '../agent/agent.js'
import { loadKnowledge } from '../agent/rulesServer.js'
import { loadConfig } from '../config.js'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    project: { type: 'string', short: 'p' },
    as: { type: 'string' },
    deep: { type: 'boolean' },
    json: { type: 'boolean' },
    verbose: { type: 'boolean', short: 'v' },
  },
})

const question = positionals.join(' ').trim()
if (!question) {
  process.stderr.write(
    'Usage: pnpm ask [--project demo-shop] [--deep] [--as Nome] [--json] "pergunta"\n',
  )
  process.exit(2)
}

const config = loadConfig()
if (!config.ANTHROPIC_API_KEY) {
  process.stderr.write('ANTHROPIC_API_KEY is not set (put it in .env at the repo root)\n')
  process.exit(2)
}
const project = values.project ?? config.DEFAULT_PROJECT
const kb = await loadKnowledge(resolve(config.KNOWLEDGE_DIR))

const t0 = Date.now()
const at = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`
const result = await askAgent(
  { question, askedBy: values.as },
  {
    config,
    kb,
    project,
    deep: values.deep ?? false,
    // Show what would be spoken, and when, while the agent is still working.
    onProgress: (p) => process.stderr.write(`${at()} ⏳ ${p.tool}\n`),
    onSpeech: (s) => process.stderr.write(`${at()} 🔊 ${s}\n`),
    ...(values.verbose
      ? { onMessage: (m) => process.stderr.write(`${JSON.stringify(m).slice(0, 300)}\n`) }
      : {}),
  },
)

if (values.json) {
  process.stdout.write(`${JSON.stringify({ question, ...result })}\n`)
} else {
  const m = result.meta
  const out = [
    `\n🗣  ${result.answer.spoken}\n`,
    result.answer.chat ? `💬 chat:\n${result.answer.chat}\n` : '',
    result.answer.sources.length ? `📚 fontes: ${result.answer.sources.join(', ')}\n` : '',
    `— ${result.status} · ${m.model} · ${(m.durationMs / 1000).toFixed(1)}s` +
      (m.costUsd !== undefined ? ` · US$ ${m.costUsd.toFixed(4)}` : '') +
      (m.numTurns !== undefined ? ` · ${m.numTurns} turnos` : '') +
      ` · tools: ${m.toolCalls.join(', ') || '—'}`,
    m.denied.length ? `\n⛔ negado: ${m.denied.join(' | ')}` : '',
    m.error ? `\n⚠ ${m.error}` : '',
  ]
  process.stdout.write(`${out.join('')}\n`)
}
process.exit(result.status === 'ok' ? 0 : 1)
