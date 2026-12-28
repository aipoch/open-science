import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { unzipSync } from 'fflate'
import { parseReplayCase } from './replay-case.js'
import { authorResearchFilmSource, createResearchFilmAuthor } from './authoring.js'
import { buildReplayPlayer, freezeReplaySource } from './replay-player.js'
import { researchFilmResources } from './resources.js'
import type { ResearchVideoSessionSource } from './source.js'
const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
const source: ResearchVideoSessionSource = {
  sessionTitle: 'Recorded experiment',
  project: 'p',
  messages: [],
  provenance: {
    projectId: 'p',
    sessionId: 's',
    mode: 'operation-replay',
    sourceClaimsIndependentlyVerified: false
  },
  replay: {
    schemaVersion: 1,
    omissions: ['Some historical execution records have no reliable provenance.'],
    events: [
      {
        id: 'm1',
        messageId: 'm1',
        kind: 'human-input',
        title: 'Question',
        text: 'Study rainfall.'
      },
      {
        id: 'm2',
        messageId: 'm2',
        kind: 'application-event',
        title: 'Application event',
        text: '<script>window.compromised=true</script>'
      }
    ]
  }
}
const narration =
  'The user asked about rainfall. The application then supplied context automatically; this record does not establish another human action or a successful analysis.'
const spec = {
  schemaVersion: 1,
  title: 'Evidence',
  scenes: [{ id: 's1', evidenceIds: ['m1', 'm2'], narration }]
}
it('uses human replay evidence and corrects the language once before authoring a bilingual replay', async () => {
  const input = structuredClone(source)
  input.languagePlan = { spoken: 'zh' }
  input.subtitleLocale = 'ja'
  const directory = await mkdtemp(join(tmpdir(), 'replay-language-'))
  roots.push(directory)
  const scene = { id: 's1', evidenceIds: ['m1'], narration: '用户询问了降雨情况。' }
  const translated = { ...scene, auxNarration: 'The user asked about rainfall.' }
  const infer = vi
    .fn()
    .mockResolvedValueOnce(JSON.stringify({ ...spec, conversationLanguage: 'en', scenes: [scene] }))
    .mockResolvedValueOnce(JSON.stringify({ ...spec, scenes: [translated] }))
  const result = await authorResearchFilmSource({
    source: input,
    speech: {
      kind: 'remote-http',
      style: 'audio-speech',
      language: 'zh',
      model: 'test',
      endpoint: 'https://example.test/v1/audio/speech'
    },
    directory,
    author: createResearchFilmAuthor(infer),
    signal: new AbortController().signal
  })
  expect(infer).toHaveBeenCalledTimes(2)
  expect(result.languagePlan).toEqual({ spoken: 'zh', auxiliary: 'en' })
  expect(infer.mock.calls[0][1]).toContain('conversationLanguage')
  expect(infer.mock.calls[0][1]).toContain('Mandarin Chinese')
  expect(infer.mock.calls[1][2].correction.error).toContain('translation')
  expect(JSON.parse(await readFile(join(directory, 'video.json'), 'utf8')).scenes).toEqual([
    translated
  ])
})
it.each([false, true])(
  'falls back without skipping replay reference checks (invalid: %s)',
  async (invalid) => {
    const directory = await mkdtemp(join(tmpdir(), 'replay-fallback-'))
    roots.push(directory)
    const scenes = [
      { id: 's1', evidenceIds: ['m1'], narration: 'Study rainfall.', auxNarration: '研究降雨。' },
      {
        id: 's2',
        evidenceIds: [invalid ? 'bad' : 'm2'],
        narration: 'Application context.',
        auxNarration: ''
      }
    ]
    const writeReplay = vi.fn().mockResolvedValue(JSON.stringify({ ...spec, scenes }))
    const draft = authorResearchFilmSource({
      directory,
      source: { ...source, languagePlan: { spoken: 'en', auxiliary: 'zh' } },
      signal: new AbortController().signal,
      author: { writeScreenplay: vi.fn(), writeReplay }
    })
    if (invalid) await expect(draft).rejects.toThrow(/unknown replay reference/)
    else {
      const result = await draft
      expect(result.subtitleFallback).toBe(true)
      expect(await readFile(result.specPath, 'utf8')).not.toMatch(/auxNarration|narrationZh/)
    }
    expect(writeReplay).toHaveBeenCalledTimes(2)
  }
)
it('rejects invented, duplicated or reversed evidence and executable case fields', () => {
  expect(parseReplayCase(JSON.stringify(spec), source)).toEqual(spec)
  expect(
    parseReplayCase('```json\n' + JSON.stringify(spec) + '\t'.repeat(100_000) + '```', source)
  ).toEqual(spec)
  expect(() =>
    parseReplayCase(JSON.stringify(spec) + '\t'.repeat(100_000) + 'invalid', source)
  ).toThrow(SyntaxError)
  for (const [ids, message] of [
    [['missing'], 'Scene 1, reference 1: unknown replay reference'],
    [['m2', 'm1'], 'Scene 1, reference 2: out-of-order replay reference'],
    [['m1', 'm1'], 'Scene 1, reference 2: duplicate replay reference']
  ] as const)
    expect(() =>
      parseReplayCase(
        JSON.stringify({ ...spec, scenes: [{ ...spec.scenes[0], evidenceIds: ids }] }),
        source
      )
    ).toThrow(message)
  expect(() => parseReplayCase(JSON.stringify({ ...spec, script: 'alert(1)' }), source)).toThrow()
  expect(() => parseReplayCase(JSON.stringify(spec), { ...source, replay: undefined })).toThrow()
  expect(() =>
    parseReplayCase(
      JSON.stringify({ ...spec, scenes: [{ ...spec.scenes[0], narration: '中文旁白' }] }),
      source
    )
  ).toThrow('Research films require English captions and narration for the audio track.')
})

it('preserves an optional Chinese caption while keeping replay narration English', () => {
  const bilingual = {
    ...spec,
    scenes: [{ ...spec.scenes[0], narrationZh: '用户询问了降雨。' }]
  }
  const parsed = parseReplayCase(JSON.stringify(bilingual), source)
  expect(parsed.scenes[0]?.narrationZh).toBe('用户询问了降雨。')
})

it.each(['请分析降雨结果。', '请 compare the water level 结果'])(
  'repairs an English-only replay of %s while preserving the evidence references',
  async (text) => {
    const directory = await mkdtemp(join(tmpdir(), 'replay-zh-'))
    roots.push(directory)
    const input = structuredClone(source)
    input.replay!.events[0].text = text
    const fixed = {
      ...spec,
      scenes: spec.scenes.map((scene) => ({ ...scene, narrationZh: '用户询问了降雨情况。' }))
    }
    const infer = vi
      .fn()
      .mockResolvedValueOnce(JSON.stringify(spec))
      .mockResolvedValueOnce(JSON.stringify(fixed))
    const draft = await authorResearchFilmSource({
      source: input,
      directory,
      signal: new AbortController().signal,
      author: createResearchFilmAuthor(infer)
    })
    expect(infer).toHaveBeenCalledTimes(2)
    expect(infer.mock.calls[0][1]).toContain('This conversation requires bilingual captions.')
    expect(infer.mock.calls[1][2].correction.error).toContain('s1.narrationZh')
    expect(JSON.parse(await readFile(draft.specPath, 'utf8'))).toEqual(fixed)
  }
)
it('provides ordered source positions and identifies the repeated reference when requesting correction', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'replay-authoring-'))
  roots.push(directory)
  const duplicate = {
    ...spec,
    scenes: [
      { id: 's1', evidenceIds: ['m1'], narration: 'The user asked about rainfall.' },
      { id: 's2', evidenceIds: ['m1'], narration: 'The user asked about rainfall.' }
    ]
  }
  const infer = vi
    .fn<Parameters<typeof createResearchFilmAuthor>[0]>()
    .mockResolvedValueOnce(JSON.stringify(duplicate))
    .mockResolvedValueOnce(JSON.stringify(spec))
  const result = await authorResearchFilmSource({
    source,
    directory,
    author: createResearchFilmAuthor(infer),
    signal: new AbortController().signal
  })
  expect(infer).toHaveBeenCalledTimes(2)
  expect(infer.mock.calls[0][2]).toMatchObject({
    source: {
      replay: {
        events: [
          { id: 'm1', position: 1 },
          { id: 'm2', position: 2 }
        ]
      }
    }
  })
  expect(infer.mock.calls[1][2]).toMatchObject({
    correction: {
      draft: JSON.stringify(duplicate),
      error: expect.stringContaining('Scene 2, reference 1: duplicate replay reference')
    }
  })
  expect(JSON.parse(await readFile(result.specPath, 'utf8'))).toEqual(spec)
  expect(source.replay?.events[0]).not.toHaveProperty('position')
})
it('builds an offline seekable player with continuous speech, source identity and safe text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'replay-player-'))
  roots.push(root)
  await mkdir(join(root, 'voice'))
  const imageName = 'a'.repeat(64) + '.png'
  const unselectedImage = Buffer.from('unselected source image')
  const fullSource = structuredClone(source)
  fullSource.languagePlan = { spoken: 'en' }
  fullSource.replay!.events.push({
    id: 'unselected',
    messageId: 'm3',
    kind: 'result',
    title: 'Figure',
    text: 'Recorded image',
    image: imageName
  })
  await mkdir(join(root, 'files'))
  await writeFile(join(root, 'files', imageName), unselectedImage)
  await writeFile(join(root, 'session.json'), JSON.stringify(fullSource))
  await writeFile(join(root, 'video.json'), JSON.stringify(spec))
  const words = narration.split(/\s+/)
  await writeFile(
    join(root, 'voice/timings.json'),
    JSON.stringify({ say: { s1_0: narration }, lines: { s1_0: words.length } })
  )
  await writeFile(
    join(root, 'voice/word-times.json'),
    JSON.stringify({ s1_0: words.map((_, i) => [i, i + 0.8]) })
  )
  await writeFile(join(root, 'voice/s1_0.wav'), 'fixture audio')
  await writeFile(join(root, 'mix.wav'), 'fixture audio')
  const frozen = await freezeReplaySource(
    join(root, 'video.json'),
    join(root, 'frozen'),
    new AbortController().signal
  )
  const result = await buildReplayPlayer({
    specPath: frozen,
    voiceDirectory: join(root, 'voice'),
    mixPath: join(root, 'mix.wav'),
    engineDirectory: researchFilmResources().stageDirectory,
    outputDirectory: join(root, 'output')
  })
  const html = await readFile(result.playerPath, 'utf8')
  expect(html.startsWith('<!doctype html><!--open-science-film-language:en:-->')).toBe(true)
  expect(html).toContain("connect-src 'none'")
  const archive = unzipSync(await readFile(result.sourcePath))
  const timeline = JSON.parse(Buffer.from(archive['timeline.json']).toString())
  expect(timeline.pictures[0].end).toBe(timeline.pictures[1].start)
  expect(Buffer.from(archive['session.json']).toString()).toBe(JSON.stringify(fullSource))
  expect(Buffer.from(archive['files/' + imageName])).toEqual(unselectedImage)
  expect(html).not.toContain(unselectedImage.toString('base64'))
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'https://film.invalid/?render',
    beforeParse(window) {
      Object.defineProperty(window.document, 'fonts', { value: { ready: Promise.resolve() } })
      Object.defineProperty(window.Image.prototype, 'src', {
        set() {
          queueMicrotask(() => this.onload?.())
        }
      })
    }
  })
  try {
    const window = dom.window as unknown as Window & {
      __ready: Promise<unknown>
      __seek(time: number): { scene: string; kind: string }
      __replayState(): { sourceId: string; kind: string }
      compromised?: boolean
    }
    await window.__ready
    expect(window.document.querySelector('.dv-omissions')?.textContent).toContain(
      'historical execution'
    )
    // The stage is absolutely positioned. Preview clipping must not hide export's zero-height root.
    expect(window.getComputedStyle(window.document.getElementById('root')!).overflow).not.toBe(
      'hidden'
    )
    window.__seek(result.duration - 0.1)
    expect(window.__replayState()).toMatchObject({ sourceId: 'm2', kind: 'conversation' })
    expect(window.document.querySelector('.dv-application-event > div')?.textContent).toBe(
      source.replay!.events[1].text
    )
    expect(window.compromised).toBeUndefined()
    window.__seek(0)
    expect(window.document.querySelector('.dv-operation-opening')).not.toBeNull()
    expect(window.document.querySelector('.dv-application-event')).toBeNull()
    window.__seek(timeline.scenes[1].start + 1)
    expect(window.__replayState()).toMatchObject({ sourceId: 'm1', kind: 'prompt' })
  } finally {
    dom.window.close()
  }
  const notifyParent = vi.fn()
  const preview = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'https://film.invalid/',
    beforeParse(window) {
      Object.defineProperty(window.document, 'fonts', { value: { ready: Promise.resolve() } })
      Object.defineProperty(window.Image.prototype, 'src', {
        set() {
          queueMicrotask(() => this.onload?.())
        }
      })
      window.postMessage = notifyParent
    }
  })
  try {
    await (preview.window as unknown as { __ready: Promise<unknown> }).__ready
    expect(notifyParent).toHaveBeenCalledWith(
      { type: 'open-science-research-video-ready', duration: result.duration },
      '*'
    )
    const sceneButtons = [
      ...preview.window.document.querySelectorAll<HTMLButtonElement>('#controls .dv-scene-button')
    ]
    expect(sceneButtons.length).toBe(timeline.scenes.length)
    for (const button of sceneButtons)
      expect(preview.window.getComputedStyle(button).display).not.toBe('none')
  } finally {
    preview.window.close()
  }
  source.replay!.events[0].image = '../private.png'
  await writeFile(join(root, 'session.json'), JSON.stringify(source))
  try {
    await expect(
      freezeReplaySource(join(root, 'video.json'), join(root, 'bad'), new AbortController().signal)
    ).rejects.toThrow('image identity')
  } finally {
    delete source.replay!.events[0].image
  }
})
it('declares the spoken language when replaying a localized session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'replay-lang-'))
  roots.push(root)
  const voiceDirectory = join(root, 'voice')
  await mkdir(voiceDirectory)
  const text = '水位が上がりました。'
  const scene = { id: 's1', evidenceIds: ['m1'], narration: text, auxNarration: 'The water rose.' }
  await writeFile(
    join(root, 'session.json'),
    JSON.stringify({ ...source, languagePlan: { spoken: 'ja', auxiliary: 'en' } })
  )
  await writeFile(join(root, 'video.json'), JSON.stringify({ ...spec, scenes: [scene] }))
  await writeFile(
    join(voiceDirectory, 'timings.json'),
    JSON.stringify({ say: { s1_0: text }, lines: { s1_0: 2 } })
  )
  await writeFile(join(voiceDirectory, 'word-times.json'), JSON.stringify({ s1_0: [] }))
  await writeFile(join(voiceDirectory, 's1_0.wav'), 'fixture audio')
  await writeFile(join(root, 'mix.wav'), 'fixture audio')
  const result = await buildReplayPlayer({
    specPath: join(root, 'video.json'),
    voiceDirectory,
    engineDirectory: researchFilmResources().stageDirectory,
    outputDirectory: join(root, 'output')
  })
  const html = await readFile(result.playerPath, 'utf8')
  expect(html.slice(0, 128)).toMatch(
    /^<!doctype html><!--open-science-film-language:ja:en--><html lang="ja">/
  )
})

it('keeps scene navigation buttons visible and seekable in preview mode', async () => {
  const root = await mkdtemp(join(tmpdir(), 'replay-nav-'))
  roots.push(root)
  await mkdir(join(root, 'voice'))
  const multiSceneSpec = {
    schemaVersion: 1,
    title: 'Multi-scene evidence',
    scenes: [
      { id: 's1', evidenceIds: ['m1'], narration: 'First scene.' },
      { id: 's2', evidenceIds: ['m2'], narration: 'Second scene.' }
    ]
  }
  await writeFile(join(root, 'session.json'), JSON.stringify(source))
  await writeFile(join(root, 'video.json'), JSON.stringify(multiSceneSpec))
  await writeFile(
    join(root, 'voice/timings.json'),
    JSON.stringify({
      say: { s1_0: 'First scene.', s2_0: 'Second scene.' },
      lines: { s1_0: 2, s2_0: 2 }
    })
  )
  await writeFile(
    join(root, 'voice/word-times.json'),
    JSON.stringify({
      s1_0: [
        [0, 0.8],
        [0.9, 1.8]
      ],
      s2_0: [
        [0, 0.8],
        [0.9, 1.8]
      ]
    })
  )
  await writeFile(join(root, 'voice/s1_0.wav'), 'fixture audio')
  await writeFile(join(root, 'voice/s2_0.wav'), 'fixture audio')
  await writeFile(join(root, 'mix.wav'), 'fixture audio')
  const frozen = await freezeReplaySource(
    join(root, 'video.json'),
    join(root, 'frozen'),
    new AbortController().signal
  )
  const result = await buildReplayPlayer({
    specPath: frozen,
    voiceDirectory: join(root, 'voice'),
    mixPath: join(root, 'mix.wav'),
    engineDirectory: researchFilmResources().stageDirectory,
    outputDirectory: join(root, 'output')
  })
  const html = await readFile(result.playerPath, 'utf8')
  const archive = unzipSync(await readFile(result.sourcePath))
  const timeline = JSON.parse(Buffer.from(archive['timeline.json']).toString())
  const preview = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'https://film.invalid/',
    beforeParse(window) {
      Object.defineProperty(window.document, 'fonts', { value: { ready: Promise.resolve() } })
      Object.defineProperty(window.Image.prototype, 'src', {
        set() {
          queueMicrotask(() => this.onload?.())
        }
      })
    }
  })
  try {
    const window = preview.window as unknown as Window & {
      __ready: Promise<unknown>
      __replayState(): { time: number; sourceId: string; kind: string }
    }
    await window.__ready
    expect(window.document.documentElement.lang).toBe('en')
    const buttons = [
      ...window.document.querySelectorAll<HTMLButtonElement>('#controls .dv-scene-button')
    ]
    // JSDOM has no layout engine. Supply the measured height of three wrapped rows.
    const controls = window.document.getElementById('controls')!
    Object.defineProperty(controls, 'offsetHeight', { value: 100 })
    Object.defineProperty(window, 'innerWidth', { value: 640 })
    Object.defineProperty(window, 'innerHeight', { value: 360 })
    window.dispatchEvent(new preview.window.Event('resize'))
    const stageRoot = window.document.getElementById('root')!
    expect(parseFloat(stageRoot.style.height)).toBeCloseTo(220)
    expect(parseFloat(stageRoot.style.width)).toBeCloseTo((220 * 16) / 9)
    expect(buttons.map((b) => b.textContent)).toEqual(
      timeline.scenes.map((scene: { id: string }) => scene.id)
    )
    for (const button of buttons) expect(window.getComputedStyle(button).display).not.toBe('none')
    expect(window.__replayState()).toMatchObject({ kind: 'opening' })
    buttons[2].click()
    const targetStart = Number(timeline.scenes[2].start)
    expect(window.__replayState()).toMatchObject({ sourceId: 'm2', kind: 'conversation' })
    expect(window.__replayState().time).toBeGreaterThanOrEqual(targetStart)
    const scrubber = window.document.querySelector<HTMLInputElement>(
      '#controls input[type="range"]'
    )
    expect(Number(scrubber?.value)).toBeGreaterThanOrEqual(targetStart)
    buttons[1].click()
    expect(window.__replayState()).toMatchObject({ sourceId: 'm1', kind: 'prompt' })
  } finally {
    preview.window.close()
  }
})
