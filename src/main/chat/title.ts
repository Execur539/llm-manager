/**
 * Sidebar titles from a model's answer.
 *
 * Pure, so the smoke suite can hold it to the answers models actually give: quoted, labelled,
 * bolded, prefaced with a heading, or echoing a prefilled empty thought block.
 */

import { safeSlice } from './quick-compact'

export const TITLE_MAX = 60

/*
 * Markdown emphasis that wraps a word or phrase, and only that.
 *
 * Every `*`, `_` and backtick used to be stripped, which turned "Fix read_file tool timeout"
 * into "Fix readfile tool timeout" and "Rename *.ts files" into "Rename .ts files". A marker now
 * goes only as one half of a matching pair that starts a word and ends one, with text touching
 * both inner sides, so an underscore inside an identifier or a lone glob star stays.
 */
const EMPHASIS = /(?<![\w*_`])(\*\*|__|\*|_|`)(?=\S)(.+?)(?<=\S)\1(?![\w*_`])/g

/** The first line of a model's answer, without the quoting, markup and labels models add. */
export function cleanTitle(text: string): string {
  const line =
    text
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      // A reply cut off inside its thinking has no title in it, only the thought so far.
      .replace(/<think>[\s\S]*$/i, '')
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? ''
  let title = line
    .replace(/^#+\s*/, '')
    .replace(/^(?:title|name)\s*:\s*/i, '')
    .replace(EMPHASIS, '$2')
    .replace(/^["'\u201c\u2018]+|["'\u201d\u2019]+$/g, '')
    .replace(/[.:;,]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (title.length > TITLE_MAX) {
    const cut = safeSlice(title, 0, TITLE_MAX)
    const space = cut.lastIndexOf(' ')
    title = (space > TITLE_MAX / 2 ? cut.slice(0, space) : cut).trim()
  }
  return title
}
