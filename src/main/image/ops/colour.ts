/**
 * Colour and tone.
 *
 * Every operation here changes pixel values and never the image's size, so the engine can limit any
 * of them to a region, feather it, and mix it back at partial strength (see COMMON_PARAMS). They
 * change the image in place.
 *
 * Strengths are -100 to 100 (or -1 to 1) unless a setting says otherwise; levels are 0 to 1 or
 * 0 to 255. White balance, exposure, channel mixing and anything else that is about light works
 * in linear light; levels, curves and contrast work on the values as photographers see them.
 */

import {
  type Img,
  clone,
  curveThrough,
  hslToRgb,
  luma,
  lumaPlane,
  blurPlane,
  parseColor,
  rgbToHsl,
  smoothstep,
  tableOf,
  toHex,
  toLin,
  toSrgb
} from '../pixels'
import { type Args, OpError, amount, bool, channels, level, num, point, region, text } from '../args'
import { COMMON_PARAMS, type Op, register, alias } from '../catalogue'
import { WB_K, gainsToWb, neutralAverage, neutralGains, sample } from '../measure'

// ------------------------------------------------------------------ helpers

const px = new Float64Array(4)

/** Run f over every pixel's encoded values, in place. */
function each(img: Img, f: (p: Float64Array) => void): void {
  const d = img.d
  for (let i = 0; i < d.length; i += 4) {
    px[0] = d[i]
    px[1] = d[i + 1]
    px[2] = d[i + 2]
    px[3] = d[i + 3]
    f(px)
    d[i] = px[0]
    d[i + 1] = px[1]
    d[i + 2] = px[2]
    d[i + 3] = px[3]
  }
}

/** The same in linear light. */
function eachLinear(img: Img, f: (p: Float64Array) => void): void {
  const d = img.d
  for (let i = 0; i < d.length; i += 4) {
    px[0] = toLin(d[i])
    px[1] = toLin(d[i + 1])
    px[2] = toLin(d[i + 2])
    px[3] = d[i + 3]
    f(px)
    d[i] = toSrgb(px[0])
    d[i + 1] = toSrgb(px[1])
    d[i + 2] = toSrgb(px[2])
    d[i + 3] = px[3]
  }
}

/** Channel gains in linear light. */
function applyGains(img: Img, g: [number, number, number]): void {
  eachLinear(img, (p) => {
    p[0] *= g[0]
    p[1] *= g[1]
    p[2] *= g[2]
  })
}

/** Scale a pixel so its brightness becomes `to`, softly near black so noise is not amplified. */
function setLuma(p: Float64Array, from: number, to: number): void {
  const k = Math.max(0, (to + 0.02) / (from + 0.02))
  p[0] *= k
  p[1] *= k
  p[2] *= k
}

/** Restore a pixel's brightness after a colour change. */
function keepLuma(p: Float64Array, was: number): void {
  const now = luma(p[0], p[1], p[2])
  if (now > 1e-5) {
    const k = was / now
    p[0] *= k
    p[1] *= k
    p[2] *= k
  } else {
    p[0] = p[1] = p[2] = was
  }
}

/** Points for a curve as models write them: [[x, y], ...], [{x, y}], or flat [x, y, x, y]; 0..1 or 0..255. */
function readPoints(v: unknown): [number, number][] {
  let pts: [number, number][] = []
  if (Array.isArray(v)) {
    if (v.every((e) => typeof e === 'number')) {
      for (let i = 0; i + 1 < v.length; i += 2) pts.push([v[i] as number, v[i + 1] as number])
    } else {
      for (const e of v) {
        if (Array.isArray(e) && e.length >= 2) pts.push([Number(e[0]), Number(e[1])])
        else if (e && typeof e === 'object') {
          const o = e as Record<string, unknown>
          pts.push([Number(o.x ?? o.in ?? o.input), Number(o.y ?? o.out ?? o.output)])
        }
      }
    }
  }
  pts = pts.filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))
  if (pts.some((p) => p[0] > 1.0001 || p[1] > 1.0001)) pts = pts.map(([x, y]) => [x / 255, y / 255])
  return pts
}

/** Gains (linear light) that keep overall brightness where it was. */
function normalised(g: [number, number, number]): [number, number, number] {
  const y = 0.2126 * g[0] + 0.7152 * g[1] + 0.0722 * g[2]
  return [g[0] / y, g[1] / y, g[2] / y]
}

/** The colour of light from a black body at this temperature, encoded sRGB (Tanner Helland's fit). */
function kelvinRgb(k: number): [number, number, number] {
  const t = Math.min(40000, Math.max(1000, k)) / 100
  const r = t <= 66 ? 255 : 329.698727446 * Math.pow(t - 60, -0.1332047592)
  const g = t <= 66 ? 99.4708025861 * Math.log(t) - 161.1195681661 : 288.1221695283 * Math.pow(t - 60, -0.0755148492)
  const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307
  const c = (v: number): number => Math.min(255, Math.max(0, v)) / 255
  return [c(r), c(g), c(b)]
}

const wbText = (g: [number, number, number]): string => {
  const wb = gainsToWb(g)
  return `gains r ${g[0].toFixed(3)} g ${g[1].toFixed(3)} b ${g[2].toFixed(3)} (white_balance temperature ${wb.temperature.toFixed(0)}, tint ${wb.tint.toFixed(0)})`
}

/** The average colour around a point or over an area, in linear light. */
function averageLinear(img: Img, a: Args, key: string): { rgb: [number, number, number]; where: string } {
  const v = a[key]
  let r = region(v, img, null)
  const pt = point(v, img)
  // A bare point is averaged over a small square, so one noisy pixel does not decide.
  if (pt && (Array.isArray(v) ? v.length === 2 : typeof v === 'object' && v !== null && !('w' in v) && !('box' in v))) {
    const k = Math.max(2, Math.round(Math.max(img.w, img.h) / 400))
    r = { x: Math.max(0, pt[0] - k), y: Math.max(0, pt[1] - k), w: 0, h: 0 }
    r.w = Math.min(img.w - r.x, 2 * k + 1)
    r.h = Math.min(img.h - r.y, 2 * k + 1)
  }
  if (!r || !r.w || !r.h) throw new OpError(`${key} must be a point ([x, y] or a grid cell) or an area`)
  const sum = [0, 0, 0]
  for (let y = r.y; y < r.y + r.h; y++) {
    for (let x = r.x; x < r.x + r.w; x++) {
      const p = (y * img.w + x) * 4
      sum[0] += toLin(img.d[p])
      sum[1] += toLin(img.d[p + 1])
      sum[2] += toLin(img.d[p + 2])
    }
  }
  const n = r.w * r.h
  return { rgb: [sum[0] / n, sum[1] / n, sum[2] / n], where: `${r.w}×${r.h} at (${r.x}, ${r.y})` }
}

// ------------------------------------------------------------------ white balance and exposure

const whiteBalance: Op = {
  name: 'white_balance',
  group: 'colour',
  summary: 'warm/cool and green/magenta, or exact channel gains (linear light, brightness kept)',
  params: [
    'temperature: -100 to 100; positive is warmer (more red, less blue) (0)',
    'tint: -100 to 100; positive is more magenta, negative more green (0)',
    'gains: [r, g, b] multipliers in linear light, instead of temperature and tint',
    'from_kelvin, to_kelvin: correct for the light a photo was taken under, e.g. from_kelvin 3200 (tungsten) to_kelvin 6500 (daylight, the default)',
    'from: a colour that should become neutral (or become `to`), e.g. a hex picked from the image',
    ...COMMON_PARAMS
  ],
  example: { temperature: -12, tint: 5 },
  run(img, a, ctx) {
    let g: [number, number, number]
    if (Array.isArray(a.gains) && a.gains.length >= 3) {
      g = [Number(a.gains[0]), Number(a.gains[1]), Number(a.gains[2])].map((v) => (Number.isFinite(v) && v > 0 ? v : 1)) as [number, number, number]
    } else if (a.from_kelvin != null || a.to_kelvin != null) {
      const from = kelvinRgb(num(a, 'from_kelvin', 6500, 1000, 40000)).map(toLin)
      const to = kelvinRgb(num(a, 'to_kelvin', 6500, 1000, 40000)).map(toLin)
      g = normalised([to[0] / from[0], to[1] / Math.max(1e-4, from[1]), to[2] / Math.max(1e-4, from[2])])
    } else if (a.from != null) {
      const from = parseColor(a.from, [0.5, 0.5, 0.5, 1]).slice(0, 3).map(toLin) as [number, number, number]
      if (a.to != null) {
        const to = parseColor(a.to, [0.5, 0.5, 0.5, 1]).map(toLin)
        g = [to[0] / Math.max(1e-4, from[0]), to[1] / Math.max(1e-4, from[1]), to[2] / Math.max(1e-4, from[2])]
      } else g = neutralGains(from)
    } else {
      const t = num(a, 'temperature', 0, -200, 200)
      const m = num(a, 'tint', 0, -200, 200)
      if (Math.abs(t) > 200 || Math.abs(Number(a.temperature)) >= 1000) throw new OpError('temperature is a -100 to 100 slider; for kelvin use from_kelvin and to_kelvin')
      g = normalised([Math.exp(WB_K * t), Math.exp(-WB_K * m), Math.exp(-WB_K * t)])
    }
    applyGains(img, g)
    if (a.gains == null) ctx.note(`white_balance: ${wbText(g)}.`)
  }
}

const neutralPoint: Op = {
  name: 'neutral_point',
  group: 'colour',
  summary: 'click-to-neutralise: make a spot or area that should be grey exactly grey',
  params: ['at: the point ([x, y], a grid cell) or area that should be neutral grey (required)', ...COMMON_PARAMS],
  example: { at: [0.42, 0.7] },
  run(img, a, ctx) {
    if (a.at == null) throw new OpError('neutral_point needs at: a point or area that should be grey')
    const { rgb, where } = averageLinear(img, a, 'at')
    const g = neutralGains(rgb)
    applyGains(img, g)
    ctx.note(`neutral_point: ${where} was ${toHex(toSrgb(rgb[0]), toSrgb(rgb[1]), toSrgb(rgb[2]))}; ${wbText(g)}.`)
  }
}

const autoWhiteBalance: Op = {
  name: 'auto_white_balance',
  group: 'colour',
  summary: 'remove a colour cast automatically',
  params: [
    'method: "neutral" (average the parts that should be grey; the default), "grey_world" (make the whole image average grey) or "white_patch" (make the brightest parts white)',
    'strength: 0 to 1 or 0 to 100 (1)',
    ...COMMON_PARAMS
  ],
  example: { method: 'neutral', strength: 0.8 },
  run(img, a, ctx) {
    let method = text(a, 'method', 'neutral').toLowerCase().replace(/[\s-]/g, '_')
    const strength = Math.min(1.5, Math.max(0, Math.abs(amount(a, 'strength', 1))))
    let avg: [number, number, number] | null = null
    if (method.startsWith('neutral')) {
      avg = neutralAverage(img)?.rgb ?? null
      if (!avg) {
        method = 'grey_world'
        ctx.note('auto_white_balance: too few neutral-looking pixels; used grey_world instead.')
      }
    }
    if (!avg) {
      const s = sample(img, 400_000)
      if (method === 'white_patch') {
        // The brightest unclipped tenth of a percent, per channel.
        const n = s.w * s.h
        avg = [0, 1, 2].map((c) => {
          const v = new Float32Array(n)
          for (let i = 0; i < n; i++) v[i] = toLin(s.d[i * 4 + c])
          v.sort()
          let sum = 0
          let k = 0
          for (let i = Math.floor(n * 0.995); i < Math.floor(n * 0.999); i++, k++) sum += v[i]
          return sum / Math.max(1, k)
        }) as [number, number, number]
      } else {
        const sum = [0, 0, 0]
        for (let p = 0; p < s.d.length; p += 4) for (let c = 0; c < 3; c++) sum[c] += toLin(s.d[p + c])
        avg = sum.map((v) => v / (s.w * s.h)) as [number, number, number]
      }
    }
    const full = neutralGains(avg)
    const g = full.map((v) => Math.pow(v, strength)) as [number, number, number]
    applyGains(img, g)
    // Encoded values are not linear light, so one correction can leave a trace; a second pass,
    // only when there is still a visible cast and only for the neutral method, removes it.
    if (method.startsWith('neutral') && strength >= 0.99) {
      const again = neutralAverage(img)
      if (again && Math.hypot(again.ab[0], again.ab[1]) > 1.2) {
        const g2 = neutralGains(again.rgb)
        applyGains(img, g2)
        for (let c = 0; c < 3; c++) g[c] *= g2[c]
      }
    }
    ctx.note(`auto_white_balance (${method}): ${wbText(g)}.`)
  }
}

const exposure: Op = {
  name: 'exposure',
  group: 'colour',
  summary: 'brighten or darken in stops, as a camera would (linear light)',
  params: ['stops: -10 to 10; +1 doubles the light (0)', ...COMMON_PARAMS],
  example: { stops: 0.5 },
  run(img, a) {
    const k = Math.pow(2, num(a, 'stops', num(a, 'ev', 0), -10, 10))
    eachLinear(img, (p) => {
      p[0] *= k
      p[1] *= k
      p[2] *= k
    })
  }
}

// ------------------------------------------------------------------ tone

const levels: Op = {
  name: 'levels',
  group: 'colour',
  summary: 'input black/white points, midtone gamma, output range',
  params: [
    'black: input level that becomes black, 0 to 1 or 0 to 255 (0)',
    'white: input level that becomes white (1)',
    'gamma: midtones; above 1 brightens, below 1 darkens (1)',
    'out_black, out_white: output range (0, 1)',
    'channel: rgb, r, g or b (rgb)',
    ...COMMON_PARAMS
  ],
  example: { black: 12, white: 240, gamma: 1.1 },
  run(img, a) {
    const b = level(a, 'black', 0)
    const w = level(a, 'white', 1)
    const g = num(a, 'gamma', 1, 0.05, 20)
    const ob = level(a, 'out_black', 0)
    const ow = level(a, 'out_white', 1)
    if (w - b < 1e-4) throw new OpError('white must be above black')
    const chans = channels(a)
    const f = (v: number): number => {
      const t = (v - b) / (w - b)
      return ob + (t > 0 ? Math.pow(t, 1 / g) : t) * (ow - ob)
    }
    const t = tableOf(f, 2048)
    each(img, (p) => {
      for (const c of chans) p[c] = t(p[c])
    })
  }
}

const curves: Op = {
  name: 'curves',
  group: 'colour',
  summary: 'tone curve through points, on all channels, one channel, or brightness only',
  params: [
    'points: [[x, y], ...] in 0 to 1 or 0 to 255; a smooth curve through them that never overshoots. (0,0) and (1,1) are added unless you set the ends yourself',
    'channel: rgb, r, g, b, or luma (brightness only, colours kept) (rgb)',
    ...COMMON_PARAMS
  ],
  example: { points: [[0.25, 0.2], [0.75, 0.82]], channel: 'rgb' },
  run(img, a) {
    const pts = readPoints(a.points)
    if (!pts.length) throw new OpError('curves needs points: [[x, y], ...]')
    if (!pts.some((p) => p[0] <= 0.02)) pts.push([0, 0])
    if (!pts.some((p) => p[0] >= 0.98)) pts.push([1, 1])
    const t = tableOf(curveThrough(pts), 2048)
    const ch = text(a, 'channel', 'rgb').toLowerCase()
    if (ch === 'luma' || ch === 'luminance' || ch === 'brightness' || ch === 'l') {
      each(img, (p) => {
        const L = luma(p[0], p[1], p[2])
        setLuma(p, L, t(L))
      })
      return
    }
    const chans = channels(a)
    each(img, (p) => {
      for (const c of chans) p[c] = t(p[c])
    })
  }
}

const brightnessContrast: Op = {
  name: 'brightness_contrast',
  group: 'colour',
  summary: 'midtone brightness and an S-curve contrast',
  params: [
    'brightness: -100 to 100; moves the midtones and leaves black and white where they are (0)',
    'contrast: -100 to 100 (0)',
    'pivot: the level contrast turns around, 0 to 1, or "mean" for the image average (0.5)',
    ...COMMON_PARAMS
  ],
  example: { brightness: 10, contrast: 15 },
  run(img, a) {
    const b = Math.max(-1, Math.min(1, amount(a, 'brightness', 0)))
    const c = Math.max(-1, Math.min(1, amount(a, 'contrast', 0)))
    let pivot = 0.5
    if (text(a, 'pivot') === 'mean') {
      const s = sample(img, 200_000)
      let sum = 0
      for (let p = 0; p < s.d.length; p += 4) sum += luma(s.d[p], s.d[p + 1], s.d[p + 2])
      pivot = Math.min(0.9, Math.max(0.1, sum / (s.w * s.h)))
    } else pivot = Math.min(0.9, Math.max(0.1, level(a, 'pivot', 0.5)))
    const gamma = Math.pow(2, -b * 0.85)
    const k = Math.pow(2, c * 1.3)
    const f = (v0: number): number => {
      const v = v0 > 0 ? Math.pow(v0, gamma) : v0
      if (c >= 0) {
        if (v <= 0 || v >= 1) return v
        return v < pivot ? pivot * Math.pow(v / pivot, k) : 1 - (1 - pivot) * Math.pow((1 - v) / (1 - pivot), k)
      }
      return pivot + (v - pivot) * (1 + c * 0.75)
    }
    const t = tableOf(f, 2048)
    each(img, (p) => {
      p[0] = t(p[0])
      p[1] = t(p[1])
      p[2] = t(p[2])
    })
  }
}

/** The blurred brightness that local adjustments are steered by. */
function baseOf(img: Img, a: Args, fallbackFraction: number): { L: Float32Array; base: Float32Array } {
  const L = lumaPlane(img)
  const sigma = num(a, 'radius', Math.max(img.w, img.h) * fallbackFraction, 0.5, 2000)
  return { L, base: blurPlane(L, img.w, img.h, sigma) }
}

const highlightsShadows: Op = {
  name: 'highlights_shadows',
  group: 'colour',
  summary: 'recover highlights, open up shadows, keeping local detail',
  params: [
    'highlights: -100 to 100; negative brings bright areas down (0)',
    'shadows: -100 to 100; positive lifts dark areas (0)',
    'radius: how far the tonal regions reach, in pixels (1.5% of the long side)',
    ...COMMON_PARAMS
  ],
  example: { highlights: -40, shadows: 30 },
  run(img, a) {
    const hi = Math.max(-1, Math.min(1, amount(a, 'highlights', 0)))
    const sh = Math.max(-1, Math.min(1, amount(a, 'shadows', 0)))
    if (!hi && !sh) return
    const { L, base } = baseOf(img, a, 0.015)
    let i = 0
    each(img, (p) => {
      const b = base[i]
      const dl = sh * 0.32 * (1 - smoothstep(0, 0.6, b)) + hi * 0.32 * smoothstep(0.4, 1, b)
      setLuma(p, L[i], L[i] + dl)
      i++
    })
  }
}

const whitesBlacks: Op = {
  name: 'whites_blacks',
  group: 'colour',
  summary: 'move the brightest and darkest tones without touching the midtones',
  params: ['whites: -100 to 100 (0)', 'blacks: -100 to 100; negative deepens blacks (0)', ...COMMON_PARAMS],
  example: { whites: 15, blacks: -10 },
  run(img, a) {
    const w = Math.max(-1, Math.min(1, amount(a, 'whites', 0)))
    const b = Math.max(-1, Math.min(1, amount(a, 'blacks', 0)))
    each(img, (p) => {
      const L = luma(p[0], p[1], p[2])
      const lc = Math.min(1, Math.max(0, L))
      const s = smoothstep(0.55, 1, lc)
      const d = 1 - smoothstep(0, 0.45, lc)
      setLuma(p, L, L + w * 0.2 * s * s + b * 0.15 * d * d)
    })
  }
}

const clarity: Op = {
  name: 'clarity',
  group: 'colour',
  summary: 'midtone local contrast (punch), or softening when negative',
  params: ['amount: -100 to 100 (0)', 'radius: in pixels (1% of the long side)', ...COMMON_PARAMS],
  example: { amount: 25 },
  run(img, a) {
    const k = Math.max(-1, Math.min(1.5, amount(a, 'amount', 0)))
    if (!k) return
    const { L, base } = baseOf(img, a, 0.01)
    let i = 0
    each(img, (p) => {
      const l = L[i]
      const lc = Math.min(1, Math.max(0, l))
      const mid = 1 - (2 * lc - 1) * (2 * lc - 1)
      setLuma(p, l, l + k * 1.2 * (l - base[i]) * mid)
      i++
    })
  }
}

/** Van Herk / Gil-Werman running minimum along rows, then columns: cost independent of radius. */
function minFilter(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const pass = (data: Float32Array, len: number, count: number, stride: number, step: number): Float32Array => {
    const out = new Float32Array(data.length)
    const k = 2 * r + 1
    const g = new Float32Array(len + k)
    const hh = new Float32Array(len + k)
    for (let line = 0; line < count; line++) {
      const at = (i: number): number => data[line * stride + Math.min(len - 1, Math.max(0, i - r)) * step]
      const n = len + 2 * r
      for (let i = 0; i < n; i++) g[i] = i % k === 0 ? at(i) : Math.min(g[i - 1], at(i))
      for (let i = n - 1; i >= 0; i--) hh[i] = i === n - 1 || (i + 1) % k === 0 ? at(i) : Math.min(hh[i + 1], at(i))
      for (let i = 0; i < len; i++) out[line * stride + i * step] = Math.min(hh[i], g[i + k - 1])
    }
    return out
  }
  return pass(pass(src, w, h, w, 1), h, w, 1, w)
}

/** Edge-preserving smoothing of `p` steered by `guide` (He's guided filter). */
function guided(guide: Float32Array, p: Float32Array, w: number, h: number, sigma: number, eps: number): Float32Array {
  const n = guide.length
  const mean = (x: Float32Array): Float32Array => blurPlane(x, w, h, sigma)
  const ip = new Float32Array(n)
  const ii = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    ip[i] = guide[i] * p[i]
    ii[i] = guide[i] * guide[i]
  }
  const mI = mean(guide)
  const mP = mean(p)
  const mIP = mean(ip)
  const mII = mean(ii)
  const A = new Float32Array(n)
  const B = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const cov = mIP[i] - mI[i] * mP[i]
    const v = mII[i] - mI[i] * mI[i]
    A[i] = cov / (v + eps)
    B[i] = mP[i] - A[i] * mI[i]
  }
  const mA = mean(A)
  const mB = mean(B)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = mA[i] * guide[i] + mB[i]
  return out
}

const dehaze: Op = {
  name: 'dehaze',
  group: 'colour',
  summary: 'cut through haze and fog (dark channel), or add haze when negative',
  params: ['strength: -100 to 100 (50)', ...COMMON_PARAMS],
  example: { strength: 40 },
  run(img, a, ctx) {
    const s = Math.max(-1, Math.min(1, amount(a, 'strength', 0.5)))
    const n = img.w * img.h
    const lin = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) lin[i * 3 + c] = Math.max(0, toLin(img.d[i * 4 + c]))
    // Airlight: the colour of the haziest pixels, those whose darkest channel is brightest.
    const dark = new Float32Array(n)
    for (let i = 0; i < n; i++) dark[i] = Math.min(lin[i * 3], lin[i * 3 + 1], lin[i * 3 + 2])
    const r = Math.max(2, Math.round(Math.max(img.w, img.h) * 0.006))
    const dc = minFilter(dark, img.w, img.h, r)
    const order = Float32Array.from(dc).sort()
    const cut = order[Math.floor(n * 0.999)]
    const A = [0, 0, 0]
    let k = 0
    for (let i = 0; i < n; i++) {
      if (dc[i] < cut) continue
      for (let c = 0; c < 3; c++) A[c] += lin[i * 3 + c]
      k++
    }
    for (let c = 0; c < 3; c++) A[c] = Math.max(0.05, A[c] / Math.max(1, k))
    // Transmission: how much of each pixel is scene rather than haze.
    for (let i = 0; i < n; i++) dark[i] = Math.min(lin[i * 3] / A[0], lin[i * 3 + 1] / A[1], lin[i * 3 + 2] / A[2])
    const t0 = minFilter(dark, img.w, img.h, r)
    for (let i = 0; i < n; i++) t0[i] = 1 - 0.95 * t0[i]
    const t = guided(lumaPlane(img), t0, img.w, img.h, r * 3, 1e-3)
    for (let i = 0; i < n; i++) {
      const ti = Math.min(1, Math.max(0.1, t[i]))
      for (let c = 0; c < 3; c++) {
        const I = lin[i * 3 + c]
        let out: number
        if (s >= 0) {
          const te = 1 - s * (1 - ti)
          out = (I - A[c]) / Math.max(0.1, te) + A[c]
        } else {
          const hz = -s * 0.5 * (1 - ti * 0.5)
          out = I * (1 - hz) + A[c] * hz
        }
        img.d[i * 4 + c] = toSrgb(out)
      }
    }
    ctx.note(`dehaze: haze colour ${toHex(toSrgb(A[0]), toSrgb(A[1]), toSrgb(A[2]))}.`)
  }
}

const autoLevels: Op = {
  name: 'auto_levels',
  group: 'colour',
  summary: 'stretch the tonal range to full black and white (auto contrast, or auto colour per channel)',
  params: [
    'clip: percent of pixels allowed to clip at each end (0.1)',
    'per_channel: stretch each channel on its own, which also removes casts (false)',
    ...COMMON_PARAMS
  ],
  example: { clip: 0.2 },
  run(img, a, ctx) {
    const clip = num(a, 'clip', 0.1, 0, 10) / 100
    const per = bool(a, 'per_channel', false)
    const s = sample(img, 400_000)
    const n = s.w * s.h
    const bounds = (vals: Float32Array): [number, number] => {
      vals.sort()
      return [vals[Math.floor(clip * (vals.length - 1))], vals[Math.ceil((1 - clip) * (vals.length - 1))]]
    }
    let lohi: [number, number][]
    if (per) {
      lohi = [0, 1, 2].map((c) => {
        const v = new Float32Array(n)
        for (let i = 0; i < n; i++) v[i] = s.d[i * 4 + c]
        return bounds(v)
      })
    } else {
      const v = new Float32Array(n * 3)
      for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) v[i * 3 + c] = s.d[i * 4 + c]
      const b = bounds(v)
      lohi = [b, b, b]
    }
    lohi = lohi.map(([lo, hi]) => (hi - lo < 0.02 ? [lo, lo + 0.02] : [lo, hi]))
    each(img, (p) => {
      for (let c = 0; c < 3; c++) p[c] = (p[c] - lohi[c][0]) / (lohi[c][1] - lohi[c][0])
    })
    const f = (v: number): number => Math.round(v * 255)
    ctx.note(`auto_levels: ${per ? lohi.map((b, c) => `${'rgb'[c]} ${f(b[0])}–${f(b[1])}`).join(', ') : `${f(lohi[0][0])}–${f(lohi[0][1])}`} stretched to 0–255.`)
  }
}

const toneMap: Op = {
  name: 'tone_map',
  group: 'colour',
  summary: 'compress values above white (from exposure, HDR or 16-bit sources) smoothly into range',
  params: [
    'method: "reinhard" (brightness only, colours kept), "aces" (filmic, per channel) or "filmic" (Hable) (reinhard)',
    'exposure: stops applied first (0)',
    'white: for reinhard, the level that maps to white (the brightest 0.1%)',
    ...COMMON_PARAMS
  ],
  example: { method: 'aces', exposure: 0.3 },
  run(img, a) {
    const method = text(a, 'method', 'reinhard').toLowerCase()
    const k = Math.pow(2, num(a, 'exposure', 0, -10, 10))
    let white = num(a, 'white', 0, 0, 1000)
    if (!white) {
      const s = sample(img, 200_000)
      const v = new Float32Array(s.w * s.h)
      for (let i = 0; i < v.length; i++) v[i] = 0.2126 * toLin(s.d[i * 4]) + 0.7152 * toLin(s.d[i * 4 + 1]) + 0.0722 * toLin(s.d[i * 4 + 2])
      v.sort()
      white = Math.max(1, v[Math.floor(v.length * 0.999)] * k)
    }
    const hable = (x: number): number => ((x * (0.15 * x + 0.05) + 0.004) / (x * (0.15 * x + 0.5) + 0.06)) - 0.02 / 0.3
    const hw = hable(11.2)
    eachLinear(img, (p) => {
      for (let c = 0; c < 3; c++) p[c] = Math.max(0, p[c] * k)
      if (method === 'aces') {
        for (let c = 0; c < 3; c++) {
          const x = p[c] * 0.6
          p[c] = Math.min(1, (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14))
        }
      } else if (method === 'filmic' || method === 'hable') {
        for (let c = 0; c < 3; c++) p[c] = hable(p[c] * 2) / hw
      } else {
        const Lw = 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]
        if (Lw > 0) {
          const Ld = (Lw * (1 + Lw / (white * white))) / (1 + Lw)
          for (let c = 0; c < 3; c++) p[c] *= Ld / Lw
        }
      }
    })
  }
}

// ------------------------------------------------------------------ colour

const saturationVibrance: Op = {
  name: 'saturation_vibrance',
  group: 'colour',
  summary: 'saturation, and vibrance (boosts muted colours more than strong ones)',
  params: ['saturation: -100 (grey) to 100 (0)', 'vibrance: -100 to 100 (0)', ...COMMON_PARAMS],
  example: { vibrance: 20, saturation: -5 },
  run(img, a) {
    const s = Math.max(-1, amount(a, 'saturation', 0))
    const v = amount(a, 'vibrance', 0)
    each(img, (p) => {
      const L = luma(p[0], p[1], p[2])
      const S = Math.min(1, Math.max(0, Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2])))
      const fv = v >= 0 ? 1 + v * (1 - S) * (1 - S) : 1 + v * S
      const k = Math.max(0, (1 + s) * fv)
      for (let c = 0; c < 3; c++) p[c] = L + (p[c] - L) * k
    })
  }
}

const hueShift: Op = {
  name: 'hue_shift',
  group: 'colour',
  summary: 'rotate every hue, brightness kept',
  params: ['degrees: -180 to 180; positive turns red towards yellow (0)', ...COMMON_PARAMS],
  example: { degrees: 10 },
  run(img, a) {
    const th = (num(a, 'degrees', num(a, 'hue', 0), -360, 360) * Math.PI) / 180
    const cs = Math.cos(th)
    const sn = Math.sin(th)
    each(img, (p) => {
      const L = luma(p[0], p[1], p[2])
      const cb = p[2] - L
      const cr = p[0] - L
      const cb2 = cb * cs - cr * sn
      const cr2 = cb * sn + cr * cs
      p[0] = L + cr2
      p[2] = L + cb2
      p[1] = (L - 0.2126 * p[0] - 0.0722 * p[2]) / 0.7152
    })
  }
}

const HSL_RANGES = ['red', 'orange', 'yellow', 'green', 'aqua', 'blue', 'purple', 'magenta'] as const
const HSL_CENTRES = [0, 30, 60, 120, 180, 240, 270, 300]

const hsl: Op = {
  name: 'hsl',
  group: 'colour',
  summary: 'hue, saturation and lightness of each colour range (reds, oranges, ... magentas) on its own',
  params: [
    'red, orange, yellow, green, aqua, blue, purple, magenta: each {hue: degrees -60 to 60, saturation: -100 to 100, lightness: -100 to 100}',
    '(or flat keys like blue_saturation: -30, orange_lightness: 10)',
    ...COMMON_PARAMS
  ],
  example: { blue: { saturation: -20, lightness: -10 }, orange: { hue: -5 } },
  run(img, a) {
    const adj = HSL_RANGES.map((r) => {
      const o = (a[r] ?? a[`${r}s`] ?? {}) as Args
      const get = (k: string, short: string): unknown => o[k] ?? o[short] ?? a[`${r}_${k}`] ?? a[`${r}s_${k}`]
      return {
        h: num({ v: get('hue', 'h') }, 'v', 0, -90, 90) / 360,
        s: amount({ v: get('saturation', 's') }, 'v', 0),
        l: amount({ v: get('lightness', 'l') ?? o.luminance }, 'v', 0)
      }
    })
    if (adj.every((x) => !x.h && !x.s && !x.l)) return
    const hs = [0, 0, 0]
    const out = [0, 0, 0]
    each(img, (p) => {
      rgbToHsl(p[0], p[1], p[2], hs)
      if (hs[1] < 1e-4) return
      const deg = hs[0] * 360
      // The two ranges either side of this hue, weighted by how close each centre is.
      let j = HSL_CENTRES.length - 1
      for (let k = 0; k < HSL_CENTRES.length; k++) if (deg >= HSL_CENTRES[k]) j = k
      const nxt = (j + 1) % HSL_CENTRES.length
      const span = ((HSL_CENTRES[nxt] - HSL_CENTRES[j] + 360) % 360) || 360
      const t = (((deg - HSL_CENTRES[j]) % 360) + 360) % 360 / span
      const A = adj[j]
      const B = adj[nxt]
      const dh = A.h * (1 - t) + B.h * t
      const ds = A.s * (1 - t) + B.s * t
      const dl = A.l * (1 - t) + B.l * t
      const L = luma(p[0], p[1], p[2])
      if (dh || ds) {
        hslToRgb(hs[0] + dh, Math.max(0, hs[1] * (1 + ds)), hs[2], out)
        p[0] = out[0]
        p[1] = out[1]
        p[2] = out[2]
        keepLuma(p, L)
      }
      if (dl) {
        const k = Math.max(0, 1 + dl * 0.6 * Math.min(1, hs[1] * 1.5))
        p[0] *= k
        p[1] *= k
        p[2] *= k
      }
    })
  }
}

const colourBalance: Op = {
  name: 'colour_balance',
  group: 'colour',
  summary: 'push shadows, midtones and highlights towards red/cyan, green/magenta, blue/yellow',
  params: [
    'shadows, midtones, highlights: each [cyan↔red, magenta↔green, yellow↔blue], -100 to 100',
    'preserve_luminosity: keep brightness (true)',
    ...COMMON_PARAMS
  ],
  example: { shadows: [-5, 0, 8], highlights: [6, 0, -6] },
  run(img, a) {
    const read = (k: string): number[] => {
      const v = a[k]
      if (!Array.isArray(v)) return [0, 0, 0]
      return [0, 1, 2].map((i) => amount({ v: v[i] }, 'v', 0))
    }
    const S = read('shadows')
    const M = read('midtones')
    const H = read('highlights')
    const keep = bool(a, 'preserve_luminosity', true)
    each(img, (p) => {
      const L = luma(p[0], p[1], p[2])
      const l = Math.min(1, Math.max(0, L))
      const ws = (1 - l) * (1 - l)
      const wh = l * l
      const wm = 1 - ws - wh
      for (let c = 0; c < 3; c++) p[c] += (ws * S[c] + wm * M[c] + wh * H[c]) * 0.3
      if (keep) keepLuma(p, L)
    })
  }
}

const channelMixer: Op = {
  name: 'channel_mixer',
  group: 'colour',
  summary: 'build each output channel from a mix of the input channels (linear light)',
  params: [
    'red, green, blue: each [from red, from green, from blue], as fractions or percent; unset rows stay as they are',
    'monochrome: use the `grey` row (or red) for all three channels (false)',
    'grey: [r, g, b] for monochrome',
    ...COMMON_PARAMS
  ],
  example: { red: [90, 10, 0], blue: [0, 5, 95] },
  run(img, a) {
    const row = (k: string, def: number[]): number[] => {
      const v = a[k]
      if (!Array.isArray(v) || v.length < 3) return def
      const n = v.slice(0, 3).map(Number)
      return n.some((x) => Math.abs(x) > 2) ? n.map((x) => x / 100) : n
    }
    let m = [row('red', [1, 0, 0]), row('green', [0, 1, 0]), row('blue', [0, 0, 1])]
    if (bool(a, 'monochrome')) {
      const g = row('grey', row('gray', a.red ? m[0] : [0.2126, 0.7152, 0.0722]))
      m = [g, g, g]
    }
    eachLinear(img, (p) => {
      const r = p[0]
      const g = p[1]
      const b = p[2]
      for (let c = 0; c < 3; c++) p[c] = m[c][0] * r + m[c][1] * g + m[c][2] * b
    })
  }
}

const BW_PRESETS: Record<string, number[]> = {
  default: [40, 60, 40, 60, 20, 80],
  none: [40, 60, 40, 60, 20, 80],
  red: [120, 110, -10, -50, -50, 120],
  orange: [100, 100, 20, -20, -30, 80],
  yellow: [100, 120, 40, -10, -20, 60],
  green: [-20, 60, 120, 60, -10, -20],
  blue: [-20, -10, -10, 100, 120, 60],
  infrared: [-40, 235, 144, -68, -3, -107],
  high_contrast_blue: [-20, -20, 110, 110, 110, -20]
}

/** Photoshop-style black and white: the brightest channel's own colour weight, plus the next one's. */
function bwGrey(p: Float64Array | number[], w: number[]): number {
  const [r, g, b] = [p[0], p[1], p[2]]
  // Weights in order: reds, yellows, greens, cyans, blues, magentas.
  let max: number, mid: number, min: number, primary: number, secondary: number
  if (r >= g && r >= b) {
    max = r
    primary = w[0]
    if (g >= b) [mid, min, secondary] = [g, b, w[1]]
    else [mid, min, secondary] = [b, g, w[5]]
  } else if (g >= r && g >= b) {
    max = g
    primary = w[2]
    if (r >= b) [mid, min, secondary] = [r, b, w[1]]
    else [mid, min, secondary] = [b, r, w[3]]
  } else {
    max = b
    primary = w[4]
    if (r >= g) [mid, min, secondary] = [r, g, w[5]]
    else [mid, min, secondary] = [g, r, w[3]]
  }
  return min + (mid - min) * secondary + (max - mid) * primary
}

const blackAndWhite: Op = {
  name: 'black_and_white',
  group: 'colour',
  summary: 'convert to monochrome with control over how bright each colour becomes, optional tint',
  params: [
    'filter: none, red, orange, yellow, green, blue, infrared, high_contrast_blue (none)',
    'reds, yellows, greens, cyans, blues, magentas: percent brightness for each colour (40, 60, 40, 60, 20, 80); override the filter',
    'tint: a colour to tone the result with, e.g. "#a08060"',
    'tint_strength: 0 to 1 (0.5 when a tint is given)',
    ...COMMON_PARAMS
  ],
  example: { filter: 'red' },
  run(img, a) {
    const preset = BW_PRESETS[text(a, 'filter', 'default').toLowerCase().replace(/[\s-]/g, '_')] ?? BW_PRESETS.default
    const keys = ['reds', 'yellows', 'greens', 'cyans', 'blues', 'magentas']
    const w = keys.map((k, i) => num(a, k, num(a, k.slice(0, -1), preset[i], -300, 300), -300, 300) / 100)
    const tint = a.tint != null ? parseColor(a.tint) : null
    const ts = tint ? Math.min(1, Math.max(0, Math.abs(amount(a, 'tint_strength', 0.5)))) : 0
    const th = [0, 0, 0]
    if (tint) rgbToHsl(tint[0], tint[1], tint[2], th)
    const out = [0, 0, 0]
    each(img, (p) => {
      const g = bwGrey(p, w)
      p[0] = p[1] = p[2] = g
      if (tint) {
        hslToRgb(th[0], th[1] * ts, Math.min(1, Math.max(0, g)), out)
        p[0] = out[0]
        p[1] = out[1]
        p[2] = out[2]
        keepLuma(p, g)
      }
    })
  }
}

function toneColour(v: unknown, hue: unknown): [number, number, number] | null {
  if (v != null) {
    const c = parseColor(v, [-1, 0, 0, 1])
    if (c[0] >= 0) return [c[0], c[1], c[2]]
  }
  const h = Number(hue)
  if (hue != null && Number.isFinite(h)) {
    const out = [0, 0, 0]
    hslToRgb(h / 360, 1, 0.5, out)
    return out as [number, number, number]
  }
  return null
}

const splitToning: Op = {
  name: 'split_toning',
  group: 'colour',
  summary: 'tint the highlights one colour and the shadows another (colour grading)',
  params: [
    'highlights: colour for the highlights, e.g. "#ffcc88" (or highlight_hue in degrees)',
    'shadows: colour for the shadows, e.g. "#3060a0" (or shadow_hue)',
    'highlight_saturation, shadow_saturation: 0 to 100 (30)',
    'balance: -100 (more shadow tint) to 100 (more highlight tint) (0)',
    ...COMMON_PARAMS
  ],
  example: { highlights: '#ffc080', shadows: '#2050a0', balance: 10 },
  run(img, a) {
    const hc = toneColour(a.highlights ?? a.highlight, a.highlight_hue)
    const sc = toneColour(a.shadows ?? a.shadow, a.shadow_hue)
    if (!hc && !sc) throw new OpError('split_toning needs highlights and/or shadows colours')
    const tv = (c: [number, number, number] | null, k: string): number[] => {
      if (!c) return [0, 0, 0]
      const L = luma(...c)
      const sat = Math.min(1, Math.abs(amount(a, k, 0.3)))
      return c.map((v) => (v - L) * sat * 0.35)
    }
    const th = tv(hc, 'highlight_saturation')
    const ts = tv(sc, 'shadow_saturation')
    const bal = Math.max(-1, Math.min(1, amount(a, 'balance', 0)))
    const pivot = 0.5 - bal * 0.35
    each(img, (p) => {
      const L = luma(p[0], p[1], p[2])
      const l = Math.min(1, Math.max(0, L))
      const wh = smoothstep(pivot - 0.3, 1, l)
      const ws = 1 - smoothstep(0, pivot + 0.3, l)
      for (let c = 0; c < 3; c++) p[c] += wh * th[c] + ws * ts[c]
      keepLuma(p, L)
    })
  }
}

/** Colour stops as models write them: a list of colours, or [[position, colour], ...]. */
function readStops(v: unknown): { at: number; c: number[] }[] {
  if (!Array.isArray(v) || v.length < 2) return []
  const out = v.map((e, i) => {
    if (Array.isArray(e) && e.length === 2 && typeof e[0] === 'number' && (typeof e[1] === 'string' || Array.isArray(e[1]))) {
      return { at: e[0] > 1 ? e[0] / 100 : e[0], c: parseColor(e[1]).slice(0, 3).map(toLin) }
    }
    if (e && typeof e === 'object' && !Array.isArray(e)) {
      const o = e as Record<string, unknown>
      return { at: Number(o.at ?? o.position ?? i / (v.length - 1)), c: parseColor(o.colour ?? o.color).slice(0, 3).map(toLin) }
    }
    return { at: i / (v.length - 1), c: parseColor(e).slice(0, 3).map(toLin) }
  })
  return out.sort((x, y) => x.at - y.at)
}

function gradientMapRun(img: Img, stops: { at: number; c: number[] }[]): void {
  each(img, (p) => {
    const L = Math.min(1, Math.max(0, luma(p[0], p[1], p[2])))
    let j = 0
    while (j < stops.length - 2 && L > stops[j + 1].at) j++
    const A = stops[j]
    const B = stops[j + 1]
    const t = Math.min(1, Math.max(0, (L - A.at) / Math.max(1e-6, B.at - A.at)))
    for (let c = 0; c < 3; c++) p[c] = toSrgb(A.c[c] + (B.c[c] - A.c[c]) * t)
  })
}

const gradientMap: Op = {
  name: 'gradient_map',
  group: 'colour',
  summary: 'map brightness onto a gradient of colours, dark to light',
  params: ['colours: ["#colour", ...] dark to light, or [[position 0-1, "#colour"], ...] (required)', ...COMMON_PARAMS],
  example: { colours: ['#101030', '#a04050', '#ffe0a0'] },
  run(img, a) {
    const stops = readStops(a.colours ?? a.colors ?? a.stops)
    if (stops.length < 2) throw new OpError('gradient_map needs colours: at least two')
    gradientMapRun(img, stops)
  }
}

const duotone: Op = {
  name: 'duotone',
  group: 'colour',
  summary: 'two-colour image: shadows one colour, highlights another',
  params: ['dark: colour for the shadows ("#1e2a50")', 'light: colour for the highlights ("#f5e6c8")', ...COMMON_PARAMS],
  example: { dark: '#202050', light: '#ffd8a0' },
  run(img, a) {
    gradientMapRun(img, readStops([a.dark ?? '#1e2a50', a.light ?? '#f5e6c8']))
  }
}

const sepia: Op = {
  name: 'sepia',
  group: 'colour',
  summary: 'warm brown old-photo toning',
  params: ['strength: 0 to 100 (100)', ...COMMON_PARAMS],
  example: { strength: 70 },
  run(img, a) {
    const s = Math.min(1, Math.abs(amount(a, 'strength', 1)))
    each(img, (p) => {
      const r = 0.393 * p[0] + 0.769 * p[1] + 0.189 * p[2]
      const g = 0.349 * p[0] + 0.686 * p[1] + 0.168 * p[2]
      const b = 0.272 * p[0] + 0.534 * p[1] + 0.131 * p[2]
      p[0] += (r - p[0]) * s
      p[1] += (g - p[1]) * s
      p[2] += (b - p[2]) * s
    })
  }
}

const tint: Op = {
  name: 'tint',
  group: 'colour',
  summary: 'colourise: every pixel takes one hue, brightness kept',
  params: ['colour: the hue to take, e.g. "#4080c0" (required)', 'strength: 0 to 100 (100)', ...COMMON_PARAMS],
  example: { colour: '#c08040', strength: 60 },
  run(img, a) {
    const c = parseColor(a.colour ?? a.color, [-1, 0, 0, 1])
    if (c[0] < 0) throw new OpError('tint needs colour, e.g. "#c08040"')
    const s = Math.min(1, Math.abs(amount(a, 'strength', 1)))
    const h = [0, 0, 0]
    rgbToHsl(c[0], c[1], c[2], h)
    const out = [0, 0, 0]
    each(img, (p) => {
      const L = luma(p[0], p[1], p[2])
      hslToRgb(h[0], h[1], Math.min(1, Math.max(0, L)), out)
      const q = [out[0], out[1], out[2]] as unknown as Float64Array
      keepLuma(q, L)
      for (let k = 0; k < 3; k++) p[k] += (q[k] - p[k]) * s
    })
  }
}

const selectiveColour: Op = {
  name: 'selective_colour',
  group: 'colour',
  summary: 'adjust cyan/magenta/yellow/black ink within one colour family (reds, blues, neutrals ...)',
  params: [
    'reds, yellows, greens, cyans, blues, magentas, whites, neutrals, blacks: each [cyan, magenta, yellow, black], -100 to 100',
    'method: "relative" (in proportion to the ink already there) or "absolute" (relative)',
    ...COMMON_PARAMS
  ],
  example: { reds: [-10, 0, 5, 0], neutrals: [0, 0, -3, 0] },
  run(img, a) {
    const names = ['reds', 'yellows', 'greens', 'cyans', 'blues', 'magentas', 'whites', 'neutrals', 'blacks']
    const adj = names.map((k) => {
      const v = a[k] ?? a[k.slice(0, -1)]
      return Array.isArray(v) ? [0, 1, 2, 3].map((i) => amount({ v: v[i] }, 'v', 0)) : null
    })
    if (adj.every((x) => !x)) return
    const relative = text(a, 'method', 'relative').toLowerCase() !== 'absolute'
    const w = new Float64Array(9)
    each(img, (p) => {
      const r = Math.min(1, Math.max(0, p[0]))
      const g = Math.min(1, Math.max(0, p[1]))
      const b = Math.min(1, Math.max(0, p[2]))
      const max = Math.max(r, g, b)
      const min = Math.min(r, g, b)
      const mid = r + g + b - max - min
      w.fill(0)
      if (r === max) w[0] = max - mid
      else if (g === max) w[2] = max - mid
      else w[4] = max - mid
      if (b === min) w[1] = mid - min
      else if (r === min) w[3] = mid - min
      else w[5] = mid - min
      w[6] = min > 0.5 ? (min - 0.5) * 2 : 0
      w[8] = max < 0.5 ? (0.5 - max) * 2 : 0
      w[7] = Math.max(0, 1 - (Math.abs(max - 0.5) + Math.abs(min - 0.5)))
      for (let k = 0; k < 9; k++) {
        const A = adj[k]
        if (!A || !w[k]) continue
        for (let c = 0; c < 3; c++) {
          const ink = 1 - p[c]
          const add = (A[c] + A[3]) * (relative ? Math.max(0, ink) : 1)
          p[c] -= w[k] * add
        }
      }
    })
  }
}

const invert: Op = {
  name: 'invert',
  group: 'colour',
  summary: 'negative',
  params: ['channel: rgb, r, g, b or a (rgb)', ...COMMON_PARAMS],
  run(img, a) {
    const chans = channels(a)
    each(img, (p) => {
      for (const c of chans) p[c] = 1 - p[c]
    })
  }
}

const posterize: Op = {
  name: 'posterize',
  group: 'colour',
  summary: 'reduce each channel to a few levels',
  params: ['levels: 2 to 64 (4)', ...COMMON_PARAMS],
  example: { levels: 5 },
  run(img, a) {
    const n = Math.round(num(a, 'levels', 4, 2, 64)) - 1
    each(img, (p) => {
      for (let c = 0; c < 3; c++) p[c] = Math.round(Math.min(1, Math.max(0, p[c])) * n) / n
    })
  }
}

const threshold: Op = {
  name: 'threshold',
  group: 'colour',
  summary: 'pure black and white at a brightness cut-off',
  params: ['level: 0 to 1 or 0 to 255 (0.5)', ...COMMON_PARAMS],
  example: { level: 128 },
  run(img, a) {
    const t = level(a, 'level', 0.5)
    each(img, (p) => {
      p[0] = p[1] = p[2] = luma(p[0], p[1], p[2]) >= t ? 1 : 0
    })
  }
}

/** A .cube LUT, 1D or 3D. */
interface Cube {
  size: number
  three: boolean
  min: number[]
  max: number[]
  data: Float32Array
}

function parseCube(src: string): Cube {
  let size = 0
  let three = true
  let min = [0, 0, 0]
  let max = [1, 1, 1]
  const vals: number[] = []
  for (const raw of src.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const parts = line.split(/\s+/)
    const key = parts[0].toUpperCase()
    if (key === 'LUT_3D_SIZE') size = Number(parts[1])
    else if (key === 'LUT_1D_SIZE') {
      size = Number(parts[1])
      three = false
    } else if (key === 'DOMAIN_MIN') min = parts.slice(1, 4).map(Number)
    else if (key === 'DOMAIN_MAX') max = parts.slice(1, 4).map(Number)
    else if (/^[-+.\d]/.test(parts[0]) && parts.length >= 3) vals.push(Number(parts[0]), Number(parts[1]), Number(parts[2]))
  }
  const need = three ? size * size * size * 3 : size * 3
  if (!size || vals.length < need) throw new OpError(`not a usable .cube file (size ${size}, ${vals.length / 3} entries)`)
  return { size, three, min, max, data: Float32Array.from(vals.slice(0, need)) }
}

const applyLut: Op = {
  name: 'apply_lut',
  group: 'colour',
  summary: 'apply a .cube colour look-up table (1D or 3D)',
  params: ['path: the .cube file (required)', 'strength: 0 to 100 (100)', ...COMMON_PARAMS],
  example: { path: 'looks/teal-orange.cube', strength: 70 },
  async run(img, a, ctx) {
    const file = text(a, 'path', text(a, 'lut'))
    if (!file) throw new OpError('apply_lut needs path: a .cube file')
    const cube = parseCube(await ctx.readText(file))
    const s = Math.min(1, Math.abs(amount(a, 'strength', 1)))
    const n = cube.size
    const d = cube.data
    const norm = (v: number, c: number): number => Math.min(1, Math.max(0, (v - cube.min[c]) / (cube.max[c] - cube.min[c]))) * (n - 1)
    const out = [0, 0, 0]
    each(img, (p) => {
      if (!cube.three) {
        for (let c = 0; c < 3; c++) {
          const f = norm(p[c], c)
          const i = Math.min(n - 2, Math.floor(f))
          const t = f - i
          out[c] = d[i * 3 + c] * (1 - t) + d[(i + 1) * 3 + c] * t
        }
      } else {
        const fr = norm(p[0], 0)
        const fg = norm(p[1], 1)
        const fb = norm(p[2], 2)
        const r0 = Math.min(n - 2, Math.floor(fr))
        const g0 = Math.min(n - 2, Math.floor(fg))
        const b0 = Math.min(n - 2, Math.floor(fb))
        const tr = fr - r0
        const tg = fg - g0
        const tb = fb - b0
        for (let c = 0; c < 3; c++) {
          const at = (r: number, g: number, b: number): number => d[((b * n + g) * n + r) * 3 + c]
          const c00 = at(r0, g0, b0) * (1 - tr) + at(r0 + 1, g0, b0) * tr
          const c10 = at(r0, g0 + 1, b0) * (1 - tr) + at(r0 + 1, g0 + 1, b0) * tr
          const c01 = at(r0, g0, b0 + 1) * (1 - tr) + at(r0 + 1, g0, b0 + 1) * tr
          const c11 = at(r0, g0 + 1, b0 + 1) * (1 - tr) + at(r0 + 1, g0 + 1, b0 + 1) * tr
          out[c] = (c00 * (1 - tg) + c10 * tg) * (1 - tb) + (c01 * (1 - tg) + c11 * tg) * tb
        }
      }
      for (let c = 0; c < 3; c++) p[c] += (out[c] - p[c]) * s
    })
  }
}

register([
  whiteBalance,
  neutralPoint,
  autoWhiteBalance,
  exposure,
  levels,
  curves,
  brightnessContrast,
  highlightsShadows,
  whitesBlacks,
  clarity,
  dehaze,
  autoLevels,
  toneMap,
  saturationVibrance,
  hueShift,
  hsl,
  colourBalance,
  channelMixer,
  blackAndWhite,
  splitToning,
  gradientMap,
  duotone,
  sepia,
  tint,
  selectiveColour,
  invert,
  posterize,
  threshold,
  applyLut
])

alias('wb', 'white_balance')
alias('temperature', 'white_balance')
alias('auto_wb', 'auto_white_balance')
alias('auto_colour', 'auto_white_balance')
alias('brightness', 'brightness_contrast')
alias('contrast', 'brightness_contrast')
alias('saturation', 'saturation_vibrance')
alias('vibrance', 'saturation_vibrance')
alias('shadows_highlights', 'highlights_shadows')
alias('auto_contrast', 'auto_levels')
alias('lut', 'apply_lut')
alias('greyscale', 'black_and_white')
alias('monochrome', 'black_and_white')
alias('colourize', 'tint')
alias('colourise', 'tint')
alias('negative', 'invert')
alias('curve', 'curves')
alias('level', 'levels')

/** For tests: the helpers other files share. */
export const _test = { bwGrey, readPoints, parseCube, kelvinRgb, clone }
