/**
 * Colour spaces. The session works in display-referred sRGB; this converts the pixel values to or
 * from linear light, greyscale, or a wide-gamut working space (Display P3, Rec. 2020) by matrix.
 * Full ICC profile conversion is not done (no CMM); assign_profile only records a name for export.
 */

import { type Img, luma, toLin, toSrgb } from '../pixels'
import { OpError, text } from '../args'
import { type Op, register, alias } from '../catalogue'

// Linear sRGB <-> XYZ, and XYZ <-> other linear RGB working spaces (D65).
const SRGB_TO_XYZ = [0.4124564, 0.3575761, 0.1804375, 0.2126729, 0.7151522, 0.072175, 0.0193339, 0.119192, 0.9503041]
const XYZ_TO_SRGB = [3.2404542, -1.5371385, -0.4985314, -0.969266, 1.8760108, 0.041556, 0.0556434, -0.2040259, 1.0572252]
const XYZ_TO_P3 = [2.4934969, -0.9313836, -0.4027108, -0.8294889, 1.7626641, 0.0236247, 0.0358458, -0.0761724, 0.9568845]
const P3_TO_XYZ = [0.486571, 0.265668, 0.198217, 0.228975, 0.691739, 0.079287, 0.0, 0.045113, 1.043944]
const XYZ_TO_2020 = [1.7166512, -0.3556708, -0.2533663, -0.6666844, 1.6164812, 0.0157685, 0.0176399, -0.0427706, 0.9421031]
const P2020_TO_XYZ = [0.6369580, 0.1446169, 0.1688810, 0.2627002, 0.6779981, 0.0593017, 0.0, 0.0280727, 1.0609851]

function mul(m: number[], r: number, g: number, b: number): [number, number, number] {
  return [m[0] * r + m[1] * g + m[2] * b, m[3] * r + m[4] * g + m[5] * b, m[6] * r + m[7] * g + m[8] * b]
}

const SPACES: Record<string, { toXYZ: number[]; fromXYZ: number[] }> = {
  srgb: { toXYZ: SRGB_TO_XYZ, fromXYZ: XYZ_TO_SRGB },
  'display-p3': { toXYZ: P3_TO_XYZ, fromXYZ: XYZ_TO_P3 },
  p3: { toXYZ: P3_TO_XYZ, fromXYZ: XYZ_TO_P3 },
  rec2020: { toXYZ: P2020_TO_XYZ, fromXYZ: XYZ_TO_2020 },
  '2020': { toXYZ: P2020_TO_XYZ, fromXYZ: XYZ_TO_2020 }
}

const colourSpace: Op = {
  name: 'colour_space',
  group: 'colour',
  summary: 'convert the pixel values between sRGB, linear light, greyscale, or a wide gamut (Display P3, Rec. 2020)',
  params: [
    'to: "linear", "srgb", "grayscale", "display-p3" or "rec2020" (required)',
    'from: the current space, when converting a wide-gamut image back ("srgb")'
  ],
  example: { to: 'linear' },
  run(img, a, ctx) {
    const to = text(a, 'to').toLowerCase().replace(/[\s_]/g, '-')
    if (!to) throw new OpError('colour_space needs to: linear, srgb, grayscale, display-p3 or rec2020')
    if (to === 'linear') { for (let p = 0; p < img.d.length; p += 4) for (let c = 0; c < 3; c++) img.d[p + c] = toLin(img.d[p + c]); ctx.note('colour_space: values are now linear light (undo or convert to srgb before export).'); return }
    if (to === 'srgb') { for (let p = 0; p < img.d.length; p += 4) for (let c = 0; c < 3; c++) img.d[p + c] = toSrgb(img.d[p + c]); ctx.note('colour_space: values are now sRGB-encoded.'); return }
    if (to === 'grayscale' || to === 'greyscale' || to === 'gray' || to === 'grey') { for (let p = 0; p < img.d.length; p += 4) { const g = luma(img.d[p], img.d[p + 1], img.d[p + 2]); img.d[p] = img.d[p + 1] = img.d[p + 2] = g } ctx.note('colour_space: converted to grey.'); return }
    const dst = SPACES[to]
    if (!dst) throw new OpError(`unknown space "${to}"`)
    const from = SPACES[text(a, 'from', 'srgb').toLowerCase().replace(/[\s_]/g, '-')] ?? SPACES.srgb
    for (let p = 0; p < img.d.length; p += 4) {
      const r = toLin(img.d[p])
      const g = toLin(img.d[p + 1])
      const b = toLin(img.d[p + 2])
      const xyz = mul(from.toXYZ, r, g, b)
      const out = mul(dst.fromXYZ, xyz[0], xyz[1], xyz[2])
      for (let c = 0; c < 3; c++) img.d[p + c] = toSrgb(out[c])
    }
    ctx.note(`colour_space: remapped from ${text(a, 'from', 'srgb')} to ${to} gamut. (Values stay sRGB-encoded; ICC profiles are not embedded on export.)`)
  }
}

register([colourSpace])
alias('color_space', 'colour_space')
alias('to_linear', 'colour_space')
alias('to_srgb', 'colour_space')
alias('convert_profile', 'colour_space')
alias('icc', 'colour_space')
