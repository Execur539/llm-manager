# Image toolkit

Tools the agent calls to edit images, so a job like colour correction does not depend on the model
writing slow one-off scripts. Agreed with the owner in an interview on 2026-11-13; this file is the
spec. Build to it. Where something here turns out to matter and was not decided, make the smallest
reasonable choice and say so.

## Decisions

**What it is**
- Agent only. No AI-model features: everything is classic image processing.
- One tool with a massive catalogue of operations, plus scripts the model writes itself.
- Scripts are JavaScript, run in-app, sandboxed, straight on the open image.
- The tool lists operation names; the model looks up an operation's settings when it first needs them.
- CPU, all cores: OpenCV (WebAssembly) plus the app's own code. Never competes with the model for VRAM.

**Working**
- An editing session: the image is opened once and kept in memory; operations stack, with undo;
  nothing is written until export.
- Numbers and a full preview after every step.
- Always full resolution.
- High precision: floating point inside the session, 8 or 16 bits on export.
- Sessions survive restarts, as steps: a reopened session replays them.
- One session can hold several images: layers and text.
- Recipes: a session's steps saved and applied to a whole folder in one call, and to video frame by frame.
- Mid-edit, the model can show options (such as a grid of looks) and wait for the owner's pick.

**Files**
- Opens the common formats, HEIC/AVIF, and 16-bit sources.
- Exports may replace the original, which is kept in the agent's rewind. Usual write permissions.
- Lossless by default; compress only with a reason.
- A JPEG original is saved as a lossless copy beside it; the JPEG is overwritten only when asked.

**What the owner sees**
- Every step's preview under its tool call, and a before/after on export.
- Settings lists saved recipes and image sessions: rename, delete, clear.

## The 132 capabilities

*Colour and tone:* white balance, neutral-point correction, auto white balance, exposure · levels,
curves, brightness & contrast, highlights & shadows · saturation & vibrance, hue shift, per-colour
HSL, colour balance · match to reference, apply LUT, channel mixer, black & white · split toning,
duotone & gradient map, sepia & tint, dehaze · clarity, auto levels & contrast, tone mapping, whites
& blacks · invert, posterize & threshold, selective colour, colour spaces & ICC.

*Measurements:* histogram, colour picker, cast detection, compare to reference · image info,
dominant colours, sharpness measure, noise estimate.

*Geometry:* crop, crop to ratio, resize, rotate & flip · straighten, perspective fix, lens
correction, canvas & padding · auto-trim borders, auto-orient, content-aware resize, tile & split.

*Retouch and effects:* sharpen, blur, denoise, vignette · heal & clone, dust & scratches, red-eye
fix, fringe removal · film grain, glow & bloom, tilt-shift, pixelate & mosaic.

*Masks and transparency:* shape selections, colour range select, magic wand, gradient masks ·
luminosity masks, refine masks, edit through masks, named masks · chroma key, remove plain
background, alpha tools, drop shadow.

*Layers, text and drawing:* blend modes, layer transforms, layer masks, adjustment layers · text
styling, outline & shadow, rotated & curved text, watermark · shapes & lines, fills & gradients,
brush strokes, annotations.

*Several images:* collage & grid, side-by-side compare, HDR merge, image averaging · focus stacking,
panorama stitching, difference map, animated GIF editing.

*Export:* file size target, metadata control, multi-size export, format options.

*Advanced:* smart object select, superpixel regions, edge-aware masks, watershed segmentation ·
content-aware fill, seamless cloning, perspective placement, liquify & mesh warp · variant grids,
learn edit from example, region statistics map, step diff · deblur, descreen & moiré removal,
frequency separation, old photo restoration · dodge & burn, relight, shadow removal, adaptive
equalization · lens blur & bokeh, light effects, displacement maps, detail enhancement · feature
alignment, template matching, line & shape detection, object counting · document scan, vectorize,
contour extraction, morphology · procedural textures, painterly styles, halftone & dithering, colour
quantization.

## Design (settled while building)

- **Two tools, for permissions.** `image` does everything in memory and is read-tier, so editing
  never stops to ask. `image_export` writes files and is write-tier, so it follows the agent's write
  approval and its `path` is checkpointed for rewind like any written file.
- **Many steps per call.** `image` takes a list of operations and returns one set of numbers and one
  preview. Every tool call is a model round trip, and round trips were what made the owner's first
  attempt slow.
- **A solver.** `match_reference` fits white balance, a colour matrix and tone curves to a reference
  image in one call, where the model would otherwise iterate.
- **Measurements suggest the fix** ("greys lean magenta; white_balance tint −8 neutralises it").
- **Pointing aids.** Positions take fractions (0 to 1) and names (`top-left`); a preview can carry a
  labelled grid, and a region can be shown at 100%.
- **Pixels.** Float32 RGBA, stored display-referred (sRGB-encoded, 0 to 1, values outside allowed).
  Operations that are physically about light (exposure, white balance, resizing, blur, blending)
  convert to linear inside.
- **Engine.** A worker thread holds sessions, so no operation blocks the app. ffmpeg decodes to raw
  16-bit and encodes exports. Previews are scaled to at most 1568 px on the long side (what a vision
  projector can use) and encoded as JPEG in the main process.
- **Undo** drops the last step and replays; the decoded original is kept in memory.
- **Storage.** Sessions per conversation in `image_sessions` (steps encrypted when the conversation
  is protected); recipes app-wide in `image_recipes`.

## Build order

1. **First slice (the owner's own use case):** open, colour and tone, measurements, crop / resize /
   rotate / flip / pad, the solver, previews, export with rewind, session storage.
2. Then the catalogue in waves: geometry · retouch and effects · masks · layers and text ·
   multi-image · advanced (OpenCV) · scripts · recipes and video · the Settings list.

Tests are millisecond checks on tiny synthetic images in plain Node (`scripts/image-check.mjs`),
plus one app test for the tool wiring. No long app runs.

## Status

See `src/main/image/catalogue.ts` and `src/main/image/ops/` for the operation registry;
`node scripts/image-check.mjs` checks the lot in a few seconds (256 checks, no app).

**Built (2026-11-14): 121 operations across every group.** The engine is now document-based (a stack of
layers on a canvas, named masks, and animation frames); almost every image is one layer and then the
flattened image is the layer itself, with nothing copied.

- *Engine:* `engine.ts` (layers/masks/frames, undo by replay, region/mask/feather/mix limiting, adjustment
  layers), `blend.ts` (23 blend modes, W3C), `pixels.ts`, `preview.ts` (grid, zoom, before/after, the
  measurement "show" overlay), `io.ts` (ffmpeg decode to 16-bit, still and animated encode), `worker.ts`,
  `service.ts`, `catalogue.ts`, `ops/*`, shared `ops/common.ts` and `ops/font.ts` (a 5×7 built-in font).
- *Colour and tone (31):* white balance, neutral point, auto WB, exposure, levels, curves, brightness &
  contrast, highlights & shadows, whites & blacks, clarity, dehaze, auto levels, tone map, saturation &
  vibrance, hue shift, per-range HSL, colour balance, channel mixer, black & white, split toning, gradient
  map, duotone, sepia, tint, selective colour, invert, posterize, threshold, apply_lut, **match_reference**.
- *Retouch (14):* sharpen, blur (gaussian/motion), denoise, dust & scratches, heal, clone, red-eye, fringe,
  vignette, film grain, glow, tilt-shift, pixelate, drop shadow.
- *Geometry (13):* crop, crop_ratio, resize, rotate, flip, pad, straighten, perspective_fix, lens_correction,
  auto_trim, auto_orient, content_aware_resize (seam carving), tile.
- *Masks (10):* select_shape, select_colour, magic_wand, gradient_mask, luminosity_mask, refine_mask,
  mask_from_alpha, chroma_key, remove_background, alpha. Any colour/retouch/draw step takes `mask: "name"`.
- *Layers (9):* add_layer, adjustment_layer, remove_layer, select_layer, layer (opacity/blend/visibility/
  move/rename), reorder_layer, layer_mask, merge_layers.
- *Text & drawing (6):* text (outline, shadow, wrap, rotate, curve), shape, fill (solid/gradient), stroke,
  arrow, watermark.
- *Several images (7):* collage, side_by_side, average, hdr_merge, focus_stack, panorama, difference_map.
- *Frames (2):* make_animation, frame (select/speed/reverse/add/remove). Pixel ops apply to every frame;
  export to .gif/.webp/.apng writes all frames.
- *Advanced (21):* edge_detect, morphology, colour_quantize, dither, local_threshold, equalize (CLAHE),
  count_objects, template_match, region_statistics, document_scan, restore_photo, deblur, descreen,
  frequency_separation, dodge_burn, relight, shadow_removal, detail_enhance, superpixel, seamless_clone
  (Poisson), content_aware_fill. Plus `script` (per-pixel JS) and `colour_space` (sRGB/linear/grey/P3/2020).
- *Measurements (8):* histogram, pick, cast, compare, dominant, sharpness, noise, info.

**Honest about scope:** the heavy algorithms are solid practical versions, not research-grade — panorama is
translation-aligned (no rotation/parallax), superpixel is SLIC-lite, deblur is iterative unsharp (not true
deconvolution), content_aware_fill is diffusion (seamless_clone from a matching area looks better for
texture), and ICC profiles are not embedded on export. The built-in font is a 5×7 bitmap (small caps).

**Built (2026-12-01): recipes, the Settings list, and the wiring test.** Nothing from the spec is left unbuilt.

- *Recipes:* `save_recipe` (image tool) keeps a session's steps under a name in `image_recipes`; the same name replaces
  it. `apply_recipe` runs one ahead of any steps on the open image. `image_recipe` (write tier) applies one to a folder or
  a video and never replaces the originals: `path` must be somewhere new. Code: `recipe.ts` (listing, naming, video split
  and join, the per-image loop with a stop signal), `recipe-file.ts` (one file through the engine, in the worker),
  service functions beside the session ones.
- *Folders:* images directly in the folder (no subfolders), up to 500, written as lossless PNG unless `format` says
  otherwise. An image whose steps fail is skipped and named; no half-edited file is written.
- *Video:* frames are cut at the video's own rate, edited, and joined as H.264 (CRF 14) with the audio copied. Up to 1500
  frames (about a minute); the scratch frames are near-lossless JPEGs, removed afterwards. Output is .mp4, .mov or .mkv.
  Odd sizes (a crop) are padded to even.
- *Recipe steps are applied as written:* a crop in pixels is the same crop on every image. Said in the tool description.
- *Protected conversations:* their steps stay sealed, and a recipe is kept app-wide in plain text, so saving a recipe
  from a protected conversation is refused (decided here; the spec did not say). Applying a saved recipe there is fine.
- *Settings list:* Settings, "Image editing": recipes (rename, delete) and every stored session (rename, delete, clear all).
  A protected conversation's session shows only its name: no conversation title, path or step count. Renaming a session
  changes its id (made from chat id and name), so the open copy is dropped and reopens from its steps.
- *Tests:* `scripts/image-check.mjs` (256 checks, now part of `npm test`) covers folders, video (made with ffmpeg's test
  source), stopping, and the database side through the real service; the e2e scenario `imageTool` runs the tool through the
  mock model and checks the Settings list.
