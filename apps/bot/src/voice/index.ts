import type { Config } from '../config.js'
import { CachedTts } from './cache.js'
import { allFillers } from './fillers.js'
import { normalizeForSpeech } from './normalize.js'
import { fixedPhrases, type PhraseKey } from './phrases.js'
import { ElevenLabsTts, type SpeechResult, type TextToSpeech, toLanguageCode } from './tts.js'

export interface Spoken extends SpeechResult {
  /** Exactly what was sent to TTS, after normalization. */
  text: string
}

/** Normalization + TTS + the fixed phrases. */
export class Voice {
  readonly phrases: Record<PhraseKey, string>

  constructor(
    private readonly tts: TextToSpeech,
    botName: string,
  ) {
    this.phrases = fixedPhrases(botName)
  }

  async speak(text: string): Promise<Spoken> {
    const normalized = normalizeForSpeech(text)
    return { text: normalized, ...(await this.tts.synthesize(normalized)) }
  }

  phrase(key: PhraseKey): Promise<Spoken> {
    return this.speak(this.phrases[key])
  }

  /** Generates every fixed phrase (paid once, cached on disk after that). */
  async warmup(): Promise<Record<PhraseKey, Spoken>> {
    const out = {} as Record<PhraseKey, Spoken>
    for (const key of Object.keys(this.phrases) as PhraseKey[]) out[key] = await this.phrase(key)
    return out
  }

  /** Makes sure every filler is in the disk cache. Returns the credits spent (0 when cached). */
  async warmupFillers(): Promise<number> {
    let credits = 0
    for (const text of allFillers()) {
      const r = await this.speak(text)
      if (!r.cached) credits += r.characters
    }
    return credits
  }

  /**
   * Retention for the disk cache: removes synthesized answers older than `olderThan`, keeping
   * fixed phrases and fillers. 0 when the engine has no disk cache.
   */
  async purgeCache(olderThan: number): Promise<number> {
    if (!(this.tts instanceof CachedTts)) return 0
    const keep = [...Object.values(this.phrases), ...allFillers()].map(normalizeForSpeech)
    return this.tts.purge(olderThan, keep)
  }
}

export type VoiceConfig = Pick<
  Config,
  | 'ELEVENLABS_API_KEY'
  | 'ELEVENLABS_VOICE_ID'
  | 'ELEVENLABS_MODEL_ID'
  | 'TTS_TIMEOUT_SECONDS'
  | 'BOT_LANGUAGE'
  | 'BOT_NAME'
>

/** ElevenLabs behind a disk cache. Returns undefined when the key or voice is not configured. */
export function createVoice(config: VoiceConfig, cacheDir: string): Voice | undefined {
  if (!config.ELEVENLABS_API_KEY || !config.ELEVENLABS_VOICE_ID) return undefined
  const engine = new ElevenLabsTts({
    apiKey: config.ELEVENLABS_API_KEY,
    voiceId: config.ELEVENLABS_VOICE_ID,
    modelId: config.ELEVENLABS_MODEL_ID,
    languageCode: toLanguageCode(config.BOT_LANGUAGE),
    timeoutMs: config.TTS_TIMEOUT_SECONDS * 1000,
  })
  return new Voice(new CachedTts(engine, cacheDir, engine.fingerprint), config.BOT_NAME)
}

export { allFillers, FILLERS, type FillerKind, FillerPicker, WaitNarrator } from './fillers.js'
export { normalizeForSpeech } from './normalize.js'
export type { PhraseKey } from './phrases.js'
