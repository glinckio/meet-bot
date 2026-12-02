import { describe, expect, it } from 'vitest'
import { buildClassifierPrompt, buildClassifierSystem } from '../src/gate/classifier.js'
import { levenshtein, NamePrefilter, normalizeText } from '../src/gate/prefilter.js'
import { TranscriptBuffer } from '../src/transcript/buffer.js'

describe('normalizeText', () => {
  it('lowercases, strips accents and punctuation', () => {
    expect(normalizeText('Jarvís, você  viu?!')).toBe('jarvis voce viu')
  })
})

describe('levenshtein', () => {
  it('computes edit distance', () => {
    expect(levenshtein('jarvis', 'jarvis')).toBe(0)
    expect(levenshtein('jarves', 'jarvis')).toBe(1)
    expect(levenshtein('jarbas', 'jarvis')).toBe(2)
    expect(levenshtein('', 'abc')).toBe(3)
  })
})

describe('NamePrefilter', () => {
  const pf = new NamePrefilter('Jarvis')

  it.each([
    'Jarvis, qual o prazo do estorno?',
    'jarvis qual o prazo',
    'JARVIS?',
    'jarves, confere aí',
    'Jarvi, me diz uma coisa',
    'jar vis, quanto é o frete?',
    'o Jarvis sabe isso',
    'Járvis, oi',
    'e aí, jarviz?',
  ])('matches %j', (text) => {
    expect(pf.match(text).matched).toBe(true)
  })

  it.each([
    'Bom dia pessoal, vamos começar',
    'o deploy foi tranquilo',
    'vamos jantar depois?',
    'a jarra caiu',
    '',
  ])('does not match %j', (text) => {
    expect(pf.match(text).matched).toBe(false)
  })

  it('lets "o Jarvis do filme" through: telling it apart is the LLM gate job', () => {
    expect(pf.match('O Jarvis do filme é muito bom').matched).toBe(true)
  })

  it('reports what was heard and the distance', () => {
    expect(pf.match('jar vis, oi')).toMatchObject({ matched: true, heard: 'jarvis', distance: 0 })
    expect(pf.match('jarves')).toMatchObject({ matched: true, heard: 'jarves', distance: 1 })
  })

  it('accepts aliases, including multi-word ones', () => {
    const p = new NamePrefilter('Jarvis', ['Assistente', 'Meet Bot'])
    expect(p.match('assistente, me ajuda').name).toBe('assistente')
    expect(p.match('meet bot, qual o prazo?').name).toBe('meetbot')
  })

  it('requires an exact match for very short names', () => {
    const p = new NamePrefilter('Max')
    expect(p.match('max, oi').matched).toBe(true)
    expect(p.match('mas, oi').matched).toBe(false)
  })
})

describe('TranscriptBuffer', () => {
  it('drops utterances older than the window', () => {
    const b = new TranscriptBuffer(60_000)
    b.add({ speaker: 'A', text: 'um', timestamp: 0 })
    b.add({ speaker: 'B', text: 'dois', timestamp: 30_000 })
    b.add({ speaker: 'A', text: 'três', timestamp: 70_000 })
    expect(b.size).toBe(2)
    expect(b.recent(60_000).map((u) => u.text)).toEqual(['dois', 'três'])
  })

  it('ignores empty text and collapses whitespace', () => {
    const b = new TranscriptBuffer()
    b.add({ speaker: 'A', text: '   ', timestamp: 1 })
    b.add({ speaker: 'A', text: ' oi \n  tudo bem ', timestamp: 2 })
    expect(b.last(5)).toEqual([{ speaker: 'A', text: 'oi tudo bem', timestamp: 2 }])
  })

  it('returns the last n before a timestamp', () => {
    const b = new TranscriptBuffer()
    for (let i = 1; i <= 5; i++) b.add({ speaker: 'A', text: `l${i}`, timestamp: i })
    expect(b.last(2, 4).map((u) => u.text)).toEqual(['l2', 'l3'])
    expect(b.last(2).map((u) => u.text)).toEqual(['l4', 'l5'])
  })
})

describe('classifier prompts', () => {
  it('system prompt names the bot, aliases and the non-addressed cases', () => {
    const s = buildClassifierSystem('Jarvis', ['jarves'])
    expect(s).toContain('Jarvis')
    expect(s).toContain('"jarves"')
    expect(s).toMatch(/terceira pessoa/)
    expect(s).toMatch(/filme/)
  })

  it('user prompt lists context and marks the last utterance, flagging bot lines', () => {
    const p = buildClassifierPrompt({
      speaker: 'Carla',
      text: 'Jarvis, é isso mesmo?',
      context: [
        { speaker: 'Bruno', text: 'acho que é até dez vezes', timestamp: 1 },
        { speaker: 'Jarvis', text: 'são dez vezes', timestamp: 2, isBot: true },
      ],
    })
    expect(p).toContain('Bruno: acho que é até dez vezes')
    expect(p).toContain('[assistente] Jarvis: são dez vezes')
    expect(p.trim().endsWith('Carla: Jarvis, é isso mesmo?')).toBe(true)
  })
})
