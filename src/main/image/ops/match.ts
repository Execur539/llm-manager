/**
 * match_reference: fit this image's colour and tone to another image in one call, so the model does
 * not have to nudge white balance, a colour matrix and curves back and forth by hand.
 *
 * Three ways:
 * - pixels: the two show the same scene (an edited copy, another frame, a scan of the same print).
 *   A 3x4 colour matrix in linear light is fitted between matching pixels by least squares, then a
 *   gentle tone curve per channel takes up what the matrix left behind.
 * - statistics: different scenes. The average and spread of lightness and of each colour axis
 *   (CIE Lab) are moved onto the reference's. Borrows the look, not the content.
 * - histogram: each channel's whole distribution reshaped to the reference's. The strongest match,
 *   and the readiest to shift colours in odd ways; for when statistics is not enough.
 *
 * What is fitted is written back into the step with `record`, so the session replays after a restart
 * without the reference file.
 */

import { type Img, clone, labToRgb, luma, resize, rgbToLab, shrink, toLin, toSrgb } from '../pixels'
import { type Args, OpError, amount, text } from '../args'
import { type Op, register, alias } from '../catalogue'

type Method = 'pixels' | 'statistics' | 'histogram'

interface Fitted {
  method: Method
  strength: number
  /** 3x4 row-major, linear light: [r g b 1] -> channel. */
  matrix?: number[]
  /** Three 65-sample curves over 0..1 (encoded), applied after the matrix. */
  curves?: number[][]
  /** Lab mean and spread of source and reference. */
  stats?: { sMean: number[]; sStd: number[]; rMean: number[]; rStd: number[] }
  /** Three 256-entry channel maps (encoded value in, out), 0..1. */
  tables?: number[][]
}

// ------------------------------------------------------------------ small helpers

/** A copy of an image at most `long` px on the long side, for fitting. */
function small(img: Img, long = 180): Img {
  const f = long / Math.max(img.w, img.h)
  if (f >= 1) return img
  return shrink(img, Math.max(8, Math.round(img.w * f)), Math.max(8, Math.round(img.h * f)))
}

/** Read a 65-sample curve at x in 0..1 with linear interpolation. */
function sampleCurve(c: number[], x: number): number {
  if (x <= 0) return c[0]
  if (x >= 1) return c[c.length - 1]
  const f = x * (c.length - 1)
  const i = f | 0
  return c[i] + (c[i + 1] - c[i]) * (f - i)
}

/** Solve a small linear system A x = b by Gaussian elimination with partial pivoting. */
function solve(A: number[][], b: number[]): number[] {
  const n = b.length
  const m = A.map((row, i) => [...row, b[i]])
  for (let col = 0; col < n; col++) {
    let piv = col
    for (let r = col + 1; r < n; r++) if (Math.abs(m[r][col]) > Math.abs(m[piv][col])) piv = r
    if (Math.abs(m[piv][col]) < 1e-12) continue
    ;[m[col], m[piv]] = [m[piv], m[col]]
    const d = m[col][col]
    for (let c = col; c <= n; c++) m[col][c] /= d
    for (let r = 0; r < n; r++) {
      if (r === col) continue
      const k = m[r][col]
      if (!k) continue
      for (let c = col; c <= n; c++) m[r][c] -= k * m[col][c]
    }
  }
  return m.map((row) => row[n])
}

/** Mean and standard deviation of a set of values. */
function meanStd(v: Float64Array, n: number): [number, number] {
  let s = 0
  for (let i = 0; i < n; i++) s += v[i]
  const mean = s / n
  let q = 0
  for (let i = 0; i < n; i++) q += (v[i] - mean) * (v[i] - mean)
  return [mean, Math.sqrt(q / n) || 1e-4]
}

// ------------------------------------------------------------------ fitting

/** A colour matrix (linear light) and tone curves that carry `src` onto `ref`, both same-size small. */
function fitPixels(src: Img, ref: Img): { matrix: number[]; curves: number[][] } {
  const n = src.w * src.h
  // Normal equations for each output channel: (S^T S) w = S^T r, S rows = [r, g, b, 1] in linear light.
  const A: number[][] = Array.from({ length: 4 }, () => new Array<number>(4).fill(0))
  const B: number[][] = Array.from({ length: 4 }, () => new Array<number>(3).fill(0))
  const s = [0, 0, 0, 1]
  for (let p = 0; p < n * 4; p += 4) {
    s[0] = toLin(src.d[p])
    s[1] = toLin(src.d[p + 1])
    s[2] = toLin(src.d[p + 2])
    const r = [toLin(ref.d[p]), toLin(ref.d[p + 1]), toLin(ref.d[p + 2])]
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) A[i][j] += s[i] * s[j]
      for (let c = 0; c < 3; c++) B[i][c] += s[i] * r[c]
    }
  }
  // A small ridge term keeps the fit stable on near-flat images.
  for (let i = 0; i < 4; i++) A[i][i] += 1e-4 * (A[i][i] || 1)
  const matrix: number[] = []
  for (let c = 0; c < 3; c++) {
    const w = solve(A.map((row) => [...row]), [B[0][c], B[1][c], B[2][c], B[3][c]])
    matrix.push(w[0], w[1], w[2], w[3])
  }
  // Per-channel tone curve on what the matrix left: bin the matrixed value against the target.
  const BINS = 24
  const curves: number[][] = []
  for (let c = 0; c < 3; c++) {
    const sumY = new Float64Array(BINS)
    const cnt = new Float64Array(BINS)
    for (let p = 0, i = 0; i < n; i++, p += 4) {
      const r = toLin(src.d[p])
      const g = toLin(src.d[p + 1])
      const b = toLin(src.d[p + 2])
      const m = matrix.slice(c * 4, c * 4 + 4)
      const enc = Math.min(1, Math.max(0, toSrgb(m[0] * r + m[1] * g + m[2] * b + m[3])))
      const bin = Math.min(BINS - 1, Math.floor(enc * BINS))
      sumY[bin] += ref.d[p + c]
      cnt[bin] += 1
      // Also carry the matrixed x as the bin centre reference.
    }
    // Points where a bin has support; anchor the ends.
    const pts: [number, number][] = []
    for (let bin = 0; bin < BINS; bin++) if (cnt[bin] > n / (BINS * 8)) pts.push([(bin + 0.5) / BINS, sumY[bin] / cnt[bin]])
    curves.push(buildCurve(pts))
  }
  return { matrix, curves }
}

/** A 65-sample monotone-ish curve through points, clamped, with straight ends. */
function buildCurve(pts: [number, number][]): number[] {
  const out = new Array<number>(65)
  if (pts.length < 2) {
    for (let i = 0; i <= 64; i++) out[i] = i / 64
    return out
  }
  pts.sort((a, b) => a[0] - b[0])
  for (let i = 0; i <= 64; i++) {
    const x = i / 64
    if (x <= pts[0][0]) {
      out[i] = pts[0][1] + (x - pts[0][0]) * ((pts[1][1] - pts[0][1]) / (pts[1][0] - pts[0][0] || 1))
    } else if (x >= pts[pts.length - 1][0]) {
      const a = pts[pts.length - 2]
      const b = pts[pts.length - 1]
      out[i] = b[1] + (x - b[0]) * ((b[1] - a[1]) / (b[0] - a[0] || 1))
    } else {
      let j = 0
      while (j < pts.length - 2 && x > pts[j + 1][0]) j++
      const t = (x - pts[j][0]) / (pts[j + 1][0] - pts[j][0] || 1)
      out[i] = pts[j][1] + (pts[j + 1][1] - pts[j][1]) * t
    }
    out[i] = Math.min(1.2, Math.max(-0.2, out[i]))
  }
  return out
}

/** Lab mean and spread of a small image. */
function fitStats(src: Img, ref: Img): Fitted['stats'] {
  const of = (img: Img): { mean: number[]; std: number[] } => {
    const n = img.w * img.h
    const L = new Float64Array(n)
    const a = new Float64Array(n)
    const b = new Float64Array(n)
    const lab = [0, 0, 0]
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      rgbToLab(img.d[p], img.d[p + 1], img.d[p + 2], lab)
      L[i] = lab[0]
      a[i] = lab[1]
      b[i] = lab[2]
    }
    const [lm, ls] = meanStd(L, n)
    const [am, as] = meanStd(a, n)
    const [bm, bs] = meanStd(b, n)
    return { mean: [lm, am, bm], std: [ls, as, bs] }
  }
  const s = of(src)
  const r = of(ref)
  return { sMean: s.mean, sStd: s.std, rMean: r.mean, rStd: r.std }
}

/** Per-channel histogram-matching tables (encoded 0..1 in, 0..1 out). */
function fitHistogram(src: Img, ref: Img): number[][] {
  const LV = 256
  const cdf = (img: Img, c: number): Float64Array => {
    const h = new Float64Array(LV)
    const n = img.w * img.h
    for (let i = 0, p = c; i < n; i++, p += 4) h[Math.min(LV - 1, Math.max(0, Math.round(Math.min(1, Math.max(0, img.d[p])) * (LV - 1))))]++
    for (let i = 1; i < LV; i++) h[i] += h[i - 1]
    for (let i = 0; i < LV; i++) h[i] /= h[LV - 1] || 1
    return h
  }
  const tables: number[][] = []
  for (let c = 0; c < 3; c++) {
    const cs = cdf(src, c)
    const cr = cdf(ref, c)
    const table = new Array<number>(LV)
    let j = 0
    for (let i = 0; i < LV; i++) {
      while (j < LV - 1 && cr[j] < cs[i]) j++
      table[i] = j / (LV - 1)
    }
    tables.push(table)
  }
  return tables
}

/** Correlation of two same-size images' brightness: how likely they are the same scene. */
function correlation(a: Img, b: Img): number {
  const n = a.w * a.h
  const la = new Float64Array(n)
  const lb = new Float64Array(n)
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    la[i] = luma(a.d[p], a.d[p + 1], a.d[p + 2])
    lb[i] = luma(b.d[p], b.d[p + 1], b.d[p + 2])
  }
  const [ma] = meanStd(la, n)
  const [mb] = meanStd(lb, n)
  let cov = 0
  let va = 0
  let vb = 0
  for (let i = 0; i < n; i++) {
    cov += (la[i] - ma) * (lb[i] - mb)
    va += (la[i] - ma) ** 2
    vb += (lb[i] - mb) ** 2
  }
  return cov / (Math.sqrt(va * vb) || 1e-6)
}

// ------------------------------------------------------------------ applying

function applyMatrix(img: Img, m: number[], curves: number[][] | undefined, strength: number): void {
  for (let p = 0; p < img.d.length; p += 4) {
    const r = toLin(img.d[p])
    const g = toLin(img.d[p + 1])
    const b = toLin(img.d[p + 2])
    for (let c = 0; c < 3; c++) {
      let enc = toSrgb(m[c * 4] * r + m[c * 4 + 1] * g + m[c * 4 + 2] * b + m[c * 4 + 3])
      if (curves) enc = sampleCurve(curves[c], Math.min(1, Math.max(0, enc)))
      img.d[p + c] = img.d[p + c] + (enc - img.d[p + c]) * strength
    }
  }
}

function applyStats(img: Img, s: NonNullable<Fitted['stats']>, strength: number): void {
  const lab = [0, 0, 0]
  const out = [0, 0, 0]
  for (let p = 0; p < img.d.length; p += 4) {
    rgbToLab(img.d[p], img.d[p + 1], img.d[p + 2], lab)
    for (let c = 0; c < 3; c++) lab[c] = (lab[c] - s.sMean[c]) * (s.rStd[c] / s.sStd[c]) + s.rMean[c]
    labToRgb(lab[0], lab[1], lab[2], out)
    for (let c = 0; c < 3; c++) img.d[p + c] = img.d[p + c] + (out[c] - img.d[p + c]) * strength
  }
}

function applyTables(img: Img, tables: number[][], strength: number): void {
  for (let p = 0; p < img.d.length; p += 4) {
    for (let c = 0; c < 3; c++) {
      const v = Math.min(1, Math.max(0, img.d[p + c]))
      const f = v * (tables[c].length - 1)
      const i = f | 0
      const t = tables[c]
      const mapped = i >= t.length - 1 ? t[t.length - 1] : t[i] + (t[i + 1] - t[i]) * (f - i)
      img.d[p + c] = img.d[p + c] + (mapped - img.d[p + c]) * strength
    }
  }
}

function applyFitted(img: Img, f: Fitted): void {
  if (f.method === 'pixels' && f.matrix) applyMatrix(img, f.matrix, f.curves, f.strength)
  else if (f.method === 'statistics' && f.stats) applyStats(img, f.stats, f.strength)
  else if (f.method === 'histogram' && f.tables) applyTables(img, f.tables, f.strength)
}

// ------------------------------------------------------------------ the operation

const matchReference: Op = {
  name: 'match_reference',
  group: 'colour',
  summary: 'fit this image\'s colour and tone to another image (same scene, overall look, or exactly)',
  params: [
    'reference: the image to match, a file path (required the first time)',
    'method: "auto" (pick for you), "pixels" (same scene: a precise colour+tone fit), "statistics" (different scenes: match the overall look) or "histogram" (match each channel exactly) (auto)',
    'strength: 0 to 100, how far to go towards the reference (100)',
    'region, feather, mix also apply'
  ],
  example: { reference: 'target.jpg', method: 'auto' },
  async run(img, a, ctx) {
    // A replay (or a repeat) carries the fitted result, so no file is needed.
    const pre = (a._fit ?? a.fit) as Fitted | undefined
    if (pre && (pre.matrix || pre.stats || pre.tables)) {
      applyFitted(img, pre)
      return
    }

    const file = text(a, 'reference', text(a, 'with', text(a, 'to', text(a, 'path'))))
    if (!file) throw new OpError('match_reference needs reference: the image file to match')
    const strength = Math.min(1, Math.max(0, Math.abs(a.strength != null ? amount(a, 'strength', 1) : 1)))
    const ref = await ctx.load(file)

    let method = text(a, 'method', 'auto').toLowerCase().replace(/[\s-]/g, '_') as Method | 'auto'

    // For the pixel fit the two must line up, so the reference is resized to this image's shape.
    const srcS = small(img)
    const refAligned = ref.w === img.w && ref.h === img.h ? ref : resize(ref, img.w, img.h)
    const refS = small(refAligned, Math.max(srcS.w, srcS.h))
    const refSized = refS.w === srcS.w && refS.h === srcS.h ? refS : resize(refS, srcS.w, srcS.h)

    if (method === 'auto') {
      const sameShape = Math.abs(ref.w / ref.h - img.w / img.h) < 0.02
      const corr = sameShape ? correlation(srcS, refSized) : 0
      method = corr > 0.75 ? 'pixels' : 'statistics'
      ctx.note(`match_reference: ${method === 'pixels' ? `the two look like the same scene (brightness correlation ${corr.toFixed(2)})` : 'the two look like different scenes'}, so used the ${method} method.`)
    }

    const fitted: Fitted = { method: method as Method, strength }
    if (method === 'pixels') {
      const { matrix, curves } = fitPixels(srcS, refSized)
      fitted.matrix = matrix
      fitted.curves = curves
    } else if (method === 'histogram') {
      fitted.tables = fitHistogram(small(img, 256), small(refAligned, 256))
    } else {
      fitted.method = 'statistics'
      fitted.stats = fitStats(srcS, small(ref, 180))
    }

    applyFitted(img, fitted)
    // Store the fitted form in place of the file path, so a later replay needs no reference.
    ctx.record({ op: 'match_reference', _fit: fitted, ...(a.region != null ? { region: a.region } : {}), ...(a.feather != null ? { feather: a.feather } : {}), ...(a.mix != null ? { mix: a.mix } : {}) })
    if (method === 'pixels') {
      // How close it came: average Lab difference on the small pair, before and after.
      const check = clone(srcS)
      applyFitted(check, fitted)
      const lab1 = [0, 0, 0]
      const lab2 = [0, 0, 0]
      let de = 0
      for (let p = 0; p < check.d.length; p += 4) {
        rgbToLab(check.d[p], check.d[p + 1], check.d[p + 2], lab1)
        rgbToLab(refSized.d[p], refSized.d[p + 1], refSized.d[p + 2], lab2)
        de += Math.hypot(lab1[0] - lab2[0], lab1[1] - lab2[1], lab1[2] - lab2[2])
      }
      de /= check.w * check.h
      ctx.note(`match_reference: fitted to within ${de.toFixed(1)} delta E of ${file.split(/[\\/]/).pop()} on average${de < 2.5 ? ' (a very close match)' : de < 6 ? '' : ' (the scenes may differ too much for the pixel method; try statistics)'}.`)
    } else {
      ctx.note(`match_reference (${method}): matched the ${method === 'histogram' ? 'channel distributions' : 'overall colour and tone'} of ${file.split(/[\\/]/).pop()}.`)
    }
  }
}

register([matchReference])
alias('match', 'match_reference')
alias('match_colour', 'match_reference')
alias('colour_transfer', 'match_reference')
alias('match_to_reference', 'match_reference')

export const _matchTest = { fitPixels, fitStats, fitHistogram, correlation, applyFitted, small, buildCurve }
