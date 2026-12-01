/**
 * Measurements as operations: they read the image, add lines to the reply, and are not recorded
 * as steps. The maths is in ../measure.ts.
 */

import { type Img, resize } from '../pixels'
import { OpError, num, point, region, text } from '../args'
import { type Op, register, alias } from '../catalogue'
import * as m from '../measure'

const areaParam = 'region: an area to measure instead of the whole image: [x, y, w, h], a name or grid cells'

const info: Op = {
  name: 'info',
  group: 'measure',
  summary: 'size, source file, format and bit depth, steps so far',
  params: [],
  measure: true,
  run(img, _a, ctx) {
    ctx.note(`Info: ${img.w}×${img.h} (${((img.w * img.h) / 1e6).toFixed(1)} MP). ${ctx.describe()}`)
  }
}

const histogram: Op = {
  name: 'histogram',
  group: 'measure',
  summary: 'per-channel distribution, percentiles and clipping',
  params: [areaParam],
  measure: true,
  run(img, a, ctx) {
    ctx.note(m.histogram(img, a.region != null ? region(a.region, img) : null))
  }
}

const pick: Op = {
  name: 'pick',
  group: 'measure',
  summary: 'the colour at a point or the average of an area (hex, 0-255, Lab)',
  params: ['at: a point [x, y], an area, a grid cell, or a list of these (required)'],
  example: { at: ['C4', [0.8, 0.2]] },
  measure: true,
  run(img, a, ctx) {
    const v = a.at ?? a.point ?? a.region
    if (v == null) throw new OpError('pick needs at: a point or area')
    // A list of places, unless it is itself one point or one [x, y, w, h].
    const list = Array.isArray(v) && !v.every((e) => typeof e === 'number' || (typeof e === 'string' && /^[\d.]+%?$/.test(e))) ? v : [v]
    for (const one of list) {
      const isArea = typeof one === 'string' || (Array.isArray(one) && one.length === 4) || (typeof one === 'object' && one !== null && !Array.isArray(one) && ('w' in one || 'box' in one))
      if (isArea) {
        const r = region(one, img, null)
        if (r && r.w && r.h) {
          ctx.note(m.pick(img, r))
          continue
        }
      }
      const p = point(one, img)
      if (!p) throw new OpError(`pick could not read ${JSON.stringify(one)} as a point or area`)
      ctx.note(m.pick(img, { x: Math.min(img.w - 1, Math.max(0, p[0])), y: Math.min(img.h - 1, Math.max(0, p[1])), w: 1, h: 1 }))
    }
  }
}

const cast: Op = {
  name: 'cast',
  group: 'measure',
  summary: 'whether the greys lean a colour, and the white_balance that would fix it',
  params: [areaParam],
  measure: true,
  run(img, a, ctx) {
    ctx.note(m.cast(a.region != null ? m.crop(img, region(a.region, img)!) : img))
  }
}

const compare: Op = {
  name: 'compare',
  group: 'measure',
  summary: 'colour difference (delta E) and PSNR against the original, this call\'s start, or a file',
  params: ['with: "original", "before" (the image as this call began) or a file path ("original")', areaParam],
  example: { with: 'original' },
  measure: true,
  async run(img, a, ctx) {
    const w = text(a, 'with', text(a, 'reference', 'original'))
    let other: Img = w === 'original' ? ctx.original() : w === 'before' ? ctx.before() : await ctx.load(w)
    const same = other.w === img.w && other.h === img.h
    const sameShape = Math.abs(other.w / other.h - img.w / img.h) < 0.01
    if (!same) other = resize(other, img.w, img.h)
    let x = img
    if (a.region != null) {
      const r = region(a.region, img)!
      x = m.crop(img, r)
      other = m.crop(other, r)
    }
    const [sa, sb] = [m.sample(x, 1_000_000), m.sample(other, 1_000_000)]
    ctx.note(m.compareText(w, m.difference(sa, sb.w === sa.w && sb.h === sa.h ? sb : resize(sb, sa.w, sa.h)), same || sameShape))
  }
}

const dominant: Op = {
  name: 'dominant',
  group: 'measure',
  summary: 'the main colours and how much of the image each covers',
  params: ['count: 2 to 12 (6)', areaParam],
  measure: true,
  run(img, a, ctx) {
    const src = a.region != null ? m.crop(img, region(a.region, img)!) : img
    ctx.note(m.dominant(src, Math.round(num(a, 'count', 6, 2, 12))))
  }
}

const sharpness: Op = {
  name: 'sharpness',
  group: 'measure',
  summary: 'how sharp an area is; compare areas to find the focus',
  params: [areaParam],
  measure: true,
  run(img, a, ctx) {
    ctx.note(m.sharpness(img, a.region != null ? region(a.region, img) : null))
  }
}

const noise: Op = {
  name: 'noise',
  group: 'measure',
  summary: 'noise level per channel, in 0-255 levels',
  params: [areaParam],
  measure: true,
  run(img, a, ctx) {
    ctx.note(m.noise(img, a.region != null ? region(a.region, img) : null))
  }
}

register([info, histogram, pick, cast, compare, dominant, sharpness, noise])
alias('colour_picker', 'pick')
alias('eyedropper', 'pick')
alias('stats', 'histogram')
alias('colours', 'dominant')
alias('diff', 'compare')
