import type { Admission } from '../orchestrator.js'
import type { Store } from '../store.js'

/** Spoken when a limit stops a question (the room hears why, nothing is dropped silently). */
export const LIMIT_PHRASES = {
  questionLimit:
    'Já respondi o máximo de perguntas combinado para esta reunião, então vou ficar só ouvindo daqui pra frente.',
  budget: 'O limite de uso deste mês foi atingido, então não consigo consultar agora. Desculpa!',
} as const

export interface LimitsOptions {
  store: Pick<Store, 'countEvents' | 'monthlyCost'>
  /** Answers per meeting (MAX_QUESTIONS_PER_MEETING). */
  maxQuestionsPerMeeting: number
  /** Anthropic spend per calendar month, UTC (MONTHLY_BUDGET_USD). */
  monthlyBudgetUsd: number
  /**
   * Held back while a question runs (AGENT_MAX_BUDGET_USD: the SDK stops a run past it), so
   * meetings answering at the same time cannot together overshoot the budget.
   */
  reservePerQuestionUsd: number
  now?: () => number
}

export type LimitCheck = { ok: true } | { ok: false; reason: 'question-limit' | 'budget' }

/**
 * MAX_QUESTIONS_PER_MEETING and MONTHLY_BUDGET_USD, enforced before each agent run.
 * Admission is synchronous (check + count + reserve in one step), so concurrent questions in
 * different meetings cannot slip past a limit together.
 */
export class UsageLimits {
  private reserved = 0
  private readonly admitted = new Map<string, number>()
  private readonly now: () => number

  constructor(private readonly o: LimitsOptions) {
    this.now = o.now ?? Date.now
  }

  /** Spend this month plus what in-flight questions may still spend. */
  committedUsd(): number {
    return this.o.store.monthlyCost(this.now()) + this.reserved
  }

  /** True when no new question could be paid for (used to refuse starting a bot). */
  budgetExhausted(): boolean {
    return this.committedUsd() + this.o.reservePerQuestionUsd > this.o.monthlyBudgetUsd
  }

  check(meetingId: string): LimitCheck {
    if (this.answeredIn(meetingId) >= this.o.maxQuestionsPerMeeting) {
      return { ok: false, reason: 'question-limit' }
    }
    if (this.budgetExhausted()) return { ok: false, reason: 'budget' }
    return { ok: true }
  }

  /** Check, then count the question and reserve its budget until `release`. */
  admit(meetingId: string): Admission {
    const c = this.check(meetingId)
    if (!c.ok) {
      return {
        ok: false,
        reason: c.reason,
        spoken: c.reason === 'budget' ? LIMIT_PHRASES.budget : LIMIT_PHRASES.questionLimit,
      }
    }
    this.admitted.set(meetingId, this.answeredIn(meetingId) + 1)
    const reserve = this.o.reservePerQuestionUsd
    this.reserved += reserve
    let released = false
    return {
      ok: true,
      release: () => {
        if (released) return
        released = true
        this.reserved = Math.max(0, this.reserved - reserve)
      },
    }
  }

  /** Forgets a meeting's in-memory count (session ended). */
  forget(meetingId: string): void {
    this.admitted.delete(meetingId)
  }

  /** Answers already given; after a restart, rebuilt from the events table. */
  private answeredIn(meetingId: string): number {
    let n = this.admitted.get(meetingId)
    if (n === undefined) {
      n = this.o.store.countEvents(meetingId, 'answer')
      this.admitted.set(meetingId, n)
    }
    return n
  }
}
