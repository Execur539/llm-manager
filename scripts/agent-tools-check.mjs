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
import v8 from 'node:v8'
import vm from 'node:vm'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

v8.setFlagsFromString('--expose_gc')
const gc = vm.runInNewContext('gc')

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

// One bundle for the pieces that must share a database connection.
const dataEntry = path.join(WORK, 'data-entry.ts')
fs.writeFileSync(
  dataEntry,
  `export * from ${JSON.stringify(path.join(ROOT, 'src/main/agent/tools/agentic.ts').replace(/\\/g, '/'))}\n` +
    `export { run, get, all, closeDb } from ${JSON.stringify(path.join(ROOT, 'src/main/storage/db.ts').replace(/\\/g, '/'))}\n` +
    `export { allMemory, addMemory } from ${JSON.stringify(path.join(ROOT, 'src/main/agent/memory.ts').replace(/\\/g, '/'))}\n` +
    `export { summariseTranscript, COMPACTION_FAILED } from ${JSON.stringify(path.join(ROOT, 'src/main/agent/summarise.ts').replace(/\\/g, '/'))}\n` +
    `export { llama } from ${JSON.stringify(path.join(ROOT, 'src/main/runtime/llama.ts').replace(/\\/g, '/'))}\n` +
    `export { Agent } from ${JSON.stringify(path.join(ROOT, 'src/main/agent/loop.ts').replace(/\\/g, '/'))}\n` +
    `export { listCheckpoints, rewindTo } from ${JSON.stringify(path.join(ROOT, 'src/main/agent/checkpoints.ts').replace(/\\/g, '/'))}\n`
)

await build({
  entryPoints: {
    data: dataEntry,
    git: path.join(ROOT, 'src/main/agent/tools/git.ts'),
    web: path.join(ROOT, 'src/main/agent/tools/web.ts'),
    mcp: path.join(ROOT, 'src/main/agent/mcp.ts'),
    bidi: path.join(ROOT, 'src/main/agent/tools/browser-bidi.ts'),
    browser: path.join(ROOT, 'src/main/agent/tools/browser.ts'),
    exec: path.join(ROOT, 'src/main/agent/tools/exec.ts'),
    filesystem: path.join(ROOT, 'src/main/agent/tools/filesystem.ts'),
    psUtf8: path.join(ROOT, 'src/main/agent/tools/ps-utf8.ts'),
    workflow: path.join(ROOT, 'src/main/agent/tools/workflow.ts'),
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

const { execTools, buildElevatedLauncher, elevatedWorkingFolder, ELEVATED_MAX_CHARS } = await load('exec')
const { asBool } = await load('base')
const data = await load('data')
const { gitTools } = await load('git')
const { webTools, isPrivateHost, assertFetchable, fetchChecked } = await load('web')
const { McpConnection, stdioLauncher, pickResponse, mergeEnv } = await load('mcp')
const { BidiSession } = await load('bidi')
const { summariseTranscript, COMPACTION_FAILED, llama } = data
const { BidiDriver, browserTools } = await load('browser')
const { filesystemTools } = await load('filesystem')
const { withUtf8Output } = await load('psUtf8')
const { workflowTools } = await load('workflow')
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
    const tests = []
    // The four run in parallel: each spends its time waiting on a child.
    tests.push((async () => {
      // The shell starts a child that outlives it and holds the output pipes open.
      const started = Date.now()
      const out = await run.run(
        {
          command: `& '${NODE}' -e "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},20000)'],{stdio:'inherit'}); setTimeout(()=>{},20000)"`,
          timeout_ms: 1500
        },
        ctxFor()
      )
      const took = Date.now() - started
      check('a timeout ends the run while a grandchild holds the pipes', took < 12000 && /timed out/.test(String(out)), `${took} ms ${out}`)
    })())
    tests.push((async () => {
      const started = Date.now()
      const out = await run.run(
        {
          command: `& '${NODE}' -e "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{stdio:'inherit',detached:true}).unref()"`,
          timeout_ms: 20000
        },
        ctxFor()
      )
      const took = Date.now() - started
      check('a shell that exited is not waited on for a grandchild it left running', took < 12000 && /exit code 0/.test(String(out)), `${took} ms ${out}`)
    })())
    tests.push((async () => {
      const ac = new AbortController()
      setTimeout(() => ac.abort(), 800)
      const started = Date.now()
      await run.run(
        { command: `& '${NODE}' -e "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},20000)'],{stdio:'inherit'}); setTimeout(()=>{},20000)"` },
        ctxFor({ signal: ac.signal })
      )
      check('Stop ends the run the same way', Date.now() - started < 12000, `${Date.now() - started} ms`)
    })())
    tests.push((async () => {
      // A three-byte character split across two writes, a moment apart.
      const out = await run.run(
        {
          command: `& '${NODE}' -e "process.stdout.write(Buffer.from([0xe2,0x86])); setTimeout(()=>process.stdout.write(Buffer.from([0x92,0x0a])),300)"`
        },
        ctxFor()
      )
      check('a character split across two chunks arrives whole', String(out).includes('\u2192') && !String(out).includes('\uFFFD'), JSON.stringify(out))
    })())
    await Promise.all(tests)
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
    const { launcher, encoded } = buildElevatedLauncher(script, 'C:\\Temp\\it\'s.log', 'D:\\proj')
    const body = Buffer.from(encoded, 'base64').toString('utf16le')
    check('the encoded command carries the script text', body.includes(script))
    check('the output path is quoted for PowerShell', body.includes("'C:\\Temp\\it''s.log'"))
    const typo = buildElevatedLauncher('x', 'C:\Temp\it’s.log', 'D:\proj')
    check('a typographic quote in the output path is doubled too', Buffer.from(typo.encoded, 'base64').toString('utf16le').includes("'C:\Temp\it’’s.log'"))
    check('the launcher runs it with -EncodedCommand and never -File', launcher.includes('-EncodedCommand') && !/-File\b/.test(launcher))
    const locate = buildElevatedLauncher('Remove-Item .\\build', 'C:\\Temp\\out.log', "D:\\it's proj")
    const located = Buffer.from(locate.encoded, 'base64').toString('utf16le')
    check('the elevated script starts in the caller\'s folder, not System32', located.includes("Set-Location -LiteralPath 'D:\\it''s proj' -ErrorAction Stop") && located.indexOf('Set-Location') < located.indexOf('Remove-Item'), located)
    check('.NET calls resolve relative paths in the same folder', located.includes('[Environment]::CurrentDirectory = (Get-Location).ProviderPath') && located.indexOf('CurrentDirectory') < located.indexOf('Remove-Item'), located)
    check('a mapped drive is given to the elevated script as its share', elevatedWorkingFolder('Z:\\proj', () => '\\\\?\\UNC\\nas\\share\\proj') === '\\\\nas\\share\\proj')
    check('a subst drive as the folder it stands for', elevatedWorkingFolder('S:\\work', () => '\\\\?\\D:\\data\\work') === 'D:\\data\\work')
    check('a local folder is left as it was, even through a link on the same drive', elevatedWorkingFolder('D:\\proj', () => '\\\\?\\D:\\other\\proj') === 'D:\\proj')
    check('a folder that cannot be resolved is left for the script to report', elevatedWorkingFolder('D:\\gone', () => { throw new Error('ENOENT') }) === 'D:\\gone')
    check('a script past the limit is refused before anything runs',
      /run_elevated takes at most/.test((await rejects(tool(execTools, 'run_elevated').run({ command: 'x'.repeat(ELEVATED_MAX_CHARS + 1) }, ctxFor()))) ?? ''))
  }

  // ------------------------------------------------------------ PowerShell output encoding
  section('desktop and system tools: PowerShell output arrives as UTF-8')
  if (process.platform === 'win32') {
    const want = 'Intel\u00ae \u2013 Core\u2122 \u65e5\u672c'
    const got = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', withUtf8Output('Write-Output ([string][char]0xAE + [char]0x2013 + [char]0x2122 + [char]0x65E5)')],
      { encoding: 'utf8', windowsHide: true, timeout: 20000 }
    ).trim()
    check('non-ASCII text round-trips through a -Command script', got === '\u00ae\u2013\u2122\u65e5', JSON.stringify([got, want]))
  }
  for (const name of ['desktop', 'system']) {
    const src = fs.readFileSync(path.join(ROOT, `src/main/agent/tools/${name}.ts`), 'utf8')
    check(`${name}.ts starts every PowerShell script with the UTF-8 setting`, /'-Command', withUtf8Output\(script\)/.test(src))
  }

  // ------------------------------------------------------------ background jobs
  section('Background jobs keep a substituted password out of later reads')
  if (process.platform === 'win32') {
    const SECRET = 'hunter2-secret'
    const runBg = tool(execTools, 'run_background')
    const started = await runBg.run(
      { command: `Write-Output '${SECRET}'` },
      ctxFor({ secrets: [SECRET], displayArgs: { command: "Write-Output '{{credential:site}}'" } })
    )
    const id = /job ([0-9a-f]+)/.exec(started)?.[1]
    check('the job is started', !!id, String(started))
    // Until the job has printed and exited (bounded).
    for (let i = 0; i < 40 && !/exited/.test(String(await tool(execTools, 'read_job').run({ job_id: id }, ctxFor()))); i++) await sleep(250)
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

  // ------------------------------------------------------------ file tools
  section('edit_file and multi_edit')
  {
    const edit = tool(filesystemTools, 'edit_file')
    const multi = tool(workflowTools, 'multi_edit')
    const f = path.join(WORK, 'edit.txt')
    for (const repl of ['$$', '$&', "$'", '$`', 'cost: $1 and $<x>']) {
      fs.writeFileSync(f, 'one TARGET two')
      await edit.run({ path: f, old_string: 'TARGET', new_string: repl }, ctxFor())
      check(`edit_file writes ${JSON.stringify(repl)} as typed`, fs.readFileSync(f, 'utf8') === `one ${repl} two`, fs.readFileSync(f, 'utf8'))
      fs.writeFileSync(f, 'one TARGET two')
      await multi.run({ path: f, edits: [{ old_string: 'TARGET', new_string: repl }] }, ctxFor())
      check(`multi_edit writes ${JSON.stringify(repl)} as typed`, fs.readFileSync(f, 'utf8') === `one ${repl} two`, fs.readFileSync(f, 'utf8'))
    }

    // A Windows-1252 file: 0xE9 is not valid UTF-8, and an edit must not turn it into U+FFFD.
    const latin = Buffer.concat([Buffer.from('caf'), Buffer.from([0xe9]), Buffer.from(' TARGET')])
    fs.writeFileSync(f, latin)
    const e1 = await rejects(edit.run({ path: f, old_string: 'TARGET', new_string: 'x' }, ctxFor()))
    check('edit_file refuses a file that is not UTF-8', /not valid UTF-8/.test(e1 ?? ''), e1)
    const e2 = await rejects(multi.run({ path: f, edits: [{ old_string: 'TARGET', new_string: 'x' }] }, ctxFor()))
    check('multi_edit refuses it too', /not valid UTF-8/.test(e2 ?? ''), e2)
    check('the file is byte for byte as it was', fs.readFileSync(f).equals(latin))

    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('caf\u00e9 TARGET', 'utf8')])
    fs.writeFileSync(f, bom)
    await edit.run({ path: f, old_string: 'TARGET', new_string: 'done' }, ctxFor())
    const after = fs.readFileSync(f)
    check('a UTF-8 file with a byte-order mark keeps it', after.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) && after.toString('utf8').endsWith('caf\u00e9 done'))

    // A CRLF file: read_file shows the model LF-only lines, so a multi-line old_string has LF breaks.
    {
      const crlfFile = path.join(WORK, 'crlf.txt')
      const original = 'one();\r\ntwo();\r\nthree();\r\n'
      fs.writeFileSync(crlfFile, original)
      await edit.run({ path: crlfFile, old_string: 'one();\ntwo();', new_string: 'one();\nmiddle();\ntwo();' }, ctxFor())
      check('edit_file matches a multi-line old_string in a CRLF file', fs.readFileSync(crlfFile, 'utf8') === 'one();\r\nmiddle();\r\ntwo();\r\nthree();\r\n', JSON.stringify(fs.readFileSync(crlfFile, 'utf8')))
      fs.writeFileSync(crlfFile, original)
      await multi.run({ path: crlfFile, edits: [{ old_string: 'two();\nthree();', new_string: 'two();\nextra();\nthree();' }, { old_string: 'one();', new_string: 'first();\nsecond();' }] }, ctxFor())
      check('multi_edit does too, and writes its new text with CRLF', fs.readFileSync(crlfFile, 'utf8') === 'first();\r\nsecond();\r\ntwo();\r\nextra();\r\nthree();\r\n', JSON.stringify(fs.readFileSync(crlfFile, 'utf8')))
      fs.writeFileSync(crlfFile, original)
      await edit.run({ path: crlfFile, old_string: 'two();', new_string: 'a();\nb();' }, ctxFor())
      check('a single-line old_string with a multi-line replacement leaves no mixed endings', !/(?<!\r)\n/.test(fs.readFileSync(crlfFile, 'utf8')), JSON.stringify(fs.readFileSync(crlfFile, 'utf8')))
      // An old_string that begins with LF is found as written (it matches the second half of a CRLF),
      // so the CR in front of it stays and must not be doubled by the converted new_string.
      fs.writeFileSync(crlfFile, 'function f() {\r\n  return 1\r\n}\r\n')
      await edit.run({ path: crlfFile, old_string: '\n}', new_string: '\n  // done\n}' }, ctxFor())
      check('an old_string starting with LF in a CRLF file does not double the CR', fs.readFileSync(crlfFile, 'utf8') === 'function f() {\r\n  return 1\r\n  // done\r\n}\r\n', JSON.stringify(fs.readFileSync(crlfFile, 'utf8')))
      const lfFile = path.join(WORK, 'lf.txt')
      fs.writeFileSync(lfFile, 'one();\ntwo();\n')
      await edit.run({ path: lfFile, old_string: 'one();\ntwo();', new_string: 'x();\ny();' }, ctxFor())
      check('an LF file stays LF', fs.readFileSync(lfFile, 'utf8') === 'x();\ny();\n')
      fs.writeFileSync(crlfFile, 'a\r\nb\r\nc')
      const e4 = await rejects(edit.run({ path: crlfFile, old_string: 'a\nz', new_string: 'q' }, ctxFor()))
      check('text that is not there still fails in a CRLF file', /not found/.test(e4 ?? '') && fs.readFileSync(crlfFile, 'utf8') === 'a\r\nb\r\nc', e4)
    }

    // "false" as a string is false.
    fs.writeFileSync(f, 'a a a')
    const e3 = await rejects(edit.run({ path: f, old_string: 'a', new_string: 'b', replace_all: 'false' }, ctxFor()))
    check('replace_all: "false" does not replace everything', /appears 3 times/.test(e3 ?? '') && fs.readFileSync(f, 'utf8') === 'a a a', e3)
    await edit.run({ path: f, old_string: 'a', new_string: 'b', replace_all: 'true' }, ctxFor())
    check('replace_all: "true" does', fs.readFileSync(f, 'utf8') === 'b b b')
  }

  section('delete_file and grep')
  {
    const del = tool(filesystemTools, 'delete_file')
    const dir = path.join(WORK, 'tree')
    fs.mkdirSync(path.join(dir, 'inner'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'inner', 'keep.txt'), 'x')
    const e = await rejects(del.run({ path: dir, recursive: 'false' }, ctxFor()))
    check('recursive: "false" does not delete a tree', /recursive=true/.test(e ?? '') && fs.existsSync(path.join(dir, 'inner', 'keep.txt')), e)
    await del.run({ path: dir, recursive: true }, ctxFor())
    check('recursive: true does', !fs.existsSync(dir))

    const grep = tool(filesystemTools, 'grep')
    const gdir = path.join(WORK, 'grepdir')
    fs.mkdirSync(gdir, { recursive: true })
    fs.writeFileSync(path.join(gdir, 'a.txt'), Array.from({ length: 30 }, (_, i) => `line ${i} --pre=x`).join('\n'))
    fs.writeFileSync(path.join(gdir, 'b.txt'), Array.from({ length: 30 }, (_, i) => `other ${i} --pre=x`).join('\n'))
    const found = String(await grep.run({ pattern: '--pre=x', path: gdir }, ctxFor()))
    check('a pattern that looks like an option is searched for, not obeyed', found.includes('line 0 --pre=x'), found.slice(0, 200))
    const capped = String(await grep.run({ pattern: 'pre', path: gdir, max_results: 7 }, ctxFor()))
    check('max_results bounds the total, not each file', capped.split(/\r?\n/).filter(Boolean).length === 7, String(capped.split(/\r?\n/).length))

    // A search that starts above the app's data folder is allowed; the secrets file is not in it.
    fs.writeFileSync(path.join(APPDATA, 'secrets.json'), '{"needle": "hunter2"}')
    fs.writeFileSync(path.join(WORK, 'visible.txt'), 'a needle in plain sight')
    const above = String(await grep.run({ pattern: 'needle', path: WORK }, ctxFor()))
    check('a search above the data folder finds ordinary files', above.includes('visible.txt'), above.slice(0, 300))
    check('a search above the data folder never returns the secrets file', !above.includes('secrets.json') && !above.includes('hunter2'), above.slice(0, 300))
  }

  // ------------------------------------------------------------ git_commit
  section('git_commit')
  {
    const repo = path.join(WORK, 'repo')
    fs.mkdirSync(repo, { recursive: true })
    const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', windowsHide: true })
    process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = 'Check'
    process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = 'check@example.invalid'
    g('init', '-q')
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'one')
    g('add', 'tracked.txt')
    g('commit', '-q', '-m', 'first')
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'two')
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=1')
    const out = await tool(gitTools, 'git_commit').run({ message: 'second', all: true }, ctxFor({ cwd: repo }))
    const files = g('show', '--name-only', '--format=', 'HEAD').trim().split(/\r?\n/)
    check('all: true commits the tracked change', files.includes('tracked.txt'), String(out))
    check('all: true leaves an untracked file out', !files.includes('.env') && /\.env/.test(g('status', '--porcelain')))
    check('the result names the untracked file it left out', /Not included \(untracked[^)]*\): .*\.env/.test(String(out)), String(out))
    const e = await rejects(tool(gitTools, 'git_commit').run({ message: 'third', all: 'false' }, ctxFor({ cwd: repo })))
    check('all: "false" stages nothing', /Nothing staged/.test(e ?? ''), e)
  }

  // ------------------------------------------------------------ task list and notes
  section('add_tasks, complete_task, list_tasks and the notes tools')
  {
    const tools = data.makeAgentTools({
      spawnSubAgent: async () => '',
      canSpawn: () => true,
      askUser: async () => '',
      setTitle: () => ''
    })
    const t = (name) => tool(tools, name)
    data.run('INSERT INTO chats (id, title, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', 'chat-1', 'T', 'agent', 1, 1)
    const ctx = ctxFor({ sessionId: 'chat-1' })

    check('the schemas no longer ask for a session id', ['add_tasks', 'complete_task', 'list_tasks'].every((n) => !('session_id' in t(n).parameters.properties)))
    await t('add_tasks').run({ tasks: ['write code', 'test it'] }, ctx)
    await t('add_tasks').run({ tasks: 'ship it' }, ctx)
    check('tasks are added to the conversation the call came from', /\[ \] write code\n\[ \] test it\n\[ \] ship it/.test(String(await t('list_tasks').run({}, ctx)).replace(/\r/g, '')))
    const done = String(await t('complete_task').run({ task: 'test it' }, ctx))
    check('complete_task finds one by its text', /Remaining/.test(done) && !/test it/.test(done), done)
    check('a sub-agent, which has no conversation row, is told so', /no task list/.test(String(await t('add_tasks').run({ tasks: ['x'] }, ctxFor({ sessionId: 'sub-ab12' })))))

    check('forget needs the user to approve it', t('forget').tier === 'write')
    const before = data.allMemory().length
    const refused = String(await t('remember').run({ text: 'a note' }, ctxFor({ readOnly: true })))
    check('remember is refused while the turn may only read', /read-only/.test(refused) && data.allMemory().length === before, refused)
    await t('remember').run({ text: 'a note' }, ctx)
    check('remember saves otherwise', data.allMemory().length === before + 1)
  }

  // ------------------------------------------------------------ web tools
  section('web tools: a server that stalls cannot hold the call')
  {
    const silent = http.createServer(() => {
      /* accepts the request and never answers */
    })
    const trickle = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      const t = setInterval(() => res.write('x'), 50)
      res.on('close', () => clearInterval(t))
    })
    await new Promise((r) => silent.listen(0, '127.0.0.1', r))
    await new Promise((r) => trickle.listen(0, '127.0.0.1', r))
    const request = tool(webTools, 'http_request')
    for (const [what, srv] of [['never answers', silent], ['trickles forever', trickle]]) {
      const started = Date.now()
      const e = await rejects(request.run({ url: `http://127.0.0.1:${srv.address().port}/` }, ctxFor({ timeoutMs: 400 })))
      check(`a server that ${what} is given up on at the timeout`, Date.now() - started < 4000 && /No complete response/.test(e ?? ''), `${Date.now() - started} ms ${e}`)
    }
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 300)
    const e = await rejects(request.run({ url: `http://127.0.0.1:${silent.address().port}/` }, ctxFor({ signal: ac.signal, timeoutMs: 60000 })))
    check('Stop still ends it at once', e !== null)

    // The limit must survive garbage collection: Node holds AbortSignal.any's inputs weakly, so a
    // timeout signal nothing else refers to can be collected mid-wait and never fire.
    const gcTimer = setInterval(() => gc(), 50)
    const gcStarted = Date.now()
    const gcErr = await rejects(request.run({ url: `http://127.0.0.1:${silent.address().port}/` }, ctxFor({ timeoutMs: 400 })))
    clearInterval(gcTimer)
    check('a silent server is still given up on at the timeout while garbage collection runs', Date.now() - gcStarted < 4000 && /No complete response/.test(gcErr ?? ''), `${Date.now() - gcStarted} ms ${gcErr}`)
    silent.closeAllConnections()
    trickle.closeAllConnections()
    silent.close()
    trickle.close()
  }

  section('fetch_url: addresses on this computer and its network are refused')
  {
    const refused = [
      'http://127.0.0.1:8080/', 'http://localhost/', 'http://app.localhost/', 'http://[::1]/', 'http://10.1.2.3/',
      'http://172.16.0.1/', 'http://172.31.255.1/', 'http://192.168.1.1/', 'http://169.254.169.254/latest/meta-data/',
      'http://0.0.0.0/', 'http://printer.local/', 'http://metadata.google.internal/', 'http://2130706433/', 'http://0x7f.1/',
      'http://[::ffff:127.0.0.1]/', 'http://[fe80::1]/', 'http://[fd00::1]/', 'http://100.64.0.1/'
    ]
    for (const u of refused) check(`refuses ${u}`, /http_request/.test((() => { try { assertFetchable(u); return '' } catch (e) { return e.message } })()))
    const allowed = ['https://example.com/', 'http://93.184.216.34/', 'https://172.32.0.1/', 'http://[2606:4700::1111]/', 'https://8.8.8.8/x?y=1']
    for (const u of allowed) check(`allows ${u}`, (() => { try { assertFetchable(u); return true } catch { return false } })())
    check('non-http schemes are refused', ['file:///C:/x', 'ftp://example.com/', 'not a url'].every((u) => { try { assertFetchable(u); return false } catch { return true } }))
    check('isPrivateHost reads the bare host', isPrivateHost('127.0.0.1') && !isPrivateHost('example.com'))

    // No network: a name answers with a public address.
    const publicLookup = async () => ['93.184.216.34']
    // A public page that redirects somewhere private is stopped at the second hop.
    const seen = []
    const fake = async (u) => {
      seen.push(u)
      return u.startsWith('https://public.example/')
        ? new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/' } })
        : new Response('secret', { status: 200 })
    }
    const e = await rejects(fetchChecked('https://public.example/start', {}, fake, publicLookup))
    check('a redirect into a private address is refused', /http_request/.test(e ?? '') && seen.length === 1, `${e} ${seen}`)
    const ok = await fetchChecked('https://public.example/a', {}, async (u) =>
      u.endsWith('/a') ? new Response(null, { status: 301, headers: { location: '/b' } }) : new Response('fine', { status: 200 }),
      publicLookup
    )
    check('a relative redirect is followed', ok.finalUrl === 'https://public.example/b' && (await ok.res.text()) === 'fine')
    const loop = await rejects(fetchChecked('https://public.example/a', {}, async () => new Response(null, { status: 302, headers: { location: '/a' } }), publicLookup))
    check('a redirect loop ends', /Too many redirects/.test(loop ?? ''))
  }

  // ------------------------------------------------------------ MCP
  section('MCP: starting a stdio server')
  {
    // How a launcher is found on Windows, without touching the real PATH.
    const files = new Set(['C:\\tools\\npx.cmd', 'C:\\tools\\node.exe'])
    const exists = (f) => [...files].some((x) => x.toLowerCase() === f.toLowerCase())
    const env = { Path: 'C:\\nowhere;C:\\tools', PATHEXT: '.COM;.EXE;.BAT;.CMD' }
    const cmd = stdioLauncher('npx', ['-y', '@scope/server', 'C:\\My Folder'], env, 'win32', exists)
    check('npx is found as npx.cmd and run through cmd.exe', /cmd(\.exe)?$/i.test(cmd.file) && cmd.args.slice(0, 3).join(' ') === '/d /s /c' && cmd.verbatim, JSON.stringify(cmd))
    check('its arguments are quoted where they need it', cmd.args[3] === '""C:\\tools\\npx.CMD" -y @scope/server "C:\\My Folder""', cmd.args[3])
    const exe = stdioLauncher('node', ['a.js'], env, 'win32', exists)
    check('an .exe is started directly', exe.file.toLowerCase() === 'c:\\tools\\node.exe' && !exe.verbatim && exe.args[0] === 'a.js', JSON.stringify(exe))
    check('an unknown command is passed through for spawn to report', stdioLauncher('nothing-here', [], env, 'win32', exists).file === 'nothing-here')
    check('another platform is left alone', stdioLauncher('npx', ['x'], env, 'linux', exists).file === 'npx')
    let refusedArg = ''
    try {
      stdioLauncher('npx', ['%PATH%'], env, 'win32', exists)
    } catch (e) {
      refusedArg = e.message
    }
    check('an argument cmd.exe cannot take safely is refused', /cannot be passed/.test(refusedArg), refusedArg)

    const merged = mergeEnv({ Path: 'a', Other: 'x' }, { PATH: 'b' }, 'win32')
    check('a configured PATH replaces the real Path rather than sitting beside it', merged.PATH === 'b' && !('Path' in merged) && merged.Other === 'x')

    // A command that does not exist fails at once, with the reason, instead of after the timeout.
    let started = Date.now()
    const bogus = new McpConnection({ id: 'b', name: 'bogus', transport: 'stdio', command: 'definitely-not-a-command-xyz', args: [], enabled: true })
    const e1 = await rejects(bogus.connect(20000))
    check('a missing command fails in well under the request timeout', Date.now() - started < 5000 && /Could not start "definitely-not-a-command-xyz"/.test(e1 ?? ''), `${Date.now() - started} ms ${e1}`)
    check('the reason stays in lastError', /Could not start/.test(bogus.lastError ?? ''), bogus.lastError)

    // A server that never answers initialize is not left running.
    const silentChild = new McpConnection({ id: 's', name: 'silent', transport: 'stdio', command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], enabled: true })
    const pending = silentChild.connect(600)
    const pid = silentChild.child?.pid
    const e2 = await rejects(pending)
    await sleep(800)
    let alive = true
    try {
      process.kill(pid, 0)
    } catch {
      alive = false
    }
    check('a server that never answers is closed when connecting fails', /timed out/.test(e2 ?? '') && pid > 0 && !alive, `${e2} pid=${pid} alive=${alive}`)

    // A real round trip through a .cmd launcher found on PATH (Windows only).
    if (process.platform === 'win32') {
      const dir = path.join(WORK, 'launchers')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(
        path.join(dir, 'server.js'),
        `let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => {
  buf += d
  let i
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1)
    if (!line.trim()) continue
    const m = JSON.parse(line)
    if (m.id === undefined) continue
    const result = m.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {} } : { tools: [{ name: 'echo \u2192' }] }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n')
  }
})
`
      )
      fs.writeFileSync(path.join(dir, 'fakemcp.cmd'), `@"${process.execPath}" "%~dp0server.js" %*\r\n`)
      const viaCmd = new McpConnection({
        id: 'c', name: 'cmd', transport: 'stdio', command: 'fakemcp', args: ['--flag', 'with space'], enabled: true,
        env: { Path: `${dir};${process.env.Path ?? process.env.PATH ?? ''}` }
      })
      const err = await rejects(viaCmd.connect(10000))
      check('a .cmd launcher on PATH starts and answers', err === null && viaCmd.connected && viaCmd.tools[0]?.name === 'echo \u2192', `${err} ${JSON.stringify(viaCmd.tools)}`)
      viaCmd.close()
    }
  }

  section('MCP: Streamable HTTP')
  {
    check('a result is picked out of several events', (() => {
      const body = 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"ok":true}}\n\n'
      return pickResponse(body, 'text/event-stream', 7)?.result?.ok === true
    })())
    check('a plain JSON body is read as one message', pickResponse('{"jsonrpc":"2.0","id":3,"result":{"n":1}}', 'application/json', 3)?.result?.n === 1)
    check('an event for another request is not taken for the answer', pickResponse('data: {"jsonrpc":"2.0","id":9,"result":{}}\n\n', 'text/event-stream', 2) === null)

    const seen = { initialized: false, versions: [], deleted: false, methods: [] }
    const server = http.createServer((req, res) => {
      if (req.method === 'DELETE') {
        seen.deleted = req.headers['mcp-session-id'] === 'sess-1'
        res.writeHead(200).end()
        return
      }
      let raw = ''
      req.on('data', (d) => (raw += d))
      req.on('end', () => {
        const m = JSON.parse(raw)
        seen.methods.push(m.method)
        seen.versions.push(req.headers['mcp-protocol-version'] ?? null)
        if (m.method === 'notifications/initialized') {
          seen.initialized = req.headers['mcp-session-id'] === 'sess-1'
          res.writeHead(202).end()
        } else if (m.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }))
        } else {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info"}}\n\n')
          res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'ping' }] } })}\n\n`)
          res.end()
        }
      })
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const conn = new McpConnection({ id: 'h', name: 'http', transport: 'http', url: `http://127.0.0.1:${server.address().port}/mcp`, enabled: true })
    const err = await rejects(conn.connect(5000))
    check('connecting works when the reply to tools/list is several events', err === null && conn.tools[0]?.name === 'ping', String(err))
    check('notifications/initialized is sent, in the session', seen.initialized, JSON.stringify(seen.methods))
    check('the protocol version header follows initialize, not before', seen.versions[0] === null && seen.versions.slice(1).every((v) => v === '2025-06-18'), JSON.stringify(seen.versions))
    conn.close()
    await sleep(300)
    check('closing ends the session with a DELETE', seen.deleted)
    server.closeAllConnections()
    server.close()
  }

  // ------------------------------------------------------------ browser tools
  section('browser_wait ends when Stop is pressed')
  {
    const wait = tool(browserTools, 'browser_wait')
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 400)
    const started = Date.now()
    const e = await rejects(wait.run({ ms: 60000 }, ctxFor({ signal: ac.signal })))
    check('a long wait returns promptly once the signal fires', Date.now() - started < 3000 && /Stopped/.test(e ?? ''), `${Date.now() - started} ms ${e}`)
    const already = new AbortController()
    already.abort()
    check('a signal that has already fired ends it at once', /Stopped/.test((await rejects(wait.run({ ms: 60000 }, ctxFor({ signal: already.signal })))) ?? ''))
    const full = await wait.run({ ms: 50 }, ctxFor())
    check('an ordinary wait still waits and says so', /Waited 50ms/.test(String(full)))
  }

  section('WebDriver BiDi: a refused session, the tab it opened, the key table')
  {
    // A minimal WebSocket server: enough of RFC 6455 to answer the driver's JSON messages.
    const crypto = await import('node:crypto')
    const received = []
    let refuseSession = false
    const openSockets = new Set()
    const closedSockets = new Set()
    const wsServer = http.createServer()
    wsServer.on('upgrade', (req, socket) => {
      const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      openSockets.add(socket)
      socket.on('close', () => closedSockets.add(socket))
      socket.on('error', () => undefined)
      let buf = Buffer.alloc(0)
      const reply = (obj) => {
        const payload = Buffer.from(JSON.stringify(obj))
        const head = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255])
        socket.write(Buffer.concat([head, payload]))
      }
      socket.on('data', (d) => {
        buf = Buffer.concat([buf, d])
        for (;;) {
          if (buf.length < 2) return
          const op = buf[0] & 15
          let len = buf[1] & 127
          let off = 2
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4 }
          if (buf.length < off + 4 + len) return
          const mask = buf.subarray(off, off + 4)
          const body = Buffer.from(buf.subarray(off + 4, off + 4 + len).map((b, i) => b ^ mask[i % 4]))
          buf = buf.subarray(off + 4 + len)
          if (op === 8) { socket.end(); return }
          if (op !== 1) continue
          const m = JSON.parse(body.toString('utf8'))
          received.push(m)
          if (m.method === 'session.new' && refuseSession) reply({ type: 'error', id: m.id, error: 'session not created', message: 'refused' })
          else if (m.method === 'browsingContext.create') reply({ type: 'success', id: m.id, result: { context: 'tab-1' } })
          else reply({ type: 'success', id: m.id, result: {} })
        }
      })
    })
    await new Promise((r) => wsServer.listen(0, '127.0.0.1', r))
    const port = wsServer.address().port

    refuseSession = true
    const e = await rejects(BidiSession.connect(port, 3000))
    await sleep(300)
    check('a session the browser refuses is rejected', /refused/.test(e ?? ''), e)
    check('and the socket it opened is closed', openSockets.size === 1 && closedSockets.size === 1, `${openSockets.size} open ${closedSockets.size} closed`)
    refuseSession = false

    const session = await BidiSession.connect(port, 3000)
    const tab = await session.newTab()
    const driver = new BidiDriver('Firefox', session, tab)
    received.length = 0
    await driver.dispose()
    const closed = received.find((m) => m.method === 'browsingContext.close')
    check('browser_close closes the tab the attach opened', closed?.params?.context === 'tab-1', JSON.stringify(received.map((m) => m.method)))
    check('and then ends the session', received.at(-1)?.method === 'session.end')

    const s2 = await BidiSession.connect(port, 3000)
    received.length = 0
    const names = ['Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'Control', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageDown', 'PageUp', 'Home', 'End']
    await s2.press('tab-1', names)
    const pressed = received.find((m) => m.method === 'input.performActions').params.actions[0].actions.filter((a) => a.type === 'keyDown').map((a) => a.value.codePointAt(0).toString(16))
    const expected = ['e007', 'e004', 'e003', 'e017', 'e00c', 'e009', 'e013', 'e015', 'e012', 'e014', 'e00f', 'e00e', 'e011', 'e010']
    check('the key table still holds WebDriver\'s code points', JSON.stringify(pressed) === JSON.stringify(expected), JSON.stringify(pressed))
    await s2.close()
    for (const s of openSockets) s.destroy()
    wsServer.close()
  }

  // ------------------------------------------------------------ compaction
  section('summariseTranscript: a part that cannot be summarised is said so')
  {
    const items = Array.from({ length: 4 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `message ${i} ` + 'word '.repeat(4000) }))
    const realComplete = llama.complete
    let call = 0
    const mergeInputs = []
    const failChunk = 2
    llama.complete = async ({ messages }) => {
      const user = messages[1].content
      if (/^Part 1:/.test(user)) {
        mergeInputs.push(user)
        return 'MERGED'
      }
      call++
      return call === failChunk ? '' : `summary ${call}`
    }
    try {
      const out = await summariseTranscript(items, { kind: 'agent', helper: null })
      check('the result is a real summary, not the failure note', out === 'MERGED', out)
      check('the merge was given a placeholder where the part failed',
        mergeInputs.length === 1 && new RegExp(`Part 2:\\n\\[Part ${failChunk} of \\d+ of the earlier conversation could not be summarised`).test(mergeInputs[0]), mergeInputs[0]?.slice(0, 300))
      llama.complete = async () => ''
      check('when every part fails it is still the failure note', (await summariseTranscript(items, { kind: 'agent', helper: null })) === COMPACTION_FAILED)
    } finally {
      llama.complete = realComplete
    }
  }

  // ------------------------------------------------------------ sub-agent checkpoints
  section('A sub-agent\'s edits are checkpointed under the conversation it works for')
  {
    const agent = new data.Agent({
      cwd: WORK,
      planMode: false,
      maxToolCallsPerTurn: 10,
      commandTimeoutMs: 5000,
      hardBlocksDisabled: false,
      compaction: 'auto-compact',
      hfToken: null,
      requestPermission: async () => 'allow-once'
    })
    const file = path.join(WORK, 'delegated.txt')
    fs.writeFileSync(file, 'before')
    // What runSubAgent does for its child before running it.
    agent.checkpointSessionId = 'parent-chat'
    const r = await agent.executeCall({ id: 'c1', name: 'write_file', args: { path: file, content: 'after' } }, 'sub-1a2b3c4d')
    check('the delegated write ran', r.result.ok && fs.readFileSync(file, 'utf8') === 'after', JSON.stringify(r.result))
    const list = await data.listCheckpoints('parent-chat')
    check('and is in the parent conversation\'s checkpoints', list.length === 1, JSON.stringify(list))
    check('none is filed under the throwaway id', (await data.listCheckpoints('sub-1a2b3c4d')).length === 0 && !fs.existsSync(path.join(APPDATA, 'checkpoints', 'sub-1a2b3c4d')))
    await data.rewindTo('parent-chat', list[0].id)
    check('rewinding the conversation undoes it', fs.readFileSync(file, 'utf8') === 'before')

    // A main-conversation write still uses its own id.
    const plain = new data.Agent({ ...agent.opts })
    const file2 = path.join(WORK, 'direct.txt')
    fs.writeFileSync(file2, 'one')
    await plain.executeCall({ id: 'c2', name: 'write_file', args: { path: file2, content: 'two' } }, 'chat-direct')
    check('an ordinary turn is checkpointed under its own conversation', (await data.listCheckpoints('chat-direct')).length === 1)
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
