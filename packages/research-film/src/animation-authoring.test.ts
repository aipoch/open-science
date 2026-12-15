import type { VideoScene } from './timeline.js'
import { researchFilmResources } from './resources.js'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unzipSync } from 'fflate'
import { afterEach, expect, it, vi } from 'vitest'
import { writeResearchVideoAnimations } from './animation-authoring.js'
import { parseResearchVideoScreenplay } from './screenplay.js'
import { buildResearchVideoPlayer } from './build-player.js'
import { ResearchFilmOutputLimitError } from './authoring-correction.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'skill-animation-'))
  roots.push(root)
  return root
}
const original = {
  version: 1,
  title: 'Heat in orbit',
  case: 'heat-in-orbit',
  session: 'session.json',
  scenes: [
    {
      id: 'hook',
      role: 'hook',
      msg: 0,
      lines: [{ caption: 'Where does heat go?' }],
      panels: [
        { type: 'title', text: 'Where does heat go?' },
        {
          type: 'animation',
          script: 'anims/hook.js',
          use: ['anims/satellite.js'],
          size: 'band',
          box: 'plain'
        }
      ]
    }
  ]
}

it('recovers screenplay punctuation while preserving values and rejecting truncated scenes', () => {
  const valid = JSON.stringify(original)
  const malformed = valid.replace(',"title"', '"title"')
  expect(parseResearchVideoScreenplay(malformed, 1)).toEqual(parseResearchVideoScreenplay(valid, 1))
  expect(() => parseResearchVideoScreenplay(valid.slice(0, -2), 1)).toThrow()
  expect(() => parseResearchVideoScreenplay(valid.replace('"msg":0', '"msg":'), 1)).toThrow()
})

it.each(['```json\n', '```\n', '```json \r\n\t\n'])(
  'parses the original screenplay inside a %j fence',
  (opening) => {
    expect(
      parseResearchVideoScreenplay(opening + JSON.stringify(original) + '\n```', 1)
    ).toMatchObject(original)
  }
)

it('rejects an unterminated fence with long whitespace', () => {
  expect(() => parseResearchVideoScreenplay('```\n' + '\n\t'.repeat(50_000) + '{}', 1)).toThrow(
    SyntaxError
  )
})

it('accepts a valid screenplay and scripts larger than the former response limits', async () => {
  const json = JSON.stringify(original)
  const spec = parseResearchVideoScreenplay(json.replace('{', '{' + ' '.repeat(128 * 1024)), 1)
  const root = await directory()
  const helper = 'function satellite(k) {\n' + 'void 0;\n'.repeat(9000) + '}'
  await writeResearchVideoAnimations(
    spec,
    root,
    async ({ shared }) => (shared ? helper : 'satellite(k);'),
    new AbortController().signal
  )
  expect(await readFile(join(root, 'anims/satellite.js'), 'utf8')).toBe(helper)
})

it('preserves original skill fields and bundles generated shared and scene scripts into the player', async () => {
  const root = await directory()
  const spec = parseResearchVideoScreenplay(JSON.stringify(original), 1)
  expect(spec).toMatchObject(original)
  const helper = 'function satellite(k) { k.ctx.fillRect(0, 0, 20, 20); }'
  const writer = vi.fn(async (input) => (input.shared ? helper : 'satellite(k);'))
  await writeResearchVideoAnimations(spec, root, writer, new AbortController().signal)
  expect(writer.mock.calls.map(([input]) => input.path)).toEqual([
    'anims/satellite.js',
    'anims/hook.js'
  ])
  expect(writer.mock.calls[1][0].sharedFiles).toEqual({ 'anims/satellite.js': helper })
  await writeFile(join(root, 'video.json'), JSON.stringify(spec))
  await writeFile(
    join(root, 'session.json'),
    JSON.stringify({ messages: [{ md: 'Where does heat go?' }] })
  )
  await mkdir(join(root, 'voice'))
  await writeFile(
    join(root, 'voice/timings.json'),
    JSON.stringify({ say: { hook_0: 'Where does heat go?' }, lines: { hook_0: 1 } })
  )
  await writeFile(
    join(root, 'voice/word-times.json'),
    JSON.stringify({
      hook_0: [
        [0, 0.2],
        [0.2, 0.4],
        [0.4, 0.6],
        [0.6, 1]
      ]
    })
  )
  await writeFile(join(root, 'voice/hook_0.wav'), 'test audio')
  await writeFile(join(root, 'mix.wav'), 'test audio')
  const result = await buildResearchVideoPlayer({
    specPath: join(root, 'video.json'),
    voiceDirectory: join(root, 'voice'),
    engineDirectory: join(researchFilmResources().stageDirectory, ''),
    outputDirectory: join(root, 'output')
  })
  const archive = unzipSync(await readFile(result.sourcePath))
  expect(Buffer.from(archive['anims/satellite.js']).toString()).toBe(helper)
  expect(Buffer.from(archive['anims/hook.js']).toString()).toBe('satellite(k);')
  expect(await readFile(result.playerPath, 'utf8')).toContain(helper)
})

it('corrects invalid script syntax once without executing generated code in Node', async () => {
  const root = await directory()
  const writer = vi
    .fn()
    .mockResolvedValueOnce('function satellite( {')
    .mockResolvedValueOnce('function satellite(k) { throw new Error("browser only"); }')
    .mockResolvedValueOnce('```js\nsatellite(k);\n```')
  await writeResearchVideoAnimations(original, root, writer, new AbortController().signal)
  expect(writer.mock.calls[1][2]).toMatchObject({
    draft: 'function satellite( {',
    error: expect.any(String)
  })
  expect(await readFile(join(root, 'anims/hook.js'), 'utf8')).toBe('satellite(k);')
})

it('corrects the missing drawing callback from the T02 camera failure before rendering', async () => {
  const root = await directory()
  const writer = vi
    .fn()
    .mockResolvedValueOnce('function satellite(k) { k.circle(60, 60, 20); }')
    .mockResolvedValueOnce('satellite(k); k.camera({ x: 60, y: 60, zoom: 1.1 });')
    .mockResolvedValueOnce('k.camera({ x: 60, y: 60, zoom: 1.1 }, () => satellite(k));')

  await writeResearchVideoAnimations(original, root, writer, new AbortController().signal)

  expect(writer.mock.calls[2][2]).toMatchObject({
    error: expect.stringContaining('anims/hook.js: k.camera(options, draw)')
  })
  expect(await readFile(join(root, 'anims/hook.js'), 'utf8')).toContain('() => satellite(k)')
})

it('writes canonical cues into the animation checkpoint and the same script bytes', async () => {
  const root = await directory()
  const spec = structuredClone(original)
  spec.scenes[0].lines = [{ caption: 'Measured on day 4.' }, { caption: 'Heat exchange follows.' }]
  const writer = vi
    .fn()
    .mockResolvedValueOnce('function satellite(k) {}')
    .mockResolvedValueOnce(
      'k.cue("0:four"); k.seg("1.5s", "99.end+0.2"); k.since(`exchange`); k.timeline([["0:missing", 1]]);'
    )
  const saved = new Map<string, string>()
  await writeResearchVideoAnimations(spec, root, writer, new AbortController().signal, {
    read: async (key) => saved.get(key),
    save: async (key, value) => {
      saved.set(key, value)
    }
  })
  const canonical =
    'k.cue("0:4"); k.seg("0+1.5", "1+0.2"); k.since("1:exchange"); k.timeline([["0", 1]]);'
  expect(writer).toHaveBeenCalledTimes(2)
  expect([...saved.values()]).toContain(canonical)
  expect(await readFile(join(root, 'anims/hook.js'), 'utf8')).toBe(canonical)
})

it('retains a shared script after both visual repairs break a reviewed scene', async () => {
  const root = await directory()
  const helper = 'function satellite(k) { k.circle(10, 10, 6); }'
  const script = 'satellite(k);'
  const sharedPath = 'anims/satellite.js'
  const scenePath = 'anims/hook.js'
  const reviewed = new Map([
    [sharedPath, helper],
    [scenePath, script]
  ])
  const report = vi.fn()
  const saved = new Map<string, string>()
  const writer = vi
    .fn<NonNullable<Parameters<typeof writeResearchVideoAnimations>[2]>>()
    .mockResolvedValueOnce('function satellite(k, sceneBox) { k.circle(sceneBox.x, 10, 6); }')
    .mockResolvedValueOnce('function probe(k) { k.circle(10, 10, 6); }')
  await writeResearchVideoAnimations(
    original,
    root,
    writer,
    new AbortController().signal,
    {
      read: async (key) => saved.get(key),
      save: async (key, value) => {
        saved.set(key, value)
      }
    },
    undefined,
    [
      {
        script: sharedPath,
        scene: 'hook',
        message: 'Keep the label in the frame.',
        textLayout: true
      }
    ],
    reviewed,
    undefined,
    report
  )
  expect(writer).toHaveBeenCalledTimes(2)
  expect(writer).toHaveBeenLastCalledWith(
    expect.objectContaining({ path: sharedPath }),
    expect.anything(),
    expect.objectContaining({
      error: expect.stringContaining('anims/hook.js: satellite now requires 2 arguments')
    })
  )
  expect(report).toHaveBeenCalledWith(sharedPath, 'validation')
  expect(await readFile(join(root, sharedPath), 'utf8')).toBe(helper)
  expect(await readFile(join(root, scenePath), 'utf8')).toBe(script)
})

it('repairs a shared chart where it is called and saves the canonical matrix display', async () => {
  const root = await directory()
  const helperPath = 'anims/satellite.js'
  const scenePath = 'anims/hook.js'
  const drawing =
    'function satellite(k) { k.matrix({x:0,y:0,w:200,h:100}, { rows:["R"], cols:["C"], values:[[46]], display:true }); }'
  const scene = 'satellite(k);'
  const writer = vi
    .fn<NonNullable<Parameters<typeof writeResearchVideoAnimations>[2]>>()
    .mockResolvedValue(drawing)
  const saved = new Map<string, string>()
  await writeResearchVideoAnimations(
    original,
    root,
    writer,
    new AbortController().signal,
    {
      read: async (key) => saved.get(key),
      save: async (key, value) => {
        saved.set(key, value)
      }
    },
    undefined,
    [
      {
        script: scenePath,
        scene: 'hook',
        message: '16x9: Drawing error: k.matrix: Invalid cell display.',
        renderFailure: true
      }
    ],
    new Map([
      [helperPath, drawing],
      [scenePath, scene]
    ])
  )
  expect(writer).toHaveBeenCalledOnce()
  expect(writer).toHaveBeenCalledWith(
    expect.objectContaining({ path: helperPath, shared: true }),
    expect.anything(),
    expect.objectContaining({ error: expect.stringContaining('Invalid cell display') })
  )
  const canonical = drawing.replace('display:true', 'display:void 0')
  expect([...saved.values()]).toContain(canonical)
  expect(await readFile(join(root, helperPath), 'utf8')).toBe(canonical)
  expect(await readFile(join(root, scenePath), 'utf8')).toBe(scene)
})

it.each(['paper', 'surface'])('corrects opaque tint used as a %s fill', async (color) => {
  const root = await directory()
  const spec = parseResearchVideoScreenplay(JSON.stringify(original), 1)
  const writer = vi
    .fn<NonNullable<Parameters<typeof writeResearchVideoAnimations>[2]>>()
    .mockImplementation(async ({ shared }, _signal, correction) => {
      if (shared) return 'function satellite() {}'
      if (!correction) return `k.circle(50,50,20,{fill:k.tint("${color}",0)});`
      expect(correction.error).toContain('For an unfilled shape use fill: null')
      return 'k.circle(50,50,20,{fill:null,stroke:k.alpha("blue",0.4)});'
    })
  await writeResearchVideoAnimations(spec, root, writer, new AbortController().signal)
  expect(await readFile(join(root, 'anims/hook.js'), 'utf8')).toContain('fill:null')
})

it('repairs shared layout for thin callers and shared labels while retaining local drawing ownership', async () => {
  const root = await directory()
  const helper = 'anims/satellite.js'
  const makeScene = (id: string): VideoScene => ({
    id,
    msg: 0,
    lines: [{ caption: 'Measured evidence.' }],
    panels: [{ type: 'animation', script: `anims/${id}.js`, use: [helper] }]
  })
  const spec = {
    scenes: [makeScene('setup'), makeScene('method'), makeScene('result'), makeScene('limit')]
  }
  const previous =
    'function satellite(k, options = {}) { k.text("FN", 10, 12); k.text(11, 10, 12); if (options.label) k.label(options.label, 10, 30); }'
  const wrapper =
    'const p = k.seg(0, 1); k.alpha("blue", p); k.flow({x:0,y:0,w:100,h:100}, ["1fr"]); satellite(k, p);'
  const mixed = 'k.text("Local label", 15, 12); satellite(k, {label: "Local label"});'
  const forwarded = 'k.text("Scene heading", 15, 12); satellite(k, {label: "200 IMAGES"});'
  const reviewed = new Map([
    [helper, previous],
    ['anims/setup.js', wrapper],
    ['anims/method.js', mixed],
    ['anims/result.js', mixed],
    ['anims/limit.js', forwarded]
  ])
  const writer = vi
    .fn<NonNullable<Parameters<typeof writeResearchVideoAnimations>[2]>>()
    .mockImplementation(async (input) =>
      input.shared
        ? 'function satellite(k) { k.matrix({x:0,y:0,w:200,h:100}, {rows:["FN"],cols:["Result"],values:[[11]]}); }'
        : 'satellite(k);'
    )
  const saved = new Map<string, string>()
  await writeResearchVideoAnimations(
    spec,
    root,
    writer,
    new AbortController().signal,
    {
      read: async (key) => saved.get(key),
      save: async (key, value) => {
        saved.set(key, value)
      }
    },
    undefined,
    [
      {
        scene: 'setup',
        script: 'anims/setup.js',
        textLayout: true,
        message: 'rect is 8 px outside the canvas'
      },
      {
        scene: 'method',
        script: 'anims/method.js',
        textLayout: true,
        message: '9x16: Overlapping labels at 0.65s into the scene: "FN" / "11".'
      },
      {
        scene: 'result',
        script: 'anims/result.js',
        textLayout: true,
        message: 'text "Local label" is 8 px outside the canvas'
      },
      {
        scene: 'limit',
        script: 'anims/limit.js',
        textLayout: true,
        message: 'text "200 IMAGES" is 23 px outside the canvas'
      }
    ],
    reviewed
  )
  expect(writer.mock.calls.map(([input]) => input.path)).toEqual([helper, 'anims/result.js'])
  expect(writer.mock.calls[0][2]).toMatchObject({ draft: previous })
  expect(writer.mock.calls[0][2]?.error).toContain('Scene setup')
  expect(writer.mock.calls[0][2]?.error).toContain('Scene method')
  expect(writer.mock.calls[0][2]?.error).toContain('Scene limit')
  expect(writer.mock.calls[0][2]?.error).toContain('k.matrix')
  expect(writer.mock.calls[0][2]?.error).not.toContain('Local label')
  expect(await readFile(join(root, 'anims/setup.js'), 'utf8')).toBe(wrapper)
  expect(await readFile(join(root, 'anims/limit.js'), 'utf8')).toBe(forwarded)
})

it('requires executable Session App usage when the screenplay includes the module', async () => {
  const root = await directory()
  const writer = vi
    .fn()
    .mockResolvedValueOnce('function satellite(k) {}')
    .mockResolvedValueOnce('k.text("window.APP.chart(k.ctx)", 30, 30);')
    .mockResolvedValueOnce('window.APP.chart(k.ctx);')
  await writeResearchVideoAnimations(
    { ...original, libs: ['libs/app.js'] } as typeof original,
    root,
    writer,
    new AbortController().signal
  )
  expect(writer.mock.calls[2][2].error).toContain('Displaying the call as text')
  expect(await readFile(join(root, 'anims/hook.js'), 'utf8')).toBe('window.APP.chart(k.ctx);')
})

it.each([true, false])(
  'requires the App in the opening only if the later scene omits it (later call: %s)',
  async (laterCall) => {
    const root = await directory()
    const spec = {
      ...original,
      libs: ['libs/app.js'],
      scenes: [
        ...original.scenes,
        {
          ...original.scenes[0],
          id: 'result',
          panels: [{ type: 'animation', script: 'anims/result.js' }]
        }
      ]
    }
    const call = 'window.APP.chart(k.ctx);'
    const writer = vi.fn(async (input: { path: string; requiresSessionAppCall?: boolean }) => {
      if (input.path === 'anims/satellite.js') return 'function satellite(k) {}'
      if (input.path === 'anims/hook.js')
        return input.requiresSessionAppCall ? call : 'satellite(k);'
      return laterCall ? call : 'k.text("Comparison", 30, 30);'
    })
    await writeResearchVideoAnimations(spec, root, writer, new AbortController().signal)
    expect(writer).toHaveBeenCalledTimes(3)
    expect(writer.mock.calls.at(-1)?.[0]).toMatchObject({ path: 'anims/hook.js' })
    expect(await readFile(join(root, 'anims/hook.js'), 'utf8')).toBe(
      laterCall ? 'satellite(k);' : call
    )
    if (laterCall) expect(await readFile(join(root, 'anims/result.js'), 'utf8')).toBe(call)
  }
)

it('accepts an approved App call through its shared module resolver', async () => {
  const root = await directory()
  const writer = vi
    .fn()
    .mockResolvedValueOnce(
      `
      function subjectModule() {
        const host = typeof window !== 'undefined' ? window : null;
        if (!host || !host.APP) return null;
        return typeof host.APP.drawControlChart === 'function' ? host.APP : null;
      }
      function satellite(k) {
        const app = subjectModule();
        if (app) app.drawControlChart(k.ctx, k.t, k.W, k.H);
      }
    `
    )
    .mockResolvedValueOnce('satellite(k);')
  const spec = { ...original, libs: ['libs/app.js'] }
  await writeResearchVideoAnimations(spec, root, writer, new AbortController().signal)
  expect(writer).toHaveBeenCalledTimes(2)
  expect(await readFile(join(root, 'anims/hook.js'), 'utf8')).toBe('satellite(k);')
})

it('classifies markup only after a syntax failure and preserves legal JavaScript', async () => {
  const root = await directory()
  const writer = vi
    .fn()
    .mockResolvedValueOnce('  ```svg\n<SVG />\n```')
    .mockResolvedValueOnce('function satellite(k) { k.rect(0, 0, 10, 10); }')
    .mockResolvedValueOnce('const svg = `<svg></svg>`; if (1 < 2 && svg) satellite(k);')
  const report = vi.fn()
  await writeResearchVideoAnimations(
    original,
    root,
    writer,
    new AbortController().signal,
    undefined,
    undefined,
    undefined,
    undefined,
    report
  )
  expect(writer).toHaveBeenCalledTimes(3)
  expect(writer.mock.calls[1][2].error).toMatch(
    /anims\/satellite\.js.*shared drawing functions.*raw SVG or HTML markup/
  )
  expect(report).toHaveBeenCalledOnce()
  expect(report).toHaveBeenCalledWith(
    expect.objectContaining({
      animationFile: 'anims/satellite.js',
      role: 'shared',
      category: 'markup',
      completed: 0,
      total: 2
    }),
    'draft',
    expect.stringContaining('<')
  )
  expect(await readFile(join(root, 'anims/hook.js'), 'utf8')).toContain('1 < 2')
})

it.each(['../escape.js', 'anims/../escape.js', 'C:\\escape.js', 'anims/SATELLITE.js'])(
  'rejects unsafe or conflicting animation paths before asking the model: %s',
  async (script) => {
    const root = await directory()
    const spec = structuredClone(original)
    spec.scenes[0].panels[1].script = script
    const writer = vi.fn()
    await expect(
      writeResearchVideoAnimations(spec, root, writer, new AbortController().signal)
    ).rejects.toThrow()
    expect(writer).not.toHaveBeenCalled()
  }
)

it('does not persist model output after cancellation', async () => {
  const root = await directory()
  const controller = new AbortController()
  await expect(
    writeResearchVideoAnimations(
      original,
      root,
      async () => {
        controller.abort()
        return 'function satellite() {}'
      },
      controller.signal
    )
  ).rejects.toThrow()
  await expect(readFile(join(root, 'anims/satellite.js'))).rejects.toThrow()
})

it.each(['complete', 'invalid', 'truncated', 'cancelled'])(
  'bounds animation truncation recovery when the replacement is %s',
  async (replacement) => {
    const root = await directory()
    const controller = new AbortController()
    const writer = vi.fn().mockRejectedValueOnce(new ResearchFilmOutputLimitError('output limit'))
    writer.mockImplementation(async () => {
      if (replacement === 'cancelled') controller.abort()
      if (replacement === 'truncated') throw new ResearchFilmOutputLimitError('output limit')
      return replacement === 'invalid' ? 'function(' : 'function satellite() {}'
    })
    const result = writeResearchVideoAnimations(original, root, writer, controller.signal)
    if (replacement === 'complete') {
      await result
      expect(writer).toHaveBeenCalledTimes(3) // Two helper attempts, then one scene.
      expect(await readFile(join(root, 'anims/satellite.js'), 'utf8')).toBe(
        'function satellite() {}'
      )
    } else {
      await expect(result).rejects.toThrow()
      expect(writer).toHaveBeenCalledTimes(2)
      await expect(readFile(join(root, 'anims/satellite.js'))).rejects.toMatchObject({
        code: 'ENOENT'
      })
    }
    expect(writer.mock.calls[1][2]).toMatchObject({
      draft: '',
      error: expect.stringContaining('complete replacement')
    })
  }
)

it('accepts the original checklist type and rejects added artwork fields', () => {
  const spec = structuredClone(original)
  const panels: unknown[] = spec.scenes[0].panels
  panels.push({ type: 'checklist', items: [{ text: 'Measured', state: 'pass' }] })
  expect(parseResearchVideoScreenplay(JSON.stringify(spec), 1).scenes[0].panels[2].type).toBe(
    'checklist'
  )
  Object.assign(spec.scenes[0].panels[1], { artwork: {} })
  expect(() => parseResearchVideoScreenplay(JSON.stringify(spec), 1)).toThrow()
})

it('finishes helpers before scheduling at most two scene writers with identical helper inputs', async () => {
  const root = await directory()
  const spec = structuredClone(original)
  spec.scenes = ['first', 'second', 'third'].map((id) => ({
    ...structuredClone(original.scenes[0]),
    id,
    panels: [
      {
        type: 'animation',
        script: `anims/${id}.js`,
        use: ['anims/satellite.js'],
        size: 'band',
        box: 'plain'
      }
    ]
  }))
  let active = 0,
    peak = 0,
    helpersReady = false
  const started: string[] = []
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const result = writeResearchVideoAnimations(
    spec,
    root,
    async (input) => {
      if (input.shared) {
        helpersReady = true
        return 'function satellite() {}'
      }
      expect(helpersReady).toBe(true)
      expect(input.sharedFiles).toEqual({ 'anims/satellite.js': 'function satellite() {}' })
      peak = Math.max(peak, ++active)
      started.push(input.path)
      if (started.length <= 2) await gate
      active--
      return 'satellite(k);'
    },
    new AbortController().signal
  )
  await vi.waitFor(() => expect(started).toHaveLength(2))
  release()
  await result
  expect(peak).toBe(2)
  expect(started).toHaveLength(3)
})

it('aborts and drains the other animation writer before rejecting and starts no queued scenes', async () => {
  const root = await directory()
  const spec = structuredClone(original)
  spec.scenes[0].panels = ['fail', 'wait', 'queued'].map((name) => ({
    type: 'animation',
    script: `anims/${name}.js`,
    use: [],
    size: 'band',
    box: 'plain'
  }))
  let release: () => void = () => {},
    fail: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const failure = new Promise<void>((resolve) => {
    fail = resolve
  })
  let otherSignal: AbortSignal | undefined
  let settled = false
  const started: string[] = []
  const result = writeResearchVideoAnimations(
    spec,
    root,
    async (input, signal) => {
      started.push(input.path)
      if (input.path === 'anims/fail.js') {
        await failure
        throw new Error('authoring failed')
      }
      otherSignal = signal
      await gate
      return 'k.ctx.fillRect(0, 0, 1, 1);'
    },
    new AbortController().signal
  )
  const rejection = expect(
    result.finally(() => {
      settled = true
    })
  ).rejects.toThrow('authoring failed')
  await vi.waitFor(() => expect(started).toHaveLength(2))
  fail()
  await vi.waitFor(() => expect(otherSignal?.aborted).toBe(true))
  expect(settled).toBe(false)
  release()
  await rejection
  expect(started).toEqual(['anims/fail.js', 'anims/wait.js'])
  await expect(readFile(join(root, 'anims/wait.js'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('corrects an undefined helper and accepts the real shared function and global calls', async () => {
  const root = await directory()
  const spec = parseResearchVideoScreenplay(JSON.stringify(original), 1)
  const writer = vi.fn(async (input, _signal, correction) => {
    if (input.shared) return 'function satellite(k) { k.ctx.fillRect(0, 0, 1, 1); }'
    if (!correction) return 'drawSubjectLegend(k);'
    expect(correction.error).toContain('drawSubjectLegend is not defined')
    expect(correction.error).toContain('Available shared functions: satellite.')
    return 'requestAnimationFrame(() => satellite(k)); parseInt("10"); Number(3);'
  })
  await writeResearchVideoAnimations(spec, root, writer, new AbortController().signal)
  expect(writer.mock.calls).toHaveLength(3)
  expect(await readFile(join(root, 'anims/hook.js'), 'utf8')).toContain('satellite(k)')
})

it('reuses a completed visual repair when a sibling fails and the same feedback is retried', async () => {
  const spec = structuredClone(original)
  spec.scenes[0].panels = ['finished', 'gap'].map((name) => ({
    type: 'animation',
    script: `anims/${name}.js`,
    use: [],
    size: 'band',
    box: 'plain'
  }))
  const firstRoot = await directory()
  const secondRoot = await directory()
  const saved = new Map<string, string>()
  const completed = Promise.withResolvers<void>()
  const checkpoint = {
    read: async (key: string): Promise<string | undefined> => saved.get(key),
    save: async (key: string, value: string): Promise<void> => {
      saved.set(key, value)
      if (value.includes('repaired marker')) completed.resolve()
    }
  }
  const visual = ['9x16', '16x9'].flatMap((aspect) =>
    ['finished', 'gap'].map((script) => ({
      scene: 'hook',
      script: `anims/${script}.js`,
      message: `${aspect}: text overlaps the chart at 1.25s into the scene`,
      textLayout: true
    }))
  )
  const signal = new AbortController().signal
  await expect(
    writeResearchVideoAnimations(
      spec,
      firstRoot,
      async (input, _signal, correction) => {
        expect(correction?.purpose).toBe('visual-repair')
        expect(correction?.error.match(/text overlaps the chart/g)).toHaveLength(1)
        if (input.path.endsWith('/finished.js'))
          return 'k.ctx.fillRect(0, 0, 1, 1); // repaired marker'
        await completed.promise
        throw new Error('provider timed out')
      },
      signal,
      checkpoint,
      undefined,
      visual
    )
  ).rejects.toThrow('provider timed out')
  const writer = vi.fn(async () => 'k.ctx.fillRect(1, 1, 1, 1);')
  await writeResearchVideoAnimations(
    spec,
    secondRoot,
    writer,
    signal,
    checkpoint,
    undefined,
    visual
  )
  expect(writer).toHaveBeenCalledOnce()
  expect(writer).toHaveBeenCalledWith(
    expect.objectContaining({ path: 'anims/gap.js' }),
    expect.anything(),
    expect.anything()
  )
  expect(await readFile(join(secondRoot, 'anims/finished.js'), 'utf8')).toContain('repaired marker')
})

it.each([
  'k.seg("0", "at about 4 seconds")',
  'k.seg("**bare**", 1)',
  'k.since(`?`)',
  'k.timeline([[0, "ignored"], ["after the result", 1]])'
])('corrects literal caption timing in %s', async (invalid) => {
  const root = await directory()
  const valid =
    'k.timeline([["0:heat", "exchange"], [k.since("end-1"), 2]]); k.seg(0, "0.end", "linear");'
  const writer = vi
    .fn()
    .mockResolvedValueOnce('function satellite() {}')
    .mockResolvedValueOnce(invalid)
    .mockResolvedValueOnce(valid)
  await writeResearchVideoAnimations(original, root, writer, new AbortController().signal)
  expect(writer.mock.calls[2][2].error).toContain('invalid cue')
  expect(await readFile(join(root, 'anims/hook.js'), 'utf8')).toBe(valid)
})

it('unwraps a single JS response and records only syntax punctuation from rejected markup', async () => {
  const root = await directory()
  const code = 'const literal = "<think>keep</think>"; satellite(k);'
  const writer = vi
    .fn()
    .mockResolvedValueOnce('function satellite() {}')
    .mockResolvedValueOnce('<think>private thoughts</think>\n<table id="patient123">')
    .mockResolvedValueOnce(
      '<think>private</think>\nHere is the script:\n```js\n' + code + '\n```\nDone.'
    )
  const report = vi.fn()
  await writeResearchVideoAnimations(
    original,
    root,
    writer,
    new AbortController().signal,
    undefined,
    undefined,
    undefined,
    undefined,
    report
  )
  expect(report.mock.calls[0][0].category).toBe('markup')
  expect(report.mock.calls[0][2]).toMatch(/^<[^a-z0-9]*>$/i)
  expect(await readFile(join(root, 'anims/hook.js'), 'utf8')).toBe(code)
})

it.each(['layout', 'render', 'transport'] as const)(
  'retains only a playable layout repair on %s failure',
  async (kind) => {
    const root = await directory()
    const spec = structuredClone(original)
    const scripts = ['anims/matrix.js', 'anims/prevalence.js', 'anims/metrics.js']
    spec.scenes[0].panels = scripts.map((script) => ({
      type: 'animation',
      script,
      use: [],
      size: 'band',
      box: 'plain'
    }))
    const old = 'k.ctx.fillRect(0, 0, 2, 2);'
    const reviewed = new Map(scripts.map((name) => [name, old]))
    const fixes = scripts.map((script, i) => ({
      script,
      scene: 'hook',
      message: 'review finding',
      ...(i === 1 || kind === 'render' ? { renderFailure: true as const } : { textLayout: true })
    }))
    const warn = vi.fn()
    const writer = vi.fn(async ({ path }) => {
      if (path !== scripts[0]) return 'k.ctx.fillRect(1, 1, 2, 2);'
      if (kind === 'transport') throw new Error('transport unavailable')
      return '<div/>'
    })
    const pending = writeResearchVideoAnimations(
      spec,
      root,
      writer,
      new AbortController().signal,
      undefined,
      undefined,
      fixes,
      reviewed,
      undefined,
      warn
    )
    if (kind !== 'layout') {
      await expect(pending).rejects.toThrow(
        kind === 'render' ? 'Could not compile' : 'transport unavailable'
      )
      expect(warn).not.toHaveBeenCalled()
      return
    }
    await pending
    expect(writer.mock.calls.filter(([input]) => input.path === scripts[0])).toHaveLength(2)
    expect(warn).toHaveBeenCalledWith(scripts[0], 'markup')
    expect(await readFile(join(root, scripts[0]), 'utf8')).toBe(old)
    for (const script of scripts.slice(1))
      expect(await readFile(join(root, script), 'utf8')).toContain('fillRect(1, 1')
  }
)
