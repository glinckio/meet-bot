import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CachedTts } from '../src/voice/cache.js'
import { createVoice, Voice } from '../src/voice/index.js'
import { normalizeForSpeech, numberToWords } from '../src/voice/normalize.js'
import { ElevenLabsTts, type TextToSpeech, TtsError, toLanguageCode } from '../src/voice/tts.js'

describe('numberToWords', () => {
  it.each([
    [0, 'zero'],
    [1, 'um'],
    [16, 'dezesseis'],
    [21, 'vinte e um'],
    [100, 'cem'],
    [101, 'cento e um'],
    [199, 'cento e noventa e nove'],
    [250, 'duzentos e cinquenta'],
    [1000, 'mil'],
    [1001, 'mil e um'],
    [1100, 'mil e cem'],
    [1234, 'mil duzentos e trinta e quatro'],
    [2000, 'dois mil'],
    [3000, 'três mil'],
    [21_500, 'vinte e um mil e quinhentos'],
    [1_000_000, 'um milhão'],
    [2_500_000, 'dois milhões quinhentos mil'],
    [1_000_050, 'um milhão e cinquenta'],
  ])('%i → %s', (n, words) => {
    expect(numberToWords(n)).toBe(words)
  })

  it('feminine forms', () => {
    expect(numberToWords(1, true)).toBe('uma')
    expect(numberToWords(2, true)).toBe('duas')
    expect(numberToWords(22, true)).toBe('vinte e duas')
    expect(numberToWords(200, true)).toBe('duzentas')
    expect(numberToWords(2002, true)).toBe('duas mil e duas')
  })

  it('falls back to digits out of range', () => {
    expect(numberToWords(1_000_000_000)).toBe('1000000000')
    expect(numberToWords(-1)).toBe('-1')
  })
})

describe('normalizeForSpeech', () => {
  it.each([
    ['R$ 50,00', 'cinquenta reais'],
    ['R$ 1,00', 'um real'],
    ['R$ 0,50', 'cinquenta centavos'],
    ['R$ 1.299,90', 'mil duzentos e noventa e nove reais e noventa centavos'],
    ['R$199', 'cento e noventa e nove reais'],
    ['em 10x', 'em dez vezes'],
    ['1x', 'uma vez'],
    ['5% de desconto', 'cinco por cento de desconto'],
    ['2,5%', 'dois vírgula cinco por cento'],
    ['corte às 14h', 'corte às catorze horas'],
    ['às 14h30', 'às catorze e trinta'],
    ['3,5 dias', 'três vírgula cinco dias'],
    ['2 parcelas e 2 pedidos', 'duas parcelas e dois pedidos'],
    ['1 unidade', 'uma unidade'],
    ['2.000 itens', 'dois mil itens'],
    ['regra PAG-001', 'regra PAG um'],
    ['informe o CPF', 'informe o cê pê éfe'],
  ])('%j → %j', (input, spoken) => {
    expect(normalizeForSpeech(input)).toBe(spoken)
  })

  it('strips markdown, code, links, paths and URLs', () => {
    const md = [
      '## Resposta',
      '- O **estorno** sai em _um_ dia.',
      '- Veja [a regra](https://x.y/z) e `calcular` em src/refunds/refunds.ts:12.',
      '```ts\nconst x = 1\n```',
      'Mais em https://example.com/doc.',
    ].join('\n')
    const out = normalizeForSpeech(md)
    expect(out).not.toMatch(/[*_#`[\]]|https?:|\.ts/)
    expect(out).toContain('O estorno sai em um dia.')
    expect(out).toContain('a regra e calcular em')
    expect(out).not.toContain('const')
  })

  it('leaves already speakable text alone', () => {
    const s = 'No Pix, o estorno sai em até um dia útil.'
    expect(normalizeForSpeech(s)).toBe(s)
  })
})

describe('ElevenLabsTts', () => {
  const mp3 = new Uint8Array([0xff, 0xfb, 0x90, 0x00])

  it('posts to the voice endpoint with key, model, language and mp3 format', async () => {
    const fetchMock = vi.fn(
      async (_url: URL | string, _init?: RequestInit) =>
        new Response(mp3, { status: 200, headers: { 'character-cost': '7' } }),
    )
    const tts = new ElevenLabsTts({
      apiKey: 'test-key',
      voiceId: 'voice/1',
      modelId: 'eleven_flash_v2_5',
      languageCode: 'pt',
      fetch: fetchMock as unknown as typeof fetch,
    })
    const r = await tts.synthesize('Olá, mundo')
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(String(url)).toBe(
      'https://api.elevenlabs.io/v1/text-to-speech/voice%2F1?output_format=mp3_44100_128',
    )
    expect(init?.method).toBe('POST')
    expect((init?.headers as Record<string, string> | undefined)?.['xi-api-key']).toBe('test-key')
    expect(JSON.parse(String(init?.body))).toEqual({
      text: 'Olá, mundo',
      model_id: 'eleven_flash_v2_5',
      language_code: 'pt',
      apply_text_normalization: 'auto',
    })
    expect([...r.audio]).toEqual([...mp3])
    expect(r.characters).toBe(7)
    expect(r.cached).toBe(false)
  })

  it('falls back to text length when there is no cost header', async () => {
    const tts = new ElevenLabsTts({
      apiKey: 'k',
      voiceId: 'v',
      modelId: 'm',
      fetch: (async () => new Response(mp3)) as unknown as typeof fetch,
    })
    expect((await tts.synthesize('abcde')).characters).toBe(5)
  })

  it('throws TtsError with status and detail, never the key', async () => {
    const tts = new ElevenLabsTts({
      apiKey: 'secret-key',
      voiceId: 'v',
      modelId: 'm',
      fetch: (async () =>
        new Response('{"detail":{"status":"quota_exceeded"}}', {
          status: 401,
        })) as unknown as typeof fetch,
    })
    const err = await tts.synthesize('x').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TtsError)
    expect((err as TtsError).status).toBe(401)
    expect((err as TtsError).message).toContain('quota_exceeded')
    expect((err as TtsError).message).not.toContain('secret-key')
  })

  it('reports timeouts', async () => {
    const tts = new ElevenLabsTts({
      apiKey: 'k',
      voiceId: 'v',
      modelId: 'm',
      fetch: (async () => {
        throw Object.assign(new Error('t'), { name: 'TimeoutError' })
      }) as unknown as typeof fetch,
    })
    await expect(tts.synthesize('x')).rejects.toThrow('ElevenLabs timeout')
  })

  it('maps locales to language codes', () => {
    expect(toLanguageCode('pt-BR')).toBe('pt')
    expect(toLanguageCode('en_US')).toBe('en')
  })
})

describe('CachedTts', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tts-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const fakeEngine = () => {
    const synthesize = vi.fn(async (text: string) => ({
      audio: Buffer.from(`mp3:${text}`),
      characters: text.length,
      latencyMs: 5,
      cached: false,
    }))
    return { synthesize } satisfies TextToSpeech
  }

  it('pays once, then serves from disk', async () => {
    const engine = fakeEngine()
    const cache = new CachedTts(engine, dir, 'voice|model')
    const first = await cache.synthesize('Boa, deixa eu ver.')
    const second = await cache.synthesize('Boa, deixa eu ver.')
    expect(engine.synthesize).toHaveBeenCalledTimes(1)
    expect(first.cached).toBe(false)
    expect(second).toMatchObject({ cached: true, characters: 0 })
    expect(second.audio.toString()).toBe('mp3:Boa, deixa eu ver.')
    expect((await readdir(dir)).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  it('regenerates when the voice or model changes', async () => {
    const engine = fakeEngine()
    await new CachedTts(engine, dir, 'voice-a|m').synthesize('oi')
    await new CachedTts(engine, dir, 'voice-b|m').synthesize('oi')
    expect(engine.synthesize).toHaveBeenCalledTimes(2)
  })
})

describe('Voice', () => {
  it('normalizes before synthesizing and exposes the fixed phrases', async () => {
    const seen: string[] = []
    const voice = new Voice(
      {
        synthesize: async (t) => {
          seen.push(t)
          return { audio: Buffer.from('x'), characters: t.length, latencyMs: 1, cached: false }
        },
      },
      'Jarvis',
    )
    const r = await voice.speak('Até **10x** de R$ 50,00')
    expect(r.text).toBe('Até dez vezes de cinquenta reais')
    expect(seen).toEqual(['Até dez vezes de cinquenta reais'])

    const all = await voice.warmup()
    expect(Object.keys(all).sort()).toEqual(['ack', 'error', 'farewell', 'greeting'])
    expect(all.greeting.text).toContain('Jarvis')
    expect(all.greeting.text).toMatch(/transcrevendo/)
  })

  it('createVoice needs both the key and the voice id', () => {
    const base = {
      ELEVENLABS_MODEL_ID: 'eleven_flash_v2_5',
      TTS_TIMEOUT_SECONDS: 15,
      BOT_LANGUAGE: 'pt-BR',
      BOT_NAME: 'Jarvis',
    }
    expect(createVoice({ ...base, ELEVENLABS_API_KEY: 'k' } as never, '/tmp')).toBeUndefined()
    expect(
      createVoice({ ...base, ELEVENLABS_API_KEY: 'k', ELEVENLABS_VOICE_ID: 'v' } as never, '/tmp'),
    ).toBeInstanceOf(Voice)
  })
})
