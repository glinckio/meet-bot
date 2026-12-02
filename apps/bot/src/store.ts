import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * Small SQLite store (Node's built-in node:sqlite, no native build). Holds meetings and an
 * event log (status changes, questions, answer metadata). Transcripts are NOT stored.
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

  close(): void {
    this.db.close()
  }
}
