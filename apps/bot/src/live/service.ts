import type { AgentResult } from '../agent/agent.js'
import type { Classifier } from '../gate/classifier.js'
import { NamePrefilter } from '../gate/prefilter.js'
import { type AnswerHooks, Meeting, type MeetingEvent, type Question } from '../orchestrator.js'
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
import { type Voice, WaitNarrator } from '../voice/index.js'
import { AudioQueue } from './audioQueue.js'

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
  answer(
    question: Question,
    transcript: Utterance[],
    project: string,
    hooks: AnswerHooks,
  ): Promise<AgentResult>
  projectExists(project: string): boolean
  log: Logger
  /** Wait for the audio to finish before the next one (ms per byte of 128 kbps mp3). */
  playbackDelay?: (mp3: Buffer) => Promise<void>
  /** Silence before a "só mais um pouquinho" while the agent works. */
  slowFillerMs?: number
  debounceMs?: number
  questionDebounceMs?: number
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
  /** Wall clock when Recall started recording (word timestamps are relative to it). */
  recordingStartedAt?: number
  /** Per-question timing, filled as the question moves through the pipeline. */
  timings: Map<number, Timing>
  /** Everything the bot says in this call goes through here, one clip at a time. */
  audio: AudioQueue
  /** Silence fillers of the question being answered. */
  narrators: Map<number, WaitNarrator>
}

interface Timing {
  /** When the last utterance of the question arrived. */
  lastHeardAt: number
  sttLagMs?: number | undefined
  gateMs: number
  gateDoneAt: number
  agentStartAt?: number
  agentEndAt?: number
  ackSentAt?: number
  firstTextAt?: number
  firstTtsMs?: number
  firstUploadMs?: number
  firstAudioAt?: number
  sentences: number
}

/** Latency of one answered question (ms). "Heard" = transcript of its last words received. */
export interface LatencyBreakdown {
  id: number
  /** End of speech (word timestamp) → transcript received. Needs the recording start. */
  sttLagMs: number | null
  /** Heard → segment closed (silence wait). */
  debounceMs: number
  gateMs: number
  /** Waiting for an earlier answer. */
  queueMs: number
  /** Heard → first filler ("deixa eu ver") sent. */
  ackMs: number | null
  /** Agent start → first sentence of the answer written. */
  firstTextMs: number | null
  /** Agent start → agent done. */
  agentMs: number | null
  /** TTS and upload of the first sentence. */
  ttsMs: number | null
  uploadMs: number | null
  /** Heard → first sentence of the answer sent to the call: the wait people feel. */
  totalMs: number | null
  /** Pieces the answer was spoken in (1 = not streamed). */
  sentences: number
}

/** 128 kbps mp3 → seconds of audio. */
export const mp3Seconds = (mp3: Buffer) => (mp3.length * 8) / 128_000

/** Sends the next clip slightly before this one ends (the upload takes a moment too). */
const PLAYBACK_LEAD_MS = 150

const defaultPlaybackDelay = (mp3: Buffer) =>
  new Promise<void>((r) =>
    setTimeout(r, Math.max(0, Math.min(mp3Seconds(mp3), 60) * 1000 - PLAYBACK_LEAD_MS)),
  )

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
  private readonly sttLag = new WeakMap<object, number>()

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
    // Fillers must be instant when needed: make sure they are cached (paid once, ever).
    this.o.voice
      .warmupFillers()
      .then((credits) => {
        if (credits) this.o.log.info({ credits }, 'fillers synthesized')
      })
      .catch((err: unknown) => this.o.log.warn({ err }, 'filler warmup failed'))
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
      await this.play(id, (v) => v.phrase('farewell')).catch(() => {})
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
    const words = evt.data.data.words
    const text = wordsToText(words)
    if (!text) return
    const now = Date.now()
    const endRel = words.at(-1)?.end_timestamp?.relative
    const sttLagMs =
      session.recordingStartedAt !== undefined && typeof endRel === 'number'
        ? Math.max(0, now - (session.recordingStartedAt + endRel * 1000))
        : undefined
    const utterance = { speaker: p.name?.trim() || `Participante ${p.id}`, text, timestamp: now }
    if (sttLagMs !== undefined) this.sttLag.set(utterance, sttLagMs)
    // Content stays out of the logs: who, how much, and whether the name was heard.
    this.o.log.info(
      {
        botId,
        speaker: utterance.speaker,
        words: words.length,
        name: this.prefilter.match(text).matched,
        sttLagMs,
      },
      'heard',
    )
    session.meeting.hear(utterance)
  }

  /** bot.* status webhook (already signature-verified). */
  onStatus(evt: StatusEvent): void {
    const id = evt.data.bot.id
    const code = statusCode(evt)
    if (!this.o.store.getMeeting(id)) return
    if (code === 'in_call_recording') {
      const s = this.ensureSession(id)
      if (s && s.recordingStartedAt === undefined) s.recordingStartedAt = Date.now()
    }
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
      ...(this.o.debounceMs ? { debounceMs: this.o.debounceMs } : {}),
      ...(this.o.questionDebounceMs ? { questionDebounceMs: this.o.questionDebounceMs } : {}),
      answer: (q, transcript, hooks) => this.o.answer(q, transcript, row.project, hooks),
      output: {
        say: (text, q) => this.sayAnswer(id, text, q),
        // Answer details and "queued" notices only go to the chat in "all" mode.
        chat: (md) =>
          this.o.chatMode === 'all'
            ? this.o.recall.sendChat(id, markdownToTeamsChat(md))
            : undefined,
        ack: (q) => this.startNarrator(id, q.id),
        progress: (q, p) => this.sessions.get(id)?.narrators.get(q.id)?.progress(p.kind),
        done: (q) => this.finishQuestion(id, q.id),
      },
      onEvent: (e) => this.record(id, e),
    })
    const session: Session = {
      id,
      project: row.project,
      meeting,
      timings: new Map(),
      audio: new AudioQueue(
        (audio) => this.o.recall.outputAudio(id, audio),
        (audio) => this.playback(audio),
      ),
      narrators: new Map(),
    }
    this.sessions.set(id, session)
    return session
  }

  /** Queues a clip in the call (played in order, never over another). No voice: nothing. */
  private play(
    id: string,
    synth: (v: Voice) => Promise<{ audio: Buffer }>,
    onSent?: () => void,
  ): Promise<void> {
    const session = this.sessions.get(id)
    if (!this.o.voice || !session) return Promise.resolve()
    const audio = synth(this.o.voice).then((r) => r.audio)
    return session.audio.enqueue(audio, onSent)
  }

  /** Acknowledges the question and keeps the silence filled until the answer starts. */
  private startNarrator(id: string, qid: number): Promise<void> {
    const session = this.sessions.get(id)
    if (!session || !this.o.voice) return Promise.resolve()
    const narrator = new WaitNarrator({
      say: (text) =>
        this.play(
          id,
          (v) => v.speak(text),
          () => {
            const t = session.timings.get(qid)
            if (t && t.ackSentAt === undefined) t.ackSentAt = Date.now()
          },
        ),
      isQuiet: () => session.audio.quiet,
      ...(this.o.slowFillerMs ? { slowAfterMs: this.o.slowFillerMs } : {}),
    })
    session.narrators.set(qid, narrator)
    return narrator.start()
  }

  /** One piece (sentence) of an answer. Without a voice it goes to the chat, if enabled. */
  private sayAnswer(id: string, text: string, q?: Question): Promise<void> {
    if (!this.o.voice) {
      return this.o.chatMode !== 'off' ? this.o.recall.sendChat(id, text) : Promise.resolve()
    }
    const session = this.sessions.get(id)
    const t = q ? session?.timings.get(q.id) : undefined
    if (q) session?.narrators.get(q.id)?.answerStarted()
    const first = t !== undefined && t.firstTextAt === undefined
    const started = Date.now()
    if (t) {
      t.sentences++
      if (first) t.firstTextAt = started
    }
    let synthDone = started
    return this.play(
      id,
      async (v) => {
        const r = await v.speak(text)
        synthDone = Date.now()
        if (t && first) t.firstTtsMs = synthDone - started
        return r
      },
      () => {
        if (t && first) {
          t.firstAudioAt = Date.now()
          t.firstUploadMs = t.firstAudioAt - synthDone
        }
      },
    )
  }

  /** Answer delivered: stop the fillers and record how long each step took. */
  private finishQuestion(id: string, qid: number): void {
    const session = this.sessions.get(id)
    if (!session) return
    session.narrators.get(qid)?.stop()
    session.narrators.delete(qid)
    const t = session.timings.get(qid)
    session.timings.delete(qid)
    if (!t) return
    const agentStart = t.agentStartAt ?? t.gateDoneAt
    const since = (from: number, to: number | undefined) => (to === undefined ? null : to - from)
    const latency: LatencyBreakdown = {
      id: qid,
      sttLagMs: t.sttLagMs ?? null,
      debounceMs: Math.max(0, t.gateDoneAt - t.gateMs - t.lastHeardAt),
      gateMs: t.gateMs,
      queueMs: Math.max(0, agentStart - t.gateDoneAt),
      ackMs: since(t.lastHeardAt, t.ackSentAt),
      firstTextMs: since(agentStart, t.firstTextAt),
      agentMs: since(agentStart, t.agentEndAt),
      ttsMs: t.firstTtsMs ?? null,
      uploadMs: t.firstUploadMs ?? null,
      totalMs: since(t.lastHeardAt, t.firstAudioAt),
      sentences: t.sentences,
    }
    this.o.store.addEvent(id, 'latency', latency)
    this.o.log.info({ botId: id, ...latency }, 'answer latency')
  }

  private endSession(id: string, status: string): void {
    for (const n of this.sessions.get(id)?.narrators.values() ?? []) n.stop()
    this.o.store.setStatus(id, status, true)
    this.sessions.delete(id)
  }

  private record(id: string, e: MeetingEvent): void {
    switch (e.type) {
      case 'question': {
        const last = e.source.at(-1)
        this.sessions.get(id)?.timings.set(e.question.id, {
          lastHeardAt: last?.timestamp ?? e.question.at,
          sttLagMs: last ? this.sttLag.get(last) : undefined,
          gateMs: e.classification.latencyMs,
          gateDoneAt: Date.now(),
          sentences: 0,
        })
        this.o.store.addEvent(id, 'question', {
          id: e.question.id,
          askedBy: e.question.askedBy,
          question: e.question.text,
          needsCode: e.question.needsCode,
          gateMs: e.classification.latencyMs,
          gateUsd: e.classification.costUsd,
        })
        break
      }
      case 'answering': {
        const s = this.sessions.get(id)
        const t = s?.timings.get(e.question.id)
        if (t) t.agentStartAt = Date.now()
        break
      }
      case 'skipped':
        if (e.reason === 'not-addressed') {
          this.o.store.addEvent(id, 'gate_rejected', {
            gateMs: e.classification.latencyMs,
            gateUsd: e.classification.costUsd,
          })
        }
        break
      case 'answered': {
        const s = this.sessions.get(id)
        const t = s?.timings.get(e.question.id)
        if (t) t.agentEndAt = Date.now()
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
