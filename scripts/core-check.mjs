/**
 * Checks the small pieces of the main process that take values from outside — the bridge's
 * inputs, the atomic import copy, the window's URL rules — and two storage contracts: the
 * request-log index exists after migrating, and the stats queries run against a real database.
 *
 *   node scripts/core-check.mjs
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

let dbModule = null
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-core-'))
process.env.LLMM_APPDATA_DIR = path.join(work, 'appdata')

async function bundle(entry, name, external = ['node:sqlite']) {
  const outfile = path.join(work, `${name}.mjs`)
  await build({
    entryPoints: [path.join(ROOT, entry)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    external,
    logLevel: 'error',
    alias: { '@shared': path.join(ROOT, 'src/shared'), electron: path.join(ROOT, 'scripts/electron-stub.mjs') }
  })
  return import(pathToFileURL(outfile).href)
}

try {
  console.log('\nbridge inputs')
  const inputs = await bundle('src/main/storage/inputs.ts', 'inputs')

  check('an ordinary extension is kept', inputs.safeExtension('notes.txt') === 'txt')
  check('the last extension of several is used', inputs.safeExtension('a.tar.gz') === 'gz')
  check('an alternate data stream suffix is refused', inputs.safeExtension('a.txt:stream') === 'bin')
  check('illegal characters are refused', inputs.safeExtension('a.t<x>t') === 'bin')
  check('no extension is bin', inputs.safeExtension('README') === 'bin')
  check('a very long extension is refused', inputs.safeExtension('a.' + 'x'.repeat(40)) === 'bin')
  check('a non-string is bin', inputs.safeExtension(undefined) === 'bin')

  check('owner/name is accepted', inputs.validHfRepo('bartowski/Llama-3.2-1B-Instruct-GGUF') === 'bartowski/Llama-3.2-1B-Instruct-GGUF')
  check('a dotted repo name is accepted', inputs.validHfRepo('org/model.v2_x-1') === 'org/model.v2_x-1')
  check('a parent-folder owner is refused', inputs.validHfRepo('../x') === null)
  check('a parent-folder name is refused', inputs.validHfRepo('owner/..') === null)
  check('a nested path is refused', inputs.validHfRepo('a/b/c') === null)
  check('a backslash path is refused', inputs.validHfRepo('a\\b') === null)
  check('a bare name is refused', inputs.validHfRepo('justaname') === null)
  check('a non-string is refused', inputs.validHfRepo({ x: 1 }) === null)
  check('the folder name flattens the slash', inputs.repoFolderName('a/b') === 'a__b')

  check('a repo folder in a file path is kept', JSON.stringify(inputs.hfSubfolders('Q8_0/model.gguf')) === '["Q8_0"]')
  check('a file at the top has no folder', inputs.hfSubfolders('model.gguf').length === 0)
  check('a parent-folder segment is not kept', inputs.hfSubfolders('../x/model.gguf').length === 0 && inputs.hfSubfolders('a/../model.gguf').length === 0)
  check('a drive or stream colon is not kept', inputs.hfSubfolders('C:/model.gguf').length === 0 && inputs.hfSubfolders('a:b/model.gguf').length === 0)
  check('a backslash or a trailing dot is not kept', inputs.hfSubfolders('a\\b/model.gguf').length === 0 && inputs.hfSubfolders('a./model.gguf').length === 0)
  const rep = inputs.repeatedBaseNames(['BF16/model.gguf', 'Q8_0/Model.GGUF', 'Q4/other.gguf', 'readme.md'])
  check('the same file name in two folders is spotted, in any case', rep.size === 1 && rep.has('model.gguf'))
  check('names that are all different repeat nothing', inputs.repeatedBaseNames(['a/x-1.gguf', 'b/x-2.gguf']).size === 0)

  check('a normal limit passes', inputs.clampLimit(50) === 50)
  check('minus one does not mean every row', inputs.clampLimit(-1) === 1)
  check('a huge limit is capped', inputs.clampLimit(1e9) === 1000)
  check('a fraction is floored', inputs.clampLimit(7.9) === 7)
  check('junk falls back to the default', inputs.clampLimit('lots') === 100 && inputs.clampLimit(undefined) === 100 && inputs.clampLimit(NaN) === 100)

  check('a tag is trimmed', inputs.cleanTag('  coding ') === 'coding')
  check('a non-string tag is refused', inputs.cleanTag(42) === null && inputs.cleanTag(null) === null && inputs.cleanTag({}) === null)
  check('an empty tag is refused', inputs.cleanTag('   ') === null)
  check('an over-long tag is refused', inputs.cleanTag('x'.repeat(65)) === null)

  check('https opens externally', inputs.isSafeExternalUrl('https://example.com/a?b=1'))
  check('http opens externally', inputs.isSafeExternalUrl('http://localhost:8080'))
  check('file: does not', !inputs.isSafeExternalUrl('file:///C:/Windows/System32/calc.exe'))
  check('javascript: does not', !inputs.isSafeExternalUrl('javascript:alert(1)'))
  check('a custom protocol does not', !inputs.isSafeExternalUrl('ms-msdt:/id'))
  check('garbage does not', !inputs.isSafeExternalUrl('not a url') && !inputs.isSafeExternalUrl(undefined))

  const packaged = pathToFileURL(path.join(work, 'renderer', 'index.html')).href
  check('the packaged page may stay', inputs.isAppUrl(packaged, packaged))
  check('and with a fragment or query', inputs.isAppUrl(packaged + '#/chat?x=1', packaged))
  check('another local file may not be navigated to', !inputs.isAppUrl(pathToFileURL(path.join(work, 'other.html')).href, packaged))
  check('a web page may not', !inputs.isAppUrl('https://example.com/', packaged))
  check('the dev server origin may stay', inputs.isAppUrl('http://localhost:5173/some/route', 'http://localhost:5173/'))
  check('another origin may not', !inputs.isAppUrl('http://localhost:5174/', 'http://localhost:5173/') && !inputs.isAppUrl('http://evil.test/', 'http://localhost:5173/'))

  console.log('\nstop or timeout')
  const { stopOrTimeout, stopOrTimeoutScope } = await bundle('src/main/stop-or-timeout.ts', 'stop-or-timeout')
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const spent = new AbortController()
  spent.abort(new Error('already stopped'))
  const fromSpent = stopOrTimeout(spent.signal, 60_000)
  check('a stop that already fired aborts at once, with its own reason', fromSpent.aborted && fromSpent.reason?.message === 'already stopped')
  const later = new AbortController()
  const fromLater = stopOrTimeoutScope(later.signal, 60_000)
  check('nothing aborts while neither has fired', !fromLater.signal.aborted)
  later.abort(new Error('user stop'))
  check('a later stop carries through with its reason', fromLater.signal.aborted && fromLater.signal.reason?.message === 'user stop')
  const quick = stopOrTimeout(undefined, 30)
  check('the timeout has not fired yet', !quick.aborted)
  await pause(120)
  check('the timeout aborts with a TimeoutError', quick.aborted && quick.reason?.name === 'TimeoutError', String(quick.reason))
  const released = stopOrTimeoutScope(undefined, 30)
  released.release()
  await pause(120)
  check('after release the timeout never fires', !released.signal.aborted)
  const keptStop = new AbortController()
  const releasedWithStop = stopOrTimeoutScope(keptStop.signal, 60_000)
  releasedWithStop.release()
  keptStop.abort(new Error('late'))
  check('after release a stop is no longer passed on', !releasedWithStop.signal.aborted)

  console.log('\nimport copy')
  const { copyAtomic } = await bundle('src/main/storage/copy-atomic.ts', 'copy')
  const srcDir = path.join(work, 'src')
  const dstDir = path.join(work, 'dst')
  fs.mkdirSync(srcDir, { recursive: true })
  fs.mkdirSync(dstDir, { recursive: true })
  fs.writeFileSync(path.join(srcDir, 'm.gguf'), 'GGUF-bytes')
  await copyAtomic(path.join(srcDir, 'm.gguf'), path.join(dstDir, 'm.gguf'))
  check('a copy lands under its real name', fs.readFileSync(path.join(dstDir, 'm.gguf'), 'utf8') === 'GGUF-bytes')
  check('and leaves no partial file behind', fs.readdirSync(dstDir).join() === 'm.gguf', fs.readdirSync(dstDir).join())
  let threw = false
  try {
    await copyAtomic(path.join(srcDir, 'missing.gguf'), path.join(dstDir, 'x.gguf'))
  } catch {
    threw = true
  }
  check('a missing source throws', threw)
  check('and leaves nothing in the folder', fs.readdirSync(dstDir).join() === 'm.gguf', fs.readdirSync(dstDir).join())

  console.log('\nsettings: a save that fails')
  const settingsMod = await bundle('src/main/storage/settings.ts', 'settings')
  const before = settingsMod.loadSettings()
  const beforeConns = before.downloads.connections
  const tmpPath = path.join(process.env.LLMM_APPDATA_DIR, `.settings.${process.pid}.tmp`)
  fs.mkdirSync(tmpPath, { recursive: true })
  fs.writeFileSync(path.join(tmpPath, 'blocker'), 'x') // the temp path is a non-empty directory, so the write cannot succeed
  let saveError = null
  try {
    settingsMod.patchSettings({ downloads: { ...before.downloads, connections: beforeConns === 4 ? 6 : 4 } })
  } catch (err) {
    saveError = err
  }
  check('a failed save throws to its caller', saveError !== null)
  check('the live settings are unchanged after it', settingsMod.loadSettings().downloads.connections === beforeConns, String(settingsMod.loadSettings().downloads.connections))
  check('no temp file is left behind', !fs.existsSync(tmpPath))
  const ok = settingsMod.patchSettings({ downloads: { ...before.downloads, connections: beforeConns === 4 ? 6 : 4 } })
  check('the next save works and is what is live', settingsMod.loadSettings().downloads.connections === ok.downloads.connections && ok.downloads.connections !== beforeConns)

  console.log('\nexport filenames: device names')
  const names = await bundle('src/main/storage/filenames.ts', 'filenames')
  const DEVICE = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i
  for (const title of ['con', 'CON', 'con.v2', 'NUL.txt', 'COM1.log', 'LPT¹', 'aux .x', 'Con.tar.gz']) {
    const stem = names.exportFilename(title, 'fallback')
    // What the file is called on disk is `${stem}.md`; Windows judges the part before the first dot.
    const device = `${stem}.md`.split('.')[0].replace(/ +$/, '')
    check(`"${title}" does not become a device name`, !DEVICE.test(device), `${stem}.md`)
  }
  check('an ordinary name is untouched', names.exportFilename('console.log notes', 'fallback') === 'console.log notes')
  {
    // An emoji straddling the 60-unit cut used to leave a lone surrogate, which the filesystem writes as U+FFFD.
    const cut = names.exportFilename(`${'a'.repeat(59)}\u{1F600} tail`, 'fallback')
    check('an emoji at the cut is kept whole, not split', cut === 'a'.repeat(59) + '\u{1F600}', JSON.stringify(cut))
    check('and no name carries a lone surrogate', !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(names.exportFilename('x'.repeat(58) + '\u{1F600}\u{1F600}\u{1F600}', 'fallback')))
    check('sixty code points of emoji are kept', Array.from(names.exportFilename('\u{1F600}'.repeat(70), 'fallback')).length === 60)
  }

  console.log('\ndatabase')
  const db = await bundle('src/main/storage/db.ts', 'db')
  dbModule = db
  const idx = db.all("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='requests'").map((r) => r.name)
  check('requests are indexed by model after migrating', idx.includes('idx_requests_model'), idx.join(','))
  const busy = db.getDb().prepare('PRAGMA busy_timeout').get()
  check('the database waits for a lock instead of failing at once', Object.values(busy)[0] === 5000, JSON.stringify(busy))

  // The grouped count in the stats view must agree with a count per model.
  db.run("INSERT INTO requests (ts, endpoint, model_id) VALUES (1, '/v1/chat', 'a'), (2, '/v1/chat', 'a'), (3, '/v1/chat', 'b')")
  const grouped = new Map(db.all('SELECT model_id, COUNT(*) AS n FROM requests GROUP BY model_id').map((r) => [r.model_id, r.n]))
  check('the grouped request count matches per model', grouped.get('a') === 2 && grouped.get('b') === 1)

  // A failing rollback must not replace the error that caused it.
  let seen = ''
  try {
    db.transaction(() => {
      db.getDb().exec('ROLLBACK') // SQLite already ended it; the wrapper's own rollback will now fail
      throw new Error('the real reason')
    })
  } catch (err) {
    seen = String(err.message)
  }
  check('the original error survives a rollback that fails', seen === 'the real reason', seen)
  db.closeDb()
} catch (err) {
  fail++
  console.log(`  FAIL  unexpected error: ${err?.stack ?? err}`)
} finally {
  try {
    dbModule?.closeDb()
    fs.rmSync(work, { recursive: true, force: true })
  } catch {
    /* a temp folder left behind is harmless */
  }
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
