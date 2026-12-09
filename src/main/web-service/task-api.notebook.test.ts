import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  materializeSessionConversationGraph,
  type PersistedChatSession
} from '../../shared/session-persistence'
import {
  NotebookBackgroundRunError,
  type NotebookBackgroundRunReceipt,
  type NotebookBackgroundRunResult
} from '../../shared/notebook'
import { createTaskCallerContext } from '../caller-context'
import { bindNotebookApprovals } from '../composition/notebook-approvals'
import { directNotebookExecutionScope } from '../notebook/direct-execution-approval'
import type { NotebookExecutionApproval } from '../notebook/runtime-service'
import type { NotebookNetworkStatus } from '../../shared/notebook-network'
import type { ApplicationCommandByNameDispatcher } from '../application-command-composition-contract'
import { HeadlessTaskApi } from './task-api'

const session = (overrides: Partial<PersistedChatSession> = {}): PersistedChatSession =>
  materializeSessionConversationGraph({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Notebook task',
    cwd: '/workspace/session-1',
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    messages: [
      {
        id: 'prompt-1',
        role: 'user',
        content: 'Prepare the data.',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      }
    ],
    ...overrides
  })

const commands = (current: PersistedChatSession): ApplicationCommandByNameDispatcher => ({
  commandNames: () => [],
  invoke: async (name) => {
    if (name === 'sessions:load-one') return current
    if (name === 'sessions:load-all') return { sessions: [current] }
    throw new Error(`Unexpected command: ${name}`)
  }
})

const receipt: NotebookBackgroundRunReceipt = {
  runId: 'run-1',
  executionType: 'python-notebook-run',
  projectId: 'project-1',
  sessionId: 'session-1',
  status: 'queued',
  acceptedAt: 2,
  lifecycleScope: 'app-process',
  submissionIdentity: 'notebook-request-1'
}

const completedRun = {
  runId: receipt.runId,
  cellId: 'cell-1',
  source: 'agent',
  kernelKind: 'python',
  startedAt: 2,
  status: 'completed',
  script: 'print(42)',
  text: { stdout: '42', stderr: '', traceback: '', plain: [] },
  outputs: [],
  workingFiles: [],
  inputFiles: [],
  notebookSessionRoot: '/workspace/notebooks',
  dataRoot: '/workspace/data',
  runtimeRoot: '/workspace/runtime',
  kernelName: 'python3'
} satisfies NotebookBackgroundRunResult['run']

const { readEffectiveConfigMock, resolveSshBinaryMock } = vi.hoisted(() => ({
  readEffectiveConfigMock: vi.fn(async () => ({})),
  resolveSshBinaryMock: vi.fn(() => 'ssh')
}))

vi.mock('@aipoch/compute/node', () => ({
  readEffectiveConfig: readEffectiveConfigMock,
  resolveSshBinary: resolveSshBinaryMock
}))

it('tracks one protection setup through retries and a declined Windows prompt', async () => {
  const setup = Promise.withResolvers<NotebookNetworkStatus>()
  const invoke = vi.fn(async (name: string) => {
    if (name === 'settings:get-notebook-network-status')
      return { kind: 'setupRequired', platform: 'win32', reasons: ['windowsProfileMissing'] }
    if (name === 'settings:install-notebook-network') return setup.promise
    throw new Error(`Unexpected command: ${name}`)
  })
  const api = new HeadlessTaskApi({
    commands: { commandNames: () => [], invoke },
    agent: {} as never
  })
  vi.spyOn(api, 'supportsNotebookProtectionSetup').mockReturnValue(true)
  let authorizationCurrent = true
  const local = createTaskCallerContext({
    authenticatedLocalBearer: true,
    isAuthorizationCurrent: () => authorizationCurrent
  })
  const remote = createTaskCallerContext({ location: 'remote' })
  try {
    await expect(
      api.runWithCallerContext(remote, () => api.startNotebookProtectionOperation('remote'))
    ).rejects.toThrow(/local connection/)
    await api.runWithCallerContext(local, async () => {
      const initial = { operationId: 'protection-1', status: 'preparing' }
      const submission = api.startNotebookProtectionOperation('protection-1')
      expect(await api.startNotebookProtectionOperation('protection-1')).toEqual(initial)
      expect(await api.startNotebookProtectionOperation('protection-2')).toEqual(initial)
      expect(await submission).toEqual(initial)
      expect(invoke).toHaveBeenCalledWith('settings:install-notebook-network', expect.anything())
      expect(api.hasActiveWork()).toBe(true)
      authorizationCurrent = false
      setup.resolve({
        kind: 'setupRequired',
        platform: 'win32',
        reasons: ['windowsProfileMissing'],
        windowsRuntimeSetup: { downloadBytes: 0, canCancel: false, cancelled: true }
      })
      await vi.waitFor(() =>
        expect(api.getNotebookProtectionOperation('protection-1').status).toBe('cancelled')
      )
      expect((await api.startNotebookProtectionOperation('protection-1')).status).toBe('cancelled')
      expect(api.getNotebookProtectionOperation('unknown').status).toBe('unconfirmed')
      expect(api.hasActiveWork()).toBe(false)
      expect(invoke.mock.calls.map(([name]) => name)).toEqual([
        'settings:get-notebook-network-status',
        'settings:install-notebook-network'
      ])
    })
  } finally {
    await api.dispose()
  }
})

describe('HeadlessTaskApi Notebook execution', () => {
  it('preserves an actionable runtime choice error on the original request after restart', async () => {
    const submissionRoot = await mkdtemp(join(tmpdir(), 'osci-notebook-runtime-choice-'))
    const current = session()
    const branchId = current.conversationGraph!.frames[0]!.activeBranchId
    const makeApi = (): HeadlessTaskApi =>
      new HeadlessTaskApi(
        {
          commands: commands(current),
          agent: {} as never,
          notebook: {
            getBackgroundRun: async () => {
              throw new NotebookBackgroundRunError(
                { code: 'BACKGROUND_RUN_NOT_FOUND', stage: 'query', retryable: true, hint: '' },
                'No matching Run'
              )
            },
            executeBackground: async () => {
              throw new Error(
                'Several python environments are enabled. Choose the kernel/environment with list_notebook_runtimes and notebook_bind_runtime before executing code.'
              )
            }
          } as never
        },
        { submissionRoot }
      )
    const api = makeApi()
    const recovered = makeApi()
    try {
      await api.runWithCallerContext(
        createTaskCallerContext({ authenticatedLocalBearer: true }),
        () =>
          expect(
            api.executeNotebook('runtime-choice-required', {
              projectId: current.projectId,
              sessionId: current.id,
              branchId,
              language: 'python',
              code: 'print(42)'
            })
          ).rejects.toMatchObject({
            code: 'notebook_runtime_selection_required',
            message: expect.stringContaining('list_notebook_runtimes')
          })
      )
      await recovered.runWithCallerContext(
        createTaskCallerContext({ authenticatedLocalBearer: true }),
        () =>
          expect(
            recovered.getNotebookRun({
              projectId: current.projectId,
              sessionId: current.id,
              branchId,
              requestId: 'runtime-choice-required'
            })
          ).resolves.toMatchObject({
            requestId: 'runtime-choice-required',
            status: 'failed',
            code: 'notebook_execution_admission_failed',
            reasonCode: 'notebook_runtime_selection_required',
            next: { action: 'list_notebook_runtimes', arguments: { language: 'python' } }
          })
      )
    } finally {
      await Promise.all([api.dispose(), recovered.dispose()])
      await rm(submissionRoot, { recursive: true, force: true })
    }
  })

  it('rechecks an accepted Notebook branch after the originating HTTP request closes', async () => {
    const current = session()
    const branchId = current.conversationGraph!.frames[0]!.activeBranchId
    let authorized = true
    const responseFinished = Promise.withResolvers<void>()
    let recheck: Promise<void> | undefined
    const api = new HeadlessTaskApi({
      commands: commands(current),
      agent: {} as never,
      notebook: {
        executeBackground: async () => {
          const direct = directNotebookExecutionScope.getStore()!
          recheck = responseFinished.promise.then(() => direct.assertActiveBranch())
          return receipt
        }
      } as never
    })
    await api.runWithCallerContext(
      createTaskCallerContext({
        authenticatedLocalBearer: true,
        isAuthorizationCurrent: () => authorized
      }),
      () =>
        api.executeNotebook('accepted-notebook-request', {
          projectId: current.projectId,
          sessionId: current.id,
          branchId,
          language: 'python',
          code: 'print(42)'
        })
    )
    authorized = false
    expect(recheck).toBeDefined()
    responseFinished.resolve()
    await expect(recheck).resolves.toBeUndefined()
  })

  it('reports a missing release receipt as unconfirmed and preserves other lookup errors', async () => {
    const current = session()
    const getResourceRelease = vi
      .fn()
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('Unknown release operation'), {
          code: 'notebook_release_receipt_missing'
        })
      })
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('Wrong scope'), { code: 'notebook_release_scope_mismatch' })
      })
      .mockImplementationOnce(() => {
        throw new Error('The resource owner is unavailable')
      })
    const releaseSessionResources = vi.fn()
    const api = new HeadlessTaskApi({
      commands: commands(current),
      agent: {} as never,
      notebook: {
        getProjectResources: vi.fn(),
        getResourceRelease,
        releaseSessionResources
      } as never
    })
    const scope = { projectId: current.projectId, sessionId: current.id }
    const operationId = '5c1000a6-e5a9-4978-a131-23ea29f53a48'
    await expect(api.getNotebookResources({ ...scope, operationId })).resolves.toMatchObject({
      operationId,
      status: 'unconfirmed',
      next: [{ action: 'get_notebook_resources', arguments: scope }]
    })
    await expect(api.getNotebookResources({ ...scope, operationId })).rejects.toMatchObject({
      code: 'notebook_release_not_found'
    })
    await expect(api.getNotebookResources({ ...scope, operationId })).rejects.toMatchObject({
      code: 'notebook_resource_release_unavailable'
    })
    expect(releaseSessionResources).not.toHaveBeenCalled()
  })

  it('binds a direct execution to the writable active branch and durable request ID', async () => {
    const current = session()
    const branchId = current.conversationGraph!.frames[0]!.activeBranchId
    const executeBackground = vi.fn(async (): Promise<NotebookBackgroundRunReceipt> => receipt)
    const api = new HeadlessTaskApi({
      commands: commands(current),
      agent: {} as never,
      notebook: { executeBackground, getBackgroundRun: vi.fn() } as never
    })

    await api.runWithCallerContext(
      createTaskCallerContext({ authenticatedLocalBearer: true }),
      () =>
        api.executeNotebook('notebook-request-1', {
          projectId: current.projectId,
          sessionId: current.id,
          branchId,
          language: 'python',
          code: 'x = 41'
        })
    )

    expect(executeBackground).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: current.projectId,
        sessionId: current.id,
        workspaceCwd: current.cwd,
        branchId,
        code: 'x = 41',
        language: 'python',
        executionInvocationId: 'notebook-request-1',
        background: true,
        source: 'agent',
        inputKind: 'cell'
      }),
      expect.any(AbortSignal)
    )
  })

  it.each([true, false])(
    'returns a first binding review and records approval=%s on the same request',
    async (approve) => {
      const submissionRoot = await mkdtemp(join(tmpdir(), 'osci-notebook-decision-'))
      let runExists = false
      const current = session()
      const scope = { projectId: current.projectId, sessionId: current.id }
      const branchId = current.conversationGraph!.frames[0]!.activeBranchId
      const requestId = 'notebook-request-1'
      const input = { ...scope, branchId, language: 'python', code: 'print(42)' }
      const executeBackground = vi.fn(async () => {
        if (
          !(await directNotebookExecutionScope.getStore()?.approve({
            ...scope,
            title: 'Confirm Notebook kernel and environment',
            rawInput: {
              notebookRuntimeSelection: { language: 'python', runtimeId: 'fixture-python' }
            }
          }))
        )
          throw new Error('Runtime approval declined')
        runExists = true
        return receipt
      })
      const getBackgroundRun = vi.fn(async () => {
        if (!runExists)
          throw new NotebookBackgroundRunError(
            { code: 'BACKGROUND_RUN_NOT_FOUND', stage: 'query', retryable: true, hint: '' },
            'No matching Run'
          )
        return {
          receipt: { ...receipt, status: 'completed' },
          run: { ...completedRun, messageBranchId: branchId }
        }
      })
      const makeApi = (): HeadlessTaskApi =>
        new HeadlessTaskApi(
          {
            commands: commands(current),
            agent: {
              withSessionAvailable: async (
                _project: string,
                _session: string,
                run: () => Promise<unknown>
              ) => run()
            } as never,
            notebook: { executeBackground, getBackgroundRun } as never
          },
          { submissionRoot }
        )
      const api = makeApi()
      const recovered = makeApi()
      const result = approve
        ? { receipt: { submissionIdentity: requestId, status: 'completed' } }
        : { requestId, status: 'failed', code: 'notebook_review_declined' }
      try {
        await api.runWithCallerContext(
          createTaskCallerContext({ authenticatedLocalBearer: true }),
          async () => {
            const pending = await api.executeNotebook(requestId, input)
            expect(pending).toMatchObject({ requestId, status: 'waiting_for_user' })
            await expect(api.getNotebookRun({ ...scope, branchId, requestId })).resolves.toEqual(
              pending
            )
            await expect(api.executeNotebook(requestId, input)).resolves.toEqual(pending)
            await expect(
              api.executeNotebook(requestId, { ...input, code: 'print(0)' })
            ).rejects.toMatchObject({ code: 'submission_conflict' })
            const [reference] = await api.listInteractions(scope)
            expect(reference).toMatchObject({
              owner: 'user',
              notebookReview: { kind: 'runtime', language: 'python' }
            })
            const detail = await api.getInteraction(reference.id, scope)
            expect(detail).toMatchObject({ request: { input: { runtimeId: 'fixture-python' } } })
            const decision = {
              optionId: reference.actions[approve ? 0 : 1],
              expectedRevision: 0,
              expectedBranchId: branchId,
              expectedLanguage: 'python' as const
            }
            await expect(
              api.respondPermission(reference.id, scope, { ...decision, source: 'delegated_agent' })
            ).rejects.toMatchObject({ code: 'interaction_revision_conflict' })
            await expect(
              api.respondPermission(reference.id, scope, { ...decision, source: 'user_relay' })
            ).resolves.toMatchObject({ changed: true, interaction: { state: 'responded' } })
            await vi.waitFor(async () =>
              expect(await api.getNotebookRun({ ...scope, branchId, requestId })).toMatchObject(
                result
              )
            )
          }
        )
        await api.dispose()
        await recovered.runWithCallerContext(
          createTaskCallerContext({ authenticatedLocalBearer: true }),
          async () => {
            await expect(
              recovered.getNotebookRun({ ...scope, branchId, requestId })
            ).resolves.toMatchObject(result)
            await expect(recovered.executeNotebook(requestId, input)).resolves.toMatchObject(
              approve ? result.receipt! : result
            )
          }
        )
        expect(executeBackground).toHaveBeenCalledOnce()
      } finally {
        await Promise.all([api.dispose(), recovered.dispose()])
        await rm(submissionRoot, { recursive: true, force: true })
      }
    }
  )

  it.each([true, false])(
    'relays a direct code review after the Notebook Run is admitted, approved=%s',
    async (approve) => {
      const current = session()
      const scope = { projectId: current.projectId, sessionId: current.id }
      const branchId = current.conversationGraph!.frames[0]!.activeBranchId
      const requestId = receipt.submissionIdentity
      const lookup = { ...scope, branchId, requestId }
      const code = 'print(42)'
      const input = { ...scope, branchId, language: 'python', code }
      let approveCode!: NotebookExecutionApproval
      const originalOwner = vi.fn(async () => false)
      bindNotebookApprovals(
        {
          setExecutionApproval(approve) {
            approveCode = approve
          },
          setRuntimeBindingApproval: vi.fn()
        },
        () => ({
          getState: () => ({ permissionProfiles: {} }) as never,
          requestAppApproval: originalOwner,
          pendingNotebookReviews: () => []
        })
      )
      const reviewStarted = Promise.withResolvers<void>()
      const startReview = Promise.withResolvers<void>()
      const kernelDispatch = vi.fn()
      let result: Promise<boolean> | undefined
      const executeBackground = vi.fn(async () => {
        result = startReview.promise.then(async () => {
          const allowed = approveCode({
            ...scope,
            title: 'Review potentially destructive code',
            rawInput: {
              code,
              notebookCodeRisk: {
                ...scope,
                messageBranchId: branchId,
                runId: receipt.runId,
                language: 'python',
                risks: [{ operation: 'test risk', source: code, line: 1 }]
              }
            }
          })
          reviewStarted.resolve()
          if (!(await allowed)) return false
          kernelDispatch()
          return true
        })
        return receipt
      })
      const api = new HeadlessTaskApi({
        commands: commands(current),
        agent: {
          withSessionAvailable: async (
            _project: string,
            _session: string,
            operation: () => Promise<unknown>
          ) => operation()
        } as never,
        notebook: {
          executeBackground,
          getBackgroundRun: async () => ({
            receipt,
            run: { ...completedRun, status: 'queued', messageBranchId: branchId }
          })
        } as never
      })
      try {
        await api.runWithCallerContext(
          createTaskCallerContext({ authenticatedLocalBearer: true }),
          async () => {
            await expect(api.executeNotebook(requestId, input)).resolves.toEqual(receipt)
            startReview.resolve()
            await reviewStarted.promise
            const review = await vi.waitFor(async () => {
              const current = await api.getNotebookRun(lookup)
              expect(current).toMatchObject({ requestId, status: 'waiting_for_user' })
              return current as { interactionId: string }
            })
            expect(kernelDispatch).not.toHaveBeenCalled()
            expect(originalOwner).not.toHaveBeenCalled()
            expect(await api.listInteractions(scope)).toEqual([
              expect.objectContaining({
                id: review.interactionId,
                branchId,
                notebookReview: { kind: 'code', language: 'python' }
              })
            ])
            const detail = await api.getInteraction(review.interactionId, scope)
            expect(detail).toMatchObject({
              request: { input: { code, runId: receipt.runId, riskCount: 1 } }
            })
            await expect(api.executeNotebook(requestId, input)).resolves.toEqual(review)
            const decision = {
              optionId: detail.actions[approve ? 0 : 1],
              expectedRevision: detail.revision,
              expectedBranchId: branchId,
              expectedLanguage: 'python' as const,
              source: 'user_relay' as const
            }
            await expect(
              api.respondPermission(review.interactionId, scope, {
                ...decision,
                expectedBranchId: 'other-branch'
              })
            ).rejects.toMatchObject({ code: 'interaction_revision_conflict' })
            await expect(
              api.respondPermission(review.interactionId, scope, decision)
            ).resolves.toMatchObject({ changed: true, interaction: { state: 'responded' } })
            await expect(result).resolves.toBe(approve)
            expect(kernelDispatch).toHaveBeenCalledTimes(approve ? 1 : 0)
            expect(executeBackground).toHaveBeenCalledOnce()
            expect(await api.listInteractions(scope)).toEqual([])
          }
        )
      } finally {
        await api.dispose()
      }
    }
  )

  it('recovers an interrupted Notebook admission without reopening the approval', async () => {
    const submissionRoot = await mkdtemp(join(tmpdir(), 'osci-notebook-admission-'))
    const current = session()
    const scope = { projectId: current.projectId, sessionId: current.id }
    const branchId = current.conversationGraph!.frames[0]!.activeBranchId
    const requestId = 'notebook-restart-1'
    const lookup = { ...scope, branchId, requestId }
    const input = { ...scope, branchId, language: 'python', code: 'print(42)' }
    const executeBackground = vi.fn(async () => {
      await directNotebookExecutionScope.getStore()!.approve({
        ...scope,
        title: 'Confirm Notebook kernel and environment',
        rawInput: {
          notebookRuntimeSelection: { language: 'python', runtimeId: 'fixture-python' }
        }
      })
      throw new Error('Execution never reached durable Run admission')
    })
    const getBackgroundRun = vi.fn(async () => {
      throw new NotebookBackgroundRunError(
        { code: 'BACKGROUND_RUN_NOT_FOUND', stage: 'query', retryable: true, hint: '' },
        'No matching Run'
      )
    })
    const makeApi = (target = current): HeadlessTaskApi =>
      new HeadlessTaskApi(
        {
          commands: commands(target),
          agent: {} as never,
          notebook: { executeBackground, getBackgroundRun } as never
        },
        { submissionRoot }
      )
    const caller = createTaskCallerContext({ authenticatedLocalBearer: true })
    const before = makeApi()
    const after = makeApi()
    const other = session({ id: 'session-2' })
    const otherApi = makeApi(other)
    try {
      await before.runWithCallerContext(caller, async () => {
        await expect(before.executeNotebook(requestId, input)).resolves.toMatchObject({
          requestId,
          status: 'waiting_for_user'
        })
      })
      await before.dispose()
      await after.runWithCallerContext(caller, async () => {
        const unconfirmed = { requestId, status: 'unconfirmed' }
        await expect(after.getNotebookRun(lookup)).resolves.toEqual(unconfirmed)
        await expect(after.executeNotebook(requestId, input)).resolves.toEqual(unconfirmed)
        await expect(
          after.executeNotebook(requestId, { ...input, code: 'print(0)' })
        ).rejects.toMatchObject({ code: 'submission_conflict' })
      })
      await otherApi.runWithCallerContext(caller, async () => {
        const otherScope = {
          ...lookup,
          sessionId: other.id,
          branchId: other.conversationGraph!.frames[0]!.activeBranchId
        }
        await expect(otherApi.getNotebookRun(otherScope)).rejects.toMatchObject({
          code: 'notebook_run_not_found'
        })
        const { requestId, ...otherInput } = otherScope
        await expect(
          otherApi.executeNotebook(requestId, {
            ...otherInput,
            language: 'python',
            code: input.code
          })
        ).rejects.toMatchObject({ code: 'submission_conflict' })
      })
      expect(executeBackground).toHaveBeenCalledOnce()
    } finally {
      await Promise.all([before.dispose(), after.dispose(), otherApi.dispose()])
      await rm(submissionRoot, { recursive: true, force: true })
    }
  })

  it('rejects read-only Sessions and branch changes before starting execution', async () => {
    const current = session({ packageOrigin: {} as never })
    const executeBackground = vi.fn()
    const api = new HeadlessTaskApi({
      commands: commands(current),
      agent: {} as never,
      notebook: { executeBackground, getBackgroundRun: vi.fn() } as never
    })
    const caller = createTaskCallerContext({ authenticatedLocalBearer: true })
    const branchId = current.conversationGraph!.frames[0]!.activeBranchId

    await expect(
      api.runWithCallerContext(caller, () =>
        api.executeNotebook('request-1', {
          projectId: current.projectId,
          sessionId: current.id,
          branchId,
          language: 'r',
          code: 'x <- 1'
        })
      )
    ).rejects.toMatchObject({ code: 'session_read_only' })

    await expect(
      api.runWithCallerContext(caller, () =>
        api.executeNotebook('request-2', {
          projectId: current.projectId,
          sessionId: current.id,
          branchId: 'stale-branch',
          language: 'r',
          code: 'x <- 1'
        })
      )
    ).rejects.toMatchObject({ code: 'session_read_only' })
    expect(executeBackground).not.toHaveBeenCalled()

    const writable = session()
    const writableApi = new HeadlessTaskApi({
      commands: commands(writable),
      agent: {} as never,
      notebook: { executeBackground, getBackgroundRun: vi.fn() } as never
    })
    await expect(
      writableApi.runWithCallerContext(caller, () =>
        writableApi.executeNotebook('request-3', {
          projectId: writable.projectId,
          sessionId: writable.id,
          branchId: 'stale-branch',
          language: 'r',
          code: 'x <- 1'
        })
      )
    ).rejects.toMatchObject({ code: 'session_branch_conflict' })
  })

  it('looks up the original request without creating a replacement execution', async () => {
    const current = session()
    const branchId = current.conversationGraph!.frames[0]!.activeBranchId
    const stdout = 'x'.repeat(2 * 1024 * 1024)
    const result = {
      receipt: { ...receipt, status: 'completed' },
      run: {
        ...completedRun,
        messageBranchId: branchId,
        script: 'x'.repeat(20 * 1024),
        text: { stdout, stderr: '', traceback: '', plain: [stdout] },
        outputs: [
          { type: 'stream', name: 'stdout', text: stdout },
          { type: 'display', data: { 'image/png': 'a'.repeat(4 * 1024 * 1024) } }
        ]
      }
    } satisfies NotebookBackgroundRunResult
    const getBackgroundRun = vi.fn(async () => result)
    const api = new HeadlessTaskApi({
      commands: commands(current),
      agent: {} as never,
      notebook: { executeBackground: vi.fn(), getBackgroundRun } as never
    })

    const response = await api.runWithCallerContext(
      createTaskCallerContext({ authenticatedLocalBearer: true }),
      () =>
        api.getNotebookRun({
          projectId: current.projectId,
          sessionId: current.id,
          branchId,
          requestId: 'notebook-request-1'
        })
    )
    expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThan(64 * 1024)
    expect(response).toMatchObject({
      receipt: result.receipt,
      run: {
        runId: receipt.runId,
        status: 'completed',
        script: 'x'.repeat(16 * 1024),
        scriptTruncated: true,
        text: { stdout: 'x'.repeat(32 * 1024), stderr: '', traceback: '' },
        textTruncated: true,
        outputReferences: [
          { index: 0, type: 'stream', truncated: true },
          { index: 1, type: 'display', deferredImageTypes: ['image/png'] }
        ]
      }
    })
    expect(getBackgroundRun).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: current.projectId,
        sessionId: current.id,
        workspaceCwd: current.cwd,
        branchId,
        submissionIdentity: 'notebook-request-1'
      })
    )
  })
})

describe('HeadlessTaskApi Notebook history scope', () => {
  it('validates the Project and Message Branch before reading Notebook storage', async () => {
    const current = session()
    const branchId = current.conversationGraph!.frames[0]!.activeBranchId
    const scope = { projectId: current.projectId, sessionId: current.id, branchId }
    const readAgentRunIndex = vi.fn(async () => [])
    const readAgentRun = vi.fn(async () => ({ ...completedRun, messageBranchId: branchId }))
    const api = new HeadlessTaskApi({
      commands: commands(current),
      agent: {} as never,
      notebook: { readAgentRunIndex, readAgentRun } as never
    })

    for (const [override, code] of [
      [{ projectId: 'another-project' }, 'session_project_mismatch'],
      [{ branchId: 'another-branch' }, 'session_branch_not_found'],
      [{ sessionId: '../outside' }, 'invalid_request']
    ] as const) {
      await expect(api.listNotebookRuns({ ...scope, ...override })).rejects.toMatchObject({ code })
      await expect(
        api.getNotebookRunDetail({ ...scope, ...override, runId: completedRun.runId })
      ).rejects.toMatchObject({ code })
      await expect(
        api.readNotebookRunOutput({
          ...scope,
          ...override,
          runId: completedRun.runId,
          field: 'stdout'
        })
      ).rejects.toMatchObject({ code })
    }
    expect(readAgentRunIndex).not.toHaveBeenCalled()
    expect(readAgentRun).not.toHaveBeenCalled()

    await expect(api.listNotebookRuns(scope)).resolves.toMatchObject({ ...scope, items: [] })
    await expect(
      api.getNotebookRunDetail({ ...scope, runId: completedRun.runId })
    ).resolves.toMatchObject({ ...scope, stdout: '42' })
    const output = { ...scope, runId: completedRun.runId, field: 'stdout' }
    await expect(api.readNotebookRunOutput(output)).resolves.toMatchObject({
      ...scope,
      runId: completedRun.runId,
      content: '42',
      offset: 0
    })
    readAgentRun.mockResolvedValueOnce({ ...completedRun, messageBranchId: 'another-branch' })
    await expect(api.readNotebookRunOutput(output)).rejects.toMatchObject({
      code: 'notebook_run_not_found'
    })
  })
})

describe('HeadlessTaskApi Compute Host management', () => {
  const host = {
    id: 'host-1',
    providerId: 'ssh:cluster',
    displayName: 'Cluster',
    shape: 'direct_ssh' as const,
    executionMode: 'direct_ssh' as const,
    sshAlias: 'cluster',
    sshOverrides: undefined,
    authentication: undefined,
    scratchRoot: undefined,
    scratchPinned: false,
    concurrencyLimit: undefined,
    probeResult: undefined,
    detailsDoc: '',
    detailsUpdatedAt: undefined,
    detailsUpdatedBy: undefined,
    createdAt: 1,
    updatedAt: 1
  }

  it('projects non-secret host operations and retains hosts blocked by jobs', async () => {
    const compute = {
      list: vi.fn(async () => [host]),
      save: vi.fn(async () => host),
      probe: vi.fn(async () => ({ ok: true, probedAt: 'now', exitCode: 0, errorTail: null })),
      deletionStatus: vi.fn(async () => ({
        blockedByJobs: true,
        blockingJobs: [
          {
            jobId: 'job-1',
            projectId: 'project-1',
            sessionId: 'session-1',
            status: 'running' as const,
            intent: 'research',
            createdAt: 1
          }
        ]
      })),
      delete: vi.fn()
    }
    const api = new HeadlessTaskApi({ commands: commands(session()), agent: {} as never, compute })
    const caller = createTaskCallerContext({ authenticatedLocalBearer: true })

    await expect(api.runWithCallerContext(caller, () => api.listComputeHosts())).resolves.toEqual({
      hosts: [expect.objectContaining({ providerId: host.providerId, sshAlias: host.sshAlias })]
    })
    await expect(
      api.runWithCallerContext(caller, () => api.saveComputeHost({ sshAlias: 'cluster' }))
    ).resolves.toEqual(expect.objectContaining({ providerId: host.providerId }))
    expect(compute.save).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: host.providerId, sshAlias: 'cluster' })
    )
    await expect(
      api.runWithCallerContext(caller, () => api.testComputeHost({ providerId: host.providerId }))
    ).resolves.toMatchObject({ providerId: host.providerId, probe: { ok: true } })
    await expect(
      api.runWithCallerContext(caller, () => api.removeComputeHost({ providerId: host.providerId }))
    ).resolves.toMatchObject({
      providerId: host.providerId,
      removed: false,
      blockedByJobs: true,
      blockingJobs: [expect.objectContaining({ jobId: 'job-1' })]
    })
    expect(compute.delete).not.toHaveBeenCalled()
  })

  it('projects an SSH alias effective address, account and port without config secrets', async () => {
    readEffectiveConfigMock.mockResolvedValueOnce({
      hostname: 'compute.example.org',
      user: 'ubuntu',
      port: '2222',
      identityfile: '/private/ssh/id_ed25519'
    })
    const api = new HeadlessTaskApi({
      commands: commands(session()),
      agent: {} as never,
      compute: {
        list: vi.fn(async () => [host]),
        save: vi.fn(async () => host),
        probe: vi.fn(),
        deletionStatus: vi.fn(),
        delete: vi.fn()
      }
    })

    const result = await api.runWithCallerContext(
      createTaskCallerContext({ authenticatedLocalBearer: true }),
      () => api.listComputeHosts()
    )

    expect(result.hosts[0]).toMatchObject({
      address: 'compute.example.org',
      username: 'ubuntu',
      port: 2222
    })
    expect(JSON.stringify(result.hosts[0])).not.toContain('identityfile')
    expect(JSON.stringify(result.hosts[0])).not.toContain('/private/ssh/id_ed25519')
    expect(readEffectiveConfigMock).toHaveBeenCalledWith('cluster', 'ssh')
  })

  it('falls back to the alias and default port when effective SSH config is unavailable', async () => {
    readEffectiveConfigMock.mockRejectedValueOnce(new Error('ssh config unavailable'))
    const api = new HeadlessTaskApi({
      commands: commands(session()),
      agent: {} as never,
      compute: {
        list: vi.fn(async () => [host]),
        save: vi.fn(async () => host),
        probe: vi.fn(),
        deletionStatus: vi.fn(),
        delete: vi.fn()
      }
    })

    const result = await api.runWithCallerContext(
      createTaskCallerContext({ authenticatedLocalBearer: true }),
      () => api.listComputeHosts()
    )

    expect(result.hosts[0]).toMatchObject({ address: 'cluster', port: 22 })
    expect(result.hosts[0]).not.toHaveProperty('username')
  })

  it('paginates Compute Host listings with a stable offset cursor', async () => {
    const second = { ...host, providerId: 'ssh:cluster/2', sshAlias: 'cluster-2' }
    const api = new HeadlessTaskApi({
      commands: commands(session()),
      agent: {} as never,
      compute: {
        list: vi.fn(async () => [host, second]),
        save: vi.fn(),
        probe: vi.fn(),
        deletionStatus: vi.fn(),
        delete: vi.fn()
      }
    })
    const caller = createTaskCallerContext({ authenticatedLocalBearer: true })

    await expect(
      api.runWithCallerContext(caller, () => api.listComputeHosts({ limit: 1 }))
    ).resolves.toEqual({
      hosts: [expect.objectContaining({ providerId: host.providerId })],
      nextCursor: '1'
    })
    await expect(
      api.runWithCallerContext(caller, () => api.listComputeHosts({ cursor: '1', limit: 1 }))
    ).resolves.toEqual({
      hosts: [expect.objectContaining({ providerId: second.providerId })]
    })
  })

  it('rejects Compute Host operations from remote callers', async () => {
    const api = new HeadlessTaskApi({
      commands: commands(session()),
      agent: {} as never,
      compute: {
        list: vi.fn(),
        save: vi.fn(),
        probe: vi.fn(),
        deletionStatus: vi.fn(),
        delete: vi.fn()
      }
    })
    await expect(
      api.runWithCallerContext(
        createTaskCallerContext({ location: 'remote', authenticatedLocalBearer: false }),
        () => api.listComputeHosts()
      )
    ).rejects.toMatchObject({ code: 'task_relay_required' })
  })
})
