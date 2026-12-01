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
