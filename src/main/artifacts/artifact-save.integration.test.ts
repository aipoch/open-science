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
import { mkdir, readFile, realpath, rm, stat, truncate, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createArtifactSaveFixture } from './save-test-fixtures'
import { writeArtifactFileForCurrentRun } from './mcp-server'
import { ArtifactProvenanceRepository } from './provenance-repository'
import { ArtifactWriteBudgetOwner } from './write-budget-owner'
import { getNotebookSessionRoot } from '../notebook/repository'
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
      const saveInitial = (): ReturnType<typeof writeArtifactFileForCurrentRun> =>
        writeArtifactFileForCurrentRun(f.compatibilityRepository, env, input, {
          requestId: 'initial'
        })
      const initial = await saveInitial()
      expect(initial.producerRunId).toBe(producerRunId)
      await expect(saveInitial()).resolves.toEqual(initial)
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
      await f.grantedRoots.upsertByPath({
        id: 'downloads',
        path: await realpath(downloads),
        name: 'Downloads',
        access
      })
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
      await f.grantedRoots.remove('downloads')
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

  it('saves consecutive files when the MCP request id is reused', async () => {
    const f = await setup()
    const env = await f.environment()
    const requestId = 'opencode-request-1'

    const first = await writeArtifactFileForCurrentRun(
      f.compatibilityRepository,
      env,
      { filename: 'first.txt', source: inlineSource('first') },
      { requestId }
    )
    const second = await writeArtifactFileForCurrentRun(
      f.compatibilityRepository,
      env,
      { filename: 'second.txt', source: inlineSource('second') },
      { requestId }
    )

    expect(await f.client.artifactVersion.count()).toBe(2)
    expect(await readFile(first.path, 'utf8')).toBe('first')
    expect(await readFile(second.path, 'utf8')).toBe('second')
    expect(first.name).toBe('first.txt')
    expect(second.name).toBe('second.txt')
  })

  it('saves concurrent files when the MCP request id is reused', async () => {
    const f = await setup()
    const env = await f.environment()
    const requestId = 'opencode-request-1'
    const filenames = ['first.txt', 'second.txt', 'third.txt']

    const results = await Promise.all(
      filenames.map((filename) =>
        writeArtifactFileForCurrentRun(
          f.compatibilityRepository,
          env,
          { filename, source: inlineSource(filename) },
          { requestId }
        )
      )
    )

    expect(await f.client.artifactVersion.count()).toBe(filenames.length)
    for (const [index, result] of results.entries()) {
      expect(result.name).toBe(filenames[index])
      await expect(readFile(result.path, 'utf8')).resolves.toBe(filenames[index])
    }
  })

  it('keeps case-sensitive filenames separate when the MCP request id is reused', async () => {
    const f = await setup()
    const env = await f.environment()

    const results = await Promise.all(
      ['A.txt', 'a.txt'].map((filename) =>
        writeArtifactFileForCurrentRun(
          f.compatibilityRepository,
          env,
          { filename, source: inlineSource(filename) },
          { requestId: 'opencode-request-1' }
        )
      )
    )

    expect(await f.client.artifactVersion.count()).toBe(2)
    expect(results.map((result) => result.name).sort()).toEqual(['A.txt', 'a.txt'])
  })

  it('replays a pre-upgrade operation id after the request identity changes', async () => {
    const f = await setup()
    const env = await f.environment()
    const requestId = 'opencode-request-1'
    const legacyWriteOperationId = `artifact-write-${hash(
      JSON.stringify(['project-1', 'session-1', 'artifact-run-1', requestId])
    )}`
    const input = { filename: 'legacy.txt', source: inlineSource('legacy') }

    const first = await writeArtifactFileForCurrentRun(f.compatibilityRepository, env, input, {
      writeOperationId: legacyWriteOperationId
    })
    const retry = await writeArtifactFileForCurrentRun(f.compatibilityRepository, env, input, {
      requestId
    })

    expect(retry.versionId).toBe(first.versionId)
    expect(await f.client.artifactVersion.count()).toBe(1)
  })

  it('replays after local source deletion and rejects changed inline content without touching a newer version', async () => {
    const f = await setup()
    const workspace = join(f.storageRoot, 'workspace')
    await mkdir(workspace)
    const env = await f.environment({ allowedImportRoots: [workspace], workspaceCwd: workspace })
    const path = join(workspace, 'report.txt')
    await writeFile(path, 'local')
    const input = { filename: 'report.txt', source: { kind: 'localPath' as const, path } }
    const saveLocal = (): ReturnType<typeof writeArtifactFileForCurrentRun> =>
      writeArtifactFileForCurrentRun(f.compatibilityRepository, env, input, { requestId: 'local' })
    const first = await saveLocal()
    await rm(path)
    expect(await saveLocal()).toEqual(first)
    // The original source can disappear, but an equal-size edit to the pending file is a conflict.
    const [pending] = await f.compatibilityRepository.listPendingRunFiles({
      projectId: f.binding.projectId,
      sessionId: f.binding.artifactStorageSessionId,
      runId: f.binding.artifactRunId
    })
    await writeFile(pending.path, 'other')
    await expect(saveLocal()).rejects.toThrow('pending bytes conflict')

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
    // A corrupt successor must not be skipped in favor of an older valid route.
    await f.client.artifactVersion.update({
      where: { id: newer.versionId },
      data: { evidenceStorageKey: '' }
    })
    await expect(
      writeArtifactFileForCurrentRun(f.compatibilityRepository, env, inline, {
        requestId: 'inline'
      })
    ).rejects.toThrow(/complete Agent provenance/)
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

  it.each([
    ['localPath', 2 * 1024 * 1024 + 1],
    ['localPath', 8 * 1024 * 1024 + 1],
    ['localPath', 14 * 1024 * 1024 + 1],
    // The spill matches but the byte just outside the final copy chunk changed.
    ['localPath', 20 * 1024 * 1024, 20 * 1024 * 1024 - 512 * 1024 - 1],
    ['localPath', 22 * 1024 * 1024 + 1, 4 * 1024 * 1024],
    ['localPath', 23 * 1024 * 1024, 23 * 1024 * 1024 - 64 * 1024],
    // Keep the first byte outside the enlarged end window covered.
    ['localPath', 24 * 1024 * 1024, 24 * 1024 * 1024 - 512 * 1024 - 1],
    // Cover the first byte outside the 2 MiB end window as well.
    ['localPath', 25 * 1024 * 1024, 25 * 1024 * 1024 - 2 * 1024 * 1024 - 1],
    // Cover the first byte outside the 4 MiB end window as well.
    ['localPath', 26 * 1024 * 1024, 26 * 1024 * 1024 - 4 * 1024 * 1024 - 1],
    // The first block matches, but the next byte must be staged before the tail.
    ['localPath', 28 * 1024 * 1024 + 1, 14 * 1024 * 1024],
    // Two matching checkpoints precede a change at the start of the 4 MiB end window.
    ['localPath', 31 * 1024 * 1024, 27 * 1024 * 1024],
    // Append one byte to a fully buffered local source.
    ['localPath', 4 * 1024 * 1024, 4 * 1024 * 1024],
    // The old report and the appended byte no longer fit in one buffer.
    ['localPath', 19 * 1024 * 1024, 19 * 1024 * 1024],
    // Grow the report while replacing the first byte of its previous final chunk.
    ['localPath', 12 * 1024 * 1024, 12 * 1024 * 1024 - 512 * 1024, 'more'],
    // Crossing a block must not hide a change just before the previous footer.
    ['localPath', 4 * 1024 * 1024 + 4095, 4 * 1024 * 1024 - 4096 - 1, 'more'],
    ['inline', 5]
  ] as const)('keeps %s versions independent (%i bytes)', async (kind, size, at?, suffix?) => {
    const offset = at ?? size - 1
    const f = await setup()
    const workspace = join(f.storageRoot, 'workspace')
    await mkdir(workspace)
    const path = join(workspace, 'source.txt')
    const env = await f.environment({ allowedImportRoots: [workspace], workspaceCwd: workspace })
    const mtime = new Date('2025-01-01T00:00:00Z')
    const save = async (
      sourceKind: typeof kind = kind
    ): ReturnType<typeof writeArtifactFileForCurrentRun> =>
      writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
        filename: 'report.txt',
        source:
          sourceKind === 'inline'
            ? inlineSource(await readFile(path, 'utf8'))
            : { kind: sourceKind, path }
      })
    // For a large spill, change an interior byte while both edge samples still match.
    const original = 'a'.repeat(size)
    const changed = original.slice(0, offset) + 'b' + original.slice(offset + 1) + (suffix ?? '')
    const list = (): ReturnType<typeof f.compatibilityRepository.listPendingRunFiles> =>
      f.compatibilityRepository.listPendingRunFiles({
        projectId: f.binding.projectId,
        sessionId: f.binding.artifactStorageSessionId,
        runId: f.binding.artifactRunId
      })
    await writeFile(path, original)
    await save()
    const [first] = await list()
    const pending = await stat(first.path, { bigint: true })
    const source = await stat(path, { bigint: true })
    // A regenerated file can have identical bytes but a different timestamp.
    await writeFile(path, original)
    await utimes(path, mtime, mtime)
    const regenerated = await stat(path, { bigint: true })
    await save()
    if (
      kind === 'localPath' &&
      [source, regenerated, pending].every(boundedIo.canTrackFileDigest)
    ) {
      expect((await stat(first.path, { bigint: true })).ino).toBe(pending.ino)
    }
    const beforeSwitch = await stat(first.path, { bigint: true })
    await save(kind === 'inline' ? 'localPath' : 'inline')
    if ([beforeSwitch, regenerated].every(boundedIo.canTrackFileDigest)) {
      expect((await stat(first.path, { bigint: true })).ino).toBe(beforeSwitch.ino)
    }
    await writeFile(path, changed)
    await utimes(path, mtime, mtime)
    const latest = await save()
    const [before] = await list()
    expect(before.versionId).toBe(latest.versionId)
    expect(hash(await readFile(before.path, 'utf8'))).toBe(hash(changed))
    vi.spyOn(boundedIo, 'copyFileWithinBudget').mockRejectedValueOnce(new Error('staging failed'))
    await expect(save()).rejects.toThrow('staging failed')
    const [after] = await list()
    expect(after.versionId).toBe(latest.versionId)
    expect(after.mtimeMs).toBeCloseTo(before.mtimeMs, 2)
    const versions = await f.client.artifactVersion.findMany({
      orderBy: { versionNumber: 'asc' },
      select: { checksum: true, contentStorageKey: true }
    })
    expect(versions.map((v) => v.checksum)).toEqual([
      hash(original),
      hash(original),
      hash(original),
      hash(changed)
    ])
    expect(await readFile(join(f.storageRoot, versions[1].contentStorageKey), 'utf8')).toBe(
      original
    )
  })

  it('checks the new filename and isolates matching pending content in one run', async () => {
    const f = await setup()
    const workspace = join(f.storageRoot, 'workspace')
    await mkdir(workspace)
    const env = await f.environment({ allowedImportRoots: [workspace], workspaceCwd: workspace })
    const content = 'GIF89a' + 'a'.repeat(2 * 1024 * 1024)
    const path = join(workspace, 'source.gif')
    await writeFile(path, content)
    const save = (
      filename: string,
      source: ArtifactWriteSource = { kind: 'localPath', path }
    ): ReturnType<typeof writeArtifactFileForCurrentRun> =>
      writeArtifactFileForCurrentRun(f.compatibilityRepository, env, { filename, source })
    await save('first.gif')
    await expect(save('copy.png')).rejects.toThrow('image/gif conflicts with filename copy.png')
    await save('copy.gif')
    await save('inline.gif', inlineSource(content))
    const files = await f.compatibilityRepository.listPendingRunFiles({
      projectId: f.binding.projectId,
      sessionId: f.binding.artifactStorageSessionId,
      runId: f.binding.artifactRunId
    })
    const paths = new Map(files.map((file) => [file.name, file.path]))
    expect([...paths.keys()].sort()).toEqual(['copy.gif', 'first.gif', 'inline.gif'])
    await writeFile(paths.get('copy.gif')!, 'changed')
    expect(hash(await readFile(paths.get('first.gif')!, 'utf8'))).toBe(hash(content))
  })

  it.each([10, 15])('preserves a changed tail across %i MiB local reports', async (mib) => {
    const f = await setup()
    const workspace = join(f.storageRoot, 'workspace')
    await mkdir(workspace)
    const env = await f.environment({ allowedImportRoots: [workspace], workspaceCwd: workspace })
    const content = Buffer.alloc(mib * 1024 * 1024, 97)
    const save = async (filename: string): Promise<void> => {
      const path = join(workspace, filename)
      await writeFile(path, content)
      const saved = await writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
        filename,
        source: { kind: 'localPath', path }
      })
      const version = await f.client.artifactVersion.findUniqueOrThrow({
        where: { id: saved.versionId }
      })
      expect((await readFile(join(f.storageRoot, version.contentStorageKey))).equals(content)).toBe(
        true
      )
    }
    await save('first.txt')
    if (mib === 10) {
      content[content.length - 512] = 98
      await save('tail.txt')
    }
    // A change outside the tail must not reuse the prefix.
    content[mib === 15 ? 1024 * 1024 : content.length - 513] = 98
    await save('second.txt')
  })

  it('rechecks a rewritten Notebook source even when its size and mtime match', async () => {
    const f = await setup()
    const root = getNotebookSessionRoot(f.storageRoot, f.binding.projectId, 'session-1')
    await mkdir(root, { recursive: true })
    const path = join(root, 'source.txt')
    const mtime = new Date('2025-01-01T00:00:00Z')
    await writeFile(path, 'saved')
    await utimes(path, mtime, mtime)
    const env = await f.environment(
      { allowedImportRoots: [root], workspaceCwd: root },
      { notebookSessionId: 'session-1' }
    )
    const copy = boundedIo.copyFileWithinBudget
    vi.spyOn(boundedIo, 'copyFileWithinBudget').mockImplementationOnce(async (...args) => {
      const digest = await copy(...args)
      await writeFile(path, 'other')
      await utimes(path, mtime, mtime)
      return digest
    })
    await expect(
      writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
        filename: 'report.txt',
        source: { kind: 'localPath', path }
      })
    ).rejects.toThrow('Notebook source observation could not be verified')
  })

  it('rejects a same-size pending rewrite between staging and routing', async () => {
    const f = await setup()
    const env = await f.environment()
    const copy = boundedIo.copyFileWithinBudget
    vi.spyOn(boundedIo, 'copyFileWithinBudget').mockImplementationOnce(async (...args) => {
      const digest = await copy(...args)
      await writeFile(args[0], 'other')
      return digest
    })
    await expect(
      writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
        filename: 'report.txt',
        source: inlineSource('saved')
      })
    ).rejects.toThrow('pending bytes conflict')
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
        await f.grantedRoots.upsertByPath({
          id: 'reports',
          path: await realpath(workspace),
          name: 'Reports',
          access: 'ro'
        })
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
    const replacementRoot = join(f.storageRoot, 'replaced')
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
    const publish = (): ReturnType<typeof writeArtifactFileForCurrentRun> =>
      writeArtifactFileForCurrentRun(f.compatibilityRepository, env, {
        filename: 'output.txt',
        source: { kind: 'localPath', path: 'source.txt' }
      })
    const waiting = publish()
    await accepted.promise
    const replacement = await f.environment(
      { allowedImportRoots: [replacementRoot], workspaceCwd: replacementRoot },
      { artifactRunId: 'artifact-run-2' }
    )
    const next = await readFile(replacement.currentRunFile)
    const originalSize = (await stat(env.currentRunFile)).size
    await writeFile(env.currentRunFile, next)
    release.resolve()
    await lock
    const result = await waiting
    expect(next.length).toBe(originalSize)
    expect(result.runId).toBe('artifact-run-1')
    expect(await readFile(result.path, 'utf8')).toBe('original source')
    const following = await publish()
    expect(following.runId).toBe('artifact-run-2')
    expect(await readFile(following.path, 'utf8')).toBe('replacement source')
    await writeFile(env.currentRunFile, '{}')
    await expect(publish()).rejects.toThrow('ARTIFACT_RUN_UNAVAILABLE')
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
