/**
 * Voice A/B: the same answer in 4 versions (model × text style) to compare by ear.
 * PAID (ElevenLabs credits, ~1 per character; nothing is cached).
 *
 *   pnpm voice-ab            # → out/voice-ab-<time>/{A,B,C,D}-*.mp3
 *   pnpm voice-ab --dry      # free: only prints the texts
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { loadConfig } from '../config.js'
import { normalizeForSpeech } from '../voice/normalize.js'
import { ElevenLabsTts, toLanguageCode, type VoiceSettings } from '../voice/tts.js'

const { values } = parseArgs({ options: { dry: { type: 'boolean' } } })

// What the agent says today: dense, written-style, every fact in one breath.
const CURRENT =
  'No cartão de crédito, o parcelamento é permitido em até 10x sem juros, com parcela mínima de ' +
  'R$ 50,00. Compras abaixo de R$ 100,00 não podem ser parceladas. A regra é a PAG-001.'

// The same facts the way a person would say them in a meeting.
const CONVERSATIONAL =
  'Então, no cartão dá pra parcelar em até dez vezes sem juros. Só que cada parcela tem que ' +
  'ser de pelo menos cinquenta reais, tá? Ah, e se a compra for menor que cem reais, aí não dá ' +
  'pra parcelar.'

const EXPRESSIVE: VoiceSettings = { stability: 0.35, similarity_boost: 0.75, style: 0.2 }

const variants = [
  { key: 'A', model: 'eleven_flash_v2_5', text: CURRENT, label: 'flash · texto atual' },
  { key: 'B', model: 'eleven_flash_v2_5', text: CONVERSATIONAL, label: 'flash · conversacional' },
  {
    key: 'C',
    model: 'eleven_v4_turbo',
    text: CURRENT,
    label: 'v4 turbo · texto atual',
    settings: EXPRESSIVE,
  },
  {
    key: 'D',
    model: 'eleven_v4_turbo',
    text: CONVERSATIONAL,
    label: 'v4 turbo · conversacional',
    settings: EXPRESSIVE,
  },
]

if (values.dry) {
  for (const v of variants) {
    process.stdout.write(`${v.key} (${v.label}): ${normalizeForSpeech(v.text)}\n`)
  }
  process.exit(0)
}

const config = loadConfig()
if (!config.ELEVENLABS_API_KEY || !config.ELEVENLABS_VOICE_ID) {
  process.stderr.write('Set ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID in .env (or use --dry)\n')
  process.exit(2)
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const outDir = resolve('out', `voice-ab-${stamp}`)
await mkdir(outDir, { recursive: true })

let credits = 0
for (const v of variants) {
  const tts = new ElevenLabsTts({
    apiKey: config.ELEVENLABS_API_KEY,
    voiceId: config.ELEVENLABS_VOICE_ID,
    modelId: v.model,
    languageCode: toLanguageCode(config.BOT_LANGUAGE),
    timeoutMs: 30_000,
    ...(v.settings ? { voiceSettings: v.settings } : {}),
  })
  try {
    const r = await tts.synthesize(normalizeForSpeech(v.text))
    credits += r.characters
    const file = join(
      outDir,
      `${v.key}-${v.model}-${v.text === CURRENT ? 'atual' : 'conversa'}.mp3`,
    )
    await writeFile(file, r.audio)
    process.stdout.write(
      `🔊 ${v.key} ${v.label}: ${file}\n   ${r.latencyMs} ms · ${r.characters} créditos\n`,
    )
  } catch (err) {
    process.stderr.write(`⚠ ${v.key}: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  }
}
process.stdout.write(`\nTotal: ${credits} créditos ElevenLabs\n`)
