import { z } from 'zod'

export const answerSchema = z.object({
  spoken: z
    .string()
    .min(1)
    .describe(
      'Resposta falada em pt-BR: no máximo 3 frases curtas, sem código, sem markdown, sem caminhos de arquivo; números, valores e siglas escritos por extenso como se fala.',
    ),
  chat: z
    .string()
    .optional()
    .describe(
      'Detalhes em markdown para o chat da reunião: trechos de código, caminhos arquivo:linha, IDs de regras. Omitir se a resposta falada bastar.',
    ),
  sources: z
    .array(z.string())
    .describe('Arquivos (caminho relativo, com :linha quando couber) e IDs de regras consultados.'),
})

export type Answer = z.infer<typeof answerSchema>

/** JSON Schema draft-07, the format the Agent SDK validates structured output against. */
export const answerJsonSchema = z.toJSONSchema(answerSchema, { target: 'draft-7' }) as Record<
  string,
  unknown
>
