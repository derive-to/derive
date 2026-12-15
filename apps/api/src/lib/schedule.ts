import type { JobStatus, TriggerRecord } from "@derive/core"
import { Cron } from "croner"

/** The most recent cron occurrence at or before `now`, or null on a malformed expression (a bad
 *  cron must never 500 a claim — it just never fires). croner's previousRuns is relative to the
 *  passed date, so this is the fire time of the window `now` currently sits in. */
export const previousOccurrence = (
  cron: string,
  tz: string | undefined,
  now: Date,
): Date | null => {
  try {
    // +1s so a fire landing exactly on `now` counts as this window, not the previous one.
    const ref = new Date(now.getTime() + 1000)
    const [prev] = new Cron(cron, tz ? { timezone: tz } : {}).previousRuns(1, ref)
    return prev ?? null
  } catch {
    return null
  }
}

export function scheduleWindows(now: Date) {
  const windows = new Map<string, string | null>()
  return (trigger: Pick<TriggerRecord, "cron" | "tz" | "created_at">): string | null => {
    const { cron, tz, created_at } = trigger
    if (!cron) return null
    const key = JSON.stringify([cron, tz])
    let window = windows.get(key)
    if (window === undefined) {
      window = previousOccurrence(cron, tz ?? undefined, now)?.toISOString() ?? null
      windows.set(key, window)
    }
    return window && window >= created_at ? window : null
  }
}

export function needsScheduledJob(
  window: string,
  last: { scheduled_for: string | null; status: JobStatus | null } | null,
): boolean {
  return last?.status !== "queued" && (!last?.scheduled_for || last.scheduled_for < window)
}
