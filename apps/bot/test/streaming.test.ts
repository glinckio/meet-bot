import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type AgentResult,
  createSpeechStream,
  progressOf,
  rulesDigest,
} from '../src/agent/agent.js'
import { buildSystemPrompt } from '../src/agent/prompt.js'
import { JsonStringFieldStream, SentenceSplitter, unsaidRemainder } from '../src/agent/stream.js'
import type { ClassifyInput } from '../src/gate/classifier.js'
import { NamePrefilter } from '../src/gate/prefilter.js'
import { AudioQueue } from '../src/live/audioQueue.js'
import { type AnswerHooks, Meeting, type Question } from '../src/orchestrator.js'
import { FILLERS, FillerPicker, WaitNarrator } from '../src/voice/fillers.js'

afterEach(() => {
  vi.useRealTimers()
})

describe('JsonStringFieldStream', () => {
  it('decodes a field split across arbitrary chunks, escapes included', () => {
    const json = '{"spoken":"Olha, \\"dez\\" vezes\\nsem juros \\u00e9 o m\\u00e1ximo.","chat":"x"}'
    const f = new JsonStringFieldStream('spoken')
    let out = ''
    for (let i = 0; i < json.length; i += 3) out += f.push(json.slice(i, i + 3))
    expect(out).toBe('Olha, "dez" vezes sem juros é o máximo.')
    expect(f.done).toBe(true)
  })

  it('finds the field even when it is not first, and ignores other fields', () => {
    const f = new JsonStringFieldStream('spoken')
    expect(f.push('{"sources":["PAG-001"],')).toBe('')
    expect(f.push('"spoken" : "Oi.')).toBe('Oi.')
    expect(f.push('"}')).toBe('')
    expect(f.done).toBe(true)
  })
})

describe('SentenceSplitter', () => {
  it('emits whole sentences and merges very short ones', () => {
    const s = new SentenceSplitter(24)
    expect(s.push('Então. No cartão dá pra parcelar em até dez')).toEqual([])
    expect(s.push(' vezes. Só que cada parcela tem que ser de cinquenta, tá? Ah')).toEqual([
      'Então. No cartão dá pra parcelar em até dez vezes.',
      'Só que cada parcela tem que ser de cinquenta, tá?',
    ])
    expect(s.push(', e abaixo de cem reais não dá.')).toEqual([])
    expect(s.flush()).toBe('Ah, e abaixo de cem reais não dá.')
    expect(s.flush()).toBeUndefined()
  })
})

describe('unsaidRemainder', () => {
  it('returns what was not streamed yet', () => {
    expect(unsaidRemainder('Um. Dois.  Três.', '')).toBe('Um. Dois. Três.')
    expect(unsaidRemainder('Um. Dois. Três.', 'Um. Dois.')).toBe('Três.')
    expect(unsaidRemainder('Um. Dois.', 'Um. Dois.')).toBe('')
  })

  it('says nothing more when the final text diverged from what was streamed', () => {
    expect(unsaidRemainder('Outra resposta.', 'Um. Dois.')).toBe('')
  })
})

describe('createSpeechStream', () => {
  const start = (index: number, name: string) => ({
    type: 'content_block_start',
    index,
    content_block: { type: 'tool_use', name },
  })
  const delta = (index: number, partial_json: string) => ({
    type: 'content_block_delta',
    index,
    delta: { type: 'input_json_delta', partial_json },
  })

  it('streams the spoken field of the first StructuredOutput call only', () => {
    const said: string[] = []
    const s = createSpeechStream((t) => said.push(t))
    s.onEvent(start(0, 'Grep'))
    s.onEvent(delta(0, '{"pattern":"spoken. Isso não é fala. "}'))
    s.onEvent({ type: 'content_block_stop', index: 0 })
    s.onEvent(start(1, 'StructuredOutput'))
    s.onEvent(delta(1, '{"spoken":"No cartão dá pra parcelar em até dez vezes. '))
    expect(said).toEqual(['No cartão dá pra parcelar em até dez vezes.'])
    s.onEvent(delta(1, 'Parcela mínima de cinquenta reais.","chat":"PAG-001"}'))
    s.onEvent({ type: 'content_block_stop', index: 1 })
    // A retry after failed validation must not be spoken again.
    s.onEvent(start(0, 'StructuredOutput'))
    s.onEvent(delta(0, '{"spoken":"De novo a mesma coisa. Repetida aqui."}'))
    expect(s.end()).toBe(
      'No cartão dá pra parcelar em até dez vezes. Parcela mínima de cinquenta reais.',
    )
    expect(said).toHaveLength(2)
  })

  it('is inert without a listener', () => {
    const s = createSpeechStream(undefined)
    s.onEvent(start(0, 'StructuredOutput'))
    s.onEvent(delta(0, '{"spoken":"Oi, tudo bem com vocês hoje?"}'))
    expect(s.end()).toBe('')
  })
})

describe('agent helpers', () => {
  it('maps tools to progress kinds', () => {
    expect(progressOf('mcp__rules__search_rules')?.kind).toBe('rules')
    expect(progressOf('Grep')?.kind).toBe('code')
    expect(progressOf('StructuredOutput')).toBeUndefined()
  })

  it('inlines the rules in the system prompt and drops the chat field when chat is off', () => {
    const kb = {
      rules: new Map([
        [
          'PAG-001',
          { id: 'PAG-001', title: 'Parcelamento', domain: 'pagamentos', body: 'Até 10x.' },
        ],
      ]),
      glossary: [{ term: 'Pix', definition: 'pagamento instantâneo' }],
    } as unknown as Parameters<typeof rulesDigest>[0]
    const digest = rulesDigest(kb)
    expect(digest).toContain('### PAG-001 · Parcelamento (pagamentos)\nAté 10x.')
    expect(digest).toContain('- **Pix**: pagamento instantâneo')
    expect(rulesDigest(kb, 10)).toBeUndefined()

    const prompt = buildSystemPrompt({
      botName: 'Jarvis',
      project: 'demo-shop',
      language: 'pt-BR',
      chat: false,
      rules: digest,
    })
    expect(prompt).toContain('estão TODAS no fim deste prompt')
    expect(prompt).toContain('chat: omita')
    // Rules are the last thing in the prompt, inside their untrusted-data block.
    expect(prompt.endsWith('pagamento instantâneo\n</regras>')).toBe(true)
  })
})

describe('AudioQueue', () => {
  it('plays in queue order even when a later clip is synthesized first', async () => {
    const sent: string[] = []
    const q = new AudioQueue(
      async (a) => void sent.push(a.toString()),
      async () => {},
    )
    let release: (b: Buffer) => void = () => {}
    const slow = new Promise<Buffer>((r) => {
      release = r
    })
    const a = q.enqueue(slow)
    const b = q.enqueue(Promise.resolve(Buffer.from('b')))
    expect(q.quiet).toBe(false)
    await new Promise((r) => setTimeout(r, 5))
    expect(sent).toEqual([])
    release(Buffer.from('a'))
    await Promise.all([a, b])
    expect(sent).toEqual(['a', 'b'])
    expect(q.quiet).toBe(true)
  })

  it('a failed clip does not block the next ones', async () => {
    const sent: string[] = []
    const q = new AudioQueue(
      async (a) => void sent.push(a.toString()),
      async () => {},
    )
    const bad = q.enqueue(Promise.reject(new Error('tts down')))
    const ok = q.enqueue(Promise.resolve(Buffer.from('ok')))
    await expect(bad).rejects.toThrow('tts down')
    await ok
    expect(sent).toEqual(['ok'])
  })
})

describe('WaitNarrator', () => {
  function setup(quiet = () => true) {
    vi.useFakeTimers()
    let now = 0
    const said: string[] = []
    const n = new WaitNarrator({
      say: async (t) => void said.push(t),
      isQuiet: quiet,
      picker: new FillerPicker(0),
      slowAfterMs: 6000,
      minGapMs: 2500,
      now: () => now,
    })
    const advance = (ms: number) => {
      now += ms
      vi.advanceTimersByTime(ms)
    }
    return { n, said, advance }
  }

  it('acks, narrates tools once each, says "almost there" when slow, at most 2 extras', () => {
    const { n, said, advance } = setup()
    n.start()
    expect(said).toEqual([FILLERS.ack[0]])
    n.progress('rules') // too soon after the ack
    expect(said).toHaveLength(1)
    advance(3000)
    n.progress('rules')
    n.progress('rules')
    expect(said).toEqual([FILLERS.ack[0], FILLERS.rules[0]])
    advance(6000)
    expect(said.at(-1)).toBe(FILLERS.slow[0])
    advance(20_000)
    n.progress('code')
    expect(said).toHaveLength(3)
  })

  it('stays quiet once the answer starts, or while something is playing', () => {
    let quiet = false
    const { n, said, advance } = setup(() => quiet)
    n.start()
    advance(7000)
    expect(said).toHaveLength(1) // busy: no slow filler
    quiet = true
    n.answerStarted()
    advance(10_000)
    n.progress('code')
    expect(said).toHaveLength(1)
  })
})

describe('Meeting with a streaming answer', () => {
  it('speaks sentences as they come, then only the rest, in order', async () => {
    vi.useFakeTimers()
    const said: string[] = []
    const progress: string[] = []
    const done = vi.fn()
    const answer = vi.fn(
      async (_q: Question, _t: unknown, hooks: AnswerHooks): Promise<AgentResult> => {
        hooks.onProgress({ kind: 'rules', tool: 'mcp__rules__get_rule' })
        hooks.onSpeech('Dá pra parcelar em até dez vezes.')
        hooks.onSpeech('Parcela mínima de cinquenta reais.')
        return {
          status: 'ok',
          answer: {
            spoken:
              'Dá pra parcelar em até dez vezes. Parcela mínima de cinquenta reais. Abaixo de cem, só à vista.',
            sources: [],
          },
          streamedSpoken: 'Dá pra parcelar em até dez vezes. Parcela mínima de cinquenta reais.',
          meta: { model: 'fake', durationMs: 1, toolCalls: [], denied: [] },
        }
      },
    )
    const meeting = new Meeting({
      botName: 'Jarvis',
      prefilter: new NamePrefilter('Jarvis'),
      classify: async (i: ClassifyInput) => ({
        addressed: true,
        question: i.text,
        needs_code: false,
        latencyMs: 1,
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
      }),
      answer,
      output: {
        say: (t) => void said.push(t),
        chat: () => {},
        progress: (_q, p) => void progress.push(p.kind),
        done,
      },
      debounceMs: 1500,
      questionDebounceMs: 300,
    })
    meeting.hear({ speaker: 'Ana', text: 'Jarvis, parcela em quantas vezes?', timestamp: 0 })
    // Ends with "?": the short debounce closes it.
    await vi.advanceTimersByTimeAsync(350)
    await meeting.idle()
    expect(answer).toHaveBeenCalledTimes(1)
    expect(said).toEqual([
      'Dá pra parcelar em até dez vezes.',
      'Parcela mínima de cinquenta reais.',
      'Abaixo de cem, só à vista.',
    ])
    expect(progress).toEqual(['rules'])
    expect(done).toHaveBeenCalledTimes(1)
  })
})
