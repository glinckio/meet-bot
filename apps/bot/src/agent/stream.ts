/**
 * Pieces for speaking an answer while the agent is still writing it.
 *
 * With `outputFormat` the Agent SDK returns the answer through a `StructuredOutput` tool call,
 * and with `includePartialMessages` its JSON input streams as `input_json_delta` chunks.
 * `JsonStringFieldStream` pulls one string field out of that partial JSON as it arrives, and
 * `SentenceSplitter` turns the growing text into whole sentences ready for TTS.
 */

/** Incrementally decodes the value of a top-level string field from streamed JSON. */
export class JsonStringFieldStream {
  private buf = ''
  private pos = 0
  private state: 'seek' | 'value' | 'done' = 'seek'

  constructor(private readonly field: string) {}

  get done(): boolean {
    return this.state === 'done'
  }

  /** Feeds a chunk; returns the newly decoded characters of the field (possibly ''). */
  push(chunk: string): string {
    this.buf += chunk
    if (this.state === 'seek') {
      const m = new RegExp(`"${this.field}"\\s*:\\s*"`).exec(this.buf)
      if (!m) return ''
      this.pos = m.index + m[0].length
      this.state = 'value'
    }
    if (this.state !== 'value') return ''

    let out = ''
    while (this.pos < this.buf.length) {
      const c = this.buf[this.pos] as string
      if (c === '"') {
        this.state = 'done'
        this.pos++
        break
      }
      if (c !== '\\') {
        out += c
        this.pos++
        continue
      }
      // Escape sequence: wait until it is complete.
      const next = this.buf[this.pos + 1]
      if (next === undefined) break
      if (next === 'u') {
        const hex = this.buf.slice(this.pos + 2, this.pos + 6)
        if (hex.length < 4) break
        out += String.fromCharCode(Number.parseInt(hex, 16))
        this.pos += 6
        continue
      }
      out += ESCAPES[next] ?? next
      this.pos += 2
    }
    return out
  }
}

const ESCAPES: Record<string, string> = { n: ' ', r: ' ', t: ' ', b: '', f: '', '/': '/' }

/**
 * Splits streamed text into sentences. A sentence ends at . ! ? or … followed by whitespace;
 * very short ones ("Então.") are merged with the next so TTS gets natural chunks.
 */
export class SentenceSplitter {
  private buf = ''

  constructor(private readonly minChars = 24) {}

  push(text: string): string[] {
    this.buf += text
    const out: string[] = []
    const re = /[.!?…]+["')\]]*\s+/g
    let start = 0
    for (let m = re.exec(this.buf); m; m = re.exec(this.buf)) {
      const end = m.index + m[0].length
      const sentence = this.buf.slice(start, end).trim()
      if (sentence.length >= this.minChars) {
        out.push(sentence)
        start = end
      }
    }
    this.buf = this.buf.slice(start)
    return out
  }

  /** Whatever is left (end of the answer). */
  flush(): string | undefined {
    const rest = this.buf.trim()
    this.buf = ''
    return rest || undefined
  }
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim()

/**
 * What is left to say of `full` after `alreadySaid` was streamed. When the final text does not
 * start with what was streamed (the agent retried its output), nothing more is said: the room
 * already heard an answer.
 */
export function unsaidRemainder(full: string, alreadySaid: string): string {
  const f = squash(full)
  const s = squash(alreadySaid)
  if (!s) return f
  return f.startsWith(s) ? f.slice(s.length).trim() : ''
}
