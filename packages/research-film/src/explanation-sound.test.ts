import { expect, it } from 'vitest'
import { mixExplanationSound } from './explanation-sound.js'
import { buildVideoTimeline } from './timeline.js'

it('reproduces the opening impact, sustained bed and branded musical close from panel cues', () => {
  const timeline = buildVideoTimeline(
    {
      scenes: [
        {
          id: 'intro',
          msg: 0,
          lines: [{ caption: 'A first impression.' }],
          panels: [{ type: 'title' }]
        },
        {
          id: 'outro',
          role: 'outro',
          msg: 0,
          lines: [{ caption: 'The result.' }, { caption: 'Closing credits.' }],
          panels: [{ type: 'end_card', at: '1' }]
        }
      ]
    },
    {},
    true
  )
  const rate = 8000
  const render = (): Float32Array => {
    const stereo = new Float32Array(Math.ceil(timeline.duration * rate) * 2)
    mixExplanationSound(stereo, timeline, rate)
    return stereo
  }
  const mix = render()
  expect(Buffer.from(render().buffer).equals(Buffer.from(mix.buffer))).toBe(true)
  const peak = (start: number, end: number): number =>
    Math.max(...mix.subarray(Math.round(start * rate) * 2, Math.round(end * rate) * 2))
  expect(peak(0, 0.08)).toBeGreaterThan(0.1)
  const closing = timeline.scenes[1].start + timeline.scenes[1].panels[0].t_in
  expect(peak(closing + 0.15, closing + 0.4)).toBeGreaterThan(0.12)
  expect(peak(closing + 2.6, closing + 2.9)).toBeGreaterThan(0.001)
  expect(
    mix.every((x, i) => Number.isFinite(x) && Math.abs(x) < 0.891 && x === mix[i - (i % 2)])
  ).toBe(true)
})
