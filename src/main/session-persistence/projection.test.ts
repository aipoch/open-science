import { initDataRoot } from '../storage-root'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import type { AcpPromptRequest } from '../../shared/acp'
import { createAcpHandlerWorkflows } from '../acp/handler-workflows'
import { composerSend, withDesktopComposerCaller } from '../acp/prompt-preparation-owner'
import { withNotebookUserOperation } from '../notebook/execution-intent'
import { RuntimeSessionOwner } from './runtime-session-owner'
import { SessionPersistenceStateOwner } from './state-owner'

import { Prisma, type PrismaClient } from '@prisma/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const transactionError = vi.hoisted(() => vi.fn())
vi.mock('@aipoch/diagnostics/node', async (importOriginal) => {
  const original = await importOriginal<typeof import('@aipoch/diagnostics/node')>()
  return {
    ...original,
    createLogger: (scope: string) => ({ ...original.createLogger(scope), error: transactionError })
  }
})

vi.mock('electron', () => ({
  app: { getPath: () => '/home/user', isPackaged: true }
}))

import {
  createSessionFile,
  materializeSessionConversationGraph,
  MAX_PERSISTED_SESSION_BYTES,
  SESSION_SIZE_LIMIT_ERROR_CODE,
  type LoadAllSessionsResult,
  type PersistedChatSession
} from '../../shared/session-persistence'
import {
  createLinearConversationGraph,
  getActiveConversationContext,
  resolveActiveConversationMessages,
  forkEditedConversationMessage,
  synchronizeActiveConversationMessages
} from '../../shared/conversation-graph'
import { createProjectDbClient, migrateApplicationDatabase } from '../projects/prisma-client'
import { ProjectRepository } from '../projects/repository'
import { buildSessionProjection, SessionProjectionRepository } from './projection'
import { SessionAuxiliaryTurnUsageRecorder } from './auxiliary-turn-usage'
import { loadSessionMutationAuthority, SessionRepository } from './repository'
import { sessionJournalPath, SessionJournalStore } from './journal'
import { encodeSessionDataPaths } from './session-data-paths'
import { ComputeJobOperationRepository } from '../compute/compute-job-operation-repository'
import type { SessionLoadDiagnostic } from './repository'

const readLogicalSessionText = async (path: string): Promise<string> => {
  const stored = await new SessionJournalStore({ maxBytes: MAX_PERSISTED_SESSION_BYTES }).read(path)
  if (!stored) throw new Error(`Missing test Session: ${path}`)
  return JSON.stringify(stored.document)
}

const restoreLegacyJsonFixture = async (path: string): Promise<void> => {
  const value = await readLogicalSessionText(path)
  for (const file of (
    await new SessionJournalStore({ maxBytes: MAX_PERSISTED_SESSION_BYTES }).inspectStorage(path)
  ).paths)
    await rm(file)
  await writeFile(path, value)
}

const readTemporarySession = async (temporaryPath: string): Promise<PersistedChatSession> => {
  const initial = JSON.parse((await readFile(temporaryPath, 'utf8')).trim())
  return initial.document.session
}

const createDeferred = <Value>(): {
  promise: Promise<Value>
  resolve: (value: Value) => void
} => {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>((innerResolve) => {
    resolve = innerResolve
  })
  return { promise, resolve }
}

const session = (id: string, createdAt = 100): PersistedChatSession => ({
  id,
  projectId: 'project-1',
  title: `Session ${id}`,
  cwd: '/workspace',
  status: 'idle',
  messages: [
    {
      id: `${id}-run`,
      role: 'user',
      content: 'Run',
      status: 'complete',
      eventIds: [],
      artifactIds: [`${id}-artifact`],
      createdAt: createdAt + 1,
      updatedAt: createdAt + 1
    },
    {
      id: `${id}-usage`,
      role: 'agent',
      content: 'Done',
      status: 'complete',
      eventIds: [],
      turnUsage: {
        inputTokens: 10,
        cacheTokens: 4,
        cachedReadTokens: 3,
        cachedWriteTokens: 1,
        outputTokens: 3,
        turnCount: 2
      },
      modelCallUsage: [
        {
          id: `${id}-usage:model-call:0`,
          index: 0,
          sourceInvocationId: 'provider-call-1',
          inputTokens: 6,
          cacheTokens: 3,
          cachedReadTokens: 2,
          cachedWriteTokens: 1,
          outputTokens: 1,
          contextUsedTokens: 9,
          contextWindowSize: 128_000
        },
        {
          id: `${id}-usage:model-call:1`,
          index: 1,
          sourceInvocationId: 'provider-call-2',
          inputTokens: 4,
          cacheTokens: 1,
          cachedReadTokens: 1,
          cachedWriteTokens: 0,
          outputTokens: 2,
          contextUsedTokens: 5,
          contextWindowSize: 128_000
        }
      ],
      createdAt: createdAt + 2,
      updatedAt: createdAt + 3,
      completedAt: createdAt + 4
    }
  ],
  agentFrameworkId: 'opencode',
  agentBackendId: 'opencode-backend',
  agentModel: 'gpt-5',
  artifacts: [
    {
      id: `${id}-artifact`,
      kind: 'managed-file',
      path: `${id}.md`
    }
  ],
  createdAt,
  updatedAt: createdAt + 5
})

const sessionWithInvalidProjection = (id: string, createdAt = 100): PersistedChatSession => {
  return { ...session(id, createdAt), updatedAt: Number.MAX_VALUE }
}

const removeStorageRoot = async (root: string): Promise<void> => {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await rm(root, { recursive: true, force: true })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if ((code !== 'EBUSY' && code !== 'EPERM') || attempt === 7) throw error
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)))
    }
  }
}

it.each(['running', 'waiting-permission', 'waiting-for-user', 'waiting-plan-approval'] as const)(
  'presents imported %s history without scheduling startup recovery',
  (status) => {
    const historical: PersistedChatSession = {
      ...session('imported'),
      status,
      packageOrigin: {
        importId: 'import-1',
        sourceProjectId: 'source-project',
        sourceSessionId: 'source-session',
        importedAt: 1,
        manifestChecksum: 'a'.repeat(64)
      },
      activeRun: { promptMessageId: 'imported-run', startedAt: 1 }
    }
    historical.artifacts![0].path = '.pending/result.md'
    const before = structuredClone(historical)
    expect(buildSessionProjection(historical).summary).toMatchObject({
      status,
      presentedStatus: 'idle',
      needsStartupRecovery: false,
      presentedActivityAt: historical.updatedAt
    })
    expect(historical).toEqual(before)
  }
)

describe('Session projection', () => {
  let client: PrismaClient | undefined
  let storageRoot: string | undefined

  afterEach(async () => {
    await client?.$disconnect()
    client = undefined
    if (storageRoot) await removeStorageRoot(storageRoot)
    storageRoot = undefined
  })

  describe('ordinary send begin-turn recovery', { timeout: 60_000 }, () => {
    type Fault =
      | 'prepare-expired'
      | 'real-prepare-expired'
      | 'cancel-prepare-expired'
      | 'derived-expired'
      | 'prepare-uncertain'
      | 'cancel'
    const openSend = async (): Promise<{
      revision: number
      authority: () => Promise<PersistedChatSession>
      repository: SessionRepository
      start: () => ReturnType<ReturnType<typeof createAcpHandlerWorkflows>['sendPrompt']>
      retry: (
        token: string
      ) => ReturnType<ReturnType<typeof createAcpHandlerWorkflows>['sendPrompt']>
      dispatch: ReturnType<typeof vi.fn>
      failures: Fault[]
      attempts: string[]
      scope: { projectId: string; sessionId: string; promptMessageId: string }
    }> => {
      const projectId = 'project-1'
      const sessionId = 'send-expiry'
      const promptMessageId = 'user-message'
      const preparationId = 'preparation-1'
      const scope = { projectId, sessionId, promptMessageId }
      storageRoot = await mkdtemp(join(tmpdir(), 'open-science-send-expiry-'))
      initDataRoot(storageRoot)
      client = createProjectDbClient(storageRoot)
      await migrateApplicationDatabase(client)
      await client.project.create({ data: { id: projectId, name: 'Project' } })
      const startedAt = 2
      const upload = {
        id: 'upload-1',
        versionId: 'version-1',
        sessionId,
        name: 'draft.txt',
        originalName: 'draft.txt',
        mimeType: 'text/plain',
        path: '/workspace/draft.txt',
        size: 7
      }
      const source = materializeSessionConversationGraph({
        id: sessionId,
        projectId,
        cwd: '/workspace',
        title: 'Send expiry',
        runtimeTranscriptOwner: 'main',
        createdAt: 1,
        updatedAt: startedAt,
        status: 'running',
        activeRun: { promptMessageId, startedAt },
        promptPreparation: {
          id: preparationId,
          ...scope,
          mode: 'new',
          preparedAt: 1,
          runStartedAt: startedAt,
          previousState: { status: 'idle' },
          expectedState: { status: 'running' }
        },
        messages: [
          {
            id: promptMessageId,
            role: 'user',
            content: 'Read the draft',
            status: 'complete',
            eventIds: [],
            createdAt: startedAt,
            updatedAt: startedAt,
            uploads: [upload]
          }
        ]
      })
      const provenanceContext = getActiveConversationContext(
        source.conversationGraph!,
        promptMessageId
      )
      const failures: Fault[] = []
      const attempts: string[] = []
      const abort = new AbortController()
      const dispatch = vi.fn()
      const extended = client.$extends({
        query: {
          pendingSessionReconciliation: {
            async upsert({ args, query }) {
              const row = await query(args)
              attempts.push('prepare')
              if (failures[0] === 'prepare-uncertain') {
                failures.shift()
                throw new Prisma.PrismaClientKnownRequestError('Transaction is already closed.', {
                  code: 'P2028',
                  clientVersion: 'test'
                })
              }
              if (failures[0] === 'cancel') {
                failures.shift()
                abort.abort()
              } else if (failures[0] === 'real-prepare-expired') {
                failures.shift()
                await delay(220)
              }
              return row
            },
            async deleteMany({ args, query }) {
              const result = await query(args)
              if (failures[0] === 'derived-expired') {
                failures.shift()
                await delay(220)
              }
              return result
            }
          }
        }
      })
      const transaction = <Value>(
        work: (tx: Prisma.TransactionClient) => Promise<Value>,
        options?: { maxWait: number; timeout: number }
      ): Promise<Value> => {
        if (!options) return extended.$transaction(work as never) as Promise<Value>
        expect(options).toEqual({ maxWait: 30_000, timeout: 10_000 })
        // Inject only after prepare has completed. Throwing here rolls SQLite back while
        // keeping repeated retries independent of Prisma's retention of closed transactions.
        const fault = failures[0]
        if (fault === 'prepare-expired' || fault === 'cancel-prepare-expired') {
          return extended.$transaction(async (tx) => {
            await work(tx as Prisma.TransactionClient)
            failures.shift()
            if (fault === 'cancel-prepare-expired') abort.abort()
            expect(dispatch).not.toHaveBeenCalled()
            throw new Prisma.PrismaClientKnownRequestError(
              'A commit cannot be executed on an expired transaction.',
              { code: 'P2028', clientVersion: 'test' }
            )
          }, options)
        }
        // Keep real Prisma/SQLite commit behavior while shortening deliberately expired test
        // transactions only. Production, and fixture setup, retain the normal timeout.
        return extended.$transaction((tx) => work(tx as Prisma.TransactionClient), {
          ...options,
          ...(fault === 'real-prepare-expired' || fault === 'derived-expired'
            ? { timeout: 150 }
            : {})
        })
      }
      const shortened = new Proxy(extended, {
        get(target, key, receiver) {
          return key === '$transaction' ? transaction : Reflect.get(target, key, receiver)
        }
      }) as unknown as PrismaClient
      const projection = new SessionProjectionRepository(async () => shortened)
      const repository = new SessionRepository(storageRoot, {}, projection)
      const saved = await repository.saveSession(source)
      attempts.length = 0
      const authority = async (): Promise<PersistedChatSession> => {
        const result = await loadSessionMutationAuthority(repository, projectId, sessionId)
        if (result.status !== 'found') throw new Error('Fixture authority is missing.')
        return result.session
      }
      const state = new SessionPersistenceStateOwner({
        repository,
        fileIndex: { syncSession: vi.fn(async () => []) },
        assertMutable: vi.fn(),
        notifyFilesChanged: vi.fn(),
        notifyRuntimeContextSessionUpdated: vi.fn(),
        log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
      })
      const owner = new RuntimeSessionOwner({
        loadSession: authority,
        mutateSession: (turn, mutate, options) => state.mutateRuntimeSession(turn, mutate, options),
        finalizeArtifacts: vi.fn(async () => [])
      })
      let sequence = 0
      const runtime = {
        startPrompt: async (request: AcpPromptRequest): Promise<void> => {
          const send = composerSend(request)!
          const turn = { ...scope, ...provenanceContext, executionId: `execution-${++sequence}` }
          await owner.begin(turn, {}, undefined, {
            assertCurrent: send.assertCallerCurrent,
            retryRevision: send.retryRevision,
            retryPreparationId: send.retryPreparationId
          })
          await owner.assertSendDispatchCurrent(turn)
          send.assertCallerCurrent()
          dispatch(request)
        },
        getState: () => ({ revision: 1 })
      } as unknown as Parameters<typeof createAcpHandlerWorkflows>[0]
      const workflows = createAcpHandlerWorkflows(runtime, {} as never)
      const operation = { assertCurrent: () => abort.signal.throwIfAborted() }
      return {
        revision: saved.revision!,
        authority,
        repository,
        scope,
        attempts,
        failures,
        dispatch,
        start: () =>
          workflows.sendPrompt(
            withNotebookUserOperation(
              withDesktopComposerCaller({
                recoverPreparation: true,
                sendAttempt: { sendAttemptId: 'send-1', promptMessageId },
                sessionId,
                provenanceContext,
                text: 'Read the draft',
                attachments: [upload]
              }),
              operation
            )
          ),
        retry: (token) =>
          workflows.continueInterruptedTurn(
            withNotebookUserOperation(
              {
                ...scope,
                preparationRetryToken: token
              },
              operation
            )
          )
      }
    }

    it('rolls back a real expired commit and admits one execution inside the same save', async () => {
      const h = await openSend()
      await client!.pendingSessionReconciliation.create({
        data: {
          sessionId: h.scope.sessionId,
          projectId: h.scope.projectId,
          operation: 'save',
          markedAt: new Date(1000)
        }
      })
      h.failures.push('real-prepare-expired')
      await expect(h.start()).resolves.not.toHaveProperty('promptPreparationFailure')
      expect(h.attempts).toEqual(['prepare', 'prepare'])
      expect(h.dispatch).toHaveBeenCalledOnce()
      const stored = await h.authority()
      expect(stored.revision).toBe(h.revision + 1)
      expect(stored).not.toHaveProperty('promptPreparation')
      expect(stored.runtimeSessionAdmissions).toEqual([
        expect.objectContaining({
          promptMessageId: h.scope.promptMessageId,
          executionId: 'execution-1'
        })
      ])
      expect(await client!.pendingSessionReconciliation.count()).toBe(0)
    })

    it('retains a usable proof if both original writes and their cleanup expire', async () => {
      const h = await openSend()
      h.failures.push('prepare-expired', 'prepare-expired', 'prepare-expired')
      const initial = (await h.start()).promptPreparationFailure!
      expect(initial).toMatchObject({
        kind: 'prepare-transaction-expired',
        promptMessageId: h.scope.promptMessageId,
        pendingPreparationId: 'preparation-1'
      })
      expect(initial.detail).toContain('A commit cannot be executed on an expired transaction')
      expect(h.attempts).toEqual(['prepare', 'prepare', 'prepare'])
      expect(h.dispatch).not.toHaveBeenCalled()
      expect(await h.authority()).toMatchObject({
        revision: h.revision,
        promptPreparation: { id: 'preparation-1' }
      })
      const retry = await Promise.allSettled([
        h.retry(initial.retryToken),
        h.retry(initial.retryToken)
      ])
      expect(retry.map(({ status }) => status)).toEqual(['fulfilled', 'rejected'])
      expect(h.dispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          text: 'Read the draft',
          attachments: [expect.objectContaining({ versionId: 'version-1' })]
        })
      )
      const stored = await h.authority()
      expect(stored.messages).toHaveLength(1)
      expect(stored).not.toHaveProperty('promptPreparation')
      expect(stored.runtimeSessionAdmissions).toEqual([
        expect.objectContaining({ executionId: 'execution-2' })
      ])
    })

    it('marks a single manual expiry and requires a fresh retry token', async () => {
      const h = await openSend()
      h.failures.push('prepare-expired', 'prepare-expired')
      const initial = (await h.start()).promptPreparationFailure!
      expect(initial.pendingPreparationId).toBeUndefined()
      expect(await h.authority()).toMatchObject({ revision: h.revision + 1, status: 'idle' })
      h.attempts.length = 0
      h.failures.push('prepare-expired')
      const next = (await h.retry(initial.retryToken)).promptPreparationFailure!
      expect(next.retryToken).not.toBe(initial.retryToken)
      expect(h.attempts).toEqual(['prepare'])
      expect(h.dispatch).not.toHaveBeenCalled()
      await expect(h.retry(initial.retryToken)).rejects.toMatchObject({
        code: 'session-revision-conflict'
      })
      await expect(h.retry(next.retryToken)).resolves.not.toHaveProperty('promptPreparationFailure')
      expect(h.dispatch).toHaveBeenCalledOnce()
    })

    it('rejects a stale manual retry if a subsequent save advanced the Session', async () => {
      const h = await openSend()
      h.failures.push('prepare-expired', 'prepare-expired')
      const initial = (await h.start()).promptPreparationFailure!
      const current = await h.authority()
      await h.repository.saveSession({ ...current, title: 'Edited Session' }, current.revision)
      await expect(h.retry(initial.retryToken)).rejects.toThrow(
        'The failed send is no longer current.'
      )
      expect(h.dispatch).not.toHaveBeenCalled()
    })

    it('rejects a manual retry on a subsequently selected Branch', async () => {
      const h = await openSend()
      h.failures.push('prepare-expired', 'prepare-expired')
      const initial = (await h.start()).promptPreparationFailure!
      const current = await h.authority()
      const graph = forkEditedConversationMessage(
        current.conversationGraph!,
        h.scope.promptMessageId,
        'replacement-branch',
        Date.now()
      )
      await h.repository.saveSession(
        {
          ...current,
          conversationGraph: graph,
          messages: resolveActiveConversationMessages(graph)
        },
        current.revision
      )
      await expect(h.retry(initial.retryToken)).rejects.toThrow(
        'The conversation changed before sending.'
      )
      expect(h.dispatch).not.toHaveBeenCalled()
    })

    it.each(['cancel', 'cancel-prepare-expired', 'prepare-uncertain'] as const)(
      'does not retry %s',
      async (fault) => {
        const h = await openSend()
        h.failures.push(fault)
        await expect(h.start()).rejects.toThrow()
        expect(h.attempts).toEqual(['prepare'])
        expect(h.dispatch).not.toHaveBeenCalled()
        const stored = await h.authority()
        expect(stored.revision).toBe(h.revision)
        expect(stored.runtimeSessionAdmissions).toBeUndefined()
      }
    )

    it('dispatches once and reconciles a later SQLite catalog commit expiry', async () => {
      const h = await openSend()
      await h.repository.ensureSessionProjection(() => h.repository.loadAll())
      h.attempts.length = 0
      h.failures.push('derived-expired')
      await expect(h.start()).resolves.not.toHaveProperty('promptPreparationFailure')
      expect(h.attempts).toEqual(['prepare'])
      expect(h.dispatch).toHaveBeenCalledOnce()
      expect(await client!.pendingSessionReconciliation.count()).toBe(1)
      await h.repository.reconcilePendingSessionProjection()
      expect(await client!.pendingSessionReconciliation.count()).toBe(0)
    })
  })

  it.each([
    { entered: false, code: 'P2028' },
    { entered: true, code: 'P2028' },
    { entered: true, code: 'private-query-content' }
  ])(
    'diagnoses transaction failure without content: $entered / $code',
    async ({ entered, code }) => {
      transactionError.mockClear()
      const error = new Prisma.PrismaClientKnownRequestError('private-query-content', {
        code,
        clientVersion: 'test',
        meta: { query: 'private-query-content' }
      })
      const failingClient = {
        $transaction: vi.fn(async (operation: (tx: unknown) => Promise<unknown>) => {
          if (entered) {
            return operation({
              project: {
                findFirst: async () => {
                  throw error
                }
              }
            })
          }
          throw error
        })
      } as unknown as PrismaClient
      const repository = new SessionProjectionRepository(async () => failingClient)
      await expect(repository.prepareSave(session('private-session-id'))).rejects.toBe(error)
      expect(transactionError).toHaveBeenCalledWith('projection transaction failed', {
        errorCategory: 'object',
        transactionStarted: entered,
        admissionMs: expect.any(Number),
        elapsedMs: expect.any(Number),
        ...(code === 'P2028' ? { prismaCode: code } : {})
      })
      expect(JSON.stringify(transactionError.mock.calls)).not.toMatch(/private-/)
    }
  )

  it('preserves retained turn, run, and artifact timestamp semantics', () => {
    const projected = buildSessionProjection(session('session-1'))

    expect(projected.summary).toMatchObject({
      activeMessageCount: 2,
      artifactCount: 1,
      presentedStatus: 'idle'
    })
    expect(projected.runs).toEqual([{ messageId: 'session-1-run', createdAtMs: 101n }])
    expect(projected.turnUsage).toEqual([
      {
        messageId: 'session-1-usage',
        frameworkId: 'opencode',
        providerId: null,
        model: 'gpt-5',
        completedAtMs: 104n,
        inputTokens: 10n,
        cacheTokens: 4n,
        cachedReadTokens: 3n,
        cachedWriteTokens: 1n,
        outputTokens: 3n,
        modelCallCount: 2,
        isRootFrame: true
      }
    ])
    expect(projected.modelCalls).toEqual([
      {
        messageId: 'session-1-usage',
        callId: 'session-1-usage:model-call:0',
        callIndex: 0,
        sourceInvocationId: 'provider-call-1',
        frameworkId: 'opencode',
        providerId: null,
        backendId: 'opencode-backend',
        model: 'gpt-5',
        inputTokens: 6n,
        cacheTokens: 3n,
        cachedReadTokens: 2n,
        cachedWriteTokens: 1n,
        outputTokens: 1n,
        contextUsedTokens: 9n,
        contextWindowSize: 128000n
      },
      {
        messageId: 'session-1-usage',
        callId: 'session-1-usage:model-call:1',
        callIndex: 1,
        sourceInvocationId: 'provider-call-2',
        frameworkId: 'opencode',
        providerId: null,
        backendId: 'opencode-backend',
        model: 'gpt-5',
        inputTokens: 4n,
        cacheTokens: 1n,
        cachedReadTokens: 1n,
        cachedWriteTokens: 0n,
        outputTokens: 2n,
        contextUsedTokens: 5n,
        contextWindowSize: 128000n
      }
    ])
    expect(projected.artifactRefs).toEqual([
      { artifactId: 'session-1-artifact', artifactCreatedAtMs: 101n }
    ])
  })

  it('clamps negative optional turn usage counters before database projection', () => {
    const invalid = session('negative-usage')
    const usage = invalid.messages[1]?.turnUsage
    if (!usage) throw new Error('Expected turn usage fixture')
    usage.cachedReadTokens = -3
    usage.cachedWriteTokens = -1
    usage.turnCount = -2

    expect(buildSessionProjection(invalid).turnUsage[0]).toMatchObject({
      cachedReadTokens: 0n,
      cachedWriteTokens: 0n,
      modelCallCount: 0
    })
  })

  it('projects provider-reported Session Details usage as one auxiliary event', () => {
    const input = session('session-details')
    input.sessionDetailsGeneration = {
      status: 'failed',
      sourceMessageId: 'session-details-run',
      requestId: 'details-request',
      queuedAt: 110,
      startedAt: 111,
      completedAt: 112,
      frameworkId: 'codex',
      providerId: 'provider-1',
      model: 'gpt-5',
      reasoningEffort: 'low',
      usage: {
        inputTokens: 7,
        cacheTokens: 2,
        cachedReadTokens: 2,
        cachedWriteTokens: 0,
        outputTokens: 3,
        turnCount: 1
      }
    }

    expect(buildSessionProjection(input).sessionDetailsUsage).toEqual([
      {
        eventId: 'details-request',
        source: 'session-details',
        frameworkId: 'codex',
        providerId: 'provider-1',
        model: 'gpt-5',
        completedAtMs: 112n,
        inputTokens: 7n,
        cacheTokens: 2n,
        cachedReadTokens: 2n,
        cachedWriteTokens: 0n,
        outputTokens: 3n,
        modelCallCount: 1
      }
    ])
  })

  it('projects the owning runtime provider onto turn and model-call usage', () => {
    const input = session('attributed')
    input.conversationGraph = createLinearConversationGraph({
      sessionId: input.id,
      messages: input.messages,
      frameworkId: 'opencode',
      providerId: 'provider-1',
      backendId: 'opencode:provider-1',
      model: 'gpt-5',
      createdAt: input.createdAt,
      updatedAt: input.updatedAt
    })

    const projected = buildSessionProjection(input)
    expect(projected.turnUsage).toEqual([
      expect.objectContaining({
        messageId: 'attributed-usage',
        frameworkId: 'opencode',
        providerId: 'provider-1',
        model: 'gpt-5'
      })
    ])
    expect(projected.modelCalls).toEqual([
      expect.objectContaining({ providerId: 'provider-1' }),
      expect.objectContaining({ providerId: 'provider-1' })
    ])
  })

  it('marks pending Artifact paths for one-time startup recovery', () => {
    const pending = session('pending-artifact')
    pending.artifacts![0].path = '/managed/.pending/run-1/report.md'

    expect(buildSessionProjection(pending).summary.needsStartupRecovery).toBe(true)
    expect(buildSessionProjection(session('finalized-artifact')).summary.needsStartupRecovery).toBe(
      false
    )
  })

  it('marks pending Artifact paths referenced only by an inactive conversation Branch', () => {
    const pending = session('inactive-pending-artifact')
    pending.artifacts![0].path = '/managed/.pending/run-1/report.md'
    const [originalPrompt, originalAnswer] = pending.messages
    const originalGraph = createLinearConversationGraph({
      sessionId: pending.id,
      messages: [originalPrompt, originalAnswer],
      createdAt: pending.createdAt,
      updatedAt: pending.updatedAt
    })
    const revisedPrompt = {
      ...originalPrompt,
      id: `${pending.id}-revised-run`,
      artifactIds: []
    }
    pending.conversationGraph = synchronizeActiveConversationMessages(
      forkEditedConversationMessage(originalGraph, originalPrompt.id, 'revised-branch', 200),
      [revisedPrompt],
      201
    )
    pending.messages = [revisedPrompt]

    expect(buildSessionProjection(pending).summary.needsStartupRecovery).toBe(true)
  })

  describe('transaction contention', () => {
    beforeEach(async () => {
      // Migrations are fixture setup, not part of the transaction admission deadline. In the
      // Windows full-test lane they can take longer than the contention being exercised.
      storageRoot = await mkdtemp(join(tmpdir(), 'session-transaction-contention-'))
      initDataRoot(storageRoot)
      client = createProjectDbClient(storageRoot)
      await migrateApplicationDatabase(client)
      await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    })

    it('commits a projection after more than five seconds of transaction execution', async () => {
      const projection = new SessionProjectionRepository(async () => client!)
      const prepared = await projection.prepareSave(session('slow-projection'))
      const slowClient = client!.$extends({
        query: {
          session: {
            async update({ args, query }) {
              const result = await query(args)
              await new Promise((resolve) => setTimeout(resolve, 5_500))
              return result
            }
          }
        }
      })
      const slowProjection = new SessionProjectionRepository(
        async () => slowClient as unknown as PrismaClient
      )
      await slowProjection.commitSave(prepared.session)
      expect(await client!.sessionRun.count({ where: { sessionId: 'slow-projection' } })).toBe(1)
      expect(
        await client!.pendingSessionReconciliation.findUnique({
          where: { sessionId: 'slow-projection' }
        })
      ).toBeNull()
    }, 20_000)

    it('lets a session save and cancellation recovery wait for an active database transaction', async () => {
      const projection = new SessionProjectionRepository(async () => client!)
      const repository = new SessionRepository(storageRoot!, {}, projection)
      const operations = new ComputeJobOperationRepository(async () => client!)
      const entered = createDeferred<void>()
      const release = createDeferred<void>()
      const active = client!.$transaction(async (tx) => {
        await tx.$queryRawUnsafe('SELECT 1')
        entered.resolve()
        await release.promise
      })
      await entered.promise
      // This is shorter than Prisma's existing five-second transaction execution budget, but
      // exceeds its implicit two-second admission budget on this single-connection database.
      const timer = setTimeout(() => release.resolve(), 2_500)
      try {
        const results = await Promise.allSettled([
          repository.saveSession(session('waiting-session')),
          operations.claimNext('cancel', new Date(), 30_000, 'waiting-cancellation')
        ])
        const failures = results.flatMap((result) =>
          result.status === 'rejected'
            ? [{ code: result.reason?.code, message: String(result.reason) }]
            : []
        )
        expect(failures, JSON.stringify(failures)).toEqual([])
        expect(
          await client!.session.findUnique({ where: { id: 'waiting-session' } })
        ).toMatchObject({
          title: 'Session waiting-session'
        })
        expect(results[1]).toEqual({ status: 'fulfilled', value: null })
      } finally {
        clearTimeout(timer)
        release.resolve()
        await active
      }
    }, 15_000)

    it('keeps a session save queued through prolonged SQLite transaction contention', async () => {
      const projection = new SessionProjectionRepository(async () => client!)
      const repository = new SessionRepository(storageRoot!, {}, projection)
      const entered = createDeferred<void>()
      const release = createDeferred<void>()
      const active = client!.$transaction(
        async (tx) => {
          await tx.$queryRawUnsafe('SELECT 1')
          entered.resolve()
          await release.promise
        },
        { timeout: 30_000 }
      )
      await entered.promise
      const timer = setTimeout(() => release.resolve(), 12_500)
      try {
        await expect(
          repository.saveSession(session('prolonged-contention'))
        ).resolves.toMatchObject({
          title: 'Session prolonged-contention'
        })
      } finally {
        clearTimeout(timer)
        release.resolve()
        await active
      }
    }, 30_000)

    it('saves sessions while cancellation recovery polls the shared database', async () => {
      const projection = new SessionProjectionRepository(async () => client!)
      const repository = new SessionRepository(storageRoot!, {}, projection)
      const operations = new ComputeJobOperationRepository(async () => client!)
      const results = await Promise.allSettled(
        Array.from({ length: 40 }, async (_, index) => {
          if (index % 2) return operations.claimNext('cancel', new Date(), 30_000, `claim-${index}`)
          return repository.saveSession(session(`concurrent-${index}`))
        })
      )
      expect(results.filter((result) => result.status === 'rejected')).toEqual([])
      expect(await client!.session.count()).toBe(20)
    }, 60_000)
  })

  it('allocates a global number and serves summaries and usage without Session JSON', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-projection-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({
      data: { id: 'project-1', name: 'Project', createdAt: new Date(50) }
    })
    const repository = new SessionProjectionRepository(async () => client!)

    const { session: first } = await repository.prepareSave(session('session-1', 100))
    const { session: second } = await repository.prepareSave(session('session-2', 200))
    expect([first.number, second.number]).toEqual([1, 2])

    await repository.commitSave(first)
    await repository.commitSave(second)
    await repository.replaceAll([first, second])

    await expect(repository.isReady()).resolves.toBe(true)
    await expect(repository.list()).resolves.toMatchObject([
      { id: 'session-2', number: 2, activeMessageCount: 2 },
      { id: 'session-1', number: 1, activeMessageCount: 2 }
    ])
    await expect(repository.usage()).resolves.toMatchObject({
      projectCreatedAt: [50],
      sessionCreatedAt: expect.arrayContaining([100, 200]),
      runsAt: expect.arrayContaining([101, 201]),
      totalArtifacts: 2,
      usageEvents: expect.arrayContaining([
        expect.objectContaining({ timestamp: 104, inputTokens: 10 })
      ])
    })
    await expect(
      client.sessionModelCallUsage.findMany({
        where: { sessionId: first.id },
        orderBy: { callIndex: 'asc' }
      })
    ).resolves.toMatchObject([
      {
        messageId: 'session-1-usage',
        callId: 'session-1-usage:model-call:0',
        callIndex: 0,
        frameworkId: 'opencode',
        backendId: 'opencode-backend',
        model: 'gpt-5',
        contextUsedTokens: 9n,
        contextWindowSize: 128000n
      },
      {
        messageId: 'session-1-usage',
        callId: 'session-1-usage:model-call:1',
        callIndex: 1
      }
    ])

    const bulk = Array.from({ length: 75 }, (_, index) => ({
      ...session(`bulk-${index}`, 1_000 + index),
      number: index + 1
    }))
    await repository.replaceAll(bulk)
    await expect(client.session.count()).resolves.toBe(75)
    await expect(client.sessionTurnUsage.count()).resolves.toBe(75)
    await expect(client.sessionModelCallUsage.count()).resolves.toBe(150)
  })

  it('keeps direct auxiliary usage across rebuilds, aggregates it, and removes it on deletion', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-auxiliary-usage-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({
      data: { id: 'project-1', name: 'Project', createdAt: new Date(50) }
    })
    const repository = new SessionProjectionRepository(async () => client!)
    const { session: projected } = await repository.prepareSave(session('auxiliary', 100))
    await repository.commitSave(projected)
    const recorder = new SessionAuxiliaryTurnUsageRecorder(async () => client!)
    const record = {
      projectId: 'project-1',
      sessionId: projected.id,
      eventId: 'side-stop-1',
      source: 'side-chat' as const,
      frameworkId: 'codebuddy',
      providerId: 'provider-a',
      model: 'model-a',
      completedAtMs: 120,
      usage: {
        inputTokens: 5,
        cacheTokens: 2,
        cachedReadTokens: 2,
        cachedWriteTokens: 0,
        outputTokens: 4,
        turnCount: 1
      }
    }

    await expect(recorder.record(record)).resolves.toBe(true)
    await expect(
      recorder.record({ ...record, usage: { ...record.usage, inputTokens: 999 } })
    ).resolves.toBe(false)
    await repository.replaceAll([projected])

    await expect(
      client.sessionAuxiliaryTurnUsage.findMany({ where: { sessionId: projected.id } })
    ).resolves.toMatchObject([
      {
        eventId: 'side-stop-1',
        source: 'side-chat',
        providerId: 'provider-a',
        inputTokens: 5n,
        modelCallCount: 1
      }
    ])
    await expect(repository.usage()).resolves.toMatchObject({
      usageEvents: expect.arrayContaining([
        expect.objectContaining({
          timestamp: 120,
          inputTokens: 5,
          cacheTokens: 2,
          outputTokens: 4
        })
      ])
    })

    await repository.commitDelete(projected.projectId, projected.id)
    await expect(
      client.sessionAuxiliaryTurnUsage.count({ where: { sessionId: projected.id } })
    ).resolves.toBe(0)
  })

  it('replays a committed parent deletion and detaches only its surviving children, including archived children', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'session-discussion-delete-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const index = new SessionProjectionRepository(async () => client!)
    const open = (): SessionRepository => new SessionRepository(storageRoot!, {}, index)
    const files = open()
    await files.ensureSessionProjection(() => files.loadAll())
    const parent = await files.saveSession(session('import-source'))
    const binding = {
      projectId: parent.projectId,
      sessionId: parent.id,
      contextId: 'snapshot-1',
      branchId: 'main',
      title: parent.title,
      promptMessageId: 'question'
    }
    const child = await files.saveSession({
      ...session('child'),
      parentSessionId: parent.id,
      runtimeContext: {
        version: 1,
        revision: 4,
        sessionContext: { version: 1, bindings: [binding] }
      }
    })
    const archived = await files.saveSession({
      ...child,
      id: 'archived-child',
      number: undefined,
      archivedAt: 50
    })
    await files.saveSession({ ...session('unrelated'), parentSessionId: 'import-other' })
    // A missing file alone never authorizes detachment.
    await rm(
      sessionJournalPath(join(storageRoot, 'sessions', parent.projectId, parent.id + '.json'))
    )
    await files.recoverDeletedDiscussionChildren(parent.projectId, parent.id)
    expect((await files.loadSession(parent.projectId, child.id))?.parentSessionId).toBe(parent.id)
    await index.markPending(parent.projectId, parent.id, 'delete')
    await expect(
      files.saveSession({ ...session('racing-child'), parentSessionId: parent.id })
    ).rejects.toThrow('being deleted')
    await open().reconcilePendingSessionProjection()
    for (const before of [child, archived]) {
      const after = await open().loadSession(parent.projectId, before.id)
      expect(after?.parentSessionId).toBeUndefined()
      expect(after?.runtimeContext?.sessionContext).toBeUndefined()
      expect(after?.deletedDiscussionSourceId).toBe(parent.id)
      expect(after?.runtimeContext?.revision).toBe(5)
      expect(after?.messages).toEqual(before.messages)
      expect(after?.archivedAt).toBe(before.archivedAt)
    }
    expect(await index.discussionChildCandidates(parent.projectId, parent.id)).toEqual([])
    expect((await files.loadSession(parent.projectId, 'unrelated'))?.parentSessionId).toBe(
      'import-other'
    )
    await expect(
      files.saveSession({ ...session('late-child'), parentSessionId: parent.id })
    ).rejects.toThrow('permanently deleted')
  })

  it('finishes parent deletion independently of unreadable pending saves and retries their own recovery', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'discussion-pending-saves-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const index = new SessionProjectionRepository(async () => client!)
    const files = new SessionRepository(storageRoot, {}, index)
    await files.ensureSessionProjection(() => files.loadAll())
    const parent = await files.saveSession(session('import-source'))
    const known = await files.saveSession({ ...session('known'), parentSessionId: parent.id })
    const file = (id: string): string =>
      join(storageRoot!, 'sessions', parent.projectId, id + '.json')
    const journalFile = (id: string): string => sessionJournalPath(file(id))
    // Both projections predate their pending saves. Only the JSONL can identify the new child.
    const ordinary = await files.saveSession(session('ordinary'))
    const late = await files.saveSession(session('late'))
    for (const saved of [ordinary, late]) {
      await index.markPending(parent.projectId, saved.id)
      await writeFile(journalFile(saved.id), '{')
    }
    // A confirmed child must be detached before the deletion can commit.
    const knownContents = await readFile(journalFile(known.id))
    await writeFile(journalFile(known.id), '{')
    await expect(files.deleteSession(parent.projectId, parent.id)).rejects.toThrow(
      'unreadable discussion'
    )
    expect(await index.isDeleted(parent.projectId, parent.id)).toBe(false)
    await writeFile(journalFile(known.id), knownContents)
    // The unrelated unreadable saves predate the delete intent and must not stall replay.
    await files.reconcilePendingSessionProjection()
    expect(await index.isDeleted(parent.projectId, parent.id)).toBe(true)
    expect((await files.loadSession(parent.projectId, known.id))?.deletedDiscussionSourceId).toBe(
      parent.id
    )
    expect((await index.pending()).map(({ sessionId }) => sessionId).sort()).toEqual([
      parent.id,
      'late',
      'ordinary'
    ])

    // A post-commit retry must never delete a parent file restored while the intent was parked.
    const restoredParent = JSON.stringify(createSessionFile(parent))
    await writeFile(file(parent.id), restoredParent)
    await files.reconcilePendingSessionProjection()
    expect(await readFile(file(parent.id), 'utf8')).toBe(restoredParent)
    await rm(file(parent.id))

    const repaired = { ...late, parentSessionId: parent.id }
    await writeFile(file(late.id), JSON.stringify(createSessionFile(repaired)))
    await rm(journalFile(late.id), { force: true })
    await files.reconcilePendingSessionProjection()
    const detached = await files.loadSession(parent.projectId, late.id)
    expect(detached?.parentSessionId).toBeUndefined()
    expect(detached?.deletedDiscussionSourceId).toBe(parent.id)
    expect(detached?.messages).toEqual(late.messages)
    expect((await index.pending()).map(({ sessionId }) => sessionId).sort()).toEqual([
      parent.id,
      'ordinary'
    ])
    await writeFile(file(ordinary.id), JSON.stringify(createSessionFile(ordinary)))
    await rm(journalFile(ordinary.id), { force: true })
    await files.reconcilePendingSessionProjection()
    expect(
      (await files.loadSession(parent.projectId, ordinary.id))?.deletedDiscussionSourceId
    ).toBeUndefined()
    expect(await index.pending()).toEqual([])
  })

  it('restores the discussion parent from Session JSON and from the cold startup index', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'session-discussion-parent-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const open = (): SessionRepository =>
      new SessionRepository(storageRoot!, {}, new SessionProjectionRepository(async () => client!))
    const initial = open()
    await initial.ensureSessionProjection(() => initial.loadAll())
    await initial.saveSession({ ...session('child'), parentSessionId: 'import-source' })
    expect(
      (await open().loadSessionSummaries()).find((row) => row.id === 'child')?.parentSessionId
    ).toBe('import-source')
    expect((await open().loadSession('project-1', 'child'))?.parentSessionId).toBe('import-source')
  })

  it('does not replace Session authority when an invalid projection integer rejects the save', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-save-validation-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({
      data: { id: 'project-1', name: 'Project', createdAt: new Date(50) }
    })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    const saved = await repository.saveSession(session('session-1'))
    const authorityPath = join(storageRoot, 'sessions', 'project-1', 'session-1.json')
    const originalAuthority = await readFile(sessionJournalPath(authorityPath), 'utf8')

    await expect(
      repository.saveSession({
        ...saved,
        title: 'Rejected update',
        updatedAt: Number.MAX_VALUE
      })
    ).rejects.toThrow('Session projection updatedAt must be a non-negative safe integer.')

    expect.soft(await readFile(sessionJournalPath(authorityPath), 'utf8')).toBe(originalAuthority)
    await expect(projection.pending()).resolves.toEqual([])
  })

  it('assigns a Session number without copying large conversation graphs twice', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-prepared-write-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    const candidate = session('large-metadata')
    candidate.messages[0].content = 'research evidence '.repeat(8192)
    candidate.conversationGraph = forkEditedConversationMessage(
      createLinearConversationGraph({
        sessionId: candidate.id,
        messages: candidate.messages,
        createdAt: candidate.createdAt,
        updatedAt: candidate.updatedAt
      }),
      candidate.messages[0].id,
      'alternative',
      candidate.updatedAt + 1
    )
    candidate.messages = []
    const original = JSON.stringify(candidate)
    const graphBytes = Buffer.byteLength(JSON.stringify(candidate.conversationGraph))
    let copiedBytes = 0
    const clone = globalThis.structuredClone
    const copies = vi.spyOn(globalThis, 'structuredClone').mockImplementation((value, options) => {
      if (
        value &&
        typeof value === 'object' &&
        'rootFrameId' in value &&
        'messages' in value &&
        Array.isArray(value.messages)
      )
        copiedBytes += Buffer.byteLength(JSON.stringify(value))
      return clone(value, options)
    })
    let saved: PersistedChatSession
    try {
      saved = await repository.saveSession(candidate)
    } finally {
      copies.mockRestore()
    }
    expect(copiedBytes).toBeLessThan(3 * graphBytes)
    expect(JSON.stringify(candidate)).toBe(original)
    const contents = await readLogicalSessionText(
      join(storageRoot, 'sessions', 'project-1', `${candidate.id}.json`)
    )
    const expected = createSessionFile(
      encodeSessionDataPaths({ ...candidate, number: saved.number, revision: saved.revision })
    )
    expect(JSON.parse(contents)).toEqual(JSON.parse(JSON.stringify(expected)))
    expect(saved.number).toBe(1)
    expect(saved.revision).toBe(1)
    await expect(projection.pending()).resolves.toEqual([])

    // Existing SQLite numbering also wins when a caller supplies a stale or wrong number.
    const repaired = await repository.saveSession({ ...saved, number: 999 })
    expect(repaired).toMatchObject({ number: 1, revision: 2 })
    const repairedContents = JSON.parse(
      await readLogicalSessionText(
        join(storageRoot, 'sessions', 'project-1', `${candidate.id}.json`)
      )
    )
    expect(repairedContents.session).toMatchObject({ number: 1, revision: 2 })
    expect(repairedContents.session.conversationGraph).toEqual(
      JSON.parse(contents).session.conversationGraph
    )
    expect(await client.session.findUniqueOrThrow({ where: { id: candidate.id } })).toMatchObject({
      number: 1
    })
    await expect(projection.pending()).resolves.toEqual([])
  })

  it('rejects an oversized first save before reserving projection metadata', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-size-admission-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({
      data: { id: 'project-1', name: 'Project', createdAt: new Date(50) }
    })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, { maxSessionBytes: 1 }, projection)

    await expect(repository.saveSession(session('oversized'))).rejects.toMatchObject({
      code: SESSION_SIZE_LIMIT_ERROR_CODE
    })

    await expect(projection.list()).resolves.toEqual([])
    await expect(projection.pending()).resolves.toEqual([])
  })

  it('accounts for an assigned Session number before reserving projection metadata', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-number-size-admission-'))
    initDataRoot(storageRoot)
    const candidate = session('number-boundary')
    const authorityPath = join(storageRoot, 'sessions', 'project-1', 'number-boundary.json')
    await new SessionRepository(storageRoot).saveSession(candidate)
    const maxSessionBytes = Buffer.byteLength(await readLogicalSessionText(authorityPath))
    const authorityFiles = await new SessionJournalStore({
      maxBytes: MAX_PERSISTED_SESSION_BYTES
    }).inspectStorage(authorityPath)
    for (const file of authorityFiles.paths) await rm(file)

    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({
      data: { id: 'project-1', name: 'Project', createdAt: new Date(50) }
    })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, { maxSessionBytes }, projection)

    await expect(repository.saveSession(candidate)).rejects.toMatchObject({
      code: SESSION_SIZE_LIMIT_ERROR_CODE
    })

    await expect(projection.list()).resolves.toEqual([])
    await expect(projection.pending()).resolves.toEqual([])
  })

  it('rejects oversized existing authority before marking its projection pending', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-existing-size-admission-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({
      data: { id: 'project-1', name: 'Project', createdAt: new Date(50) }
    })
    const projection = new SessionProjectionRepository(async () => client!)
    const initialRepository = new SessionRepository(storageRoot, {}, projection)
    const saved = await initialRepository.saveSession(session('existing-oversized'))
    const authorityPath = join(storageRoot, 'sessions', 'project-1', 'existing-oversized.json')
    await restoreLegacyJsonFixture(authorityPath)
    const maxSessionBytes = (await lstat(authorityPath)).size + 1024
    await restoreLegacyJsonFixture(authorityPath)
    await truncate(authorityPath, maxSessionBytes + 1)
    const repository = new SessionRepository(storageRoot, { maxSessionBytes }, projection)

    await expect(repository.saveSession(saved)).rejects.toMatchObject({
      code: SESSION_SIZE_LIMIT_ERROR_CODE
    })

    await expect(projection.pending()).resolves.toEqual([])
  })

  it('validates the incremented Session revision before writing authority', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-revision-validation-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    const authorityPath = join(storageRoot, 'sessions', 'project-1', 'revision-overflow.json')

    const saveError = await repository
      .saveSession({ ...session('revision-overflow'), revision: Number.MAX_SAFE_INTEGER })
      .then(() => undefined)
      .catch((error: unknown) => error)
    const authority = await readFile(authorityPath, 'utf8').catch(() => undefined)

    expect.soft(authority).toBeUndefined()
    expect(saveError).toEqual(
      expect.objectContaining({
        message: 'Session revision cannot be incremented safely.'
      })
    )
    await expect(projection.pending()).resolves.toEqual([])
  })

  it('rejects a zero context-window size before replacing Session authority', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-context-window-validation-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    const saved = await repository.saveSession(session('context-window'))
    const authorityPath = join(storageRoot, 'sessions', 'project-1', 'context-window.json')
    const originalAuthority = await readFile(sessionJournalPath(authorityPath), 'utf8')
    const invalid = { ...session('context-window'), number: saved.number, revision: saved.revision }
    invalid.messages[1].modelCallUsage![0].contextWindowSize = 0

    const saveError = await repository
      .saveSession(invalid)
      .then(() => undefined)
      .catch((error: unknown) => error)

    expect.soft(await readFile(sessionJournalPath(authorityPath), 'utf8')).toBe(originalAuthority)
    expect(saveError).toEqual(
      expect.objectContaining({
        message: 'Session projection modelCall.contextWindowSize must be a positive safe integer.'
      })
    )
    await expect(projection.pending()).resolves.toEqual([])
  })

  it('rejects whitespace projection identifiers before replacing Session authority', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-text-validation-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    const saved = await repository.saveSession(session('blank-source'))
    const authorityPath = join(storageRoot, 'sessions', 'project-1', 'blank-source.json')
    const originalAuthority = await readFile(sessionJournalPath(authorityPath), 'utf8')
    const invalid = { ...session('blank-source'), number: saved.number, revision: saved.revision }
    invalid.messages[1].modelCallUsage![0].sourceInvocationId = ' '

    const saveError = await repository
      .saveSession(invalid)
      .then(() => undefined)
      .catch((error: unknown) => error)

    expect.soft(await readFile(sessionJournalPath(authorityPath), 'utf8')).toBe(originalAuthority)
    expect(saveError).toEqual(
      expect.objectContaining({
        message: 'Session projection modelCall.sourceInvocationId must be a non-empty string.'
      })
    )
    await expect(projection.pending()).resolves.toEqual([])
  })

  it('rejects invalid Session statuses before replacing authority', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-status-validation-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    const saved = await repository.saveSession(session('invalid-status'))
    const authorityPath = join(storageRoot, 'sessions', 'project-1', 'invalid-status.json')
    const originalAuthority = await readFile(sessionJournalPath(authorityPath), 'utf8')
    const invalid = { ...session('invalid-status'), number: saved.number, revision: saved.revision }
    Object.assign(invalid, { status: 'paused' })

    const saveError = await repository
      .saveSession(invalid)
      .then(() => undefined)
      .catch((error: unknown) => error)

    expect.soft(await readFile(sessionJournalPath(authorityPath), 'utf8')).toBe(originalAuthority)
    expect(saveError).toEqual(
      expect.objectContaining({
        message: 'Session projection status must be a persisted Session status.'
      })
    )
    await expect(projection.pending()).resolves.toEqual([])
  })

  it('rejects an invalid Session save while projection publication is suspended', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-suspended-validation-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const files = new SessionRepository(storageRoot)
    await files.saveSession(session('older', 100))
    const stale = await files.loadAll()
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    const authorityStarted = createDeferred<void>()
    const authorityReleased = createDeferred<void>()
    const initializing = repository.ensureSessionProjection(async () => {
      authorityStarted.resolve()
      await authorityReleased.promise
      return stale
    })

    await authorityStarted.promise
    const saveError = await repository
      .saveSession(sessionWithInvalidProjection('invalid', 200))
      .then(() => undefined)
      .catch((error: unknown) => error)
    const authorityPath = join(storageRoot, 'sessions', 'project-1', 'invalid.json')
    const authority = await readFile(authorityPath, 'utf8').catch(() => undefined)
    authorityReleased.resolve()
    const initializationError = await initializing
      .then(() => undefined)
      .catch((error: unknown) => error)

    expect(saveError).toEqual(
      expect.objectContaining({
        message: 'Session projection updatedAt must be a non-negative safe integer.'
      })
    )
    expect(authority).toBeUndefined()
    expect(initializationError).toBeUndefined()
  })

  it('keeps a deleted metadata tombstone, excludes its facts, and never reuses its number', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-number-sequence-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({
      data: { id: 'project-1', name: 'Project', createdAt: new Date(50) }
    })
    const repository = new SessionProjectionRepository(async () => client!)

    const { session: first } = await repository.prepareSave(session('session-1'))
    await repository.commitSave(first)
    await repository.commitDelete(first.projectId, first.id)

    await expect(repository.list()).resolves.toEqual([])
    await expect(repository.usage()).resolves.toMatchObject({
      projectCreatedAt: [50],
      sessionCreatedAt: [],
      runsAt: [],
      usageEvents: [],
      totalArtifacts: 0
    })
    await expect(client.session.findUnique({ where: { id: first.id } })).resolves.toMatchObject({
      id: first.id,
      number: 1,
      title: first.title,
      deletedAtMs: expect.any(BigInt)
    })
    await expect(client.sessionTurnUsage.count({ where: { sessionId: first.id } })).resolves.toBe(0)
    await expect(client.sessionRun.count({ where: { sessionId: first.id } })).resolves.toBe(0)
    await expect(client.sessionArtifactRef.count({ where: { sessionId: first.id } })).resolves.toBe(
      0
    )
    await expect(repository.prepareSave({ ...first, title: 'Resurrected' })).rejects.toThrow(
      'deleted Session'
    )
    await expect(repository.commitSave({ ...first, title: 'Resurrected' })).rejects.toThrow(
      'deleted Session'
    )
    await repository.markPending(first.projectId, first.id)
    await expect(repository.commitReconciliation(first)).resolves.toBeUndefined()
    await expect(repository.pending()).resolves.toEqual([])
    const { session: second } = await repository.prepareSave(session('session-2'))
    expect(second.number).toBe(2)
    const primaryKey = await client.$queryRaw<Array<{ name: string; pk: bigint }>>`
      PRAGMA table_info("Session")
    `
    expect(primaryKey.find(({ pk }) => Number(pk) === 1)?.name).toBe('id')
    await expect(
      client.sessionNumberSequence.findUnique({ where: { id: 'global' } })
    ).resolves.toMatchObject({ nextNumber: 3 })

    await repository.replaceAll([first, { ...second, number: 2 }])
    await expect(client.session.findUnique({ where: { id: first.id } })).resolves.toMatchObject({
      id: first.id,
      deletedAtMs: expect.any(BigInt)
    })
  })

  it('refuses to tombstone a Session through another Project identity', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-delete-ownership-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.createMany({
      data: [
        { id: 'project-1', name: 'First Project', createdAt: new Date(50) },
        { id: 'project-2', name: 'Second Project', createdAt: new Date(60) }
      ]
    })
    const repository = new SessionProjectionRepository(async () => client!)
    const { session: owned } = await repository.prepareSave({
      ...session('session-1'),
      projectId: 'project-2'
    })
    await repository.commitSave(owned)

    await repository.markPending(owned.projectId, owned.id, 'save')
    await expect(repository.markPending('project-1', owned.id, 'delete')).rejects.toThrow(
      'another Project'
    )
    await expect(repository.pending()).resolves.toEqual([
      { projectId: owned.projectId, sessionId: owned.id, operation: 'save' }
    ])
    await expect(repository.commitDelete('project-1', owned.id)).rejects.toThrow('another Project')
    await expect(client.session.findUnique({ where: { id: owned.id } })).resolves.toMatchObject({
      projectId: 'project-2',
      deletedAtMs: null
    })
    await expect(client.sessionTurnUsage.count({ where: { sessionId: owned.id } })).resolves.toBe(1)
    await expect(client.sessionRun.count({ where: { sessionId: owned.id } })).resolves.toBe(1)
    await expect(client.sessionArtifactRef.count({ where: { sessionId: owned.id } })).resolves.toBe(
      1
    )
    await repository.commitDelete(owned.projectId, owned.id)
    await expect(repository.markPending('project-1', owned.id, 'delete')).rejects.toThrow(
      'another Project'
    )
    await expect(repository.pending()).resolves.toEqual([])
  })

  it('retains Project metadata and Session Usage when the whole Project is deleted', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-project-usage-history-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({
      data: { id: 'project-1', name: 'Project', createdAt: new Date(50) }
    })
    const sessions = new SessionProjectionRepository(async () => client!)
    const { session: saved } = await sessions.prepareSave(session('session-1'))
    await sessions.commitSave(saved)

    await new ProjectRepository(async () => client!).delete('project-1')

    await expect(client.project.findUnique({ where: { id: 'project-1' } })).resolves.toMatchObject({
      id: 'project-1',
      name: 'Project',
      deletedAt: expect.any(Date)
    })
    await expect(sessions.list()).resolves.toEqual([])
    await expect(sessions.usage()).resolves.toMatchObject({
      projectCreatedAt: [50],
      sessionCreatedAt: [100],
      runsAt: [101],
      totalArtifacts: 1,
      usageEvents: [expect.objectContaining({ inputTokens: 10 })]
    })

    await sessions.clearForRebuild()
    await expect(client.session.findUnique({ where: { id: saved.id } })).resolves.toMatchObject({
      id: saved.id,
      deletedAtMs: null
    })
    await expect(sessions.usage()).resolves.toMatchObject({ totalArtifacts: 1 })
    await expect(sessions.prepareSave(session('late-session'))).rejects.toThrow('deleted Project')
    await expect(client.project.delete({ where: { id: 'project-1' } })).rejects.toThrow()
  })

  it('reconciles pending Usage from a committed Project tombstone before removing it', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-project-pending-history-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({
      data: { id: 'project-1', name: 'Project', createdAt: new Date(50) }
    })
    const files = new SessionRepository(storageRoot)
    await files.saveSession(session('session-1'))
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    await repository.ensureSessionProjection(() => files.loadAll())
    const loaded = (await repository.loadSession('project-1', 'session-1'))!
    const updated = { ...session('session-1'), number: loaded.number, revision: loaded.revision }
    updated.messages[1].turnUsage = { inputTokens: 99, cacheTokens: 8, outputTokens: 7 }

    await projection.markPending('project-1', 'session-1')
    await files.saveSession(updated)
    await files.deleteProjectSessions('project-1')
    await new ProjectRepository(async () => client!).delete('project-1')
    await repository.reconcilePendingSessionProjection()

    await expect(projection.pending()).resolves.toEqual([])
    await expect(projection.usage()).resolves.toMatchObject({
      projectCreatedAt: [50],
      sessionCreatedAt: [100],
      usageEvents: [expect.objectContaining({ inputTokens: 99 })]
    })
    await files.completeProjectSessionDeletion('project-1')
    await expect(projection.usage()).resolves.toMatchObject({
      usageEvents: [expect.objectContaining({ inputTokens: 99 })]
    })
  })

  it('serializes pending replay ahead of a concurrent newer Session save', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-pending-race-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    await repository.saveSession(session('session-1'))
    await repository.ensureSessionProjection(() => repository.loadAll())
    const stale = (await repository.loadSession('project-1', 'session-1'))!
    await projection.markPending('project-1', 'session-1')
    const authorityRead = createDeferred<SessionLoadDiagnostic>()
    const read = vi
      .spyOn(repository, 'loadSessionWithDiagnostics')
      .mockReturnValueOnce(authorityRead.promise)

    const reconciling = repository.reconcilePendingSessionProjection()
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
    let newerSaveCompleted = false
    const savingNewer = repository
      .saveSession({ ...stale, title: 'Newer concurrent title' })
      .then((saved) => {
        newerSaveCompleted = true
        return saved
      })
    await Promise.resolve()
    expect(newerSaveCompleted).toBe(false)

    authorityRead.resolve({ status: 'found', session: stale })
    await reconciling
    await savingNewer

    await expect(repository.loadSession('project-1', 'session-1')).resolves.toMatchObject({
      title: 'Newer concurrent title'
    })
  })

  it('allows retry of a first save after recovery of a failed JSON publication', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-first-save-recovery-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    await repository.ensureSessionProjection(() => repository.loadAll())

    // Introduce the filesystem failure at the existing projection boundary, after admission checks
    // and the real SQLite reservation, but before the first JSON publication.
    const sessionsDirectory = join(storageRoot, 'sessions')
    const projectDirectory = join(sessionsDirectory, 'project-1')
    await mkdir(sessionsDirectory, { recursive: true })
    const prepareSave = projection.prepareSave.bind(projection)
    vi.spyOn(projection, 'prepareSave').mockImplementationOnce(async (incoming) => {
      const prepared = await prepareSave(incoming)
      await expect(projection.pending()).resolves.toEqual([
        { projectId: 'project-1', sessionId: 'session-1', operation: 'save' }
      ])
      await writeFile(projectDirectory, 'temporary directory obstacle')
      return prepared
    })
    await expect(repository.saveSession(session('session-1'), 0)).rejects.toThrow()
    await rm(projectDirectory)
    await expect(repository.loadSession('project-1', 'session-1')).resolves.toBeUndefined()

    // Restart the storage owners and connection: no previous in-memory revision or scheduler survives.
    await client.$disconnect()
    client = createProjectDbClient(storageRoot)
    const restartedProjection = new SessionProjectionRepository(async () => client!)
    const restarted = new SessionRepository(storageRoot, {}, restartedProjection)
    await restarted.ensureSessionProjection(() => restarted.loadAll())
    await expect(restartedProjection.pending()).resolves.toEqual([])
    await expect(restartedProjection.list()).resolves.toEqual([])

    // No user deletion occurred. Retrying the unsaved draft must remain possible.
    await expect(restarted.saveSession(session('session-1'), 0)).resolves.toMatchObject({
      id: 'session-1',
      revision: 1
    })
  })

  it.each([false, true])(
    'recovers JSON authority after projection commit failure (existing Session: %s)',
    async (existing) => {
      storageRoot = await mkdtemp(join(tmpdir(), 'open-science-save-commit-recovery-'))
      initDataRoot(storageRoot)
      client = createProjectDbClient(storageRoot)
      await migrateApplicationDatabase(client)
      await client.project.create({ data: { id: 'project-1', name: 'Project' } })
      const projection = new SessionProjectionRepository(async () => client!)
      const repository = new SessionRepository(storageRoot, {}, projection)
      await repository.ensureSessionProjection(() => repository.loadAll())
      const original = session('session-1')
      const saved = existing ? await repository.saveSession(original, 0) : original
      const failure = new Error('injected SQLite commit failure')
      vi.spyOn(projection, 'commitSave').mockRejectedValueOnce(failure)
      await expect(
        repository.saveSession({ ...saved, title: 'Durable new title' }, saved.revision ?? 0)
      ).rejects.toMatchObject({
        name: 'SessionProjectionAfterCommitError',
        committedSession: {
          id: saved.id,
          title: 'Durable new title',
          revision: (saved.revision ?? 0) + 1
        },
        cause: failure
      })
      await expect(projection.pending()).resolves.toEqual([
        { projectId: 'project-1', sessionId: 'session-1', operation: 'save' }
      ])
      await expect(repository.loadSession('project-1', 'session-1')).resolves.toMatchObject({
        title: 'Durable new title',
        revision: (saved.revision ?? 0) + 1
      })

      await client.$disconnect()
      client = createProjectDbClient(storageRoot)
      const restartedProjection = new SessionProjectionRepository(async () => client!)
      const restarted = new SessionRepository(storageRoot, {}, restartedProjection)
      await restarted.ensureSessionProjection(() => restarted.loadAll())
      await expect(restartedProjection.pending()).resolves.toEqual([])
      await expect(restartedProjection.list()).resolves.toEqual([
        expect.objectContaining({ id: 'session-1', title: 'Durable new title' })
      ])
      await expect(restarted.loadSession('project-1', 'session-1')).resolves.toMatchObject({
        title: 'Durable new title'
      })
    }
  )

  it.each([
    { existing: false, publication: 'absent' },
    { existing: true, publication: 'absent' },
    { existing: false, publication: 'temporary' },
    { existing: false, publication: 'published' }
  ] as const)(
    'preserves the correct retry authority after publication failure ($existing, $publication)',
    async ({ existing, publication }) => {
      storageRoot = await mkdtemp(join(tmpdir(), 'open-science-save-rename-recovery-'))
      initDataRoot(storageRoot)
      client = createProjectDbClient(storageRoot)
      await migrateApplicationDatabase(client)
      await client.project.create({ data: { id: 'project-1', name: 'Project' } })
      const projection = new SessionProjectionRepository(async () => client!)
      const files = new SessionRepository(storageRoot, {}, projection)
      await files.ensureSessionProjection(() => files.loadAll())
      const original = existing
        ? await files.saveSession(session('session-1'))
        : session('session-1')
      const failure = new Error('injected Session publication failure')
      const authorityPath = join(storageRoot, 'sessions', 'project-1', 'session-1.json')
      let temporaryPath: string | undefined
      const failing = new SessionRepository(
        storageRoot,
        {
          renameFile: async (source, destination) => {
            if (destination !== sessionJournalPath(authorityPath))
              return rename(source, destination)
            temporaryPath = source
            if (publication === 'published') await rename(source, destination)
            throw failure
          },
          remove: async (path, options) => {
            if (publication === 'temporary' && path === temporaryPath)
              throw new Error('temporary cleanup failed')
            await rm(path, options)
          },
          journalDependencies: existing
            ? {
                appendFile: async () => {
                  throw failure
                }
              }
            : undefined
        },
        projection
      )

      // Trusted Main writes omit expectedRevision; they must get the same compensation as renderer writes.
      await expect(failing.saveSession({ ...original, title: 'New title' })).rejects.toBe(failure)
      const rolledBack = !existing && publication === 'absent'
      await expect(projection.pending()).resolves.toHaveLength(rolledBack ? 0 : 1)
      if (rolledBack) {
        await expect(client.session.findUnique({ where: { id: original.id } })).resolves.toBeNull()
        const retried = await files.saveSession(original, 0)
        expect(retried.number).toBe(2)
        expect(retried.revision).toBe(1)
      } else {
        await expect(
          client.session.findUnique({ where: { id: original.id } })
        ).resolves.toMatchObject({
          deletedAtMs: null
        })
        if (publication === 'temporary') {
          // A failed temporary cleanup is unresolved authority, not permission to discard its index.
          // Automatic pending replay of a temp-only Session is a separate recovery contract.
          expect((await readTemporarySession(temporaryPath!)).title).toBe('New title')
          return
        }
        await files.ensureSessionProjection(() => files.loadAll())
        await expect(files.loadSession(original.projectId, original.id)).resolves.toMatchObject({
          title: publication === 'absent' ? original.title : 'New title'
        })
        await expect(projection.pending()).resolves.toEqual([])
      }
    }
  )

  it.each(['pending replay', 'catalog initialization'] as const)(
    'preserves a failed first-save draft with live-owner temporary evidence during %s',
    async (recovery) => {
      storageRoot = await mkdtemp(join(tmpdir(), 'open-science-live-temp-replay-'))
      initDataRoot(storageRoot)
      client = createProjectDbClient(storageRoot)
      await migrateApplicationDatabase(client)
      await client.project.create({ data: { id: 'project-1', name: 'Project' } })
      const projection = new SessionProjectionRepository(async () => client!)
      const files = new SessionRepository(storageRoot, {}, projection)
      await files.ensureSessionProjection(() => files.loadAll())
      const failure = new Error('injected Session publication failure')
      const authorityPath = join(storageRoot, 'sessions', 'project-1', 'session-1.json')
      let temporaryPath: string | undefined
      const failing = new SessionRepository(
        storageRoot,
        {
          renameFile: async (source, destination) => {
            if (destination !== sessionJournalPath(authorityPath))
              return rename(source, destination)
            temporaryPath = source
            throw failure
          },
          remove: async () => {
            throw new Error('injected temporary cleanup failure')
          }
        },
        projection
      )
      const draft = session('session-1')
      await expect(failing.saveSession(draft, 0)).rejects.toBe(failure)
      const temporaryContents = await readFile(temporaryPath!, 'utf8')
      expect((await readTemporarySession(temporaryPath!)).id).toBe(draft.id)

      if (recovery === 'pending replay') await files.reconcilePendingSessionProjection()
      else await files.ensureSessionProjection(() => files.loadAll())

      await expect(readFile(temporaryPath!, 'utf8')).resolves.toBe(temporaryContents)
      // A retained temporary file is unresolved evidence, not a user deletion.
      await expect(client.session.findUnique({ where: { id: draft.id } })).resolves.toMatchObject({
        number: 1,
        deletedAtMs: null
      })
      await expect(projection.pending()).resolves.toEqual([
        { projectId: draft.projectId, sessionId: draft.id, operation: 'save' }
      ])
      // Revisioned writes must wait for readable authority instead of guessing revision zero.
      await expect(files.saveSession(draft, 0)).rejects.toThrow(
        'Cannot compare Session revision because durable JSON is unreadable.'
      )
      await expect(readFile(temporaryPath!, 'utf8')).resolves.toBe(temporaryContents)
    }
  )

  it('recovers retained temporary authority after its actual writer process exits', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-exited-temp-writer-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const files = new SessionRepository(storageRoot, {}, projection)
    await files.ensureSessionProjection(() => files.loadAll())
    const prepared = await projection.prepareSave(session('session-1'))
    const directory = join(storageRoot, 'sessions', 'project-1')
    await mkdir(directory, { recursive: true })
    const writer = spawn(process.execPath, [
      '-e',
      `const fs = require('node:fs');
       const path = require('node:path');
       const file = path.join(process.argv[1], 'session-1.json.' + process.pid + '-12345678-1234-1234-1234-123456789abc.tmp');
       fs.writeFileSync(file, process.argv[2]);
       process.stdout.write(file);
       process.stdin.resume();`,
      directory,
      JSON.stringify(createSessionFile(prepared.session))
    ])
    const exited = once(writer, 'exit')
    try {
      const [output] = await once(writer.stdout, 'data')
      const temporaryPath = String(output)
      await files.ensureSessionProjection(() => files.loadAll())
      await expect(projection.pending()).resolves.toHaveLength(1)
      await expect(readFile(temporaryPath, 'utf8')).resolves.toContain('session-1')
    } finally {
      writer.stdin.end()
      await exited
    }

    await client.$disconnect()
    client = createProjectDbClient(storageRoot)
    const restartedProjection = new SessionProjectionRepository(async () => client!)
    const restarted = new SessionRepository(storageRoot, {}, restartedProjection)
    await restarted.ensureSessionProjection(() => restarted.loadAll())
    const recovered = await restarted.loadSession('project-1', 'session-1')
    expect(recovered).toMatchObject({ id: 'session-1', number: 1 })
    await expect(restartedProjection.pending()).resolves.toEqual([])
    await expect(
      restarted.saveSession({ ...recovered!, title: 'Saved after recovery' }, recovered!.revision)
    ).resolves.toMatchObject({ title: 'Saved after recovery', number: 1 })
  })

  it('does not restore explicitly deleted JSON from an exited writer temporary file', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-deleted-temp-writer-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const files = new SessionRepository(storageRoot, {}, projection)
    await files.ensureSessionProjection(() => files.loadAll())
    const saved = await files.saveSession(session('session-1'))
    const directory = join(storageRoot, 'sessions', 'project-1')
    const writer = spawn(process.execPath, [
      '-e',
      `const fs = require('node:fs');
       const path = require('node:path');
       const file = path.join(process.argv[1], 'session-1.json.' + process.pid + '-12345678-1234-1234-1234-123456789abc.tmp');
       fs.writeFileSync(file, process.argv[2]);
       process.stdout.write(file);
       process.stdin.resume();`,
      directory,
      JSON.stringify(createSessionFile({ ...saved, title: 'Unpublished draft' }))
    ])
    const exited = once(writer, 'exit')
    try {
      await once(writer.stdout, 'data')
      await files.deleteSession(saved.projectId, saved.id)
      await expect(projection.list()).resolves.toEqual([])
    } finally {
      writer.stdin.end()
      await exited
    }
    // The lower-level file scan must not recreate authority after a successful explicit deletion.
    const scan = await files.loadAllWithDiagnostics()
    expect(scan.result.sessions.map(({ id }) => id)).toEqual([])
    await expect(files.loadSession(saved.projectId, saved.id)).resolves.toBeUndefined()
  })

  it('recovers an eligible orphan temporary file before replaying its pending save', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-orphan-temp-replay-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const files = new SessionRepository(storageRoot, {}, projection)
    await files.ensureSessionProjection(() => files.loadAll())
    const draft = session('session-1')
    const prepared = await projection.prepareSave(draft)
    const projectDirectory = join(storageRoot, 'sessions', draft.projectId)
    await mkdir(projectDirectory, { recursive: true })
    // This supported legacy suffix has no live-writer ownership marker.
    await writeFile(
      join(projectDirectory, `${draft.id}.json.1700000000000-1.tmp`),
      JSON.stringify(createSessionFile(prepared.session)),
      'utf8'
    )

    await files.ensureSessionProjection(() => files.loadAll())
    await expect(files.loadSession(draft.projectId, draft.id)).resolves.toMatchObject({
      id: draft.id,
      title: draft.title,
      number: 1
    })
    await expect(projection.pending()).resolves.toEqual([])
    await expect(projection.list()).resolves.toEqual([expect.objectContaining({ id: draft.id })])
  })

  it('retains both errors and pending evidence when allocation compensation fails', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-save-compensation-failure-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const failure = new Error('injected Session rename failure')
    const repository = new SessionRepository(
      storageRoot,
      {
        renameFile: async () => {
          await client!.$executeRawUnsafe('PRAGMA query_only = ON')
          throw failure
        }
      },
      projection
    )
    await repository.ensureSessionProjection(() => repository.loadAll())

    const rejected = await repository
      .saveSession(session('session-1'), 0)
      .catch((error: unknown) => error)
    await client.$executeRawUnsafe('PRAGMA query_only = OFF')
    expect(rejected).toBeInstanceOf(AggregateError)
    expect(rejected).toMatchObject({ cause: failure, errors: [failure, expect.any(Error)] })
    await expect(projection.pending()).resolves.toEqual([
      { projectId: 'project-1', sessionId: 'session-1', operation: 'save' }
    ])
    await expect(client.session.findUnique({ where: { id: 'session-1' } })).resolves.toMatchObject({
      deletedAtMs: null
    })
    // The original draft can still retry before a catalog replay, without pretending the first save succeeded.
    const retrying = new SessionRepository(storageRoot, {}, projection)
    await expect(retrying.saveSession(session('session-1'), 0)).resolves.toMatchObject({
      revision: 1
    })
  })

  it('preserves auxiliary usage recorded before a failed first publication', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-save-auxiliary-usage-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const recorder = new SessionAuxiliaryTurnUsageRecorder(async () => client!)
    const failure = new Error('injected Session rename failure')
    const usageEvent = { timestamp: 120, inputTokens: 5, cacheTokens: 2, outputTokens: 4 }
    const repository = new SessionRepository(
      storageRoot,
      {
        renameFile: async () => {
          await recorder.record({
            projectId: 'project-1',
            sessionId: 'session-1',
            eventId: 'side-stop-1',
            source: 'side-chat',
            frameworkId: 'codebuddy',
            completedAtMs: usageEvent.timestamp,
            usage: usageEvent
          })
          await expect(projection.usage()).resolves.toMatchObject({ usageEvents: [usageEvent] })
          throw failure
        }
      },
      projection
    )
    await repository.ensureSessionProjection(() => repository.loadAll())
    const draft = { ...session('session-1'), messages: [] }

    const rejected = await repository.saveSession(draft, 0).catch((error: unknown) => error)
    // Durable usage must remain visible with its original owner even though no JSON was published.
    await expect(projection.usage()).resolves.toMatchObject({ usageEvents: [usageEvent] })
    expect(rejected).toMatchObject({ cause: failure, errors: [failure, expect.any(Error)] })
    await expect(projection.pending()).resolves.toHaveLength(1)
    await expect(client.session.findUnique({ where: { id: draft.id } })).resolves.toMatchObject({
      number: 1,
      deletedAtMs: null
    })
    const retrying = new SessionRepository(storageRoot, {}, projection)
    await expect(retrying.saveSession(draft, 0)).resolves.toMatchObject({ number: 1, revision: 1 })
    await expect(projection.usage()).resolves.toMatchObject({ usageEvents: [usageEvent] })
    await expect(projection.pending()).resolves.toEqual([])
  })

  it('does not discard a committed deletion with a stale allocation receipt', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-save-receipt-delete-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const prepared = await projection.prepareSave(session('session-1'))
    await projection.commitDelete('project-1', 'session-1')
    await expect(projection.abortUnpublishedSave(prepared)).rejects.toThrow(
      'pending operation has changed'
    )
    await expect(projection.prepareSave(session('session-1'))).rejects.toThrow('deleted Session')
    await expect(client.session.findUnique({ where: { id: 'session-1' } })).resolves.toMatchObject({
      deletedAtMs: expect.anything()
    })
  })

  it('does not cascade-delete published facts through an old allocation receipt', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-save-receipt-facts-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const prepared = await projection.prepareSave(session('session-1'))
    await projection.commitSave(prepared.session)
    await projection.markPending('project-1', 'session-1')
    await expect(projection.abortUnpublishedSave(prepared)).rejects.toThrow(
      'allocation that has changed'
    )
    await expect(projection.list()).resolves.toHaveLength(1)
    await expect(projection.usage()).resolves.toMatchObject({
      usageEvents: [expect.objectContaining({ inputTokens: 10 })]
    })
    await expect(projection.pending()).resolves.toHaveLength(1)
  })

  it('resumes an individually deleted Session after a crash before JSON removal', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-delete-intent-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    await repository.saveSession(session('session-1'))
    await repository.ensureSessionProjection(() => repository.loadAll())

    // The durable delete intent is committed before deleteSession removes JSON. Simulate a crash in
    // that cross-store window, then verify startup resumes the delete instead of replaying a save.
    await projection.markPending('project-1', 'session-1', 'delete')
    await repository.reconcilePendingSessionProjection()

    await expect(repository.loadSession('project-1', 'session-1')).resolves.toBeUndefined()
    await expect(client.session.findUnique({ where: { id: 'session-1' } })).resolves.toMatchObject({
      id: 'session-1',
      deletedAtMs: expect.anything()
    })
    await expect(projection.usage()).resolves.toMatchObject({
      sessionCreatedAt: [],
      usageEvents: []
    })
  })

  it('backfills historical JSON numbers by creation time before normal autoincrement', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-backfill-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const files = new SessionRepository(storageRoot)
    await files.saveSession(session('newer', 200))
    await files.saveSession(session('older', 100))

    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    const initialized = await repository.ensureSessionProjection(() => files.loadAll())

    expect(initialized.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'older', number: 1 }),
        expect.objectContaining({ id: 'newer', number: 2 })
      ])
    )
    await expect(repository.loadSession('project-1', 'older')).resolves.toMatchObject({ number: 1 })
    await expect(repository.loadSession('project-1', 'newer')).resolves.toMatchObject({ number: 2 })

    await expect(repository.saveSession(session('latest', 300))).resolves.toMatchObject({
      number: 3
    })
  })

  it('repairs an unindexed historical Session when a ready projection drifts', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-ready-drift-backfill-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })

    const files = new SessionRepository(storageRoot)
    const indexed = await files.saveSession({ ...session('indexed', 100), number: 1 })
    await files.saveSession(session('missing-number', 200))

    const projection = new SessionProjectionRepository(async () => client!)
    await projection.replaceAll([indexed])
    const repository = new SessionRepository(storageRoot, {}, projection)

    const initialized = await repository.ensureSessionProjection(() => files.loadAll())

    expect(initialized.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'indexed', number: 1 }),
        expect.objectContaining({ id: 'missing-number', number: 2 })
      ])
    )
    await expect(repository.loadSession('project-1', 'missing-number')).resolves.toMatchObject({
      number: 2
    })
    const repairedPath = sessionJournalPath(
      join(storageRoot, 'sessions', 'project-1', 'missing-number.json')
    )
    const repairedFile = JSON.parse(await readLogicalSessionText(repairedPath)) as {
      session: PersistedChatSession
    }
    expect(repairedFile.session.number).toBe(2)
    await expect(
      lstat(join(storageRoot, 'sessions', 'project-1', 'missing-number.json'))
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(repairedPath.endsWith('.jsonl')).toBe(true)
    await expect(projection.list()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'indexed', number: 1 }),
        expect.objectContaining({ id: 'missing-number', number: 2 })
      ])
    )
  })

  it('keeps the ready projection when drift includes an invalid historical Session', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-ready-invalid-drift-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })

    const files = new SessionRepository(storageRoot)
    const indexed = await files.saveSession({ ...session('indexed', 100), number: 1 })
    await files.saveSession(sessionWithInvalidProjection('invalid', 200))

    const projection = new SessionProjectionRepository(async () => client!)
    await projection.replaceAll([indexed])
    const repository = new SessionRepository(storageRoot, {}, projection)

    await expect(repository.ensureSessionProjection(() => files.loadAll())).resolves.toMatchObject({
      sessions: [expect.objectContaining({ id: indexed.id, number: 1 })]
    })
    await expect(projection.list()).resolves.toEqual([
      expect.objectContaining({ id: indexed.id, number: 1 })
    ])
    await expect(projection.isReady()).resolves.toBe(true)
  })

  it('scans historical Session authority once while building the projection', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-single-scan-backfill-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const repository = new SessionRepository(
      storageRoot,
      {},
      new SessionProjectionRepository(async () => client!)
    )
    await repository.saveSession(session('session-1'))
    const scan = vi.spyOn(repository, 'loadAllWithDiagnostics')

    await repository.ensureSessionProjection(() => repository.loadAll())

    expect(scan).toHaveBeenCalledOnce()
  })

  it('keeps flagged recovery summary-only until explicitly scheduled', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-single-scan-recovery-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    const pending = session('pending-artifact')
    pending.artifacts![0].path = '/managed/.pending/run-1/report.md'
    const saved = await repository.saveSession(pending)
    await projection.replaceAll([saved])
    const scan = vi.spyOn(repository, 'loadAllWithDiagnostics')

    await repository.ensureSessionProjection(() => repository.loadAll())

    expect(scan).not.toHaveBeenCalled()
  })

  it('keeps a ready summary available when historical authority exceeds the body limit', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-ready-size-limit-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    const saved = await repository.saveSession(session('session-1'))
    await repository.ensureSessionProjection(() => repository.loadAll())
    await restoreLegacyJsonFixture(
      join(storageRoot, 'sessions', saved.projectId, `${saved.id}.json`)
    )
    await truncate(
      join(storageRoot, 'sessions', saved.projectId, `${saved.id}.json`),
      MAX_PERSISTED_SESSION_BYTES + 1
    )

    const loaded = await repository.ensureSessionProjection(async () => {
      const scan = await repository.loadAllWithDiagnostics()
      return {
        ...scan.result,
        diagnostics: { isComplete: scan.isComplete, warnings: scan.warnings ?? [] }
      }
    })

    expect(loaded.result).toBeUndefined()
    expect(loaded.sessions).toMatchObject([{ id: saved.id }])
    expect(await repository.loadSessionWithDiagnostics(saved.projectId, saved.id)).toMatchObject({
      status: 'unreadable'
    })
  })

  it('removes a stale ready projection after oversized authority is moved out', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-size-recovery-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    const saved = await repository.saveSession(session('session-1'))
    await repository.ensureSessionProjection(() => repository.loadAll())
    const authorityPath = join(storageRoot, 'sessions', saved.projectId, `${saved.id}.json`)
    await restoreLegacyJsonFixture(authorityPath)
    await truncate(authorityPath, MAX_PERSISTED_SESSION_BYTES + 1)

    const loadAuthority = async (): Promise<LoadAllSessionsResult> => {
      const scan = await repository.loadAllWithDiagnostics({ mode: 'read-only' })
      return {
        ...scan.result,
        diagnostics: { isComplete: scan.isComplete, warnings: scan.warnings ?? [] }
      }
    }
    await expect(repository.ensureSessionProjection(loadAuthority)).resolves.toMatchObject({
      sessions: [{ id: saved.id }]
    })
    const removedDirectory = join(storageRoot, 'removed-session')
    await mkdir(removedDirectory)
    const authorityFiles = await new SessionJournalStore({
      maxBytes: MAX_PERSISTED_SESSION_BYTES
    }).inspectStorage(authorityPath)
    for (const file of authorityFiles.paths)
      await rename(file, join(removedDirectory, basename(file)))

    expect(await repository.reconcileMissingSessionProjection(saved.projectId, saved.id)).toBe(true)

    await expect(repository.ensureSessionProjection(loadAuthority)).resolves.toMatchObject({
      sessions: []
    })
    await expect(projection.list()).resolves.toEqual([])
  })

  it('isolates an oversized recovery temp from ready summary loading', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-ready-temp-size-limit-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const maxSessionBytes = 64 * 1024
    const repository = new SessionRepository(storageRoot, { maxSessionBytes }, projection)
    const saved = await repository.saveSession(session('session-1'))
    await repository.ensureSessionProjection(() => repository.loadAll())
    const authorityPath = join(storageRoot, 'sessions', saved.projectId, `${saved.id}.json`)
    await restoreLegacyJsonFixture(authorityPath)
    await writeFile(`${authorityPath}.1700000000000-1.tmp`, '', 'utf8')
    await truncate(`${authorityPath}.1700000000000-1.tmp`, maxSessionBytes + 1)

    const loaded = await repository.ensureSessionProjection(async () => {
      const scan = await repository.loadAllWithDiagnostics({ mode: 'read-only' })
      return {
        ...scan.result,
        diagnostics: { isComplete: scan.isComplete, warnings: scan.warnings ?? [] }
      }
    })

    expect(loaded.result).toBeUndefined()
    expect(loaded.sessions).toMatchObject([{ id: saved.id }])
    expect(await repository.loadSessionWithDiagnostics(saved.projectId, saved.id)).toMatchObject({
      status: 'unreadable'
    })
  })

  it('does not reuse retained tombstone numbers during a projection-version rebuild', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-reversion-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    const deleted = await repository.saveSession(session('deleted', 100))
    await repository.deleteSession(deleted.projectId, deleted.id)
    await client.sessionProjectionState.create({
      data: { id: 'session-projection', projectionVersion: 1, completedAt: new Date() }
    })
    const files = new SessionRepository(storageRoot)
    await files.saveSession(session('live', 200))

    const rebuilt = await repository.ensureSessionProjection(() => files.loadAll())

    expect(rebuilt.sessions).toEqual([expect.objectContaining({ id: 'live', number: 2 })])
    await expect(client.session.findUnique({ where: { id: 'deleted' } })).resolves.toMatchObject({
      number: 1,
      deletedAtMs: expect.any(BigInt)
    })
    await expect(
      client.sessionNumberSequence.findUnique({ where: { id: 'global' } })
    ).resolves.toMatchObject({ nextNumber: 3 })
  })

  it('rebuilds version 6 imported summaries without rewriting source history', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'imported-summary-rebuild-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    const imported: PersistedChatSession = {
      ...session('imported'),
      packageOrigin: {
        importId: 'import-1',
        sourceProjectId: 'source-project',
        sourceSessionId: 'source-session',
        importedAt: 1,
        manifestChecksum: 'a'.repeat(64)
      }
    }
    const saved = await repository.saveSession(imported)
    await projection.replaceAll([saved])
    await client.session.update({
      where: { id: saved.id },
      data: { presentedStatus: 'running', needsStartupRecovery: true }
    })
    await client.sessionProjectionState.update({
      where: { id: 'session-projection' },
      data: { projectionVersion: 6 }
    })
    const sourcePath = join(storageRoot, 'sessions', 'project-1', 'imported.json')
    const before = await readFile(sessionJournalPath(sourcePath))
    const files = new SessionRepository(storageRoot)
    const rebuilt = await repository.ensureSessionProjection(() => files.loadAll())
    expect(rebuilt.sessions).toEqual([
      expect.objectContaining({
        id: saved.id,
        presentedStatus: 'idle',
        needsStartupRecovery: false
      })
    ])
    expect(await readFile(sessionJournalPath(sourcePath))).toEqual(before)
    expect(await projection.isReady()).toBe(true)
  })

  it('rejects an invalid backfill before clearing the existing projection', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-rebuild-validation-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    const retained = await repository.saveSession(session('retained', 100))
    await projection.replaceAll([retained])
    await client.sessionProjectionState.update({
      where: { id: 'session-projection' },
      data: { projectionVersion: 1 }
    })
    const files = new SessionRepository(storageRoot)
    await files.saveSession(sessionWithInvalidProjection('invalid', 200))

    await expect(repository.ensureSessionProjection(() => files.loadAll())).rejects.toThrow(
      'Session projection updatedAt must be a non-negative safe integer.'
    )
    await expect(client.session.findUnique({ where: { id: retained.id } })).resolves.toMatchObject({
      id: retained.id,
      deletedAtMs: null
    })
    await expect(
      client.sessionProjectionState.findUnique({ where: { id: 'session-projection' } })
    ).resolves.toMatchObject({ projectionVersion: 1 })
  })

  it('derives degraded summaries from read-only authority instead of stale SQLite rows', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-degraded-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    const stale = await repository.saveSession(session('stale', 100))
    await projection.replaceAll([stale])

    const summaries = await repository.summarizeReadOnlyAuthority({
      sessions: [session('authority', 200)],
      manifest: { version: 1 },
      diagnostics: { isComplete: false, warnings: [] }
    })

    expect(summaries).toEqual([expect.objectContaining({ id: 'authority', number: 2 })])
    await expect(projection.list()).resolves.toEqual([
      expect.objectContaining({ id: 'stale', number: 1 })
    ])
  })

  it('keeps healthy sessions available when rebuild sees an orphaned Project', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-orphan-rebuild-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.createMany({
      data: [
        { id: 'project-1', name: 'Project 1' },
        { id: 'project-2', name: 'Project 2' }
      ]
    })
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    const healthy = await repository.saveSession(session('healthy', 100))
    const files = new SessionRepository(storageRoot)
    await files.saveSession({ ...session('orphan', 200), projectId: 'project-2' })
    await client.project.update({ where: { id: 'project-2' }, data: { deletedAt: new Date() } })
    await projection.replaceAll([healthy])
    await client.sessionProjectionState.update({
      where: { id: 'session-projection' },
      data: { projectionVersion: 1 }
    })

    await expect(repository.ensureSessionProjection(() => files.loadAll())).resolves.toMatchObject({
      sessions: [expect.objectContaining({ id: healthy.id })]
    })
    await expect(projection.isReady()).resolves.toBe(true)
  })

  it('publishes a fresh authority scan when a Session save overlaps initial backfill', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-backfill-race-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const files = new SessionRepository(storageRoot)
    await files.saveSession(session('older', 100))
    const stale = await files.loadAll()

    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    let markAuthorityStarted!: () => void
    const authorityStarted = new Promise<void>((resolve) => {
      markAuthorityStarted = resolve
    })
    let releaseAuthority!: () => void
    const authorityReleased = new Promise<void>((resolve) => {
      releaseAuthority = resolve
    })
    const loadAuthority = vi.fn(async () => {
      markAuthorityStarted()
      await authorityReleased
      return stale
    })

    const first = repository.ensureSessionProjection(loadAuthority)
    const second = repository.ensureSessionProjection(loadAuthority)
    await authorityStarted
    await repository.saveSession(session('concurrent', 200))
    releaseAuthority()

    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(loadAuthority).toHaveBeenCalledOnce()
    expect(firstResult.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'older', number: 1 }),
        expect.objectContaining({ id: 'concurrent', number: 2 })
      ])
    )
    expect(secondResult.sessions).toEqual(firstResult.sessions)
    await expect(projection.isReady()).resolves.toBe(true)
  })

  it('includes a Session save that finishes while projection publication waits for its barrier', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-backfill-barrier-race-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const files = new SessionRepository(storageRoot)
    await files.saveSession(session('older', 100))
    const stale = await files.loadAll()

    const saveStarted = createDeferred<void>()
    const saveReleased = createDeferred<void>()
    let blockNextRename = true
    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(
      storageRoot,
      {
        renameFile: async (source, destination) => {
          if (blockNextRename) {
            blockNextRename = false
            saveStarted.resolve()
            await saveReleased.promise
          }
          await rename(source, destination)
        }
      },
      projection
    )
    const authorityStarted = createDeferred<void>()
    const authorityReleased = createDeferred<void>()
    const initializing = repository.ensureSessionProjection(async () => {
      authorityStarted.resolve()
      await authorityReleased.promise
      return stale
    })

    await authorityStarted.promise
    const saving = repository.saveSession(session('concurrent', 200))
    await saveStarted.promise
    authorityReleased.resolve()
    await Promise.resolve()
    await Promise.resolve()
    saveReleased.resolve()
    await saving

    const initialized = await initializing
    expect(initialized.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'older', number: 1 }),
        expect.objectContaining({ id: 'concurrent', number: 2 })
      ])
    )
  })

  it('does not restore a missing Session deleted while projection publication is suspended', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-session-backfill-missing-delete-'))
    initDataRoot(storageRoot)
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Project' } })
    const files = new SessionRepository(storageRoot)
    await files.saveSession(session('deleted', 100))
    const stale = await files.loadAll()
    await files.deleteSession('project-1', 'deleted')

    const projection = new SessionProjectionRepository(async () => client!)
    const repository = new SessionRepository(storageRoot, {}, projection)
    const authorityStarted = createDeferred<void>()
    const authorityReleased = createDeferred<void>()
    const initializing = repository.ensureSessionProjection(async () => {
      authorityStarted.resolve()
      await authorityReleased.promise
      return stale
    })

    await authorityStarted.promise
    await repository.deleteSession('project-1', 'deleted')
    authorityReleased.resolve()

    const initialized = await initializing
    expect(initialized.sessions).toEqual([])
    await expect(projection.usage()).resolves.toMatchObject({
      sessionCreatedAt: [],
      usageEvents: []
    })
  })
})
