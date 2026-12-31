import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import {
  authorResearchFilmSource,
  createResearchFilmAuthor,
  generateResearchFilm
} from './authoring.js'
import { buildVideoTimeline, type VideoPanel } from './timeline.js'
import { parseResearchVideoScreenplay } from './screenplay.js'
import { FILM_CLOSING_LINE } from './script-review.js'
import { ResearchFilmOutputLimitError } from './authoring-correction.js'
import type { ResearchVideoStep } from './progress.js'
import { RESEARCH_FILM_ENGLISH_NARRATION_REQUIRED } from './narration-language.js'
import {
  needsChineseFilmCaptions,
  narrationUnits,
  resolveFilmLanguagePlan,
  validateFilmLine,
  RESEARCH_FILM_CHINESE_CAPTION_REQUIRED
} from './narration-language.js'

const source = {
  sessionTitle: 'Evidence',
  project: 'p',
  messages: [
    { i: 0, id: 'm', role: 'assistant', md: 'Evidence remains uncertain.', artifactIds: [] }
  ],
  provenance: { projectId: 'p', sessionId: 's', sourceClaimsIndependentlyVerified: false }
}
const spec = {
  version: 1,
  case: 'evidence',
  title: 'Evidence',
  session: 'session.json',
  scenes: [
    {
      id: 'hook',
      role: 'hook',
      msg: 0,
      lines: [
        { caption: 'Is the evidence clear?' },
        { caption: 'An Open-Science agent checks the result.' }
      ],
      panels: [
        {
          type: 'title',
          text: 'Is the **evidence**|clear?',
          context: { label: 'Session', text: 'Evidence remains uncertain.' },
          note: 'Checked in Open-Science'
        },
        { type: 'animation', script: 'anims/hook.js', use: ['anims/shared.js'], size: 'band' }
      ]
    },
    {
      id: 'result',
      role: 'result',
      msg: 0,
      lines: [{ caption: 'The result is uncertain.' }],
      panels: [
        { type: 'animation', script: 'anims/result.js', use: ['anims/shared.js'] },
        { type: 'quote', text: 'Evidence remains uncertain.', by: 'Session' }
      ]
    },
    {
      id: 'outro',
      role: 'outro',
      msg: 0,
      lines: [{ caption: 'The evidence remains uncertain.' }, FILM_CLOSING_LINE],
      panels: [
        { type: 'report', rows: [{ state: 'open', title: 'Evidence remains uncertain' }] },
        { type: 'end_card', at: '1' }
      ]
    }
  ]
}
it.each([
  ['en', 'zh', 'fr', 'zh'],
  ['en', 'ja', 'zh', 'ja'],
  ['zh', 'zh', 'en', undefined],
  ['en', 'en', 'zh', undefined],
  ['en', 'und', 'zh', 'zh'],
  ['zh', 'und', 'zh', undefined],
  ['ja', undefined, 'ko', 'ko'],
  ['de', 'invalid', 'ru', 'ru'],
  ['es', false, 'es', undefined],
  ['ru', 'fr', 'de', 'fr'],
  ['fr', 'es', 'zh', 'es'],
  ['ko', 'de', 'ko', 'de']
] as const)(
  'selects the auxiliary track for voice %s, reported language %s and locale %s',
  (spoken, reported, locale, auxiliary) => {
    expect(resolveFilmLanguagePlan(spoken, reported, locale)).toEqual({ spoken, auxiliary })
  }
)

it.each(['en', 'zh', 'ja', 'ko', 'ru', 'es', 'fr', 'de'] as const)(
  'trusts external %s voices and does not classify each subtitle',
  (spoken) => {
    const auxiliary = spoken === 'en' ? 'de' : 'en'
    for (const text of [
      '実験終了',
      'RNA 분석 results',
      'Es ist kalt.',
      'مرحبا',
      'Це український текст.',
      'ΔT = 5 °C',
      '20%',
      '水位上升。'
    ]) {
      expect(() => validateFilmLine(text, '研究結果', { spoken, auxiliary }, 'body')).not.toThrow()
    }
  }
)

it('guards local Kokoro only against incompatible scripts, not translations or Latin prose', () => {
  const local = { localKokoro: true }
  for (const text of ['水位上升。', 'これは', 'данные', '한국어', 'مرحبا'])
    expect(() => validateFilmLine(text, undefined, { spoken: 'en' }, 'body', local)).toThrow(
      /selected language/
    )
  expect(() =>
    validateFilmLine('Es ist kalt.', '水位上升。', { spoken: 'en', auxiliary: 'zh' }, 'body', local)
  ).not.toThrow()
  expect(narrationUnits('연구결과')).toBe(2)
  expect(narrationUnits('연구 결과')).toBe(2)
})

it.each(['', '  ', undefined])('requires a nonblank translation and narration: %s', (aux) => {
  expect(() => validateFilmLine('test', aux, { spoken: 'de', auxiliary: 'zh' }, 'body')).toThrow(
    /language/
  )
  expect(() => validateFilmLine(aux ?? '', undefined, { spoken: 'en' }, 'body')).toThrow(/language/)
})

it.each(['', '  '])('uses only an exactly empty say override as a fallback: %j', async (say) => {
  const directory = await mkdtemp(join(tmpdir(), 'say-override-'))
  try {
    const draft = structuredClone(spec)
    Object.assign(draft.scenes[0].lines[0], { say, caption: '研究結果' })
    const writeScreenplay = vi.fn().mockResolvedValue(JSON.stringify(draft))
    const result = authorResearchFilmSource({
      directory,
      source: { ...source, languagePlan: { spoken: 'en' } },
      speech: {
        kind: 'remote-http',
        style: 'audio-speech',
        model: 'test',
        endpoint: 'https://example.test/v1/audio/speech'
      },
      signal: new AbortController().signal,
      author: { writeScreenplay, writeAnimation: async () => '// draw' }
    })
    if (say) await expect(result).rejects.toThrow(/language|narration|empty/i)
    else {
      expect((await result).spec?.scenes[0].lines[0].caption).toBe('研究結果')
      expect(writeScreenplay).toHaveBeenCalledOnce()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it.each([
  ['es', 'Spanish'],
  ['de', 'German'],
  ['ko', 'Korean'],
  ['ru', 'Russian']
] as const)(
  'passes the %s narration and subtitle targets to all three authors',
  async (spoken, name) => {
    const infer = vi.fn().mockResolvedValue('{}')
    const author = createResearchFilmAuthor(infer)
    const input = { ...source, languagePlan: { spoken, auxiliary: 'zh' } as const }
    const signal = new AbortController().signal
    await author.writeScreenplay(input, signal)
    await author.writeReplay!(input, signal)
    await author.writeSceneTour!(input, signal)
    expect(infer).toHaveBeenCalledTimes(3)
    for (const [, prompt] of infer.mock.calls) {
      expect(prompt).toContain(`matching caption in ${name}`)
      expect(prompt).toContain('faithfully into Mandarin Chinese')
    }
  }
)

it.each([false, true])(
  'distinguishes external English from local Kokoro (external: %s)',
  async (external) => {
    const directory = await mkdtemp(join(tmpdir(), 'film-english-voice-'))
    try {
      const draft = structuredClone(spec)
      Object.assign(draft.scenes[0].lines[0], { say: 'Compare 水温 and temperature.' })
      const writeScreenplay = vi
        .fn()
        .mockResolvedValueOnce(JSON.stringify(draft))
        .mockResolvedValue(JSON.stringify(spec))
      await authorResearchFilmSource({
        source: { ...source, languagePlan: { spoken: 'en' } },
        directory,
        author: { writeScreenplay, writeAnimation: async () => '// draw' },
        speech: external
          ? {
              kind: 'remote-http',
              style: 'audio-speech',
              model: 'test',
              language: 'en',
              endpoint: 'https://example.test/v1/audio/speech'
            }
          : undefined,
        signal: new AbortController().signal
      })
      expect(writeScreenplay).toHaveBeenCalledTimes(external ? 1 : 2)
      if (!external) expect(writeScreenplay.mock.calls[1][2].error).toContain('language en')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
)

it.each(['en', 'ja', 'und', undefined] as const)(
  'keeps the authored subtitle decision with the draft on resume: %s',
  async (reported) => {
    const directory = await mkdtemp(join(tmpdir(), 'auto-language-'))
    try {
      const draft = structuredClone(spec)
      if (reported !== 'en')
        for (const scene of draft.scenes)
          for (const line of scene.lines)
            if (line.caption !== FILM_CLOSING_LINE.caption)
              Object.assign(line, { auxCaption: reported === 'ja' ? '研究結果' : '研究结果' })
      const writeScreenplay = vi
        .fn()
        .mockResolvedValue(JSON.stringify({ ...draft, conversationLanguage: reported }))
      const cache = new Map<string, string>()
      for (const part of ['first', 'resume']) {
        const dir = join(directory, part)
        await mkdir(dir)
        const result = await authorResearchFilmSource({
          directory: dir,
          source: { ...source, subtitleLocale: 'zh', languagePlan: { spoken: 'en' } },
          signal: new AbortController().signal,
          author: { writeScreenplay, writeAnimation: async () => '// draw' },
          checkpoint: {
            read: async (key) => cache.get(key),
            save: async (key, value) => {
              cache.set(key, value)
            }
          }
        })
        expect(result.languagePlan).toEqual(
          reported === 'en'
            ? { spoken: 'en' }
            : { spoken: 'en', auxiliary: reported === 'ja' ? 'ja' : 'zh' }
        )
        expect(await readFile(result.specPath, 'utf8')).not.toContain('conversationLanguage')
      }
      expect(writeScreenplay).toHaveBeenCalledOnce()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
)

it('does not inherit a rejected screenplay checkpoint’s subtitle language', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'film-invalid-language-'))
  try {
    const writeScreenplay = vi
      .fn()
      .mockResolvedValue(JSON.stringify({ ...spec, conversationLanguage: 'en' }))
    const result = await authorResearchFilmSource({
      directory,
      source: { ...source, subtitleLocale: 'zh', languagePlan: { spoken: 'en' } },
      signal: new AbortController().signal,
      author: { writeScreenplay, writeAnimation: async () => '// draw' },
      checkpoint: {
        read: async (key) =>
          key === 'screenplay'
            ? JSON.stringify({ conversationLanguage: 'ja', scenes: [] })
            : undefined,
        save: vi.fn()
      }
    })
    expect(writeScreenplay).toHaveBeenCalledOnce()
    expect(result.languagePlan).toEqual({ spoken: 'en' })
    expect(result.subtitleFallback).toBeUndefined()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('drops all auxiliary lines after one incomplete replacement and reuses that checkpoint', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'film-translation-'))
  try {
    const draft = structuredClone(spec)
    Object.assign(draft.scenes[0].lines[0], { auxCaption: '研究結果' })
    Object.assign(draft.scenes[0].lines[1], { auxCaption: '  ' })
    const writeScreenplay = vi.fn().mockResolvedValue(JSON.stringify(draft))
    const cache = new Map<string, string>()
    const generate = vi.fn().mockResolvedValue({
      playerPath: 'player.html',
      sourcePath: 'sources.zip',
      duration: 4,
      preparationMs: 1
    })
    const input = { ...source, languagePlan: { spoken: 'en', auxiliary: 'zh' } as const }
    for (const part of ['first', 'retry']) {
      const dir = join(directory, part)
      await mkdir(dir)
      const result = await generateResearchFilm({
        directory: dir,
        source: input,
        modelDirectory: 'model',
        modelRevision: 'v',
        engineDirectory: 'engine',
        generate,
        signal: new AbortController().signal,
        author: { writeScreenplay, writeAnimation: async () => '// draw' },
        checkpoint: {
          read: async (key) => cache.get(key),
          save: async (key, value) => {
            cache.set(key, value)
          }
        }
      })
      expect(result.subtitleFallback).toBe(true)
      expect(generate.mock.lastCall?.[0].languagePlan).toEqual({ spoken: 'en' })
      expect(await readFile(join(dir, 'video.json'), 'utf8')).not.toMatch(/auxCaption|captionZh/)
    }
    expect(input.languagePlan.auxiliary).toBe('zh')
    expect(writeScreenplay).toHaveBeenCalledTimes(2)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it.each([
  ['水位從二十公分升至二十五公分。', true],
  ['请 compare the water level 结果', true],
  ['请 compare the values in 结果.csv', true],
  ['Compare `水位` with the sample at https://example.test/结果', false],
  ['Inspect the following sample:\n```js\nconst sample = "水位"\n```', false],
  ['Read the file `结果.html` and examine the graph.', false],
  ['Open 结果.csv', false],
  ['Open reports/结果.csv and compare it with 数据.json.', false],
  ['Open C:\\reports\\实验结果.csv', false],
  ['打开 结果.csv，观察水位的变化。', true],
  ['水温が上がりました。', false],
  ['Examine the water tank.', false]
])('selects the subtitle track from visible dialogue: %s', (md, expected) => {
  expect(
    needsChineseFilmCaptions({
      ...source,
      sessionTitle: '水位',
      messages: [{ ...source.messages[0], md: String(md) }]
    })
  ).toBe(expected)
})

it.each([
  { missing: undefined, fixed: true },
  { missing: 'result', fixed: true },
  { missing: 'result', fixed: false },
  { missing: 'outro', fixed: false }
])(
  'requires Chinese subtitles through the conclusion but not the brand signoff (missing: $missing, fixed: $fixed)',
  async ({ missing, fixed }) => {
    const directory = await mkdtemp(join(tmpdir(), 'film-required-zh-'))
    try {
      const full = {
        ...spec,
        scenes: spec.scenes.map((scene) => ({
          ...scene,
          lines: scene.lines.map((line) =>
            line === FILM_CLOSING_LINE ? line : { ...line, captionZh: '实验结果仍有不确定性。' }
          )
        }))
      }
      const partial = structuredClone(full)
      if (missing) {
        const scene = partial.scenes.find((scene) => scene.id === missing)!
        scene.lines[0] = { caption: scene.lines[0].caption, captionZh: 'English only' }
      }
      const writeScreenplay = vi
        .fn()
        .mockResolvedValueOnce(JSON.stringify(partial))
        .mockResolvedValue(JSON.stringify(fixed ? full : partial))
      const draft = authorResearchFilmSource({
        source: { ...source, messages: [{ ...source.messages[0], md: '请展示实验结果。' }] },
        directory,
        signal: new AbortController().signal,
        author: { writeScreenplay, writeAnimation: async () => '// draw' }
      })
      if (fixed) {
        const written = (await draft).spec!
        expect(written.scenes[1].lines[0].captionZh).toBe('实验结果仍有不确定性。')
        expect(written.scenes.at(-1)?.lines.at(-1)).toEqual(FILM_CLOSING_LINE)
      } else {
        await expect(draft).rejects.toThrow(RESEARCH_FILM_CHINESE_CAPTION_REQUIRED)
        await expect(readFile(join(directory, 'video.json'))).rejects.toMatchObject({
          code: 'ENOENT'
        })
      }
      expect(writeScreenplay).toHaveBeenCalledTimes(missing ? 2 : 1)
      if (missing)
        expect(writeScreenplay.mock.calls[1][2].error).toContain(`${missing}.lines[0].captionZh`)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
)

it.each([
  { caption: 'Made with Open-Science.', accepted: true },
  { caption: FILM_CLOSING_LINE.caption, accepted: true },
  { caption: 'The result remains uncertain.', accepted: false }
])(
  'only exempts a fixed brand line on a legacy end card: $caption',
  async ({ caption, accepted }) => {
    const directory = await mkdtemp(join(tmpdir(), 'film-legacy-signoff-'))
    try {
      const writeScreenplay = vi.fn().mockResolvedValue(
        JSON.stringify({
          title: 'Evidence',
          scenes: [
            {
              msg: 0,
              lines: [{ caption: 'Compare the results.', captionZh: '比较结果。' }],
              panels: [
                { type: 'title', text: 'Evidence' },
                {
                  type: 'illustration',
                  description: 'A flat trend',
                  elements: [{ kind: 'line', x: 10, y: 20, x2: 80, y2: 20 }]
                }
              ]
            },
            { msg: 0, lines: [{ caption }], panels: [{ type: 'end_card', text: 'Open-Science' }] }
          ]
        })
      )
      const draft = authorResearchFilmSource({
        source: { ...source, messages: [{ ...source.messages[0], md: '请比较结果。' }] },
        directory,
        signal: new AbortController().signal,
        author: { writeScreenplay }
      })
      if (accepted) {
        expect((await draft).spec?.scenes.at(-1)?.lines).toEqual([{ caption }])
        expect(writeScreenplay).toHaveBeenCalledOnce()
      } else {
        await expect(draft).rejects.toThrow(RESEARCH_FILM_CHINESE_CAPTION_REQUIRED)
        expect(writeScreenplay.mock.calls[1][2].error).toContain('scene-2.lines[0].captionZh')
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
)

it('requests one English replacement when the screenplay contains Chinese narration', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'film-english-only-'))
  try {
    const invalid = structuredClone(spec)
    invalid.scenes[0].lines[0].caption = '中文字幕'
    const writeScreenplay = vi
      .fn()
      .mockResolvedValueOnce(JSON.stringify(invalid))
      .mockResolvedValueOnce(
        JSON.stringify({
          ...spec,
          scenes: spec.scenes.map((scene, i) =>
            i
              ? scene
              : {
                  ...scene,
                  lines: scene.lines.map((line, j) =>
                    j ? line : { ...line, captionZh: '中文字幕' }
                  )
                }
          )
        })
      )
    const result = await authorResearchFilmSource({
      source,
      directory,
      author: { writeScreenplay, writeAnimation: async () => '// animation' },
      signal: new AbortController().signal
    })
    expect(writeScreenplay).toHaveBeenCalledTimes(2)
    expect(writeScreenplay.mock.calls[1][2]).toMatchObject({
      draft: JSON.stringify(invalid),
      error: expect.stringContaining('Keep the original Chinese')
    })
    const written = JSON.parse(await readFile(result.specPath, 'utf8'))
    expect(written.scenes[0].lines[0]).toEqual({
      caption: spec.scenes[0].lines[0].caption,
      captionZh: '中文字幕'
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it.each(['中文字幕', undefined])(
  'stops after one unsuccessful English replacement: %s',
  async (english) => {
    const directory = await mkdtemp(join(tmpdir(), 'film-english-only-failed-'))
    try {
      const invalid = structuredClone(spec)
      Object.assign(invalid.scenes[0].lines[0], { caption: english, captionZh: '中文字幕' })
      const writeScreenplay = vi.fn().mockResolvedValue(JSON.stringify(invalid))
      await expect(
        authorResearchFilmSource({
          source,
          directory,
          author: { writeScreenplay, writeAnimation: async () => '// animation' },
          signal: new AbortController().signal
        })
      ).rejects.toThrow(RESEARCH_FILM_ENGLISH_NARRATION_REQUIRED)
      expect(writeScreenplay).toHaveBeenCalledTimes(2)
      await expect(readFile(join(directory, 'video.json'))).rejects.toMatchObject({
        code: 'ENOENT'
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
)

it('keeps the subtitle fallback notice during an animation-only repair', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'film-subtitle-repair-'))
  try {
    const writeScreenplay = vi
      .fn()
      .mockResolvedValue(JSON.stringify({ ...spec, conversationLanguage: 'ja' }))
    const reviewPlayer = vi
      .fn()
      .mockResolvedValueOnce([{ scene: 'result', script: 'anims/result.js', message: 'Overlap' }])
      .mockResolvedValueOnce([])
    const result = await generateResearchFilm({
      source: { ...source, languagePlan: { spoken: 'en' }, subtitleLocale: 'en' },
      directory,
      author: { writeScreenplay, writeAnimation: async () => '// draw' },
      generate: async () => ({
        playerPath: 'player.html',
        sourcePath: 'sources.zip',
        duration: 4,
        preparationMs: 1
      }),
      reviewPlayer,
      signal: new AbortController().signal,
      modelDirectory: 'model',
      engineDirectory: 'engine',
      modelRevision: 'v'
    })
    expect(result).toMatchObject({ languagePlan: { spoken: 'en' }, subtitleFallback: true })
    expect(result.languagePlan?.auxiliary).toBeUndefined()
    expect(writeScreenplay).toHaveBeenCalledTimes(2)
    expect(reviewPlayer).toHaveBeenCalledTimes(2)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('repairs the faulty drawing, reuses good units, and checks the rebuilt HTML before returning', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'film-html-review-'))
  try {
    const writeScreenplay = vi.fn(async () => JSON.stringify(spec))
    const writeAnimation = vi.fn<
      NonNullable<Parameters<typeof generateResearchFilm>[0]['author']['writeAnimation']>
    >(async (_source, input, _signal, correction) =>
      correction ? 'k.ctx.fillRect(2,2,40,40)' : `// ${input.path}`
    )
    const generate = vi.fn(async () => ({
      playerPath: 'player.html',
      sourcePath: 'sources.zip',
      duration: 4,
      preparationMs: 2
    }))
    const issue = { scene: 'result', script: 'anims/result.js', message: 'Two labels overlap' }
    const reviewPlayer = vi
      .fn()
      .mockResolvedValueOnce([issue])
      .mockResolvedValueOnce([
        { scene: 'result', textLayout: false, message: 'Panel extends outside the safe area.' }
      ])
    await generateResearchFilm({
      source,
      directory,
      author: { writeScreenplay, writeAnimation },
      generate,
      reviewPlayer,
      signal: new AbortController().signal,
      modelDirectory: 'model',
      engineDirectory: 'engine',
      modelRevision: 'v'
    })
    expect(generate).toHaveBeenCalledTimes(2)
    expect(reviewPlayer).toHaveBeenCalledTimes(2)
    expect(writeScreenplay).toHaveBeenCalledOnce()
    expect(writeAnimation).toHaveBeenCalledTimes(4)
    expect(writeAnimation.mock.lastCall?.[3]).toEqual({
      draft: '// anims/result.js',
      error: expect.stringContaining(issue.message),
      purpose: 'visual-repair'
    })
    expect(await readFile(join(directory, 'anims/result.js'), 'utf8')).toContain('fillRect')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
it.each([
  {
    issue: { textLayout: true, cardOverflow: true as const, message: 'Label outside the card' },
    expected: 'Text still extends outside a film card'
  },
  {
    issue: { renderFailure: true, opaqueOutline: true as const, message: 'Border hides artwork' },
    expected: 'Border hides artwork'
  }
])(
  'blocks publication after three unsuccessful repairs for $expected',
  async ({ issue, expected }) => {
    const directory = await mkdtemp(join(tmpdir(), 'film-visual-repair-'))
    const reviewPlayer = vi.fn(async () => [
      {
        scene: 'hook',
        script: 'anims/hook.js',
        ...issue
      }
    ])
    try {
      await expect(
        generateResearchFilm({
          source,
          directory,
          author: {
            writeScreenplay: async () => JSON.stringify(spec),
            writeAnimation: async () => '// animation'
          },
          generate: async () => ({
            playerPath: 'player.html',
            sourcePath: 'sources.zip',
            duration: 4,
            preparationMs: 1
          }),
          reviewPlayer,
          signal: new AbortController().signal,
          modelDirectory: 'model',
          engineDirectory: 'engine',
          modelRevision: 'v'
        })
      ).rejects.toThrow(expected)
      expect(reviewPlayer).toHaveBeenCalledTimes(4)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
)

it.each([
  { text: [5, 2, 2, 4], failures: [0, 0, 0, 0], invalidRevision: false },
  { text: [0, 3, 3, 0], failures: [1, 0, 0, 1], invalidRevision: false },
  { text: [0, 2, 0, 0], failures: [1, 0, 1, 0], invalidRevision: true }
])(
  'publishes the earliest best playable draft for %j',
  async ({ text, failures, invalidRevision }) => {
    const directory = await mkdtemp(join(tmpdir(), 'film-best-layout-'))
    const progress: ResearchVideoStep[] = []
    let pass = 0
    try {
      const result = await generateResearchFilm({
        source,
        directory,
        onProgress: (step) => progress.push(step),
        author: {
          writeScreenplay: async () => JSON.stringify(spec),
          writeAnimation: async () =>
            invalidRevision && pass === 3 ? 'function (' : '// draft ' + (pass + 1)
        },
        generate: async ({ outputDirectory }) => {
          ++pass
          await mkdir(outputDirectory)
          const playerPath = join(outputDirectory, 'player.html'),
            sourcePath = join(outputDirectory, 'sources.zip')
          await writeFile(playerPath, 'player ' + pass)
          await writeFile(sourcePath, 'sources ' + pass)
          return { playerPath, sourcePath, duration: pass, preparationMs: 1 }
        },
        reviewPlayer: async () => [
          ...Array.from({ length: failures[pass - 1] }, () => ({
            scene: 'hook',
            script: 'anims/hook.js',
            textLayout: false,
            renderFailure: true as const,
            message: 'Animation is blank.'
          })),
          ...Array.from({ length: text[pass - 1] }, (_, i) => ({
            scene: 'hook',
            script: 'anims/hook.js',
            textLayout: true,
            message: 'Overlapping label ' + i
          }))
        ],
        signal: new AbortController().signal,
        modelDirectory: 'model',
        modelRevision: 'v',
        engineDirectory: 'engine'
      })
      expect(pass).toBe(invalidRevision ? 3 : 4)
      const repairs = progress.filter((step) => step.phase === 'repairing')
      expect([...new Set(repairs.map((step) => step.repairRound))]).toEqual([1, 2, 3])
      expect(repairs.every((step) => step.maxRepairRounds === 3)).toBe(true)
      expect(repairs.some((step) => step.total !== undefined)).toBe(true)
      expect(result.duration).toBe(2)
      expect(await readFile(result.playerPath, 'utf8')).toBe('player 2')
      expect(await readFile(result.sourcePath, 'utf8')).toBe('sources 2')
      expect(await readFile(join(directory, 'anims/hook.js'), 'utf8')).toBe('// draft 2')
      await expect(readFile(join(directory, 'best-layout/video.json'))).rejects.toMatchObject({
        code: 'ENOENT'
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
)

it('keeps an approved direct Canvas App when the screenplay omitted its library', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'film-approved-canvas-app-'))
  try {
    const writeAnimation = vi.fn<
      NonNullable<Parameters<typeof generateResearchFilm>[0]['author']['writeAnimation']>
    >(async (_source, input) =>
      input.path === 'anims/hook.js'
        ? 'window.APP.drawControlChart(k.ctx, k.t, k.W, k.H);'
        : 'k.circle(10, 10, 3)'
    )
    const result = await authorResearchFilmSource({
      source: {
        ...source,
        sessionApp: {
          name: 'chart.zip',
          modules: 1,
          api: ['chart.js: function drawControlChart(ctx, time, width, height)'],
          packages: []
        }
      },
      directory,
      author: { writeScreenplay: async () => JSON.stringify(spec), writeAnimation },
      signal: new AbortController().signal
    })

    expect(JSON.parse(result.screenplay!)).toMatchObject({ libs: ['libs/app.js'] })
    expect(writeAnimation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ path: 'anims/hook.js', requiresSessionAppCall: true }),
      expect.any(AbortSignal),
      undefined
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('replaces a failed session app with a drawing and rechecks later repairs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'film-app-fallback-'))
  const onProgress = vi.fn<(step: ResearchVideoStep) => void>()
  try {
    const writeScreenplay = vi
      .fn()
      .mockResolvedValueOnce(JSON.stringify({ ...spec, libs: ['libs/app.js'] }))
      .mockResolvedValue(JSON.stringify(spec))
    const writeAnimation = vi
      .fn()
      .mockResolvedValueOnce('window.APP.position(k.t);')
      .mockResolvedValue('k.ctx.fillRect(0,0,40,40)')
    const reviewPlayer = vi
      .fn()
      .mockResolvedValueOnce([
        { scene: 'hook', app: true, message: 'The approved app did not run.' }
      ])
      .mockResolvedValueOnce([
        { scene: 'hook', script: 'anims/hook.js', message: 'Move the label.' }
      ])
      .mockResolvedValueOnce([])
    const result = await generateResearchFilm({
      source: {
        ...source,
        sessionApp: { name: 'orbit.zip', modules: 1, api: ['position(t)'], packages: [] }
      },
      directory,
      author: { writeScreenplay, writeAnimation },
      reviewPlayer,
      onProgress,
      generate: async () => ({
        playerPath: 'player.html',
        sourcePath: 'sources.zip',
        duration: 2,
        preparationMs: 1
      }),
      signal: new AbortController().signal,
      modelDirectory: 'model',
      modelRevision: 'v',
      engineDirectory: 'engine'
    })
    expect(result.usedSessionApp).toBe(false)
    const repairs = onProgress.mock.calls
      .map(([step]) => step)
      .filter((step) => step.phase === 'repairing')
    expect(repairs).toContainEqual({ phase: 'repairing', repairRound: 1 })
    expect(repairs.every((step) => step.maxRepairRounds === undefined)).toBe(true)
    expect(writeScreenplay).toHaveBeenCalledTimes(2)
    expect(writeScreenplay.mock.calls[1][2].error).toContain('Omit libs')
    expect(writeAnimation).toHaveBeenCalledTimes(7)
    expect(reviewPlayer).toHaveBeenCalledTimes(3)
    expect(JSON.parse(await readFile(join(directory, 'video.json'), 'utf8'))).not.toHaveProperty(
      'libs'
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
it.each([undefined, 'user', 'marketing'])(
  'preserves evidence during layout repair with input profile %s',
  async (profile) => {
    const directory = await mkdtemp(join(tmpdir(), 'film-layout-repair-'))
    try {
      const replacement = structuredClone(spec)
      replacement.scenes[1].lines[0].caption = 'Unrequested new narration.'
      replacement.scenes[1].panels[1].text = 'Still uncertain.'
      replacement.scenes[0].lines[0].caption = 'Unrequested change in a good scene.'
      const missingPanel = structuredClone(replacement)
      missingPanel.scenes[1].panels.pop()
      const writeScreenplay = vi
        .fn()
        .mockResolvedValueOnce(JSON.stringify({ ...spec, profile }))
        .mockResolvedValueOnce(JSON.stringify(missingPanel))
        .mockResolvedValueOnce(JSON.stringify(replacement))
      const writeAnimation = vi.fn(async () => '// original drawing')
      const reviewPlayer = vi
        .fn()
        .mockResolvedValueOnce([
          {
            scene: 'result',
            textLayout: true,
            cardOverflow: true,
            message: 'Text extends outside the evidence card.'
          }
        ])
        .mockResolvedValueOnce([])
      await generateResearchFilm({
        source,
        directory,
        author: { writeScreenplay, writeAnimation },
        reviewPlayer,
        generate: async () => ({
          playerPath: 'player.html',
          sourcePath: 'sources.zip',
          duration: 4,
          preparationMs: 1
        }),
        signal: new AbortController().signal,
        modelDirectory: 'model',
        engineDirectory: 'engine',
        modelRevision: 'v'
      })
      const repaired = JSON.parse(await readFile(join(directory, 'video.json'), 'utf8'))
      expect(repaired.scenes[0].lines).toEqual(spec.scenes[0].lines)
      expect(repaired.profile).toBe('marketing')
      expect(repaired.scenes[1].panels.map((panel: VideoPanel) => panel.type)).toEqual([
        'animation',
        'quote'
      ])
      expect(repaired.scenes[1].panels[1].text).toBe('Still uncertain.')
      expect(writeScreenplay.mock.calls[2][2].error).toContain('Keep the original panel types')
      expect(repaired.scenes[1].lines).toEqual(spec.scenes[1].lines)
      expect(writeAnimation).toHaveBeenCalledTimes(3)
      expect(reviewPlayer).toHaveBeenCalledTimes(2)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
)

it.each([0, undefined])('finishes a valid screenplay with advisory score %s', async (score) => {
  const directory = await mkdtemp(join(tmpdir(), 'film-advisory-score-'))
  try {
    const writeScreenplay = vi.fn().mockResolvedValue(JSON.stringify(spec))
    const reviewScript = vi.fn().mockResolvedValue(
      score === undefined
        ? 'unscorable'
        : JSON.stringify({
            spine: 'Missing question.',
            catch: 'No twist.',
            thread: 'Unclear transition.',
            audioOnly: 'Name the scores.',
            numbers: 'Explain the units.',
            plainWords: 'Explain the term.',
            lineCraft: 'Shorten the line.',
            clean: 'Remove filler.',
            true: 'Check the claim.'
          })
    )
    const result = await authorResearchFilmSource({
      source,
      directory,
      author: { writeScreenplay, reviewScript, writeAnimation: async () => '// drawing' },
      signal: new AbortController().signal
    })
    expect(result.spec).toMatchObject({
      profile: 'marketing',
      scenes: [
        {
          layout: 'stack',
          panels: [
            { type: 'title', note_at: '1' },
            { size: 'band', box: 'plain' }
          ]
        },
        { layout: 'side', panels: [{ size: 'square', box: 'card' }, { type: 'quote' }] },
        {
          panels: [
            { type: 'report', until: '1-0.1' },
            { type: 'end_card', at: '1' }
          ]
        }
      ]
    })
    expect(result.scriptScore).toBe(score)
    expect(writeScreenplay).toHaveBeenCalledOnce()
    expect(reviewScript).toHaveBeenCalledOnce()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('uses the default comparison reveal for malformed timing while preserving content validation', () => {
  const parse = (right: Record<string, unknown>): VideoPanel =>
    parseResearchVideoScreenplay(
      JSON.stringify({
        ...spec,
        scenes: [
          spec.scenes[0],
          {
            ...spec.scenes[0],
            id: 'result',
            role: 'result',
            panels: [{ type: 'compare', left: { title: 'Before' }, right, verdict: 'Uncertain' }]
          }
        ]
      }),
      1
    ).scenes[1].panels[0]
  const fallback = parse({ title: 'After', at: 'after the first line' })
  expect(fallback).toMatchObject({
    left: { title: 'Before' },
    right: { title: 'After' },
    verdict: 'Uncertain'
  })
  expect(fallback.right).not.toHaveProperty('at')
  expect(parse({ title: 'After', at: '0' }).right?.at).toBe('0')
  expect(parse({ title: 'After', at: '0:20' }).right?.at).toBe('0')
  expect(parse({ title: 'After', at: '0:20+0.2' }).right?.at).toBe('0+0.2')
  expect(parse({ title: 'After', at: '99:20' }).right?.at).toBe('1')
  expect(() => parse({ at: 'after the first line' })).toThrow()
})

it.each(['partial', 'complete'])(
  'validates a %s replacement for only the affected scenes',
  async (format) => {
    const directory = await mkdtemp(join(tmpdir(), 'film-scene-repair-'))
    try {
      const affected = {
        id: 'evidence',
        role: 'result',
        msg: -1,
        lines: [
          { caption: 'Day 4 showed 11 observations.', say: 'Day four showed eleven observations.' }
        ],
        panels: [{ type: 'figure', file: 'missing.png', at: 'day' }]
      }
      const draft = {
        ...spec,
        version: 0,
        session: 'guess.json',
        files: 'elsewhere',
        profile: 'unknown',
        voice: { voice: 'other', speed: 0.75 },
        scenes: [spec.scenes[0], affected, ...spec.scenes.slice(1)]
      }
      const corrected = {
        ...affected,
        msg: 0,
        panels: [{ ...affected.panels[0], file: 'files/plot.png' }]
      }
      const replacement =
        format === 'partial'
          ? { scenes: [corrected] }
          : {
              ...draft,
              scenes: [
                { ...spec.scenes[0], lines: [{ caption: 'Unsupported replacement.' }] },
                corrected,
                ...spec.scenes.slice(1)
              ]
            }
      await mkdir(join(directory, 'files'))
      await writeFile(join(directory, 'files', 'plot.png'), 'fixture')
      const writeScreenplay = vi
        .fn()
        .mockResolvedValueOnce(JSON.stringify(draft))
        .mockResolvedValueOnce(JSON.stringify(replacement))
      const onVoiceNormalized = vi.fn()
      const saved = new Map<string, string>()
      const result = await authorResearchFilmSource({
        source,
        directory,
        onVoiceNormalized,
        checkpoint: {
          read: async (key) => saved.get(key),
          save: async (key, value) => {
            saved.set(key, value)
          }
        },
        author: { writeScreenplay, writeAnimation: async () => 'k.circle(10, 10, 3)' },
        signal: new AbortController().signal
      })
      expect(onVoiceNormalized).toHaveBeenCalledOnce()
      expect(writeScreenplay.mock.calls[1][2].error).toContain('containing only these scenes')
      expect(writeScreenplay.mock.calls[1][2].error).toContain('.msg -1')
      expect(writeScreenplay.mock.calls[1][2].error).toContain('missing.png')
      expect(JSON.parse(saved.get('screenplay')!)).toEqual(
        JSON.parse(await readFile(result.specPath, 'utf8'))
      )
      expect(result.spec).toMatchObject({
        version: 1,
        session: 'session.json',
        files: 'files',
        profile: 'marketing',
        scenes: [
          spec.scenes[0],
          { ...corrected, panels: [{ type: 'figure', file: 'plot.png', at: '0:day' }] },
          ...spec.scenes.slice(1)
        ]
      })
      expect(result.spec).not.toHaveProperty('voice')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
)

it('preserves a long verdict and gives its remaining pages time before the next narration', () => {
  const text = 'The measured difference remains uncertain. '.repeat(8) + '不能据此得出因果结论。'
  const scenes = [
    spec.scenes[0],
    {
      ...spec.scenes[0],
      id: 'result',
      role: 'result',
      panels: [{ type: 'verdict', text, tone: 'muted', until: '0.end' }]
    },
    {
      ...spec.scenes[0],
      id: 'outro',
      role: 'outro',
      lines: [{ caption: 'Made with Open-Science.' }],
      panels: [{ type: 'end_card' }]
    }
  ]
  const parsed = parseResearchVideoScreenplay(JSON.stringify({ ...spec, scenes }), 1)
  expect(parsed.scenes[1].panels[0].text).toBe(text)
  const timeline = buildVideoTimeline(parsed, {}, true)
  const [, result, outro] = timeline.scenes
  const [first, continuation] = result.panels
  expect(first.t_out).toBe(result.lines[0].t1)
  expect(continuation.t_in).toBeGreaterThan(first.t_out!)
  expect(continuation).toMatchObject({
    text,
    t_out: result.dur,
    reading: { offset: first.t_out! - first.t_in }
  })
  expect(outro.start).toBeCloseTo(result.start + result.dur, 3)
  expect(timeline.captions['16x9'].at(-1)!.words[0][1]).toBeCloseTo(
    outro.start + outro.lines[0].t0,
    3
  )
})

it.each([false, true])(
  'bounds screenplay correction before worker generation (valid correction: %s)',
  async (valid) => {
    const directory = await mkdtemp(join(tmpdir(), 'film-authoring-'))
    try {
      const writeScreenplay = vi
        .fn()
        .mockResolvedValueOnce('invalid')
        .mockResolvedValue(valid ? JSON.stringify(spec) : '{}')
      const writeAnimation = vi.fn(async () => 'k.ctx.fillRect(0, 0, 1, 1);')
      const generate = vi.fn(async () => ({
        playerPath: 'player.html',
        sourcePath: 'sources.zip',
        duration: 1,
        preparationMs: 1
      }))
      const run = generateResearchFilm({
        source,
        directory,
        author: { writeScreenplay, writeAnimation },
        generate,
        signal: new AbortController().signal,
        modelDirectory: 'model',
        modelRevision: 'revision',
        engineDirectory: 'engine'
      })
      if (valid) {
        expect(await run).toMatchObject({ title: 'Evidence', duration: 1 })
        expect(JSON.parse(await readFile(join(directory, 'video.json'), 'utf8'))).toMatchObject(
          spec
        )
        expect(generate.mock.calls).toHaveLength(1)
        expect(writeAnimation).toHaveBeenCalledTimes(3)
      } else {
        await expect(run).rejects.toThrow()
        expect(generate).not.toHaveBeenCalled()
        expect(writeAnimation).not.toHaveBeenCalled()
      }
      expect(writeScreenplay).toHaveBeenCalledTimes(2)
      expect(writeScreenplay.mock.calls[1][2]).toMatchObject({
        draft: 'invalid',
        error: expect.any(String)
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
)

it.each(['truncated', 'paths', 'assets', 'missing-file', 'missing-outro', 'missing-card'])(
  'repairs %s screenplay output before animation authoring',
  async (failure) => {
    const directory = await mkdtemp(join(tmpdir(), 'film-authoring-'))
    try {
      const invalid = structuredClone(spec)
      if (failure === 'missing-outro') invalid.scenes.pop()
      if (failure === 'missing-card') invalid.scenes[2].panels = [{ type: 'title', text: 'End' }]
      if (failure === 'paths') invalid.scenes[0].panels[1].script = '../escape.js'
      if (failure === 'assets')
        Object.assign(invalid, { libs: ['https://example.test/library.js'] })
      if (failure === 'missing-file')
        Object.assign(invalid.scenes[0], {
          panels: [...invalid.scenes[0].panels, { type: 'figure', file: 'missing.png' }]
        })
      const writeScreenplay = vi.fn().mockResolvedValue(JSON.stringify(spec))
      if (failure === 'truncated')
        writeScreenplay.mockRejectedValueOnce(new ResearchFilmOutputLimitError('output limit'))
      else writeScreenplay.mockResolvedValueOnce(JSON.stringify(invalid))
      const writeAnimation = vi.fn(async () => 'k.ctx.fillRect(0, 0, 1, 1);')
      await authorResearchFilmSource({
        source,
        directory,
        author: { writeScreenplay, writeAnimation },
        signal: new AbortController().signal
      })
      expect(writeScreenplay).toHaveBeenCalledTimes(2)
      expect(writeAnimation).toHaveBeenCalledTimes(3)
      expect(writeScreenplay.mock.calls[1][2]).toMatchObject({ error: expect.any(String) })
      expect(JSON.stringify(writeScreenplay.mock.calls[1][2])).not.toContain(directory)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
)

it.each([false, true])('handles staged asset storage (invalid directory: %s)', async (invalid) => {
  const directory = await mkdtemp(join(tmpdir(), 'film-assets-'))
  try {
    if (invalid) await writeFile(join(directory, 'files'), 'not a directory')
    else {
      await mkdir(join(directory, 'files', 'figures'), { recursive: true })
      await writeFile(join(directory, 'files', 'figures', 'plot.png'), 'image bytes')
    }
    const screenplay = structuredClone(spec)
    Object.assign(screenplay.scenes[0], { file: 'figures/plot.png' })
    const writeScreenplay = vi.fn(async () => JSON.stringify(screenplay))
    const run = authorResearchFilmSource({
      source,
      directory,
      signal: new AbortController().signal,
      author: { writeScreenplay, writeAnimation: async () => 'k.ctx.fillRect(0, 0, 1, 1);' }
    })
    if (invalid) {
      await expect(run).rejects.toMatchObject({ code: 'ENOTDIR' })
      expect(writeScreenplay).not.toHaveBeenCalled()
    } else {
      await run
      expect(writeScreenplay).toHaveBeenCalledOnce()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it.each([false, true])(
  'repairs invalid chart columns before saving a screenplay (resumed: %s)',
  async (resumed) => {
    const directory = await mkdtemp(join(tmpdir(), 'film-chart-'))
    try {
      await mkdir(join(directory, 'files'))
      await writeFile(
        join(directory, 'files', 'growth.csv'),
        'day,height_cm,note\n1,2,private-cell\n'
      )
      const draft = structuredClone(spec)
      const chart = { type: 'line_chart', csv: 'growth.csv', x: 'day', series: [{ y: 'height' }] }
      Object.assign(draft.scenes[1], { panels: [draft.scenes[1].panels[0], chart] })
      const invalid = JSON.stringify(draft)
      chart.series[0].y = 'height_cm'
      const saved = new Map<string, string>()
      if (resumed) saved.set('screenplay', invalid)
      const writeScreenplay = vi.fn()
      if (!resumed) writeScreenplay.mockResolvedValueOnce(invalid)
      writeScreenplay.mockResolvedValueOnce(
        JSON.stringify(resumed ? draft : { scenes: [draft.scenes[1]] })
      )
      await authorResearchFilmSource({
        source,
        directory,
        checkpoint: {
          read: async (key) => saved.get(key),
          save: async (key, value) => {
            saved.set(key, value)
          }
        },
        signal: new AbortController().signal,
        author: { writeScreenplay, writeAnimation: async () => 'k.ctx.fillRect(0, 0, 1, 1);' }
      })
      expect(writeScreenplay).toHaveBeenCalledTimes(resumed ? 1 : 2)
      if (!resumed) {
        const feedback = writeScreenplay.mock.calls[1][2].error
        expect(feedback).toContain('Missing chart columns in growth.csv: ["height"]')
        expect(feedback).not.toContain('height_cm')
        expect(feedback).not.toContain('private-cell')
      }
      expect(JSON.parse(saved.get('screenplay')!).scenes[1].panels[1].series[0].y).toBe('height_cm')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
)

it('stores normalized screenplay paths and removes only unambiguous missing previews', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'film-assets-'))
  try {
    const stagedFiles = ['figures/plot.png', 'second/plot.png']
    for (const name of stagedFiles.toReversed()) {
      const path = join(directory, 'files', name)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, 'fixture')
    }
    const draft = structuredClone(spec)
    Object.assign(draft.scenes[0], {
      file: 'absent.csv'
    })
    Object.assign(draft.scenes[1], {
      panels: [...draft.scenes[1].panels, { type: 'figure', file: 'files/second/plot.png' }]
    })
    const staged = new Map<string, string>()
    const checkpoint = {
      read: async (key: string) => staged.get(key),
      save: async (key: string, value: string) => {
        staged.set(key, value)
      }
    }
    // Resume a draft saved before canonical asset normalization was added.
    await checkpoint.save('screenplay', JSON.stringify(draft))
    const writeScreenplay = vi.fn()
    const omitted = vi.fn()
    const result = await authorResearchFilmSource({
      source,
      directory,
      checkpoint,
      onPreviewOmitted: omitted,
      author: { writeScreenplay, writeAnimation: async () => 'k.ctx.fillRect(0, 0, 5, 5)' },
      signal: new AbortController().signal
    })
    expect(writeScreenplay).not.toHaveBeenCalled()
    expect(omitted).toHaveBeenCalledWith('scene "hook".file')
    const canonical = JSON.parse(staged.get('screenplay')!)
    expect(canonical.scenes[0].file).toBeUndefined()
    expect(canonical.scenes[1].panels[2].file).toBe('second/plot.png')
    expect(JSON.parse(await readFile(result.specPath, 'utf8'))).toEqual({
      ...canonical,
      files: 'files',
      profile: 'marketing'
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('requests a revision when a missing preview would inherit another file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'film-previews-'))
  try {
    await mkdir(join(directory, 'files'))
    await writeFile(join(directory, 'files/first.png'), 'fixture')
    const draft = structuredClone(spec)
    Object.assign(draft.scenes[0], { file: 'first.png' })
    Object.assign(draft.scenes[1], { file: 'missing.png' })
    const writeScreenplay = vi
      .fn()
      .mockResolvedValueOnce(JSON.stringify(draft))
      .mockResolvedValue(JSON.stringify(spec))
    await authorResearchFilmSource({
      source,
      directory,
      author: { writeScreenplay, writeAnimation: async () => 'k.rect(0,0,5,5,{})' },
      signal: new AbortController().signal
    })
    expect(writeScreenplay).toHaveBeenCalledTimes(2)
    expect(writeScreenplay.mock.calls[1][2]).toMatchObject({
      error: expect.stringContaining('Omitting this preview would show a different file.')
    })
    expect(writeScreenplay.mock.calls.map((args) => args[3])).toEqual([
      ['first.png'],
      ['first.png']
    ])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it.each(['scene', 'helper', 'file-citation'])(
  'preserves referenced animation evidence and original message indices: %s',
  async (kind) => {
    const shared = kind === 'helper'
    const infer = vi.fn(async () => 'code')
    const author = createResearchFilmAuthor(infer)
    const complete = {
      ...source,
      messages: [
        source.messages[0],
        { ...source.messages[0], i: 7, id: 'other', md: 'Scene question' },
        { ...source.messages[0], i: 11, id: 'measurement', md: 'Reported measurement: 42' },
        { ...source.messages[0], i: 13, id: 'result', artifactIds: ['artifact-result'] },
        {
          ...source.messages[0],
          i: 15,
          id: 'figure',
          md: '![Measurement](files/plot-123.png)',
          artifactIds: ['artifact-figure']
        },
        { ...source.messages[0], i: 19, id: 'unrelated', md: 'Unrelated evidence' }
      ]
    }
    const screenplay = {
      ...spec,
      scenes: [
        spec.scenes[0],
        {
          ...spec.scenes[0],
          id: 'other',
          msg: 7,
          cite: kind === 'file-citation' ? ['files/plot-123.png'] : [11, 'm', 'artifact-result'],
          panels: [{ type: 'animation', script: 'anims/other.js', use: ['anims/other-helper.js'] }]
        }
      ]
    }
    await author.writeAnimation!(
      complete,
      {
        path: shared ? 'anims/other-helper.js' : 'anims/other.js',
        shared,
        spec: screenplay,
        sharedFiles: { 'anims/other-helper.js': 'needed', 'anims/unrelated.js': 'omit' }
      },
      new AbortController().signal
    )
    expect(infer.mock.calls[0][0]).toBe(complete)
    expect(infer.mock.calls[0][2]).toMatchObject({
      source: {
        messages: kind === 'file-citation' ? complete.messages : complete.messages.slice(0, 4)
      },
      spec: { scenes: [screenplay.scenes[1]] },
      sharedFiles: { 'anims/other-helper.js': 'needed' }
    })
    expect(JSON.stringify(infer.mock.calls[0][2])).not.toContain('anims/unrelated.js')
  }
)

it('requires chart primitives for evidence cited across a shared helper’s scenes', async () => {
  const infer = vi.fn<Parameters<typeof createResearchFilmAuthor>[0]>().mockResolvedValue('drawing')
  const author = createResearchFilmAuthor(infer)
  const helper = 'anims/common.js'
  const panel = { type: 'animation', script: 'anims/measurement.js', use: [helper] }
  const scope = {
    ...source,
    messages: [
      { ...source.messages[0], i: 0, md: 'Confusion matrix with measured counts.' },
      { ...source.messages[0], i: 1, id: 'result', md: 'Two plotted trends with error bars.' },
      {
        ...source.messages[0],
        i: 2,
        id: 'range',
        artifactIds: ['range-evidence'],
        md: 'Estimate and confidence interval.'
      }
    ]
  }
  const scenes = [
    { ...spec.scenes[0], panels: [panel] },
    { ...spec.scenes[0], id: 'result', msg: 1, cite: ['range-evidence'], panels: [panel] }
  ]
  await author.writeAnimation!(
    scope,
    { path: helper, shared: true, spec: { scenes }, sharedFiles: {} },
    new AbortController().signal
  )
  expect(infer).toHaveBeenCalledWith(
    scope,
    expect.stringContaining('required whenever you draw the corresponding chart'),
    expect.objectContaining({
      source: expect.objectContaining({ messages: scope.messages }),
      spec: expect.objectContaining({ scenes }),
      kitExamples: expect.arrayContaining([
        expect.stringContaining('Use k.matrix'),
        expect.stringContaining('Use k.seriesPlot'),
        expect.stringContaining('Use k.intervals')
      ])
    }),
    expect.anything()
  )
})

it('accepts local English figure and author references without changing other language guards', () => {
  const validate = (spoken: 'en' | 'es'): void =>
    validateFilmLine('See 图 2 in 王 et al. (2023).', undefined, { spoken }, 'body', {
      localKokoro: true
    })
  expect(() => validate('en')).not.toThrow()
  expect(() => validate('es')).toThrow(/language/)
})
