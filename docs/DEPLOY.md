# Deploy

## Como funciona

1. Push na `main` → **CI** (lint, typecheck, testes, build, `docker build`, shellcheck).
2. CI passou → **Deploy** constrói a imagem e publica no GHCR com a tag do commit
   (ex.: `ghcr.io/glinckio/meetbot:3f9c2a1b7d40`).
3. O GitHub entra na VPS por SSH (chave própria, host key fixada), copia `docker-compose.yml`,
   `.env.example` e `infra/deploy.sh` para `/srv/bot`, e roda `infra/deploy.sh <tag>`:
   baixa a imagem, sobe, espera o healthcheck do container, apaga imagens **do bot** com mais de 7 dias.
4. Smoke test: `https://bot.2-29-32-232.sslip.io/health` precisa responder 200.

O deploy **não toca** no S2T, no Caddy nem em `/srv/edge-sites`. Também nunca sobrescreve
`/srv/bot/.env`, `/srv/bot/data` e `/srv/bot/repos`.

- **Rodar de novo / à mão:** Actions → Deploy → _Run workflow_.
- **Voltar uma versão:** Actions → abra o Deploy da versão boa → _Re-run all jobs_. Ou, na VPS:
  `/srv/bot/infra/deploy.sh <tag-antiga>` (precisa de `docker login ghcr.io` se a imagem for privada).
- **Exigir um clique antes de cada deploy:** Settings → Environments → `production` →
  _Required reviewers_.

## Configuração inicial (uma vez)

Comandos de Windows em **PowerShell** (não no cmd: lá `$HOME` não existe, use `%USERPROFILE%`);
comandos da VPS em bash.

### 1. Repositório no GitHub

```powershell
gh repo create glinckio/meet-bot --public --source E:\Code\meet-bot --push
```

(`--private` se preferir; nesse caso a imagem no GHCR também fica privada, e o deploy já faz login
temporário para baixá-la.)

### 2. Chave SSH só para o deploy do bot

No seu computador. Quando pedir passphrase, só aperte Enter duas vezes (vazia: o GitHub Actions
não tem como digitá-la):

```powershell
ssh-keygen -t ed25519 -f $HOME\.ssh\meetbot-deploy -C "github-actions-meetbot"
```

Gera `meetbot-deploy` (privada, vai para o GitHub) e `meetbot-deploy.pub` (pública, vai para a VPS).
É separada da chave do S2T: dá para revogar uma sem afetar a outra.

### 3. VPS

Entre na VPS como de costume (root ou seu usuário com sudo) e rode:

```bash
# 3a. autorizar a chave nova para o usuário deploy (o mesmo do S2T, já no grupo docker)
sudo install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
echo 'COLE_AQUI_O_CONTEUDO_DE_meetbot-deploy.pub' | sudo tee -a /home/deploy/.ssh/authorized_keys
sudo chown deploy:deploy /home/deploy/.ssh/authorized_keys && sudo chmod 600 /home/deploy/.ssh/authorized_keys

# 3b. pasta do projeto (data/ pertence ao uid 1000 = usuário "node" do container)
sudo mkdir -p /srv/bot/repos /srv/bot/data /srv/bot/infra
sudo chown -R deploy:deploy /srv/bot
sudo chown 1000:1000 /srv/bot/data

# 3c. conferências (só leitura)
id deploy                                   # precisa listar o grupo "docker"
docker network ls --filter name=s2t-edge    # precisa existir
cat /srv/edge-sites/bot.caddy               # bot.2-29-32-232.sslip.io { reverse_proxy bot:8080 }
```

Para ver o conteúdo da chave pública no Windows: `Get-Content $HOME\.ssh\meetbot-deploy.pub`.

### 4. `.env` na VPS

Na Fase 0 nada é obrigatório (tudo tem padrão), mas o arquivo precisa existir:

```bash
sudo -u deploy tee /srv/bot/.env >/dev/null <<EOF
PORT=8080
PUBLIC_BASE_URL=https://bot.2-29-32-232.sslip.io
ADMIN_TOKEN=$(openssl rand -hex 32)
LOG_LEVEL=info
BOT_NAME=Jarvis
BOT_NAME_ALIASES=jarves,jarvi,jar vis
EOF
sudo chmod 600 /srv/bot/.env
```

As chaves de API (Anthropic, Recall, ElevenLabs) entram nas fases seguintes; ver `.env.example`.
Depois de editar o `.env`, aplicar com `cd /srv/bot && docker compose -p bot up -d` (ou novo deploy).

### 5. Secrets do GitHub Actions

No seu computador, de dentro de `E:\Code\meet-bot` (o `gh` descobre o repo pelo remote):

```powershell
gh secret set DEPLOY_SSH_HOST --body "2.29.32.232"
```

```powershell
gh secret set DEPLOY_SSH_USER --body "deploy"
```

```powershell
Get-Content -Raw $HOME\.ssh\meetbot-deploy | gh secret set DEPLOY_SSH_KEY
```

`DEPLOY_SSH_KNOWN_HOSTS`: **não use o `ssh-keyscan` do Windows** (o OpenSSH do Windows não
negocia o KEX do OpenSSH 10 da VPS, falha com `unsupported KEX method` e grava o secret vazio).
Use o do Git Bash:

```bash
ssh-keyscan -t ed25519 2.29.32.232 2>/dev/null | tee /dev/stderr | gh secret set DEPLOY_SSH_KNOWN_HOSTS
```

Confira o fingerprint antes de confiar no `ssh-keyscan`: no Git Bash,
`ssh-keyscan -t ed25519 2.29.32.232 | ssh-keygen -lf -`; na VPS,
`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`. Os dois `SHA256:...` precisam ser iguais.
Atual: `SHA256:bzGLAIcRumVcTeyNZOc0VMGJ0EnQfIA72Let8ERTcCU`.

Opcional: variável `BOT_HOST` se o endereço mudar (padrão `bot.2-29-32-232.sslip.io`).

### 6. Primeiro deploy

Push na `main` (ou Actions → Deploy → _Run workflow_). Acompanhe em Actions. No fim:

```powershell
curl.exe -i https://bot.2-29-32-232.sslip.io/health
```

## Caddy

O `bot.caddy` é estático e o CI do bot não mexe nele. Atenção: o deploy do S2T recarrega o Caddy e
importa `/srv/edge-sites/*.caddy`, então um `bot.caddy` inválido **quebra o deploy do S2T**. Se
precisar editá-lo, valide antes de recarregar:

```bash
docker exec s2t-edge-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker exec s2t-edge-caddy-1 caddy reload   --config /etc/caddy/Caddyfile --adapter caddyfile
```
