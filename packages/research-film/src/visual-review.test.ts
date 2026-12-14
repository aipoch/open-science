import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import { researchFilmResources } from './resources.js'
import { filmVisualCheckSchema } from './visual-review.js'
import sharp from 'sharp'
import { verifySceneOpeningBrand } from './opening-brand-review.js'

it('loads the desktop opening review before its native decoder is available', async () => {
  vi.resetModules()
  vi.doMock('sharp', () => {
    throw new Error('No sharp in the Electron application archive')
  })
  try {
    const review = await import('./opening-brand-review.js')
    expect(typeof review.verifySceneOpeningBrand).toBe('function')
  } finally {
    vi.doUnmock('sharp')
    vi.resetModules()
  }
})

it('checks canvas content independently of its panel and requires a visible end card', async () => {
  const visible = { checkVisibility: () => true, getBoundingClientRect: () => ({ width: 200 }) }
  const signature = vi.fn(() => ({ ink: 0 }))
  const frames = vi.fn()
  const animation = {
    scene: 'result',
    id: 'result:anims/result.js',
    box: visible,
    signature,
    W: 600,
    H: 400,
    diag: {
      opaqueOutline: false,
      errors: [] as string[],
      textHits: [] as { key: string; t: number; depth: number }[],
      outside: [] as { what: string; by: number; t: number }[],
      cardSpill: []
    }
  }
  const player = {
    DATA: {
      timeline: {
        scenes: [
          { id: 'result', start: 0, dur: 6, panels: [{ type: 'animation', t_in: 0 }] },
          { id: 'outro', start: 6, dur: 5, panels: [{ type: 'end_card', t_in: 0 }] }
        ]
      }
    },
    __anims: [animation],
    __seek: frames,
    __checkCaptions: () => [],
    __layout: () => ({
      missingMarks: [],
      W: 1920,
      H: 1080,
      boxes: [{ id: 'panel:result:0:animation', rect: [100, 100, 600, 400], overflow: [] }]
    }),
    __checkFilm: (): unknown => undefined
  }
  const cards = vi.fn<() => unknown[]>(() => [])
  runInNewContext(
    await readFile(join(researchFilmResources().stageDirectory, 'js/visual-check.js'), 'utf8'),
    {
      window: player,
      document: { querySelectorAll: cards },
      getComputedStyle: () => ({ opacity: '1' })
    }
  )
  const inspect = (): ReturnType<typeof filmVisualCheckSchema.parse> =>
    filmVisualCheckSchema.parse(player.__checkFilm())
  expect(inspect().issues.map((i) => [i.scene, i.renderFailure, i.message])).toEqual([
    ['result', true, expect.stringContaining('draws nothing')],
    ['outro', undefined, expect.stringContaining('end card')]
  ])
  expect(frames.mock.calls.length).toBeGreaterThan(15)
  cards.mockReturnValue([
    { ...visible, querySelector: () => ({ ...visible, tagName: 'IMG', naturalWidth: 200 }) }
  ])
  signature.mockReturnValue({ ink: 40 })
  animation.diag.textHits.push({ key: 'FINISH / Intermediate visits', t: 1.25, depth: 11 })
  expect(inspect().issues).toEqual([
    {
      scene: 'result',
      script: 'anims/result.js',
      textLayout: true,
      message: expect.stringMatching(/FINISH \/ Intermediate visits.*11 px.*600×400 px/)
    }
  ])
  animation.diag.textHits.length = 0
  expect(inspect().issues).toEqual([])
  animation.diag.errors.push('Cannot read drawing coordinates')
  expect(inspect().issues).toEqual([
    expect.objectContaining({
      renderFailure: true,
      script: 'anims/result.js',
      message: expect.stringContaining('Cannot read drawing coordinates')
    })
  ])
  // Ordinary drawing warnings must not crowd a clipped label out of the report.
  animation.diag.errors.push(...Array.from({ length: 70 }, (_, i) => 'Drawing error ' + i))
  animation.diag.outside.push({ what: 'text "Total"', by: 9, t: 1.5 })
  expect(inspect().issues[0]).toMatchObject({
    script: 'anims/result.js',
    cardOverflow: true,
    textLayout: true,
    message: expect.stringContaining('text "Total"')
  })
  animation.diag.opaqueOutline = true
  expect(inspect().issues.slice(0, 2)).toContainEqual({
    scene: 'result',
    script: 'anims/result.js',
    renderFailure: true,
    opaqueOutline: true,
    textLayout: false,
    message: expect.stringContaining('stroke-only')
  })
})

it.each([
  {
    name: 'contrasting light artwork on a dark scene',
    ink: 245,
    hiddenPartner: false,
    accepted: true
  },
  { name: 'dark artwork on a dark scene', ink: 20, hiddenPartner: false, accepted: false },
  { name: 'a transparent partner asset', ink: 245, hiddenPartner: true, accepted: false }
])('checks opening brand pixels for $name', async ({ ink, hiddenPartner, accepted }) => {
  const boxes = [
    { x: 16, y: 14, width: 80, height: 12 },
    { x: 102, y: 14, width: 1, height: 12 },
    { x: 110, y: 14, width: 32, height: 12 }
  ]
  let hidden = false
  const check = verifySceneOpeningBrand(
    1,
    { width: 480, height: 270 },
    async (script) => {
      if (script.includes('setAttribute')) hidden = true
      if (script.includes('removeAttribute')) hidden = false
      return boxes
    },
    async (box) => {
      const value = hidden || (hiddenPartner && box.x === 110) ? 15 : ink
      return sharp({
        create: {
          width: box.width,
          height: box.height,
          channels: 3,
          background: { r: value, g: value, b: value }
        }
      })
        .png()
        .toBuffer()
    }
  )
  if (accepted) await expect(check).resolves.toBeUndefined()
  else await expect(check).rejects.toThrow(hiddenPartner ? 'AIPOCH' : 'Open-Science')
  expect(hidden).toBe(false)
})
