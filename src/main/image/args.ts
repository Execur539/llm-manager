/**
 * Reading an operation's arguments as a model writes them.
 *
 * Models are loose with units, so the readers accept the forms they actually use: a strength as
 * -100 to 100 or as -1 to 1, a level as 0 to 1 or 0 to 255, a position as pixels, fractions,
 * percentages, a name ("top-left") or a cell of the preview grid ("C4"). Nothing here throws on an
 * odd value: it falls back, and the operation says what it did.
 */

import type { Img } from './pixels'

export type Args = Record<string, unknown>

export class OpError extends Error {}

export function num(a: Args, key: string, fallback: number, min = -Infinity, max = Infinity): number {
  const v = a[key]
  const n = typeof v === 'string' ? parseFloat(v) : Number(v)
  if (v == null || v === '' || !Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/** A strength given as -100..100 or -1..1, as a fraction (-1..1, or beyond for "more than full"). */
export function amount(a: Args, key: string, fallback = 0): number {
  const v = a[key]
  if (v == null || v === '') return fallback
  const n = typeof v === 'string' ? parseFloat(v) : Number(v)
  if (!Number.isFinite(n)) return fallback
  if (typeof v === 'string' && v.trim().endsWith('%')) return n / 100
  return Math.abs(n) > 2 ? n / 100 : n
}

/** A level given as 0..1 or 0..255. */
export function level(a: Args, key: string, fallback: number): number {
  const v = a[key]
  if (v == null || v === '') return fallback
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return n > 1.0001 ? n / 255 : n
}

export function bool(a: Args, key: string, fallback = false): boolean {
  const v = a[key]
  if (v == null || v === '') return fallback
  return v === true || v === 'true' || v === 1 || v === 'yes'
}

export function text(a: Args, key: string, fallback = ''): string {
  const v = a[key]
  return typeof v === 'string' ? v.trim() : v == null ? fallback : String(v)
}

/** Which channels an operation applies to: indexes into RGBA. */
export function channels(a: Args, key = 'channel'): number[] {
  const v = text(a, key, 'rgb').toLowerCase()
  if (v === 'r' || v === 'red') return [0]
  if (v === 'g' || v === 'green') return [1]
  if (v === 'b' || v === 'blue') return [2]
  if (v === 'a' || v === 'alpha') return [3]
  return [0, 1, 2]
}

// ------------------------------------------------------------------ the preview grid

/** The preview grid's size: columns lettered A.., rows numbered 1.. */
export const GRID = 8
const COLS = 'ABCDEFGHIJKLMNOP'

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

function cell(name: string, img: Img): Rect | null {
  const m = /^([A-P])(\d{1,2})$/i.exec(name.trim())
  if (!m) return null
  const c = COLS.indexOf(m[1].toUpperCase())
  const r = Number(m[2]) - 1
  if (c < 0 || c >= GRID || r < 0 || r >= GRID) return null
  const cw = img.w / GRID
  const ch = img.h / GRID
  return { x: c * cw, y: r * ch, w: cw, h: ch }
}

const NAMED: Record<string, [number, number, number, number]> = {
  whole: [0, 0, 1, 1],
  all: [0, 0, 1, 1],
  'top-left': [0, 0, 1 / 3, 1 / 3],
  top: [1 / 3, 0, 1 / 3, 1 / 3],
  'top-right': [2 / 3, 0, 1 / 3, 1 / 3],
  left: [0, 1 / 3, 1 / 3, 1 / 3],
  centre: [1 / 3, 1 / 3, 1 / 3, 1 / 3],
  center: [1 / 3, 1 / 3, 1 / 3, 1 / 3],
  right: [2 / 3, 1 / 3, 1 / 3, 1 / 3],
  'bottom-left': [0, 2 / 3, 1 / 3, 1 / 3],
  bottom: [1 / 3, 2 / 3, 1 / 3, 1 / 3],
  'bottom-right': [2 / 3, 2 / 3, 1 / 3, 1 / 3],
  'top-half': [0, 0, 1, 0.5],
  'bottom-half': [0, 0.5, 1, 0.5],
  'left-half': [0, 0, 0.5, 1],
  'right-half': [0.5, 0, 0.5, 1]
}

/** A value along an axis: up to 1 is a fraction, above is pixels, "25%" a percentage. */
function along(v: unknown, size: number): number | null {
  if (typeof v === 'string' && v.trim().endsWith('%')) return (parseFloat(v) / 100) * size
  const n = Number(v)
  if (v == null || v === '' || !Number.isFinite(n)) return null
  return Math.abs(n) <= 1 && !Number.isInteger(n) ? n * size : Math.abs(n) <= 1 && (n === 0 || n === 1) ? n * size : n
}

function clampRect(r: Rect, img: Img): Rect {
  const x0 = Math.max(0, Math.min(img.w, Math.round(r.x)))
  const y0 = Math.max(0, Math.min(img.h, Math.round(r.y)))
  const x1 = Math.max(x0, Math.min(img.w, Math.round(r.x + r.w)))
  const y1 = Math.max(y0, Math.min(img.h, Math.round(r.y + r.h)))
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

/**
 * An area of the image. Accepts [x, y, w, h], {x, y, w, h}, {box: [x0, y0, x1, y1]}, a name
 * ("top-left", "centre", "bottom-half"), a grid cell ("C4") or a range of cells ("B2:D5").
 */
export function region(v: unknown, img: Img, fallback: Rect | null = { x: 0, y: 0, w: img.w, h: img.h }): Rect | null {
  if (v == null || v === '') return fallback
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (NAMED[s]) {
      const [x, y, w, h] = NAMED[s]
      return clampRect({ x: x * img.w, y: y * img.h, w: w * img.w, h: h * img.h }, img)
    }
    const range = /^([a-p]\d{1,2})\s*[:-]\s*([a-p]\d{1,2})$/i.exec(s)
    if (range) {
      const a = cell(range[1], img)
      const b = cell(range[2], img)
      if (a && b) {
        const x0 = Math.min(a.x, b.x)
        const y0 = Math.min(a.y, b.y)
        return clampRect({ x: x0, y: y0, w: Math.max(a.x + a.w, b.x + b.w) - x0, h: Math.max(a.y + a.h, b.y + b.h) - y0 }, img)
      }
    }
    const c = cell(s, img)
    if (c) return clampRect(c, img)
    return fallback
  }
  if (Array.isArray(v) && v.length === 4) {
    const [x, y, w, h] = v.map((n, i) => along(n, i % 2 ? img.h : img.w) ?? 0)
    return clampRect({ x, y, w, h }, img)
  }
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>
    if (Array.isArray(o.box) && o.box.length === 4) {
      const [x0, y0, x1, y1] = o.box.map((n, i) => along(n, i % 2 ? img.h : img.w) ?? 0)
      return clampRect({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, img)
    }
    const x = along(o.x ?? o.left, img.w) ?? 0
    const y = along(o.y ?? o.top, img.h) ?? 0
    const w = along(o.w ?? o.width, img.w) ?? img.w - x
    const h = along(o.h ?? o.height, img.h) ?? img.h - y
    return clampRect({ x, y, w, h }, img)
  }
  return fallback
}

/** A point of the image: [x, y], {x, y}, a name, or a grid cell's centre. */
export function point(v: unknown, img: Img): [number, number] | null {
  if (v == null || v === '') return null
  if (Array.isArray(v) && v.length === 2) {
    const x = along(v[0], img.w)
    const y = along(v[1], img.h)
    return x == null || y == null ? null : [Math.round(x), Math.round(y)]
  }
  if (typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>
    const x = along(o.x, img.w)
    const y = along(o.y, img.h)
    return x == null || y == null ? null : [Math.round(x), Math.round(y)]
  }
  const r = region(v, img, null)
  return r ? [Math.round(r.x + r.w / 2), Math.round(r.y + r.h / 2)] : null
}

export const rectText = (r: Rect): string => `${r.w}×${r.h} at (${r.x}, ${r.y})`
