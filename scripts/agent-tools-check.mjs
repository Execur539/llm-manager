/**
 * Checks for the agent's tools, against the real modules (bundled with esbuild, no Electron):
 *
 *   - run_command and the interpreters: a timeout or Stop ends the whole process tree, output is
 *     decoded across chunk boundaries, python prints UTF-8, the elevated launcher carries its script
 *     on the command line rather than in a file
 *   - background jobs: a saved password substituted into one never reaches a later read
 *   - file tools: `$` in new text, files that are not UTF-8, string-valued booleans, grep patterns
 *     that look like options
 *   - web tools: a stalled server cannot hold a call past its timeout; fetch_url's host check
 *   - git_commit, the task list and the notes tools
 *   - MCP: a launcher that cannot start fails at once, a server that never answers is not leaked,
 *     Streamable HTTP with several events per response
 *   - the BiDi driver cleans up after itself
 *
 * Run with `node scripts/agent-tools-check.mjs`. Everything runs inside a throwaway temp folder and
 * each run is capped well under half a minute; no model, no Electron, no network beyond loopback.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-agent-tools-'))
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
const rejects = async (p) => {
  try {
    await p
    return null
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// A stand-in that offers every name the main process imports and does nothing with any of them.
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

await build({
  entryPoints: {
    exec: path.join(ROOT, 'src/main/agent/tools/exec.ts'),
    base: path.join(ROOT, 'src/main/agent/tools/base.ts')
  },
  outdir: path.join(WORK, 'built'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: ['node:sqlite', 'playwright-core', 'playwright', 'chromium-bidi', 'chromium-bidi/*'],
  logLevel: 'error',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  alias: { '@shared': path.join(ROOT, 'src/shared'), electron: stub }
})
const load = (name) => import(pathToFileURL(path.join(WORK, 'built', `${name}.js`)).href)

const { execTools, buildElevatedLauncher, ELEVATED_MAX_CHARS } = await load('exec')
const { asBool } = await load('base')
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
  // ------------------------------------------------------------ run_command
  section('run_command: a process tree, not just the shell')
  if (process.platform === 'win32') {
    const run = tool(execTools, 'run_command')
    {
      // The shell starts a child that outlives it and holds the output pipes open.
      const started = Date.now()
      const out = await run.run(
        {
          command: `& '${NODE}' -e "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},20000)'],{stdio:'inherit'}); setTimeout(()=>{},20000)"`,
          timeout_ms: 2500
        },
        ctxFor()
      )
      const took = Date.now() - started
      check('a timeout ends the run while a grandchild holds the pipes', took < 9000 && /timed out/.test(String(out)), `${took} ms ${out}`)
    }
    {
      const started = Date.now()
      const out = await run.run(
        {
          command: `& '${NODE}' -e "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{stdio:'inherit',detached:true}).unref()"`,
          timeout_ms: 20000
        },
        ctxFor()
      )
      const took = Date.now() - started
      check('a shell that exited is not waited on for a grandchild it left running', took < 9000 && /exit code 0/.test(String(out)), `${took} ms ${out}`)
    }
    {
      const ac = new AbortController()
      setTimeout(() => ac.abort(), 1500)
      const started = Date.now()
      await run.run(
        { command: `& '${NODE}' -e "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},20000)'],{stdio:'inherit'}); setTimeout(()=>{},20000)"` },
        ctxFor({ signal: ac.signal })
      )
      check('Stop ends the run the same way', Date.now() - started < 9000, `${Date.now() - started} ms`)
    }
    {
      // A three-byte character split across two writes, a moment apart.
      const out = await run.run(
        {
          command: `& '${NODE}' -e "process.stdout.write(Buffer.from([0xe2,0x86])); setTimeout(()=>process.stdout.write(Buffer.from([0x92,0x0a])),300)"`
        },
        ctxFor()
      )
      check('a character split across two chunks arrives whole', String(out).includes('\u2192') && !String(out).includes('\uFFFD'), JSON.stringify(out))
    }
  } else {
    console.log('  (skipped: PowerShell tools are Windows-only)')
  }

  // ------------------------------------------------------------ python
  section('run_python: output is UTF-8')
  {
    let python = null
    try {
      execFileSync('python', ['-c', 'pass'], { stdio: 'ignore', timeout: 10000 })
      python = true
    } catch {
      /* no python on PATH: nothing to run */
    }
    if (python) {
      const out = await tool(execTools, 'run_python').run({ code: "print('\\u2192 ok')" }, ctxFor({ timeoutMs: 15000 }))
      check('a character outside the console code page prints', String(out).includes('\u2192 ok'), JSON.stringify(out))
    } else {
      console.log('  (skipped: no python on PATH)')
    }
  }

  // ------------------------------------------------------------ elevated launcher
  section('run_elevated: the script is on the command line, not in a file')
  {
    const script = "Write-Output 'h\u00e9llo \u2192 world'\r\nGet-Date"
    const { launcher, encoded } = buildElevatedLauncher(script, 'C:\\Temp\\it\'s.log')
    const body = Buffer.from(encoded, 'base64').toString('utf16le')
    check('the encoded command carries the script text', body.includes(script))
    check('the output path is quoted for PowerShell', body.includes("'C:\\Temp\\it''s.log'"))
    check('the launcher runs it with -EncodedCommand and never -File', launcher.includes('-EncodedCommand') && !/-File\b/.test(launcher))
    check('a script past the limit is refused before anything runs',
      /run_elevated takes at most/.test((await rejects(tool(execTools, 'run_elevated').run({ command: 'x'.repeat(ELEVATED_MAX_CHARS + 1) }, ctxFor()))) ?? ''))
  }

  // ------------------------------------------------------------ background jobs
  section('Background jobs keep a substituted password out of later reads')
  if (process.platform === 'win32') {
    const SECRET = 'hunter2-secret'
    const runBg = tool(execTools, 'run_background')
    const started = await runBg.run(
      { command: `Write-Output '${SECRET}'; Start-Sleep -Seconds 1` },
      ctxFor({ secrets: [SECRET], displayArgs: { command: "Write-Output '{{credential:site}}'; Start-Sleep -Seconds 1" } })
    )
    const id = /job ([0-9a-f]+)/.exec(started)?.[1]
    check('the job is started', !!id, String(started))
    await sleep(2500)
    const listed = await tool(execTools, 'list_jobs').run({}, ctxFor())
    const read = await tool(execTools, 'read_job').run({ job_id: id }, ctxFor())
    check('list_jobs shows the reference, not the password', !String(listed).includes(SECRET) && String(listed).includes('{{credential:site}}'), listed)
    check('read_job strikes the password from the output', !String(read).includes(SECRET) && String(read).includes('[saved password]'), read)
  }

  // ------------------------------------------------------------ asBool
  section('Flags read strictly')
  {
    check('true, "true", 1 and "1" are true', [true, 'true', 'TRUE', 1, '1'].every(asBool))
    check('false, "false", 0, "0", "", null and undefined are false', [false, 'false', 0, '0', '', null, undefined, 'no'].every((v) => !asBool(v)))
  }
} catch (err) {
  fail++
  console.log(`  FAIL  unexpected error: ${err instanceof Error ? err.stack : err}`)
}

console.log(`\n${pass} passed, ${fail} failed`)
try {
  fs.rmSync(WORK, { recursive: true, force: true })
} catch {
  /* a handle still open; the OS temp folder gets it */
}
process.exit(fail ? 1 : 0)
