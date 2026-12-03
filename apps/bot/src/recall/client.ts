import { redactSecrets } from '../redact.js'

/**
 * Recall.ai REST client (meeting bots). Only the endpoints MeetBot needs.
 * Base URL is per region: https://<region>.recall.ai. Auth: "Authorization: <API key>".
 */

export class RecallError extends Error {
  override name = 'RecallError'
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

export type SttProvider = 'elevenlabs' | 'deepgram' | 'recallai'

export interface CreateBotInput {
  meetingUrl: string
  botName: string
  /** Public URL that receives transcript.data (signed by Recall). */
  realtimeWebhookUrl: string
  /** Played when the bot starts recording; also required by Recall to allow output_audio later. */
  greetingMp3: Buffer
  /** Pinned chat message sent as soon as the bot joins (transparency notice). Omit for none. */
  joinChatMessage?: string | undefined
  stt: { provider: SttProvider; model?: string | undefined; languageCode: string }
  /** Hard cap on time in the call. */
  maxRecordingSeconds: number
  metadata?: Record<string, string>
}

export interface RecallBot {
  id: string
  status?: string | undefined
  statusSubCode?: string | undefined
}

export interface RecallClientOptions {
  apiKey: string
  region: string
  fetch?: typeof fetch
  timeoutMs?: number
}

export function sttProviderConfig(stt: CreateBotInput['stt']): Record<string, unknown> {
  switch (stt.provider) {
    case 'elevenlabs':
      return {
        elevenlabs_streaming: {
          model_id: stt.model ?? 'scribe_v2_realtime',
          language_code: stt.languageCode,
        },
      }
    case 'deepgram':
      return {
        deepgram_streaming: { model: stt.model ?? 'nova-3', language: stt.languageCode },
      }
    case 'recallai':
      // Low latency is English-only; any other language falls back to the slow accuracy mode.
      return {
        recallai_streaming:
          stt.languageCode === 'en'
            ? { mode: 'prioritize_low_latency', language_code: 'en' }
            : { mode: 'prioritize_accuracy', language_code: stt.languageCode },
      }
  }
}

export function buildCreateBotBody(input: CreateBotInput): Record<string, unknown> {
  return {
    meeting_url: input.meetingUrl,
    bot_name: input.botName,
    recording_config: {
      // Zero data retention: Recall stores no recording media (the default keeps it forever).
      retention: null,
      // No video at all; transcription works from the audio streams.
      video_mixed_mp4: null,
      transcript: {
        provider: sttProviderConfig(input.stt),
        diarization: { use_separate_streams_when_available: true },
      },
      realtime_endpoints: [
        { type: 'webhook', url: input.realtimeWebhookUrl, events: ['transcript.data'] },
      ],
    },
    automatic_audio_output: {
      in_call_recording: { data: { kind: 'mp3', b64_data: input.greetingMp3.toString('base64') } },
    },
    ...(input.joinChatMessage
      ? {
          chat: {
            on_bot_join: {
              send_to: 'everyone',
              message: input.joinChatMessage.slice(0, 4096),
              pin: true,
            },
          },
        }
      : {}),
    automatic_leave: {
      waiting_room_timeout: 600,
      noone_joined_timeout: 300,
      everyone_left_timeout: { timeout: 30 },
      in_call_recording_timeout: input.maxRecordingSeconds,
    },
    ...(input.metadata ? { metadata: input.metadata } : {}),
  }
}

export class RecallClient {
  private readonly fetch: typeof fetch
  readonly baseUrl: string

  constructor(private readonly opts: RecallClientOptions) {
    this.fetch = opts.fetch ?? fetch
    this.baseUrl = `https://${opts.region}.recall.ai`
  }

  async createBot(input: CreateBotInput): Promise<RecallBot> {
    const bot = await this.request<Record<string, unknown>>(
      'POST',
      '/api/v1/bot/',
      buildCreateBotBody(input),
    )
    return parseBot(bot)
  }

  async getBot(id: string): Promise<RecallBot> {
    return parseBot(await this.request<Record<string, unknown>>('GET', `/api/v1/bot/${enc(id)}/`))
  }

  async outputAudio(id: string, mp3: Buffer): Promise<void> {
    await this.request('POST', `/api/v1/bot/${enc(id)}/output_audio/`, {
      kind: 'mp3',
      b64_data: mp3.toString('base64'),
    })
  }

  async sendChat(id: string, message: string): Promise<void> {
    await this.request('POST', `/api/v1/bot/${enc(id)}/send_chat_message/`, {
      to: 'everyone',
      message: message.slice(0, 4096),
    })
  }

  async leaveCall(id: string): Promise<void> {
    await this.request('POST', `/api/v1/bot/${enc(id)}/leave_call/`)
  }

  private async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response
    try {
      res = await this.fetch(new URL(path, this.baseUrl), {
        method,
        headers: {
          Authorization: this.opts.apiKey,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 20_000),
      })
    } catch (err) {
      const reason =
        err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'network error'
      throw new RecallError(`Recall ${method} ${path}: ${reason}`)
    }
    const text = await res.text().catch(() => '')
    if (!res.ok) {
      // The body explains the failure; keep it short and scrub anything credential-like.
      throw new RecallError(
        `Recall ${method} ${path}: HTTP ${res.status} ${redactSecrets(text.slice(0, 300))}`,
        res.status,
      )
    }
    if (!text) return undefined as T
    try {
      return JSON.parse(text) as T
    } catch {
      return undefined as T
    }
  }
}

const enc = (id: string) => encodeURIComponent(id)

function parseBot(raw: Record<string, unknown> | undefined): RecallBot {
  const id = typeof raw?.id === 'string' ? raw.id : ''
  if (!id) throw new RecallError('Recall response without bot id')
  const changes = Array.isArray(raw?.status_changes)
    ? (raw.status_changes as Record<string, unknown>[])
    : []
  const last = changes.at(-1)
  return {
    id,
    status: typeof last?.code === 'string' ? last.code : undefined,
    statusSubCode: typeof last?.sub_code === 'string' ? last.sub_code : undefined,
  }
}
