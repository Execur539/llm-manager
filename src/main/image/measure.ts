/**
 * Measurements: what the model reads instead of squinting at a preview.
 *
 * Every one is computed on a copy reduced to at most about a million pixels (a little detail for
 * a lot of speed: averages, percentiles and casts barely move), except the ones that are about
 * fine detail (sharpness, noise), which work at full resolution on the area asked about.
 *
 * Where a measurement points at a fix, it says which operation and with what settings, so a model
 * can act on it in the same breath.
 */

import { type Img, luma, rgbToLab, shrink, toHex, toLin, lumaPlane, make } from './pixels'
import { type Rect, rectText } from './args'

/** At most about a million pixels, for measuring. */
export function sample(img: Img, max = 1_000_000): Img {
  const n = img.w * img.h
  if (n <= max) return img
  const f = Math.sqrt(max / n)
  return shrink(img, Math.max(1, Math.round(img.w * f)), Math.max(1, Math.round(img.h * f)))
}

export function crop(img: Img, r: Rect): Img {
  const out = make(r.w, r.h)
  for (let y = 0; y < r.h; y++) {
    const from = ((r.y + y) * img.w + r.x) * 4
    out.d.set(img.d.subarray(from, from + r.w * 4), y * r.w * 4)
  }
  return out
}

const pct = (n: number, of: number): string => `${((n / Math.max(1, of)) * 100).toFixed(n && n / of < 0.001 ? 3 : 1)}%`
const f2 = (v: number): string => v.toFixed(3).replace(/\.?0+$/, '') || '0'

/** Percentile of a set of values, by sorting a copy. */
function percentiles(values: Float32Array, ps: number[]): number[] {
  const s = Float32Array.from(values).sort()
  return ps.map((p) => s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))])
}

// ------------------------------------------------------------------ white balance maths

/** The white_balance strength that changes channel gains by this factor per unit. */
export const WB_K = 0.004

/** Gains (linear) as white_balance temperature and tint. */
export function gainsToWb(g: [number, number, number]): { temperature: number; tint: number } {
  return {
    temperature: Math.log(g[0] / g[2]) / (2 * WB_K),
    tint: -Math.log(g[1] / Math.sqrt(g[0] * g[2])) / WB_K
  }
}

/**
 * The average of the pixels that are most probably meant to be neutral: low in colour, neither
 * near black nor clipped, in linear light. Null when there are too few to go on.
 */
export function neutralAverage(img: Img): { rgb: [number, number, number]; share: number; ab: [number, number] } | null {
  const s = sample(img, 400_000)
  const lab = [0, 0, 0]
  // Two passes: first find how colourful the image is overall, then keep its least colourful pixels.
  const chroma = new Float32Array(s.w * s.h)
  const L = new Float32Array(s.w * s.h)
  for (let i = 0, p = 0; i < chroma.length; i++, p += 4) {
    rgbToLab(s.d[p], s.d[p + 1], s.d[p + 2], lab)
    chroma[i] = Math.hypot(lab[1], lab[2])
    L[i] = lab[0]
  }
  const mid = Array.from(chroma).filter((_, i) => L[i] > 15 && L[i] < 95)
  if (mid.length < 100) return null
  mid.sort((a, b) => a - b)
  // The least colourful fifth of the usable pixels, but never anything with real colour in it.
  const limit = Math.min(18, Math.max(4, mid[Math.floor(mid.length * 0.2)]))
  let r = 0
  let g = 0
  let b = 0
  let a = 0
  let bb = 0
  let n = 0
  for (let i = 0, p = 0; i < chroma.length; i++, p += 4) {
    if (L[i] <= 15 || L[i] >= 95 || chroma[i] > limit || s.d[p + 3] < 0.5) continue
    r += toLin(s.d[p])
    g += toLin(s.d[p + 1])
    b += toLin(s.d[p + 2])
    rgbToLab(s.d[p], s.d[p + 1], s.d[p + 2], lab)
    a += lab[1]
    bb += lab[2]
    n++
  }
  if (n < 50) return null
  return { rgb: [r / n, g / n, b / n], share: n / chroma.length, ab: [a / n, bb / n] }
}

/** Gains that make an average colour grey, normalised so overall brightness stays put. */
export function neutralGains(rgb: [number, number, number]): [number, number, number] {
  const y = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]
  const g: [number, number, number] = [y / Math.max(1e-6, rgb[0]), y / Math.max(1e-6, rgb[1]), y / Math.max(1e-6, rgb[2])]
  const k = 0.2126 * g[0] * rgb[0] + 0.7152 * g[1] * rgb[1] + 0.0722 * g[2] * rgb[2]
  return g.map((v) => (v * y) / Math.max(1e-6, k)) as [number, number, number]
}

/** Which way a cast leans, in words, from its Lab offset. */
function castWords(a: number, b: number): string {
  const parts: string[] = []
  if (Math.abs(b) >= 1.5) parts.push(b > 0 ? 'yellow (warm)' : 'blue (cool)')
  if (Math.abs(a) >= 1.5) parts.push(a > 0 ? 'magenta' : 'green')
  return parts.join(' and ')
}

// ------------------------------------------------------------------ the measurements

export function stats(img: Img): { mean: [number, number, number]; luma: number; clipHi: number; clipLo: number; n: number } {
  const s = sample(img)
  let r = 0
  let g = 0
  let b = 0
  let hi = 0
  let lo = 0
  const n = s.w * s.h
  for (let p = 0; p < s.d.length; p += 4) {
    r += s.d[p]
    g += s.d[p + 1]
    b += s.d[p + 2]
    if (s.d[p] >= 0.998 || s.d[p + 1] >= 0.998 || s.d[p + 2] >= 0.998) hi++
    if (s.d[p] <= 0.002 && s.d[p + 1] <= 0.002 && s.d[p + 2] <= 0.002) lo++
  }
  const mean: [number, number, number] = [r / n, g / n, b / n]
  return { mean, luma: luma(...mean), clipHi: hi, clipLo: lo, n }
}

/** What the cast is and what would remove it; one line, or a few for `full`. */
export function cast(img: Img): string {
  const n = neutralAverage(img)
  if (!n) return 'Cast: too few neutral-looking pixels to judge (the image is very colourful, very dark or very bright). Try neutral_point on something that should be grey.'
  const [a, b] = n.ab
  const strength = Math.hypot(a, b)
  if (strength < 1.5) return `Cast: none to speak of (greys within ${strength.toFixed(1)} of neutral, judged from ${pct(n.share, 1)} of the image).`
  const wb = gainsToWb(neutralGains(n.rgb))
  return (
    `Cast: greys lean ${castWords(a, b)} (a* ${a.toFixed(1)}, b* ${b.toFixed(1)}; judged from ${pct(n.share, 1)} of the image). ` +
    `white_balance temperature ${wb.temperature.toFixed(0)}, tint ${wb.tint.toFixed(0)} would neutralise it; auto_white_balance does the same in one step.`
  )
}

/** The line that follows every edit: averages, clipping, and any cast. */
export function summary(img: Img): string {
  const s = stats(img)
  return (
    `${img.w}×${img.h}. Averages r ${f2(s.mean[0])} g ${f2(s.mean[1])} b ${f2(s.mean[2])} (brightness ${f2(s.luma)}). ` +
    `Clipped: ${pct(s.clipHi, s.n)} highlights, ${pct(s.clipLo, s.n)} shadows.\n${cast(img)}`
  )
}

export function histogram(img: Img, r: Rect | null): string {
  const s = sample(r ? crop(img, r) : img)
  const n = s.w * s.h
  const names = ['r', 'g', 'b', 'luma']
  const planes: Float32Array[] = [0, 1, 2].map((c) => {
    const out = new Float32Array(n)
    for (let i = 0; i < n; i++) out[i] = s.d[i * 4 + c]
    return out
  })
  planes.push(lumaPlane(s))
  const lines = planes.map((plane, k) => {
    const bins = new Array<number>(16).fill(0)
    let hi = 0
    let lo = 0
    for (const v of plane) {
      bins[Math.min(15, Math.max(0, Math.floor(v * 16)))]++
      if (v >= 0.998) hi++
      if (v <= 0.002) lo++
    }
    const [p1, p50, p99] = percentiles(plane, [1, 50, 99])
    const bar = bins.map((c) => ' ▁▂▃▄▅▆▇█'[Math.min(8, Math.ceil((c / Math.max(...bins)) * 8))]).join('')
    return `${names[k].padEnd(4)} |${bar}| 1% ${f2(p1)} · median ${f2(p50)} · 99% ${f2(p99)} · clipped ${pct(lo, n)} low ${pct(hi, n)} high`
  })
  return `Histogram${r ? ` of ${rectText(r)}` : ''} (16 bins, black to white):\n${lines.join('\n')}`
}

export function pick(img: Img, r: Rect): string {
  let red = 0
  let g = 0
  let b = 0
  let a = 0
  for (let y = r.y; y < r.y + r.h; y++) {
    for (let x = r.x; x < r.x + r.w; x++) {
      const p = (y * img.w + x) * 4
      red += img.d[p]
      g += img.d[p + 1]
      b += img.d[p + 2]
      a += img.d[p + 3]
    }
  }
  const n = Math.max(1, r.w * r.h)
  const c = [red / n, g / n, b / n]
  const lab = [0, 0, 0]
  rgbToLab(c[0], c[1], c[2], lab)
  const what = r.w * r.h === 1 ? `pixel (${r.x}, ${r.y})` : `average of ${rectText(r)}`
  return (
    `Colour, ${what}: ${toHex(c[0], c[1], c[2])} · rgb ${c.map((v) => Math.round(v * 255)).join(', ')} · ` +
    `L*a*b* ${lab.map((v) => v.toFixed(1)).join(', ')}${a / n < 0.999 ? ` · opacity ${(a / n).toFixed(2)}` : ''}`
  )
}

/** Average colour error between two images of the same size (CIE76 delta E), and PSNR. */
export function difference(a: Img, b: Img): { deltaE: number; psnr: number; means: [number, number, number] } {
  const lab1 = [0, 0, 0]
  const lab2 = [0, 0, 0]
  let de = 0
  let se = 0
  const m = [0, 0, 0]
  const n = a.w * a.h
  for (let p = 0; p < a.d.length; p += 4) {
    rgbToLab(a.d[p], a.d[p + 1], a.d[p + 2], lab1)
    rgbToLab(b.d[p], b.d[p + 1], b.d[p + 2], lab2)
    de += Math.hypot(lab1[0] - lab2[0], lab1[1] - lab2[1], lab1[2] - lab2[2])
    for (let c = 0; c < 3; c++) {
      const d = Math.min(1, Math.max(0, a.d[p + c])) - Math.min(1, Math.max(0, b.d[p + c]))
      se += d * d
      m[c] += a.d[p + c] - b.d[p + c]
    }
  }
  const mse = se / (n * 3)
  return { deltaE: de / n, psnr: mse > 0 ? 10 * Math.log10(1 / mse) : Infinity, means: [m[0] / n, m[1] / n, m[2] / n] }
}

export function compareText(name: string, d: ReturnType<typeof difference>, sameScene: boolean): string {
  const verdict = d.deltaE < 1 ? 'indistinguishable' : d.deltaE < 2.5 ? 'very close' : d.deltaE < 6 ? 'noticeably different' : 'clearly different'
  return (
    `Compared with ${name}${sameScene ? '' : ' (different shapes, so compared after fitting both to the same size; read it as a rough guide)'}: ` +
    `average colour difference ${d.deltaE.toFixed(2)} delta E (${verdict}), PSNR ${Number.isFinite(d.psnr) ? d.psnr.toFixed(1) : '∞'} dB. ` +
    `This image is ${d.means.map((v, i) => `${'rgb'[i]} ${v >= 0 ? '+' : ''}${(v * 255).toFixed(1)}`).join(', ')} (0-255) against it on average.`
  )
}

/** The main colours, by a few rounds of k-means on a small copy. */
export function dominant(img: Img, k: number): string {
  const s = sample(img, 40_000)
  const n = s.w * s.h
  const lab = new Float32Array(n * 3)
  const t = [0, 0, 0]
  for (let i = 0; i < n; i++) {
    rgbToLab(s.d[i * 4], s.d[i * 4 + 1], s.d[i * 4 + 2], t)
    lab.set(t, i * 3)
  }
  // Starting centres spread through the image's own pixels, by brightness.
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => lab[a * 3] - lab[b * 3])
  const centres = Array.from({ length: k }, (_, j) => Array.from(lab.subarray(order[Math.floor(((j + 0.5) / k) * n)] * 3, order[Math.floor(((j + 0.5) / k) * n)] * 3 + 3)))
  const owner = new Int32Array(n)
  for (let round = 0; round < 12; round++) {
    const sums = centres.map(() => [0, 0, 0, 0])
    for (let i = 0; i < n; i++) {
      let best = 0
      let bd = Infinity
      for (let j = 0; j < k; j++) {
        const d = (lab[i * 3] - centres[j][0]) ** 2 + (lab[i * 3 + 1] - centres[j][1]) ** 2 + (lab[i * 3 + 2] - centres[j][2]) ** 2
        if (d < bd) {
          bd = d
          best = j
        }
      }
      owner[i] = best
      sums[best][0] += lab[i * 3]
      sums[best][1] += lab[i * 3 + 1]
      sums[best][2] += lab[i * 3 + 2]
      sums[best][3]++
    }
    for (let j = 0; j < k; j++) if (sums[j][3]) centres[j] = [sums[j][0] / sums[j][3], sums[j][1] / sums[j][3], sums[j][2] / sums[j][3]]
  }
  // Report each cluster by the average of its pixels' own colours, largest first.
  const groups = centres.map(() => ({ r: 0, g: 0, b: 0, n: 0 }))
  for (let i = 0; i < n; i++) {
    const g = groups[owner[i]]
    g.r += s.d[i * 4]
    g.g += s.d[i * 4 + 1]
    g.b += s.d[i * 4 + 2]
    g.n++
  }
  const rows = groups
    .filter((g) => g.n)
    .sort((a, b) => b.n - a.n)
    .map((g) => `${toHex(g.r / g.n, g.g / g.n, g.b / g.n)} ${pct(g.n, n)}`)
  return `Dominant colours: ${rows.join(' · ')}`
}

/** Variance of the Laplacian of brightness: higher is sharper. With a plain reading of it. */
export function sharpness(img: Img, r: Rect | null): string {
  const s = r ? crop(img, r) : img
  const L = lumaPlane(s)
  let sum = 0
  let sq = 0
  let n = 0
  for (let y = 1; y < s.h - 1; y += s.h > 2000 ? 2 : 1) {
    for (let x = 1; x < s.w - 1; x += s.w > 2000 ? 2 : 1) {
      const i = y * s.w + x
      const lap = L[i - 1] + L[i + 1] + L[i - s.w] + L[i + s.w] - 4 * L[i]
      sum += lap
      sq += lap * lap
      n++
    }
  }
  const v = n ? (sq / n - (sum / n) ** 2) * 1e4 : 0
  const words = v < 2 ? 'soft or out of focus' : v < 8 ? 'somewhat soft' : v < 30 ? 'reasonably sharp' : 'sharp'
  return `Sharpness${r ? ` of ${rectText(r)}` : ''}: ${v.toFixed(1)} (${words}; compare areas against each other rather than against fixed numbers).`
}

/** Noise, from the spread of fine detail in the flattest parts of the image, per channel. */
export function noise(img: Img, r: Rect | null): string {
  const s = r ? crop(img, r) : img
  const est: number[] = []
  for (let c = 0; c < 3; c++) {
    const res: number[] = []
    const step = Math.max(1, Math.floor(Math.sqrt((s.w * s.h) / 400_000)))
    for (let y = 1; y < s.h - 1; y += step) {
      for (let x = 1; x < s.w - 1; x += step) {
        const p = (y * s.w + x) * 4 + c
        // A pixel against the average of its four neighbours: little else but noise in a flat area.
        const around = (s.d[p - 4] + s.d[p + 4] + s.d[p - s.w * 4] + s.d[p + s.w * 4]) / 4
        res.push(Math.abs(s.d[p] - around))
      }
    }
    res.sort((a, b) => a - b)
    // The quieter half: edges and texture make the loud half.
    const quiet = res.slice(0, Math.floor(res.length / 2))
    const mad = quiet[Math.floor(quiet.length / 2)] ?? 0
    est.push(mad * 1.4826 * 1.25 * 255)
  }
  const worst = Math.max(...est)
  const words = worst < 1 ? 'clean' : worst < 2.5 ? 'slight noise' : worst < 6 ? 'visible noise' : 'heavy noise'
  return `Noise${r ? ` of ${rectText(r)}` : ''}: r ${est[0].toFixed(1)} g ${est[1].toFixed(1)} b ${est[2].toFixed(1)} (0-255 levels; ${words}${est[2] > est[1] * 1.4 ? ', mostly in blue, typical of low light' : ''}).`
}
