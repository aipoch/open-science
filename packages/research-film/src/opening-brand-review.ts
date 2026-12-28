import type Sharp from 'sharp'
import { z } from 'zod'

const region = z.object({
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive()
})
type Region = z.infer<typeof region>
const labels = ['Open-Science', 'divider', 'AIPOCH'] as const
const linear = Array.from({ length: 256 }, (_, byte) => {
  const value = byte / 255
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
})
function luminance(rgb: Buffer, i: number): number {
  return linear[rgb[i]!]! * 0.2126 + linear[rgb[i + 1]!]! * 0.7152 + linear[rgb[i + 2]!]! * 0.0722
}

// Comparing the same paused scene with and without the lockup includes occlusion, alpha,
// filters and the actual backdrop. A successfully decoded but invisible SVG must fail.
export async function verifySceneOpeningBrand(
  time: number,
  viewport: { width: number; height: number },
  evaluate: (script: string) => Promise<unknown>,
  capture: (region: Region) => Promise<Buffer>,
  imageDecoder?: typeof Sharp
): Promise<void> {
  if (!Number.isFinite(time) || time < 0) throw Error('Invalid opening review time.')
  const paint = 'new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))'
  const boxes = z
    .array(region)
    .length(3)
    .parse(
      await evaluate(`(async () => {
    await window.__seek(${time})
    await ${paint}
    const brand = document.getElementById('openingBrand')
    if (!brand) throw Error('The opening is missing the Open-Science and AIPOCH brand lockup.')
    const parts = [brand.querySelector('img[alt="Open-Science"]'), brand.querySelector('[data-brand-divider]'), brand.querySelector('img[alt="AIPOCH"]')]
    return Promise.all(parts.map(async part => {
      if (!part) throw Error('The opening is missing part of the brand lockup.')
      if (part instanceof HTMLImageElement) await part.decode()
      const r = part.getBoundingClientRect()
      return {x:Math.floor(r.left), y:Math.floor(r.top), width:Math.ceil(r.right)-Math.floor(r.left), height:Math.ceil(r.bottom)-Math.floor(r.top)}
    }))
  })()`)
    )
  const minWidths = [0.12, 0, 0.05]
  for (const [i, box] of boxes.entries()) {
    if (
      box.width < viewport.width * minWidths[i]! ||
      box.height < viewport.height * 0.016 ||
      box.x + box.width > viewport.width / 2 ||
      box.y + box.height > viewport.height / 3 ||
      (i > 0 && box.x < boxes[i - 1]!.x + boxes[i - 1]!.width)
    )
      throw Error('Opening brand placement is invalid: ' + labels[i])
  }
  const sharp = imageDecoder ?? (await import('sharp')).default
  const pixels = async (box: Region): Promise<Buffer> =>
    sharp(await capture(box))
      .resize(box.width, box.height)
      .removeAlpha()
      .toColourspace('srgb')
      .raw()
      .toBuffer()
  const shown: Buffer[] = []
  for (const box of boxes) shown.push(await pixels(box))
  try {
    await evaluate(
      `document.getElementById('openingBrand').setAttribute('data-review-hidden',''); ${paint}`
    )
    for (const [i, box] of boxes.entries()) {
      const before = shown[i]!
      const after = await pixels(box)
      let legible = 0
      for (let p = 0; p < before.length; p += 3) {
        const a = luminance(before, p),
          b = luminance(after, p)
        if ((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5) legible++
      }
      if (legible < box.width * box.height * 0.06)
        throw Error(
          'The opening brand is missing, covered, or has insufficient contrast: ' + labels[i]
        )
    }
  } finally {
    await evaluate(
      `document.getElementById('openingBrand').removeAttribute('data-review-hidden'); ${paint}`
    )
  }
}
