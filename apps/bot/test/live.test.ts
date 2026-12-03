import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentResult } from '../src/agent/agent.js'
import type { ClassifyInput, ClassifyResult } from '../src/gate/classifier.js'
import { type ChatMode, MeetingService, mp3Seconds, type RecallApi } from '../src/live/service.js'
import type { CreateBotInput } from '../src/recall/client.js'
import { signRecallPayload } from '../src/recall/verify.js'
import { checkBearer } from '../src/routes/meetings.js'
import { buildServer } from '../src/server.js'
import { Store } from '../src/store.js'
import { FILLERS, Voice } from '../src/voice/index.js'

const SECRET = `whsec_${Buffer.from('another-test-secret').toString('base64')}`
const TOKEN = 'admin-token-for-tests'

function setup(opts: { voice?: boolean; addressed?: boolean; chatMode?: ChatMode } = {}) {
  const store = new Store(':memory:')
  const recall = {
    createBot: vi.fn(async (_input: CreateBotInput) => ({ id: 'bot-1', status: 'joining_call' })),
    getBot: vi.fn(async (id: string) => ({ id, status: 'in_call_recording' })),
    outputAudio: vi.fn(async (_id: string, _mp3: Buffer) => {}),
    sendChat: vi.fn(async (_id: string, _message: string) => {}),
    leaveCall: vi.fn(async (_id: string) => {}),
  } satisfies RecallApi
  const voice =
    opts.voice === false
      ? undefined
      : new Voice(
          {
            synthesize: async (t) => ({
              audio: Buffer.from(`mp3:${t}`),
              characters: t.length,
              latencyMs: 1,
              cached: false,
            }),
          },
          'Jarvis',
        )
  const classify = vi.fn(
    async (_input: ClassifyInput): Promise<ClassifyResult> => ({
      addressed: opts.addressed ?? true,
      question: 'Qual o prazo do estorno no Pix?',
      needs_code: false,
      latencyMs: 1,
      costUsd: 0.0001,
      inputTokens: 1,
      outputTokens: 1,
    }),
  )
  const answer = vi.fn(
    async (): Promise<AgentResult> => ({
      status: 'ok',
      answer: {
        spoken: 'Até um dia útil.',
        chat: '**EST-002**: até 1 dia útil.',
        sources: ['EST-002'],
      },
      meta: { model: 'fake', durationMs: 5, costUsd: 0.01, toolCalls: ['x'], denied: [] },
    }),
  )
  const service = new MeetingService({
    botName: 'Jarvis',
    botAliases: [],
    language: 'pt-BR',
    publicBaseUrl: 'https://bot.example',
    chatMode: opts.chatMode ?? 'all',
    stt: { provider: 'elevenlabs', languageCode: 'pt' },
    maxMeetingMinutes: 60,
    recall,
    voice,
    store,
    classify,
    answer,
    projectExists: (p) => p === 'demo-shop',
    log: { info: () => {}, warn: () => {}, error: () => {} },
    playbackDelay: async () => {},
  })
  const app = buildServer(
    {
      LOG_LEVEL: 'silent',
      ADMIN_TOKEN: TOKEN,
      RECALL_WEBHOOK_SECRET: SECRET,
      DEFAULT_PROJECT: 'demo-shop',
    },
    { service },
  )
  return { app, store, recall, classify, answer, service }
}

const auth = { authorization: `Bearer ${TOKEN}` }
const teamsUrl = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0'

function signed(payload: unknown) {
  const body = JSON.stringify(payload)
  return {
    payload: body,
    headers: {
      'content-type': 'application/json',
      ...signRecallPayload(SECRET, `msg_${Math.random()}`, Math.floor(Date.now() / 1000), body),
    },
  }
}

const transcript = (text: string, name = 'Ana') => ({
  event: 'transcript.data',
  data: {
    data: {
      words: text.split(' ').map((t) => ({ text: t })),
      language_code: 'pt',
      participant: { id: 1, name },
    },
    bot: { id: 'bot-1', metadata: {} },
  },
})

afterEach(() => {
  vi.useRealTimers()
})

describe('checkBearer', () => {
  it('compares tokens', () => {
    expect(checkBearer('Bearer abc', 'abc')).toBe(true)
    expect(checkBearer('bearer abc', 'abc')).toBe(true)
    expect(checkBearer('Bearer abd', 'abc')).toBe(false)
    expect(checkBearer('abc', 'abc')).toBe(false)
    expect(checkBearer(undefined, 'abc')).toBe(false)
    expect(checkBearer('Bearer abc', undefined)).toBe(false)
  })
})

describe('control API', () => {
  it('requires the admin token', async () => {
    const { app } = setup()
    const res = await app.inject({
      method: 'POST',
      url: '/meetings',
      payload: { meetingUrl: teamsUrl },
    })
    expect(res.statusCode).toBe(401)
    const bad = await app.inject({
      method: 'GET',
      url: '/meetings/x',
      headers: { authorization: 'Bearer nope' },
    })
    expect(bad.statusCode).toBe(401)
  })

  it('is disabled without ADMIN_TOKEN', async () => {
    const { service } = setup()
    const app = buildServer({ LOG_LEVEL: 'silent' }, { service })
    const res = await app.inject({ method: 'GET', url: '/meetings/x', headers: auth })
    expect(res.statusCode).toBe(503)
  })

  it('accepts only https Teams links and known projects', async () => {
    const { app, recall } = setup()
    for (const meetingUrl of [
      'https://zoom.us/j/1',
      'http://teams.microsoft.com/l/x',
      'not a url',
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/meetings',
        headers: auth,
        payload: { meetingUrl },
      })
      expect(res.statusCode).toBe(400)
    }
    const res = await app.inject({
      method: 'POST',
      url: '/meetings',
      headers: auth,
      payload: { meetingUrl: teamsUrl, project: 'outro' },
    })
    expect(res.statusCode).toBe(400)
    expect(recall.createBot).not.toHaveBeenCalled()
  })

  it('starts a bot with the greeting and the transparency notice, then reports and stops it', async () => {
    const { app, recall, store } = setup()
    const res = await app.inject({
      method: 'POST',
      url: '/meetings',
      headers: auth,
      payload: { meetingUrl: teamsUrl },
    })
    expect(res.statusCode).toBe(201)
    expect(res.json()).toMatchObject({ id: 'bot-1', project: 'demo-shop', status: 'joining_call' })

    const input = recall.createBot.mock.calls[0]?.[0] as CreateBotInput
    expect(input.realtimeWebhookUrl).toBe('https://bot.example/recall/realtime')
    expect(input.greetingMp3.toString()).toContain('transcrevendo')
    expect(input.joinChatMessage).toMatch(/transcreve/)
    expect(input.stt).toEqual({ provider: 'elevenlabs', languageCode: 'pt' })

    const status = await app.inject({ method: 'GET', url: '/meetings/bot-1', headers: auth })
    expect(status.json()).toMatchObject({ active: true, recall: { status: 'in_call_recording' } })

    const del = await app.inject({ method: 'DELETE', url: '/meetings/bot-1', headers: auth })
    expect(del.statusCode).toBe(202)
    expect(recall.leaveCall).toHaveBeenCalledWith('bot-1')
    // Farewell played before leaving.
    expect(String(recall.outputAudio.mock.calls.at(-1)?.[1])).toContain('Até a próxima')
    expect(store.getMeeting('bot-1')?.ended_at).toBeTruthy()
  })

  it('refuses to start without a voice', async () => {
    const { app } = setup({ voice: false })
    const res = await app.inject({
      method: 'POST',
      url: '/meetings',
      headers: auth,
      payload: { meetingUrl: teamsUrl },
    })
    expect(res.statusCode).toBe(503)
  })

  it('returns 404 for unknown meetings', async () => {
    const { app } = setup()
    const res = await app.inject({ method: 'GET', url: '/meetings/nope', headers: auth })
    expect(res.statusCode).toBe(404)
  })
})

describe('Recall webhooks', () => {
  it('rejects unsigned or badly signed requests', async () => {
    const { app, classify } = setup()
    const unsigned = await app.inject({
      method: 'POST',
      url: '/recall/realtime',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify(transcript('Jarvis, qual o prazo?')),
    })
    expect(unsigned.statusCode).toBe(401)
    const s = signed(transcript('Jarvis, qual o prazo?'))
    const tampered = await app.inject({
      method: 'POST',
      url: '/recall/realtime',
      headers: s.headers,
      payload: s.payload.replace('prazo', 'preço'),
    })
    expect(tampered.statusCode).toBe(401)
    expect(classify).not.toHaveBeenCalled()
  })

  it('a signed mention goes through gate → agent → voice + Teams chat', async () => {
    const { app, recall, classify, answer, store, service } = setup()
    await app.inject({
      method: 'POST',
      url: '/meetings',
      headers: auth,
      payload: { meetingUrl: teamsUrl },
    })

    const s = signed(transcript('Jarvis, qual o prazo do estorno no Pix?'))
    const res = await app.inject({ method: 'POST', url: '/recall/realtime', ...s })
    expect(res.statusCode).toBe(200)

    // Debounce (1.5 s) then the pipeline runs.
    await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1), { timeout: 4000 })
    await (
      service as unknown as { sessions: Map<string, { meeting: { idle(): Promise<void> } }> }
    ).sessions
      .get('bot-1')
      ?.meeting.idle()

    expect(classify.mock.calls[0]?.[0]).toMatchObject({
      speaker: 'Ana',
      text: 'Jarvis, qual o prazo do estorno no Pix?',
    })
    const audios = recall.outputAudio.mock.calls.map((c) => String(c[1]))
    expect(FILLERS.ack.map((t) => `mp3:${t}`)).toContain(audios[0])
    expect(audios).toContain('mp3:Até um dia útil.')
    expect(recall.sendChat).toHaveBeenCalledWith(
      'bot-1',
      expect.stringContaining('EST-002: até 1 dia útil.'),
    )
    const kinds = store.events('bot-1').map((e) => e.kind)
    expect(kinds).toEqual(expect.arrayContaining(['created', 'question', 'answer', 'latency']))
    const lat = JSON.parse(
      store.events('bot-1').find((e) => e.kind === 'latency')?.data ?? '{}',
    ) as Record<string, number | null>
    expect(lat).toMatchObject({ id: expect.any(Number), gateMs: 1, sttLagMs: null })
    // Ends with "?": the short question debounce (fakes are instant otherwise).
    expect(lat.debounceMs).toBeGreaterThanOrEqual(350)
    expect(lat.sentences).toBe(1)
    expect(lat.totalMs).toBeGreaterThanOrEqual(lat.debounceMs ?? 0)
  })

  it('drops speech without the bot name and never calls the LLM', async () => {
    const { app, classify } = setup()
    await app.inject({
      method: 'POST',
      url: '/meetings',
      headers: auth,
      payload: { meetingUrl: teamsUrl },
    })
    await app.inject({
      method: 'POST',
      url: '/recall/realtime',
      ...signed(transcript('bom dia pessoal')),
    })
    await new Promise((r) => setTimeout(r, 1700))
    expect(classify).not.toHaveBeenCalled()
  })

  it('ignores transcripts for unknown bots', async () => {
    const { app, classify } = setup()
    const res = await app.inject({
      method: 'POST',
      url: '/recall/realtime',
      ...signed(transcript('Jarvis, oi?')),
    })
    expect(res.statusCode).toBe(200)
    await new Promise((r) => setTimeout(r, 1700))
    expect(classify).not.toHaveBeenCalled()
  })

  it('status webhooks update the meeting and end the session', async () => {
    const { app, store } = setup()
    await app.inject({
      method: 'POST',
      url: '/meetings',
      headers: auth,
      payload: { meetingUrl: teamsUrl },
    })
    const event = (code: string) => ({
      event: `bot.${code}`,
      data: {
        data: { code, sub_code: null, updated_at: new Date().toISOString() },
        bot: { id: 'bot-1' },
      },
    })
    await app.inject({
      method: 'POST',
      url: '/recall/webhook',
      ...signed(event('in_waiting_room')),
    })
    expect(store.getMeeting('bot-1')?.status).toBe('in_waiting_room')
    await app.inject({ method: 'POST', url: '/recall/webhook', ...signed(event('call_ended')) })
    expect(store.getMeeting('bot-1')).toMatchObject({ status: 'call_ended' })
    expect(store.getMeeting('bot-1')?.ended_at).toBeTruthy()
  })
})

describe('chat mode', () => {
  async function ask(mode: ChatMode) {
    const ctx = setup({ chatMode: mode })
    await ctx.app.inject({
      method: 'POST',
      url: '/meetings',
      headers: auth,
      payload: { meetingUrl: teamsUrl },
    })
    await ctx.app.inject({
      method: 'POST',
      url: '/recall/realtime',
      ...signed(transcript('Jarvis, um?')),
    })
    await ctx.app.inject({
      method: 'POST',
      url: '/recall/realtime',
      ...signed(transcript('Jarvis, dois?', 'Bruno')),
    })
    await vi.waitFor(() => expect(ctx.answer).toHaveBeenCalledTimes(2), { timeout: 4000 })
    await (
      ctx.service as unknown as { sessions: Map<string, { meeting: { idle(): Promise<void> } }> }
    ).sessions
      .get('bot-1')
      ?.meeting.idle()
    return ctx
  }

  it('off: no join notice and nothing posted, answers by voice only', async () => {
    const { recall } = await ask('off')
    expect(recall.createBot.mock.calls[0]?.[0].joinChatMessage).toBeUndefined()
    expect(recall.sendChat).not.toHaveBeenCalled()
    expect(recall.outputAudio.mock.calls.map((c) => String(c[1]))).toContain('mp3:Até um dia útil.')
  })

  it('notice: pinned join notice only', async () => {
    const { recall } = await ask('notice')
    expect(recall.createBot.mock.calls[0]?.[0].joinChatMessage).toMatch(/transcreve/)
    expect(recall.sendChat).not.toHaveBeenCalled()
  })

  it('all: answer details and queue notices go to the chat', async () => {
    const { recall } = await ask('all')
    const sent = recall.sendChat.mock.calls.map((c) => c[1])
    expect(sent.some((m) => m.includes('EST-002'))).toBe(true)
  })
})

describe('mp3Seconds', () => {
  it('estimates 128 kbps duration', () => {
    expect(mp3Seconds(Buffer.alloc(16_000))).toBe(1)
  })
})
