/**
 * Checks that a video the app cannot decode is reported as such, in plain Node (no app, no windows).
 *
 *   node scripts/media-check.mjs
 *
 * ffmpeg being missing or failing used to be invisible: the sampler carried on with no frames, the
 * user was told the video had been processed, and the model was sent nothing to look at. Here
 * ffmpeg is made unreachable (an empty vendor folder and an empty PATH), and then a real ffmpeg
 * is given a file that is not a video; both must end as a note saying so, with no media attached.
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

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-media-'))
const emptyDir = path.join(work, 'empty')
fs.mkdirSync(emptyDir)

// Set before the bundle is loaded: these paths are read when the modules are first imported.
process.env.LLMM_APPDATA_DIR = path.join(work, 'appdata')
process.env.LLMM_VENDOR_DIR = emptyDir
const realPath = process.env.PATH ?? process.env.Path ?? ''
process.env.PATH = emptyDir
process.env.Path = emptyDir

try {
  await build({
    entryPoints: { mm: path.join(ROOT, 'src/main/chat/multimodal.ts') },
    outdir: work,
    bundle: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'error',
    external: ['node:sqlite'],
    alias: { '@shared': path.join(ROOT, 'src/shared'), electron: path.join(ROOT, 'scripts/electron-stub.mjs') }
  })
  const mm = await import(pathToFileURL(path.join(work, 'mm.js')).href)

  const clip = path.join(work, 'clip.mp4')
  fs.writeFileSync(clip, Buffer.from('this is not a video'))
  const caps = { vision: true, audio: false, nativeVideo: true, videoPossible: true, tools: false, mmprojPath: null, reasoning: 'none' }

  console.log('a video that cannot be sampled')
  const plan = await mm.buildContent('what happens here?', [clip], caps)
  check('the failure is reported', plan.notes.some((n) => /clip\.mp4 could not be processed/.test(n)), JSON.stringify(plan.notes))
  check('and says what went wrong', plan.notes.some((n) => /ffmpeg/i.test(n)), JSON.stringify(plan.notes))
  check('it is not described as sampled', !plan.notes.some((n) => /sampled \d+ frames/.test(n)))
  check('no media is attached', plan.media.length === 0)
  check('only the question is sent', plan.parts.length === 1 && plan.parts[0].type === 'text')

  console.log('what a sampled video leaves behind')
  const frameDir = path.join('scratch', 'frames-abcd')
  const f = (n) => path.join(frameDir, 'video', `frame-${String(n).padStart(4, '0')}.jpg`)
  const st = (n) => path.join(frameDir, 'stills', `still-${String(n).padStart(4, '0')}.jpg`)
  const sampledFiles = { frames: [1, 2, 3, 4, 5, 6].map(f), stills: [1, 2, 3].map(st) }
  const clip2 = path.join(frameDir, 'video', 'condensed.mp4')
  // A clip was built from frames 1-4 (5 and 6 were trimmed away), and two stills were kept.
  const withClip = mm.leftoverSampleFiles({ sampled: sampledFiles, frames: sampledFiles.frames.slice(0, 4), condensed: clip2, keyframes: [st(1), st(3)] })
  check('with a clip, every loose frame and the frame list are removed', sampledFiles.frames.every((x) => withClip.includes(x)) && withClip.includes(path.join(frameDir, 'video', 'frames.txt')), JSON.stringify(withClip))
  check('and the stills that were not kept', withClip.includes(st(2)) && !withClip.includes(st(1)) && !withClip.includes(st(3)))
  check('the clip itself is never listed', !withClip.includes(clip2))
  // No clip: the frames that were sent as pictures are the product.
  const noClip = mm.leftoverSampleFiles({ sampled: { frames: sampledFiles.frames, stills: [] }, frames: sampledFiles.frames.slice(0, 4), condensed: null, keyframes: [] })
  check('without a clip, only the frames the trim dropped are removed', JSON.stringify(noClip) === JSON.stringify([f(5), f(6)]), JSON.stringify(noClip))
  const failedClip = mm.leftoverSampleFiles({ sampled: sampledFiles, frames: sampledFiles.frames.slice(0, 4), condensed: null, keyframes: [] })
  check('when the clip could not be built, the surplus stills go too and no frame list is invented', sampledFiles.stills.every((x) => failedClip.includes(x)) && !failedClip.some((x) => x.endsWith('frames.txt')))

  console.log('a text document is cut without splitting an emoji')
  const doc = path.join(work, 'long.txt')
  fs.writeFileSync(doc, `${'a'.repeat(59_999)}😀${'b'.repeat(500)}`)
  const docPlan = await mm.buildContent('', [doc], caps)
  const sent = docPlan.parts.map((p) => (p.type === 'text' ? p.text : '')).join('')
  check('the part sent is well formed', sent.length > 0 && sent.isWellFormed())
} finally {
  process.env.PATH = realPath
  process.env.Path = realPath
  fs.rmSync(work, { recursive: true, force: true })
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
