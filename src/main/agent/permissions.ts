/**
 * Permission engine.
 *
 * Tiered auto-approve (decided in Round 12):
 *   read    -> runs freely
 *   write   -> prompts
 *   execute -> prompts
 *
 * Above all of it sits a hard-block list for operations that are not recoverable. It is
 * overridable, but only through a deliberately buried setting that requires typing a
 * confirmation phrase — the point is that no *model* can talk its way past it, and no single
 * mis-click can either.
 *
 * Scope is machine-wide by decision, so this gate and the checkpoint system are the only
 * containment that exists. Paths and commands are resolved before display so an approval
 * prompt shows the real target rather than a misleading relative path or symlink.
 */

import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import type { PermissionDecision, PermissionRequest, ToolTier } from '@shared/types'

export interface PermissionRule {
  tool: string
  /**
   * When set, the rule only matches a call whose whole arguments are the ones that were approved:
   * `args:` and a hash of them (see exactKey). Rules saved before that keyed on the text shown in
   * the prompt, which for a write is only a byte count, and are dropped on load.
   */
  exact?: string
  /** folder the rule applies to; rules are remembered per working directory */
  scope: string
}

interface HardBlock {
  re?: RegExp
  /** for the blocks one expression cannot say */
  test?: (text: string) => boolean
  reason: string
}

/**
 * A drive root or the filesystem root as one argument: `C:`, `C:\`, `C:/`, `C:\*`, `\`, `/`, `/*`,
 * with or without quotes around it. It has to stand alone, so `C:\Users` and `./dist` are not it.
 */
const ROOT_TARGET = /(?:^|[\s"'=(])(?:[a-z]:(?:[\\/]+(?:\*(?:\.\*)?)?)?|[\\/]+\*?)["']?(?=[\s;|&)}]|$)/i

/**
 * Recursive deletion of a drive or filesystem root, in any of the spellings a shell takes.
 *
 * Judged one statement at a time, since the flag and the target can come in either order and
 * with other arguments between them: `Remove-Item -Recurse -Force C:\`, `Remove-Item C:\ -Recurse`,
 * `rd /s /q C:\`, `rmdir /q /s "C:\"`, `del /s /q C:\*`, `rm -r -Force /`.
 */
function deletesARoot(command: string): boolean {
  for (const statement of command.split(/[;\n|]|&&?/)) {
    if (!/\b(?:Remove-Item|ri|rm|del|erase|rmdir|rd)\b/i.test(statement)) continue
    // PowerShell takes -Recurse, or any unambiguous start of it; cmd takes /s.
    const recursive = /(?<![\w-])-r[a-z]*(?![\w-])/i.test(statement) || /(?<![\w\\/])\/s(?!\w)/i.test(statement)
    if (recursive && ROOT_TARGET.test(statement)) return true
  }
  return false
}

/**
 * Operations that are refused in every permission mode unless hard blocks are disabled.
 *
 * Deliberately narrow: this is protection against a confused 7B model calling the wrong
 * tool, not an attempt to stop a determined user. Everything here is either unrecoverable
 * or disables the machine's own defences.
 *
 * Shell commands are matched reliably. Code handed to an interpreter (Python, Node, a page
 * script) is matched on the same text, which only catches the plain spelling of a command and is
 * best effort: code can always build a command string the patterns never see.
 */
const HARD_BLOCK_PATTERNS: HardBlock[] = [
  { re: /\bformat\s+[a-z]:/i, reason: 'Formats a drive' },
  { re: /\bdiskpart\b/i, reason: 'Low-level disk partitioning' },
  { re: /\b(mkfs|fdisk)\b/i, reason: 'Filesystem/partition destruction' },
  { re: /\brm\s+(-[a-z-]*[rf][a-z-]*\s+)+["']?\/\*?["']?(\s|$)/i, reason: 'Recursive delete of the filesystem root' },
  { test: deletesARoot, reason: 'Recursive delete of a drive root' },
  { re: /\bSet-MpPreference\b[^\n]*\bDisableRealtimeMonitoring\s+\$?true/i, reason: 'Disables Windows Defender' },
  // The PowerShell-native ways to wipe a disk, which is where run_command steers a model.
  { re: /\b(Format-Volume|Clear-Disk|Remove-Partition|Initialize-Disk|Reset-PhysicalDisk)\b/i, reason: 'Formats or wipes a disk' },
  { re: /\bbcdedit\b/i, reason: 'Modifies the boot configuration' },
  { re: /\bbootrec\b/i, reason: 'Modifies the bootloader' },
  { re: /\b(vssadmin\s+delete\s+shadows)\b/i, reason: 'Deletes shadow copies, destroying restore points' },
  { re: /\bcipher\s+\/w/i, reason: 'Wipes free space irrecoverably' },
  /*
   * Only where a command can begin: the start of the script, or after a separator, an opening
   * brace or bracket, or the call operator. Matching the bare word refused a read-only event-log
   * query for printing the heading "UNEXPECTED SHUTDOWN".
   */
  {
    re: /(?:^|[;&|({\n]|&&|\|\|)\s*(?:&\s*)?["']?(?:[a-z]:\\[^\s"']*\\)?(?:shutdown(?:\.exe)?["']?(?=\s|$)|Restart-Computer\b|Stop-Computer\b)/im,
    reason: 'Shuts down or restarts the machine'
  }
]

/** Files the agent may never read or write, regardless of tier — app secrets live here. */
const SECRET_FILES = ['secrets.json', 'secrets.json.bak', 'secrets.json.tmp']

/**
 * The same file under every spelling Windows accepts for it.
 *
 * Comparing resolved strings was defeated by the `\\?\` prefix, an `::$DATA` or other stream
 * suffix, trailing dots and spaces, 8.3 short names and junctions, all of which name the file the
 * plain path names. The prefix, stream and trailing characters are stripped first; the rest is
 * settled by asking the filesystem for the real path, falling back to the real path of the
 * nearest existing parent when the file itself is not there.
 */
function canonicalPath(p: string): string {
  const s = path.resolve(p.replace(/^\\\\[?.]\\UNC\\/i, '\\\\').replace(/^\\\\[?.]\\/, ''))
  // A colon after the drive letter starts a stream name (`secrets.json::$DATA`, `secrets.json:x`),
  // and Win32 ignores trailing dots and spaces on a name.
  const base = path.basename(s).replace(/:.*$/, '').replace(/[. ]+$/, '')
  return realOrNearest(path.join(path.dirname(s), base)).toLowerCase()
}

/** The real path of `abs`, or of its nearest existing ancestor with the missing part put back. */
function realOrNearest(abs: string): string {
  const missing: string[] = []
  let current = abs
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...missing.reverse())
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return abs
      missing.push(path.basename(current))
      current = parent
    }
  }
}

export function isSecretPath(p: string, appDataDir: string): boolean {
  const target = canonicalPath(p)
  return SECRET_FILES.some((f) => target === canonicalPath(path.join(appDataDir, f)))
}

/**
 * Lines of search output (`file:line:text`) with the ones from the app's secrets file removed.
 *
 * A search that starts above the app's data folder is allowed, so what it returns is filtered
 * instead. The file part of a line is everything before the first `:<digits>:`, which a Windows
 * drive-letter path never contains.
 */
export function withoutSecrets(output: string, appDataDir: string): string {
  const cache = new Map<string, boolean>()
  return output
    .split(/\r?\n/)
    .filter((line) => {
      const m = /^(.*?):\d+:/.exec(line)
      if (!m) return true
      let secret = cache.get(m[1])
      if (secret === undefined) {
        secret = isSecretPath(m[1], appDataDir)
        cache.set(m[1], secret)
      }
      return !secret
    })
    .join('\n')
}

/** Arguments that name a file or folder a call reads or changes. */
const PATH_KEYS = ['path', 'to', 'from', 'file', 'dest', 'database', 'cwd', 'dir']

/** Every filesystem path a call names, resolved against the working directory. */
export function guardedPaths(args: Record<string, unknown>, cwd: string): string[] {
  const out: string[] = []
  const add = (v: unknown): void => {
    if (typeof v === 'string' && v.trim()) out.push(path.isAbsolute(v) ? path.normalize(v) : path.resolve(cwd, v))
  }
  for (const k of PATH_KEYS) add(args[k])
  if (Array.isArray(args.paths)) for (const v of args.paths) add(v)
  return out
}

/**
 * The first path in a call that is the app's secrets file, or a search folder that contains it.
 *
 * Covers the arguments of file-handling tools (including the lists taken by read_many_files,
 * create_archive and git_commit) and the folder grep walks. It cannot see inside a shell command
 * or interpreter code: those are the user's to approve, which is what their tier is for.
 */
export function secretTouched(tool: string, args: Record<string, unknown>, cwd: string, appDataDir: string): string | undefined {
  const paths = guardedPaths(args, cwd)
  const direct = paths.find((p) => isSecretPath(p, appDataDir))
  if (direct) return direct
  if (tool === 'grep') {
    // grep walks everything under its root. A root that is the app's data folder, or inside it, is
    // refused. A root that merely contains the folder (the home folder, a drive, the default
    // working directory) is the normal case and stays allowed: the grep tool itself drops the
    // secrets file from what it returns (`withoutSecrets`). A root that is the secrets file is
    // already refused above, as it is inside the data folder.
    const root = typeof args.path === 'string' && args.path.trim() ? path.resolve(cwd, args.path) : path.resolve(cwd)
    const rootCanon = canonicalPath(root)
    const appCanon = canonicalPath(appDataDir)
    if (rootCanon === appCanon || rootCanon.startsWith(appCanon.endsWith(path.sep) ? appCanon : appCanon + path.sep)) return root
  }
  return undefined
}

export function checkHardBlock(commandOrPath: string): { blocked: boolean; reason?: string } {
  for (const { re, test, reason } of HARD_BLOCK_PATTERNS) {
    if (re ? re.test(commandOrPath) : test?.(commandOrPath)) return { blocked: true, reason }
  }
  return { blocked: false }
}

/**
 * The text of a call that is checked against the hard-block list: what could be run as a command.
 *
 * Shell commands, interpreter code, page scripts, keys and text sent to a running job. Paths are
 * left out on purpose: a file called `shutdown` is not the command.
 */
export function hardBlockProbe(tool: string, args: Record<string, unknown>): string {
  const fields = ['command', 'code', 'script', 'keys']
  // Typed text only reaches a shell when it is typed into one.
  if (tool === 'write_job' || tool === 'type_text') fields.push('text')
  return fields.map((k) => (typeof args[k] === 'string' ? (args[k] as string) : '')).join('\n')
}

/**
 * Render a fully-resolved, human-readable description of what a call will actually do.
 * This is what the approval prompt shows — the model's own phrasing never appears here,
 * so prompt-injected intent has nowhere to hide.
 */
export function describeCall(tool: string, args: Record<string, unknown>, cwd: string): string {
  const resolvePath = (v: unknown): string => {
    if (typeof v !== 'string') return String(v)
    // Resolve links so the prompt shows the true destination, including for a file that does
    // not exist yet: the nearest existing folder above it is what a junction would redirect.
    return realOrNearest(path.resolve(cwd, v))
  }

  switch (tool) {
    case 'write_file':
      return `Write ${byteLabel(args.content)} to ${resolvePath(args.path)}`
    case 'edit_file':
      return `Edit ${resolvePath(args.path)}`
    case 'delete_file':
      return `Delete ${resolvePath(args.path)}`
    case 'move_file':
      return `Move ${resolvePath(args.from)} -> ${resolvePath(args.to)}`
    case 'copy_file':
      return `Copy ${resolvePath(args.from)} -> ${resolvePath(args.to)}`
    case 'browser_attach':
      return `Connect to your own ${args.browser ? String(args.browser) : 'default'} browser, with your logins${args.restart ? ', closing and reopening it first' : ''}`
    case 'save_credential':
      return `Save a login named "${String(args.name ?? '')}"${args.username ? ` (username ${String(args.username)})` : ''}${args.url ? ` for ${String(args.url)}` : ''}`
    case 'reveal_credential':
      return `Show the saved password for "${String(args.name ?? '')}" in the conversation`
    case 'delete_credential':
      return `Delete the saved login "${String(args.name ?? '')}"`
    case 'run_elevated':
      return `Run as administrator:\n${String(args.command ?? '')}`
    case 'run_command':
    case 'run_background':
      return `Run in ${args.cwd ? resolvePath(args.cwd) : cwd}:\n${String(args.command ?? '')}`
    case 'run_python':
      return `Execute Python (${byteLabel(args.code)}):\n${shown(args.code, CODE_SHOWN)}`
    case 'run_node':
      return `Execute Node (${byteLabel(args.code)}):\n${shown(args.code, CODE_SHOWN)}`
    case 'http_request':
      return `${String(args.method ?? 'GET')} ${String(args.url ?? '')}${args.body === undefined || args.body === null || args.body === '' ? '' : `\nBody:\n${shown(args.body, CODE_SHOWN)}`}`
    case 'browser_navigate':
      return `Open ${String(args.url ?? '')} in the automation browser`
    case 'type_text':
      return `Type into the focused window:\n${shown(args.text, CODE_SHOWN)}`
    case 'click_mouse':
      return `${args.double ? 'Double-click' : 'Click'} at (${args.x}, ${args.y})${String(args.coords ?? '') === 'image' ? ' in the last screenshot' : ''}`
    case 'ui_click':
      return `${String(args.action ?? 'click')} ${args.name ? `"${String(args.name)}"` : `control ${String(args.element ?? '')}`}${args.window ? ` in window "${String(args.window)}"` : ''}`
    case 'ui_set_text':
      return `Put ${byteLabel(args.text)} of text into ${args.name ? `"${String(args.name)}"` : `control ${String(args.element ?? '')}`}${args.window ? ` in window "${String(args.window)}"` : ''}:\n${shown(args.text, CODE_SHOWN)}`
    default: {
      // Whatever names a file or folder is shown where it really points, and whole: a shortened
      // path is a different path.
      const summary = Object.entries(args)
        .map(([k, v]) => {
          if (PATH_KEYS.includes(k) && typeof v === 'string') return `${k}=${resolvePath(v)}`
          if (k === 'paths' && Array.isArray(v) && v.every((p) => typeof p === 'string')) {
            return `${k}=[${(v as string[]).map(resolvePath).join(', ')}]`
          }
          // What a call will run or send is shown whole enough to read; the rest is a summary.
          return `${k}=${truncate(typeof v === 'string' ? v : JSON.stringify(v), PAYLOAD_KEYS.has(k) ? CODE_SHOWN : 80)}`
        })
        .join(', ')
      return `${tool}(${summary})`
    }
  }
}

/**
 * What "this exact call" means: the tool and a hash of every argument, in a fixed order.
 *
 * The prompt's description is made to be read, so it leaves things out: a write shows how many
 * bytes and not which, an edit shows the file and not the edit. Keying an approval on it let one
 * yes cover any later call that happened to read the same.
 */
export function exactKey(tool: string, args: Record<string, unknown>): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v as Record<string, unknown>)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([k, x]) => [k, canonical(x)])
          )
        : v
  return `args:${crypto.createHash('sha256').update(JSON.stringify([tool, canonical(args)])).digest('hex')}`
}

function byteLabel(v: unknown): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? '')
  return `${Buffer.byteLength(s)} bytes`
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}...` : s
}

/** How much of a call's code, SQL, script or text the approval prompt shows before saying how much more there is. */
const CODE_SHOWN = 4000

/** Arguments that are what a call will run or send, as against a name or a setting. */
const PAYLOAD_KEYS = new Set(['sql', 'script', 'text', 'body', 'message', 'code', 'command', 'keys'])

/**
 * Text for the prompt, whole up to `cap` characters and then said to be cut, with how many characters
 * are not shown. A prompt that hid the end of a script asked for approval of code nobody had read.
 */
function shown(v: unknown, cap: number): string {
  const text = typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v)
  return text.length > cap ? `${text.slice(0, cap)}\n[${(text.length - cap).toLocaleString()} more characters not shown]` : text
}

export class PermissionEngine {
  private rules: PermissionRule[] = []
  /**
   * Calls denied during the current turn.
   *
   * A model that has just been refused often asks for exactly the same thing again. Prompting
   * afresh each time turns one refusal into a barrage of identical dialogs, and the user cannot
   * make it stop except by aborting. An identical repeat is refused straight away, and the
   * refusal text tells the model the decision already stands.
   */
  private deniedThisTurn = new Set<string>()

  /** Called at the start of each turn: a new turn is a new chance to say yes. */
  resetTurn(): void {
    this.deniedThisTurn.clear()
  }

  constructor(
    private opts: {
      hardBlocksDisabled: () => boolean
      /** invoked when a decision is needed; resolves with the user's choice */
      ask: (req: PermissionRequest) => Promise<PermissionDecision>
    }
  ) {}

  /** Restore remembered rules (persisted per working directory). */
  load(rules: PermissionRule[]): void {
    // A rule keyed on the old display text no longer matches anything; it is dropped rather than
    // kept as a rule nobody can see failing to apply.
    this.rules = rules.filter((r) => r.exact === undefined || r.exact.startsWith('args:'))
  }

  export(): PermissionRule[] {
    return this.rules
  }

  /** Take on rules another engine remembered (a sub-agent's), skipping any already held. */
  merge(rules: PermissionRule[]): void {
    for (const r of rules) {
      if (!this.rules.some((x) => x.tool === r.tool && x.exact === r.exact && pathsEqual(x.scope, r.scope))) this.rules.push(r)
    }
  }

  private matches(tool: string, key: string, cwd: string, exactOnly = false): boolean {
    return this.rules.some(
      (r) =>
        r.tool === tool &&
        pathsEqual(r.scope, cwd) &&
        (r.exact === undefined ? !exactOnly : r.exact === key)
    )
  }

  /**
   * Decide whether a call may proceed. Read-tier calls never prompt.
   * Returns a reason string when denied so the model gets an explanation it can react to.
   */
  async authorise(
    tool: string,
    tier: ToolTier,
    args: Record<string, unknown>,
    cwd: string
  ): Promise<{ allowed: boolean; reason?: string }> {
    const resolved = describeCall(tool, args, cwd)
    const key = exactKey(tool, args)

    // Hard blocks apply to every tier and outrank every remembered rule.
    const hard = checkHardBlock(hardBlockProbe(tool, args))
    if (hard.blocked && !this.opts.hardBlocksDisabled()) {
      return {
        allowed: false,
        reason: `Refused by the hard-block list: ${hard.reason}. This cannot be approved without disabling hard blocks in Settings.`
      }
    }

    if (tier === 'read') return { allowed: true }

    /*
     * A call that uses a saved login is only waved through by approval of that exact call.
     *
     * "Always allow run_command here" was given for commands, not for commands carrying a
     * password. Without this a blanket rule would let any command take any saved login with
     * nothing on screen.
     */
    const usesLogin = /\{\{\s*credential\s*:/i.test(JSON.stringify(args))
    // A command the hard-block list refuses (only reachable here with blocks switched off) is decided every
    // time, whatever rule exists: its prompt offers no Remember, so no rule was ever meant to cover it.
    if (!hard.blocked && this.matches(tool, key, cwd, usesLogin)) return { allowed: true }

    const signature = key
    if (this.deniedThisTurn.has(signature)) {
      return {
        allowed: false,
        reason:
          'You already requested this exact action in this turn and the user denied it. That ' +
          'decision stands — do not ask again. Take a different approach or explain why you cannot.'
      }
    }

    const decision = await this.opts.ask({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      tool,
      tier,
      args,
      resolved,
      hardBlocked: hard.blocked,
      blockReason: hard.reason
    })

    switch (decision) {
      case 'allow-once':
        return { allowed: true }
      case 'allow-tool':
        if (hard.blocked) return { allowed: true }
        this.rules.push({ tool, scope: cwd })
        return { allowed: true }
      case 'allow-exact':
        if (hard.blocked) return { allowed: true }
        this.rules.push({ tool, exact: key, scope: cwd })
        return { allowed: true }
      case 'deny':
      default:
        this.deniedThisTurn.add(signature)
        return {
          allowed: false,
          reason: 'The user denied this action. Do not retry it — choose another approach.'
        }
    }
  }
}

function pathsEqual(a: string, b: string): boolean {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
}
