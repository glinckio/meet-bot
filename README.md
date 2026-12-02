# MeetBot

Agente de voz que entra em reuniões do Microsoft Teams com nome próprio (ex.: "Jarvis"), escuta a
conversa e **só responde quando é chamado pelo nome**. Responde dúvidas sobre o código de um projeto
(somente leitura) e sobre regras de negócio (servidor MCP próprio). A resposta curta é falada na
call; os detalhes vão para o chat da reunião.

> Status: **Fase 0** (esqueleto + deploy "hello world"). Ver o roadmap em `plano-meetbot.md`.

## Stack

Node 22 · TypeScript estrito (ESM) · pnpm workspaces · Fastify · Zod · pino · Vitest · Biome ·
Docker Compose atrás de Caddy.

```
apps/bot/                 servidor principal (Fastify)
  src/config.ts           env vars validadas com Zod
  src/server.ts           rotas (GET /health)
  src/index.ts            bootstrap + graceful shutdown
packages/                 (Fase 1) mcp-business-rules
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
