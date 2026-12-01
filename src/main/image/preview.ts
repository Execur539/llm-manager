/**
 * The preview the model (and the owner) sees after a call.
 *
 * Fitted to at most 1568 px on the long side, which is what vision projectors can use. Options:
 * a labelled 8×8 grid for pointing ("C4"), the image as the call began beside it, and a region at
 * 100% for checking fine detail. Returned as 8-bit BGRA, the order Electron's nativeImage takes, so
 * the main process only has to encode it.
 */

import { type Img, make, shrink } from './pixels'
import { GRID, type Rect, region } from './args'

export const MAX_EDGE = 1568

export interface PreviewOpts {
  /** Render nothing (a view that only wants the numbers). */
  none?: boolean
  grid?: boolean
  /** An area to show at 100%. */
  zoom?: unknown
  /** Show the image as it was ("before" this call, or the "original") beside the result. */
  compare?: 'before' | 'original' | null
}

export interface Preview {
  w: number
  h: number
  bgra: Uint8Array
  note: string
}

// 5×7 glyphs, a row per string.
const FONT: Record<string, string[]> = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  '0': ['01110', '10011', '10101', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000']
}

/** 8-bit canvas, RGBA. */
interface Canvas {
  w: number
  h: number
  d: Uint8ClampedArray
}

function canvas(w: number, h: number, grey = 40): Canvas {
  const d = new Uint8ClampedArray(w * h * 4)
  for (let p = 0; p < d.length; p += 4) {
    d[p] = d[p + 1] = d[p + 2] = grey
    d[p + 3] = 255
  }
  return { w, h, d }
}

/** Encode to 8 bits and paste at (x, y), transparency shown over a checkerboard. */
function paste(c: Canvas, img: Img, x0: number, y0: number): void {
  const enc = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 255)
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      const s = (y * img.w + x) * 4
      const o = ((y + y0) * c.w + x + x0) * 4
      const a = Math.min(1, Math.max(0, img.d[s + 3]))
      const bg = ((x >> 3) + (y >> 3)) % 2 ? 0.8 : 0.6
      for (let k = 0; k < 3; k++) c.d[o + k] = enc(img.d[s + k] * a + bg * (1 - a))
    }
  }
}

function blendPx(c: Canvas, x: number, y: number, rgb: [number, number, number], a: number): void {
  if (x < 0 || y < 0 || x >= c.w || y >= c.h) return
  const o = (y * c.w + x) * 4
  for (let k = 0; k < 3; k++) c.d[o + k] = c.d[o + k] * (1 - a) + rgb[k] * a
}

/** Text in the bitmap font, white with a dark outline so it reads on any picture. */
function label(c: Canvas, text: string, x0: number, y0: number, scale: number): void {
  const glyphs = [...text.toUpperCase()].map((ch) => FONT[ch] ?? FONT[' '])
  for (const [pass, colour, alpha] of [
    [0, [0, 0, 0], 0.75],
    [1, [255, 255, 255], 1]
  ] as [number, [number, number, number], number][]) {
    glyphs.forEach((g, i) => {
      for (let r = 0; r < 7; r++) {
        for (let col = 0; col < 5; col++) {
          if (g[r][col] !== '1') continue
          for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
              const x = x0 + (i * 6 + col) * scale + sx
              const y = y0 + r * scale + sy
              if (pass === 0) {
                for (let oy = -1; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) blendPx(c, x + ox, y + oy, colour, alpha)
              } else blendPx(c, x, y, colour, alpha)
            }
          }
        }
      }
    })
  }
}

/** The 8×8 grid over a panel: thin lines and a label in each cell's corner. */
function grid(c: Canvas, x0: number, y0: number, w: number, h: number): void {
  const cols = 'ABCDEFGHIJKLMNOP'
  for (let i = 1; i < GRID; i++) {
    const x = x0 + Math.round((i * w) / GRID)
    const y = y0 + Math.round((i * h) / GRID)
    for (let yy = y0; yy < y0 + h; yy++) blendPx(c, x, yy, [255, 255, 255], 0.45)
    for (let xx = x0; xx < x0 + w; xx++) blendPx(c, xx, y, [255, 255, 255], 0.45)
  }
  const scale = Math.max(1, Math.min(3, Math.floor(Math.min(w, h) / GRID / 24)))
  for (let r = 0; r < GRID; r++) {
    for (let col = 0; col < GRID; col++) {
      label(c, `${cols[col]}${r + 1}`, x0 + Math.round((col * w) / GRID) + 3, y0 + Math.round((r * h) / GRID) + 3, scale)
    }
  }
}

function fit(img: Img, maxW: number, maxH: number): Img {
  const f = Math.min(1, maxW / img.w, maxH / img.h)
  if (f >= 1) return img
  return shrink(img, Math.max(1, Math.round(img.w * f)), Math.max(1, Math.round(img.h * f)))
}

function cut(img: Img, r: Rect): Img {
  const out = make(r.w, r.h)
  for (let y = 0; y < r.h; y++) {
    const from = ((r.y + y) * img.w + r.x) * 4
    out.d.set(img.d.subarray(from, from + r.w * 4), y * r.w * 4)
  }
  return out
}

export function render(cur: Img, opts: PreviewOpts, before: Img | null): Preview {
  const notes: string[] = []
  // Grid cells name areas of the whole image, so a zoomed view does not get one.
  if (opts.zoom != null) opts = { ...opts, grid: false }
  let a = cur
  let b = opts.compare ? before : null
  if (opts.zoom != null) {
    const r = region(opts.zoom, cur, null)
    if (r && r.w && r.h) {
      // At 100%, as much of the area as fits.
      const z = { x: r.x, y: r.y, w: Math.min(r.w, MAX_EDGE), h: Math.min(r.h, MAX_EDGE) }
      a = cut(cur, z)
      notes.push(`showing ${z.w}×${z.h} at (${z.x}, ${z.y}) at 100%`)
      if (b) b = b.w === cur.w && b.h === cur.h ? cut(b, z) : null
    } else notes.push('could not read the zoom area, so showing the whole image')
  }
  const gap = 6
  const head = b ? 20 : 0
  let out: Canvas
  if (b) {
    // Side by side for tall images, one above the other for wide ones.
    const across = a.w / a.h < 1.2
    const pw = across ? Math.floor((MAX_EDGE - gap) / 2) : MAX_EDGE
    const ph = across ? MAX_EDGE - head : Math.floor((MAX_EDGE - gap) / 2) - head
    const fa = fit(a, pw, ph)
    const fb = fit(b, pw, ph)
    const W = across ? fb.w + gap + fa.w : Math.max(fa.w, fb.w)
    const H = across ? Math.max(fa.h, fb.h) + head : fb.h + fa.h + gap + head * 2
    out = canvas(W, H)
    const bx = 0
    const by = head
    const ax = across ? fb.w + gap : 0
    const ay = across ? head : fb.h + gap + head * 2
    paste(out, fb, bx, by)
    paste(out, fa, ax, ay)
    if (opts.grid) {
      grid(out, bx, by, fb.w, fb.h)
      grid(out, ax, ay, fa.w, fa.h)
    }
    label(out, opts.compare === 'original' ? 'ORIGINAL' : 'BEFORE', bx + 4, by - 17, 2)
    label(out, 'AFTER', ax + 4, ay - 17, 2)
  } else {
    const fa = fit(a, MAX_EDGE, MAX_EDGE)
    out = canvas(fa.w, fa.h)
    paste(out, fa, 0, 0)
    if (opts.grid) grid(out, 0, 0, fa.w, fa.h)
    if (fa.w !== a.w) notes.push(`preview scaled to ${fa.w}×${fa.h}`)
  }
  if (opts.grid) notes.push('grid cells are lettered A-H across and numbered 1-8 down; use them as regions ("C4", "B2:D5")')
  // RGBA to BGRA.
  const bgra = new Uint8Array(out.d.length)
  for (let p = 0; p < bgra.length; p += 4) {
    bgra[p] = out.d[p + 2]
    bgra[p + 1] = out.d[p + 1]
    bgra[p + 2] = out.d[p]
    bgra[p + 3] = 255
  }
  return { w: out.w, h: out.h, bgra, note: notes.join('; ') }
}
