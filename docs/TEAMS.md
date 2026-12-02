# Colocando o bot numa reunião do Teams

O bot entra na reunião pela [Recall.ai](https://www.recall.ai/) como **convidado anônimo**, ouve,
responde por voz quando chamado pelo nome. Por padrão não escreve no chat (`BOT_CHAT=off`).

```
Teams ──► Recall.ai (bot "Jarvis") ──► STT em tempo real (ElevenLabs Scribe) ──► POST /recall/realtime
                 ▲                                                                       │
                 │  output_audio (mp3) / send_chat_message                               ▼
                 └──────────────────────────── MeetBot (VPS) ◄── gate → agente → voz
```

## 1. Recall.ai

1. Crie a conta na região **EU (eu-central-1)**: <https://eu-central-1.recall.ai>.
2. **API key**: Dashboard → API Keys → crie uma → `RECALL_API_KEY`.
3. **Workspace verification secret** (começa com `whsec_`): Dashboard → Developers / Webhooks
   (o nome exato pode variar) → `RECALL_WEBHOOK_SECRET`. Sem ele o bot rejeita todo webhook.
4. **Transcrição em português**: a transcrição de baixa latência da própria Recall só existe em
   inglês, então usamos a ElevenLabs (Scribe v2 realtime):
   - na ElevenLabs, crie uma chave com permissão **Speech to Text**;
   - cadastre em <https://eu-central-1.recall.ai/dashboard/transcription/elevenlabs> com
     **Data residency: United States** (padrão fora do plano enterprise).
   - Alternativa: `RECALL_STT_PROVIDER=deepgram` (modelo `nova-3`) com a chave da Deepgram
     cadastrada no mesmo painel.
5. **(Opcional) Webhook de status**: Dashboard → Webhooks → endpoint
   `https://bot.2-29-32-232.sslip.io/recall/webhook`, eventos `bot.*`. Registra no SQLite quando
   o bot entra, fica na sala de espera, sai ou falha. Sem ele tudo funciona; só o histórico de
   status fica menor (o `GET /meetings/:id` consulta a Recall direto).

A Recall é configurada com **zero data retention** (`retention: null`) e sem vídeo: não guarda
áudio nem vídeo da reunião.

## 2. `.env` na VPS (`/srv/bot/.env`)

```
PUBLIC_BASE_URL=https://bot.2-29-32-232.sslip.io
ADMIN_TOKEN=<gere um aleatório>
ANTHROPIC_API_KEY=...
RECALL_API_KEY=...
RECALL_REGION=eu-central-1
RECALL_WEBHOOK_SECRET=whsec_...
RECALL_STT_PROVIDER=elevenlabs
ELEVENLABS_API_KEY=...
ELEVENLABS_VOICE_ID=...
```

Gerar o `ADMIN_TOKEN` (PowerShell):

```powershell
[Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }))
```

Depois de editar o `.env`, recrie o container (o `.env` só é lido na criação):

```bash
cd /srv/bot && docker compose -p bot up -d --force-recreate bot
```

Na subida, o log avisa o que falta (`meeting pipeline disabled: missing configuration`).

## 3. Teams

- A reunião precisa aceitar **participantes anônimos** (configuração do tenant; contas pessoais
  do Teams aceitam por padrão).
- Por padrão o bot cai na **sala de espera (lobby)**: alguém precisa clicar em **Admitir**. Ele
  espera até 10 minutos e desiste.
- Ao entrar, o bot fala uma saudação avisando que transcreve a reunião e como chamá-lo. Com
  `BOT_CHAT=notice` (ou `all`) ele também fixa esse aviso no chat; `all` posta ainda os detalhes de
  cada resposta (regra, `arquivo:linha`).

## 4. Mandar o bot entrar / sair (PowerShell)

```powershell
$h = @{ Authorization = "Bearer $env:MEETBOT_ADMIN_TOKEN" }
```

```powershell
$m = Invoke-RestMethod -Method Post -Uri https://bot.2-29-32-232.sslip.io/meetings -Headers $h -ContentType application/json -Body (@{ meetingUrl = "<link do Teams>"; project = "demo-shop" } | ConvertTo-Json)
```

```powershell
Invoke-RestMethod -Uri "https://bot.2-29-32-232.sslip.io/meetings/$($m.id)" -Headers $h
```

```powershell
Invoke-RestMethod -Method Delete -Uri "https://bot.2-29-32-232.sslip.io/meetings/$($m.id)" -Headers $h
```

O bot também sai sozinho: 30 s depois que todos saem, 5 min se ninguém entrar, ou ao atingir
`MAX_MEETING_MINUTES`.

## Custos por reunião (ordem de grandeza, confira os preços atuais)

| Item | Cobrança |
|---|---|
| Recall.ai | por hora de bot na reunião |
| STT (ElevenLabs Scribe realtime) | por hora de áudio transcrito, em créditos ElevenLabs |
| Gate (Haiku) | só quando o nome aparece; ~US$ 0,0001 por fala |
| Agente (Sonnet) | ~US$ 0,015–0,03 por pergunta |
| Voz (ElevenLabs TTS) | ~40 créditos por resposta; frases fixas em cache |
