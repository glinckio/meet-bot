/**
 * Phase 2 acceptance run: 5 business-rule + 5 code questions against the demo project.
 * PAID: every question is a real agent run. Prints a markdown table (for the README) and
 * writes raw results to out/eval-<timestamp>.jsonl.
 *
 *   pnpm eval:agent                # all 10
 *   pnpm eval:agent --only 7       # one question
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { type AgentResult, askAgent } from '../agent/agent.js'
import { loadKnowledge } from '../agent/rulesServer.js'
import { loadConfig } from '../config.js'

interface Case {
  n: number
  kind: 'regra' | 'código'
  question: string
  /** Each inner array is an OR-group; every group must match (case/accent-insensitive) spoken+chat+sources. */
  expect: string[][]
}

export const CASES: Case[] = [
  {
    n: 1,
    kind: 'regra',
    question: 'Qual o prazo para o estorno de uma compra paga no Pix?',
    expect: [['EST-002'], ['1 dia util', 'um dia util']],
  },
  {
    n: 2,
    kind: 'regra',
    question: 'O cliente pode usar o BEMVINDO10 junto com outro cupom?',
    expect: [['CUP-001'], ['nao']],
  },
  {
    n: 3,
    kind: 'regra',
    question: 'Qual o valor mínimo para ter frete grátis no Nordeste?',
    expect: [['FRE-001'], ['299', 'duzentos e noventa e nove']],
  },
  {
    n: 4,
    kind: 'regra',
    question: 'Até quantos dias depois da entrega o cliente pode desistir da compra?',
    expect: [['EST-001'], ['7', 'sete']],
  },
  {
    n: 5,
    kind: 'regra',
    question: 'Quando um pagamento no cartão vai para análise manual?',
    expect: [['PAG-002'], ['3.000', '3000', 'tres mil']],
  },
  {
    n: 6,
    kind: 'código',
    question: 'Onde o código calcula o desconto do Pix, e ele incide sobre o frete?',
    expect: [['methods.ts'], ['pixDiscount'], ['nao']],
  },
  {
    n: 7,
    kind: 'código',
    question:
      'O cálculo do número máximo de parcelas no código respeita a parcela mínima da regra?',
    expect: [['methods.ts'], ['Math.round', 'arredond'], ['PAG-001']],
  },
  {
    n: 8,
    kind: 'código',
    question: 'Como o código decide quantos dias leva a separação do pedido?',
    expect: [['deliveryEstimate.ts'], ['14', 'quatorze', 'catorze']],
  },
  {
    n: 9,
    kind: 'código',
    question: 'Na devolução parcial, como o código rateia o desconto do cupom?',
    expect: [['refunds.ts'], ['partialRefundAmount', 'proporcional']],
  },
  {
    n: 10,
    kind: 'código',
    question:
      'Qual o limite de unidades do mesmo produto por pedido e onde isso é validado no código?',
    expect: [['reservation.ts'], ['10', 'dez']],
  },
]

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()

export function grade(c: Case, r: AgentResult) {
  const hay = norm([r.answer.spoken, r.answer.chat ?? '', ...r.answer.sources].join('\n'))
  const missing = c.expect.filter((group) => !group.some((k) => hay.includes(norm(k))))
  const spoken = r.answer.spoken
  const sentences = spoken.split(/[.!?]+(\s|$)/).filter((s) => s.trim().length > 1).length
  const speakable = !/[`*#|]|\w+\.(ts|md|js)\b|\n/.test(spoken)
  return {
    pass: r.status === 'ok' && missing.length === 0 && sentences <= 3 && speakable,
    missing: missing.map((g) => g.join('|')),
    sentences,
    speakable,
  }
}

const { values } = parseArgs({ options: { only: { type: 'string' }, deep: { type: 'boolean' } } })
const config = loadConfig()
if (!config.ANTHROPIC_API_KEY) {
  process.stderr.write('ANTHROPIC_API_KEY is not set (put it in .env at the repo root)\n')
  process.exit(2)
}
const kb = await loadKnowledge(resolve(config.KNOWLEDGE_DIR))
const only = values.only?.split(',')
const cases = only ? CASES.filter((c) => only.includes(String(c.n))) : CASES

const rows: string[] = []
const raw: unknown[] = []
let totalCost = 0
let passed = 0
for (const c of cases) {
  process.stderr.write(`[${c.n}/${CASES.length}] ${c.question}\n`)
  const r = await askAgent(
    { question: c.question },
    // Chat on: the expectations look for code identifiers, which only go in the details.
    {
      config: { ...config, BOT_CHAT: 'all' },
      kb,
      project: config.DEFAULT_PROJECT,
      deep: values.deep ?? false,
    },
  )
  const g = grade(c, r)
  totalCost += r.meta.costUsd ?? 0
  if (g.pass) passed++
  raw.push({ case: c, result: r, grade: g })
  process.stderr.write(
    `   ${g.pass ? '✔' : '✖'} ${r.status} ${(r.meta.durationMs / 1000).toFixed(1)}s US$ ${(r.meta.costUsd ?? 0).toFixed(4)} — ${r.answer.spoken}\n`,
  )
  if (!g.pass)
    process.stderr.write(
      `     missing: ${g.missing.join(', ') || '—'} · frases: ${g.sentences} · falável: ${g.speakable}\n`,
    )
  rows.push(
    `| ${c.n} | ${c.kind} | ${c.question} | ${g.pass ? '✔' : '✖'} | ${(r.meta.durationMs / 1000).toFixed(1)} s | ${r.meta.numTurns ?? '—'} | US$ ${(r.meta.costUsd ?? 0).toFixed(4)} |`,
  )
}

const table = [
  `Modelo: \`${values.deep ? config.AGENT_DEEP_MODEL : config.AGENT_MODEL}\` · effort \`${config.AGENT_EFFORT}\` · ${new Date().toISOString().slice(0, 10)}`,
  '',
  '| # | Tipo | Pergunta | OK | Latência | Turnos | Custo |',
  '|---|---|---|---|---|---|---|',
  ...rows,
  `| | | **Total** | **${passed}/${cases.length}** | | | **US$ ${totalCost.toFixed(4)}** |`,
].join('\n')

await mkdir('out', { recursive: true })
const file = `out/eval-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`
await writeFile(file, `${raw.map((x) => JSON.stringify(x)).join('\n')}\n`)
process.stdout.write(`\n${table}\n\nraw: ${file}\n`)
