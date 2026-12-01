/**
 * Quoting a value for a PowerShell single-quoted string.
 *
 * PowerShell does not only treat the ASCII apostrophe as a quote: U+2018, U+2019, U+201A and
 * U+201B all open and close a single-quoted literal too, and inside one each is escaped by
 * doubling it, exactly like `'`. A value that only had `'` doubled could therefore close the
 * literal with a typographic quote and run whatever followed as code. That mattered most for the
 * read-tier tools, which run without a prompt and so are not looked over by anyone.
 */

const SINGLE_QUOTES = /['‘’‚‛]/g

/** The value with every character PowerShell reads as a single quote doubled. */
export function psEscape(value: string): string {
  return value.replace(SINGLE_QUOTES, '$&$&')
}

/** The value as a complete single-quoted PowerShell string literal. */
export function psLiteral(value: string): string {
  return `'${psEscape(value)}'`
}
