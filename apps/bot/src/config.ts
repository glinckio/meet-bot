import { z } from 'zod'

/** Treats empty strings (e.g. `FOO=` in .env) as "not set". */
const optionalString = z.preprocess((v) => (v === '' ? undefined : v), z.string().optional())

const intWithDefault = (def: number) =>
  z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().positive().default(def))

const csv = z.preprocess(
  (v) => (v === '' || v === undefined ? [] : v),
  z.union([
    z.array(z.string()),
    z.string().transform((s) =>
      s
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    ),
  ]),
)

const envSchema = z.object({
  // App
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: intWithDefault(8080),
  HOST: z.string().default('0.0.0.0'),
  PUBLIC_BASE_URL: z.preprocess((v) => (v === '' ? undefined : v), z.url().optional()),
  ADMIN_TOKEN: optionalString,
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  // Bot
  BOT_NAME: z.string().min(1).default('Jarvis'),
  BOT_NAME_ALIASES: csv,
  BOT_LANGUAGE: z.string().default('pt-BR'),
  DEFAULT_PROJECT: z.string().default('demo-shop'),
  /** Meeting chat: off (voice only) | notice (pinned join notice) | all (also answer details). */
  BOT_CHAT: z.enum(['off', 'notice', 'all']).default('off'),
  /** Silence (ms) that closes what someone said; shorter when it already ends with "?". */
  DEBOUNCE_MS: intWithDefault(900),
  QUESTION_DEBOUNCE_MS: intWithDefault(400),

  // Anthropic (required from Phase 2 on)
  ANTHROPIC_API_KEY: optionalString,
  AGENT_MODEL: z.string().default('claude-sonnet-5-5'),
  AGENT_DEEP_MODEL: z.string().default('claude-opus-5-5'),
  GATE_MODEL: z.string().default('claude-haiku-5-5'),
  AGENT_TIMEOUT_SECONDS: intWithDefault(60),
  AGENT_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('low'),
  AGENT_MAX_TURNS: intWithDefault(12),
  AGENT_MAX_BUDGET_USD: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce.number().positive().default(0.5),
  ),

  // Recall.ai (required from Phase 5 on)
  RECALL_API_KEY: optionalString,
  RECALL_REGION: z.string().default('eu-central-1'),
  /** Workspace verification secret (whsec_...). Without it every Recall webhook is rejected. */
  RECALL_WEBHOOK_SECRET: optionalString,
  /**
   * Speech-to-text used by Recall. Recall's own streaming STT is low-latency only in English;
   * for pt-BR use a third-party provider whose key is saved in the Recall dashboard.
   */
  RECALL_STT_PROVIDER: z.enum(['elevenlabs', 'deepgram', 'recallai']).default('elevenlabs'),
  RECALL_STT_MODEL: optionalString,

  // ElevenLabs (required from Phase 4 on)
  ELEVENLABS_API_KEY: optionalString,
  ELEVENLABS_VOICE_ID: optionalString,
  ELEVENLABS_MODEL_ID: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().default('eleven_flash_v2_5'),
  ),
  TTS_TIMEOUT_SECONDS: intWithDefault(15),

  // Limits
  MAX_MEETING_MINUTES: intWithDefault(60),
  MAX_QUESTIONS_PER_MEETING: intWithDefault(30),
  MONTHLY_BUDGET_USD: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce.number().positive().default(15),
  ),
  TRANSCRIPT_RETENTION_DAYS: intWithDefault(7),

  // Paths
  REPOS_DIR: z.string().default('/repos'),
  KNOWLEDGE_DIR: z.string().default('/app/knowledge'),
  DATA_DIR: z.string().default('/app/data'),
})

export type Config = z.infer<typeof envSchema>

export class ConfigError extends Error {
  override name = 'ConfigError'
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = envSchema.safeParse(env)
  if (!result.success) {
    throw new ConfigError(`Invalid environment:\n${z.prettifyError(result.error)}`)
  }
  return result.data
}
