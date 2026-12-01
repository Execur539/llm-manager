/**
 * Tool registry primitives.
 *
 * Every tool declares a JSON Schema (compiled to GBNF so calls are structurally valid) and
 * a tier that drives the permission gate. Results are truncated before they enter the model's
 * context, with the full output written to disk and re-readable on demand — the single
 * biggest lever on how long an agent session survives.
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import type { Backend, ToolDefinition, ToolResult, ToolTier } from '@shared/types'
import type { ContentPart } from '../../runtime/llama'
import { TOOL_OUTPUT_DIR } from '../../storage/paths'
import { log } from '../../log'

export interface ToolContext {
  cwd: string
  sessionId: string
  /** honoured by long-running tools */
  signal: AbortSignal
  timeoutMs: number
  /** Which llama.cpp build is in use; the embedding server needs it to start. */
  backend: Backend
  /** Whether the loaded model can actually be shown an image. */
  vision: boolean
  settings: {
    hfToken: string | null
  }
  /**
   * Passwords the loop substituted into this call's arguments. A tool that keeps what it was
   * given beyond the call (a background job's command and output) strikes these from anything it
   * hands back later, because the loop's own redaction covers only the call that substituted them.
   */
  secrets?: string[]
  /**
   * Set while the turn may only read: plan mode, a planning sample, a remote session whose tools are
   * off. A read-tier tool that still changes something durable (the saved notes) checks it.
   */
  readOnly?: boolean
  /** The call's arguments as the model wrote them, saved-login references still in place. */
  displayArgs?: Record<string, unknown>
}

/**
 * What a tool hands back.
 *
 * Text for almost everything. A tool that produces something the model must *look* at rather
 * than read — a screenshot, an image on disk, the clipboard — returns media parts alongside a
 * text summary, and the loop feeds those to the model as image content.
 *
 * This is why `screenshot` used to be a dead end: it saved a PNG and returned a path, and there
 * was no way for anything in the tool set to turn that path into something the model could see.
 * Its own description told the model to "use read_image", a tool that did not exist.
 */
export type ToolOutput = string | { text: string; media: ContentPart[] }

export interface Tool extends ToolDefinition {
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput>
}

/** Split a tool's return value into the text that goes in the transcript and the parts that do not. */
export function splitOutput(out: ToolOutput): { text: string; media: ContentPart[] } {
  return typeof out === 'string' ? { text: out, media: [] } : { text: out.text, media: out.media }
}

/** Head/tail truncation budget for tool output entering context. */
const MAX_CHARS = 24000
const HEAD_CHARS = 16000
const TAIL_CHARS = 6000

export interface Truncated {
  content: string
  truncated: boolean
  fullOutputPath?: string
}

/**
 * Truncate a large result, keeping the head and tail (the two parts that carry meaning)
 * and writing the complete text to disk so the agent can page back into it.
 */
export function truncateForContext(raw: string, label: string): Truncated {
  if (raw.length <= MAX_CHARS) return { content: raw, truncated: false }

  // The overflow file is best-effort: a full disk or a permission error must not fail the tool
  // call. But we only advertise the path once the bytes are actually on disk — promising a file
  // that was never written sends the agent off to read_file a path that does not exist, and it
  // burns a turn discovering that for itself.
  const id = crypto.randomBytes(6).toString('hex')
  const file = path.join(TOOL_OUTPUT_DIR, `${label.replace(/[^a-z0-9]/gi, '_')}-${id}.txt`)
  let saved = false
  try {
    fs.mkdirSync(TOOL_OUTPUT_DIR, { recursive: true })
    fs.writeFileSync(file, raw, 'utf8')
    saved = true
  } catch (err) {
    log('warn', 'tools', `could not persist full output for ${label}`, err)
  }

  const head = raw.slice(0, HEAD_CHARS)
  const tail = raw.slice(-TAIL_CHARS)
  const omitted = raw.length - HEAD_CHARS - TAIL_CHARS

  const note = saved
    ? `full output saved to ${file}. Use read_file with offset/limit on that path to page through it.`
    : 'the full output could not be saved to disk, so the omitted middle is unavailable.'

  return {
    truncated: true,
    fullOutputPath: saved ? file : undefined,
    content:
      `${head}\n\n` +
      `... [${omitted.toLocaleString()} characters omitted; ${note}] ...\n\n` +
      tail
  }
}

export class ToolRegistry {
  private tools = new Map<string, Tool>()

  register(tool: Tool): void {
    this.tools.set(tool.name, tool)
  }

  registerAll(tools: Tool[]): void {
    for (const t of tools) this.register(t)
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name)
  }

  list(): Tool[] {
    return [...this.tools.values()]
  }

  /** Definitions in the shape the model sees (no implementation). */
  definitions(): ToolDefinition[] {
    return this.list().map(({ name, description, tier, parameters, sensitive }) => ({
      name,
      description,
      tier,
      parameters,
      sensitive
    }))
  }

  byTier(tier: ToolTier): Tool[] {
    return this.list().filter((t) => t.tier === tier)
  }
}

/** Small helper so tool definitions stay readable. */
export function schema(
  properties: Record<string, unknown>,
  required: string[] = []
): Record<string, unknown> {
  return { type: 'object', properties, required }
}

export const str = (description: string) => ({ type: 'string', description })
export const int = (description: string) => ({ type: 'integer', description })
export const bool = (description: string) => ({ type: 'boolean', description })

/**
 * Read a file the edit tools are about to rewrite, refusing one that is not valid UTF-8.
 *
 * `readFile(file, 'utf8')` turns every byte it cannot decode into U+FFFD, and the edit then writes
 * that back: a Windows-1252 file with an accented letter, or a UTF-16 file, came out of a one-word
 * edit with its other characters destroyed. A byte-order mark is kept as the character it decodes
 * to, so it is written back where it was.
 */
export async function readTextStrict(file: string): Promise<string> {
  const bytes = await fsp.readFile(file)
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new Error(
      `${file} is not valid UTF-8 (it may be UTF-16 or an older Windows code page), so it was not changed. ` +
        'Edit it with a command that knows its encoding.'
    )
  }
}

/**
 * Make the text of an edit follow the line endings of the file it edits.
 *
 * read_file shows the model LF-only lines whatever the file holds, so a multi-line `old_string`
 * copied from it never occurs in a CRLF file (the Windows default): the edit failed with "not
 * found", while single-line edits to the same file worked. When the file is CRLF, a bare-LF
 * `old_string` that is not found as written is matched with CRLF line breaks instead, and
 * `new_string` is written with them, so the file is not left with mixed endings. A file that
 * really does hold the LF text, or one that is mostly LF, is left alone.
 */
export function matchLineEndings(content: string, oldStr: string, newStr: string): { oldStr: string; newStr: string } {
  const crlf = (content.match(/\r\n/g) ?? []).length
  if (!crlf) return { oldStr, newStr }
  const lf = (content.match(/(?<!\r)\n/g) ?? []).length
  const toCrlf = (t: string): string => t.replace(/\r?\n/g, '\r\n')
  const bareLf = /(?<!\r)\n/.test(oldStr)
  if (bareLf && !content.includes(oldStr)) return { oldStr: toCrlf(oldStr), newStr: toCrlf(newStr) }
  if (!bareLf) return { oldStr, newStr: crlf > lf && newStr.includes('\n') ? toCrlf(newStr) : newStr }
  // old_string matched as written and holds a bare LF. Its inner line breaks are real LFs, so new_string
  // keeps its own. A leading LF is the exception: it can be the second half of a CRLF in the file (the
  // common "\n}" that inserts a line before a closing brace), whose CR stays in front of the match, so
  // new_string takes CRLF breaks after that first one and the CR is not doubled.
  if (oldStr.startsWith('\n') && newStr.includes('\n')) {
    const at = content.indexOf(oldStr)
    if (at > 0 && content[at - 1] === '\r') {
      const converted = toCrlf(newStr)
      newStr = converted.startsWith('\r\n') ? converted.slice(1) : converted
    }
  }
  return { oldStr, newStr }
}

/**
 * A flag the model passed, read strictly. Small models send "false" as a string, and a bare
 * truthiness test turned that into true, which for `recursive` or `replace_all` is the
 * dangerous direction. Only true, "true", 1 and "1" count.
 */
export function asBool(v: unknown): boolean {
  return v === true || v === 1 || (typeof v === 'string' && /^(true|1)$/i.test(v.trim()))
}

/**
 * A whole-number argument the model passed, kept inside sane bounds.
 *
 * `Number(args.timeout_ms)` went straight to setTimeout, where NaN, 0, a negative value or anything
 * from 2^31 up is read as one millisecond: the command was killed before it started. A value that
 * is missing, not a number, or below one means nothing, so it falls back; any other is cut to
 * [min, max].
 */
export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null || value === '') return fallback
  const n = Math.trunc(Number(value))
  if (!Number.isFinite(n) || n < 1) return fallback
  return Math.min(max, Math.max(min, n))
}

/** The largest delay setTimeout accepts; anything above it fires at once. */
export const MAX_TIMER_MS = 2_147_483_647

export function makeResult(
  callId: string,
  raw: string,
  label: string,
  startedAt: number,
  ok = true,
  error?: string
): ToolResult {
  const t = truncateForContext(raw, label)
  return {
    callId,
    ok,
    content: t.content,
    fullOutputPath: t.fullOutputPath,
    truncated: t.truncated,
    error,
    durationMs: Date.now() - startedAt
  }
}
