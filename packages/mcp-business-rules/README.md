# @meetbot/mcp-business-rules

Servidor [MCP](https://modelcontextprotocol.io) (stdio) que expõe **regras de negócio e glossário**
escritos em markdown. Faz parte do MeetBot, mas é independente: funciona em qualquer cliente MCP
(Claude Code, Claude Desktop, MCP Inspector, Claude Agent SDK).

Por que um MCP e não um prompt gigante? As regras ficam versionadas em arquivos legíveis por
humanos, o modelo busca só o que precisa (menos tokens, menos alucinação) e cita o ID da regra.

## Tools

Todas são somente leitura (`readOnlyHint: true`) e retornam `structuredContent` com `outputSchema`.

| Tool | Entrada | Saída |
|---|---|---|
| `list_domains` | — | domínios, contagem e IDs das regras |
| `search_rules` | `query`, `domain?`, `limit?` (1–20, padrão 5) | top N com `score` e trecho (`snippet`) |
| `get_rule` | `id` (sem diferenciar maiúsculas) | regra completa (markdown) + metadados; ID inexistente → `isError` com sugestões |
| `get_glossary` | `term?` | termos por nome ou sinônimo; sem `term`, o glossário todo |

Busca: [MiniSearch](https://github.com/lucaong/minisearch) em memória, ignora acentos e maiúsculas,
aceita prefixo e erro de digitação (`"cancelamneto"` encontra `PED-002`), com peso maior para ID,
título e tags.

## Formato da base

```
knowledge/
├─ glossary.yaml             # opcional
└─ <domínio>/<ID>.md         # uma regra por arquivo
```

```markdown
---
id: EST-002                  # obrigatório, formato ABC-001, único
domain: estorno              # obrigatório
title: Prazos de estorno     # obrigatório
tags: [estorno, pix]         # opcional
updated_at: 2026-11-18       # obrigatório, AAAA-MM-DD
---

Texto da regra em markdown. Referencie outras regras pelo ID (EST-001).
```

```yaml
# glossary.yaml
- term: Estorno
  aliases: [reembolso]
  definition: Devolução de valor pago ao cliente.
  related: [EST-002]
```

Markdown sem frontmatter (ex.: README) é ignorado. Frontmatter inválido ou ID duplicado faz o
servidor **falhar ao subir** com o nome do arquivo, para erro de base não passar despercebido.

## Rodar

```powershell
pnpm install
```

```powershell
pnpm --filter @meetbot/mcp-business-rules build
```

```powershell
node packages/mcp-business-rules/dist/cli.js --knowledge-dir knowledge
```

O diretório também pode vir de `KNOWLEDGE_DIR`. stdout é o canal JSON-RPC; logs vão para stderr.

### Claude Code

Este repositório já tem um [`.mcp.json`](../../.mcp.json): abrindo o Claude Code na raiz (depois do
build), ele oferece habilitar o servidor `business-rules`. Para conferir:

```powershell
claude mcp get business-rules
```

Em outro projeto, apontando para uma base qualquer:

```powershell
claude mcp add business-rules -- node C:/caminho/meet-bot/packages/mcp-business-rules/dist/cli.js --knowledge-dir C:/caminho/minha-base
```

Exemplo de uso: _"pelas regras de negócio, em quanto tempo o cliente recebe o estorno de um Pix?"_
→ o Claude chama `search_rules`, depois `get_rule("EST-002")` e responde citando a regra.

### Claude Desktop

Em `claude_desktop_config.json` (Windows: `%APPDATA%\Claude\claude_desktop_config.json`), com
caminhos absolutos:

```json
{
  "mcpServers": {
    "business-rules": {
      "command": "node",
      "args": [
        "C:/caminho/meet-bot/packages/mcp-business-rules/dist/cli.js",
        "--knowledge-dir",
        "C:/caminho/meet-bot/knowledge"
      ]
    }
  }
}
```

### MCP Inspector

```powershell
npx @modelcontextprotocol/inspector node packages/mcp-business-rules/dist/cli.js --knowledge-dir knowledge
```

### Como biblioteca (in-process)

```ts
import { KnowledgeBase, createBusinessRulesServer, searchRules } from '@meetbot/mcp-business-rules'

const kb = await KnowledgeBase.load('./knowledge')
const server = createBusinessRulesServer(kb)          // McpServer, conecte em qualquer transport
const hits = searchRules.handler(kb, { query: 'frete' }) // ou use os handlers direto
```

## Testes

```powershell
pnpm test
```

Cobrem parsing e validação da base, busca (acentos, prefixo, erro de digitação, filtro por domínio),
glossário, referências cruzadas entre regras (todo ID citado existe), as 4 tools via transporte
in-memory e um teste ponta a ponta que sobe o CLI por stdio como o Claude Code faz.
