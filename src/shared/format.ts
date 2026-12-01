/**
 * Formatting shared by the main process and the renderer, so the two cannot drift apart.
 *
 * Kept dependency-free, like the rest of `shared`.
 */

const BYTE_UNITS: readonly (readonly [number, string, number])[] = [
  [1024 ** 4, 'TB', 2],
  [1024 ** 3, 'GB', 2],
  [1024 ** 2, 'MB', 0],
  [1024, 'KB', 0]
]

/**
 * A byte count in the largest binary unit that fits, down to a kilobyte (without that step,
 * "438009 B" printed where "428 KB" was meant). Large values carry less precision: 12.3 GB,
 * but 1.23 GB.
 *
 * The caller decides what a missing, non-finite or negative count looks like; this takes a
 * finite number.
 */
export function formatBytes(n: number): string {
  for (const [size, label, digits] of BYTE_UNITS) {
    if (n >= size) {
      const value = n / size
      return `${value.toFixed(value >= 10 ? Math.max(0, digits - 1) : digits)} ${label}`
    }
  }
  return `${Math.round(n)} B`
}

/** A caught value as text: the message of an Error, or whatever else was thrown, stringified. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
