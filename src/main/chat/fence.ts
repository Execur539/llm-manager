/**
 * Markdown code fences that cannot be closed from the inside.
 *
 * A fixed three-backtick fence ends at the first three backticks in what it holds, so a README
 * or a source file that itself contains a fenced block spilled out of its own fence — in the
 * prompt the model reads and in an exported conversation alike. CommonMark closes a fence only
 * with a run at least as long as the opener, so the opener just has to be longer than any run
 * inside.
 */

/** A backtick run one longer than the longest in `text`, never fewer than three. */
export function fenceFor(text: string): string {
  let longest = 0
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length)
  return '`'.repeat(Math.max(3, longest + 1))
}

/** `text` as one fenced block, with an optional language tag, safe whatever the text holds. */
export function fenced(text: string, lang = ''): string {
  const fence = fenceFor(text)
  return `${fence}${lang}\n${text}\n${fence}`
}

/**
 * `text` with any code fence left open closed at the end.
 *
 * A reply that was stopped, or cut at the token limit, inside a fenced block leaves the fence
 * unclosed, and rendered as Markdown it swallows every heading and block that follows it. Text
 * whose fences all close comes back unchanged.
 */
export function closeFences(text: string): string {
  let open: { char: string; len: number } | null = null
  for (const line of text.split(/\r?\n/)) {
    if (open) {
      const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (m && m[1][0] === open.char && m[1].length >= open.len) open = null
    } else {
      const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      // An info string after a backtick fence may not hold a backtick, or it is inline code.
      if (m && !(m[1][0] === '`' && m[2].includes('`'))) open = { char: m[1][0], len: m[1].length }
    }
  }
  return open ? `${text}${text.endsWith('\n') ? '' : '\n'}${open.char.repeat(open.len)}` : text
}
