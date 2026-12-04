import { LiteratureCatalog } from '../literature/catalog'
import { configureTestRuntimeMetadata } from '../../../test/runtime-metadata'
import { createArtifactHandlers } from './ipc'
import { ArtifactRunRegistry } from './run-registry'
import { createLinearConversationGraph } from '../../shared/conversation-graph'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { strToU8, zipSync } from 'fflate'
import { ARTIFACT_LITERATURE_SIDECAR_SUFFIX } from '../../shared/artifact-literature'
import * as boundedIo from '../bounded-file-io'
import { defaultFileDurability } from '@aipoch/durable-files'
import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createArtifactSaveFixture } from './save-test-fixtures'
import { writeArtifactFileForCurrentRun } from './mcp-server'
import { ArtifactProvenanceRepository } from './provenance-repository'
import { ArtifactWriteBudgetOwner } from './write-budget-owner'
import { createFrameNotebookLane } from '../notebook/lane-identity'
import { ArtifactTurnOwner } from '../acp/artifact-turn-owner'
import type { ArtifactWriteSource } from '../../shared/artifacts'

const inlineSource = (content: string): ArtifactWriteSource => ({
  kind: 'inline',
  content,
  encoding: 'utf8'
})

const fixtures: Awaited<ReturnType<typeof createArtifactSaveFixture>>[] = []
const setup = async (): Promise<Awaited<ReturnType<typeof createArtifactSaveFixture>>> => {
  const f = await createArtifactSaveFixture((ids) => catalog.getMany(ids))
  const catalog = new LiteratureCatalog(async () => f.client)
  fixtures.push(f)
  return f
}
const deferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(fixtures.splice(0).map((f) => f.dispose()))
})
const hash = (data: string): string => createHash('sha256').update(data).digest('hex')

describe('complete Artifact save over the production local RPC', () => {
  it('admits a save as soon as the activating turn publishes its handoff', async () => {
    const f = await setup()
    let saved: { versionId: string } | undefined
    const owner = new ArtifactTurnOwner({
      dataRoot: f.storageRoot,
      repository: f.compatibilityRepository,
      runRegistry: new ArtifactRunRegistry(),
      issueRpcCapability: (binding, isOwnerActive) =>
        f.server.issueArtifactRunCapability(binding, undefined, isOwnerActive),
      revokeRpcCapability: (token) => f.server.revokeArtifactRunCapability(token),
      writeHandoffFile: async (path, content) => {
        await writeFile(path, content)
        if (!JSON.parse(content).rpcCapabilityToken) return
        saved = await writeArtifactFileForCurrentRun(
          f.compatibilityRepository,
          {
            storageRoot: f.storageRoot,
            projectId: 'project-1',
            sessionId: f.binding.artifactStorageSessionId,
            currentRunFile: path,
            allowedImportRoots: [],
            rpcEndpoint: f.connection.endpoint
          },
          { filename: 'report.md', source: inlineSource('# Completed report') }
        )
      }
    })
    const turn = await owner.openRootExecution({
      ...f.binding,
      executionId: 'activating-execution',
      agentName: 'Test Agent'
    })
    try {
      expect(saved?.versionId).toBeTruthy()
      expect(await f.client.artifactVersion.count()).toBe(1)
    } finally {
      await owner.dispose(turn)
    }
  })

  it('keeps the previous handoff usable during and after a failed replacement write', async () => {
    const f = await setup()
    let failWrite = false
    const outcomes: unknown[] = []
    const save = async (path: string, filename: string): Promise<void> => {
      outcomes.push(
        await writeArtifactFileForCurrentRun(
          f.compatibilityRepository,
          {
            storageRoot: f.storageRoot,
            projectId: 'project-1',
            sessionId: f.binding.artifactStorageSessionId,
            currentRunFile: path,
            allowedImportRoots: [],
            rpcEndpoint: f.connection.endpoint
          },
          { filename, source: inlineSource('# Completed report') }
        ).then(
          () => 'saved',
          (error: Error) => error.message
        )
      )
    }
    const owner = new ArtifactTurnOwner({
      dataRoot: f.storageRoot,
      repository: f.compatibilityRepository,
      runRegistry: new ArtifactRunRegistry(),
      issueRpcCapability: (binding, isOwnerActive) =>
        f.server.issueArtifactRunCapability(binding, undefined, isOwnerActive),
      revokeRpcCapability: (token) => f.server.revokeArtifactRunCapability(token),
      writeHandoffFile: async (path, content) => {
        if (failWrite) {
          await save(path, 'during.md')
          throw new Error('replacement write failed')
        }
        await writeFile(path, content)
      }
    })
    const request = { ...f.binding, agentName: 'Test Agent' }
    const first = await owner.openRootExecution({ ...request, executionId: 'first-execution' })
    const handoff = await readFile(owner.handoffFile(first), 'utf8')
    try {
      failWrite = true
      await expect(
        owner.openRootExecution({ ...request, executionId: 'replacement-execution' })
      ).rejects.toThrow('replacement write failed')
      await save(owner.handoffFile(first), 'after.md')
      expect(await readFile(owner.handoffFile(first), 'utf8')).toBe(handoff)
      expect(outcomes).toEqual(['saved', 'saved'])
      expect(owner.activeRunIds()).toEqual([JSON.parse(handoff).artifactRunId])
    } finally {
      failWrite = false
      await owner.dispose(first)
    }
  })

  it.each([false, true])(
    'publishes generated files late in an active turn (producerRunId: %s)',
    async (includeProducer) => {
      let now = Date.now()
      vi.spyOn(Date, 'now').mockImplementation(() => now)
      const f = await setup()
      const lane = createFrameNotebookLane('project-1', 'session-1', f.binding.agentFrameId)
      const document = await f.notebookRepository.loadOrCreate({
        projectId: 'project-1',
        sessionId: 'session-1',
        lane,
        workspaceCwd: f.storageRoot
      })
      const dataDir = join(document.notebookSessionRoot, 'data')
      await mkdir(dataDir, { recursive: true })
      const sourcePath = join(dataDir, 'report.md')
      await writeFile(sourcePath, '# Completed report\n')
      const sourceStat = await stat(sourcePath)
      const producerRunId = 'notebook-run-report'
      await f.notebookRepository.appendRun({
        projectId: 'project-1',
        sessionId: 'session-1',
        lane,
        run: {
          ...f.binding,
          runId: producerRunId,
          cellId: 'report-cell',
          source: 'agent',
          kernelKind: 'repl',
          status: 'completed',
          startedAt: sourceStat.mtimeMs - 1,
          endedAt: sourceStat.mtimeMs,
          script: 'await fs.writeFile("report.md", "# Completed report\\n")',
          text: { stdout: '', stderr: '', traceback: '', plain: [] },
          outputs: [],
          artifacts: [],
          inputFiles: [],
          workingFiles: [
            {
              path: sourcePath,
              relativePath: 'data/report.md',
              kind: 'other',
              size: sourceStat.size,
              mtimeMs: sourceStat.mtimeMs,
              createdByRunId: producerRunId
            }
          ]
        }
      })
      const owner = new ArtifactTurnOwner({
        dataRoot: f.storageRoot,
        repository: f.compatibilityRepository,
        runRegistry: new ArtifactRunRegistry(),
        issueRpcCapability: (binding, isOwnerActive) =>
          f.server.issueArtifactRunCapability(binding, undefined, isOwnerActive),
        revokeRpcCapability: (token) => f.server.revokeArtifactRunCapability(token),
        notebook: f.server,
        notebookArtifactSourceScope: () => ({
          notebookSessionId: 'session-1',
          notebookDataDir: dataDir,
          notebookSessionRoot: document.notebookSessionRoot
        })
      })
      const turn = await owner.openRootExecution({
        ...f.binding,
        executionId: 'active-execution',
        agentName: 'Test Agent',
        provenanceContext: {
          ...f.binding,
          messageBranchAncestry: [...(f.binding.messageBranchAncestry ?? [])],
          messageAncestry: [...(f.binding.messageAncestry ?? [])]
        }
      })
      const env = {
        storageRoot: f.storageRoot,
        projectId: 'project-1',
        sessionId: f.binding.artifactStorageSessionId,
        currentRunFile: owner.handoffFile(turn),
        allowedImportRoots: [],
        rpcEndpoint: f.connection.endpoint
      }
      const input = {
        filename: 'report.md',
        ...(includeProducer ? { producerRunId } : {})
      }
      // Establish that this exact file and provenance are valid before the long-running turn.
      const initial = await writeArtifactFileForCurrentRun(f.compatibilityRepository, env, input)
      expect(initial.producerRunId).toBe(producerRunId)
      now += 2 * 60 * 60 * 1_000 + 1
      const outcomes: unknown[] = []
      for (let attempt = 0; attempt < 2; attempt += 1) {
        outcomes.push(
          await writeArtifactFileForCurrentRun(f.compatibilityRepository, env, input).then(
            (artifact) => ({ saved: true, producerRunId: artifact.producerRunId }),
            (error: Error) => ({ error: error.message })
          )
        )
      }
      await owner.dispose(turn)
      await expect(readFile(sourcePath, 'utf8')).resolves.toBe('# Completed report\n')
      expect(outcomes).toEqual(
        Array.from({ length: 2 }, () => ({
          saved: true,
          producerRunId
        }))
      )
    }
  )

  it.each(['ro', 'rw'] as const)(
    'imports absolute files using current %s folder grants and rejects revoked grants',
    async (access) => {
      const f = await setup()
      const workspace = join(f.storageRoot, 'workspace')
      const downloads = join(f.storageRoot, 'Downloads')
      await mkdir(workspace)
      await mkdir(join(downloads, 'nested'), { recursive: true })
      const sourcePath = join(downloads, 'nested', 'download.txt')
      await writeFile(sourcePath, 'downloaded bytes')
      const env = await f.environment(
        { allowedImportRoots: [workspace], workspaceCwd: workspace },
        { notebookSessionId: 'notebook-1' }
      )
      const input = {
        filename: 'download.txt',
        source: { kind: 'localPath' as const, path: sourcePath }
      }
      await expect(
        writeArtifactFileForCurrentRun(f.compatibilityRepository, env, input)
      ).rejects.toThrow('outside allowed artifact import roots')
      await f.grantedRoots.upsertByPath(
        {
          id: 'downloads',
          path: await realpath(downloads),
          name: 'Downloads',
          access
        },
        f.binding.projectId
      )
      const result = await writeArtifactFileForCurrentRun(f.compatibilityRepository, env, input)
      expect(await readFile(result.path, 'utf8')).toBe('downloaded bytes')
      expect(result.producerRunId).toBeUndefined()
      await expect(
        writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
          ...input,
          producerRunId: 'invented-notebook-run'
        })
      ).rejects.toThrow('Notebook producer source could not be verified')
      // A grant added after capability issuance works, but never becomes a relative search base.
      for (const path of ['download.txt', '../Downloads/nested/download.txt']) {
        await expect(
          writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
            ...input,
            source: { kind: 'localPath', path }
          })
        ).rejects.toThrow()
      }
      await f.grantedRoots.remove('downloads', f.binding.projectId)
      await expect(
        writeArtifactFileForCurrentRun(f.compatibilityRepository, env, input)
      ).rejects.toThrow('outside allowed artifact import roots')
      expect(await readFile(result.path, 'utf8')).toBe('downloaded bytes')
      expect(await readFile(sourcePath, 'utf8')).toBe('downloaded bytes')
      expect(await f.client.artifactVersion.count()).toBe(1)
    }
  )

  it('does not accept external folder grants forged in RPC parameters', async () => {
    const f = await setup()
    const sourcePath = join(f.storageRoot, 'private.txt')
    await writeFile(sourcePath, 'private')
    const env = await f.environment()
    const context = JSON.parse(await readFile(env.currentRunFile, 'utf8'))
    const response = await fetch(f.connection.endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${context.rpcCapabilityToken}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        method: 'artifactSaveVersion',
        params: {
          ...f.binding,
          filename: 'private.txt',
          writeOperationId: 'forged-grant',
          source: { kind: 'localPath', path: sourcePath },
          sourceScope: { allowedImportRoots: [f.storageRoot], grantedImportRoots: [f.storageRoot] }
        }
      })
    })
    expect(response.ok).toBe(false)
    expect(await response.text()).toContain('outside allowed artifact import roots')
    expect(await f.client.artifactVersion.count()).toBe(0)
  })

  it('delivers bounded redacted diagnostics with the committed Version identity over RPC and MCP', async () => {
    const f = await setup()
    const env = await f.environment()
    vi.spyOn(
      f.repository as unknown as { toArtifactVersionFile: () => Promise<never> },
      'toArtifactVersionFile'
    ).mockRejectedValueOnce(
      new Error(
        'projection failed password="ARTIFACT_SECRET"\n' + 'x'.repeat(20_000) + '\nprojection tail'
      )
    )
    const error = await writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
      filename: 'receipt.txt',
      source: inlineSource('saved bytes')
    }).then(
      () => {
        throw new Error('Expected projection failure')
      },
      (failure: Error) => failure
    )
    const committed = await f.client.artifactVersion.findFirstOrThrow()
    expect(committed.state).toBe('pending')
    expect(error.message).toContain(committed.id)
    expect(error.message).toContain('committed as pending')
    expect(error.message).toContain('not yet a finalized Artifact')
    expect(error.message).toMatch(/do not.*repeat/i)
    expect(error.message).toContain('projection failed')
    expect(error.message).toContain('projection tail')
    expect(error.message).toContain('[redacted]')
    expect(error.message).toContain('[diagnostic truncated]')
    expect(error.message).not.toContain('ARTIFACT_SECRET')
    expect(error.message.length).toBeLessThan(2_100)
  })

  it('saves five mixed files on their first concurrent calls without MCP pending writes', async () => {
    const f = await setup()
    const workspace = join(f.storageRoot, 'workspace')
    await mkdir(workspace)
    const env = await f.environment({ allowedImportRoots: [workspace], workspaceCwd: workspace })
    const pendingSpy = vi.spyOn(f.compatibilityRepository, 'withPendingFileTransaction')
    const calls = Array.from({ length: 5 }, (_, i) => ({
      filename: `report-${i}.txt`,
      text: `report ${i}`
    }))
    await Promise.all(calls.map((c) => writeFile(join(workspace, c.filename), c.text)))
    const results = await Promise.all(
      calls.map((c, i) =>
        writeArtifactFileForCurrentRun(
          // A separate repository makes any accidental MCP write observable.
          {
            withPendingFileTransaction: () => {
              throw new Error('MCP wrote pending')
            }
          } as never,
          env,
          {
            filename: c.filename,
            source: i % 2 ? { kind: 'localPath', path: c.filename } : inlineSource(c.text)
          },
          { requestId: i }
        )
      )
    )
    expect(pendingSpy).toHaveBeenCalledTimes(5)
    expect(await f.client.artifactVersion.count()).toBe(5)
    for (let i = 0; i < results.length; i++) {
      expect(await readFile(results[i].path, 'utf8')).toBe(calls[i].text)
      expect(results[i]).toMatchObject({
        checksum: hash(calls[i].text),
        sessionId: 'session-1',
        runId: 'artifact-run-1'
      })
    }
  })

  it('replays after local source deletion and rejects changed inline content without touching a newer version', async () => {
    const f = await setup()
    const workspace = join(f.storageRoot, 'workspace')
    await mkdir(workspace)
    const env = await f.environment({ allowedImportRoots: [workspace], workspaceCwd: workspace })
    const path = join(workspace, 'report.txt')
    await writeFile(path, 'local')
    const input = { filename: 'report.txt', source: { kind: 'localPath' as const, path } }
    const first = await writeArtifactFileForCurrentRun(f.compatibilityRepository, env, input, {
      requestId: 'local'
    })
    await rm(path)
    expect(
      await writeArtifactFileForCurrentRun(f.compatibilityRepository, env, input, {
        requestId: 'local'
      })
    ).toEqual(first)
    const inline = { filename: 'same.txt', source: inlineSource('original') }
    const original = await writeArtifactFileForCurrentRun(f.compatibilityRepository, env, inline, {
      requestId: 'inline'
    })
    const newer = await writeArtifactFileForCurrentRun(
      f.compatibilityRepository,
      env,
      { ...inline, source: inlineSource('newer') },
      { requestId: 'newer' }
    )
    await expect(
      writeArtifactFileForCurrentRun(
        f.compatibilityRepository,
        env,
        { ...inline, source: inlineSource('conflict') },
        { requestId: 'inline' }
      )
    ).rejects.toThrow(/reused/)
    expect(
      await writeArtifactFileForCurrentRun(f.compatibilityRepository, env, inline, {
        requestId: 'inline'
      })
    ).toEqual(original)
    expect(await readFile(newer.path, 'utf8')).toBe('newer')
    expect(await f.client.artifactVersion.count()).toBe(3)
  })

  it('cancels queued work promptly, drains accepted saves, and serializes another repository instance', async () => {
    const f = await setup()
    const env = await f.environment()
    const entered = deferred()
    const proceed = deferred()
    const reserve = ArtifactWriteBudgetOwner.prototype.reserve
    let reservations = 0
    vi.spyOn(ArtifactWriteBudgetOwner.prototype, 'reserve').mockImplementation(async function (
      this: ArtifactWriteBudgetOwner,
      request
    ) {
      reservations++
      if (reservations === 1) {
        entered.resolve()
        await proceed.promise
      }
      return reserve.call(this, request)
    })
    const first = writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
      filename: 'first.txt',
      source: inlineSource('first')
    })
    await entered.promise
    const queuedEntered = deferred()
    const save = f.repository.saveVersion.bind(f.repository)
    vi.spyOn(f.repository, 'saveVersion').mockImplementation((request, scope, signal) => {
      const result = save(request, scope, signal)
      if (request.filename === 'cancel.txt') queuedEntered.resolve()
      return result
    })
    const controller = new AbortController()
    const queued = writeArtifactFileForCurrentRun(
      f.compatibilityRepository,
      env,
      { filename: 'cancel.txt', source: inlineSource('cancel') },
      { signal: controller.signal }
    )
    const cancelled = expect(queued).rejects.toThrow()
    await queuedEntered.promise
    controller.abort()
    await cancelled
    await expect(queued).rejects.toThrow()
    const other = new ArtifactProvenanceRepository(f.repositoryOptions)
    const app = other.writeAppGeneratedVersion({
      ...f.binding,
      messageBranchAncestry: undefined,
      messageAncestry: undefined,
      filename: 'app.txt',
      content: 'app'
    })
    const context = JSON.parse(await readFile(env.currentRunFile, 'utf8'))
    let drained = false
    const drain = f.server.revokeArtifactRunCapability(context.rpcCapabilityToken).then(() => {
      drained = true
    })
    await Promise.resolve()
    expect(drained).toBe(false)
    expect(reservations).toBe(1)
    proceed.resolve()
    await Promise.all([first, app, drain])
    expect(reservations).toBe(2)
    await expect(
      writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
        filename: 'late.txt',
        source: inlineSource('late')
      })
    ).rejects.toThrow(/Invalid/)
    expect(await f.client.artifactVersion.count()).toBe(2)
  })
  it('restores an overwritten file and metadata on pre-commit failure before the next budget check', async () => {
    const f = await setup()
    const env = await f.environment()
    const first = await writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
      filename: 'same.txt',
      source: inlineSource('old content')
    })
    const pending = join(
      f.storageRoot,
      'artifacts/project-1/artifact-session-1/.pending/artifact-run-1/same.txt'
    )
    const before = await readFile(pending)
    const sync = defaultFileDurability.syncFile
    let fail = true
    vi.spyOn(defaultFileDurability, 'syncFile').mockImplementation(async (path) => {
      if (fail && path.includes('.staging') && path.endsWith('content')) {
        fail = false
        throw new Error('injected pre-commit failure')
      }
      return sync(path)
    })
    await expect(
      writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
        filename: 'same.txt',
        source: inlineSource('x')
      })
    ).rejects.toThrow('injected')
    expect(await readFile(pending)).toEqual(before)
    expect(
      (
        await f.compatibilityRepository.listPendingRunFiles({
          projectId: 'project-1',
          sessionId: 'artifact-session-1',
          runId: 'artifact-run-1'
        })
      )[0]
    ).toMatchObject({ versionId: first.versionId })
    await writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
      filename: 'next.txt',
      source: inlineSource('next')
    })
    expect(await f.client.artifactVersion.count()).toBe(2)
  })

  it('cancels an active bounded copy, rolls back, and lets the following save execute', async () => {
    const f = await setup()
    const workspace = join(f.storageRoot, 'workspace')
    await mkdir(workspace)
    await writeFile(join(workspace, 'source.txt'), 'bounded source')
    const env = await f.environment({ allowedImportRoots: [workspace], workspaceCwd: workspace })
    const entered = deferred()
    const release = deferred()
    const aborted = deferred()
    const controller = new AbortController()
    const copy = boundedIo.copyOpenFileWithinBudget
    vi.spyOn(boundedIo, 'copyOpenFileWithinBudget').mockImplementationOnce(async (...args) => {
      args[3]!.addEventListener('abort', () => aborted.resolve(), { once: true })
      entered.resolve()
      await release.promise
      return copy(...args)
    })
    const context = JSON.parse(await readFile(env.currentRunFile, 'utf8'))
    const save = writeArtifactFileForCurrentRun(
      f.compatibilityRepository,
      env,
      { filename: 'copy.txt', source: { kind: 'localPath', path: 'source.txt' } },
      { signal: controller.signal }
    )
    await entered.promise
    const rejected = expect(save).rejects.toThrow()
    controller.abort()
    await aborted.promise
    release.resolve()
    await rejected
    await f.server.revokeArtifactRunCapability(context.rpcCapabilityToken)
    expect(await f.client.artifactVersion.count()).toBe(0)
    expect(
      await f.compatibilityRepository.listPendingRunFiles({
        projectId: context.projectId,
        sessionId: context.artifactStorageSessionId,
        runId: context.artifactRunId
      })
    ).toEqual([])
    const newEnv = await f.environment()
    // ensureStarted rotates transport after close, so use the new live endpoint.
    const connection = await f.server.ensureStarted()
    await writeArtifactFileForCurrentRun(
      f.compatibilityRepository,
      { ...newEnv, rpcEndpoint: connection.endpoint },
      { filename: 'after.txt', source: inlineSource('after') }
    )
  })

  it('preserves durable staging bytes after cancellation and recovers the original operation', async () => {
    const f = await setup()
    const env = await f.environment()
    const controller = new AbortController()
    const save = f.repository.saveVersion.bind(f.repository)
    vi.spyOn(f.repository, 'saveVersion').mockImplementationOnce((request, scope, signal) =>
      save(request, scope, AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]))
    )
    const sync = defaultFileDurability.syncFile
    let fail = true
    vi.spyOn(defaultFileDurability, 'syncFile').mockImplementation(async (path) => {
      await sync(path)
      if (fail && path.includes('.staging') && path.endsWith('evidence.json')) {
        fail = false
        controller.abort(new Error('cancel at durable staging'))
      }
    })
    const input = { filename: 'staged.txt', source: inlineSource('recoverable') }
    await expect(
      writeArtifactFileForCurrentRun(f.compatibilityRepository, env, input, {
        requestId: 'staging'
      })
    ).rejects.toThrow(/aborted/)
    expect(await f.client.artifactVersion.findFirst()).toMatchObject({ state: 'staging' })
    const restored = new ArtifactProvenanceRepository(f.repositoryOptions)
    await restored.reconcileSession('project-1', 'session-1')
    const replay = await writeArtifactFileForCurrentRun(f.compatibilityRepository, env, input, {
      requestId: 'staging'
    })
    expect(await readFile(replay.path, 'utf8')).toBe('recoverable')
    expect(await f.client.artifactVersion.count()).toBe(1)
  })

  it('rejects the seventeenth accepted session request and recovers admission after queued cancellations', async () => {
    const f = await setup()
    const env = await f.environment()
    const context = JSON.parse(await readFile(env.currentRunFile, 'utf8'))
    const entered = deferred()
    const release = deferred()
    const allEntered = deferred()
    const reserve = ArtifactWriteBudgetOwner.prototype.reserve
    vi.spyOn(ArtifactWriteBudgetOwner.prototype, 'reserve').mockImplementationOnce(async function (
      this: ArtifactWriteBudgetOwner,
      request
    ) {
      entered.resolve()
      await release.promise
      return reserve.call(this, request)
    })
    let count = 0
    const save = f.repository.saveVersion.bind(f.repository)
    vi.spyOn(f.repository, 'saveVersion').mockImplementation((...args) => {
      const result = save(...args)
      if (++count === 16) allEntered.resolve()
      return result
    })
    const first = writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
      filename: 'first.txt',
      source: inlineSource('first')
    })
    await entered.promise
    const aborts = Array.from({ length: 15 }, () => new AbortController())
    const queued = aborts.map((abort, i) =>
      writeArtifactFileForCurrentRun(
        f.compatibilityRepository,
        env,
        { filename: `queue-${i}.txt`, source: inlineSource('queued') },
        { signal: abort.signal }
      ).catch((error) => error)
    )
    await allEntered.promise
    const response = await fetch(env.rpcEndpoint!, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${context.rpcCapabilityToken}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ method: 'artifactSaveVersion', params: {} })
    })
    expect(response.status).toBe(429)
    expect(await response.text()).toContain('ARTIFACT_SAVE_RESOURCE_LIMIT')
    aborts.forEach((abort) => abort.abort())
    await Promise.all(queued)
    release.resolve()
    await first
    await f.server.revokeArtifactRunCapability(context.rpcCapabilityToken)
    const fresh = await f.environment()
    await writeArtifactFileForCurrentRun(f.compatibilityRepository, fresh, {
      filename: 'reclaimed.txt',
      source: inlineSource('ok')
    })
    expect(await f.client.artifactVersion.count()).toBe(2)
  })

  it.each(['workspace', 'granted-folder'])(
    'resolves prepared literature from %s, checks its digest, and gives explicit literature precedence',
    async (location) => {
      const f = await setup()
      const workspace = join(f.storageRoot, 'workspace')
      await mkdir(workspace)
      const env = await f.environment(
        location === 'workspace'
          ? { allowedImportRoots: [workspace], workspaceCwd: workspace }
          : undefined
      )
      if (location === 'granted-folder')
        await f.grantedRoots.upsertByPath(
          {
            id: 'reports',
            path: await realpath(workspace),
            name: 'Reports',
            access: 'ro'
          },
          f.binding.projectId
        )
      await f.client.literatureItem.create({
        data: { id: 'paper', title: 'A cited paper', itemType: 'journalArticle' }
      })
      await f.client.literatureItem.create({
        data: {
          id: 'paper-alias',
          title: 'Merged paper',
          itemType: 'journalArticle',
          mergedIntoItemId: 'paper',
          deletedAt: new Date('2026-01-01T00:00:00.000Z')
        }
      })
      const bytes = Buffer.from(zipSync({ 'main.tex': strToU8('Scientific report') }))
      const path = join(workspace, 'report.zip')
      await writeFile(path, bytes)
      const literature = {
        styleId: 'apa',
        locale: 'en-US',
        citations: [{ citationId: 'cite-1', itemId: 'paper-alias' }]
      }
      const sidecar = {
        schemaVersion: 1,
        contentChecksum: createHash('sha256').update(bytes).digest('hex'),
        literature
      }
      await writeFile(path + ARTIFACT_LITERATURE_SIDECAR_SUFFIX, JSON.stringify(sidecar))
      const input = { filename: 'report.zip', source: { kind: 'localPath' as const, path } }
      const result = await writeArtifactFileForCurrentRun(f.compatibilityRepository, env, input)
      const row = await f.client.artifactVersion.findUniqueOrThrow({
        where: { id: result.versionId },
        include: { literatureManifest: true }
      })
      expect(row.literatureManifest?.manifestJson).toContain('A cited paper')
      expect(JSON.parse(row.literatureManifest!.manifestJson).references[0].itemId).toBe(
        'paper-alias'
      )
      await writeFile(
        path + ARTIFACT_LITERATURE_SIDECAR_SUFFIX,
        JSON.stringify({ ...sidecar, contentChecksum: '0'.repeat(64) })
      )
      await expect(
        writeArtifactFileForCurrentRun(f.compatibilityRepository, env, input)
      ).rejects.toThrow('Prepared citation metadata does not match')
      await writeArtifactFileForCurrentRun(f.compatibilityRepository, env, { ...input, literature })
      expect(await f.client.artifactVersion.count()).toBe(2)
    }
  )

  it('rejects oversized prepared sidecars before pending mutation and leaves the next save usable', async () => {
    const f = await setup()
    const workspace = join(f.storageRoot, 'workspace')
    await mkdir(workspace)
    const env = await f.environment({ allowedImportRoots: [workspace], workspaceCwd: workspace })
    const path = join(workspace, 'report.zip')
    await writeFile(path, 'source')
    const sidecar = path + ARTIFACT_LITERATURE_SIDECAR_SUFFIX
    await writeFile(sidecar, '')
    await truncate(sidecar, 64 * 1024 ** 2 + 1)
    const reserve = vi.spyOn(ArtifactWriteBudgetOwner.prototype, 'reserve')
    const pending = vi.spyOn(f.compatibilityRepository, 'withPendingFileTransaction')
    await expect(
      writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
        filename: 'report.zip',
        source: { kind: 'localPath', path }
      })
    ).rejects.toThrow(/request budget exceeded/)
    expect(reserve).not.toHaveBeenCalled()
    expect(pending).not.toHaveBeenCalled()
    expect(await f.client.artifactVersion.count()).toBe(0)
    await writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
      filename: 'after-sidecar.txt',
      source: inlineSource('ok')
    })
    expect(await f.client.artifactVersion.count()).toBe(1)
  })

  it('transports 32 MiB of UTF-8 controls as base64 and preserves the existing request checksum', async () => {
    const f = await setup()
    const env = await f.environment()
    const content = '\u0000'.repeat(32 * 1024 ** 2)
    const result = await writeArtifactFileForCurrentRun(
      f.compatibilityRepository,
      env,
      { filename: 'controls.bin', source: inlineSource(content) },
      { requestId: 'controls' }
    )
    expect(result.size).toBe(32 * 1024 ** 2)
    const row = await f.client.artifactVersion.findUniqueOrThrow({
      where: { id: result.versionId }
    })
    expect(row.writeRequestChecksum).toBe(
      hash(
        JSON.stringify({
          contentChecksum: hash(content),
          contentType: null,
          filename: 'controls.bin',
          producerRunId: null,
          literature: null,
          sourceKind: 'inline',
          sourceFileObservation: null
        })
      )
    )
    expect(
      await writeArtifactFileForCurrentRun(
        f.compatibilityRepository,
        env,
        {
          filename: 'controls.bin',
          source: {
            kind: 'inline',
            content: Buffer.from(content).toString('base64'),
            encoding: 'base64'
          }
        },
        { requestId: 'controls' }
      )
    ).toEqual(result)
    await expect(
      writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
        filename: 'too-big.bin',
        source: inlineSource(content + 'x')
      })
    ).rejects.toThrow(/budget/)
    // The decoded content fits, but the complete request including metadata must still fit.
    await expect(
      writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
        filename: 'metadata-too-big.bin',
        source: inlineSource(content),
        mimeType: 'x'.repeat(22 * 1024 ** 2)
      })
    ).rejects.toThrow(/request.*budget/)
    expect(await f.client.artifactVersion.count()).toBe(1)
  })

  it('rejects caller-provided roots and scope changes while another session can make progress', async () => {
    const f = await setup()
    const workspace = join(f.storageRoot, 'workspace')
    await mkdir(workspace)
    const outside = join(f.storageRoot, 'outside.txt')
    await writeFile(outside, 'secret')
    const env = await f.environment({ allowedImportRoots: [workspace], workspaceCwd: workspace })
    await expect(
      writeArtifactFileForCurrentRun(
        f.compatibilityRepository,
        { ...env, allowedImportRoots: [f.storageRoot] },
        { filename: 'outside.txt', source: { kind: 'localPath', path: outside } }
      )
    ).rejects.toThrow(/outside allowed/)
    const entered = deferred()
    const release = deferred()
    const locked = f.repository.withSessionMutation(f.binding, async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise
    const waiting = writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
      filename: 'wait.txt',
      source: inlineSource('wait')
    })
    const other = await f.environment(
      { allowedImportRoots: [] },
      {
        appSessionId: 'other-session',
        artifactStorageSessionId: 'other-storage',
        artifactRunId: 'other-run'
      }
    )
    const otherResult = await writeArtifactFileForCurrentRun(f.compatibilityRepository, other, {
      filename: 'other.txt',
      source: inlineSource('other')
    })
    expect(await readFile(otherResult.path, 'utf8')).toBe('other')
    release.resolve()
    await Promise.all([locked, waiting])
  })

  it('keeps old-run final publication ahead of new-run budget scans and retains exact message ownership', async () => {
    const f = await setup()
    const messages: PersistedChatSession['messages'] = [
      {
        id: 'prompt-1',
        role: 'user',
        content: 'write',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 'message-1',
        role: 'agent',
        content: 'done',
        status: 'complete',
        eventIds: [],
        createdAt: 2,
        updatedAt: 2
      }
    ]
    const graph = createLinearConversationGraph({
      sessionId: 'session-1',
      messages,
      frameworkId: 'codex',
      createdAt: 1,
      updatedAt: 2
    })
    const session: PersistedChatSession = {
      id: 'session-1',
      projectId: 'project-1',
      title: 'publication',
      cwd: f.storageRoot,
      status: 'idle',
      messages,
      conversationGraph: graph,
      createdAt: 1,
      updatedAt: 2
    }
    const context = {
      rootFrameId: graph.rootFrameId,
      agentFrameId: graph.activeFrameId,
      messageBranchId: graph.branches[0].id,
      runtimeSegmentId: graph.runtimeSegments[0].id,
      promptMessageId: 'prompt-1'
    }
    const env = await f.environment({ allowedImportRoots: [] }, context)
    const first = await writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
      filename: 'old.txt',
      source: inlineSource('old version')
    })
    const oldVersions = [
      first,
      ...(await Promise.all(
        Array.from({ length: 4 }, (_, i) =>
          writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
            filename: `old-${i}.txt`,
            source: inlineSource(`old ${i}`)
          })
        )
      ))
    ]
    const provenance = new ArtifactProvenanceRepository({
      ...f.repositoryOptions,
      loadSession: async () => session
    })
    const registry = new ArtifactRunRegistry()
    const claimId = registry.register({
      projectId: 'project-1',
      sessionId: 'session-1',
      artifactSessionId: 'artifact-session-1',
      runId: 'artifact-run-1',
      ...context,
      artifactVersionIds: oldVersions.map((version) => version.versionId)
    })
    const handlers = createArtifactHandlers(f.compatibilityRepository, registry, { provenance })
    const entered = deferred()
    const release = deferred()
    const publish = f.compatibilityRepository.finalizeRunArtifacts.bind(f.compatibilityRepository)
    vi.spyOn(f.compatibilityRepository, 'finalizeRunArtifacts').mockImplementationOnce(
      async (request) => {
        entered.resolve()
        await release.promise
        return publish(request)
      }
    )
    const finalization = handlers.finalizeRunArtifacts({ claimId, messageId: 'message-1' })
    await entered.promise
    const nextEntered = deferred()
    let budgetStarted = false
    const reserve = ArtifactWriteBudgetOwner.prototype.reserve
    vi.spyOn(ArtifactWriteBudgetOwner.prototype, 'reserve').mockImplementation(async function (
      this: ArtifactWriteBudgetOwner,
      request
    ) {
      budgetStarted = true
      return reserve.call(this, request)
    })
    const save = f.repository.saveVersion.bind(f.repository)
    vi.spyOn(f.repository, 'saveVersion').mockImplementation((...args) => {
      const result = save(...args)
      nextEntered.resolve()
      return result
    })
    const nextEnv = await f.environment(
      { allowedImportRoots: [] },
      { ...context, artifactRunId: 'next-run' }
    )
    const next = writeArtifactFileForCurrentRun(f.compatibilityRepository, nextEnv, {
      filename: 'new.txt',
      source: inlineSource('new version')
    })
    await nextEntered.promise
    expect(budgetStarted).toBe(false)
    release.resolve()
    await Promise.all([finalization, next])
    expect(budgetStarted).toBe(true)
    expect(await f.client.artifactVersion.count({ where: { messageId: 'message-1' } })).toBe(5)
    expect(
      await f.client.artifactVersion.findUniqueOrThrow({ where: { id: first.versionId } })
    ).toMatchObject({ state: 'finalized', messageId: 'message-1' })
    expect(
      await readFile(join(f.storageRoot, 'artifacts/project-1/session-1/message-1/old.txt'), 'utf8')
    ).toBe('old version')
    expect(
      (await f.client.artifactVersion.findMany({ where: { artifactRunId: 'next-run' } }))[0]
    ).toMatchObject({ state: 'pending', messageId: null })
  })

  it('keeps case and Unicode normalized names in one lineage under concurrent saves', async () => {
    const f = await setup()
    const env = await f.environment()
    const results = await Promise.all(
      ['Caf\u00e9.txt', 'cafe\u0301.TXT'].map((filename, i) =>
        writeArtifactFileForCurrentRun(
          f.compatibilityRepository,
          env,
          { filename, source: inlineSource(`version ${i}`) },
          { requestId: i }
        )
      )
    )
    expect(new Set(results.map((result) => result.artifactId)).size).toBe(1)
    expect(results.map((result) => result.versionNumber).sort()).toEqual([1, 2])
    expect(await readFile(results[0].path, 'utf8')).toBe('version 0')
    expect(await readFile(results[1].path, 'utf8')).toBe('version 1')
  })
  it('uses the captured run source scope even when current-run changes while queued', async () => {
    const f = await setup()
    const originalRoot = join(f.storageRoot, 'original')
    const replacementRoot = join(f.storageRoot, 'replacement')
    await Promise.all([mkdir(originalRoot), mkdir(replacementRoot)])
    await writeFile(join(originalRoot, 'source.txt'), 'original source')
    await writeFile(join(replacementRoot, 'source.txt'), 'replacement source')
    const env = await f.environment({
      allowedImportRoots: [originalRoot],
      workspaceCwd: originalRoot
    })
    const entered = deferred()
    const release = deferred()
    const accepted = deferred()
    const lock = f.repository.withSessionMutation(f.binding, async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise
    const save = f.repository.saveVersion.bind(f.repository)
    vi.spyOn(f.repository, 'saveVersion').mockImplementationOnce((...args) => {
      const result = save(...args)
      accepted.resolve()
      return result
    })
    const waiting = writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
      filename: 'output.txt',
      source: { kind: 'localPath', path: 'source.txt' }
    })
    await accepted.promise
    const replacement = await f.environment(
      { allowedImportRoots: [replacementRoot], workspaceCwd: replacementRoot },
      { artifactRunId: 'replacement-run' }
    )
    await writeFile(env.currentRunFile, await readFile(replacement.currentRunFile))
    release.resolve()
    await lock
    const result = await waiting
    expect(result.runId).toBe('artifact-run-1')
    expect(await readFile(result.path, 'utf8')).toBe('original source')
  })
  it('enforces turn and session budgets for first-attempt concurrent saves without leaking reservations', async () => {
    const f = await setup()
    const bounded = new ArtifactProvenanceRepository({
      ...f.repositoryOptions,
      resourceBudgets: { artifactTurnBytes: 8, artifactSessionBytes: 12 }
    })
    vi.spyOn(f.repository, 'saveVersion').mockImplementation((...args) =>
      bounded.saveVersion(...args)
    )
    const env = await f.environment()
    const result = await Promise.allSettled(
      ['aaaaaa', 'bbbbbb'].map((content, i) =>
        writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
          filename: `bounded-${i}.txt`,
          source: inlineSource(content)
        })
      )
    )
    expect(result.filter((item) => item.status === 'fulfilled')).toHaveLength(1)
    expect(result.filter((item) => item.status === 'rejected')).toEqual([
      expect.objectContaining({
        reason: expect.objectContaining({
          message: expect.stringContaining('turn budget exceeded')
        })
      })
    ])
    const next = await f.environment(
      { allowedImportRoots: [] },
      { artifactRunId: 'next-budget-run' }
    )
    await writeArtifactFileForCurrentRun(f.compatibilityRepository, next, {
      filename: 'next.txt',
      source: inlineSource('cccccc')
    })
    const last = await f.environment(
      { allowedImportRoots: [] },
      { artifactRunId: 'last-budget-run' }
    )
    await expect(
      writeArtifactFileForCurrentRun(f.compatibilityRepository, last, {
        filename: 'over.txt',
        source: inlineSource('d')
      })
    ).rejects.toThrow('session budget exceeded')
    expect(await f.client.artifactVersion.count()).toBe(2)
  })
})

configureTestRuntimeMetadata()
