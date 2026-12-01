/**
 * Checks for the agent's safety nets, against the real modules (bundled with esbuild, no Electron):
 *
 *   - PowerShell quoting: typographic quotes cannot close a single-quoted literal
 *   - the hard-block list: spellings of "delete a drive root", and what is scanned
 *   - the secrets guard: path spellings, path lists, search folders
 *   - "allow exactly this call": keyed on the whole call, not on its description
 *   - turn checkpoints: what a rewind restores, removes, leaves alone, and survives
 *
 * Run with `node scripts/agent-safety-check.mjs`. It spawns one short PowerShell process to check
 * the quoting end to end, and writes only inside a throwaway temp folder.
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-agent-safety-'))
const APPDATA = path.join(WORK, 'appdata')
fs.mkdirSync(APPDATA, { recursive: true })
// checkpoints.ts resolves its folder from this when it loads.
process.env.LLMM_APPDATA_DIR = APPDATA

await build({
  entryPoints: {
    psquote: path.join(ROOT, 'src/main/agent/tools/psquote.ts'),
    permissions: path.join(ROOT, 'src/main/agent/permissions.ts'),
    checkpoints: path.join(ROOT, 'src/main/agent/checkpoints.ts')
  },
  outdir: path.join(WORK, 'built'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  logLevel: 'error',
  alias: { '@shared': path.join(ROOT, 'src/shared'), electron: path.join(ROOT, 'scripts/electron-stub.mjs') }
})

const { psLiteral } = await import(`file:///${path.join(WORK, 'built/psquote.js').replace(/\\/g, '/')}`)
const { checkHardBlock, describeCall, isSecretPath, secretTouched, withoutSecrets, exactKey, PermissionEngine } = await import(
  `file:///${path.join(WORK, 'built/permissions.js').replace(/\\/g, '/')}`
)
const { checkpointFiles, rewindTo, listCheckpoints } = await import(`file:///${path.join(WORK, 'built/checkpoints.js').replace(/\\/g, '/')}`)

let pass = 0
let fail = 0
function check(name, cond, extra = '') {
  if (cond) {
    pass++
    console.log(`  PASS  ${name}`)
  } else {
    fail++
    console.log(`  FAIL  ${name} ${extra}`)
  }
}
const section = (s) => console.log(`\n${s}`)

try {
  // ------------------------------------------------------------ PowerShell quoting
  section('PowerShell quoting')
  {
    const QUOTES = ['\'', '\u2018', '\u2019', '\u201A', '\u201B']
    for (const q of QUOTES) {
      const lit = psLiteral(`a${q}; Write-Output PWNED; ${q}b`)
      // Inside the literal, every quote character must sit in a doubled pair.
      const inner = lit.slice(1, -1).replace(/(['\u2018\u2019\u201A\u201B])\1/g, '')
      check(`no bare quote survives for U+${q.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`,
        !/['\u2018\u2019\u201A\u201B]/.test(inner), lit)
    }
    if (process.platform === 'win32') {
      const payload = 'x\u2019; Write-Output PWNED; \u2018y'
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding = [Text.Encoding]::UTF8; Write-Output ${psLiteral(payload)}`], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 20000
      }).replace(/\r?\n$/, '')
      check('PowerShell reads the whole payload back as one string, and runs nothing', out === payload, JSON.stringify(out))
    }
  }

  // ------------------------------------------------------------ hard blocks
  section('Hard blocks')
  {
    const blocked = [
      'Remove-Item -Recurse -Force C:\\',
      'Remove-Item C:\\ -Recurse',
      'Remove-Item -Path "C:\\" -Recurse -Force',
      'Remove-Item -Force -Recurse C:\\*',
      'ri -r -fo D:/',
      'Get-ChildItem | Out-Null; Remove-Item -Recurse /',
      'rd /s /q C:\\',
      'rd /q /s C:\\',
      'rmdir /s /q "C:\\"',
      'rmdir /q /s C:',
      'del /f /s /q C:\\*',
      'rm -rf /',
      'rm -rf /*',
      'rm -r -f /',
      'rm -rf --no-preserve-root /',
      'rm -rf "/"',
      'format C:',
      'if ($true) { Remove-Item C:\\ -Recurse }'
    ]
    for (const c of blocked) check(`blocks: ${c}`, checkHardBlock(c).blocked)
    const allowed = [
      'Remove-Item -Recurse .\\dist',
      'Remove-Item -Recurse -Force C:\\Users\\me\\AppData\\Local\\Temp\\build',
      'Remove-Item C:\\ -WhatIf',
      'Get-ChildItem C:\\ -Recurse | Select-Object -First 5',
      'rd /s /q build',
      'rmdir /s /q C:\\temp\\x',
      'rm -rf ./node_modules',
      'rm -rf /tmp/build',
      'del *.log',
      'dir C:\\ /s'
    ]
    for (const c of allowed) check(`allows: ${c}`, !checkHardBlock(c).blocked)

    // What is scanned: code and keys, not paths.
    const asked = []
    const engine = new PermissionEngine({
      hardBlocksDisabled: () => false,
      ask: async (r) => {
        asked.push(r.tool)
        return 'allow-once'
      }
    })
    const cwd = WORK
    for (const [tool, tier, args] of [
      ['run_python', 'execute', { code: 'shutdown /s /t 0' }],
      ['run_node', 'execute', { code: 'Restart-Computer' }],
      ['browser_evaluate', 'execute', { script: 'format C:' }],
      ['write_job', 'execute', { job_id: '1', text: 'shutdown /r /t 0' }],
      ['press_key', 'execute', { keys: 'diskpart' }]
    ]) {
      const r = await engine.authorise(tool, tier, args, cwd)
      check(`${tool}: a blocked command in ${Object.keys(args).join('/')} is refused`, !r.allowed && /hard-block/.test(r.reason ?? ''), JSON.stringify(r))
    }
    const readOk = await engine.authorise('read_file', 'read', { path: 'shutdown' }, cwd)
    check('a path that is called shutdown is not the command', readOk.allowed)
    const moveOk = await engine.authorise('move_file', 'write', { from: 'a.txt', to: 'format C:' }, cwd)
    check('nor is a destination called "format C:"', moveOk.allowed)
  }

  // ------------------------------------------------------------ secrets guard
  section('Secrets guard')
  {
    const secrets = path.join(APPDATA, 'secrets.json')
    fs.writeFileSync(secrets, '{}')
    check('the plain path is the secrets file', isSecretPath(secrets, APPDATA))
    check('a different case is the same file', isSecretPath(secrets.toUpperCase(), APPDATA))
    check('another file in the folder is not', !isSecretPath(path.join(APPDATA, 'settings.json'), APPDATA))
    if (process.platform === 'win32') {
      check('the extended-length prefix is the same file', isSecretPath(`\\\\?\\${secrets}`, APPDATA))
      check('a data stream is the same file', isSecretPath(`${secrets}::$DATA`, APPDATA))
      check('a named stream is the same file', isSecretPath(`${secrets}:hidden`, APPDATA))
      check('trailing dots and spaces are the same file', isSecretPath(`${secrets}. .`, APPDATA))
      check('a dot segment is the same file', isSecretPath(path.join(APPDATA, 'sub', '..', 'secrets.json'), APPDATA))
      // A junction to the folder: the file reached through it is the same file.
      const link = path.join(WORK, 'via-junction')
      fs.symlinkSync(APPDATA, link, 'junction')
      check('a junction to the folder reaches the same file', isSecretPath(path.join(link, 'secrets.json'), APPDATA))
    }
    check('the file before it exists is still recognised', isSecretPath(path.join(WORK, 'nowhere', '..', 'appdata', 'secrets.json'), APPDATA))

    const touch = (tool, args) => secretTouched(tool, args, WORK, APPDATA)
    check('read_many_files: a paths list is checked', touch('read_many_files', { paths: ['a.txt', secrets] }) === secrets)
    check('create_archive: a paths list is checked', !!touch('create_archive', { paths: [secrets], dest: 'x.zip' }))
    check('sqlite_query: the database argument is checked', !!touch('sqlite_query', { database: secrets, sql: 'select 1' }))
    check('an ordinary call is left alone', touch('read_many_files', { paths: ['a.txt', 'b.txt'] }) === undefined)
    check('grep over the folder holding the secrets is refused', !!touch('grep', { pattern: 'x', path: APPDATA }))
    check('grep over a folder inside it is refused', !!touch('grep', { pattern: 'x', path: path.join(APPDATA, 'sub') }))
    check('grep over the secrets file itself is refused', !!touch('grep', { pattern: 'x', path: secrets }))
    // A parent folder is an ordinary place to search (a new session starts in the home folder), so it
    // is allowed; the grep tool keeps the secrets file out of what it returns.
    check('grep over a parent of that folder is allowed', touch('grep', { pattern: 'x', path: WORK }) === undefined)
    check('grep with no folder searches the working directory, which holds it, and is allowed', secretTouched('grep', { pattern: 'x' }, WORK, APPDATA) === undefined)
    check('grep over a sibling folder with a similar name is allowed', touch('grep', { pattern: 'x', path: APPDATA + '-other' }) === undefined)
    const lines = [`${secrets}:1:token`, `${path.join(WORK, 'a.txt')}:3:fine`, `${secrets.toUpperCase()}:9:token again`, 'a line with no file part']
    const kept = withoutSecrets(lines.join('\n'), APPDATA).split('\n')
    check('search output drops the secrets file, in any case, and keeps the rest', kept.length === 2 && kept[0].includes('a.txt') && kept[1] === lines[3], kept.join(' | '))
    // The backup and the temp file written by an atomic save hold the same secrets.
    const bak = path.join(APPDATA, 'secrets.json.bak')
    const tmp = path.join(APPDATA, 'secrets.json.tmp')
    check('the .bak copy is a secrets file', isSecretPath(bak, APPDATA))
    check('the .tmp copy is a secrets file', isSecretPath(tmp, APPDATA))
    check('read_file of secrets.json.bak is refused', touch('read_file', { path: bak }) === bak)
    check('sqlite_query on secrets.json.tmp is refused', !!touch('sqlite_query', { database: tmp, sql: 'select 1' }))
    const bakKept = withoutSecrets(`${bak}:1:x\n${path.join(WORK, 'a.txt')}:3:fine`, APPDATA).split('\n')
    check('search output drops a line from secrets.json.bak', bakKept.length === 1 && bakKept[0].includes('a.txt'), bakKept.join(' | '))
    check('grep over a folder that does not hold it is allowed', touch('grep', { pattern: 'x', path: path.join(WORK, 'other') }) === undefined)
    check('glob over the folder only lists names and is allowed', touch('glob', { pattern: '*', path: APPDATA }) === undefined)
  }

  // ------------------------------------------------------------ describeCall
  section('What the prompt shows')
  {
    const real = path.join(WORK, 'real')
    fs.mkdirSync(real, { recursive: true })
    if (process.platform === 'win32') {
      const link = path.join(WORK, 'link')
      fs.symlinkSync(real, link, 'junction')
      const shown = describeCall('write_file', { path: 'link/new.txt', content: 'x' }, WORK)
      check('a new file under a junction shows where it will really go', shown.includes(path.join(fs.realpathSync.native(real), 'new.txt')), shown)
      const multi = describeCall('multi_edit', { path: 'link/new.txt', edits: [{ old_string: 'a', new_string: 'b' }] }, WORK)
      check('multi_edit shows its real path, whole', multi.includes(path.join(fs.realpathSync.native(real), 'new.txt')), multi)
      const arch = describeCall('create_archive', { paths: ['link/a', 'link/b'], dest: 'link/out.zip' }, WORK)
      check('create_archive resolves every path in its list and its destination',
        arch.split(path.join(fs.realpathSync.native(real), '')).length - 1 === 3, arch)
    }
    const longDir = path.join(WORK, 'x'.repeat(120))
    // The prompt shows the resolved path. Expected against the resolved work folder: on a CI runner the
    // temp folder is an 8.3 short name (RUNNER~1) that resolving spells out in full.
    const longShown = path.join(fs.realpathSync.native(WORK), 'x'.repeat(120), 'a.db')
    const longPrompt = describeCall('sqlite_execute', { database: path.join(longDir, 'a.db'), sql: 'select 1' }, WORK)
    check('a long path is not cut short', longPrompt.includes(longShown), longPrompt)
  }

  // ------------------------------------------------------------ allow exactly this
  section('Allow exactly this call')
  {
    const asked = []
    const engine = new PermissionEngine({
      hardBlocksDisabled: () => false,
      ask: async (r) => {
        asked.push(r.tool)
        return 'allow-exact'
      }
    })
    const a = { path: 'f.txt', content: 'AAAA' }
    await engine.authorise('write_file', 'write', a, WORK)
    await engine.authorise('write_file', 'write', { ...a }, WORK)
    check('the same call is not asked about twice', asked.length === 1, String(asked.length))
    await engine.authorise('write_file', 'write', { path: 'f.txt', content: 'BBBB' }, WORK)
    check('other content of the same size is asked about', asked.length === 2, String(asked.length))
    await engine.authorise('edit_file', 'write', { path: 'f.txt', old_string: 'a', new_string: 'b' }, WORK)
    await engine.authorise('edit_file', 'write', { path: 'f.txt', old_string: 'a', new_string: 'rm' }, WORK)
    check('a different edit to the same file is asked about', asked.length === 4, String(asked.length))
    const long = 'x'.repeat(100)
    await engine.authorise('some_tool', 'write', { note: `${long}1` }, WORK)
    await engine.authorise('some_tool', 'write', { note: `${long}2` }, WORK)
    check('arguments that differ past what the prompt shows are different calls', asked.length === 6, String(asked.length))
    check('the key does not depend on argument order', exactKey('t', { a: 1, b: { c: 2, d: 3 } }) === exactKey('t', { b: { d: 3, c: 2 }, a: 1 }))

    // Rules from before the change were keyed on the prompt's text.
    const old = new PermissionEngine({ hardBlocksDisabled: () => false, ask: async () => 'deny' })
    old.load([
      { tool: 'write_file', exact: `Write 4 bytes to ${path.resolve(WORK, 'f.txt')}`, scope: WORK },
      { tool: 'run_command', scope: WORK },
      { tool: 'write_file', exact: exactKey('write_file', a), scope: WORK }
    ])
    check('old display-keyed rules are dropped, the rest kept', old.export().length === 2 && old.export().every((r) => !r.exact || r.exact.startsWith('args:')))
    check('a blanket rule still allows', (await old.authorise('run_command', 'execute', { command: 'echo hi' }, WORK)).allowed)
  }

  // ------------------------------------------------------------ checkpoints
  section('Checkpoints')
  {
    const SID = 'sess1'
    const dir = path.join(WORK, 'project')
    fs.mkdirSync(dir, { recursive: true })
    const keep = path.join(dir, 'keep.txt')
    const created = path.join(dir, 'created.txt')
    fs.writeFileSync(keep, 'original')

    const id1 = await checkpointFiles(SID, [keep, created])
    fs.writeFileSync(keep, 'changed')
    fs.writeFileSync(created, 'new')
    let r = await rewindTo(SID, id1)
    check('a changed file is put back', fs.readFileSync(keep, 'utf8') === 'original')
    check('a file the agent created is removed', !fs.existsSync(created))
    check('the result counts them', r.restored === 1 && r.removed === 1 && r.skipped.length === 0 && r.failed.length === 0, JSON.stringify(r))
    check('the rewound checkpoint is gone', (await listCheckpoints(SID)).length === 0)

    // A file that could not be copied is not a file that did not exist.
    const realCopy = fsp.copyFile
    const locked = path.join(dir, 'locked.txt')
    fs.writeFileSync(locked, 'precious')
    fsp.copyFile = async (src, dest, ...rest) => {
      if (path.resolve(src) === locked) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      return realCopy(src, dest, ...rest)
    }
    let id2
    try {
      id2 = await checkpointFiles(SID, [locked])
    } finally {
      fsp.copyFile = realCopy
    }
    const listed = await listCheckpoints(SID)
    check('the file is listed as one a rewind cannot restore', listed[0].unrestorable.length === 1 && listed[0].unrestorable[0] === locked, JSON.stringify(listed))
    fs.writeFileSync(locked, 'edited')
    r = await rewindTo(SID, id2)
    check('a rewind leaves it alone instead of deleting it', fs.existsSync(locked) && fs.readFileSync(locked, 'utf8') === 'edited', JSON.stringify(r))
    check('and says so', r.skipped.includes(locked) && r.removed === 0, JSON.stringify(r))

    // A folder is snapshotted whole, so deleting it can be undone.
    const folder = path.join(dir, 'folder')
    fs.mkdirSync(path.join(folder, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'a.txt'), 'A')
    fs.writeFileSync(path.join(folder, 'sub', 'b.txt'), 'B')
    const id3 = await checkpointFiles(SID, [folder])
    fs.rmSync(folder, { recursive: true, force: true })
    r = await rewindTo(SID, id3)
    check('a deleted folder comes back with what was in it',
      fs.readFileSync(path.join(folder, 'a.txt'), 'utf8') === 'A' && fs.readFileSync(path.join(folder, 'sub', 'b.txt'), 'utf8') === 'B', JSON.stringify(r))

    // A folder that did not exist is removed once it is empty again, and only then.
    const made = path.join(dir, 'made')
    const id4 = await checkpointFiles(SID, [made])
    fs.mkdirSync(made)
    fs.writeFileSync(path.join(made, 'x.txt'), 'x')
    r = await rewindTo(SID, id4)
    check('a created folder that has files in it is left and reported', fs.existsSync(made) && r.skipped.includes(made), JSON.stringify(r))

    // One entry failing does not stop the rest.
    const f1 = path.join(dir, 'one.txt')
    const f2 = path.join(dir, 'two.txt')
    fs.writeFileSync(f1, '1')
    fs.writeFileSync(f2, '2')
    const id5 = await checkpointFiles(SID, [f1, f2])
    fs.writeFileSync(f1, 'x')
    fs.writeFileSync(f2, 'y')
    fsp.copyFile = async (src, dest, ...rest) => {
      if (path.resolve(dest) === f1) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
      return realCopy(src, dest, ...rest)
    }
    try {
      r = await rewindTo(SID, id5)
    } finally {
      fsp.copyFile = realCopy
    }
    check('the entry that cannot be restored is reported', r.failed.length === 1 && r.failed[0].path === f1, JSON.stringify(r))
    check('the others are still restored', fs.readFileSync(f2, 'utf8') === '2' && r.restored === 1, JSON.stringify(r))
    check('the checkpoint is still taken off the list', (await listCheckpoints(SID)).length === 0)

    // The manifest.
    const manifest = path.join(APPDATA, 'checkpoints', `${SID}.json`)
    const g = path.join(dir, 'g.txt')
    fs.writeFileSync(g, 'g')
    await checkpointFiles(SID, [g])
    check('no temporary manifest is left behind',
      !fs.readdirSync(path.join(APPDATA, 'checkpoints')).some((n) => n.endsWith('.tmp')))
    const good = fs.readFileSync(manifest, 'utf8')
    fs.writeFileSync(manifest, good.slice(0, Math.floor(good.length / 2)))
    check('a damaged manifest reads as empty', (await listCheckpoints(SID)).length === 0)
    check('and is kept under another name, not overwritten',
      fs.readdirSync(path.join(APPDATA, 'checkpoints')).some((n) => n.startsWith(`${SID}.json.corrupt-`)))

    // A manifest that cannot be read is not an empty one.
    await checkpointFiles(SID, [g])
    const before = fs.readFileSync(manifest, 'utf8')
    const realRead = fsp.readFile
    fsp.readFile = async (p, ...rest) => {
      if (path.resolve(String(p)) === manifest) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      return realRead(p, ...rest)
    }
    let threw = false
    try {
      await checkpointFiles(SID, [g])
    } catch {
      threw = true
    } finally {
      fsp.readFile = realRead
    }
    check('a manifest that is locked stops the checkpoint instead of replacing the history', threw && fs.readFileSync(manifest, 'utf8') === before)
  }
} finally {
  fs.rmSync(WORK, { recursive: true, force: true })
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
