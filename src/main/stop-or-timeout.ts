/**
 * One signal that fires when the user stops the work or when `ms` have passed, whichever is first.
 *
 * Not `AbortSignal.any([stop, AbortSignal.timeout(ms)])`: Node holds the inputs of `any` only
 * weakly, and nothing else refers to the timeout signal, so a garbage collection during a long
 * wait can drop it and the timeout never fires. A request to a server that went quiet then waits
 * until Stop is pressed (or Node's own five-minute server limit). Here the timer's closure holds
 * the controller strongly, so the limit survives for as long as the timer is pending.
 *
 * A timeout aborts with a `TimeoutError`, as `AbortSignal.timeout` does, so callers that name
 * timeouts by that error keep working; Stop aborts with the stop signal's own reason.
 */
export function stopOrTimeout(stop: AbortSignal | undefined, ms: number): AbortSignal {
  return stopOrTimeoutScope(stop, ms).signal
}

/**
 * The same, with a `release` for when the work is done: it clears the timer and takes the
 * listener off `stop`, so a long-lived stop signal does not collect one listener per request.
 */
export function stopOrTimeoutScope(
  stop: AbortSignal | undefined,
  ms: number
): { signal: AbortSignal; release: () => void } {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new DOMException('The operation timed out.', 'TimeoutError')), ms)
  timer.unref?.()
  const onStop = (): void => ac.abort(stop?.reason)
  const release = (): void => {
    clearTimeout(timer)
    stop?.removeEventListener('abort', onStop)
  }
  ac.signal.addEventListener('abort', release, { once: true })
  if (stop?.aborted) onStop()
  else stop?.addEventListener('abort', onStop, { once: true })
  return { signal: ac.signal, release }
}
