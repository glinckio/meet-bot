# Plano de desenvolvimento: MeetBot (agente de voz para reuniões do Teams)

> Documento de handoff para uma sessão do Claude Code que vai implementar o projeto do zero.
> Leia tudo antes de começar. Siga as fases em ordem; cada fase tem critério de pronto.

---

## 1. Objetivo

Um bot que entra numa chamada do Microsoft Teams com um nome próprio (ex.: "Jarvis"), escuta a
conversa e **só responde quando é chamado pelo nome**. Quando chamado, responde dúvidas sobre:

- **Código** de um projeto (lendo o repositório, somente leitura);
- **Regras de negócio** (base de conhecimento exposta por um servidor MCP próprio).

A resposta é **falada** na chamada (voz ElevenLabs), curta (2–3 frases). Detalhes e trechos de
código vão para o **chat da reunião**.

Projeto de **portfólio**: precisa ser bem estruturado, documentado, demonstrável e barato de manter
parado (orçamento total ~R$ 100/mês, idealmente quase tudo de uso sob demanda).

---

## 2. Arquitetura

```
Teams call
   │
   ▼
Recall.ai (bot entra na call como convidado com nome customizado)
   │  transcrição em tempo real (websocket/webhook) com nome de quem falou
   ▼
[bot] servidor Node/TS na VPS  ──────────────────────────────────────────┐
   │                                                                     │
   ├─ Buffer de conversa (últimos ~2–3 min por reunião)                  │
   ├─ Gate de menção:                                                    │
   │    1. pré-filtro barato (fuzzy match do nome + variações)           │
   │    2. Claude Haiku 5.5 confirma: "é pergunta pro bot? qual?"        │
   ├─ Ack imediato: toca áudio pré-gerado "Boa, deixa eu ver…"           │
   ├─ Claude Agent SDK (claude-sonnet-5-5 por padrão)                    │
   │    ├─ Read / Grep / Glob no repo (/repos/<projeto>, read-only)      │
   │    └─ MCP "business-rules" (regras, glossário, fluxos)              │
   │    → saída estruturada { spoken, chat }                             │
   ├─ ElevenLabs TTS (spoken → mp3) → Recall output audio → call         │
   └─ chat → Recall send chat message → chat da reunião ─────────────────┘
```

Peças:

| Peça | Escolha | Motivo |
|---|---|---|
| Entrar na call | **Recall.ai** (região EU, a VPS fica em Helsinque) | Evita o bot nativo do Graph (exige C#/.NET + VM Windows no Azure) |
| STT | Transcrição em tempo real do próprio Recall (provider streaming dele) na v1. Interface plugável para trocar por ElevenLabs Scribe realtime depois | Menos peças na v1 |
| Gate | Fuzzy match + Claude Haiku 5.5 com structured output | Barato (US$ 0,10 por 1M tokens de entrada) e robusto a erro de transcrição do nome |
| Cérebro | **Claude Agent SDK** (`@anthropic-ai/claude-agent-sdk`), TypeScript | Ferramentas prontas de leitura de código, MCP, hooks e permissões |
| Regras de negócio | Servidor **MCP próprio** (TS, `@modelcontextprotocol/sdk`), stdio | Reutilizável (Claude Desktop, Claude Code), é a peça de destaque do portfólio |
| Voz | **ElevenLabs TTS** (modelo multilíngue de baixa latência, pt-BR) | Qualidade e latência |
| Infra | VPS existente, Docker Compose, atrás do Caddy do S2T | Já preparada (ver seção 3) |

---

## 3. Restrições da infraestrutura (OBRIGATÓRIO)

Já preparado e testado na VPS:

- VPS Hetzner, Ubuntu, 4 vCPU / 8 GB, IP `2.29.32.232`. Sem domínio próprio, endereço via sslip.io:
  **`https://bot.2-29-32-232.sslip.io`**.
- O Caddy `s2t-edge-caddy-1` é dono das portas 80/443 e emite TLS sozinho.
- Ele carrega `/srv/edge-sites/*.caddy`. O arquivo `/srv/edge-sites/bot.caddy` já existe:
  ```
  bot.2-29-32-232.sslip.io {
  	reverse_proxy bot:8080
  }
  ```
- Rede Docker externa compartilhada: **`s2t-edge`**.

Regras:

1. **Não mexer em nada do S2T**: `/srv/s2t/**`, containers `s2t-*`, Caddyfile do S2T, portas.
2. O serviço do compose deve se chamar **`bot`** e escutar na **porta 8080** dentro do container.
3. **Sem `ports:`** no compose. O Caddy alcança o bot pela rede `s2t-edge`.
4. Antes de qualquer `caddy reload`, rodar `caddy validate`. Um `.caddy` inválido quebra também o
   deploy do S2T.
5. Nunca usar nomes de serviço/alias `web`, `api`, `garage`, `prod-*`, `staging-*` na rede `s2t-edge`.
6. Container com limite de recursos (`mem_limit: 1536m`, `cpus: 1.5`) para não afetar o S2T.
7. Projeto na VPS em **`/srv/bot`**. Segredos em `/srv/bot/.env`, fora do git.
8. **Nenhuma ação na VPS (ssh, deploy, reload) sem confirmação explícita do usuário.**

---

## 4. Stack e convenções

- Node 22 LTS, TypeScript estrito, ESM, `pnpm`.
- HTTP: Fastify (com `@fastify/websocket` se o Recall enviar o realtime por websocket).
- Validação: Zod (env vars, payloads de webhook, saída estruturada).
- Logs: `pino` em JSON, com `meetingId` em todo log.
- Testes: Vitest.
- Lint/format: Biome (ou ESLint + Prettier, escolha um).
- Persistência mínima: SQLite (`better-sqlite3`) para reuniões, contagem de uso e custo. Sem Postgres.
- Monorepo simples com workspaces:

```
meetbot/
├─ apps/
│  └─ bot/                    # servidor principal
│     ├─ src/
│     │  ├─ server.ts         # Fastify: rotas, webhooks, websocket
│     │  ├─ config.ts         # env vars validadas com Zod
│     │  ├─ recall/           # cliente Recall (criar bot, output audio, chat, sair)
│     │  ├─ transcript/       # buffer por reunião, normalização de falas
│     │  ├─ gate/             # pré-filtro fuzzy + classificador Haiku
│     │  ├─ agent/            # Agent SDK: query, prompt, hooks, saída estruturada
│     │  ├─ voice/            # ElevenLabs TTS + cache de áudios fixos (ack, saudação)
│     │  ├─ orchestrator.ts   # fila por reunião: menção → ack → agente → fala + chat
│     │  ├─ budget.ts         # limites de custo/tempo
│     │  └─ db.ts
│     └─ test/
├─ packages/
│  └─ mcp-business-rules/     # servidor MCP independente (publicável)
│     ├─ src/index.ts
│     └─ README.md
├─ knowledge/                 # base de exemplo de regras de negócio (markdown)
├─ scripts/
│  ├─ simulate.ts             # simulador de reunião sem Recall (dev barato)
│  └─ sync-repos.sh           # clona/atualiza repos em /srv/bot/repos
├─ Dockerfile
├─ docker-compose.yml
├─ .env.example
└─ README.md                  # com diagrama, GIF/vídeo da demo e custos
```

**Antes de escrever código que use Recall.ai, ElevenLabs, Claude Agent SDK ou o MCP TypeScript SDK,
consulte a documentação atual via Context7 (ou a doc oficial).** Não confie em memória para nomes de
endpoints, eventos de webhook, campos de config ou opções do SDK. Itens que **precisam** ser
confirmados na doc estão marcados com 🔎.

---

## 5. Fases

### Fase 0: Esqueleto e deploy "hello world"

- Repo, workspaces, TS, lint, testes, `config.ts` com Zod.
- Fastify com `GET /health` → `{ ok: true }`.
- `Dockerfile` multi-stage, imagem final rodando com **usuário não-root**.
- `docker-compose.yml`:
  ```yaml
  name: bot
  services:
    bot:
      build: .
      restart: unless-stopped
      env_file: .env
      mem_limit: 1536m
      cpus: 1.5
      volumes:
        - ./repos:/repos:ro
        - ./data:/app/data
      networks: [default, edge]
  networks:
    edge:
      external: true
      name: s2t-edge
  ```
- Instruções de deploy no README (clone em `/srv/bot`, `.env`, `docker compose up -d --build`,
  `caddy validate` + `caddy reload`).

**Pronto quando:** `curl https://bot.2-29-32-232.sslip.io/health` retorna 200 (deploy feito **pelo
usuário** ou com a autorização dele).

### Fase 1: Servidor MCP de regras de negócio (independente)

- Pacote `packages/mcp-business-rules`, transporte stdio.
- Fonte: arquivos markdown em `knowledge/` com frontmatter (`id`, `domain`, `title`, `tags`,
  `updated_at`).
- Tools:
  - `list_domains()`: lista os domínios com contagem de regras;
  - `search_rules(query, domain?)`: busca textual simples (MiniSearch ou similar), retorna top N com
    trecho;
  - `get_rule(id)`: conteúdo completo;
  - `get_glossary(term?)`: termos de negócio.
- `knowledge/` com um domínio fictício coerente com o repo de demo (ex.: e-commerce: pedidos,
  cupons, frete, estorno). Umas 10–15 regras bem escritas.
- Testes das tools.
- README mostrando como usar o mesmo MCP no Claude Desktop/Claude Code.

**Pronto quando:** o MCP funciona isolado (MCP Inspector ou teste) e no Claude Code.

### Fase 2: Agente (sem voz, sem Teams)

- `agent/` usa o Claude Agent SDK `query()` 🔎:
  - `cwd`: `/repos/<projeto>`;
  - **ferramentas permitidas: apenas `Read`, `Grep`, `Glob` + as tools do MCP business-rules**;
    bloquear explicitamente `Bash`, `Write`, `Edit`, `WebFetch`, `WebSearch` e qualquer outra;
  - MCP business-rules plugado (stdio ou in-process, o que a doc recomendar 🔎);
  - modelo: `claude-sonnet-5-5` (configurável por env; `claude-opus-5-5` como opção "modo
    profundo");
  - limite de turnos e timeout (ex.: 60 s) com resposta de fallback ("Não consegui confirmar a tempo,
    vou mandar no chat depois");
  - **hook `PreToolUse`** 🔎 que nega leitura de caminhos sensíveis: `.env*`, `*.pem`, `*.key`,
    `id_rsa*`, `secrets/`, `*.tfstate`, `node_modules/`, `.git/`;
  - saída estruturada `{ spoken: string, chat?: string, sources: string[] }`:
    - `spoken`: pt-BR, no máximo ~3 frases, sem código, sem markdown, números e siglas escritos de
      forma pronunciável;
    - `chat`: markdown com detalhes, trechos de código e caminhos `arquivo:linha`;
    - `sources`: arquivos e regras consultados.
- System prompt: papel do bot, idioma, prioridade "regra de negócio primeiro, depois código", nunca
  inventar (diz que não encontrou), e citar a fonte no chat.
- Contexto passado ao agente: pergunta + quem perguntou + últimos ~2 min de transcrição.
- CLI `pnpm ask "pergunta"` para testar no terminal.
- Repo de demo: um projeto público pequeno (ou um repo de exemplo criado para isso) coerente com
  `knowledge/`. **Nunca código de cliente.**

**Pronto quando:** `pnpm ask` responde corretamente a 5 perguntas de código e 5 de regra de negócio,
com `spoken` curto e `chat` útil. Registrar custo e latência de cada uma no README.

### Fase 3: Gate de menção + simulador

- `transcript/`: buffer por reunião (falas com `speaker`, `text`, `timestamp`), janela de ~3 min.
- `gate/`:
  1. **Pré-filtro**: normalizar texto (minúsculas, sem acento) e aplicar fuzzy match (Levenshtein ≤ 2
     ou fonético) contra `BOT_NAME` + `BOT_NAME_ALIASES`. Sem match, descarta sem chamar LLM.
  2. **Classificador** `claude-haiku-5-5` com structured output:
     `{ addressed: boolean, question: string, needs_code: boolean }`. Usar as últimas falas para
     resolver referências ("Jarvis, e aquilo que o João falou?").
  - Debounce: esperar ~1,5 s de silêncio do mesmo speaker antes de classificar (a pessoa pode
    continuar a frase).
  - Ignorar falas do próprio bot.
- `orchestrator.ts`: **uma pergunta por vez por reunião** (fila). Se chegar outra menção durante o
  processamento, enfileira e avisa no chat.
- `scripts/simulate.ts`: lê um roteiro (`.txt` ou `.jsonl` com speaker + fala), alimenta o buffer
  como se fosse o Recall e imprime o que o bot falaria e postaria. **É o principal ambiente de dev:
  custo zero de Recall.**
- Testes do gate: variações de nome ("Jarvis", "jarves", "jar vis", "o Jarvis"), falso positivo
  ("o Jarvis do filme"), pergunta implícita.

**Pronto quando:** o simulador roda um roteiro de reunião de ~20 falas e o bot responde só às menções
corretas.

### Fase 4: Voz (ElevenLabs)

- `voice/`: cliente TTS ElevenLabs 🔎 (modelo multilíngue de baixa latência, voz configurável por
  env `ELEVENLABS_VOICE_ID`), saída mp3.
- Cache em disco de áudios fixos (saudação, ack "deixa eu ver…", erro, despedida). Gerados uma vez
  só, zero custo recorrente.
- Normalização do texto antes do TTS (siglas, números, remover markdown residual).
- No simulador: flag `--audio` salva os mp3 em `./out/` para ouvir.

**Pronto quando:** o simulador gera os mp3 das respostas com pronúncia pt-BR aceitável.

### Fase 5: Integração Recall.ai (Teams de verdade)

- `recall/` 🔎 (região EU):
  - criar bot: `meeting_url`, `bot_name` = `BOT_NAME`, transcrição realtime habilitada apontando
    para `https://bot.2-29-32-232.sslip.io/...`, saída de áudio habilitada, regras de saída
    automática (sala vazia, tempo máximo);
  - receber transcrição realtime (webhook ou websocket, conforme a doc) → buffer;
  - tocar áudio (mp3 do TTS) na call;
  - enviar mensagem no chat da reunião;
  - webhooks de status (entrou, na sala de espera, saiu, erro) → SQLite.
- **Autenticação dos endpoints**: verificar a assinatura do webhook se o Recall oferecer 🔎; senão,
  usar um token secreto no path/query. Rejeitar o resto.
- **API de controle** (protegida por `ADMIN_TOKEN` via header `Authorization: Bearer`):
  - `POST /meetings` `{ meetingUrl, project }` → manda o bot entrar;
  - `GET /meetings/:id` → status;
  - `DELETE /meetings/:id` → bot sai.
- Ao entrar: saudação curta falada + mensagem fixa no chat avisando que o bot **transcreve a reunião**
  e como chamá-lo (requisito de transparência/LGPD).
- Teams: o bot entra como convidado anônimo, então o tenant precisa permitir entrada anônima, e
  alguém precisa **admitir o bot da sala de espera**. Documentar isso no README.

**Pronto quando:** numa reunião real do Teams, o bot entra, se apresenta, ignora a conversa normal,
responde falando quando chamado e posta os detalhes no chat.

### Fase 6: Controles de custo e segurança

- `budget.ts` (SQLite):
  - duração máxima por reunião (`MAX_MEETING_MINUTES`, padrão 60) → bot sai sozinho;
  - máximo de perguntas por reunião (`MAX_QUESTIONS_PER_MEETING`, padrão 30);
  - **teto mensal estimado** (`MONTHLY_BUDGET_USD`, padrão 15): somar o custo estimado de tokens
    (via `usage` das respostas) + minutos de Recall + caracteres de TTS. Passou do teto, recusa
    novas reuniões e avisa;
  - só uma reunião simultânea (v1).
- Logs sem conteúdo sensível em nível `info` (texto da transcrição só em `debug`).
- Retenção: apagar transcrições do SQLite após `TRANSCRIPT_RETENTION_DAYS` (padrão 7).
- Checklist de segurança no README: tools mínimas, repos `:ro`, hook de caminhos sensíveis,
  container não-root, segredos só em `.env`, endpoints autenticados.
- Lembrar o usuário de configurar o **spend limit na Console da Anthropic** e alertas de billing no
  Recall/ElevenLabs. Isso é manual, fora do código.

**Pronto quando:** os testes cobrem os limites (reunião longa → sai; teto estourado → recusa).

### Fase 7: Polimento para portfólio

- README de vitrine: problema, diagrama de arquitetura, decisões (por que Recall, por que gate com
  Haiku, por que MCP), custos reais medidos, como rodar, limitações conhecidas.
- Vídeo/GIF de ~2 min: uma pergunta de regra de negócio e uma de código numa call real.
- (Opcional) GitHub Actions: lint + testes + build da imagem para GHCR. Deploy continua manual.
- (Opcional) Página web mínima em `/` com formulário (protegido por token) para colar o link da
  reunião e mandar o bot entrar.

---

## 6. Variáveis de ambiente (`.env.example`)

```
# App
PORT=8080
PUBLIC_BASE_URL=https://bot.2-29-32-232.sslip.io
ADMIN_TOKEN=
LOG_LEVEL=info

# Bot
BOT_NAME=Jarvis
BOT_NAME_ALIASES=jarves,jarvi,jar vis
BOT_LANGUAGE=pt-BR
DEFAULT_PROJECT=demo-shop

# Anthropic
ANTHROPIC_API_KEY=
AGENT_MODEL=claude-sonnet-5-5
AGENT_DEEP_MODEL=claude-opus-5-5
GATE_MODEL=claude-haiku-5-5
AGENT_TIMEOUT_SECONDS=60

# Recall.ai
RECALL_API_KEY=
RECALL_REGION=eu-central-1
RECALL_WEBHOOK_SECRET=

# ElevenLabs
ELEVENLABS_API_KEY=
ELEVENLABS_VOICE_ID=
ELEVENLABS_MODEL_ID=

# Limites
MAX_MEETING_MINUTES=60
MAX_QUESTIONS_PER_MEETING=30
MONTHLY_BUDGET_USD=15
TRANSCRIPT_RETENTION_DAYS=7

# Caminhos
REPOS_DIR=/repos
KNOWLEDGE_DIR=/app/knowledge
DATA_DIR=/app/data
```

---

## 7. Fora do escopo da v1

- Bot nativo via Microsoft Graph (C#/.NET, VM Windows).
- Várias reuniões simultâneas.
- Interrupção por voz (barge-in) enquanto o bot fala.
- Busca semântica/embeddings no MCP (busca textual basta para a demo).
- Multi-tenant / login de usuários.
- Zoom/Meet (o Recall suporta; pode virar um "bônus" no README depois).

---

## 8. Como trabalhar (instruções para a sessão)

1. Comece pela Fase 0 e só avance com o critério de pronto atendido. Ao fim de cada fase, resuma o
   que foi feito, como testar e o custo de API gasto nos testes.
2. Consulte a doc atual (Context7) antes de integrar Recall.ai, ElevenLabs, Claude Agent SDK e MCP SDK.
3. Prefira o **simulador** (Fase 3) para iterar. Use Recall/Teams real só na Fase 5 e em testes
   pontuais, porque cada hora de bot custa dinheiro.
4. Peça confirmação antes de: rodar qualquer coisa na VPS, fazer commit/push, criar contas ou chaves,
   e qualquer chamada paga em loop (ex.: testes que batem em API real).
5. Não toque em nada do S2T (seção 3).
6. Commits pequenos por fase, mensagens em Conventional Commits.
