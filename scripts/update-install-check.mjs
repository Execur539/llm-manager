/**
 * The update installer's decisions, run against the shipping module.
 *
 * Installing hands over to the new version instead of swapping files behind the app's back (see
 * src/main/update/install.ts). This checks every decision that hand-off rests on: which file is
 * replaced, where the download waits, what a recorded install means to whichever version starts
 * next, which shortcuts get a forwarder, and that the final rename retries rather than giving up
 * at the first sharing violation. The launcher and the stub themselves are run for real by
 * scripts/launcher-check.mjs.
 *
 *   node scripts/update-install-check.mjs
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
    console.log(`  PASS  ${name}`)
  } else {
    fail++
    console.log(`  FAIL  ${name} ${extra}`)
  }
}

// Transpile the one module and import it, so what is tested is what ships.
const built = await esbuild.build({
  entryPoints: [path.join(ROOT, 'src', 'main', 'update', 'install.ts')],
  format: 'esm',
  platform: 'node',
  write: false,
  bundle: false
})
const tmpMod = path.join(os.tmpdir(), `llmm-install-${process.pid}.mjs`)
await fsp.writeFile(tmpMod, built.outputFiles[0].text, 'utf8')
const m = await import(`file://${tmpMod.replace(/\\/g, '/')}`)

const cache = 'C:\\Users\\u\\AppData\\Local\\LLMManager'
const cacheExe = `${cache}\\runtime-1.0.11\\LLM Manager.exe`
const folder = 'D:\\Apps\\LLM-Manager'
const portable = `${folder}\\LLM-Manager-portable.exe`
const on = (...files) => (f) => files.some((x) => x.toLowerCase() === f.toLowerCase())

// ---------------------------------------------------------------- which file is replaced

console.log('\nAn update replaces the portable exe the user launches')
{
  const pick = (input) => m.chooseUpdateTarget({ appExe: cacheExe, cacheRoot: cache, ...input })
  const remembered = pick({ rememberedExe: portable, exists: () => true })
  check('a run started from a taskbar pin updates the exe an earlier run came from', remembered.target === portable)
  check('a remembered exe that has gone is not used', 'error' in pick({ rememberedExe: 'D:\\gone\\LLM-Manager-portable.exe', exists: () => false }))
  check('the exe the launcher names is the one replaced', pick({ portableExe: portable, portableDir: folder, exists: on(portable) }).target === portable)
  check('never the unpacked copy the app runs from', pick({ portableExe: cacheExe, portableDir: folder, exists: on(portable, cacheExe) }).target === portable)
  check(
    'never a download still waiting to install: the real exe beside it is',
    pick({ portableExe: `${folder}\\.update-2.0.0-1.exe`, portableDir: folder, exists: () => true }).target === portable
  )
  check('a launcher that only passed its folder still has its exe found', pick({ portableDir: folder, exists: on(portable) }).target === portable)
  const blind = pick({ exists: on(cacheExe) })
  check('a copy started from its unpacked files is told why it cannot update', 'error' in blind && /unpacked/.test(blind.error))
  check(
    'an install elsewhere is not overwritten with the portable exe',
    'error' in m.chooseUpdateTarget({ appExe: 'C:\\Program Files\\LLM Manager\\LLM Manager.exe', cacheRoot: cache, exists: () => true })
  )
}

console.log('\nAn update an older version put in the wrong place is found')
{
  const found = m.misplacedLauncher({ portableExe: cacheExe, portableDir: folder, cacheRoot: cache, exists: on(portable, cacheExe) })
  check('a launcher in the cache, handed the real folder, is copied to it', found?.from === cacheExe && found?.to === portable)
  check('an ordinary launch has nothing to repair', m.misplacedLauncher({ portableExe: portable, portableDir: folder, cacheRoot: cache, exists: on(portable) }) === null)
  check('without the real folder there is nothing to repair', m.misplacedLauncher({ portableExe: cacheExe, cacheRoot: cache, exists: on(cacheExe) }) === null)
}

// ---------------------------------------------------------------- the download

console.log('\nThe download waits beside the exe, under a name of its own')
{
  const staged = m.stagedPath(portable, '1.8.0', 1234)
  check('in the same folder, so the final step is a rename on one drive', path.dirname(staged) === folder)
  check('hidden and versioned', path.basename(staged) === '.update-1.8.0-1234.exe', staged)
  check('a version cannot put anything but itself in the name', !/[\\/:]/.test(path.basename(m.stagedPath(portable, '1.8.0/../../x', 1))))
  check('is recognised as waiting to replace that exe', m.isStagedFor(staged, portable))
  check('the exe itself is not a download', !m.isStagedFor(portable, portable))
  check('a download in another folder is not trusted to replace this exe', !m.isStagedFor(`E:\\elsewhere\\.update-1.8.0-1.exe`, portable))
  check('nor is any other file in the folder', !m.isStagedFor(`${folder}\\notes.exe`, portable))
}

console.log('\nThe download is checked before it is used')
{
  const hex = 'a'.repeat(64)
  check("GitHub's digest is read", m.parseDigest(`sha256:${hex}`) === hex)
  check('in any case', m.parseDigest(`SHA256:${hex.toUpperCase()}`) === hex)
  check('a missing digest is null, not a pass', m.parseDigest(undefined) === null && m.parseDigest(null) === null)
  check('a malformed one is null', m.parseDigest('sha256:abc') === null && m.parseDigest(`md5:${hex}`) === null)
  check('a Windows program starts with MZ', m.looksLikeExe(Buffer.from('MZ\x90\x00')))
  check('an HTML error page does not', !m.looksLikeExe(Buffer.from('<!DOCTYPE html>')))
  check('nor does nothing', !m.looksLikeExe(Buffer.alloc(0)))
}

// ---------------------------------------------------------------- what a recorded install means

console.log('\nA recorded install, as seen by whichever version starts next')
{
  const pending = { version: '1.8.0', staged: m.stagedPath(portable, '1.8.0', 1), target: portable, from: '1.7.3', at: 1_000_000 }
  check('the new version sees it has arrived', m.pendingVerdict(pending, '1.8.0', 1_000_000 + 5_000) === 'arrived')
  check('so does a later one', m.pendingVerdict(pending, '1.9.0', 1_000_000 + 5_000) === 'arrived')
  check('the old version waits while the new one may still be unpacking', m.pendingVerdict(pending, '1.7.3', 1_000_000 + 60_000) === 'starting')
  check(
    'and calls it failed once it is well past starting',
    m.pendingVerdict(pending, '1.7.3', 1_000_000 + m.START_GRACE_MS + 1) === 'failed'
  )
  check('a record survives the round trip', JSON.stringify(m.parsePending(JSON.stringify(pending))) === JSON.stringify(pending))
  check('a damaged record is ignored', m.parsePending('{"version":') === null && m.parsePending('{"version":"1"}') === null)
  check('versions compare as numbers, not text', m.compareVersions('1.10.0', '1.9.9') > 0 && m.compareVersions('v1.7.2', '1.7.2') === 0)
}

console.log('\nVersions order the way semver does')
{
  const cv = m.compareVersions
  check('a release candidate is older than its release', cv('1.7.0-rc.1', '1.7.0') < 0 && cv('1.7.0', '1.7.0-rc.1') > 0)
  check('a beta is older than its release, not equal', cv('1.7.0-beta', '1.7.0') < 0)
  check('the next patch is newer than a release candidate of the last', cv('1.7.1', '1.7.0-rc.1') > 0)
  check('equal versions are equal, with or without a v', cv('1.7.0', '1.7.0') === 0 && cv('v1.7.0', '1.7.0') === 0)
  check('a fourth zero part changes nothing', cv('1.7.0.0', '1.7.0') === 0)
  check('pre-release identifiers compare numerically', cv('1.7.0-rc.2', '1.7.0-rc.10') < 0)
  check('alpha < beta < rc', cv('1.0.0-alpha', '1.0.0-beta') < 0 && cv('1.0.0-beta', '1.0.0-rc.1') < 0)
  check('a shorter tail is older than a longer one that starts the same', cv('1.0.0-rc', '1.0.0-rc.1') < 0)
  check('build metadata is ignored', cv('1.7.0+abc', '1.7.0') === 0)
  check('same pre-release is equal', cv('1.7.0-rc.1', '1.7.0-rc.1') === 0)
}

console.log('\nA malformed release feed is refused, not read into')
{
  const good = { tag_name: 'v1.8.0', body: 'notes', assets: [{ name: 'a.exe', browser_download_url: 'https://x/a.exe', size: 5, digest: 'sha256:' + 'a'.repeat(64) }] }
  const ok = m.validateRelease(good)
  check('a real release passes with its assets', ok?.tag_name === 'v1.8.0' && ok.assets.length === 1 && ok.assets[0].size === 5)
  check('null, a string and an array are refused', m.validateRelease(null) === null && m.validateRelease('x') === null && m.validateRelease([]) === null)
  check('a rate-limit reply (no tag) is refused', m.validateRelease({ message: 'API rate limit exceeded' }) === null)
  check('a missing assets list is refused', m.validateRelease({ tag_name: 'v1' }) === null)
  check('assets that are not a list are refused', m.validateRelease({ tag_name: 'v1', assets: {} }) === null)
  check('a non-string tag is refused', m.validateRelease({ tag_name: 7, assets: [] }) === null)
  const sloppy = m.validateRelease({ tag_name: 'v1', assets: [null, { name: 3 }, { name: 'ok.exe', browser_download_url: 'u' }] })
  check('broken asset entries are dropped, good ones kept', sloppy?.assets.length === 1 && sloppy.assets[0].name === 'ok.exe')
}

console.log('\nDownload progress is throttled')
{
  let clock = 0
  const seen = []
  const t = m.throttleProgress((p) => seen.push(p.done), 250, () => clock)
  for (let i = 1; i <= 1000; i++) {
    clock = i // 1 ms apart: 1000 chunks in one second
    t.push({ done: i, total: 1000 })
  }
  check('a burst of chunks collapses to a handful of messages', seen.length >= 3 && seen.length <= 6, `${seen.length}`)
  check('the first chunk goes straight out', seen[0] === 1)
  t.flush()
  check('the final value always passes', seen[seen.length - 1] === 1000)
  const n = seen.length
  t.flush()
  check('flushing again repeats nothing', seen.length === n)
  const two = []
  const t2 = m.throttleProgress((p) => two.push(p.done), 250, () => clock)
  clock += 1000
  t2.push({ done: 1, total: 2 })
  clock += 1000
  t2.push({ done: 2, total: 2 })
  t2.flush()
  check('well-spaced updates are all delivered once', two.join(',') === '1,2')
}

// ---------------------------------------------------------------- forwarders

console.log('\nShortcuts to an unpacked copy are recognised')
{
  check('a removed version\'s app gets a forwarder', m.isRuntimeExe(`${cache}\\runtime-1.6.2\\LLM Manager.exe`, cache))
  check('in any case', m.isRuntimeExe(`${cache.toLowerCase()}\\RUNTIME-1.6.2\\llm manager.exe`, cache))
  check('not the stub itself', !m.isRuntimeExe(`${cache}\\LLM Manager.exe`, cache))
  check('not another program in the folder', !m.isRuntimeExe(`${cache}\\runtime-1.6.2\\resources\\vendor\\llama-server.exe`, cache))
  check('not a folder of the same name somewhere else', !m.isRuntimeExe(`D:\\runtime-1.6.2\\LLM Manager.exe`, cache))
}

// ---------------------------------------------------------------- the final rename, on real files

console.log('\nThe new version takes the old exe\'s place')
const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'llmm-install-test-'))
{
  const target = path.join(work, 'LLM-Manager-portable.exe')
  const staged = m.stagedPath(target, '1.8.0', Date.now())
  await fsp.writeFile(target, 'OLD VERSION')
  await fsp.writeFile(staged, 'NEW VERSION')
  const ok = await m.replaceWithRetry(staged, target, { rename: (a, b) => fsp.rename(a, b), tries: 3, delayMs: 50 })
  check('the rename reports success', ok)
  check('the exe now holds the new version', fs.readFileSync(target, 'utf8') === 'NEW VERSION')
  check('the download is gone, not left beside it', !fs.existsSync(staged))
  check('exactly one exe remains', fs.readdirSync(work).filter((f) => f.endsWith('.exe')).length === 1)
}
{
  // A file held open the way a scanner holds it: two refusals, then it lets go.
  let refusals = 2
  let calls = 0
  const started = Date.now()
  const ok = await m.replaceWithRetry('a', 'b', {
    tries: 5,
    delayMs: 100,
    rename: async () => {
      calls++
      if (refusals-- > 0) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
    }
  })
  check('a file held for a moment is waited out', ok && calls === 3)
  check('and actually waited for between attempts', Date.now() - started >= 180, `${Date.now() - started}ms`)
}
{
  const target = path.join(work, 'no-such-folder', 'LLM-Manager-portable.exe')
  const staged = path.join(work, '.update-9.9.9-1.exe')
  await fsp.writeFile(staged, 'NEW VERSION')
  const ok = await m.replaceWithRetry(staged, target, { rename: (a, b) => fsp.rename(a, b), tries: 2, delayMs: 20 })
  check('a rename that can never work gives up and says so', ok === false)
  check('without losing the download, so the running version can report it', fs.existsSync(staged))
}

console.log('\nWhat the user is told')
{
  check('a version that never started says this one was kept', /was kept/.test(m.notStartedText('1.8.0')))
  check('one that could not replace the exe names the file', m.notReplacedText('1.8.0', portable).includes(portable))
}

console.log('\nThe version that started this one is waited for, then ended')
{
  const { spawn } = await import('node:child_process')
  // The shared stub has no `shell`, which this module imports; this one adds it. The app data
  // folder is redirected so the logger writes into the throwaway folder, not the user's.
  const stub = path.join(work, 'electron-stub.mjs')
  await fsp.writeFile(stub, `export const app = { isPackaged: false, getPath: () => ${JSON.stringify(work)} }
export const shell = {}
export default { app, shell }
`)
  process.env.LLMM_APPDATA_DIR = path.join(work, 'appdata')
  const upd = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'main', 'update', 'index.ts')],
    format: 'esm',
    platform: 'node',
    bundle: true,
    write: false,
    logLevel: 'error',
    external: ['electron', 'better-sqlite3'],
    alias: { '@shared': path.join(ROOT, 'src', 'shared'), electron: stub }
  })
  const updMod = path.join(os.tmpdir(), `llmm-update-${process.pid}.mjs`)
  await fsp.writeFile(updMod, upd.outputFiles[0].text, 'utf8')
  const u = await import(`file://${updMod.replace(/\\/g, '/')}`)
  const alive = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  // A predecessor that has already gone costs nothing.
  const quick = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true })
  await new Promise((r) => quick.once('exit', r))
  process.env.LLMM_UPDATE_FROM_PID = String(quick.pid)
  let t0 = Date.now()
  await u.waitForPreviousVersion(5000)
  check('one that has already exited is not waited for', Date.now() - t0 < 1000, `${Date.now() - t0}ms`)

  // One that hangs past the deadline is ended, and the call returns once it is gone.
  const hung = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  await new Promise((r) => setTimeout(r, 300))
  process.env.LLMM_UPDATE_FROM_PID = String(hung.pid)
  t0 = Date.now()
  await u.waitForPreviousVersion(600)
  check('one that hangs past the deadline is waited for that long', Date.now() - t0 >= 550, `${Date.now() - t0}ms`)
  check('and is then ended', !alive(hung.pid))
  check('with the answer coming back promptly after that', Date.now() - t0 < 4000, `${Date.now() - t0}ms`)
  if (alive(hung.pid)) hung.kill()
  check('the variable is consumed so a later start does not wait again', process.env.LLMM_UPDATE_FROM_PID === undefined)
  await fsp.rm(updMod, { force: true }).catch(() => undefined)
}

await fsp.rm(work, { recursive: true, force: true }).catch(() => undefined)
await fsp.rm(tmpMod, { force: true }).catch(() => undefined)

console.log(`\n${pass} passed, ${fail} failed\n`)
process.exit(fail ? 1 : 0)
