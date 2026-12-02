# MeetBot

Agente de voz que entra em reuniões do Microsoft Teams com nome próprio (ex.: "Jarvis"), escuta a
conversa e **só responde quando é chamado pelo nome**. Responde dúvidas sobre o código de um projeto
(somente leitura) e sobre regras de negócio (servidor MCP próprio). A resposta curta é falada na
call; os detalhes vão para o chat da reunião.

> Status: **Fase 2** concluída (agente respondendo por CLI). Próximo: gate de menção + simulador.
> Roadmap em `plano-meetbot.md`.

## Stack

Node 22 · TypeScript estrito (ESM) · pnpm workspaces · Fastify · Zod · pino · Vitest · Biome ·
Claude Agent SDK · MCP TypeScript SDK · Docker Compose atrás de Caddy.

```
apps/bot/                 servidor principal (Fastify)
  src/config.ts           env vars validadas com Zod
  src/server.ts           rotas (GET /health)
  src/agent/              Claude Agent SDK: query, prompt, hooks de segurança, saída estruturada
  src/cli/                pnpm ask / pnpm eval:agent
packages/
  mcp-business-rules/     servidor MCP de regras de negócio (stdio, independente)
knowledge/                base de regras de exemplo (e-commerce fictício)
repos/                    (gitignored) repositórios dos projetos; na VPS, /srv/bot/repos
```

## Desenvolvimento local

```powershell
pnpm install
```

```powershell
pnpm dev
```

```powershell
curl http://localhost:8080/health
```

Scripts:

| Script | O que faz |
|---|---|
| `pnpm dev` | servidor com reload (`tsx watch`), lê `.env` da raiz se existir |
| `pnpm build` | compila para `apps/bot/dist` |
| `pnpm test` | Vitest |
| `pnpm lint` / `pnpm format` | Biome (check / fix) |
| `pnpm typecheck` | `tsc --noEmit` em todos os pacotes |
| `pnpm ask "pergunta"` | pergunta ao agente pelo terminal (**pago**). `--deep` usa o modelo "profundo", `--json` para máquina |
| `pnpm eval:agent` | roda as 10 perguntas de aceite e imprime a tabela abaixo (**pago**, ~US$ 0,15) |

## Agente

Pergunta → Claude Agent SDK (`claude-sonnet-5-5`, effort `medium`) com acesso **somente leitura**
ao repositório do projeto e às regras de negócio → `{ spoken, chat?, sources }`.

- `spoken`: até 3 frases em pt-BR, sem código nem markdown, números por extenso (vai para o TTS).
- `chat`: markdown com trechos de código, `arquivo:linha` e IDs das regras (vai para o chat da reunião).
- `sources`: o que foi consultado de fato.

Para rodar local: `git clone https://github.com/glinckio/demo-shop repos/demo-shop`, chave em
`ANTHROPIC_API_KEY` no `.env` da raiz (caminhos locais em `.env`: `REPOS_DIR=../../repos`,
`KNOWLEDGE_DIR=../../knowledge`), depois `pnpm build` e `pnpm ask "..."`.

### Guarda-corpos

| Camada | Como |
|---|---|
| Ferramentas | só `Read`, `Grep`, `Glob` existem (`tools`); Bash/Write/Edit/Web/Task etc. em `disallowedTools`; `permissionMode: 'dontAsk'` nega o que não foi pré-aprovado |
| Caminhos | hook `PreToolUse` nega `.env*`, `*.pem`, `*.key`, `id_rsa*`, `secrets/`, `*.tfstate`, `node_modules/`, `.git/` e qualquer caminho fora do repo |
| Saída de busca | hook `PostToolUse` remove do resultado de `Grep`/`Glob` linhas vindas de arquivos sensíveis (um `Grep` no repo inteiro não vaza `.env`) |
| Isolamento | `settingSources: []`, `strictMcpConfig`, `persistSession: false`: nada de settings, CLAUDE.md ou MCPs da máquina |
| Custo/tempo | `maxTurns` 12, `maxBudgetUsd` 0,50 por pergunta, timeout 60 s → fala de fallback, nunca trava |
| Infra | repos montados `:ro`, container não-root |

### Resultados medidos (aceite da Fase 2)

Repositório [glinckio/demo-shop](https://github.com/glinckio/demo-shop) + `knowledge/`. A pergunta 7
tem uma divergência proposital (o código usa `Math.round` onde a regra PAG-001 manda `floor`); o
agente a encontra e mostra um valor em que a parcela fica abaixo do mínimo.

Modelo: `claude-sonnet-5-5` · effort `medium` · 2026-12-02

| # | Tipo | Pergunta | OK | Latência | Turnos | Custo |
|---|---|---|---|---|---|---|
| 1 | regra | Qual o prazo para o estorno de uma compra paga no Pix? | ✔ | 5.6 s | 4 | US$ 0.0103 |
| 2 | regra | O cliente pode usar o BEMVINDO10 junto com outro cupom? | ✔ | 8.1 s | 5 | US$ 0.0129 |
| 3 | regra | Qual o valor mínimo para ter frete grátis no Nordeste? | ✔ | 6.6 s | 5 | US$ 0.0145 |
| 4 | regra | Até quantos dias depois da entrega o cliente pode desistir da compra? | ✔ | 6.4 s | 5 | US$ 0.0128 |
| 5 | regra | Quando um pagamento no cartão vai para análise manual? | ✔ | 8.7 s | 6 | US$ 0.0180 |
| 6 | código | Onde o código calcula o desconto do Pix, e ele incide sobre o frete? | ✔ | 6.2 s | 4 | US$ 0.0141 |
| 7 | código | O cálculo do número máximo de parcelas no código respeita a parcela mínima da regra? | ✔ | 8.4 s | 5 | US$ 0.0150 |
| 8 | código | Como o código decide quantos dias leva a separação do pedido? | ✔ | 7.5 s | 6 | US$ 0.0180 |
| 9 | código | Na devolução parcial, como o código rateia o desconto do cupom? | ✔ | 8.8 s | 6 | US$ 0.0191 |
| 10 | código | Qual o limite de unidades do mesmo produto por pedido e onde isso é validado no código? | ✔ | 7.9 s | 6 | US$ 0.0184 |
| | | **Total** | **10/10** | **média 7.4 s** | | **US$ 0.1532** |

Média de **US$ 0,015 e 7,4 s por pergunta**. "OK" = resposta com a regra/arquivo esperado e o fato
certo, fala com até 3 frases e sem código/markdown (critérios em `apps/bot/src/cli/eval.ts`), mais
revisão manual. Na primeira rodada a fala da #7 trouxe um exemplo numérico errado (o chat estava
certo); o prompt passou a proibir contas novas na fala e a exigir coerência com o chat.

## Deploy (VPS)

CI/CD igual ao do S2T: push na `main` → CI → imagem no GHCR → GitHub entra na VPS por SSH e roda
`infra/deploy.sh <tag>` em `/srv/bot` → smoke test em `https://bot.2-29-32-232.sslip.io/health`.
Rollback = re-run de um Deploy antigo. Configuração inicial e detalhes: [docs/DEPLOY.md](docs/DEPLOY.md).

Regras: não tocar em nada do S2T (`/srv/s2t/**`, containers `s2t-*`, Caddy); o compose **não
publica portas**; serviço `bot` na porta 8080, alcançado pelo Caddy via rede `s2t-edge`; container
limitado a 1,5 CPU / 1536 MB.

## Segurança (até aqui)

- Imagem multi-stage, só dependências de produção, roda como usuário não-root (`node`, uid 1000).
- Sem portas publicadas; acesso só via Caddy (TLS automático).
- Repositórios montados `:ro`. Segredos só em `.env` (fora do git e da imagem).
- Deploy com chave SSH exclusiva e host key fixada; token do GHCR só durante o deploy.
