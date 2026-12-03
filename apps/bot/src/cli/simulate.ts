/**
 * Meeting simulator: feeds a script through the real pipeline (debounce → name pre-filter →
 * gate → queue → agent) and prints what the bot would say and post. No Teams, no voice.
 *
 *   pnpm simulate fixtures/meeting-demo.txt            # PAID: Haiku gate + agent
 *   pnpm simulate --gate-only fixtures/meeting-demo.txt  # PAID (cents): Haiku gate, fake answers
 *   pnpm simulate --fake fixtures/meeting-demo.txt       # free: heuristic gate, fake answers
 *   add --audio to also synthesize what the bot says (ElevenLabs) into out/sim-<time>/
 *
 * Script formats:
 *   .txt   one "Speaker: text" per line; "#" comments; a leading "!" marks lines the bot SHOULD answer
 *   .jsonl {"speaker": "...", "text": "...", "expect": true?, "pauseMs": 0?} per line
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { type AgentResult, askAgent } from '../agent/agent.js'
import { loadKnowledge } from '../agent/rulesServer.js'
import { loadConfig } from '../config.js'
import { type Classifier, createHaikuClassifier } from '../gate/classifier.js'
import { NamePrefilter } from '../gate/prefilter.js'
import { Meeting, type MeetingEvent, type Question } from '../orchestrator.js'
import type { Utterance } from '../transcript/buffer.js'
import { createVoice, type Spoken } from '../voice/index.js'

interface ScriptLine {
  speaker: string
  text: string
  expect: boolean
  pauseMs: number
  /** Same breath as the previous line (no pause, merged by the debounce). */
  continues: boolean
  lineNo: number
}

function parseScript(content: string, format: 'txt' | 'jsonl'): ScriptLine[] {
  const out: ScriptLine[] = []
  content.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim()
    if (!line || line.startsWith('#')) return
    const lineNo = i + 1
    if (format === 'jsonl') {
      const o = JSON.parse(line) as Record<string, unknown>
      const text = String(o.text ?? o.line ?? '')
      out.push({
        speaker: String(o.speaker ?? '?'),
        text,
        expect: o.expect === true,
        pauseMs: Number(o.pauseMs ?? 0),
        continues: o.continues === true,
        lineNo,
      })
      return
    }
    const expect = line.startsWith('!')
    const body = expect ? line.slice(1).trim() : line
    const idx = body.indexOf(':')
    if (idx <= 0) throw new Error(`line ${lineNo}: expected "Speaker: text"`)
    const text = body.slice(idx + 1).trim()
    const continues = /^(\.\.\.|…)/.test(text)
    out.push({
      speaker: body.slice(0, idx).trim(),
      text: text.replace(/^(\.\.\.|…)\s*/, ''),
      expect,
      pauseMs: 0,
      continues,
      lineNo,
    })
  })
  return out
}

/**
 * Free, rough stand-in for Haiku: the name in the first three words plus a question mark or a
 * request verb. Fooled by third-person remarks; doing better is the LLM gate's job.
 */
const heuristicClassifier =
  (prefilter: NamePrefilter): Classifier =>
  async ({ text }) => {
    const opening = text.split(/\s+/).slice(0, 3).join(' ')
    const addressed =
      prefilter.match(opening).matched && /\?|\b(confere|verifica|explica|me diz)\b/i.test(text)
    return {
      addressed,
      question: addressed ? text : '',
      needs_code: /c[oó]digo|implementa/i.test(text),
      latencyMs: 0,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
    }
  }

function fakeAnswer(q: Question): AgentResult {
  return {
    status: 'ok',
    answer: { spoken: `(resposta simulada para: ${q.text})`, sources: [] },
    meta: { model: 'fake', durationMs: 0, toolCalls: [], denied: [] },
  }
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    fake: { type: 'boolean' },
    'gate-only': { type: 'boolean' },
    project: { type: 'string', short: 'p' },
    debounce: { type: 'string' },
    verbose: { type: 'boolean', short: 'v' },
    audio: { type: 'boolean' },
  },
})

const file = positionals[0]
if (!file) {
  process.stderr.write(
    'Usage: pnpm simulate [--fake | --gate-only] [--audio] [-p projeto] roteiro.txt|.jsonl\n',
  )
  process.exit(2)
}

const config = loadConfig()
const fake = values.fake ?? false
const gateOnly = values['gate-only'] ?? false
if (!fake && !config.ANTHROPIC_API_KEY) {
  process.stderr.write('ANTHROPIC_API_KEY is not set (or use --fake)\n')
  process.exit(2)
}

const voice = values.audio ? createVoice(config, resolve(config.DATA_DIR, 'tts-cache')) : undefined
if (values.audio && !voice) {
  process.stderr.write('--audio needs ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID in .env\n')
  process.exit(2)
}
const audioDir = resolve(
  'out',
  `sim-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`,
)
let audioSeq = 0
let ttsChars = 0
let ttsCalls = 0
const ttsLatencies: number[] = []

async function saveAudio(label: string, spoken: Spoken): Promise<void> {
  if (!spoken.cached) {
    ttsChars += spoken.characters
    ttsCalls++
    ttsLatencies.push(spoken.latencyMs)
  }
  await mkdir(audioDir, { recursive: true })
  const name = `${String(++audioSeq).padStart(2, '0')}-${label}.mp3`
  await writeFile(join(audioDir, name), spoken.audio)
  log(
    `🔊 ${name} · ${(spoken.audio.length / 1024).toFixed(0)} KB · ${spoken.cached ? 'cache' : `${spoken.latencyMs} ms, ${spoken.characters} créditos`}`,
  )
}

const script = parseScript(
  await readFile(resolve(file), 'utf8'),
  extname(file) === '.jsonl' ? 'jsonl' : 'txt',
)
const project = values.project ?? config.DEFAULT_PROJECT
const kb = fake || gateOnly ? undefined : await loadKnowledge(resolve(config.KNOWLEDGE_DIR))

const prefilter = new NamePrefilter(config.BOT_NAME, config.BOT_NAME_ALIASES)
const classify: Classifier = fake
  ? heuristicClassifier(prefilter)
  : createHaikuClassifier({
      model: config.GATE_MODEL,
      botName: config.BOT_NAME,
      aliases: config.BOT_NAME_ALIASES,
    })

const t0 = Date.now()
const clock = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s`
const log = (s: string): void => {
  process.stdout.write(`${clock()}  ${s}\n`)
}

const lineOf = new WeakMap<Utterance, ScriptLine>()
const answeredLines = new Set<number>()
let gateCost = 0
let gateCalls = 0
let agentCost = 0

const onEvent = (e: MeetingEvent) => {
  switch (e.type) {
    case 'skipped':
      if (e.reason === 'no-name') {
        if (values.verbose) log(`·  ${e.speaker}: ${e.text}`)
      } else {
        gateCost += e.classification.costUsd
        gateCalls++
        log(`✗  gate recusou (${e.classification.latencyMs} ms): ${e.speaker}: ${e.text}`)
      }
      break
    case 'question':
      gateCost += e.classification.costUsd
      gateCalls++
      for (const u of e.source) {
        const l = lineOf.get(u)
        if (l) answeredLines.add(l.lineNo)
      }
      log(
        `✓  pergunta #${e.question.id} de ${e.question.askedBy} (${e.classification.latencyMs} ms, código: ${e.question.needsCode ? 'sim' : 'não'}): ${e.question.text}`,
      )
      break
    case 'queued':
      log(`⏳ #${e.question.id} na fila (posição ${e.position})`)
      break
    case 'answering':
      log(`…  respondendo #${e.question.id}`)
      break
    case 'answered': {
      const m = e.result.meta
      agentCost += m.costUsd ?? 0
      log(
        `■  #${e.question.id} ${e.result.status} · ${m.model} · ${(m.durationMs / 1000).toFixed(1)}s` +
          (m.costUsd !== undefined ? ` · US$ ${m.costUsd.toFixed(4)}` : '') +
          (m.toolCalls.length ? ` · tools: ${m.toolCalls.join(', ')}` : ''),
      )
      break
    }
    case 'error':
      log(`⚠  ${e.error instanceof Error ? e.error.message : String(e.error)}`)
      break
  }
}

const debounceMs = Number(values.debounce ?? 300)
const meeting = new Meeting({
  botName: config.BOT_NAME,
  prefilter,
  classify,
  answer: async (q, transcript, hooks) =>
    kb
      ? askAgent(
          { question: q.text, askedBy: q.askedBy, transcript },
          {
            config,
            kb,
            project,
            deep: false,
            onProgress: hooks.onProgress,
            onSpeech: hooks.onSpeech,
          },
        )
      : fakeAnswer(q),
  output: {
    say: async (text) => {
      log(`🗣  ${config.BOT_NAME}: ${text}`)
      if (voice) {
        const spoken = await voice.speak(text)
        if (spoken.text !== text) log(`   (TTS) ${spoken.text}`)
        await saveAudio('resposta', spoken)
      }
    },
    ack: voice
      ? async () => saveAudio('ack', await voice.phrase('ack'))
      : () => log(`🗣  ${config.BOT_NAME}: (ack) Boa, deixa eu ver.`),
    progress: (_q, p) => log(`⏳ agente usando ${p.tool} (${p.kind})`),
    chat: (md) => log(`💬 chat:\n${md.replace(/^/gm, '          ')}`),
  },
  onEvent,
  debounceMs,
  questionDebounceMs: debounceMs,
})

log(
  `roteiro ${file}: ${script.length} falas · modo ${fake ? 'fake (grátis)' : gateOnly ? 'gate-only' : 'completo'} · projeto ${project}`,
)
if (voice) await saveAudio('saudacao', await voice.phrase('greeting'))
let prev: ScriptLine | undefined
for (const line of script) {
  // A new line from the same speaker is a new utterance: pause long enough to close the
  // previous one, unless it is marked as a continuation ("...").
  const pause = prev?.speaker === line.speaker && !line.continues ? debounceMs + 100 : line.pauseMs
  if (pause) await new Promise((r) => setTimeout(r, pause))
  prev = line
  const u: Utterance = { speaker: line.speaker, text: line.text, timestamp: Date.now() }
  lineOf.set(u, line)
  log(`${line.expect ? '!' : ' '}  ${line.speaker}: ${line.text}`)
  meeting.hear(u)
}
await meeting.idle()
if (voice) await saveAudio('despedida', await voice.phrase('farewell'))

// Score per line. Every line of a segment that became a question counts as answered, so mark
// every line of an expected multi-line question with "!".
const expected = new Set(script.filter((l) => l.expect).map((l) => l.lineNo))
const missed = [...expected].filter((n) => !answeredLines.has(n))
const extra = [...answeredLines].filter((n) => !expected.has(n)).sort((a, b) => a - b)
const ok = !missed.length && !extra.length

process.stdout.write(
  `\n— resultado: ${ok ? 'OK' : 'FALHOU'} · esperadas ${expected.size}` +
    ` · perdidas ${missed.join(', ') || '0'} · indevidas ${extra.join(', ') || '0'}\n` +
    `— custo: gate US$ ${gateCost.toFixed(4)} (${gateCalls} chamadas) · agente US$ ${agentCost.toFixed(4)}` +
    ` · total US$ ${(gateCost + agentCost).toFixed(4)} · ${((Date.now() - t0) / 1000).toFixed(1)}s\n` +
    (voice
      ? `— voz: ${ttsCalls} sínteses, ${ttsChars} créditos ElevenLabs` +
        (ttsLatencies.length
          ? `, latência ${Math.min(...ttsLatencies)}–${Math.max(...ttsLatencies)} ms`
          : '') +
        ` · mp3 em ${audioDir}\n`
      : ''),
)
process.exit(ok ? 0 : 1)
