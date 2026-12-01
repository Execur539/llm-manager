/**
 * Quick compact: shrinking a conversation with code alone, no model.
 *
 * The other compaction asks the model for a summary, which takes its writing time and can fail.
 * This one rewrites how the older part of a conversation is *sent*, by rules, in an instant. The
 * transcript on disk is never touched: what is stored is only which stretches are shortened and
 * how hard, and everything left out stays reachable through the recall tools (see recall.ts),
 * arguments and pictures included, which is what makes shortening this much safe.
 *
 * How hard is the user's choice, from five strengths whose resulting sizes are shown first:
 *
 *   1  thinking dropped, command output tidied (colour codes, progress redraws, repeated lines)
 *   2  + the earlier result of a call that was made again later is dropped
 *   3  + every tool result becomes one line saying what it was, long arguments of earlier calls
 *      are left out; attachments and images go
 *   4  + each turn becomes the user's message, an account of what followed, and the final answer
 *   5  + answers become outlines, and a message of the user's over USER_TEXT_MAX is cut to its ends
 *
 * What a strength never touches: what the user said (a message over USER_TEXT_MAX at strength 5
 * keeps its start and end, and says how to read the rest), including their answers to the agent's
 * questions. What the account of a turn keeps is named, within limits, and says where the rest is:
 * the files changed (listPaths, 60 then the folders of the others), every failure (the first
 * FAILURES_MAX with why, the others by name), and the remarks the model made on the way (up to
 * REMARKS_MAX_CHARS, then how many more). The way back to what is left out is the recall tools,
 * which a model that cannot call tools does not have. At strengths 4 and 5 the newer half of what is compacted is done one strength gentler.
 *
 * Nothing written into a view may be something the model can copy into its own next turn: a call
 * that is shortened loses the argument altogether and says so on its result, never in the
 * argument's place (a model asked to write one more file in the same style wrote the placeholder
 * as the file's content, every time).
 *
 * A conversation is compacted in stretches (segments), each with its own strength and each
 * rendered the same way whatever comes after it. Compacting again adds a stretch and leaves the
 * earlier ones exactly as they were, however hard or gently they were done; or, asked to start
 * over, plans the whole older part again (see PlanOptions.fresh). A stretch may end part way
 * through a long turn, so one request that ran two hundred tool calls can be compacted.
 *
 * Pure: no Electron, no database, so it is checked from a script.
 */

import type { AgentMessage, ToolCall } from '@shared/types'
import { FRAME, IMAGE_TOKENS, PER_CALL, estimateText } from './token-estimate'

export interface QuickSegment {
  /** The last message of this stretch. */
  upto: string
  /** How hard it was shortened: 1 to 5. */
  level: number
}

export interface QuickSpec {
  v: 2
  segments: QuickSegment[]
}

export const QUICK_LEVELS = 5
/** The strength suggested is the gentlest that brings the whole conversation under this share of the window. */
export const QUICK_TARGET_SHARE = 0.1
/** The most recent messages stay word for word: this share of the window, and never more than the cap. */
export const QUICK_KEEP_SHARE = 0.04
export const QUICK_KEEP_MAX_TOKENS = 32_000

/**
 * `text.slice(start, end)` that never cuts a surrogate pair in two.
 *
 * Strings index by UTF-16 unit, so a cut that lands between the halves of an emoji leaves a lone
 * surrogate, which is not valid text and is rejected or mangled when the result is sent as JSON.
 * The end moves back and the start moves forward, so the piece is never longer than asked for.
 * Negative indexes count from the end, as they do for `slice`.
 */
export function safeSlice(text: string, start = 0, end: number = text.length): string {
  const n = text.length
  let a = start < 0 ? Math.max(0, n + start) : Math.min(start, n)
  let b = end < 0 ? Math.max(0, n + end) : Math.min(end, n)
  const isHigh = (i: number): boolean => text.charCodeAt(i) >= 0xd800 && text.charCodeAt(i) <= 0xdbff
  const isLow = (i: number): boolean => text.charCodeAt(i) >= 0xdc00 && text.charCodeAt(i) <= 0xdfff
  if (a > 0 && a < n && isLow(a) && isHigh(a - 1)) a++
  if (b > 0 && b < n && isLow(b) && isHigh(b - 1)) b--
  return a >= b ? '' : text.slice(a, b)
}

export interface CostOptions {
  /**
   * Whether the thinking is sent back. It is only when the setting says so, so a message is never
   * charged for thinking that is not in the request (and a template may drop it even then, which
   * only counting the rendered request can know).
   */
  preserveReasoning?: boolean
  /** Whether the message's pictures, clips and recordings are sent: not at strength 3 and up, nor to a model that cannot see. */
  media?: boolean
}

/**
 * What a message costs to send, a guess to choose where to cut by and to fall back on.
 *
 * Never the number shown to the user while the loaded model can count the real request (see
 * runtime/request-count); that is exact where this is not.
 */
export function costOf(m: AgentMessage, sentText?: (id: string) => string | undefined, opts: CostOptions = {}): number {
  const body = (m.role === 'user' ? sentText?.(m.id) : undefined) ?? m.content
  const call = m.role === 'tool' ? m.toolCalls?.[0] : undefined
  const calls = call ? PER_CALL + estimateText(call.name) + estimateText(JSON.stringify(call.args ?? {})) : 0
  const sent = opts.media !== false
  const pictures = sent ? ((m.attachments?.filter((a) => a.kind !== 'doc').length ?? 0) + (m.toolImages ?? 0)) * IMAGE_TOKENS : 0
  const thinking = opts.preserveReasoning ? estimateText(m.reasoning) : 0
  return (FRAME[m.role] ?? 6) + estimateText(body) + thinking + estimateText(m.followUp) + calls + pictures
}

// ------------------------------------------------------------------ text

export interface SqueezeOptions {
  /**
   * Whether this is a command's output. Progress redraws, runs of blank lines, repeated lines and
   * endless lines are noise there. In anything else (a file read, a page fetched) the text is
   * content that a later request quotes back (an edit's old_text has to match the file), so it is
   * only stripped of colour codes and given plain line ends.
   */
  command?: boolean
  /** What follows a cut line's length, to say how to read the whole of it. */
  hint?: string
}

/** Whether pieces split on bare carriage returns are a line being redrawn, not rows of text. */
function looksRedrawn(pieces: string[]): boolean {
  if (pieces.length < 2) return false
  const earlier = pieces.slice(0, -1)
  if (earlier.every((p) => /\d{1,3}(\.\d+)?\s*%/.test(p))) return true
  const stem = earlier[0].slice(0, 6)
  return stem.length >= 4 && earlier.every((p) => p.startsWith(stem))
}

/** Tool output tidied without losing anything a reader would miss. */
export function squeeze(text: string, opts: SqueezeOptions = {}): string {
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r\n/g, '\n')
  if (!opts.command) return plain
  const out: string[] = []
  let last: string | null = null
  let repeats = 0
  let blanks = 0
  const flush = (): void => {
    if (repeats > 0) out.push(`  (the line above, ${repeats} more time${repeats === 1 ? '' : 's'})`)
    repeats = 0
  }
  for (const whole of plain.split('\n')) {
    // A progress bar redraws its line with a bare carriage return; what a reader sees is the last draw.
    // Rows that merely end in one (a file from an old Mac, some exports) are rows, and all stay.
    const pieces = whole.includes('\r') ? whole.split('\r').filter((p) => p.length) : []
    const raw = pieces.length && looksRedrawn(pieces) ? pieces[pieces.length - 1] : whole
    const line = raw.length > 400 ? `${safeSlice(raw, 0, 300)} … (${raw.length} characters${opts.hint ?? ''})` : raw
    if (!line.trim()) {
      flush()
      last = null
      if (++blanks <= 1) out.push('')
      continue
    }
    blanks = 0
    if (line === last) {
      repeats++
      continue
    }
    flush()
    out.push(line)
    last = line
  }
  flush()
  return out.join('\n')
}

/** The first `n` sentences of a paragraph. */
function sentences(text: string, n: number): string {
  // A full stop only ends a sentence when white space follows it, so file names and versions stay whole.
  return text.split(/(?<=[.!?])\s+/).slice(0, n).join(' ').trim()
}

/**
 * A markdown answer as its outline: headings, the start of each paragraph, list items, and code
 * blocks whole when short and by their opening lines when long.
 */
export function outline(text: string): string {
  const out: string[] = []
  let fence: { open: string; lines: string[] } | null = null
  let paragraph: string[] = []
  const flush = (): void => {
    if (!paragraph.length) return
    const two = sentences(paragraph.join(' '), 2)
    out.push(two.length > 360 ? `${safeSlice(two, 0, 340)}…` : two)
    paragraph = []
  }
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      if (fence) {
        const body = fence.lines
        out.push(fence.open, ...(body.length <= 12 ? body : [...body.slice(0, 6), `… (${body.length - 6} more lines)`]), '```')
        fence = null
      } else {
        flush()
        fence = { open: line.trim(), lines: [] }
      }
      continue
    }
    if (fence) {
      fence.lines.push(line)
      continue
    }
    const t = line.trim()
    if (!t) {
      flush()
      continue
    }
    if (/^(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\|)/.test(t)) {
      flush()
      // Headings whole; list items, quotes and table rows by their start.
      out.push(/^#/.test(t) ? t : t.length > 170 ? `${safeSlice(t, 0, 160)}…` : t)
      continue
    }
    paragraph.push(t)
  }
  flush()
  if (fence) out.push(fence.open, ...fence.lines.slice(0, 6), '```')
  return out.join('\n')
}

function headTail(text: string, max: number, hint = ''): string {
  if (text.length <= max) return text
  const head = Math.floor(max * 0.65)
  const tail = max - head - 40
  return `${safeSlice(text, 0, head)}\n… (${text.length - head - tail} characters left out${hint}) …\n${safeSlice(text, -tail)}`
}

const oneLine = (text: string, max: number): string => {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${safeSlice(t, 0, max - 1)}…` : t
}

// ------------------------------------------------------------------ tool calls

/** The argument that says what a call was about, cut to `max` characters (a path is wanted whole, a command is not). */
export function callDetail(call: ToolCall | undefined, max = 90): string {
  const a = (call?.args ?? {}) as Record<string, unknown>
  for (const key of ['path', 'name', 'command', 'query', 'url', 'pattern', 'question', 'id']) {
    if (typeof a[key] === 'string' && a[key]) return oneLine(a[key] as string, max)
  }
  return ''
}

/** Tools whose results are the user speaking: never shortened, at any strength. */
const USER_SPEAKS = new Set(['ask_user'])
/** Tools that run commands: their output is noise to tidy, where other tools return content to quote back. */
const COMMANDS = /^(run_|exec)/
/** Tools that change files. */
const CHANGES = /^(write_file|edit_file|delete_file|move_file|copy_file|apply_patch|create_file)$/
const isChange = (name: string): boolean => CHANGES.test(name) || /(^|_)(write|edit|delete|patch)(_|$)/.test(name)

interface Wording {
  /** Whether the model has the recall tools, and so should be told how to get things back. */
  recall: boolean
}

const back = (w: Wording, id: string): string => (w.recall ? ` recall_read("${id}") shows it.` : '')

/** The long text arguments of an earlier call, by name and length: what a shortened call does not carry. */
function longArgs(call: ToolCall): { key: string; length: number }[] {
  return Object.entries((call.args ?? {}) as Record<string, unknown>)
    .filter(([, v]) => typeof v === 'string' && v.length > 200)
    .map(([key, v]) => ({ key, length: (v as string).length }))
}

/**
 * An earlier call without its long arguments.
 *
 * The argument is taken out, not replaced by a description of it: a description sits in the
 * model's own turn, and a model asked for one more call of the same kind copies it, writing the
 * description into the file. What was taken out is said on the result that follows (see stub).
 */
function trimArgs(call: ToolCall): ToolCall {
  const gone = new Set(longArgs(call).map((a) => a.key))
  if (!gone.size) return call
  const args: Record<string, unknown> = {}
  for (const [k, v] of Object.entries((call.args ?? {}) as Record<string, unknown>)) if (!gone.has(k)) args[k] = v
  return { ...call, args }
}

/** The lines of a failure worth keeping: where it starts, what names the error, and where it ends. */
function failureLines(content: string): string[] {
  const lines = squeeze(content)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  if (lines.length <= 2) return lines.map((l) => safeSlice(l, 0, 110))
  const named = /error|fail|exception|not found|cannot|denied|refused/i
  const pick = [lines[0], lines.slice(1, -1).find((l) => named.test(l)), lines[lines.length - 1]].filter((l): l is string => !!l)
  return [...new Set(pick)].map((l) => safeSlice(l, 0, 110))
}

function stub(m: AgentMessage, w: Wording): string {
  const lines = m.content ? m.content.split('\n').length : 0
  const failed = m.toolResult && !m.toolResult.ok
  // A failure keeps the line that says why, which is as often the last or one in the middle as the first.
  const kept = failed ? failureLines(m.content) : [safeSlice((squeeze(m.content).split('\n').find((l) => l.trim()) ?? '').trim(), 0, 100)].filter(Boolean)
  const size = lines > 1 ? `${lines} lines` : `${m.content.length} characters`
  const pictures = m.toolImages ? `, ${m.toolImages} picture${m.toolImages === 1 ? '' : 's'}` : ''
  const said = kept.length ? `, ${failed && kept.length > 1 ? 'with' : 'starting'} ${kept.map((l) => `"${l}"`).join(' … ')}` : ''
  const call = m.toolCalls?.[0]
  const cut = call ? longArgs(call) : []
  const names = cut.map((a) => a.key)
  const arguments_ = cut.length
    ? ` The ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} arguments` : `${names[0]} argument`} of this call (${cut.map((a) => a.length).join(' and ')} characters) ${names.length > 1 ? 'are' : 'is'} not shown again.`
    : ''
  return `[${failed ? 'failed' : 'result'} left out: ${size}${pictures}${said}.${arguments_}${back(w, m.id)}]`
}

/** What marks one call as a repeat of another: the same tool with the same arguments. */
function repeatKey(m: AgentMessage): string | null {
  const call = m.toolCalls?.[0]
  if (!call || USER_SPEAKS.has(call.name)) return null
  return `${call.name}\u0000${JSON.stringify(call.args ?? {})}`
}

// ------------------------------------------------------------------ the view

export interface QuickView {
  messages: AgentMessage[]
  /** Messages whose attachments, images and attached documents are not sent. */
  dropSent: Set<string>
  /**
   * The note that the start is shortened, and the message it opens. It is already in that
   * message's text; a caller that sends a recorded copy of the message instead puts it in front of
   * that too (see withPreface), or the note would be lost exactly where the copy is used.
   */
  preface?: { id: string; text: string }
}

/** What a message is sent as, with the view's opening note in front when it is the message that carries it. */
export function withPreface<T extends { type: string; text?: string }>(view: QuickView, id: string, sent: string | T[] | undefined): string | T[] | undefined {
  if (sent === undefined || view.preface?.id !== id) return sent
  return typeof sent === 'string' ? `${view.preface.text}${BREAK}${sent}` : [{ type: 'text', text: view.preface.text } as T, ...sent]
}

const BREAK = '\n\n'

export interface ViewOptions {
  /** How many leading messages a summary already stands in for; they are not part of the view. */
  skip?: number
  /** Whether the model has the recall tools. Without them the notes do not mention them. */
  recall?: boolean
}

const list = (items: string[], max: number): string =>
  items.length <= max ? items.join('; ') : `${items.slice(0, max).join('; ')} and ${items.length - max} more`

/** Where a changed path lives, for saying where the files not named are. */
const dirOf = (p: string): string => {
  const at = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  return at > 0 ? p.slice(0, at) : '.'
}

/** Every changed path, whole, up to a count that no ordinary turn reaches; past it, where the rest are. */
function listPaths(paths: string[], max: number): string {
  if (paths.length <= max) return paths.join('; ')
  const rest = paths.slice(max)
  const dirs = [...new Set(rest.map(dirOf))]
  return `${paths.slice(0, max).join('; ')} and ${rest.length} more under ${dirs.slice(0, 6).join(', ')}${dirs.length > 6 ? ' and others' : ''}`
}

/** A user's answer or question, kept whole up to `max`; past it, the way to the rest. */
function userWords(text: string, max: number, w: Wording, id: string): string {
  const more = w.recall ? `; recall_read("${id}") shows the rest` : ''
  return text.length <= max ? text.trim() : `${safeSlice(text, 0, max).trim()}… (${text.length - max} more characters${more})`
}

/** What the user said in answer to the agent's questions is kept whole up to this; a question to 600. */
const ANSWER_MAX = 4000
/** A message of the user's, at the hardest strength, is only cut when it is longer than this. */
export const USER_TEXT_MAX = 6000
const REMARKS_MAX_CHARS = 1500
const FAILURES_MAX = 12

/** An account of a turn's steps: what changed, what was looked at, what failed, what the user said, what was remarked. */
function ledger(steps: AgentMessage[], finalId: string | null, turn: number, w: Wording): string {
  const tools = steps.filter((m) => m.role === 'tool' && m.toolCalls?.[0])
  const remarks = steps.filter((m) => m.role === 'assistant' && m.id !== finalId && m.content.trim())
  if (!tools.length && !remarks.length) return ''
  const changed: string[] = []
  const ran: string[] = []
  const looked: string[] = []
  const failed: { name: string; detail: string; why: string }[] = []
  const said: string[] = []
  const byName = new Map<string, number>()
  for (const m of tools) {
    const call = m.toolCalls![0]
    if (USER_SPEAKS.has(call.name)) {
      // The user's own words, kept whole: nothing in a session outranks them.
      const asked = typeof (call.args as Record<string, unknown> | undefined)?.question === 'string' ? ((call.args as Record<string, string>).question) : callDetail(call, 600)
      said.push(`asked "${userWords(asked, 600, w, m.id)}", the user answered "${userWords(m.content, ANSWER_MAX, w, m.id)}"`)
      continue
    }
    byName.set(call.name, (byName.get(call.name) ?? 0) + 1)
    const isChanged = isChange(call.name)
    // A path is wanted whole, however long; a command or a query is a hint of what was done.
    const detail = callDetail(call, isChanged ? 400 : 90)
    const into = isChanged ? changed : COMMANDS.test(call.name) ? ran : looked
    if (detail && !into.includes(detail)) into.push(detail)
    if (m.toolResult && !m.toolResult.ok) {
      failed.push({ name: call.name, detail, why: oneLine(squeeze(m.content).split('\n').find((l) => l.trim()) ?? 'failed', 110) })
    }
  }
  const parts: string[] = []
  const count = [...byName.values()].reduce((a, n) => a + n, 0)
  if (count) {
    parts.push(`${count} tool call${count === 1 ? '' : 's'} (${[...byName.entries()].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(', ')})`)
  }
  if (changed.length) parts.push(`changed: ${listPaths(changed, 60)}`)
  if (ran.length) parts.push(`ran: ${list(ran, 6)}`)
  if (looked.length) parts.push(`looked at: ${list(looked, 8)}`)
  if (failed.length) {
    // Every failure is named; the first few with the line that says why, the rest by what was called.
    const named = failed.map((f) => `${f.name}${f.detail ? ` ${f.detail}` : ''}`)
    const shown = failed.slice(0, FAILURES_MAX).map((f, i) => `${named[i]}: ${f.why}`)
    const more = named.slice(FAILURES_MAX)
    parts.push(`failed: ${shown.join('; ')}${more.length ? `; and ${more.length} more: ${more.slice(0, 40).join('; ')}${more.length > 40 ? ' and others' : ''}` : ''}`)
  }
  for (const s of said) parts.push(s)
  if (remarks.length) {
    const quoted = remarks.map((m) => `"${oneLine(sentences(m.content, 1), 170)}"`)
    let used = 0
    let shown = 0
    for (const q of quoted) {
      if (shown && used + q.length > REMARKS_MAX_CHARS) break
      used += q.length + 2
      shown++
    }
    parts.push(`remarks on the way: ${quoted.slice(0, shown).join('; ')}${shown < quoted.length ? ` and ${quoted.length - shown} more` : ''}`)
  }
  const how = w.recall ? ` Full text: recall_search with from_turn ${turn} and to_turn ${turn}.` : ''
  return `[Turn ${turn}, shortened. ${parts.join('. ')}.${how}]`
}

/** What a user message says of its attachments once they are no longer sent. */
const attachmentsNote = (m: AgentMessage, w: Wording): string =>
  m.attachments?.length ? `[Attachments not shown again.${w.recall ? ` recall_read("${m.id}") has what they said, and its pictures with images set.` : ''}]` : ''

/**
 * A stretch rendered as turns: for each, the user's message with an account of what followed, and the answer.
 *
 * `next` is the message right after the stretch, which says whether its last turn goes on past it.
 * The account of a turn that began before this stretch has no user message of its own to ride on,
 * and must not become one (the user would seem to speak in the middle of the agent's own turn, and
 * a template that wants user and assistant to alternate refuses it): it goes in front of the answer
 * that closes the turn, and a turn this stretch only passes through is shortened one strength
 * gentler, as it is, because there is nowhere for an account of it to go.
 */
function collapse(region: AgentMessage[], level: number, next: AgentMessage | undefined, turnOf: (m: AgentMessage) => number, w: Wording, canPrefix: boolean): AgentMessage[] {
  const out: AgentMessage[] = []
  let i = 0
  while (i < region.length) {
    const user = region[i].role === 'user' ? region[i] : null
    let j = user ? i + 1 : i
    while (j < region.length && region[j].role !== 'user') j++
    const steps = region.slice(user ? i + 1 : i, j)
    const isLast = j === region.length
    // A turn that carries on past this stretch has no final answer yet: everything said is a remark.
    const unfinished = isLast && !!next && next.role !== 'user'
    const answer = [...steps].reverse().find((m) => m.role === 'assistant' && m.content.trim())
    const last = unfinished ? undefined : answer
    // Nothing follows and nothing answers: the user's message is the one still waiting for its answer.
    const waiting = isLast && !next && !answer
    if (!user && (unfinished || waiting)) {
      out.push(...shape(steps, 3, w))
      i = j
      continue
    }
    const base = user ?? steps[0]
    const note = ledger(steps, last?.id ?? null, turnOf(base), w)
    if (user) {
      const hint = w.recall ? `; recall_read("${user.id}") has the whole message` : ''
      const ask = level >= 5 && user.content.length > USER_TEXT_MAX ? headTail(user.content, USER_TEXT_MAX, hint) : user.content
      const plan = user.plan ? `[The plan for this turn]\n${headTail(user.plan, 1500)}` : ''
      // A message may be only pictures; it is still the user speaking, and the turn must open with it.
      const content = [ask, attachmentsNote(user, w), plan, note].filter(Boolean).join('\n\n') || '(no text)'
      out.push({ id: user.id, role: 'user', content, createdAt: base.createdAt })
    } else if (!canPrefix && note) {
      // Nothing comes before this in what is sent, so the account has no turn to follow: it opens one.
      out.push({ id: `${base.id}:steps`, role: 'user', content: note, createdAt: base.createdAt })
    }
    // A turn of this stretch's own has its account in the user's message; one begun earlier puts it before the answer.
    const lead = !user && canPrefix && note ? `${note}\n\n` : ''
    if (last) {
      // A turn of many steps keeps its answer whole at strength 4: the steps are where the room was.
      const text = level >= 5 ? outline(last.content) : steps.length > 1 ? last.content : headTail(last.content, 2400)
      out.push({ id: last.id, role: 'assistant', content: `${lead}${text}`, createdAt: last.createdAt })
    } else if (!unfinished && !waiting) {
      out.push({
        id: user ? `${user.id}:end` : `${base.id}:end`,
        role: 'assistant',
        content: `${lead}(This turn ended without a written answer.)`,
        createdAt: base.createdAt
      })
    }
    i = j
  }
  return out
}

function shape(region: AgentMessage[], level: number, w: Wording): AgentMessage[] {
  // Earlier results of a call that a later identical one made stale, found from the end backwards.
  const stale = new Set<string>()
  if (level >= 2) {
    const seen = new Set<string>()
    for (let i = region.length - 1; i >= 0; i--) {
      const key = region[i].role === 'tool' ? repeatKey(region[i]) : null
      if (!key) continue
      if (seen.has(key)) stale.add(region[i].id)
      seen.add(key)
    }
  }
  return region.map((m): AgentMessage => {
    if (m.role === 'tool') {
      const call = m.toolCalls?.[0]
      if (call && USER_SPEAKS.has(call.name)) return m
      const failed = !!m.toolResult && !m.toolResult.ok
      const why = failed ? failureLines(m.content)[0] : undefined
      const content =
        level >= 3
          ? stub(m, w)
          : stale.has(m.id)
            ? // A failure that a later try replaced is still a failure that happened.
              `[Left out: ${failed ? `failed${why ? ` ("${why}")` : ''}, and ` : ''}the same call was made again later.${back(w, m.id)}]`
            : squeeze(m.content, { command: !!call && COMMANDS.test(call.name), hint: w.recall ? ` — recall_read("${m.id}") has the whole line` : '' })
      return {
        ...m,
        content,
        toolCalls: level >= 3 ? m.toolCalls?.map(trimArgs) : m.toolCalls,
        toolResult: m.toolResult ? { ...m.toolResult, content } : m.toolResult,
        toolImages: level >= 3 ? undefined : m.toolImages
      }
    }
    if (m.role === 'assistant') return { ...m, reasoning: undefined }
    if (level < 3) return m
    const notes = [m.plan ? `[The plan for this turn]\n${headTail(m.plan, 1500)}` : '', attachmentsNote(m, w)].filter(Boolean)
    // What is sent has no attachments, and the message says so: nothing is left on it that is not sent.
    return { ...m, attachments: undefined, content: notes.length ? [m.content, ...notes].join('\n\n') : m.content }
  })
}

/**
 * A spec's stretches that still stand: each ends at a message that exists, in order, after the
 * summary, and leaves the last message out.
 *
 * Planning keeps the two most recent whatever they cost, but only when the spec is made. A rewind
 * or an edit can later leave a stretch ending on the very last message, the question waiting to be
 * answered, which would then be sent as an account of itself. A stretch ending one message earlier
 * still stands: removing the last answer (rewind and regenerate) leaves the question last without
 * changing what came before it, and dropping the stretch then would send all of it again, a larger
 * request than the one the user was shown, and a prompt prefix that changes twice.
 */
export function standing(all: AgentMessage[], spec: QuickSpec | null | undefined, skip = 0): { end: number; level: number }[] {
  const out: { end: number; level: number }[] = []
  let from = skip
  for (const seg of spec?.segments ?? []) {
    const end = all.findIndex((m) => m.id === seg.upto)
    // Rewound or deleted: this stretch and any after it no longer describe the conversation.
    if (end === -1 || end >= all.length - 1) break
    // Wholly behind the summary: nothing of it is sent.
    if (end < from) continue
    out.push({ end, level: Math.max(1, Math.min(QUICK_LEVELS, Math.round(seg.level))) })
    from = end + 1
  }
  return out
}

/**
 * The messages to send for a conversation: its compacted stretches as the spec says, the rest as
 * they are. `all` is the whole conversation, so turns are numbered as recall numbers them.
 */
export function quickView(all: AgentMessage[], spec: QuickSpec | null | undefined, opts: ViewOptions = {}): QuickView {
  const skip = opts.skip ?? 0
  const dropSent = new Set<string>()
  const segments = standing(all, spec, skip)
  if (!segments.length) return { messages: skip ? all.slice(skip) : all, dropSent }
  const w: Wording = { recall: opts.recall !== false }

  const turns = new Map<string, number>()
  let n = 0
  for (const m of all) {
    if (m.role === 'user') n++
    turns.set(m.id, Math.max(1, n))
  }
  const turnOf = (m: AgentMessage): number => turns.get(m.id) ?? 1

  const out: AgentMessage[] = []
  let pos = skip
  for (const seg of segments) {
    const region = all.slice(pos, seg.end + 1)
    if (seg.level >= 3) for (const m of region) dropSent.add(m.id)
    const next = all[seg.end + 1]
    // Something comes before it in what is sent: an earlier stretch, or the summary that stands in for them.
    const rendered = seg.level >= 4 ? collapse(region, seg.level, next, turnOf, w, out.length > 0 || skip > 0) : shape(region, seg.level, w)
    for (const [at, m] of rendered.entries()) {
      const prev = out.at(-1)
      /*
       * A turn that carried on into this stretch can meet an assistant step the last one left at its
       * end without its calls (a step that only thought, or only remarked, whose tool results are
       * what this stretch turned into an account). Two assistant messages in a row are refused by
       * templates that want user and assistant to alternate, so the account joins that step.
       */
      if (at === 0 && seg.level >= 4 && m.role === 'assistant' && prev?.role === 'assistant') {
        out[out.length - 1] = { ...prev, content: [prev.content, m.content].filter(Boolean).join(BREAK) }
        continue
      }
      out.push(m)
    }
    pos = seg.end + 1
  }
  let preface: QuickView['preface']
  // Only a user message carries it: a turn that opens the view with the model's own words is a
  // stretch that began mid-turn, and the note in the model's own turn would be copied by it.
  if (w.recall && out[0]?.role === 'user') {
    const text =
      '[The earlier part of this conversation is shown in a shortened form to save room. Nothing was deleted: ' +
      'recall_search finds anything in it and recall_read shows it in full. Turns are numbered from 1.]'
    preface = { id: out[0].id, text }
    out[0] = { ...out[0], content: `${text}${BREAK}${out[0].content}` }
  }
  return { messages: [...out, ...all.slice(pos)], dropSent, preface }
}

// ------------------------------------------------------------------ planning

export const LEVEL_NAMES = ['', 'Tidy', 'Drop repeats', 'Shorten tool results', 'Collapse turns', 'Outline']
export const LEVEL_DETAILS = [
  '',
  'Thinking dropped; command output tidied (colour codes, progress redraws, repeated and endless lines). Files and pages are left as they were.',
  'Also drops the earlier result of a call that was made again later; a failure among them is still said.',
  'Every tool result becomes one line, long arguments of earlier calls are left out, and attachments and pictures are not sent again.',
  'Each turn becomes your message, an account of its tool calls and remarks, and the answer: calls and results are no longer shown one by one.',
  'Answers become outlines, and a message of yours over 6,000 characters keeps only its start and end. The hardest, for when room matters most.'
]

export interface QuickOption {
  level: number
  name: string
  detail: string
  /** What the request would come to after this strength: counted by the loaded model when the plan says so. */
  afterTokens: number
  spec: QuickSpec
}

/**
 * Where a plan's numbers come from, never a mixture: they all come from the same place so that the
 * strengths can be compared with each other and with the context meter.
 *
 *   counted    the loaded model's own count of the request each strength would send
 *   pictures   counted, except that each picture is taken at a flat figure (the projector has not said)
 *   estimated  guessed, because the server could not be asked
 */
export type QuickBasis = 'counted' | 'pictures' | 'estimated'

export interface QuickPlan {
  ok: boolean
  /** Why not, when not. */
  message: string
  beforeTokens: number
  /** What no strength can go below: the instructions, the tools, earlier stretches and the messages kept word for word. */
  floorTokens: number
  targetTokens: number
  windowTokens: number
  /** How many messages would be newly compacted. */
  messages: number
  /** One per strength, gentlest first. */
  options: QuickOption[]
  /**
   * The gentlest strength that reaches the target; when none does (the instructions and tools can
   * take more than the target all by themselves), the gentlest that frees nearly all that the
   * hardest would, so the strongest cuts are never suggested for the sake of a few tokens.
   */
  recommended: number
  /** Whether any strength brings the request under the target share of the window. */
  reachesTarget: boolean
  basis: QuickBasis
}

export interface PlanOptions extends ViewOptions {
  sentText?: (id: string) => string | undefined
  previous?: QuickSpec | null
  /**
   * Plan the whole older part again at the strength chosen, in place of an earlier compaction
   * (which the caller leaves out of `previous`). What each strength then leaves is smaller than
   * the request as it is now only for strengths harder than the earlier one.
   */
  fresh?: boolean
  /** Whether the thinking is sent back (the setting): see CostOptions. */
  preserveReasoning?: boolean
  /** Whether the loaded model can see pictures; when it cannot, none are sent and none are costed. */
  vision?: boolean
  /**
   * What an estimate has to be multiplied by to match the loaded model's count, taken from a
   * request it has counted (or, failing that, its last reading). Applied to every size here, so it
   * moves where the cuts fall and what an estimated plan says, never what a counted plan says.
   */
  scale?: number
}

/** What a conversation has already had compacted that still stands, as a spec. */
export function priorSpec(all: AgentMessage[], previous: QuickSpec | null | undefined, skip = 0): QuickSpec {
  const kept = standing(all, previous, skip)
  return { v: 2, segments: kept.map((s) => ({ upto: all[s.end].id, level: s.level })) }
}

/** What a plan has before any size is counted: the strengths' specs, and sizes by guess. */
export interface QuickDraft {
  /** The plan as the estimates have it; `ok` is only set by finishing it. */
  plan: QuickPlan
  /** Every strength, before any is dropped for freeing too little. Empty when there is nothing to compact. */
  options: QuickOption[]
  /** The guessed size of the messages a compaction can shorten, for finding the floor from a counted size. */
  shortenable: number
  /** Whether it plans the whole older part afresh, which has no floor to find that way. */
  fresh: boolean
}

/**
 * Where each strength would cut, and a guess at what it leaves.
 *
 * Choosing where the most recent messages begin and where the compacted stretch divides in two
 * needs sizes before anything is counted, so they are guessed (scaled by `opts.scale`, which is the
 * loaded model's count over the guess for the same request). What each strength then leaves is
 * counted by the caller, which can reach the server, and put in by finishQuick.
 *
 * `all` is the whole conversation; `fixedTokens` is what is sent whatever happens (instructions,
 * tools, any summary), for a plan that is only guessed. Stretches already compacted are left
 * exactly as they are: only what came after them, up to the most recent messages, is newly shortened.
 */
export function draftQuick(all: AgentMessage[], windowTokens: number, fixedTokens: number, opts: PlanOptions = {}): QuickDraft {
  const skip = opts.skip ?? 0
  const scale = opts.scale ?? 1
  const vision = opts.vision !== false
  const own: CostOptions = { preserveReasoning: !!opts.preserveReasoning, media: vision }
  const cost = (view: QuickView): number =>
    view.messages.reduce((n, m) => {
      const dropped = view.dropSent.has(m.id)
      // A message sent as it was recorded carries the view's opening note in front of that too.
      const sent = (id: string): string | undefined =>
        dropped ? undefined : (withPreface<{ type: string; text?: string }>(view, id, opts.sentText?.(id)) as string | undefined)
      return n + costOf(m, sent, { ...own, media: vision && !dropped })
    }, 0)
  const kept = standing(all, opts.previous, skip)
  const prior = priorSpec(all, opts.previous, skip)
  const fixed = fixedTokens * scale
  const before = Math.round(fixed + cost(quickView(all, prior, opts)) * scale)
  const target = Math.floor(windowTokens * QUICK_TARGET_SHARE)
  const base: QuickPlan = {
    ok: false,
    message: '',
    beforeTokens: before,
    floorTokens: before,
    targetTokens: target,
    windowTokens,
    messages: 0,
    options: [],
    recommended: 0,
    reachesTarget: false,
    basis: 'estimated'
  }
  const cost1 = (m: AgentMessage): number => costOf(m, opts.sentText, own) * scale

  // The most recent messages stay as they are: back from the end until the keep is full.
  const keep = Math.min(QUICK_KEEP_MAX_TOKENS, Math.max(1000, Math.floor(windowTokens * QUICK_KEEP_SHARE)))
  const start = kept.length ? kept[kept.length - 1].end + 1 : skip
  let cut = all.length
  let keptTokens = 0
  while (cut > start) {
    const c = cost1(all[cut - 1])
    // The last two messages are kept whatever they cost.
    if (keptTokens + c > keep && all.length - cut >= 2) break
    keptTokens += c
    cut--
  }
  if (cut <= start) {
    const message = kept.length ? 'Nothing newer to compact: everything but the most recent messages already is shortened.' : 'Nothing to compact yet: the conversation is only its most recent messages.'
    return { plan: { ...base, message }, options: [], shortenable: 0, fresh: !!opts.fresh }
  }

  // Where the newly compacted stretch divides into an older and a newer half, by size, at the start of a turn.
  const sizes = all.slice(start, cut).map(cost1)
  const shortenable = sizes.reduce((a, n) => a + n, 0)
  const half = shortenable / 2
  let split = -1
  let run = 0
  for (let i = start; i < cut - 1; i++) {
    run += sizes[i - start]
    if (run >= half && all[i + 1].role === 'user') {
      split = i
      break
    }
  }

  const options: QuickOption[] = []
  for (let level = 1; level <= QUICK_LEVELS; level++) {
    const added: QuickSegment[] =
      level >= 4 && split !== -1
        ? [
            { upto: all[split].id, level },
            // The newer half, one strength gentler: what is nearer is more likely to matter.
            { upto: all[cut - 1].id, level: level - 1 }
          ]
        : [{ upto: all[cut - 1].id, level }]
    const spec: QuickSpec = { v: 2, segments: [...prior.segments, ...added] }
    options.push({ level, name: LEVEL_NAMES[level], detail: LEVEL_DETAILS[level], afterTokens: Math.round(fixed + cost(quickView(all, spec, opts)) * scale), spec })
  }
  return { plan: { ...base, floorTokens: Math.round(before - shortenable), messages: cut - start, options }, options, shortenable, fresh: !!opts.fresh }
}

/** What was counted for a plan: the request as it is now, and as each strength would leave it. */
export interface QuickCounts {
  before: number
  /** By strength, 1 to 5. */
  after: Record<number, number>
  basis: QuickBasis
}

/**
 * A draft as a plan: sizes from `counts` when the server could count them, else the guess; then
 * the choices that depend on sizes, which are the point of having them right.
 *
 * The strength suggested is the gentlest that reaches the target, and a strength is only offered
 * when it frees something. Those are decided on the numbers the user is shown, never on a guess
 * that is 14 to 32 percent low and differently low for each strength.
 */
export function finishQuick(draft: QuickDraft, counts?: QuickCounts | null): QuickPlan {
  const base = draft.plan
  if (!draft.options.length) return counts ? { ...base, beforeTokens: counts.before, basis: counts.basis } : base
  const before = counts?.before ?? base.beforeTokens
  const options = draft.options.map((o) => ({ ...o, afterTokens: counts?.after[o.level] ?? o.afterTokens }))
  // Planned afresh, the older part is not in what is sent now at the size it was guessed at: what no strength can go below is what the hardest leaves.
  const floor = draft.fresh ? Math.round(options[options.length - 1].afterTokens) : Math.max(0, Math.round(before - draft.shortenable))
  const plan: QuickPlan = { ...base, beforeTokens: before, floorTokens: floor, options, basis: counts?.basis ?? 'estimated' }
  const best = options[options.length - 1].afterTokens
  if (before - best < Math.max(300, before * 0.05)) {
    const why =
      floor > before * 0.85
        ? `the instructions, tools and most recent messages alone are about ${floor.toLocaleString()} tokens, which no compaction shrinks`
        : 'it is already about as small as this can make it'
    return { ...plan, message: `A quick compact would free very little here: ${why}.` }
  }
  // Only strengths that free something are offered: on a chat with no tool output the gentle ones change nothing.
  const worth = options.filter((o) => before - o.afterTokens >= Math.max(100, before * 0.02))
  const reached = worth.find((o) => o.afterTokens <= plan.targetTokens)
  /*
   * Without a strength that reaches the target (the target is a share of the window, and the
   * instructions and tools alone can be more than that) the hardest used to be suggested, for a
   * few tokens more than the one before it, and it is the one that outlines answers. The gentlest
   * that frees nine tenths of what the hardest does is the one worth suggesting.
   */
  const most = Math.max(...worth.map((o) => before - o.afterTokens))
  const recommended = (reached ?? worth.find((o) => before - o.afterTokens >= most * 0.9) ?? worth[worth.length - 1]).level
  return { ...plan, options: worth, ok: true, message: '', recommended, reachesTarget: !!reached }
}

/**
 * What a conversation was when a plan was made of it: its length, its last message, the stretches
 * standing and whether the plan adds to them or replaces them; and, once there is a plan, the
 * window it was made for and the cut each strength makes.
 *
 * Sent back with the choice, so that a conversation which changed between the preview and the click
 * (a reply finishing, a message from a phone, an edit), or a model with another window loaded in
 * between (which changes how much is kept, and so where every cut falls), is not compacted at a cut
 * the user never saw.
 */
export function quickStamp(
  all: AgentMessage[],
  skip: number,
  spec: QuickSpec | null | undefined,
  fresh: boolean,
  plan?: Pick<QuickPlan, 'windowTokens' | 'options'>
): string {
  const stretches = standing(all, spec, skip).map((s) => `${all[s.end].id}@${s.level}`)
  const cuts = plan ? plan.options.map((o) => `${o.level}=${o.spec.segments.map((g) => `${g.upto}@${g.level}`).join('+')}`).join(',') : ''
  return [all.length, all.at(-1)?.id ?? '', skip, stretches.join(','), fresh ? 'fresh' : 'add', ...(plan ? [plan.windowTokens, cuts] : [])].join('|')
}

/**
 * The strength a click chose, from what is offered now. A strength that is no longer offered is
 * not replaced by another (the recommended one can be a much harder strength than the one chosen):
 * it is null, and the caller says the conversation changed. Only a call that names no strength gets
 * the recommended one.
 */
export function strengthFor(plan: Pick<QuickPlan, 'options' | 'recommended'>, level?: number | null): QuickOption | null {
  const wanted = level === undefined || level === null ? plan.recommended : Math.round(Number(level))
  return plan.options.find((o) => o.level === wanted) ?? null
}

/**
 * What a quick compact would do at each strength, without doing it, by guess.
 *
 * Counting with the loaded model is draftQuick, the server's counts, then finishQuick (see the
 * bridge); this is the same with nothing counted, for a script and for when the server cannot answer.
 */
export function planQuick(all: AgentMessage[], windowTokens: number, fixedTokens: number, opts: PlanOptions = {}): QuickPlan {
  return finishQuick(draftQuick(all, windowTokens, fixedTokens, opts))
}
