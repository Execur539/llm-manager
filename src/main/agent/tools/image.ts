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

    if (typeof args.path === 'string' && args.path.trim()) {
      const file = abs(args.path.trim(), ctx.cwd)
      if (!fs.existsSync(file)) return `${file} does not exist.`
      name = uniqueName(chat, typeof args.name === 'string' && args.name.trim() ? args.name.trim() : path.basename(file, path.extname(file)), file)
      const r = await images.openImage(chat, name, file)
      out.push(
        `Opened "${name}" from ${file}: ${r.w}×${r.h}, ${r.source.format}, ${r.source.bits}-bit${r.source.alpha ? ', with transparency' : ''}.`,
        r.summary
      )
      if (!args.steps && args.undo == null && !args.undo_all) {
        const v = await images.viewImage(chat, name, opts ?? { none: true })
        show(v.preview)
      }
    } else {
      name = images.resolveName(chat, args.session)
    }

    const wants = Array.isArray(args.steps) || args.undo != null || args.undo_all === true || args.close === true
    if (!name) {
      if (!wants && out.length) return out.join('\n')
      const list = images.sessionsOf(chat)
      return out.concat(list.length ? `Name the image to work on with session: ${list.map((s) => s.name).join(', ')}.` : 'No image is open. Open one with path.').join('\n')
    }

    if (args.undo != null || args.undo_all === true) {
      const r = await images.undoSteps(chat, name, args.undo_all === true ? 'all' : Math.max(1, Number(args.undo) || 1), Array.isArray(args.steps) ? undefined : opts)
      out.push(r.message, `Now ${r.w}×${r.h}. ${stepsLine(r.steps)}`, r.summary ?? '')
      if (!Array.isArray(args.steps)) show(r.preview)
    }

    if (Array.isArray(args.steps) && args.steps.length) {
      const r = await images.runSteps(chat, name, args.steps, opts)
      out.push(...r.lines)
      if (r.failed) out.push(r.failed)
      out.push(`Now ${r.w}×${r.h}. ${stepsLine(r.steps)}`, r.summary ?? '')
      show(r.preview)
      if (r.preview?.note) out.push(`Preview: ${r.preview.note}.`)
      if (!opts && ctx.vision === false && args.preview !== false) out.push('(No preview: the loaded model cannot be shown images; the numbers above are what there is.)')
    } else if (Array.isArray(args.steps)) {
      out.push('steps was empty, so nothing was applied.')
    }

    if (args.close === true) {
      await images.closeImage(chat, name)
      out.push(`Closed "${name}".`)
    } else if (args.zoom != null && !Array.isArray(args.steps) && args.undo == null) {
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

export const imageTools: Tool[] = [imageTool, imageExport]
