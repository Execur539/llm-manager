/**
 * The image tools the agent has: `image` edits in memory and reads files (read tier, so editing
 * never stops to ask), `image_export` writes a file (write tier, so it follows the write approval
 * and its `path` is snapshotted for rewind like any written file).
 *
 * See docs/IMAGE-TOOLKIT.md. The engine, the catalogue and the worker are in src/main/image/.
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { ContentPart } from '../../runtime/llama'
import { type Tool, type ToolOutput, bool, int, schema, str } from './base'
import { help, listing, names } from '../../image/catalogue'
import '../../image/ops/colour'
import '../../image/ops/geometry'
import '../../image/ops/measures'
import '../../image/ops/match'
import * as images from '../../image/service'
import type { PreviewOpts, Preview } from '../../image/preview'
import type { Step } from '../../image/engine'
import { formatOf, type ExportOpts } from '../../image/io'
import { MAX_FOLDER_IMAGES, kindOfPath, listImages } from '../../image/recipe'

const abs = (p: string, cwd: string): string => (path.isAbsolute(p) ? path.normalize(p) : path.resolve(cwd, p))

const asPart = (p: Preview): ContentPart => ({ type: 'image_url', image_url: { url: images.toDataUrl(p) } })

function stepsLine(steps: Step[]): string {
  if (!steps.length) return 'No steps applied.'
  const shown = steps.length > 14 ? [...steps.slice(0, 4).map((s) => s.op), '…', ...steps.slice(-8).map((s) => s.op)] : steps.map((s) => s.op)
  return `Steps (${steps.length}): ${shown.join(' → ')}.`
}

function previewOpts(args: Record<string, unknown>, vision: boolean): PreviewOpts | undefined {
  if (!vision || args.preview === false) return undefined
  const compare = args.compare === 'original' ? 'original' : args.compare === 'before' || args.compare === true ? 'before' : null
  return { grid: args.grid === true, zoom: args.zoom, compare }
}

const uniqueName = (chatId: string, want: string, file: string): string => {
  const existing = images.sessionsOf(chatId)
  let name = want
  for (let n = 2; existing.some((s) => s.name === name && path.resolve(s.path) !== path.resolve(file)); n++) name = `${want}-${n}`
  return name
}

const imageTool: Tool = {
  name: 'image',
  description:
    'Edit an image in an editing session: colour and tone, retouch, geometry, masks, layers, text and drawing, ' +
    'combining several images, animation frames, and measurements. ' +
    'Open a file with path (it is kept in memory at full precision; nothing is written to disk until image_export). ' +
    'Then give steps: a list of operations, applied in order in ONE call, each {"op": "name", ...settings}. ' +
    'Put every step you can into one call instead of calling once per step. You get measurements back (averages, clipping, ' +
    'any colour cast, and what would fix it) and a preview of the result. ' +
    'Any colour, retouch or draw step also takes region ("top-left", "B2:D5", [x,y,w,h]), mask (a named mask), feather and mix. ' +
    'Masks are made with select_shape/select_colour/magic_wand/etc. and reused by name. Layers stack with blend modes; ' +
    'select_layer chooses which one edits apply to. ' +
    'Ask for an operation\'s settings with help (e.g. help: "curves"), or help: "all" for one line on each — do this before ' +
    'using an operation you have not used, rather than guessing its settings. ' +
    'save_recipe saves the steps so far under a name; apply_recipe runs a saved recipe on the open image, and recipes:true lists them ' +
    '(image_recipe applies one to a whole folder or a video). ' +
    'undo drops steps. grid:true puts a lettered grid on the preview (A-H across, 1-8 down) so you can name areas ("C4"); ' +
    'zoom shows an area at 100%; compare:"before"|"original" shows it beside the result. ' +
    'Operations by group:\n' +
    names() +
    '\nWhen several images are open, name the one you mean with session.',
  tier: 'read',
  parameters: schema({
    path: str('Open this image file (PNG, JPEG, TIFF, WebP, AVIF, HEIC, BMP, GIF; 16-bit sources are kept at 16-bit)'),
    name: str('A name for the session being opened (default: the file name)'),
    session: str('Which open image to work on (default: the last one used)'),
    steps: { type: 'array', items: { type: 'object' }, description: 'Operations to apply in order, each {"op": "exposure", "stops": 0.5}' },
    undo: int('Drop this many of the last steps'),
    undo_all: bool('Drop every step, back to the original'),
    help: str('An operation name for its settings, or "all" for the list'),
    list: bool('List the open image sessions'),
    recipes: bool('List the saved recipes'),
    save_recipe: str('Save the steps applied so far in this session as a recipe with this name (the same name again replaces it)'),
    recipe_note: str('A line about what the recipe is for, kept with it'),
    apply_recipe: str('Run the steps of a saved recipe on this image, before any steps given'),
    close: bool('Close the session, freeing its memory'),
    grid: bool('Draw the labelled grid on the preview'),
    zoom: { description: 'Show this area at 100%: [x, y, w, h], a name, or grid cells' },
    compare: str('"before" (as this call began) or "original": show beside the result'),
    preview: bool('false to skip the preview')
  }),
  async run(args, ctx): Promise<ToolOutput> {
    const chat = ctx.sessionId
    const out: string[] = []
    const media: ContentPart[] = []
    const opts = previewOpts(args, ctx.vision)
    const show = (p: Preview | null | undefined): void => {
      if (p) media.push(asPart(p))
    }
    let name: string | null = null

    if (typeof args.help === 'string' && args.help.trim()) {
      const h = args.help.trim()
      out.push(h.toLowerCase() === 'all' ? listing() : help(h))
      if (args.path == null && args.steps == null && !args.list) return out.join('\n')
    }

    if (args.list === true) {
      const list = images.sessionsOf(chat)
      out.push(list.length ? `Open images:\n${list.map((s) => `- ${s.name}: ${s.path} (${s.steps} steps)`).join('\n')}` : 'No images are open.')
      if (args.path == null && args.steps == null) return out.join('\n')
    }

    if (args.recipes === true) {
      const list = images.listRecipes()
      out.push(list.length ? `Saved recipes:\n${list.map((r) => `- ${r.name}: ${r.steps} steps${r.note ? ` (${r.note})` : ''}`).join('\n')}` : 'No recipes are saved.')
      if (args.path == null && args.steps == null && args.save_recipe == null && args.apply_recipe == null) return out.join('\n')
    }

    // A recipe is just steps kept under a name, so applying one is running them ahead of any given.
    let stepList: unknown[] | null = Array.isArray(args.steps) ? args.steps : null
    if (typeof args.apply_recipe === 'string' && args.apply_recipe.trim()) {
      const r = images.recipeByName(args.apply_recipe)
      if (!r) {
        const known = images.listRecipes().map((x) => x.name)
        return out.concat(`There is no recipe called "${args.apply_recipe}".${known.length ? ` Saved recipes: ${known.join(', ')}.` : ' None are saved.'}`).join('\n')
      }
      stepList = [...r.steps, ...(stepList ?? [])]
    }

    if (typeof args.path === 'string' && args.path.trim()) {
      const file = abs(args.path.trim(), ctx.cwd)
      if (!fs.existsSync(file)) return `${file} does not exist.`
      name = uniqueName(chat, typeof args.name === 'string' && args.name.trim() ? args.name.trim() : path.basename(file, path.extname(file)), file)
      const r = await images.openImage(chat, name, file)
      out.push(
        `Opened "${name}" from ${file}: ${r.w}×${r.h}, ${r.source.format}, ${r.source.bits}-bit${r.source.alpha ? ', with transparency' : ''}.`,
        r.summary
      )
      if (!stepList && args.undo == null && !args.undo_all) {
        const v = await images.viewImage(chat, name, opts ?? { none: true })
        show(v.preview)
      }
    } else {
      name = images.resolveName(chat, args.session)
    }

    const wants = !!stepList || args.save_recipe != null || args.undo != null || args.undo_all === true || args.close === true
    if (!name) {
      if (!wants && out.length) return out.join('\n')
      const list = images.sessionsOf(chat)
      return out.concat(list.length ? `Name the image to work on with session: ${list.map((s) => s.name).join(', ')}.` : 'No image is open. Open one with path.').join('\n')
    }

    if (args.undo != null || args.undo_all === true) {
      const r = await images.undoSteps(chat, name, args.undo_all === true ? 'all' : Math.max(1, Number(args.undo) || 1), stepList ? undefined : opts)
      out.push(r.message, `Now ${r.w}×${r.h}. ${stepsLine(r.steps)}`, r.summary ?? '')
      if (!stepList) show(r.preview)
    }

    if (stepList?.length) {
      const r = await images.runSteps(chat, name, stepList, opts)
      out.push(...r.lines)
      if (r.failed) out.push(r.failed)
      out.push(`Now ${r.w}×${r.h}. ${stepsLine(r.steps)}`, r.summary ?? '')
      show(r.preview)
      if (r.preview?.note) out.push(`Preview: ${r.preview.note}.`)
      if (!opts && ctx.vision === false && args.preview !== false) out.push('(No preview: the loaded model cannot be shown images; the numbers above are what there is.)')
    } else if (stepList) {
      out.push('steps was empty, so nothing was applied.')
    }

    if (typeof args.save_recipe === 'string' && args.save_recipe.trim()) {
      if (ctx.readOnly) out.push('Recipe not saved: this turn is read-only. Save it once the user lets you act.')
      else {
        try {
          const r = images.saveRecipe(chat, name, args.save_recipe, typeof args.recipe_note === 'string' ? args.recipe_note : undefined)
          out.push(`${r.replaced ? 'Replaced' : 'Saved'} recipe "${r.name}" (${r.steps} steps).`)
        } catch (err) {
          out.push((err as Error).message)
        }
      }
    }

    if (args.close === true) {
      await images.closeImage(chat, name)
      out.push(`Closed "${name}".`)
    } else if (args.zoom != null && !stepList && args.undo == null) {
      const v = await images.viewImage(chat, name, opts ?? { none: true })
      show(v.preview)
      if (v.preview?.note) out.push(`Preview: ${v.preview.note}.`)
    }

    const text = out.filter(Boolean).join('\n')
    return media.length ? { text, media } : text
  }
}

const imageExport: Tool = {
  name: 'image_export',
  description:
    'Write the image you edited with the image tool to a file. path is where to write; use the original\'s own path to replace it ' +
    '(the original is kept in the agent\'s rewind). PNG and TIFF are lossless and keep 16-bit unless bits is 8; WebP and AVIF are ' +
    'lossless unless you give quality; JPEG is lossy (quality 1-100, default 95). Exporting over a JPEG original writes a lossless PNG ' +
    'beside it instead, unless overwrite_jpeg is true. An animation (made with make_animation, or an opened GIF) exports all its ' +
    'frames when the path ends .gif, .webp or .apng. Shows a before/after of the result.',
  tier: 'write',
  parameters: schema(
    {
      path: str('File to write; its extension picks the format unless format is given'),
      session: str('Which open image to export (default: the last one used)'),
      format: str('png, tiff, webp, jpeg, avif, bmp or gif'),
      bits: int('8 or 16 bits per channel for PNG and TIFF (default 16)'),
      quality: int('1-100 for the lossy formats'),
      lossless: bool('Force lossless WebP or AVIF'),
      background: str('Colour to put behind transparency for formats without it (default white), e.g. "#ffffff"'),
      overwrite_jpeg: bool('Really overwrite a JPEG original with a JPEG')
    },
    ['path']
  ),
  async run(args, ctx): Promise<ToolOutput> {
    const chat = ctx.sessionId
    const name = images.resolveName(chat, args.session)
    if (!name) {
      const list = images.sessionsOf(chat)
      return list.length ? `Name the image to export with session: ${list.map((s) => s.name).join(', ')}.` : 'No image is open. Open one with the image tool first.'
    }
    let file = abs(String(args.path), ctx.cwd)
    const src = images.sourceOf(chat, name)
    const same = src && path.resolve(src.path).toLowerCase() === file.toLowerCase()
    let note = ''
    if (same && /jpe?g/i.test(src!.format) && args.overwrite_jpeg !== true) {
      const dir = path.dirname(file)
      const stem = path.basename(file, path.extname(file))
      let candidate = path.join(dir, `${stem}.png`)
      for (let n = 1; fs.existsSync(candidate); n++) candidate = path.join(dir, `${stem}-edited${n > 1 ? `-${n}` : ''}.png`)
      note = `The original is a JPEG, so it was left alone and a lossless copy was written beside it. Pass overwrite_jpeg to replace the JPEG itself. `
      file = candidate
      args = { ...args, format: 'png' }
    }
    // An animation (.gif/.webp/.apng) or a still; formatOf is strict for stills, so stay tolerant of apng.
    const ext = (typeof args.format === 'string' ? args.format : path.extname(file).slice(1)).toLowerCase()
    let format = ext
    try {
      format = formatOf(file, typeof args.format === 'string' ? args.format : undefined)
    } catch {
      if (ext !== 'apng') return `Cannot write .${ext || '?'}; use png, tiff, webp, jpeg, avif, bmp, gif (or gif/webp/apng for an animation).`
    }
    const quality = typeof args.quality === 'number' ? args.quality : undefined
    const options: ExportOpts = {
      format,
      bits: args.bits === 8 ? 8 : 16,
      quality: quality ?? (format === 'jpeg' ? 95 : undefined),
      lossless: args.lossless === true || ((format === 'webp' || format === 'avif') && quality == null),
      background: undefined
    }
    if (typeof args.background === 'string') {
      const m = /^#?([0-9a-f]{6})$/i.exec(args.background.trim())
      if (m) options.background = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16) / 255) as [number, number, number]
    }
    await fsp.mkdir(path.dirname(file), { recursive: true })
    const r = await images.exportImage(chat, name, file, options)
    const size = (await fsp.stat(file)).size
    const kb = size > 1.5e6 ? `${(size / 1e6).toFixed(1)} MB` : `${Math.round(size / 1024)} KB`
    const frameNote = r.frames && r.frames > 1 ? `, ${r.frames} frames` : ''
    const text = `${note}Wrote ${file}: ${r.w}×${r.h}, ${r.format.toUpperCase()}${r.format === 'png' || r.format === 'tiff' ? `, ${r.bits}-bit` : ''}${frameNote}, ${kb}.${same && !note ? ' The original file was replaced (kept in rewind).' : ''}`
    if (!ctx.vision) return text
    const v = await images.viewImage(chat, name, { compare: 'original' })
    return v.preview ? { text, media: [asPart(v.preview)] } : text
  }
}

const imageRecipe: Tool = {
  name: 'image_recipe',
  description:
    'Apply a saved recipe (steps kept with save_recipe in the image tool) to many images at once: every image in a folder, or a video ' +
    'frame by frame with its sound kept. Nothing is replaced: new files are written. input is the folder or the video; path is where ' +
    'to write, a folder for images (it is made if needed, and cannot be the input folder) or a .mp4, .mov or .mkv file for a video. ' +
    `Up to ${MAX_FOLDER_IMAGES} images in a folder and about a minute of video are done at once. Images are written as lossless PNG ` +
    'unless format says otherwise. An image the recipe cannot be applied to is skipped and named in the answer. ' +
    'Steps that use pixel positions (a crop) are applied as written to every image, so check that they suit the whole set. ' +
    'For one image, use apply_recipe in the image tool instead.',
  tier: 'write',
  parameters: schema(
    {
      recipe: str('Name of the saved recipe'),
      input: str('The folder of images, or the video file'),
      path: str('Where to write: a folder for images, a video file for a video'),
      format: str('png (default), tiff, webp, jpeg, avif or bmp, for images'),
      bits: int('8 or 16 bits per channel for PNG and TIFF (default 16)'),
      quality: int('1-100 for the lossy formats')
    },
    ['recipe', 'input', 'path']
  ),
  async run(args, ctx): Promise<ToolOutput> {
    const found = images.recipeByName(String(args.recipe ?? ''))
    if (!found) {
      const known = images.listRecipes().map((r) => r.name)
      return `There is no recipe called "${String(args.recipe)}".${known.length ? ` Saved recipes: ${known.join(', ')}.` : ' None are saved; make one with save_recipe in the image tool.'}`
    }
    if (!found.steps.length) return `The recipe "${found.name}" has no steps.`
    const input = abs(String(args.input), ctx.cwd)
    const out = abs(String(args.path), ctx.cwd)
    if (path.resolve(input).toLowerCase() === path.resolve(out).toLowerCase()) return 'path must be somewhere new: the originals are not replaced.'

    switch (kindOfPath(input)) {
      case 'missing':
        return `${input} does not exist.`
      case 'image':
        return 'That is one image: open it with the image tool and use apply_recipe. This tool is for a folder or a video.'
      case 'other':
        return `${input} is not a folder of images or a video.`
      case 'video': {
        try {
          const r = await images.applyRecipeToVideo(found.steps, input, out, ctx.signal)
          if (r.stopped) return `Stopped after ${r.frames} frames; nothing was written.`
          return `Applied "${found.name}" to ${r.frames} frames (${Math.round(r.fps * 100) / 100} per second) and wrote ${out}, with the sound as it was.`
        } catch (err) {
          return `Could not apply "${found.name}" to the video: ${(err as Error).message}`
        }
      }
      default: {
        const files = listImages(input)
        if (!files.length) return `There are no images directly in ${input}.`
        if (files.length > MAX_FOLDER_IMAGES) return `${files.length} images is more than the ${MAX_FOLDER_IMAGES} done at once; put fewer in a folder.`
        let format: string
        try {
          format = formatOf(out, typeof args.format === 'string' && args.format.trim() ? args.format : 'png')
        } catch (err) {
          return (err as Error).message
        }
        const quality = typeof args.quality === 'number' ? args.quality : undefined
        const options: ExportOpts = {
          format,
          bits: args.bits === 8 ? 8 : 16,
          quality: quality ?? (format === 'jpeg' ? 95 : undefined),
          lossless: (format === 'webp' || format === 'avif') && quality == null
        }
        const r = await images.applyRecipeToFolder(found.steps, files, out, options, ctx.signal)
        const lines = [`Applied "${found.name}" to ${r.written.length} of ${files.length} images; written to ${out}.`]
        if (r.stopped) lines.push('Stopped early, so the rest were not done.')
        for (const f of r.failed.slice(0, 5)) lines.push(`Skipped ${path.basename(f.file)}: ${f.error}`)
        if (r.failed.length > 5) lines.push(`…and ${r.failed.length - 5} more skipped.`)
        return lines.join('\n')
      }
    }
  }
}

export const imageTools: Tool[] = [imageTool, imageExport, imageRecipe]
