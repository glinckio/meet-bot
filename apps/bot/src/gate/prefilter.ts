/**
 * Cheap, local pre-filter: does this utterance contain something that sounds like the bot's name?
 * Speech-to-text mangles names ("Jarvis" → "jarves", "jar vis", "Jarvi"), so it uses edit
 * distance over single words and over pairs of adjacent words glued together.
 * No match → the utterance is dropped without calling any LLM.
 */

export function normalizeText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      cur[j] = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost)
    }
    prev = cur
  }
  return prev[b.length] ?? 0
}

/** Allowed edits by name length: short names need an exact match to avoid noise. */
export function maxDistanceFor(name: string): number {
  if (name.length <= 3) return 0
  if (name.length <= 5) return 1
  return 2
}

export interface PrefilterMatch {
  matched: boolean
  /** The word(s) in the utterance that matched. */
  heard?: string
  /** Canonical name or alias it matched. */
  name?: string
  distance?: number
}

export class NamePrefilter {
  private readonly names: string[]

  constructor(botName: string, aliases: string[] = []) {
    const all = [botName, ...aliases].map((n) => normalizeText(n).replace(/ /g, '')).filter(Boolean)
    this.names = [...new Set(all)]
  }

  match(text: string): PrefilterMatch {
    const words = normalizeText(text).split(' ').filter(Boolean)
    const candidates: string[] = [...words]
    for (let i = 0; i < words.length - 1; i++) candidates.push(`${words[i]}${words[i + 1]}`)

    let best: PrefilterMatch = { matched: false }
    for (const cand of candidates) {
      for (const name of this.names) {
        // Cheap length guard before computing the distance.
        if (Math.abs(cand.length - name.length) > maxDistanceFor(name)) continue
        const d = levenshtein(cand, name)
        if (d <= maxDistanceFor(name) && (best.distance === undefined || d < best.distance)) {
          best = { matched: true, heard: cand, name, distance: d }
          if (d === 0) return best
        }
      }
    }
    return best
  }
}
