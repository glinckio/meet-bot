# MeetBot

Agente de voz que entra em reuniões do Microsoft Teams com nome próprio (ex.: "Jarvis"), escuta a
conversa e **só responde quando é chamado pelo nome**. Responde dúvidas sobre o código de um projeto
(somente leitura) e sobre regras de negócio (servidor MCP próprio). A resposta é falada na call;
por padrão o bot não escreve no chat (`BOT_CHAT`).

> Status: **Fase 5** implementada (Teams via Recall.ai), aguardando o teste numa reunião real. Próximo: controles de custo e segurança.
> Roadmap em `plano-meetbot.md`.

## Stack

Node 22 · TypeScript estrito (ESM) · pnpm workspaces · Fastify · Zod · pino · Vitest · Biome ·
Claude Agent SDK · MCP TypeScript SDK · Docker Compose atrás de Caddy.

```
apps/bot/                 servidor principal (Fastify)
  src/config.ts           env vars validadas com Zod
  src/server.ts           rotas (GET /health)
  src/agent/              Claude Agent SDK: query, prompt, hooks de segurança, saída estruturada
  src/transcript/         buffer da transcrição por reunião (janela de 3 min)
  src/gate/               pré-filtro do nome (fuzzy, local) + classificador Haiku
  src/orchestrator.ts     debounce por falante → gate → fila (uma pergunta por vez) → agente
  src/voice/              TTS ElevenLabs, cache em disco, frases fixas, normalização pt-BR
  src/recall/             cliente Recall.ai, verificação de assinatura, eventos, chat do Teams
  src/live/               sessões ao vivo: transcrição → reunião → voz/chat
  src/routes/             /recall/realtime, /recall/webhook, /meetings (Bearer ADMIN_TOKEN)
  src/store.ts            SQLite (node:sqlite): reuniões e eventos, sem transcrição
  src/cli/                pnpm ask / eval:agent / simulate / say / voices
  fixtures/               roteiros de reunião para o simulador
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
| `pnpm simulate fixtures/meeting-demo.txt` | reunião simulada pelo pipeline real (**pago**, ~US$ 0,07). `--gate-only` só o gate (~US$ 0,001), `--fake` grátis, `--audio` gera os mp3 |
| `pnpm say "texto"` | fala um texto em `apps/bot/out/` (**pago**, créditos ElevenLabs). `--dry` só mostra o texto normalizado, `--phrases` gera as frases fixas e as de espera |
| `pnpm voice-ab` | a mesma resposta em 4 versões (flash × v4 turbo, texto formal × conversacional) para comparar de ouvido (**pago**, ~150 créditos). `--dry` só mostra os textos |
| `pnpm voices` | lista as vozes da conta com prévia (grátis). `--library` busca vozes pt-BR na biblioteca |

## Agente

Pergunta → Claude Agent SDK (`claude-sonnet-5-5`, effort `low`) com acesso **somente leitura**
ao repositório do projeto e às regras de negócio → `{ spoken, chat?, sources }`. A base de regras
inteira vai no system prompt quando cabe (até 40 mil caracteres): pergunta de regra é respondida
sem chamar ferramenta, e o prompt fica em cache entre perguntas.

- `spoken`: até 3 frases em pt-BR em tom de conversa (a primeira já responde), sem código nem
  markdown, números por extenso (vai para o TTS, frase a frase).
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

**Depois da otimização de latência** (2026-12-03: regras no prompt, effort `low`, fala conversacional):
10/10, perguntas de regra em **2,5–3,8 s** com 2 turnos e ~US$ 0,004; perguntas de código em
5–9 s e ~US$ 0,01–0,025. O eval roda com `BOT_CHAT=all` porque alguns critérios procuram
identificadores de código que só vão nos detalhes.

## Gate de menção

Cada fala passa por:

1. **Debounce** (`DEBOUNCE_MS`=0,9 s de silêncio da mesma pessoa, `QUESTION_DEBOUNCE_MS`=0,4 s
   quando a fala já termina com "?"; outra pessoa falando fecha na hora): junta uma pergunta dita
   em pedaços.
2. **Pré-filtro local**: nome sem acento, distância de edição ≤ 2, também juntando duas palavras
   (`jarves`, `jar vis`, `Járvis`). Sem o nome → descarta **sem chamar LLM**. `BOT_NAME_ALIASES`
   acrescenta apelidos.
3. **Classificador** `claude-haiku-5-5` (saída estruturada, effort `low`) com as 8 falas
   anteriores: `{ addressed, question, needs_code }`. Separa chamado de menção ("o Jarvis do
   filme", "o Jarvis respondeu bem ontem", "oi Jarvis") e reescreve a pergunta resolvendo
   referências ("é isso mesmo?" → "A regra permite até 10x, como o Bruno disse?"). Na dúvida,
   recusa, ou o parse falha → fica quieto.
4. **Fila**: uma resposta por vez, na ordem em que as perguntas foram feitas; quem entra na fila
   recebe aviso no chat. A fala do próprio bot nunca passa pelo gate, mas fica como contexto.

### Resultado medido (aceite da Fase 3)

Roteiro [`apps/bot/fixtures/meeting-demo.txt`](apps/bot/fixtures/meeting-demo.txt): 20 falas, 3
pessoas, 9 menções ao nome, 4 perguntas (5 linhas; uma é dita em duas falas).

| | |
|---|---|
| Perguntas respondidas | 4/4, nenhuma indevida (filme ×2, terceira pessoa, "oi Jarvis" recusados) |
| Gate | 8 chamadas ao Haiku (as outras 11 falas nem chegaram ao LLM), 1,1–2,5 s, US$ 0,0011 no total |
| Agente | 4 respostas, 5–8 s cada, US$ 0,072; a #4 achou a divergência `Math.round` × `floor` |
| Total por reunião simulada | **~US$ 0,07** |

## Voz

Texto falado → normalização pt-BR → ElevenLabs (`eleven_flash_v2_5`, `language_code: pt`) → mp3.

- **Normalização** (rede de segurança, o agente já escreve "como se fala"): remove markdown,
  caminhos e URLs; `R$ 1.299,90` → "mil duzentos e noventa e nove reais e noventa centavos",
  `10x` → "dez vezes", `5%`, `14h30`, números com gênero ("duas parcelas") e siglas (CPF, SKU).
- **Cache em disco** (`DATA_DIR/tts-cache`, chave = voz + modelo + texto): saudação (com o aviso de
  que o bot transcreve a reunião), "Boa, deixa eu ver.", erro e despedida são pagos uma vez.
- **Frases de espera** (`src/voice/fillers.ts`, em cache): um "deixa eu ver" variado assim que o
  agente começa; depois, no máximo duas frases curtas enquanto ele trabalha ("tô olhando nas
  regras", "vou dar uma olhada no código", "só mais um pouquinho"), nunca por cima de outro áudio.
- **Resposta em streaming**: a fala é extraída do JSON do agente enquanto ele escreve e sintetizada
  frase a frase; todo áudio passa por uma fila por reunião (ordem garantida, sem atropelo).
- **Latência**: cada resposta grava um evento `latency` (debounce, gate, agente, TTS, upload e o
  total até a primeira frase) no SQLite e no log.
- **Trocar a voz**: `pnpm voices` / `pnpm voices --library`, ouça a prévia e mude
  `ELEVENLABS_VOICE_ID` no `.env`. `ELEVENLABS_MODEL_ID=eleven_v4_turbo` é mais expressivo e mais caro.

Medido (simulação da reunião de exemplo com `--audio`): 4 respostas, síntese de 0,9–1,1 s cada
(a primeira chamada fria levou 6 s), ~40 créditos por resposta (o flash cobra ~0,2 crédito por
caractere), frases fixas servidas do cache.

## Teams (Recall.ai)

Configuração passo a passo em [docs/TEAMS.md](docs/TEAMS.md).

- `POST /meetings { meetingUrl, project }` manda o bot entrar (só links `https` do Teams e projetos
  existentes em `REPOS_DIR`); `GET /meetings/:id` mostra status, fila e eventos;
  `DELETE /meetings/:id` faz ele se despedir e sair. Tudo com `Authorization: Bearer ADMIN_TOKEN`
  (comparação em tempo constante); sem token configurado a API fica desligada.
- **Transcrição em pt-BR**: a de baixa latência da Recall só existe em inglês (em português ela
  atrasa 3–10 min), então a Recall usa a ElevenLabs Scribe v2 realtime (ou Deepgram, por env).
- **Webhooks assinados**: todo POST da Recall é verificado (HMAC `whsec_`, janela de 5 min contra
  replay) antes de qualquer parse; sem segredo configurado, tudo é rejeitado.
- **Transparência / LGPD**: ao entrar, o bot avisa por voz que está transcrevendo a reunião e como
  chamá-lo. Transcrição só em memória (3 min); no SQLite ficam status, perguntas feitas ao
  bot e metadados das respostas. Recall com zero data retention e sem vídeo.
- **Voz sem atropelo**: ack, frases de espera e respostas passam por uma fila de áudio por reunião.
- **Chat** (`BOT_CHAT`): `off` (padrão, só voz), `notice` (fixa também o aviso de transcrição no chat)
  ou `all` (também os detalhes de cada resposta e os avisos de fila, com o markdown convertido para o
  que o Teams aceita: texto, `<br>`, links, até 4096 caracteres).
- Sem `RECALL_API_KEY`/`PUBLIC_BASE_URL`/`ANTHROPIC_API_KEY` o servidor sobe só com `/health` e
  avisa no log o que falta.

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
