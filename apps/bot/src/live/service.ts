import { AnthropicError } from '@anthropic-ai/sdk'
import type { AgentResult } from '../agent/agent.js'
import type { Classifier } from '../gate/classifier.js'
import { NamePrefilter } from '../gate/prefilter.js'
import { metrics } from '../metrics.js'
import { type AnswerHooks, Meeting, type MeetingEvent, type Question } from '../orchestrator.js'
import { markdownToTeamsChat } from '../recall/chat.js'
import type { CreateBotInput, RecallBot } from '../recall/client.js'
import { RecallError } from '../recall/client.js'
import {
  ENDED_STATUSES,
  type StatusEvent,
  segmentKey,
  sourceTime,
  statusCode,
  type TranscriptEvent,
  wordsToText,
} from '../recall/events.js'
import { safeErrorMessage } from '../redact.js'
import type { MeetingRow, Store } from '../store.js'
import type { Utterance } from '../transcript/buffer.js'
import { type Voice, WaitNarrator } from '../voice/index.js'
import { TtsError } from '../voice/tts.js'
import { AudioQueue } from './audioQueue.js'
import type { UsageLimits } from './limits.js'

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
  /** Per-meeting question cap and monthly budget. Absent: no limits (tests, CLIs). */
  limits?: UsageLimits
  /**
   * A segment said longer ago than this (source time) when it arrives is kept as context but
   * not treated as a question: answering a minutes-old question would confuse the room.
   */
  staleAfterMs?: number
}

/** Delivered later than this after being said: context only. */
export const DEFAULT_STALE_AFTER_MS = 2 * 60_000
/** Recent segment identities kept per meeting to drop re-sent duplicates. */
const SEEN_SEGMENTS = 500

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
  /** Identities of recent segments (insertion-ordered), to drop duplicates. */
  seen: Set<string>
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

/** Coarse origin of a pipeline error, for logs and metrics. */
export function errorStage(err: unknown): 'tts' | 'recall' | 'gate' | 'pipeline' {
  if (err instanceof TtsError) return 'tts'
  if (err instanceof RecallError) return 'recall'
  // Anthropic SDK errors: the classifier is the only direct Messages API caller here.
  if (err instanceof AnthropicError) return 'gate'
  return 'pipeline'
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

  /** Ids of meetings with a live pipeline in this process (never purged by retention). */
  activeIds(): string[] {
    return [...this.sessions.keys()]
  }

  async start(input: { meetingUrl: string; project: string }): Promise<MeetingRow> {
    if (!this.o.voice) throw new ServiceError('voice (ElevenLabs) is not configured', 503)
    if (!this.o.projectExists(input.project)) {
      throw new ServiceError(`unknown project "${input.project}"`, 400)
    }
    // No point joining a call only to refuse every question.
    if (this.o.limits?.budgetExhausted()) {
      metrics.inc('limit_exhausted_total', { reason: 'budget', at: 'start' })
      this.o.log.warn({}, 'monthly budget exhausted: bot not started')
      throw new ServiceError('monthly budget exhausted (MONTHLY_BUDGET_USD)', 429)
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
    try {
      this.o.store.createMeeting({
        id: bot.id,
        meetingUrl: input.meetingUrl,
        project: input.project,
        status: bot.status ?? 'requested',
      })
      this.o.store.addEvent(bot.id, 'created', { project: input.project })
    } catch (err) {
      // Without its row the bot's webhooks would all be ignored: take it out of the call.
      metrics.inc('errors_total', { stage: 'store' })
      this.o.log.error(
        { botId: bot.id, error: safeErrorMessage(err) },
        'could not record meeting; removing bot',
      )
      await this.o.recall.leaveCall(bot.id).catch(() => {})
      throw new ServiceError('could not record the meeting', 500)
    }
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
    const started = performance.now()
    const botId = evt.data.bot.id
    const session = this.ensureSession(botId)
    if (!session) {
      metrics.inc('transcript_ignored_total', { reason: 'no-session' })
      this.o.log.warn({ botId }, 'transcript for unknown or ended meeting; ignored')
      return
    }
    const p = evt.data.data.participant
    const words = evt.data.data.words
    const text = wordsToText(words)
    if (!text) return

    // The same segment re-sent under a new delivery id (provider/Recall retry): drop it.
    const key = segmentKey(evt)
    if (key !== undefined) {
      if (session.seen.has(key)) {
        metrics.inc('transcript_duplicate_total')
        this.o.log.info({ botId }, 'duplicate transcript segment ignored')
        return
      }
      session.seen.add(key)
      if (session.seen.size > SEEN_SEGMENTS) {
        session.seen.delete(session.seen.values().next().value as string)
      }
    }

    const now = Date.now()
    const endAt = sourceTime(words.at(-1)?.end_timestamp, session.recordingStartedAt)
    const startAt = sourceTime(words[0]?.start_timestamp, session.recordingStartedAt) ?? endAt
    const sttLagMs = endAt !== undefined ? Math.max(0, now - endAt) : undefined
    // Order by when it was said (clamped: a skewed clock must not put speech in the future).
    const timestamp = startAt !== undefined ? Math.min(startAt, now) : now
    // Only judged on our own clock (recording offset): with Recall's absolute time alone, a
    // clock skew could make every segment look late and silence the bot.
    const endRel = words.at(-1)?.end_timestamp?.relative
    const stale =
      session.recordingStartedAt !== undefined &&
      typeof endRel === 'number' &&
      now - (session.recordingStartedAt + endRel * 1000) >
        (this.o.staleAfterMs ?? DEFAULT_STALE_AFTER_MS)
    const utterance: Utterance = {
      speaker: p.name?.trim() || `Participante ${p.id}`,
      text,
      timestamp,
      receivedAt: now,
      ...(stale ? { contextOnly: true } : {}),
    }
    if (sttLagMs !== undefined) this.sttLag.set(utterance, sttLagMs)
    if (stale) metrics.inc('transcript_stale_total')
    metrics.inc('transcript_segments_total')
    if (sttLagMs !== undefined) metrics.observe('transcript_stt_lag_ms', sttLagMs)
    // Content and names stay out of the logs: how much, and whether the name was heard.
    this.o.log.info(
      {
        botId,
        words: words.length,
        name: this.prefilter.match(text).matched,
        sttLagMs,
        ...(stale ? { stale: true } : {}),
      },
      'heard',
    )
    session.meeting.hear(utterance)
    metrics.observe('transcript_processing_ms', performance.now() - started)
  }

  /** bot.* status webhook (already signature-verified). */
  onStatus(evt: StatusEvent): void {
    const id = evt.data.bot.id
    const code = statusCode(evt)
    const row = this.o.store.getMeeting(id)
    if (!row) return
    const ended = ENDED_STATUSES.has(code)
    if (row.ended_at && !ended) {
      // A late or out-of-order delivery must not bring an ended meeting back.
      metrics.inc('webhook_late_status_total')
      this.o.log.info({ botId: id, code }, 'status after meeting ended; ignored')
      return
    }
    if (code === 'in_call_recording') {
      const s = this.ensureSession(id)
      if (s && s.recordingStartedAt === undefined) s.recordingStartedAt = Date.now()
    }
    this.o.store.setStatus(id, code, ended)
    this.o.store.addEvent(id, 'status', { code, sub_code: evt.data.data?.sub_code ?? null })
    this.o.log.info({ botId: id, code, subCode: evt.data.data?.sub_code }, 'bot status')
    if (ended) this.endSession(id, code)
  }

  /**
   * First delivery of webhook `id`? Persisted, so retries after a restart are caught too. If the
   * database fails, the delivery is processed (it is signed and fresh) and the failure logged:
   * a duplicate is cheaper than losing a question.
   */
  claimWebhook(id: string): boolean {
    try {
      return this.o.store.claimWebhook(id)
    } catch (err) {
      metrics.inc('errors_total', { stage: 'store' })
      this.o.log.error({ webhookId: id, error: safeErrorMessage(err) }, 'webhook dedup unavailable')
      return true
    }
  }

  releaseWebhook(id: string): void {
    try {
      this.o.store.releaseWebhook(id)
    } catch (err) {
      metrics.inc('errors_total', { stage: 'store' })
      this.o.log.error({ webhookId: id, error: safeErrorMessage(err) }, 'webhook release failed')
    }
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
      ...(this.o.limits ? { admit: () => (this.o.limits as UsageLimits).admit(id) } : {}),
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
      seen: new Set(),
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
    this.sessions.delete(id)
    this.o.limits?.forget(id)
    this.o.store.setStatus(id, status, true)
  }

  /**
   * Telemetry for one pipeline event. Never throws: a database or logging failure must not
   * break the question being handled (the pipeline calls this synchronously).
   */
  private record(id: string, e: MeetingEvent): void {
    try {
      this.recordUnsafe(id, e)
    } catch (err) {
      metrics.inc('errors_total', { stage: 'store' })
      try {
        this.o.log.error(
          { botId: id, event: e.type, error: safeErrorMessage(err) },
          'could not record meeting event',
        )
      } catch {
        // nothing left to do
      }
    }
  }

  /** Charges known Anthropic spend to the monthly ledger (budget enforcement). */
  private charge(costUsd: number | undefined): void {
    if (costUsd) this.o.store.addUsage(costUsd)
  }

  private recordUnsafe(id: string, e: MeetingEvent): void {
    switch (e.type) {
      case 'question': {
        const last = e.source.at(-1)
        metrics.inc('questions_total')
        metrics.observe('gate_ms', e.classification.latencyMs, { result: 'addressed' })
        this.charge(e.classification.costUsd)
        this.sessions.get(id)?.timings.set(e.question.id, {
          // "Heard" = when its last words reached the server (not when they were said).
          lastHeardAt: last?.receivedAt ?? last?.timestamp ?? e.question.at,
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
          metrics.observe('gate_ms', e.classification.latencyMs, { result: 'not-addressed' })
          this.charge(e.classification.costUsd)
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
        metrics.inc('agent_runs_total', { status: e.result.status })
        metrics.observe('agent_ms', m.durationMs, { status: e.result.status })
        if (m.errorKind) metrics.inc('agent_errors_total', { kind: m.errorKind })
        if (m.unverifiedSources?.length) {
          metrics.inc('agent_unverified_sources_total', undefined, m.unverifiedSources.length)
        }
        this.charge(m.costUsd)
        this.o.store.addEvent(id, 'answer', {
          id: e.question.id,
          status: e.result.status,
          model: m.model,
          durationMs: m.durationMs,
          costUsd: m.costUsd ?? null,
          toolCalls: m.toolCalls.length,
          denied: m.denied.length,
          // Verified references only; what failed verification is kept apart, never as evidence.
          sources: e.result.answer.sources,
          ...(m.unverifiedSources?.length ? { unverifiedSources: m.unverifiedSources } : {}),
          ...(m.errorKind ? { errorKind: m.errorKind } : {}),
        })
        if (e.result.status !== 'ok') {
          this.o.log.warn(
            {
              botId: id,
              question: e.question.id,
              status: e.result.status,
              errorKind: m.errorKind,
              error: m.error ? safeErrorMessage(m.error) : undefined,
              durationMs: m.durationMs,
            },
            'agent did not answer',
          )
        }
        break
      }
      case 'limited':
        metrics.inc('limit_exhausted_total', { reason: e.reason })
        this.o.store.addEvent(id, 'limited', { id: e.question.id, reason: e.reason })
        this.o.log.warn({ botId: id, question: e.question.id, reason: e.reason }, 'limit reached')
        break
      case 'error': {
        const stage = errorStage(e.error)
        const message = safeErrorMessage(e.error)
        metrics.inc('errors_total', { stage })
        if (stage === 'tts') metrics.inc('tts_failures_total')
        // Logged before storing: if the database is what failed, the log still has it.
        this.o.log.error({ botId: id, stage, error: message }, 'meeting pipeline error')
        this.o.store.addEvent(id, 'error', { stage, message })
        break
      }
      default:
        break
    }
  }
}
