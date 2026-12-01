/**
 * The main-process side of the image toolkit: talks to the worker, remembers each session's steps
 * in the database so a session survives a restart (or the worker dropping it to save memory), and
 * turns a preview into a JPEG the model and the owner can be shown.
 *
 * Steps are stored encrypted when the conversation is protected. The image itself is never stored:
 * a session is the original file plus the steps, replayed on demand.
 */

import fs from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { nativeImage } from 'electron'
import { all, get, run } from '../storage/db'
import { chatBox } from '../protect/keys'
import { runtimeBinary } from '../runtime/binaries'
import { log } from '../log'
import type { Step, Source } from './engine'
import type { ExportOpts } from './io'
import type { Preview, PreviewOpts } from './preview'

let worker: Worker | null = null
let seq = 0
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error & { code?: string }) => void }>()

function start(): Worker {
  if (worker) return worker
  // A packaged app keeps the worker outside the archive (see asarUnpack in package.json), where a
  // thread can load it with its shared chunk as plain files.
  const inArchive = path.join(__dirname, 'imageWorker.js')
  const unpacked = inArchive.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
  const w = new Worker(unpacked !== inArchive && fs.existsSync(unpacked) ? unpacked : inArchive)
  w.on('message', (m: { id: number; ok: boolean; result?: unknown; error?: string; code?: string }) => {
    const p = pending.get(m.id)
    if (!p) return
    pending.delete(m.id)
    if (m.ok) p.resolve(m.result)
    else p.reject(Object.assign(new Error(m.error ?? 'image worker error'), { code: m.code }))
  })
  const fail = (err: Error): void => {
    log('warn', 'image', 'worker stopped', err)
    for (const p of pending.values()) p.reject(Object.assign(new Error('the image worker stopped; try again'), { code: 'not-open' }))
    pending.clear()
    worker = null
  }
  w.on('error', fail)
  w.on('exit', (code) => {
    if (worker === w) fail(new Error(`exit ${code}`))
  })
  worker = w
  return w
}

function call<T>(cmd: string, payload: Record<string, unknown> = {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve, reject })
    start().postMessage({ id, cmd, ...payload })
  })
}

/** Drop the worker, and with it every open session's memory. Sessions reopen from their steps. */
export function shutdownImages(): void {
  void worker?.terminate()
  worker = null
}

// ------------------------------------------------------------------ stored sessions

interface Row {
  id: string
  chat_id: string
  name: string
  path: string
  source: string | null
  steps: string
}

const rowId = (chatId: string, name: string): string => `${chatId}:${name}`

function chatExists(chatId: string): boolean {
  return !!get('SELECT 1 AS x FROM chats WHERE id = ?', chatId)
}

function loadSteps(row: Row): Step[] {
  try {
    const v = JSON.parse(chatBox(row.chat_id).open(row.steps))
    return Array.isArray(v) ? (v as Step[]) : []
  } catch {
    return []
  }
}

function save(chatId: string, name: string, file: string, source: Source | null, steps: Step[]): void {
  // A sub-agent's id is not a conversation; its sessions live only as long as the app does.
  if (!chatExists(chatId)) return
  const now = Date.now()
  const sealed = chatBox(chatId).seal(JSON.stringify(steps))
  run(
    `INSERT INTO image_sessions (id, chat_id, name, path, source, steps, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET path = excluded.path, source = excluded.source, steps = excluded.steps, updated_at = excluded.updated_at`,
    rowId(chatId, name),
    chatId,
    name,
    file,
    source ? JSON.stringify(source) : null,
    sealed,
    now,
    now
  )
}

export function sessionsOf(chatId: string): { name: string; path: string; steps: number }[] {
  return all<Row>('SELECT * FROM image_sessions WHERE chat_id = ? ORDER BY updated_at DESC', chatId).map((r) => ({
    name: r.name,
    path: r.path,
    steps: loadSteps(r).length
  }))
}

/** The session a call means: the one named, else the last one used, else the only one there is. */
const lastUsed = new Map<string, string>()

export function resolveName(chatId: string, wanted: unknown): string | null {
  const known = sessionsOf(chatId).map((s) => s.name)
  if (typeof wanted === 'string' && wanted.trim()) {
    const w = wanted.trim()
    return known.find((k) => k === w) ?? known.find((k) => k.toLowerCase() === w.toLowerCase()) ?? null
  }
  const last = lastUsed.get(chatId)
  if (last && known.includes(last)) return last
  return known.length === 1 ? known[0] : null
}

/** A conversation was deleted: free its open images. The stored rows go with it (they cascade). */
export function forgetChat(chatId: string): void {
  lastUsed.delete(chatId)
  for (const s of all<{ name: string }>('SELECT name FROM image_sessions WHERE chat_id = ?', chatId)) {
    void call('close', { sid: rowId(chatId, s.name) }).catch(() => undefined)
  }
}

// ------------------------------------------------------------------ calls

const sid = (chatId: string, name: string): string => rowId(chatId, name)
const ffmpeg = (): string => runtimeBinary('ffmpeg')

export interface Shown {
  w: number
  h: number
  steps: Step[]
  summary?: string
  preview: Preview | null
}

/** Make sure a stored session is open in the worker, replaying its steps if it is not. */
async function reopen(chatId: string, name: string): Promise<void> {
  const row = get<Row>('SELECT * FROM image_sessions WHERE id = ?', rowId(chatId, name))
  if (!row) throw new Error(`no image session named "${name}"`)
  await call('open', { sid: sid(chatId, name), name, path: row.path, ffmpeg: ffmpeg(), steps: loadSteps(row) })
}

/** A request on an open session; if the worker has lost it, reopened from the stored steps first. */
async function withSession<T>(chatId: string, name: string, cmd: string, payload: Record<string, unknown>): Promise<T> {
  try {
    return await call<T>(cmd, { sid: sid(chatId, name), ...payload })
  } catch (err) {
    if ((err as { code?: string }).code !== 'not-open') throw err
    await reopen(chatId, name)
    return call<T>(cmd, { sid: sid(chatId, name), ...payload })
  }
}

export async function openImage(
  chatId: string,
  name: string,
  file: string
): Promise<{ w: number; h: number; source: Source; summary: string }> {
  const r = await call<{ w: number; h: number; source: Source; summary: string }>('open', {
    sid: sid(chatId, name),
    name,
    path: file,
    ffmpeg: ffmpeg()
  })
  save(chatId, name, file, r.source, [])
  lastUsed.set(chatId, name)
  return r
}

export async function runSteps(chatId: string, name: string, steps: unknown[], preview: PreviewOpts | undefined) {
  const r = await withSession<Shown & { lines: string[]; applied: number; failed?: string }>(chatId, name, 'run', { steps, preview })
  const row = get<Row>('SELECT * FROM image_sessions WHERE id = ?', rowId(chatId, name))
  save(chatId, name, row?.path ?? '', row?.source ? (JSON.parse(row.source) as Source) : null, r.steps)
  lastUsed.set(chatId, name)
  return r
}

export async function undoSteps(chatId: string, name: string, n: number | 'all', preview: PreviewOpts | undefined) {
  const r = await withSession<Shown & { message: string }>(chatId, name, 'undo', { n, preview })
  const row = get<Row>('SELECT * FROM image_sessions WHERE id = ?', rowId(chatId, name))
  if (row) save(chatId, name, row.path, row.source ? (JSON.parse(row.source) as Source) : null, r.steps)
  lastUsed.set(chatId, name)
  return r
}

export function viewImage(chatId: string, name: string, preview: PreviewOpts) {
  lastUsed.set(chatId, name)
  return withSession<Shown>(chatId, name, 'view', { preview })
}

export function sourceOf(chatId: string, name: string): { path: string; format: string } | null {
  const row = get<Row>('SELECT * FROM image_sessions WHERE id = ?', rowId(chatId, name))
  if (!row) return null
  const src = row.source ? (JSON.parse(row.source) as Source) : null
  return { path: row.path, format: src?.format ?? '' }
}

export async function exportImage(
  chatId: string,
  name: string,
  file: string,
  options: ExportOpts
): Promise<{ format: string; bits: number; alpha: boolean; w: number; h: number; frames?: number }> {
  const out = await withSession<{ format: string; bits: number; alpha: boolean; w: number; h: number; frames?: number }>(chatId, name, 'export', {
    path: file,
    options,
    ffmpeg: ffmpeg()
  })
  const row = get<Row>('SELECT * FROM image_sessions WHERE id = ?', rowId(chatId, name))
  // The file the session was opened from now holds the edited image, so the steps would be applied
  // twice if they were replayed over it: what was exported becomes the new starting point.
  if (row && path.resolve(row.path) === path.resolve(file)) {
    const source: Source = { path: file, format: out.format.toUpperCase(), bits: out.bits, alpha: out.alpha }
    await withSession(chatId, name, 'commit', { source })
    save(chatId, name, file, source, [])
  }
  return out
}

export async function closeImage(chatId: string, name: string): Promise<void> {
  await call('close', { sid: sid(chatId, name) }).catch(() => undefined)
  run('DELETE FROM image_sessions WHERE id = ?', rowId(chatId, name))
  if (lastUsed.get(chatId) === name) lastUsed.delete(chatId)
}

// ------------------------------------------------------------------ pictures

/** An 8-bit BGRA preview as a JPEG data URL, for the model to look at and the owner to see. */
export function toDataUrl(p: Preview): string {
  const img = nativeImage.createFromBitmap(Buffer.from(p.bgra.buffer, p.bgra.byteOffset, p.bgra.byteLength), { width: p.w, height: p.h })
  return `data:image/jpeg;base64,${img.toJPEG(88).toString('base64')}`
}
