/**
 * Several images at once: collage and grids, side-by-side compares, exposure and focus merges,
 * averaging, a simple panorama stitch, and a difference map. Each loads the other images from disk,
 * makes one new image, and that becomes the document.
 */

import { type Img, clone, lumaPlane, make, resize, rgbToLab, toLin, toSrgb } from '../pixels'
import { type Args, OpError, num, text } from '../args'
import { type Ctx, type Op, register, alias } from '../catalogue'
import { blurImg, sobel } from './common'
import { parseColor } from '../pixels'

async function others(ctx: Ctx, a: Args): Promise<Img[]> {
  const list = (a.images ?? a.with ?? a.paths) as unknown
  const paths = Array.isArray(list) ? list.map(String) : typeof list === 'string' ? [list] : []
  if (!paths.length) throw new OpError('this needs images: a list of other image files (besides the one already open)')
  return Promise.all(paths.map((p) => ctx.load(p)))
}

/** All images at the current one's size (so a per-pixel merge lines up). */
function sized(base: Img, rest: Img[]): Img[] {
  return [base, ...rest].map((im) => (im.w === base.w && im.h === base.h ? im : resize(im, base.w, base.h)))
}

const collage: Op = {
  name: 'collage',
  group: 'multi',
  summary: 'arrange this image and others in a grid',
  params: [
    'images: the other image files (required)',
    'columns: how many across (auto, roughly square)',
    'gap: pixels between cells (8)',
    'background: the gap colour ("#ffffff")',
    'cell: "fit" (whole image shown, letterboxed) or "fill" (fill the cell, cropping) (fit)',
    'cell_size: each cell\'s size in pixels (the first image\'s size)'
  ],
  example: { images: ['b.jpg', 'c.jpg', 'd.jpg'], columns: 2 },
  async run(img, a, ctx) {
    const all = [img, ...(await others(ctx, a))]
    const n = all.length
    const cols = Math.max(1, Math.round(num(a, 'columns', Math.ceil(Math.sqrt(n)), 1, n)))
    const rows = Math.ceil(n / cols)
    const gap = num(a, 'gap', 8, 0)
    const cw = Math.round(num(a, 'cell_size', img.w, 1))
    const ch = Math.round(num(a, 'cell_height', Math.round((cw * img.h) / img.w), 1))
    const bg = parseColor(a.background ?? a.color ?? '#ffffff', [1, 1, 1, 1])
    const fill = text(a, 'cell', 'fit').toLowerCase() === 'fill'
    const out = make(cols * cw + (cols + 1) * gap, rows * ch + (rows + 1) * gap)
    for (let p = 0; p < out.d.length; p += 4) out.d.set(bg, p)
    all.forEach((im, i) => {
      const cx = gap + (i % cols) * (cw + gap)
      const cy = gap + Math.floor(i / cols) * (ch + gap)
      const f = fill ? Math.max(cw / im.w, ch / im.h) : Math.min(cw / im.w, ch / im.h)
      const rsz = resize(im, Math.max(1, Math.round(im.w * f)), Math.max(1, Math.round(im.h * f)))
      const ox = cx + Math.round((cw - rsz.w) / 2)
      const oy = cy + Math.round((ch - rsz.h) / 2)
      for (let y = 0; y < rsz.h; y++) { const ty = oy + y; if (ty < cy || ty >= cy + ch || ty < 0 || ty >= out.h) continue; for (let x = 0; x < rsz.w; x++) { const tx = ox + x; if (tx < cx || tx >= cx + cw || tx < 0 || tx >= out.w) continue; out.d.set(rsz.d.subarray((y * rsz.w + x) * 4, (y * rsz.w + x) * 4 + 4), (ty * out.w + tx) * 4) } }
    })
    ctx.note(`collage: ${n} images in a ${cols}×${rows} grid.`)
    return out
  }
}

const sideBySide: Op = {
  name: 'side_by_side',
  group: 'multi',
  summary: 'put this image next to another for comparison',
  params: ['images: one other image (required)', 'direction: "horizontal" or "vertical" (horizontal)', 'gap: pixels (4)', 'match_height: scale the second to match (true)'],
  example: { images: ['edited.jpg'] },
  async run(img, a, ctx) {
    const [b] = await others(ctx, a)
    const horiz = !text(a, 'direction', 'horizontal').toLowerCase().startsWith('v')
    const gap = num(a, 'gap', 4, 0)
    let second = b
    if (a.match_height == null || a.match_height === true || a.match_height === 'true') second = horiz ? resize(b, Math.round((b.w * img.h) / b.h), img.h) : resize(b, img.w, Math.round((b.h * img.w) / b.w))
    const out = horiz ? make(img.w + gap + second.w, Math.max(img.h, second.h)) : make(Math.max(img.w, second.w), img.h + gap + second.h)
    blit(out, img, 0, 0)
    blit(out, second, horiz ? img.w + gap : 0, horiz ? 0 : img.h + gap)
    void ctx
    return out
  }
}

function blit(dst: Img, src: Img, ox: number, oy: number): void {
  for (let y = 0; y < src.h; y++) { const ty = oy + y; if (ty < 0 || ty >= dst.h) continue; for (let x = 0; x < src.w; x++) { const tx = ox + x; if (tx < 0 || tx >= dst.w) continue; dst.d.set(src.d.subarray((y * src.w + x) * 4, (y * src.w + x) * 4 + 4), (ty * dst.w + tx) * 4) } }
}

const average: Op = {
  name: 'average',
  group: 'multi',
  summary: 'average several shots of the same scene (cuts noise, or makes long-exposure crowds vanish)',
  params: ['images: the other shots (required)', 'mode: "mean" or "median" (mean)'],
  example: { images: ['2.jpg', '3.jpg', '4.jpg'] },
  async run(img, a, ctx) {
    const all = sized(img, await others(ctx, a))
    const out = make(img.w, img.h)
    const median = text(a, 'mode', 'mean').toLowerCase() === 'median'
    const vals: number[] = []
    for (let p = 0; p < out.d.length; p += 4) {
      for (let c = 0; c < 4; c++) {
        if (median) { vals.length = 0; for (const im of all) vals.push(im.d[p + c]); vals.sort((x, y) => x - y); out.d[p + c] = vals[vals.length >> 1] }
        else { let s = 0; for (const im of all) s += c < 3 ? toLin(im.d[p + c]) : im.d[p + c]; out.d[p + c] = c < 3 ? toSrgb(s / all.length) : s / all.length }
      }
    }
    ctx.note(`average: combined ${all.length} images (${median ? 'median' : 'mean'}).`)
    return out
  }
}

const hdrMerge: Op = {
  name: 'hdr_merge',
  group: 'multi',
  summary: 'merge bracketed exposures into one well-exposed image',
  params: ['images: the other exposures of the same scene (required)', 'tone_map: compress the result back into range (true)'],
  example: { images: ['under.jpg', 'over.jpg'] },
  async run(img, a, ctx) {
    const all = sized(img, await others(ctx, a))
    const out = make(img.w, img.h)
    // Weight each pixel by how well-exposed it is (a hat function on brightness), merge in linear light.
    for (let p = 0; p < out.d.length; p += 4) {
      let wr = 0
      let wg = 0
      let wb = 0
      let sr = 0
      let sg = 0
      let sb = 0
      for (const im of all) {
        const L = 0.2126 * im.d[p] + 0.7152 * im.d[p + 1] + 0.0722 * im.d[p + 2]
        const w = Math.exp(-((L - 0.5) * (L - 0.5)) / 0.08) + 1e-3
        wr += w; wg += w; wb += w
        sr += toLin(im.d[p]) * w
        sg += toLin(im.d[p + 1]) * w
        sb += toLin(im.d[p + 2]) * w
      }
      out.d[p] = toSrgb(sr / wr)
      out.d[p + 1] = toSrgb(sg / wg)
      out.d[p + 2] = toSrgb(sb / wb)
      out.d[p + 3] = 1
    }
    ctx.note(`hdr_merge: merged ${all.length} exposures.${a.tone_map === false ? '' : ' Apply tone_map if highlights still clip.'}`)
    return out
  }
}

const focusStack: Op = {
  name: 'focus_stack',
  group: 'multi',
  summary: 'combine shots focused at different distances into one sharp-throughout image',
  params: ['images: the other focus shots of the same scene (required)', 'radius: how large an area to judge sharpness over (6)'],
  example: { images: ['f2.jpg', 'f3.jpg'] },
  async run(img, a, ctx) {
    const all = sized(img, await others(ctx, a))
    const radius = num(a, 'radius', 6, 1, 60)
    // Sharpness per image = blurred magnitude of its edges; take each pixel from the sharpest.
    const sharp = all.map((im) => { const e = sobel(im); const s = make(im.w, im.h); for (let i = 0; i < e.length; i++) s.d[i * 4] = e[i]; const b = blurImg(s, radius); return b })
    const out = make(img.w, img.h)
    for (let i = 0, p = 0; i < img.w * img.h; i++, p += 4) {
      let best = 0
      let bi = 0
      for (let k = 0; k < all.length; k++) if (sharp[k].d[p] > best) { best = sharp[k].d[p]; bi = k }
      out.d.set(all[bi].d.subarray(p, p + 4), p)
    }
    ctx.note(`focus_stack: combined ${all.length} images, taking each area from the sharpest.`)
    return out
  }
}

const panorama: Op = {
  name: 'panorama',
  group: 'multi',
  summary: 'stitch overlapping photos into a wide panorama (translation-aligned, blended)',
  params: ['images: the next photos, left to right (required)', 'direction: "horizontal" or "vertical" (horizontal)'],
  example: { images: ['pan2.jpg', 'pan3.jpg'] },
  async run(img, a, ctx) {
    const horiz = !text(a, 'direction', 'horizontal').toLowerCase().startsWith('v')
    let acc = clone(img)
    for (const next of await others(ctx, a)) acc = horiz ? stitchH(acc, next) : stitchV(acc, next)
    ctx.note('panorama: stitched by matching the overlap. For big rotations or parallax, the seams may not be perfect.')
    return acc
  }
}

/** Find the horizontal overlap of B over the right of A by lowest luminance difference, then feather. */
function stitchH(a: Img, b: Img): Img {
  const h = Math.min(a.h, b.h)
  const La = lumaPlane(a)
  const Lb = lumaPlane(b)
  const maxOver = Math.min(a.w, b.w) - 2
  const minOver = Math.max(8, Math.floor(Math.min(a.w, b.w) * 0.1))
  let bestOver = minOver
  let bestCost = Infinity
  let bestDy = 0
  for (let over = minOver; over < maxOver; over += Math.max(1, Math.floor(maxOver / 120))) {
    for (let dy = -6; dy <= 6; dy += 2) {
      let cost = 0
      let n = 0
      for (let y = 10; y < h - 10; y += 3) {
        const by = y + dy
        if (by < 0 || by >= b.h) continue
        for (let x = 0; x < over; x += 3) { cost += Math.abs(La[y * a.w + (a.w - over + x)] - Lb[by * b.w + x]); n++ }
      }
      cost /= n || 1
      if (cost < bestCost) { bestCost = cost; bestOver = over; bestDy = dy }
    }
  }
  const W = a.w + b.w - bestOver
  const H = Math.max(a.h, b.h + Math.abs(bestDy))
  const yOffB = bestDy < 0 ? -bestDy : 0
  const yOffA = bestDy > 0 ? bestDy : 0
  const out = make(W, H)
  blit(out, a, 0, yOffA)
  // Feather the overlap.
  for (let y = 0; y < b.h; y++) { const ty = y + yOffB; if (ty < 0 || ty >= H) continue; for (let x = 0; x < b.w; x++) { const tx = a.w - bestOver + x; if (tx < 0 || tx >= W) continue; const t = x < bestOver ? x / bestOver : 1; const dp = (ty * W + tx) * 4; const sp = (y * b.w + x) * 4; if (out.d[dp + 3] <= 0) { out.d.set(b.d.subarray(sp, sp + 4), dp); continue } for (let c = 0; c < 4; c++) out.d[dp + c] = out.d[dp + c] * (1 - t) + b.d[sp + c] * t } }
  return out
}
function stitchV(a: Img, b: Img): Img {
  // Transpose, stitch horizontally, transpose back.
  const t = (im: Img): Img => { const o = make(im.h, im.w); for (let y = 0; y < im.h; y++) for (let x = 0; x < im.w; x++) o.d.set(im.d.subarray((y * im.w + x) * 4, (y * im.w + x) * 4 + 4), (x * im.h + y) * 4); return o }
  return t(stitchH(t(a), t(b)))
}

const differenceMap: Op = {
  name: 'difference_map',
  group: 'multi',
  summary: 'show where two images differ, as a heatmap',
  params: ['images: one other image (required)', 'amplify: 1 to 20, how much to exaggerate small differences (4)', 'mode: "heatmap" or "grey" (heatmap)'],
  example: { images: ['other.jpg'], amplify: 6 },
  async run(img, a, ctx) {
    const [b0] = await others(ctx, a)
    const b = b0.w === img.w && b0.h === img.h ? b0 : resize(b0, img.w, img.h)
    const amp = num(a, 'amplify', 4, 1, 50)
    const heat = text(a, 'mode', 'heatmap').toLowerCase() !== 'grey'
    const out = make(img.w, img.h)
    const lab1 = [0, 0, 0]
    const lab2 = [0, 0, 0]
    let total = 0
    for (let p = 0; p < out.d.length; p += 4) {
      rgbToLab(img.d[p], img.d[p + 1], img.d[p + 2], lab1)
      rgbToLab(b.d[p], b.d[p + 1], b.d[p + 2], lab2)
      const d = Math.min(1, (Math.hypot(lab1[0] - lab2[0], lab1[1] - lab2[1], lab1[2] - lab2[2]) / 100) * amp)
      total += d
      if (heat) { out.d[p] = Math.min(1, d * 2); out.d[p + 1] = d < 0.5 ? d * 2 : 2 - d * 2; out.d[p + 2] = Math.max(0, 1 - d * 2) }
      else { out.d[p] = out.d[p + 1] = out.d[p + 2] = d }
      out.d[p + 3] = 1
    }
    ctx.note(`difference_map: average difference ${((total / (img.w * img.h)) * 100).toFixed(1)}% (brighter/redder = more changed).`)
    return out
  }
}

register([collage, sideBySide, average, hdrMerge, focusStack, panorama, differenceMap])
alias('grid', 'collage')
alias('montage', 'collage')
alias('compare', 'side_by_side')
alias('stack_average', 'average')
alias('mean_stack', 'average')
alias('hdr', 'hdr_merge')
alias('exposure_merge', 'hdr_merge')
alias('focus_merge', 'focus_stack')
alias('stitch', 'panorama')
alias('diff_map', 'difference_map')

