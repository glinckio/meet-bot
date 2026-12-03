/**
 * Text-to-speech from the terminal. PAID (ElevenLabs credits, 1 per character; cached repeats are free).
 *
 *   pnpm say "O estorno no Pix sai em até 1 dia útil, R$ 199,90."   # → out/say-<time>.mp3
 *   pnpm say --dry "R$ 1.234,56 em 10x"                            # free: only prints the normalized text
 *   pnpm say --phrases                                             # generates the fixed phrases and fillers once
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { loadConfig } from '../config.js'
import { allFillers, createVoice, normalizeForSpeech, type PhraseKey } from '../voice/index.js'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { dry: { type: 'boolean' }, phrases: { type: 'boolean' } },
})

const text = positionals.join(' ').trim()
if (!text && !values.phrases) {
  process.stderr.write('Usage: pnpm say [--dry] "texto" | pnpm say --phrases\n')
  process.exit(2)
}

if (values.dry) {
  process.stdout.write(`${normalizeForSpeech(text)}\n`)
  process.exit(0)
}

const config = loadConfig()
const maybeVoice = createVoice(config, resolve(config.DATA_DIR, 'tts-cache'))
if (!maybeVoice) {
  process.stderr.write('Set ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID in .env (or use --dry)\n')
  process.exit(2)
}
const voice = maybeVoice

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const outDir = resolve('out')
await mkdir(outDir, { recursive: true })

const jobs: [string, () => ReturnType<typeof voice.speak>][] = values.phrases
  ? [
      ...(Object.keys(voice.phrases) as PhraseKey[]).map(
        (k) =>
          [`phrase-${k}`, () => voice.phrase(k)] as [string, () => ReturnType<typeof voice.speak>],
      ),
      ...allFillers().map(
        (t, i) =>
          [`filler-${i + 1}`, () => voice.speak(t)] as [
            string,
            () => ReturnType<typeof voice.speak>,
          ],
      ),
    ]
  : [[`say-${stamp}`, () => voice.speak(text)]]

let chars = 0
for (const [name, run] of jobs) {
  try {
    const r = await run()
    chars += r.cached ? 0 : r.characters
    const file = join(outDir, `${name}.mp3`)
    await writeFile(file, r.audio)
    process.stdout.write(
      `🔊 ${file}\n   "${r.text}"\n   ${(r.audio.length / 1024).toFixed(0)} KB · ` +
        `${r.cached ? 'cache (grátis)' : `${r.latencyMs} ms · ${r.characters} créditos`} · ${config.ELEVENLABS_MODEL_ID}\n`,
    )
  } catch (err) {
    process.stderr.write(`⚠ ${name}: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  }
}
process.stdout.write(`— ${chars} créditos cobrados\n`)
