import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SpeechResult, TextToSpeech } from './tts.js'

/**
 * Disk cache in front of a TTS engine. Fixed phrases (greeting, ack, error, farewell) are paid
 * for once and then served from disk forever; the key includes voice/model so changing either
 * regenerates.
 */
export class CachedTts implements TextToSpeech {
  constructor(
    private readonly inner: TextToSpeech,
    private readonly dir: string,
    /** Voice/model/format identity, part of the key. */
    private readonly fingerprint: string,
  ) {}

  keyFor(text: string): string {
    return createHash('sha256').update(`${this.fingerprint}\n${text}`).digest('hex').slice(0, 32)
  }

  async synthesize(text: string): Promise<SpeechResult> {
    const file = join(this.dir, `${this.keyFor(text)}.mp3`)
    const started = Date.now()
    try {
      const audio = await readFile(file)
      if (audio.length)
        return { audio, characters: 0, latencyMs: Date.now() - started, cached: true }
    } catch {
      // miss
    }
    const result = await this.inner.synthesize(text)
    await mkdir(this.dir, { recursive: true })
    // Write-then-rename so a crash never leaves a truncated mp3 behind.
    const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, result.audio)
    await rename(tmp, file)
    return result
  }
}
