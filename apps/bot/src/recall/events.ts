import { z } from 'zod'

/** transcript.data (finalized words of one participant). Unknown fields are ignored. */
export const transcriptEventSchema = z.object({
  event: z.literal('transcript.data'),
  data: z.object({
    data: z.object({
      words: z.array(
        z.object({
          text: z.string(),
          // Seconds since the recording started (used to measure STT lag).
          end_timestamp: z.object({ relative: z.number() }).nullish(),
        }),
      ),
      participant: z.object({
        id: z.union([z.number(), z.string()]),
        name: z.string().nullish(),
      }),
    }),
    bot: z.object({ id: z.string() }),
  }),
})

/** bot.* status change (dashboard webhooks). */
export const statusEventSchema = z.object({
  event: z.string().startsWith('bot.'),
  data: z.object({
    data: z
      .object({ code: z.string().optional(), sub_code: z.string().nullish() })
      .partial()
      .optional(),
    bot: z.object({ id: z.string() }),
  }),
})

export type TranscriptEvent = z.infer<typeof transcriptEventSchema>
export type StatusEvent = z.infer<typeof statusEventSchema>

/** Joins STT words into a line; providers may send punctuation as separate tokens. */
export function wordsToText(words: { text: string }[]): string {
  return words
    .map((w) => w.text.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+([,.;:!?…])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export const ENDED_STATUSES = new Set(['call_ended', 'done', 'fatal'])

/** "bot.in_call_recording" → "in_call_recording". */
export const statusCode = (e: StatusEvent) => e.data.data?.code ?? e.event.replace(/^bot\./, '')
