/**
 * Lightweight in-process metrics: counters and duration summaries, read through the
 * admin-only `GET /metrics` (JSON). No external backend; values reset on restart. Logs remain
 * the detailed record; these numbers are the quick "is it healthy?" view.
 */

export interface Summary {
  count: number
  sum: number
  min: number
  max: number
  /** Most recent value. */
  last: number
}

type Labels = Record<string, string | number | boolean | undefined>

const keyOf = (name: string, labels?: Labels): string => {
  if (!labels) return name
  const parts = Object.entries(labels)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${String(v)}`)
  return parts.length ? `${name}{${parts.join(',')}}` : name
}

export class Metrics {
  private readonly counters = new Map<string, number>()
  private readonly timings = new Map<string, Summary>()
  private readonly startedAt = Date.now()

  inc(name: string, labels?: Labels, by = 1): void {
    const k = keyOf(name, labels)
    this.counters.set(k, (this.counters.get(k) ?? 0) + by)
  }

  observe(name: string, value: number, labels?: Labels): void {
    if (!Number.isFinite(value)) return
    const k = keyOf(name, labels)
    const s = this.timings.get(k)
    if (!s) {
      this.timings.set(k, { count: 1, sum: value, min: value, max: value, last: value })
      return
    }
    s.count++
    s.sum += value
    s.min = Math.min(s.min, value)
    s.max = Math.max(s.max, value)
    s.last = value
  }

  counter(name: string, labels?: Labels): number {
    return this.counters.get(keyOf(name, labels)) ?? 0
  }

  timing(name: string, labels?: Labels): Summary | undefined {
    return this.timings.get(keyOf(name, labels))
  }

  snapshot() {
    const timings: Record<string, Summary & { avg: number }> = {}
    for (const [k, s] of [...this.timings].sort(([a], [b]) => a.localeCompare(b))) {
      timings[k] = { ...s, avg: s.count ? Math.round((s.sum / s.count) * 10) / 10 : 0 }
    }
    return {
      uptimeSeconds: Math.round((Date.now() - this.startedAt) / 1000),
      counters: Object.fromEntries([...this.counters].sort(([a], [b]) => a.localeCompare(b))),
      timings,
    }
  }

  reset(): void {
    this.counters.clear()
    this.timings.clear()
  }
}

/** Process-wide registry. */
export const metrics = new Metrics()
