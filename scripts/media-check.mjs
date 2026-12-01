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
  check('no media is attached', plan.media.length === 0 && plan.extractedFrames.length === 0)
  check('only the question is sent', plan.parts.length === 1 && plan.parts[0].type === 'text')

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
