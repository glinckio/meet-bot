/**
 * Makes text safe to speak in pt-BR before it goes to TTS. The agent is already told to write
 * "como se fala"; this is the safety net for what slips through: markdown, file paths, R$,
 * percentages, "10x", times, digits and acronyms.
 */

const UNITS = [
  'zero',
  'um',
  'dois',
  'três',
  'quatro',
  'cinco',
  'seis',
  'sete',
  'oito',
  'nove',
  'dez',
  'onze',
  'doze',
  'treze',
  'catorze',
  'quinze',
  'dezesseis',
  'dezessete',
  'dezoito',
  'dezenove',
]
const TENS = [
  '',
  '',
  'vinte',
  'trinta',
  'quarenta',
  'cinquenta',
  'sessenta',
  'setenta',
  'oitenta',
  'noventa',
]
const HUNDREDS = [
  '',
  'cento',
  'duzentos',
  'trezentos',
  'quatrocentos',
  'quinhentos',
  'seiscentos',
  'setecentos',
  'oitocentos',
  'novecentos',
]

const feminize = (w: string) =>
  w === 'um'
    ? 'uma'
    : w === 'dois'
      ? 'duas'
      : w.endsWith('entos')
        ? w.replace(/entos$/, 'entas')
        : w

function below1000(n: number, fem: boolean): string {
  if (n === 100) return 'cem'
  const parts: string[] = []
  const h = Math.floor(n / 100)
  const rest = n % 100
  if (h) parts.push(HUNDREDS[h] ?? '')
  if (rest >= 20) {
    parts.push(TENS[Math.floor(rest / 10)] ?? '')
    if (rest % 10) parts.push(UNITS[rest % 10] ?? '')
  } else if (rest || !h) {
    parts.push(UNITS[rest] ?? '')
  }
  return parts.map((p) => (fem ? feminize(p) : p)).join(' e ')
}

/** Joiner before the last group: "mil e cem", "mil e vinte", but "mil duzentos e trinta". */
const joiner = (rest: number) => (rest < 100 || rest % 100 === 0 ? ' e ' : ' ')

/** Integer to pt-BR words, 0 to 999.999.999. Larger numbers come back as digits. */
export function numberToWords(n: number, fem = false): string {
  if (!Number.isInteger(n) || n < 0 || n > 999_999_999) return String(n)
  if (n < 1000) return below1000(n, fem)
  if (n < 1_000_000) {
    const t = Math.floor(n / 1000)
    const rest = n % 1000
    const head = t === 1 ? 'mil' : `${below1000(t, fem)} mil`
    return rest ? `${head}${joiner(rest)}${below1000(rest, fem)}` : head
  }
  const m = Math.floor(n / 1_000_000)
  const rest = n % 1_000_000
  const head = m === 1 ? 'um milhão' : `${below1000(m, false)} milhões`
  if (!rest) return head
  return `${head}${rest < 1000 ? joiner(rest) : ' '}${numberToWords(rest, fem)}`
}

/** Nouns that make the number before them feminine: "duas parcelas", "uma unidade". */
const FEMININE_NOUNS =
  /^(vez|vezes|parcela|parcelas|hora|horas|unidade|unidades|semana|semanas|tentativa|tentativas|regra|regras|linha|linhas|pessoa|pessoas|compra|compras|entrega|entregas)$/i

const parseInt_ = (digits: string) => Number(digits.replace(/\./g, ''))

const ACRONYMS: Record<string, string> = {
  CPF: 'cê pê éfe',
  CNPJ: 'cê ene pê jota',
  SKU: 'ésse cá u',
  CD: 'cê dê',
  API: 'a pê i',
  UF: 'u éfe',
  URL: 'u érre éle',
  ID: 'ai di',
  SLA: 'ésse éle a',
}

function stripMarkdown(s: string): string {
  return s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
    .replace(/(\*\*|__|\*|_|~~)(\S(?:.*?\S)?)\1/g, '$2')
    .replace(/[|>]/g, ' ')
}

export function normalizeForSpeech(input: string): string {
  let s = stripMarkdown(input)

  // URLs and file paths have no business in speech.
  s = s.replace(/\bhttps?:\/\/\S+/gi, ' ')
  s = s.replace(
    /(?:[\w.-]+\/)*[\w.-]+\.(?:ts|tsx|js|jsx|json|md|ya?ml|py|java|cs|go|rb|sql)(?::\d+(?:-\d+)?)?/gi,
    ' ',
  )

  // Rule IDs: "PAG-001" → "PAG um".
  s = s.replace(
    /\b([A-Z]{2,5})-0*(\d{1,3})\b/g,
    (_, p: string, d: string) => `${p} ${numberToWords(Number(d))}`,
  )

  // Money: "R$ 1.234,56" → "mil duzentos e trinta e quatro reais e cinquenta e seis centavos".
  s = s.replace(
    /R\$\s?(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?/g,
    (_, int: string, cents?: string) => {
      const reais = parseInt_(int)
      const c = cents ? Number(cents.padEnd(2, '0')) : 0
      const r = reais ? `${numberToWords(reais)} ${reais === 1 ? 'real' : 'reais'}` : ''
      const ct = c ? `${numberToWords(c)} ${c === 1 ? 'centavo' : 'centavos'}` : ''
      return [r, ct].filter(Boolean).join(' e ') || 'zero reais'
    },
  )

  // Times: "14h", "14h30", "14:30".
  s = s.replace(
    /\b([01]?\d|2[0-3])(?:h|:)([0-5]\d)\b/g,
    (_, h: string, m: string) =>
      `${numberToWords(Number(h), true)} e ${numberToWords(Number(m), true)}`,
  )
  s = s.replace(/\b([01]?\d|2[0-3])h\b/g, (_, h: string) => {
    const n = Number(h)
    return `${numberToWords(n, true)} ${n === 1 ? 'hora' : 'horas'}`
  })

  // "10x" → "dez vezes".
  s = s.replace(/\b(\d+)\s?x\b/gi, (_, d: string) => {
    const n = Number(d)
    return `${numberToWords(n, true)} ${n === 1 ? 'vez' : 'vezes'}`
  })

  // Percentages: "5%", "2,5%".
  s = s.replace(
    /(\d+)(?:,(\d+))?\s?%/g,
    (_, i: string, d?: string) =>
      `${numberToWords(Number(i))}${d ? ` vírgula ${numberToWords(Number(d))}` : ''} por cento`,
  )

  // Decimals: "3,5" → "três vírgula cinco".
  s = s.replace(
    /\b(\d+),(\d+)\b/g,
    (_, i: string, d: string) => `${numberToWords(Number(i))} vírgula ${numberToWords(Number(d))}`,
  )

  // Remaining integers, with gender from the next word.
  s = s.replace(/\b\d{1,3}(?:\.\d{3})+\b|\b\d+\b/g, (m: string, offset: number, all: string) => {
    const next = /^\s+(\p{L}+)/u.exec(all.slice(offset + m.length))?.[1] ?? ''
    return numberToWords(parseInt_(m), FEMININE_NOUNS.test(next))
  })

  s = s.replace(/\b[A-Z]{2,5}\b/g, (w) => ACRONYMS[w] ?? w)

  return s
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .replace(/\(\s*\)/g, '')
    .trim()
}
