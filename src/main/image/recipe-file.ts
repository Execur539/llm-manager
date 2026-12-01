/**
 * One image through a recipe: open the file, run the saved steps on it, write the result.
 *
 * This is the part that needs the engine, so it runs in the worker thread. Folders and videos are
 * many calls of this one (see recipe.ts), which keeps a long job from blocking the app and lets the
 * caller stop between images.
 */

import fsp from 'node:fs/promises'
import { Session, type Step } from './engine'
import { decode, encode, type ExportOpts } from './io'

export async function applyToFile(
  ffmpeg: string,
  steps: Step[],
  input: string,
  output: string,
  options: ExportOpts
): Promise<{ w: number; h: number; format: string }> {
  const { img, source } = await decode(ffmpeg, input)
  const s = new Session('recipe', source, img, {
    load: async (p) => (await decode(ffmpeg, p)).img,
    readText: (p) => fsp.readFile(p, 'utf8')
  })
  const r = await s.apply(steps)
  // A half-edited picture is worse than none: the file is skipped and the reason is reported.
  if (r.failed) throw new Error(r.failed)
  const out = await encode(ffmpeg, s.current, output, options)
  return { w: s.current.w, h: s.current.h, format: out.format }
}
