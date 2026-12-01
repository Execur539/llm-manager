/**
 * What to say when a bundled component is not there.
 *
 * Several places can meet a missing component (the chat runtime, the embedding server, the
 * browser tools, the tunnel, and the two warning cards in the interface), and each used to word
 * the fix its own way, some for a source checkout only, some pointing at a file that does not
 * exist. They share one sentence now, and it names both ways to get the component back.
 */

/** The fix, for a card that already says which components are missing. Plain text, for display. */
export const VENDOR_FIX_HINT =
  'Source checkout: run npm run fetch-vendor, then restart. Installed app: reinstall or download the latest release.'

/**
 * A complete error message for one missing component.
 *
 * @param what       what is missing, as a noun phrase: "The llama.cpp runtime (cuda)"
 * @param component  the `fetch-vendor` target that downloads it ("llama", "chromium", ...)
 * @param expectedAt where it was looked for, when that helps
 */
export function missingComponentMessage(what: string, component?: string, expectedAt?: string): string {
  const where = expectedAt ? ` at ${expectedAt}` : ''
  const command = component ? `npm run fetch-vendor ${component}` : 'npm run fetch-vendor'
  return `${what} is not installed${where}. Source checkout: run \`${command}\`, then restart. Installed app: reinstall or download the latest release.`
}
