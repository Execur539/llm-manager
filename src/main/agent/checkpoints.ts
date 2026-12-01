/**
 * Turn checkpoints.
 *
 * Before a write-class tool runs, every file it is about to touch is snapshotted. That makes
 * "rewind to before this message" possible without requiring the workspace to be a git repo —
 * and since scope is machine-wide, most of what the agent touches will not be one.
 *
 * Deleted-file handling matters: a checkpoint records that a file did NOT exist so a rewind
 * can remove one the agent created.
 *
 * What cannot be restored is recorded as such rather than left out. A rewind only ever deletes
 * something it knows did not exist when the snapshot was taken; anything it could not snapshot
 * (too large, unreadable, a folder too big to copy) is left exactly as it is and is reported.
 */

import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { CHECKPOINTS_DIR } from '../storage/paths'
import { errorMessage } from '../../shared/format'

/** A file larger than this is recorded, not copied. */
const MAX_FILE_BYTES = 256 * 1024 * 1024
/** A folder is copied whole only when it is no bigger than this, in bytes and in entries. */
const MAX_DIR_BYTES = 64 * 1024 * 1024
const MAX_DIR_ENTRIES = 5000

type EntryKind = 'file' | 'dir' | 'absent' | 'unrestorable'

interface CheckpointEntry {
  originalPath: string
  /** null when nothing was copied: the path did not exist, or it could not be copied */
  storedAs: string | null
  bytes: number
  /**
   * What the path was when the snapshot was taken. Absent in manifests written before this
   * field existed, where it is worked out from `storedAs` and `bytes` (see kindOf).
   */
  kind?: EntryKind
  /** why an `unrestorable` entry could not be snapshotted */
  reason?: string
}

interface Checkpoint {
  id: string
  sessionId: string
  createdAt: number
  entries: CheckpointEntry[]
}

export interface RewindResult {
  restored: number
  removed: number
  /** paths the rewind left alone because they were never snapshotted */
  skipped: string[]
  /** entries that should have been restored or removed and were not */
  failed: { path: string; error: string }[]
}

export function kindOf(e: CheckpointEntry): EntryKind {
  if (e.kind) return e.kind
  if (e.storedAs) return 'file'
  return e.bytes === -1 ? 'absent' : 'unrestorable'
}

function manifestPath(sessionId: string): string {
  return path.join(CHECKPOINTS_DIR, `${sessionId}.json`)
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code
}

function messageOf(err: unknown): string {
  return errorMessage(err)
}

/**
 * The session's checkpoints.
 *
 * A manifest that does not exist is an empty history. One that exists but cannot be parsed is
 * set aside under another name and treated as empty, so the next checkpoint does not overwrite
 * the evidence. Anything else (a locked file, a permissions error) throws: returning an empty
 * list there would have the following write replace a perfectly good manifest with a single
 * new checkpoint.
 */
async function readManifest(sessionId: string): Promise<Checkpoint[]> {
  const file = manifestPath(sessionId)
  let raw: string
  try {
    raw = await fsp.readFile(file, 'utf8')
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return []
    throw err
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) throw new Error('not a list of checkpoints')
    return parsed as Checkpoint[]
  } catch {
    await fsp.rename(file, `${file}.corrupt-${Date.now()}`).catch(() => undefined)
    return []
  }
}

/** Written beside the manifest and renamed over it, so a crash leaves the old one or the new one. */
async function writeManifest(sessionId: string, checkpoints: Checkpoint[]): Promise<void> {
  await fsp.mkdir(CHECKPOINTS_DIR, { recursive: true })
  const file = manifestPath(sessionId)
  const temp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
  try {
    await fsp.writeFile(temp, JSON.stringify(checkpoints, null, 2))
    await fsp.rename(temp, file)
  } catch (err) {
    await fsp.rm(temp, { force: true }).catch(() => undefined)
    throw err
  }
}

/** Size and entry count of a folder, or null once it passes either limit. Links are not followed. */
async function measureDir(dir: string): Promise<{ bytes: number; entries: number } | null> {
  let bytes = 0
  let entries = 0
  const walk = async (d: string): Promise<boolean> => {
    for (const ent of await fsp.readdir(d, { withFileTypes: true })) {
      if (++entries > MAX_DIR_ENTRIES) return false
      const full = path.join(d, ent.name)
      if (ent.isDirectory()) {
        if (!(await walk(full))) return false
      } else if (ent.isFile()) {
        bytes += (await fsp.stat(full)).size
        if (bytes > MAX_DIR_BYTES) return false
      }
    }
    return true
  }
  return (await walk(dir)) ? { bytes, entries } : null
}

async function snapshotOne(abs: string, dir: string, maxFileBytes = MAX_FILE_BYTES): Promise<CheckpointEntry> {
  let st
  try {
    st = await fsp.stat(abs)
  } catch (err) {
    // Only "there is nothing there" means the path did not exist. A file that could not even be
    // looked at is not one the rewind may delete.
    if (errorCode(err) === 'ENOENT' || errorCode(err) === 'ENOTDIR') return { originalPath: abs, storedAs: null, bytes: -1, kind: 'absent' }
    return { originalPath: abs, storedAs: null, bytes: 0, kind: 'unrestorable', reason: `could not be read (${messageOf(err)})` }
  }

  try {
    if (st.isFile()) {
      if (st.size > maxFileBytes) {
        return { originalPath: abs, storedAs: null, bytes: st.size, kind: 'unrestorable', reason: 'too large to snapshot' }
      }
      const stored = path.join(dir, `${crypto.randomBytes(4).toString('hex')}-${path.basename(abs)}`)
      await fsp.copyFile(abs, stored)
      return { originalPath: abs, storedAs: stored, bytes: st.size, kind: 'file' }
    }
    if (st.isDirectory()) {
      const size = await measureDir(abs)
      if (!size) return { originalPath: abs, storedAs: null, bytes: 0, kind: 'unrestorable', reason: 'a folder too large to snapshot' }
      const stored = path.join(dir, `${crypto.randomBytes(4).toString('hex')}-${path.basename(abs) || 'folder'}`)
      await fsp.cp(abs, stored, { recursive: true })
      return { originalPath: abs, storedAs: stored, bytes: size.bytes, kind: 'dir' }
    }
    return { originalPath: abs, storedAs: null, bytes: 0, kind: 'unrestorable', reason: 'not a file or folder' }
  } catch (err) {
    // The path vanished between looking at it and copying it.
    if (errorCode(err) === 'ENOENT') return { originalPath: abs, storedAs: null, bytes: -1, kind: 'absent' }
    return { originalPath: abs, storedAs: null, bytes: st.size, kind: 'unrestorable', reason: `could not be copied (${messageOf(err)})` }
  }
}

/**
 * A database is copied for a checkpoint only up to this size. Every statement run against one is its
 * own checkpoint, kept until the conversation is deleted, so a database near MAX_FILE_BYTES would fill
 * the disk after a few dozen inserts. A larger one is recorded as unrestorable instead.
 */
export const MAX_DATABASE_BYTES = 32 * 1024 * 1024

/**
 * Snapshot the given paths. Returns the checkpoint id. `databasePaths` are copied only up to
 * `MAX_DATABASE_BYTES` (a bigger one is recorded, not copied); every other path up to MAX_FILE_BYTES.
 */
export async function checkpointFiles(sessionId: string, paths: string[], databasePaths: ReadonlySet<string> = new Set()): Promise<string | null> {
  if (!paths.length) return null

  // Read first: if the history cannot be read, nothing is copied and the caller is told.
  const checkpoints = await readManifest(sessionId)

  const id = crypto.randomBytes(6).toString('hex')
  const dir = path.join(CHECKPOINTS_DIR, sessionId, id)
  await fsp.mkdir(dir, { recursive: true })

  const entries: CheckpointEntry[] = []
  for (const p of paths) {
    const abs = path.resolve(p)
    entries.push(await snapshotOne(abs, dir, databasePaths.has(abs) ? MAX_DATABASE_BYTES : MAX_FILE_BYTES))
  }

  checkpoints.push({ id, sessionId, createdAt: Date.now(), entries })
  await writeManifest(sessionId, checkpoints)
  return id
}

/** A file bigger than this is not compared byte for byte, so its checkpoint is kept. */
const MAX_COMPARE_BYTES = 16 * 1024 * 1024

/**
 * Drop a checkpoint whose call failed, when the call left everything it snapshotted as it was.
 *
 * Every write-tier call is snapshotted before it runs, and a call that then failed (a refused edit, a
 * path that was not there) kept its copy for as long as the conversation lived. Nothing is dropped
 * unless it is certain that nothing changed: a file must still be byte for byte what was saved, a path
 * recorded as absent must still be absent, and a folder, a file too large to compare or anything
 * unreadable keeps the checkpoint, since a failure part-way through may have changed it.
 * Returns whether the checkpoint was removed.
 */
export async function discardCheckpointIfUnchanged(sessionId: string, checkpointId: string): Promise<boolean> {
  const checkpoints = await readManifest(sessionId)
  const checkpoint = checkpoints.find((c) => c.id === checkpointId)
  if (!checkpoint) return false

  for (const entry of checkpoint.entries) {
    switch (kindOf(entry)) {
      case 'absent': {
        const there = await fsp.lstat(entry.originalPath).then(() => true).catch(() => false)
        if (there) return false
        break
      }
      case 'file': {
        if (!entry.storedAs || entry.bytes > MAX_COMPARE_BYTES) return false
        try {
          const [before, now] = await Promise.all([fsp.readFile(entry.storedAs), fsp.readFile(entry.originalPath)])
          if (!before.equals(now)) return false
        } catch {
          return false
        }
        break
      }
      case 'unrestorable':
        // Nothing was saved of it, so keeping the checkpoint would not bring it back either.
        break
      default:
        return false
    }
  }

  await writeManifest(sessionId, checkpoints.filter((c) => c.id !== checkpointId))
  await fsp.rm(path.join(CHECKPOINTS_DIR, sessionId, checkpointId), { recursive: true, force: true }).catch(() => undefined)
  return true
}

/** Restore everything captured at or after the given checkpoint, newest first. */
export async function rewindTo(sessionId: string, checkpointId: string): Promise<RewindResult> {
  const checkpoints = await readManifest(sessionId)
  const index = checkpoints.findIndex((c) => c.id === checkpointId)
  if (index < 0) throw new Error(`No checkpoint ${checkpointId}`)

  const result: RewindResult = { restored: 0, removed: 0, skipped: [], failed: [] }
  /** checkpoints with an entry that failed: their snapshots are kept so the copy can be recovered by hand */
  const keep = new Set<string>()

  for (let i = checkpoints.length - 1; i >= index; i--) {
    for (const entry of checkpoints[i].entries) {
      // One entry that cannot be put back must not stop the rest.
      try {
        switch (kindOf(entry)) {
          case 'file': {
            if (!entry.storedAs) throw new Error('the snapshot is missing')
            await fsp.mkdir(path.dirname(entry.originalPath), { recursive: true })
            await fsp.copyFile(entry.storedAs, entry.originalPath)
            result.restored++
            break
          }
          case 'dir': {
            if (!entry.storedAs) throw new Error('the snapshot is missing')
            await fsp.mkdir(path.dirname(entry.originalPath), { recursive: true })
            await fsp.cp(entry.storedAs, entry.originalPath, { recursive: true, force: true })
            result.restored++
            break
          }
          case 'absent': {
            // Did not exist before: remove whatever the agent created. A folder is only removed
            // while it is empty; one with anything in it is reported, not deleted.
            const st = await fsp.lstat(entry.originalPath).catch((err: unknown) => {
              if (errorCode(err) === 'ENOENT' || errorCode(err) === 'ENOTDIR') return null
              throw err
            })
            if (!st) break
            if (st.isDirectory()) {
              try {
                await fsp.rmdir(entry.originalPath)
                result.removed++
              } catch {
                result.skipped.push(entry.originalPath)
              }
            } else {
              await fsp.rm(entry.originalPath, { force: true })
              result.removed++
            }
            break
          }
          default:
            result.skipped.push(entry.originalPath)
        }
      } catch (err) {
        result.failed.push({ path: entry.originalPath, error: messageOf(err) })
        keep.add(checkpoints[i].id)
      }
    }
  }

  /*
   * The snapshots go with the manifest entries.
   *
   * Only the manifest was trimmed, so the copies stayed on disk with nothing left pointing at
   * them — a session that edited a few large files repeatedly left a full copy of each behind on
   * every rewind, and nothing ever collected them. The manifest goes first, so a crash between
   * the two leaves stray copies rather than a manifest pointing at copies that are gone. A
   * checkpoint with an entry that failed keeps its copies, since they are all that is left of it.
   */
  await writeManifest(sessionId, checkpoints.slice(0, index))
  for (const c of checkpoints.slice(index)) {
    if (keep.has(c.id)) continue
    await fsp.rm(path.join(CHECKPOINTS_DIR, sessionId, c.id), { recursive: true, force: true }).catch(() => undefined)
  }

  return result
}

/**
 * Forget a session's checkpoints entirely, manifest and snapshots alike.
 *
 * Called when the conversation they belong to is deleted: everything else that conversation owns
 * cascades out of the database, while these live on disk and were simply never collected.
 */
export async function discardCheckpoints(sessionId: string): Promise<void> {
  await Promise.allSettled([
    fsp.rm(path.join(CHECKPOINTS_DIR, sessionId), { recursive: true, force: true }),
    fsp.rm(manifestPath(sessionId), { force: true })
  ])
}

export async function listCheckpoints(
  sessionId: string
): Promise<{ id: string; createdAt: number; files: string[]; unrestorable: string[] }[]> {
  const checkpoints = await readManifest(sessionId)
  return checkpoints.map((c) => ({
    id: c.id,
    createdAt: c.createdAt,
    files: c.entries.map((e) => e.originalPath),
    // Paths a rewind will leave as they are, because no snapshot of them could be taken.
    unrestorable: c.entries.filter((e) => kindOf(e) === 'unrestorable').map((e) => e.originalPath)
  }))
}
