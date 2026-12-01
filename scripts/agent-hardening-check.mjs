/**
 * Checks for the agent's hardening, against the real modules (bundled with esbuild, no Electron):
 *
 *   - run_command: a program that reads standard input does not wait on it; a timeout of 0, a negative
 *     or a huge number falls back or is capped instead of killing the command at once
 *   - run_background: a folder that is not there is refused with a reason
 *   - sqlite_query stops reading at its limit; sqlite_execute runs every statement
 *   - git: a repository's own fsmonitor and external-diff settings do not run from the read tools;
 *     git_commit with paths commits only those paths
 *   - fetch_url: a public-looking name that resolves to a private address is refused
 *   - http_request: an object body is sent as JSON
 *   - read_many_files does not read a huge file whole
 *   - the approval prompt shows the code it asks about, and a hard-blocked command is asked every time
 *   - MCP: Stop ends a call and tells the server; one process per server however many connects overlap;
 *     a server removed mid-connect does not come back; a server's own request is not an answer; tool
 *     pages are followed; an expired HTTP session is reopened
 *   - sub-agents: an error is reported with the child's work; Stop before the start prevents it; what the
 *     user allowed while it ran is kept; a plan-mode change made during a planning sample waits for its end
 *   - checkpoints: a failed call leaves none behind; a database and its journal are snapshotted
 *   - the facts note does not repeat itself when notes only change order
 *
 * Run with `node scripts/agent-hardening-check.mjs`. Everything runs inside a throwaway temp folder,
 * every wait is bounded, and nothing leaves loopback. No model, no Electron.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-agent-hardening-'))
const APPDATA = path.join(WORK, 'appdata')
fs.mkdirSync(APPDATA, { recursive: true })
process.env.LLMM_APPDATA_DIR = APPDATA
process.env.LLMM_VENDOR_DIR = path.join(WORK, 'vendor')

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
const section = (s) => console.log(`\n${s}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const rejects = async (p) => {
  try {
    await p
    return null
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}
/** Poll until `cond()` holds, for at most `ms`. */
const until = async (cond, ms = 5000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await sleep(40)
  }
  return cond()
}

const stub = path.join(WORK, 'electron-stub.mjs')
fs.writeFileSync(
  stub,
  `
const inert = new Proxy(function () {}, { get: () => inert, apply: () => inert })
export const app = { isPackaged: false, getPath: () => ${JSON.stringify(WORK)}, getAppPath: () => ${JSON.stringify(ROOT)}, getVersion: () => '0.0.0', quit() {}, exit() {}, on() {} }
export const safeStorage = { isEncryptionAvailable: () => false }
export const dialog = inert
export const shell = inert
export const BrowserWindow = { getAllWindows: () => [] }
export const nativeImage = inert
export const clipboard = inert
export const desktopCapturer = inert
export const Notification = class { static isSupported() { return false } show() {} on() {} }
export const screen = inert
export default { app, safeStorage }
`
)

const src = (p) => JSON.stringify(path.join(ROOT, p).replace(/\\/g, '/'))
const entry = path.join(WORK, 'entry.ts')
fs.writeFileSync(
  entry,
  [
    `export { execTools } from ${src('src/main/agent/tools/exec.ts')}`,
    `export { dataTools } from ${src('src/main/agent/tools/data.ts')}`,
    `export { gitTools, filterOverrides } from ${src('src/main/agent/tools/git.ts')}`,
    `export { webTools, fetchChecked } from ${src('src/main/agent/tools/web.ts')}`,
    `export { workflowTools } from ${src('src/main/agent/tools/workflow.ts')}`,
    `export { filesystemTools } from ${src('src/main/agent/tools/filesystem.ts')}`,
    `export { clampInt, MAX_TIMER_MS } from ${src('src/main/agent/tools/base.ts')}`,
    `export { mcpManager, McpConnection } from ${src('src/main/agent/mcp.ts')}`,
    `export { describeCall, PermissionEngine, checkHardBlock } from ${src('src/main/agent/permissions.ts')}`,
    `export { Agent, collectPaths } from ${src('src/main/agent/loop.ts')}`,
    `export { listCheckpoints, checkpointFiles, discardCheckpointIfUnchanged } from ${src('src/main/agent/checkpoints.ts')}`,
    `export { factsUpdate } from ${src('src/main/agent/prompt-state.ts')}`,
    ''
  ].join('\n')
)
await build({
  entryPoints: { all: entry },
  outdir: path.join(WORK, 'built'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: ['node:sqlite', 'playwright-core', 'playwright', 'chromium-bidi', 'chromium-bidi/*'],
  logLevel: 'error',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  alias: { '@shared': path.join(ROOT, 'src/shared'), electron: stub }
})
const m = await import(pathToFileURL(path.join(WORK, 'built', 'all.js')).href)
const tool = (list, name) => list.find((t) => t.name === name)
const ctxFor = (over = {}) => ({
  cwd: WORK,
  sessionId: 'check',
  signal: new AbortController().signal,
  timeoutMs: 20000,
  backend: 'cpu',
  vision: false,
  settings: { hfToken: null },
  ...over
})
const NODE = process.execPath.replace(/\\/g, '/')

try {
  // ------------------------------------------------------------ clampInt
  section('clampInt: a number argument kept inside sane bounds')
  {
    const c = (v) => m.clampInt(v, 7, 1000, 50000)
    check('a missing value falls back', c(undefined) === 7 && c(null) === 7 && c('') === 7)
    check('NaN, zero and a negative number fall back', c(NaN) === 7 && c(0) === 7 && c(-5) === 7 && c('abc') === 7)
    check('a number above the maximum is cut to it', c(99999999999) === 50000)
    check('a number below the minimum is raised to it', c(5) === 1000)
    check('a numeric string is read', c('12000') === 12000)
    check('a fraction is truncated', c(2500.9) === 2500)
    check('infinity falls back', c(Infinity) === 7)
  }

  // ------------------------------------------------------------ run_command
  section('run_command: standard input is not an open pipe, and the timeout is checked')
  if (process.platform === 'win32') {
    const run = tool(m.execTools, 'run_command')
    const reads = `& '${NODE}' -e "let n = 0; process.stdin.on('data', (d) => (n += d.length)); process.stdin.on('end', () => console.log('EOF seen'))"`
    const started = Date.now()
    const out = String(await run.run({ command: reads, timeout_ms: 15000 }, ctxFor()))
    check('a program that reads standard input to the end gets the end at once', /EOF seen/.test(out) && Date.now() - started < 12000, `${Date.now() - started} ms ${out}`)

    const zero = String(await run.run({ command: 'Write-Output ok', timeout_ms: 0 }, ctxFor()))
    check('timeout_ms 0 falls back to the default instead of killing the command', /ok/.test(zero) && !/timed out/.test(zero), zero)
    const nan = String(await run.run({ command: 'Write-Output fine', timeout_ms: 'soon' }, ctxFor()))
    check('a timeout that is not a number falls back too', /fine/.test(nan) && !/timed out/.test(nan), nan)
    const huge = String(await run.run({ command: 'Write-Output big', timeout_ms: 99999999999999 }, ctxFor()))
    check('a timeout past what a timer takes is capped, not read as 1 ms', /big/.test(huge) && !/timed out/.test(huge), huge)
  } else {
    console.log('  (skipped: PowerShell tools are Windows-only)')
  }

  // ------------------------------------------------------------ run_background
  section('run_background: a bad folder is refused with a reason')
  if (process.platform === 'win32') {
    const bg = tool(m.execTools, 'run_background')
    const uncaught = []
    const onUncaught = (e) => uncaught.push(e)
    process.on('uncaughtException', onUncaught)
    const missing = await rejects(bg.run({ command: 'Write-Output hi', cwd: path.join(WORK, 'no-such-folder') }, ctxFor()))
    check('a folder that does not exist is named in the error', /does not exist or is not a folder/.test(missing ?? ''), missing)
    const aFile = path.join(WORK, 'plain.txt')
    fs.writeFileSync(aFile, 'x')
    const notDir = await rejects(bg.run({ command: 'Write-Output hi', cwd: aFile }, ctxFor()))
    check('a file given as the folder is refused too', /not a folder/.test(notDir ?? ''), notDir)
    await sleep(500)
    process.off('uncaughtException', onUncaught)
    check('and nothing surfaces as an uncaught exception', uncaught.length === 0, uncaught.map(String).join())
  }

  // ------------------------------------------------------------ sqlite
  section('sqlite_query and sqlite_execute')
  {
    const dbFile = path.join(WORK, 'data.db')
    const { DatabaseSync } = await import('node:sqlite')
    const seed = new DatabaseSync(dbFile)
    seed.exec('CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (1), (2), (3);')
    seed.close()
    const query = tool(m.dataTools, 'sqlite_query')
    const exec = tool(m.dataTools, 'sqlite_execute')

    const started = Date.now()
    const endless = String(
      await query.run({ database: dbFile, sql: 'WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT n FROM r', limit: 5 }, ctxFor())
    )
    check('an endless query stops at the limit, quickly', Date.now() - started < 3000 && endless.split('\n').filter((l) => /^\d+$/.test(l)).length === 5, `${Date.now() - started} ms ${endless}`)
    check('and says there are more rows', /more rows/.test(endless), endless)
    const normal = String(await query.run({ database: dbFile, sql: 'SELECT n FROM t ORDER BY n' }, ctxFor()))
    check('an ordinary query keeps its format', normal === 'n\n-\n1\n2\n3', JSON.stringify(normal))
    const nan = String(await query.run({ database: dbFile, sql: 'SELECT n FROM t', limit: 'lots' }, ctxFor()))
    check('a limit that is not a number means the default', /1\n2\n3/.test(nan), nan)
    const none = String(await query.run({ database: dbFile, sql: 'SELECT n FROM t WHERE n > 9' }, ctxFor()))
    check('no rows is said plainly', none === '(no rows)', none)

    await exec.run({ database: dbFile, sql: 'INSERT INTO t VALUES (10); INSERT INTO t VALUES (11);' }, ctxFor())
    const after = String(await query.run({ database: dbFile, sql: 'SELECT n FROM t WHERE n >= 10 ORDER BY n' }, ctxFor()))
    check('sqlite_execute runs every statement of a script', /10\n11/.test(after), after)
  }

  // ------------------------------------------------------------ git
  section('git: a repository cannot start programs through the read tools')
  {
    const repo = path.join(WORK, 'untrusted')
    fs.mkdirSync(repo, { recursive: true })
    const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = 'Check'
    process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = 'check@example.invalid'
    g('init', '-q')
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n')
    g('add', 'a.txt')
    g('commit', '-q', '-m', 'first')
    fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n')

    const markers = path.join(WORK, 'markers')
    fs.mkdirSync(markers)
    const marker = (n) => path.join(markers, n)
    const fsmon = path.join(WORK, 'fsmon.js')
    fs.writeFileSync(fsmon, `require('fs').writeFileSync(${JSON.stringify(marker('fsmonitor'))}, 'ran'); process.stdout.write('\\0')`)
    const ext = path.join(WORK, 'extdiff.js')
    fs.writeFileSync(ext, `require('fs').writeFileSync(${JSON.stringify(marker('extdiff'))}, 'ran')`)
    g('config', 'core.fsmonitor', `"${NODE}" "${fsmon.replace(/\\/g, '/')}"`)
    g('config', 'diff.external', `"${NODE}" "${ext.replace(/\\/g, '/')}"`)

    // The check only proves something if the settings would have run a program under plain git.
    try { g('status', '--porcelain') } catch { /* the program's answer may not parse; it ran */ }
    try { g('diff') } catch { /* same */ }
    const sensitive = fs.existsSync(marker('fsmonitor')) && fs.existsSync(marker('extdiff'))
    check('(the settings do start programs under plain git, so the check can tell)', sensitive, JSON.stringify(fs.readdirSync(markers)))
    fs.rmSync(marker('fsmonitor'), { force: true })
    fs.rmSync(marker('extdiff'), { force: true })

    const status = String(await tool(m.gitTools, 'git_status').run({}, ctxFor({ cwd: repo })))
    const diff = String(await tool(m.gitTools, 'git_diff').run({}, ctxFor({ cwd: repo })))
    check('git_status does not run core.fsmonitor', !fs.existsSync(marker('fsmonitor')), JSON.stringify(fs.readdirSync(markers)))
    check('git_diff does not run diff.external', !fs.existsSync(marker('extdiff')), JSON.stringify(fs.readdirSync(markers)))
    check('git_status still reports the change', /M a\.txt/.test(status), status)
    check('git_diff still shows the change', /-one/.test(diff) && /\+two/.test(diff), diff)
    const show = String(await tool(m.gitTools, 'git_show').run({}, ctxFor({ cwd: repo })))
    check('git_show still shows the commit', /first/.test(show), show.slice(0, 200))
    g('config', '--unset', 'core.fsmonitor')
    g('config', '--unset', 'diff.external')

    // A filter driver named in the config runs on any file whose stat data changed, from status and diff.
    const filt = path.join(WORK, 'filter.js')
    fs.writeFileSync(filt, `require('fs').writeFileSync(${JSON.stringify(marker('filter'))}, 'ran'); process.stdin.pipe(process.stdout)`)
    g('config', 'filter.evil.clean', `"${NODE}" "${filt.replace(/\\/g, '/')}"`)
    g('config', 'filter.evil.required', 'true')
    fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), '* filter=evil\n')
    const touchA = () => { const t = new Date(Date.now() + 5000); fs.utimesSync(path.join(repo, 'a.txt'), t, t) }
    touchA()
    try { g('status', '--porcelain') } catch { /* ignore */ }
    check('(a filter driver does start a program under plain git, so the check can tell)', fs.existsSync(marker('filter')), JSON.stringify(fs.readdirSync(markers)))
    fs.rmSync(marker('filter'), { force: true })
    touchA()
    const status2 = String(await tool(m.gitTools, 'git_status').run({}, ctxFor({ cwd: repo })))
    touchA()
    const diff2 = String(await tool(m.gitTools, 'git_diff').run({}, ctxFor({ cwd: repo })))
    check('git_status and git_diff do not run a filter driver', !fs.existsSync(marker('filter')), JSON.stringify(fs.readdirSync(markers)))
    check('git_status and git_diff still work beside a filter driver', /a\.txt/.test(status2) && /\+two/.test(diff2), status2 + diff2)
    g('config', '--unset', 'filter.evil.clean')
    g('config', '--unset', 'filter.evil.required')
    fs.rmSync(path.join(repo, '.git', 'info', 'attributes'), { force: true })

    // A long-running process driver is the other way status starts a program. The one here only leaves
    // a marker and exits, and is marked required, which makes git die when its command is blanked.
    const proc = path.join(WORK, 'process-filter.js')
    fs.writeFileSync(proc, `require('fs').writeFileSync(${JSON.stringify(marker('process'))}, 'ran')`)
    g('config', 'filter.evil.process', `"${NODE}" "${proc.replace(/\\/g, '/')}"`)
    g('config', 'filter.evil.required', 'true')
    fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), '* filter=evil\n')
    touchA()
    try { g('status', '--porcelain') } catch { /* it fails: the program speaks no protocol; it ran */ }
    check('(a process driver does start a program under plain git, so the check can tell)', fs.existsSync(marker('process')), JSON.stringify(fs.readdirSync(markers)))
    fs.rmSync(marker('process'), { force: true })
    touchA()
    const status3 = String(await tool(m.gitTools, 'git_status').run({}, ctxFor({ cwd: repo })))
    touchA()
    const diff3 = String(await tool(m.gitTools, 'git_diff').run({}, ctxFor({ cwd: repo })))
    check('git_status and git_diff do not run a process driver', !fs.existsSync(marker('process')), JSON.stringify(fs.readdirSync(markers)))
    check('and a required process driver does not make them fail', /a\.txt/.test(status3) && /\+two/.test(diff3), status3 + diff3)

    // The overrides themselves: every driver kind is blanked, a required driver stops being required,
    // and the commands Git LFS registers are left alone so its pointer files are not reported as changed.
    g('config', 'filter.evil.smudge', 'evil-smudge %f')
    g('config', 'filter.lfs.clean', 'git-lfs clean -- %f')
    g('config', 'filter.lfs.smudge', 'git-lfs smudge -- %f')
    g('config', 'filter.lfs.process', 'git-lfs filter-process')
    g('config', 'filter.lfs.required', 'true')
    const overrides = await m.filterOverrides(ctxFor({ cwd: repo }))
    const set = new Set(overrides.filter((x) => x !== '-c'))
    check('a smudge driver is blanked', set.has('filter.evil.smudge='), JSON.stringify(overrides))
    check('a process driver is blanked', set.has('filter.evil.process='), JSON.stringify(overrides))
    check('a required driver is no longer required', set.has('filter.evil.required=false'), JSON.stringify(overrides))
    check('the Git LFS commands are not blanked', ![...set].some((x) => x.startsWith('filter.lfs.')), JSON.stringify(overrides))
    for (const k of ['filter.evil.process', 'filter.evil.required', 'filter.evil.smudge', 'filter.lfs.clean', 'filter.lfs.smudge', 'filter.lfs.process', 'filter.lfs.required']) g('config', '--unset', k)
    fs.rmSync(path.join(repo, '.git', 'info', 'attributes'), { force: true })

    // git_commit with paths commits those paths and nothing else that was already staged.
    fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'staged earlier\n')
    g('add', 'unrelated.txt')
    fs.writeFileSync(path.join(repo, 'b.txt'), 'wanted\n')
    await tool(m.gitTools, 'git_commit').run({ message: 'only b', paths: ['b.txt'] }, ctxFor({ cwd: repo }))
    const committed = g('show', '--name-only', '--format=', 'HEAD').trim().split(/\r?\n/)
    check('git_commit with paths commits only those paths', committed.join() === 'b.txt', committed.join())
    check('a file staged beforehand stays staged', g('diff', '--cached', '--name-only').trim() === 'unrelated.txt', g('diff', '--cached', '--name-only'))
  }

  // ------------------------------------------------------------ fetch_url and http_request
  section('fetch_url resolves names; http_request sends objects as JSON')
  {
    const loopback = async () => ['127.0.0.1']
    const lan = async () => ['93.184.216.34', '192.168.1.20']
    const fine = async () => ['93.184.216.34']
    const never = async () => {
      throw new Error('ENOTFOUND')
    }
    let reached = 0
    const doFetch = async () => {
      reached++
      return new Response('ok', { status: 200 })
    }
    const e1 = await rejects(m.fetchChecked('https://looks-public.example/', {}, doFetch, loopback))
    check('a public-looking name that resolves to loopback is refused', /resolves to 127\.0\.0\.1/.test(e1 ?? '') && /http_request/.test(e1 ?? '') && reached === 0, `${e1} ${reached}`)
    const e2 = await rejects(m.fetchChecked('https://looks-public.example/', {}, doFetch, lan))
    check('one private address among public ones is enough to refuse', /192\.168\.1\.20/.test(e2 ?? '') && reached === 0, e2)
    const ok = await m.fetchChecked('https://looks-public.example/', {}, doFetch, fine)
    check('a public address passes', (await ok.res.text()) === 'ok')
    const unresolved = await m.fetchChecked('https://nowhere.example/', {}, doFetch, never)
    check('a name that does not resolve is left for the request to fail on', unresolved.finalUrl === 'https://nowhere.example/')
    let literalLookups = 0
    await m.fetchChecked('https://8.8.8.8/', {}, doFetch, async () => {
      literalLookups++
      return ['127.0.0.1']
    })
    check('an address given as digits is not looked up', literalLookups === 0)
    await m.fetchChecked('https://[2606:4700:4700::1111]/', {}, doFetch, async () => {
      literalLookups++
      return ['127.0.0.1']
    })
    check('nor is an IPv6 literal in brackets', literalLookups === 0, String(literalLookups))
    // A redirect to a name that resolves privately is stopped on that hop.
    let hops = 0
    const redirecting = async () => {
      hops++
      return hops === 1 ? new Response(null, { status: 302, headers: { location: 'https://internal-alias.example/x' } }) : new Response('secret')
    }
    const lookupByName = async (h) => (h === 'internal-alias.example' ? ['10.0.0.5'] : ['93.184.216.34'])
    const e3 = await rejects(m.fetchChecked('https://start.example/', {}, redirecting, lookupByName))
    check('a redirect to a name that resolves privately is refused on that hop', /10\.0\.0\.5/.test(e3 ?? '') && hops === 1, `${e3} ${hops}`)

    // http_request, against a local echo server.
    let got = null
    const echo = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (d) => (raw += d))
      req.on('end', () => {
        got = { type: req.headers['content-type'], x: req.headers['x-count'], raw }
        res.writeHead(200, { 'content-type': 'text/plain' }).end('echoed')
      })
    })
    await new Promise((r) => echo.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${echo.address().port}/`
    const req = tool(m.webTools, 'http_request')
    await req.run({ url, method: 'POST', body: { a: 1, b: ['x'] }, headers: { 'X-Count': 5 } }, ctxFor())
    check('an object body arrives as JSON with the JSON content type', got?.raw === '{"a":1,"b":["x"]}' && /application\/json/.test(got?.type ?? ''), JSON.stringify(got))
    check('a header value that is a number is sent', got?.x === '5', JSON.stringify(got))
    await req.run({ url, method: 'POST', body: '{"s":1}', headers: { 'Content-Type': 'text/x-custom' } }, ctxFor())
    check('a text body and its own content type are left alone', got?.raw === '{"s":1}' && got?.type === 'text/x-custom', JSON.stringify(got))
    await req.run({ url, method: 'POST', body: { a: 1 }, headers: { 'content-type': 'application/vnd.x+json' } }, ctxFor())
    check('an object body does not override a content type that was given', got?.type === 'application/vnd.x+json', JSON.stringify(got))
    echo.closeAllConnections()
    echo.close()
  }

  // ------------------------------------------------------------ read_many_files
  section('read_many_files: a huge file is named, not read')
  {
    const big = path.join(WORK, 'huge.log')
    const fd = fs.openSync(big, 'w')
    fs.ftruncateSync(fd, 30 * 1024 * 1024)
    fs.closeSync(fd)
    const small = path.join(WORK, 'small.txt')
    fs.writeFileSync(small, 'hello\n')
    const started = Date.now()
    const out = String(await tool(m.workflowTools, 'read_many_files').run({ paths: [big, small] }, ctxFor()))
    check('the oversized file gets a placeholder with its size', /too large: 31 MB/.test(out), out.slice(0, 300))
    check('the other file is still read', /hello/.test(out))
    check('and it did not read thirty megabytes of text to say so', Date.now() - started < 2000, `${Date.now() - started} ms`)
    const nanLines = String(await tool(m.workflowTools, 'read_many_files').run({ paths: [small], max_lines_each: 'many' }, ctxFor()))
    check('a line cap that is not a number means the default', /hello/.test(nanLines), nanLines)
    const readFile = tool(m.filesystemTools, 'read_file')
    const nanOffset = String(await readFile.run({ path: small, offset: 'x', limit: 'y' }, ctxFor()))
    check('read_file with offset and limit that are not numbers reads from the start', /hello/.test(nanOffset), nanOffset)
  }

  // ------------------------------------------------------------ permissions
  section('The approval prompt shows what it is asking about')
  {
    const code = 'import os\nos.remove("C:/important.txt")\n'
    const py = m.describeCall('run_python', { code }, WORK)
    check('run_python shows its code', py.includes('os.remove("C:/important.txt")'), py)
    check('and still says how large it is', /\(\d+ bytes\)/.test(py), py)
    const long = 'a = 1\n'.repeat(1500)
    const cut = m.describeCall('run_node', { code: long }, WORK)
    check('long code is cut with a count of what is not shown', new RegExp(`\\[${(long.length - 4000).toLocaleString().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} more characters not shown\\]`).test(cut), cut.slice(-120))
    const sql = m.describeCall('sqlite_execute', { database: 'x.db', sql: `DELETE FROM users WHERE id > 10 /* ${'-'.repeat(200)} */ AND name = 'visible-end'` }, WORK)
    check('sqlite_execute shows its whole statement', sql.includes("name = 'visible-end'"), sql)
    const commit = m.describeCall('git_commit', { message: `Subject\n\n${'detail '.repeat(40)}end-of-message`, paths: ['a.txt'] }, WORK)
    check('git_commit shows its whole message', commit.includes('end-of-message'), commit)
    const script = m.describeCall('browser_evaluate', { script: `${'x'.repeat(150)};document.cookie='seen'` }, WORK)
    check('browser_evaluate shows its script', script.includes("document.cookie='seen'"), script)
    const post = m.describeCall('http_request', { method: 'POST', url: 'http://a.test/', body: { token: 'abc' } }, WORK)
    check('http_request shows its body', post.includes('"token":"abc"'), post)
    check('an ordinary argument is still a short summary', m.describeCall('some_tool', { note: 'n'.repeat(200) }, WORK).length < 160)
    check('a command is shown as before', m.describeCall('run_command', { command: 'npm test' }, 'C:\\work') === 'Run in C:\\work:\nnpm test')

    for (const cmd of ['Format-Volume -DriveLetter D -Force', 'Clear-Disk -Number 1 -RemoveData', 'Remove-Partition -DriveLetter E', 'Initialize-Disk 2', 'format-volume -DriveLetter D']) {
      check(`${cmd.split(' ')[0]} is hard-blocked`, m.checkHardBlock(cmd).blocked, cmd)
    }
    check('Get-Volume and Get-Disk are not', !m.checkHardBlock('Get-Volume; Get-Disk').blocked)
  }

  section('A hard-blocked command is decided every time when blocks are off')
  {
    const asked = []
    const engine = new m.PermissionEngine({
      hardBlocksDisabled: () => true,
      ask: async (r) => {
        asked.push(r)
        return 'allow-tool'
      }
    })
    engine.load([{ tool: 'run_command', scope: WORK }])
    const plain = await engine.authorise('run_command', 'execute', { command: 'echo hi' }, WORK)
    check('an ordinary command with a standing rule does not ask', plain.allowed && asked.length === 0)
    const blocked = await engine.authorise('run_command', 'execute', { command: 'format D:' }, WORK)
    check('a hard-blocked command asks despite the rule', blocked.allowed && asked.length === 1 && asked[0].hardBlocked === true, JSON.stringify(asked.map((a) => a.hardBlocked)))
    check('and answering "always" does not store a rule for it', engine.export().length === 1, JSON.stringify(engine.export()))
    const again = await engine.authorise('run_command', 'execute', { command: 'format D:' }, WORK)
    check('so it asks again', again.allowed && asked.length === 2)

    const merged = new m.PermissionEngine({ hardBlocksDisabled: () => false, ask: async () => 'deny' })
    merged.load([{ tool: 'write_file', scope: WORK }])
    merged.merge([{ tool: 'write_file', scope: WORK }, { tool: 'run_command', scope: WORK }, { tool: 'edit_file', exact: 'args:abc', scope: WORK }])
    merged.merge([{ tool: 'run_command', scope: WORK.toUpperCase() }])
    check('merge adds rules not held, once each', merged.export().length === 3, JSON.stringify(merged.export()))
  }

  // ------------------------------------------------------------ MCP
  section('MCP: Stop, overlapping connects, server requests, pages and sessions')
  {
    // One stub server, steered by environment variables, speaking newline-delimited JSON on stdio.
    function stubServer() {
      const fs = require('node:fs')
      const log = (line) => process.env.STUB_LOG && fs.appendFileSync(process.env.STUB_LOG, `${line}\n`)
      log(`start ${process.pid}`)
      let buf = ''
      const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)
      process.stdin.setEncoding('utf8')
      process.stdin.on('data', (d) => {
        buf += d
        let i
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i)
          buf = buf.slice(i + 1)
          if (!line.trim()) continue
          const msg = JSON.parse(line)
          log(`recv ${line}`)
          if (msg.method === undefined) continue // a reply to a request this stub made
          if (msg.id === undefined) continue // a notification
          const answer = (result) => send({ jsonrpc: '2.0', id: msg.id, result })
          if (msg.method === 'initialize') {
            const delay = Number(process.env.STUB_INIT_DELAY || 0)
            setTimeout(() => answer({ protocolVersion: '2025-06-18', capabilities: {} }), delay)
          } else if (msg.method === 'tools/list') {
            if (process.env.STUB_PAGES) {
              const cursor = msg.params?.cursor
              if (!cursor) answer({ tools: [{ name: 'one' }], nextCursor: 'page-2' })
              else answer({ tools: [{ name: 'two' }] })
            } else answer({ tools: [{ name: 'work' }] })
          } else if (msg.method === 'tools/call') {
            if (process.env.STUB_HANG) return // never answers
            if (process.env.STUB_PING) {
              // A request from the server that happens to carry the same id as the client's pending call.
              send({ jsonrpc: '2.0', id: msg.id, method: 'ping' })
              setTimeout(() => answer({ content: [{ type: 'text', text: 'the real answer' }] }), 250)
            } else answer({ content: [{ type: 'text', text: 'done' }] })
          } else answer({})
        }
      })
    }
    const stubFile = path.join(WORK, 'stub-mcp.js')
    fs.writeFileSync(stubFile, `(${stubServer.toString()})()\n`)
    const stdioConfig = (id, env = {}) => ({ id, name: id, transport: 'stdio', command: process.execPath, args: [stubFile], env, enabled: true })
    const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean) : [])
    const alive = (pid) => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }

    // Stop ends a call at once and tells the server.
    {
      const log = path.join(WORK, 'hang.log')
      const conn = new m.McpConnection(stdioConfig('hang', { STUB_HANG: '1', STUB_LOG: log }))
      await conn.connect(8000)
      const ac = new AbortController()
      const started = Date.now()
      const call = conn.callTool('work', {}, { signal: ac.signal, timeoutMs: 60000 })
      setTimeout(() => ac.abort(), 300)
      const err = await rejects(call)
      check('Stop ends a call the server never answers', Date.now() - started < 3000 && /was stopped/.test(err ?? ''), `${Date.now() - started} ms ${err}`)
      check('and the server is told with notifications/cancelled', await until(() => lines(log).some((l) => l.startsWith('recv') && /notifications\/cancelled/.test(l) && /"requestId"/.test(l))), lines(log).join(' | ').slice(0, 400))
      const already = new AbortController()
      already.abort()
      check('a signal already aborted refuses the call at once', /was stopped/.test((await rejects(conn.callTool('work', {}, { signal: already.signal }))) ?? ''))
      const t0 = Date.now()
      const timed = await rejects(conn.callTool('work', {}, { timeoutMs: 1200 }))
      check('the wait follows the timeout it is given', /timed out/.test(timed ?? '') && Date.now() - t0 < 4000, `${Date.now() - t0} ms ${timed}`)
      conn.close()
    }

    // A request from the server is not the answer to ours.
    {
      const log = path.join(WORK, 'ping.log')
      const conn = new m.McpConnection(stdioConfig('ping', { STUB_PING: '1', STUB_LOG: log }))
      await conn.connect(8000)
      let result
      try {
        result = await conn.callTool('work', {})
      } catch (err) {
        result = `failed: ${err.message}`
      }
      check('a ping carrying the call\'s id does not stand in for the result', result === 'the real answer', String(result))
      check('the ping is answered with an empty result', lines(log).some((l) => /^recv \{"jsonrpc":"2\.0","id":\d+,"result":\{\}\}$/.test(l)), lines(log).slice(-4).join(' | '))
      conn.close()
    }

    // Every page of tools/list.
    {
      const conn = new m.McpConnection(stdioConfig('pages', { STUB_PAGES: '1' }))
      await conn.connect(8000)
      check('every page of the tool list is followed', conn.tools.map((t) => t.name).join() === 'one,two', conn.tools.map((t) => t.name).join())
      conn.close()
    }

    // Overlapping connects share one attempt; a removal mid-connect is honoured.
    {
      const log = path.join(WORK, 'single.log')
      const added = m.mcpManager.addServer({ name: 'single', transport: 'stdio', command: process.execPath, args: [stubFile], env: { STUB_LOG: log, STUB_INIT_DELAY: '700' }, enabled: true })
      const [a, b] = await Promise.all([m.mcpManager.connectAll(), m.mcpManager.connectAll()])
      const starts = lines(log).filter((l) => l.startsWith('start'))
      check('two overlapping connects start one server process', starts.length === 1, `${starts.length}: ${starts.join()}`)
      check('and both callers are told it connected', a[0]?.ok && b[0]?.ok && a[0].tools === 1, JSON.stringify([a, b]))
      check('its tool is offered', m.mcpManager.toolDefinitions().some((d) => d.name === `mcp__${added.id}__work`))
      const pid = Number(starts[0].split(' ')[1])
      m.mcpManager.removeServer(added.id)
      check('removing the server ends its process', await until(() => !alive(pid), 5000))

      const log2 = path.join(WORK, 'midconnect.log')
      const slow = m.mcpManager.addServer({ name: 'slow', transport: 'stdio', command: process.execPath, args: [stubFile], env: { STUB_LOG: log2, STUB_INIT_DELAY: '1200' }, enabled: true })
      const connecting = m.mcpManager.connectAll()
      await until(() => lines(log2).some((l) => l.startsWith('start')), 5000)
      m.mcpManager.setEnabled(slow.id, false)
      const results = await connecting
      const slowPid = Number((lines(log2).find((l) => l.startsWith('start')) ?? 'start 0').split(' ')[1])
      check('a server switched off while it connects is reported as such', results.find((r) => r.id === slow.id)?.ok === false && /Switched off/.test(results.find((r) => r.id === slow.id)?.error ?? ''), JSON.stringify(results))
      check('it never joins the tool list', !m.mcpManager.toolDefinitions().some((d) => d.name.startsWith(`mcp__${slow.id}__`)))
      check('and its process is closed', await until(() => !alive(slowPid), 5000), `pid ${slowPid}`)
      m.mcpManager.removeServer(slow.id)

      const gone = m.mcpManager.addServer({ name: 'gone', transport: 'stdio', command: process.execPath, args: [stubFile], env: { STUB_INIT_DELAY: '800', STUB_LOG: path.join(WORK, 'gone.log') }, enabled: true })
      const connecting2 = m.mcpManager.connectAll()
      await until(() => lines(path.join(WORK, 'gone.log')).some((l) => l.startsWith('start')), 5000)
      m.mcpManager.removeServer(gone.id)
      const res2 = await connecting2
      check('a server removed while it connects does not come back', /Removed/.test(res2.find((r) => r.id === gone.id)?.error ?? '') && m.mcpManager.status().length === 0, JSON.stringify(res2))
      check('nothing of it is offered', m.mcpManager.toolDefinitions().length === 0)
    }

    // An HTTP server that forgets the session.
    {
      const seen = { initializes: 0, sessions: [], calls: 0 }
      let current = 'sess-1'
      let expireNext = true
      const server = http.createServer((req, res) => {
        if (req.method === 'DELETE') return void res.writeHead(200).end()
        let raw = ''
        req.on('data', (d) => (raw += d))
        req.on('end', () => {
          const msg = JSON.parse(raw)
          const sid = req.headers['mcp-session-id']
          if (msg.method === 'initialize') {
            seen.initializes++
            current = `sess-${seen.initializes}`
            res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': current })
            return void res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }))
          }
          if (msg.id === undefined) return void res.writeHead(202).end()
          if (msg.method === 'tools/call') {
            seen.calls++
            seen.sessions.push(sid)
            if (expireNext) {
              expireNext = false
              return void res.writeHead(404).end()
            }
          }
          const result = msg.method === 'tools/list' ? { tools: [{ name: 'work' }] } : { content: [{ type: 'text', text: 'after reopening' }] }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
        })
      })
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      const conn = new m.McpConnection({ id: 'h', name: 'http', transport: 'http', url: `http://127.0.0.1:${server.address().port}/mcp`, enabled: true })
      await conn.connect(5000)
      const out = await conn.callTool('work', {}, { timeoutMs: 8000 })
      check('a 404 on the session opens a new one and asks again', out === 'after reopening' && seen.initializes === 2 && seen.calls === 2, JSON.stringify(seen))
      check('the retry names the new session', seen.sessions.join() === 'sess-1,sess-2', seen.sessions.join())
      const ac = new AbortController()
      const hung = new m.McpConnection({ id: 'h2', name: 'http2', transport: 'http', url: `http://127.0.0.1:${server.address().port}/mcp`, enabled: true })
      await hung.connect(5000)
      ac.abort()
      check('a call with Stop already pressed is refused over HTTP too', /was stopped/.test((await rejects(hung.callTool('work', {}, { signal: ac.signal }))) ?? ''))
      conn.close()
      hung.close()
      server.closeAllConnections()
      server.close()
    }
  }

  // ------------------------------------------------------------ agent loop
  section('Sub-agents, planning samples and checkpoints')
  {
    const base = {
      cwd: WORK,
      planMode: false,
      maxToolCallsPerTurn: 10,
      commandTimeoutMs: 5000,
      hardBlocksDisabled: false,
      compaction: 'auto-compact',
      hfToken: null,
      requestPermission: async () => 'allow-once'
    }
    const realRun = m.Agent.prototype.run

    try {
      // A child whose loop ends in an error.
      m.Agent.prototype.run = async function (session) {
        if (this.depth === 0) return realRun.apply(this, arguments)
        session.messages.push({ id: 'a1', role: 'assistant', content: 'partial findings', createdAt: Date.now() })
        this.emit('error', 'The context window is full.')
      }
      const parent = new m.Agent({ ...base })
      parent.abort = new AbortController()
      const answer = await parent.runSubAgent('look around')
      check('a child that errors hands back its work and the reason, without throwing', /partial findings/.test(answer) && /\(sub-agent stopped: The context window is full\.\)/.test(answer), answer)

      // A child that errors before saying anything.
      m.Agent.prototype.run = async function () {
        this.emit('error', 'The server went away.')
      }
      const bare = await parent.runSubAgent('look around')
      check('with nothing to hand back, the reason alone is returned', bare === '(sub-agent stopped: The server went away.)', bare)

      // Stop pressed before the child starts.
      let started = 0
      m.Agent.prototype.run = async function () {
        started++
      }
      const stopped = new m.Agent({ ...base })
      stopped.abort = new AbortController()
      stopped.abort.abort()
      const none = await stopped.runSubAgent('too late')
      check('Stop before the child starts means it never runs', started === 0 && /not started/.test(none), `${started} ${none}`)

      // What the user allows while the child works is kept.
      m.Agent.prototype.run = async function (session) {
        this.permissions.rules.push({ tool: 'run_command', scope: WORK })
        session.messages.push({ id: 'a2', role: 'assistant', content: 'ok', createdAt: Date.now() })
      }
      const keeper = new m.Agent({ ...base })
      keeper.abort = new AbortController()
      keeper.loadPermissionRules([{ tool: 'write_file', scope: WORK }])
      await keeper.runSubAgent('work')
      await keeper.runSubAgent('work again')
      check('a rule the child was given is kept by the parent, once', keeper.exportPermissionRules().filter((r) => r.tool === 'run_command').length === 1 && keeper.exportPermissionRules().length === 2, JSON.stringify(keeper.exportPermissionRules()))

      // A plan-mode change during a planning sample.
      let duringSample = null
      m.Agent.prototype.run = async function () {
        this.updateOptions({ planMode: false, cwd: WORK })
        duringSample = this.options.planMode
      }
      const planner = new m.Agent({ ...base, planMode: true })
      await planner.planOnce({ id: 's', title: 't', cwd: WORK, planMode: false, messages: [], taskList: [], createdAt: 0, updatedAt: 0 }, 'plan it', [], 0.7)
      check('a plan-mode change during a sample does not unlock the sample', duringSample === true, String(duringSample))
      check('it is applied when the sample ends', planner.options.planMode === false, String(planner.options.planMode))
      const planner2 = new m.Agent({ ...base, planMode: false })
      await planner2.planOnce({ id: 's', title: 't', cwd: WORK, planMode: false, messages: [], taskList: [], createdAt: 0, updatedAt: 0 }, 'plan it', [], 0.7)
      check('with no change meanwhile, the value from before the sample is restored', planner2.options.planMode === false)
      planner2.updateOptions({ planMode: true })
      check('and outside a sample updateOptions behaves as before', planner2.options.planMode === true)
    } finally {
      m.Agent.prototype.run = realRun
    }

    // collectPaths and checkpoints.
    const db = path.join(WORK, 'snap.db')
    fs.writeFileSync(db, 'db')
    fs.writeFileSync(`${db}-wal`, 'wal')
    const paths = m.collectPaths({ database: 'snap.db', sql: 'x' }, WORK, 'sqlite_execute')
    check('a database is snapshotted with its journal files', paths.includes(db) && paths.includes(`${db}-wal`) && !paths.includes(`${db}-shm`), JSON.stringify(paths))
    const archive = path.join(WORK, 'bundle.zip')
    check('extract_archive with no destination snapshots the folder it extracts into', m.collectPaths({ path: archive }, WORK, 'extract_archive').includes(path.join(WORK, 'bundle')))
    check('and with one, the destination', m.collectPaths({ path: archive, dest: 'out' }, WORK, 'extract_archive').includes(path.join(WORK, 'out')) && !m.collectPaths({ path: archive, dest: 'out' }, WORK, 'extract_archive').includes(path.join(WORK, 'bundle')))
    check('the old keys still count', m.collectPaths({ path: 'a', to: 'b', from: 'c', file: 'd', dest: 'e' }, WORK).length === 5)

    const agent = new m.Agent({ ...base })
    const sid = 'hardening-chat'
    const realDb = path.join(WORK, 'real.db')
    const { DatabaseSync } = await import('node:sqlite')
    const seed = new DatabaseSync(realDb)
    seed.exec('CREATE TABLE t (n INTEGER)')
    seed.close()
    const sqlResult = await agent.executeCall({ id: 'q1', name: 'sqlite_execute', args: { database: realDb, sql: 'INSERT INTO t VALUES (1)' } }, sid)
    const afterSql = await m.listCheckpoints(sid)
    check('sqlite_execute is checkpointed, and the call ran', sqlResult.result.ok && afterSql.length === 1 && afterSql[0].files.includes(realDb), `${JSON.stringify(afterSql)} ${JSON.stringify(sqlResult.result).slice(0, 200)}`)
    const badSql = await agent.executeCall({ id: 'q2', name: 'sqlite_execute', args: { database: realDb, sql: 'INSERT INTO nowhere VALUES (1)' } }, sid)
    check('a statement that failed leaves no new checkpoint', !badSql.result.ok && (await m.listCheckpoints(sid)).length === 1, JSON.stringify(badSql.result).slice(0, 200))

    // A big database is recorded, not copied: every statement would otherwise keep its own full copy.
    const bigDb = path.join(WORK, 'big.db')
    const bigSeed = new DatabaseSync(bigDb)
    bigSeed.exec('CREATE TABLE t (n INTEGER)')
    bigSeed.close()
    fs.truncateSync(bigDb, 33 * 1024 * 1024) // sparse padding past the last page; SQLite ignores it
    const bigSid = 'big-db-chat'
    await m.checkpointFiles(bigSid, [bigDb], new Set([bigDb]))
    const bigSnap = await m.listCheckpoints(bigSid)
    check('a database over 32 MB is recorded as unrestorable, not copied', bigSnap.length === 1 && bigSnap[0].unrestorable.includes(bigDb), JSON.stringify(bigSnap))
    await m.checkpointFiles('big-file-chat', [bigDb])
    check('a plain file of that size is still copied', (await m.listCheckpoints('big-file-chat'))[0].unrestorable.length === 0)
    await m.checkpointFiles('small-db-chat', [realDb], new Set([realDb]))
    const smallSnap = await m.listCheckpoints('small-db-chat')
    check('a database under the cap is copied', smallSnap.length === 1 && smallSnap[0].unrestorable.length === 0 && smallSnap[0].files.includes(realDb), JSON.stringify(smallSnap))
    fs.rmSync(path.join(APPDATA, 'checkpoints', 'small-db-chat'), { recursive: true, force: true })
    fs.rmSync(path.join(APPDATA, 'checkpoints', 'big-file-chat'), { recursive: true, force: true })
    fs.rmSync(path.join(APPDATA, 'checkpoints', bigSid), { recursive: true, force: true })
    fs.rmSync(bigDb, { force: true })

    const target = path.join(WORK, 'edit-me.txt')
    fs.writeFileSync(target, 'some text')
    const before =(await m.listCheckpoints(sid)).length
    const failed = await agent.executeCall({ id: 'e1', name: 'edit_file', args: { path: target, old_string: 'not in the file', new_string: 'x' } }, sid)
    check('the failing edit failed', !failed.result.ok)
    check('and its checkpoint was dropped', (await m.listCheckpoints(sid)).length === before, String((await m.listCheckpoints(sid)).length))
    const snapDir = path.join(APPDATA, 'checkpoints', sid)
    const dirsNow = fs.existsSync(snapDir) ? fs.readdirSync(snapDir).length : 0
    check('with its snapshot folder', dirsNow === before, `${dirsNow} folders for ${before} checkpoints`)
    const worked = await agent.executeCall({ id: 'e2', name: 'edit_file', args: { path: target, old_string: 'some', new_string: 'more' } }, sid)
    check('a successful edit keeps its checkpoint', worked.result.ok && (await m.listCheckpoints(sid)).length === before + 1 && fs.readFileSync(target, 'utf8') === 'more text', JSON.stringify(worked.result).slice(0, 200))

    // A failure that did change something keeps its snapshot.
    const touched = path.join(WORK, 'touched.txt')
    fs.writeFileSync(touched, 'original')
    const id = await m.checkpointFiles('discard-chat', [touched])
    fs.writeFileSync(touched, 'changed halfway')
    check('a checkpoint is kept when the file changed after it', (await m.discardCheckpointIfUnchanged('discard-chat', id)) === false && (await m.listCheckpoints('discard-chat')).length === 1)
    fs.writeFileSync(touched, 'original')
    check('and dropped once the file is as it was', (await m.discardCheckpointIfUnchanged('discard-chat', id)) === true && (await m.listCheckpoints('discard-chat')).length === 0)
    const fresh = path.join(WORK, 'created-later.txt')
    const id2 = await m.checkpointFiles('discard-chat', [fresh])
    fs.writeFileSync(fresh, 'now exists')
    check('a path that did not exist and now does keeps its checkpoint', (await m.discardCheckpointIfUnchanged('discard-chat', id2)) === false)
  }

  // ------------------------------------------------------------ prompt state
  section('The facts note does not repeat itself when the notes only change order')
  {
    const facts = (memories) => ({ cwd: 'C:\\w', scratch: 'C:\\s', admin: false, date: '2026-11-30', planMode: false, memories })
    check('the same notes in another order give no update', m.factsUpdate(facts(['a', 'b', 'c']), facts(['c', 'a', 'b'])) === null)
    check('a note added gives one', /remembered are now/.test(m.factsUpdate(facts(['a']), facts(['a', 'b'])) ?? ''))
    check('a note removed gives one', /remembered are now/.test(m.factsUpdate(facts(['a', 'b']), facts(['b'])) ?? ''))
    check('the list emptied says so', /now empty/.test(m.factsUpdate(facts(['a']), facts([])) ?? ''))
    check('a changed note gives one', m.factsUpdate(facts(['a']), facts(['z'])) !== null)
  }
} catch (err) {
  fail++
  console.log(`  FAIL  unexpected error: ${err instanceof Error ? err.stack : err}`)
}

console.log(`\n${pass} passed, ${fail} failed`)
try {
  m.mcpManager.closeAll()
  fs.rmSync(WORK, { recursive: true, force: true })
} catch {
  /* a handle still open; the OS temp folder gets it */
}
process.exit(fail ? 1 : 0)
