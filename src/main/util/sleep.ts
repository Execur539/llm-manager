/**
 * Resolve after `ms` milliseconds.
 *
 * For a plain pause only. A wait that has to end early (the user pressed Stop, a download was
 * cancelled) takes an AbortSignal and clears its own timer, so it is written where it is used.
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
