import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * Small SQLite store (Node's built-in node:sqlite, no native build). Holds meetings and an
 * event log (status changes, questions, answer metadata), webhook delivery ids (dedup) and the
 * monthly spend total. Transcripts are NOT stored. Retention: see retention.ts.
 */

export interface MeetingRow {
  id: string
  meeting_url: string
  project: string
  status: string
  created_at: number
  updated_at: number
  ended_at: number | null
}

export interface EventRow {
  id: number
  meeting_id: string
  kind: string
  data: string
  at: number
}

/** "2026-12" for any instant in December 2026 (UTC). */
export const monthKey = (at: number) => new Date(at).toISOString().slice(0, 7)

export class Store {
  private readonly db: DatabaseSync

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS meetings (
        id TEXT PRIMARY KEY,
        meeting_url TEXT NOT NULL,
        project TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        ended_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        meeting_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        data TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_meeting ON events (meeting_id, at);
      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        id TEXT PRIMARY KEY,
        received_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS webhook_deliveries_at ON webhook_deliveries (received_at);
      CREATE TABLE IF NOT EXISTS usage_monthly (
        month TEXT PRIMARY KEY,
        cost_usd REAL NOT NULL DEFAULT 0
      );
    `)
  }

  createMeeting(m: { id: string; meetingUrl: string; project: string; status: string }): void {
    const now = Date.now()
    this.db
      .prepare(
        'INSERT INTO meetings (id, meeting_url, project, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(m.id, m.meetingUrl, m.project, m.status, now, now)
  }

  getMeeting(id: string): MeetingRow | undefined {
    return this.db.prepare('SELECT * FROM meetings WHERE id = ?').get(id) as MeetingRow | undefined
  }

  listMeetings(limit = 20): MeetingRow[] {
    return this.db
      .prepare('SELECT * FROM meetings ORDER BY created_at DESC LIMIT ?')
      .all(limit) as unknown as MeetingRow[]
  }

  setStatus(id: string, status: string, ended = false): void {
    const now = Date.now()
    this.db
      .prepare(
        'UPDATE meetings SET status = ?, updated_at = ?, ended_at = CASE WHEN ? THEN COALESCE(ended_at, ?) ELSE ended_at END WHERE id = ?',
      )
      .run(status, now, ended ? 1 : 0, now, id)
  }

  addEvent(meetingId: string, kind: string, data: unknown): void {
    this.db
      .prepare('INSERT INTO events (meeting_id, kind, data, at) VALUES (?, ?, ?, ?)')
      .run(meetingId, kind, JSON.stringify(data ?? null), Date.now())
  }

  events(meetingId: string, limit = 200): EventRow[] {
    return this.db
      .prepare('SELECT * FROM events WHERE meeting_id = ? ORDER BY id LIMIT ?')
      .all(meetingId, limit) as unknown as EventRow[]
  }

  /** Number of events of one kind in a meeting (e.g. answers given, for the per-meeting cap). */
  countEvents(meetingId: string, kind: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM events WHERE meeting_id = ? AND kind = ?')
      .get(meetingId, kind) as { n: number }
    return Number(row.n)
  }

  /**
   * Records a webhook delivery id. True the first time; false for a repeat (a Recall retry or a
   * replayed delivery), which must not be processed again. Survives restarts.
   */
  claimWebhook(id: string, at = Date.now()): boolean {
    const r = this.db
      .prepare('INSERT OR IGNORE INTO webhook_deliveries (id, received_at) VALUES (?, ?)')
      .run(id, at)
    return Number(r.changes) === 1
  }

  /** Forgets a delivery whose processing failed, so Recall's retry is processed. */
  releaseWebhook(id: string): void {
    this.db.prepare('DELETE FROM webhook_deliveries WHERE id = ?').run(id)
  }

  /** Adds spend to the month's ledger (no personal data; kept beyond event retention). */
  addUsage(costUsd: number, at = Date.now()): void {
    if (!Number.isFinite(costUsd) || costUsd <= 0) return
    this.db
      .prepare(
        'INSERT INTO usage_monthly (month, cost_usd) VALUES (?, ?) ON CONFLICT(month) DO UPDATE SET cost_usd = cost_usd + excluded.cost_usd',
      )
      .run(monthKey(at), costUsd)
  }

  /** Spend recorded for the calendar month (UTC) containing `at`. */
  monthlyCost(at = Date.now()): number {
    const row = this.db
      .prepare('SELECT cost_usd FROM usage_monthly WHERE month = ?')
      .get(monthKey(at))
    return row ? Number((row as { cost_usd: number }).cost_usd) : 0
  }

  /**
   * Retention: deletes meetings that ended before `cutoff` together with their events, events
   * of meetings that never reported an end and were created before `cutoff` (the bot cannot
   * still be in the call: Recall caps call time), and webhook delivery ids older than
   * `webhookCutoff`. Meetings in `keep` (live sessions) are never touched. One transaction.
   */
  purgeExpired(opts: { cutoff: number; webhookCutoff: number; keep?: Iterable<string> }): {
    meetings: number
    events: number
    webhooks: number
  } {
    const keep = [...(opts.keep ?? [])]
    const notKept = keep.length ? ` AND id NOT IN (${keep.map(() => '?').join(',')})` : ''
    const expired = `SELECT id FROM meetings WHERE (
        (ended_at IS NOT NULL AND ended_at < ?) OR (ended_at IS NULL AND created_at < ?)
      )${notKept}`
    const args = [opts.cutoff, opts.cutoff, ...keep]
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const events = this.db
        .prepare(`DELETE FROM events WHERE meeting_id IN (${expired})`)
        .run(...args).changes
      const meetings = this.db
        .prepare(`DELETE FROM meetings WHERE id IN (${expired})`)
        .run(...args).changes
      const webhooks = this.db
        .prepare('DELETE FROM webhook_deliveries WHERE received_at < ?')
        .run(opts.webhookCutoff).changes
      this.db.exec('COMMIT')
      return { meetings: Number(meetings), events: Number(events), webhooks: Number(webhooks) }
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  close(): void {
    this.db.close()
  }
}
