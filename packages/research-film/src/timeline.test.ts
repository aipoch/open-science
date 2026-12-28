import { describe, expect, it } from 'vitest'
import { buildVideoTimeline, resolveVideoCue, type VideoSpec } from './timeline.js'
it('uses the whole recorded interval for static subtitles and no word anchors', () => {
  const timeline = buildVideoTimeline(
    {
      languagePlan: { spoken: 'zh', auxiliary: 'en' },
      scenes: [
        {
          id: 's',
          msg: 0,
          panels: [],
          lines: [{ caption: '水位上升。', auxCaption: 'The water level rises.' }]
        }
      ]
    },
    { s_0: { duration: 2.5, words: [] } }
  )
  for (const cues of Object.values(timeline.captions))
    expect(cues).toEqual([
      { start: 0.3, end: 2.8, text: '水位上升。', auxCaption: 'The water level rises.', words: [] }
    ])
  expect(resolveVideoCue('0:word+0.2', timeline.scenes[0])).toBeCloseTo(0.5)
})
const spec: VideoSpec = {
  scenes: [
    {
      id: 'claim',
      msg: 0,
      lines: [{ caption: 'Heat needs 4.687 square metres.' }],
      panels: [{ type: 'stats', items: [{ value: '4.687', label: 'area', at: '0:4.687' }] }]
    }
  ]
}
const voices = {
  claim_0: {
    duration: 3,
    words: [
      [0, 0.4],
      [0.4, 0.8],
      [0.8, 1.6],
      [1.6, 2.3],
      [2.3, 3]
    ] as Array<[number, number]>
  }
}
describe('research video timeline', () => {
  it('supplies a finite background veil when authoring omits it and preserves explicit levels', () => {
    expect(buildVideoTimeline(spec, voices).scenes[0].veil).toBe(0.6)
    for (const veil of [0, 0.8, 1])
      expect(
        buildVideoTimeline({ scenes: [{ ...spec.scenes[0], veil }] }, voices).scenes[0].veil
      ).toBe(veil)
    for (const veil of [-1, 2, NaN, Infinity, '0.6'])
      expect(() => buildVideoTimeline({ scenes: [{ ...spec.scenes[0], veil }] }, voices)).toThrow(
        'Scene veil'
      )
  })
  it('gives the ending its own space and time to finish the logo animation', () => {
    const story = {
      scenes: [
        {
          ...spec.scenes[0],
          role: 'outro',
          panels: [...spec.scenes[0].panels, { type: 'end_card', at: 'end-0.1' }]
        }
      ]
    }
    const {
      scenes: [scene]
    } = buildVideoTimeline(story, voices)
    const [report, card] = scene.panels
    expect(report.t_out).toBe(card.occ_from)
    expect(card.t_in).toBe(card.occ_from)
    expect(scene.dur - card.t_in).toBeCloseTo(5)
  })
  it('retains shared phrase timings from Style 01 while rejecting an unrelated overlap', () => {
    const shared = structuredClone(voices)
    shared.claim_0.words[2] = [...shared.claim_0.words[1]]
    const aligned = buildVideoTimeline(spec, shared).scenes[0].lines[0].words
    expect(aligned[2].slice(1)).toEqual(aligned[1].slice(1))
    shared.claim_0.words[2][0] += 0.1
    expect(() => buildVideoTimeline(spec, shared)).toThrow('non-monotonic')
  })

  it('pins quantitative reveals to the corresponding spoken caption word', () => {
    const result = buildVideoTimeline(spec, voices)
    expect(result.duration).toBe(5.3)
    expect(result.frames).toBe(159)
    expect(result.scenes[0].panels[0].items?.[0].t_in).toBe(1.1)
    expect(resolveVideoCue('0.end+0.2', result.scenes[0])).toBeCloseTo(3.5)
    expect(result.captions['16x9'][0].words[2]).toEqual(['4.687', 1.1, 1.9])
  })
  it('requires voice for production and makes estimation opt-in', () => {
    expect(() => buildVideoTimeline(spec, {})).toThrow('Missing narration')
    expect(buildVideoTimeline(spec, {}, true).scenes[0].lines[0].voiced).toBe(false)
  })
  it('keeps hyphenated cue words distinct from positive and negative timing offsets', () => {
    const scene = buildVideoTimeline(
      {
        scenes: [
          {
            ...spec.scenes[0],
            panels: [],
            lines: [{ caption: 'Compare 2-opt with nearest-neighbor.' }]
          }
        ]
      },
      {},
      true
    ).scenes[0]
    const start = scene.lines[0].words[1][1]
    expect(resolveVideoCue('0:2-opt', scene)).toBe(start)
    expect(resolveVideoCue('0:2-opt-0.2', scene)).toBeCloseTo(start - 0.2)
    expect(resolveVideoCue('0:nearest-neighbor+0.1', scene)).toBeCloseTo(
      scene.lines[0].words[3][1] + 0.1
    )
  })
  it('rejects unknown cues and invalid measured alignment', () => {
    const result = buildVideoTimeline(spec, voices)
    expect(() => resolveVideoCue('0:3.191', result.scenes[0])).toThrow('not found')
    expect(() => resolveVideoCue('end.end', result.scenes[0])).toThrow('Invalid end')
    expect(() => buildVideoTimeline(spec, { claim_0: { duration: 3, words: [[0, 3]] } })).toThrow(
      'word count'
    )
    expect(() =>
      buildVideoTimeline(spec, { claim_0: { ...voices.claim_0, duration: NaN } })
    ).toThrow('duration')
  })
  it('does not mutate sources and rejects duplicate identities', () => {
    const before = structuredClone(spec)
    buildVideoTimeline(spec, voices)
    expect(spec).toEqual(before)
    expect(() => buildVideoTimeline({ scenes: [...spec.scenes, ...spec.scenes] }, voices)).toThrow(
      'duplicate'
    )
  })
})

it('fits panel windows and ordered reveals after measured narration gets shorter', () => {
  const spec: VideoSpec = {
    scenes: [
      {
        id: 'result',
        msg: 0,
        lines: [{ caption: 'Short.' }],
        panels: [
          {
            type: 'stats',
            at: 'end+2',
            until: '0-1',
            items: [
              { value: '4', at: 'end+1' },
              { value: '11', at: '0-2' }
            ]
          }
        ]
      },
      { id: 'close', msg: 0, lines: [{ caption: 'Done.' }], panels: [] }
    ]
  }
  const timeline = buildVideoTimeline(spec, {
    result_0: { duration: 0.3, words: [[0, 0.3]] },
    close_0: { duration: 0.3, words: [[0, 0.3]] }
  })
  const scene = timeline.scenes[0]
  const [panel] = scene.panels
  expect(panel.t_in).toBeCloseTo(scene.dur - 0.6)
  expect(panel.t_out).toBeCloseTo(panel.t_in + 0.55)
  expect(panel.items?.map((item) => item.value)).toEqual(['4', '11'])
  expect(panel.items?.map((item) => item.t_in)).toEqual([0.95, 0.95])
})
it('keeps an optional Chinese caption synchronized to the English audio timeline', () => {
  const timeline = buildVideoTimeline(
    {
      scenes: [
        {
          id: 's',
          msg: 0,
          lines: [{ caption: 'The result is uncertain.', captionZh: '结果仍然不确定。' }],
          panels: []
        }
      ]
    },
    {
      s_0: {
        duration: 1,
        words: [
          [0, 0.25],
          [0.25, 0.5],
          [0.5, 0.75],
          [0.75, 1]
        ]
      }
    }
  )
  expect(timeline.captions['16x9'][0]?.captionZh).toBe('结果仍然不确定。')
  expect(timeline.captions['9x16'].every((phrase) => phrase.captionZh === '结果仍然不确定。')).toBe(
    true
  )
})
