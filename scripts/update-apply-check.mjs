/**
 * What applyUpdate does when it cannot finish, run against the shipping module with a fake
 * release feed, a fake download and an Electron stand-in.
 *
 * Two things went wrong here:
 *
 *   - Recording the pending update was the one step outside any try, so a failed write rejected
 *     the whole call and left the downloaded exe sitting beside the user's.
 *   - Nothing stopped a second apply running beside the first.
 *
 * Nothing is installed or launched: the write is made to fail before the new version would be
 * started, and the second call is refused before it downloads anything.
 *
 *   node scripts/update-apply-check.mjs
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

let pass = 0
let fail = 0
const check = (name, cond, extra = '') => {
  if (cond) {
    pass++
    console.log(`  ok   ${name}`)
  } else {
    fail++
    console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`)
  }
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-upd-'))
const userData = path.join(work, 'userData')
const exeDir = path.join(work, 'portable')
fs.mkdirSync(userData, { recursive: true })
fs.mkdirSync(exeDir, { recursive: true })
const portable = path.join(exeDir, 'LLM-Manager-portable.exe')
fs.writeFileSync(portable, 'old version')

process.env.LLMM_APPDATA_DIR = path.join(work, 'appdata')
process.env.LLMM_UPDATE_FEED = 'http://feed.invalid/latest'
process.env.LLMM_PORTABLE_EXE = portable

// An Electron that says it is a packaged 1.0.0 whose data lives in the throwaway folder.
const stub = path.join(work, 'electron-fake.mjs')
fs.writeFileSync(
  stub,
  `export const app = {
     isPackaged: true,
     getVersion: () => '1.0.0',
     getPath: (name) => (name === 'exe' ? ${JSON.stringify(portable)} : ${JSON.stringify(userData)}),
     getAppPath: () => ${JSON.stringify(work)},
     quit: () => {}
   }
   export const shell = {}
   export const safeStorage = { isEncryptionAvailable: () => false }
   export default { app, shell, safeStorage }`
)

const out = path.join(work, 'update.mjs')
await esbuild.build({
  stdin: { contents: `export { applyUpdate } from './src/main/update/index'`, resolveDir: ROOT, loader: 'ts' },
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: ['node:sqlite'],
  logLevel: 'error',
  alias: { '@shared': path.join(ROOT, 'src/shared'), electron: stub }
})
const { applyUpdate } = await import(`file://${out.replace(/\\/g, '/')}`)

const SIZE = 4096
const exeBytes = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(SIZE - 2)])
const downloadUrl = 'http://feed.invalid/LLM-Manager-portable.exe'
let downloads = 0
const realFetch = globalThis.fetch
globalThis.fetch = async (url) => {
  if (String(url).startsWith('http://feed.invalid/latest')) {
    return Response.json({
      tag_name: 'v9.9.9',
      body: 'notes',
      published_at: '2026-01-01T00:00:00Z',
      assets: [{ name: 'LLM-Manager-portable.exe', browser_download_url: downloadUrl, size: SIZE }]
    })
  }
  downloads++
  // Slow enough that a second call arrives while the first is still downloading.
  await new Promise((r) => setTimeout(r, 150))
  return new Response(exeBytes, { status: 200, headers: { 'content-length': String(SIZE) } })
}

// The pending record is the one write made to fail.
const realWrite = fsp.writeFile
fsp.writeFile = async (file, ...rest) => {
  if (String(file).endsWith('update-pending.json')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
  return realWrite.call(fsp, file, ...rest)
}

const watchdog = setTimeout(() => {
  console.log('  FAIL timed out')
  process.exit(2)
}, 25_000)

try {
  const first = applyUpdate(downloadUrl, () => undefined)
  await new Promise((r) => setTimeout(r, 50))
  const second = await applyUpdate(downloadUrl, () => undefined)
  check('a second apply while one is running is refused', !second.ok && /already/i.test(second.message), second.message)

  const result = await first
  check('a failed pending-record write returns a result instead of throwing', result.ok === false, JSON.stringify(result))
  check('and says nothing was changed', /Nothing was changed/.test(result.message), result.message)
  check('the downloaded exe is removed', fs.readdirSync(exeDir).every((f) => !f.startsWith('.update-')), fs.readdirSync(exeDir).join(','))
  check('the original exe is untouched', fs.readFileSync(portable, 'utf8') === 'old version')
  check('only one download was made', downloads === 1, `${downloads}`)

  // The guard is released after a failure, so the user can try again. (The write still fails, so
  // nothing here ever gets as far as starting the fake download.)
  const again = await applyUpdate(downloadUrl, () => undefined)
  check('after a failure a new attempt is allowed', !/already/i.test(again.message), again.message)
} finally {
  clearTimeout(watchdog)
  fsp.writeFile = realWrite
  globalThis.fetch = realFetch
  try {
    fs.rmSync(work, { recursive: true, force: true })
  } catch {
    /* the OS temp folder is swept eventually */
  }
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
