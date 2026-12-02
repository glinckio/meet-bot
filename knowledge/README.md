# Base de conhecimento (exemplo): Demo Shop

Regras de negócio **fictícias** de um e-commerce, usadas pela demo do MeetBot e servidas pelo
pacote `packages/mcp-business-rules`.

- Uma regra por arquivo: `knowledge/<domínio>/<ID>.md`, com frontmatter YAML:
  `id`, `domain`, `title`, `tags`, `updated_at` (AAAA-MM-DD).
- Glossário em `knowledge/glossary.yaml`.
- IDs: prefixo do domínio + número (`PED-001`, `FRE-002`…). Referencie outras regras pelo ID.
- Arquivos fora desse formato (como este README) são ignorados pelo servidor MCP.
