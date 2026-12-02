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

Premissas já preparadas na VPS: Caddy `s2t-edge-caddy-1` dono das portas 80/443, carregando
`/srv/edge-sites/*.caddy`; `/srv/edge-sites/bot.caddy` já aponta
`bot.2-29-32-232.sslip.io → bot:8080`; rede Docker externa `s2t-edge`.

Regras: não tocar em nada do S2T (`/srv/s2t/**`, containers `s2t-*`); o compose **não publica
portas**; serviço se chama `bot` e escuta 8080; container limitado a 1,5 CPU / 1536 MB.

1. Clonar em `/srv/bot`:
   ```bash
   sudo mkdir -p /srv/bot && sudo chown "$USER" /srv/bot
   git clone <url-do-repo> /srv/bot && cd /srv/bot
   ```
2. Segredos (fora do git):
   ```bash
   cp .env.example .env && chmod 600 .env
   # editar .env
   ```
3. Diretórios montados (o container roda como uid 1000, usuário `node`):
   ```bash
   mkdir -p repos data && sudo chown 1000:1000 data
   ```
4. Subir:
   ```bash
   docker compose up -d --build
   docker compose ps          # deve ficar "healthy"
   docker compose logs -f bot
   ```
5. Caddy (só se `bot.caddy` mudar). **Sempre validar antes de recarregar**: um `.caddy` inválido
   derruba também o deploy do S2T. Confirme o caminho do Caddyfile dentro do container antes
   (`docker exec s2t-edge-caddy-1 ls /etc/caddy`):
   ```bash
   docker exec s2t-edge-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
   docker exec s2t-edge-caddy-1 caddy reload   --config /etc/caddy/Caddyfile --adapter caddyfile
   ```
6. Verificar:
   ```bash
   curl -i https://bot.2-29-32-232.sslip.io/health   # 200 {"ok":true}
   ```

Atualizar: `git pull && docker compose up -d --build`.

## Segurança (até aqui)

- Imagem multi-stage, só dependências de produção, roda como usuário não-root (`node`, uid 1000).
- Sem portas publicadas; acesso só via Caddy (TLS automático).
- Repositórios montados `:ro`. Segredos só em `.env` (fora do git e da imagem).
