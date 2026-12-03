import { z } from 'zod'

/**
 * Word timestamp: `relative` = seconds since the recording started, `absolute` = ISO time.
 * A malformed timestamp is dropped (the words still count), never the whole segment.
 */
const wordTimestamp = z
  .object({
    relative: z.number().finite().nonnegative().nullish().catch(undefined),
    absolute: z.string().nullish().catch(undefined),
  })
  .nullish()
  .catch(undefined)

/** transcript.data (finalized words of one participant). Unknown fields are ignored. */
export const transcriptEventSchema = z.object({
  event: z.literal('transcript.data'),
  data: z.object({
    data: z.object({
      words: z.array(
        z.object({
          text: z.string(),
          start_timestamp: wordTimestamp,
          // Also used to measure STT lag.
          end_timestamp: wordTimestamp,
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

/**
 * Source time of a timestamp in ms since epoch, or undefined when unusable. The recording
 * offset (on our own clock) comes first; Recall's absolute time is the fallback, since a
 * skew between the two clocks would shift every segment.
 */
export function sourceTime(
  ts:
    | { relative?: number | null | undefined; absolute?: string | null | undefined }
    | null
    | undefined,
  recordingStartedAt: number | undefined,
): number | undefined {
  if (!ts) return undefined
  if (typeof ts.relative === 'number' && recordingStartedAt !== undefined) {
    return recordingStartedAt + ts.relative * 1000
  }
  if (ts.absolute) {
    const t = Date.parse(ts.absolute)
    if (Number.isFinite(t)) return t
  }
  return undefined
}

/**
 * Identity of a finalized segment independent of the delivery: the same words from the same
 * participant at the same position in the recording. Catches a segment re-sent under a new
 * delivery id. Without timestamps, the text alone is not unique enough: undefined.
 */
export function segmentKey(evt: TranscriptEvent): string | undefined {
  const { words, participant } = evt.data.data
  const first = words[0]?.start_timestamp
  const last = words.at(-1)?.end_timestamp
  const start = first?.relative ?? first?.absolute
  const end = last?.relative ?? last?.absolute
  if (start == null && end == null) return undefined
  return `${participant.id}|${start ?? ''}|${end ?? ''}|${wordsToText(words)}`
}

export const ENDED_STATUSES = new Set(['call_ended', 'done', 'fatal'])

/** "bot.in_call_recording" → "in_call_recording". */
export const statusCode = (e: StatusEvent) => e.data.data?.code ?? e.event.replace(/^bot\./, '')
