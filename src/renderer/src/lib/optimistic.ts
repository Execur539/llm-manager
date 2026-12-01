/**
 * Small guards for async work started from a control, free of React so they run under Node in
 * the check scripts.
 */

/**
 * Change a setting the way a toggle expects: show the new value at once, then make it true.
 *
 * The control flips immediately so it feels instant. When the save fails (the main process
 * rejected it, or the remote server refuses privileged settings), the control must go back to
 * what is actually stored and say why; leaving it flipped shows a setting that is not in force.
 * On success the control shows what the save reported rather than what was asked for, so a value
 * the main process normalised (a clamped port) is the one on screen.
 *
 * Returns true when the save went through.
 */
export async function commitSetting<V, R>(opts: {
  previous: V
  next: V
  show: (value: V) => void
  save: (value: V) => Promise<R>
  /** The value the save reported, from its result. */
  read: (result: R) => V
  fail: (err: unknown) => void
}): Promise<boolean> {
  opts.show(opts.next)
  try {
    const result = await opts.save(opts.next)
    opts.show(opts.read(result))
    return true
  } catch (err) {
    opts.show(opts.previous)
    opts.fail(err)
    return false
  }
}

/**
 * A counter for "only the latest request may apply its answer".
 *
 * Call `next()` when starting a request and keep the token; when the answer arrives, `isCurrent`
 * says whether another request has started since. A slow answer for a model the user has already
 * moved on from then cannot overwrite the one they are looking at.
 */
export function latestOnly(): { next: () => number; isCurrent: (token: number) => boolean; cancel: () => void } {
  let current = 0
  return {
    next: () => ++current,
    isCurrent: (token) => token === current,
    // Invalidates whatever is in flight without starting anything new.
    cancel: () => {
      current++
    }
  }
}
