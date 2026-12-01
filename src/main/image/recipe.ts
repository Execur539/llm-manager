/**
 * Recipes applied beyond one open image: a whole folder, or a video frame by frame.
 *
 * The editing itself happens in the worker (recipe-file.ts); this side only decides which files,
 * what they are called, and how a video is taken apart and put back together. It takes the
 * per-image step as a callback so the same code runs in the app (through the worker) and in the
 * plain-Node checks (directly), and so a caller can stop it between images. No Electron imports.
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { exec } from './io'

export const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'tif', 'tiff', 'webp', 'avif', 'heic', 'heif', 'bmp', 'gif'])
export const VIDEO_EXTS = new Set(['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v'])

/** A video is taken apart into pictures on disk, so a long one is refused rather than filling it. */
export const MAX_VIDEO_FRAMES = 1500
/** Most images one folder run will take; a bigger folder is done in parts. */
export const MAX_FOLDER_IMAGES = 500

const extOf = (p: string): string => path.extname(p).slice(1).toLowerCase()

export function kindOfPath(p: string): 'folder' | 'image' | 'video' | 'other' | 'missing' {
  let st: fs.Stats
  try {
    st = fs.statSync(p)
  } catch {
    return 'missing'
  }
  if (st.isDirectory()) return 'folder'
  if (VIDEO_EXTS.has(extOf(p))) return 'video'
  return IMAGE_EXTS.has(extOf(p)) ? 'image' : 'other'
}

/** The image files directly inside a folder, in name order. Folders inside it are left alone. */
export function listImages(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && IMAGE_EXTS.has(extOf(e.name)))
    .map((e) => path.join(dir, e.name))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true }))
}

/** `a.jpg` written as png is `a.png`; two inputs that would land on one name get -2, -3. */
export function outputName(input: string, ext: string, taken: Set<string>): string {
  const stem = path.basename(input, path.extname(input))
  let name = `${stem}.${ext}`
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${stem}-${n}.${ext}`
  taken.add(name.toLowerCase())
  return name
}

/** The per-image step: edit `input` and write `output`. Throws with the reason when it cannot. */
export type ApplyOne = (input: string, output: string) => Promise<{ w: number; h: number }>

export interface BatchResult {
  written: string[]
  failed: { file: string; error: string }[]
  /** Set when the run was stopped before the end, so the rest was not tried. */
  stopped?: boolean
}

/** Every image through the recipe; an image that fails is reported and the rest carry on. */
export async function runFolder(files: string[], outDir: string, ext: string, applyOne: ApplyOne, signal?: AbortSignal): Promise<BatchResult> {
  await fsp.mkdir(outDir, { recursive: true })
  const taken = new Set<string>()
  const res: BatchResult = { written: [], failed: [] }
  for (const f of files) {
    if (signal?.aborted) {
      res.stopped = true
      break
    }
    const out = path.join(outDir, outputName(f, ext, taken))
    try {
      await applyOne(f, out)
      res.written.push(out)
    } catch (err) {
      res.failed.push({ file: f, error: err instanceof Error ? err.message : String(err) })
    }
  }
  return res
}

// ------------------------------------------------------------------ video

const ffprobeOf = (ffmpeg: string): string => ffmpeg.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1')

function rate(v: unknown): number {
  const m = /^(\d+(?:\.\d+)?)(?:\/(\d+(?:\.\d+)?))?$/.exec(String(v ?? ''))
  if (!m) return 0
  const r = Number(m[1]) / (m[2] ? Number(m[2]) : 1)
  return Number.isFinite(r) ? r : 0
}

export async function probeVideo(ffmpeg: string, file: string): Promise<{ fps: number; seconds: number }> {
  const { out } = await exec(ffprobeOf(ffmpeg), [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=r_frame_rate,avg_frame_rate,duration:format=duration',
    '-of', 'json', file
  ])
  const j = JSON.parse(out.toString('utf8')) as { streams?: Record<string, unknown>[]; format?: { duration?: string } }
  const s = j.streams?.[0]
  if (!s) throw new Error(`${path.basename(file)} has no video in it`)
  const fps = rate(s.avg_frame_rate) || rate(s.r_frame_rate) || 25
  const seconds = Number(s.duration ?? j.format?.duration ?? 0) || 0
  return { fps, seconds }
}

/**
 * A video through the recipe, frame by frame, with its sound kept. The frames are held as
 * near-lossless JPEGs in a scratch folder (a lossless frame is several megabytes, and the video's
 * own encoding is lossy anyway) and the folder is removed afterwards, whatever happens.
 */
export async function runVideo(
  ffmpeg: string,
  input: string,
  output: string,
  applyOne: ApplyOne,
  signal?: AbortSignal
): Promise<{ frames: number; fps: number; stopped?: boolean }> {
  const outExt = extOf(output)
  if (!['mp4', 'mov', 'mkv'].includes(outExt)) throw new Error('a video is written as .mp4, .mov or .mkv')
  const { fps, seconds } = await probeVideo(ffmpeg, input)
  if (seconds && Math.ceil(seconds * fps) > MAX_VIDEO_FRAMES) {
    throw new Error(`that video is about ${Math.ceil(seconds * fps)} frames long; up to ${MAX_VIDEO_FRAMES} (around ${Math.floor(MAX_VIDEO_FRAMES / fps)} seconds) can be done at once. Cut it shorter first.`)
  }
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'llmm-recipe-'))
  try {
    const src = path.join(dir, 'in')
    const dst = path.join(dir, 'out')
    await fsp.mkdir(src)
    await fsp.mkdir(dst)
    // One more than the limit, so a video of unknown length that is too long can be told apart.
    await exec(ffmpeg, ['-y', '-v', 'error', '-i', input, '-an', '-r', String(fps), '-frames:v', String(MAX_VIDEO_FRAMES + 1), '-q:v', '1', path.join(src, '%06d.jpg')], undefined, 900_000)
    const names = (await fsp.readdir(src)).sort()
    if (!names.length) throw new Error('no frames could be read from that video')
    if (names.length > MAX_VIDEO_FRAMES) throw new Error(`that video is longer than ${MAX_VIDEO_FRAMES} frames; cut it shorter first.`)
    let done = 0
    for (const n of names) {
      if (signal?.aborted) return { frames: done, fps, stopped: true }
      await applyOne(path.join(src, n), path.join(dst, n))
      await fsp.rm(path.join(src, n), { force: true })
      done++
    }
    await fsp.mkdir(path.dirname(output), { recursive: true })
    // A recipe that crops can leave an odd size, which H.264 cannot hold; the audio is copied as it was.
    await exec(
      ffmpeg,
      [
        '-y', '-v', 'error', '-framerate', String(fps), '-i', path.join(dst, '%06d.jpg'), '-i', input,
        '-map', '0:v:0', '-map', '1:a?', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2',
        '-c:v', 'libx264', '-crf', '14', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-shortest', output
      ],
      undefined,
      900_000
    )
    return { frames: done, fps }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}
