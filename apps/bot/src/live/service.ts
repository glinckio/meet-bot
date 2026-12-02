import type { AgentResult } from '../agent/agent.js'
import type { Classifier } from '../gate/classifier.js'
import { NamePrefilter } from '../gate/prefilter.js'
import { Meeting, type MeetingEvent, type Question } from '../orchestrator.js'
import { markdownToTeamsChat } from '../recall/chat.js'
import type { CreateBotInput, RecallBot } from '../recall/client.js'
import {
  ENDED_STATUSES,
  type StatusEvent,
  statusCode,
  type TranscriptEvent,
  wordsToText,
} from '../recall/events.js'
import type { MeetingRow, Store } from '../store.js'
import type { Utterance } from '../transcript/buffer.js'
import type { Voice } from '../voice/index.js'

/** The slice of RecallClient the service uses (fakeable in tests). */
export interface RecallApi {
  createBot(input: CreateBotInput): Promise<RecallBot>
  getBot(id: string): Promise<RecallBot>
  outputAudio(id: string, mp3: Buffer): Promise<void>
  sendChat(id: string, message: string): Promise<void>
  leaveCall(id: string): Promise<void>
}

export interface Logger {
  info(obj: object, msg?: string): void
  warn(obj: object, msg?: string): void
  error(obj: object, msg?: string): void
}

export interface ServiceOptions {
  botName: string
  botAliases: string[]
  language: string
  publicBaseUrl: string
  /**
   * What the bot writes in the meeting chat: nothing ("off"), only the pinned join notice
   * ("notice"), or also answer details and queue notices ("all").
   */
  chatMode: ChatMode
  stt: CreateBotInput['stt']
  maxMeetingMinutes: number
  recall: RecallApi
  voice: Voice | undefined
  store: Store
  classify: Classifier
  answer(question: Question, transcript: Utterance[], project: string): Promise<AgentResult>
  projectExists(project: string): boolean
  log: Logger
  /** Wait for the audio to finish before the next one (ms per byte of 128 kbps mp3). */
  playbackDelay?: (mp3: Buffer) => Promise<void>
}

export type ChatMode = 'off' | 'notice' | 'all'

export class ServiceError extends Error {
  override name = 'ServiceError'
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message)
  }
}

interface Session {
  id: string
  project: string
  meeting: Meeting
}

/** 128 kbps mp3 → seconds of audio. */
export const mp3Seconds = (mp3: Buffer) => (mp3.length * 8) / 128_000

const defaultPlaybackDelay = (mp3: Buffer) =>
  new Promise<void>((r) => setTimeout(r, Math.min(mp3Seconds(mp3), 60) * 1000))

export function joinNotice(botName: string, project: string): string {
  return (
    `🤖 ${botName} está nesta reunião e transcreve o que é falado para poder responder dúvidas sobre o projeto ${project}. ` +
    `Para perguntar, diga "${botName}" e a pergunta. ` +
    'A transcrição fica só em memória por alguns minutos e não é gravada (só as perguntas feitas a ele ficam registradas); áudio e vídeo não são armazenados.'
  )
}

/** Live meetings: Recall bot ↔ transcript ↔ Meeting pipeline ↔ voice/chat. */
export class MeetingService {
  private readonly sessions = new Map<string, Session>()
  private readonly prefilter: NamePrefilter
  private readonly playback: (mp3: Buffer) => Promise<void>

  constructor(private readonly o: ServiceOptions) {
    this.prefilter = new NamePrefilter(o.botName, o.botAliases)
    this.playback = o.playbackDelay ?? defaultPlaybackDelay
  }

  get activeCount(): number {
    return this.sessions.size
  }

  async start(input: { meetingUrl: string; project: string }): Promise<MeetingRow> {
    if (!this.o.voice) throw new ServiceError('voice (ElevenLabs) is not configured', 503)
    if (!this.o.projectExists(input.project)) {
      throw new ServiceError(`unknown project "${input.project}"`, 400)
    }
    const greeting = await this.o.voice.phrase('greeting')
    const bot = await this.o.recall.createBot({
      meetingUrl: input.meetingUrl,
      botName: this.o.botName,
      realtimeWebhookUrl: new URL('/recall/realtime', this.o.publicBaseUrl).toString(),
      greetingMp3: greeting.audio,
      joinChatMessage:
        this.o.chatMode === 'off' ? undefined : joinNotice(this.o.botName, input.project),
      stt: this.o.stt,
      maxRecordingSeconds: this.o.maxMeetingMinutes * 60,
      metadata: { project: input.project },
    })
    this.o.store.createMeeting({
      id: bot.id,
      meetingUrl: input.meetingUrl,
      project: input.project,
      status: bot.status ?? 'requested',
    })
    this.o.store.addEvent(bot.id, 'created', { project: input.project })
    this.ensureSession(bot.id)
    this.o.log.info({ botId: bot.id, project: input.project }, 'bot requested')
    return this.o.store.getMeeting(bot.id) as MeetingRow
  }

  async stop(id: string): Promise<void> {
    const row = this.o.store.getMeeting(id)
    if (!row) throw new ServiceError('meeting not found', 404)
    if (row.ended_at) return
    const session = this.sessions.get(id)
    if (session && this.o.voice) {
      // Say goodbye, but never let that block leaving.
      await session.meeting.idle().catch(() => {})
      await this.speak(id, (v) => v.phrase('farewell')).catch(() => {})
    }
    await this.o.recall.leaveCall(id)
    this.endSession(id, 'leaving')
  }

  async status(id: string) {
    const row = this.o.store.getMeeting(id)
    if (!row) throw new ServiceError('meeting not found', 404)
    const live = await this.o.recall.getBot(id).catch((err: unknown) => ({
      error: err instanceof Error ? err.message : String(err),
    }))
    const session = this.sessions.get(id)
    return {
      meeting: row,
      recall: live,
      active: Boolean(session),
      queue: session?.meeting.queueLength ?? 0,
      events: this.o.store
        .events(id)
        .map((e) => ({ kind: e.kind, at: e.at, data: JSON.parse(e.data) })),
    }
  }

  /** transcript.data from Recall (already signature-verified). */
  onTranscript(evt: TranscriptEvent): void {
    const botId = evt.data.bot.id
    const session = this.ensureSession(botId)
    if (!session) {
      this.o.log.warn({ botId }, 'transcript for unknown or ended meeting; ignored')
      return
    }
    const p = evt.data.data.participant
    const text = wordsToText(evt.data.data.words)
    if (!text) return
    session.meeting.hear({
      speaker: p.name?.trim() || `Participante ${p.id}`,
      text,
      timestamp: Date.now(),
    })
  }

  /** bot.* status webhook (already signature-verified). */
  onStatus(evt: StatusEvent): void {
    const id = evt.data.bot.id
    const code = statusCode(evt)
    if (!this.o.store.getMeeting(id)) return
    const ended = ENDED_STATUSES.has(code)
    this.o.store.setStatus(id, code, ended)
    this.o.store.addEvent(id, 'status', { code, sub_code: evt.data.data?.sub_code ?? null })
    this.o.log.info({ botId: id, code, subCode: evt.data.data?.sub_code }, 'bot status')
    if (ended) this.endSession(id, code)
  }

  /** Stops every live pipeline (server shutdown). Bots stay in their calls until auto-leave. */
  async close(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => s.meeting.idle().catch(() => {})))
    this.sessions.clear()
  }

  private ensureSession(id: string): Session | undefined {
    const existing = this.sessions.get(id)
    if (existing) return existing
    const row = this.o.store.getMeeting(id)
    if (!row || row.ended_at) return undefined

    const meeting = new Meeting({
      botName: this.o.botName,
      prefilter: this.prefilter,
      classify: this.o.classify,
      answer: (q, transcript) => this.o.answer(q, transcript, row.project),
      output: {
        say: (text) => this.speak(id, (v) => v.speak(text), text),
        // Answer details and "queued" notices only go to the chat in "all" mode.
        chat: (md) =>
          this.o.chatMode === 'all'
            ? this.o.recall.sendChat(id, markdownToTeamsChat(md))
            : undefined,
        ack: () => this.speak(id, (v) => v.phrase('ack'), undefined, false),
      },
      onEvent: (e) => this.record(id, e),
    })
    const session = { id, project: row.project, meeting }
    this.sessions.set(id, session)
    return session
  }

  /**
   * Plays TTS audio in the call. Without a voice, falls back to posting the text in the chat.
   * `wait`: hold until playback ends, so the next answer never talks over this one.
   */
  private async speak(
    id: string,
    synth: (v: Voice) => Promise<{ audio: Buffer }>,
    fallbackText?: string,
    wait = true,
  ): Promise<void> {
    if (!this.o.voice) {
      if (fallbackText && this.o.chatMode !== 'off') await this.o.recall.sendChat(id, fallbackText)
      return
    }
    const { audio } = await synth(this.o.voice)
    await this.o.recall.outputAudio(id, audio)
    if (wait) await this.playback(audio)
  }

  private endSession(id: string, status: string): void {
    this.o.store.setStatus(id, status, true)
    this.sessions.delete(id)
  }

  private record(id: string, e: MeetingEvent): void {
    switch (e.type) {
      case 'question':
        this.o.store.addEvent(id, 'question', {
          id: e.question.id,
          askedBy: e.question.askedBy,
          question: e.question.text,
          needsCode: e.question.needsCode,
          gateMs: e.classification.latencyMs,
          gateUsd: e.classification.costUsd,
        })
        break
      case 'skipped':
        if (e.reason === 'not-addressed') {
          this.o.store.addEvent(id, 'gate_rejected', {
            gateMs: e.classification.latencyMs,
            gateUsd: e.classification.costUsd,
          })
        }
        break
      case 'answered': {
        const m = e.result.meta
        this.o.store.addEvent(id, 'answer', {
          id: e.question.id,
          status: e.result.status,
          model: m.model,
          durationMs: m.durationMs,
          costUsd: m.costUsd ?? null,
          toolCalls: m.toolCalls.length,
          denied: m.denied.length,
        })
        break
      }
      case 'error':
        this.o.store.addEvent(id, 'error', {
          message: e.error instanceof Error ? e.error.message : String(e.error),
        })
        this.o.log.error({ botId: id, err: e.error }, 'meeting pipeline error')
        break
      default:
        break
    }
  }
}
