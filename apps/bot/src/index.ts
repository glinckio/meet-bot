import { statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { askAgent } from './agent/agent.js'
import { loadKnowledge } from './agent/rulesServer.js'
import { loadConfig } from './config.js'
import { createHaikuClassifier } from './gate/classifier.js'
import { MeetingService } from './live/service.js'
import { RecallClient } from './recall/client.js'
import { buildServer, type ServerDeps } from './server.js'
import { Store } from './store.js'
import { createVoice } from './voice/index.js'
import { toLanguageCode } from './voice/tts.js'

const config = loadConfig()

/**
 * The live meeting pipeline needs Anthropic + Recall + a public URL. Without them the server
 * still starts (health only), so a half-configured deploy never crash-loops.
 */
async function buildDeps(): Promise<{ deps?: ServerDeps; store?: Store; missing: string[] }> {
  const missing = (
    [
      ['ANTHROPIC_API_KEY', config.ANTHROPIC_API_KEY],
      ['RECALL_API_KEY', config.RECALL_API_KEY],
      ['PUBLIC_BASE_URL', config.PUBLIC_BASE_URL],
    ] as const
  )
    .filter(([, v]) => !v)
    .map(([k]) => k)
  if (missing.length) return { missing }

  const store = new Store(join(resolve(config.DATA_DIR), 'meetbot.db'))
  const kb = await loadKnowledge(resolve(config.KNOWLEDGE_DIR))
  const reposDir = resolve(config.REPOS_DIR)
  const service = new MeetingService({
    botName: config.BOT_NAME,
    botAliases: config.BOT_NAME_ALIASES,
    language: config.BOT_LANGUAGE,
    publicBaseUrl: config.PUBLIC_BASE_URL as string,
    chatMode: config.BOT_CHAT,
    stt: {
      provider: config.RECALL_STT_PROVIDER,
      model: config.RECALL_STT_MODEL,
      languageCode: toLanguageCode(config.BOT_LANGUAGE),
    },
    maxMeetingMinutes: config.MAX_MEETING_MINUTES,
    recall: new RecallClient({
      apiKey: config.RECALL_API_KEY as string,
      region: config.RECALL_REGION,
    }),
    voice: createVoice(config, join(resolve(config.DATA_DIR), 'tts-cache')),
    store,
    classify: createHaikuClassifier({
      model: config.GATE_MODEL,
      botName: config.BOT_NAME,
      aliases: config.BOT_NAME_ALIASES,
    }),
    answer: (q, transcript, project, hooks) =>
      askAgent(
        { question: q.text, askedBy: q.askedBy, transcript },
        { config, kb, project, onProgress: hooks.onProgress, onSpeech: hooks.onSpeech },
      ),
    debounceMs: config.DEBOUNCE_MS,
    questionDebounceMs: config.QUESTION_DEBOUNCE_MS,
    projectExists: (project) => {
      try {
        return statSync(join(reposDir, project)).isDirectory()
      } catch {
        return false
      }
    },
    log: {
      info: (o, m) => app.log.info(o, m),
      warn: (o, m) => app.log.warn(o, m),
      error: (o, m) => app.log.error(o, m),
    },
  })
  return { deps: { service }, store, missing }
}

const { deps, store, missing } = await buildDeps()
const app = buildServer(config, deps)

if (missing.length) app.log.warn({ missing }, 'meeting pipeline disabled: missing configuration')
else {
  if (!config.RECALL_WEBHOOK_SECRET)
    app.log.warn('RECALL_WEBHOOK_SECRET not set: every Recall webhook will be rejected')
  if (!config.ADMIN_TOKEN) app.log.warn('ADMIN_TOKEN not set: control API (/meetings) disabled')
  if (!config.ELEVENLABS_API_KEY || !config.ELEVENLABS_VOICE_ID)
    app.log.warn('ElevenLabs not configured: bots cannot be started')
}

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down')
  try {
    await deps?.service.close()
    await app.close()
    store?.close()
    process.exit(0)
  } catch (err) {
    app.log.error({ err }, 'error during shutdown')
    process.exit(1)
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))

try {
  await app.listen({ port: config.PORT, host: config.HOST })
} catch (err) {
  app.log.fatal({ err }, 'failed to start')
  process.exit(1)
}
