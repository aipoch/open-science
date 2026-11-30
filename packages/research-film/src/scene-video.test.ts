import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { adaptNativeScene, buildExhibitTour, inspectSceneAdapter } from './scene-adapter.js'
import { authorResearchFilmSource, createResearchFilmAuthor } from './authoring.js'
import { generateResearchVideoInWorker } from './generation.js'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { strFromU8, unzipSync } from 'fflate'
import {
  buildSceneVideoPlayer,
  parseSceneVideoTour,
  prepareSceneVideoNarration,
  sceneWorldSchema
} from './scene-video.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const tour = {
  title: 'Wave tank',
  titleLines: ['Wave tank'],
  series: 'Open Science',
  duration: 16,
  narration: [{ at: 3, text: 'Follow the wave.', captionLines: ['Follow the', 'wave.'] }],
  shots: [
    {
      at: 0,
      title: 'Overview',
      treatment: 'close',
      start: { eye: [1, 2, 3], aim: [0, 0, 0], fov: 40 },
      finish: { eye: [1, 2, 3], aim: [0, 0, 0], fov: 40 }
    }
  ]
}

it('validates camera track timing and references before sampling', () => {
  const shot = { ...tour.shots[0]!, cameraTrack: 'orbit' }
  const tracked = (times: number[], name = 'orbit'): unknown => ({
    ...tour,
    shots: [{ ...shot, cameraTrack: name }],
    cameraTracks: { orbit: times.map((at) => ({ ...shot.start, at })) }
  })
  expect(parseSceneVideoTour(tracked([0, tour.duration])).shots[0]?.cameraTrack).toBe('orbit')
  for (const times of [
    [1, 1],
    [2, 1],
    [0, tour.duration + 1],
    [0, Infinity]
  ]) {
    expect(() => parseSceneVideoTour(tracked(times))).toThrow()
  }
  expect(() => parseSceneVideoTour(tracked([0, 1], 'constructor'))).toThrow(/valid camera track/)
})

it('validates scene tours and produces word timings without Python tooling', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scene-video-'))
  roots.push(root)
  const result = await prepareSceneVideoNarration({
    tour: parseSceneVideoTour(tour),
    synthesizer: {
      identity: 'test',
      synthesize: async () => ({
        samples: new Float32Array(48_000 / 2),
        sampleRate: 48_000,
        wordEdges: [0, 0.2, 0.32, 0.5]
      })
    },
    outputDirectory: join(root, 'voice'),
    signal: new AbortController().signal
  })
  expect(result.captions).toEqual([
    [
      ['Follow', 3, 3.2],
      ['the', 3.2, 3.32]
    ],
    [['wave.', 3.32, 3.5]]
  ])
  expect(() =>
    parseSceneVideoTour({
      ...tour,
      narration: [{ at: 0, text: 'Follow the wave.', role: 'signoff' }]
    })
  ).toThrow(/signoff/)
  expect(() =>
    parseSceneVideoTour({ ...tour, shots: [{ ...tour.shots[0], productionCreditAt: 900 }] })
  ).toThrow(/credit/)
  const longTour = parseSceneVideoTour({
    ...tour,
    duration: 600,
    narration: [...tour.narration, { at: 599, text: 'Science, Open to All', role: 'signoff' }]
  })
  await expect(
    prepareSceneVideoNarration({
      tour: longTour,
      outputDirectory: join(root, 'long'),
      signal: new AbortController().signal,
      synthesizer: {
        identity: 'test',
        synthesize: async () => ({
          samples: new Float32Array(240),
          sampleRate: 24000,
          wordEdges: [0, 0.003, 0.006, 0.01]
        })
      }
    })
  ).rejects.toThrow(/ten minutes/)
  expect(result.mix.subarray(0, 44).toString('ascii')).toContain('RIFF')
})

it('extends the authored action interval when the synthesized voice overruns its cue', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scene-clock-'))
  roots.push(root)
  const result = await prepareSceneVideoNarration({
    tour: parseSceneVideoTour({
      ...tour,
      duration: 5,
      narration: [
        { at: 1, text: 'Rise' },
        { at: 2, text: 'Observe' }
      ]
    }),
    synthesizer: {
      identity: 'test',
      synthesize: async () => ({
        samples: new Float32Array(48_000),
        sampleRate: 24_000,
        wordEdges: [0, 2]
      })
    },
    outputDirectory: join(root, 'voice'),
    signal: new AbortController().signal
  })
  expect(result.clock).toEqual([
    [1, 1],
    [2, 3]
  ])
  expect(result.captions).toEqual([[['Rise', 1, 3]], [['Observe', 3, 5]]])
  expect(result.mix.readUInt32LE(40)).toBe(6 * 24_000 * 2)
})

it('reuses verified scene speech on retry and rebuilds damaged audio', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scene-retry-'))
  roots.push(root)
  const specPath = join(root, 'tour.json')
  await writeFile(specPath, JSON.stringify(tour))
  await writeFile(join(root, 'scene.html'), '<canvas></canvas>')
  await writeFile(
    join(root, 'session.json'),
    JSON.stringify({ messages: [], sessionTitle: 'Study', project: 'test', provenance: {} })
  )
  const synthesize = vi.fn(async () => ({
    sampleRate: 24000,
    samples: new Float32Array(12000),
    wordEdges: [0, 0.2, 0.32, 0.5]
  }))
  for (const expectedCalls of [1, 1, 2]) {
    if (expectedCalls === 2) await writeFile(join(root, 'speech', 'voice', 'mix.wav'), 'damaged')
    const temporaryDirectory = await mkdtemp(join(root, 'attempt-'))
    await generateResearchVideoInWorker(
      {
        specPath,
        temporaryDirectory,
        engineDirectory: root,
        modelDirectory: root,
        mode: 'scene-video',
        retainNarration: true,
        outputDirectory: join(temporaryDirectory, 'output')
      },
      () => {},
      [{ identity: 'test', synthesize }]
    )
    expect(synthesize).toHaveBeenCalledTimes(expectedCalls)
  }
})

it('builds a self-contained scene player and source archive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scene-player-'))
  roots.push(root)
  await writeFile(join(root, 'tour.json'), JSON.stringify(tour))
  // Native lab geometry can already have its own producer-supplied frame controller.
  const scene = `<head></head><canvas></canvas><script>
const stations = []; const PANELS = {}; PANELS.viewer = {};
function draw() { renderer.render(scene, camera) }
window.__lab.ready = true;
window.addEventListener('message', ({ data }) => {
  if (data.kind === 'tour-frame') { draw(); parent.postMessage({ kind: 'tour-painted', seq: data.seq }, '*') }
});
parent.postMessage({ kind: 'tour-ready' }, '*');
</script>`
  expect(inspectSceneAdapter(scene)?.kind).toBe('panels')
  await writeFile(join(root, 'scene.html'), scene)
  const result = await buildSceneVideoPlayer({
    tourPath: join(root, 'tour.json'),
    scenePath: join(root, 'scene.html'),
    mix: Buffer.alloc(48),
    captions: [
      [
        ['Follow', 0, 0.2],
        ['the', 0.2, 0.3],
        ['wave.', 0.3, 0.5]
      ]
    ],
    outputDirectory: join(root, 'output')
  })
  const player = await readFile(result.playerPath, 'utf8')
  expect(player).toContain('Live 3D scene')
  expect(player).toContain('@layer properties')
  expect(player).toContain('background: #f4f4f4')
  expect(player).not.toContain('id="wordmark"')
  expect(player.match(/<path [^>]+data-phase="/gu)).toHaveLength(84)
  const sources = unzipSync(await readFile(result.sourcePath))
  expect(strFromU8(sources['scene.html']!)).toBe(scene)
})

it('binds the native viewer after its assets load and keeps embedded source text intact', async () => {
  const embedded = JSON.stringify('window.__lab.ready = true;')
  const html = `<head></head><script type="application/json">${embedded}</script>
<script>const stations = []; PANELS.compare = {}; renderer.render(scene, camera);
    window.__lab.ready = true;
  loop();
})();</script>`
  const adapter = inspectSceneAdapter(html)!
  expect(adapter.exhibits).toEqual(['compare'])
  const adapted = await adaptNativeScene(html)
  expect(adapted).toContain(embedded)
  expect(adapted).toContain('window.__lab.ready = true;update(0);')
  expect(adapted).not.toContain('  loop();')
  const plan = {
    title: 'Comparison',
    opening: 'What changes?',
    stops: [{ exhibit: 'compare', title: 'Overlay', narration: 'The traces overlap.' }]
  }
  const tour = parseSceneVideoTour(buildExhibitTour(plan, adapter.exhibits))
  expect(tour.shots[1].exhibit).toBe('compare')
  const control = {
    exhibit: 'compare',
    title: 'Compare the structures',
    narration: 'Switch to the side-by-side view.'
  }
  const demonstrated = buildExhibitTour(plan, adapter.exhibits, control)
  expect(demonstrated.shots[1]).toMatchObject({ title: control.title, demonstrate: true })
  expect(demonstrated.narration[1].text).toBe(control.narration)
  expect(tour.narration.at(-1)?.role).toBe('signoff')
  expect(() => buildExhibitTour(plan, ['other'])).toThrow(/exact exhibit/)
})

it('authors scene geometry from Session messages without an input file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'session-world-'))
  roots.push(directory)
  const label = '</script>Orbit'
  const world = [
    { kind: 'ring', center: [0, 0, 0], axis: [0, 1, 0], radius: 1, color: '#428789', label }
  ]
  const source = {
    sessionTitle: 'Orbit',
    project: 'p',
    messages: [{ id: 'm', i: 0, role: 'agent', md: 'A ring', artifactIds: [] }],
    provenance: {
      projectId: 'p',
      sessionId: 's',
      mode: 'scene-video' as const,
      sourceClaimsIndependentlyVerified: false
    }
  }
  await authorResearchFilmSource({
    source,
    directory,
    signal: new AbortController().signal,
    author: {
      writeScreenplay: async () => {
        throw new Error('Unexpected screenplay')
      },
      writeSceneTour: async (_source, _signal, correction) => {
        if (!correction) return JSON.stringify(tour)
        expect(correction.error).toContain('final signoff cue')
        return JSON.stringify({
          ...tour,
          narration: [...tour.narration, { at: 11, role: 'signoff' }]
        })
      },
      writeSceneWorld: async (input, storyboard, _signal, correction) => {
        expect(storyboard.narration.at(-1)?.role).toBe('signoff')
        expect(input.messages).toEqual(source.messages)
        if (!correction)
          return JSON.stringify({
            world: world.map((item) => ({
              ...item,
              motion: { from: 2, to: 99, offset: [1, 0, 0] }
            }))
          })
        expect(correction.error).toContain('within the tour duration')
        return JSON.stringify({
          world: world.map((item) => ({ ...item, motion: { from: 2, to: 4, offset: [1, 0, 0] } }))
        })
      }
    }
  })
  const html = await readFile(join(directory, 'scene.html'), 'utf8')
  expect(html).toContain('\\u003c/script>Orbit')
  expect(html).not.toContain(label)
})

it('anchors an illustrated reflection to a supported Session observation and its narrated cue', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'session-reflection-'))
  roots.push(directory)
  const evidence = 'Raising the gate reflects the wave upstream.'
  const source = {
    sessionTitle: 'Tank',
    project: 'p',
    messages: [{ id: 'm', i: 0, role: 'agent', md: evidence, artifactIds: [] }],
    provenance: {
      projectId: 'p',
      sessionId: 's',
      mode: 'scene-video' as const,
      sourceClaimsIndependentlyVerified: false
    }
  }
  const replies = [
    {
      ...tour,
      narration: [
        { at: 3, text: evidence },
        { at: 11, role: 'signoff' }
      ]
    },
    { kind: 'wave-reflection', evidence }
  ]
  const author = createResearchFilmAuthor(async () => {
    const reply = replies.shift()
    if (!reply) throw new Error('Unexpected extra model call')
    return JSON.stringify(reply)
  })
  await authorResearchFilmSource({
    source,
    directory,
    author,
    signal: new AbortController().signal
  })
  expect(replies).toHaveLength(0)
  expect(await readFile(join(directory, 'scene.html'), 'utf8')).toContain(
    '[{"kind":"wave-reflection","at":3}]'
  )

  const fixed = {
    kind: 'sphere',
    center: [0, 0, 0],
    axis: [0, 0, 0],
    radius: 1,
    color: '#225577',
    motion: { from: -1, to: 0, offset: [0, 0, 0] }
  }
  const fallback = createResearchFilmAuthor(async (_source, prompt) => {
    expect(prompt).toContain('single world array')
    return JSON.stringify({ world: [fixed] })
  })
  const ordinary = await fallback.writeSceneWorld!(
    {
      ...source,
      messages: [
        { ...source.messages[0], md: 'The wave did not reflect upstream when raising the gate.' }
      ]
    },
    parseSceneVideoTour({ ...tour, narration: [{ at: 3, text: evidence }] }),
    new AbortController().signal
  )
  expect(sceneWorldSchema.parse(JSON.parse(ordinary)).world[0].motion).toBeNull()
})
