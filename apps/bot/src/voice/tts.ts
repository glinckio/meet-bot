import { redactSecrets } from '../redact.js'

/**
 * ElevenLabs text-to-speech over plain REST (one endpoint, no SDK).
 * POST https://api.elevenlabs.io/v1/text-to-speech/{voice_id}?output_format=mp3_44100_128
 */

export interface SpeechResult {
  /** MP3 bytes. */
  audio: Buffer
  /** Credits billed: the `character-cost` response header when present, else the text length. */
  characters: number
  latencyMs: number
  cached: boolean
}

export interface TextToSpeech {
  synthesize(text: string): Promise<SpeechResult>
}

export class TtsError extends Error {
  override name = 'TtsError'
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

export interface ElevenLabsOptions {
  apiKey: string
  voiceId: string
  modelId: string
  /** ISO 639-1, e.g. "pt". Forces the language for the model and its text normalization. */
  languageCode?: string
  outputFormat?: string
  /** Per-request overrides of the voice's saved settings (lower stability = more expressive). */
  voiceSettings?: VoiceSettings
  timeoutMs?: number
  baseUrl?: string
  fetch?: typeof fetch
}

export interface VoiceSettings {
  stability?: number
  similarity_boost?: number
  style?: number
  speed?: number
  use_speaker_boost?: boolean
}

/** "pt-BR" → "pt". */
export const toLanguageCode = (locale: string): string =>
  locale.split(/[-_]/)[0]?.toLowerCase() || 'pt'

export class ElevenLabsTts implements TextToSpeech {
  private readonly fetch: typeof fetch

  constructor(private readonly opts: ElevenLabsOptions) {
    this.fetch = opts.fetch ?? fetch
  }

  /** Identifies everything that changes the audio; used as part of the cache key. */
  get fingerprint(): string {
    const o = this.opts
    return [
      o.voiceId,
      o.modelId,
      o.languageCode ?? '',
      o.outputFormat ?? 'mp3_44100_128',
      ...(o.voiceSettings ? [JSON.stringify(o.voiceSettings)] : []),
    ].join('|')
  }

  async synthesize(text: string): Promise<SpeechResult> {
    const o = this.opts
    const url = new URL(
      `/v1/text-to-speech/${encodeURIComponent(o.voiceId)}`,
      o.baseUrl ?? 'https://api.elevenlabs.io',
    )
    url.searchParams.set('output_format', o.outputFormat ?? 'mp3_44100_128')

    const started = Date.now()
    let res: Response
    try {
      res = await this.fetch(url, {
        method: 'POST',
        headers: {
          'xi-api-key': o.apiKey,
          'Content-Type': 'application/json',
          Accept: 'audio/mpeg',
        },
        body: JSON.stringify({
          text,
          model_id: o.modelId,
          ...(o.languageCode ? { language_code: o.languageCode } : {}),
          apply_text_normalization: 'auto',
          ...(o.voiceSettings ? { voice_settings: o.voiceSettings } : {}),
        }),
        signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
      })
    } catch (err) {
      const reason =
        err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'network error'
      throw new TtsError(`ElevenLabs ${reason}`)
    }

    if (!res.ok) {
      // The body explains the failure (bad voice id, quota, auth); it never echoes the key.
      const detail = redactSecrets((await res.text().catch(() => '')).slice(0, 300))
      throw new TtsError(`ElevenLabs HTTP ${res.status}: ${detail}`, res.status)
    }

    const audio = Buffer.from(await res.arrayBuffer())
    if (!audio.length) throw new TtsError('ElevenLabs returned empty audio')
    const billed = Number(res.headers.get('character-cost') ?? res.headers.get('x-character-count'))
    return {
      audio,
      characters: Number.isFinite(billed) && billed > 0 ? billed : text.length,
      latencyMs: Date.now() - started,
      cached: false,
    }
  }
}
