/**
 * Reading and writing image files through ffmpeg.
 *
 * Decoding goes to raw 16-bit RGBA on a pipe, whatever the source (8-bit JPEG, 16-bit PNG or TIFF,
 * WebP, AVIF, HEIC where the bundled ffmpeg can read it), so nothing is lost on the way in. Encoding
 * takes 16-bit RGBA from a pipe, so nothing is lost on the way out either, beyond what the chosen
 * format itself keeps. No Electron imports: it runs in the worker thread and in a plain-Node check.
 */

import { spawn } from 'node:child_process'
import path from 'node:path'
import { type Img, make } from './pixels'
import type { Source } from './engine'

export class IoError extends Error {}

export function exec(exe: string, args: string[], input?: Uint8Array, timeoutMs = 120_000): Promise<{ out: Buffer; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true })
    const out: Buffer[] = []
    let err = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new IoError('ffmpeg took too long'))
    }, timeoutMs)
    child.stdout.on('data', (d: Buffer) => out.push(d))
    child.stderr.on('data', (d: Buffer) => {
      err = (err + d.toString()).slice(-4000)
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(new IoError(`could not run ffmpeg: ${e.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve({ out: Buffer.concat(out), err })
      else reject(new IoError(err.trim().split('\n').slice(-3).join(' ') || `ffmpeg exited with ${code}`))
    })
    if (input) {
      child.stdin.on('error', () => undefined)
      child.stdin.end(Buffer.from(input.buffer, input.byteOffset, input.byteLength))
    } else child.stdin.end()
  })
}

export interface Probe {
  w: number
  h: number
  bits: number
  alpha: boolean
  format: string
  pixFmt: string
}

const FORMAT_NAMES: Record<string, string> = {
  png_pipe: 'PNG',
  apng: 'PNG',
  jpeg_pipe: 'JPEG',
  image2: 'image',
  tiff_pipe: 'TIFF',
  webp_pipe: 'WebP',
  bmp_pipe: 'BMP',
  gif: 'GIF',
  avif: 'AVIF',
  mov: 'HEIC/AVIF'
}

/** Size, depth and format of an image file, from ffprobe. */
export async function probe(ffmpeg: string, file: string): Promise<Probe> {
  const ffprobe = ffmpeg.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1')
  const { out } = await exec(ffprobe, [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,pix_fmt,bits_per_raw_sample,codec_name:stream_side_data=rotation:format=format_name',
    '-of', 'json', file
  ])
  let j: { streams?: Record<string, unknown>[]; format?: { format_name?: string } }
  try {
    j = JSON.parse(out.toString('utf8'))
  } catch {
    throw new IoError(`${path.basename(file)} is not a readable image`)
  }
  const s = j.streams?.[0]
  if (!s || !s.width || !s.height) throw new IoError(`${path.basename(file)} is not a readable image`)
  let w = Number(s.width)
  let h = Number(s.height)
  const rot = Number(((s.side_data_list as Record<string, unknown>[] | undefined)?.[0] ?? {}).rotation ?? 0)
  // ffmpeg turns the picture upright by itself when it decodes; the size reported has to match.
  if (Math.abs(rot) % 180 === 90) [w, h] = [h, w]
  const pixFmt = String(s.pix_fmt ?? '')
  const raw = Number(s.bits_per_raw_sample)
  // Anything deeper than 8 bits is carried as 16: rgb48, rgba64, gray16, yuv420p10le, gbrp12le ...
  const deep = /(48|64)(le|be)$|(16|12|10|9)(le|be)?$/.test(pixFmt) || raw > 8
  const bits = deep ? 16 : 8
  const alpha = /(^|[^a-z])(rgba|bgra|argb|abgr|ya8|ya16|gbrap|yuva|pal8)/.test(pixFmt)
  const fmt = String(j.format?.format_name ?? '').split(',')[0]
  const codec = String(s.codec_name ?? '')
  const format = FORMAT_NAMES[fmt] ?? (codec === 'mjpeg' ? 'JPEG' : codec.toUpperCase() || fmt.toUpperCase())
  return { w, h, bits, alpha, format, pixFmt }
}

/** Decode a file to a float image, with what is known about the source. */
export async function decode(ffmpeg: string, file: string): Promise<{ img: Img; source: Source }> {
  const p = await probe(ffmpeg, file)
  if (p.w * p.h > 400_000_000) throw new IoError(`${p.w}×${p.h} is too large to open`)
  const { out } = await exec(
    ffmpeg,
    ['-v', 'error', '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba64le', 'pipe:1'],
    undefined,
    300_000
  )
  const need = p.w * p.h * 8
  if (out.length < need) throw new IoError(`decoded ${out.length} bytes of the ${need} expected for ${p.w}×${p.h}`)
  const img = make(p.w, p.h)
  const dv = new DataView(out.buffer, out.byteOffset, need)
  for (let i = 0; i < p.w * p.h * 4; i++) img.d[i] = dv.getUint16(i * 2, true) / 65535
  return { img, source: { path: file, format: p.format, bits: p.bits, alpha: p.alpha, note: p.pixFmt || undefined } }
}

/** Float image to 16-bit little-endian RGBA, clamped, over `background` where there is no opacity if asked. */
export function toRaw16(img: Img, flatten?: [number, number, number]): Buffer {
  const n = img.w * img.h
  const buf = Buffer.alloc(n * 8)
  const enc = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 65535)
  for (let i = 0; i < n; i++) {
    const p = i * 4
    const a = Math.min(1, Math.max(0, img.d[p + 3]))
    for (let c = 0; c < 3; c++) buf.writeUInt16LE(enc(flatten ? img.d[p + c] * a + flatten[c] * (1 - a) : img.d[p + c]), i * 8 + c * 2)
    buf.writeUInt16LE(flatten ? 65535 : enc(a), i * 8 + 6)
  }
  return buf
}

export interface ExportOpts {
  /** png, tiff, webp, jpeg, avif, bmp, gif; by default from the file name. */
  format?: string
  /** 8 or 16 bits per channel, for formats that have both (default: 16 for png and tiff). */
  bits?: 8 | 16
  /** Lossy quality 1-100 for jpeg, webp, avif. */
  quality?: number
  /** Lossless webp / avif. */
  lossless?: boolean
  /** Colour behind transparency for formats without it. */
  background?: [number, number, number]
}

export function formatOf(file: string, wanted?: string): string {
  const e = (wanted || path.extname(file).slice(1)).toLowerCase()
  if (e === 'jpg' || e === 'jpeg') return 'jpeg'
  if (e === 'tif' || e === 'tiff') return 'tiff'
  if (['png', 'webp', 'avif', 'bmp', 'gif'].includes(e)) return e
  throw new IoError(`cannot write .${e || '?'}; use png, tiff, webp, jpeg, avif, bmp or gif`)
}

/** Which animated container an export wants: GIF, animated WebP, or APNG. */
function animatedFormat(file: string, wanted?: string): 'gif' | 'webp' | 'apng' {
  const e = (wanted || path.extname(file).slice(1)).toLowerCase()
  if (e === 'gif') return 'gif'
  if (e === 'webp') return 'webp'
  if (e === 'apng' || e === 'png') return 'apng'
  throw new IoError(`an animation exports as gif, webp or apng, not .${e || '?'}`)
}

/** Encode and write an animation (several frames). Delays are milliseconds per frame. */
export async function encodeAnimation(
  ffmpeg: string,
  frames: Img[],
  delays: number[],
  file: string,
  o: ExportOpts = {}
): Promise<{ format: string; bits: number; alpha: boolean; frames: number }> {
  if (!frames.length) throw new IoError('no frames to export')
  const format = animatedFormat(file, o.format)
  const w = frames[0].w
  const h = frames[0].h
  const avg = delays.reduce((a, b) => a + b, 0) / delays.length || 100
  const fps = Math.max(1, Math.min(50, Math.round(1000 / avg)))
  const hasAlpha = (() => {
    for (const f of frames) for (let p = 3; p < f.d.length; p += 4) if (f.d[p] < 0.999) return true
    return false
  })()
  const flatten = format === 'gif' && hasAlpha ? (o.background ?? [1, 1, 1] as [number, number, number]) : undefined
  const raw = Buffer.concat(frames.map((f) => toRaw16(f, flatten)))
  const args = ['-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba64le', '-s', `${w}x${h}`, '-framerate', String(fps), '-i', 'pipe:0']
  const q = Math.min(100, Math.max(1, Math.round(o.quality ?? 90)))
  if (format === 'gif') {
    args.push('-filter_complex', '[0:v]split[a][b];[a]palettegen=reserve_transparent=1[p];[b][p]paletteuse=dither=bayer:bayer_scale=3', '-loop', '0')
  } else if (format === 'webp') {
    args.push('-c:v', 'libwebp_anim', '-loop', '0', '-pix_fmt', hasAlpha ? 'rgba' : 'yuv420p', ...(o.lossless ? ['-lossless', '1'] : ['-quality', String(q)]))
  } else {
    args.push('-c:v', 'apng', '-plays', '0', '-pix_fmt', hasAlpha ? 'rgba' : 'rgb24')
  }
  args.push(file)
  await exec(ffmpeg, args, raw, 600_000)
  return { format, bits: 8, alpha: hasAlpha && format !== 'gif', frames: frames.length }
}

/** Encode and write. Returns the format and bit depth used. */
export async function encode(ffmpeg: string, img: Img, file: string, o: ExportOpts = {}): Promise<{ format: string; bits: number; alpha: boolean }> {
  const format = formatOf(file, o.format)
  const hasAlpha = (() => {
    for (let p = 3; p < img.d.length; p += 4) if (img.d[p] < 0.999) return true
    return false
  })()
  const noAlpha = format === 'jpeg' || format === 'bmp' || format === 'gif'
  const flatten = noAlpha || !hasAlpha ? (hasAlpha ? (o.background ?? [1, 1, 1]) : undefined) : undefined
  const alpha = hasAlpha && !noAlpha
  const q = Math.min(100, Math.max(1, Math.round(o.quality ?? 92)))
  const args = ['-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba64le', '-s', `${img.w}x${img.h}`, '-i', 'pipe:0', '-frames:v', '1']
  let bits = 8
  switch (format) {
    case 'png':
      bits = o.bits === 8 ? 8 : 16
      args.push('-c:v', 'png', '-compression_level', '9', '-pix_fmt', bits === 16 ? (alpha ? 'rgba64be' : 'rgb48be') : alpha ? 'rgba' : 'rgb24')
      break
    case 'tiff':
      bits = o.bits === 8 ? 8 : 16
      args.push('-c:v', 'tiff', '-compression_algo', 'deflate', '-pix_fmt', bits === 16 ? (alpha ? 'rgba64le' : 'rgb48le') : alpha ? 'rgba' : 'rgb24')
      break
    case 'webp':
      args.push('-c:v', 'libwebp', '-pix_fmt', alpha ? 'yuva420p' : 'yuv420p', ...(o.lossless ? ['-lossless', '1'] : ['-quality', String(q)]))
      if (o.lossless) args[args.indexOf('yuva420p')] = 'rgba'
      break
    case 'jpeg':
      args.push('-c:v', 'mjpeg', '-pix_fmt', 'yuvj444p', '-q:v', String(Math.round(2 + ((100 - q) * 29) / 100)))
      break
    case 'avif':
      args.push('-c:v', 'libaom-av1', '-still-picture', '1', '-pix_fmt', alpha ? 'yuva444p' : 'yuv444p', ...(o.lossless ? ['-crf', '0'] : ['-crf', String(Math.round(63 - (q * 53) / 100))]), '-f', 'avif')
      break
    case 'bmp':
      args.push('-c:v', 'bmp', '-pix_fmt', 'bgr24')
      break
    case 'gif':
      args.push('-c:v', 'gif', '-pix_fmt', 'pal8')
      break
  }
  args.push(file)
  await exec(ffmpeg, args, toRaw16(img, flatten), 300_000)
  return { format, bits, alpha }
}
