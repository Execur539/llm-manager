/**
 * How the download queue is shown: one row per model, and which entries each button acts on.
 * Kept free of React so the check script can run it.
 */

export interface DownloadItem {
  id: string
  repo: string | null
  filename: string
  bytesTotal: number
  bytesDone: number
  status: string
  error: string | null
  speed: number
}

/** The model a downloaded file belongs to: its name with any split-part suffix removed. */
export function downloadGroupKey(d: DownloadItem): string {
  return `${d.repo ?? ''}::${d.filename.replace(/-\d{5}-of-\d{5}(?=\.gguf$)/i, '')}`
}

export interface DownloadGroup {
  key: string
  label: string
  items: DownloadItem[]
  parts: number
  partsDone: number
  bytesDone: number
  bytesTotal: number
  speed: number
  status: string
  error: string | null
}

/**
 * One row per model, however many files it arrives as.
 *
 * Every part is its own queue entry, so a split model showed as several unrelated progress bars
 * that each had to be paused or cancelled separately. Grouped here, the row sums them and its
 * buttons act on all of them. Only the newest entry per file counts, so an earlier cancelled
 * attempt does not double the totals.
 */
export function groupDownloads(list: DownloadItem[]): DownloadGroup[] {
  const latest = new Map<string, DownloadItem>()
  for (const d of list) {
    const k = `${d.repo}::${d.filename}`
    if (!latest.has(k)) latest.set(k, d)
  }
  const groups = new Map<string, DownloadItem[]>()
  for (const d of latest.values()) {
    const key = downloadGroupKey(d)
    groups.set(key, [...(groups.get(key) ?? []), d])
  }
  // A failed part keeps its model on screen: the row is the only place to resume it from.
  const live = ['queued', 'downloading', 'verifying', 'paused', 'failed']
  const out: DownloadGroup[] = []
  for (const [key, items] of groups) {
    if (!items.some((d) => live.includes(d.status))) continue
    const has = (st: string): boolean => items.some((d) => d.status === st)
    const status = has('downloading')
      ? 'downloading'
      : has('verifying')
        ? 'verifying'
        : has('queued')
          ? 'queued'
          : has('paused')
            ? 'paused'
            : 'failed'
    out.push({
      key,
      label: key.split('::')[1] ?? key,
      items,
      parts: items.length,
      partsDone: items.filter((d) => d.status === 'done').length,
      bytesDone: items.reduce((a, d) => a + (d.status === 'done' ? d.bytesTotal : d.bytesDone), 0),
      bytesTotal: items.reduce((a, d) => a + d.bytesTotal, 0),
      speed: items.reduce((a, d) => a + (d.speed || 0), 0),
      status,
      error: items.find((d) => d.error)?.error ?? null
    })
  }
  return out
}

/**
 * Whether any of these files of `repo` is already being fetched (or waiting to be, or paused).
 *
 * The Download button uses it so pressing it twice does not queue the same variant twice. A
 * failed or finished earlier attempt does not count: the person may well want to try again.
 * Like `groupDownloads`, only the newest entry for a file speaks for it.
 */
export function variantInQueue(list: DownloadItem[], repo: string, filenames: string[]): boolean {
  const wanted = new Set(filenames.map((f) => f.split('/').pop() ?? f))
  const seen = new Set<string>()
  for (const d of list) {
    if (d.repo !== repo || !wanted.has(d.filename)) continue
    if (seen.has(d.filename)) continue
    seen.add(d.filename)
    if (['queued', 'downloading', 'verifying', 'paused'].includes(d.status)) return true
  }
  return false
}

/**
 * The statuses each row button acts on.
 *
 * Cancel includes `failed`: a failed row stays on screen (it is the only place to resume it
 * from), so it must also be the place to dismiss it. The queue's cancel removes the partial file
 * and marks the entry cancelled, which drops it from the list.
 */
export const DOWNLOAD_ACTIONS = {
  pause: ['downloading', 'queued', 'verifying'],
  resume: ['paused', 'failed'],
  cancel: ['queued', 'downloading', 'verifying', 'paused', 'failed']
} as const
