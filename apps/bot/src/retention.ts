import { metrics } from './metrics.js'
import { safeErrorMessage } from './redact.js'
import type { Store } from './store.js'

/**
 * TRANSCRIPT_RETENTION_DAYS, enforced. What MeetBot keeps about a meeting (the meeting row,
 * and its events: question text, who asked, answer metadata, errors) and the synthesized
 * answer audio in the TTS cache are deleted once the meeting is older than the retention
 * period. Live meetings are never touched. Kept: the monthly spend total (no personal data,
 * needed for MONTHLY_BUDGET_USD) and the fixed phrases/fillers audio.
 * Transcripts themselves are never written to disk (memory only, a few minutes).
 */

/** Delivery ids must outlive Recall's retry schedule (about a day) to catch late retries. */
export const WEBHOOK_DEDUP_TTL_MS = 3 * 24 * 60 * 60_000
export const RETENTION_INTERVAL_MS = 60 * 60_000
const DAY_MS = 24 * 60 * 60_000

export interface RetentionLogger {
  info(obj: object, msg?: string): void
  error(obj: object, msg?: string): void
}

export interface RetentionOptions {
  store: Pick<Store, 'purgeExpired'>
  days: number
  /** Meetings with a live pipeline (never purged). */
  activeIds: () => Iterable<string>
  /** TTS disk cache cleanup (answers older than the cutoff). */
  purgeAudio?: (olderThan: number) => Promise<number>
  log: RetentionLogger
  now?: () => number
}

export interface RetentionResult {
  meetings: number
  events: number
  webhooks: number
  audio: number
}

/** One cleanup pass. Never throws: failures are logged and counted. */
export async function runRetention(o: RetentionOptions): Promise<RetentionResult | undefined> {
  const now = (o.now ?? Date.now)()
  const cutoff = now - o.days * DAY_MS
  try {
    const db = o.store.purgeExpired({
      cutoff,
      webhookCutoff: now - WEBHOOK_DEDUP_TTL_MS,
      keep: o.activeIds(),
    })
    let audio = 0
    try {
      audio = (await o.purgeAudio?.(cutoff)) ?? 0
    } catch (err) {
      metrics.inc('retention_failures_total', { target: 'audio' })
      o.log.error({ error: safeErrorMessage(err) }, 'retention: audio cache cleanup failed')
    }
    const result = { ...db, audio }
    metrics.inc('retention_runs_total')
    metrics.inc('retention_deleted_total', { target: 'meetings' }, db.meetings)
    metrics.inc('retention_deleted_total', { target: 'events' }, db.events)
    if (db.meetings || db.events || db.webhooks || audio) {
      o.log.info({ ...result, days: o.days }, 'retention cleanup')
    }
    return result
  } catch (err) {
    metrics.inc('retention_failures_total', { target: 'database' })
    o.log.error({ error: safeErrorMessage(err) }, 'retention cleanup failed')
    return undefined
  }
}

/** Runs now and then every `intervalMs`. Returns a stop function. Timer does not hold the process. */
export function scheduleRetention(
  o: RetentionOptions,
  intervalMs = RETENTION_INTERVAL_MS,
): () => void {
  let running = false
  const tick = () => {
    if (running) return
    running = true
    void runRetention(o).finally(() => {
      running = false
    })
  }
  tick()
  const timer = setInterval(tick, intervalMs)
  timer.unref()
  return () => clearInterval(timer)
}
