/**
 * Copying a large file without ever leaving a half-written one under its final name.
 *
 * The bytes go to `<target>.partial` first and are renamed into place only once the copy has
 * finished, so the folder a model library scans never holds a truncated .gguf that looks like a
 * model. On any failure the partial file is removed (a missing source, a full disk).
 */

import fsp from 'node:fs/promises'

export async function copyAtomic(src: string, target: string): Promise<void> {
  const partial = `${target}.partial`
  try {
    await fsp.copyFile(src, partial)
    await fsp.rename(partial, target)
  } catch (err) {
    await fsp.rm(partial, { force: true }).catch(() => undefined)
    throw err
  }
}
