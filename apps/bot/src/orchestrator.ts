import { type AgentProgress, type AgentResult, FALLBACK } from './agent/agent.js'
import { unsaidRemainder } from './agent/stream.js'
import type { Classifier, ClassifyResult } from './gate/classifier.js'
import { type NamePrefilter, normalizeText } from './gate/prefilter.js'
import { TranscriptBuffer, type Utterance } from './transcript/buffer.js'

export interface Question {
  id: number
  askedBy: string
  /** Self-contained question, rewritten by the classifier. */
  text: string
  /** What was actually said (debounced segment). */
  heard: string
  needsCode: boolean
  /** ms since epoch, when the speaker started the segment. */
  at: number
}

export type MeetingEvent =
  | { type: 'skipped'; reason: 'no-name'; speaker: string; text: string; source: Utterance[] }
  | {
      type: 'skipped'
      reason: 'not-addressed'
      speaker: string
      text: string
      source: Utterance[]
      classification: ClassifyResult
    }
  | { type: 'question'; question: Question; source: Utterance[]; classification: ClassifyResult }
  | { type: 'queued'; question: Question; position: number }
  | { type: 'answering'; question: Question }
  | { type: 'answered'; question: Question; result: AgentResult }
  | { type: 'limited'; question: Question; reason: LimitReason }
  | { type: 'error'; error: unknown }

export type LimitReason = 'question-limit' | 'budget' | 'unavailable'

/** Decision of `MeetingDeps.admit` for one question about to be answered. */
export type Admission =
  | { ok: true; release?: () => void }
  | { ok: false; reason: LimitReason; spoken: string }

export interface MeetingOutput {
  /**
   * Speak in the meeting (TTS). Answers arrive sentence by sentence and are not awaited one by
   * one: the output must play them in call order, never over each other.
   */
  say(text: string, question?: Question): Promise<void> | void
  /** Post markdown in the meeting chat. */
  chat(markdown: string): Promise<void> | void
  /**
   * Short pre-recorded "let me check" played as soon as the agent starts, so the room knows it
   * was heard. Not awaited: it must never delay the answer.
   */
  ack?(question: Question): Promise<void> | void
  /** The agent started a tool (to fill the silence with "checking the rules…"). */
  progress?(question: Question, progress: AgentProgress): void
  /** The answer for `question` is done (spoken or failed): stop any filler. */
  done?(question: Question): void
}

export interface AnswerHooks {
  onProgress(progress: AgentProgress): void
  /** One whole sentence of the spoken answer, as soon as the agent writes it. */
  onSpeech(sentence: string): void
}

export interface MeetingDeps {
  botName: string
  prefilter: NamePrefilter
  classify: Classifier
  answer(question: Question, transcript: Utterance[], hooks: AnswerHooks): Promise<AgentResult>
  output: MeetingOutput
  /**
   * Usage limits, checked right before a question reaches the agent (one question at a time,
   * so checks cannot race within a meeting). A refusal is spoken, never dropped silently.
   * `release` runs once the answer is done (e.g. to free a budget reservation).
   */
  admit?: (question: Question) => Admission
  onEvent?: (event: MeetingEvent) => void
  /** Silence from the same speaker before their words are considered a full utterance. */
  debounceMs?: number
  /** Shorter wait when the last chunk already ends like a question ("…?"). */
  questionDebounceMs?: number
  /** Lines of earlier context the classifier gets to resolve references. */
  contextLines?: number
  /** How much transcript the agent gets with each question. */
  answerContextMs?: number
  transcriptWindowMs?: number
}

export const DEFAULT_DEBOUNCE_MS = 900
export const DEFAULT_QUESTION_DEBOUNCE_MS = 400

interface Segment {
  speaker: string
  parts: Utterance[]
  timer?: ReturnType<typeof setTimeout>
}

/**
 * One meeting: transcript buffer → debounce per speaker → name pre-filter → LLM gate → queue →
 * agent → output. Answers one question at a time; later ones wait in line (and the chat says so).
 */
export class Meeting {
  readonly transcript: TranscriptBuffer
  private readonly pending = new Map<string, Segment>()
  private readonly queue: Question[] = []
  private readonly inflight = new Set<Promise<void>>()
  private readonly botKey: string
  private busy = false
  private nextId = 1
  /** Gate decisions run in parallel but are applied in the order things were said. */
  private gateChain: Promise<void> = Promise.resolve()

  constructor(private readonly deps: MeetingDeps) {
    this.transcript = new TranscriptBuffer(deps.transcriptWindowMs)
    this.botKey = normalizeText(deps.botName)
  }

  /** Feed one finalized transcript chunk. */
  hear(u: Utterance): void {
    if (u.isBot || normalizeText(u.speaker) === this.botKey) {
      // The bot's own voice: keep it as context, never gate it.
      this.transcript.add({ ...u, isBot: true })
      return
    }
    if (!u.text.trim()) return
    this.transcript.add(u)
    // Arrived too late to act on (a delayed delivery): context for later answers only.
    if (u.contextOnly) return

    // Someone else started talking: whoever was talking before is done.
    for (const speaker of [...this.pending.keys()]) {
      if (speaker !== u.speaker) this.finalize(speaker)
    }

    let seg = this.pending.get(u.speaker)
    if (!seg) {
      seg = { speaker: u.speaker, parts: [] }
      this.pending.set(u.speaker, seg)
    }
    seg.parts.push(u)
    clearTimeout(seg.timer)
    const wait = /\?\s*$/.test(u.text)
      ? (this.deps.questionDebounceMs ?? DEFAULT_QUESTION_DEBOUNCE_MS)
      : (this.deps.debounceMs ?? DEFAULT_DEBOUNCE_MS)
    seg.timer = setTimeout(() => this.finalize(u.speaker), wait)
  }

  /** Close every open segment now (end of meeting, or tests). */
  flush(): void {
    for (const speaker of [...this.pending.keys()]) this.finalize(speaker)
  }

  /** Resolves when nothing is pending: segments gated, queue empty, answers delivered. */
  async idle(): Promise<void> {
    this.flush()
    while (this.inflight.size) await Promise.all([...this.inflight])
  }

  get queueLength(): number {
    return this.queue.length
  }

  private emit(e: MeetingEvent): void {
    this.deps.onEvent?.(e)
  }

  private track(p: Promise<void>): void {
    const t: Promise<void> = p
      .catch((error: unknown) => this.emit({ type: 'error', error }))
      .then(() => {
        this.inflight.delete(t)
      })
    this.inflight.add(t)
  }

  private finalize(speaker: string): void {
    const seg = this.pending.get(speaker)
    if (!seg) return
    this.pending.delete(speaker)
    clearTimeout(seg.timer)
    const decided = this.gate(seg)
    const previous = this.gateChain
    const ordered = (async () => {
      const apply = await decided
      await previous
      await apply?.()
    })()
    // A failed segment must not block the ones after it (its error is reported by track()).
    this.gateChain = ordered.catch(() => {})
    this.track(ordered)
  }

  /** Classifies a segment; resolves to the step that acts on the decision (run in order). */
  private async gate(seg: Segment): Promise<(() => Promise<void>) | undefined> {
    // Chunks may arrive out of order: join them in the order they were said (stable sort).
    const parts = [...seg.parts].sort((a, b) => a.timestamp - b.timestamp)
    const first = parts[0]
    if (!first) return
    const text = parts.map((p) => p.text).join(' ')
    const base = { speaker: seg.speaker, text, source: seg.parts }

    // Cheap local check first: no name, no LLM call.
    if (!this.deps.prefilter.match(text).matched) {
      this.emit({ type: 'skipped', reason: 'no-name', ...base })
      return
    }

    // Context is taken now, before anything said later can leak in.
    const context = this.transcript.last(this.deps.contextLines ?? 8, first.timestamp)
    const classification = await this.deps.classify({ speaker: seg.speaker, text, context })
    const questionText = classification.question.trim()
    if (!classification.addressed || !questionText) {
      this.emit({ type: 'skipped', reason: 'not-addressed', ...base, classification })
      return
    }

    return async () => {
      const question: Question = {
        id: this.nextId++,
        askedBy: seg.speaker,
        text: questionText,
        heard: text,
        needsCode: classification.needs_code,
        at: first.timestamp,
      }
      this.emit({ type: 'question', question, source: seg.parts, classification })
      await this.enqueue(question)
    }
  }

  private async enqueue(question: Question): Promise<void> {
    this.queue.push(question)
    if (this.busy) {
      this.emit({ type: 'queued', question, position: this.queue.length })
      await this.deps.output.chat(
        `Anotei a pergunta de ${question.askedBy}. Respondo assim que terminar a anterior.`,
      )
      return
    }
    this.track(this.pump())
  }

  private async pump(): Promise<void> {
    this.busy = true
    try {
      for (let q = this.queue.shift(); q; q = this.queue.shift()) {
        await this.handle(q)
      }
    } finally {
      this.busy = false
    }
  }

  private async handle(question: Question): Promise<void> {
    const { output } = this.deps
    let admission: Admission = { ok: true }
    try {
      admission = this.deps.admit?.(question) ?? admission
    } catch (error) {
      // A broken limit check must not answer for free nor lose the question: refuse politely.
      this.emit({ type: 'error', error })
      admission = { ok: false, reason: 'unavailable', spoken: FALLBACK.error }
    }
    if (!admission.ok) {
      this.emit({ type: 'limited', question, reason: admission.reason })
      try {
        await output.say(admission.spoken, question)
      } catch (error) {
        this.emit({ type: 'error', error })
      }
      output.done?.(question)
      return
    }
    try {
      await this.answerAdmitted(question)
    } finally {
      admission.release?.()
    }
  }

  private async answerAdmitted(question: Question): Promise<void> {
    this.emit({ type: 'answering', question })
    const { output } = this.deps
    const quietly = (fn: () => unknown) => {
      Promise.resolve()
        .then(fn)
        .catch((error: unknown) => this.emit({ type: 'error', error }))
    }
    if (output.ack) quietly(() => output.ack?.(question))

    // Sentences are handed to the output as they come; it plays them in order.
    const speaking: Promise<unknown>[] = []
    let streamed = ''
    const say = (text: string) => {
      streamed += (streamed ? ' ' : '') + text
      speaking.push(
        Promise.resolve()
          .then(() => output.say(text, question))
          .catch((error: unknown) => this.emit({ type: 'error', error })),
      )
    }

    const context = this.transcript.recent(this.deps.answerContextMs ?? 2 * 60_000)
    let result: AgentResult
    try {
      result = await this.deps.answer(question, context, {
        onProgress: (p) => quietly(() => output.progress?.(question, p)),
        onSpeech: say,
      })
    } catch (error) {
      // The agent should never throw, but one bad question must not stall the queue.
      this.emit({ type: 'error', error })
      if (!streamed) say(FALLBACK.error)
      await Promise.all(speaking)
      output.done?.(question)
      return
    }
    this.emit({ type: 'answered', question, result })

    const { spoken, chat } = result.answer
    const rest = unsaidRemainder(spoken, streamed)
    if (rest) say(rest)
    await Promise.all(speaking)
    output.done?.(question)
    this.transcript.add({
      speaker: this.deps.botName,
      text: streamed || spoken,
      timestamp: Date.now(),
      isBot: true,
    })
    if (chat) await output.chat(`**${question.askedBy}:** ${question.text}\n\n${chat}`)
  }
}
