/**
 * Execution tools: shell, background processes, and the bundled interpreters.
 *
 * Background processes are the reason this is not just `exec`: a build or a test run should
 * not block the agent loop, and its output needs to be readable in pieces afterwards.
 */

import { spawn, ChildProcess } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import crypto from 'node:crypto'
import type { Tool, ToolContext } from './base'
import { schema, str, int, bool, asBool, clampInt, MAX_TIMER_MS } from './base'
import { runtimeBinary } from '../../runtime/binaries'
import { redactSecrets } from '../credential-refs'
import { psLiteral } from './psquote'
import { PS_UTF8_OUTPUT } from './ps-utf8'
import { sleep } from '../../util/sleep'

interface BackgroundJob {
  id: string
  command: string
  /** Passwords substituted into the command; struck from everything this job shows later. */
  secrets: string[]
  child: ChildProcess
  output: string[]
  exitCode: number | null
  startedAt: number
  /** set when the process closes; drives reaping */
  exitedAt: number | null
}

const jobs = new Map<string, BackgroundJob>()

/**
 * Finished jobs are kept around so the agent can still read their output, but not forever —
 * each one pins a ChildProcess and up to 4000 chunks of buffered output, and a long session
 * that builds in a loop would otherwise grow this map without bound. Running jobs are never
 * reaped; only completed ones age out.
 */
const FINISHED_TTL_MS = 30 * 60 * 1000
const MAX_FINISHED = 50

function reapJobs(): void {
  const finished = [...jobs.values()]
    .filter((j) => j.exitedAt !== null)
    .sort((a, b) => (a.exitedAt as number) - (b.exitedAt as number))

  const cutoff = Date.now() - FINISHED_TTL_MS
  const excess = Math.max(0, finished.length - MAX_FINISHED)

  finished.forEach((job, i) => {
    if (i < excess || (job.exitedAt as number) < cutoff) jobs.delete(job.id)
  })
}

/** Where the agent's own throwaway scripts go, so they do not pile up in the user's folders. */
export const AGENT_SCRATCH_DIR = path.join(os.tmpdir(), 'LLMManager-agent')

/** The scratch folder, created on first use and cleared of anything more than a week old. */
let scratchReady = false
export function agentScratchDir(): string {
  if (!scratchReady) {
    scratchReady = true
    try {
      fs.mkdirSync(AGENT_SCRATCH_DIR, { recursive: true })
      const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000
      for (const name of fs.readdirSync(AGENT_SCRATCH_DIR)) {
        const file = path.join(AGENT_SCRATCH_DIR, name)
        const stat = fs.statSync(file)
        if (stat.isFile() && stat.mtimeMs < cutoff) fs.rmSync(file, { force: true })
      }
    } catch {
      /* a scratch folder that cannot be swept is still usable */
    }
  }
  return AGENT_SCRATCH_DIR
}

/**
 * Run before every command: output as UTF-8, and no progress bars.
 *
 * Windows PowerShell writes to a pipe in the console's legacy code page, so anything outside ASCII
 * — a file name, a degree sign, a non-English event message — reached the model as replacement
 * characters. On the same line as the start of the command, so the line numbers in an error
 * message are the command's own.
 */
const PS_PRELUDE = `${PS_UTF8_OUTPUT}$ProgressPreference = 'SilentlyContinue'; `

/**
 * Run after every command: fail when its last statement failed.
 *
 * That is what `-Command` reported, and a script file reports success unless it calls `exit`
 * itself. Without this a command that ended in an error would come back as exit code 0.
 */
const PS_EPILOGUE = '\r\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }\r\n'

/**
 * How a command reaches PowerShell: as a script file in the scratch folder.
 *
 * Not as `-Command <text>`, which sends the script through Windows' own command-line quoting. That
 * mangles nested double quotes, and the model's way round it was to write a .ps1 into the user's
 * folders and run that instead. Not as `-EncodedCommand` either: it survives quoting, but
 * PowerShell then writes every error and progress record to the error stream as XML. A file is
 * read exactly as written, at any length, and errors come back as text.
 *
 * `cleanup` removes the file once the command has finished.
 */
function shellFor(command: string): { file: string; args: string[]; cleanup: () => void } {
  const script = path.join(agentScratchDir(), `command-${crypto.randomBytes(6).toString('hex')}.ps1`)
  // With a byte-order mark, which is how Windows PowerShell knows a script file is UTF-8.
  fs.writeFileSync(script, `\uFEFF${PS_PRELUDE}${command}${PS_EPILOGUE}`, 'utf8')
  return {
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
    cleanup: () => fs.rmSync(script, { force: true })
  }
}

/**
 * End a process and everything it started. The shell is only the parent of the program that
 * matters, and a plain kill leaves a grandchild holding the output pipes open.
 */
export function killTree(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid) {
    spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on(
      'error',
      () => child.kill('SIGKILL')
    )
    return
  }
  child.kill('SIGKILL')
}

/** How long output may keep arriving after the shell itself has exited before the run counts as finished. */
const EXIT_GRACE_MS = 1500

/**
 * Every foreground command that is running now. Normally the turn's abort signal ends them, but
 * quitting the app must not depend on a signal anyone remembers to fire: Windows does not reap
 * the children of an exited process, so a build started by run_command would keep running with
 * no window and nothing reading it.
 */
const liveRuns = new Set<ChildProcess>()

function runToCompletion(
  file: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv
): Promise<{ stdout: string; stderr: string; code: number | null; timedOut: boolean }> {
  return new Promise((resolve) => {
    // stdin is not a pipe: a program that reads it (an installer's prompt, `node -` or `cat`) would wait on a
    // pipe nothing ever writes to or closes, until the timeout. run_background keeps its own stdin for write_job.
    const child = spawn(file, args, { cwd, windowsHide: true, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    liveRuns.add(child)
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let graceTimer: NodeJS.Timeout | null = null
    const MAX = 8 * 1024 * 1024

    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      liveRuns.delete(child)
      clearTimeout(timer)
      if (graceTimer) clearTimeout(graceTimer)
      signal.removeEventListener('abort', onAbort)
      // A grandchild that outlived the shell may still hold the pipes; let go of them.
      child.stdout?.destroy()
      child.stderr?.destroy()
      resolve({ stdout, stderr, code, timedOut })
    }

    // The whole tree, not just the shell: a process it started would otherwise keep the pipes open
    // and the run would wait for 'close' long after the timeout or the Stop button.
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, timeoutMs)

    const onAbort = (): void => {
      killTree(child)
    }
    // A listener attached to an already-aborted signal never fires, so a command dispatched
    // just after the user hit stop would otherwise run to completion unsupervised.
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })

    // A decoder that keeps its state between chunks: a multi-byte character split across two
    // reads would otherwise become two replacement characters.
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (d: string) => {
      if (stdout.length < MAX) stdout += d
    })
    child.stderr?.on('data', (d: string) => {
      if (stderr.length < MAX) stderr += d
    })
    child.on('error', (err) => {
      stderr += `\n${err.message}`
      // A process that never started never closes.
      if (child.pid === undefined) finish(null)
    })
    // 'exit' is the shell ending; 'close' is its pipes ending too. Normally they come together,
    // but a process the shell left running keeps the pipes open, so the run does not wait on it.
    child.on('exit', (code) => {
      if (!settled) graceTimer = setTimeout(() => finish(code), EXIT_GRACE_MS)
    })
    child.on('close', (code) => finish(code))
  })
}

/**
 * Run a PowerShell script for another tool and hand back what it printed.
 *
 * Through the same script-file path as run_command, so a tool that drives Windows from PowerShell
 * gets the same guarantees: the script arrives exactly as written and its output is UTF-8.
 * `env` carries the tool's arguments, which keeps them out of the script text and so out of
 * PowerShell's quoting rules altogether.
 */
export async function runPowerShell(
  script: string,
  opts: { timeoutMs: number; signal: AbortSignal; env?: NodeJS.ProcessEnv; cwd?: string }
): Promise<{ stdout: string; stderr: string; code: number | null; timedOut: boolean }> {
  const { file, args, cleanup } = shellFor(script)
  try {
    return await runToCompletion(file, args, opts.cwd ?? os.tmpdir(), opts.timeoutMs, opts.signal, opts.env)
  } finally {
    cleanup()
  }
}

function formatRun(r: { stdout: string; stderr: string; code: number | null; timedOut: boolean }): string {
  const parts: string[] = []
  if (r.stdout.trim()) parts.push(r.stdout.trimEnd())
  if (r.stderr.trim()) parts.push(`[stderr]\n${r.stderr.trimEnd()}`)
  if (r.timedOut) parts.push('[timed out and was killed]')
  parts.push(`[exit code ${r.code ?? 'null'}]`)
  return parts.join('\n')
}

const runCommand: Tool = {
  name: 'run_command',
  description:
    'Run a command or a whole multi-line script in Windows PowerShell 5.1 and wait for it to finish. ' +
    'Pass the script itself: there is no need to wrap it in another powershell call or save it to a ' +
    'file first. PowerShell 7 syntax (&&, ||, ??, the ternary operator) is not available. Use ' +
    'run_background for anything long-running like a dev server, build watch, or test suite you ' +
    'want to keep going, and run_elevated for anything that needs administrator rights.',
  tier: 'execute',
  parameters: schema(
    {
      command: str('The command to run'),
      cwd: str('Working directory (default: session working directory)'),
      timeout_ms: int('Kill the command after this many milliseconds')
    },
    ['command']
  ),
  async run(args, ctx) {
    const cwd = args.cwd ? path.resolve(ctx.cwd, String(args.cwd)) : ctx.cwd
    const { file, args: shellArgs, cleanup } = shellFor(String(args.command))
    const timeout = clampInt(args.timeout_ms, ctx.timeoutMs, 1000, MAX_TIMER_MS)
    try {
      return formatRun(await runToCompletion(file, shellArgs, cwd, timeout, ctx.signal))
    } finally {
      cleanup()
    }
  }
}

const runBackground: Tool = {
  name: 'run_background',
  description:
    'Start a long-running command in the background and return a job id immediately. ' +
    'Read its output with read_job, answer anything it asks with write_job, and stop it with ' +
    'kill_job. Use this for a program that prompts for input.',
  tier: 'execute',
  parameters: schema({ command: str('Command to run'), cwd: str('Working directory') }, ['command']),
  async run(args, ctx) {
    const cwd = args.cwd ? path.resolve(ctx.cwd, String(args.cwd)) : ctx.cwd
    // A folder that is not there would otherwise report 'Started' and fail later as an uncaught exception.
    try {
      if (!fs.statSync(cwd).isDirectory()) throw new Error('not a folder')
    } catch {
      throw new Error(`Working directory ${cwd} does not exist or is not a folder, so nothing was started.`)
    }
    const { file, args: shellArgs, cleanup } = shellFor(String(args.command))
    const id = crypto.randomBytes(4).toString('hex')

    const child = spawn(file, shellArgs, { cwd, windowsHide: true, detached: false })
    const job: BackgroundJob = {
      id,
      // As the model wrote it, with a saved-login reference rather than the password it became.
      command: String(ctx.displayArgs?.command ?? args.command),
      secrets: ctx.secrets ?? [],
      child,
      output: [],
      exitCode: null,
      startedAt: Date.now(),
      exitedAt: null
    }
    // Decoded with state kept between chunks, so a character split across two reads survives.
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    const push = (d: string): void => {
      job.output.push(d)
      // Keep memory bounded on a chatty process.
      if (job.output.length > 4000) job.output.splice(0, job.output.length - 4000)
    }
    child.stdout?.on('data', push)
    child.stderr?.on('data', push)
    // A process that could not start never closes, and write_job into one that has gone is not an error to crash on.
    child.stdin?.on('error', () => undefined)
    child.on('error', (err) => {
      push(`[could not start: ${err.message}]`)
      if (child.pid === undefined) {
        cleanup()
        job.exitCode = -1
        job.exitedAt = Date.now()
      }
    })
    child.on('close', (code) => {
      cleanup()
      job.exitCode = code
      job.exitedAt = Date.now()
    })

    reapJobs()
    jobs.set(id, job)
    return `Started background job ${id}: ${job.command}`
  }
}

const readJob: Tool = {
  name: 'read_job',
  description: 'Read accumulated output from a background job started with run_background.',
  tier: 'read',
  parameters: schema({ job_id: str('Job id'), clear: bool('Clear the buffer after reading') }, ['job_id']),
  async run(args) {
    const job = jobs.get(String(args.job_id))
    if (!job) throw new Error(`No background job ${args.job_id}`)
    // The loop strikes a password only from the call that substituted it; this call did not.
    const text = redactSecrets(job.output.join(''), job.secrets)
    if (asBool(args.clear)) job.output = []
    const status = job.exitCode === null ? 'running' : `exited (${job.exitCode})`
    return `[job ${job.id} ${status}, ${((Date.now() - job.startedAt) / 1000).toFixed(1)}s]\n${text || '(no output yet)'}`
  }
}

/**
 * Type into a running job.
 *
 * A job could be started, read and killed, but nothing could answer it — so an installer asking
 * "continue? [y/n]", a sign-in prompt or any interactive program sat waiting until it was killed.
 */
const writeJob: Tool = {
  name: 'write_job',
  description:
    'Send text to the input of a background job started with run_background, as if typed at its ' +
    'prompt. Enter is pressed afterwards unless enter is false. Read the reply with read_job.',
  tier: 'execute',
  parameters: schema(
    {
      job_id: str('Job id'),
      text: str('What to type'),
      enter: bool('Press Enter after the text (default true)'),
      close_input: bool('Close the input afterwards, for a program that reads until end of input')
    },
    ['job_id', 'text']
  ),
  async run(args, ctx) {
    const job = jobs.get(String(args.job_id))
    if (!job) throw new Error(`No background job ${args.job_id}`)
    // A password typed into the job is as much its secret as one in its command line.
    for (const secret of ctx.secrets ?? []) if (!job.secrets.includes(secret)) job.secrets.push(secret)
    if (job.exitCode !== null) return `Job ${job.id} has already exited (${job.exitCode}); there is nothing to type into.`
    const stdin = job.child.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) return `Job ${job.id} is not accepting input.`
    const enter = args.enter === undefined || asBool(args.enter)
    const text = String(args.text ?? '') + (enter ? '\r\n' : '')
    await new Promise<void>((resolve, reject) => stdin.write(text, (err) => (err ? reject(err) : resolve())))
    if (asBool(args.close_input)) stdin.end()
    // Long enough for a prompt to answer, so the usual next step — reading the reply — is already here.
    await sleep(400)
    const tail = redactSecrets(job.output.join(''), job.secrets).slice(-1500)
    return `Sent to job ${job.id}.${tail ? `\nOutput so far ends with:\n${tail}` : ''}`
  }
}

const killJob: Tool = {
  name: 'kill_job',
  description: 'Terminate a background job and any programs it started.',
  tier: 'execute',
  parameters: schema({ job_id: str('Job id') }, ['job_id']),
  async run(args) {
    const job = jobs.get(String(args.job_id))
    if (!job) throw new Error(`No background job ${args.job_id}`)
    killTree(job.child)
    return `Killed job ${job.id}`
  }
}

const listJobs: Tool = {
  name: 'list_jobs',
  description: 'List background jobs and their status.',
  tier: 'read',
  parameters: schema({}),
  async run() {
    if (!jobs.size) return 'No background jobs.'
    return [...jobs.values()]
      .map(
        (j) =>
          `${j.id}  ${j.exitCode === null ? 'running' : `exit ${j.exitCode}`}  ${((Date.now() - j.startedAt) / 1000).toFixed(0)}s  ${redactSecrets(j.command, j.secrets)}`
      )
      .join('\n')
  }
}

/**
 * Python comes from the bundled embeddable distribution so it exists on every install,
 * falling back to whatever is on PATH during development.
 */
async function runInterpreter(
  kind: 'python' | 'node',
  code: string,
  ctx: ToolContext
): Promise<string> {
  const tmp = path.join(os.tmpdir(), `llmm-${crypto.randomBytes(6).toString('hex')}.${kind === 'python' ? 'py' : 'mjs'}`)
  fs.writeFileSync(tmp, code, 'utf8')
  try {
    const bin = kind === 'python' ? runtimeBinary('python') : runtimeBinary('node')
    /*
     * `node` resolves to Electron's own binary, which is only Node when told to be.
     *
     * Without ELECTRON_RUN_AS_NODE, `electron script.mjs` treats the script as an application
     * entry point: the code does run and its output does arrive, but the process then sits
     * waiting for an app lifecycle that never begins and never exits. `runToCompletion` waits
     * for `close`, so every run_node call blocked for the full command timeout — two minutes by
     * default — and came back as "[timed out and was killed]". The agent read that as failure
     * and retried or gave up, on a script that had worked.
     */
    /*
     * Python writes to a pipe in the console's legacy code page, so any character outside it (an
     * arrow, an accented letter in a path) raised UnicodeEncodeError mid-print. UTF-8 mode fixes the
     * pipes and the default file encoding both.
     */
    const env: NodeJS.ProcessEnv =
      kind === 'node' ? { ELECTRON_RUN_AS_NODE: '1' } : { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }
    const r = await runToCompletion(bin, [tmp], ctx.cwd, ctx.timeoutMs, ctx.signal, env)
    return formatRun(r)
  } finally {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* best effort */
    }
  }
}

const runPython: Tool = {
  name: 'run_python',
  description: 'Execute a Python script and return its output. Uses the interpreter bundled with the app.',
  tier: 'execute',
  parameters: schema({ code: str('Python source to execute') }, ['code']),
  async run(args, ctx) {
    return runInterpreter('python', String(args.code), ctx)
  }
}

const runNode: Tool = {
  name: 'run_node',
  description: 'Execute a JavaScript (ES module) script with Node and return its output.',
  tier: 'execute',
  parameters: schema({ code: str('JavaScript source to execute') }, ['code']),
  async run(args, ctx) {
    return runInterpreter('node', String(args.code), ctx)
  }
}

/**
 * The longest script run_elevated will take. It travels on the elevated process's command line,
 * base64 of UTF-16 (2.67 bytes per character), and Windows allows 32,767 characters of command line.
 */
export const ELEVATED_MAX_CHARS = 9000

/**
 * What the elevated PowerShell is told to run, and how the launcher starts it.
 *
 * The script goes on the command line as -EncodedCommand, so the text the UAC prompt covers is the
 * text that runs. It used to be written to a .ps1 in the user's temp folder and run with -File: the
 * consent prompt can sit open for as long as the user likes, and in that time any other process of
 * theirs could have replaced the file with something else to be run as administrator. Only the log,
 * which the elevated side writes and this side reads, still lives in the scratch folder.
 *
 * A process started with RunAs does not inherit this one's working directory: it begins in
 * C:\Windows\System32. The script therefore starts by moving to `cwd`, the folder run_command
 * would have used, so a relative path means the same thing in both. Without it
 * `Remove-Item .\build -Recurse` or `Get-ChildItem *.log | Remove-Item` acted on System32, as
 * administrator. If the folder is gone the script stops there and the error is in the log.
 *
 * Set-Location moves PowerShell's own location, which cmdlets use. .NET calls resolve a relative
 * path against the process's current directory instead, so that is set to the same folder too
 * (`[IO.File]::ReadAllText('x.txt')` would otherwise look in System32). Neither covers a mapped
 * drive letter: the elevated token does not see drives mapped without elevation, so `cwd` should
 * be passed through elevatedWorkingFolder first.
 */
export function buildElevatedLauncher(command: string, outputPath: string, cwd: string): { launcher: string; encoded: string } {
  // Every character PowerShell reads as a single quote is doubled, not only the ASCII one.
  const quote = psLiteral
  const body =
    `$ProgressPreference = 'SilentlyContinue'\r\n& {\r\nSet-Location -LiteralPath ${quote(cwd)} -ErrorAction Stop\r\n[Environment]::CurrentDirectory = (Get-Location).ProviderPath\r\n${command}\r\n} *>&1 | ` +
    `Out-File -FilePath ${quote(outputPath)} -Encoding utf8 -Width 4096\r\n`
  const encoded = Buffer.from(body, 'utf16le').toString('base64')
  const launcher =
    `try { $p = Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList ` +
    `'-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}'; ` +
    `Write-Output "[elevated exit code $($p.ExitCode)]" } catch { Write-Output "[not run] $($_.Exception.Message)"; exit 1 }`
  return { launcher, encoded }
}

/**
 * The folder to give an elevated script as its working folder.
 *
 * A drive letter mapped to a network share (or made with `subst`) belongs to the logon session of
 * the ordinary token, and the elevated one does not see it unless EnableLinkedConnections is set,
 * so `Set-Location Z:\proj` there failed before the command ran, whatever the command was. The
 * folder is resolved to what the letter stands for, which is a UNC path for a share. A folder that
 * cannot be resolved, or one on a local drive, is returned as it was.
 */
export function elevatedWorkingFolder(cwd: string, realpath: (p: string) => string = (p) => fs.realpathSync.native(p)): string {
  try {
    const real = realpath(cwd)
    const share = /^\\\\\?\\UNC\\(.+)$/i.exec(real)
    if (share) return `\\\\${share[1]}`
    const local = /^\\\\\?\\([a-z]:\\.*)$/i.exec(real)
    // Another letter than the one it was given: a subst drive, which the elevated token does not see either.
    if (local && local[1][0].toLowerCase() !== cwd[0]?.toLowerCase()) return local[1]
  } catch {
    // Not there, or not readable: the script's own Set-Location reports it.
  }
  return cwd
}

/**
 * Run a script as administrator and hand back what it printed.
 *
 * An elevated process cannot share this one's pipes, so its output is written to a file and read
 * back. Done by hand that is four steps — write a script, start it with RunAs, wait, read the log
 * — and the model got one of them wrong often enough to be worth doing here. Windows shows its
 * own consent prompt; declining it comes back as a refusal the model can read.
 */
const runElevated: Tool = {
  name: 'run_elevated',
  description:
    'Run a Windows PowerShell 5.1 command or script as administrator and wait for it to finish. ' +
    'Windows asks the user to approve with its own prompt. It starts in the same working directory as run_command. Returns everything the script printed. ' +
    `Use only when a command fails for lack of administrator rights. Keep it short (under ${ELEVATED_MAX_CHARS.toLocaleString()} characters).`,
  tier: 'execute',
  parameters: schema(
    {
      command: str('The command or script to run as administrator'),
      timeout_ms: int('Give up waiting after this many milliseconds')
    },
    ['command']
  ),
  async run(args, ctx) {
    const command = String(args.command)
    if (command.length > ELEVATED_MAX_CHARS) {
      throw new Error(
        `The script is ${command.length.toLocaleString()} characters; run_elevated takes at most ${ELEVATED_MAX_CHARS.toLocaleString()}. ` +
          'Run only the part that needs administrator rights, and do the rest with run_command.'
      )
    }
    const dir = agentScratchDir()
    const id = crypto.randomBytes(6).toString('hex')
    const output = path.join(dir, `elevated-${id}.log`)
    const { launcher } = buildElevatedLauncher(command, output, elevatedWorkingFolder(ctx.cwd))
    const { file, args: shellArgs, cleanup } = shellFor(launcher)
    const timeout = clampInt(args.timeout_ms, ctx.timeoutMs, 1000, MAX_TIMER_MS)
    try {
      const run = await runToCompletion(file, shellArgs, ctx.cwd, timeout, ctx.signal)
      let printed = ''
      try {
        printed = fs.readFileSync(output, 'utf8').replace(/^\uFEFF/, '').trimEnd()
      } catch {
        /* nothing was written: the prompt was declined, or the script printed nothing */
      }
      return [
        printed,
        run.stdout.trim(),
        run.timedOut
          ? '[stopped waiting for the elevated script. If the user approved the Windows prompt, it may still be running as administrator, and what it prints from here on is not collected.]'
          : ''
      ]
        .filter(Boolean)
        .join('\n')
    } finally {
      cleanup()
      fs.rmSync(output, { force: true })
    }
  }
}

export const execTools: Tool[] = [
  runCommand,
  runElevated,
  runBackground,
  readJob,
  writeJob,
  killJob,
  listJobs,
  runPython,
  runNode
]

/** Kill every background job and every running foreground command — called on app quit so nothing is orphaned. */
export function killAllJobs(): void {
  for (const child of liveRuns) {
    try {
      killTree(child)
    } catch {
      /* best effort */
    }
  }
  liveRuns.clear()
  for (const job of jobs.values()) {
    try {
      if (job.exitCode === null) killTree(job.child)
      else job.child.kill('SIGKILL')
    } catch {
      /* best effort */
    }
  }
  jobs.clear()
}
