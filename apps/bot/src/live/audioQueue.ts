/**
 * Plays audio in the call one clip at a time, in the order clips were queued. Synthesis starts
 * as soon as a clip is queued (in parallel with whatever is playing); sending waits until the
 * previous clip has finished, so the bot never talks over itself.
 */
export class AudioQueue {
  private tail: Promise<void> = Promise.resolve()
  private pending = 0

  constructor(
    private readonly send: (audio: Buffer) => Promise<void>,
    /** Resolves when `audio`, just sent, has (about) finished playing. */
    private readonly playback: (audio: Buffer) => Promise<void>,
  ) {}

  /** True when nothing is playing or waiting. */
  get quiet(): boolean {
    return this.pending === 0
  }

  /**
   * Queues a clip. Resolves after it was sent and played (rejects if synthesis or sending
   * failed; later clips still play).
   */
  enqueue(synth: Promise<Buffer>, onSent?: () => void): Promise<void> {
    // The rejection is observed below, when its turn comes; avoid an unhandled warning now.
    synth.catch(() => {})
    this.pending++
    const run = this.tail
      .then(async () => {
        const audio = await synth
        await this.send(audio)
        onSent?.()
        await this.playback(audio)
      })
      .finally(() => {
        this.pending--
      })
    this.tail = run.catch(() => {})
    return run
  }

  /** Resolves when everything queued so far has played. */
  drain(): Promise<void> {
    return this.tail
  }
}
