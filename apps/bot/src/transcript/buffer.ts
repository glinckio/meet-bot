export interface Utterance {
  speaker: string
  text: string
  /** ms since epoch */
  timestamp: number
  /** Spoken by the bot itself (never sent to the gate). */
  isBot?: boolean
}

/** Rolling window of what was said in one meeting. Oldest first. */
export class TranscriptBuffer {
  private items: Utterance[] = []

  constructor(private readonly windowMs = 3 * 60_000) {}

  add(u: Utterance): void {
    const text = u.text.replace(/\s+/g, ' ').trim()
    if (!text) return
    this.items.push({ ...u, text })
    this.prune(u.timestamp)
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
