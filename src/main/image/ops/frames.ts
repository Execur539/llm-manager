/**
 * Animation frames (GIF, APNG, animated WebP). Build an animation from stills, or edit the frames of
 * one that was opened: pick a frame to work on, change the speed, reverse, add or remove frames.
 * Ordinary pixel operations apply to every frame at once.
 */

import { type Img, clone, resize } from '../pixels'
import { OpError, num, text } from '../args'
import { type Op, register, alias } from '../catalogue'

const makeAnimation: Op = {
  name: 'make_animation',
  group: 'frames',
  summary: 'build an animation from a list of image files (or from the current image as the first frame)',
  params: ['images: the frame image files, in order (required)', 'delay: milliseconds per frame (100)', 'include_current: use the open image as the first frame (false)'],
  example: { images: ['f1.png', 'f2.png', 'f3.png'], delay: 120 },
  async run(img, a, ctx) {
    const list = (a.images ?? a.frames ?? a.paths) as unknown
    const paths = Array.isArray(list) ? list.map(String) : typeof list === 'string' ? [list] : []
    if (!paths.length && !(a.include_current === true)) throw new OpError('make_animation needs images: the frame files')
    const loaded = await Promise.all(paths.map((p) => ctx.load(p)))
    const frames = (a.include_current === true || a.include_current === 'true' ? [clone(img), ...loaded] : loaded)
    if (frames.length < 2) throw new OpError('an animation needs at least two frames')
    const w = frames[0].w
    const h = frames[0].h
    const sized = frames.map((f) => (f.w === w && f.h === h ? f : resize(f, w, h)))
    const delay = num(a, 'delay', 100, 1, 60000)
    const d = ctx.doc
    d.w = w
    d.h = h
    d.layers = [{ name: 'background', img: sized[0], x: 0, y: 0, opacity: 1, blend: 'normal', visible: true }]
    d.active = 0
    d.masks.clear()
    d.frames = { imgs: sized, delays: sized.map(() => delay), active: 0 }
    ctx.note(`make_animation: ${sized.length} frames at ${delay}ms each.`)
  }
}

const frame: Op = {
  name: 'frame',
  group: 'frames',
  summary: 'work with an animation\'s frames: pick one, set the speed, reverse, add or remove',
  params: [
    'select: show and edit this frame number (1-based)',
    'delay: set milliseconds per frame (all frames, or just the selected one with only_selected)',
    'speed: multiply the playback speed, e.g. 2 for twice as fast',
    'reverse: true to reverse the order',
    'add: a file to add as a new frame (at the end, or at `select`)',
    'remove: a frame number to delete',
    'info: true to just report the frames'
  ],
  example: { select: 3 },
  async run(_img, a, ctx) {
    const d = ctx.doc
    if (!d.frames) throw new OpError('this image is not an animation; make one with make_animation, or open a GIF')
    const f = d.frames
    const did: string[] = []
    if (a.remove != null) { const i = Math.round(num(a, 'remove', 1)) - 1; if (i >= 0 && i < f.imgs.length && f.imgs.length > 2) { f.imgs.splice(i, 1); f.delays.splice(i, 1); f.active = Math.min(f.active, f.imgs.length - 1); did.push(`removed frame ${i + 1}`) } }
    if (a.add != null) { const img2 = await ctx.load(text(a, 'add')); const sized = img2.w === d.w && img2.h === d.h ? img2 : resize(img2, d.w, d.h); const at = a.select != null ? Math.round(num(a, 'select', f.imgs.length)) : f.imgs.length; f.imgs.splice(at, 0, sized); f.delays.splice(at, 0, f.delays[0] ?? 100); did.push(`added a frame`) }
    if (a.reverse === true || a.reverse === 'true') { f.imgs.reverse(); f.delays.reverse(); did.push('reversed') }
    if (a.speed != null) { const s = num(a, 'speed', 1, 0.05, 50); for (let i = 0; i < f.delays.length; i++) f.delays[i] = Math.max(10, Math.round(f.delays[i] / s)); did.push(`${s}× speed`) }
    if (a.delay != null) { const ms = num(a, 'delay', 100, 1, 60000); if (a.only_selected === true) f.delays[f.active] = ms; else for (let i = 0; i < f.delays.length; i++) f.delays[i] = ms; did.push(`${ms}ms`) }
    if (a.select != null) { f.active = Math.min(f.imgs.length - 1, Math.max(0, Math.round(num(a, 'select', 1)) - 1)); d.layers[0].img = f.imgs[f.active]; did.push(`showing frame ${f.active + 1}`) }
    ctx.note(`frame: ${did.join(', ') || `${f.imgs.length} frames, ${f.delays[0]}ms each, showing frame ${f.active + 1}`}.`)
  }
}

register([makeAnimation, frame])
alias('animate', 'make_animation')
alias('gif', 'make_animation')
alias('select_frame', 'frame')
alias('frames', 'frame')
alias('frame_delay', 'frame')
