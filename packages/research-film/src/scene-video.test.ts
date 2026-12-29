import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import {
  adaptNativeScene,
  buildExhibitTour,
  inspectSceneAdapter,
  sceneCover
} from './scene-adapter.js'
import { sceneSessionExchange, sceneSessionRows } from './scene-session.js'
import {
  authorResearchFilmSource,
  createResearchFilmAuthor,
  generateResearchFilm
} from './authoring.js'
import { generateResearchVideoInWorker } from './generation.js'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runInNewContext } from 'node:vm'
import { researchFilmResources } from './resources.js'
import { afterEach, expect, it, vi } from 'vitest'
import { strFromU8, unzipSync } from 'fflate'
import {
  buildSceneVideoPlayer,
  parseSceneVideoTour,
  prepareSceneVideoNarration,
  sceneWorldSchema,
  sceneBookendColors
} from './scene-video.js'

const roots: string[] = []
it('chooses the detail view from the shape, viewing space and foreground exhibits', async () => {
  const script = await readFile(
    join(researchFilmResources().sceneDirectory, 'native-camera.js'),
    'utf8'
  )
  type Point = { x: number; y: number; z: number }
  const orbit = runInNewContext(script + '\nfilmDetailOrbit') as (
    points: Point[],
    blockers: (Point & { radius: number })[],
    distance: number,
    pitch: number,
    accepts?: (x: number, y: number, z: number) => boolean
  ) => number[] | null
  const sheet = [-1, 0, 1].flatMap((x) => [-1, 0, 1].map((y) => ({ x, y, z: 0 })))
  const edgeOn = sheet.map(({ x, y }) => ({ x: 0, y, z: x }))
  expect(orbit(sheet, [], 8, 0)).toBeNull()
  for (const side of [-1, 1]) {
    const turned = sheet.map(({ x, y }) => ({ x: 0.5 * x, y, z: -side * 0.866 * x }))
    expect(Math.sign(orbit(turned, [], 8, 0)![0]!)).toBe(side)
  }
  const reversed = sheet.map((p) => ({ ...p, facing: { x: 0, y: 0, z: -1 } }))
  expect(orbit(reversed, [], 8, 0)?.[2]).toBeLessThan(-0.7)
  expect(orbit(edgeOn, [], 8, 0, (x) => x > 0)?.[0]).toBeGreaterThan(0.7)
  expect(orbit(edgeOn, [], 8, 0, (x) => x < 0)?.[0]).toBeLessThan(-0.7)
  expect(orbit(edgeOn, [], 8, 0, () => false)).toBeNull()
  // A foreground sphere hides the default view. Orbit to reveal the same sheet.
  const moved = orbit(sheet, [{ x: -0.35, y: 0, z: 3, radius: 1.5 }], 8, 0)
  expect(moved?.[0]).toBeGreaterThan(0)
  expect(orbit([{ x: 0, y: 0, z: 0 }], [], 8, 0)).toBeNull()
})

it('recognizes an unnamed room shell by its footprint and exhibit heights', async () => {
  const script = await readFile(
    join(researchFilmResources().sceneDirectory, 'native-room.js'),
    'utf8'
  )
  type Point = { x: number; y: number; z: number }
  type Mesh = { isMesh: boolean; visible: boolean; min: Point; max: Point }
  const slab = (half: number, y: number): Mesh => ({
    isMesh: true,
    visible: true,
    min: { x: -half, y, z: -half },
    max: { x: half, y: y + 0.1, z: half }
  })
  const detect = runInNewContext(script + '\nfilmRoomSlabs') as (
    group: { traverse: (visit: (m: Mesh) => void) => void },
    bounds: { x0: number; x1: number; z0: number; z1: number },
    heights: number[],
    measure: (m: Mesh) => Mesh
  ) => { floor?: Mesh; roof?: Mesh }
  const floor = slab(4, 0),
    roof = slab(4, 3)
  const exteriorGround = slab(20, -1),
    tabletop = slab(1, 2)
  const meshes = [exteriorGround, tabletop, floor]
  const detectRoom = (): ReturnType<typeof detect> =>
    detect(
      { traverse: (visit) => meshes.forEach(visit) },
      { x0: -4, x1: 4, z0: -4, z1: 4 },
      [1.2],
      (mesh) => mesh
    )
  expect(detectRoom()).toEqual({ floor, roof: undefined })
  meshes.push(roof)
  expect(detectRoom()).toEqual({ floor, roof })
})

it('waits for both canvas dimensions and resumes the same scene frame', async () => {
  const canvas = { clientWidth: 0, clientHeight: 0 }
  let resize: () => void = () => {}
  const postMessage = vi.fn()
  const disconnect = vi.fn()
  const observe = vi.fn()
  const bridge = await readFile(
    join(researchFilmResources().sceneDirectory, 'canvas-size.js'),
    'utf8'
  )
  const wait = runInNewContext(bridge + '\nwaitForFilmCanvas', {
    parent: { postMessage },
    ResizeObserver: class {
      constructor(callback: () => void) {
        resize = callback
      }
      observe = observe
      disconnect = disconnect
    }
  }) as (element: typeof canvas, seq: number) => Promise<void> | undefined

  const pending = wait(canvas, 7)
  expect(observe).toHaveBeenCalledWith(canvas)
  expect(postMessage).toHaveBeenCalledWith({ kind: 'tour-waiting-for-size', seq: 7 }, '*')
  canvas.clientWidth = 639
  resize()
  expect(disconnect).not.toHaveBeenCalled()
  canvas.clientHeight = 582
  resize()
  await pending
  expect(disconnect).toHaveBeenCalledOnce()
  expect(postMessage).toHaveBeenLastCalledWith({ kind: 'tour-size-restored', seq: 7 }, '*')
  expect(wait(canvas, 8)).toBeUndefined()
  expect(observe).toHaveBeenCalledOnce()
})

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

it('derives the opening and closing palette from the scene, honoring an authored contrast mode', () => {
  expect(sceneBookendColors({ sceneColor: '#0A141D' })).toEqual({
    mode: 'dark',
    opening: '#0f1318',
    closing: '#171c22'
  })
  expect(sceneBookendColors({ sceneColor: '#e8c5af' }).mode).toBe('light')
  expect(sceneBookendColors({ sceneColor: '#e8c5af', mode: 'dark' }).mode).toBe('dark')
  expect(sceneBookendColors({ sceneColor: '#143925' }).opening).not.toBe(
    sceneBookendColors({ sceneColor: '#0A141D' }).opening
  )
})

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
  expect(() => parseSceneVideoTour({ ...tour, narration: [{ at: 3, text: '中文旁白' }] })).toThrow(
    'Research films require English captions and narration for the audio track.'
  )
  expect(() =>
    parseSceneVideoTour({
      ...tour,
      narration: [{ at: 3, text: 'Follow the wave.', captionLines: ['中文字幕'] }]
    })
  ).toThrow('Research films require English captions and narration for the audio track.')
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
  expect(result.captionCueIndices).toEqual([0, 1])
  expect(result.mix.readUInt32LE(40)).toBe(6 * 24_000 * 2)
})

it('carries optional Chinese scene captions alongside English word timings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scene-video-bilingual-'))
  roots.push(root)
  const result = await prepareSceneVideoNarration({
    tour: parseSceneVideoTour({
      ...tour,
      narration: [
        {
          at: 3,
          text: 'Follow the wave.',
          captionLines: ['Follow the wave.'],
          captionLinesZh: ['跟随波浪。']
        }
      ]
    }),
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
  expect(result.captions.flat().map(([word]) => word)).toEqual(['Follow', 'the', 'wave.'])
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
  for (const [attempt, expectedCalls] of [2, 2, 4].entries()) {
    const translation = `第${attempt + 1}次。`
    const translatedCue = attempt % 2
    await writeFile(
      specPath,
      JSON.stringify({
        ...tour,
        narration: [3, 3.25].map((at, index) => ({
          ...tour.narration[0],
          at,
          ...(index === translatedCue && { captionLinesZh: [translation] })
        }))
      })
    )
    if (attempt === 2) await writeFile(join(root, 'speech', 'voice', 'mix.wav'), 'damaged')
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
    const bundle = unzipSync(await readFile(join(temporaryDirectory, 'output/sources.zip')))
    expect(
      JSON.parse(strFromU8(bundle['captions.json'])).map(
        (phrase: { textZh: string }) => phrase.textZh
      )
    ).toEqual(
      translatedCue === 0
        ? [translation, translation, undefined, undefined]
        : [undefined, undefined, translation, translation]
    )
    const timing = JSON.parse(await readFile(join(root, 'speech', 'voice', 'timing.json'), 'utf8'))
    expect(timing.captionCueIndices).toEqual([0, 0, 1, 1])
  }
})

it('keeps the language marker and paired static subtitles in the scene player', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scene-static-subtitles-'))
  roots.push(root)
  const tourPath = join(root, 'tour.json'),
    scenePath = join(root, 'scene.html')
  await writeFile(scenePath, '<canvas></canvas>')
  await writeFile(
    tourPath,
    JSON.stringify({
      ...tour,
      narration: [{ at: 1, text: '水位上升。', auxCaptionLines: ['The water rises.'] }]
    })
  )
  const result = await buildSceneVideoPlayer({
    tourPath,
    scenePath,
    languagePlan: { spoken: 'zh', auxiliary: 'en' },
    mix: Buffer.alloc(48),
    captions: [],
    segments: [{ cue: 0, start: 1, end: 3 }],
    outputDirectory: join(root, 'output')
  })
  const html = await readFile(result.playerPath, 'utf8')
  expect(html.slice(0, 128)).toMatch(
    /^<!doctype html><!--open-science-film-language:zh:en-->\s*<html lang="zh">/
  )
  const bundle = unzipSync(await readFile(result.sourcePath))
  expect(JSON.parse(strFromU8(bundle['captions.json']))).toEqual([
    { start: 1, end: 3, text: '水位上升。', auxCaption: 'The water rises.' }
  ])
})

it('associates subtitles only with phrases inside the owning playback window', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scene-cue-subtitles-'))
  roots.push(root)
  const tourPath = join(root, 'tour.json'),
    scenePath = join(root, 'scene.html')
  await writeFile(scenePath, '<canvas></canvas>')
  await writeFile(
    tourPath,
    JSON.stringify({
      ...tour,
      narration: [
        { at: 1, text: 'Rise.', captionLinesZh: ['上升。'] },
        { at: 2, text: 'Hold.' },
        { at: 4, text: 'Fall.', captionLinesZh: ['下降。'] }
      ]
    })
  )
  const result = await buildSceneVideoPlayer({
    tourPath,
    scenePath,
    mix: Buffer.alloc(48),
    clock: [
      [1, 1],
      [2, 3]
    ],
    captions: [[['Rise.', 1, 3]], [['Hold.', 3, 4]], [['Hold.', 4.999995, 5]], [['Fall.', 5, 6]]],
    outputDirectory: join(root, 'output')
  })
  const expected = [
    { words: [['Rise.', 1, 3]], textZh: '上升。' },
    [['Hold.', 3, 4]],
    [['Hold.', 4.999995, 5]],
    { words: [['Fall.', 5, 6]], textZh: '下降。' }
  ]
  const bundle = unzipSync(await readFile(result.sourcePath))
  expect(JSON.parse(strFromU8(bundle['captions.json']))).toEqual(expected)
  const html = await readFile(result.playerPath, 'utf8')
  expect(html.slice(0, 128)).toMatch(/^<!doctype html>\s*<html lang="en">/)
  expect(JSON.parse(html.match(/const assets = (\{[^\n]+\});?\n/)![1]!).captions).toEqual(expected)
})

it('keeps the native translation for an omitted interaction in a bilingual plan but not an English-only plan', () => {
  const interaction = {
    exhibit: 'compare',
    title: 'Compare',
    narration: 'Compare both traces.',
    narrationZh: '对比两条曲线。'
  }
  const plan = {
    opening: 'The curves overlap.',
    stops: [{ exhibit: 'overlay', title: 'Overlay', narration: 'Inspect the overlay.' }]
  }
  for (const bilingual of [true, false]) {
    const film = buildExhibitTour(
      bilingual ? { ...plan, openingZh: '曲线重合。' } : plan,
      ['overlay', 'compare'],
      interaction
    )
    const cue = film.narration.find((c) => c.text === interaction.narration)
    expect(cue).toBeDefined()
    expect(cue?.captionLinesZh).toEqual(bilingual ? [interaction.narrationZh] : undefined)
  }
})

it('builds a self-contained scene player and source archive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scene-player-'))
  roots.push(root)
  const brandedTour = {
    ...tour,
    narration: [...tour.narration, { at: 11, text: 'Science, Open to All', role: 'signoff' }]
  }
  await writeFile(join(root, 'tour.json'), JSON.stringify(brandedTour))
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
  expect(player).toMatch(/<div id="opening">\s*<div id="openingBrand">/)
  for (const name of ['Open-Science', 'AIPOCH'])
    expect(player).toContain(`alt="${name}" src="data:image/svg+xml;base64,`)
  const ending = JSON.parse(player.match(/const assets = (\{[^\n]+\});?\n/)![1]!).ending
  expect(ending.note.from).toBeCloseTo(ending.address.at + 0.32)
  expect(ending.note.to).toBeCloseTo(ending.note.from + 0.45)
  expect(ending.brandAt + ending.note.to).toBeLessThan(ending.end)
  expect(player).toContain('id="closingNote"')
  expect(player).toMatch(/Screenshot &amp; send to\s+your AI agent/)
  expect(player).toContain('href="https://aipoch.com/open-science/Open-Science-Install.md"')
  expect(player.match(/<path [^>]+data-phase="/gu)).toHaveLength(84)
  const sources = unzipSync(await readFile(result.sourcePath))
  expect(strFromU8(sources['scene.html']!)).toBe(scene)
  await writeFile(
    join(root, 'tour.json'),
    JSON.stringify({
      ...brandedTour,
      shots: brandedTour.shots.map((shot) => ({ ...shot, exhibit: 'viewer' }))
    })
  )
  const exhibitFilm = await buildSceneVideoPlayer({
    tourPath: join(root, 'tour.json'),
    scenePath: join(root, 'scene.html'),
    mix: Buffer.alloc(48),
    captions: [],
    outputDirectory: join(root, 'exhibit')
  })
  const adapted = unzipSync(await readFile(exhibitFilm.sourcePath))
  expect(strFromU8(adapted['scene.html']!)).toBe(await adaptNativeScene(scene))
})

it.each(['', '<!doctype html>\n<!-- scene -->\n<html lang="en">'])(
  'installs the native tour before a scene script with an implicit head (%j)',
  async (preamble) => {
    const script = `<script>const stations = []; PANELS.compare = {}; renderer.render(scene, camera);
    window.__lab.ready = true;
    const example = "<head>";
    </script>`
    const adapted = await adaptNativeScene(preamble + script)
    expect(adapted?.startsWith(preamble + '<style>')).toBe(true)
    expect(adapted).toContain('const example = "<head>";')
    const definition = adapted!.indexOf('window.attachNativeFilmTour =')
    expect(definition).toBeGreaterThan(-1)
    expect(definition).toBeLessThan(adapted!.indexOf('window.attachNativeFilmTour({scene'))
  }
)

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

it('binds both native projection operations even when the source changes its private names', async () => {
  const source = `<head></head><script>
const item={object_id:"relief"},interactables=[];
function activate(entry){ui.openFigure({onProject:()=>{later=()=>raiseMap(entry),ui.close()}})}
function advance(dt){let geometry=current.h;current.t=clamp(current.t+current.dir*dt/2,0,1)}
function openView(){ui.openHolo({})}
window.__lab={scene:room,objs:items},requestAnimationFrame(draw),setTimeout(()=>{try{lab.selfTests.interaction=true}catch{}},50)
</script>`
  const complete = await adaptNativeScene(source)
  expect(complete).toContain('if (!current) raiseMap(entry)')
  expect(complete).toContain('current.t=0; advance(0)')
  const incomplete = await adaptNativeScene(source.replace('ui.openHolo(', 'ui.openFigure('))
  expect(incomplete).toContain('window.attachNativeFilmTour({...window.__lab})')
  expect(incomplete).not.toContain('if (!current) raiseMap(entry)')
})

it.each([false, true])(
  'keeps timing validation during scene subtitle fallback (invalid: %s)',
  async (invalid) => {
    const directory = await mkdtemp(join(tmpdir(), 'tour-fallback-'))
    roots.push(directory)
    const writeSceneTour = vi.fn().mockResolvedValue(
      JSON.stringify({
        ...tour,
        narration: [
          { at: 1, text: 'Start.', auxCaptionLines: ['开始。'] },
          { at: invalid ? 1 : 4, text: 'Next.', auxCaptionLines: [] },
          { at: 11, role: 'signoff' }
        ]
      })
    )
    const draft = authorResearchFilmSource({
      directory,
      source: {
        sessionTitle: 'Orbit',
        project: 'p',
        messages: [],
        languagePlan: { spoken: 'en', auxiliary: 'zh' },
        provenance: {
          projectId: 'p',
          sessionId: 's',
          mode: 'scene-video',
          sourceClaimsIndependentlyVerified: false
        }
      },
      signal: new AbortController().signal,
      author: {
        writeScreenplay: vi.fn(),
        writeSceneTour,
        writeSceneWorld: async () =>
          JSON.stringify({
            world: [
              { kind: 'sphere', center: [0, 0, 0], axis: [0, 1, 0], radius: 1, color: '#428789' }
            ]
          })
      }
    })
    if (invalid) await expect(draft).rejects.toThrow(/narration times/)
    else {
      const result = await draft
      expect(result.subtitleFallback).toBe(true)
      expect(await readFile(result.specPath, 'utf8')).not.toMatch(/auxCaptionLines|captionLinesZh/)
    }
    expect(writeSceneTour).toHaveBeenCalledTimes(2)
  }
)

it('uses the reported conversation language for a scene without a separate language request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'scene-auto-'))
  roots.push(directory)
  const writeSceneTour = vi.fn().mockResolvedValue(
    JSON.stringify({
      ...tour,
      conversationLanguage: 'fr',
      narration: [
        { at: 1, text: 'Start.', auxCaptionLines: ['Début.'] },
        { at: 11, role: 'signoff' }
      ]
    })
  )
  const result = await authorResearchFilmSource({
    directory,
    source: {
      sessionTitle: 'Orbit',
      project: 'p',
      messages: [],
      subtitleLocale: 'zh',
      languagePlan: { spoken: 'en' },
      provenance: {
        projectId: 'p',
        sessionId: 's',
        mode: 'scene-video',
        sourceClaimsIndependentlyVerified: false
      }
    },
    signal: new AbortController().signal,
    author: {
      writeScreenplay: vi.fn(),
      writeSceneTour,
      writeSceneWorld: async () =>
        JSON.stringify({
          world: [
            { kind: 'sphere', center: [0, 0, 0], axis: [0, 1, 0], radius: 1, color: '#428789' }
          ]
        })
    }
  })
  expect(result.languagePlan).toEqual({ spoken: 'en', auxiliary: 'fr' })
  expect(writeSceneTour).toHaveBeenCalledOnce()
  expect(result.sceneTour).not.toHaveProperty('conversationLanguage')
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

it('repairs a missing body subtitle in a Chinese water-tank tour, without requiring a signoff translation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tank-zh-'))
  roots.push(directory)
  const source = {
    sessionTitle: 'Tank',
    project: 'p',
    messages: [
      { id: 'm', i: 0, role: 'user', md: '水位从二十厘米升到二十五厘米。', artifactIds: [] }
    ],
    provenance: {
      projectId: 'p',
      sessionId: 's',
      mode: 'scene-video' as const,
      sourceClaimsIndependentlyVerified: false
    }
  }
  const draft = { ...tour, narration: [...tour.narration, { at: 12, role: 'signoff' }] }
  const fixed = {
    ...draft,
    narration: [{ ...tour.narration[0], captionLinesZh: ['观察水面。'] }, draft.narration[1]]
  }
  const writeSceneTour = vi
    .fn()
    .mockResolvedValueOnce(JSON.stringify(draft))
    .mockResolvedValueOnce(JSON.stringify(fixed))
  const result = await authorResearchFilmSource({
    directory,
    source,
    signal: new AbortController().signal,
    author: {
      writeSceneTour,
      writeScreenplay: vi.fn(),
      writeSceneWorld: async () =>
        JSON.stringify({
          world: [
            { kind: 'sphere', center: [0, 0, 0], axis: [0, 1, 0], radius: 1, color: '#0099ff' }
          ]
        })
    }
  })
  expect(writeSceneTour).toHaveBeenCalledTimes(2)
  expect(writeSceneTour.mock.calls[1][2].error).toContain('narration[0].captionLinesZh')
  expect(result.sceneTour?.narration[0].captionLinesZh).toEqual(['观察水面。'])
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

const glacierSession = {
  sessionTitle: 'Glacier retreat',
  project: 'Ice study',
  messages: [
    ['user', 'First question'],
    ['assistant', 'Discarded estimate'],
    ['user', 'How do the **melt fronts** compare?'],
    ['user', 'Internal application event'],
    ['agent', 'The two fronts retreat together. See [map](file:///private/source). <img src=x>'],
    ['user', 'Unrelated follow-up']
  ].map(([role, md], i) => ({
    i,
    id: 'm' + i,
    role: role!,
    md: md!,
    artifactIds: [],
    workspaceVisible: i !== 3
  })),
  scene: { filename: 'ice.html', artifactId: 'ice', size: 1, exhibits: ['front'] },
  provenance: {
    projectId: 'p',
    sessionId: 's',
    mode: 'scene-video' as const,
    sourceClaimsIndependentlyVerified: false
  }
}

it('shows the actual question paired with the selected answer, with inert formatted excerpts', () => {
  const html = sceneSessionExchange(glacierSession, {
    messageId: 'm4',
    text: 'The two fronts retreat together.',
    questionText: '**melt fronts**'
  })
  expect(html).toMatch(
    /data-film-role="user" data-message-id="m2".*<strong>melt fronts<\/strong>.*data-film-role="assistant" data-message-id="m4"/s
  )
  expect(html).toContain('The two fronts retreat together.')
  expect(html).not.toMatch(
    /How do the|compare\?|See |img src|Internal application event|Unrelated follow-up|Discarded estimate|file:\/\/\/private/
  )
  expect(sceneSessionExchange(glacierSession)).toBe('')
  expect(() =>
    sceneSessionExchange(glacierSession, { messageId: 'm4', text: 'Discarded estimate' })
  ).toThrow(/verbatim/)
  expect(() =>
    sceneSessionExchange(glacierSession, {
      messageId: 'm4',
      text: 'The two fronts retreat together.',
      questionText: 'First question'
    })
  ).toThrow(/paired/)
  const markup = sceneSessionExchange(glacierSession, {
    messageId: 'm4',
    text: 'See [map](file:///private/source). <img src=x>'
  })
  expect(markup).toContain('&lt;img src=x&gt;')
  expect(markup).not.toMatch(/file:\/\/\/private|<img|data-film-role="user"/)
})

it('renders visible turns in order, including upload-only messages and a final human reply', () => {
  const messages = [
    ...glacierSession.messages,
    {
      i: 6,
      id: 'upload',
      role: 'user',
      md: '',
      workspaceAttachments: ['Map & key.png'],
      artifactIds: []
    },
    { i: 7, id: 'sys', role: 'system', md: 'Control data', artifactIds: [] },
    {
      i: 8,
      id: 'last',
      role: 'user',
      md: '**Please** keep the formatting I typed.',
      artifactIds: []
    }
  ]
  const source = { ...glacierSession, messages }
  const rows = sceneSessionRows(source)
  expect(rows.map((row) => row.id)).toEqual(['m0', 'm1', 'm2', 'm4', 'm5', 'upload', 'last'])
  const html = sceneSessionExchange(source, undefined, rows)
  expect(html).toContain('Map &amp; key.png')
  expect(html).toContain('**Please** keep the formatting I typed.')
  expect(html).toContain('The two fronts retreat together. See map.')
  expect(html).not.toMatch(/Internal application event|Control data|file:\/\/|<img/)
})

it('distinguishes scene actions, native panel controls, and evidence that needs a reading panel', () => {
  const excerpt = {
    messageId: glacierSession.messages[4]!.id,
    text: 'The two fronts retreat together.'
  }
  const description = 'Reading history: both fronts retreat together.'
  const source = {
    ...glacierSession,
    scene: {
      ...glacierSession.scene,
      study: [
        {
          exhibit: 'front',
          description,
          hasPanel: true,
          actions: [
            {
              id: 'drag',
              label: 'Drag marker',
              before: 'up',
              after: 'down',
              surface: 'scene' as const
            },
            {
              id: 'history',
              label: 'Show history',
              before: 'week',
              after: 'month',
              surface: 'panel' as const
            }
          ]
        }
      ]
    }
  }
  const view = { exhibit: 'front', title: 'Front', narration: 'Follow the front.' }
  const plan = {
    opening: 'Enter the ice studio.',
    excerpt,
    stops: [
      view,
      { ...view, action: 'drag' },
      { ...view, action: 'history' },
      { ...view, panelExcerpt: 'both fronts retreat together' }
    ]
  }
  const build = (p: unknown): ReturnType<typeof buildExhibitTour> =>
    buildExhibitTour(p, ['front'], undefined, source)
  const result = build(plan)
  expect(result).not.toHaveProperty('excerpt')
  expect(result.shots[1]).not.toHaveProperty('panelExcerpt')
  expect(result.shots[2]).toMatchObject({ actionSurface: 'scene', demonstrate: true })
  expect(result.shots[3]).toMatchObject({ actionSurface: 'panel', demonstrate: true })
  expect(result.shots[4]?.panelExcerpt).toBe('both fronts retreat together')
  expect(result.soundCues?.filter((cue) => cue.sound === 'pin')).toHaveLength(2)
  const wrong = {
    ...plan,
    stops: [...plan.stops, { ...view, panelExcerpt: 'an invented measurement' }]
  }
  expect(() => build(wrong)).toThrow(/exact passage/)
})

it('chooses a verified transformation from the live exhibits and respects a quoted filming request', () => {
  const readout = { id: 'history', label: 'Read log', before: 'week', after: 'month' }
  const relief = {
    id: 'lift',
    label: 'Raise the relief',
    before: 'Contours',
    after: 'Raised terrain',
    effect: 'geometry' as const,
    surface: 'scene' as const
  }
  const comparison = {
    id: 'compare',
    label: 'Compare maps',
    before: 'One map',
    after: 'Two maps',
    effect: 'view' as const,
    visualChange: 0.18,
    surface: 'panel' as const
  }
  const request = { messageId: 'focus', text: 'Please film only the history log.' }
  const source = {
    ...glacierSession,
    messages: [
      ...glacierSession.messages,
      { ...glacierSession.messages[0]!, id: request.messageId, md: request.text }
    ],
    scene: {
      ...glacierSession.scene,
      study: [
        { exhibit: 'front', description: 'History', actions: [readout, comparison] },
        { exhibit: 'terrain', description: 'Relief', actions: [relief] }
      ]
    }
  }
  const stop = { exhibit: 'front', action: 'history', title: 'History', narration: 'Read the log.' }
  const plan = {
    opening: 'Visit the ice studio.',
    excerpt: { messageId: 'm4', text: 'The two fronts retreat together.' },
    stops: [stop]
  }
  const build = (draft: unknown): ReturnType<typeof buildExhibitTour> =>
    buildExhibitTour(draft, ['front'], undefined, source)
  expect(() => build(plan)).toThrow(/terrain \/ lift/)
  expect(() => build({ ...plan, stops: [{ ...stop, action: 'compare' }] })).toThrow(
    /terrain \/ lift/
  )
  expect(() => build({ ...plan, requestedFocus: { ...request, messageId: 'missing' } })).toThrow(
    /verified visual change/
  )
  expect(build({ ...plan, requestedFocus: request }).shots[1]?.action).toBe('history')
  const chosen = build({ ...plan, stops: [{ ...stop, exhibit: 'terrain', action: 'lift' }] })
  expect(chosen.shots[1]).toMatchObject({
    exhibit: 'terrain',
    actionSurface: 'scene',
    demonstrate: true
  })
  expect(chosen.shots[1]).not.toHaveProperty('panelExcerpt')
  source.scene.study.pop()
  expect(() => build(plan)).toThrow(/front \/ compare/)
  expect(build({ ...plan, stops: [{ ...stop, action: 'compare' }] }).shots[1]?.actionSurface).toBe(
    'panel'
  )
})

it('uses the inspected scene name for both kinds of tour, even when the draft proposes a different headline', () => {
  const source = {
    ...glacierSession,
    scene: { ...glacierSession.scene, title: 'Ice & Melt Observatory' }
  }
  const native = buildExhibitTour(
    {
      title: 'Why does the ice retreat?',
      opening: 'Enter the observatory to explore the ice front.',
      stops: [
        {
          exhibit: 'front',
          title: 'Front station',
          narration: 'Move the slider to trace the edge.'
        }
      ]
    },
    ['front'],
    undefined,
    source
  )
  const generic = parseSceneVideoTour(
    { ...tour, shots: [{ ...tour.shots[0], treatment: 'open' }] },
    source.scene
  )
  for (const result of [native, generic]) {
    expect(result.title).toBe('Ice & Melt Observatory')
    expect(result.titleLines).toEqual(['Ice & Melt Observatory'])
    expect(result.series).toBe('3D Studio')
    expect(result.shots[0].title).toBe(result.title)
  }
  expect(sceneCover(glacierSession.scene).title).toBe('ice')
  const longName = 'Ice front '.repeat(20).trim()
  expect(sceneCover({ ...source.scene, title: longName })).toMatchObject({ titleLines: [longName] })
  expect(sceneCover({ ...source.scene, title: longName }).title.length).toBeLessThanOrEqual(160)
})

it.each([
  { treatment: 'middle', firstLine: 'Enter the ice studio.', problem: 'open shot' },
  { treatment: 'open', firstLine: 'Why does the ice retreat?', problem: 'Introduce the 3D space' }
])(
  'corrects a walkthrough opening that misses the scene introduction ($problem)',
  async ({ treatment, firstLine, problem }) => {
    const directory = await mkdtemp(join(tmpdir(), 'scene-cover-'))
    roots.push(directory)
    const study = {
      ...glacierSession,
      scene: { ...glacierSession.scene, exhibits: [], title: 'Ice studio' }
    }
    const generate = vi.fn(async (_source, _signal, correction) => {
      if (correction) expect(correction.error).toContain(problem)
      return JSON.stringify({
        ...tour,
        title: 'An editorial headline',
        excerpt: { messageId: 'invented', text: 'A model-chosen passage' },
        shots: [
          { ...tour.shots[0], treatment: correction ? 'open' : treatment },
          { ...tour.shots[0], at: 8, treatment: 'close' }
        ],
        narration: [
          { at: 0.4, text: correction ? 'Enter the ice studio.' : firstLine },
          { at: 8.3, role: 'signoff', text: 'Science, Open to All' }
        ]
      })
    })
    const film = await authorResearchFilmSource({
      source: study,
      directory,
      signal: new AbortController().signal,
      author: {
        writeScreenplay: async () => {
          throw Error('Unexpected screenplay')
        },
        writeSceneTour: generate
      }
    })
    expect(generate).toHaveBeenCalledTimes(2)
    expect(film.sceneTour?.titleLines).toEqual(['Ice studio'])
    expect(film.sceneTour?.workspaceChat).toBe('session')
    expect(film.sceneTour?.excerpt).toBeUndefined()
  }
)

it('exports only the selected exchange in the player and source archive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scene-shared-excerpt-'))
  roots.push(root)
  const text = 'Both glaciers exposed the same bedrock.'
  const questionText = 'What changed?'
  const session = {
    ...glacierSession,
    messages: glacierSession.messages.map((m) => {
      if (m.id === 'm4')
        return { ...m, md: 'PRIVATE_BEFORE '.repeat(900) + text + ' PRIVATE_AFTER' }
      if (m.id === 'm2') return { ...m, md: 'PRIVATE_QUESTION ' + questionText }
      return m
    })
  }
  await writeFile(join(root, 'scene.html'), '<canvas></canvas>')
  await writeFile(
    join(root, 'tour.json'),
    JSON.stringify({ ...tour, excerpt: { messageId: 'm4', text, questionText } })
  )
  const film = await buildSceneVideoPlayer({
    tourPath: join(root, 'tour.json'),
    scenePath: join(root, 'scene.html'),
    session,
    mix: Buffer.alloc(48),
    captions: [],
    outputDirectory: join(root, 'output')
  })
  const player = await readFile(film.playerPath, 'utf8')
  const archive = unzipSync(await readFile(film.sourcePath))
  expect(player).toContain(text)
  expect(player).toContain(questionText)
  expect(strFromU8(archive['tour.json']!)).toContain(text)
  for (const content of [
    player,
    ...Object.values(archive).map((bytes) => Buffer.from(bytes).toString())
  ])
    expect(content).not.toMatch(
      /PRIVATE_(BEFORE|AFTER|QUESTION)|Discarded estimate|Unrelated follow-up/
    )
})

it.each([
  { durations: [48], extensionReason: undefined, expected: 48 },
  { durations: [121, 52], extensionReason: undefined, expected: 52 },
  {
    durations: [65],
    extensionReason: 'A second view distinguishes seasonal melt from permanent retreat.',
    expected: 65
  },
  {
    durations: [80, 72],
    extensionReason: 'A second view distinguishes seasonal melt from permanent retreat.',
    expected: null
  }
])(
  'checks measured scene duration before publishing ($durations)',
  async ({ durations, extensionReason, expected }) => {
    const directory = await mkdtemp(join(tmpdir(), 'scene-editorial-check-'))
    roots.push(directory)
    const plan = {
      title: 'Ice in retreat',
      opening: 'Follow the ice front.',
      extensionReason,
      stops: [
        { exhibit: 'front', title: 'Spring melt', narration: 'Both fronts retreat together.' }
      ]
    }
    const author: import('./authoring.js').ResearchFilmAuthor = {
      writeScreenplay: async () => {
        throw Error('Unexpected screenplay')
      },
      writeSceneTour: vi.fn(async (_source, _signal, correction) => {
        if (correction) {
          expect(correction.draft).toBe(JSON.stringify(plan))
          expect(correction.error).toContain('voiced preview measured')
        }
        return JSON.stringify(plan)
      })
    }
    let builds = 0
    const run = generateResearchFilm({
      source: glacierSession,
      directory,
      author,
      modelRevision: 'test',
      modelDirectory: directory,
      engineDirectory: directory,
      signal: new AbortController().signal,
      generate: async ({ outputDirectory }) => ({
        duration: durations[builds++]!,
        playerPath: join(outputDirectory, 'player.html'),
        sourcePath: join(outputDirectory, 'sources.zip'),
        preparationMs: 0
      })
    })
    if (expected === null) await expect(run).rejects.toThrow(/still runs 72 seconds/)
    else expect((await run).duration).toBe(expected)
    expect(builds).toBe(durations.length)
    expect(author.writeSceneTour).toHaveBeenCalledTimes(durations.length)
  }
)

it('rejects an all-English Mandarin track without rejecting a standalone English cue in a mixed track', () => {
  const plan = { spoken: 'zh' as const }
  const local = { localKokoro: true }
  expect(() => parseSceneVideoTour(tour, undefined, plan, local)).toThrow(/selected language/)
  expect(() =>
    parseSceneVideoTour(
      { ...tour, narration: [...tour.narration, { at: 6, text: '水位上升。' }] },
      undefined,
      plan,
      local
    )
  ).not.toThrow()
  expect(() => parseSceneVideoTour(tour, undefined, plan)).not.toThrow()
})
