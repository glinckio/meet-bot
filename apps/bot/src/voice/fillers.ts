/**
 * Short phrases that fill the silence while the agent works, so the room knows the bot heard
 * and is on it. Fixed texts: synthesized once, then served from the TTS disk cache for free.
 */
export const FILLERS = {
  /** Right after the question is accepted. */
  ack: [
    'Boa, deixa eu ver.',
    'Hum, deixa eu ver aqui.',
    'Opa, só um segundo.',
    'Beleza, vou dar uma olhada.',
    'Boa pergunta, deixa eu conferir.',
  ],
  /** The agent is reading the business rules. */
  rules: ['Tô olhando nas regras aqui.', 'Deixa eu conferir a regra certinho.'],
  /** The agent is reading the code. */
  code: ['Vou dar uma olhada no código.', 'Tô conferindo no código.'],
  /** Nothing said for a while. */
  slow: ['Só mais um pouquinho.', 'Já tô quase lá.', 'Tô fechando aqui, um instante.'],
} as const satisfies Record<string, readonly string[]>

export type FillerKind = keyof typeof FILLERS

export const allFillers = (): string[] => Object.values(FILLERS).flat()

/** Rotates through each kind's variants so the bot does not repeat itself. */
export class FillerPicker {
  private readonly next = new Map<FillerKind, number>()

  constructor(start = Math.floor(Math.random() * 100)) {
    for (const k of Object.keys(FILLERS) as FillerKind[]) this.next.set(k, start)
  }

  pick(kind: FillerKind): string {
    const options = FILLERS[kind]
    const i = this.next.get(kind) ?? 0
    this.next.set(kind, i + 1)
    return options[i % options.length] as string
  }
}

export interface WaitNarratorOptions {
  /** Plays a filler; resolves when it was sent (or failed). */
  say(text: string): Promise<void>
  /** True when nothing is playing or waiting to play. */
  isQuiet(): boolean
  picker?: FillerPicker
  /** Silence before a "just a moment" filler. */
  slowAfterMs?: number
  /** Extra fillers (beyond the ack) per question. */
  maxFillers?: number
  /** Minimum gap since the last thing the bot said. */
  minGapMs?: number
  now?: () => number
}

/**
 * Decides when to fill the silence for one question: an ack right away, then at most a couple
 * of short "checking the rules / the code / almost there" lines, and nothing once the answer
 * itself starts.
 */
export class WaitNarrator {
  private readonly picker: FillerPicker
  private readonly said = new Set<FillerKind>()
  private fillers = 0
  private lastSaidAt = 0
  private answering = false
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly o: WaitNarratorOptions) {
    this.picker = o.picker ?? new FillerPicker()
  }

  private get now(): number {
    return (this.o.now ?? Date.now)()
  }

  /** Question accepted: acknowledge and start the slow-answer timer. */
  start(): Promise<void> {
    const ack = this.speak('ack')
    this.armSlow()
    return ack
  }

  /** The agent started a tool. */
  progress(kind: 'rules' | 'code'): void {
    if (this.said.has(kind)) return
    if (this.tryFiller(kind)) this.armSlow()
  }

  /** The answer started playing: stop filling. */
  answerStarted(): void {
    this.answering = true
    clearTimeout(this.timer)
  }

  stop(): void {
    this.answerStarted()
  }

  private armSlow(): void {
    clearTimeout(this.timer)
    if (this.answering) return
    this.timer = setTimeout(() => {
      if (this.tryFiller('slow')) this.armSlow()
    }, this.o.slowAfterMs ?? 6000)
    this.timer.unref?.()
  }

  private tryFiller(kind: FillerKind): boolean {
    if (this.answering || this.fillers >= (this.o.maxFillers ?? 2)) return false
    if (!this.o.isQuiet() || this.now - this.lastSaidAt < (this.o.minGapMs ?? 2500)) return false
    this.fillers++
    void this.speak(kind)
    return true
  }

  private speak(kind: FillerKind): Promise<void> {
    this.said.add(kind)
    this.lastSaidAt = this.now
    return this.o.say(this.picker.pick(kind)).catch(() => {})
  }
}
