import { describe, expect, it, vi } from 'vitest'
import { markdownToTeamsChat } from '../src/recall/chat.js'
import {
  buildCreateBotBody,
  RecallClient,
  RecallError,
  sttProviderConfig,
} from '../src/recall/client.js'
import { statusEventSchema, transcriptEventSchema, wordsToText } from '../src/recall/events.js'
import { SignatureError, signRecallPayload, verifyRecallSignature } from '../src/recall/verify.js'

const SECRET = `whsec_${Buffer.from('super-secret-key-for-tests').toString('base64')}`

describe('verifyRecallSignature', () => {
  const body = '{"event":"transcript.data"}'
  const now = 1_800_000_000_000
  const ts = now / 1000

  it('accepts a valid signature', () => {
    const headers = signRecallPayload(SECRET, 'msg_1', ts, body)
    expect(() =>
      verifyRecallSignature({ secret: SECRET, headers, rawBody: body, now }),
    ).not.toThrow()
  })

  it('accepts svix-* headers and multiple signatures', () => {
    const h = signRecallPayload(SECRET, 'msg_1', ts, body)
    const headers = {
      'svix-id': h['webhook-id'],
      'svix-timestamp': h['webhook-timestamp'],
      'svix-signature': `v1,AAAA ${h['webhook-signature']}`,
    }
    expect(() =>
      verifyRecallSignature({ secret: SECRET, headers, rawBody: body, now }),
    ).not.toThrow()
  })

  it.each([
    ['tampered body', (h: Record<string, string>) => ({ h, body: `${body} ` })],
    ['wrong id', (h: Record<string, string>) => ({ h: { ...h, 'webhook-id': 'msg_2' }, body })],
    [
      'missing signature',
      (h: Record<string, string>) => ({ h: { ...h, 'webhook-signature': '' }, body }),
    ],
    [
      'v2 only',
      (h: Record<string, string>) => ({
        h: { ...h, 'webhook-signature': h['webhook-signature']?.replace('v1,', 'v2,') ?? '' },
        body,
      }),
    ],
  ])('rejects %s', (_, mutate) => {
    const { h, body: b } = mutate(signRecallPayload(SECRET, 'msg_1', ts, body))
    expect(() => verifyRecallSignature({ secret: SECRET, headers: h, rawBody: b, now })).toThrow(
      SignatureError,
    )
  })

  it('rejects stale timestamps (replay)', () => {
    const headers = signRecallPayload(SECRET, 'msg_1', ts - 600, body)
    expect(() => verifyRecallSignature({ secret: SECRET, headers, rawBody: body, now })).toThrow(
      /tolerance/,
    )
  })

  it('fails closed without a secret', () => {
    const headers = signRecallPayload(SECRET, 'msg_1', ts, body)
    expect(() => verifyRecallSignature({ secret: undefined, headers, rawBody: body, now })).toThrow(
      /not configured/,
    )
    expect(() => verifyRecallSignature({ secret: 'plain', headers, rawBody: body, now })).toThrow(
      /not configured/,
    )
  })
})

describe('markdownToTeamsChat', () => {
  it('turns markdown into Teams-safe text with <br> and links', () => {
    const md = [
      '**Parcelamento (PAG-001)**',
      '- Até 10x, parcela mínima `R$ 50,00`.',
      '',
      '',
      '',
      'Veja [a regra](https://example.com/r?a=1&b=2).',
      '```ts',
      'if (a < b) return 1',
      '```',
    ].join('\n')
    expect(markdownToTeamsChat(md)).toBe(
      'Parcelamento (PAG-001)<br>• Até 10x, parcela mínima R$ 50,00.<br><br>' +
        'Veja <a href="https://example.com/r?a=1&amp;b=2">a regra</a>.<br>    if (a &lt; b) return 1',
    )
  })

  it('escapes HTML coming from the model', () => {
    expect(markdownToTeamsChat('<script>alert(1)</script>')).toBe(
      '&lt;script&gt;alert(1)&lt;/script&gt;',
    )
  })

  it('caps at 4096 characters on a line boundary', () => {
    const md = Array.from({ length: 400 }, (_, i) => `linha ${i} com algum texto`).join('\n')
    const out = markdownToTeamsChat(md)
    expect(out.length).toBeLessThanOrEqual(4096)
    expect(out.endsWith('<br>(…)')).toBe(true)
  })
})

describe('events', () => {
  it('parses transcript.data and joins words', () => {
    const evt = transcriptEventSchema.parse({
      event: 'transcript.data',
      data: {
        data: {
          words: [
            { text: 'Jarvis' },
            { text: ',' },
            { text: 'qual' },
            { text: 'o' },
            { text: 'prazo' },
            { text: '?' },
          ],
          language_code: 'pt',
          participant: { id: 3, name: 'Ana', is_host: true },
        },
        bot: { id: 'bot-1', metadata: {} },
        transcript: { id: 't' },
      },
    })
    expect(wordsToText(evt.data.data.words)).toBe('Jarvis, qual o prazo?')
  })

  it('parses bot status events', () => {
    const e = statusEventSchema.parse({
      event: 'bot.in_waiting_room',
      data: {
        data: { code: 'in_waiting_room', sub_code: null, updated_at: 'x' },
        bot: { id: 'b' },
      },
    })
    expect(e.data.bot.id).toBe('b')
  })
})

describe('Recall client', () => {
  const input = {
    meetingUrl: 'https://teams.microsoft.com/l/meetup-join/abc',
    botName: 'Jarvis',
    realtimeWebhookUrl: 'https://bot.example/recall/realtime',
    greetingMp3: Buffer.from('mp3'),
    joinChatMessage: 'aviso',
    stt: { provider: 'elevenlabs' as const, languageCode: 'pt' },
    maxRecordingSeconds: 3600,
    metadata: { project: 'demo-shop' },
  }

  it('builds the create-bot body: pt STT, realtime webhook, greeting, notice, ZDR, auto-leave', () => {
    // biome-ignore lint/suspicious/noExplicitAny: deep assertions on a plain JSON body
    const body = buildCreateBotBody(input) as Record<string, any>
    expect(body.meeting_url).toBe(input.meetingUrl)
    expect(body.bot_name).toBe('Jarvis')
    expect(body.recording_config.retention).toBeNull()
    expect(body.recording_config.video_mixed_mp4).toBeNull()
    expect(body.recording_config.transcript.provider).toEqual({
      elevenlabs_streaming: { model_id: 'scribe_v2_realtime', language_code: 'pt' },
    })
    expect(body.recording_config.realtime_endpoints).toEqual([
      { type: 'webhook', url: input.realtimeWebhookUrl, events: ['transcript.data'] },
    ])
    expect(body.automatic_audio_output.in_call_recording.data).toEqual({
      kind: 'mp3',
      b64_data: 'bXAz',
    })
    expect(body.chat.on_bot_join).toEqual({ send_to: 'everyone', message: 'aviso', pin: true })
    expect(body.automatic_leave.in_call_recording_timeout).toBe(3600)
    expect(body.metadata).toEqual({ project: 'demo-shop' })
  })

  it('omits the chat hook when there is no join message', () => {
    const { joinChatMessage: _, ...noChat } = input
    expect(buildCreateBotBody(noChat)).not.toHaveProperty('chat')
  })

  it('maps STT providers', () => {
    expect(sttProviderConfig({ provider: 'deepgram', languageCode: 'pt' })).toEqual({
      deepgram_streaming: { model: 'nova-3', language: 'pt' },
    })
    expect(sttProviderConfig({ provider: 'recallai', languageCode: 'en' })).toEqual({
      recallai_streaming: { mode: 'prioritize_low_latency', language_code: 'en' },
    })
  })

  it('calls the regional API with the key and parses the bot', async () => {
    const fetchMock = vi.fn(async (_u: URL | string, _i?: RequestInit) =>
      Response.json({ id: 'bot-1', status_changes: [{ code: 'joining_call', sub_code: null }] }),
    )
    const c = new RecallClient({
      apiKey: 'rk',
      region: 'eu-central-1',
      fetch: fetchMock as unknown as typeof fetch,
    })
    const bot = await c.createBot(input)
    expect(bot).toEqual({ id: 'bot-1', status: 'joining_call', statusSubCode: undefined })
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(String(url)).toBe('https://eu-central-1.recall.ai/api/v1/bot/')
    expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBe('rk')

    await c.outputAudio('bot-1', Buffer.from('mp3'))
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      'https://eu-central-1.recall.ai/api/v1/bot/bot-1/output_audio/',
    )
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      kind: 'mp3',
      b64_data: 'bXAz',
    })
  })

  it('throws RecallError with status on failure', async () => {
    const c = new RecallClient({
      apiKey: 'rk',
      region: 'eu-central-1',
      fetch: (async () =>
        new Response('{"detail":"bad url"}', { status: 400 })) as unknown as typeof fetch,
    })
    const err = await c.leaveCall('x').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RecallError)
    expect((err as RecallError).status).toBe(400)
    expect((err as RecallError).message).toContain('bad url')
  })
})
