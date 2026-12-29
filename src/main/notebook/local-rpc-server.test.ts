import type { PackageTurnState } from './package-turn-state'
import { configureTestRuntimeMetadata } from '../../../test/runtime-metadata'
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import type { AcpPermissionRequest } from '../../shared/acp'
import type { NotebookLanguage } from '../../shared/notebook'
import type { DiscoveredInterpreter } from '@aipoch/environment/contracts'
import type { PermissionProfileId } from '../../shared/permission-profiles'
import type { NotebookRpcConnection } from './mcp-server'
import { getAgentFramework } from '../agent-framework'
import { AcpPermissionContext, HUMAN_PERMISSION_ACTION_ORIGIN } from '../acp/permission-context'
import { ConversationPermissionGrantStore } from '../acp/permission-broker'
import type { AcpRuntimeCoordinator } from '../acp/runtime-coordinator'
import { bindNotebookApprovals } from '../composition/notebook-approvals'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { request as httpRequest, type ClientRequest, type Server } from 'node:http'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { PrismaClient } from '@prisma/client'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'

import { ABOUT_YOU_MEMORY_CATEGORY_ID } from '../../shared/memory'
import {
  NotebookExecutionStopError,
  NotebookKernelExitError,
  markNotebookKernelExitCleanedUp
} from '../../shared/notebook-execution-error'
import {
  NotebookBackgroundRunError,
  type NotebookRunInputFile,
  type NotebookRunProvenanceContext
} from '../../shared/notebook'
import { PlanCommandError } from '../../shared/session-plan/contract'
import { AcpSessionAggregate } from '../acp/session-aggregate'
import { ArtifactTurnOwner } from '../acp/artifact-turn-owner'
import { ArtifactRepository } from '../artifacts/repository'
import { ArtifactRunRegistry } from '../artifacts/run-registry'
import { migrateApplicationDatabase } from '../database/migration-service'
import { fetchLocalRpc } from '../local-rpc-transport'
import { MemoryRepository } from '../memory/repository'
import { MemoryService } from '../memory/service'
import { createProjectDbClient } from '../projects/prisma-client'
import {
  acceptMissingDataRoot,
  initializeDataRootWriteAvailability
} from '../storage/migration-state'
import { createNotebookArtifactSourceScopeProvider } from './artifact-source-scope'
import { NotebookLocalRpcServer } from './local-rpc-server'
import { healthyNotebookMemoryPolicy } from './memory-policy.test-support'
import { NotebookExecutionIntent, notebookExecutionIntent } from './execution-intent'
import {
  NotebookControlCompletionCapturedError,
  NotebookRuntimeService,
  type NotebookExecutionRequest,
  type NotebookExecutionResult
} from './runtime-service'
import { NotebookRunRepository, getRuntimeRoot } from './repository'
import type { NotebookInputRunLease } from './input-registry'
import {
  DEFAULT_ENV_VERSION,
  DEFAULT_PY_ENV,
  envPrefix,
  pythonBin,
  rBin,
  writeReadyMarker
} from '@aipoch/environment'

let storageRoot: string | undefined

const helperDigest = (source: string): string => createHash('sha256').update(source).digest('hex')

const createStorageRoot = async (): Promise<string> => {
  storageRoot = await mkdtemp(join(tmpdir(), 'open-science-notebook-rpc-'))
  return storageRoot
}

const createDeferred = <Value = void>(): {
  promise: Promise<Value>
  resolve: (value: Value) => void
} => {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>((promiseResolve) => {
    resolve = promiseResolve
  })
  return { promise, resolve }
}

const registeredInput = {
  inputFileVersionId: 'upload-version-1',
  sourceKind: 'upload-version' as const,
  sourceFileId: 'upload-1',
  sourceVersionNumber: 1,
  sourceProjectId: 'default-project',
  sourceSessionId: 'source-session',
  filename: 'groups.csv',
  sizeBytes: 10,
  checksum: 'a'.repeat(64),
  storageKey: 'uploads/default-project/source-session/upload-version-1/content',
  association: 'turn-attached' as const
}

const artifactCapabilityBinding = {
  projectId: 'project-1',
  appSessionId: 'session-1',
  artifactStorageSessionId: 'artifact-session-1',
  artifactRunId: 'artifact-run-1',
  rootFrameId: 'frame-root',
  agentFrameId: 'frame-root',
  messageBranchId: 'branch-root',
  messageBranchAncestry: ['branch-parent', 'branch-root'],
  messageAncestry: ['message-parent', 'message-user-1'],
  runtimeSegmentId: 'runtime-1',
  promptMessageId: 'message-user-1',
  agentName: 'Claude Code',
  notebookSessionId: 'notebook-session-1'
} as const

afterEach(async () => {
  initializeDataRootWriteAvailability(false)
  if (storageRoot) {
    await rm(storageRoot, { recursive: true, force: true, maxRetries: 5 })
    storageRoot = undefined
  }
})

describe('notebook local RPC server', () => {
  it('activates the installed connection only for its current first-send owner', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'project'
    })
    const execute = vi.spyOn(service, 'executeControl').mockImplementation(async () => {
      throw new Error('admitted')
    })
    const server = new NotebookLocalRpcServer(service, { transport: 'tcp' })
    try {
      const connection = await server.issueSessionConnection('session', 'project', 'root')
      const prepare = connection.prepareInitialExecution!
      const intent = (): NotebookExecutionIntent => {
        const value = service.createExecutionIntent({ projectId: 'project', sessionId: 'session' })
        value.prepareUserExecution()
        return value
      }
      const dispatch = (): Promise<Response> =>
        fetchLocalRpc(
          connection,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${connection.token}`,
              'content-type': 'application/json'
            },
            body: JSON.stringify({
              method: 'executeControl',
              params: { sessionId: 'session', workspaceCwd: root, code: 'return 1' }
            })
          },
          'initial Notebook authority'
        )
      await dispatch()
      expect(execute).not.toHaveBeenCalled()
      expect(() =>
        prepare(new NotebookExecutionIntent({ projectId: 'other', sessionId: 'session' }))
      ).toThrow('does not belong')
      const cancelled = prepare(intent())
      expect((await dispatch()).status).toBe(409)
      cancelled.release()
      const current = prepare(intent())
      expect(() => cancelled.commit()).toThrow('superseded')
      current.commit()
      cancelled.release()
      expect((await dispatch()).status).toBe(500)
      expect(execute).toHaveBeenCalledTimes(1)
      await server.issueSessionConnection('session', 'project', 'root')
      expect(() => prepare(intent())).toThrow('superseded')
      expect((await dispatch()).status).toBe(401)
    } finally {
      await server.close()
      await service.dispose()
    }
  })

  it('retries failed delegated lane cleanup without restoring its revoked capability', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'project',
      repository: new NotebookRunRepository(root)
    })
    const shutdown = vi.spyOn(service, 'shutdown').mockRejectedValueOnce(new Error('not reaped'))
    const server = new NotebookLocalRpcServer(service, { transport: 'tcp' })
    try {
      const child = await server.issueDelegatedNotebookConnection({
        projectId: 'project',
        sessionId: 'session',
        rootFrameId: 'root',
        agentFrameId: 'child',
        attemptId: 'attempt',
        messageBranchId: 'branch',
        runtimeSegmentId: 'segment',
        promptMessageId: 'prompt',
        workspaceCwd: root,
        isAttemptWritable: () => true
      })
      await expect(child.revoke()).rejects.toThrow('not reaped')
      await expect(child.revoke()).resolves.toBeUndefined()
      expect(shutdown).toHaveBeenCalledTimes(2)
      expect(shutdown.mock.calls[1][0]).toMatchObject({
        sessionId: 'session',
        delegatedWorkAttemptId: 'attempt',
        provenanceContext: { agentFrameId: 'child' }
      })
      const response = await fetchLocalRpc(
        child,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${child.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ method: 'state', params: { sessionId: 'session' } })
        },
        'revoked delegated cleanup test'
      )
      expect(response.status).toBe(401)
    } finally {
      await server.close()
      await service.shutdownAll()
    }
  })

  it('does not recreate a missing data root before empty-folder acceptance', async () => {
    const parentRoot = await createStorageRoot()
    const missingDataRoot = join(parentRoot, 'missing-data-root')
    initializeDataRootWriteAvailability(true)
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: parentRoot,
      dataRoot: missingDataRoot,
      projectId: 'default-project',
      repository: new NotebookRunRepository(missingDataRoot)
    })
    const server = new NotebookLocalRpcServer(service, { transport: 'tcp' })
    const connection = await server.issueSessionConnection(
      'session-1',
      'default-project',
      'root-frame-session-1'
    )
    const response = fetchLocalRpc(
      connection,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'state',
          params: { sessionId: 'session-1', workspaceCwd: '/workspace' }
        })
      },
      'missing data root Notebook gate test'
    )

    try {
      let recreated = false
      for (let attempt = 0; attempt < 20 && !recreated; attempt += 1) {
        recreated = await stat(missingDataRoot).then(
          () => true,
          () => false
        )
        if (!recreated) await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(recreated).toBe(false)

      await acceptMissingDataRoot()
      await expect(response.then((result) => result.status)).resolves.toBe(200)
    } finally {
      await acceptMissingDataRoot()
      await response.catch(() => undefined)
      connection.release?.()
      await server.close()
      await service.dispose()
    }
  })

  it.each([
    ...(['execute', 'runCell', 'executeControl', 'executeShell', 'restart'] as const).flatMap(
      (method) =>
        (['ended', 'replaced', 'activated', 'active'] as const).map((turn) => ({ method, turn }))
    ),
    { method: 'execute', turn: 'managed-close' } as const
  ])('scopes a slow $method body to its $turn turn', async ({ method, turn }) => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const dispatch = vi.spyOn(service, method).mockImplementation(async () => {
      throw new Error('Execution from the ended turn reached the runtime.')
    })
    const server = new NotebookLocalRpcServer(service, { transport: 'tcp' })
    const connection = await server.issueSessionConnection(
      'session-1',
      'default-project',
      'root-frame-session-1',
      true,
      service.createExecutionIntent({ projectId: 'default-project', sessionId: 'session-1' })
    )
    const binding = {
      ownerExecutionId: 'turn-1',
      projectId: 'default-project',
      provenanceContext: {
        rootFrameId: 'root-frame-session-1',
        agentFrameId: 'root-frame-session-1',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'runtime-1',
        promptMessageId: 'prompt-1'
      }
    }
    server.setArtifactTurnBinding('session-1', binding)
    const managed = turn === 'managed-close' ? connection.bindManagedTurn!('prompt-1') : undefined
    // Observe Node's existing HTTP request event, as the partial-body shutdown tests do.
    const underlying = (server as unknown as { server?: Server }).server
    if (!underlying) throw new Error('Expected the local RPC server to be listening.')
    const accepted = once(underlying, 'request')
    const payload = JSON.stringify({
      method,
      params: {
        sessionId: 'session-1',
        workspaceCwd: root,
        ...(method === 'restart'
          ? {}
          : method === 'executeShell'
            ? { command: 'echo hi' }
            : method === 'runCell'
              ? { cellId: 'cell-1' }
              : { code: '1' })
      }
    })
    let request!: ClientRequest
    const outcome = new Promise<number | Error>((resolve) => {
      request = httpRequest(
        connection.endpoint,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload)
          }
        },
        (response) => {
          response.resume()
          resolve(response.statusCode ?? 500)
        }
      )
      request.once('error', resolve)
    })
    try {
      request.write(payload.slice(0, -1))
      await accepted
      managed?.close()
      if (turn === 'activated') {
        const activation = connection.prepareInitialExecution?.(
          service.createExecutionIntent({
            projectId: 'default-project',
            sessionId: 'session-1'
          })
        )
        expect(activation).toBeDefined()
        activation!.commit()
      }
      if (turn === 'ended') await server.clearArtifactTurnBinding('session-1', 'turn-1')
      if (turn === 'replaced') {
        server.setArtifactTurnBinding('session-1', { ...binding, ownerExecutionId: 'turn-2' })
      }
      request.end(payload.slice(-1))
      const status = await outcome
      if (turn === 'active') {
        expect(dispatch).toHaveBeenCalledTimes(1)
        expect(status).toBe(500)
      } else {
        expect(dispatch).not.toHaveBeenCalled()
        expect(status).toBe(409)
      }
    } finally {
      request.destroy()
      await outcome
      connection.release?.()
      await server.close()
      await service.dispose()
    }
  })

  it.each([
    'http-disconnect',
    'turn-ended',
    'background-turn-ended',
    'other-turn-ended',
    'delegated-turn-ended'
  ] as const)('scopes heartbeat cancellation after %s', async (end) => {
    const root = await createStorageRoot()
    const started = createDeferred<AbortSignal>()
    const tick = createDeferred()
    const finished = createDeferred()
    const heartbeat = join(root, 'cancellation-heartbeat.txt')
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request) => {
          if (!request.signal) throw new Error('Expected execution cancellation signal')
          await writeFile(heartbeat, '')
          started.resolve(request.signal)
          // Model the next heartbeat with a barrier, avoiding wall-clock races.
          await tick.promise
          if (!request.signal.aborted) {
            await writeFile(heartbeat, '1\n')
            await writeFile(join(root, 'finished.txt'), 'finished\n')
          }
          finished.resolve()
          return {
            status: request.signal.aborted ? 'cancelled' : 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: [],
            workingFiles: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    const execute = service.execute.bind(service)
    let executionSettled: Promise<unknown> | undefined
    vi.spyOn(service, 'execute').mockImplementation((...args) => {
      const result = execute(...args)
      executionSettled = result.catch(() => undefined)
      return result
    })
    const server = new NotebookLocalRpcServer(service, { transport: 'tcp' })
    const connection =
      end === 'delegated-turn-ended'
        ? await server.issueDelegatedNotebookConnection({
            projectId: 'default-project',
            sessionId: 'session-1',
            rootFrameId: 'root-frame-session-1',
            agentFrameId: 'child-frame',
            attemptId: 'child-attempt',
            messageBranchId: 'child-branch',
            runtimeSegmentId: 'child-runtime',
            promptMessageId: 'child-prompt',
            executionIntent: service.createExecutionIntent({
              projectId: 'default-project',
              sessionId: 'session-1'
            }),
            workspaceCwd: root,
            isAttemptWritable: () => true
          })
        : await server.issueSessionConnection(
            'session-1',
            'default-project',
            'root-frame-session-1',
            true,
            service.createExecutionIntent({ projectId: 'default-project', sessionId: 'session-1' })
          )
    server.setArtifactTurnBinding('session-1', {
      ownerExecutionId: 'turn-1',
      projectId: 'default-project',
      provenanceContext: {
        rootFrameId: 'root-frame-session-1',
        agentFrameId: 'root-frame-session-1',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'runtime-1',
        promptMessageId: 'prompt-1'
      }
    })
    const disconnect = new AbortController()
    let pending: Promise<unknown> | undefined
    try {
      pending = fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'execute',
            params: {
              sessionId: 'session-1',
              workspaceCwd: root,
              code: 'heartbeat()',
              background: end === 'background-turn-ended'
            }
          }),
          signal: disconnect.signal
        },
        'foreground heartbeat'
      ).then(
        async (response) => ({ status: response.status, body: await response.json() }),
        (error) => ({ error })
      )
      const signal = await started.promise
      if (end === 'http-disconnect') {
        disconnect.abort()
        await vi.waitFor(() => expect(signal.aborted).toBe(true))
      } else {
        const clearing = server.clearArtifactTurnBinding(
          'session-1',
          end === 'other-turn-ended' ? 'unrelated-turn' : 'turn-1'
        )
        if (end === 'delegated-turn-ended') {
          let cleared = false
          void clearing.then(() => {
            cleared = true
          })
          // Child execution belongs to its Attempt, so Main cleanup must finish before
          // the independently running child's next heartbeat is released.
          await vi.waitFor(() => expect(cleared).toBe(true))
          expect(signal.aborted).toBe(false)
        }
      }
      tick.resolve()
      await finished.promise
      const survives =
        end === 'background-turn-ended' ||
        end === 'other-turn-ended' ||
        end === 'delegated-turn-ended'
      expect(await readFile(heartbeat, 'utf8')).toBe(survives ? '1\n' : '')
      if (survives) expect((await stat(join(root, 'finished.txt'))).isFile()).toBe(true)
      else await expect(stat(join(root, 'finished.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      tick.resolve()
      await pending
      await executionSettled
      if (end === 'background-turn-ended') {
        // A background RPC settles at admission; wait for terminal persistence before removing
        // the test storage root. The executor heartbeat alone does not mean the run has settled.
        const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
        await Promise.all(state.runs.map((run) => service.waitForBackgroundRun(run.runId)))
      }
      connection.release?.()
      await server.close()
      await service.dispose()
    }
  })

  it.each([
    'resolved',
    'unresolved',
    'other-interpreter',
    'newer-epoch',
    'older-epoch',
    'other-turn'
  ] as const)('discharges only owner-verified kernel failures (%s)', async (scenario) => {
    const root = await createStorageRoot()
    const exit = (kind: 'repl' | 'python' = 'repl'): NotebookKernelExitError =>
      new NotebookKernelExitError('exited', {
        execution: 'may-have-run',
        retryAfter: 'cleanup-verified',
        kernel: {
          kind,
          ...(kind === 'python' ? { environment: 'python' } : {}),
          signal: 'SIGKILL',
          exitCode: null,
          cause: 'unknown',
          cleanup: 'unverified'
        }
      })
    const original = exit()
    const newer = exit(scenario === 'other-interpreter' ? 'python' : 'repl')
    let failure: NotebookExecutionStopError | undefined = new NotebookExecutionStopError(
      'stop failed',
      { cause: original }
    )
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async () => {
          if (failure) throw failure
          return {
            status: 'completed',
            stdout: '42',
            stderr: '',
            traceback: '',
            outputs: [],
            cwdAfter: root
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    const server = new NotebookLocalRpcServer(service, { transport: 'tcp' })
    const connection = await server.issueSessionConnection(
      'session-1',
      'default-project',
      'root-frame-session-1',
      true,
      service.createExecutionIntent({ projectId: 'default-project', sessionId: 'session-1' })
    )
    const bind = (id: string): void =>
      server.setArtifactTurnBinding('session-1', {
        ownerExecutionId: id,
        projectId: 'default-project',
        provenanceContext: {
          rootFrameId: 'root-frame-session-1',
          agentFrameId: 'root-frame-session-1',
          messageBranchId: 'branch',
          runtimeSegmentId: 'runtime',
          promptMessageId: id
        }
      })
    const call = async (method = 'executeControl'): Promise<{ status: number; body: unknown }> => {
      const response = await fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method,
            params: {
              sessionId: 'session-1',
              workspaceCwd: root,
              ...(method === 'restart' ? { kernel: 'repl' } : { code: '42' })
            }
          })
        },
        'kernel recovery identity'
      )
      return { status: response.status, body: await response.json() }
    }
    try {
      bind('turn-1')
      expect((await call()).body).toMatchObject({
        error: {
          recovery: {
            execution: 'may-have-run',
            retryAfter: 'runtime-ready',
            kernel: { kind: 'repl', signal: 'SIGKILL' }
          }
        }
      })
      if (['other-interpreter', 'newer-epoch', 'older-epoch', 'other-turn'].includes(scenario)) {
        if (scenario === 'other-turn') bind('turn-2')
        failure = new NotebookExecutionStopError('new failure', { cause: newer })
        expect((await call()).status).toBe(500)
      }
      if (scenario === 'older-epoch') markNotebookKernelExitCleanedUp(newer)
      else if (scenario !== 'unresolved') markNotebookKernelExitCleanedUp(original)
      // A successful RPC (even restart) is not proof about an independently owned fault.
      if (scenario === 'unresolved') expect((await call('restart')).status).toBe(200)
      failure = undefined
      expect((await call()).status).toBe(200)
      const clearing = server.clearArtifactTurnBinding('session-1', 'turn-1')
      if (scenario === 'resolved' || scenario === 'other-turn')
        await expect(clearing).resolves.toBeUndefined()
      else await expect(clearing).rejects.toBeInstanceOf(NotebookExecutionStopError)
      if (scenario === 'other-turn')
        await expect(server.clearArtifactTurnBinding('session-1', 'turn-2')).rejects.toMatchObject({
          cause: newer
        })
    } finally {
      await server.close()
      await service.dispose()
    }
  })

  it.each(
    (['execute', 'executeControl', 'executeShell'] as const).flatMap((method) =>
      (
        [
          'before-clear',
          'during-clear',
          'before-replace',
          'during-replace',
          'during-close'
        ] as const
      ).map((timing) => ({ method, timing }))
    )
  )('retains a $method stop failure $timing for turn cleanup', async ({ method, timing }) => {
    const root = await createStorageRoot()
    const started = createDeferred()
    const failStop = createDeferred()
    // Exercise the Shell result callback while retaining the existing thrown-error cases.
    const returnsShellResult = method === 'executeShell' && timing === 'during-clear'
    const stopError = new NotebookExecutionStopError(
      undefined,
      method === 'executeShell'
        ? { stop: { stage: 'network', processId: 'original-shell-process' } }
        : undefined
    )
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      ...(method === 'executeShell'
        ? {
            shellProcess: {
              prepareEnvironment: async () => ({}),
              execute: async ({ signal }) => {
                started.resolve()
                await failStop.promise
                if (!returnsShellResult) throw stopError
                expect(signal?.aborted).toBe(true)
                return {
                  stdout: 'partial output',
                  stderr: '',
                  exitCode: null,
                  cancelled: true,
                  shellCommandState: 'receipt-missing',
                  ownedTreeReaped: false,
                  stopFailure: { stage: 'network' },
                  temporaryCleanupId: 'original-shell-cleanup'
                }
              }
            }
          }
        : {}),
      executorFactory: () => ({
        execute: async () => {
          started.resolve()
          await failStop.promise
          // The Kernel boundary separately verifies failed OS teardown. This fixture checks
          // preservation of that typed failure through the real runtime and RPC drain.
          throw stopError
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    const server = new NotebookLocalRpcServer(service, { transport: 'tcp' })
    const connection = await server.issueSessionConnection(
      'session-1',
      'default-project',
      'root-frame-session-1',
      true,
      service.createExecutionIntent({ projectId: 'default-project', sessionId: 'session-1' })
    )
    server.setArtifactTurnBinding('session-1', {
      ownerExecutionId: 'turn-1',
      projectId: 'default-project',
      provenanceContext: {
        rootFrameId: 'root-frame-session-1',
        agentFrameId: 'root-frame-session-1',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'runtime-1',
        promptMessageId: 'prompt-1'
      }
    })
    const pending = fetchLocalRpc(
      connection,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method,
          params: {
            sessionId: 'session-1',
            workspaceCwd: root,
            ...(method === 'executeShell' ? { command: 'echo work' } : { code: 'work()' })
          }
        })
      },
      'failed execution stop propagation'
    ).then(async (response) => ({ status: response.status, body: await response.json() }))
    // Closing can reject the transport before turn cleanup observes the retained stop failure.
    // Handle that rejection immediately; assert its outcome below and always finish teardown.
    void pending.catch(() => undefined)
    let closing: Promise<void> | undefined
    try {
      await Promise.race([
        started.promise,
        pending.then(({ status, body }) => {
          throw new Error(`Execution did not start (${status}): ${JSON.stringify(body)}`)
        })
      ])
      expect(server.isShellDraining('session-1', 'turn-1')).toBe(method === 'executeShell')
      expect(server.isShellDraining('session-1', 'another-turn')).toBe(false)
      if (timing === 'before-clear' || timing === 'before-replace') {
        failStop.resolve()
        await expect(pending).resolves.toEqual({
          status: 500,
          body: { error: stopError.message }
        })
      }
      if (timing === 'before-replace' || timing === 'during-replace') {
        server.setArtifactTurnBinding('session-1', {
          ownerExecutionId: 'turn-2',
          projectId: 'default-project',
          provenanceContext: {
            rootFrameId: 'root-frame-session-1',
            agentFrameId: 'root-frame-session-1',
            messageBranchId: 'branch-2',
            runtimeSegmentId: 'runtime-2',
            promptMessageId: 'prompt-2'
          }
        })
      }
      if (timing === 'during-close') {
        closing = server.close()
        // Exercise the bounded shutdown path deterministically: the pending execution outlives
        // the HTTP grace window, but its typed stop failure must still reach turn cleanup.
        await closing
      }
      const clearing = server.clearArtifactTurnBinding('session-1', 'turn-1')
      const rejected = returnsShellResult
        ? expect(clearing).rejects.toMatchObject({
            name: 'NotebookExecutionStopError',
            stop: { stage: 'network', temporaryCleanupId: 'original-shell-cleanup' }
          })
        : expect(clearing).rejects.toBe(stopError)
      failStop.resolve()
      await rejected
      if (timing === 'during-close') {
        await expect(pending).rejects.toMatchObject({ cause: expect.any(Error) })
      } else if (returnsShellResult) {
        await expect(pending).resolves.toMatchObject({
          status: 200,
          body: {
            result: {
              status: 'cancelled',
              stdout: 'partial output',
              exitCode: null,
              shellCommandState: 'receipt-missing',
              shellCleanupFailure: 'network'
            }
          }
        })
      } else {
        await expect(pending).resolves.toEqual({
          status: 500,
          body: { error: stopError.message }
        })
      }
    } finally {
      failStop.resolve()
      await pending.catch(() => undefined)
      connection.release?.()
      await closing
      await server.close()
      await service.dispose()
    }
  })

  it.each(['turn-ended', 'connection-released', 'session-released', 'server-closed'])(
    'releases unfinished producer code when %s',
    async (end) => {
      const root = await createStorageRoot()
      const execute = vi.fn()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        executorFactory: () => ({ execute, shutdown: async () => ({ reaped: true }) })
      })
      const server = new NotebookLocalRpcServer(service, { transport: 'tcp' })
      const request = { projectId: 'default-project', sessionId: 'session-1', workspaceCwd: root }
      const connection = await server.issueSessionConnection(
        'session-1',
        'default-project',
        'root-frame-session-1',
        true,
        service.createExecutionIntent({ projectId: 'default-project', sessionId: 'session-1' })
      )
      server.setArtifactTurnBinding('session-1', {
        ownerExecutionId: 'turn-1',
        projectId: 'default-project',
        provenanceContext: {
          rootFrameId: 'root-frame-session-1',
          agentFrameId: 'root-frame-session-1',
          messageBranchId: 'branch-1',
          runtimeSegmentId: 'runtime-1',
          promptMessageId: 'prompt-1'
        }
      })
      try {
        const response = await fetchLocalRpc(
          connection,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${connection.token}`,
              'content-type': 'application/json'
            },
            body: JSON.stringify({
              method: 'beginCodeCell',
              params: { ...request, cellId: 'unfinished' }
            })
          },
          'unfinished code test'
        )
        expect(response.status).toBe(200)
        const { result } = (await response.json()) as {
          result: { cellId: string; writeId: string }
        }
        await service.appendCodeCell({ ...request, ...result, delta: 'print("partial")' })
        // A successful HTTP response ends normally; the stream must survive between requests.
        expect((await service.state(request)).activeWrite?.writeId).toBe(result.writeId)
        server.clearArtifactTurnBinding('session-1', 'stale-turn')
        expect((await service.state(request)).activeWrite?.writeId).toBe(result.writeId)
        if (end === 'turn-ended') server.clearArtifactTurnBinding('session-1', 'turn-1')
        if (end === 'connection-released') connection.release?.()
        if (end === 'session-released') server.releaseSessionCapabilities('session-1')
        if (end === 'server-closed') await server.close()

        await service.beginCodeCell(request)
        await expect(
          service.appendCodeCell({ ...request, ...result, delta: 'late' })
        ).rejects.toThrow(/write lock/)
        await expect(service.finishCodeCell({ ...request, ...result })).rejects.toThrow(
          /write lock/
        )
        expect(
          (await service.state(request)).cells.find((cell) => cell.id === result.cellId)?.code
        ).toBe('')
        expect(execute).not.toHaveBeenCalled()
      } finally {
        await server.close()
        await service.shutdownSession(request.sessionId)
      }
    }
  )

  it('canonicalizes caller-controlled notebook run sources to Agent authority', async () => {
    const beginCodeCell = vi.fn(async (request: unknown) => request)
    const runCell = vi.fn(async (request: unknown) => request)
    const execute = vi.fn(async (request: unknown) => request)
    const server = new NotebookLocalRpcServer({ beginCodeCell, runCell, execute } as never, {
      transport: 'tcp'
    })
    const connection = await server.issueSessionConnection(
      'session-1',
      'project-1',
      'root-frame-session-1',
      true,
      new NotebookExecutionIntent({ projectId: 'project-1', sessionId: 'session-1' })
    )

    try {
      for (const [method, methodParams] of [
        ['beginCodeCell', {}],
        ['runCell', { cellId: 'cell-1' }],
        ['execute', { code: 'print(1)' }]
      ] as const) {
        const response = await fetchLocalRpc(
          connection,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${connection.token}`,
              'content-type': 'application/json'
            },
            body: JSON.stringify({
              method,
              params: {
                sessionId: 'session-1',
                workspaceCwd: '/workspace',
                source: 'user',
                historicalInputCandidates: [{ inputFileVersionId: 'forged' }],
                ...methodParams
              }
            })
          },
          'Notebook source authority test'
        )
        expect(response.status).toBe(200)
        await expect(response.json()).resolves.toMatchObject({ result: { source: 'agent' } })
      }
      for (const handler of [beginCodeCell, runCell, execute]) {
        expect(handler.mock.calls[0]?.[0]).not.toHaveProperty('historicalInputCandidates')
      }
      expect(beginCodeCell).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'agent' }),
        expect.any(AbortSignal)
      )
      expect(runCell).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'agent' }),
        expect.any(AbortSignal)
      )
      expect(execute).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'agent' }),
        expect.any(AbortSignal)
      )
    } finally {
      connection.release?.()
      await server.close()
    }
  })

  it('routes memory search through a main-only capability after trusted session binding', async () => {
    const memoryResult = {
      id: 'entry-1',
      categoryId: 'category-1',
      categoryName: 'Research',
      scope: 'project' as const,
      content: 'trusted result',
      revision: 1,
      provenance: { origin: 'agent' as const, agentId: 'specialist-1' },
      updatedAt: 1
    }
    const memorySearch = vi.fn(async () => [memoryResult])
    const server = new NotebookLocalRpcServer({} as never, {
      transport: 'tcp',
      memoryService: {
        listCategoriesForAgent: vi.fn(async () => []),
        searchForAgent: memorySearch,
        rememberForAgent: vi.fn(async () => ({
          status: 'created' as const,
          memory: { ...memoryResult, content: 'saved' }
        }))
      }
    })
    const control = await server.issueControlConnection(
      'trusted-session',
      'project-1',
      'root-frame-trusted-session'
    )
    server.registerSessionSpecialist('trusted-session', 'specialist-1')

    try {
      const response = await fetch(control.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${control.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'memorySearch',
          params: {
            query: 'microscopy',
            limit: 4,
            projectId: 'forged-project',
            sessionId: 'forged'
          }
        })
      })

      expect(response.status).toBe(200)
      expect(memorySearch).toHaveBeenCalledWith(
        {
          query: 'microscopy',
          categoryIds: undefined,
          limit: 4
        },
        {
          projectId: 'project-1',
          sessionId: 'trusted-session',
          agentId: 'specialist-1'
        },
        expect.any(Function)
      )
    } finally {
      control.release()
      await server.close()
    }
  })

  it('rejects Memory RPC through a Session capability issued with Memory disabled', async () => {
    const memorySearch = vi.fn(async () => [])
    const server = new NotebookLocalRpcServer({} as never, {
      transport: 'tcp',
      memoryService: {
        listCategoriesForAgent: vi.fn(async () => []),
        searchForAgent: memorySearch,
        rememberForAgent: vi.fn()
      }
    })
    const connection = await server.issueSessionConnection(
      'session-off',
      'project-1',
      'root-frame-session-off',
      false
    )

    try {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ method: 'memorySearch', params: { query: 'private' } })
      })

      expect(response.status).toBe(403)
      expect(memorySearch).not.toHaveBeenCalled()
    } finally {
      connection.release?.()
      await server.close()
    }
  })

  it('uses the current Session gate when Memory is enabled after capability issue', async () => {
    let memoryEnabled = false
    const memorySearch = vi.fn(async () => [])
    const server = new NotebookLocalRpcServer({} as never, {
      transport: 'tcp',
      isMemoryEnabledForSession: async () => memoryEnabled,
      memoryService: {
        listCategoriesForAgent: vi.fn(async () => []),
        searchForAgent: memorySearch,
        rememberForAgent: vi.fn()
      }
    })
    const connection = await server.issueSessionConnection(
      'session-toggle',
      'project-1',
      'root-frame-session-toggle',
      false
    )
    const request = (): Promise<Response> =>
      fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ method: 'memorySearch', params: { query: 'remembered' } })
      })

    try {
      expect((await request()).status).toBe(403)
      memoryEnabled = true
      expect((await request()).status).toBe(200)
      expect(memorySearch).toHaveBeenCalledOnce()
    } finally {
      connection.release?.()
      await server.close()
    }
  })

  it('rejects Memory RPC when the current Main-owned Session gate is disabled', async () => {
    const memorySearch = vi.fn(async () => [])
    const server = new NotebookLocalRpcServer({} as never, {
      transport: 'tcp',
      isMemoryEnabledForSession: async () => false,
      memoryService: {
        listCategoriesForAgent: vi.fn(async () => []),
        searchForAgent: memorySearch,
        rememberForAgent: vi.fn()
      }
    })
    const control = await server.issueControlConnection(
      'session-off',
      'project-1',
      'root-frame-session-off'
    )

    try {
      const response = await fetch(control.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${control.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ method: 'memorySearch', params: { query: 'private' } })
      })

      expect(response.status).toBe(403)
      expect(memorySearch).not.toHaveBeenCalled()
    } finally {
      control.release()
      await server.close()
    }
  })

  it.each(['disable', 'revoke', 'disable-enable', 'disconnect', 'provider-replace'] as const)(
    'settles a queued Memory write after Session %s',
    async (action) => {
      const root = await createStorageRoot()
      const client = createProjectDbClient(root)
      const repository = new MemoryRepository(async () => client)
      const service = new MemoryService(repository, { publish: vi.fn() })
      const session = new AcpSessionAggregate('session-a')
      const attachProvider = (sessionId: string): void => {
        session.attach({
          session: { sessionId } as never,
          cwd: root,
          projectId: 'project-a',
          frameworkId: 'opencode',
          permissionProfile: {
            selectedProfile: 'ask',
            effectiveProfile: 'ask',
            currentModeId: 'default',
            availableModeIds: ['default'],
            fullAccessAvailable: false
          },
          memoryEnabled: true
        })
      }
      attachProvider('provider-a')
      const server = new NotebookLocalRpcServer({} as never, {
        transport: 'tcp',
        memoryService: service,
        isMemoryEnabledForSession: () => session.snapshot().memoryEnabled,
        sessionMemorySignal: () => session.memorySignal()
      })
      const controller = new AbortController()
      const releaseQueue = createDeferred()
      const snapshotStarted = createDeferred()
      let control: Awaited<ReturnType<NotebookLocalRpcServer['issueControlConnection']>> | undefined
      let pending: Promise<Response> | undefined
      try {
        await migrateApplicationDatabase(client)
        await client.project.create({ data: { id: 'project-a', name: 'Project A' } })
        await service.setEnabled({ enabled: true })
        control = await server.issueControlConnection(
          'session-a',
          'project-a',
          'root-frame-session-a'
        )
        const snapshot = repository.snapshot.bind(repository)
        vi.spyOn(repository, 'snapshot').mockImplementationOnce(async () => {
          snapshotStarted.resolve()
          await releaseQueue.promise
          return snapshot()
        })
        const blockedSnapshot = service.snapshot()
        await snapshotStarted.promise
        const queued = createDeferred()
        let checkAccess!: () => Promise<void>
        let queuedWrite!: ReturnType<MemoryService['rememberForAgent']>
        const remember = service.rememberForAgent.bind(service)
        vi.spyOn(service, 'rememberForAgent').mockImplementation((...args) => {
          const result = remember(...args)
          checkAccess = args[2]!
          queuedWrite = result
          void result.catch(() => undefined)
          queued.resolve()
          return result
        })
        const call = (signal?: AbortSignal): Promise<Response> =>
          fetch(control!.endpoint, {
            signal,
            method: 'POST',
            headers: {
              authorization: `Bearer ${control!.token}`,
              'content-type': 'application/json'
            },
            body: JSON.stringify({
              method: 'memoryRemember',
              params: {
                content: 'Durable fact queued before authorization changed.',
                analysis: {
                  scope: 'project',
                  durability: 'cross-session',
                  evidence: 'project-observed',
                  subject: 'Project fact',
                  reason: 'Future sessions need this durable project fact.'
                }
              }
            })
          })
        pending = call(controller.signal)
        await queued.promise
        if (action === 'disconnect') {
          controller.abort()
          await expect(pending).rejects.toThrow()
          // Observe the real HTTP disconnect before unblocking SQLite, without guessing timing.
          await vi.waitFor(async () => {
            await expect(checkAccess()).rejects.toThrow()
          })
          const rejected = expect(queuedWrite).rejects.toThrow()
          releaseQueue.resolve()
          await blockedSnapshot
          await rejected
          expect(await client.memoryEntry.count()).toBe(0)
          return
        }
        if (action === 'provider-replace') {
          // ACP cleanup intentionally preserves the Notebook RuntimeSession's control capability.
          session.detachProvider()
          server.releaseSessionCapabilities('session-a')
          attachProvider('provider-b')
          releaseQueue.resolve()
          await blockedSnapshot
          const response = await pending
          expect(response.status).toBe(200)
          expect(await response.json()).toMatchObject({ result: { status: 'created' } })
          const subsequent = await call()
          expect(subsequent.status).toBe(200)
          expect(await subsequent.json()).toMatchObject({ result: { status: 'existing' } })
          expect(await client.memoryEntry.count()).toBe(1)
          return
        }
        if (action === 'revoke') control.release()
        else session.setMemoryEnabled(false)
        const expectedStatus = action === 'revoke' ? 401 : 403
        const subsequent = await call()
        expect(subsequent.status).toBe(expectedStatus)
        await subsequent.json()
        expect(await client.memoryEntry.count()).toBe(0)
        if (action === 'disable-enable') session.setMemoryEnabled(true)
        releaseQueue.resolve()
        await blockedSnapshot
        const response = await pending
        await response.json()
        expect.soft(response.status).toBe(expectedStatus)
        expect(await client.memoryEntry.count()).toBe(0)
      } finally {
        releaseQueue.resolve()
        await pending?.catch(() => undefined)
        control?.release()
        await server.close()
        await client.$disconnect()
      }
    }
  )

  it('returns forbidden for globally disabled Memory with a live Session', async () => {
    const root = await createStorageRoot()
    const client = createProjectDbClient(root)
    await migrateApplicationDatabase(client)
    const service = new MemoryService(new MemoryRepository(async () => client), {
      publish: vi.fn()
    })
    const server = new NotebookLocalRpcServer({} as never, {
      transport: 'tcp',
      memoryService: service,
      isMemoryEnabledForSession: () => true
    })
    const control = await server.issueControlConnection(
      'session-a',
      'project-a',
      'root-frame-session-a'
    )
    try {
      const response = await fetch(control.endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${control.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'memorySearch', params: { query: 'pH' } })
      })
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ error: 'Memory is turned off.' })
    } finally {
      control.release()
      await server.close()
      await client.$disconnect()
    }
  })

  it('recalls an Agent memory after reopen from another session and Agent', async () => {
    const root = await createStorageRoot()
    let client: PrismaClient = createProjectDbClient(root)
    const createMemoryService = (): MemoryService =>
      new MemoryService(new MemoryRepository(async () => client), { publish: vi.fn() })

    try {
      await migrateApplicationDatabase(client)
      await client.project.createMany({
        data: [
          { id: 'project-a', name: 'Project A' },
          { id: 'project-b', name: 'Project B' }
        ]
      })
      const firstMemoryService = createMemoryService()
      await firstMemoryService.setEnabled({ enabled: true })
      const firstServer = new NotebookLocalRpcServer({} as never, {
        transport: 'tcp',
        memoryService: firstMemoryService
      })
      const firstControl = await firstServer.issueControlConnection(
        'session-a',
        'project-a',
        'root-frame-session-a'
      )
      firstServer.registerSessionSpecialist('session-a', 'agent-a')

      try {
        const response = await fetch(firstControl.endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${firstControl.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'memoryRemember',
            params: {
              categoryId: ABOUT_YOU_MEMORY_CATEGORY_ID,
              content: 'Always report migration checks before delivery.',
              analysis: {
                scope: 'project',
                durability: 'cross-session',
                evidence: 'user-stated',
                subject: 'Delivery checks',
                reason: 'Future sessions in this project need the same delivery check.',
                categoryReason: 'This is a stable user preference.'
              },
              projectId: 'forged-project',
              sessionId: 'forged-session',
              agentId: 'forged-agent'
            }
          })
        })

        expect(response.status).toBe(200)
      } finally {
        firstControl.release()
        await firstServer.close()
      }

      await client.$disconnect()
      client = createProjectDbClient(root)
      await migrateApplicationDatabase(client)
      const secondMemoryService = createMemoryService()

      await expect(
        secondMemoryService.recallForPrompt('Continue with an unrelated task.', {
          projectId: 'project-a'
        })
      ).resolves.toContain('Always report migration checks before delivery.')
      await expect(
        secondMemoryService.recallForPrompt('Continue with an unrelated task.', {
          projectId: 'project-b'
        })
      ).resolves.toBeUndefined()

      const secondServer = new NotebookLocalRpcServer({} as never, {
        transport: 'tcp',
        memoryService: secondMemoryService
      })
      const secondControl = await secondServer.issueControlConnection(
        'session-b',
        'project-a',
        'root-frame-session-b'
      )
      secondServer.registerSessionSpecialist('session-b', 'agent-b')

      try {
        const response = await fetch(secondControl.endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${secondControl.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'memorySearch',
            params: { query: 'migration checks', limit: 5 }
          })
        })
        const payload = (await response.json()) as {
          result: Array<{ content: string; provenance: { origin: string; agentId?: string } }>
        }

        expect(response.status).toBe(200)
        expect(payload.result).toEqual([
          expect.objectContaining({
            content: 'Always report migration checks before delivery.',
            provenance: { origin: 'agent', agentId: 'agent-a' }
          })
        ])
      } finally {
        secondControl.release()
        await secondServer.close()
      }
    } finally {
      await client.$disconnect()
    }
  })

  it('does not authorize memory tools for delegated control capabilities', async () => {
    const memoryResult = {
      id: 'entry-1',
      categoryId: 'category-1',
      categoryName: 'Research',
      scope: 'project' as const,
      content: 'saved',
      revision: 1,
      provenance: { origin: 'agent' as const },
      updatedAt: 1
    }
    const memorySearch = vi.fn(async () => [])
    const server = new NotebookLocalRpcServer({} as never, {
      transport: 'tcp',
      memoryService: {
        listCategoriesForAgent: vi.fn(async () => []),
        searchForAgent: memorySearch,
        rememberForAgent: vi.fn(async () => ({ status: 'created' as const, memory: memoryResult }))
      }
    })
    const control = await server.issueControlConnection(
      'delegate-session',
      'project-1',
      'delegate-frame',
      { role: 'delegate', attemptId: 'attempt-1' }
    )

    try {
      const response = await fetch(control.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${control.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ method: 'memorySearch', params: { query: 'private' } })
      })

      expect(response.status).toBe(403)
      expect(memorySearch).not.toHaveBeenCalled()
    } finally {
      control.release()
      await server.close()
    }
  })

  it('reports malformed authenticated JSON as a bad request', async () => {
    const server = new NotebookLocalRpcServer({} as never, {
      transport: 'tcp',
      token: 'secret-token'
    })
    const connection = await server.ensureStarted()

    try {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret-token',
          'content-type': 'application/json'
        },
        body: '{'
      })

      expect(response.status).toBe(400)
    } finally {
      await server.close()
    }
  })

  it('rejects an authenticated request body above the local RPC budget', async () => {
    const server = new NotebookLocalRpcServer({} as never, {
      transport: 'tcp',
      token: 'secret-token',
      requestBytes: 2
    })
    const connection = await server.ensureStarted()

    try {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret-token',
          'content-type': 'application/json'
        },
        body: '{} '
      })

      expect(response.status).toBe(413)
      expect(response.headers.get('connection')).toBe('close')
    } finally {
      await server.close()
    }
  })

  it('binds viewImage to the trusted active control invocation and execution workspace', async () => {
    const stage = vi.fn(async (_source, _options, trusted) => trusted)
    const isAvailable = vi.fn(async () => true)
    const discard = vi.fn()
    const discardSession = vi.fn()
    const shutdown = vi.fn()
    const server = new NotebookLocalRpcServer({} as never, {
      hostViewImage: {
        isAvailable,
        stage,
        complete: vi.fn(async () => []),
        discard,
        discardSession,
        shutdown
      }
    })
    const connection = await server.issueControlConnection(
      'session-1',
      'project-1',
      'root-frame-session-1',
      { role: 'main' },
      '/trusted/workspace'
    )
    let invocationNonce: string | undefined
    const call = (params: Record<string, unknown>): Promise<Response> =>
      fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json',
            ...(invocationNonce ? { 'x-open-science-control-invocation': invocationNonce } : {})
          },
          body: JSON.stringify({ method: 'viewImageCall', params })
        },
        'host.viewImage capability test'
      )
    const capabilities = (): Promise<Response> =>
      fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json',
            ...(invocationNonce ? { 'x-open-science-control-invocation': invocationNonce } : {})
          },
          body: JSON.stringify({ method: 'capabilitiesCall', params: {} })
        },
        'host.capabilities viewImage test'
      )
    const help = (): Promise<Response> =>
      fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json',
            ...(invocationNonce ? { 'x-open-science-control-invocation': invocationNonce } : {})
          },
          body: JSON.stringify({
            method: 'hostSdkHelp',
            params: { query: 'viewImage', view_image_available: true }
          })
        },
        'host.help viewImage availability test'
      )

    try {
      await expect(capabilities().then((response) => response.json())).resolves.toMatchObject({
        result: { viewImage: false }
      })
      await expect(help().then((response) => response.json())).resolves.toMatchObject({
        result: { availability: { status: 'unavailable' } }
      })
      await expect(call({ source: { path: 'plot.png' }, options: {} })).resolves.toMatchObject({
        status: 403
      })
      const release = connection.beginControlInvocation({
        turnId: 'turn-1',
        controlInvocationGeneration: 3,
        toolInvocationId: 'run-1'
      })
      invocationNonce = release.nonce
      await expect(capabilities().then((response) => response.json())).resolves.toMatchObject({
        result: { viewImage: true }
      })
      await expect(help().then((response) => response.json())).resolves.toMatchObject({
        result: { availability: { status: 'available' } }
      })
      const response = await call({ source: { path: 'plot.png' }, options: {} })
      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual({
        result: {
          projectId: 'project-1',
          sessionId: 'session-1',
          executionCwd: '/trusted/workspace',
          controlInvocationId: 'run-1',
          agentFrameId: 'root-frame-session-1',
          role: 'main',
          signal: {}
        }
      })
      expect(stage).toHaveBeenCalledWith(
        { path: 'plot.png' },
        {},
        expect.objectContaining({
          projectId: 'project-1',
          sessionId: 'session-1',
          executionCwd: '/trusted/workspace',
          controlInvocationId: 'run-1'
        }),
        undefined,
        expect.any(Function)
      )
      await expect(
        call({ source: { path: 'plot.png' }, options: {}, projectId: 'forged' })
      ).resolves.toMatchObject({ status: 400 })
      release()
      connection.release()
      expect(discard).toHaveBeenCalledWith('run-1')
    } finally {
      connection.release()
      await server.close()
    }
    expect(discardSession).not.toHaveBeenCalled()
    expect(shutdown).toHaveBeenCalledOnce()
  })

  it('releases only the unfinished viewImage invocations owned by one control connection', async () => {
    const discard = vi.fn()
    const server = new NotebookLocalRpcServer({} as never, {
      hostViewImage: {
        isAvailable: vi.fn(async () => true),
        stage: vi.fn(),
        complete: vi.fn(async () => []),
        discard,
        discardSession: vi.fn(),
        shutdown: vi.fn()
      }
    })
    const left = await server.issueControlConnection(
      'session-1',
      'project-1',
      'frame-left',
      { role: 'main' },
      '/workspace-left'
    )
    const right = await server.issueControlConnection(
      'session-1',
      'project-1',
      'frame-right',
      { role: 'main' },
      '/workspace-right'
    )
    const endLeft = left.beginControlInvocation({
      turnId: 'turn-left',
      controlInvocationGeneration: 1,
      toolInvocationId: 'run-left'
    })
    const endRight = right.beginControlInvocation({
      turnId: 'turn-right',
      controlInvocationGeneration: 1,
      toolInvocationId: 'run-right'
    })

    try {
      endLeft()
      endRight()
      left.release()
      expect(discard).toHaveBeenCalledTimes(1)
      expect(discard).toHaveBeenLastCalledWith('run-left')

      right.release()
      expect(discard).toHaveBeenCalledTimes(2)
      expect(discard).toHaveBeenLastCalledWith('run-right')
    } finally {
      left.release()
      right.release()
      await server.close()
    }
  })

  it('rejects an invalid token before reading the request body', async () => {
    const server = new NotebookLocalRpcServer({} as never, {
      transport: 'tcp',
      token: 'secret-token'
    })
    const connection = await server.ensureStarted()
    const underlying = (server as unknown as { server?: Server }).server
    if (!underlying) throw new Error('Expected the local RPC server to be listening.')
    const accepted = once(underlying, 'request')
    let responseStatus: number | undefined
    let responseConnection: string | undefined
    const request = httpRequest(
      connection.endpoint,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer invalid-token',
          'content-type': 'application/json',
          'content-length': 1024
        }
      },
      (response) => {
        responseStatus = response.statusCode
        responseConnection = response.headers.connection
        response.resume()
      }
    )
    request.once('error', () => undefined)

    try {
      request.write('{')
      await accepted
      await vi.waitFor(() => expect(responseStatus).toBe(401), { timeout: 500 })
      expect(responseConnection).toBe('close')
    } finally {
      request.destroy()
      await server.close()
    }
  })

  it('rejects malformed notebook method params before calling the runtime capability', async () => {
    const execute = vi.fn(async () => ({ status: 'completed' }))
    const server = new NotebookLocalRpcServer({ execute } as never, { transport: 'tcp' })
    const connection = await server.issueSessionConnection(
      'session-1',
      'project-1',
      'root-frame-session-1',
      true,
      new NotebookExecutionIntent({ projectId: 'project-1', sessionId: 'session-1' })
    )

    try {
      const response = await fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'execute',
            params: {
              sessionId: 'session-1',
              workspaceCwd: '/workspace',
              code: 'print(1)',
              language: 'julia'
            }
          })
        },
        'Notebook RPC request validation test'
      )

      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual({
        error: expect.stringContaining('Invalid notebook RPC params for execute')
      })
      expect(execute).not.toHaveBeenCalled()
    } finally {
      connection.release?.()
      await server.close()
    }
  })

  it.each(['main', 'delegate'])('claims a %s proof once', async (role) => {
    const execute = vi.fn(async () => ({ status: 'completed' }))
    const server = new NotebookLocalRpcServer({ execute } as never)
    const scope = { projectId: 'project', sessionId: 'session' }
    server.setArtifactTurnBinding(scope.sessionId, {
      ownerExecutionId: 'owner',
      projectId: scope.projectId,
      provenanceContext: {
        rootFrameId: 'root',
        agentFrameId: 'root',
        messageBranchId: 'branch',
        runtimeSegmentId: 'segment',
        promptMessageId: 'prompt'
      }
    })
    try {
      const intent = new NotebookExecutionIntent(scope)
      const connection =
        role === 'delegate'
          ? await server.issueDelegatedNotebookConnection({
              ...scope,
              rootFrameId: 'root',
              agentFrameId: 'child',
              attemptId: 'attempt',
              messageBranchId: 'branch',
              runtimeSegmentId: 'segment',
              promptMessageId: 'parent',
              workspaceCwd: '/workspace',
              executionIntent: intent,
              isAttemptWritable: () => true
            })
          : await server.issueSessionConnection(
              scope.sessionId,
              scope.projectId,
              'root',
              true,
              intent
            )
      const turn = connection.bindManagedTurn!('prompt')
      const approved = {
        method: 'execute' as const,
        toolCallId: 'call',
        executionInvocationId: 'submission',
        executionInput: { code: 'print(1)' }
      }
      const grant = turn.grant(approved)!
      expect(grant.proof).not.toEqual(approved.executionInvocationId)
      const post = (
        proof?: string,
        code = 'print(1)',
        extra: Record<string, unknown> = {}
      ): Promise<Response> =>
        fetchLocalRpc(
          connection,
          {
            method: 'POST',
            headers: {
              authorization: 'Bearer ' + connection.token,
              'content-type': 'application/json',
              ...(proof ? { 'x-open-science-execution-proof': proof } : {})
            },
            body: JSON.stringify({
              method: 'execute',
              params: { code, workspaceCwd: '/workspace', ...extra }
            })
          },
          'Managed execution contract'
        )
      expect((await post()).status).toBe(403)
      expect((await post(approved.executionInvocationId)).status).toBe(403)
      expect((await post(grant.proof, 'print(2)')).status).toBe(403)
      for (const extra of [
        { timeoutMs: 1234 },
        { environment: 'other' },
        { arguments: approved.executionInput, code: 'print(2)' }
      ]) {
        expect(
          turn.grant({ ...approved, executionInput: { ...approved.executionInput, ...extra } })
        ).toBeUndefined()
        expect((await post(grant.proof, undefined, extra)).status).toBe(403)
      }
      expect(execute).not.toHaveBeenCalled()
      expect((await post(grant.proof)).status).toBe(200)
      expect((await post(grant.proof)).status).toBe(403)
      expect(execute).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ executionInvocationId: 'submission' }),
        expect.any(AbortSignal)
      )
      const successor = connection.bindManagedTurn!('prompt')
      const pending = successor.grant(approved)!
      turn.close()
      expect(turn.grant(approved)).toBeUndefined()
      expect((await post()).status).toBe(403)
      successor.close()
      const legacy = server.authorizeExecution({
        sessionId: scope.sessionId,
        promptMessageId: 'prompt',
        method: 'execute',
        toolCallId: 'ordinary-call',
        rawInput: approved.executionInput
      })
      expect(legacy).toEqual(expect.any(String))
      expect((await post(pending.proof)).status).toBe(403)
      expect((await post()).status).toBe(200)
      expect(execute).toHaveBeenCalledTimes(2)
      expect(execute).toHaveBeenLastCalledWith(
        role === 'delegate'
          ? expect.not.objectContaining({ executionInvocationId: expect.any(String) })
          : expect.objectContaining({ executionInvocationId: legacy }),
        expect.any(AbortSignal)
      )
    } finally {
      await server.close()
    }
  })

  it('injects only a fresh unambiguous app-owned execution authorization', async () => {
    // Each trusted user turn owns one intent; repeated RPC dispatches keep that reference.
    const executionIntents = new Map<string, NotebookExecutionIntent>(
      [
        'fresh',
        'missing',
        'stale',
        'duplicate',
        'mismatch',
        'helper-mismatch',
        'helper-normalized',
        'repl-default',
        'repl-background-mismatch',
        'repl-background',
        'shell-default',
        'shell-background-mismatch',
        'shell-background'
      ].map((sessionId) => [
        sessionId,
        new NotebookExecutionIntent({ projectId: 'project-1', sessionId })
      ])
    )
    const server = new NotebookLocalRpcServer({
      execute: vi.fn(async (request: unknown) => request),
      executeControl: vi.fn(async (request: unknown) => request),
      executeControlBackground: vi.fn(async (request: unknown) => request),
      executeShell: vi.fn(async (request: unknown) => request),
      executeShellBackground: vi.fn(async (request: unknown) => request)
    } as never)
    const connections: Array<Awaited<ReturnType<typeof server.issueSessionConnection>>> = []
    const dispatch = async (
      sessionId: string,
      code = 'print(1)',
      kernelSkillIds?: string[]
    ): Promise<Record<string, unknown>> => {
      const connection = await server.issueSessionConnection(
        sessionId,
        'project-1',
        `root-frame-${sessionId}`,
        true,
        executionIntents.get(sessionId)
      )
      connections.push(connection)
      const response = await fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'execute',
            params: {
              sessionId: 'forged',
              workspaceCwd: '/workspace',
              code,
              ...(kernelSkillIds ? { kernelSkillIds } : {}),
              executionInvocationId: 'caller-controlled',
              registeredHelperSkillIds: ['forged-skill']
            }
          })
        },
        'Notebook execution authorization test'
      )
      expect(response.status).toBe(200)
      const payload = (await response.json()) as { result: Record<string, unknown> }
      return payload.result
    }

    const setTurn = (sessionId: string, promptMessageId = 'prompt-1'): void =>
      server.setArtifactTurnBinding(sessionId, {
        ownerExecutionId: `execution-${sessionId}`,
        projectId: 'project-1',
        provenanceContext: {
          rootFrameId: `root-frame-${sessionId}`,
          agentFrameId: `root-frame-${sessionId}`,
          messageBranchId: 'branch-1',
          runtimeSegmentId: 'runtime-1',
          promptMessageId
        }
      })

    try {
      setTurn('fresh')
      const freshId = server.authorizeExecution({
        sessionId: 'fresh',
        toolCallId: 'tool-fresh',
        promptMessageId: 'prompt-1',
        method: 'execute',
        rawInput: { code: 'print(1)' }
      })
      expect(freshId).toEqual(expect.any(String))
      const fresh = await dispatch('fresh')
      expect(fresh).toMatchObject({ executionInvocationId: freshId })
      expect(fresh).not.toHaveProperty('registeredHelperSkillIds')
      await expect(dispatch('fresh')).resolves.toMatchObject({ executionInvocationId: freshId })

      setTurn('missing')
      expect(await dispatch('missing')).not.toHaveProperty('executionInvocationId')

      setTurn('stale', 'current-prompt')
      expect(
        server.authorizeExecution({
          sessionId: 'stale',
          toolCallId: 'tool-stale',
          promptMessageId: 'old-prompt',
          method: 'execute',
          rawInput: { code: 'print(1)' }
        })
      ).toBeUndefined()
      expect(await dispatch('stale')).not.toHaveProperty('executionInvocationId')

      setTurn('duplicate')
      const firstId = server.authorizeExecution({
        sessionId: 'duplicate',
        toolCallId: 'tool-1',
        promptMessageId: 'prompt-1',
        method: 'execute',
        rawInput: { code: 'print(1)' }
      })
      expect(
        server.authorizeExecution({
          sessionId: 'duplicate',
          toolCallId: 'tool-1',
          promptMessageId: 'prompt-1',
          method: 'execute',
          rawInput: { code: 'print(1)' }
        })
      ).toBe(firstId)
      expect(
        server.authorizeExecution({
          sessionId: 'duplicate',
          toolCallId: 'tool-2',
          promptMessageId: 'prompt-1',
          method: 'execute',
          rawInput: { code: 'print(2)' }
        })
      ).toBeUndefined()
      expect(await dispatch('duplicate')).not.toHaveProperty('executionInvocationId')

      setTurn('mismatch')
      server.authorizeExecution({
        sessionId: 'mismatch',
        toolCallId: 'tool-mismatch',
        promptMessageId: 'prompt-1',
        method: 'execute',
        rawInput: { code: 'print(1)' }
      })
      expect(await dispatch('mismatch', 'print(2)')).not.toHaveProperty('executionInvocationId')
      expect(await dispatch('mismatch')).not.toHaveProperty('executionInvocationId')

      setTurn('helper-mismatch')
      server.authorizeExecution({
        sessionId: 'helper-mismatch',
        toolCallId: 'tool-helper-mismatch',
        promptMessageId: 'prompt-1',
        method: 'execute',
        rawInput: { code: 'print(1)', kernelSkillIds: ['helper-a'] }
      })
      expect(await dispatch('helper-mismatch', 'print(1)', ['helper-b'])).not.toHaveProperty(
        'executionInvocationId'
      )

      setTurn('helper-normalized')
      const normalizedHelperId = server.authorizeExecution({
        sessionId: 'helper-normalized',
        toolCallId: 'tool-helper-normalized',
        promptMessageId: 'prompt-1',
        method: 'execute',
        rawInput: { code: 'print(1)', kernelSkillIds: ['helper-a', 'helper-a'] }
      })
      expect(await dispatch('helper-normalized', 'print(1)', ['helper-a'])).toMatchObject({
        executionInvocationId: normalizedHelperId
      })

      setTurn('repl-default')
      const replId = server.authorizeExecution({
        sessionId: 'repl-default',
        toolCallId: 'tool-repl-default',
        promptMessageId: 'prompt-1',
        method: 'executeControl',
        rawInput: { code: 'return 1' }
      })
      const replConnection = await server.issueSessionConnection(
        'repl-default',
        'project-1',
        'root-frame-repl-default',
        true,
        executionIntents.get('repl-default')
      )
      connections.push(replConnection)
      const replResponse = await fetchLocalRpc(
        replConnection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${replConnection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'executeControl',
            params: {
              sessionId: 'repl-default',
              workspaceCwd: '/workspace',
              code: 'return 1',
              timeoutMs: 1_815_000
            }
          })
        },
        'Notebook execution RPC'
      )
      expect(replResponse.status).toBe(200)
      expect(await replResponse.json()).toMatchObject({
        result: { executionInvocationId: replId }
      })
      const replRetry = await fetchLocalRpc(
        replConnection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${replConnection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'executeControl',
            params: {
              sessionId: 'repl-default',
              workspaceCwd: '/workspace',
              code: 'return 1',
              timeoutMs: 1_815_000
            }
          })
        },
        'Notebook execution RPC retry'
      )
      expect(await replRetry.json()).toMatchObject({
        result: { executionInvocationId: replId }
      })

      setTurn('repl-background-mismatch')
      server.authorizeExecution({
        sessionId: 'repl-background-mismatch',
        toolCallId: 'tool-repl-background-mismatch',
        promptMessageId: 'prompt-1',
        method: 'executeControl',
        rawInput: { code: 'return 1', background: true }
      })
      const mismatchConnection = await server.issueSessionConnection(
        'repl-background-mismatch',
        'project-1',
        'root-frame-repl-background-mismatch',
        true,
        executionIntents.get('repl-background-mismatch')
      )
      connections.push(mismatchConnection)
      const backgroundMismatch = await fetchLocalRpc(
        mismatchConnection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${mismatchConnection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'executeControl',
            params: {
              sessionId: 'repl-background-mismatch',
              workspaceCwd: '/workspace',
              code: 'return 1',
              timeoutMs: 1_815_000
            }
          })
        },
        'Notebook background mode authorization mismatch'
      )
      expect(await backgroundMismatch.json()).not.toMatchObject({
        result: { executionInvocationId: expect.any(String) }
      })

      setTurn('repl-background')
      const backgroundId = server.authorizeExecution({
        sessionId: 'repl-background',
        toolCallId: 'tool-repl-background',
        promptMessageId: 'prompt-1',
        method: 'executeControl',
        rawInput: { code: 'return 1', background: true }
      })
      const backgroundConnection = await server.issueSessionConnection(
        'repl-background',
        'project-1',
        'root-frame-repl-background',
        true,
        executionIntents.get('repl-background')
      )
      connections.push(backgroundConnection)
      const backgroundResponse = await fetchLocalRpc(
        backgroundConnection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${backgroundConnection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'executeControl',
            params: {
              sessionId: 'repl-background',
              workspaceCwd: '/workspace',
              code: 'return 1',
              background: true,
              timeoutMs: 1_815_000
            }
          })
        },
        'Notebook background mode authorization'
      )
      expect(await backgroundResponse.json()).toMatchObject({
        result: { executionInvocationId: backgroundId, background: true }
      })

      setTurn('shell-default')
      const shellId = server.authorizeExecution({
        sessionId: 'shell-default',
        toolCallId: 'tool-shell-default',
        promptMessageId: 'prompt-1',
        method: 'executeShell',
        rawInput: { command: 'echo hi' }
      })
      const shellConnection = await server.issueSessionConnection(
        'shell-default',
        'project-1',
        'root-frame-shell-default',
        true,
        executionIntents.get('shell-default')
      )
      connections.push(shellConnection)
      const shellResponse = await fetchLocalRpc(
        shellConnection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${shellConnection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'executeShell',
            params: {
              sessionId: 'shell-default',
              workspaceCwd: '/workspace',
              command: 'echo hi',
              timeoutMs: 300_000
            }
          })
        },
        'Notebook execution RPC'
      )
      expect(shellResponse.status).toBe(200)
      expect(await shellResponse.json()).toMatchObject({
        result: { executionInvocationId: shellId }
      })
      const shellRetry = await fetchLocalRpc(
        shellConnection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${shellConnection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'executeShell',
            params: {
              sessionId: 'shell-default',
              workspaceCwd: '/workspace',
              command: 'echo hi',
              timeoutMs: 300_000
            }
          })
        },
        'Notebook Shell execution RPC retry'
      )
      expect(await shellRetry.json()).toMatchObject({
        result: { executionInvocationId: shellId }
      })

      setTurn('shell-background-mismatch')
      server.authorizeExecution({
        sessionId: 'shell-background-mismatch',
        toolCallId: 'tool-shell-background-mismatch',
        promptMessageId: 'prompt-1',
        method: 'executeShell',
        rawInput: { command: 'echo hi', background: true }
      })
      const shellMismatchConnection = await server.issueSessionConnection(
        'shell-background-mismatch',
        'project-1',
        'root-frame-shell-background-mismatch',
        true,
        executionIntents.get('shell-background-mismatch')
      )
      connections.push(shellMismatchConnection)
      const shellBackgroundMismatch = await fetchLocalRpc(
        shellMismatchConnection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${shellMismatchConnection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'executeShell',
            params: {
              sessionId: 'shell-background-mismatch',
              workspaceCwd: '/workspace',
              command: 'echo hi'
            }
          })
        },
        'Notebook Shell background mode authorization mismatch'
      )
      expect(await shellBackgroundMismatch.json()).not.toMatchObject({
        result: { executionInvocationId: expect.any(String) }
      })

      setTurn('shell-background')
      const shellBackgroundId = server.authorizeExecution({
        sessionId: 'shell-background',
        toolCallId: 'tool-shell-background',
        promptMessageId: 'prompt-1',
        method: 'executeShell',
        rawInput: { command: 'echo hi', background: true }
      })
      const shellBackgroundConnection = await server.issueSessionConnection(
        'shell-background',
        'project-1',
        'root-frame-shell-background',
        true,
        executionIntents.get('shell-background')
      )
      connections.push(shellBackgroundConnection)
      const dispatchShellBackground = async (): Promise<Record<string, unknown>> => {
        const response = await fetchLocalRpc(
          shellBackgroundConnection,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${shellBackgroundConnection.token}`,
              'content-type': 'application/json'
            },
            body: JSON.stringify({
              method: 'executeShell',
              params: {
                sessionId: 'shell-background',
                workspaceCwd: '/workspace',
                command: 'echo hi',
                background: true
              }
            })
          },
          'Notebook background Shell execution RPC'
        )
        expect(response.status).toBe(200)
        return ((await response.json()) as { result: Record<string, unknown> }).result
      }
      await expect(dispatchShellBackground()).resolves.toMatchObject({
        executionInvocationId: shellBackgroundId,
        background: true
      })
      await expect(dispatchShellBackground()).resolves.toMatchObject({
        executionInvocationId: shellBackgroundId,
        background: true
      })
    } finally {
      for (const connection of connections) connection.release?.()
      await server.close()
    }
  })

  it('does not claim a delayed execution authorization after the owning turn is replaced', async () => {
    const execute = vi.fn(async (request: unknown) => request)
    const server = new NotebookLocalRpcServer({ execute } as never, { transport: 'tcp' })
    const connection = await server.issueSessionConnection(
      'session-1',
      'project-1',
      'root-frame-1',
      true,
      new NotebookExecutionIntent({ projectId: 'project-1', sessionId: 'session-1' })
    )
    const provenanceContext: NotebookRunProvenanceContext = {
      rootFrameId: 'root-frame-1',
      agentFrameId: 'root-frame-1',
      messageBranchId: 'branch-1',
      runtimeSegmentId: 'runtime-1',
      promptMessageId: 'shared-prompt'
    }
    server.setArtifactTurnBinding('session-1', {
      ownerExecutionId: 'execution-1',
      projectId: 'project-1',
      provenanceContext
    })
    const staleInvocationId = server.authorizeExecution({
      sessionId: 'session-1',
      toolCallId: 'tool-from-execution-1',
      promptMessageId: 'shared-prompt',
      method: 'execute',
      rawInput: { code: 'print(1)' }
    })
    expect(staleInvocationId).toEqual(expect.any(String))

    server.setArtifactTurnBinding('session-1', {
      ownerExecutionId: 'execution-2',
      projectId: 'project-1',
      provenanceContext
    })

    try {
      const response = await fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'execute',
            params: {
              sessionId: 'session-1',
              workspaceCwd: '/workspace',
              code: 'print(1)'
            }
          })
        },
        'delayed stale execution authorization test'
      )

      expect(response.status).toBe(200)
      const payload = (await response.json()) as { result: Record<string, unknown> }
      expect(payload.result).not.toHaveProperty('executionInvocationId')
    } finally {
      connection.release?.()
      await server.close()
    }
  })

  it('fails closed when a Session capability omits its Frame owner', async () => {
    const server = new NotebookLocalRpcServer({} as never)

    await expect(server.issueSessionConnection('session-1', 'project-1', '')).rejects.toThrow(
      'Notebook RPC capabilities require an explicit Agent Frame owner.'
    )
  })

  it('does not let a root Frame capability write through another active Frame lane', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const execute = vi.spyOn(service, 'execute')
    const server = new NotebookLocalRpcServer(service, { token: 'master-token' })
    const connection = await server.issueSessionConnection(
      'session-1',
      'default-project',
      'root-frame-session-1',
      true,
      service.createExecutionIntent({ projectId: 'default-project', sessionId: 'session-1' })
    )
    server.setArtifactTurnBinding('session-1', {
      ownerExecutionId: 'execution-1',
      projectId: 'default-project',
      provenanceContext: {
        rootFrameId: 'root-frame-session-1',
        agentFrameId: 'child-frame-1',
        messageBranchId: 'branch-child',
        runtimeSegmentId: 'runtime-child',
        promptMessageId: 'message-child'
      }
    })

    try {
      const response = await fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'execute',
            params: { sessionId: 'forged', workspaceCwd: '/workspace', code: 'forged = True' }
          })
        },
        'Notebook Frame capability test'
      )

      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toEqual({
        error: 'Notebook RPC capability does not match active Agent Frame.'
      })
      expect(execute).not.toHaveBeenCalled()
    } finally {
      await server.close()
    }
  })

  it('binds Plan calls to the issued Session capability and rejects the master token', async () => {
    const root = await createStorageRoot()
    const call = vi.fn(async (input: unknown) => input)
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const server = new NotebookLocalRpcServer(service, {
      token: 'master-token',
      planService: { call }
    })
    const connection = await server.issuePlanConnection('session-1', 'project-1')
    const request = (token: string): Promise<Response> =>
      fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            method: 'planCall',
            params: {
              projectId: 'forged-project',
              sessionId: 'forged-session',
              operation: 'approve'
            }
          })
        },
        'Notebook Plan capability RPC'
      )

    try {
      expect((await request('master-token')).status).toBe(401)
      expect((await request(connection.token)).status).toBe(200)
      expect(call).toHaveBeenCalledWith({
        projectId: 'project-1',
        sessionId: 'session-1',
        operation: 'approve',
        input: undefined,
        signal: expect.any(AbortSignal)
      })

      call.mockRejectedValueOnce(
        new PlanCommandError('dependency-not-satisfied', 'A previous step is unfinished.')
      )
      const rejected = await request(connection.token)
      expect(rejected.status).toBe(500)
      await expect(rejected.json()).resolves.toEqual({
        error: {
          code: 'dependency-not-satisfied',
          message: 'A previous step is unfinished.'
        }
      })
    } finally {
      connection.release?.()
      await server.close()
    }
  })

  it('keeps the Plan signal active after a complete response and closes idle TCP promptly', async () => {
    const root = await createStorageRoot()
    let callSignal: AbortSignal | undefined
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      planService: {
        call: async (input) => {
          callSignal = input.signal
          return { approval: 'approved' }
        }
      }
    })
    const connection = await server.issuePlanConnection('session-1', 'project-1')
    let close: Promise<void> | undefined

    try {
      const response = await fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({ method: 'planCall', params: { operation: 'approve' } })
        },
        'Notebook Plan capability RPC'
      )
      expect(response.status).toBe(200)
      expect(callSignal).toBeInstanceOf(AbortSignal)
      expect(callSignal?.aborted).toBe(false)

      close = server.close()
      const closeSettled = vi.fn()
      void close.then(closeSettled)
      await vi.waitFor(() => expect(closeSettled).toHaveBeenCalledTimes(1), {
        timeout: 250,
        interval: 10
      })
      expect(callSignal?.aborted).toBe(false)
    } finally {
      await close?.catch(() => undefined)
      connection.release?.()
      await server.close()
    }
  })

  it.each(['tcp', 'pipe'] as const)(
    'aborts the Plan signal when its client disconnects over %s',
    async (transport) => {
      const root = await createStorageRoot()
      const callStarted = createDeferred<AbortSignal>()
      const pendingCall = createDeferred<unknown>()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root)
      })
      const server = new NotebookLocalRpcServer(service, {
        transport,
        planService: {
          call: async (input) => {
            callStarted.resolve(input.signal)
            return pendingCall.promise
          }
        }
      })
      const connection = await server.issuePlanConnection('session-1', 'project-1')
      const disconnect = new AbortController()

      try {
        const request = fetchLocalRpc(
          connection,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${connection.token}`,
              'content-type': 'application/json'
            },
            body: JSON.stringify({
              method: 'planCall',
              params: { operation: 'generate', input: { schema_version: 1 } }
            }),
            signal: disconnect.signal
          },
          'Notebook Plan capability RPC'
        )
        const signal = await callStarted.promise
        expect(signal.aborted).toBe(false)
        disconnect.abort()
        await expect(request).rejects.toMatchObject({ cause: expect.any(Error) })
        await vi.waitFor(() => expect(signal.aborted).toBe(true))
      } finally {
        pendingCall.resolve(undefined)
        connection.release?.()
        await server.close()
      }
    }
  )

  it('aborts an admitted Plan call when its issued capability is released', async () => {
    const root = await createStorageRoot()
    const callStarted = createDeferred<AbortSignal>()
    const pendingCall = createDeferred<unknown>()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const server = new NotebookLocalRpcServer(service, {
      planService: {
        call: async (input) => {
          callStarted.resolve(input.signal)
          input.signal.addEventListener('abort', () => pendingCall.resolve(undefined), {
            once: true
          })
          return pendingCall.promise
        }
      }
    })
    const connection = await server.issuePlanConnection('session-1', 'project-1')
    let request: Promise<Response> | undefined

    try {
      request = fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'planCall',
            params: {
              operation: 'updateStepStatus',
              input: { title: 'Analyze the data', status: 'completed' }
            }
          })
        },
        'Notebook Plan capability RPC'
      )
      const signal = await callStarted.promise
      expect(signal.aborted).toBe(false)

      connection.release?.()

      await vi.waitFor(() => expect(signal.aborted).toBe(true))
      await expect(request).resolves.toMatchObject({ status: 200 })
    } finally {
      pendingCall.resolve(undefined)
      await request?.catch(() => undefined)
      connection.release?.()
      await server.close()
    }
  })

  it.each([
    ['tcp', 'execute'],
    ['pipe', 'execute'],
    ['tcp', 'executeControl'],
    ['pipe', 'executeControl']
  ] as const)('aborts durable notebook execution over %s for %s', async (transport, method) => {
    const callStarted = createDeferred<AbortSignal>()
    const pendingCall = createDeferred<unknown>()
    const execute = async (_request: unknown, signal?: AbortSignal): Promise<unknown> => {
      if (!signal) throw new Error('Expected a notebook execution signal.')
      callStarted.resolve(signal)
      return pendingCall.promise
    }
    const server = new NotebookLocalRpcServer(
      (method === 'execute' ? { execute } : { executeControl: execute }) as never,
      { transport }
    )
    const connection = await server.issueSessionConnection(
      'session-1',
      'default-project',
      'root-frame-session-1',
      true,
      new NotebookExecutionIntent({ projectId: 'default-project', sessionId: 'session-1' })
    )
    const disconnect = new AbortController()

    try {
      const request = fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method,
            params: { sessionId: 'session-1', workspaceCwd: '/workspace', code: 'long()' }
          }),
          signal: disconnect.signal
        },
        'Notebook execution RPC'
      )
      const signal = await callStarted.promise
      expect(signal.aborted).toBe(false)
      disconnect.abort()
      await expect(request).rejects.toMatchObject({ cause: expect.any(Error) })
      await vi.waitFor(() => expect(signal.aborted).toBe(true))
    } finally {
      pendingCall.resolve(undefined)
      await server.close()
    }
  })

  it.each([
    ['managePackages', { language: 'python', packages: ['numpy'] }],
    ['manageEnvironments', { action: 'create', language: 'python', name: 'analysis' }]
  ] as const)(
    'aborts an in-flight %s operation when its client disconnects',
    async (method, methodParams) => {
      const callStarted = createDeferred<AbortSignal | undefined>()
      const pendingCall = createDeferred<unknown>()
      const operation = vi.fn(async (_request: unknown, signal?: AbortSignal) => {
        callStarted.resolve(signal)
        return pendingCall.promise
      })
      const server = new NotebookLocalRpcServer({ [method]: operation } as never, {
        transport: 'tcp'
      })
      const connection = await server.issueSessionConnection(
        'session-1',
        'default-project',
        'root-frame-session-1',
        true,
        new NotebookExecutionIntent({ projectId: 'default-project', sessionId: 'session-1' })
      )
      const disconnect = new AbortController()

      try {
        const request = fetchLocalRpc(
          connection,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${connection.token}`,
              'content-type': 'application/json'
            },
            body: JSON.stringify({
              method,
              params: {
                sessionId: 'session-1',
                workspaceCwd: '/workspace',
                ...methodParams
              }
            }),
            signal: disconnect.signal
          },
          `Notebook ${method} RPC`
        )
        const signal = await callStarted.promise
        expect(signal).toBeInstanceOf(AbortSignal)
        expect(signal?.aborted).toBe(false)

        disconnect.abort()

        await expect(request).rejects.toMatchObject({ cause: expect.any(Error) })
        await vi.waitFor(() => expect(signal?.aborted).toBe(true))
      } finally {
        pendingCall.resolve(undefined)
        await server.close()
      }
    }
  )

  it('aborts an in-flight Plan call before promptly closing the server', async () => {
    const root = await createStorageRoot()
    const callStarted = createDeferred<AbortSignal>()
    const pendingCall = createDeferred<unknown>()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const server = new NotebookLocalRpcServer(service, {
      planService: {
        call: async (input) => {
          callStarted.resolve(input.signal)
          input.signal.addEventListener('abort', () => pendingCall.resolve(undefined), {
            once: true
          })
          return pendingCall.promise
        }
      }
    })
    const connection = await server.issuePlanConnection('session-1', 'project-1')
    let request: Promise<Response> | undefined
    let close: Promise<void> | undefined

    try {
      request = fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'planCall',
            params: { operation: 'generate', input: { schema_version: 1 } }
          })
        },
        'Notebook Plan capability RPC'
      )
      const signal = await callStarted.promise
      close = server.close()
      const closeSettled = vi.fn()
      void close.then(closeSettled)

      await vi.waitFor(() => expect(signal.aborted).toBe(true))
      await vi.waitFor(() => expect(closeSettled).toHaveBeenCalledTimes(1), {
        timeout: 250,
        interval: 10
      })
      await expect(request).resolves.toMatchObject({ status: 200 })
    } finally {
      pendingCall.resolve(undefined)
      await Promise.allSettled([request ?? Promise.resolve(), close ?? Promise.resolve()])
      connection.release?.()
      await server.close()
    }
  })

  it('aborts a Plan call registered after graceful shutdown has started', async () => {
    const root = await createStorageRoot()
    const callStarted = createDeferred<AbortSignal>()
    const pendingCall = createDeferred<unknown>()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const server = new NotebookLocalRpcServer(service, {
      planService: {
        call: async (input) => {
          callStarted.resolve(input.signal)
          if (input.signal.aborted) pendingCall.resolve(undefined)
          else
            input.signal.addEventListener('abort', () => pendingCall.resolve(undefined), {
              once: true
            })
          return pendingCall.promise
        }
      }
    })
    const connection = await server.issuePlanConnection('session-1', 'project-1')
    const lifecycle = server as unknown as {
      sessionRpcCapabilities: Map<string, unknown>
      serverLifecycle?: { activeRequests: Set<{ bodyComplete: boolean }> }
    }
    const bindings = lifecycle.sessionRpcCapabilities
    const getBinding = bindings.get.bind(bindings)
    let request: Promise<Response> | undefined
    let close: Promise<void> | undefined
    vi.spyOn(bindings, 'get').mockImplementation((token) => {
      const binding = getBinding(token)
      // Exercise admission after a complete body, not the earlier authentication snapshot.
      if (
        token === connection.token &&
        !close &&
        [...(lifecycle.serverLifecycle?.activeRequests ?? [])].some((active) => active.bodyComplete)
      ) {
        close = server.close()
      }
      return binding
    })

    try {
      request = fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'planCall',
            params: { operation: 'generate', input: { schema_version: 1 } }
          })
        },
        'Notebook Plan capability RPC'
      )
      const signal = await callStarted.promise
      expect(signal.aborted).toBe(true)
      await expect(request).resolves.toMatchObject({ status: 200 })
      await expect(close).resolves.toBeUndefined()
    } finally {
      pendingCall.resolve(undefined)
      await Promise.allSettled([request ?? Promise.resolve(), close ?? Promise.resolve()])
      connection.release?.()
      await server.close()
    }
  })

  it('destroys a partial Plan body before waiting for graceful shutdown', async () => {
    const root = await createStorageRoot()
    const call = vi.fn(async () => undefined)
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      planService: { call }
    })
    const connection = await server.issuePlanConnection('session-1', 'project-1')
    const underlying = (server as unknown as { server?: Server }).server
    if (!underlying) throw new Error('Expected the local RPC server to be listening.')
    const payload = JSON.stringify({
      method: 'planCall',
      params: { operation: 'generate', input: { schema_version: 1 } }
    })
    const accepted = once(underlying, 'request')
    let request!: ClientRequest
    const outcome = new Promise<number | Error>((resolve) => {
      request = httpRequest(
        connection.endpoint,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload)
          }
        },
        (response) => {
          response.resume()
          resolve(response.statusCode ?? 500)
        }
      )
      request.once('error', resolve)
    })
    let close: Promise<void> | undefined

    try {
      request.write(payload.slice(0, -1))
      await accepted
      close = server.close()
      const closeSettled = vi.fn()
      void close.then(closeSettled)
      await vi.waitFor(() => expect(closeSettled).toHaveBeenCalledTimes(1))
      await expect(outcome).resolves.toBeInstanceOf(Error)
      expect(call).not.toHaveBeenCalled()
    } finally {
      request.destroy()
      await Promise.allSettled([outcome, close ?? Promise.resolve()])
      connection.release?.()
      await server.close()
    }
  })

  it('waits for the current server to close before restarting the same instance', async () => {
    const root = await createStorageRoot()
    const callStarted = createDeferred<AbortSignal>()
    const pendingCall = createDeferred<unknown>()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const server = new NotebookLocalRpcServer(service, {
      planService: {
        call: async (input) => {
          callStarted.resolve(input.signal)
          return pendingCall.promise
        }
      }
    })
    const connection = await server.issuePlanConnection('session-1', 'project-1')
    let request: Promise<Response> | undefined
    let close: Promise<void> | undefined
    let restart: ReturnType<typeof server.ensureStarted> | undefined

    try {
      request = fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'planCall',
            params: { operation: 'generate', input: { schema_version: 1 } }
          })
        },
        'Notebook Plan capability RPC'
      )
      await callStarted.promise
      close = server.close()
      restart = server.ensureStarted()
      expect((server as unknown as { server?: Server }).server).toBeUndefined()

      pendingCall.resolve(undefined)
      await expect(request).resolves.toMatchObject({ status: 200 })
      await expect(close).resolves.toBeUndefined()
      await expect(restart).resolves.toEqual(
        expect.objectContaining({ endpoint: expect.any(String) })
      )
    } finally {
      pendingCall.resolve(undefined)
      await Promise.allSettled([
        request ?? Promise.resolve(),
        close ?? Promise.resolve(),
        restart ?? Promise.resolve()
      ])
      connection.release?.()
      await server.close()
    }
  })

  it('allows an identified non-Plan RPC to finish during graceful shutdown', async () => {
    const root = await createStorageRoot()
    const callStarted = createDeferred<void>()
    const pendingCall = createDeferred<unknown>()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const server = new NotebookLocalRpcServer(service, {
      connectorService: {
        call: async () => {
          callStarted.resolve()
          return pendingCall.promise
        }
      }
    })
    const connection = await server.issueControlConnection(
      'session-1',
      'project-1',
      'root-frame-session-1'
    )
    let request: Promise<Response> | undefined
    let close: Promise<void> | undefined

    try {
      request = fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'mcpCall',
            params: { server: 'test', method: 'wait', args: {} }
          })
        },
        'Notebook control capability RPC'
      )
      await callStarted.promise
      close = server.close()
      pendingCall.resolve({ completed: true })

      const response = await request
      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual({ result: { completed: true } })
      await expect(close).resolves.toBeUndefined()
    } finally {
      pendingCall.resolve(undefined)
      await Promise.allSettled([request ?? Promise.resolve(), close ?? Promise.resolve()])
      connection.release()
      await server.close()
    }
  })

  it.each(['tcp', 'pipe'] as const)(
    'force-closes an unresolved non-Plan RPC after the graceful drain window over %s',
    async (transport) => {
      const root = await createStorageRoot()
      const callStarted = createDeferred<void>()
      const pendingCall = createDeferred<unknown>()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root)
      })
      const server = new NotebookLocalRpcServer(service, {
        transport,
        connectorService: {
          call: async () => {
            callStarted.resolve()
            return pendingCall.promise
          }
        }
      })
      const connection = await server.issueControlConnection(
        'session-1',
        'project-1',
        'root-frame-session-1'
      )
      let request: Promise<Response> | undefined
      let close: Promise<void> | undefined

      try {
        request = fetchLocalRpc(
          connection,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${connection.token}`,
              'content-type': 'application/json'
            },
            body: JSON.stringify({
              method: 'mcpCall',
              params: { server: 'test', method: 'wait', args: {} }
            })
          },
          'Notebook control capability RPC'
        )
        const requestOutcome = request.then(
          (response) => ({ status: 'resolved' as const, response }),
          (error: unknown) => ({ status: 'rejected' as const, error })
        )
        await callStarted.promise
        close = server.close()
        const closeSettled = vi.fn()
        void close.then(closeSettled)

        await vi.waitFor(() => expect(closeSettled).toHaveBeenCalledTimes(1), {
          timeout: 250,
          interval: 10
        })
        await expect(requestOutcome).resolves.toMatchObject({
          status: 'rejected',
          error: { cause: expect.any(Error) }
        })
      } finally {
        pendingCall.resolve(undefined)
        await Promise.allSettled([request ?? Promise.resolve(), close ?? Promise.resolve()])
        connection.release()
        await server.close()
      }
    }
  )

  it.each(['tcp', 'pipe'] as const)(
    'force-closes a partial-header socket after the graceful drain window over %s',
    async (transport) => {
      const root = await createStorageRoot()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root)
      })
      const server = new NotebookLocalRpcServer(service, { transport })
      const connection = await server.ensureStarted()
      const underlying = (server as unknown as { server?: Server }).server
      if (!underlying) throw new Error('Expected the local RPC server to be listening.')
      const accepted = once(underlying, 'connection')
      let socket: Socket | undefined
      let close: Promise<void> | undefined

      try {
        if (transport === 'pipe') {
          if (!connection.socketPath) throw new Error('Expected a local RPC socket path.')
          socket = createConnection(connection.socketPath)
        } else {
          const endpoint = new URL(connection.endpoint)
          socket = createConnection({
            host: endpoint.hostname,
            port: Number(endpoint.port)
          })
        }
        const socketClosed = new Promise<void>((resolve) => {
          socket?.once('error', () => undefined)
          socket?.once('close', () => resolve())
        })
        await Promise.all([once(socket, 'connect'), accepted])
        socket.write('POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n')

        close = server.close()
        const closeSettled = vi.fn()
        void close.then(closeSettled)

        await vi.waitFor(() => expect(closeSettled).toHaveBeenCalledTimes(1), {
          timeout: 250,
          interval: 10
        })
        await expect(socketClosed).resolves.toBeUndefined()
      } finally {
        socket?.destroy()
        await close?.catch(() => undefined)
        await server.close()
      }
    }
  )

  it('preserves structured Plan error codes across the session-bound RPC transport', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const server = new NotebookLocalRpcServer(service, {
      token: 'master-token',
      planService: {
        call: async () => {
          throw new PlanCommandError('stale-plan', 'A newer Plan is active.')
        }
      }
    })
    const connection = await server.issuePlanConnection('session-1', 'project-1')

    try {
      const response = await fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'planCall',
            params: { operation: 'updateStepStatus', input: { title: 'Old step' } }
          })
        },
        'Notebook Plan capability RPC'
      )

      expect(response.status).toBe(500)
      await expect(response.json()).resolves.toEqual({
        error: { code: 'stale-plan', message: 'A newer Plan is active.' }
      })
    } finally {
      connection.release?.()
      await server.close()
    }
  })

  it('propagates a local socket through every issued capability connection', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const server = new NotebookLocalRpcServer(service, { transport: 'pipe' })
    const session = await server.issueSessionConnection(
      'session-1',
      'default-project',
      'root-frame-session-1'
    )
    const skillImport = await server.issueSkillImportConnection('session-1')
    const control = await server.issueControlConnection(
      'session-1',
      'default-project',
      'root-frame-session-1'
    )

    try {
      expect(session.socketPath).toBeTruthy()
      expect(skillImport.socketPath).toBe(session.socketPath)
      expect(control.socketPath).toBe(session.socketPath)

      const response = await fetchLocalRpc(
        session,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${session.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'state',
            params: { sessionId: 'session-1', workspaceCwd: root }
          })
        },
        'Notebook capability test RPC'
      )
      expect(response.status).toBe(200)
    } finally {
      control.release()
      await server.close()
    }
  })

  it('requires a bearer token and dispatches notebook execute calls', async () => {
    const root = await createStorageRoot()
    const executions: NotebookExecutionRequest[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      helperModuleCatalog: {
        resolve: async (id) => ({
          id,
          language: 'python',
          source: 'def public_add(value):\n    return value + 1',
          sourceDigest: helperDigest('def public_add(value):\n    return value + 1'),
          exports: ['public_add'],
          skillIdentity: 'skill:rpc-helper',
          packageOrigin: 'personal',
          interfaceRevision: '1',
          registeredGeneration: 'generation-1'
        })
      },
      executorFactory: () => ({
        execute: async (request) => {
          executions.push(request)
          return {
            status: 'completed' as const,
            stdout: '2\n',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: [],
            workingFiles: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    const resolveSpecialistSkillIds = vi.fn(async () => ['registered-test-skill'])
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      token: 'secret-token',
      resolveSpecialistSkillIds
    })
    server.registerSessionSpecialist('session-1', 'specialist-1')
    const connection = await server.issueSessionConnection(
      'session-1',
      'default-project',
      'root-frame-session-1',
      true,
      service.createExecutionIntent({ projectId: 'default-project', sessionId: 'session-1' })
    )

    try {
      const unauthorized = await fetch(connection.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          method: 'state',
          params: { sessionId: 'session-1', workspaceCwd: '/workspace' }
        })
      })

      expect(unauthorized.status).toBe(401)

      const authorized = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'execute',
          params: {
            projectId: 'default-project',
            sessionId: 'session-1',
            workspaceCwd: '/workspace',
            code: 'print(1 + 1)',
            kernelSkillIds: ['registered-test-helper']
          }
        })
      })
      const payload = (await authorized.json()) as {
        result: { status: string; text: { stdout: string } }
      }

      expect(authorized.status).toBe(200)
      expect(payload.result).toMatchObject({
        status: 'completed',
        text: {
          stdout: '2\n'
        }
      })
      expect(executions[0]).toMatchObject({
        code: 'print(1 + 1)',
        helperModules: [{ id: 'registered-test-helper', exports: ['public_add'] }]
      })
      expect(resolveSpecialistSkillIds).toHaveBeenCalledWith('specialist-1')
    } finally {
      await server.close()
    }
  })

  it('dispatches read-only package inspection calls to the runtime service', async () => {
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    const interpreter = pythonBin(envPrefix(runtimeRoot, DEFAULT_PY_ENV))
    await mkdir(dirname(interpreter), { recursive: true })
    await writeFile(interpreter, '', 'utf8')
    writeReadyMarker(runtimeRoot, DEFAULT_ENV_VERSION, 'ready')
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentStateTracker: {
        prepareRun: vi.fn(),
        captureCompletedRun: vi.fn(),
        inspectPackages: vi.fn().mockResolvedValue({
          inventory: { source: 'full-scan', validation: 'full-scan' },
          packages: [
            {
              requested: 'numpy',
              name: 'numpy',
              status: 'installed',
              version: '2.2.0',
              versionStatus: 'known'
            }
          ]
        }),
        markPackageMutationDirty: vi.fn(),
        refreshAfterPackageMutation: vi.fn()
      }
    })
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      token: 'secret-token'
    })
    const connection = await server.ensureStarted()

    try {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret-token',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'inspectPackages',
          params: {
            projectId: 'default-project',
            sessionId: 'session-1',
            workspaceCwd: root,
            language: 'python',
            packages: ['numpy']
          }
        })
      })
      const payload = (await response.json()) as {
        result: { packages: Array<{ name: string; status: string; version?: string }> }
      }

      expect(response.status).toBe(200)
      expect(payload.result.packages).toEqual([
        expect.objectContaining({ name: 'numpy', status: 'installed', version: '2.2.0' })
      ])
    } finally {
      await server.close()
    }
  })

  it('maps pre-start notebook session aliases to the final ACP session id', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request) => ({
          status: 'completed',
          stdout: 'ok\n',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: [],
          workingFiles: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      token: 'secret-token'
    })
    const connection = await server.issueSessionConnection(
      'notebook-session-1',
      'default-project',
      'root-frame-notebook-session-1',
      true,
      service.createExecutionIntent({
        projectId: 'default-project',
        sessionId: 'notebook-session-1'
      })
    )

    server.registerSessionAlias('notebook-session-1', 'real-session-1')

    try {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'execute',
          params: {
            projectId: 'default-project',
            sessionId: 'notebook-session-1',
            workspaceCwd: '/workspace',
            code: 'print("ok")'
          }
        })
      })

      expect(response.status).toBe(200)
      const run = await readFile(
        join(root, 'notebooks', 'default-project', 'real-session-1', 'run.json'),
        'utf8'
      )
      expect(JSON.parse(run)).toMatchObject({ sessionId: 'real-session-1' })
    } finally {
      await server.close()
    }
  })

  it('revokes session RPC capabilities and removes aliases when their session is released', async () => {
    const root = await createStorageRoot()
    const connectorCall = vi.fn(async () => ({ ok: true }))
    const onSessionReleased = vi.fn()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      token: 'secret-token',
      onSessionReleased,
      connectorService: { call: connectorCall }
    })
    const connection = await server.issueSessionConnection(
      'notebook-session-1',
      'default-project',
      'root-frame-notebook-session-1'
    )
    server.registerSessionAlias('notebook-session-1', 'real-session-1')

    try {
      server.releaseSessionCapabilities('real-session-1')

      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'mcpCall',
          params: { server: 'pubmed', method: 'search', args: {} }
        })
      })
      const payload = (await response.json()) as { error: string }

      expect(response.status).toBe(401)
      expect(payload.error).toMatch(/invalid notebook rpc token/i)
      expect(connectorCall).not.toHaveBeenCalled()
      expect(onSessionReleased).toHaveBeenCalledWith('real-session-1')
      expect(
        (
          server as unknown as {
            sessionAliases: Map<string, string>
          }
        ).sessionAliases.has('notebook-session-1')
      ).toBe(false)
    } finally {
      await server.close()
    }
  })

  it('rotates Agent capabilities across a pre-start alias without revoking the control plane', async () => {
    const root = await createStorageRoot()
    const connectorCall = vi.fn(async () => ({ ok: true }))
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      token: 'secret-token',
      connectorService: { call: connectorCall }
    })
    const initial = await server.issueSessionConnection(
      'notebook-session-1',
      'default-project',
      'root-frame-notebook-session-1'
    )
    server.registerSessionAlias('notebook-session-1', 'real-session-1')
    const control = await server.issueControlConnection(
      'real-session-1',
      'default-project',
      'root-frame-real-session-1'
    )
    const replacement = await server.issueSessionConnection(
      'real-session-1',
      'default-project',
      'root-frame-real-session-1'
    )

    const callConnector = (token: string): Promise<Response> =>
      fetch(replacement.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'mcpCall',
          params: { server: 'pubmed', method: 'search', args: {} }
        })
      })

    try {
      await expect(callConnector(initial.token)).resolves.toMatchObject({ status: 401 })
      await expect(callConnector(replacement.token)).resolves.toMatchObject({ status: 200 })
      await expect(callConnector(control.token)).resolves.toMatchObject({ status: 200 })
      expect(connectorCall).toHaveBeenCalledTimes(2)
    } finally {
      control.release()
      await server.close()
    }
  })

  it('adopts a pre-start alias for the persistent root control capability', async () => {
    const root = await createStorageRoot()
    const agentsRead = vi.fn(async () => ({ ok: true }))
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      token: 'secret-token',
      agentsService: { read: agentsRead }
    })
    const control = await server.issueControlConnection(
      'notebook-session-1',
      'default-project',
      'root-frame-notebook-session-1'
    )

    server.registerSessionAlias('notebook-session-1', 'real-session-1')
    server.setArtifactTurnBinding('real-session-1', {
      ownerExecutionId: 'execution-1',
      projectId: 'default-project',
      provenanceContext: {
        rootFrameId: 'root-frame-real-session-1',
        agentFrameId: 'root-frame-real-session-1',
        messageBranchId: 'message-branch-real-session-1',
        runtimeSegmentId: 'runtime-segment-real-session-1',
        promptMessageId: 'prompt-1'
      }
    })

    try {
      const response = await fetch(control.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${control.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ method: 'agentsCall', params: { op: 'list' } })
      })

      expect(response.status).toBe(200)
      expect(agentsRead).toHaveBeenCalledWith(
        { op: 'list', params: {} },
        expect.objectContaining({
          sessionId: 'real-session-1'
        })
      )
    } finally {
      control.release()
      await server.close()
    }
  })

  it('canonicalizes a persistent root control capability issued after alias adoption', async () => {
    const root = await createStorageRoot()
    const agentsRead = vi.fn(async () => ({ ok: true }))
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      token: 'secret-token',
      agentsService: { read: agentsRead }
    })

    server.registerSessionAlias('notebook-session-1', 'real-session-1')
    const control = await server.issueControlConnection(
      'notebook-session-1',
      'default-project',
      'root-frame-notebook-session-1'
    )
    server.setArtifactTurnBinding('real-session-1', {
      ownerExecutionId: 'execution-1',
      projectId: 'default-project',
      provenanceContext: {
        rootFrameId: 'root-frame-real-session-1',
        agentFrameId: 'root-frame-real-session-1',
        messageBranchId: 'message-branch-real-session-1',
        runtimeSegmentId: 'runtime-segment-real-session-1',
        promptMessageId: 'prompt-1'
      }
    })

    try {
      const response = await fetch(control.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${control.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ method: 'agentsCall', params: { op: 'list' } })
      })

      expect(response.status).toBe(200)
      expect(agentsRead).toHaveBeenCalledWith(
        { op: 'list', params: {} },
        expect.objectContaining({ sessionId: 'real-session-1' })
      )
    } finally {
      control.release()
      await server.close()
    }
  })

  it('does not adopt a stale or misscoped root capability through a Session alias', async () => {
    const root = await createStorageRoot()
    const agentsRead = vi.fn(async () => ({ ok: true }))
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      token: 'secret-token',
      agentsService: { read: agentsRead }
    })
    const stale = await server.issueSessionConnection(
      'notebook-session-1',
      'default-project',
      'root-frame-stale-session'
    )
    server.registerSessionAlias('notebook-session-1', 'real-session-1')
    server.setArtifactTurnBinding('real-session-1', {
      ownerExecutionId: 'execution-1',
      projectId: 'default-project',
      provenanceContext: {
        rootFrameId: 'durable-root-frame',
        agentFrameId: 'durable-root-frame',
        messageBranchId: 'message-branch-real-session-1',
        runtimeSegmentId: 'runtime-segment-real-session-1',
        promptMessageId: 'prompt-1'
      }
    })

    try {
      const response = await fetch(stale.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${stale.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'state',
          params: { sessionId: 'notebook-session-1', workspaceCwd: root }
        })
      })

      expect(response.status).toBe(403)
      expect(agentsRead).not.toHaveBeenCalled()
    } finally {
      stale.release?.()
      await server.close()
    }
  })

  it('allows agentsCall through a session-bound control capability and derives its trusted context', async () => {
    const root = await createStorageRoot()
    const agentsRead = vi.fn(async () => ({ status: 'approved' }))
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      token: 'secret-token',
      agentsService: { read: agentsRead },
      inputRegistry: {
        registerTurn: vi.fn(async () => []),
        getTurnInputs: vi.fn(() => [
          {
            inputFileVersionId: 'upload-version-1',
            sourceKind: 'upload-version' as const,
            sourceFileId: 'upload-1',
            sourceProjectId: 'default-project',
            sourceSessionId: 'trusted-session',
            filename: 'sample.csv',
            sizeBytes: 10,
            checksum: 'upload-checksum',
            storageKey: 'upload-key',
            association: 'turn-attached' as const
          },
          {
            inputFileVersionId: 'artifact-version-1',
            sourceKind: 'artifact-version' as const,
            sourceFileId: 'artifact-1',
            sourceProjectId: 'default-project',
            sourceSessionId: 'trusted-session',
            filename: 'prior.csv',
            sizeBytes: 20,
            checksum: 'artifact-checksum',
            storageKey: 'artifact-key',
            association: 'turn-attached' as const
          }
        ]),
        clearSession: vi.fn()
      }
    })
    const control = await server.issueControlConnection(
      'trusted-session',
      'default-project',
      'root-frame-trusted-session'
    )
    server.setArtifactTurnBinding('trusted-session', {
      ownerExecutionId: 'execution-1',
      projectId: 'default-project',
      provenanceContext: {
        rootFrameId: 'root-1',
        agentFrameId: 'agent-1',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'runtime-1',
        promptMessageId: 'prompt-1'
      }
    })
    await server.registerNotebookTurnInputs({
      projectId: 'default-project',
      appSessionId: 'trusted-session',
      promptMessageId: 'prompt-1',
      uploads: [],
      references: []
    })
    const releaseInvocation = control.beginControlInvocation({
      turnId: 'trusted-turn-1',
      controlInvocationGeneration: 7,
      originatingUserMessageId: 'prompt-1',
      toolInvocationId: 'trusted-tool-1'
    })

    try {
      const response = await fetch(control.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${control.token}`,
          'x-open-science-control-invocation': releaseInvocation.nonce,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'agentsCall',
          params: {
            op: 'switch',
            session_id: 'forged-session',
            turn_id: 'forged-turn',
            generation: 999,
            control_invocation_generation: 999,
            control_invocation_id: 'forged-tool',
            name: 'Approved Specialist'
          }
        })
      })

      expect(response.status).toBe(200)
      expect(agentsRead).toHaveBeenCalledWith(
        { op: 'switch', params: { name: 'Approved Specialist' } },
        {
          sessionId: 'trusted-session',
          callerRole: 'main',
          turnId: 'trusted-turn-1',
          controlInvocationGeneration: 7,
          toolInvocationId: 'trusted-tool-1',
          originatingTurnId: 'prompt-1',
          originatingUserMessageId: 'prompt-1',
          attachmentIds: ['upload-1'],
          artifactIds: ['artifact-1']
        }
      )
    } finally {
      releaseInvocation()
      control.release()
      await server.close()
    }
  })

  it('closes a captured control completion transport without serializing a legacy tool result', async () => {
    const server = new NotebookLocalRpcServer(
      {
        executeControl: async () => {
          throw new NotebookControlCompletionCapturedError()
        }
      } as unknown as NotebookRuntimeService,
      { transport: 'tcp', token: 'secret-token' }
    )
    const connection = await server.issueSessionConnection(
      'session-1',
      'default-project',
      'root-frame-session-1',
      true,
      new NotebookExecutionIntent({ projectId: 'default-project', sessionId: 'session-1' })
    )

    try {
      await expect(
        fetch(connection.endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'executeControl',
            params: { sessionId: 'session-1', workspaceCwd: '/workspace', code: 'return 1' }
          })
        })
      ).rejects.toThrow()
    } finally {
      await server.close()
    }
  })

  it('does not revoke a replacement capability when the prior connection releases late', async () => {
    const root = await createStorageRoot()
    const connectorCall = vi.fn(async () => ({ ok: true }))
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      token: 'secret-token',
      connectorService: { call: connectorCall }
    })
    const prior = await server.issueSessionConnection(
      'stable-session',
      'default-project',
      'root-frame-stable-session'
    )
    const replacement = await server.issueSessionConnection(
      'stable-session',
      'default-project',
      'root-frame-stable-session'
    )

    try {
      expect(prior.release).toBeTypeOf('function')
      prior.release?.()

      const response = await fetch(replacement.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${replacement.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'mcpCall',
          params: { server: 'pubmed', method: 'search', args: {} }
        })
      })

      expect(response.status).toBe(200)
      expect(connectorCall).toHaveBeenCalledOnce()
    } finally {
      await server.close()
    }
  })

  it('binds complete Artifact saves to immutable capability scope and drains accepted work', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'project-1',
      repository: new NotebookRunRepository(root)
    })
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const accepted = new Promise<void>((resolve) => {
      entered = resolve
    })
    const saveVersion = vi.fn(async () => {
      entered()
      await gate
      return { versionId: 'version-1' } as never
    })
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      artifactProvenance: { createVersion: vi.fn(), saveVersion }
    })
    const connection = await server.ensureStarted()
    const roots = [root]
    const binding = {
      ...artifactCapabilityBinding,
      sourceScope: { allowedImportRoots: roots, workspaceCwd: root }
    }
    let isOwnerActive = true
    const token = server.issueArtifactRunCapability(binding, undefined, () => isOwnerActive)
    roots.push('/forged-after-issuance')
    const params = {
      ...artifactCapabilityBinding,
      filename: 'result.txt',
      writeOperationId: 'write-1',
      source: { kind: 'inline', content: 'b2s=', encoding: 'base64' },
      agentName: 'forged',
      sourceScope: { allowedImportRoots: ['/'] }
    }
    const call = (
      capability = token,
      request = params,
      method = 'artifactSaveVersion'
    ): Promise<Response> =>
      fetch(connection.endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${capability}`, 'content-type': 'application/json' },
        body: JSON.stringify({ method, params: request })
      })
    try {
      const pending = call()
      await accepted
      expect(saveVersion).toHaveBeenCalledWith(
        expect.objectContaining({
          agentName: 'Claude Code',
          messageBranchAncestry: [...artifactCapabilityBinding.messageBranchAncestry]
        }),
        { allowedImportRoots: [root], workspaceCwd: root, grantedImportRoots: [] },
        expect.any(AbortSignal),
        expect.any(Function)
      )
      let drained = false
      isOwnerActive = false
      const closedOwnerResponse = await call()
      expect(closedOwnerResponse.status).toBe(401)
      expect(await closedOwnerResponse.json()).toEqual({
        error: 'Artifact RPC capability is no longer active.'
      })
      const drain = server.revokeArtifactRunCapability(token).then(() => {
        drained = true
      })
      expect((await call()).status).toBe(401)
      expect(drained).toBe(false)
      release()
      expect((await pending).status).toBe(200)
      await drain
      expect(drained).toBe(true)
    } finally {
      release()
      await server.close()
    }
  })

  it('rejects mismatched, expired, missing-scope and old split Artifact protocols before dispatch', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'project-1',
      repository: new NotebookRunRepository(root)
    })
    let now = 0
    const saveVersion = vi.fn()
    const createVersion = vi.fn()
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      now: () => now,
      artifactProvenance: { createVersion, saveVersion }
    })
    const connection = await server.ensureStarted()
    const binding = { ...artifactCapabilityBinding, sourceScope: { allowedImportRoots: [] } }
    const token = server.issueArtifactRunCapability(binding, 100)
    const params = {
      ...artifactCapabilityBinding,
      filename: 'result.txt',
      writeOperationId: 'write-1',
      source: { kind: 'inline', content: '', encoding: 'base64' }
    }
    const call = (
      capability: string,
      method: string,
      request: Record<string, unknown> = params
    ): Promise<Response> =>
      fetch(connection.endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${capability}`, 'content-type': 'application/json' },
        body: JSON.stringify({ method, params: request })
      })
    try {
      expect(
        (await call(token, 'artifactSaveVersion', { ...params, artifactRunId: 'forged-run' }))
          .status
      ).toBe(403)
      expect(
        (
          await call(
            server.issueArtifactRunCapability(artifactCapabilityBinding),
            'artifactSaveVersion'
          )
        ).status
      ).toBe(403)
      for (const method of [
        'artifactCreateVersion',
        'artifactReserveWrite',
        'artifactReleaseWrite',
        'artifactReplayVersion'
      ] as const) {
        const legacy = server.issueArtifactRunCapability({ ...binding, allowedMethods: [method] })
        const response = await call(legacy, method)
        expect(response.status).toBe(409)
        expect(await response.text()).toContain('Artifact save protocol changed')
      }
      now = 101
      expect((await call(token, 'artifactSaveVersion')).status).toBe(401)
      expect(saveVersion).not.toHaveBeenCalled()
      expect(createVersion).not.toHaveBeenCalled()
    } finally {
      await server.close()
    }
  })

  it('binds notebook runs to the trusted active Artifact conversation context', async () => {
    const root = await createStorageRoot()
    let rpcEndpoint = ''
    let rpcToken = ''
    const leasedInput: NotebookRunInputFile = { ...registeredInput }
    const workflowArtifact: NotebookRunInputFile = {
      inputFileVersionId: 'panel-a-v1',
      sourceKind: 'artifact-version',
      sourceFileId: 'panel-a',
      sourceVersionNumber: 1,
      sourceProjectId: 'default-project',
      sourceSessionId: 'panel-worker-1',
      filename: 'panel_A.png',
      contentType: 'image/png',
      sizeBytes: 20,
      checksum: 'b'.repeat(64),
      storageKey: 'artifacts/default-project/panel-worker-1/panel-a-v1/content',
      association: 'turn-attached'
    }
    let capturedScope: { assertActive: () => void } | undefined
    const openRun = vi.fn(async (request: { producerScope?: { assertActive: () => void } }) => {
      capturedScope = request.producerScope
      request.producerScope?.assertActive()
      return {
        getRunInputFiles: () => [leasedInput, workflowArtifact],
        resolve: async () => {
          leasedInput.association = 'resolver-accessed'
          return '/managed/groups.csv'
        },
        close: () => [{ ...leasedInput }, { ...workflowArtifact }]
      } as never
    })
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request) => {
          const resolved = await fetch(rpcEndpoint, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${rpcToken}`,
              'content-type': 'application/json'
            },
            body: JSON.stringify({
              method: 'resolveNotebookInput',
              params: {
                sessionId: 'session-1',
                inputRunLeaseId: request.inputRunLeaseId,
                sourceKind: 'upload-version',
                inputFileVersionId: 'upload-version-1'
              }
            })
          })
          expect(resolved.status).toBe(200)
          await expect(resolved.json()).resolves.toEqual({
            result: { path: '/managed/groups.csv' }
          })
          return {
            status: 'completed',
            stdout: 'ok\n',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: [],
            workingFiles: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      token: 'secret-token',
      inputRegistry: {
        registerTurn: async () => [],
        getTurnInputs: () => [registeredInput],
        openRun,
        clearSession: () => undefined
      }
    })
    const connection = await server.issueSessionConnection(
      'session-1',
      'default-project',
      'root-frame-session-1',
      true,
      service.createExecutionIntent({ projectId: 'default-project', sessionId: 'session-1' })
    )
    rpcEndpoint = connection.endpoint
    rpcToken = connection.token
    server.setArtifactTurnBinding('session-1', {
      ownerExecutionId: 'execution-1',
      artifactRunId: 'artifact-run-1',
      projectId: 'default-project',
      provenanceContext: {
        rootFrameId: 'root-frame-1',
        agentFrameId: 'root-frame-1',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'runtime-1',
        promptMessageId: 'message-user-1'
      }
    })
    await server.registerNotebookTurnInputs({
      projectId: 'default-project',
      appSessionId: 'session-1',
      promptMessageId: 'message-user-1',
      uploads: [],
      references: []
    })

    try {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'execute',
          params: {
            projectId: 'default-project',
            sessionId: 'session-1',
            workspaceCwd: '/workspace',
            code: 'print("ok")',
            artifactVersionInputs: ['panel-a-v1'],
            provenanceContext: { promptMessageId: 'forged-prompt' }
          }
        })
      })

      expect(response.status, await response.clone().text()).toBe(200)
      expect(leasedInput.association).toBe('resolver-accessed')
      const document = JSON.parse(
        await readFile(join(root, 'notebooks', 'default-project', 'session-1', 'run.json'), 'utf8')
      ) as { runs: Array<Record<string, unknown>> }
      expect(document.runs[0]).toMatchObject({
        rootFrameId: 'root-frame-1',
        agentFrameId: 'root-frame-1',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'runtime-1',
        promptMessageId: 'message-user-1',
        inputFiles: [{ ...registeredInput, association: 'resolver-accessed' }, workflowArtifact]
      })
      expect(openRun).toHaveBeenCalledWith({
        projectId: 'default-project',
        appSessionId: 'session-1',
        promptMessageId: 'message-user-1',
        artifactVersionInputs: ['panel-a-v1'],
        producerScope: expect.objectContaining({
          artifactRunId: 'artifact-run-1',
          appSessionId: 'session-1',
          promptMessageId: 'message-user-1',
          agentFrameId: 'root-frame-1',
          assertActive: expect.any(Function)
        })
      })
      const payload = (await response.json()) as {
        result: { inputFiles: Array<Record<string, unknown>> }
      }
      expect(payload.result.inputFiles).toEqual([
        expect.objectContaining({
          inputFileVersionId: 'upload-version-1',
          association: 'resolver-accessed'
        }),
        expect.objectContaining({ inputFileVersionId: 'panel-a-v1' })
      ])
      expect(payload.result.inputFiles[0]).not.toHaveProperty('storageKey')
      expect(capturedScope).toBeDefined()
      await server.clearArtifactTurnBinding('session-1', 'execution-1')
      expect(() => capturedScope!.assertActive()).toThrow()
    } finally {
      await server.close()
    }
  })

  it('opens workflow Artifact Version inputs from an attachment-free active root turn', async () => {
    const registerTurn = vi.fn()
    const openRun = vi.fn(
      async () =>
        ({
          getRunInputFiles: () => [],
          resolve: vi.fn(),
          close: vi.fn()
        }) as never
    )
    const execute = vi.fn(async (request: unknown) => request)
    const server = new NotebookLocalRpcServer({ execute } as never, {
      transport: 'tcp',
      inputRegistry: {
        registerTurn,
        getTurnInputs: () => [],
        openRun,
        clearSession: vi.fn()
      }
    })
    const connection = await server.issueSessionConnection(
      'session-1',
      'project-1',
      'root-frame-1',
      true,
      new NotebookExecutionIntent({ projectId: 'project-1', sessionId: 'session-1' })
    )
    server.setArtifactTurnBinding('session-1', {
      ownerExecutionId: 'execution-1',
      projectId: 'project-1',
      provenanceContext: {
        rootFrameId: 'root-frame-1',
        agentFrameId: 'root-frame-1',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'runtime-1',
        promptMessageId: 'message-user-1'
      }
    })

    try {
      const response = await fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'execute',
            params: {
              sessionId: 'session-1',
              workspaceCwd: '/workspace',
              code: 'print("ok")',
              artifactVersionInputs: ['panel-a-v1']
            }
          })
        },
        'attachment-free Artifact Version input test'
      )

      expect(response.status).toBe(200)
      expect(openRun).toHaveBeenCalledWith({
        projectId: 'project-1',
        appSessionId: 'session-1',
        promptMessageId: 'message-user-1',
        artifactVersionInputs: ['panel-a-v1']
      })
      expect(registerTurn).not.toHaveBeenCalled()
    } finally {
      connection.release?.()
      await server.close()
    }
  })

  it('carries the root Artifact owner Project binding into the public notebook RPC seam', async () => {
    const root = await createStorageRoot()
    const openRun = vi.fn(
      async () => ({ getRunInputFiles: () => [], resolve: vi.fn(), close: vi.fn() }) as never
    )
    const server = new NotebookLocalRpcServer(
      { execute: vi.fn(async (request: unknown) => request) } as never,
      {
        transport: 'tcp',
        inputRegistry: {
          registerTurn: vi.fn(),
          getTurnInputs: () => [],
          openRun,
          clearSession: vi.fn()
        }
      }
    )
    const owner = new ArtifactTurnOwner({
      dataRoot: root,
      repository: new ArtifactRepository(root),
      runRegistry: new ArtifactRunRegistry(),
      notebookArtifactSourceScope: createNotebookArtifactSourceScopeProvider(root),
      notebook: {
        setArtifactTurnBinding: (sessionId, binding) =>
          server.setArtifactTurnBinding(sessionId, binding),
        clearArtifactTurnBinding: (sessionId, ownerExecutionId) =>
          server.clearArtifactTurnBinding(sessionId, ownerExecutionId)
      }
    })
    const turn = await owner.openRootExecution({
      executionId: 'execution-1',
      appSessionId: 'session-1',
      artifactStorageSessionId: 'session-1',
      projectId: 'project-from-root-owner',
      agentName: 'Codex',
      provenanceContext: {
        rootFrameId: 'root-frame-1',
        agentFrameId: 'root-frame-1',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'runtime-1',
        promptMessageId: 'prompt-1'
      }
    })
    const connection = await server.issueSessionConnection(
      'session-1',
      'project-from-root-owner',
      'root-frame-1',
      true,
      new NotebookExecutionIntent({ projectId: 'project-from-root-owner', sessionId: 'session-1' })
    )

    try {
      const response = await fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'execute',
            params: {
              sessionId: 'session-1',
              workspaceCwd: '/workspace',
              code: 'print("ok")',
              artifactVersionInputs: ['panel-a-v1']
            }
          })
        },
        'root Artifact owner Project binding test'
      )

      expect(response.status).toBe(200)
      expect(openRun).toHaveBeenCalledWith({
        projectId: 'project-from-root-owner',
        appSessionId: 'session-1',
        promptMessageId: 'prompt-1',
        artifactVersionInputs: ['panel-a-v1'],
        producerScope: expect.objectContaining({
          artifactRunId: expect.stringMatching(/^artifact-run-/),
          appSessionId: 'session-1',
          promptMessageId: 'prompt-1',
          assertActive: expect.any(Function)
        })
      })
    } finally {
      connection.release?.()
      await owner.dispose(turn)
      await server.close()
    }
  })

  it('does not let stale turn cleanup erase a replacement Artifact binding', async () => {
    const openRun = vi.fn(
      async () => ({ getRunInputFiles: () => [], resolve: vi.fn(), close: vi.fn() }) as never
    )
    const server = new NotebookLocalRpcServer(
      { execute: vi.fn(async (request: unknown) => request) } as never,
      {
        transport: 'tcp',
        inputRegistry: {
          registerTurn: vi.fn(),
          getTurnInputs: () => [],
          openRun,
          clearSession: vi.fn()
        }
      }
    )
    const connection = await server.issueSessionConnection(
      'session-1',
      'project-1',
      'root-frame-1',
      true,
      new NotebookExecutionIntent({ projectId: 'project-1', sessionId: 'session-1' })
    )
    const provenanceContext = (promptMessageId: string): NotebookRunProvenanceContext => ({
      rootFrameId: 'root-frame-1',
      agentFrameId: 'root-frame-1',
      messageBranchId: 'branch-1',
      runtimeSegmentId: 'runtime-1',
      promptMessageId
    })
    const execute = (): Promise<Response> =>
      fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'execute',
            params: {
              sessionId: 'session-1',
              workspaceCwd: '/workspace',
              code: 'print("ok")',
              artifactVersionInputs: ['panel-a-v1']
            }
          })
        },
        'replacement Artifact binding test'
      )

    server.setArtifactTurnBinding('session-1', {
      ownerExecutionId: 'execution-1',
      projectId: 'project-1',
      provenanceContext: provenanceContext('prompt-1')
    })
    server.setArtifactTurnBinding('session-1', {
      ownerExecutionId: 'execution-2',
      projectId: 'project-1',
      provenanceContext: provenanceContext('prompt-2')
    })
    const invocationId = server.authorizeExecution({
      sessionId: 'session-1',
      toolCallId: 'new-turn-tool',
      promptMessageId: 'prompt-2',
      method: 'execute',
      rawInput: { code: 'print("ok")', artifactVersionInputs: ['panel-a-v1'] }
    })
    await server.clearArtifactTurnBinding('session-1', 'execution-1')

    try {
      const replacement = await execute()
      expect(replacement.status).toBe(200)
      await expect(replacement.json()).resolves.toMatchObject({
        result: { executionInvocationId: invocationId }
      })
      expect(openRun).toHaveBeenLastCalledWith(
        expect.objectContaining({ promptMessageId: 'prompt-2' })
      )

      await server.clearArtifactTurnBinding('session-1', 'execution-2')
      const cleared = await execute()
      expect(cleared.status).toBe(500)
      await expect(cleared.json()).resolves.toEqual({
        error:
          'artifactVersionInputs requires an active Artifact provenance context and input registry.'
      })
    } finally {
      connection.release?.()
      await server.close()
    }
  })

  it('rejects an unavailable workflow Version before notebook code can run', async () => {
    const execute = vi.fn(async () => ({ status: 'completed' }))
    const openRun = vi.fn(async () => {
      throw new Error('Artifact Version is unavailable in this Project: cross-project-version')
    })
    const server = new NotebookLocalRpcServer({ execute } as never, {
      transport: 'tcp',
      inputRegistry: {
        registerTurn: vi.fn(),
        getTurnInputs: () => [],
        openRun,
        clearSession: vi.fn()
      }
    })
    const connection = await server.issueSessionConnection(
      'session-1',
      'project-1',
      'root-frame-1',
      true,
      new NotebookExecutionIntent({ projectId: 'project-1', sessionId: 'session-1' })
    )
    server.setArtifactTurnBinding('session-1', {
      ownerExecutionId: 'execution-1',
      projectId: 'project-1',
      provenanceContext: {
        rootFrameId: 'root-frame-1',
        agentFrameId: 'root-frame-1',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'runtime-1',
        promptMessageId: 'prompt-1'
      }
    })

    try {
      const response = await fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'execute',
            params: {
              sessionId: 'session-1',
              workspaceCwd: '/workspace',
              code: 'write_sentinel()',
              artifactVersionInputs: ['cross-project-version']
            }
          })
        },
        'unavailable Artifact Version input test'
      )

      expect(response.status).toBe(500)
      await expect(response.json()).resolves.toEqual({
        error: 'Artifact Version is unavailable in this Project: cross-project-version'
      })
      expect(execute).not.toHaveBeenCalled()
    } finally {
      connection.release?.()
      await server.close()
    }
  })

  it('closes and revokes an input-run lease when notebook execution rejects', async () => {
    const root = await createStorageRoot()
    const failure = new Error('execution failed')
    let inputRunLeaseId: string | undefined
    const close = vi.fn()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    vi.spyOn(service, 'execute').mockImplementation(async (executeRequest) => {
      inputRunLeaseId = executeRequest.inputRunLeaseId
      throw failure
    })
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      token: 'secret-token',
      inputRegistry: {
        registerTurn: vi.fn().mockResolvedValue([]),
        getTurnInputs: () => [registeredInput],
        openRun: vi.fn().mockResolvedValue({
          getRunInputFiles: () => [registeredInput],
          resolve: vi.fn().mockResolvedValue('/managed/groups.csv'),
          close
        }),
        clearSession: vi.fn()
      }
    })
    const connection = await server.issueSessionConnection(
      'session-1',
      'default-project',
      'root-frame-session-1',
      true,
      service.createExecutionIntent({ projectId: 'default-project', sessionId: 'session-1' })
    )
    server.setArtifactTurnBinding('session-1', {
      ownerExecutionId: 'execution-1',
      projectId: 'default-project',
      provenanceContext: {
        rootFrameId: 'root-frame-1',
        agentFrameId: 'root-frame-1',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'runtime-1',
        promptMessageId: 'message-user-1'
      }
    })
    await server.registerNotebookTurnInputs({
      projectId: 'default-project',
      appSessionId: 'session-1',
      promptMessageId: 'message-user-1',
      uploads: [],
      references: []
    })

    try {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'execute',
          params: {
            sessionId: 'session-1',
            workspaceCwd: '/workspace',
            code: 'throw new Error()'
          }
        })
      })

      expect(response.status).toBe(500)
      await expect(response.json()).resolves.toEqual({ error: failure.message })
      expect(inputRunLeaseId).toEqual(expect.any(String))
      expect(close).toHaveBeenCalledTimes(1)

      const internals = server as unknown as {
        dispatch(method: string, params: Record<string, unknown>): Promise<unknown>
      }
      await expect(
        internals.dispatch('resolveNotebookInput', {
          sessionId: 'session-1',
          inputRunLeaseId,
          sourceKind: 'upload-version',
          inputFileVersionId: 'upload-version-1'
        })
      ).rejects.toThrow('Notebook input resolution requires an active run lease.')
    } finally {
      await server.close()
    }
  })

  it.each([
    ['execute', 'executeBackground'],
    ['executeControl', 'executeControlBackground']
  ] as const)(
    'retains the input-run lease until an admitted background Run reaches terminal state for %s',
    async (method, serviceMethod) => {
      const completion = createDeferred()
      const close = vi.fn()
      const executeBackground = vi.fn().mockResolvedValue({ runId: 'run-background-1' })
      const executeControlBackground = vi.fn().mockResolvedValue({ runId: 'run-background-1' })
      const waitForBackgroundRun = vi.fn(() => completion.promise)
      const server = new NotebookLocalRpcServer(
        { executeBackground, executeControlBackground, waitForBackgroundRun } as never,
        {
          transport: 'tcp',
          token: 'secret-token',
          inputRegistry: {
            registerTurn: vi.fn().mockResolvedValue(undefined),
            getTurnInputs: () => [registeredInput],
            openRun: vi.fn().mockResolvedValue({
              getRunInputFiles: () => [registeredInput],
              resolve: vi.fn().mockResolvedValue('/managed/groups.csv'),
              close
            }),
            clearSession: vi.fn()
          }
        }
      )
      const connection = await server.issueSessionConnection(
        'session-1',
        'default-project',
        'root-frame-session-1',
        true,
        new NotebookExecutionIntent({ projectId: 'default-project', sessionId: 'session-1' })
      )
      server.setArtifactTurnBinding('session-1', {
        ownerExecutionId: 'execution-1',
        projectId: 'default-project',
        provenanceContext: {
          rootFrameId: 'root-frame-1',
          agentFrameId: 'root-frame-1',
          messageBranchId: 'branch-1',
          runtimeSegmentId: 'runtime-1',
          promptMessageId: 'message-user-1'
        }
      })
      await server.registerNotebookTurnInputs({
        projectId: 'default-project',
        appSessionId: 'session-1',
        promptMessageId: 'message-user-1',
        uploads: [],
        references: []
      })

      try {
        const response = await fetch(connection.endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method,
            params: {
              sessionId: 'session-1',
              workspaceCwd: '/workspace',
              code: 'print("later")',
              background: true
            }
          })
        })

        expect(response.status).toBe(200)
        await expect(response.json()).resolves.toEqual({ result: { runId: 'run-background-1' } })
        expect(
          { executeBackground, executeControlBackground }[serviceMethod]
        ).toHaveBeenCalledOnce()
        expect(waitForBackgroundRun).toHaveBeenCalledWith('run-background-1')
        expect(close).not.toHaveBeenCalled()

        completion.resolve()
        await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
      } finally {
        completion.resolve()
        await server.close()
      }
    }
  )

  it('rejects outer-completion Host SDK methods from a background REPL with structured guidance', async () => {
    const dispatch = vi.fn()
    const server = new NotebookLocalRpcServer({} as never, {
      transport: 'tcp',
      agentsService: { read: dispatch, dispatch }
    })
    const connection = await server.issueControlConnection('session-1', 'project-1', 'frame-1')
    const release = connection.beginControlInvocation({
      turnId: 'run-background-1',
      controlInvocationGeneration: 1,
      toolInvocationId: 'run-background-1',
      originatingUserMessageId: 'message-user-1',
      executionMode: 'background'
    })

    try {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'x-open-science-control-invocation': release.nonce,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ method: 'agentsCall', params: { op: 'switch', name: null } })
      })

      expect(response.status).toBe(409)
      await expect(response.json()).resolves.toEqual({
        error: {
          code: 'BACKGROUND_HOST_METHOD_UNSAFE',
          method: 'host.agents.switch',
          retryable: false,
          hint: 'Run this Host SDK operation in foreground repl_execute.'
        }
      })
      expect(dispatch).not.toHaveBeenCalled()

      const viewImageResponse = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'x-open-science-control-invocation': release.nonce,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'viewImageCall',
          params: { source: { path: 'results/plot.png' } }
        })
      })
      expect(viewImageResponse.status).toBe(409)
      await expect(viewImageResponse.json()).resolves.toEqual({
        error: {
          code: 'BACKGROUND_HOST_METHOD_UNSAFE',
          method: 'host.viewImage',
          retryable: false,
          hint: 'Run this Host SDK operation in foreground repl_execute.'
        }
      })
    } finally {
      release()
      connection.release()
      await server.close()
    }
  })

  it('retains frozen inputs for an admitted background Shell Run after the RPC response', async () => {
    const completion = createDeferred()
    const close = vi.fn()
    const executeShellBackground = vi.fn().mockResolvedValue({ runId: 'shell-background-1' })
    const waitForBackgroundRun = vi.fn(() => completion.promise)
    const server = new NotebookLocalRpcServer(
      { executeShellBackground, waitForBackgroundRun } as never,
      {
        transport: 'tcp',
        token: 'secret-token',
        inputRegistry: {
          registerTurn: vi.fn().mockResolvedValue(undefined),
          getTurnInputs: () => [registeredInput],
          openRun: vi.fn().mockResolvedValue({
            getRunInputFiles: () => [registeredInput],
            resolve: vi.fn().mockResolvedValue('/managed/groups.csv'),
            close
          }),
          clearSession: vi.fn()
        }
      }
    )
    const connection = await server.issueSessionConnection(
      'session-shell',
      'default-project',
      'root-frame-session-shell',
      true,
      new NotebookExecutionIntent({ projectId: 'default-project', sessionId: 'session-shell' })
    )
    server.setArtifactTurnBinding('session-shell', {
      ownerExecutionId: 'execution-shell',
      projectId: 'default-project',
      provenanceContext: {
        rootFrameId: 'root-frame-shell',
        agentFrameId: 'root-frame-shell',
        messageBranchId: 'branch-shell',
        runtimeSegmentId: 'runtime-shell',
        promptMessageId: 'message-shell'
      }
    })

    try {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'executeShell',
          params: {
            sessionId: 'session-shell',
            workspaceCwd: '/workspace',
            command: 'long-command',
            background: true
          }
        })
      })

      expect(response.status).toBe(200)
      expect(executeShellBackground).toHaveBeenCalledWith(
        expect.objectContaining({
          background: true,
          registeredInputFiles: [registeredInput],
          inputRunLeaseId: expect.any(String)
        }),
        expect.any(AbortSignal)
      )
      expect(waitForBackgroundRun).toHaveBeenCalledWith('shell-background-1')
      expect(close).not.toHaveBeenCalled()

      completion.resolve()
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
    } finally {
      completion.resolve()
      await server.close()
    }
  })

  it('preserves structured background recovery errors on the local RPC wire', async () => {
    const detail = {
      code: 'BACKGROUND_RUN_NOT_FOUND',
      stage: 'query' as const,
      retryable: true,
      hint: 'Query by submissionIdentity before deciding whether to resubmit.',
      submissionIdentity: 'submission-1'
    }
    const server = new NotebookLocalRpcServer(
      {
        getBackgroundRun: vi.fn(async () => {
          throw new NotebookBackgroundRunError(detail, 'No matching Run.')
        })
      } as never,
      { transport: 'tcp', token: 'secret-token' }
    )
    const connection = await server.ensureStarted()

    try {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret-token',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'getBackgroundRun',
          params: {
            sessionId: 'session-1',
            workspaceCwd: '/workspace',
            submissionIdentity: 'submission-1'
          }
        })
      })
      expect(response.status).toBe(500)
      await expect(response.json()).resolves.toEqual({
        error: { ...detail, message: 'No matching Run.' }
      })
    } finally {
      await server.close()
    }
  })

  it('overwrites a background lookup lane with the authenticated Agent Frame', async () => {
    const getBackgroundRun = vi.fn(async (request: unknown) => request)
    const server = new NotebookLocalRpcServer({ getBackgroundRun } as never, { transport: 'tcp' })
    const connection = await server.issueSessionConnection('session-1', 'project-1', 'frame-bound')
    server.setArtifactTurnBinding('session-1', {
      ownerExecutionId: 'execution-1',
      projectId: 'project-1',
      provenanceContext: {
        rootFrameId: 'frame-bound',
        agentFrameId: 'frame-bound',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'runtime-1',
        promptMessageId: 'prompt-1'
      }
    })

    try {
      const response = await fetchLocalRpc(
        connection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method: 'getBackgroundRun',
            params: {
              sessionId: 'session-1',
              workspaceCwd: '/workspace',
              runId: 'run-1',
              agentFrameId: 'frame-forged'
            }
          })
        },
        'background lookup frame binding test'
      )
      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual({
        result: expect.objectContaining({ agentFrameId: 'frame-bound' })
      })
    } finally {
      connection.release?.()
      await server.close()
    }
  })

  it('resolves an immutable input only for the calling run while leases overlap', async () => {
    const root = await createStorageRoot()
    const server = new NotebookLocalRpcServer(
      new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root)
      }),
      { transport: 'tcp', token: 'secret-token' }
    )
    const firstResolve = vi.fn().mockResolvedValue('/managed/groups.csv')
    const secondResolve = vi.fn().mockResolvedValue('/managed/groups.csv')
    const createLease = (resolve: typeof firstResolve): NotebookInputRunLease =>
      ({
        getRunInputFiles: () => [{ ...registeredInput }],
        resolve,
        close: () => []
      }) as unknown as NotebookInputRunLease
    const internals = server as unknown as {
      activeInputRunLeases: Map<string, Set<NotebookInputRunLease>>
      inputRunLeaseIds: WeakMap<NotebookInputRunLease, string>
      dispatch(method: string, params: Record<string, unknown>): Promise<unknown>
    }
    const firstLease = createLease(firstResolve)
    const secondLease = createLease(secondResolve)
    internals.activeInputRunLeases.set('session-1', new Set([firstLease, secondLease]))
    internals.inputRunLeaseIds = new WeakMap([
      [firstLease, 'input-run-1'],
      [secondLease, 'input-run-2']
    ])

    await expect(
      internals.dispatch('resolveNotebookInput', {
        sessionId: 'session-1',
        inputRunLeaseId: 'input-run-1',
        sourceKind: 'upload-version',
        inputFileVersionId: 'upload-version-1'
      })
    ).resolves.toEqual({ path: '/managed/groups.csv' })
    expect(firstResolve).toHaveBeenCalledTimes(1)
    expect(secondResolve).not.toHaveBeenCalled()
  })

  it('stops package replay and kernel reset only for the refused language and turn', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const install = vi.spyOn(service, 'managePackages').mockResolvedValue({
      ok: false,
      log: '',
      needsRestart: false,
      reason: 'kernel_cleanup_unverified',
      installerStarted: false
    })
    const server = new NotebookLocalRpcServer(service, { transport: 'tcp' })
    const connection = await server.issueSessionConnection(
      'session-1',
      'default-project',
      'root-frame-session-1',
      true,
      service.createExecutionIntent({ projectId: 'default-project', sessionId: 'session-1' })
    )
    const bind = (ownerExecutionId: string, packageState: PackageTurnState = {}): void =>
      server.setArtifactTurnBinding('session-1', {
        packageState,
        ownerExecutionId,
        projectId: 'default-project',
        provenanceContext: {
          rootFrameId: 'root-frame-session-1',
          agentFrameId: 'root-frame-session-1',
          messageBranchId: 'branch-1',
          runtimeSegmentId: 'runtime-1',
          promptMessageId: ownerExecutionId
        }
      })
    const call = (method: string, params = {}): Promise<Response> =>
      fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method,
          params: { sessionId: 'session-1', workspaceCwd: root, ...params }
        })
      })
    const request = { language: 'python', packages: ['boltons'] }
    try {
      const firstState = {}
      bind('first', firstState)
      let finish!: () => void
      const pending = new Promise<void>((resolve) => {
        finish = resolve
      })
      install.mockImplementationOnce(async () => {
        await pending
        return {
          ok: false,
          log: '',
          needsRestart: false,
          installerStarted: false,
          reason: 'kernel_cleanup_unverified',
          target: {
            language: 'python',
            selection: 'implicit-default',
            runtimeSource: 'managed',
            runtimeId: 'python',
            label: 'Python',
            environmentName: 'default-python'
          }
        }
      })
      const first = call('managePackages', request)
      await vi.waitFor(() => expect(install).toHaveBeenCalledOnce())
      try {
        expect((await call('managePackages', request)).status).toBe(409)
      } finally {
        finish()
      }
      expect((await first).status).toBe(200)
      expect(
        server.blocksPackageRecovery('session-1', 'notebook_restart', {
          language: 'python',
          environment: 'analysis'
        })
      ).toBe(false)
      expect(
        server.blocksPackageRecovery('session-1', 'notebook_restart', {
          language: 'python',
          environment: 'python'
        })
      ).toBe(true)
      expect((await call('managePackages', request)).status).toBe(409)
      expect(server.blocksPackageRecovery('session-1', 'notebook_restart', {})).toBe(true)
      expect(
        server.blocksPackageRecovery('session-1', 'notebook_restart', { kernel: 'repl' })
      ).toBe(false)
      expect(server.blocksPackageRecovery('session-2', 'notebook_restart', {})).toBe(false)
      expect(server.blocksPackageRecovery('session-1', 'manage_packages', request)).toBe(true)
      expect((await call('restart')).status).toBe(409)
      expect((await call('shutdown')).status).toBe(409)
      expect(install).toHaveBeenCalledOnce()
      install.mockResolvedValue({
        ok: false,
        log: '',
        needsRestart: false,
        error: 'package missing'
      })
      expect((await call('managePackages', { ...request, language: 'r' })).status).toBe(200)
      expect((await call('managePackages', { ...request, language: 'r' })).status).toBe(200)
      await server.clearArtifactTurnBinding('session-1', 'first')
      bind('first', firstState)
      install.mockClear()
      expect((await call('managePackages', request)).status).toBe(409)
      expect(install).not.toHaveBeenCalled()
      await server.clearArtifactTurnBinding('session-1', 'first')
      bind('second')
      install.mockResolvedValue({ ok: true, log: '', needsRestart: false, method: 'pip' })
      const retry = { ...request, usePip: true }
      expect((await call('managePackages', retry)).status).toBe(200)
      expect((await call('managePackages', { ...retry, operation: 'install' })).status).toBe(409)
      expect(server.blocksPackageRecovery('session-1', 'manage_packages', retry)).toBe(true)
      expect((await call('managePackages', { ...retry, packages: ['packaging'] })).status).toBe(200)
      expect(server.blocksPackageRecovery('session-1', 'manage_packages', retry)).toBe(true)
      expect((await call('managePackages', retry)).status).toBe(409)
      expect((await call('managePackages', { ...retry, environment: 'analysis' })).status).toBe(200)
      expect((await call('managePackages', { ...retry, operation: 'uninstall' })).status).toBe(200)
      expect((await call('managePackages', retry)).status).toBe(200)
      expect((await call('managePackages', { ...retry, environment: 'analysis' })).status).toBe(409)
      expect((await call('managePackages', { ...retry, packages: ['packaging'] })).status).toBe(409)
      expect(
        (await call('managePackages', { ...retry, packages: ['boltons==25.0.0'] })).status
      ).toBe(200)
      expect((await call('managePackages', retry)).status).toBe(200)
      await server.clearArtifactTurnBinding('session-1', 'second')
      bind('third', { packageRetryTarget: { language: 'python', runtimeId: 'confirmed' } })
      expect((await call('managePackages', { ...retry, language: 'r' })).status).toBe(409)
      expect((await call('managePackages', { ...retry, expectedRuntimeId: 'other' })).status).toBe(
        200
      )
      expect(install.mock.calls.at(-1)?.[0].expectedRuntimeId).toBe('confirmed')
    } finally {
      await server.close()
    }
  })

  it('dispatches managePackages to the runtime service', async () => {
    const root = await createStorageRoot()
    const calls: unknown[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentStateTracker: {
        prepareRun: vi.fn(),
        captureCompletedRun: vi.fn(),
        inspectPackages: vi.fn(),
        markPackageMutationDirty: vi.fn().mockResolvedValue(undefined),
        refreshAfterPackageMutation: vi.fn().mockResolvedValue({ result: 'success' })
      },
      installPackagesImpl: async (request) => {
        calls.push(request)
        return { ok: true, needsRestart: false, log: 'installed' }
      }
    })
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      token: 'secret-token'
    })
    const connection = await server.issueSessionConnection(
      'session-1',
      'default-project',
      'root-frame-session-1',
      true,
      service.createExecutionIntent({ projectId: 'default-project', sessionId: 'session-1' })
    )

    try {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'managePackages',
          params: {
            sessionId: 'session-1',
            workspaceCwd: '/workspace',
            language: 'python',
            packages: ['numpy']
          }
        })
      })
      const payload = (await response.json()) as { result: { ok: boolean; log: string } }

      expect(response.status).toBe(200)
      expect(payload.result).toMatchObject({
        ok: true,
        needsRestart: false,
        log: 'installed',
        target: {
          language: 'python',
          selection: 'implicit-default',
          runtimeSource: 'managed',
          environmentName: DEFAULT_PY_ENV
        }
      })
      expect(calls).toEqual([expect.objectContaining({ language: 'python', packages: ['numpy'] })])
    } finally {
      await server.close()
    }
  })

  it('dispatches manageEnvironments to the runtime service', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentManager: {
        createNamedEnvironment: async (name, language) => ({
          name,
          language,
          ready: true,
          isDefault: false
        }),
        listEnvironments: () => [
          { name: 'default-python', language: 'python', ready: true, isDefault: true }
        ],
        removeEnvironment: () => []
      }
    })
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      token: 'secret-token'
    })
    const connection = await server.ensureStarted()

    try {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret-token',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'manageEnvironments',
          params: {
            sessionId: 'session-1',
            workspaceCwd: '/workspace',
            action: 'list'
          }
        })
      })
      const payload = (await response.json()) as {
        result: { environments: Array<{ name: string }> }
      }

      expect(response.status).toBe(200)
      expect(payload.result.environments.map((env) => env.name)).toEqual(['default-python'])
    } finally {
      await server.close()
    }
  })

  it('list_compute op returns the enabled hosts for the given session', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    // Inject a fake compute service with the minimal surface the dispatch needs.
    const fakeComputeService = {
      callCommand: async () => ({}),
      list: async () => [],
      getDetails: async () => ({ doc: '', probeResult: undefined }),
      appendDetails: async () => {},
      replaceDetails: async () => {},
      download: async () => ({}),
      submitJob: async () => ({}),
      getJobStatus: async () => ({}),
      getJobResult: async () => ({}),
      // Returns pre-configured enabled hosts for the session under test.
      listCompute: (sessionId: string): string[] => {
        if (sessionId === 'my-session') return ['ssh:cluster-1']
        return []
      },
      setSessionConcurrencyLimit: async () => {},
      getSessionConcurrencyStatus: async () => ({
        session_limit: null,
        active_count: 0,
        queued_count: 0,
        provider_ceilings: {}
      })
    }
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      token: 'secret-token',
      computeService: fakeComputeService as never
    })
    const connection = await server.issueSessionConnection(
      'my-session',
      'default-project',
      'root-frame-my-session'
    )

    try {
      // Known session → returns the registered host list.
      const withHosts = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'computeCall',
          params: { op: 'list_compute', session_id: 'forged-session' }
        })
      })
      const withHostsPayload = (await withHosts.json()) as { result: string[] }

      expect(withHosts.status).toBe(200)
      expect(withHostsPayload.result).toEqual(['ssh:cluster-1'])

      // Unknown session → empty array.
      const otherConnection = await server.issueSessionConnection(
        'other-session',
        'default-project',
        'root-frame-other-session'
      )
      const noHosts = await fetch(otherConnection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${otherConnection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'computeCall',
          params: { op: 'list_compute', session_id: 'other-session' }
        })
      })
      const noHostsPayload = (await noHosts.json()) as { result: string[] }

      expect(noHosts.status).toBe(200)
      expect(noHostsPayload.result).toEqual([])
    } finally {
      await server.close()
    }
  })

  it('set_concurrency_limit op calls setSessionConcurrencyLimit with session_id and limit', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const calls: Array<{ sessionId: string; limit: number }> = []
    const fakeComputeService = {
      callCommand: async () => ({}),
      list: async () => [],
      getDetails: async () => ({ doc: '', probeResult: undefined }),
      appendDetails: async () => {},
      replaceDetails: async () => {},
      download: async () => ({}),
      submitJob: async () => ({}),
      getJobStatus: async () => ({}),
      getJobResult: async () => ({}),
      listCompute: () => [],
      setSessionConcurrencyLimit: async (sessionId: string, limit: number) => {
        calls.push({ sessionId, limit })
      },
      getSessionConcurrencyStatus: async () => ({
        session_limit: null,
        active_count: 0,
        queued_count: 0,
        provider_ceilings: {}
      })
    }
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      token: 'secret-token',
      computeService: fakeComputeService as never
    })
    const connection = await server.issueSessionConnection(
      'my-session',
      'default-project',
      'root-frame-my-session'
    )

    try {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'computeCall',
          params: { op: 'set_concurrency_limit', session_id: 'forged-session', limit: 10 }
        })
      })

      expect(response.status).toBe(200)
      expect(calls).toEqual([{ sessionId: 'my-session', limit: 10 }])
    } finally {
      await server.close()
    }
  })

  it('concurrency_status op calls getSessionConcurrencyStatus and returns the status dict', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const fakeComputeService = {
      callCommand: async () => ({}),
      list: async () => [],
      getDetails: async () => ({ doc: '', probeResult: undefined }),
      appendDetails: async () => {},
      replaceDetails: async () => {},
      download: async () => ({}),
      submitJob: async () => ({}),
      getJobStatus: async () => ({}),
      getJobResult: async () => ({}),
      listCompute: () => [],
      setSessionConcurrencyLimit: async () => {},
      getSessionConcurrencyStatus: async (sessionId: string) => ({
        session_limit: sessionId === 'my-session' ? 5 : null,
        active_count: 2,
        queued_count: 1,
        provider_ceilings: { 'ssh:cluster-a': 10 }
      })
    }
    const server = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      token: 'secret-token',
      computeService: fakeComputeService as never
    })
    const connection = await server.issueSessionConnection(
      'my-session',
      'default-project',
      'root-frame-my-session'
    )

    try {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'computeCall',
          params: { op: 'concurrency_status', session_id: 'forged-session' }
        })
      })
      const payload = (await response.json()) as {
        result: {
          session_limit: number
          active_count: number
          queued_count: number
          provider_ceilings: Record<string, number>
        }
      }

      expect(response.status).toBe(200)
      expect(payload.result).toEqual({
        session_limit: 5,
        active_count: 2,
        queued_count: 1,
        provider_ceilings: { 'ssh:cluster-a': 10 }
      })
    } finally {
      await server.close()
    }
  })
})

configureTestRuntimeMetadata()
describe('real ACP / RPC / Runtime approval wiring', () => {
  type WiringRpcResponse = {
    status: number
    body: {
      result?: { ok?: boolean; status?: string; bound?: { runtimeId: string } }
      error?: unknown
    }
  }
  type WiringHarness = {
    root: string
    state: {
      profile: PermissionProfileId
      unattended: boolean
      prompt: string
      strategy: 'native' | 'conservative'
      cancelled: boolean
    }
    service: NotebookRuntimeService
    context: AcpPermissionContext
    server: NotebookLocalRpcServer
    emitted: AcpPermissionRequest[]
    runtimes: DiscoveredInterpreter[]
    enabled: Record<string, boolean>
    interpreterPath: string
    execute: Mock<(request: NotebookExecutionRequest) => Promise<NotebookExecutionResult>>
    outer: (
      tool?: string,
      input?: Record<string, unknown>,
      verified?: boolean
    ) => ReturnType<AcpPermissionContext['handleProviderRequest']>
    rpc: (
      method?: string,
      params?: Record<string, unknown>,
      rpcConnection?: NotebookRpcConnection
    ) => Promise<WiringRpcResponse>
    respond: (allow?: boolean) => Promise<void>
    grants: ConversationPermissionGrantStore
    setTurn: () => void
    language: NotebookLanguage
    connection: NotebookRpcConnection
  }
  const disposals: (() => Promise<void>)[] = []
  afterEach(async () => {
    for (const dispose of disposals.splice(0)) await dispose()
  })

  async function harness(
    language: NotebookLanguage = 'python',
    frameworkId: 'opencode' | 'codex' = 'opencode'
  ): Promise<WiringHarness> {
    const root = await mkdtemp(join(tmpdir(), 'notebook-binding-wiring-'))
    const environment = language === 'python' ? 'default-python' : 'default-r'
    const prefix = envPrefix(getRuntimeRoot(root), environment)
    const interpreterPath = language === 'python' ? pythonBin(prefix) : rBin(prefix)
    await mkdir(dirname(interpreterPath), { recursive: true })
    await writeFile(interpreterPath, '')
    writeReadyMarker(getRuntimeRoot(root), DEFAULT_ENV_VERSION, 'ready')
    const state: {
      profile: PermissionProfileId
      unattended: boolean
      prompt: string
      strategy: 'native' | 'conservative'
      cancelled: boolean
    } = {
      strategy: 'conservative',
      cancelled: false,
      profile: 'ask',
      unattended: false,
      prompt: 'prompt-1'
    }
    const runtimes: DiscoveredInterpreter[] = [
      {
        language,
        provenance: 'app-managed',
        envId: interpreterPath,
        interpreterPath,
        condaEnv: environment,
        label: environment,
        runnable: true
      }
    ]
    const enabled: Record<string, boolean> = { [interpreterPath]: true }
    const execute = vi.fn(
      async (request: NotebookExecutionRequest): Promise<NotebookExecutionResult> => ({
        status: 'completed' as const,
        stdout: '',
        stderr: '',
        traceback: '',
        cwdAfter: request.cwd,
        outputs: [],
        kernelDispatched: true
      })
    )
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'project',
      getAgentEnvironmentCreationEnabled: async () => false,
      notebookRuntimeSettings: {
        getSnapshot: async (requested) => ({
          language: requested,
          manualInterpreters: [],
          packageMirror: {},
          runtimeEnablement: { enabled, installAuthorized: {} }
        })
      },
      discoverRuntimes: async (requested) =>
        runtimes.filter((runtime) => runtime.language === requested),
      executorFactory: () => ({ execute, shutdown: async () => ({ reaped: true }) })
    })
    const server = new NotebookLocalRpcServer(service, { transport: 'tcp' })
    const connection = await server.issueSessionConnection(
      'session',
      'project',
      'root-frame-session',
      true,
      service.createExecutionIntent({ projectId: 'project', sessionId: 'session' })
    )
    const setTurn = (): void =>
      server.setArtifactTurnBinding('session', {
        ownerExecutionId: state.prompt,
        projectId: 'project',
        provenanceContext: {
          rootFrameId: 'actual-random-root-frame',
          agentFrameId: 'actual-random-root-frame',
          messageBranchId: 'branch',
          runtimeSegmentId: 'segment',
          promptMessageId: state.prompt
        }
      })
    setTurn()
    const emitted: AcpPermissionRequest[] = []
    const grants = new ConversationPermissionGrantStore()
    const context = new AcpPermissionContext({
      emitPermissionRequest: (request) => emitted.push(request),
      conversationGrants: grants,
      routing: {
        resolveAppSessionId: (id) => id,
        sessionSnapshot: () => ({
          cwd: root,
          frameworkId,
          permissionProfile: { selectedProfile: state.profile, autoReviewStrategy: state.strategy }
        }),
        hasActivePrimarySession: () => true,
        capturePrompt: () => ({
          sequence: 1,
          promptMessageId: state.prompt,
          permissionPrompts: state.unattended ? 'none' : undefined,
          isCancellationAccepted: () => state.cancelled
        }),
        permissionPromptsForSession: () => (state.unattended ? 'none' : undefined),
        currentInteractionSequence: () => 1,
        mcpServerNamesFor: () => ['open-science-notebook'],
        reviewerContextFor: () => undefined,
        resolveReviewerPermission: () => undefined,
        currentFramework: () => getAgentFramework(frameworkId),
        resolveProjectId: () => 'project',
        canOwnRuntimeBindingDecision: async (request) => {
          const trusted = server.runtimeBindingAdmissionRequest(request)
          return trusted ? service.canOwnRuntimeBindingDecision(trusted) : false
        },
        authorizeRuntimeBindingAdmission: (admission) =>
          server.authorizeRuntimeBindingAdmission(admission)
      }
    })
    bindNotebookApprovals(
      service,
      () =>
        ({
          permissionProfileForApproval: () => state.profile,
          requestAppApproval: (input: Parameters<AcpPermissionContext['requestAppApproval']>[0]) =>
            context.requestAppApproval(input),
          pendingNotebookReviews: (sessionId: string) => context.pendingNotebookReviews(sessionId)
        }) as unknown as Pick<
          AcpRuntimeCoordinator,
          'permissionProfileForApproval' | 'requestAppApproval' | 'pendingNotebookReviews'
        >
    )
    let call = 0
    const outer = async (
      tool = 'notebook_bind_runtime',
      input: Record<string, unknown> = { language, runtimeId: interpreterPath },
      verified = true
    ): ReturnType<AcpPermissionContext['handleProviderRequest']> => {
      const toolCallId = `tool-${++call}`
      const title =
        frameworkId === 'codex'
          ? `mcp.open-science-notebook.${tool}`
          : `open_science_notebook_${tool}`
      if (verified)
        context.observeProviderUpdate({
          sessionId: 'session',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId,
            title,
            kind: 'other',
            status: 'pending',
            rawInput:
              frameworkId === 'codex'
                ? { server: 'open-science-notebook', tool, arguments: input }
                : input,
            _meta: frameworkId === 'codex' ? { is_mcp_tool_call: true } : { toolName: title }
          }
        })
      const request: RequestPermissionRequest = {
        sessionId: 'session',
        toolCall: { toolCallId, title, kind: 'other', status: 'pending', rawInput: input },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Deny', kind: 'reject_once' }
        ],
        ...(frameworkId === 'codex' ? { _meta: { is_mcp_tool_approval: true } } : {})
      }
      return context.handleProviderRequest(request)
    }
    const rpc = async (
      method = 'bindRuntime',
      params: Record<string, unknown> = { language, runtimeId: interpreterPath },
      rpcConnection: NotebookRpcConnection = connection
    ): Promise<WiringRpcResponse> => {
      const response = await fetchLocalRpc(
        rpcConnection,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${rpcConnection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            method,
            params: { sessionId: 'session', workspaceCwd: root, ...params }
          })
        },
        'Notebook binding wiring test'
      )
      return {
        status: response.status,
        body: (await response.json()) as {
          result?: { ok?: boolean; status?: string; bound?: { runtimeId: string } }
          error?: unknown
        }
      }
    }
    const respond = async (allow = true): Promise<void> => {
      await vi.waitFor(() => expect(context.getPendingRequests()).toHaveLength(1))
      const request = context.getPendingRequests()[0]
      await context.respondToPermission(
        {
          requestId: request.requestId,
          optionId: request.options.find(
            (option) => option.kind === (allow ? 'allow_once' : 'reject_once')
          )!.optionId
        },
        HUMAN_PERMISSION_ACTION_ORIGIN
      )
    }
    disposals.push(async () => {
      context.dispose()
      await server.close()
      await service.shutdownAll()
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
    })
    return {
      root,
      state,
      service,
      context,
      server,
      emitted,
      runtimes,
      enabled,
      interpreterPath,
      execute,
      outer,
      rpc,
      respond,
      grants,
      setTurn,
      language,
      connection
    }
  }

  it.each(['python', 'r'] as const)(
    'asks exactly once for %s despite an existing tool grant, then reuses binding',
    async (language) => {
      const h = await harness(language)
      h.grants.remember('session', 'mcp:open-science-notebook/notebook_bind_runtime')
      await expect(h.outer()).resolves.toMatchObject({ outcome: { outcome: 'selected' } })
      expect(h.emitted).toHaveLength(0)
      const pending = h.rpc()
      await vi.waitFor(() => expect(h.emitted).toHaveLength(1))
      const scope = { projectId: 'project', sessionId: 'session', promptMessageId: h.state.prompt }
      expect(await h.service.inspectTaskExecution(scope)).toMatchObject({
        status: 'waiting_for_user',
        reasonCode: 'notebook_runtime_review_required',
        language,
        messageBranchId: 'branch',
        kernelDispatched: false,
        next: {
          action: 'review_notebook_runtime_in_app',
          message: expect.stringContaining('get_setup_status')
        }
      })
      expect(
        (
          await h.service.listRuntimes({
            sessionId: 'session',
            projectId: 'project',
            workspaceCwd: h.root
          })
        ).bindings[language]
      ).toBeUndefined()
      expect(h.execute).not.toHaveBeenCalled()
      await h.respond()
      const bound = await pending
      expect(bound.body.result?.bound?.runtimeId, JSON.stringify(bound)).toBe(h.interpreterPath)
      expect((await h.service.inspectTaskExecution(scope)).status).toBe('unconfirmed')
      await h.outer()
      expect((await h.rpc()).body.result?.bound?.runtimeId).toBe(h.interpreterPath)
      expect(h.emitted).toHaveLength(1)
    }
  )

  it.each(['python', 'r'] as const)(
    'reuses %s without an outer card when matching provider observation arrives after permission',
    async (language) => {
      const h = await harness(language)
      h.state.profile = 'auto'
      await h.outer()
      expect((await h.rpc()).body.result?.bound?.runtimeId).toBe(h.interpreterPath)
      h.state.profile = 'ask'
      let released = false
      const permission = h.outer('notebook_bind_runtime', undefined, false).then((response) => {
        released = true
        return response
      })
      const title = 'open_science_notebook_notebook_bind_runtime'
      h.context.observeProviderUpdate({
        sessionId: 'session',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tool-2',
          title,
          kind: 'other',
          status: 'pending',
          rawInput: { language, runtimeId: h.interpreterPath },
          _meta: { toolName: title }
        }
      })
      await vi.waitFor(() => expect(released || h.emitted.length > 0).toBe(true))
      expect(h.emitted).toHaveLength(0)
      await expect(permission).resolves.toEqual({
        outcome: { outcome: 'selected', optionId: 'allow-once' }
      })
      expect((await h.rpc()).body.result?.bound?.runtimeId).toBe(h.interpreterPath)
      expect(h.emitted).toHaveLength(0)
      expect(h.execute).not.toHaveBeenCalled()
    }
  )

  it.each(['python', 'r'] as const)(
    'Auto handles %s with native and conservative provider paths',
    async (language) => {
      for (const framework of ['codex', 'opencode'] as const)
        for (const hasOuter of [false, true]) {
          const h = await harness(language, framework)
          h.state.profile = 'auto'
          h.state.strategy = hasOuter ? 'conservative' : 'native'
          h.state.unattended = true
          if (hasOuter) await h.outer()
          const bound = await h.rpc()
          expect(bound.body.result?.bound?.runtimeId, JSON.stringify(bound)).toBe(h.interpreterPath)
          expect(h.emitted).toHaveLength(0)
        }
    }
  )

  it.each(['python', 'r'] as const)(
    'Ask unattended %s denies without publishing or hanging, including no outer callback',
    async (language) => {
      for (const hasOuter of [false, true]) {
        const h = await harness(language)
        h.state.unattended = true
        if (hasOuter) await h.outer()
        expect((await h.rpc()).body.result?.ok).toBe(false)
        expect(h.emitted).toHaveLength(0)
        expect(h.context.getPendingRequests()).toEqual([])
      }
    }
  )

  it('reads Auto → Ask at the final decision and retains an Ask card through Ask → Auto', async () => {
    const h = await harness()
    h.state.profile = 'auto'
    await h.outer()
    h.state.profile = 'ask'
    const pending = h.rpc()
    await vi.waitFor(() => expect(h.emitted).toHaveLength(1))
    h.state.profile = 'auto'
    expect(h.context.getPendingRequests()).toHaveLength(1)
    await h.respond(false)
    expect((await pending).body.result?.ok).toBe(false)
    await h.outer()
    expect((await h.rpc()).body.result?.bound?.runtimeId).toBe(h.interpreterPath)
    expect(h.emitted).toHaveLength(1)
  })

  it('fails closed when trusted default ownership changes after handoff', async () => {
    const h = await harness()
    h.state.profile = 'auto'
    await h.outer()
    h.runtimes[0] = { ...h.runtimes[0], provenance: 'user-own', condaEnv: undefined }
    const response = await h.rpc()
    expect(response.body.result?.ok, JSON.stringify(response)).toBe(false)
    expect(h.emitted).toHaveLength(0)
  })

  it('keeps explicit sole External and Agent-created managed bindings on the existing outer policy', async () => {
    for (const provenance of ['user-own', 'agent-created'] as const) {
      const h = await harness()
      h.state.profile = 'auto'
      h.runtimes[0] = { ...h.runtimes[0], provenance }
      const outer = h.outer()
      await h.respond()
      expect(h.emitted).toHaveLength(1)
      await outer
      expect((await h.rpc()).body.result?.bound?.runtimeId).toBe(h.interpreterPath)
      expect(h.emitted).toHaveLength(1)
    }
  })

  it('does not trust a forged binding tool title or execution handoff flag', async () => {
    const h = await harness()
    const pending = h.outer(
      'notebook_bind_runtime',
      { language: 'python', runtimeId: h.interpreterPath, notebookHostAdmission: true },
      false
    )
    expect(h.context.snapshot().sessions.session?.pendingWaiters).toBe(1)
    // A complete but unobserved binding call now exhausts the existing correlation window first.
    await vi.waitFor(() => expect(h.context.getPendingRequests()).toHaveLength(1), {
      timeout: 2_000
    })
    await h.respond(false)
    await expect(pending).resolves.toMatchObject({
      outcome: { outcome: 'selected', optionId: 'reject-once' }
    })
    expect(h.emitted).toHaveLength(1)
  })

  it('does not let source=user or an approved default environment discharge dangerous-code approval', async () => {
    const h = await harness()
    h.state.profile = 'auto'
    await h.outer()
    expect((await h.rpc()).body.result?.bound?.runtimeId).toBe(h.interpreterPath)
    const pending = h.rpc('execute', {
      source: 'user',
      language: 'python',
      code: 'import os\nos.unlink("target.txt")'
    })
    await vi.waitFor(() => expect(h.emitted).toHaveLength(1))
    expect(h.emitted[0].rawInput).toHaveProperty('notebookCodeRisk')
    await h.respond(false)
    await pending
    expect(h.execute).not.toHaveBeenCalled()
  })

  it('rejects a receipt for another target or prompt instead of transferring its authority', async () => {
    const h = await harness()
    await h.outer()
    expect((await h.rpc('bindRuntime', { language: 'python', runtimeId: 'other' })).status).toBe(
      409
    )
    h.state.prompt = 'prompt-2'
    h.setTurn()
    h.state.profile = 'auto'
    expect((await h.rpc()).body.result?.bound?.runtimeId).toBe(h.interpreterPath)
    expect(h.emitted).toHaveLength(0)
  })
  it('isolates child receipts by authenticated Frame and Attempt and resolves classifier lane from the capability', async () => {
    const h = await harness()
    const createChild = (
      frame: string
    ): ReturnType<NotebookLocalRpcServer['issueDelegatedNotebookConnection']> =>
      h.server.issueDelegatedNotebookConnection({
        sessionId: 'session',
        projectId: 'project',
        rootFrameId: 'actual-random-root-frame',
        agentFrameId: frame,
        attemptId: `attempt-${frame}`,
        messageBranchId: `branch-${frame}`,
        runtimeSegmentId: 'segment',
        promptMessageId: `prompt-${frame}`,
        workspaceCwd: h.root,
        executionIntent: notebookExecutionIntent(h.connection),
        isAttemptWritable: () => true
      })
    const child = await createChild('child')
    const sibling = await createChild('sibling')
    const request = h.server.runtimeBindingAdmissionRequest(
      {
        sessionId: 'provider-local-session',
        workspaceCwd: '/forged',
        language: 'python',
        runtimeId: h.interpreterPath
      },
      child
    )
    expect(request).toMatchObject({
      sessionId: 'session',
      projectId: 'project',
      workspaceCwd: h.root,
      delegatedWorkAttemptId: 'attempt-child',
      provenanceContext: { agentFrameId: 'child', promptMessageId: 'prompt-child' }
    })
    expect(await h.service.canOwnRuntimeBindingDecision(request!)).toBe(true)
    expect(
      h.server.authorizeRuntimeBindingAdmission(
        {
          sessionId: 'provider-local-session',
          toolCallId: 'child-tool',
          promptMessageId: 'prompt-child',
          language: 'python',
          runtimeId: h.interpreterPath
        },
        child
      )
    ).toBe(true)
    const bindings = vi.spyOn(h.service, 'bindRuntime')
    h.state.prompt = 'root-replacement'
    h.setTurn()
    h.state.profile = 'full'
    expect((await h.rpc()).body.result?.bound?.runtimeId).toBe(h.interpreterPath)
    expect(bindings.mock.calls.at(-1)?.[2]).toBeUndefined()
    expect(
      (await h.rpc('bindRuntime', { language: 'python', runtimeId: h.interpreterPath }, sibling))
        .body.result?.bound?.runtimeId
    ).toBe(h.interpreterPath)
    expect(bindings.mock.calls.at(-1)?.[2]).toBeUndefined()
    h.state.profile = 'ask'
    const pending = h.rpc(
      'bindRuntime',
      { language: 'python', runtimeId: h.interpreterPath },
      child
    )
    await h.respond()
    expect((await pending).body.result?.bound?.runtimeId).toBe(h.interpreterPath)
    expect(bindings.mock.calls.at(-1)?.[2]).toEqual({ requireHostDecision: true })
    await child.revoke()
    await sibling.revoke()
  })

  it('does not reject another language because Python has a pending binding handoff', async () => {
    const h = await harness()
    await h.outer()
    const bindings = vi.spyOn(h.service, 'bindRuntime')
    const externalR = join(h.root, 'external-r')
    await writeFile(externalR, '')
    h.runtimes.push({
      language: 'r',
      provenance: 'user-own',
      envId: externalR,
      interpreterPath: externalR,
      label: 'External R',
      runnable: true
    })
    h.enabled[externalR] = true
    const outerR = h.outer('notebook_bind_runtime', { language: 'r', runtimeId: externalR })
    await h.respond()
    await outerR
    const other = await h.rpc('bindRuntime', { language: 'r', runtimeId: externalR })
    expect(other.status).toBe(200)
    expect(other.body.result?.bound?.runtimeId).toBe(externalR)
    expect(bindings.mock.calls.at(-1)?.[2]).toBeUndefined()
    const python = h.rpc()
    await h.respond()
    expect((await python).body.result?.bound?.runtimeId).toBe(h.interpreterPath)
  })

  it('cancels classification when the original prompt is cancelled or replaced before receipt registration', async () => {
    for (const cancelled of [true, false]) {
      const h = await harness()
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const classify = h.service.canOwnRuntimeBindingDecision.bind(h.service)
      vi.spyOn(h.service, 'canOwnRuntimeBindingDecision').mockImplementation(async (request) => {
        await gate
        return classify(request)
      })
      const pending = h.outer()
      await vi.waitFor(() => expect(h.service.canOwnRuntimeBindingDecision).toHaveBeenCalled())
      h.state.cancelled = cancelled
      if (!cancelled) {
        h.state.prompt = 'replacement'
        h.setTurn()
      }
      release()
      expect(await pending).toMatchObject({ outcome: { outcome: 'cancelled' } })
      expect(h.emitted).toHaveLength(0)
    }
  })
  it.each(['bindRuntime', 'execute'] as const)(
    'keeps delegated Ask %s noninteractive when its parent is interactive',
    async (method) => {
      const h = await harness()
      const child = await h.server.issueDelegatedNotebookConnection({
        sessionId: 'session',
        projectId: 'project',
        rootFrameId: 'actual-random-root-frame',
        agentFrameId: 'child-none',
        attemptId: 'attempt-none',
        messageBranchId: 'branch-child',
        runtimeSegmentId: 'segment',
        promptMessageId: 'child-prompt',
        workspaceCwd: h.root,
        executionIntent: notebookExecutionIntent(h.connection),
        permissionPrompts: 'none',
        isAttemptWritable: () => true
      })
      const result = await h.rpc(
        method,
        method === 'execute'
          ? { language: 'python', code: 'print(1)' }
          : { language: 'python', runtimeId: h.interpreterPath },
        child
      )
      expect(result.status).toBe(method === 'bindRuntime' ? 200 : 500)
      if (method === 'bindRuntime') expect(result.body.result?.ok).toBe(false)
      expect(h.emitted).toHaveLength(0)
      expect(h.context.getPendingRequests()).toEqual([])
      expect(h.execute).not.toHaveBeenCalled()
      await child.revoke()
    }
  )

  it('cancels a waiting child binding before lane shutdown and ignores a late approval', async () => {
    const h = await harness()
    const child = await h.server.issueDelegatedNotebookConnection({
      sessionId: 'session',
      projectId: 'project',
      rootFrameId: 'actual-random-root-frame',
      agentFrameId: 'child-cancel',
      attemptId: 'attempt-cancel',
      messageBranchId: 'branch-child',
      runtimeSegmentId: 'segment',
      promptMessageId: 'child-prompt',
      workspaceCwd: h.root,
      executionIntent: notebookExecutionIntent(h.connection),
      isAttemptWritable: () => true
    })
    const pending = h.rpc(
      'bindRuntime',
      { language: 'python', runtimeId: h.interpreterPath },
      child
    )
    await vi.waitFor(() => expect(h.context.getPendingRequests()).toHaveLength(1))
    const approval = h.context.getPendingRequests()[0]
    await child.revoke()
    await pending
    expect(h.context.getPendingRequests()).toEqual([])
    expect(
      await h.context.respondToPermission(
        {
          requestId: approval.requestId,
          optionId: approval.options.find((option) => option.kind === 'allow_once')!.optionId
        },
        HUMAN_PERMISSION_ACTION_ORIGIN
      )
    ).toBe(false)
    const childRequest = {
      sessionId: 'session',
      projectId: 'project',
      workspaceCwd: h.root,
      provenanceContext: {
        rootFrameId: 'actual-random-root-frame',
        agentFrameId: 'child-cancel',
        messageBranchId: 'branch-child',
        runtimeSegmentId: 'segment',
        promptMessageId: 'child-prompt'
      },
      delegatedWorkAttemptId: 'attempt-cancel'
    }
    expect((await h.service.listRuntimes(childRequest)).bindings.python).toBeUndefined()
  })

  it('does not allow source=user to bypass the zero-candidate creation restriction', async () => {
    const h = await harness()
    h.state.profile = 'auto'
    h.runtimes.splice(0)
    await rm(getRuntimeRoot(h.root), { recursive: true, force: true })
    const provisioner = { provisionPython: vi.fn(), provisionR: vi.fn() }
    h.service.setDefaultEnvProvisioner(provisioner as never)
    await h.rpc('execute', { source: 'user', language: 'python', code: 'print(1)' })
    expect(h.execute).not.toHaveBeenCalled()
    expect(provisioner.provisionPython).not.toHaveBeenCalled()
    expect(h.emitted).toHaveLength(0)
  })
})

it('rejects research generation through a conversation Artifact capability', async () => {
  const root = await createStorageRoot()
  const runtime = new NotebookRuntimeService({
    memoryPolicy: healthyNotebookMemoryPolicy(),
    configRoot: root,
    dataRoot: root,
    projectId: 'project-1',
    repository: new NotebookRunRepository(root)
  })
  const server = new NotebookLocalRpcServer(runtime, { transport: 'tcp' })
  const connection = await server.ensureStarted()
  const token = server.issueArtifactRunCapability(artifactCapabilityBinding)
  try {
    const response = await fetch(connection.endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'researchVideoGenerate', params: { specPath: 'video.json' } })
    })
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      error: 'Unknown notebook RPC method: researchVideoGenerate'
    })
  } finally {
    await server.close()
  }
})

describe('manual kernel feedback transport', () => {
  it('uses the authenticated session for feedback on success and failure', async () => {
    const event = {
      id: 'event',
      instanceId: 'kernel',
      projectId: 'p1',
      sessionId: 's1',
      kind: 'python',
      requestedAt: 1,
      comment: 'Use smaller batches',
      status: 'stopped'
    }
    const state = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error('Kernel stopped'))
    const manualKernelTerminations = vi.fn(() => [event])
    const server = new NotebookLocalRpcServer({ state, manualKernelTerminations } as never, {
      transport: 'tcp'
    })
    try {
      const connection = await server.issueSessionConnection('s1', 'p1', 'root')
      for (const expected of [200, 500]) {
        const response = await fetchLocalRpc(
          connection,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${connection.token}`,
              'content-type': 'application/json'
            },
            body: JSON.stringify({
              method: 'state',
              params: { sessionId: 's1', projectId: 'p1', workspaceCwd: '/workspace' }
            })
          },
          'manual kernel feedback test'
        )
        const body = await response.json()
        expect(response.status, JSON.stringify(body)).toBe(expected)
        expect(body).toMatchObject({ manualKernelTerminations: [event] })
      }
      expect(manualKernelTerminations).toHaveBeenCalledWith('p1', 's1')
      expect(manualKernelTerminations).not.toHaveBeenCalledWith('forged', 'forged')
    } finally {
      await server.close()
    }
  })
})
