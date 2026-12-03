import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentResult } from '../src/agent/agent.js'
import type { ClassifyInput, ClassifyResult } from '../src/gate/classifier.js'
import { NamePrefilter } from '../src/gate/prefilter.js'
import { LIMIT_PHRASES, UsageLimits } from '../src/live/limits.js'
import { errorStage, MeetingService, type RecallApi } from '../src/live/service.js'
import { metrics } from '../src/metrics.js'
import { Meeting } from '../src/orchestrator.js'
import { type CreateBotInput, RecallError } from '../src/recall/client.js'
import { segmentKey, sourceTime, transcriptEventSchema } from '../src/recall/events.js'
import { signRecallPayload } from '../src/recall/verify.js'
import { runRetention, scheduleRetention, WEBHOOK_DEDUP_TTL_MS } from '../src/retention.js'
import { buildServer } from '../src/server.js'
import { monthKey, Store } from '../src/store.js'
import { TranscriptBuffer } from '../src/transcript/buffer.js'
import { Voice } from '../src/voice/index.js'
import { TtsError } from '../src/voice/tts.js'

const SECRET = `whsec_${Buffer.from('reliability-test-secret').toString('base64')}`
const TOKEN = 'admin-token-for-reliability'
const auth = { authorization: `Bearer ${TOKEN}` }
const teamsUrl = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0'
const silentLog = { info: () => {}, warn: () => {}, error: () => {} }

interface SetupOpts {
  limits?: { maxQuestions?: number; budget?: number; reserve?: number }
  store?: Store
  voice?: Voice
  answer?: () => Promise<AgentResult>
  log?: typeof silentLog
}

const okResult = (cost = 0.01): AgentResult => ({
  status: 'ok',
  answer: { spoken: 'Até um dia útil.', sources: ['EST-002'] },
  meta: { model: 'fake', durationMs: 5, costUsd: cost, toolCalls: [], denied: [] },
})

function setup(o: SetupOpts = {}) {
  const store = o.store ?? new Store(':memory:')
  const recall = {
    createBot: vi.fn(async (_input: CreateBotInput) => ({ id: 'bot-1', status: 'joining_call' })),
    getBot: vi.fn(async (id: string) => ({ id, status: 'in_call_recording' })),
    outputAudio: vi.fn(async (_id: string, _mp3: Buffer) => {}),
    sendChat: vi.fn(async (_id: string, _message: string) => {}),
    leaveCall: vi.fn(async (_id: string) => {}),
  } satisfies RecallApi
  const voice =
    o.voice ??
    new Voice(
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
      addressed: true,
      question: 'Qual o prazo do estorno no Pix?',
      needs_code: false,
      latencyMs: 1,
      costUsd: 0.0001,
      inputTokens: 1,
      outputTokens: 1,
    }),
  )
  const answer = vi.fn(o.answer ?? (async () => okResult()))
  const limits = o.limits
    ? new UsageLimits({
        store,
        maxQuestionsPerMeeting: o.limits.maxQuestions ?? 30,
        monthlyBudgetUsd: o.limits.budget ?? 15,
        reservePerQuestionUsd: o.limits.reserve ?? 0.5,
      })
    : undefined
  const service = new MeetingService({
    botName: 'Jarvis',
    botAliases: [],
    language: 'pt-BR',
    publicBaseUrl: 'https://bot.example',
    chatMode: 'off',
    stt: { provider: 'elevenlabs', languageCode: 'pt' },
    maxMeetingMinutes: 60,
    recall,
    voice,
    store,
    classify,
    answer,
    projectExists: (p) => p === 'demo-shop',
    log: o.log ?? silentLog,
    playbackDelay: async () => {},
    debounceMs: 20,
    questionDebounceMs: 20,
    ...(limits ? { limits } : {}),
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
  const startMeeting = () =>
    app.inject({
      method: 'POST',
      url: '/meetings',
      headers: auth,
      payload: { meetingUrl: teamsUrl },
    })
  return { app, store, recall, classify, answer, service, limits, startMeeting }
}

let seq = 0
function signed(payload: unknown, opts: { id?: string; at?: number } = {}) {
  const body = JSON.stringify(payload)
  const id = opts.id ?? `msg_${++seq}`
  return {
    payload: body,
    headers: {
      'content-type': 'application/json',
      ...signRecallPayload(SECRET, id, Math.floor((opts.at ?? Date.now()) / 1000), body),
    },
  }
}

type Word = { text: string; start?: number; end?: number }
const transcript = (words: Word[] | string, name = 'Ana', botId = 'bot-1') => ({
  event: 'transcript.data',
  data: {
    data: {
      words: (typeof words === 'string'
        ? words.split(' ').map((text): Word => ({ text }))
        : words
      ).map((w) => ({
        text: w.text,
        ...(w.start !== undefined ? { start_timestamp: { relative: w.start } } : {}),
        ...(w.end !== undefined ? { end_timestamp: { relative: w.end } } : {}),
      })),
      participant: { id: 1, name },
    },
    bot: { id: botId },
  },
})

const status = (code: string, botId = 'bot-1') => ({
  event: `bot.${code}`,
  data: { data: { code }, bot: { id: botId } },
})

const post = (app: ReturnType<typeof setup>['app'], url: string, s: ReturnType<typeof signed>) =>
  app.inject({ method: 'POST', url, ...s })

beforeEach(() => metrics.reset())
afterEach(() => vi.useRealTimers())

describe('webhook signature, freshness and deduplication', () => {
  it('rejects invalid signatures and stale timestamps, and counts them', async () => {
    const { app, classify } = setup()
    const s = signed(transcript('Jarvis, qual o prazo?'))
    const tampered = await post(app, '/recall/realtime', {
      ...s,
      payload: s.payload.replace('prazo', 'preço'),
    })
    expect(tampered.statusCode).toBe(401)
    const stale = await post(
      app,
      '/recall/realtime',
      signed(transcript('Jarvis, oi?'), { at: Date.now() - 10 * 60_000 }),
    )
    expect(stale.statusCode).toBe(401)
    expect(classify).not.toHaveBeenCalled()
    expect(
      metrics.counter('webhook_rejected_total', {
        endpoint: 'realtime',
        reason: 'no matching signature',
      }),
    ).toBe(1)
    expect(
      metrics.counter('webhook_rejected_total', {
        endpoint: 'realtime',
        reason: 'timestamp outside tolerance',
      }),
    ).toBe(1)
  })

  it('processes a retried delivery (same webhook id) only once', async () => {
    const { app, answer, classify, startMeeting } = setup()
    await startMeeting()
    const s = signed(transcript('Jarvis, qual o prazo do estorno no Pix?'), { id: 'msg_retry' })
    const first = await post(app, '/recall/realtime', s)
    // Recall re-sends it (e.g. our 200 was lost), re-signed with a newer timestamp.
    const retry = await post(
      app,
      '/recall/realtime',
      signed(transcript('Jarvis, qual o prazo do estorno no Pix?'), { id: 'msg_retry' }),
    )
    expect(first.json()).toEqual({ ok: true })
    expect(retry.statusCode).toBe(200)
    expect(retry.json()).toEqual({ ok: true, duplicate: true })
    await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1), { timeout: 2000 })
    await new Promise((r) => setTimeout(r, 100))
    expect(classify).toHaveBeenCalledTimes(1)
    expect(answer).toHaveBeenCalledTimes(1)
    expect(metrics.counter('webhook_duplicate_total', { endpoint: 'realtime' })).toBe(1)
  })

  it('remembers delivery ids across a restart (same database)', async () => {
    const store = new Store(':memory:')
    expect(store.claimWebhook('msg_a')).toBe(true)
    // A new service on the same store (restart) still sees the id.
    const { app } = setup({ store })
    const res = await post(app, '/recall/webhook', signed(status('joining_call'), { id: 'msg_a' }))
    expect(res.json()).toEqual({ ok: true, duplicate: true })
  })

  it('a delivery whose processing failed is released, so the retry is processed', async () => {
    const { app, service } = setup()
    const spy = vi.spyOn(service, 'onStatus').mockImplementationOnce(() => {
      throw new Error('database is locked')
    })
    const first = await post(
      app,
      '/recall/webhook',
      signed(status('joining_call'), { id: 'msg_f' }),
    )
    expect(first.statusCode).toBe(500)
    const retry = await post(
      app,
      '/recall/webhook',
      signed(status('joining_call'), { id: 'msg_f' }),
    )
    expect(retry.statusCode).toBe(200)
    expect(retry.json()).toEqual({ ok: true })
    expect(spy).toHaveBeenCalledTimes(2)
    expect(metrics.counter('webhook_failed_total', { endpoint: 'status' })).toBe(1)
  })

  it('falls back to processing when the dedup table is unavailable', async () => {
    const store = new Store(':memory:')
    const { app, service } = setup({ store })
    vi.spyOn(store, 'claimWebhook').mockImplementation(() => {
      throw new Error('disk I/O error')
    })
    const spy = vi.spyOn(service, 'onStatus')
    const res = await post(app, '/recall/webhook', signed(status('joining_call')))
    expect(res.statusCode).toBe(200)
    expect(spy).toHaveBeenCalledTimes(1)
  })
})

describe('transcript ordering and integrity', () => {
  it('drops the same segment re-sent under a new delivery id', async () => {
    const { app, answer, startMeeting } = setup()
    await startMeeting()
    const words: Word[] = [
      { text: 'Jarvis,', start: 1, end: 1.3 },
      { text: 'qual', start: 1.4, end: 1.6 },
      { text: 'o', start: 1.6, end: 1.7 },
      { text: 'prazo?', start: 1.7, end: 2 },
    ]
    await post(app, '/recall/realtime', signed(transcript(words)))
    await post(app, '/recall/realtime', signed(transcript(words)))
    await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1), { timeout: 2000 })
    await new Promise((r) => setTimeout(r, 100))
    expect(answer).toHaveBeenCalledTimes(1)
    expect(metrics.counter('transcript_duplicate_total')).toBe(1)
  })

  it('segment identity needs timestamps (bare text is not unique)', () => {
    const bare = transcriptEventSchema.parse(transcript('sim'))
    expect(segmentKey(bare)).toBeUndefined()
    const timed = transcriptEventSchema.parse(transcript([{ text: 'sim', start: 3, end: 3.2 }]))
    expect(segmentKey(timed)).toBe('1|3|3.2|sim')
  })

  it('keeps malformed timestamps from dropping the words', () => {
    const evt = transcript('Jarvis, oi?') as {
      data: { data: { words: Record<string, unknown>[] } }
    }
    ;(evt.data.data.words[0] as Record<string, unknown>).end_timestamp = { relative: 'soon' }
    ;(evt.data.data.words[1] as Record<string, unknown>).start_timestamp = 'garbage'
    const parsed = transcriptEventSchema.safeParse(evt)
    expect(parsed.success).toBe(true)
    expect(parsed.data?.data.data.words.map((w) => w.text)).toEqual(['Jarvis,', 'oi?'])
  })

  it('source time: recording offset (our clock) first, Recall absolute time as fallback', () => {
    const abs = '2026-01-01T00:00:01.000Z'
    expect(sourceTime({ relative: 2, absolute: abs }, 1_000)).toBe(3_000)
    expect(sourceTime({ relative: 2, absolute: abs }, undefined)).toBe(
      Date.UTC(2026, 0, 1, 0, 0, 1),
    )
    expect(sourceTime({ relative: 2 }, 1_000)).toBe(3_000)
    expect(sourceTime({ relative: 2 }, undefined)).toBeUndefined()
    expect(sourceTime({ absolute: 'not a date' }, undefined)).toBeUndefined()
    expect(sourceTime(undefined, 0)).toBeUndefined()
  })

  it('a skewed Recall clock alone never marks speech as stale', async () => {
    const { app, classify, startMeeting, service } = setup()
    await startMeeting()
    // No recording start known; absolute time says "10 minutes ago" (skew): still a question.
    const evt = transcript('Jarvis, qual o prazo?') as {
      data: { data: { words: Record<string, unknown>[] } }
    }
    const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString()
    for (const w of evt.data.data.words) w.end_timestamp = { absolute: tenMinAgo }
    await post(app, '/recall/realtime', signed(evt))
    await service.close()
    expect(classify).toHaveBeenCalledTimes(1)
    expect(metrics.counter('transcript_stale_total')).toBe(0)
  })

  it('the buffer orders by time said, not arrival', () => {
    const b = new TranscriptBuffer()
    b.add({ speaker: 'A', text: 'segundo', timestamp: 2_000 })
    b.add({ speaker: 'B', text: 'terceiro', timestamp: 3_000 })
    b.add({ speaker: 'C', text: 'primeiro', timestamp: 1_000 })
    b.add({ speaker: 'D', text: 'ruim', timestamp: Number.NaN })
    expect(b.last(10).map((u) => u.text)).toEqual(['primeiro', 'segundo', 'terceiro'])
  })

  it('joins chunks of one speaker in spoken order even if they arrive swapped', async () => {
    const classify = vi.fn(async (input: ClassifyInput) => ({
      addressed: true,
      question: input.text,
      needs_code: false,
      latencyMs: 1,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
    }))
    const m = new Meeting({
      botName: 'Jarvis',
      prefilter: new NamePrefilter('Jarvis', []),
      classify,
      answer: async () => okResult(),
      output: { say: () => {}, chat: () => {} },
      debounceMs: 10,
    })
    m.hear({ speaker: 'Ana', text: 'o prazo do estorno?', timestamp: 2_000 })
    m.hear({ speaker: 'Ana', text: 'Jarvis, qual', timestamp: 1_000 })
    await m.idle()
    expect(classify.mock.calls[0]?.[0].text).toBe('Jarvis, qual o prazo do estorno?')
  })

  it('a segment delivered minutes late is context only, never a question', async () => {
    const { app, service, classify, startMeeting } = setup()
    await startMeeting()
    await post(app, '/recall/webhook', signed(status('in_call_recording')))
    // Pretend recording started 10 minutes ago; the words were said at second 5.
    const session = (
      service as unknown as { sessions: Map<string, { recordingStartedAt?: number }> }
    ).sessions.get('bot-1')
    if (session) session.recordingStartedAt = Date.now() - 10 * 60_000
    await post(
      app,
      '/recall/realtime',
      signed(transcript([{ text: 'Jarvis, qual o prazo?', start: 5, end: 6 }])),
    )
    await service.close()
    expect(classify).not.toHaveBeenCalled()
    expect(metrics.counter('transcript_stale_total')).toBe(1)
  })

  it('ignores transcripts and status regressions after the meeting ended', async () => {
    const { app, store, classify, startMeeting } = setup()
    await startMeeting()
    await post(app, '/recall/webhook', signed(status('call_ended')))
    expect(store.getMeeting('bot-1')?.ended_at).toBeTruthy()
    // A late "in_call_recording" (out of order) must not revive it.
    await post(app, '/recall/webhook', signed(status('in_call_recording')))
    expect(store.getMeeting('bot-1')?.status).toBe('call_ended')
    await post(app, '/recall/realtime', signed(transcript('Jarvis, qual o prazo?')))
    await new Promise((r) => setTimeout(r, 80))
    expect(classify).not.toHaveBeenCalled()
    expect(metrics.counter('webhook_late_status_total')).toBe(1)
  })
})

describe('usage limits', () => {
  it('stops at MAX_QUESTIONS_PER_MEETING and says so in the call', async () => {
    const { app, answer, recall, store, startMeeting } = setup({ limits: { maxQuestions: 1 } })
    await startMeeting()
    await post(app, '/recall/realtime', signed(transcript('Jarvis, qual o prazo do Pix?')))
    await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1), { timeout: 2000 })
    await post(app, '/recall/realtime', signed(transcript('Jarvis, e no cartão?', 'Bruno')))
    await vi.waitFor(
      () => expect(store.events('bot-1').some((e) => e.kind === 'limited')).toBe(true),
      { timeout: 2000 },
    )
    expect(answer).toHaveBeenCalledTimes(1)
    const said = recall.outputAudio.mock.calls.map((c) => String(c[1]))
    await vi.waitFor(() =>
      expect(recall.outputAudio.mock.calls.map((c) => String(c[1])).join('\n')).toContain(
        'máximo de perguntas',
      ),
    )
    expect(said.length).toBeGreaterThan(0)
    expect(metrics.counter('limit_exhausted_total', { reason: 'question-limit' })).toBe(1)
  })

  it('counts answers already given before a restart', () => {
    const store = new Store(':memory:')
    store.addEvent('bot-9', 'answer', {})
    store.addEvent('bot-9', 'answer', {})
    const limits = new UsageLimits({
      store,
      maxQuestionsPerMeeting: 2,
      monthlyBudgetUsd: 15,
      reservePerQuestionUsd: 0.5,
    })
    expect(limits.check('bot-9')).toEqual({ ok: false, reason: 'question-limit' })
    expect(limits.check('bot-other')).toEqual({ ok: true })
  })

  it('enforces the monthly budget with reservations, so concurrent questions cannot overshoot', () => {
    const store = new Store(':memory:')
    store.addUsage(14)
    const limits = new UsageLimits({
      store,
      maxQuestionsPerMeeting: 30,
      monthlyBudgetUsd: 15,
      reservePerQuestionUsd: 0.5,
    })
    const a = limits.admit('m1') // 14 + 0.5 ≤ 15
    const b = limits.admit('m2') // 14 + 0.5 + 0.5 ≤ 15
    const c = limits.admit('m3') // would be 15.5
    expect(a.ok && b.ok).toBe(true)
    expect(c).toMatchObject({ ok: false, reason: 'budget', spoken: LIMIT_PHRASES.budget })
    if (a.ok) a.release?.()
    expect(limits.admit('m3').ok).toBe(true)
  })

  it('refuses to start a bot when the budget is exhausted', async () => {
    const store = new Store(':memory:')
    store.addUsage(15)
    const { startMeeting, recall } = setup({ store, limits: { budget: 15 } })
    const res = await startMeeting()
    expect(res.statusCode).toBe(429)
    expect(recall.createBot).not.toHaveBeenCalled()
  })

  it('charges agent and gate spend to the monthly ledger', async () => {
    const { app, store, answer, startMeeting } = setup({ limits: {} })
    await startMeeting()
    await post(app, '/recall/realtime', signed(transcript('Jarvis, qual o prazo?')))
    await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1), { timeout: 2000 })
    await vi.waitFor(() => expect(store.monthlyCost()).toBeCloseTo(0.0101, 6))
  })

  it('without limits configured, behavior is unchanged', async () => {
    const { app, answer, startMeeting } = setup()
    await startMeeting()
    for (const name of ['Ana', 'Bruno', 'Carla']) {
      await post(app, '/recall/realtime', signed(transcript('Jarvis, qual o prazo?', name)))
      await new Promise((r) => setTimeout(r, 60))
    }
    await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(3), { timeout: 3000 })
  })

  it('monthKey is per UTC month', () => {
    expect(monthKey(Date.UTC(2026, 11, 31, 23, 59))).toBe('2026-12')
    expect(monthKey(Date.UTC(2027, 0, 1))).toBe('2027-01')
  })
})

describe('retention', () => {
  const DAY = 24 * 60 * 60_000

  it('deletes expired meetings and their events, keeps recent and live ones', async () => {
    const store = new Store(':memory:')
    const now = Date.now()
    vi.useFakeTimers({ now: now - 10 * DAY, toFake: ['Date'] })
    store.createMeeting({ id: 'old', meetingUrl: 'u', project: 'p', status: 'done' })
    store.addEvent('old', 'question', { question: 'x', askedBy: 'Ana' })
    store.setStatus('old', 'done', true)
    store.createMeeting({ id: 'old-live', meetingUrl: 'u', project: 'p', status: 'in_call' })
    store.createMeeting({ id: 'never-ended', meetingUrl: 'u', project: 'p', status: 'joining' })
    store.addUsage(3)
    store.claimWebhook('msg_old')
    vi.setSystemTime(now - 6 * DAY)
    store.createMeeting({ id: 'boundary', meetingUrl: 'u', project: 'p', status: 'done' })
    store.setStatus('boundary', 'done', true)
    vi.useRealTimers()
    store.createMeeting({ id: 'new', meetingUrl: 'u', project: 'p', status: 'done' })
    store.addEvent('new', 'question', { question: 'y' })
    store.claimWebhook('msg_new')

    const r = await runRetention({
      store,
      days: 7,
      activeIds: () => ['old-live'],
      log: silentLog,
      now: () => now,
    })
    expect(r).toMatchObject({ meetings: 2, events: 1, webhooks: 1 })
    expect(store.getMeeting('old')).toBeUndefined()
    expect(store.getMeeting('never-ended')).toBeUndefined()
    expect(store.getMeeting('old-live')).toBeDefined() // live session: untouched
    expect(store.getMeeting('boundary')).toBeDefined() // 6 days < 7
    expect(store.events('new')).toHaveLength(1)
    expect(store.claimWebhook('msg_new')).toBe(false) // still deduplicated
    // The monthly total is not personal data and the budget needs it.
    expect(store.monthlyCost(now - 10 * DAY)).toBe(3)
  })

  it('keeps webhook ids for the dedup window even with short retention', async () => {
    const store = new Store(':memory:')
    const now = Date.now()
    store.claimWebhook('recent', now - WEBHOOK_DEDUP_TTL_MS + 60_000)
    store.claimWebhook('expired', now - WEBHOOK_DEDUP_TTL_MS - 60_000)
    const r = await runRetention({
      store,
      days: 1,
      activeIds: () => [],
      log: silentLog,
      now: () => now,
    })
    expect(r?.webhooks).toBe(1)
    expect(store.claimWebhook('recent')).toBe(false)
  })

  it('cleanup failures are logged and counted, never thrown', async () => {
    const error = vi.fn()
    const r = await runRetention({
      store: {
        purgeExpired: () => {
          throw new Error('database is locked')
        },
      },
      days: 7,
      activeIds: () => [],
      log: { info: () => {}, error },
    })
    expect(r).toBeUndefined()
    expect(error).toHaveBeenCalledWith({ error: 'database is locked' }, 'retention cleanup failed')
    expect(metrics.counter('retention_failures_total', { target: 'database' })).toBe(1)
  })

  it('an audio cleanup failure does not undo the database cleanup', async () => {
    const store = new Store(':memory:')
    const r = await runRetention({
      store,
      days: 7,
      activeIds: () => [],
      purgeAudio: async () => {
        throw new Error('EACCES')
      },
      log: silentLog,
    })
    expect(r).toMatchObject({ audio: 0 })
    expect(metrics.counter('retention_failures_total', { target: 'audio' })).toBe(1)
  })

  it('schedules runs without keeping the process alive', () => {
    const purgeExpired = vi.fn(() => ({ meetings: 0, events: 0, webhooks: 0 }))
    const stop = scheduleRetention(
      { store: { purgeExpired }, days: 7, activeIds: () => [], log: silentLog },
      1_000_000,
    )
    expect(purgeExpired).toHaveBeenCalledTimes(1)
    stop()
  })
})

describe('failure handling', () => {
  it('a database failure while recording telemetry does not break the answer', async () => {
    const store = new Store(':memory:')
    const { app, answer, recall, startMeeting } = setup({ store })
    await startMeeting()
    vi.spyOn(store, 'addEvent').mockImplementation(() => {
      throw new Error('SQLITE_FULL')
    })
    await post(app, '/recall/realtime', signed(transcript('Jarvis, qual o prazo?')))
    await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1), { timeout: 2000 })
    await vi.waitFor(() =>
      expect(recall.outputAudio.mock.calls.map((c) => String(c[1])).join('\n')).toContain(
        'um dia útil',
      ),
    )
    expect(metrics.counter('errors_total', { stage: 'store' })).toBeGreaterThan(0)
  })

  it('if the meeting cannot be recorded, the bot is taken out of the call', async () => {
    const store = new Store(':memory:')
    vi.spyOn(store, 'createMeeting').mockImplementation(() => {
      throw new Error('SQLITE_READONLY')
    })
    const { startMeeting, recall } = setup({ store })
    const res = await startMeeting()
    expect(res.statusCode).toBe(500)
    expect(recall.leaveCall).toHaveBeenCalledWith('bot-1')
  })

  it('TTS failures are counted and the queue keeps going', async () => {
    let fail = true
    const voice = new Voice(
      {
        synthesize: async (t) => {
          if (fail && t.includes('dia útil')) {
            fail = false
            throw new TtsError('ElevenLabs HTTP 500: oops', 500)
          }
          return { audio: Buffer.from(`mp3:${t}`), characters: 1, latencyMs: 1, cached: false }
        },
      },
      'Jarvis',
    )
    const { app, answer, startMeeting, service } = setup({ voice })
    await startMeeting()
    await post(app, '/recall/realtime', signed(transcript('Jarvis, qual o prazo?')))
    await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1), { timeout: 2000 })
    await post(app, '/recall/realtime', signed(transcript('Jarvis, e no cartão?', 'Bruno')))
    await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(2), { timeout: 2000 })
    await service.close()
    expect(metrics.counter('tts_failures_total')).toBe(1)
    expect(metrics.counter('errors_total', { stage: 'tts' })).toBe(1)
  })

  it('agent failures are recorded with their category, without content', async () => {
    const warn = vi.fn()
    const { app, store, startMeeting, service } = setup({
      log: { info: () => {}, warn, error: () => {} },
      answer: async () => ({
        status: 'error',
        answer: { spoken: 'Tive um problema.', sources: [] },
        meta: {
          model: 'fake',
          durationMs: 3,
          toolCalls: [],
          denied: [],
          error: 'prompt is too long',
          errorKind: 'context_window',
        },
      }),
    })
    await startMeeting()
    await post(app, '/recall/realtime', signed(transcript('Jarvis, qual o prazo?')))
    await vi.waitFor(
      () => expect(store.events('bot-1').some((e) => e.kind === 'answer')).toBe(true),
      { timeout: 2000 },
    )
    await service.close()
    const ev = store.events('bot-1').find((e) => e.kind === 'answer')
    expect(JSON.parse(ev?.data ?? '{}')).toMatchObject({
      status: 'error',
      errorKind: 'context_window',
    })
    expect(metrics.counter('agent_errors_total', { kind: 'context_window' })).toBe(1)
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ errorKind: 'context_window' }),
      'agent did not answer',
    )
  })

  it('error stages', () => {
    expect(errorStage(new TtsError('x'))).toBe('tts')
    expect(errorStage(new RecallError('x', 500))).toBe('recall')
    expect(errorStage(new Error('x'))).toBe('pipeline')
  })
})

describe('logging privacy', () => {
  it('the "heard" log carries no participant name or text', async () => {
    const info = vi.fn()
    const { app, startMeeting, service } = setup({ log: { info, warn: () => {}, error: () => {} } })
    await startMeeting()
    await post(app, '/recall/realtime', signed(transcript('Jarvis, qual o prazo?', 'Maria Silva')))
    await service.close()
    const heard = info.mock.calls.find((c) => c[1] === 'heard')?.[0]
    expect(heard).toMatchObject({ botId: 'bot-1', words: 4, name: true })
    expect(JSON.stringify(heard)).not.toContain('Maria')
    expect(JSON.stringify(heard)).not.toContain('prazo')
  })
})

describe('metrics endpoint', () => {
  it('is admin-only and reports counters and timings', async () => {
    const { app, startMeeting, answer } = setup()
    expect((await app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(401)
    await startMeeting()
    await post(app, '/recall/realtime', signed(transcript('Jarvis, qual o prazo?')))
    await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1), { timeout: 2000 })
    await vi.waitFor(() => expect(metrics.counter('agent_runs_total', { status: 'ok' })).toBe(1))
    const res = await app.inject({ method: 'GET', url: '/metrics', headers: auth })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.counters).toMatchObject({
      questions_total: 1,
      'agent_runs_total{status=ok}': 1,
      'webhook_processed_total{endpoint=realtime}': 1,
      transcript_segments_total: 1,
    })
    expect(body.timings['gate_ms{result=addressed}'].count).toBe(1)
    expect(body.timings['agent_ms{status=ok}'].count).toBe(1)
    expect(body.timings.transcript_processing_ms.count).toBe(1)
  })
})

describe('TTS cache retention', () => {
  it('removes old answer audio but keeps fixed phrases and fillers', async () => {
    const { mkdtempSync, readdirSync, rmSync, utimesSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { CachedTts } = await import('../src/voice/cache.js')
    const dir = mkdtempSync(join(tmpdir(), 'meetbot-tts-'))
    try {
      const engine = {
        synthesize: async (t: string) => ({
          audio: Buffer.from(t),
          characters: t.length,
          latencyMs: 1,
          cached: false,
        }),
      }
      const cache = new CachedTts(engine, dir, 'fp')
      const voice = new Voice(cache, 'Jarvis')
      await voice.phrase('greeting')
      await voice.speak('Resposta antiga sobre o estorno.')
      await voice.speak('Resposta nova.')
      const old = new Date(Date.now() - 10 * 24 * 60 * 60_000)
      for (const name of readdirSync(dir)) {
        if (name !== `${cache.keyFor(voice.phrases.greeting)}.mp3`) continue
        utimesSync(join(dir, name), old, old)
      }
      utimesSync(join(dir, `${cache.keyFor('Resposta antiga sobre o estorno.')}.mp3`), old, old)

      const removed = await voice.purgeCache(Date.now() - 7 * 24 * 60 * 60_000)
      expect(removed).toBe(1)
      const left = readdirSync(dir)
      expect(left).toContain(`${cache.keyFor(voice.phrases.greeting)}.mp3`)
      expect(left).toContain(`${cache.keyFor('Resposta nova.')}.mp3`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
