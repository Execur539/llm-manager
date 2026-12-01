/**
 * Download queue.
 *
 * Resumable by necessity: these files are routinely 20 GB, and a download that has to restart
 * from zero because the app was closed is not acceptable. Partial files live in a `.partial`
 * folder beside the file's destination (one per repo folder under the models directory) and are
 * completed with HTTP range requests, so a restart picks up where it stopped rather than
 * beginning again.
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { all, get, run } from '../storage/db'
import { logger } from '../log'

export type DownloadStatus =
  | 'queued'
  | 'downloading'
  /** Hashing a completed file against the checksum HuggingFace published for it. */
  | 'verifying'
  | 'paused'
  | 'done'
  | 'failed'
  | 'cancelled'

export interface DownloadItem {
  id: string
  repo: string | null
  filename: string
  url: string
  dest: string
  bytesTotal: number
  bytesDone: number
  status: DownloadStatus
  error: string | null
  /** bytes per second over the last sample window */
  speed: number
  /** Expected SHA-256, when the source published one. */
  sha256: string | null
}

interface Row {
  id: string
  repo: string | null
  filename: string
  url: string
  dest: string
  bytes_total: number
  bytes_done: number
  status: string
  error: string | null
  sha256: string | null
}

const toItem = (r: Row): DownloadItem => ({
  id: r.id,
  repo: r.repo,
  filename: r.filename,
  url: r.url,
  dest: r.dest,
  bytesTotal: r.bytes_total,
  bytesDone: r.bytes_done,
  status: r.status as DownloadStatus,
  error: r.error,
  speed: 0,
  sha256: r.sha256
})

/** How many files transfer at once. More than a couple just splits the same bandwidth. */
const MAX_CONCURRENT = 2

/**
 * Connections used for one file.
 *
 * Whether this helps depends entirely on where the bottleneck is. Measured against HuggingFace's
 * CDN on a ~90 Mbit line, one connection and eight were within 4% of each other — the line was
 * saturated either way, and splitting it changed nothing. On a faster link, where a single
 * connection is limited by the server's per-stream shaping or by the bandwidth-delay product
 * rather than by the pipe, several ranges in flight is the difference between a fraction of the
 * line and all of it. HuggingFace ship `hf_transfer` for exactly this reason.
 *
 * So it is on, at a modest number: it costs nothing measurable when the line is the limit, and
 * it is the whole win when it is not.
 */
const DEFAULT_CONNECTIONS = 8

/** Reconnects one range gets, without progress in between, before its file's attempt fails. */
const PART_ATTEMPTS = 5

/**
 * Smallest slice worth giving its own connection.
 *
 * Splitting a 20 MB file eight ways means eight requests, eight TLS handshakes and eight sets of
 * slow-start, to move two and a half megabytes each. The part count is reduced until each part
 * is at least this large, so small files quietly use one connection.
 */
const MIN_PART_BYTES = 8 * 1024 * 1024

/** Write buffer per part. The default 64 KB means far more syscalls than a bulk transfer needs. */
const WRITE_CHUNK = 4 * 1024 * 1024

/** Transient failures worth retrying before giving up and waiting for the user. */
const MAX_ATTEMPTS = 5

/** One contiguous slice of the file, and how much of it has landed. */
interface PartState {
  start: number
  end: number
  done: number
}

/**
 * Resume state for a multi-part download, kept beside the .partial file.
 *
 * A single-stream download can resume from the size of what it has, because the bytes are
 * contiguous. Parts are not: the file has holes while it is in flight, so its size says nothing
 * about which ranges are present. This records that, and is rewritten as the parts advance.
 */
interface PartsFile {
  url: string
  total: number
  parts: PartState[]
}

/** A sidecar written beside a partial file marking it as pre-allocated to its full length. */
const PREALLOC_SUFFIX = '.prealloc'

/**
 * Errors from the local disk, as opposed to the network.
 *
 * Retrying cannot fix a path that cannot be created or a disk that is full, and five back-offs
 * only delay the real reason reaching the row. These park immediately; Resume tries again once
 * the user has dealt with it.
 */
const LOCAL_FS_CODES = new Set(['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EISDIR', 'EEXIST', 'EROFS', 'ENAMETOOLONG', 'ENOSPC', 'EMFILE'])

function isLocalFsError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' && LOCAL_FS_CODES.has(code)
}

/**
 * What a rename fails with on Windows while something else has the file open: EPERM or EBUSY for a
 * sharing violation, and sometimes EACCES. Unlike the same codes from a path that cannot be
 * written, these pass by themselves.
 */
const RENAME_BUSY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

/**
 * Move a finished file into place, waiting out a short hold on it.
 *
 * A multi-gigabyte file that has just been written is routinely opened by Windows Defender's
 * real-time scan or the search indexer, and a rename fails with a sharing violation for as long as
 * that lasts. Parked at once as "could not write to disk", the row waited for the user to press
 * Resume on a download that was complete and verified. This retries those codes with a short
 * back-off (about fifteen seconds in all) and only then gives the error up; any other error, and
 * a pause or cancel, stop it at once (a pause during the wait ends it with the last error, which the
 * caller reads as the stop it is, and the file is not moved).
 */
export async function renameWithRetry(
  from: string,
  to: string,
  opts: {
    signal?: AbortSignal
    tries?: number
    delayMs?: number
    rename?: (from: string, to: string) => Promise<void>
  } = {}
): Promise<void> {
  const tries = opts.tries ?? 20
  const delay = opts.delayMs ?? 750
  const rename = opts.rename ?? ((a, b) => fsp.rename(a, b))
  let lastError: unknown
  for (let attempt = 1; ; attempt++) {
    // After a wait that a pause or cancel cut short, nothing may move the file: a rename that went
    // through now would finish a download the user has just stopped.
    if (attempt > 1 && opts.signal?.aborted) throw lastError
    try {
      await rename(from, to)
      return
    } catch (err) {
      lastError = err
      const code = (err as { code?: unknown } | null)?.code
      const busy = typeof code === 'string' && RENAME_BUSY_CODES.has(code)
      if (!busy || attempt >= tries || opts.signal?.aborted) throw err
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, delay)
        function done(): void {
          clearTimeout(timer)
          opts.signal?.removeEventListener('abort', done)
          resolve()
        }
        opts.signal?.addEventListener('abort', done, { once: true })
      })
    }
  }
}

/** A resume record that is well-formed enough to trust; anything else is treated as absent. */
function validParts(saved: unknown): saved is PartsFile {
  const r = saved as Partial<PartsFile> | null
  if (!r || typeof r !== 'object' || typeof r.url !== 'string') return false
  if (typeof r.total !== 'number' || !(r.total > 0) || !Array.isArray(r.parts) || !r.parts.length) return false
  return r.parts.every(
    (p) =>
      p &&
      Number.isFinite(p.start) &&
      Number.isFinite(p.end) &&
      Number.isFinite(p.done) &&
      p.start >= 0 &&
      p.end >= p.start &&
      p.done >= 0
  )
}

/**
 * Write the resume record so a reader sees the old one or the new one, never half of either.
 *
 * Written in place, a crash or a full disk mid-write left truncated JSON that parsed as nothing,
 * and the file beside it — pre-allocated to its full length — was then mistaken for a finished
 * download.
 */
async function writePartsRecord(partsFile: string, record: PartsFile): Promise<void> {
  const tmp = `${partsFile}.tmp`
  await fsp.writeFile(tmp, JSON.stringify(record))
  await fsp.rename(tmp, partsFile)
}

class DownloadQueue extends EventEmitter {
  private active = new Map<string, AbortController>()
  /** Multiplies every back-off wait; the download check shortens them. */
  private backoffScale = 1
  private speeds = new Map<string, number>()
  private token: string | null = null
  /** Connections per file; see DEFAULT_CONNECTIONS for why this is worth tuning. */
  private connections = DEFAULT_CONNECTIONS

  setConnections(n: number): void {
    this.connections = Math.max(1, Math.min(16, Math.round(n) || DEFAULT_CONNECTIONS))
  }

  /** Scale the retry waits. Only the download check uses this, to keep its runs short. */
  setBackoffScale(scale: number): void {
    this.backoffScale = Math.max(0, scale)
  }

  setToken(token: string | null): void {
    this.token = token
  }

  list(): DownloadItem[] {
    return all<Row>('SELECT * FROM downloads ORDER BY created_at DESC').map((r) => ({
      ...toItem(r),
      speed: this.speeds.get(r.id) ?? 0
    }))
  }

  enqueue(opts: {
    repo: string | null
    filename: string
    url: string
    dest: string
    bytesTotal: number
    sha256?: string | null
  }): DownloadItem {
    /*
     * One live download per destination.
     *
     * Two rows for the same file share one partial and one destination, so they wrote over each
     * other's bytes. The same file queued again is the same download; a different file that
     * would land on the same path (two quantisations in different folders of a repo that share
     * a name) cannot share it, and is refused with the reason rather than corrupting both.
     */
    const clash = get<Row>(
      "SELECT * FROM downloads WHERE dest = ? AND status NOT IN ('done','failed','cancelled') ORDER BY created_at LIMIT 1",
      opts.dest
    )
    if (clash) {
      if (clash.url !== opts.url) {
        throw new Error(
          `${path.basename(opts.dest)} is already being downloaded from a different file in this repository; ` +
            `two files with the same name cannot share one destination.`
        )
      }
      if (clash.status === 'paused') this.resume(clash.id)
      return toItem(get<Row>('SELECT * FROM downloads WHERE id = ?', clash.id) ?? clash)
    }

    const id = crypto.randomBytes(6).toString('hex')
    const now = Date.now()
    run(
      'INSERT INTO downloads (id, repo, filename, url, dest, bytes_total, bytes_done, status, sha256, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)',
      id,
      opts.repo,
      opts.filename,
      opts.url,
      opts.dest,
      opts.bytesTotal,
      'queued',
      opts.sha256 ?? null,
      now,
      now
    )
    this.emit('update', this.list())
    void this.pump()
    return {
      id,
      repo: opts.repo,
      filename: opts.filename,
      url: opts.url,
      dest: opts.dest,
      bytesTotal: opts.bytesTotal,
      bytesDone: 0,
      status: 'queued',
      error: null,
      speed: 0,
      sha256: opts.sha256 ?? null
    }
  }

  private setStatus(id: string, status: DownloadStatus, error?: string): void {
    run('UPDATE downloads SET status = ?, error = ?, updated_at = ? WHERE id = ?', status, error ?? null, Date.now(), id)
    this.emit('update', this.list())
  }

  private setProgress(id: string, bytesDone: number): void {
    run('UPDATE downloads SET bytes_done = ?, updated_at = ? WHERE id = ?', bytesDone, Date.now(), id)
  }

  pause(id: string): void {
    this.active.get(id)?.abort()
    this.active.delete(id)
    this.setStatus(id, 'paused')
  }

  resume(id: string): void {
    this.setStatus(id, 'queued')
    void this.pump()
  }

  async cancel(id: string): Promise<void> {
    this.active.get(id)?.abort()
    this.active.delete(id)
    const row = get<Row>('SELECT * FROM downloads WHERE id = ?', id)
    if (row) await this.discardPartial(row.dest)
    this.setStatus(id, 'cancelled')
  }

  remove(id: string): void {
    this.active.get(id)?.abort()
    this.active.delete(id)
    const row = get<Row>('SELECT * FROM downloads WHERE id = ?', id)
    run('DELETE FROM downloads WHERE id = ?', id)
    this.emit('update', this.list())

    /*
     * A removed row takes its partial with it.
     *
     * Only the row was deleted, so the bytes stayed on disk with nothing left that could resume
     * or clean them. A finished row has no partial to remove, and another live row for the same
     * destination (a re-download) owns the partial it is writing.
     */
    if (row && row.status !== 'done') {
      const shared = get<Row>("SELECT * FROM downloads WHERE dest = ? AND status NOT IN ('done','failed','cancelled')", row.dest)
      if (!shared) void this.discardPartial(row.dest)
    }
  }

  /** Delete a download's partial file and its sidecars. Best effort: a sweep picks up any left. */
  private async discardPartial(dest: string): Promise<void> {
    const partial = this.partialPath(dest)
    for (const f of [partial, `${partial}.parts`, `${partial}.parts.tmp`, `${partial}${PREALLOC_SUFFIX}`]) {
      await fsp.rm(f, { force: true }).catch(() => undefined)
    }
  }

  private partialPath(dest: string): string {
    const dir = path.join(path.dirname(dest), '.partial')
    return path.join(dir, `${path.basename(dest)}.part`)
  }

  /** Start queued items up to the concurrency limit. */
  private async pump(): Promise<void> {
    if (this.active.size >= MAX_CONCURRENT) return
    const queued = all<Row>("SELECT * FROM downloads WHERE status = 'queued' ORDER BY created_at").slice(
      0,
      MAX_CONCURRENT - this.active.size
    )
    for (const row of queued) {
      /*
       * download() handles its own failures, but a throw it did not expect (the database, say)
       * must not become an unhandled rejection that leaves the row on "downloading" with a
       * registered controller, holding a slot forever.
       */
      void this.download(toItem(row)).catch((err) => {
        const message = err instanceof Error ? err.message : String(err)
        logger.error('download', `${row.filename}: unexpected failure`, { message })
        if (this.active.get(row.id)) this.active.delete(row.id)
        this.speeds.delete(row.id)
        try {
          this.setStatus(row.id, 'failed', message)
        } catch {
          /* the database itself is what failed; the log above is the record */
        }
        void this.pump()
      })
    }
  }

  /**
   * Run one download, retrying transient failures rather than parking it.
   *
   * A twenty-gigabyte transfer over half an hour will meet a dropped connection, a DNS blip or a
   * CDN hiccup sooner or later. The partial was always kept, so resuming worked — but only if
   * somebody noticed the row had gone red and clicked Resume, which on a download left running
   * overnight means the morning is spent discovering it stopped at 90% and doing it again.
   *
   * A pause or a cancel is not a failure and never retries; the abort signal distinguishes them.
   */
  private async download(item: DownloadItem): Promise<void> {
    /*
     * One controller for the download's whole life, back-off waits included.
     *
     * It used to be created and dropped per attempt, so during a back-off nothing was registered:
     * Pause, Cancel and Remove found nothing to abort, and the next attempt simply started again
     * and re-registered itself — the download resumed itself over the user's decision.
     */
    const controller = new AbortController()
    this.active.set(item.id, controller)
    try {
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        if (controller.signal.aborted) return
        const outcome = await this.attempt(item, controller)
        if (outcome.settled) return
        // The reason was only ever shown in the row, where the next attempt overwrote it.
        logger.warn('download', `${item.filename}: attempt ${attempt} of ${MAX_ATTEMPTS} failed`, { error: outcome.error })

        // Back off, but stay responsive to a pause or cancel arriving mid-wait.
        const delay = Math.min(30_000, 2 ** (attempt - 1) * 1000)
        this.setStatus(item.id, 'downloading', `${outcome.error} — retrying in ${Math.round(delay / 1000)}s (${attempt}/${MAX_ATTEMPTS})`)
        const cancelled = await this.sleep(delay * this.backoffScale, controller.signal)
        if (cancelled) return
      }

      this.setStatus(item.id, 'failed', `Gave up after ${MAX_ATTEMPTS} attempts. The partial file was kept, so Resume continues from where it stopped.`)
    } finally {
      // Only if still the registered one: a pause may have replaced it with a resumed run's.
      if (this.active.get(item.id) === controller) this.active.delete(item.id)
      this.speeds.delete(item.id)
      void this.pump()
    }
  }

  /** Wait, unless the download is paused or cancelled first. Resolves true when it was. */
  private sleep(ms: number, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve(true)
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve(false)
      }, ms)
      const onAbort = (): void => {
        clearTimeout(timer)
        resolve(true)
      }
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private async attempt(
    item: DownloadItem,
    controller: AbortController
  ): Promise<{ settled: boolean; error: string }> {
    // Every attempt, not only the first: a retry's "retrying in Ns" note is written into the row's
    // error and would otherwise stay on it, in red, for as long as the next attempt runs.
    this.setStatus(item.id, 'downloading')

    const partial = this.partialPath(item.dest)
    const partsFile = `${partial}.parts`

    const headers: Record<string, string> = {}
    if (this.token) headers.Authorization = `Bearer ${this.token}`

    try {
      // Inside the try: a destination that cannot be created is a failure to report, not an
      // exception to leave the row on "downloading" with nothing running.
      await fsp.mkdir(path.dirname(partial), { recursive: true })
      await fsp.mkdir(path.dirname(item.dest), { recursive: true })

      const plan = await this.planTransfer(item, partial, partsFile, headers, controller.signal)

      if (plan.alreadyComplete) {
        // A resume that finds everything already on disk still has to be checked — this is the
        // path a download interrupted during verification comes back through.
        await this.verify(item, partial, controller.signal)
        await this.finalise(item, partial, partsFile, controller.signal)
        return { settled: true, error: '' }
      }

      if (plan.total > 0 && plan.total !== item.bytesTotal) {
        run('UPDATE downloads SET bytes_total = ? WHERE id = ?', plan.total, item.id)
      }

      const done = plan.parts
        ? await this.transferParts(item, partial, partsFile, plan, headers, controller.signal)
        : await this.transferWhole(item, partial, plan, headers, controller.signal)

      /*
       * A short file is a failure, not a finished download.
       *
       * Nothing checked the length before renaming, so a connection dropped near the end — or a
       * proxy that closed the body early — produced a truncated .gguf sitting in the models
       * folder under its real name, indistinguishable from a good one until something tried to
       * load it. Left as a .partial, it resumes from where it stopped instead.
       */
      if (plan.total > 0 && done !== plan.total) {
        throw new Error(`stopped at ${done} of ${plan.total} bytes`)
      }

      // Checked before it takes the model's real name, so a corrupt file never appears in the
      // library looking like a good one.
      await this.verify(item, partial, controller.signal)

      await this.finalise(item, partial, partsFile, controller.signal)
      return { settled: true, error: '' }
    } catch (err) {
      this.speeds.delete(item.id)

      if (controller.signal.aborted) {
        // Paused or cancelled: the partial stays for a later resume, and this is not a failure.
        return { settled: true, error: '' }
      }

      const message = err instanceof Error ? err.message : String(err)

      if (isLocalFsError(err)) {
        const text = `Could not write to disk: ${message}`
        this.setStatus(item.id, 'failed', text)
        return { settled: true, error: text }
      }

      // A refusal will be refused again. Only conditions that might pass on a second look are
      // worth retrying; anything else parks immediately so the user sees the real reason.
      if (/Checksum mismatch/.test(message)) {
        // Worth exactly one clean re-download, not five: if the source is serving bad bytes,
        // hammering it will not change that, and the user should be told rather than left
        // watching the same twenty gigabytes arrive repeatedly.
        this.setStatus(item.id, 'failed', message)
        return { settled: true, error: message }
      }

      if (/HTTP (4[0-9]{2})/.test(message) && !/HTTP (408|425|429)/.test(message)) {
        this.setStatus(item.id, 'failed', message)
        return { settled: true, error: message }
      }
      return { settled: false, error: message }
    }
  }

  /**
   * Decide how to fetch this file, and pick up whatever a previous attempt left behind.
   *
   * Parts are only used when the server offers ranges and the file is big enough to be worth
   * splitting. Everything else falls back to the single stream, which is also the path for a
   * server that answers a range request with the whole file.
   */
  private async planTransfer(
    item: DownloadItem,
    partial: string,
    partsFile: string,
    headers: Record<string, string>,
    signal: AbortSignal
  ): Promise<{ total: number; parts: PartState[] | null; resumeAt: number; alreadyComplete: boolean }> {
    // A parts file from an earlier attempt is authoritative about what is already on disk.
    const read = await fsp
      .readFile(partsFile, 'utf8')
      .then((raw) => JSON.parse(raw) as unknown)
      .catch(() => null)
    const saved = validParts(read) ? read : null
    const preallocMarker = `${partial}${PREALLOC_SUFFIX}`

    if (saved && saved.url === item.url) {
      /*
       * The record is only as good as the data beside it.
       *
       * One that outlived its file — a cancel that deleted the partial while a stream was still
       * writing the record — would otherwise resume into holes, and the holes would only surface
       * as a checksum failure at the end of a hundred-gigabyte download.
       */
      const size = await fsp.stat(partial).then((st) => st.size).catch(() => -1)
      const furthest = Math.max(...saved.parts.map((p) => p.start + p.done))
      if (size < furthest) {
        await fsp.rm(partsFile, { force: true }).catch(() => undefined)
        return this.planTransfer(item, partial, partsFile, headers, signal)
      }
      const have = saved.parts.reduce((a, p) => a + p.done, 0)
      if (have >= saved.total) return { total: saved.total, parts: saved.parts, resumeAt: have, alreadyComplete: true }
      return { total: saved.total, parts: saved.parts, resumeAt: have, alreadyComplete: false }
    }

    /*
     * A pre-allocated file whose record is gone is not a finished download.
     *
     * Parts are written into a file created at its full length, so its size says nothing about
     * how much of it holds data: with the record lost or unreadable, that size used to be read as
     * "complete", and a file full of zeros was finalised under the model's real name whenever the
     * source published no checksum. The marker is only ever left by a multi-part transfer, so its
     * presence without a valid record means the contents cannot be trusted and it starts over.
     */
    if (await fsp.stat(preallocMarker).then(() => true).catch(() => false)) {
      await fsp.rm(partial, { force: true })
      await fsp.rm(partsFile, { force: true })
      await fsp.rm(preallocMarker, { force: true })
    }

    // No parts file: either a fresh download or a single-stream one to continue.
    const contiguous = await fsp
      .stat(partial)
      .then((s) => s.size)
      .catch(() => 0)

    const probe = await fetch(item.url, {
      method: 'HEAD',
      headers,
      signal,
      redirect: 'follow'
    }).catch(() => null)

    const total = Number(probe?.headers.get('content-length') ?? 0) || item.bytesTotal || 0
    const acceptsRanges = probe?.headers.get('accept-ranges')?.toLowerCase().includes('bytes') ?? false

    if (total > 0 && contiguous >= total) {
      return { total, parts: null, resumeAt: contiguous, alreadyComplete: true }
    }

    /*
     * Splitting is only worth it on a file large enough that the extra handshakes disappear
     * into the transfer, and only when there is nothing already downloaded contiguously — a
     * half-finished single-stream download is cheaper to continue than to restart in parts.
     */
    const connections = Math.max(1, Math.min(16, this.connections))
    const usable = total > 0 && acceptsRanges && contiguous === 0 && connections > 1
    const partCount = usable ? Math.max(1, Math.min(connections, Math.floor(total / MIN_PART_BYTES))) : 1

    if (partCount <= 1) return { total, parts: null, resumeAt: contiguous, alreadyComplete: false }

    const size = Math.ceil(total / partCount)
    const parts: PartState[] = Array.from({ length: partCount }, (_, i) => ({
      start: i * size,
      end: Math.min(total, (i + 1) * size) - 1,
      done: 0
    }))

    /*
     * The file is created at full length up front so each part can write straight to its offset.
     *
     * The marker and the record go down first, so whatever state a crash leaves is recognisable:
     * a marker with no record restarts, and a record with no file is dropped as stale. A failure
     * to size the file is a failure of the attempt — swallowing it left a short file that the
     * parts would write past.
     */
    await fsp.writeFile(preallocMarker, '')
    await writePartsRecord(partsFile, { url: item.url, total, parts })
    const handle = await fsp.open(partial, 'w')
    try {
      await handle.truncate(total)
    } finally {
      await handle.close()
    }

    return { total, parts, resumeAt: 0, alreadyComplete: false }
  }

  /** Several ranges at once, each writing straight into its own region of the file. */
  private async transferParts(
    item: DownloadItem,
    partial: string,
    partsFile: string,
    plan: { total: number; parts: PartState[] | null },
    headers: Record<string, string>,
    signal: AbortSignal
  ): Promise<number> {
    const parts = plan.parts as PartState[]
    const totalDone = (): number => parts.reduce((a, p) => a + p.done, 0)

    let lastTick = Date.now()
    let lastBytes = totalDone()
    let lastPersist = Date.now()
    let persisting = false

    const report = async (): Promise<void> => {
      const now = Date.now()
      if (now - lastTick < 500) return
      const done = totalDone()
      this.speeds.set(item.id, ((done - lastBytes) / (now - lastTick)) * 1000)
      lastBytes = done
      lastTick = now
      this.setProgress(item.id, done)
      this.emit('update', this.list())

      // The resume record is written less often than progress; losing a second of it on a crash
      // costs a second of re-download, while writing it per chunk would cost real throughput.
      if (now - lastPersist >= 2000 && !persisting) {
        lastPersist = now
        // One writer at a time: they share a temporary name, and the record is only a hint to
        // resume from, so a failed write costs a few seconds of re-download.
        persisting = true
        await writePartsRecord(partsFile, { url: item.url, total: plan.total, parts })
          .catch((err) => logger.warn('download', `${item.filename}: could not save resume record`, { message: String(err) }))
          .finally(() => {
            persisting = false
          })
      }
    }

    /*
     * Every range stops when this attempt stops.
     *
     * A failed range used to fail the attempt while its siblings carried on: nothing aborted
     * them, so the retry's streams and the abandoned ones downloaded the same bytes side by side,
     * each writing its own progress and speed into the same row — which is what made the numbers
     * flicker — and Pause and Cancel only ever reached the newest set. Every retry added four
     * more, and a cancelled download kept filling the disk.
     */
    const local = new AbortController()
    const onAbort = (): void => local.abort()
    if (signal.aborted) local.abort()
    else signal.addEventListener('abort', onAbort, { once: true })

    const fetchRange = async (part: PartState): Promise<void> => {
      const from = part.start + part.done
      const res = await fetch(item.url, {
        headers: { ...headers, Range: `bytes=${from}-${part.end}` },
        signal: local.signal,
        redirect: 'follow'
      })

      // A server that ignores the range would send the whole file down every part.
      if (res.status !== 206) {
        await res.body?.cancel().catch(() => undefined)
        throw new Error(`HTTP ${res.status} (expected a partial response)`)
      }
      if (!res.body) throw new Error('No response body')

      const handle = await fsp.open(partial, 'r+')
      try {
        let position = from
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          await handle.write(chunk, 0, chunk.length, position)
          position += chunk.length
          part.done += chunk.length
          await report()
        }
      } finally {
        await handle.close()
      }
    }

    /*
     * A dropped connection costs one range a reconnect, not the whole file a restart.
     *
     * A CDN resets long transfers now and then, and any one of those used to send every range of
     * the file back through a full retry. The count resets whenever a range makes progress, so a
     * connection that moved a gigabyte before dropping reads as a flaky line, not a dead range.
     */
    const runPart = async (part: PartState): Promise<void> => {
      let failures = 0
      while (part.start + part.done <= part.end) {
        const before = part.done
        let failure: unknown = null
        try {
          await fetchRange(part)
        } catch (err) {
          if (local.signal.aborted) throw err
          failure = err
        }

        /*
         * A range that returns cleanly having delivered nothing is a failure too.
         *
         * Only a thrown error was counted, so a server answering every request with an empty 206
         * sent this loop round again immediately, forever: no back-off, no limit, and no way to
         * tell from the row that anything was wrong.
         */
        if (!failure && part.done === before && part.start + part.done <= part.end) {
          failure = new Error(`no data received for the range at ${part.start + part.done}`)
        }
        if (!failure) {
          failures = 0
          continue
        }

        const message = failure instanceof Error ? failure.message : String(failure)
        failures = part.done > before ? 1 : failures + 1
        const refused = /HTTP 4\d\d/.test(message) && !/HTTP (408|425|429)/.test(message)
        if (refused || failures >= PART_ATTEMPTS) throw failure
        logger.warn('download', `${item.filename}: range at ${part.start + part.done} dropped, reconnecting`, { message })
        const wait = Math.min(8000, 500 * 2 ** failures) * this.backoffScale
        await this.sleep(wait, local.signal)
      }
    }

    const tasks = parts.map(runPart)
    try {
      await Promise.all(tasks)
    } catch (err) {
      // Stop the siblings and wait for them to let go of the file before anything retries.
      local.abort()
      await Promise.allSettled(tasks)
      throw err
    } finally {
      signal.removeEventListener('abort', onAbort)
    }

    const done = totalDone()
    this.setProgress(item.id, done)
    await writePartsRecord(partsFile, { url: item.url, total: plan.total, parts }).catch((err) =>
      logger.warn('download', `${item.filename}: could not save resume record`, { message: String(err) })
    )
    return done
  }

  /** One connection, bytes appended in order — for servers without ranges, and small files. */
  private async transferWhole(
    item: DownloadItem,
    partial: string,
    plan: { total: number; resumeAt: number },
    headers: Record<string, string>,
    signal: AbortSignal
  ): Promise<number> {
    let startAt = plan.resumeAt
    const requestHeaders = { ...headers }
    if (startAt > 0) requestHeaders.Range = `bytes=${startAt}-`

    const res = await fetch(item.url, { headers: requestHeaders, signal, redirect: 'follow' })

    if (res.status === 416) return startAt // the partial is already the whole file
    if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status} ${res.statusText}`)
    if (startAt > 0 && res.status !== 206) {
      // Server ignored the range; start over rather than corrupting the file.
      startAt = 0
      await fsp.rm(partial, { force: true })
    }
    if (!res.body) throw new Error('No response body')

    let done = startAt
    let lastTick = Date.now()
    let lastBytes = done

    // A larger buffer than the 64 KB default: this is a bulk transfer, not a chat stream.
    const out = fs.createWriteStream(partial, { flags: startAt > 0 ? 'a' : 'w', highWaterMark: WRITE_CHUNK })
    const source = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0])

    source.on('data', (chunk: Buffer) => {
      done += chunk.length
      const now = Date.now()
      if (now - lastTick >= 500) {
        this.speeds.set(item.id, ((done - lastBytes) / (now - lastTick)) * 1000)
        lastBytes = done
        lastTick = now
        this.setProgress(item.id, done)
        this.emit('update', this.list())
      }
    })

    await pipeline(source, out)
    this.setProgress(item.id, done)
    return done
  }

  /**
   * Hash the finished file against the checksum the source published for it.
   *
   * The length check catches a transfer that stopped early. It cannot catch one that arrived
   * complete and wrong — a flipped bit from a bad cable, a proxy that mangled a range, a part
   * written at the wrong offset. A twenty-gigabyte model with one bad byte looks entirely normal
   * until llama.cpp refuses to load it, days later, with an error about the file rather than
   * about the download.
   *
   * Reads at the speed of the disk, so a minute or so for a large model — worth it once, against
   * downloading it twice.
   */
  private async verify(item: DownloadItem, file: string, signal: AbortSignal): Promise<void> {
    if (!item.sha256) return

    this.setStatus(item.id, 'verifying')
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(file, { highWaterMark: WRITE_CHUNK })

    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        stream.destroy(new Error('cancelled'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      stream.on('data', (chunk) => hash.update(chunk))
      stream.on('error', (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      })
      stream.on('end', () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      })
    })

    const actual = hash.digest('hex')
    if (actual === item.sha256) return

    /*
     * A mismatch is not resumable.
     *
     * Resuming appends to what is there, and what is there is wrong somewhere unknown — so the
     * next attempt would download the remainder, hash the same corrupt bytes and fail again,
     * forever. The partial goes, and the next attempt starts clean.
     */
    await fsp.rm(file, { force: true }).catch(() => undefined)
    throw new Error(
      `Checksum mismatch — the file downloaded completely but its contents are wrong ` +
        `(expected ${item.sha256.slice(0, 12)}…, got ${actual.slice(0, 12)}…). ` +
        `The corrupt file was discarded; downloading again will start fresh.`
    )
  }

  private async finalise(item: DownloadItem, partial: string, partsFile: string | undefined, signal: AbortSignal): Promise<void> {
    await renameWithRetry(partial, item.dest, { signal })
    // The resume record only describes a transfer in progress; a finished file must not leave
    // one behind for a later download of the same name to pick up.
    if (partsFile) {
      await fsp.rm(partsFile, { force: true }).catch(() => undefined)
      await fsp.rm(`${partial}${PREALLOC_SUFFIX}`, { force: true }).catch(() => undefined)
    }
    // The controller is released by download() once this returns, which also starts the next one.
    this.setStatus(item.id, 'done')
    this.emit('completed', item)
  }

  /** On launch, mark anything that was mid-flight or waiting as paused so it can be resumed deliberately. */
  recoverOnStart(): void {
    // A download interrupted while verifying has all its bytes; resuming goes straight back to
    // the hash rather than fetching anything again. A queued row is paused too: nothing pumps the
    // queue at startup, so it would otherwise sit as Queued with nothing running and only Pause
    // and Cancel on offer.
    run("UPDATE downloads SET status = 'paused' WHERE status IN ('queued', 'downloading', 'verifying')")
  }

  /**
   * Delete orphaned partial files with no matching queue entry.
   *
   * Partials live in a `.partial` folder beside each file's destination, which is one folder per
   * repo under the models directory — not in a single `.partial` at its top. Sweeping only the
   * top-level one reclaimed nothing, ever. Every `.partial` folder the queue has used, and each
   * repo folder's, is swept. A download that failed keeps its partial (Resume continues from it),
   * and one that is hashing still owns its file, so neither counts as an orphan.
   */
  async cleanPartials(modelsDir: string): Promise<{ removed: number; bytes: number }> {
    const rows = all<Row>('SELECT * FROM downloads')
    const keep = new Set<string>()
    for (const r of rows) {
      if (!['queued', 'paused', 'downloading', 'verifying', 'failed'].includes(r.status)) continue
      const partial = path.resolve(this.partialPath(r.dest))
      for (const suffix of ['', '.parts', '.parts.tmp', PREALLOC_SUFFIX]) keep.add(partial + suffix)
    }

    const dirs = new Set<string>([path.resolve(modelsDir, '.partial')])
    for (const r of rows) dirs.add(path.resolve(path.dirname(this.partialPath(r.dest))))
    const folders = await fsp.readdir(modelsDir, { withFileTypes: true }).catch(() => [])
    for (const entry of folders) {
      if (entry.isDirectory() && entry.name !== '.partial') dirs.add(path.resolve(modelsDir, entry.name, '.partial'))
    }

    let removed = 0
    let bytes = 0
    for (const dir of dirs) {
      const names = await fsp.readdir(dir).catch(() => [] as string[])
      for (const name of names) {
        // Only what this queue writes: a stray file in there is not ours to delete.
        if (!/\.part(\.parts(\.tmp)?|\.prealloc)?$/.test(name)) continue
        const full = path.join(dir, name)
        if (keep.has(full)) continue
        try {
          bytes += (await fsp.stat(full)).size
          await fsp.rm(full, { force: true })
          removed++
        } catch {
          /* best effort: in use, or already gone */
        }
      }
    }
    return { removed, bytes }
  }
}

export const downloadQueue = new DownloadQueue()
