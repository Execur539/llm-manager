/**
 * Small helpers for the remote modules that need no Electron, so a test can run them as they ship.
 */

import fsp from 'node:fs/promises'

/**
 * Runs the functions it is given one at a time, in the order they arrived, whether or not an
 * earlier one failed. A failure is reported to its own caller and does not stop those behind it.
 */
export function createLock(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn)
    tail = run.catch(() => undefined)
    return run
  }
}

/**
 * Writes a file so that it is either the old content or the new, never half of one: the data goes
 * to a temp file beside it and is renamed over the real name.
 */
export async function writeFileAtomic(file: string, data: string | Buffer): Promise<void> {
  const tmp = `${file}.tmp`
  await fsp.writeFile(tmp, data)
  try {
    await fsp.rename(tmp, file)
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}
