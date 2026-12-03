export interface Utterance {
  speaker: string
  text: string
  /** ms since epoch: when it was said (source time when known, else when it arrived). */
  timestamp: number
  /** ms since epoch when the transcript reached the server (latency metrics). */
  receivedAt?: number
  /** Spoken by the bot itself (never sent to the gate). */
  isBot?: boolean
  /** Delivered too late to act on: kept as context only, never gated as a question. */
  contextOnly?: boolean
}

/** Rolling window of what was said in one meeting. Oldest first (by `timestamp`). */
export class TranscriptBuffer {
  private items: Utterance[] = []

  constructor(private readonly windowMs = 3 * 60_000) {}

  add(u: Utterance): void {
    const text = u.text.replace(/\s+/g, ' ').trim()
    if (!text || !Number.isFinite(u.timestamp)) return
    const item = { ...u, text }
    // Webhooks may arrive out of order: insert by time said, not by arrival.
    let i = this.items.length
    while (i > 0 && (this.items[i - 1] as Utterance).timestamp > item.timestamp) i--
    this.items.splice(i, 0, item)
    this.prune(this.latest())
  }

  /** Utterances from the last `ms` (relative to `now`, default: the latest utterance). */
  recent(ms: number, now = this.latest()): Utterance[] {
    return this.items.filter((u) => u.timestamp >= now - ms)
  }

  /** Last `n` utterances, optionally ending before `before` (exclusive). */
  last(n: number, before?: number): Utterance[] {
    const pool = before === undefined ? this.items : this.items.filter((u) => u.timestamp < before)
    return pool.slice(-n)
  }

  get size(): number {
    return this.items.length
  }

  clear(): void {
    this.items = []
  }

  private latest(): number {
    return this.items.at(-1)?.timestamp ?? Date.now()
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs
    if (this.items[0] && this.items[0].timestamp < cutoff) {
      this.items = this.items.filter((u) => u.timestamp >= cutoff)
    }
  }
}
