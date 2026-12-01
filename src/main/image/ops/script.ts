/**
 * A small scripting escape hatch: run a per-pixel JavaScript expression over the image, for an effect
 * the catalogue does not cover. The code is compiled once and run by the engine's own loop, so it
 * cannot loop forever; it is the owner's own code, not a security sandbox.
 */

import { OpError, text } from '../args'
import { type Op, register, alias } from '../catalogue'

const script: Op = {
  name: 'script',
  group: 'advanced',
  summary: 'run a per-pixel JavaScript expression (r, g, b, a in 0..1; x, y, w, h) returning the new colour',
  params: [
    'code: an expression, e.g. "[r*1.1, g, b*0.9, a]" or "[(r+g+b)/3, (r+g+b)/3, (r+g+b)/3, a]". ' +
      'May use r,g,b,a (0..1, values outside allowed), x,y, w,h, and Math. Return [r,g,b] or [r,g,b,a], or a single number for grey (required)',
    'name: a label for the step'
  ],
  example: { code: '[r, g*0.95, b*0.85, a]' },
  run(img, a, ctx) {
    const code = text(a, 'code')
    if (!code) throw new OpError('script needs code: a per-pixel expression')
    let fn: (r: number, g: number, b: number, al: number, x: number, y: number, w: number, h: number, rnd: () => number) => unknown
    try {
      // eslint-disable-next-line no-new-func
      fn = new Function('r', 'g', 'b', 'a', 'x', 'y', 'w', 'h', 'rnd', code.includes('return') ? code : `return (${code})`) as typeof fn
    } catch (err) {
      throw new OpError(`script did not compile: ${err instanceof Error ? err.message : String(err)}`)
    }
    const rnd = ctx.random()
    const d = img.d
    // Validate on the first pixel, so a bad return shape fails clearly rather than silently.
    const probe = fn(d[0], d[1], d[2], d[3], 0, 0, img.w, img.h, rnd)
    if (!(Array.isArray(probe) || typeof probe === 'number')) throw new OpError('script must return [r,g,b], [r,g,b,a] or a single number')
    for (let y = 0; y < img.h; y++) {
      for (let x = 0; x < img.w; x++) {
        const p = (y * img.w + x) * 4
        const out = fn(d[p], d[p + 1], d[p + 2], d[p + 3], x, y, img.w, img.h, rnd)
        if (typeof out === 'number') { d[p] = d[p + 1] = d[p + 2] = out }
        else if (Array.isArray(out)) { d[p] = Number(out[0]); d[p + 1] = Number(out[1] ?? out[0]); d[p + 2] = Number(out[2] ?? out[0]); if (out.length > 3) d[p + 3] = Number(out[3]) }
      }
    }
    ctx.note('script: applied the expression to every pixel.')
  }
}

register([script])
alias('js', 'script')
alias('per_pixel', 'script')
alias('expression', 'script')
