/**
 * Lists ElevenLabs voices to pick ELEVENLABS_VOICE_ID. Free: listing costs no credits.
 * Needs an API key with the "Voices: Read" permission.
 *
 *   pnpm voices                 # voices in your account (My Voices + premade)
 *   pnpm voices --library       # Voice Library, Brazilian Portuguese (add one to My Voices on the site)
 *   pnpm voices --library --gender female --limit 30
 *
 * Each row has a preview link: listen in the browser before spending credits.
 */
import { parseArgs } from 'node:util'
import { loadConfig } from '../config.js'

const { values } = parseArgs({
  options: {
    library: { type: 'boolean' },
    locale: { type: 'string', default: 'pt-BR' },
    gender: { type: 'string' },
    limit: { type: 'string', default: '25' },
    all: { type: 'boolean' },
  },
})

const config = loadConfig()
if (!config.ELEVENLABS_API_KEY) {
  process.stderr.write('Set ELEVENLABS_API_KEY in .env\n')
  process.exit(2)
}

type Json = Record<string, unknown>
const str = (v: unknown) => (typeof v === 'string' ? v : '')

async function get(path: string, params: Record<string, string>): Promise<Json> {
  const url = new URL(path, 'https://api.elevenlabs.io')
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v)
  const res = await fetch(url, {
    headers: { 'xi-api-key': config.ELEVENLABS_API_KEY ?? '' },
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 300)
    process.stderr.write(
      `ElevenLabs HTTP ${res.status}: ${detail}\n` +
        (res.status === 401 ? 'A chave precisa da permissão "Voices: Read".\n' : ''),
    )
    process.exit(1)
  }
  return (await res.json()) as Json
}

interface Row {
  id: string
  name: string
  info: string
  preview: string
  current: boolean
}

const language = (values.locale ?? 'pt-BR').split('-')[0] ?? 'pt'
const limit = values.limit ?? '25'
let rows: Row[]

if (values.library) {
  const data = await get('/v1/shared-voices', {
    language,
    locale: values.locale ?? '',
    gender: values.gender ?? '',
    page_size: limit,
    sort: 'trending',
  })
  const voices = (data.voices as Json[] | undefined) ?? []
  rows = voices.map((v) => ({
    id: str(v.voice_id),
    name: str(v.name),
    info: [v.gender, v.age, v.accent, v.locale, v.use_case, v.descriptive]
      .map(str)
      .filter(Boolean)
      .join(' · '),
    preview: str(v.preview_url),
    current: str(v.voice_id) === config.ELEVENLABS_VOICE_ID,
  }))
} else {
  const data = await get('/v2/voices', { page_size: '100' })
  const voices = (data.voices as Json[] | undefined) ?? []
  rows = voices
    .map((v) => {
      const labels = (v.labels as Json | undefined) ?? {}
      const langs = ((v.verified_languages as Json[] | undefined) ?? []).filter(
        (l) => str(l.language) === language,
      )
      const ptPreview = langs.find((l) => str(l.locale) === values.locale) ?? langs[0]
      return {
        id: str(v.voice_id),
        name: str(v.name),
        info: [
          str(v.category),
          ...[labels.gender, labels.age, labels.accent].map(str),
          langs.length
            ? `${language}: ${[...new Set(langs.map((l) => str(l.locale) || str(l.accent)))].join(', ')}`
            : '',
        ]
          .filter(Boolean)
          .join(' · '),
        preview: str(ptPreview?.preview_url) || str(v.preview_url),
        current: str(v.voice_id) === config.ELEVENLABS_VOICE_ID,
        speaksLanguage: langs.length > 0,
      }
    })
    .filter((r) => values.all || r.speaksLanguage || r.current)
}

if (!rows.length) {
  process.stdout.write(
    values.library
      ? 'Nenhuma voz encontrada com esses filtros.\n'
      : `Nenhuma voz da conta verificada em "${language}". Use --all para ver todas, ou --library para buscar na biblioteca.\n`,
  )
  process.exit(0)
}

for (const r of rows) {
  process.stdout.write(
    `${r.current ? '▶' : ' '} ${r.id}  ${r.name}\n    ${r.info || '—'}\n` +
      (r.preview ? `    ouvir: ${r.preview}\n` : ''),
  )
}
process.stdout.write(
  `\n${rows.length} vozes. ▶ = ELEVENLABS_VOICE_ID atual` +
    (config.ELEVENLABS_VOICE_ID && !rows.some((r) => r.current)
      ? ' (a atual não está nesta lista; pode ser uma voz da biblioteca).'
      : '.') +
    (values.library
      ? ' Se a síntese falhar com uma voz da biblioteca, adicione-a em "My Voices" no site.\n'
      : '\n'),
)
