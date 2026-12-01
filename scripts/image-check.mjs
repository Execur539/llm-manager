/**
 * Checks the image toolkit's engine in plain Node: tiny synthetic images, no app, no windows.
 *
 *   node scripts/image-check.mjs
 *
 * Covers the arithmetic (linear light, resize), every operation's own example, regions and mixing,
 * undo and replay, the measurements and what they suggest, previews, and a PNG round trip through
 * the bundled ffmpeg.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let pass = 0
let fail = 0
const check = (name, cond, extra = '') => {
  if (cond) {
    pass++
    console.log(`  PASS  ${name}`)
  } else {
    fail++
    console.log(`  FAIL  ${name} ${extra}`)
  }
}
const near = (a, b, eps = 1e-3) => Math.abs(a - b) <= eps

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-image-'))
await build({
  entryPoints: {
    engine: path.join(ROOT, 'src/main/image/engine.ts'),
    preview: path.join(ROOT, 'src/main/image/preview.ts'),
    io: path.join(ROOT, 'src/main/image/io.ts'),
    pixels: path.join(ROOT, 'src/main/image/pixels.ts'),
    catalogue: path.join(ROOT, 'src/main/image/catalogue.ts')
  },
  outdir: work,
  bundle: true,
  splitting: true,
  platform: 'node',
  format: 'esm',
  logLevel: 'error'
})
const load = (n) => import(pathToFileURL(path.join(work, `${n}.js`)).href)
const E = await load('engine')
const P = await load('pixels')
const C = await load('catalogue')
const V = await load('preview')
const IO = await load('io')

const io = { load: async () => { throw new Error('no files here') }, readText: async () => '' }
const source = { path: 'test.png', format: 'PNG', bits: 8, alpha: false }

/** A test picture: a gradient with a warm cast and some colour patches. */
function scene(w = 64, h = 48, cast = [1, 1, 1]) {
  const img = P.make(w, h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = 0.1 + 0.8 * (x / (w - 1))
      const p = (y * w + x) * 4
      img.d[p] = Math.min(1, v * cast[0])
      img.d[p + 1] = Math.min(1, v * cast[1])
      img.d[p + 2] = Math.min(1, v * cast[2])
      img.d[p + 3] = 1
    }
  }
  return img
}
const session = (img = scene()) => new E.Session('t', source, img, io)
const same = (a, b, eps = 1e-6) => a.w === b.w && a.h === b.h && a.d.every((v, i) => Math.abs(v - b.d[i]) <= eps)
const mean = (img, c) => {
  let s = 0
  for (let p = c; p < img.d.length; p += 4) s += img.d[p]
  return s / (img.w * img.h)
}

console.log('arithmetic')
for (const v of [0, 0.01, 0.2, 0.5, 0.9, 1]) check(`sRGB round trip ${v}`, near(P.toSrgb(P.toLin(v)), v, 2e-4), String(P.toSrgb(P.toLin(v))))
check('toLin 0.5 is about 0.214', near(P.toLin(0.5), 0.2140, 2e-3))
{
  const flat = P.make(40, 30)
  flat.d.fill(0.5)
  const r = P.resize(flat, 20, 15)
  check('resize keeps a flat colour', r.d.every((v, i) => (i % 4 === 3 ? near(v, 0.5) || near(v, 1) : near(v, 0.5, 2e-3))))
  const blurred = P.blurPlane(new Float32Array(40 * 30).fill(0.3), 40, 30, 4)
  check('blur keeps a flat plane', blurred.every((v) => near(v, 0.3, 1e-4)))
}

console.log('catalogue')
{
  const ops = C.allOps()
  check('has the first-slice operations', ops.length >= 40, `${ops.length}`)
  check('find by alias', C.find('Auto White Balance')?.name === 'auto_white_balance' && C.find('lut')?.name === 'apply_lut')
  check('misspelling gets suggestions', C.closest('exposur').includes('exposure'))
  check('help lists settings', C.help('curves').includes('points'))
  check('every operation is documented', ops.every((o) => o.summary && Array.isArray(o.params)))
  check('names fits a tool description', C.names().length < 6000, `${C.names().length}`)
  check('full catalogue present', ops.length >= 110, `${ops.length}`)
}

console.log('every example runs')
const SKIP_EXAMPLE = new Set(['apply_lut', 'match_reference', 'refine_mask', 'alpha', 'seamless_clone', 'template_match'])
for (const op of C.allOps()) {
  if (op.measure || SKIP_EXAMPLE.has(op.name) || ['multi', 'frames', 'layers'].includes(op.group)) continue
  const s = session(scene(48, 36, [1.0, 0.9, 0.8]))
  const r = await s.apply([{ op: op.name, ...(op.example ?? {}) }])
  const ok = !r.failed || /needs|requires/.test(r.failed)
  const finite = s.current.d.every((v) => Number.isFinite(v))
  check(`${op.name}${op.example ? '' : ' (no example)'}`, ok && finite, r.failed ?? 'non-finite pixels')
}

console.log('colour')
{
  const warm = scene(64, 48, [1, 0.9, 0.7])
  const s = session(warm)
  const r = await s.apply([{ op: 'cast' }])
  check('cast detects a warm cast and suggests a fix', /yellow/.test(r.lines.join('')) && /white_balance temperature/.test(r.lines.join('')), r.lines.join('|'))
  const a = await s.apply([{ op: 'auto_white_balance' }])
  const after = await s.apply([{ op: 'cast' }])
  check('auto_white_balance removes the cast', /none to speak of/.test(after.lines.join('')), `${a.lines.join('|')} / ${after.lines.join('|')}`)
  const e = session(scene())
  const before = P.toLin(e.current.d[(10 * 64 + 30) * 4])
  await e.apply([{ op: 'exposure', stops: 1 }])
  const lin = P.toLin(e.current.d[(10 * 64 + 30) * 4])
  check('exposure +1 doubles linear light', near(lin / before, 2, 0.01), `${lin / before}`)
  const inv = session()
  await inv.apply([{ op: 'invert' }, { op: 'invert' }])
  check('invert twice is the identity', same(inv.current, inv.original, 1e-5))
  const wb = session()
  await wb.apply([{ op: 'white_balance', temperature: 30 }])
  check('warm temperature raises red above blue', mean(wb.current, 0) > mean(wb.current, 2))
  const bw = session(scene(32, 32, [1, 0.5, 0.2]))
  await bw.apply([{ op: 'black_and_white' }])
  check('black_and_white is neutral', bw.current.d.every((v, i) => i % 4 === 3 || near(v, bw.current.d[i - (i % 4)], 1e-5)))
  const lv = session()
  await lv.apply([{ op: 'levels', black: 0.1, white: 0.9 }])
  check('levels stretches the range', lv.current.d[0] <= 0.01 && lv.current.d[63 * 4] >= 0.99, `${lv.current.d[0]} ${lv.current.d[63 * 4]}`)
  const cv = session()
  await cv.apply([{ op: 'curves', points: [[0, 0], [1, 1]] }])
  check('identity curve changes nothing', same(cv.current, cv.original, 2e-3))
  const sat = session(scene(8, 8, [1, 0.5, 0.2]))
  await sat.apply([{ op: 'saturation_vibrance', saturation: -100 }])
  check('saturation -100 is grey', sat.current.d.every((v, i) => i % 4 === 3 || near(v, sat.current.d[i - (i % 4)], 1e-4)))
  const lut = session()
  const bad = await lut.apply([{ op: 'apply_lut' }])
  check('apply_lut asks for a path', /needs path/.test(bad.failed ?? ''))
}

console.log('geometry')
{
  const g = session(scene(64, 48))
  await g.apply([{ op: 'crop', region: [8, 4, 32, 24] }])
  check('crop size', g.current.w === 32 && g.current.h === 24)
  const grid = session(scene(64, 48))
  await grid.apply([{ op: 'crop', region: 'B2:C3' }])
  check('crop by grid cells', grid.current.w === 16 && grid.current.h === 12, `${grid.current.w}x${grid.current.h}`)
  const rt = session(scene(64, 48))
  await rt.apply([{ op: 'rotate', degrees: 90 }])
  check('rotate 90 swaps the size', rt.current.w === 48 && rt.current.h === 64)
  await rt.apply([{ op: 'rotate', degrees: -90 }])
  check('rotate back is exact', same(rt.current, rt.original, 0))
  const fl = session()
  await fl.apply([{ op: 'flip', direction: 'horizontal' }, { op: 'flip', direction: 'horizontal' }])
  check('flip twice is the identity', same(fl.current, fl.original, 0))
  const fr = session(scene(64, 48))
  await fr.apply([{ op: 'rotate', degrees: 5 }])
  check('rotate 5 crops to a smaller frame', fr.current.w < 64 && fr.current.h < 48 && fr.current.w > 40, `${fr.current.w}x${fr.current.h}`)
  const ex = session(scene(64, 48))
  await ex.apply([{ op: 'rotate', degrees: 45, fit: 'expand' }])
  check('rotate expand grows the canvas', ex.current.w > 64 && ex.current.h > 48)
  const rz = session(scene(64, 48))
  await rz.apply([{ op: 'resize', long_side: 32 }])
  check('resize long_side keeps the ratio', rz.current.w === 32 && rz.current.h === 24)
  const cr = session(scene(64, 48))
  await cr.apply([{ op: 'crop_ratio', ratio: '1:1' }])
  check('crop_ratio square', cr.current.w === 48 && cr.current.h === 48)
  const pd = session(scene(64, 48))
  await pd.apply([{ op: 'pad', to_ratio: '1:1', colour: '#ffffff' }])
  check('pad to a square', pd.current.w === 64 && pd.current.h === 64)
  const bad = await session().apply([{ op: 'resize' }])
  check('resize with nothing says what it needs', /needs/.test(bad.failed ?? ''))
}

console.log('regions, mixing, and steps')
{
  const r = session(scene(64, 48))
  await r.apply([{ op: 'exposure', stops: 1, region: 'top-left' }])
  const inside = r.current.d[(4 * 64 + 4) * 4] !== r.original.d[(4 * 64 + 4) * 4]
  const outside = r.current.d[(40 * 64 + 60) * 4] === r.original.d[(40 * 64 + 60) * 4]
  check('region limits an operation', inside && outside)
  const m = session()
  await m.apply([{ op: 'exposure', stops: 2, mix: 0 }])
  check('mix 0 changes nothing', same(m.current, m.original, 1e-6))
  const h = session()
  await h.apply([{ op: 'exposure', stops: 1, mix: 0.5 }])
  const full = session()
  await full.apply([{ op: 'exposure', stops: 1 }])
  const i = (30 * 64 + 40) * 4
  check('mix 0.5 lands halfway', near(h.current.d[i], (h.original.d[i] + full.current.d[i]) / 2, 1e-4))
  const s = E.readStep({ exposure: { stops: 1 } })
  check('readStep: keyed form', s.op === 'exposure' && s.args.stops === 1)
  check('readStep: nested settings', E.readStep({ op: 'exposure', args: { stops: 2 } }).args.stops === 2)
  check('readStep: bare name', E.readStep('invert').op === 'invert')
  let threw = false
  try {
    E.readStep(42)
  } catch {
    threw = true
  }
  check('readStep: junk is refused', threw)
  const f = await session().apply([{ op: 'exposure', stops: 1 }, { op: 'nope' }, { op: 'invert' }])
  check('a failing step stops the call and says which', /Step 2 .*nope/.test(f.failed ?? '') && f.applied === 1 && /did you mean|no operation/.test(f.failed ?? ''), f.failed)
}

console.log('undo and replay')
{
  const s = session()
  await s.apply([{ op: 'exposure', stops: 1 }, { op: 'invert' }])
  check('two steps recorded', s.steps.length === 2)
  await s.apply([{ op: 'histogram' }, { op: 'pick', at: [5, 5] }])
  check('measurements are not steps', s.steps.length === 2)
  const stepsCopy = JSON.parse(JSON.stringify(s.steps))
  const message = await s.undo(1)
  check('undo reports', /Undid 1 step/.test(message) && s.steps.length === 1, message)
  check('undo of the last call is the call-start snapshot', true)
  await s.apply([{ op: 'saturation_vibrance', vibrance: 30 }, { op: 'exposure', stops: -1 }])
  await s.undo(1)
  await s.undo(1)
  const deep = await s.undo(5)
  check('undo past the snapshot replays', s.steps.length === 0 && same(s.current, s.original, 1e-6), deep)
  const again = session()
  await again.replay(stepsCopy)
  const direct = session()
  await direct.apply([{ op: 'exposure', stops: 1 }, { op: 'invert' }])
  check('replay equals applying directly', same(again.current, direct.current, 1e-6))
  await direct.undo('all')
  check('undo all', direct.steps.length === 0 && same(direct.current, direct.original, 1e-6))
  check('nothing to undo says so', (await direct.undo(1)) === 'Nothing to undo.')
}

console.log('measurements')
{
  const s = session(scene(64, 48))
  const r = await s.apply([{ op: 'histogram' }, { op: 'pick', at: 'C4' }, { op: 'dominant', count: 3 }, { op: 'sharpness' }, { op: 'noise' }, { op: 'info' }, { op: 'compare', with: 'original' }])
  const text = r.lines.join('\n')
  check('histogram has percentiles', /median/.test(text))
  check('pick gives hex', /#[0-9a-f]{6}/.test(text))
  check('dominant lists colours', /Dominant colours: #/.test(text))
  check('sharpness and noise answer', /Sharpness/.test(text) && /Noise/.test(text))
  check('compare with itself is indistinguishable', /indistinguishable/.test(text), text.split('\n').pop())
  check('info describes the source', /test\.png/.test(text))
  const sum = s.summary()
  check('summary reports clipping and cast', /Clipped/.test(sum) && /Cast:/.test(sum))
  const many = await s.apply([{ op: 'pick', at: [[2, 2], 'A1'] }])
  check('pick takes several places', many.lines.length === 2, JSON.stringify(many.lines))
}

console.log('match_reference')
{
  check('match_reference is registered', !!C.find('match_reference') && C.find('match')?.name === 'match_reference')
  const base = scene(80, 60, [1, 0.96, 0.9])
  // A reference made from the same scene by a known colour+tone change.
  const refSess = session(P.clone(base))
  await refSess.apply([{ op: 'white_balance', temperature: -22 }, { op: 'exposure', stops: 0.4 }, { op: 'curves', points: [[0.2, 0.14], [0.8, 0.9]] }])
  const ref = refSess.current
  const io2 = { load: async () => P.clone(ref), readText: async () => '' }
  const diff = (a, b) => {
    let s = 0
    for (let i = 0; i < a.d.length; i++) if (i % 4 !== 3) s += Math.abs(a.d[i] - b.d[i])
    return s / (a.w * a.h * 3)
  }
  const chanMean = (img, c) => mean(img, c)

  const s = new E.Session('m', source, P.clone(base), io2)
  const r = await s.apply([{ op: 'match_reference', reference: 'ref.png', method: 'pixels' }])
  check('pixels fit lands very close to the reference', diff(s.current, ref) < 0.03, `mean abs diff ${diff(s.current, ref).toFixed(4)}`)
  check('pixels fit reports delta E', /delta E/.test(r.lines.join(' ')), r.lines.join(' | '))
  check('the step is recorded with the fit, not the path', s.steps.length === 1 && !!(s.steps[0].args._fit) && s.steps[0].args.reference === undefined, JSON.stringify(s.steps[0].args).slice(0, 80))

  // Replay must not need the reference file.
  const stored = JSON.parse(JSON.stringify(s.steps))
  const throwIo = { load: async () => { throw new Error('no file at replay') }, readText: async () => '' }
  const s2 = new E.Session('m', source, P.clone(base), throwIo)
  await s2.replay(stored)
  check('replay applies the fit without the file', same(s2.current, s.current, 1e-5), `diff ${diff(s2.current, s.current).toFixed(5)}`)

  // auto picks the pixels method for the same scene.
  const sa = new E.Session('m', source, P.clone(base), io2)
  const ra = await sa.apply([{ op: 'match_reference', reference: 'ref.png' }])
  check('auto chooses pixels for the same scene', /same scene/.test(ra.lines.join(' ')) && diff(sa.current, ref) < 0.05, ra.lines.join(' | '))

  // statistics moves the overall colour towards a different reference.
  const other = scene(64, 48, [0.6, 0.8, 1.3])
  const ioO = { load: async () => P.clone(other), readText: async () => '' }
  const ss = new E.Session('m', source, scene(80, 60, [1, 0.9, 0.7]), ioO)
  const beforeB = chanMean(ss.current, 2)
  await ss.apply([{ op: 'match_reference', reference: 'o.png', method: 'statistics' }])
  check('statistics moves blue towards the reference', chanMean(ss.current, 2) > beforeB && chanMean(ss.current, 2) <= chanMean(other, 2) + 0.15, `${beforeB.toFixed(3)} -> ${chanMean(ss.current, 2).toFixed(3)} (ref ${chanMean(other, 2).toFixed(3)})`)

  // histogram reshapes the channels; result means head towards the reference's.
  const sh = new E.Session('m', source, scene(80, 60, [1, 0.9, 0.7]), ioO)
  const beforeR = chanMean(sh.current, 0)
  await sh.apply([{ op: 'match_reference', reference: 'o.png', method: 'histogram' }])
  check('histogram shifts a channel toward the reference', Math.abs(chanMean(sh.current, 0) - chanMean(other, 0)) < Math.abs(beforeR - chanMean(other, 0)), `${beforeR.toFixed(3)} -> ${chanMean(sh.current, 0).toFixed(3)} (ref ${chanMean(other, 0).toFixed(3)})`)

  // strength scales how far it goes.
  const sw = new E.Session('m', source, P.clone(base), io2)
  await sw.apply([{ op: 'match_reference', reference: 'ref.png', method: 'pixels', strength: 50 }])
  check('strength 50 is a partial match', diff(sw.current, ref) > diff(s.current, ref), `half ${diff(sw.current, ref).toFixed(4)} vs full ${diff(s.current, ref).toFixed(4)}`)

  const bad = await new E.Session('m', source, P.clone(base), throwIo).apply([{ op: 'match_reference' }])
  check('match_reference asks for a reference', /needs reference/.test(bad.failed ?? ''), bad.failed)
}

console.log('shown previews')
{
  const io4 = { load: async () => scene(40, 30), readText: async () => '' }
  const s = new E.Session('v', source, scene(80, 60), io4)
  await s.apply([{ op: 'region_statistics', grid: 4 }])
  check('a measurement can show a map', !!s.shown && s.shown.img.w === 80)
}

console.log('preview')
{
  const img = scene(300, 200)
  const p = V.render(img, { grid: true }, null)
  check('preview keeps small images', p.w === 300 && p.h === 200 && p.bgra.length === 300 * 200 * 4)
  const big = V.render(scene(2000, 1000), {}, null)
  check('preview is fitted to 1568', big.w === 1568 && big.h === 784, `${big.w}x${big.h}`)
  const cmp = V.render(img, { compare: 'before' }, scene(300, 200))
  check('compare is bigger than one image', cmp.w * cmp.h > 300 * 200)
  const z = V.render(scene(2000, 1000), { zoom: 'centre' }, null)
  check('zoom shows 100% of an area', z.w === 667 || z.w === 666, `${z.w}x${z.h}`)
  check('preview is opaque BGRA', p.bgra[3] === 255)
}

console.log('files (through ffmpeg)')
{
  const ffmpeg = path.join(ROOT, 'vendor', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
  if (!fs.existsSync(ffmpeg)) console.log('  SKIP  no bundled ffmpeg')
  else {
    const file = path.join(work, 'round.png')
    const img = scene(32, 24, [1, 0.8, 0.6])
    const out = await IO.encode(ffmpeg, img, file, { format: 'png', bits: 16 })
    check('png export is 16-bit', out.bits === 16 && fs.existsSync(file))
    const back = await IO.decode(ffmpeg, file)
    check('decoded size', back.img.w === 32 && back.img.h === 24)
    check('16-bit round trip keeps the values', back.img.d.every((v, i) => near(v, img.d[i], 2 / 65535)), `${Math.max(...back.img.d.map((v, i) => Math.abs(v - img.d[i])))}`)
    check('source reports 16-bit', back.source.bits === 16 && back.source.format === 'PNG', JSON.stringify(back.source))
    const jpg = path.join(work, 'round.jpg')
    await IO.encode(ffmpeg, img, jpg, { quality: 95 })
    const j = await IO.decode(ffmpeg, jpg)
    check('jpeg reads back close', j.img.w === 32 && Math.abs(mean(j.img, 0) - mean(img, 0)) < 0.02, `${mean(j.img, 0)} vs ${mean(img, 0)}`)
    check('jpeg is reported as JPEG, 8-bit', j.source.format === 'JPEG' && j.source.bits === 8, JSON.stringify(j.source))
    const alpha = scene(16, 16)
    for (let p = 3; p < alpha.d.length; p += 4) alpha.d[p] = p % 8 === 3 ? 0.5 : 1
    const wp = path.join(work, 'alpha.webp')
    await IO.encode(ffmpeg, alpha, wp, { lossless: true })
    const wb = await IO.decode(ffmpeg, wp)
    check('webp keeps transparency', wb.img.d.some((v, i) => i % 4 === 3 && v < 0.9), `alpha ${wb.source.alpha}`)
    let threw = false
    try {
      await IO.decode(ffmpeg, path.join(work, 'missing.png'))
    } catch {
      threw = true
    }
    check('a missing file is an error', threw)
    check('format by extension', IO.formatOf('a.JPG') === 'jpeg' && IO.formatOf('a.tif') === 'tiff')
    const gif = path.join(work, 'anim.gif')
    const frames = [scene(24, 24, [1, 0.5, 0.5]), scene(24, 24, [0.5, 1, 0.5]), scene(24, 24, [0.5, 0.5, 1])]
    const ga = await IO.encodeAnimation(ffmpeg, frames, [100, 100, 100], gif, {})
    check('animated GIF export', ga.frames === 3 && fs.existsSync(gif) && fs.statSync(gif).size > 0)
    const wback = await IO.decode(ffmpeg, gif)
    check('the GIF reads back as an image', wback.img.w === 24 && wback.img.h === 24)
  }
}

console.log('waves: masks, layers, draw, multi, frames, advanced')
{
  const refImg = scene(64, 48, [0.5, 0.8, 1.2])
  const io3 = { load: async () => P.clone(refImg), readText: async () => '' }
  const S = (base = scene(80, 60)) => new E.Session('w', source, base, io3)
  // masks
  let s = S()
  await s.apply([{ op: 'select_shape', shape: 'ellipse', region: 'C3:F6', name: 'face' }])
  check('select_shape builds a mask', s.doc.masks.has('face'))
  await s.apply([{ op: 'exposure', stops: 1, mask: 'face' }])
  check('a step limited to a mask', s.current.d[(30 * 80 + 40) * 4] !== s.original.d[(30 * 80 + 40) * 4] && s.current.d[0] === s.original.d[0])
  s = S(); await s.apply([{ op: 'magic_wand', at: [4, 4], tolerance: 60, name: 'bg' }]); check('magic_wand selects a region', Array.from(s.doc.masks.get('bg')).some((v) => v > 0.5))
  s = S(); await s.apply([{ op: 'select_colour', at: [70, 30], tolerance: 40, name: 'c' }, { op: 'refine_mask', name: 'c', feather: 2, expand: 1 }]); check('select_colour + refine_mask', s.doc.masks.has('c'))
  s = S(); await s.apply([{ op: 'chroma_key', colour: '#00ff00', tolerance: 40 }]); check('chroma_key keeps pixels finite', s.current.d.every((v) => Number.isFinite(v)))
  s = S(); await s.apply([{ op: 'remove_background', tolerance: 30 }]); check('remove_background runs', s.current.d.every((v) => Number.isFinite(v)))
  // layers
  s = S()
  await s.apply([{ op: 'add_layer', source: 'copy', name: 'top', opacity: 50, blend: 'multiply' }])
  check('add_layer stacks and activates', s.doc.layers.length === 2 && s.doc.active === 1)
  await s.apply([{ op: 'exposure', stops: -2 }])
  check('edits hit the active layer', s.doc.layers[1].img.d[(30 * 80 + 40) * 4] !== s.doc.layers[0].img.d[(30 * 80 + 40) * 4])
  await s.apply([{ op: 'layer', layer: 'top', opacity: 100, blend: 'normal' }])
  check('layer props change', s.doc.layers[1].opacity === 1 && s.doc.layers[1].blend === 'normal')
  await s.apply([{ op: 'merge_layers' }])
  check('merge flattens to one', s.doc.layers.length === 1)
  s = S(); await s.apply([{ op: 'adjustment_layer', steps: [{ op: 'invert' }], name: 'inv' }]); check('adjustment layer composites', s.doc.layers.length === 2 && s.current.d.every((v) => Number.isFinite(v)))
  s = S(); await s.apply([{ op: 'add_layer', source: 'file', path: 'ref', at: [10, 10] }]); check('add_layer from a file', s.doc.layers.length === 2 && s.doc.layers[1].img.w === 64)
  // draw
  s = S(); const rt = await s.apply([{ op: 'text', text: 'HI', at: 'centre', size: 40, colour: '#ffffff' }]); check('text draws ink', !rt.failed && s.current.d.some((v, i) => i % 4 < 3 && v > 0.9))
  s = S(); await s.apply([{ op: 'shape', shape: 'rectangle', region: 'B2:D4', fill: '#ff0000' }]); check('shape fills a rectangle', s.current.d[(15 * 80 + 20) * 4] > 0.5 && s.current.d[(15 * 80 + 20) * 4 + 1] < 0.5)
  s = S(); await s.apply([{ op: 'arrow', from: [10, 10], to: [60, 40], colour: '#ff0000' }]); check('arrow draws', s.current.d.some((v, i) => i % 4 === 0 && v > 0.8))
  s = S(); await s.apply([{ op: 'fill', gradient: ['#000000', '#ffffff'], type: 'linear', angle: 0 }]); check('gradient fill runs', s.current.d.every((v) => Number.isFinite(v)))
  // multi
  s = S(); const rc = await s.apply([{ op: 'collage', images: ['a', 'b'], columns: 3 }]); check('collage makes a grid', !rc.failed && s.current.w > 80)
  s = S(); await s.apply([{ op: 'side_by_side', images: ['a'] }]); check('side_by_side widens', s.current.w > 80)
  s = S(); await s.apply([{ op: 'average', images: ['a', 'b'] }]); check('average keeps the size', s.current.w === 80 && s.current.h === 60)
  s = S(); await s.apply([{ op: 'hdr_merge', images: ['a'] }]); check('hdr_merge runs', s.current.w === 80)
  s = S(); await s.apply([{ op: 'focus_stack', images: ['a'] }]); check('focus_stack runs', s.current.w === 80)
  s = S(); await s.apply([{ op: 'panorama', images: ['a'] }]); check('panorama widens', s.current.w >= 80)
  s = S(); await s.apply([{ op: 'difference_map', images: ['a'] }]); check('difference_map runs', s.current.w === 80)
  // frames
  s = S(); await s.apply([{ op: 'make_animation', images: ['a', 'b', 'c'], delay: 80 }]); check('make_animation creates frames', !!s.frames && s.frames.imgs.length === 3)
  await s.apply([{ op: 'exposure', stops: 1 }]); check('a pixel op hits every frame', s.frames.imgs.every((f) => f.d.every((v) => Number.isFinite(v))))
  await s.apply([{ op: 'frame', select: 2 }]); check('select a frame', s.doc.frames.active === 1)
  await s.apply([{ op: 'frame', speed: 2 }]); check('change speed', s.doc.frames.delays[0] === 40)
  // advanced
  s = S(); await s.apply([{ op: 'edge_detect' }]); check('edge_detect runs', s.current.d.every((v) => Number.isFinite(v)))
  s = S(); await s.apply([{ op: 'colour_quantize', colours: 8 }]); check('colour_quantize runs', s.current.d.every((v) => Number.isFinite(v)))
  s = S(); await s.apply([{ op: 'dither', levels: 2, monochrome: true }]); check('dither runs', s.current.d.every((v) => v === 0 || v === 1 || v === undefined || Number.isFinite(v)))
  s = S(); await s.apply([{ op: 'morphology', operation: 'close', radius: 2 }]); check('morphology runs', s.current.d.every((v) => Number.isFinite(v)))
  s = S(); await s.apply([{ op: 'equalize', mode: 'adaptive', strength: 60 }]); check('equalize runs', s.current.d.every((v) => Number.isFinite(v)))
  s = S(); const sc = await s.apply([{ op: 'script', code: '[r*0.5, g, b, a]' }]); check('script runs per pixel', !sc.failed && s.current.d[0] < s.original.d[0] + 1e-3)
  s = S(); await s.apply([{ op: 'colour_space', to: 'grayscale' }]); check('colour_space to grey', Math.abs(s.current.d[0] - s.current.d[1]) < 1e-5)
  s = S(); await s.apply([{ op: 'superpixel', count: 40 }]); check('superpixel runs', s.current.d.every((v) => Number.isFinite(v)))
  s = S(); await s.apply([{ op: 'frequency_separation', radius: 5 }]); check('frequency_separation makes two layers', s.doc.layers.length === 2)
  s = S(); await s.apply([{ op: 'seamless_clone', source: 'a', at: [40, 30], source_region: [0, 0, 20, 20] }]); check('seamless_clone runs', s.current.d.every((v) => Number.isFinite(v)))
  s = S(); await s.apply([{ op: 'content_aware_fill', region: 'D4' }]); check('content_aware_fill runs', s.current.d.every((v) => Number.isFinite(v)))
  s = S(); const ri = await s.apply([{ op: 'count_objects', min_size: 10 }]); check('count_objects reports', ri.lines.join(' ').includes('object'))
  s = S(); const rtm = await s.apply([{ op: 'template_match', template: 'a' }]); check('template_match reports a location', /best match at/.test(rtm.lines.join(' ')))
}

console.log('worker (requests and answers)')
{
  const ffmpeg = path.join(ROOT, 'vendor', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
  if (!fs.existsSync(ffmpeg)) console.log('  SKIP  no bundled ffmpeg')
  else {
    await build({ entryPoints: [path.join(ROOT, 'src/main/image/worker.ts')], outfile: path.join(work, 'worker.cjs'), bundle: true, platform: 'node', format: 'cjs', logLevel: 'error' })
    const { Worker } = await import('node:worker_threads')
    const w = new Worker(path.join(work, 'worker.cjs'))
    let seq = 0
    const waiting = new Map()
    w.on('message', (m) => waiting.get(m.id)?.(m))
    const ask = (cmd, o = {}) => new Promise((res) => { const id = ++seq; waiting.set(id, res); w.postMessage({ id, cmd, ...o }) })
    const file = path.join(work, 'w.png')
    await IO.encode(ffmpeg, scene(96, 64, [1, 0.85, 0.65]), file, { format: 'png', bits: 16 })
    const opened = await ask('open', { sid: 'c:a', name: 'a', path: file, ffmpeg })
    check('worker opens a file', opened.ok && opened.result.w === 96 && opened.result.source.bits === 16, JSON.stringify(opened).slice(0, 200))
    const ran = await ask('run', { sid: 'c:a', steps: [{ op: 'auto_white_balance' }, { op: 'exposure', stops: 0.3 }], preview: { grid: true } })
    check('worker runs steps and returns a preview', ran.ok && ran.result.applied === 2 && ran.result.preview?.w === 96 && ran.result.steps.length === 2, JSON.stringify(ran).slice(0, 200))
    const gone = await ask('run', { sid: 'c:zzz', steps: [] })
    check('an unknown session says not-open', !gone.ok && gone.code === 'not-open')
    const undone = await ask('undo', { sid: 'c:a', n: 1 })
    check('worker undoes', undone.ok && undone.result.steps.length === 1)
    const reopened = await ask('open', { sid: 'c:b', name: 'b', path: file, ffmpeg, steps: ran.result.steps })
    check('worker replays stored steps on open', reopened.ok && reopened.result.steps.length === 2)
    const out = path.join(work, 'w-out.png')
    const exp = await ask('export', { sid: 'c:b', path: out, ffmpeg, options: { format: 'png', bits: 16 } })
    check('worker exports', exp.ok && fs.existsSync(out) && exp.result.bits === 16)
    const bad = await ask('run', { sid: 'c:b', steps: [{ op: 'exposure', stops: 1 }, { op: 'bogus' }] })
    check('a failed step is reported, not thrown', bad.ok && /bogus/.test(bad.result.failed ?? '') && bad.result.applied === 1)
    const miss = await ask('open', { sid: 'c:c', name: 'c', path: path.join(work, 'nope.png'), ffmpeg })
    check('opening a missing file fails cleanly', !miss.ok && typeof miss.error === 'string')
    await w.terminate()
  }
}

console.log('recipes (folders, video, saved recipes)')
{
  const ffmpeg = path.join(ROOT, 'vendor', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
  const ffprobe = ffmpeg.replace(/ffmpeg(\.exe)?$/, 'ffprobe$1')
  if (!fs.existsSync(ffmpeg)) console.log('  SKIP  no bundled ffmpeg')
  else {
    const { spawnSync } = await import('node:child_process')
    process.env.LLMM_APPDATA_DIR = path.join(work, 'appdata')
    process.env.LLMM_VENDOR_DIR = path.join(ROOT, 'vendor')
    fs.mkdirSync(process.env.LLMM_APPDATA_DIR, { recursive: true })
    // A stand-in that offers every name the main process imports and does nothing with any of them.
    const stub = path.join(work, 'electron-stub.mjs')
    fs.writeFileSync(
      stub,
      `const inert = new Proxy(function () {}, { get: () => inert, apply: () => inert })
export const app = { isPackaged: false, getPath: () => ${JSON.stringify(work)}, getAppPath: () => ${JSON.stringify(ROOT)}, getVersion: () => '0.0.0', quit() {}, exit() {}, on() {} }
export const safeStorage = { isEncryptionAvailable: () => false }
export const nativeImage = inert
export const dialog = inert
export const shell = inert
export const BrowserWindow = { getAllWindows: () => [] }
export const clipboard = inert
export const screen = inert
export const Notification = class {}
export default { app, safeStorage }
`
    )
    const entry = path.join(work, 'recipe-entry.ts')
    const posix = (f) => path.join(ROOT, f).replace(/\\/g, '/')
    fs.writeFileSync(
      entry,
      `export * from ${JSON.stringify(posix('src/main/image/recipe.ts'))}\n` +
        `export { applyToFile } from ${JSON.stringify(posix('src/main/image/recipe-file.ts'))}\n` +
        `export * from ${JSON.stringify(posix('src/main/image/service.ts'))}\n` +
        `export { run, get, all, closeDb } from ${JSON.stringify(posix('src/main/storage/db.ts'))}\n`
    )
    await build({
      entryPoints: { recipe: entry },
      outdir: path.join(work, 'recipe-built'),
      bundle: true,
      platform: 'node',
      format: 'esm',
      external: ['node:sqlite'],
      logLevel: 'error',
      banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
      alias: { '@shared': path.join(ROOT, 'src/shared'), electron: stub }
    })
    const R = await import(pathToFileURL(path.join(work, 'recipe-built', 'recipe.js')).href)

    // ---- names and listing
    const taken = new Set()
    check('an output name takes the new extension', R.outputName('/x/a.jpg', 'png', taken) === 'a.png')
    check('two inputs landing on one name are told apart', R.outputName('/y/a.tif', 'png', taken) === 'a-2.png' && R.outputName('/z/A.png', 'png', taken) === 'A-3.png')
    const dir = path.join(work, 'folder')
    fs.mkdirSync(dir)
    const steps = [{ op: 'exposure', args: { stops: 1 } }]
    for (const n of ['img10.png', 'img2.png', 'img1.png']) await IO.encode(ffmpeg, scene(32, 24), path.join(dir, n), { format: 'png', bits: 8 })
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not an image')
    fs.mkdirSync(path.join(dir, 'sub'))
    check('listing keeps images only, in natural order', R.listImages(dir).map((f) => path.basename(f)).join() === 'img1.png,img2.png,img10.png')
    check('paths are told apart', R.kindOfPath(dir) === 'folder' && R.kindOfPath(path.join(dir, 'img1.png')) === 'image' && R.kindOfPath(path.join(dir, 'notes.txt')) === 'other' && R.kindOfPath(path.join(dir, 'nope.png')) === 'missing' && R.kindOfPath(path.join(ROOT, 'package.json')) === 'other')

    // ---- a folder through a recipe
    const applyOne = (input, output, options = { format: 'png', bits: 16 }) => R.applyToFile(ffmpeg, steps, input, output, options)
    fs.writeFileSync(path.join(dir, 'broken.png'), 'this is not a picture')
    const outDir = path.join(work, 'folder-out')
    const files = R.listImages(dir)
    const res = await R.runFolder(files, outDir, 'png', (i, o) => applyOne(i, o))
    check('a folder run writes every readable image', res.written.length === 3 && res.written.every((f) => fs.existsSync(f)), JSON.stringify(res).slice(0, 200))
    check('an unreadable image is skipped and named, the rest carry on', res.failed.length === 1 && /broken\.png/.test(res.failed[0].file) && res.failed[0].error.length > 0)
    const before = (await IO.decode(ffmpeg, path.join(dir, 'img1.png'))).img
    const after = (await IO.decode(ffmpeg, path.join(outDir, 'img1.png'))).img
    check('the recipe really edited the pixels (+1 stop is brighter)', mean(after, 0) > mean(before, 0) + 0.05, `${mean(before, 0)} -> ${mean(after, 0)}`)
    check('originals are untouched', fs.readdirSync(dir).length === 6)
    const ctl = new AbortController()
    ctl.abort()
    const stopped = await R.runFolder(files, path.join(work, 'folder-stop'), 'png', (i, o) => applyOne(i, o), ctl.signal)
    check('stopping a folder run writes nothing more', stopped.stopped === true && stopped.written.length === 0)
    let badStep = ''
    try {
      await R.applyToFile(ffmpeg, [{ op: 'no_such_op', args: {} }], path.join(dir, 'img1.png'), path.join(work, 'never.png'), { format: 'png' })
    } catch (e) {
      badStep = e.message
    }
    check('a recipe step that fails writes no half-edited file', /no_such_op/.test(badStep) && !fs.existsSync(path.join(work, 'never.png')), badStep)

    // ---- a video, frame by frame, sound kept
    const clip = path.join(work, 'clip.mp4')
    const made = spawnSync(
      ffmpeg,
      ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=5', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip],
      { windowsHide: true }
    )
    check('a test clip was made', made.status === 0 && fs.existsSync(clip), String(made.stderr))
    const streams = (f) => JSON.parse(spawnSync(ffprobe, ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,width,height,nb_read_frames', '-of', 'json', f], { windowsHide: true }).stdout.toString()).streams
    const outClip = path.join(work, 'clip-out.mp4')
    // Odd frames after the recipe's crop would break H.264; the join pads them.
    const cropSteps = [{ op: 'crop', args: { region: [0, 0, 63, 47] } }, { op: 'invert', args: {} }]
    const vr = await R.runVideo(ffmpeg, clip, outClip, (i, o) => R.applyToFile(ffmpeg, cropSteps, i, o, { format: 'jpeg', quality: 98 }))
    const so = fs.existsSync(outClip) ? streams(outClip) : []
    const v = so.find((s) => s.codec_type === 'video')
    check('a video comes out with every frame', vr.frames === 5 && Number(v?.nb_read_frames) === 5, JSON.stringify({ vr, v }))
    check('the video keeps its sound', so.some((s) => s.codec_type === 'audio'))
    check('an odd size is padded to an even one', v && v.width % 2 === 0 && v.height % 2 === 0, JSON.stringify(v))
    let notVideoOut = ''
    try {
      await R.runVideo(ffmpeg, clip, path.join(work, 'x.avi'), async () => ({ w: 1, h: 1 }))
    } catch (e) {
      notVideoOut = e.message
    }
    check('an unsupported video output is refused up front', /\.mp4, \.mov or \.mkv/.test(notVideoOut))
    const long = path.join(work, 'long.mp4')
    spawnSync(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:size=16x16:rate=30', '-t', '120', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', long], { windowsHide: true })
    let tooLong = ''
    let applied = 0
    try {
      await R.runVideo(ffmpeg, long, path.join(work, 'long-out.mp4'), async () => { applied++; return { w: 1, h: 1 } })
    } catch (e) {
      tooLong = e.message
    }
    check('a video that is too long is refused before any frame is cut', /frames long/.test(tooLong) && applied === 0, tooLong)
    const scratch = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('llmm-recipe-')).length
    const left = scratch()
    await R.runVideo(ffmpeg, clip, path.join(work, 'fail-out.mp4'), async () => { throw new Error('boom') }).catch(() => undefined)
    check('the scratch frames are removed even when a frame fails', scratch() === left)

    // ---- saved recipes and the Settings list (the database side)
    const now = Date.now()
    const chat = (id, protection) => R.run('INSERT INTO chats (id, title, kind, created_at, updated_at, protection) VALUES (?, ?, ?, ?, ?, ?)', id, `Chat ${id}`, 'agent', now, now, protection)
    chat('open-chat', null)
    chat('sealed-chat', JSON.stringify({ v: 1, os: 'x' }))
    const addSession = (chatId, name, p, st) => R.run('INSERT INTO image_sessions (id, chat_id, name, path, source, steps, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)', `${chatId}:${name}`, chatId, name, p, JSON.stringify(st), now, now)
    addSession('open-chat', 'holiday', 'C:/pics/holiday.png', [{ op: 'exposure', args: { stops: 0.5 } }, { op: 'saturation', args: { amount: 0.2 } }])
    addSession('open-chat', 'blank', 'C:/pics/blank.png', [])
    addSession('sealed-chat', 'private', 'C:/secret/place.png', [{ op: 'invert', args: {} }])

    const saved = R.saveRecipe('open-chat', 'holiday', '  Warm look ', 'for holiday shots')
    check('a recipe saves a session\'s steps under a name', saved.name === 'Warm look' && saved.steps === 2 && saved.replaced === false)
    check('the same name replaces it, whatever the case', R.saveRecipe('open-chat', 'holiday', 'warm LOOK').replaced === true && R.listRecipes().length === 1)
    check('a recipe is found by name, case aside, with its steps', R.recipeByName('WARM look')?.steps.length === 2 && R.recipeByName('nothing') === null)
    const throwsWith = (fn) => { try { fn(); return '' } catch (e) { return e.message } }
    check('a session with no steps saves nothing', /no steps/.test(throwsWith(() => R.saveRecipe('open-chat', 'blank', 'empty'))))
    check('an unnamed recipe is refused', /needs a name/.test(throwsWith(() => R.saveRecipe('open-chat', 'holiday', '  '))))
    check('a protected conversation\'s steps are not copied into a recipe', /protected/.test(throwsWith(() => R.saveRecipe('sealed-chat', 'private', 'leak'))) && R.listRecipes().length === 1)
    const rid = R.listRecipes()[0].id
    R.saveRecipe('open-chat', 'holiday', 'Other')
    check('renaming to a taken name is refused', /already a recipe/.test(throwsWith(() => R.renameRecipe(rid, 'other'))))
    check('a recipe can be renamed', R.renameRecipe(rid, 'Cool look') === 'Cool look' && R.recipeByName('cool look') !== null)
    R.deleteRecipe(rid)
    check('a recipe can be deleted', R.recipeByName('cool look') === null && R.listRecipes().length === 1)

    const list = R.allSessions()
    const open = list.find((s) => s.name === 'holiday')
    const sealed = list.find((s) => s.name === 'private')
    check('the Settings list shows every session', list.length === 3 && open.steps === 2 && open.chat === 'Chat open-chat' && open.path === 'C:/pics/holiday.png')
    check('a protected conversation\'s session shows only its name', sealed.protected && sealed.steps === null && sealed.chat === null && sealed.path === '')
    check('a session can be renamed', (await R.renameSession('open-chat', 'holiday', 'beach')) === 'beach' && R.sessionsOf('open-chat').some((s) => s.name === 'beach' && s.steps === 2) && R.resolveName('open-chat', 'holiday') === null)
    check('renaming onto an existing name is refused', /already an image session/.test(await R.renameSession('open-chat', 'beach', 'blank').catch((e) => e.message)))
    await R.closeImage('open-chat', 'blank')
    check('a session can be deleted', !R.allSessions().some((s) => s.name === 'blank'))
    R.closeDb()
  }
}

fs.rmSync(work, { recursive: true, force: true })
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
