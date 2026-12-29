import { writeDurableJsonFile } from '@aipoch/durable-files'
import { randomUUID } from 'node:crypto'
import { localNarrationIdentity } from '@aipoch/speech/kokoro'
import { remoteSpeechIdentity } from '@aipoch/research-film'
import {
  parseResearchVideoScreenplay,
  ResearchFilmOutputLimitError,
  SCENE_VIDEO_ALIGNMENT_ENGINE,
  ResearchVideoBuildCleanupError,
  ResearchVideoSpeechCleanupError
} from '@aipoch/research-film'
import { afterEach, expect, it, vi, type Mock } from 'vitest'
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { PersistedChatSession } from '../../shared/session-persistence'
import {
  createLinearConversationGraph,
  forkEditedConversationMessage
} from '../../shared/conversation-graph'
import {
  RESEARCH_FILM_BUSY_MESSAGE,
  RESEARCH_FILM_OUTPUT_LIMIT_MESSAGE,
  type ResearchVideoActiveSession
} from '../../shared/research-video-presentation'
import {
  digestFilmInput,
  filmAuthoringCheckpoint,
  filmConversationDigest,
  PENDING_FILM_OWNER,
  REPAIR_CANDIDATE_DIRECTORY,
  pendingFilmSchema,
  pendingFilmOwnerSchema
} from './checkpoint'
import { createResearchFilmLifecycle } from './lifecycle'
import { createResearchVideoPresentationOwner } from './presentation'
import { ResearchFilmProviderError } from './provider-failure'
import { researchVideoSessionSource, researchVideoGenerationBlock } from './session-source'
import { researchFilmScopeKey } from './stored-presentation'

const { timing } = vi.hoisted(() => ({ timing: vi.fn() }))
vi.mock('@aipoch/diagnostics/node', async (original) => ({
  ...(await original<typeof import('@aipoch/diagnostics/node')>()),
  createLogger: () => ({ info: timing, warn: timing })
}))

vi.mock('@aipoch/durable-files', async (original) => {
  const actual = await original<typeof import('@aipoch/durable-files')>()
  return { ...actual, writeDurableJsonFile: vi.fn(actual.writeDurableJsonFile) }
})

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})
const request = { projectId: 'project', sessionId: 'session' }
const session = {
  id: 'session',
  projectId: 'project',
  title: 'Rainfall',
  revision: 4,
  messages: [
    { id: 'question', role: 'user', content: 'Study rainfall.', status: 'complete', eventIds: [] },
    {
      id: 'result',
      role: 'agent',
      content: 'The observed trend was uncertain.',
      status: 'complete',
      eventIds: []
    }
  ],
  packageOrigin: { imported: true }
} as unknown as PersistedChatSession
const script = JSON.stringify({
  title: 'Rainfall uncertainty',
  scenes: [
    {
      msg: 1,
      lines: [{ caption: 'The observed trend was uncertain.' }],
      panels: [
        { type: 'title', text: 'Uncertain trend' },
        {
          type: 'illustration',
          description: 'An uncertain trend',
          elements: [{ kind: 'line', x: 100, y: 100, x2: 500, y2: 100, motion: 'draw' }]
        }
      ]
    }
  ]
})
type Options = Parameters<typeof createResearchVideoPresentationOwner>[0]
async function fixture(): Promise<{
  options: Options & {
    writeScreenplay: Mock<Options['writeScreenplay']>
    generate: Mock<Options['generate']>
  }
  release: Mock<() => void>
  setRoot(next: string): void
}> {
  let root = await mkdtemp(join(tmpdir(), 'research-presentation-'))
  roots.push(root)
  const release = vi.fn()
  const models = {
    getSnapshot: vi.fn(async () => ({ availability: 'notInstalled' })),
    acquireUse: vi.fn(async () => ({
      release,
      revision: 'model',
      assets: [{ file: 'model_quantized.onnx', path: join(root, 'model_quantized.onnx') }]
    }))
  } as unknown as Options['models']
  const loadSession = vi.fn(async () => session)
  const writeScreenplay = vi.fn(
    async (
      _source: ReturnType<typeof researchVideoSessionSource>,
      _signal: AbortSignal
    ): Promise<string> => {
      void _source
      void _signal
      return script
    }
  )
  const generate = vi.fn<Options['generate']>(async (input) => {
    await mkdir(input.outputDirectory)
    const playerPath = join(input.outputDirectory, 'player.html'),
      sourcePath = join(input.outputDirectory, 'sources.zip')
    await writeFile(playerPath, '<html>Generated</html>')
    await writeFile(sourcePath, 'source')
    return { playerPath, sourcePath, duration: 4.85, preparationMs: 10 }
  })
  const options = {
    dataRoot: () => root,
    models,
    loadSession,
    writeScreenplay,
    generate,
    engineDirectory: root
  }
  return {
    options,
    release,
    setRoot: (next: string) => {
      root = next
      roots.push(next)
    }
  }
}
it('grants scene export only to the recorded player in its Session scope', async () => {
  const f = await fixture()
  const owner = createResearchVideoPresentationOwner(f.options)
  const root = await realpath(f.options.dataRoot())
  const base = join(
    root,
    'research-video-presentations',
    researchFilmScopeKey({ ...request, mode: 'scene-video' })
  )
  const id = '9d804b04-48fb-4d26-87c9-21812e37d774'
  const output = join(base, id, 'output')
  await mkdir(output, { recursive: true })
  await writeFile(join(base, 'latest.json'), JSON.stringify({ id, title: 'Scene', duration: 1 }))
  await writeFile(join(output, 'player.html'), '<html></html>')
  await writeFile(join(output, 'sources.zip'), 'source')
  const file = { ...request, path: join(output, 'player.html') }
  await expect(owner.isSceneVideoFile(file)).resolves.toBe(true)
  await expect(owner.isSceneVideoFile({ ...file, sessionId: 'other' })).resolves.toBe(false)
  await expect(owner.isSceneVideoFile({ ...file, path: join(root, 'player.html') })).resolves.toBe(
    false
  )
  await owner.close()
})
it('checks a local Web job in its own player when the host also serves desktop', async () => {
  const f = await fixture()
  const reviewPlayer = vi.fn(async () => [])
  const webPlayer = { prepare: vi.fn(async () => {}), review: vi.fn(async () => []) }
  const confirmSessionApp = vi.fn(async () => true)
  const owner = createResearchVideoPresentationOwner({
    ...f.options,
    reviewPlayer,
    webPlayer,
    confirmSessionApp
  })
  try {
    await owner.start(request, 'web')
    await vi.waitFor(async () => expect((await owner.status(request)).result).toBeDefined())
    expect(webPlayer.prepare).toHaveBeenCalledOnce()
    expect(webPlayer.review).toHaveBeenCalledOnce()
    expect(reviewPlayer).not.toHaveBeenCalled()
    expect(confirmSessionApp).not.toHaveBeenCalled()
  } finally {
    await owner.close()
  }
})
it('keeps the previous film available while reviewing a replacement, and withholds failed revisions', async () => {
  const f = await fixture()
  const first = Promise.withResolvers<[]>()
  const issue = { scene: 'scene-1', message: 'Panel covers the caption' }
  const reviewPlayer = vi
    .fn()
    .mockResolvedValueOnce([])
    .mockImplementationOnce(() => first.promise)
    .mockResolvedValue([issue])
  const owner = createResearchVideoPresentationOwner({ ...f.options, reviewPlayer })
  try {
    await owner.start(request)
    await vi.waitFor(async () => expect((await owner.status(request)).result).toBeDefined())
    const original = (await owner.status(request)).result!
    await vi.waitFor(() => expect(f.release).toHaveBeenCalledTimes(1))
    await owner.start(request)
    await vi.waitFor(() => expect(reviewPlayer).toHaveBeenCalledTimes(2))
    expect(await owner.status(request)).toMatchObject({
      result: original,
      progress: { phase: 'verifying' }
    })
    first.resolve([])
    await vi.waitFor(async () =>
      expect((await owner.status(request)).result?.id).not.toBe(original.id)
    )
    const approved = (await owner.status(request)).result!
    await vi.waitFor(() => expect(f.release).toHaveBeenCalledTimes(2))
    await owner.start(request)
    await vi.waitFor(async () =>
      expect(await owner.status(request)).toMatchObject({
        result: approved,
        progress: { phase: 'failed' },
        error: expect.stringContaining(issue.message)
      })
    )
    expect(reviewPlayer).toHaveBeenCalledTimes(6)
  } finally {
    first.resolve([])
    await owner.close()
  }
})

it('retains a published layout warning when reloading the film receipt', async () => {
  const f = await fixture()
  const options = {
    ...f.options,
    reviewPlayer: vi.fn(async () => [
      { scene: 'scene-1', textLayout: true, message: 'Two chart labels overlap' }
    ])
  }
  const owner = createResearchVideoPresentationOwner(options)
  try {
    await owner.start(request)
    await vi.waitFor(async () => expect((await owner.status(request)).result).toBeDefined())
  } finally {
    await owner.close()
  }

  const reopened = createResearchVideoPresentationOwner(options)
  try {
    expect((await reopened.status(request)).result).toMatchObject({ visualIssueCount: 1 })
  } finally {
    await reopened.close()
  }
})

it('generates a persistent presentation directly from read-only history without changing it', async () => {
  const f = await fixture(),
    owner = createResearchVideoPresentationOwner(f.options)
  timing.mockClear()
  const before = JSON.stringify(session)
  expect(await owner.status(request)).toEqual({})
  expect(f.options.writeScreenplay).not.toHaveBeenCalled()
  await owner.start(request)
  await owner.start(request)
  await vi.waitFor(async () => expect((await owner.status(request)).result).toBeDefined())
  const result = (await owner.status(request)).result!
  expect(await readFile(result.playerPath, 'utf8')).toContain('Generated')
  expect(f.options.writeScreenplay.mock.calls[0][0].messages).toEqual([
    expect.objectContaining({ i: 0, id: 'question', role: 'user' }),
    expect.objectContaining({
      id: 'result',
      role: 'agent',
      md: 'The observed trend was uncertain.'
    })
  ])
  expect(f.options.writeScreenplay).toHaveBeenCalledTimes(1)
  expect(f.options.generate).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(session)).toBe(before)
  await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
  expect(timing).toHaveBeenCalledWith('generation timing', {
    invocationId: expect.any(String),
    operationId: result!.id,
    attempt: 1,
    sessionId: request.sessionId,
    activeBranchId: undefined,
    mode: 'research-explanation',
    surface: 'electron',
    phase: 'publishing',
    filmStep: 5,
    filmDurationSeconds: result.duration,
    visualIssueCount: result.visualIssueCount,
    outcome: 'completed',
    totalMs: expect.any(Number),
    stagesMs: {
      preparing: expect.any(Number),
      images: expect.any(Number),
      readiness: expect.any(Number),
      'narration-acquire': expect.any(Number),
      writing: expect.any(Number),
      animations: expect.any(Number),
      loading: expect.any(Number),
      publishing: expect.any(Number)
    }
  })
  expect(JSON.stringify(timing.mock.calls)).not.toContain('Rainfall')
  await owner.close()
  const reopened = createResearchVideoPresentationOwner(f.options)
  expect((await reopened.status(request)).result).toEqual(result)
  expect(await reopened.status({ ...request, sessionId: 'other' })).toEqual({
    generationBlock: 'unavailable'
  })
  const moved = f.options.dataRoot() + '-moved'
  await rename(f.options.dataRoot(), moved)
  f.setRoot(moved)
  expect((await reopened.status(request)).result?.playerPath).toContain(moved)
  await reopened.close()
})

it('projects admitted Film work for both modes and clears it on completion or cancellation', async () => {
  const f = await fixture()
  const writeReplay = vi.fn(async () =>
    JSON.stringify({
      schemaVersion: 1,
      title: 'Rainfall replay',
      scenes: [
        {
          id: 's1',
          evidenceIds: ['message:result'],
          narration: 'The recorded answer reports an uncertain trend.'
        }
      ]
    })
  )
  const changes: Array<readonly ResearchVideoActiveSession[]> = []
  const onOutcome = vi.fn()
  const owner = createResearchVideoPresentationOwner({
    ...f.options,
    writeReplay,
    onOutcome,
    onActivityChanged: (sessions) => changes.push(sessions)
  })
  const generate = f.options.generate.getMockImplementation()!
  const explanationGate = Promise.withResolvers<void>()
  f.options.generate.mockImplementation(async (input, signal) => {
    await explanationGate.promise
    return generate(input, signal)
  })
  const replay = { ...request, mode: 'operation-replay' as const }
  const replayGate = Promise.withResolvers<void>()

  try {
    expect(owner.activeSessions()).toEqual([])
    await owner.start(request)
    expect(owner.activeSessions()).toEqual([request])
    expect(changes.at(-1)).toEqual([request])
    expect(await owner.status(replay)).toMatchObject({
      preflightError: RESEARCH_FILM_BUSY_MESSAGE,
      blockingSession: request
    })

    explanationGate.resolve()
    await vi.waitFor(async () => expect((await owner.status(request)).result).toBeDefined())
    await vi.waitFor(() => expect(owner.activeSessions()).toEqual([]))
    expect(changes.at(-1)).toEqual([])
    expect((await owner.status(replay)).blockingSession).toBeUndefined()
    expect(onOutcome).toHaveBeenCalledExactlyOnceWith({
      ...request,
      originId: (await owner.status(request)).result!.id,
      outcome: 'completed'
    })

    f.options.generate.mockImplementation(async (input, signal) => {
      await Promise.race([
        replayGate.promise,
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      ])
      return generate(input, signal)
    })
    await owner.start(replay)
    expect(owner.activeSessions()).toEqual([request])
    expect((await owner.status(request)).blockingSession).toEqual(replay)
    owner.cancel(replay)
    expect(owner.activeSessions()).toEqual([])
    expect(changes.at(-1)).toEqual([])
    await vi.waitFor(async () =>
      expect((await owner.status(replay)).progress?.phase).toBe('cancelled')
    )
    expect(onOutcome).toHaveBeenCalledOnce()
  } finally {
    explanationGate.resolve()
    replayGate.resolve()
    await owner.close()
  }
})

it('clears the Film activity projection when authoring fails', async () => {
  const f = await fixture()
  const changes: Array<readonly ResearchVideoActiveSession[]> = []
  const onOutcome = vi.fn()
  const authoring = Promise.withResolvers<void>()
  f.options.writeScreenplay.mockImplementation(async () => {
    await authoring.promise
    throw new Error('authoring stopped')
  })
  const owner = createResearchVideoPresentationOwner({
    ...f.options,
    onOutcome,
    onActivityChanged: (sessions) => changes.push(sessions)
  })

  try {
    await owner.start(request)
    expect(owner.activeSessions()).toEqual([request])
    authoring.resolve()
    await vi.waitFor(async () =>
      expect((await owner.status(request)).error).toContain('authoring stopped')
    )
    await vi.waitFor(() => expect(owner.activeSessions()).toEqual([]))
    expect(changes.at(-1)).toEqual([])
    expect(onOutcome).toHaveBeenCalledExactlyOnceWith({
      ...request,
      originId: expect.any(String),
      outcome: 'failed'
    })
  } finally {
    authoring.resolve()
    await owner.close()
  }
})

it('continues exactly once for the requesting session when narration finishes in the background', async () => {
  const f = await fixture()
  const download = Promise.withResolvers<Awaited<ReturnType<Options['models']['installForUse']>>>()
  f.options.models.installForUse = vi.fn(() => download.promise)
  const onActivityChanged = vi.fn()
  const owner = createResearchVideoPresentationOwner({ ...f.options, onActivityChanged })
  const start = { ...request, installNarration: true }
  try {
    expect((await owner.start(start)).narrationDownload).toBeDefined()
    expect((await owner.start(start)).narrationDownload).toBeDefined()
    expect(owner.activeSessions()).toEqual([request])
    const other = { ...request, sessionId: 'other' }
    expect((await owner.status(other)).narrationDownload).toBeUndefined()
    owner.cancel(other)
    expect(f.options.writeScreenplay).not.toHaveBeenCalled()
    download.resolve({ ...(await f.options.models.getSnapshot()), availability: 'ready' })
    await vi.waitFor(async () => expect((await owner.status(request)).result).toBeDefined())
    await vi.waitFor(() => expect(owner.activeSessions()).toEqual([]))
    expect(f.options.models.installForUse).toHaveBeenCalledOnce()
    expect(f.options.writeScreenplay).toHaveBeenCalledOnce()
    expect(onActivityChanged.mock.calls).toEqual([[[request]], [[]]])
  } finally {
    await owner.close()
  }
})
it('cancels the background authoring operation and releases the model lease', async () => {
  const f = await fixture()
  f.options.writeScreenplay.mockImplementation(
    (_source, signal) =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
  )
  const owner = createResearchVideoPresentationOwner(f.options)
  await owner.start(request)
  await vi.waitFor(() => expect(f.options.writeScreenplay).toHaveBeenCalled())
  owner.cancel({ ...request, sessionId: 'other' })
  expect((await owner.status(request)).progress?.phase).toBe('writing')
  const startedAt = (await owner.status(request)).progress!.startedAt
  expect(owner.cancelObserved({ ...request, branchId: 'other-branch' }, startedAt)).toBe(false)
  expect(owner.cancelObserved(request, startedAt - 1)).toBe(false)
  expect(owner.cancelObserved(request, startedAt)).toBe(true)
  await vi.waitFor(async () =>
    expect((await owner.status(request)).progress?.phase).toBe('cancelled')
  )
  await owner.close()
  const progress = (await owner.status(request)).progress!
  expect(progress.endedAt).toBeGreaterThanOrEqual(progress.startedAt)
  expect((await owner.status(request)).progress?.endedAt).toBe(progress.endedAt)
  expect(f.options.generate).not.toHaveBeenCalled()
  expect(f.release).toHaveBeenCalledOnce()
})

it('releases Film admission when a cancelled narration install is still draining', async () => {
  const f = await fixture()
  const install = Promise.withResolvers<Awaited<ReturnType<Options['models']['installForUse']>>>()
  const installForUse = vi.fn<Options['models']['installForUse']>(async () => ({
    ...(await f.options.models.getSnapshot()),
    availability: 'ready'
  }))
  installForUse.mockReturnValueOnce(install.promise)
  const other = { ...request, sessionId: 'other' }
  const owner = createResearchVideoPresentationOwner({
    ...f.options,
    models: { ...f.options.models, installForUse },
    loadSession: async (_projectId, sessionId) => ({ ...session, id: sessionId })
  })
  try {
    await owner.start({ ...request, installNarration: true })
    owner.cancel(request)
    expect(installForUse.mock.calls[0][0].aborted).toBe(true)
    await vi.waitFor(async () =>
      expect(await owner.status(request)).toMatchObject({ progress: { phase: 'cancelled' } })
    )
    await expect(owner.start({ ...request, installNarration: true })).rejects.toThrow(
      'Local model management is in progress.'
    )
    expect(installForUse).toHaveBeenCalledOnce()
    await owner.start(other)
    await vi.waitFor(async () => expect((await owner.status(other)).result).toBeDefined())
    await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
    install.reject(new Error('Cancelled download finished draining'))
    expect((await owner.status(request)).progress?.phase).toBe('cancelled')
    await owner.start({ ...request, installNarration: true })
    await vi.waitFor(async () => expect((await owner.status(request)).result).toBeDefined())
  } finally {
    install.reject(new Error('Cancelled download finished draining'))
    await owner.close()
  }
})
it('preserves Film recovery and its model lease when narration shutdown is unconfirmed', async () => {
  const f = await fixture()
  const exited = Promise.withResolvers<void>()
  const cleanup = new ResearchVideoSpeechCleanupError(exited.promise)
  const entered = Promise.withResolvers<void>()
  f.options.generate.mockImplementation((_input, signal) => {
    entered.resolve()
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(cleanup), { once: true })
    })
  })
  const owner = createResearchVideoPresentationOwner(f.options)
  try {
    await owner.start(request)
    await entered.promise
    owner.cancel(request)
    await vi.waitFor(async () => {
      expect(await owner.status(request)).toMatchObject({
        progress: { phase: 'failed' },
        error: cleanup.message,
        canResume: true
      })
    })
    expect(f.release).not.toHaveBeenCalled()
    exited.resolve()
    await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
  } finally {
    exited.resolve()
    await owner.close()
  }
})

it('fails closed on missing source messages or model-authored code and unsupported panels', () => {
  expect(() => parseResearchVideoScreenplay(script, 1)).toThrow('missing source message')
  expect(() =>
    parseResearchVideoScreenplay(script.replace('"title","text"', '"animation","script"'), 2)
  ).toThrow()
  expect(() => researchVideoSessionSource(session, { ...request, branchId: 'missing' })).toThrow(
    'branch'
  )
  expect(() => researchVideoSessionSource({ ...session, messages: [] }, request)).toThrow(
    'no research content'
  )
})
it.each([undefined, 'scene-video'] as const)(
  'snapshots only the requested conversation branch for %s',
  (mode) => {
    const graph = {
      rootFrameId: 'frame',
      activeFrameId: 'frame',
      frames: [{ id: 'frame', activeBranchId: 'current' }],
      branches: [
        { id: 'current', agentFrameId: 'frame', headMessageId: 'a' },
        { id: 'other', agentFrameId: 'frame', headMessageId: 'b' }
      ],
      messages: [
        { ...session.messages[0], id: 'a', agentFrameId: 'frame' },
        { ...session.messages[1], id: 'b', agentFrameId: 'frame' }
      ]
    } as NonNullable<PersistedChatSession['conversationGraph']>
    const source = researchVideoSessionSource(
      { ...session, conversationGraph: graph },
      { ...request, branchId: 'other', mode }
    )
    expect(source.messages.map((message) => message.id)).toEqual(['b'])
    expect(source.provenance.mode).toBe(mode)
    expect(
      researchVideoGenerationBlock(
        { ...session, conversationGraph: graph },
        { ...request, branchId: 'other', mode }
      )
    ).toBeUndefined()
  }
)

const speech = {
  kind: 'remote-http',
  style: 'audio-speech',
  endpoint: 'https://example.test/v1/audio/speech',
  model: 'tts-example',
  voice: 'a',
  apiKey: 'private-speech-key'
} as const
const revision = randomUUID()
const speechModels = {
  selection: async () => ({
    kind: 'external' as const,
    label: 'Test voice',
    revision,
    identity: remoteSpeechIdentity(speech)
  }),
  resolve: async () => ({ kind: 'external' as const, label: 'Test voice', revision, speech })
}
it.each(
  [false, true].flatMap((external) =>
    (['research-explanation', 'operation-replay', 'scene-video'] as const).map((mode) => ({
      external,
      mode
    }))
  )
)('publishes $mode without package services (external: $external)', async ({ mode, external }) => {
  const { options } = await fixture()
  const directory = join(options.dataRoot(), 'artifacts', 'project', 'session')
  await mkdir(directory, { recursive: true })
  const path = join(directory, 'lab.html')
  await writeFile(path, '<meta name="open-science-film" content="scene-v1"><canvas></canvas>')
  options.loadSession = async () => ({
    ...session,
    packageOrigin: undefined,
    artifacts: [{ id: 'lab', name: 'lab.html', kind: 'managed-file', path }],
    messages: [session.messages[0], { ...session.messages[1], artifactIds: ['lab'] }]
  })
  options.loadReplayRecords = async () => ({ reviews: [], jobs: [] })
  options.writeReplay = async () =>
    JSON.stringify({
      schemaVersion: 1,
      title: 'Lab',
      scenes: [{ id: 's1', evidenceIds: ['message:result'], narration: 'The trend was uncertain.' }]
    })
  const camera = { eye: [5, 4, 6], aim: [0, 0, 0], fov: 42 }
  options.writeSceneTour = async () =>
    JSON.stringify({
      title: 'Lab',
      titleLines: ['Lab'],
      series: '3D Studio',
      duration: 12,
      shots: [
        { at: 0, title: 'Lab', treatment: 'open', start: camera, finish: camera },
        { at: 4, title: 'End', treatment: 'close', start: camera, finish: camera }
      ],
      narration: [
        { at: 0.3, text: 'Explore the lab.' },
        { at: 5, role: 'signoff', text: 'Science, Open to All' }
      ]
    })
  const loadImportedFilm = vi.fn(async () => {
    throw new Error('Ordinary sessions must not read an imported film.')
  })
  const owner = createResearchVideoPresentationOwner({ ...options, loadImportedFilm, speechModels })
  const scope = { ...request, mode }
  try {
    if (external) {
      const preflight = await owner.status({ ...scope, checkReadiness: true }, true)
      expect(preflight.narration).toMatchObject({ kind: 'external', revision })
      expect(JSON.stringify(preflight)).not.toContain(speech.apiKey)
      await owner.start({ ...scope, expectedNarrationRevision: revision }, 'electron', true)
    } else await owner.start(scope)
    await vi.waitFor(async () => {
      const status = await owner.status(scope)
      expect(status.error).toBeUndefined()
      expect(status.result).toBeDefined()
      expect(owner.activeSessions()).toEqual([])
    })
    expect(options.generate).toHaveBeenCalledOnce()
    const input = options.generate.mock.calls[0][0]
    if (external) {
      expect(options.models.acquireUse).not.toHaveBeenCalled()
      expect(options.models.getSnapshot).not.toHaveBeenCalled()
      expect(input).toMatchObject({ speech, speechConcurrency: 1 })
      expect(input.modelDirectory).toBeUndefined()
    } else expect(input.speech).toBeUndefined()
    expect((await owner.remove(scope)).result).toBeUndefined()
    expect(loadImportedFilm).not.toHaveBeenCalled()
  } finally {
    await owner.close()
  }
})

it('refuses stale or unauthorized speech selections before writing or installing', async () => {
  for (const [authorized, expected] of [
    [false, revision],
    [true, randomUUID()],
    [true, undefined]
  ] as const) {
    const { options } = await fixture()
    const owner = createResearchVideoPresentationOwner({ ...options, speechModels })
    try {
      const result = await owner.start(
        { ...request, expectedNarrationRevision: expected },
        'web',
        authorized
      )
      expect(result.preflightError).toMatch(/settings changed/)
      expect(options.generate).not.toHaveBeenCalled()
      expect(options.writeScreenplay).not.toHaveBeenCalled()
    } finally {
      await owner.close()
    }
  }
})

it.each([false, true])(
  'keeps the actual subtitle tracks after switching voices (fallback: %s)',
  async (fallback) => {
    const { options } = await fixture()
    const plan = { spoken: 'zh', auxiliary: 'en' }
    const actual = fallback ? { spoken: 'zh' } : plan
    const target = { ...speech, language: 'zh' as const }
    const draft = JSON.parse(script)
    draft.conversationLanguage = 'en'
    draft.scenes[0].lines = [
      {
        caption: '降雨趋势尚不确定。',
        auxCaption: fallback ? undefined : 'The trend remains uncertain.'
      }
    ]
    options.writeScreenplay.mockResolvedValue(JSON.stringify(draft))
    const first = createResearchVideoPresentationOwner({
      ...options,
      currentLocale: () => 'ja',
      speechModels: {
        selection: async () => ({
          ...(await speechModels.selection()),
          language: 'zh' as const,
          identity: remoteSpeechIdentity(target)
        }),
        resolve: async () => ({ ...(await speechModels.resolve()), speech: target })
      }
    })
    try {
      expect((await first.status(request, true)).languagePlan).toEqual({ spoken: 'zh' })
      await first.start({ ...request, expectedNarrationRevision: revision }, 'electron', true)
      await vi.waitFor(async () =>
        expect((await first.status(request, true)).result?.languagePlan).toEqual(actual)
      )
      expect(options.writeScreenplay.mock.calls[0][0].languagePlan).toEqual({ spoken: 'zh' })
      expect(options.writeScreenplay.mock.calls[0][0].subtitleLocale).toBe('ja')
      expect(options.generate.mock.calls[0][0]).toMatchObject({
        speech: target,
        languagePlan: actual
      })
      expect(options.writeScreenplay).toHaveBeenCalledTimes(fallback ? 2 : 1)
    } finally {
      await first.close()
    }
    const next = createResearchVideoPresentationOwner({ ...options, speechModels })
    try {
      expect(await next.status(request, true)).toMatchObject({
        languagePlan: { spoken: 'en' },
        result: { languagePlan: actual, ...(fallback && { subtitleFallback: true }) }
      })
      expect(options.generate).toHaveBeenCalledOnce()
    } finally {
      await next.close()
    }
  }
)

it('never resumes a failed narration with a different service or local voice', async () => {
  const { options } = await fixture()
  options.generate.mockRejectedValueOnce(new Error('Interrupted build'))
  const first = createResearchVideoPresentationOwner({ ...options, speechModels })
  try {
    await first.start({ ...request, expectedNarrationRevision: revision }, 'electron', true)
    await vi.waitFor(async () => expect((await first.status(request, true)).canResume).toBe(true))
    expect((await first.status(request)).canResume).toBe(false)
  } finally {
    await first.close()
  }
  const moved = { ...speech, endpoint: 'https://new.example.test/v1/audio/speech' }
  const next = createResearchVideoPresentationOwner({
    ...options,
    speechModels: {
      selection: async () => ({
        ...(await speechModels.selection()),
        identity: remoteSpeechIdentity(moved)
      }),
      resolve: async () => ({ ...(await speechModels.resolve()), speech: moved })
    }
  })
  try {
    expect(await next.status(request, true)).toMatchObject({
      canResume: false,
      narrationChanged: true
    })
    const result = await next.start(
      { ...request, resume: true, expectedNarrationRevision: revision },
      'electron',
      true
    )
    expect(result.preflightError).toMatch(/settings changed/)
    expect(options.generate).toHaveBeenCalledOnce()
    expect(options.models.acquireUse).not.toHaveBeenCalled()
  } finally {
    await next.close()
  }
})

it('keeps the frozen subtitle plan separate from the plan for a fresh generation', async () => {
  const { options } = await fixture()
  const date = Date.now()
  const base = join(
    options.dataRoot(),
    'research-video-presentations',
    researchFilmScopeKey(request)
  )
  await mkdir(join(base, 'pending'), { recursive: true })
  const originalPlan = { spoken: 'en', auxiliary: 'zh' }
  await writeFile(
    join(base, 'pending.json'),
    JSON.stringify({
      version: 2,
      id: randomUUID(),
      mode: 'research-explanation',
      source: digestFilmInput('source'),
      conversation: filmConversationDigest(researchVideoSessionSource(session, request)),
      languagePlan: originalPlan,
      attempt: 1,
      step: 2,
      startedAt: date,
      updatedAt: date
    })
  )
  const owner = createResearchVideoPresentationOwner({
    ...options,
    speechModels: {
      selection: async () => ({ kind: 'local' }),
      resolve: async () => ({ kind: 'local' })
    }
  })
  try {
    expect(await owner.status(request, true)).toMatchObject({
      canResume: true,
      languagePlan: { spoken: 'en' },
      resumeLanguagePlan: originalPlan
    })
    expect((await owner.status(request)).resumeLanguagePlan).toBeUndefined()
    expect(options.generate).not.toHaveBeenCalled()
  } finally {
    await owner.close()
  }
})

it('retains a v1 scene checkpoint without extra evidence and restarts when a review is added', async () => {
  const { options } = await fixture()
  const scope = { ...request, mode: 'scene-video' as const }
  const directory = join(options.dataRoot(), 'artifacts', request.projectId, request.sessionId)
  await mkdir(directory, { recursive: true })
  const path = join(directory, 'scene.html')
  await writeFile(path, '<meta name="open-science-film" content="scene-v1">')
  options.loadSession = async () => ({
    ...session,
    artifacts: [{ id: 'scene', name: 'scene.html', kind: 'managed-file', path }],
    messages: session.messages.map((m) => ({
      ...m,
      artifactIds: m.id === 'result' ? ['scene'] : []
    }))
  })
  options.loadReplayRecords = async () => ({ reviews: [], jobs: [] })
  options.writeSceneTour = async () => {
    throw new Error('Model interrupted')
  }
  const owner = createResearchVideoPresentationOwner(options)
  await owner.start(scope)
  await vi.waitFor(async () =>
    expect((await owner.status(scope)).error).toContain('Model interrupted')
  )
  await owner.close()
  const base = join(options.dataRoot(), 'research-video-presentations', researchFilmScopeKey(scope))
  const pointer = join(base, 'pending.json')
  const pending = JSON.parse(await readFile(pointer, 'utf8'))
  const { scene } = JSON.parse(await readFile(join(base, 'pending', 'session.json'), 'utf8'))
  // A scene without additional materials or evidence retains the original v1 input signature.
  expect(pending.source).toBe(
    digestFilmInput(
      JSON.stringify([
        pending.conversation,
        [],
        'session-scene-v1',
        SCENE_VIDEO_ALIGNMENT_ENGINE,
        scene
      ])
    )
  )
  const reopened = createResearchVideoPresentationOwner(options)
  expect((await reopened.status(scope)).canResume).toBe(true)
  options.loadReplayRecords = async () => ({
    reviews: [
      { id: 'review', messageId: 'result', status: 'complete', text: 'New finding', recordedAt: 1 }
    ],
    jobs: []
  })
  await reopened.start({ ...scope, resume: true })
  await vi.waitFor(async () =>
    expect((await reopened.status(scope)).error).toContain('Model interrupted')
  )
  const refreshed = JSON.parse(await readFile(pointer, 'utf8'))
  expect(refreshed.source).not.toBe(pending.source)
  expect(refreshed.id).not.toBe(pending.id)
  await reopened.close()
})

it('checks for a Film scene during readiness and again before starting generation', async () => {
  const f = await fixture()
  const owner = createResearchVideoPresentationOwner(f.options)
  const scope = { ...request, mode: 'scene-video' as const }
  expect((await owner.status(scope)).preflightError).toBeUndefined()
  expect((await owner.status({ ...scope, checkReadiness: true })).preflightError).toBe(
    'This branch needs a film-ready 3D scene.'
  )
  expect((await owner.start(scope)).preflightError).toBe('This branch needs a film-ready 3D scene.')
  expect(f.options.writeScreenplay).not.toHaveBeenCalled()
  expect(f.options.generate).not.toHaveBeenCalled()
  await owner.close()
})

it('corrects malformed screenplay output once against the same frozen source', async () => {
  const f = await fixture()
  f.options.writeScreenplay.mockResolvedValueOnce('{broken').mockResolvedValueOnce(script)
  const owner = createResearchVideoPresentationOwner(f.options)
  await owner.start(request)
  await vi.waitFor(async () => expect((await owner.status(request)).result).toBeDefined())
  expect(f.options.writeScreenplay).toHaveBeenCalledTimes(2)
  const [source, signal, correction] = f.options.writeScreenplay.mock.calls[1]
  expect(source).toBe(f.options.writeScreenplay.mock.calls[0][0])
  expect(signal.aborted).toBe(false)
  expect(correction).toMatchObject({ draft: '{broken', error: expect.any(String) })
  expect(f.options.generate).toHaveBeenCalledOnce()
  await owner.close()
})

it.each(['valid', 'modified', 'legacy'] as const)(
  'resumes a failed visual revision with %s recovery data',
  async (recovery) => {
    const f = await fixture()
    const base = join(
      f.options.dataRoot(),
      'research-video-presentations',
      researchFilmScopeKey(request)
    )
    const pending = join(base, 'pending')
    const candidate = join(pending, REPAIR_CANDIDATE_DIRECTORY)
    const failure = new ResearchFilmProviderError(
      { phase: 'screenplay', purpose: 'visual-repair', category: 'service' },
      new Error('The provider reported a failed inference.')
    )
    const reviewPlayer = vi
      .fn<NonNullable<Options['reviewPlayer']>>()
      .mockResolvedValueOnce([
        { scene: 'scene-1', textLayout: true, message: 'The title overlaps the chart.' }
      ])
      .mockResolvedValue([])
    f.options.writeScreenplay.mockResolvedValueOnce(script).mockRejectedValueOnce(failure)
    const options = { ...f.options, reviewPlayer }
    const repair = Promise.withResolvers<string>()
    let owner = createResearchVideoPresentationOwner(options)
    try {
      await owner.start(request)
      await vi.waitFor(async () =>
        expect(await owner.status(request)).toMatchObject({
          filmStep: 5,
          progress: { phase: 'failed' },
          providerFailure: failure.failure
        })
      )
      await owner.close()
      const manifest = JSON.parse(await readFile(join(candidate, 'manifest.json'), 'utf8'))
      expect(manifest).toMatchObject({
        visualRepairs: 1,
        visualIssues: [{ scene: 'scene-1', textLayout: true }],
        fingerprints: expect.arrayContaining([['output/player.html', expect.any(String)]])
      })
      await expect(readFile(join(base, 'latest.json'))).rejects.toMatchObject({ code: 'ENOENT' })
      if (recovery === 'modified')
        await writeFile(join(candidate, manifest.draftId, 'output/player.html'), 'modified')
      if (recovery === 'legacy') await rm(candidate, { recursive: true })
      owner = createResearchVideoPresentationOwner(options)
      expect(await owner.status(request)).toMatchObject({
        canResume: true,
        filmStep: 5,
        providerFailure: failure.failure
      })
      if (recovery === 'valid') f.options.writeScreenplay.mockReturnValueOnce(repair.promise)
      await owner.start({ ...request, resume: true })
      if (recovery === 'valid')
        await vi.waitFor(async () =>
          expect((await owner.status(request)).progress).toMatchObject({
            phase: 'repairing',
            repairRound: 1,
            maxRepairRounds: 3
          })
        )
      repair.resolve(script)
      await vi.waitFor(async () => expect((await owner.status(request)).result).toBeDefined())
      expect(f.options.generate).toHaveBeenCalledTimes(2)
      expect(reviewPlayer).toHaveBeenCalledTimes(2)
      if (recovery === 'valid') {
        expect(f.options.generate.mock.calls[1][2]).toBeUndefined()
        expect(f.options.writeScreenplay.mock.calls[2][2]).toMatchObject({
          purpose: 'visual-repair',
          error: 'Scene scene-1: The title overlaps the chart.'
        })
      } else {
        expect(f.options.generate.mock.calls[1][2]).toBeTypeOf('function')
        expect(f.options.writeScreenplay).toHaveBeenCalledTimes(2)
      }
      const result = (await owner.status(request)).result!
      expect(result.id).toBe(manifest.operationId)
      await expect(
        readdir(join(base, result.id, REPAIR_CANDIDATE_DIRECTORY))
      ).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      repair.resolve(script)
      await owner.close()
    }
  }
)

const animationScreenplay = JSON.stringify({
  version: 1,
  case: 'rainfall',
  title: 'Rainfall uncertainty',
  session: 'session.json',
  scenes: [
    {
      id: 'hook',
      role: 'hook',
      msg: 1,
      lines: [
        { caption: 'Is this trend certain?' },
        { caption: 'An Open-Science agent checks the trend.' }
      ],
      panels: [
        {
          type: 'title',
          text: 'Is this **trend**|certain?',
          context: { label: 'Session', text: 'The observed trend was uncertain.' },
          note: 'Checked in Open-Science'
        },
        {
          type: 'animation',
          script: 'anims/hook.js',
          use: ['anims/rain.js'],
          size: 'band',
          box: 'plain'
        }
      ]
    },
    {
      id: 'result',
      role: 'result',
      msg: 1,
      lines: [{ caption: 'The observed trend was uncertain.' }],
      panels: [{ type: 'animation', script: 'anims/hook.js', use: ['anims/rain.js'] }]
    },
    {
      id: 'outro',
      role: 'outro',
      msg: 1,
      lines: [
        { caption: 'The result remains uncertain.' },
        { caption: 'AIPOCH Open-Science — the AI research workbench for reproducible science.' }
      ],
      panels: [
        { type: 'report', rows: [{ state: 'open', title: 'Uncertain trend' }] },
        { type: 'end_card', at: '1' }
      ]
    }
  ]
})

it('shows the current animation step after retrying a later failure', async () => {
  const f = await fixture()
  f.options.writeScreenplay.mockResolvedValue(animationScreenplay)
  const animation = Promise.withResolvers<string>()
  const options = {
    ...f.options,
    writeAnimation: vi
      .fn()
      .mockReturnValueOnce(animation.promise)
      .mockRejectedValue(new Error('Animation failed'))
  }
  const base = join(
    f.options.dataRoot(),
    'research-video-presentations',
    researchFilmScopeKey(request)
  )
  let owner = createResearchVideoPresentationOwner(options)
  try {
    await owner.start(request)
    await vi.waitFor(() => expect(options.writeAnimation).toHaveBeenCalledOnce())
    owner.cancel(request)
    animation.resolve('k.rect(0, 0, 10, 10);')
    await owner.close()
    const pending = JSON.parse(await readFile(join(base, 'pending.json'), 'utf8'))
    await writeFile(join(base, 'pending.json'), JSON.stringify({ ...pending, step: 5 }))
    owner = createResearchVideoPresentationOwner(options)
    expect(await owner.status(request)).toMatchObject({ canResume: true, filmStep: 5 })
    await owner.start({ ...request, resume: true })
    await vi.waitFor(async () =>
      expect(await owner.status(request)).toMatchObject({
        canResume: true,
        filmStep: 3,
        progress: { phase: 'failed', completed: 0, total: 2 }
      })
    )
    await owner.close()
    owner = createResearchVideoPresentationOwner(options)
    expect(await owner.status(request)).toMatchObject({ canResume: true, filmStep: 3 })
  } finally {
    animation.resolve('')
    await owner.close()
  }
})

it('resumes an interrupted scene after restart using the validated screenplay and helper', async () => {
  const f = await fixture()
  f.options.writeScreenplay.mockResolvedValue(animationScreenplay)
  let interrupted = false
  const writeAnimation = vi.fn<NonNullable<Options['writeAnimation']>>(async (_source, input) => {
    if (input.shared) return 'function rain(k) { k.ctx.fillRect(0, 0, 20, 20); }'
    if (!interrupted) {
      interrupted = true
      throw new Error('Temporary model failure')
    }
    return 'rain(k);'
  })
  const generate = f.options.generate.getMockImplementation()!
  f.options.generate.mockImplementation(async (...args) => {
    await expect(
      readFile(join(dirname(args[0].specPath), PENDING_FILM_OWNER))
    ).rejects.toMatchObject({
      code: 'ENOENT'
    })
    const spec = JSON.parse(await readFile(args[0].specPath, 'utf8'))
    expect(spec.scenes[0].panels[1].script).toBe('anims/hook.js')
    expect(await readFile(join(args[0].specPath, '..', 'anims/hook.js'), 'utf8')).toBe('rain(k);')
    expect(writeAnimation.mock.calls.map(([, input]) => input.shared)).toEqual([true, false, false])
    return generate(...args)
  })
  const first = createResearchVideoPresentationOwner({ ...f.options, writeAnimation })
  await first.start(request)
  await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
  await first.close()
  const base = join(
    f.options.dataRoot(),
    'research-video-presentations',
    researchFilmScopeKey(request)
  )
  const ownerPath = join(base, 'pending', PENDING_FILM_OWNER)
  const { id } = JSON.parse(await readFile(join(base, 'pending.json'), 'utf8'))
  expect(JSON.parse(await readFile(ownerPath, 'utf8'))).toEqual({
    version: 2,
    mode: 'research-explanation',
    id,
    ...request
  })
  // Simulate a checkpoint from before ownership receipts were introduced.
  await rm(ownerPath)
  const owner = createResearchVideoPresentationOwner({ ...f.options, writeAnimation })
  try {
    expect(await owner.status(request)).toMatchObject({
      canResume: true,
      filmStep: 3,
      progress: { completed: 1, total: 2 }
    })
    await owner.start({ ...request, resume: true })
    await vi.waitFor(async () =>
      expect(await owner.status(request)).toMatchObject({ result: expect.anything() })
    )
    expect(f.options.generate).toHaveBeenCalledOnce()
    expect(f.options.writeScreenplay).toHaveBeenCalledOnce()
  } finally {
    await owner.close()
  }
})

it('stops after one failed correction without generating or publishing invalid content', async () => {
  const f = await fixture()
  f.options.writeScreenplay.mockResolvedValue(script.replace('"msg":1', '"msg":99'))
  const owner = createResearchVideoPresentationOwner(f.options)
  await owner.start(request)
  await vi.waitFor(async () =>
    expect((await owner.status(request)).error).toContain('missing source message')
  )
  const progress = (await owner.status(request)).progress!
  expect(progress.endedAt).toBeGreaterThanOrEqual(progress.startedAt)
  expect((await owner.status(request)).progress?.endedAt).toBe(progress.endedAt)
  expect(f.options.writeScreenplay).toHaveBeenCalledTimes(2)
  expect(f.options.generate).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
  await owner.close()
})

it('keeps the saved player available while regenerating and after a failed replacement', async () => {
  const f = await fixture()
  const owner = createResearchVideoPresentationOwner(f.options)
  await owner.start(request)
  await vi.waitFor(async () => expect((await owner.status(request)).result).toBeDefined())
  await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
  const saved = (await owner.status(request)).result
  let fail: (error: Error) => void = () => {}
  f.options.writeScreenplay.mockImplementation(
    () =>
      new Promise((_resolve, reject) => {
        fail = reject
      })
  )
  await owner.start(request)
  await vi.waitFor(() => expect(f.options.writeScreenplay).toHaveBeenCalledTimes(2))
  expect(await owner.status(request)).toMatchObject({
    result: saved,
    progress: { phase: 'writing' }
  })
  fail(new Error('Replacement failed'))
  await vi.waitFor(async () =>
    expect((await owner.status(request)).error).toBe('Replacement failed')
  )
  expect((await owner.status(request)).result).toEqual(saved)
  await owner.close()
})

it('checks managed session images before invoking the main model or narration', async () => {
  const f = await fixture()
  f.options.loadSession = async () => ({
    ...session,
    messages: [{ ...session.messages[0], content: '![Missing](missing.png)' }, session.messages[1]]
  })
  const owner = createResearchVideoPresentationOwner(f.options)
  await owner.start(request)
  await vi.waitFor(async () =>
    expect((await owner.status(request)).preflightError).toContain('available managed Artifact')
  )
  expect(f.options.writeScreenplay).not.toHaveBeenCalled()
  expect(f.options.generate).not.toHaveBeenCalled()
  await owner.close()
})

it.each([
  ['empty', []],
  ['awaiting-reply', [session.messages[0]]],
  ['busy', [session.messages[0], { ...session.messages[1], status: 'streaming' }]]
] as const)(
  'blocks %s sources before acquiring models or starting generation',
  async (reason, messages) => {
    const f = await fixture()
    f.options.loadSession = async () => ({ ...session, messages: [...messages] })
    const owner = createResearchVideoPresentationOwner(f.options)
    try {
      expect((await owner.status(request)).generationBlock).toBe(reason)
      await owner.start(request)
      await vi.waitFor(async () =>
        expect((await owner.status(request)).preflightError).toBeDefined()
      )
      expect(f.options.models.acquireUse).not.toHaveBeenCalled()
      expect(f.options.writeScreenplay).not.toHaveBeenCalled()
      expect(f.options.generate).not.toHaveBeenCalled()
    } finally {
      await owner.close()
    }
  }
)

it('checks selected branch content and allows completed explanations of unsuccessful research', () => {
  expect(researchVideoGenerationBlock({ ...session, status: 'error' }, request)).toBeUndefined()
  expect(researchVideoGenerationBlock({ ...session, status: 'running' }, request)).toBe('busy')
  const conversationGraph = {
    rootFrameId: 'frame',
    frames: [{ id: 'frame', activeBranchId: 'question' }],
    branches: [
      { id: 'question', agentFrameId: 'frame', headMessageId: 'q' },
      { id: 'answered', agentFrameId: 'frame', headMessageId: 'a' }
    ],
    messages: [
      { ...session.messages[0], id: 'q', agentFrameId: 'frame' },
      { ...session.messages[1], id: 'a', agentFrameId: 'frame' }
    ]
  } as NonNullable<PersistedChatSession['conversationGraph']>
  expect(researchVideoGenerationBlock({ ...session, conversationGraph }, request)).toBe(
    'awaiting-reply'
  )
  expect(
    researchVideoGenerationBlock(
      { ...session, conversationGraph },
      { ...request, branchId: 'answered' }
    )
  ).toBeUndefined()
  expect(
    researchVideoGenerationBlock(
      { ...session, conversationGraph },
      { ...request, branchId: 'missing' }
    )
  ).toBe('unavailable')
})

it('never returns a saved player once its session is unavailable', async () => {
  const f = await fixture()
  const owner = createResearchVideoPresentationOwner(f.options)
  await owner.start(request)
  await vi.waitFor(async () => expect((await owner.status(request)).result).toBeDefined())
  f.options.loadSession = async () => undefined
  expect(await owner.status(request)).toEqual({ generationBlock: 'unavailable' })
  await owner.close()
})

it('removes saved versions through the host mutation lane and allows a fresh generation', async () => {
  const f = await fixture()
  const mutate = vi.fn(async (_request, work) => work())
  const owner = createResearchVideoPresentationOwner({ ...f.options, mutate })
  await owner.start(request)
  await vi.waitFor(async () => expect((await owner.status(request)).result).toBeDefined())
  await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
  const saved = (await owner.status(request)).result!
  expect((await owner.remove(request)).result).toBeUndefined()
  expect(mutate).toHaveBeenCalledOnce()
  await expect(readFile(saved.playerPath)).rejects.toMatchObject({ code: 'ENOENT' })
  await owner.close()
  const reopened = createResearchVideoPresentationOwner(f.options)
  expect((await reopened.status(request)).result).toBeUndefined()
  await reopened.start(request)
  await vi.waitFor(async () => expect((await reopened.status(request)).result).toBeDefined())
  expect((await reopened.status(request)).result!.id).not.toBe(saved.id)
  await reopened.close()
})

it.each([['missing image', '![Missing](missing.png)', 'available managed Artifact']])(
  'rejects %s material at preflight and direct start without creating a job',
  async (_case, content, reason) => {
    const f = await fixture()
    f.options.loadSession = async () => ({
      ...session,
      messages: [{ ...session.messages[0], content }, session.messages[1]]
    })
    const owner = createResearchVideoPresentationOwner(f.options)
    try {
      expect((await owner.status({ ...request, checkReadiness: true })).preflightError).toContain(
        reason
      )
      const result = await owner.start(request)
      expect(result.preflightError).toContain(reason)
      expect(result.progress).toBeUndefined()
      expect(f.options.models.acquireUse).not.toHaveBeenCalled()
      expect(f.options.writeScreenplay).not.toHaveBeenCalled()
      expect(await readdir(f.options.dataRoot())).toEqual([])
    } finally {
      await owner.close()
    }
  }
)

it('keeps a saved film available and refreshes admission after readiness is repaired', async () => {
  const f = await fixture()
  const checkReadiness = vi.fn(async () => {})
  const owner = createResearchVideoPresentationOwner({ ...f.options, checkReadiness })
  try {
    await owner.start(request)
    await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
    const saved = (await owner.status(request)).result
    checkReadiness.mockRejectedValue(new Error('Runtime unavailable'))
    expect(await owner.status({ ...request, checkReadiness: true })).toMatchObject({
      result: saved,
      preflightError: 'Runtime unavailable'
    })
    expect((await owner.start(request)).preflightError).toBe('Runtime unavailable')
    expect(f.options.writeScreenplay).toHaveBeenCalledOnce()
    checkReadiness.mockResolvedValue(undefined)
    expect(
      (await owner.status({ ...request, checkReadiness: true })).preflightError
    ).toBeUndefined()
    expect((await owner.status(request)).result).toEqual(saved)
  } finally {
    await owner.close()
  }
})

it('discards a delayed preflight failure after a newer generation succeeds', async () => {
  const f = await fixture()
  let rejectProbe!: (error: Error) => void
  const checkReadiness = vi
    .fn(async () => {})
    .mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectProbe = reject
        })
    )
  const owner = createResearchVideoPresentationOwner({ ...f.options, checkReadiness })
  try {
    const oldProbe = owner.status({ ...request, checkReadiness: true })
    await vi.waitFor(() => expect(checkReadiness).toHaveBeenCalledOnce())
    await owner.start(request)
    await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
    const saved = (await owner.status(request)).result
    rejectProbe(new Error('Obsolete runtime failure'))
    expect(await oldProbe).toMatchObject({ result: saved })
    expect((await owner.status(request)).preflightError).toBeUndefined()
  } finally {
    await owner.close()
  }
})

it('times out a stalled readiness check before the Film starts', async () => {
  const f = await fixture()
  const probe = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const checkReadiness = vi.fn<(signal?: AbortSignal) => Promise<void>>(() => {
    entered.resolve()
    return probe.promise
  })
  const deadline = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
  const owner = createResearchVideoPresentationOwner({ ...f.options, checkReadiness })
  try {
    const pending = owner.status({ ...request, checkReadiness: true })
    await entered.promise
    deadline.abort(new DOMException('Deadline exceeded', 'TimeoutError'))
    const outcome = vi.fn()
    void pending.then(outcome, outcome)
    await vi.waitFor(() =>
      expect(outcome).toHaveBeenCalledWith({
        preflightError: expect.stringMatching(/timed out/i)
      })
    )
    expect(checkReadiness.mock.calls[0][0]?.aborted).toBe(true)
    expect((await owner.status(request)).preflightError).toMatch(/timed out/i)
    expect(f.options.writeScreenplay).not.toHaveBeenCalled()

    await expect(owner.status({ ...request, checkReadiness: true })).resolves.toMatchObject({
      preflightError: expect.stringMatching(/timed out/i)
    })
    expect(checkReadiness).toHaveBeenCalledOnce()
    probe.resolve()
    timeout.mockRestore()
    checkReadiness.mockResolvedValueOnce(undefined)
    await vi.waitFor(async () =>
      expect(
        (await owner.status({ ...request, checkReadiness: true })).preflightError
      ).toBeUndefined()
    )
  } finally {
    timeout.mockRestore()
    probe.resolve()
    await owner.close()
  }
})

it('lets another session generate while a stalled write retains its files and is still awaited at shutdown', async () => {
  const f = await fixture()
  const write = vi.mocked(writeDurableJsonFile)
  const original = write.getMockImplementation()!
  const entered = Promise.withResolvers<void>()
  const disk = Promise.withResolvers<void>()
  const secondEntered = Promise.withResolvers<void>()
  const secondDisk = Promise.withResolvers<void>()
  const other = { ...request, sessionId: 'other' }
  const scope = researchFilmScopeKey(request)
  const second = { ...request, sessionId: 'second-stall' }
  const pendingSession = (key: string): string =>
    join(f.options.dataRoot(), 'research-video-presentations', key, 'pending', 'session.json')
  write.mockImplementation(async (...args) => {
    if (args[0] === pendingSession(scope)) {
      vi.useFakeTimers()
      entered.resolve()
      await disk.promise
    } else if (args[0] === pendingSession(researchFilmScopeKey(second))) {
      vi.useFakeTimers()
      secondEntered.resolve()
      await secondDisk.promise
    }
    await original(...args)
  })
  const owner = createResearchVideoPresentationOwner({
    ...f.options,
    loadSession: async (_projectId, sessionId) => ({ ...session, id: sessionId })
  })
  try {
    await owner.start(request)
    await entered.promise
    owner.cancel(request)
    await vi.advanceTimersByTimeAsync(5000)
    vi.useRealTimers()
    await vi.waitFor(
      async () => {
        expect(await owner.status(request)).toMatchObject({
          progress: { phase: 'failed' },
          error: expect.stringMatching(/still waiting for the disk/i)
        })
      },
      { timeout: 400 }
    )
    await expect(owner.start(request)).rejects.toThrow(/still waiting for the disk/i)
    await expect(owner.remove(request)).rejects.toThrow(/waiting for the disk/i)
    expect(f.options.writeScreenplay).not.toHaveBeenCalled()
    await owner.start(other)
    await vi.waitFor(async () => expect((await owner.status(other)).result).toBeDefined())
    await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
    await owner.start(second)
    await secondEntered.promise
    owner.cancel(second)
    await vi.advanceTimersByTimeAsync(5000)
    vi.useRealTimers()
    await expect(owner.start(other)).rejects.toThrow(/waiting for the disk/i)
    const closed = vi.fn()
    const closing = owner.close().then(closed)
    secondDisk.resolve()
    await vi.waitFor(() => expect(f.release).toHaveBeenCalledTimes(2))
    expect(closed).not.toHaveBeenCalled()
    disk.resolve()
    await closing
    expect(f.release).toHaveBeenCalledTimes(3)
    expect(f.options.writeScreenplay).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
    secondDisk.resolve()
    disk.resolve()
    await owner.close()
    write.mockImplementation(original)
  }
})

it('publishes another already built checkpoint without spawning while a worker exit is unconfirmed', async () => {
  const f = await fixture()
  const other = { ...request, sessionId: 'other' }
  const ready = Promise.withResolvers<void>()
  const lookup = Promise.withResolvers<PersistedChatSession>()
  const exited = Promise.withResolvers<void>()
  const cleanup = new ResearchVideoBuildCleanupError(exited.promise)
  let blocking = false
  const lifecycle = createResearchFilmLifecycle({ dataRoot: f.options.dataRoot })
  const loadSession = vi.fn(async (_projectId, sessionId) => ({ ...session, id: sessionId }))
  const build = f.options.generate.getMockImplementation()!
  f.options.generate
    .mockImplementationOnce(async (...args) => {
      const result = await build(...args)
      loadSession.mockImplementationOnce(() => {
        ready.resolve()
        return lookup.promise
      })
      return result
    })
    .mockImplementationOnce(async () => {
      blocking = true
      throw cleanup
    })
  const owner = createResearchVideoPresentationOwner({
    ...f.options,
    loadSession,
    lifecycle,
    checkGenerationAdmission: () => {
      if (blocking) throw cleanup
    }
  })
  try {
    await owner.start(other)
    await ready.promise
    owner.cancel(other)
    await vi.waitFor(async () => expect((await owner.status(other)).canResume).toBe(true))
    await owner.start(request)
    await vi.waitFor(async () => expect((await owner.status(request)).error).toBe(cleanup.message))
    await expect(owner.start({ ...request, resume: true })).rejects.toBe(cleanup)
    await expect(owner.remove(request)).rejects.toBe(cleanup)
    expect(f.release).toHaveBeenCalledOnce()

    await owner.start({ ...other, resume: true })
    await vi.waitFor(async () => expect((await owner.status(other)).result).toBeDefined())
    expect(f.options.generate).toHaveBeenCalledTimes(2)
    expect(f.options.writeScreenplay).toHaveBeenCalledTimes(2)
    expect(f.options.models.acquireUse).toHaveBeenCalledTimes(2)
    blocking = false
    exited.resolve()
    await vi.waitFor(async () => expect((await owner.status(request)).canResume).toBe(true))
    await owner.start({ ...request, resume: true })
    await vi.waitFor(async () => expect((await owner.status(request)).result).toBeDefined())
    expect(f.options.writeScreenplay).toHaveBeenCalledTimes(2)
  } finally {
    exited.resolve()
    lookup.resolve({ ...session, id: other.sessionId })
    await owner.close()
  }
})

it('retains a checkpoint committed while cancellation is waiting for its write', async () => {
  const f = await fixture()
  const owner = createResearchVideoPresentationOwner(f.options)
  const write = vi.mocked(writeDurableJsonFile)
  const original = write.getMockImplementation()!
  const committed = Promise.withResolvers<void>()
  const writeReturn = Promise.withResolvers<void>()
  try {
    await owner.start(request)
    await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
    const old = (await owner.status(request)).result!
    write.mockImplementation(async (...args) => {
      await original(...args)
      if (args[0].endsWith('pending.json')) {
        committed.resolve()
        await writeReturn.promise
      }
    })
    await owner.start(request)
    await committed.promise
    owner.cancel(request)
    writeReturn.resolve()
    await vi.waitFor(() => expect(f.release).toHaveBeenCalledTimes(2))
    expect(await owner.status(request)).toMatchObject({
      progress: { phase: 'cancelled' },
      result: old,
      canResume: true
    })
  } finally {
    writeReturn.resolve()
    await owner.close()
    write.mockImplementation(original)
  }
})

it('cancels a stalled prepublication session read without discarding the built Film', async () => {
  const f = await fixture()
  const lookup = Promise.withResolvers<PersistedChatSession>()
  const entered = Promise.withResolvers<void>()
  let stall = true
  const generate = f.options.generate.getMockImplementation()!
  f.options.generate.mockImplementation(async (...args) => {
    const result = await generate(...args)
    if (stall)
      vi.mocked(f.options.loadSession).mockImplementationOnce(() => {
        entered.resolve()
        return lookup.promise
      })
    return result
  })
  let owner = createResearchVideoPresentationOwner(f.options)
  try {
    await owner.start(request)
    await entered.promise
    owner.cancel(request)
    await vi.waitFor(
      async () => {
        expect(await owner.status(request)).toMatchObject({
          progress: { phase: 'cancelled' },
          canResume: true
        })
        expect(f.release).toHaveBeenCalledOnce()
      },
      { timeout: 400 }
    )
    // Restore a built film whose narration was accepted with an advisory zero score.
    await owner.close()
    const pointer = join(
      f.options.dataRoot(),
      'research-video-presentations',
      researchFilmScopeKey(request),
      'pending.json'
    )
    const pending = JSON.parse(await readFile(pointer, 'utf8'))
    pending.built.scriptScore = 0
    await writeFile(pointer, JSON.stringify(pending))
    const reviewScript = vi.fn()
    const resolve = vi.fn(speechModels.resolve)
    owner = createResearchVideoPresentationOwner({
      ...f.options,
      reviewScript,
      speechModels: { ...speechModels, resolve }
    })
    stall = false
    expect(await owner.status(request, true)).toMatchObject({
      canResume: true,
      publishOriginal: true
    })
    await owner.start({ ...request, resume: true }, 'electron', true)
    await vi.waitFor(async () => expect((await owner.status(request)).result).toBeDefined())
    expect(resolve).not.toHaveBeenCalled()
    expect(reviewScript).not.toHaveBeenCalled()
    expect(f.options.generate).toHaveBeenCalledOnce()
  } finally {
    lookup.resolve(session)
    await owner.close()
  }
})

it('bounds a stalled status read without starting another one', async () => {
  const f = await fixture()
  const lookup = Promise.withResolvers<PersistedChatSession>()
  const loadSession = vi.fn(async () => session).mockImplementationOnce(() => lookup.promise)
  const owner = createResearchVideoPresentationOwner({ ...f.options, loadSession })
  vi.useFakeTimers()
  try {
    const first = owner.status(request).catch((error: unknown) => error)
    const retry = owner.status(request).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(loadSession).toHaveBeenCalledOnce()
    expect(await first).toMatchObject({ message: expect.stringMatching(/status.*timed out/i) })
    expect(await retry).toBe(await first)
    await expect(owner.status(request)).rejects.toThrow(/status.*timed out/i)
    expect(loadSession).toHaveBeenCalledOnce()
    lookup.resolve(session)
    await vi.advanceTimersByTimeAsync(0)
    await expect(owner.status(request)).resolves.toEqual({})
    expect(loadSession).toHaveBeenCalledTimes(2)
  } finally {
    lookup.resolve(session)
    vi.useRealTimers()
    await owner.close()
  }
})

it('keeps a known Film playable and allows regeneration with a corrupt latest receipt', async () => {
  const f = await fixture()
  const owner = createResearchVideoPresentationOwner(f.options)
  try {
    await owner.start(request)
    await vi.waitFor(async () => expect((await owner.status(request)).result).toBeDefined())
    await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
    const old = (await owner.status(request)).result!
    const latest = join(dirname(dirname(dirname(old.playerPath))), 'latest.json')
    await writeFile(latest, '{')
    expect((await owner.status(request)).result).toEqual(old)
    await owner.close()
    const restarted = createResearchVideoPresentationOwner(f.options)
    try {
      expect(await restarted.status(request)).toMatchObject({
        error: expect.stringMatching(/receipt/i)
      })
      await restarted.start(request)
      await vi.waitFor(async () => {
        const result = (await restarted.status(request)).result
        expect(result?.id).toBeDefined()
        expect(result?.id).not.toBe(old.id)
      })
      expect(await readFile(old.playerPath, 'utf8')).toContain('Generated')
    } finally {
      await restarted.close()
    }
  } finally {
    await owner.close()
  }
})

it.each([
  ['player.html', 'same size'],
  ['sources.zip', 'same size'],
  ['player.html', 'empty'],
  ['sources.zip', 'legacy receipt']
])(
  'rebuilds %s (%s) while keeping the screenplay checkpoint and old Film',
  async (filename, damage) => {
    const f = await fixture()
    const lookup = Promise.withResolvers<PersistedChatSession>()
    const entered = Promise.withResolvers<void>()
    const owner = createResearchVideoPresentationOwner(f.options)
    try {
      await owner.start(request)
      await vi.waitFor(async () => expect((await owner.status(request)).result).toBeDefined())
      await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
      const old = (await owner.status(request)).result!
      const build = f.options.generate.getMockImplementation()!
      f.options.generate.mockImplementationOnce(async (...args) => {
        const result = await build(...args)
        vi.mocked(f.options.loadSession).mockImplementationOnce(() => {
          entered.resolve()
          return lookup.promise
        })
        return result
      })
      await owner.start(request)
      // Interrupt after the built receipt is on disk, before publication.
      await entered.promise
      owner.cancel(request)
      await vi.waitFor(() => expect(f.release).toHaveBeenCalledTimes(2))
      expect((await owner.status(request)).result).toEqual(old)
      const base = dirname(dirname(dirname(old.playerPath)))
      const damaged = join(base, 'pending', 'output', filename)
      if (damage === 'legacy receipt') {
        const pointer = join(base, 'pending.json')
        const pending = JSON.parse(await readFile(pointer, 'utf8'))
        delete pending.outputFingerprint
        await writeFile(pointer, JSON.stringify(pending))
      } else {
        await writeFile(
          damaged,
          Buffer.alloc(damage === 'empty' ? 0 : (await readFile(damaged)).length, 0x78)
        )
      }
      if (filename === 'sources.zip') {
        const pending = JSON.parse(await readFile(join(base, 'pending.json'), 'utf8'))
        await rename(join(base, 'pending'), join(base, pending.id))
      }
      await owner.start({ ...request, resume: true })
      await vi.waitFor(async () => {
        const current = (await owner.status(request)).result
        expect(current?.id).toBeDefined()
        expect(current?.id).not.toBe(old.id)
      })
      const current = (await owner.status(request)).result!
      expect(await readFile(current.playerPath, 'utf8')).toContain('Generated')
      expect(await readFile(current.sourcePath, 'utf8')).toBe('source')
      expect(f.options.generate).toHaveBeenCalledTimes(3)
      expect(f.options.writeScreenplay).toHaveBeenCalledTimes(2)
      expect(await readFile(old.playerPath, 'utf8')).toContain('Generated')
    } finally {
      lookup.resolve(session)
      await owner.close()
    }
  }
)

it('releases admission on cancel even if model verification returns a lease later', async () => {
  const f = await fixture()
  const acquire = f.options.models.acquireUse
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof acquire>>>()
  const entered = vi.fn()
  const owner = createResearchVideoPresentationOwner({
    ...f.options,
    models: {
      ...f.options.models,
      acquireUse: () => {
        entered()
        return pending.promise
      }
    }
  })
  try {
    const starting = owner.start(request)
    await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce())
    owner.cancel(request)
    const outcome = vi.fn()
    void starting.then(outcome, outcome)
    await vi.waitFor(() =>
      expect(outcome).toHaveBeenCalledWith(
        expect.objectContaining({ progress: expect.objectContaining({ phase: 'cancelled' }) })
      )
    )
    expect(f.options.writeScreenplay).not.toHaveBeenCalled()
    pending.resolve(await acquire())
    await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
  } finally {
    if (!f.release.mock.calls.length) pending.resolve(await acquire())
    await owner.close()
  }
})

it('releases Film admission when a shared readiness check is cancelled', async () => {
  const f = await fixture()
  const probe = Promise.withResolvers<void>()
  const checkReadiness = vi
    .fn<(signal?: AbortSignal) => Promise<void>>(async () => {})
    .mockImplementationOnce(() => probe.promise)
  const other = { ...request, sessionId: 'other' }
  const owner = createResearchVideoPresentationOwner({
    ...f.options,
    checkReadiness,
    loadSession: async (_projectId, sessionId) => ({ ...session, id: sessionId })
  })
  try {
    const first = owner.start(request)
    await vi.waitFor(() => expect(checkReadiness).toHaveBeenCalledOnce())
    const duplicate = owner.start(request)
    await expect(owner.start(other)).rejects.toThrow('Another film')
    expect((await owner.status(other)).preflightError).toContain('Another film')
    owner.cancel(request)
    const settled = vi.fn()
    void Promise.all([first, duplicate]).then(settled, settled)
    await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce())
    await Promise.all([first, duplicate])
    expect((await owner.status(other)).preflightError).toBeUndefined()
    expect(checkReadiness.mock.calls[0][0]?.aborted).toBe(true)
    expect((await owner.status(request)).progress?.phase).toBe('cancelled')
    expect(f.options.models.acquireUse).not.toHaveBeenCalled()
    expect(f.options.writeScreenplay).not.toHaveBeenCalled()
    expect(await readdir(f.options.dataRoot())).toEqual([])

    await owner.start(other)
    expect(checkReadiness).toHaveBeenCalledTimes(2)
    probe.reject(new Error('Obsolete readiness failure'))
    await vi.waitFor(async () => expect((await owner.status(other)).result).toBeDefined())
    expect((await owner.status(request)).progress?.phase).toBe('cancelled')
  } finally {
    probe.resolve()
    await owner.close()
  }
})

it('shares a readiness refresh across concurrent callers', async () => {
  const f = await fixture()
  const probe = Promise.withResolvers<void>()
  const checkReadiness = vi.fn(() => probe.promise)
  const owner = createResearchVideoPresentationOwner({ ...f.options, checkReadiness })
  try {
    const first = owner.status({ ...request, checkReadiness: true })
    const second = owner.status({ ...request, checkReadiness: true })
    await vi.waitFor(() => expect(checkReadiness).toHaveBeenCalledOnce())
    probe.resolve()
    expect(await second).toEqual(await first)
    expect(checkReadiness).toHaveBeenCalledOnce()
  } finally {
    probe.resolve()
    await owner.close()
  }
})

it('retains conversation text and Artifact references above the former byte cap', () => {
  const content = 'Research evidence. '.repeat(40_000)
  const source = researchVideoSessionSource(
    {
      ...session,
      messages: [
        { ...session.messages[0], content, artifactIds: ['plot-version'] },
        session.messages[1]
      ]
    },
    request
  )
  expect(source.messages[0]).toMatchObject({
    i: 0,
    id: 'question',
    md: content,
    artifactIds: ['plot-version']
  })
  expect(Buffer.byteLength(JSON.stringify(source))).toBeGreaterThan(512 * 1024)
})

it.each(['zh-Hans', 'zh-Hant'])(
  'keeps the %s subtitle fallback across a failed build and locale change',
  async (locale) => {
    const f = await fixture()
    const draft = JSON.parse(script)
    draft.conversationLanguage = 'und'
    draft.scenes[0].lines[0].auxCaption = '降雨趋势尚不确定。'
    f.options.writeScreenplay.mockResolvedValue(JSON.stringify(draft))
    f.options.generate.mockRejectedValueOnce(new Error('Worker stopped'))
    const first = createResearchVideoPresentationOwner({
      ...f.options,
      currentLocale: () => locale
    })
    try {
      await first.start(request)
      await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
    } finally {
      await first.close()
    }
    const next = createResearchVideoPresentationOwner({ ...f.options, currentLocale: () => 'de' })
    try {
      await next.start({ ...request, resume: true })
      await vi.waitFor(async () =>
        expect((await next.status(request)).result?.languagePlan).toEqual({
          spoken: 'en',
          auxiliary: 'zh'
        })
      )
      expect(f.options.writeScreenplay).toHaveBeenCalledOnce()
      expect(f.options.generate).toHaveBeenCalledTimes(2)
      for (const [input] of f.options.generate.mock.calls)
        expect(input.languagePlan).toEqual({ spoken: 'en', auxiliary: 'zh' })
    } finally {
      await next.close()
    }
  }
)

it('reuses a large screenplay checkpoint when resuming after a failed build', async () => {
  const f = await fixture()
  f.options.writeScreenplay.mockResolvedValue(script + ' '.repeat(520 * 1024))
  f.options.generate.mockRejectedValueOnce(new Error('Worker stopped'))
  const first = createResearchVideoPresentationOwner(f.options)
  await first.start(request)
  await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
  await first.close()
  const reopened = createResearchVideoPresentationOwner(f.options)
  expect(await reopened.status(request)).toMatchObject({ canResume: true, filmStep: 4 })
  await reopened.start({ ...request, resume: true })
  await vi.waitFor(async () =>
    expect((await reopened.status(request)).result?.title).toBe('Rainfall uncertainty')
  )
  expect(f.options.writeScreenplay).toHaveBeenCalledOnce()
  expect(f.options.generate).toHaveBeenCalledTimes(2)
  expect((await reopened.status(request)).canResume).toBeUndefined()
  await reopened.close()
})

it('keeps a session-level film with its original branch after switching and deleting on another branch', async () => {
  const { options } = await fixture()
  const graph = createLinearConversationGraph({
    sessionId: session.id,
    messages: session.messages,
    createdAt: 1,
    updatedAt: 2
  })
  const original = graph.frames[0].activeBranchId
  let conversationGraph = graph
  options.loadSession = async () => ({ ...session, conversationGraph })
  const owner = createResearchVideoPresentationOwner(options)
  const base = join(
    options.dataRoot(),
    'research-video-presentations',
    researchFilmScopeKey(request)
  )
  const id = '01010101-1234-4321-8123-010101010101'
  const output = join(base, id, 'output')
  await mkdir(output, { recursive: true })
  await writeFile(
    join(base, 'latest.json'),
    JSON.stringify({ id, title: 'Original', duration: 30 })
  )
  for (const file of ['player.html', 'sources.zip']) await writeFile(join(output, file), 'film')
  expect((await owner.status(request)).result).toBeUndefined()
  await writeFile(
    join(base, id, 'session.json'),
    JSON.stringify({ provenance: { ...request, branchId: original } })
  )
  expect((await owner.status(request)).result?.id).toBe(id)
  conversationGraph = forkEditedConversationMessage(graph, 'question', 'other', 3)
  const other = { ...request, branchId: 'other' }
  expect((await owner.status(request)).result).toBeUndefined()
  expect((await owner.status(other)).result).toBeUndefined()
  expect((await owner.remove(other)).result).toBeUndefined()
  conversationGraph = graph
  expect((await owner.status(request)).result?.id).toBe(id)
})

it('restores a cancelled checkpoint on either route and detects a changed branch source', async () => {
  const f = await fixture()
  let messages = session.messages
  const makeSession = (): PersistedChatSession => ({
    ...session,
    messages,
    conversationGraph: createLinearConversationGraph({
      sessionId: session.id,
      messages,
      createdAt: 1,
      updatedAt: 2
    })
  })
  f.options.loadSession = async () => makeSession()
  const branchId = makeSession().conversationGraph!.branches[0].id
  const explicit = { ...request, branchId }
  f.options.writeScreenplay.mockImplementation(async (_source, signal) => {
    signal.throwIfAborted()
    return await new Promise<string>((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    )
  })
  const first = createResearchVideoPresentationOwner(f.options)
  await first.start(request)
  await vi.waitFor(() => expect(f.options.writeScreenplay).toHaveBeenCalledOnce())
  expect(await first.status(explicit)).toMatchObject({ progress: { phase: 'writing' } })
  first.cancel(explicit)
  await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce())
  await first.close()
  const reopened = createResearchVideoPresentationOwner(f.options)
  try {
    const restored = await reopened.status(request)
    expect(restored).toMatchObject({
      canResume: true,
      filmStep: 2,
      progress: { phase: 'cancelled' }
    })
    expect(await reopened.status(explicit)).toEqual(restored)
    messages = [
      ...messages,
      { ...messages[0], id: 'follow-up', content: 'Compare with the new baseline.' }
    ]
    const changed = await reopened.status(explicit)
    expect(changed.sourceChanged).toBe(true)
    expect(changed.canResume).toBeUndefined()
    expect(changed.progress).toBeUndefined()
  } finally {
    await reopened.close()
  }
})

it('does not persist a checkpoint whose JSON escaping exceeds the recovery budget', async () => {
  const f = await fixture()
  const checkpoint = filmAuthoringCheckpoint(f.options.dataRoot(), vi.fn())
  await checkpoint.save('screenplay', '\\'.repeat(4 * 1024 * 1024))
  expect(await readdir(f.options.dataRoot())).toEqual([])
})

it('restores the model output limit diagnostic after restart and clears it on resume', async () => {
  const f = await fixture()
  const limit = new ResearchFilmOutputLimitError(RESEARCH_FILM_OUTPUT_LIMIT_MESSAGE)
  f.options.writeScreenplay.mockRejectedValueOnce(limit).mockRejectedValueOnce(limit)
  const first = createResearchVideoPresentationOwner(f.options)
  await first.start(request)
  await vi.waitFor(async () =>
    expect((await first.status(request)).error).toBe(RESEARCH_FILM_OUTPUT_LIMIT_MESSAGE)
  )
  await first.close()

  const reopened = createResearchVideoPresentationOwner(f.options)
  try {
    expect(await reopened.status(request)).toMatchObject({
      canResume: true,
      filmStep: 2,
      error: RESEARCH_FILM_OUTPUT_LIMIT_MESSAGE
    })
    f.options.writeScreenplay.mockRejectedValueOnce(new Error('A different model failure.'))
    await reopened.start({ ...request, resume: true })
    await vi.waitFor(async () =>
      expect((await reopened.status(request)).error).toBe('A different model failure.')
    )
  } finally {
    await reopened.close()
  }

  const final = createResearchVideoPresentationOwner(f.options)
  try {
    expect((await final.status(request)).error).toBeUndefined()
  } finally {
    await final.close()
  }
})

it('correlates preparation failures without retaining private error text', async () => {
  const f = await fixture()
  const owner = createResearchVideoPresentationOwner({
    ...f.options,
    checkReadiness: async () => {
      throw Object.assign(new Error('private research /private/path'), { code: 'EACCES' })
    }
  })
  timing.mockClear()
  await owner.start(request)
  await owner.close()
  const started = timing.mock.calls.find(([event]) => event === 'film invocation started')![1]
  expect(started.invocationId).toBeTruthy()
  expect(timing).toHaveBeenCalledWith(
    'generation timing',
    expect.objectContaining({
      invocationId: started.invocationId,
      operationId: started.operationId,
      sessionId: request.sessionId,
      phase: 'readiness',
      outcome: 'failed',
      errorCategory: 'permission'
    })
  )
  expect(JSON.stringify(timing.mock.calls)).not.toContain('private research')
  expect(JSON.stringify(timing.mock.calls)).not.toContain('/private/path')
})

it('records an incomplete narration installation without starting authoring', async () => {
  const f = await fixture()
  f.options.models.installForUse = vi.fn(async () => ({
    ...(await f.options.models.getSnapshot()),
    availability: 'notInstalled' as const
  }))
  const owner = createResearchVideoPresentationOwner(f.options)
  timing.mockClear()
  await owner.start({ ...request, installNarration: true })
  await owner.close()
  expect(f.options.writeScreenplay).not.toHaveBeenCalled()
  expect(timing).toHaveBeenCalledWith(
    'generation timing',
    expect.objectContaining({
      sessionId: request.sessionId,
      phase: 'narration-install',
      failureCode: 'narration-install-incomplete'
    })
  )
})

it('preserves legacy scope identity and rejects replay disguised as a version-one checkpoint', () => {
  expect(researchFilmScopeKey(request)).toBe(
    researchFilmScopeKey({ ...request, mode: 'research-explanation' })
  )
  expect(researchFilmScopeKey(request)).not.toBe(
    researchFilmScopeKey({ ...request, mode: 'operation-replay' })
  )
  const checkpoint = {
    version: 1,
    id: '11111111-1111-4111-8111-111111111111',
    conversation: 'a'.repeat(64),
    source: 'b'.repeat(64),
    step: 2,
    startedAt: 1,
    updatedAt: 1,
    attempt: 1
  }
  expect(pendingFilmSchema.safeParse(checkpoint).success).toBe(true)
  expect(pendingFilmSchema.safeParse({ ...checkpoint, mode: 'operation-replay' }).success).toBe(
    false
  )
  expect(
    pendingFilmSchema.parse({ ...checkpoint, version: 2, mode: 'operation-replay' }).mode
  ).toBe('operation-replay')
  expect(
    pendingFilmOwnerSchema.safeParse({
      ...request,
      id: checkpoint.id,
      version: 1,
      mode: 'operation-replay'
    }).success
  ).toBe(false)
})

it('generates attachment-only replay without requiring an agent reply', async () => {
  const f = await fixture()
  const replay = { ...request, mode: 'operation-replay' as const }
  const attachmentOnly = {
    ...session,
    messages: [
      {
        ...session.messages[0],
        content: '',
        uploads: [{ id: 'upload', name: 'data.csv', size: 12, mimeType: 'text/csv' }]
      }
    ]
  } as PersistedChatSession
  f.options.loadSession = async () => attachmentOnly
  const writeReplay = vi.fn(async () =>
    JSON.stringify({
      schemaVersion: 1,
      title: 'Recorded attachment',
      scenes: [
        {
          id: 's1',
          evidenceIds: ['attachment:question:upload'],
          narration: 'The user attached a data file. No analysis result is recorded.'
        }
      ]
    })
  )
  const owner = createResearchVideoPresentationOwner({ ...f.options, writeReplay })
  try {
    expect((await owner.status(request)).generationBlock).toBe('empty')
    expect((await owner.status(replay)).generationBlock).toBeUndefined()
    expect(
      researchVideoGenerationBlock({ ...session, messages: [session.messages[0]] }, replay)
    ).toBeUndefined()
    expect(researchVideoGenerationBlock({ ...attachmentOnly, messages: [] }, replay)).toBe('empty')
    expect(researchVideoGenerationBlock({ ...attachmentOnly, status: 'running' }, replay)).toBe(
      'busy'
    )
    await owner.start(replay)
    await vi.waitFor(async () => expect((await owner.status(replay)).result).toBeDefined())
    expect(writeReplay).toHaveBeenCalledOnce()
    expect(f.options.generate).toHaveBeenCalledOnce()
    expect(f.options.writeScreenplay).not.toHaveBeenCalled()
  } finally {
    await owner.close()
  }
})

it('generates both modes from unchanged history and removes only the selected film', async () => {
  const f = await fixture()
  const writeReplay = vi.fn(async () =>
    JSON.stringify({
      schemaVersion: 1,
      title: 'Rainfall replay',
      scenes: [
        {
          id: 's1',
          evidenceIds: ['message:result'],
          narration: 'The recorded answer reports an uncertain trend.'
        }
      ]
    })
  )
  const owner = createResearchVideoPresentationOwner({ ...f.options, writeReplay })
  const replay = { ...request, mode: 'operation-replay' as const }
  const before = JSON.stringify(session)
  try {
    await owner.start(request)
    await vi.waitFor(async () => expect((await owner.status(request)).result).toBeDefined())
    const explanation = (await owner.status(request)).result
    await vi.waitFor(() => expect(f.release).toHaveBeenCalledTimes(1))
    await owner.start(replay)
    await vi.waitFor(async () => expect((await owner.status(replay)).result).toBeDefined())
    const result = (await owner.status(replay)).result!
    expect(result.id).not.toBe(explanation!.id)
    expect(f.options.writeScreenplay).toHaveBeenCalledTimes(1)
    expect(writeReplay).toHaveBeenCalledTimes(1)
    expect(f.options.generate.mock.calls[1][0]).toMatchObject({ mode: 'operation-replay' })
    expect(JSON.stringify(session)).toBe(before)
    await vi.waitFor(() => expect(f.release).toHaveBeenCalledTimes(2))
    await owner.remove(replay)
    expect((await owner.status(replay)).result).toBeUndefined()
    expect((await owner.status(request)).result).toEqual(explanation)
  } finally {
    await owner.close()
  }
})

it('resumes a replay checkpoint after restart without rewriting it as an explanation', async () => {
  const f = await fixture()
  const writeReplay = vi.fn(async () =>
    JSON.stringify({
      schemaVersion: 1,
      title: 'Replay',
      scenes: [
        {
          id: 's1',
          evidenceIds: ['message:result'],
          narration: 'The observed trend remains uncertain.'
        }
      ]
    })
  )
  const replay = { ...request, mode: 'operation-replay' as const }
  const options = { ...f.options, writeReplay }
  f.options.generate.mockRejectedValueOnce(new Error('Interrupted build'))
  const first = createResearchVideoPresentationOwner(options)
  await first.start(replay)
  await vi.waitFor(async () => expect((await first.status(replay)).canResume).toBe(true))
  await first.close()
  const reopened = createResearchVideoPresentationOwner(options)
  try {
    expect((await reopened.status(request)).canResume).not.toBe(true)
    await reopened.start({ ...replay, resume: true })
    await vi.waitFor(async () => expect((await reopened.status(replay)).result).toBeDefined())
    expect(writeReplay).toHaveBeenCalledOnce()
    expect(f.options.writeScreenplay).not.toHaveBeenCalled()
    expect(f.options.generate).toHaveBeenCalledTimes(2)
  } finally {
    await reopened.close()
  }
})

it('prunes older output only after successful publication and keeps cleanup failures nonfatal', async () => {
  const f = await fixture()
  const cleanup = vi.fn(async (_paths: string[], remove: () => Promise<void>) => {
    await remove()
    return true
  })
  const owner = createResearchVideoPresentationOwner({ ...f.options, withUnusedFilmFiles: cleanup })
  const results: string[] = []
  try {
    for (let index = 0; index < 3; index++) {
      await owner.start(request)
      await vi.waitFor(() => expect(f.release).toHaveBeenCalledTimes(index + 1))
      results.push((await owner.status(request)).result!.playerPath)
    }
    await expect(readFile(results[0])).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(results[1])).resolves.toBeDefined()
    await expect(readFile(results[2])).resolves.toBeDefined()
    expect(cleanup).toHaveBeenCalledOnce()
    cleanup.mockRejectedValueOnce(new Error('cleanup disk unavailable'))
    await owner.start(request)
    await vi.waitFor(() => expect(f.release).toHaveBeenCalledTimes(4))
    const status = await owner.status(request)
    expect(status.error).toBeUndefined()
    expect(status.result?.playerPath).not.toBe(results[2])
    await expect(readFile(results[1])).resolves.toBeDefined()
  } finally {
    await owner.close()
  }
})

it.each([false, true])(
  'binds Mandarin narration to its own lease and rechecks the voice after installation (changed: %s)',
  async (changed) => {
    const { options, release } = await fixture()
    const identity = localNarrationIdentity('zm_009')!
    expect(identity).not.toBe('kokoro-zh-v11-uint8-r1/zm_009/g2p-2/speed-1')
    const draft = JSON.parse(script)
    draft.conversationLanguage = 'en'
    draft.scenes[0].lines = [
      { caption: '降雨趋势尚不确定。', auxCaption: 'The trend remains uncertain.' }
    ]
    options.writeScreenplay.mockResolvedValue(JSON.stringify(draft))
    const ready = { availability: 'ready', installedRevision: 'v11', updateAvailable: false }
    const chineseModels = {
      getSnapshot: vi.fn(async () => ready),
      installForUse: vi.fn(async () => ready),
      acquireUse: vi.fn(async () => ({
        release,
        revision: 'v11',
        assets: [
          {
            file: 'model_zh_uint8.onnx',
            path: join(options.engineDirectory, 'zh', 'model_zh_uint8.onnx')
          }
        ]
      }))
    } as unknown as Options['models']
    const owner = createResearchVideoPresentationOwner({
      ...options,
      chineseModels,
      speechModels: {
        selection: async () => ({ kind: 'local', language: 'zh', identity }),
        resolve: async () =>
          changed
            ? await speechModels.resolve()
            : { kind: 'local', language: 'zh', voice: 'zm_009' }
      }
    })
    try {
      await owner.start(
        { ...request, expectedLocalVoice: identity, installNarration: true },
        'electron',
        true
      )
      await vi.waitFor(async () => {
        const status = await owner.status(request, true)
        if (changed) expect(status.preflightError).toMatch(/settings changed/)
        else expect(status.result?.languagePlan).toEqual({ spoken: 'zh', auxiliary: 'en' })
      })
      expect(chineseModels.installForUse).toHaveBeenCalledOnce()
      expect(options.models.acquireUse).not.toHaveBeenCalled()
      if (changed) {
        expect(options.generate).not.toHaveBeenCalled()
        expect(options.writeScreenplay).not.toHaveBeenCalled()
      } else {
        expect(options.generate.mock.calls[0][0]).toMatchObject({
          localVoice: 'zm_009',
          modelDirectory: join(options.engineDirectory, 'zh'),
          languagePlan: { spoken: 'zh', auxiliary: 'en' }
        })
        // The result is published before the attempt finishes cleaning up its lease.
        await vi.waitFor(() => expect(release).toHaveBeenCalledOnce())
      }
    } finally {
      await owner.close()
    }
  }
)
