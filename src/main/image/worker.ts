/**
 * The image worker thread: holds the editing sessions so that no operation blocks the app.
 *
 * Requests come in as `{id, cmd, ...}` and are answered with `{id, ok, result}` or
 * `{id, ok: false, error, code}`. The worker knows nothing of conversations or the database; the
 * service on the main side keeps each session's steps and reopens one here when it has been evicted
 * or the app has restarted (code "not-open").
 */

import { parentPort } from 'node:worker_threads'
import fsp from 'node:fs/promises'
import { Session, type Step } from './engine'
import { decode, encode, encodeAnimation, type ExportOpts } from './io'
import { render, type PreviewOpts } from './preview'
import { allOps, find, help, listing, names } from './catalogue'
import { summary } from './measure'
import { OpError } from './args'
import { applyToFile } from './recipe-file'

/** Most sessions held at once; the least recently used is dropped past this. */
const MAX_SESSIONS = 4

const sessions = new Map<string, Session>()

interface Req {
  id: number
  cmd: string
  sid?: string
  [k: string]: unknown
}

const io = (ffmpeg: string): ConstructorParameters<typeof Session>[3] => ({
  load: async (p) => (await decode(ffmpeg, p)).img,
  readText: (p) => fsp.readFile(p, 'utf8')
})

function need(sid: unknown): Session {
  const s = typeof sid === 'string' ? sessions.get(sid) : undefined
  if (!s) throw Object.assign(new Error('session is not open'), { code: 'not-open' })
  // Most recently used last.
  sessions.delete(sid as string)
  sessions.set(sid as string, s)
  return s
}

function previewOf(s: Session, o: PreviewOpts | undefined, before: ReturnType<Session['snapshotImage']>): ReturnType<typeof render> | null {
  if (!o || o.none) return null
  // A measurement may have asked to show a map or overlay instead of the plain result.
  if (s.shown) return render(s.shown.img, { ...o, compare: null }, null)
  const compare = o.compare === 'original' ? s.original : before
  return render(s.current, o, compare)
}

async function handle(r: Req): Promise<{ result: unknown; transfer?: ArrayBuffer[] }> {
  switch (r.cmd) {
    case 'open': {
      const ffmpeg = String(r.ffmpeg)
      const { img, source } = await decode(ffmpeg, String(r.path))
      const s = new Session(String(r.name ?? 'image'), source, img, io(ffmpeg))
      const steps = (r.steps as Step[] | undefined) ?? []
      if (steps.length) await s.replay(steps)
      sessions.set(String(r.sid), s)
      while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string)
      return { result: { w: s.current.w, h: s.current.h, source, steps: s.steps, summary: summary(s.current) } }
    }
    case 'run': {
      const s = need(r.sid)
      const before = s.snapshotImage()
      const res = await s.apply((r.steps as unknown[]) ?? [])
      const changed = res.applied > 0
      const pv = previewOf(s, r.preview as PreviewOpts | undefined, changed ? s.snapshotImage() : before)
      return {
        result: { ...res, steps: s.steps, w: s.current.w, h: s.current.h, summary: summary(s.current), preview: pv },
        transfer: pv ? [pv.bgra.buffer as ArrayBuffer] : undefined
      }
    }
    case 'undo': {
      const s = need(r.sid)
      const before = s.current
      const message = await s.undo(r.n === 'all' ? 'all' : Number(r.n ?? 1))
      const pv = previewOf(s, r.preview as PreviewOpts | undefined, before)
      return {
        result: { message, steps: s.steps, w: s.current.w, h: s.current.h, summary: summary(s.current), preview: pv },
        transfer: pv ? [pv.bgra.buffer as ArrayBuffer] : undefined
      }
    }
    case 'view': {
      const s = need(r.sid)
      const pv = previewOf(s, (r.preview as PreviewOpts | undefined) ?? {}, s.snapshotImage())
      return { result: { w: s.current.w, h: s.current.h, steps: s.steps, preview: pv }, transfer: pv ? [pv.bgra.buffer as ArrayBuffer] : undefined }
    }
    case 'export': {
      const s = need(r.sid)
      const opts = r.options as ExportOpts
      const frames = s.frames
      if (frames && frames.imgs.length > 1 && r.animated !== false) {
        const out = await encodeAnimation(String(r.ffmpeg), frames.imgs, frames.delays, String(r.path), opts)
        return { result: { ...out, w: s.current.w, h: s.current.h } }
      }
      const out = await encode(String(r.ffmpeg), s.current, String(r.path), opts)
      return { result: { ...out, w: s.current.w, h: s.current.h } }
    }
    case 'commit': {
      const s = need(r.sid)
      s.commit({ ...s.source, ...(r.source as object) })
      return { result: { w: s.current.w, h: s.current.h } }
    }
    case 'recipe-file': {
      // One file through saved steps, with no session kept: a folder or a video is many of these.
      const out = await applyToFile(String(r.ffmpeg), (r.steps as Step[]) ?? [], String(r.input), String(r.output), r.options as ExportOpts)
      return { result: out }
    }
    case 'close':
      sessions.delete(String(r.sid))
      return { result: true }
    case 'help':
      return { result: r.op ? help(String(r.op)) : listing() }
    case 'names':
      return { result: { names: names(), count: allOps().length } }
    case 'has-op':
      return { result: !!find(String(r.op)) }
    case 'info':
      return { result: { sessions: [...sessions.keys()], bytes: [...sessions.values()].reduce((n, s) => n + s.bytes, 0) } }
    default:
      throw new OpError(`unknown request ${r.cmd}`)
  }
}

parentPort?.on('message', (r: Req) => {
  handle(r).then(
    ({ result, transfer }) => parentPort!.postMessage({ id: r.id, ok: true, result }, transfer ?? []),
    (e: unknown) =>
      parentPort!.postMessage({
        id: r.id,
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        code: (e as { code?: string })?.code
      })
  )
})
