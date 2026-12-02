import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type AgentResult, FALLBACK } from '../src/agent/agent.js'
import type { ClassifyInput, ClassifyResult } from '../src/gate/classifier.js'
import { NamePrefilter } from '../src/gate/prefilter.js'
import { Meeting, type MeetingEvent, type Question } from '../src/orchestrator.js'

const verdict = (addressed: boolean, question = ''): ClassifyResult => ({
  addressed,
  question,
  needs_code: false,
  latencyMs: 1,
  costUsd: 0,
  inputTokens: 0,
  outputTokens: 0,
})

const result = (spoken: string, chat?: string): AgentResult => ({
  status: 'ok',
  answer: { spoken, ...(chat ? { chat } : {}), sources: [] },
  meta: { model: 'fake', durationMs: 1, toolCalls: [], denied: [] },
})

function setup(opts: { answerDelayMs?: number; addressed?: (i: ClassifyInput) => boolean } = {}) {
  const said: string[] = []
  const chats: string[] = []
  const events: MeetingEvent[] = []
  const classify = vi.fn(async (i: ClassifyInput) =>
    (opts.addressed?.(i) ?? true) ? verdict(true, `Q: ${i.text}`) : verdict(false),
  )
  const answer = vi.fn(async (q: Question) => {
    if (opts.answerDelayMs) await new Promise((r) => setTimeout(r, opts.answerDelayMs))
    return result(`R${q.id}`, `detalhe ${q.id}`)
  })
  const meeting = new Meeting({
    botName: 'Jarvis',
    prefilter: new NamePrefilter('Jarvis'),
    classify,
    answer,
    output: { say: (t) => void said.push(t), chat: (t) => void chats.push(t) },
    onEvent: (e) => events.push(e),
    debounceMs: 1500,
  })
  return { meeting, said, chats, events, classify, answer }
}

let now = 0
const at = (s: number) => (now = s * 1000)

beforeEach(() => {
  vi.useFakeTimers()
  now = 0
})
afterEach(() => {
  vi.useRealTimers()
})

describe('Meeting', () => {
  it('drops utterances without the name, without calling the classifier', async () => {
    const { meeting, classify, events } = setup()
    meeting.hear({ speaker: 'Ana', text: 'bom dia pessoal', timestamp: at(1) })
    await vi.advanceTimersByTimeAsync(1500)
    await meeting.idle()
    expect(classify).not.toHaveBeenCalled()
    expect(events).toMatchObject([{ type: 'skipped', reason: 'no-name' }])
  })

  it('debounces: same speaker within 1.5 s is one segment', async () => {
    const { meeting, classify, said } = setup()
    meeting.hear({ speaker: 'Carla', text: 'Jarvis, confere aí', timestamp: at(1) })
    await vi.advanceTimersByTimeAsync(1000)
    meeting.hear({ speaker: 'Carla', text: 'qual a parcela mínima', timestamp: at(2) })
    await vi.advanceTimersByTimeAsync(1400)
    expect(classify).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(200)
    await meeting.idle()
    expect(classify).toHaveBeenCalledTimes(1)
    expect(classify.mock.calls[0]?.[0].text).toBe('Jarvis, confere aí qual a parcela mínima')
    expect(said).toEqual(['R1'])
  })

  it('closes a segment as soon as someone else speaks', async () => {
    const { meeting, classify } = setup()
    meeting.hear({ speaker: 'Ana', text: 'Jarvis, qual o frete?', timestamp: at(1) })
    meeting.hear({ speaker: 'Bruno', text: 'boa pergunta', timestamp: at(2) })
    await vi.advanceTimersByTimeAsync(0)
    expect(classify).toHaveBeenCalledTimes(1)
    await meeting.idle()
  })

  it('gives the classifier only what was said before the segment', async () => {
    const { meeting, classify } = setup()
    meeting.hear({ speaker: 'Bruno', text: 'acho que é até dez vezes', timestamp: at(1) })
    meeting.hear({ speaker: 'Carla', text: 'Jarvis, é isso mesmo?', timestamp: at(2) })
    meeting.hear({ speaker: 'Ana', text: 'depois disso', timestamp: at(3) })
    await meeting.idle()
    const input = classify.mock.calls[0]?.[0]
    expect(input?.speaker).toBe('Carla')
    expect(input?.context.map((u) => u.text)).toEqual(['acho que é até dez vezes'])
  })

  it('ignores the bot own speech but keeps it as context', async () => {
    const { meeting, classify } = setup()
    meeting.hear({ speaker: 'Jarvis', text: 'Jarvis aqui, o prazo é um dia', timestamp: at(1) })
    meeting.hear({ speaker: 'X', text: 'Jarvis respondendo', timestamp: at(2), isBot: true })
    await meeting.idle()
    expect(classify).not.toHaveBeenCalled()
    expect(meeting.transcript.size).toBe(2)
  })

  it('stays quiet when the gate says not addressed', async () => {
    const { meeting, answer, said, events } = setup({ addressed: () => false })
    meeting.hear({ speaker: 'Ana', text: 'o Jarvis do filme é bom', timestamp: at(1) })
    await meeting.idle()
    expect(answer).not.toHaveBeenCalled()
    expect(said).toEqual([])
    expect(events.at(-1)).toMatchObject({ type: 'skipped', reason: 'not-addressed' })
  })

  it('answers one question at a time and tells the chat when one is queued', async () => {
    const { meeting, answer, said, chats, events } = setup({ answerDelayMs: 5000 })
    meeting.hear({ speaker: 'Ana', text: 'Jarvis, pergunta um?', timestamp: at(1) })
    meeting.hear({ speaker: 'Bruno', text: 'Jarvis, pergunta dois?', timestamp: at(2) })
    meeting.hear({ speaker: 'Carla', text: 'Jarvis, pergunta três?', timestamp: at(3) })
    await vi.advanceTimersByTimeAsync(1500)

    expect(answer).toHaveBeenCalledTimes(1)
    expect(meeting.queueLength).toBe(2)
    expect(chats).toEqual([
      'Anotei a pergunta de Bruno. Respondo assim que terminar a anterior.',
      'Anotei a pergunta de Carla. Respondo assim que terminar a anterior.',
    ])

    await vi.advanceTimersByTimeAsync(5000)
    expect(said).toEqual(['R1'])
    expect(answer).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(10_000)
    await meeting.idle()
    expect(said).toEqual(['R1', 'R2', 'R3'])
    expect(chats.at(-1)).toBe('**Carla:** Q: Jarvis, pergunta três?\n\ndetalhe 3')
    expect(events.filter((e) => e.type === 'queued')).toHaveLength(2)
    // The bot's answers become context for later questions.
    expect(meeting.transcript.last(1)[0]).toMatchObject({ isBot: true, text: 'R3' })
  })

  it('queues questions in the order they were said, even if the gate answers out of order', async () => {
    const { meeting, classify, said } = setup()
    classify.mockImplementationOnce(async (i) => {
      await new Promise((r) => setTimeout(r, 3000)) // slow verdict for the first question
      return verdict(true, `Q: ${i.text}`)
    })
    meeting.hear({ speaker: 'Ana', text: 'Jarvis, primeira?', timestamp: at(1) })
    meeting.hear({ speaker: 'Bruno', text: 'Jarvis, segunda?', timestamp: at(2) })
    await vi.advanceTimersByTimeAsync(1500)
    expect(said).toEqual([]) // Bruno's fast verdict waits for Ana's
    await vi.advanceTimersByTimeAsync(3000)
    await meeting.idle()
    expect(said).toEqual(['R1', 'R2'])
  })

  it('keeps going when the agent throws', async () => {
    const { meeting, answer, said, events } = setup()
    answer.mockRejectedValueOnce(new Error('boom'))
    meeting.hear({ speaker: 'Ana', text: 'Jarvis, um?', timestamp: at(1) })
    meeting.hear({ speaker: 'Bruno', text: 'Jarvis, dois?', timestamp: at(2) })
    await meeting.idle()
    expect(events.some((e) => e.type === 'error')).toBe(true)
    expect(said).toEqual([FALLBACK.error, 'R2'])
  })

  it('plays the ack when the agent starts, without waiting for it', async () => {
    const order: string[] = []
    const { meeting } = setup()
    const m = meeting as unknown as { deps: { output: Record<string, unknown> } }
    m.deps.output.ack = () =>
      new Promise<void>((r) =>
        setTimeout(() => {
          order.push('ack')
          r()
        }, 10_000),
      )
    m.deps.output.say = (t: string) => void order.push(t)
    meeting.hear({ speaker: 'Ana', text: 'Jarvis, um?', timestamp: at(1) })
    await meeting.idle()
    expect(order).toEqual(['R1'])
  })
})
