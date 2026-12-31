import { AuthorizedDirectoriesDelivery } from '../local-fs/authorized-directories'
import type { ActiveSession, ClientConnection, PromptResponse } from '@agentclientprotocol/sdk'
import { rmSync } from 'node:fs'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi, type Mock } from 'vitest'

import type { AcpPromptRequest } from '../../shared/acp'
import { CODEX_HISTORY_REPLAY_DESTINATION_CHANGED } from '../../shared/application-command-contract'
import { assertCodexHistoryReplayDestination } from '../session-persistence/runtime-attachment-recovery'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { NotebookExecutionIntent, withNotebookExecutionIntent } from '../notebook/execution-intent'
import type { ActivePlanProjection } from '../../shared/session-plan/contract'
import { getAgentFramework, opencodeFramework } from '../agent-framework'
import type { ArtifactTurnHandle } from './artifact-turn-owner'
import type { AcpBackendGenerationView } from './backend-generation-owner'
import type { ContextWindowTurnHandle } from './context-usage-tracker'
import { AcpPromptOutcomeFinalizer } from './prompt-outcome-finalizer'
import type { ReadyPreparedPromptHandle } from './prompt-preparation-owner'
import {
  AcpPromptTurnWorkflow,
  attachScheduleTurnContext,
  type AcpPromptTurnWorkflowOptions
} from './prompt-turn-workflow'
import { AcpProviderPromptExecutor } from './provider-prompt-executor'
import { AcpProviderPromptSerializationOwner } from './provider-prompt-serialization-owner'
import { AcpSessionAggregate } from './session-aggregate'
import { AcpSessionInteractionOwner } from './session-interaction-owner'
import type { TurnSkillHandle } from './turn-skill-owner'

import { taskRunTracing } from './task-run-tracing'

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void }
type Harness = {
  admitPlan: Mock<AcpPromptTurnWorkflowOptions['plan']['admit']>
  artifacts: {
    open: Mock<AcpPromptTurnWorkflowOptions['artifacts']['open']>
    promptMessageIdFor: Mock<AcpPromptTurnWorkflowOptions['artifacts']['promptMessageIdFor']>
    publish: Mock<AcpPromptTurnWorkflowOptions['artifacts']['publish']>
    dispose: Mock<AcpPromptTurnWorkflowOptions['artifacts']['dispose']>
    sealForPublication: Mock<AcpPromptTurnWorkflowOptions['artifacts']['sealForPublication']>
  }
  authorize: Mock<AcpPromptTurnWorkflowOptions['skills']['authorize']>
  context: ContextWindowTurnHandle
  contextUsage: { reconcileUsed: Mock<(sessionId: string, used: number) => boolean> }
  emitSkillActivities: Mock<AcpPromptTurnWorkflowOptions['environment']['emitSkillActivities']>
  executor: Mock<AcpPromptTurnWorkflowOptions['executor']['execute']>
  finalization: {
    errorMessage: AcpPromptTurnWorkflowOptions['finalization']['errorMessage']
    errorKind: AcpPromptTurnWorkflowOptions['finalization']['errorKind']
    pushEvent: Mock<AcpPromptTurnWorkflowOptions['finalization']['pushEvent']>
    onPromptEnded: Mock<AcpPromptTurnWorkflowOptions['finalization']['onPromptEnded']>
    generationActivityChanged: Mock<
      AcpPromptTurnWorkflowOptions['finalization']['generationActivityChanged']
    >
    autoCompact: Mock<AcpPromptTurnWorkflowOptions['finalization']['autoCompact']>
    compactIfIdle: Mock<AcpPromptTurnWorkflowOptions['finalization']['compactIfIdle']>
    preemptCompaction: Mock<AcpPromptTurnWorkflowOptions['finalization']['preemptCompaction']>
  }
  finalizer: Mock<AcpPromptOutcomeFinalizer['finalize']>
  interactions: {
    isCancellationAccepted: Mock<AcpSessionInteractionOwner['isCancellationAccepted']>
    current: Mock<AcpSessionInteractionOwner['current']>
    reservePrompt: Mock<AcpSessionInteractionOwner['reservePrompt']>
    activatePrompt: Mock<AcpSessionInteractionOwner['activatePrompt']>
    cancellationCheckpoint: Mock<AcpSessionInteractionOwner['cancellationCheckpoint']>
    captureTerminal: Mock<AcpSessionInteractionOwner['captureTerminal']>
    settle: Mock<AcpSessionInteractionOwner['settle']>
    updatePromptProvenance: Mock<AcpSessionInteractionOwner['updatePromptProvenance']>
    release: Mock<AcpSessionInteractionOwner['release']>
    supersede: Mock<AcpSessionInteractionOwner['supersede']>
  }
  journal: string[]
  onProviderPromptAccepted: Mock<
    NonNullable<AcpPromptTurnWorkflowOptions['environment']['onProviderPromptAccepted']>
  >
  owner: AcpSessionInteractionOwner
  planLifecycle: {
    providerAccepted: Mock<AcpPromptTurnWorkflowOptions['plan']['providerAccepted']>
    beforeRelease: Mock<AcpPromptTurnWorkflowOptions['plan']['beforeRelease']>
    afterRelease: Mock<AcpPromptTurnWorkflowOptions['plan']['afterRelease']>
  }
  permission: AcpPromptTurnWorkflowOptions['permission']
  preparation: Mock<AcpPromptTurnWorkflowOptions['preparation']['prepare']>
  preflightPlan: Mock<AcpPromptTurnWorkflowOptions['plan']['preflight']>
  prepared: ReadyPreparedPromptHandle
  pushUserMessage: Mock<AcpPromptTurnWorkflowOptions['environment']['pushUserMessage']>
  routeNotification: Mock<AcpPromptTurnWorkflowOptions['environment']['routeNotification']>
  resumeAfterReload: Mock<AcpPromptTurnWorkflowOptions['resumeAfterReload']>
  prepareContinuationReplay: Mock<AcpPromptTurnWorkflowOptions['prepareContinuationReplay']>
  disconnectForReload: Mock<AcpPromptTurnWorkflowOptions['disconnectForReload']>
  setSession: (replacement: ActiveSession) => void
  skill: TurnSkillHandle
  workflow: AcpPromptTurnWorkflow
}

const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => (resolve = done))
  return { promise, resolve }
}

const skillHandle = (kind: 'continue' | 'reload' = 'continue'): TurnSkillHandle => ({
  reloadDecision: { kind },
  beginReload: vi.fn(),
  prepareProvider: vi.fn(async ({ promptText }) => ({ text: promptText, codexSkillInputs: [] })),
  close: vi.fn()
})

const backend: AcpBackendGenerationView = {
  framework: opencodeFramework,
  providerName: 'Example Provider',
  session: { model: 'transport/test-model', modelRequired: false },
  prompt: { systemPromptAppends: [] },
  context: { model: 'test-model', supportsImageInput: false },
  adapter: { nativeMcpEnabled: true, bridgeMcpAliasesEnabled: false }
}

const planProjection = (): ActivePlanProjection => ({
  artifactId: 'plan-1',
  artifactVersionId: 'plan-version-1',
  artifactChecksum: 'a'.repeat(64),
  revision: 2,
  approval: 'approved',
  lifecycle: 'approved',
  document: {
    schema_version: 1,
    task_summary: 'Analyze the result',
    phases: [
      {
        name: 'Analysis',
        delegations: [
          {
            name: 'Primary',
            steps: [{ title: 'Analyze', description: 'Analyze the result.' }]
          }
        ]
      }
    ],
    desired_outputs: ['Result'],
    feasibility: { confidence: 'high', rationale: 'Inputs are available.' }
  },
  stepStatuses: {},
  stepStates: { Analyze: { status: 'not_started' } },
  counts: { phases: 1, delegations: 1, steps: 1, completed: 0, inProgress: 0 }
})

const createHarness = (
  input: {
    connection?: () => ClientConnection
    resolveProjectTracing?: (projectId: string) => Promise<boolean>
    prepareSessionCredentials?: AcpPromptTurnWorkflowOptions['environment']['prepareSessionCredentials']
    authorizedDirectories?: AcpPromptTurnWorkflowOptions['environment']['authorizedDirectories']
    serialization?: AcpPromptTurnWorkflowOptions['serialization']
    planPause?: Partial<AcpPromptTurnWorkflowOptions['plan']>
    admitPlan?: AcpPromptTurnWorkflowOptions['plan']['admit']
    authorize?: () => TurnSkillHandle | Promise<TurnSkillHandle>
    notebookInterruptionCause?: AcpPromptTurnWorkflowOptions['environment']['notebookInterruptionCause']
    backend?: AcpBackendGenerationView
    assertHistoryReplayDestination?: AcpPromptTurnWorkflowOptions['assertHistoryReplayDestination']
    artifactPublicationPrompt?: AcpPromptTurnWorkflowOptions['environment']['artifactPublicationPrompt']
    beforePromptDispatch?: AcpPromptTurnWorkflowOptions['environment']['beforePromptDispatch']
    cancellationCheckpoint?: AcpPromptTurnWorkflowOptions['interactions']['cancellationCheckpoint']
    execute?: AcpPromptTurnWorkflowOptions['executor']['execute']
    finalize?: AcpPromptOutcomeFinalizer['finalize']
    beginRuntimeSessionTurn?: AcpPromptTurnWorkflowOptions['beginRuntimeSessionTurn']
    onPromptStarted?: () => void
    preflightPlan?: AcpPromptTurnWorkflowOptions['plan']['preflight']
    preemptCompaction?: AcpPromptTurnWorkflowOptions['finalization']['preemptCompaction']
    prepare?: AcpPromptTurnWorkflowOptions['preparation']['prepare']
    markPromptUploadsUnreadable?: AcpPromptTurnWorkflowOptions['markPromptUploadsUnreadable']
    unreadableUploads?: ReadonlyArray<Readonly<{ id: string; versionId?: string }>>
    providerReconnectPending?: () => boolean
    resolveComputeExecutionTargetIds?: (sessionId: string) => readonly string[]
    skillRuntimeAllowlist?: readonly string[]
    sideChatClaim?: NonNullable<
      NonNullable<AcpPromptTurnWorkflowOptions['environment']['sideChatRelays']>['claim']
    >
  } = {}
): Harness => {
  const journal: string[] = []
  const runtimeBackend = input.backend ?? backend
  const owner = new AcpSessionInteractionOwner()
  let session = { sessionId: 'provider-1' } as ActiveSession
  const aggregate = new AcpSessionAggregate('app-1')
  aggregate.attach({
    session,
    cwd: '/session',
    projectId: 'project-1',
    frameworkId: runtimeBackend.framework.id,
    permissionProfile: {
      selectedProfile: 'ask',
      effectiveProfile: 'ask',
      currentModeId: 'default',
      availableModeIds: ['default'],
      fullAccessAvailable: false
    }
  })
  aggregate.setSpecialistId('specialist-1')
  aggregate.setSpecialistPrefix('[Analyst]')
  aggregate.setSessionSetupPromptPrefix('Project Agent Context.')
  const lookup = vi.fn(() => ({
    appSessionId: 'app-1',
    generation: 1,
    aggregate,
    attachment: {
      appSessionId: 'app-1',
      providerSessionId: session.sessionId,
      generation: 1,
      session
    }
  }))
  const interactions: Harness['interactions'] = {
    isCancellationAccepted: vi.fn(owner.isCancellationAccepted.bind(owner)),
    current: vi.fn((sessionId: string) => owner.current(sessionId)),
    reservePrompt: vi.fn((request: Parameters<typeof owner.reservePrompt>[0]) => {
      journal.push('reserve')
      return owner.reservePrompt(request)
    }),
    activatePrompt: vi.fn((scope: Parameters<typeof owner.activatePrompt>[0]) => {
      journal.push('activate')
      return owner.activatePrompt(scope)
    }),
    cancellationCheckpoint: vi.fn(
      async (scope: Parameters<typeof owner.cancellationCheckpoint>[0]) => {
        journal.push('checkpoint')
        return input.cancellationCheckpoint?.(scope) ?? owner.cancellationCheckpoint(scope)
      }
    ),
    captureTerminal: vi.fn((...args: Parameters<typeof owner.captureTerminal>) =>
      owner.captureTerminal(...args)
    ),
    settle: vi.fn((...args: Parameters<typeof owner.settle>) => owner.settle(...args)),
    updatePromptProvenance: vi.fn((...args: Parameters<typeof owner.updatePromptProvenance>) =>
      owner.updatePromptProvenance(...args)
    ),
    release: vi.fn((scope: Parameters<typeof owner.release>[0]) => owner.release(scope)),
    supersede: vi.fn((scope: Parameters<typeof owner.supersede>[0]) => owner.supersede(scope))
  }
  const skill = skillHandle()
  const authorize: Harness['authorize'] = vi.fn(() => {
    journal.push('authorize')
    return input.authorize?.() ?? skill
  })
  const preflightPlan: Harness['preflightPlan'] = vi.fn((request, mode) => {
    journal.push('preflight')
    return input.preflightPlan?.(request, mode) ?? {}
  })
  const admitPlan: Harness['admitPlan'] = vi.fn(
    (...args: Parameters<AcpPromptTurnWorkflowOptions['plan']['admit']>) => {
      journal.push('admit')
      return input.admitPlan?.(...args) ?? {}
    }
  )
  const context = {
    complete: vi.fn(() => true),
    captureTerminal: vi.fn(() => undefined),
    fail: vi.fn(),
    supersede: vi.fn()
  } as unknown as ContextWindowTurnHandle
  const prepared = {
    status: 'ready',
    content: 'provider content',
    skillActivityInputs: [{ name: 'Research', path: '/skills/research/SKILL.md' }],
    ...(input.skillRuntimeAllowlist ? { skillRuntimeAllowlist: input.skillRuntimeAllowlist } : {}),
    ...(input.unreadableUploads ? { unreadableUploads: input.unreadableUploads } : {}),
    transferContextTurn: vi.fn(() => context),
    close: vi.fn()
  } satisfies ReadyPreparedPromptHandle
  const preparation: Harness['preparation'] = vi.fn(async (request) => {
    journal.push('prepare')
    return input.prepare?.(request) ?? prepared
  })
  const planLifecycle: Harness['planLifecycle'] = {
    providerAccepted: vi.fn(async () => {
      journal.push('plan:provider-accepted')
    }),
    beforeRelease: vi.fn(() => {
      journal.push('plan:before-release')
    }),
    afterRelease: vi.fn(async () => {
      journal.push('plan:after-release')
    })
  }
  const onProviderPromptAccepted: Harness['onProviderPromptAccepted'] = vi.fn(() => {
    journal.push('accepted')
  })
  const executor: Harness['executor'] = vi.fn(async (request) => {
    journal.push('execute')
    if (input.execute) return input.execute(request)
    request.onAccepted()
    const response: PromptResponse = { stopReason: 'end_turn' }
    request.captureStop({ stopReason: 'end_turn' })
    return { kind: 'stopped' as const, response, facts: {} }
  })
  const finalizer: Harness['finalizer'] = vi.fn(async (handles, outcome) => {
    journal.push('finalize')
    if (input.finalize) return input.finalize(handles, outcome)
    if (outcome.kind === 'failed') throw outcome.error
    if (outcome.kind === 'not-dispatched') return { stopReason: 'cancelled' }
    return outcome.response
  })
  const artifact = {} as ArtifactTurnHandle
  const artifacts: Harness['artifacts'] = {
    open: vi.fn(async () => {
      journal.push('artifact:open')
      return artifact
    }),
    promptMessageIdFor: vi.fn(() => 'fallback-message-1'),
    publish: vi.fn(async (_sessionId, _artifact, onPublished) => {
      journal.push('artifact:publish')
      onPublished()
    }),
    dispose: vi.fn(async () => {
      journal.push('artifact:dispose')
    }),
    sealForPublication: vi.fn(async () => 'ready' as const)
  }
  const permission = { clearCorrelationsForSession: vi.fn() }
  const contextUsage = { reconcileUsed: vi.fn(() => true) }
  const finalization: Harness['finalization'] = {
    errorMessage: (error) => (error instanceof Error ? error.message : String(error)),
    errorKind: (error) => (error as { data?: { errorKind?: string } } | undefined)?.data?.errorKind,
    pushEvent: vi.fn(),
    onPromptEnded: vi.fn(),
    generationActivityChanged: vi.fn(),
    autoCompact: vi.fn(async () => undefined),
    compactIfIdle: vi.fn(async () => undefined),
    preemptCompaction: vi.fn((sessionId) => {
      journal.push('compaction:preempt')
      return input.preemptCompaction?.(sessionId)
    })
  }
  const pushUserMessage: Harness['pushUserMessage'] = vi.fn(() => {
    journal.push('event:message')
  })
  const routeNotification: Harness['routeNotification'] = vi.fn()
  const emitSkillActivities: Harness['emitSkillActivities'] = vi.fn(
    (_sessionId, _turn, _skills, status) => {
      journal.push(`skills:${status}`)
    }
  )
  const resumeAfterReload: Harness['resumeAfterReload'] = vi.fn(async () => ({
    contextReset: false
  }))
  const workflowOptions = {
    registry: {
      lookup,
      select: vi.fn(() => journal.push('select'))
    },
    interactions,
    skills: { authorize },
    preparation: { prepare: preparation },
    executor: { execute: executor },
    serialization: input.serialization ?? new AcpProviderPromptSerializationOwner(),
    contextUsage,
    providerReconnectPending: input.providerReconnectPending ?? (() => false),
    assertHistoryReplayDestination: input.assertHistoryReplayDestination,
    environment: {
      connection: input.connection,
      artifactPublicationPrompt: input.artifactPublicationPrompt,
      authorizedDirectories: input.authorizedDirectories,
      prepareSessionCredentials: input.prepareSessionCredentials,
      backend: () => runtimeBackend,
      tooling: () => ({ artifacts: true, notebook: true, skillImport: true }),
      bridgeSkillsAvailable: () => true,
      skillImportEnabled: () => true,
      contextEstimateInput: () => ({ frameworkId: 'opencode' }),
      selectedContextWindow: () => 128_000,
      ...(input.resolveComputeExecutionTargetIds
        ? { resolveComputeExecutionTargetIds: input.resolveComputeExecutionTargetIds }
        : {}),
      emitSkillActivities,
      onProviderPromptAccepted,
      ...(input.sideChatClaim ? { sideChatRelays: { claim: input.sideChatClaim } } : {}),
      routeNotification,
      diagnosticContext: () => ({}),
      pushUserMessage,
      notebookInterruptionCause: input.notebookInterruptionCause,
      ...(input.beforePromptDispatch ? { beforePromptDispatch: input.beforePromptDispatch } : {})
    },
    artifacts,
    plan: { preflight: preflightPlan, admit: admitPlan, ...planLifecycle, ...input.planPause },
    finalizer: { finalize: finalizer },
    permission,
    finalization,
    currentCwd: () => '/default',
    resolveProjectTracing: input.resolveProjectTracing,
    resolveProjectId: () => 'project-1',
    prepareContinuationReplay: vi.fn<AcpPromptTurnWorkflowOptions['prepareContinuationReplay']>(
      async () => ({ historyPreamble: 'durable history' })
    ),
    disconnectForReload: vi.fn(async (_signal, beforeDisconnect) => {
      const resumeRequest = beforeDisconnect()
      journal.push('disconnect')
      return resumeRequest
    }),
    resumeAfterReload,
    recordAdmittedPrompt: vi.fn(() => journal.push('handoff')),
    beginRuntimeSessionTurn: input.beginRuntimeSessionTurn,
    markPromptUploadsUnreadable: input.markPromptUploadsUnreadable,
    onPromptStarted: vi.fn(() => {
      journal.push('start')
      input.onPromptStarted?.()
    }),
    emitState: vi.fn(() => journal.push('state'))
  } satisfies AcpPromptTurnWorkflowOptions
  const workflow = new AcpPromptTurnWorkflow(workflowOptions)
  return {
    admitPlan,
    artifacts,
    authorize,
    context,
    contextUsage,
    emitSkillActivities,
    executor,
    finalization,
    finalizer,
    interactions,
    journal,
    onProviderPromptAccepted,
    owner,
    planLifecycle,
    permission,
    preparation,
    preflightPlan,
    prepared,
    pushUserMessage,
    routeNotification,
    resumeAfterReload,
    prepareContinuationReplay: workflowOptions.prepareContinuationReplay,
    disconnectForReload: workflowOptions.disconnectForReload,
    setSession: (replacement: ActiveSession) => (session = replacement),
    skill,
    workflow
  }
}

const request = (sessionId = 's1'): AcpPromptRequest => ({
  sessionId,
  text: 'analyze',
  forcedSkillIds: ['research'],
  provenanceContext: { promptMessageId: 'message-1' }
})

it('publishes both the automatic Skill selection and main prompt Team receipts', async () => {
  const deployment = 'a'.repeat(64)
  const selectorRef = `${deployment}:req_abcdefghijklmnop`
  const mainRef = `${deployment}:req_qrstuvwxyzABCDEF`
  const harness = createHarness({
    prepare: ({ onTeamTurnBilling }) => {
      onTeamTurnBilling?.({ recordRefs: [selectorRef] })
      return Promise.resolve(harness.prepared)
    },
    execute: async ({ onTeamTurnBilling, captureStop }) => {
      onTeamTurnBilling?.({ recordRefs: [mainRef] })
      const response = { stopReason: 'end_turn' } as const
      captureStop(response)
      return { kind: 'stopped', response, facts: {} }
    }
  })

  await harness.workflow.run(request(), { kind: 'user' })

  expect(harness.finalizer).toHaveBeenCalledWith(
    expect.objectContaining({ teamTurnBilling: { recordRefs: [selectorRef, mainRef] } }),
    expect.objectContaining({ kind: 'stopped' })
  )
})

it('records unreadable uploads without failing the turn when the marker write fails', async () => {
  const markPromptUploadsUnreadable = vi.fn(async () => {
    throw new Error('Session storage is unavailable.')
  })
  const harness = createHarness({
    unreadableUploads: [{ id: 'upload-1', versionId: 'version-1' }, { id: 'upload-2' }],
    markPromptUploadsUnreadable
  })

  await expect(harness.workflow.run(request(), { kind: 'user' })).resolves.toMatchObject({
    stopReason: 'end_turn'
  })

  expect(markPromptUploadsUnreadable).toHaveBeenCalledWith({
    projectId: 'project-1',
    sessionId: 's1',
    promptMessageId: 'message-1',
    uploads: [{ id: 'upload-1', versionId: 'version-1' }, { id: 'upload-2' }]
  })
  expect(harness.executor).toHaveBeenCalledOnce()
})

describe('Task Run tracing authority', () => {
  it('uses only the Task-owned turn marker and consults Project settings on the next turn', async () => {
    const query = vi.fn(async () => ({ ready: true }))
    const resolveProjectTracing = vi.fn(async () => false)
    const harness = createHarness({
      backend: { ...backend, framework: getAgentFramework('open-science-agent') },
      connection: () => ({ agent: { request: query } }) as unknown as ClientConnection,
      resolveProjectTracing,
      finalize: (handles, outcome) => new AcpPromptOutcomeFinalizer().finalize(handles, outcome)
    })
    const traced = { ...request(), [taskRunTracing]: true }
    const task = { kind: 'user', runtimeReviewOwner: 'task' } as const
    await harness.workflow.run(traced, task)
    expect(harness.executor.mock.calls[0][0].authorizeHarnessTracing).toBe(true)
    await harness.workflow.run({ ...request(), ...{ otelTraces: true } }, task)
    await harness.workflow.run(traced, { kind: 'user', runtimeReviewOwner: 'renderer' })
    for (const [input] of harness.executor.mock.calls.slice(1)) {
      const authorize = input.authorizeHarnessTracing
      expect(typeof authorize === 'function' && (await authorize())).toBe(false)
    }
    expect(query).toHaveBeenCalledOnce()
    expect(resolveProjectTracing).toHaveBeenCalledTimes(2)
  })

  it.each(['superseded', 'cancelled'])(
    'rejects admission when tracing readiness is pending and the turn is %s',
    async (ending) => {
      const ready = deferred<{ ready: boolean }>()
      const query = vi.fn(() => ready.promise)
      const harness = createHarness({
        backend: { ...backend, framework: getAgentFramework('open-science-agent') },
        connection: () => ({ agent: { request: query } }) as unknown as ClientConnection,
        cancellationCheckpoint: async () => (ending === 'cancelled' ? 'cancelled' : 'active')
      })
      const admit = vi.fn()
      const traced = { ...request(), [taskRunTracing]: true }
      const running = harness.workflow.run(
        traced,
        { kind: 'user', runtimeReviewOwner: 'task' },
        admit
      )
      await vi.waitFor(() => expect(query).toHaveBeenCalledOnce())
      if (ending === 'superseded') harness.setSession({ sessionId: 'replacement' } as ActiveSession)
      ready.resolve({ ready: true })
      if (ending === 'superseded') await expect(running).rejects.toThrow('no longer active')
      else await expect(running).resolves.toEqual({ stopReason: 'cancelled' })
      expect(admit).not.toHaveBeenCalled()
      expect(harness.interactions.current(traced.sessionId)).toBeUndefined()
    }
  )

  it('rejects a replaced helper with no exporter before admitting its prompt', async () => {
    const harness = createHarness({
      backend: { ...backend, framework: getAgentFramework('open-science-agent') },
      connection: () =>
        ({ agent: { request: async () => ({ ready: false }) } }) as unknown as ClientConnection,
      authorize: () => skillHandle('reload')
    })
    const admit = vi.fn()
    const traced = { ...request(), [taskRunTracing]: true }
    await expect(
      harness.workflow.run(traced, { kind: 'user', runtimeReviewOwner: 'task' }, admit)
    ).rejects.toThrow('OTLP_TRACES_ENDPOINT')
    expect(harness.resumeAfterReload).toHaveBeenCalledOnce()
    expect(admit).not.toHaveBeenCalled()
    expect(harness.executor).not.toHaveBeenCalled()
  })
})

describe('Skill scope preparation', () => {
  it('passes the current immutable backend scope to turn authorization', async () => {
    const harness = createHarness({
      backend: {
        ...backend,
        session: {
          ...backend.session,
          options: {
            openScienceSkillRuntime: {
              nativeAllowedNames: ['mcp-orphadata'],
              mainAllowedNames: ['mcp-genes']
            }
          }
        }
      }
    })
    await harness.workflow.run(request(), { kind: 'user' })
    expect(harness.authorize).toHaveBeenCalledWith(
      expect.objectContaining({
        frameworkId: 'opencode',
        nativeSkillScope: ['mcp-orphadata'],
        mainSkillScope: ['mcp-genes']
      })
    )
  })
})

describe('Provider suspension for Session Plan review', () => {
  it('holds the logical task until review, resumes once, and accounts for both Provider turns', async () => {
    const review = deferred<{ content: string; accepted: () => Promise<void> }>()
    const accepted = vi.fn(async () => undefined)
    const providerStopped = vi.fn()
    const serialization = new AcpProviderPromptSerializationOwner()
    const serializedBackend = {
      ...backend,
      framework: { ...backend.framework, serializesProviderPrompts: true }
    }
    let paused = false
    const waiting = vi.fn(async () => {
      const result = await review.promise
      paused = false
      return result
    })
    let calls = 0
    const harness = createHarness({
      finalize: (handles, outcome) => new AcpPromptOutcomeFinalizer().finalize(handles, outcome),
      serialization,
      backend: serializedBackend,
      planPause: {
        toolWaitFailed: () => {
          paused = true
        },
        providerStopped,
        isProviderPaused: () => paused,
        resumeAfterProviderStop: waiting
      },
      execute: async (input) => {
        calls++
        await input.onAccepted()
        if (calls === 1) {
          input.routeNotification({
            sessionId: 'provider-1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'plan-call',
              title: 'open_science_plan_generate_plan',
              status: 'in_progress'
            }
          })
          input.routeNotification({
            sessionId: 'provider-1',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'plan-call',
              status: 'failed'
            }
          })
        }
        expect(input.captureStop({ stopReason: 'end_turn' })).toBe(true)
        return {
          kind: 'stopped',
          response: { stopReason: calls === 1 ? 'cancelled' : 'end_turn' },
          facts: {
            turnUsage: { inputTokens: 10, outputTokens: 5, cacheTokens: 2 },
            modelTurnCount: 1
          }
        }
      }
    })
    const run = harness.workflow.run({ sessionId: 'app-1', text: 'Analyze.' }, { kind: 'user' })
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce())
    expect(calls).toBe(1)
    expect(providerStopped).toHaveBeenCalledOnce()
    // Another Session can acquire the actual serialized Provider slot during review.
    const peer = createHarness({ serialization, backend: serializedBackend })
    await peer.workflow.run({ sessionId: 'app-1', text: 'Independent work.' }, { kind: 'user' })
    expect(peer.executor).toHaveBeenCalledOnce()
    expect(harness.finalization.pushEvent.mock.calls.some(([event]) => event.kind === 'stop')).toBe(
      false
    )
    expect(harness.finalizer).not.toHaveBeenCalled()
    expect(harness.owner.current('app-1')).toBeDefined()
    expect(harness.interactions.captureTerminal).not.toHaveBeenCalled()
    review.resolve({ content: 'The user approved the Plan.', accepted })
    await run
    expect(
      harness.finalization.pushEvent.mock.calls
        .filter(([event]) => event.kind === 'stop')
        .map(([event]) => event.text)
    ).toEqual(['end_turn'])
    expect(calls).toBe(2)
    expect(accepted).toHaveBeenCalledOnce()
    expect(harness.preparation).toHaveBeenCalledOnce()
    expect(harness.artifacts.open).toHaveBeenCalledOnce()
    expect(harness.finalizer).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        response: { stopReason: 'end_turn' },
        facts: {
          turnUsage: { inputTokens: 20, outputTokens: 10, cacheTokens: 4 },
          modelTurnCount: 2
        }
      })
    )
  })
})

describe('attachScheduleTurnContext', () => {
  const meta = { 'open-science/schedule-turn': 'schedule-turn-1' }

  it('folds the turn metadata into the trailing block instead of appending an empty text block', () => {
    const blocks = [
      { type: 'text' as const, text: 'Hello' },
      { type: 'text' as const, text: 'Provider content' }
    ]
    expect(attachScheduleTurnContext(blocks, '', meta)).toEqual([
      { type: 'text', text: 'Hello' },
      { type: 'text', text: 'Provider content', _meta: meta }
    ])
  })

  it('appends a text block when the schedule text is non-empty', () => {
    expect(
      attachScheduleTurnContext([{ type: 'text' as const, text: 'Hello' }], 'wake note', undefined)
    ).toEqual([
      { type: 'text', text: 'Hello' },
      { type: 'text', text: 'wake note' }
    ])
    expect(attachScheduleTurnContext('Hello', 'wake note', meta)).toEqual([
      { type: 'text', text: 'Hello' },
      { type: 'text', _meta: meta, text: 'wake note' }
    ])
  })

  it.each([
    { label: 'an empty string', content: '' },
    { label: 'a whitespace-only string', content: ' \n' },
    { label: 'an empty block array', content: [] }
  ])('uses a schedule reminder or rejects $label', ({ content }) => {
    expect(attachScheduleTurnContext(content, 'wake note', meta)).toEqual([
      { type: 'text', text: 'wake note', _meta: meta }
    ])
    expect(() => attachScheduleTurnContext(content, '', meta)).toThrow(/empty prompt/i)
  })

  it('leaves the content unchanged when there is neither text nor metadata', () => {
    expect(attachScheduleTurnContext('Hello', '', undefined)).toBe('Hello')
  })
})

describe('AcpPromptTurnWorkflow', () => {
  it('keeps a prepared resource snapshot through provider dispatch and removes it at terminal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'acp-workflow-snapshot-'))
    const snapshotPath = join(root, 'snapshot.txt')
    await writeFile(snapshotPath, 'verified bytes')
    const providerPrompt = vi.fn(async (content) => {
      await expect(access(snapshotPath)).resolves.toBeUndefined()
      expect(content).toEqual([
        expect.objectContaining({ type: 'resource_link', uri: pathToFileURL(snapshotPath).href })
      ])
    })
    const harness = createHarness({
      execute: async (input) => {
        expect(await input.beforeDispatch()).toBe('active')
        await input.session.prompt(input.content)
        await input.onAccepted()
        input.captureStop({ stopReason: 'end_turn' })
        return {
          kind: 'stopped',
          response: { stopReason: 'end_turn' },
          facts: {}
        }
      },
      finalize: (handles, outcome) => new AcpPromptOutcomeFinalizer().finalize(handles, outcome)
    })
    harness.setSession({
      sessionId: 'provider-2',
      prompt: providerPrompt,
      nextUpdate: vi.fn()
    } as unknown as ActiveSession)
    Object.assign(harness.prepared, {
      content: [
        {
          type: 'resource_link',
          uri: pathToFileURL(snapshotPath).href,
          name: 'notes.txt',
          mimeType: 'text/plain'
        }
      ]
    })
    vi.mocked(harness.prepared.close).mockImplementation(() =>
      rmSync(root, { recursive: true, force: true })
    )
    Object.assign(harness.context, { captureTerminal: vi.fn(() => undefined) })

    try {
      await expect(harness.workflow.run(request(), { kind: 'user' })).resolves.toEqual({
        stopReason: 'end_turn'
      })
      expect(providerPrompt).toHaveBeenCalledOnce()
      await expect(readFile(snapshotPath)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(harness.prepared.close).toHaveBeenCalledOnce()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('binds referenced Session ids to the prompt reservation', async () => {
    const harness = createHarness()

    await harness.workflow.run(
      {
        ...request(),
        referencedSessions: [{ type: 'session', sessionId: 'session-2', title: 'Prior result' }]
      },
      { kind: 'user' }
    )

    expect(harness.interactions.reservePrompt).toHaveBeenCalledWith(
      expect.objectContaining({ referencedSessionIds: ['session-2'] })
    )
  })

  it('admits and executes one user turn in owner order with its opaque handles', async () => {
    const harness = createHarness()

    const turn = harness.workflow.run(request(), {
      kind: 'user',
      promptAttemptId: 'attempt-1'
    })

    await vi.waitFor(() => expect(harness.interactions.activatePrompt).toHaveBeenCalledOnce())
    expect(harness.journal.slice(0, 10)).toEqual([
      'reserve',
      'compaction:preempt',
      'preflight',
      'authorize',
      'activate',
      'admit',
      'select',
      'handoff',
      'start',
      'state'
    ])
    await expect(turn).resolves.toEqual({ stopReason: 'end_turn' })
    expect(harness.journal).toEqual([
      'reserve',
      'compaction:preempt',
      'preflight',
      'authorize',
      'activate',
      'admit',
      'select',
      'handoff',
      'start',
      'state',
      'artifact:open',
      'checkpoint',
      'prepare',
      'event:message',
      'skills:in_progress',
      'execute',
      'plan:provider-accepted',
      'accepted',
      'skills:completed',
      'finalize'
    ])
    const [handles, outcome] = harness.finalizer.mock.calls[0]
    expect(handles).toMatchObject({
      sessionId: 's1',
      promptMessageId: 'message-1',
      interaction: expect.objectContaining({ promptMessageId: 'message-1' }),
      interactions: harness.interactions,
      permission: harness.permission,
      context: harness.context,
      prepared: harness.prepared,
      skill: harness.skill,
      model: 'test-model',
      providerName: 'Example Provider'
    })
    expect(outcome).toMatchObject({
      kind: 'stopped',
      response: { stopReason: 'end_turn' }
    })
    expect(harness.preparation).toHaveBeenCalledWith(
      expect.objectContaining({
        specialistPrefix: '[Analyst]',
        sessionSetupPromptPrefix: 'Project Agent Context.'
      })
    )

    const onPublished = vi.fn()
    await handles.emitArtifact(onPublished)
    await handles.disposeArtifact()
    handles.recordContextUsed(42)
    handles.onPromptEnded()
    handles.generationActivityChanged()
    await handles.autoCompactIfNeeded()
    handles.failPendingSkillActivities()

    expect(harness.artifacts.publish).toHaveBeenCalledWith('s1', expect.any(Object), onPublished)
    expect(harness.artifacts.dispose).toHaveBeenCalledWith(expect.any(Object))
    expect(harness.contextUsage.reconcileUsed).toHaveBeenCalledWith('s1', 42)
    expect(harness.finalization.onPromptEnded).toHaveBeenCalledWith(
      's1',
      handles.interaction.turnToken
    )
    expect(harness.finalization.generationActivityChanged).toHaveBeenCalledOnce()
    expect(harness.finalization.autoCompact).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ sessionId: 'provider-1' }),
      handles.interaction
    )
    expect(harness.emitSkillActivities.mock.calls.map((call) => call[3])).toEqual([
      'in_progress',
      'completed'
    ])
  })

  it('awaits the admitted callback after interaction activation and before prompt start', async () => {
    const harness = createHarness()
    const callbackEntered = deferred<void>()
    const releaseCallback = deferred<void>()
    const onPromptAdmitted = vi.fn(async (): Promise<AcpPromptRequest['provenanceContext']> => {
      harness.journal.push('persist')
      expect(harness.owner.current('s1')).toMatchObject({ kind: 'prompt' })
      callbackEntered.resolve()
      await releaseCallback.promise
      return undefined
    })

    const turn = harness.workflow.run(request(), { kind: 'user' }, onPromptAdmitted)
    await callbackEntered.promise

    expect(harness.journal).toEqual([
      'reserve',
      'compaction:preempt',
      'preflight',
      'authorize',
      'activate',
      'admit',
      'persist'
    ])
    expect(harness.executor).not.toHaveBeenCalled()

    releaseCallback.resolve()
    await expect(turn).resolves.toEqual({ stopReason: 'end_turn' })
    expect(harness.journal.indexOf('persist')).toBeLessThan(harness.journal.indexOf('start'))
    expect(harness.journal.indexOf('persist')).toBeLessThan(harness.journal.indexOf('execute'))
  })

  it('uses provenance returned by prompt admission for the provider turn', async () => {
    let activeInteractionProvenance: AcpPromptRequest['provenanceContext']
    const harness = createHarness({
      onPromptStarted: () => {
        const current = harness.owner.current('s1')
        activeInteractionProvenance =
          current?.kind === 'prompt' ? current.provenanceContext : undefined
      }
    })
    const admittedProvenance = {
      promptMessageId: 'message-1',
      rootFrameId: 'root-frame-2',
      agentFrameId: 'agent-frame-2',
      messageBranchId: 'branch-2',
      runtimeSegmentId: 'runtime-segment-2'
    }
    const onPromptAdmitted = async (): Promise<AcpPromptRequest['provenanceContext']> =>
      admittedProvenance

    await expect(
      harness.workflow.run(request(), { kind: 'user' }, onPromptAdmitted)
    ).resolves.toEqual({ stopReason: 'end_turn' })

    expect(harness.artifacts.open).toHaveBeenCalledWith(
      's1',
      expect.any(String),
      admittedProvenance,
      expect.any(Object)
    )
    expect(activeInteractionProvenance).toEqual(admittedProvenance)
  })

  it('releases prompt ownership when the admitted callback rejects', async () => {
    const harness = createHarness()
    const failure = new Error('Session persistence failed')

    await expect(
      harness.workflow.run(request(), { kind: 'user' }, async () => {
        throw failure
      })
    ).rejects.toBe(failure)

    expect(harness.owner.current('s1')).toBeUndefined()
    expect(harness.executor).not.toHaveBeenCalled()
    expect(harness.journal).not.toContain('start')
  })

  it('preserves the package retry target when reopening for artifact publication', async () => {
    const packageRetryTarget = { language: 'python' as const, runtimeId: 'python-1' }
    const harness = createHarness({
      artifactPublicationPrompt: () => 'Publish report.csv',
      execute: async (input) => {
        await input.beforeDispatch()
        await input.onAccepted()
        input.routeNotification({
          sessionId: 'provider-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'notebook-1',
            title: 'open_science_notebook_run_code',
            status: 'completed',
            rawOutput: { workingFiles: [{ relativePath: 'report.csv' }] }
          }
        })
        input.captureStop({ stopReason: 'end_turn' })
        return { kind: 'stopped', response: { stopReason: 'end_turn' }, facts: {} }
      }
    })
    harness.artifacts.sealForPublication.mockResolvedValue('empty')

    await harness.workflow.run({ ...request(), packageRetryTarget }, { kind: 'user' })

    expect(harness.artifacts.open).toHaveBeenCalledTimes(2)
    const [initial, reopened] = harness.artifacts.open.mock.calls
    expect(initial[3]?.packageRetryTarget).toEqual(packageRetryTarget)
    expect(reopened[3]).toBe(initial[3])
  })

  it('activates a framework-owned current Session before provider dispatch', async () => {
    const frameworkBeforePromptDispatch = vi.fn(async () => undefined)
    const beforePromptDispatch = vi.fn<
      NonNullable<AcpPromptTurnWorkflowOptions['environment']['beforePromptDispatch']>
    >(async ({ framework, providerSessionId, cwd }) => {
      await framework.beforePromptDispatch?.({
        connection: {} as never,
        providerSessionId,
        cwd,
        mcpServers: []
      })
    })
    const framework = {
      ...opencodeFramework,
      id: 'codebuddy' as const,
      displayName: 'CodeBuddy',
      beforePromptDispatch: frameworkBeforePromptDispatch
    }
    const harness = createHarness({
      backend: { ...backend, framework },
      beforePromptDispatch,
      skillRuntimeAllowlist: ['mcp-pubmed'],
      execute: async (input) => {
        await expect(input.beforeDispatch()).resolves.toBe('active')
        const response: PromptResponse = { stopReason: 'end_turn' }
        input.onAccepted()
        input.captureStop({ stopReason: 'end_turn' })
        return { kind: 'stopped', response, facts: {} }
      }
    })

    await harness.workflow.run(request(), { kind: 'user' })

    expect(beforePromptDispatch).toHaveBeenCalledWith({
      appSessionId: 's1',
      framework,
      providerSessionId: 'provider-1',
      cwd: '/session',
      skillRuntimeAllowlist: ['mcp-pubmed'],
      request: expect.objectContaining({ sessionId: 's1' }),
      signal: expect.any(AbortSignal),
      assertCurrent: expect.any(Function)
    })
    expect(frameworkBeforePromptDispatch).toHaveBeenCalledWith({
      connection: {},
      providerSessionId: 'provider-1',
      cwd: '/session',
      mcpServers: []
    })
  })

  it('serializes provider prompt dispatch for frameworks with process-global Session state', async () => {
    const firstDispatch = deferred<void>()
    const framework = {
      ...opencodeFramework,
      serializesProviderPrompts: true
    }
    const harness = createHarness({
      backend: { ...backend, framework },
      execute: async (input) => {
        await input.beforeDispatch()
        const dispatchIndex = harness.executor.mock.calls.length
        harness.journal.push(`provider:${dispatchIndex}`)
        if (dispatchIndex === 1) await firstDispatch.promise
        const response: PromptResponse = { stopReason: 'end_turn' }
        input.onAccepted()
        input.captureStop({ stopReason: 'end_turn' })
        return { kind: 'stopped', response, facts: {} }
      }
    })

    const first = harness.workflow.run(request('s1'), { kind: 'user' })
    await vi.waitFor(() => expect(harness.journal).toContain('provider:1'))
    const second = harness.workflow.run(request('s2'), { kind: 'user' })

    await vi.waitFor(() => expect(harness.preparation).toHaveBeenCalledTimes(2))
    expect(harness.journal).not.toContain('provider:2')

    firstDispatch.resolve()

    await expect(first).resolves.toEqual({ stopReason: 'end_turn' })
    await expect(second).resolves.toEqual({ stopReason: 'end_turn' })
    expect(harness.journal.indexOf('provider:1')).toBeLessThan(
      harness.journal.indexOf('provider:2')
    )
  })

  it('rejects delayed context usage after a successor or provider reconnect takes ownership', async () => {
    const successor = createHarness()
    await successor.workflow.run(request(), { kind: 'user' })
    const successorHandles = successor.finalizer.mock.calls[0][0]
    successor.interactions.current.mockReturnValue({} as never)

    successorHandles.recordContextUsed(41)

    expect(successor.contextUsage.reconcileUsed).not.toHaveBeenCalled()

    const reconnect = createHarness({ providerReconnectPending: () => true })
    await reconnect.workflow.run(request(), { kind: 'user' })
    reconnect.finalizer.mock.calls[0][0].recordContextUsed(42)

    expect(reconnect.contextUsage.reconcileUsed).not.toHaveBeenCalled()
  })

  it('passes application text and trusted attribution to durable admission before provider dispatch', async () => {
    const begin = vi.fn(async () => undefined)
    const harness = createHarness({ beginRuntimeSessionTurn: begin })
    const attribution = {
      kind: 'application' as const,
      feature: 'background-results' as const,
      purpose: 'agent-result-delivery' as const,
      deliveryKey: 'delivery-1',
      deliveryIds: ['compute-job:job-1']
    }
    await harness.workflow.run(request(), { kind: 'application', attribution })
    expect(begin).toHaveBeenCalledWith(
      request(),
      expect.any(String),
      'renderer',
      undefined,
      undefined,
      { text: request().text, attribution },
      false,
      undefined
    )
    expect(begin.mock.invocationCallOrder[0]).toBeLessThan(
      harness.executor.mock.invocationCallOrder[0]
    )
  })

  it('keeps the replay segment when the runtime only checks writer availability', async () => {
    const begin = vi.fn(async () => undefined)
    const harness = createHarness({ beginRuntimeSessionTurn: begin })
    const prompt = {
      ...request(),
      provenanceContext: { promptMessageId: 'message-1', runtimeSegmentId: 'new' }
    }
    const reset = { previousSegmentId: 'old', revision: 1 }
    const guard = vi.fn(async () => undefined)
    await harness.workflow.run(
      prompt,
      {
        kind: 'application',
        attribution: {
          kind: 'application',
          feature: 'background-results',
          purpose: 'agent-result-delivery',
          deliveryKey: 'delivery-1',
          deliveryIds: ['local-run:run-1']
        },
        reset
      },
      guard
    )
    expect(guard).toHaveBeenCalledOnce()
    expect(begin.mock.calls[0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provenanceContext: prompt.provenanceContext }),
        expect.objectContaining({ reset })
      ])
    )
    expect(harness.executor).toHaveBeenCalledOnce()
  })

  it('rejects a parent continuation before provider dispatch when durable admission fails', async () => {
    const begin = vi.fn(async () => {
      throw new Error('durable command unavailable')
    })
    const harness = createHarness({ beginRuntimeSessionTurn: begin })
    await expect(
      harness.workflow.run(request(), {
        kind: 'app-continuation',
        delegatedMessageId: 'message-1'
      })
    ).rejects.toMatchObject({ name: 'DelegateMessagePreAcceptanceError' })
    expect(begin).toHaveBeenCalledWith(
      request(),
      expect.any(String),
      'renderer',
      undefined,
      'message-1',
      undefined,
      true,
      { signal: expect.any(AbortSignal), assertCurrent: expect.any(Function) }
    )
    expect(harness.executor).not.toHaveBeenCalled()
    expect(harness.owner.current('s1')).toBeUndefined()
  })

  it('propagates app-continuation identity without publishing its synthetic text', async () => {
    const harness = createHarness()
    const continuation = request()
    continuation.continuation = {
      kind: 'specialist-handoff',
      originatingTurnToken: 'origin-turn',
      targetName: 'Reviewer',
      completion: { kind: 'returned', value: 'done' }
    }

    await harness.workflow.run(continuation, {
      kind: 'app-continuation',
      promptAttemptId: 'attempt-2'
    })

    const handles = harness.finalizer.mock.calls[0][0]
    handles.emitUserMessage()
    expect(handles.interaction.turnToken).toBe('origin-turn')
    expect(harness.pushUserMessage).not.toHaveBeenCalled()
    expect(harness.onProviderPromptAccepted).toHaveBeenCalledWith('s1', 'attempt-2')
  })

  it('publishes an attributed application turn and routes its provider response', async () => {
    const claim = vi.fn(() => ({
      historyPreamble: 'Queued human side chat.',
      commit: vi.fn(),
      restore: vi.fn()
    }))
    const harness = createHarness({
      sideChatClaim: claim,
      execute: async (input) => {
        input.onAccepted()
        input.routeNotification({
          sessionId: 'provider-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Internal reviewer turn' }
          }
        })
        const response: PromptResponse = { stopReason: 'end_turn' }
        input.captureStop({ stopReason: 'end_turn' })
        return { kind: 'stopped', response, facts: {} }
      }
    })
    const attribution = {
      kind: 'application',
      feature: 'reviewer',
      purpose: 'correction',
      causeReviewId: 'review-1'
    } as const

    await harness.workflow.run(request(), { kind: 'application', attribution })
    harness.finalizer.mock.calls[0][0].emitUserMessage()

    expect(harness.pushUserMessage).toHaveBeenCalledWith({
      sessionId: 's1',
      promptMessageId: 'message-1',
      text: 'analyze',
      attribution
    })
    expect(claim).not.toHaveBeenCalled()
    expect(harness.routeNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Internal reviewer turn' }
        })
      }),
      's1'
    )
  })

  it('cannot let delayed admission clear a newer active interaction', async () => {
    const authorization = deferred<TurnSkillHandle>()
    const staleSkill = skillHandle()
    const harness = createHarness({ authorize: () => authorization.promise })
    const onPromptAdmitted = vi.fn(async () => undefined)
    const stale = harness.workflow.run(request(), { kind: 'user' }, onPromptAdmitted)
    await vi.waitFor(() => expect(harness.authorize).toHaveBeenCalledOnce())
    const staleReservation = harness.interactions.reservePrompt.mock.results[0].value
    const replacement = harness.owner.activatePrompt(
      harness.owner.reservePrompt({ sessionId: 's1', kind: 'prompt' })
    )

    authorization.resolve(staleSkill)

    await expect(stale).rejects.toThrow('already running')
    expect(staleSkill.close).toHaveBeenCalledWith('failed')
    expect(harness.interactions.release).toHaveBeenCalledWith(staleReservation)
    expect(harness.owner.current('s1')).toBe(replacement)
    expect(onPromptAdmitted).not.toHaveBeenCalled()
    expect(harness.preparation).not.toHaveBeenCalled()
    expect(harness.finalizer).not.toHaveBeenCalled()
  })

  it('refreshes reservation, session, and replay context after a Skill reload', async () => {
    const reloadedSkill = skillHandle('reload')
    const harness = createHarness({ authorize: () => reloadedSkill })
    const reloaded = { sessionId: 'provider-2' } as ActiveSession
    harness.resumeAfterReload.mockImplementation(async () => {
      harness.setSession(reloaded)
      return { contextReset: true }
    })
    const turn = request()
    turn.memoryEnabled = false
    turn.resumeFallback = { historyPreamble: 'restored transcript' }

    await harness.workflow.run(turn, { kind: 'user' })

    expect(harness.interactions.reservePrompt).toHaveBeenCalledTimes(2)
    expect(harness.resumeAfterReload).toHaveBeenCalledWith(
      {
        sessionId: 's1',
        providerSessionId: 'provider-1',
        cwd: '/session',
        projectId: 'project-1',
        permissionProfile: 'ask',
        memoryEnabled: false
      },
      expect.any(Function)
    )
    expect(turn).toMatchObject({ contextReset: true, historyPreamble: 'restored transcript' })
    expect(harness.executor.mock.calls[0][0].session).toBe(reloaded)
  })

  it.each([null, 'a'.repeat(64)])(
    'blocks history replay with an unknown or changed destination before provider dispatch (%s)',
    async (destination) => {
      const saved = { codexHistoryReplayDestination: destination } as PersistedChatSession
      const harness = createHarness({
        authorize: () => skillHandle('reload'),
        backend: { ...backend, codexHistoryReplayDestination: 'b'.repeat(64) },
        assertHistoryReplayDestination: async (_sessionId, _projectId, destination) =>
          assertCodexHistoryReplayDestination(saved, destination)
      })
      harness.resumeAfterReload.mockResolvedValueOnce({ contextReset: true })
      const turn = { ...request(), resumeFallback: { historyPreamble: 'previous conversation' } }

      await expect(harness.workflow.run(turn, { kind: 'user' })).rejects.toMatchObject({
        code: CODEX_HISTORY_REPLAY_DESTINATION_CHANGED
      })
      expect(harness.executor).not.toHaveBeenCalled()
      expect(harness.interactions.activatePrompt).not.toHaveBeenCalled()
    }
  )

  it.each(['cancelled', 'superseded'] as const)(
    'does not reconnect a continuation %s during history preparation',
    async (action) => {
      const replay = deferred<{ historyPreamble: string }>()
      const skill = skillHandle('reload')
      const harness = createHarness({ authorize: () => skill })
      harness.prepareContinuationReplay.mockImplementation(() => replay.promise)
      const pending = harness.workflow.run(request(), { kind: 'app-continuation' })
      await vi.waitFor(() => expect(harness.prepareContinuationReplay).toHaveBeenCalledOnce())
      let replacement: ReturnType<typeof harness.owner.reservePrompt> | undefined
      if (action === 'cancelled') {
        await harness.owner.cancelPrompt({
          sessionId: 's1',
          notify: async () => {},
          onAccepted: () => {},
          onTimeout: () => {}
        })
      } else {
        replacement = harness.owner.reservePrompt({ sessionId: 's1', kind: 'prompt' })
      }
      const rejected = expect(pending).rejects.toThrow()
      replay.resolve({ historyPreamble: 'late history' })
      await rejected
      expect(harness.disconnectForReload).not.toHaveBeenCalled()
      expect(harness.executor).not.toHaveBeenCalled()
      expect(skill.close).toHaveBeenCalledWith('failed', { reload: false })
      if (replacement) {
        expect(harness.owner.activatePrompt(replacement)).toBe(replacement)
      }
    }
  )

  it('leaves the provider connected and releases Skill ownership when continuation history cannot be restored', async () => {
    const skill = skillHandle('reload')
    const harness = createHarness({ authorize: () => skill })
    harness.prepareContinuationReplay.mockRejectedValue(new Error('History unavailable'))

    await expect(harness.workflow.run(request(), { kind: 'app-continuation' })).rejects.toThrow(
      'History unavailable'
    )

    expect(harness.disconnectForReload).not.toHaveBeenCalled()
    expect(harness.executor).not.toHaveBeenCalled()
    expect(skill.close).toHaveBeenCalledWith('failed', { reload: false })
    expect(harness.interactions.release).toHaveBeenCalledOnce()
  })

  it("retains an app continuation caller's explicit history fallback", async () => {
    const harness = createHarness({ authorize: () => skillHandle('reload') })
    harness.resumeAfterReload.mockResolvedValue({ contextReset: true })
    const turn = request()
    turn.resumeFallback = { historyPreamble: 'caller reconstructed history' }

    await harness.workflow.run(turn, { kind: 'app-continuation' })

    expect(harness.prepareContinuationReplay).not.toHaveBeenCalled()
    expect(turn.historyPreamble).toBe('caller reconstructed history')
  })

  it('reserves before Plan preflight and admits only an activated interaction', async () => {
    const harness = createHarness()

    await harness.workflow.run(request(), { kind: 'user' })

    expect(harness.journal.indexOf('reserve')).toBeLessThan(harness.journal.indexOf('preflight'))
    expect(harness.journal.indexOf('activate')).toBeLessThan(harness.journal.indexOf('admit'))
    expect(harness.admitPlan.mock.calls[0][1]).toBe(
      harness.interactions.activatePrompt.mock.results[0].value
    )

    const rejected = createHarness({
      preflightPlan: async () => {
        throw new Error('stale Plan')
      }
    })
    await expect(rejected.workflow.run(request(), { kind: 'user' })).rejects.toThrow('stale Plan')
    expect(rejected.interactions.reservePrompt).toHaveBeenCalledOnce()
    expect(rejected.interactions.release).toHaveBeenCalledWith(
      rejected.interactions.reservePrompt.mock.results[0].value
    )
  })

  it('waits for provider compaction to drain before Plan preflight', async () => {
    const drained = deferred<void>()
    const harness = createHarness({ preemptCompaction: () => drained.promise })

    const turn = harness.workflow.run(request(), { kind: 'user' })
    await vi.waitFor(() => expect(harness.finalization.preemptCompaction).toHaveBeenCalledOnce())

    expect(harness.interactions.reservePrompt).toHaveBeenCalledOnce()
    expect(harness.preflightPlan).not.toHaveBeenCalled()

    drained.resolve(undefined)
    await expect(turn).resolves.toEqual({ stopReason: 'end_turn' })
    expect(harness.preflightPlan).toHaveBeenCalledOnce()
  })

  it('keeps an admitted turn running when the prompt-start callback throws', async () => {
    const harness = createHarness({
      onPromptStarted: () => {
        throw new Error('renderer unavailable')
      }
    })

    await expect(harness.workflow.run(request(), { kind: 'user' })).resolves.toEqual({
      stopReason: 'end_turn'
    })
    expect(harness.finalizer).toHaveBeenCalledOnce()
    expect(harness.journal.slice(7, 11)).toEqual(['handoff', 'start', 'state', 'artifact:open'])
  })

  it('finalizes a cancellation after Artifact activation without preparing or dispatching', async () => {
    const harness = createHarness({ cancellationCheckpoint: async () => 'cancelled' })

    await expect(harness.workflow.run(request(), { kind: 'user' })).resolves.toEqual({
      stopReason: 'cancelled'
    })

    expect(harness.artifacts.open).toHaveBeenCalledWith(
      's1',
      expect.any(String),
      {
        promptMessageId: 'message-1'
      },
      expect.any(Object)
    )
    expect(harness.preparation).not.toHaveBeenCalled()
    expect(harness.executor).not.toHaveBeenCalled()
    const [handles, outcome] = harness.finalizer.mock.calls[0]
    expect(outcome).toEqual({ kind: 'not-dispatched' })
    expect(handles).not.toHaveProperty('prepared')
    expect(handles).not.toHaveProperty('context')
    await handles.disposeArtifact()
    expect(harness.artifacts.dispose).toHaveBeenCalledWith(expect.any(Object))
  })

  it.each([
    { outcome: 'cancelled', interrupted: true },
    { outcome: 'end_turn', interrupted: false },
    { outcome: 'failed', interrupted: false }
  ] as const)(
    'marks only a cancelled cold Notebook Resume with lost Notebook authority ($outcome)',
    async ({ outcome: terminalOutcome, interrupted }) => {
      const intent = new NotebookExecutionIntent({ projectId: 'project-1', sessionId: 's1' })
      intent.block('originating-execution-context-unavailable')
      const failure = new Error('provider failed')
      const harness = createHarness({
        cancellationCheckpoint: async () =>
          terminalOutcome === 'cancelled' ? 'cancelled' : 'active',
        execute: async (request) => {
          if (terminalOutcome === 'failed') throw failure
          request.onAccepted()
          request.captureStop({ stopReason: 'end_turn' })
          return { kind: 'stopped', response: { stopReason: 'end_turn' }, facts: {} }
        },
        notebookInterruptionCause: (request, outcome) =>
          request === turn &&
          intent.refusalReason === 'originating-execution-context-unavailable' &&
          (outcome.kind === 'not-dispatched' ||
            (outcome.kind === 'stopped' && outcome.response.stopReason === 'cancelled'))
            ? 'notebook-authority-lost'
            : undefined
      })
      const turn = withNotebookExecutionIntent(request(), intent)

      const run = harness.workflow.run(turn, { kind: 'app-continuation' })
      if (terminalOutcome === 'failed') await expect(run).rejects.toThrow(failure)
      else await expect(run).resolves.toEqual({ stopReason: terminalOutcome })

      expect(harness.finalizer.mock.calls[0][0].interruptionCause).toBe(
        interrupted ? 'notebook-authority-lost' : undefined
      )
    }
  )

  it.each(
    (['admission-error', 'preparation-cancelled'] as const).flatMap((phase) =>
      [true, false].map((freshUserIntent) => ({ phase, freshUserIntent }))
    )
  )(
    'retains authority only for an inherited context after $phase (fresh: $freshUserIntent)',
    async ({ phase, freshUserIntent }) => {
      const intent = new NotebookExecutionIntent({ projectId: 'project-1', sessionId: 's1' })
      if (freshUserIntent) intent.prepareUserExecution()
      const harness = createHarness(
        phase === 'admission-error'
          ? {
              beginRuntimeSessionTurn: async () => {
                throw new Error('durable admission failed')
              }
            }
          : { cancellationCheckpoint: async () => 'cancelled' }
      )
      const run = harness.workflow.run(withNotebookExecutionIntent(request(), intent), {
        kind: 'user'
      })
      if (phase === 'admission-error') await expect(run).rejects.toThrow('durable admission failed')
      else await expect(run).resolves.toEqual({ stopReason: 'cancelled' })
      expect(harness.executor).not.toHaveBeenCalled()
      if (freshUserIntent)
        expect(() => intent.assertExecutable()).toThrow('Execution was not started')
      else expect(() => intent.assertExecutable()).not.toThrow()
    }
  )

  it('turns execution failure into one finalization outcome with pending Skill state', async () => {
    const failure = new Error('provider failed')
    const harness = createHarness({
      execute: async () => {
        throw failure
      }
    })

    await expect(harness.workflow.run(request(), { kind: 'user' })).rejects.toBe(failure)

    expect(harness.finalizer).toHaveBeenCalledOnce()
    const [handles, outcome] = harness.finalizer.mock.calls[0]
    expect(outcome).toEqual({ kind: 'failed', error: failure, execution: 'not-started' })
    handles.emitUserMessage()
    handles.failPendingSkillActivities()
    handles.failPendingSkillActivities()
    expect(harness.pushUserMessage).toHaveBeenCalledOnce()
    expect(harness.emitSkillActivities.mock.calls.map((call) => call[3])).toEqual([
      'in_progress',
      'failed'
    ])
    expect(harness.onProviderPromptAccepted).not.toHaveBeenCalled()
  })

  it('claims side-chat advisories for preparation and commits them after provider admission', async () => {
    const commit = vi.fn(async () => undefined)
    const restore = vi.fn()
    const claim = vi.fn(() => ({
      historyPreamble: 'Side chat advisory: use black.',
      commit,
      restore
    }))
    const harness = createHarness({ sideChatClaim: claim })
    const prompt = request()
    prompt.historyPreamble = 'Existing history.'

    await harness.workflow.run(prompt, { kind: 'user' })

    expect(claim).toHaveBeenCalledWith('s1')
    expect(harness.preparation).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          historyPreamble: 'Existing history.\n\nSide chat advisory: use black.'
        })
      })
    )
    expect(commit).toHaveBeenCalledWith('message-1')
    expect(restore).not.toHaveBeenCalled()
    expect(commit.mock.invocationCallOrder[0]).toBeLessThan(
      harness.onProviderPromptAccepted.mock.invocationCallOrder[0]
    )
  })

  it.each([
    ['Plan', 'disconnect', 'text', false],
    ['Plan', 'interaction', 'tool', false],
    ['Plan', 'session', 'stop', false],
    ['relay', 'disconnect', 'text', false],
    ['relay', 'interaction', 'tool', false],
    ['relay', 'session', 'stop', false],
    ['Plan', 'disconnect', 'text', true],
    ['relay', 'disconnect', 'text', true]
  ] as const)(
    'drops stale live acceptance after %s wait (%s, first %s, rejection=%s)',
    async (waitAt, invalidation, firstKind, rejects) => {
      const entered = deferred<void>()
      const release = deferred<void>()
      const persistedReceipt = vi.fn()
      const durableNotification = vi.fn()
      const failure = new Error('acceptance persistence failed')
      const settleReceipt = async (identity: unknown): Promise<void> => {
        entered.resolve()
        await release.promise
        if (rejects) throw failure
        persistedReceipt(identity)
        durableNotification(identity)
      }
      const commit = vi.fn(settleReceipt)
      const restore = vi.fn()
      const executor = new AcpProviderPromptExecutor({
        backendGeneration: { current: backend, openCodeUsageApi: () => undefined }
      })
      const harness = createHarness({
        execute: (input) => executor.execute(input),
        finalize: (handles, outcome) => new AcpPromptOutcomeFinalizer().finalize(handles, outcome),
        ...(waitAt === 'relay'
          ? { sideChatClaim: () => ({ historyPreamble: 'Side note.', commit, restore }) }
          : {})
      })
      if (waitAt === 'Plan') {
        harness.planLifecycle.providerAccepted.mockImplementationOnce((_sessionId, mode) =>
          settleReceipt(mode)
        )
      }
      const response: PromptResponse = { stopReason: 'end_turn' }
      type NextUpdate = Awaited<ReturnType<ActiveSession['nextUpdate']>>
      const terminal = { kind: 'stop', response } as NextUpdate
      const update =
        firstKind === 'tool'
          ? {
              sessionUpdate: 'tool_call_update' as const,
              toolCallId: 'old-tool',
              status: 'in_progress' as const
            }
          : {
              sessionUpdate: 'agent_message_chunk' as const,
              content: { type: 'text' as const, text: 'Old answer' }
            }
      const messages: NextUpdate[] =
        firstKind === 'stop'
          ? [terminal]
          : [
              { kind: 'session_update', notification: { sessionId: 'provider-1', update }, update },
              terminal
            ]
      const nextUpdate = vi.fn(async () => messages.shift()!)
      harness.setSession({
        sessionId: 'provider-1',
        prompt: vi.fn(async () => undefined),
        nextUpdate
      } as unknown as ActiveSession)
      const mode =
        waitAt === 'Plan'
          ? {
              kind: 'app-continuation' as const,
              promptAttemptId: 'old-attempt',
              planDelivery: { projectId: 'project-1', commandId: 'delivery-1' }
            }
          : { kind: 'user' as const, promptAttemptId: 'old-attempt' }
      const pending = harness.workflow.run(request(), mode)
      await entered.promise
      const oldInteraction = harness.owner.current('s1')!
      let replacement: typeof oldInteraction | undefined
      if (invalidation === 'disconnect') {
        harness.owner.supersedeAll()
      } else if (invalidation === 'interaction') {
        harness.owner.supersede(oldInteraction)
        replacement = harness.owner.activatePrompt(
          harness.owner.reservePrompt({
            sessionId: 's1',
            kind: 'prompt',
            promptMessageId: 'new-message'
          })
        )
      } else {
        // Keep the same interaction and provider id: only attachment object identity changes.
        harness.setSession({ sessionId: 'provider-1' } as ActiveSession)
        expect(harness.owner.current('s1')).toBe(oldInteraction)
      }
      expect(harness.onProviderPromptAccepted).not.toHaveBeenCalled()
      release.resolve()
      await expect(pending).resolves.toEqual(response)

      expect.soft(harness.onProviderPromptAccepted).not.toHaveBeenCalled()
      expect
        .soft(harness.emitSkillActivities.mock.calls.map((call) => call[3]))
        .toEqual(['in_progress'])
      expect.soft(harness.routeNotification).not.toHaveBeenCalled()
      expect.soft(harness.finalizer.mock.calls[0][1]).toEqual({ kind: 'superseded', response })
      expect.soft(harness.finalization.pushEvent).not.toHaveBeenCalled()
      expect(nextUpdate).toHaveBeenCalledTimes(firstKind === 'stop' ? 1 : 2)
      expect(harness.owner.current('s1')).toBe(replacement)
      expect(harness.prepared.close).toHaveBeenCalledOnce()
      expect(harness.artifacts.dispose).toHaveBeenCalledOnce()
      if (replacement) {
        expect(harness.finalization.onPromptEnded).not.toHaveBeenCalled()
        expect(harness.permission.clearCorrelationsForSession).not.toHaveBeenCalled()
        expect(harness.planLifecycle.beforeRelease).not.toHaveBeenCalled()
        expect(harness.planLifecycle.afterRelease).not.toHaveBeenCalled()
        harness.owner.release(replacement)
      }
      expect(restore).not.toHaveBeenCalled()
      expect(commit).toHaveBeenCalledTimes(waitAt === 'relay' ? 1 : 0)
      expect(persistedReceipt).toHaveBeenCalledTimes(rejects ? 0 : 1)
      expect(durableNotification).toHaveBeenCalledTimes(rejects ? 0 : 1)
      if (!rejects) {
        expect(persistedReceipt).toHaveBeenCalledWith(waitAt === 'Plan' ? mode : 'message-1')
        expect(durableNotification).toHaveBeenCalledWith(waitAt === 'Plan' ? mode : 'message-1')
      }
    }
  )

  it('restores claimed side-chat advisories when the provider never accepts the prompt', async () => {
    const commit = vi.fn()
    const restore = vi.fn()
    const harness = createHarness({
      sideChatClaim: () => ({ historyPreamble: 'Side note.', commit, restore }),
      execute: async () => {
        throw new Error('provider rejected startup')
      }
    })

    await expect(harness.workflow.run(request(), { kind: 'user' })).rejects.toThrow(
      'provider rejected startup'
    )

    expect(commit).not.toHaveBeenCalled()
    expect(restore).toHaveBeenCalledOnce()
  })

  it.each([
    ['an app continuation', { continuation: true }, { kind: 'app-continuation' as const }],
    ['a suppressed user message', { suppressUserMessage: true }, { kind: 'user' as const }]
  ])('does not consume side-chat advisories for %s', async (_name, requestPatch, mode) => {
    const claim = vi.fn()
    const harness = createHarness({ sideChatClaim: claim })

    await harness.workflow.run(Object.assign(request(), requestPatch), mode)

    expect(claim).not.toHaveBeenCalled()
  })

  it.each([
    ['user', { kind: 'user' as const }],
    [
      'application',
      {
        kind: 'application' as const,
        attribution: {
          kind: 'application' as const,
          feature: 'compute' as const,
          purpose: 'job-completion-analysis' as const,
          deliveryKey: 'compute-delivery-1',
          jobIds: ['job-1']
        }
      }
    ]
  ])('passes protected Plan guidance through an ordinary %s Attempt', async (_name, mode) => {
    const projection = planProjection()
    const harness = createHarness({ admitPlan: () => ({ active: projection }) })
    const prompt = request()
    prompt.turnIntent = 'plan-first'

    await harness.workflow.run(prompt, mode)

    expect(harness.preparation).toHaveBeenCalledWith(
      expect.objectContaining({
        protectedContext: expect.stringContaining(
          'approval=approved lifecycle=approved\ntask=Analyze the result\n- Analyze: not_started'
        ),
        turnPromptReminders: [expect.stringContaining('Plan mode (ACTIVE')]
      })
    )
    const handles = harness.finalizer.mock.calls[0][0]
    const interaction = handles.interaction
    handles.beforeInteractionRelease()
    await handles.afterInteractionRelease()
    expect(harness.planLifecycle.beforeRelease).toHaveBeenCalledWith('s1', interaction)
    expect(harness.planLifecycle.afterRelease).toHaveBeenCalledWith('s1')
    expect(harness.finalization.compactIfIdle).toHaveBeenCalledWith('s1')
  })

  it('retains the short Plan reference on a reconstructed continuation without replaying its body', async () => {
    const reference = 'Plan record: OPEN_SCIENCE_INPUT_DIR/session-plan/current.json'
    const harness = createHarness({
      admitPlan: () => ({
        active: planProjection(),
        source: { kind: 'file-reference', reference }
      })
    })
    const prompt: AcpPromptRequest = {
      ...request(),
      contextReset: true,
      historyPreamble: 'Recovered work: continue the unfinished analysis.'
    }

    await harness.workflow.run(prompt, { kind: 'app-continuation' })

    const prepared = harness.preparation.mock.calls[0][0]
    expect(prepared.protectedContext).toContain(reference)
    expect(prepared.protectedContext).toContain('approval=approved')
    expect(prepared.protectedContext).not.toContain('Analyze the result')
    expect(prepared.protectedContext).not.toContain('Analyze: not_started')
    expect(prepared.request.historyPreamble).toContain('unfinished analysis')
  })

  it('retains the admitted Plan summary when its external file is unavailable', async () => {
    const warning = 'The Plan file is unavailable; do not rely on an earlier copy.'
    const harness = createHarness({
      admitPlan: () => ({
        active: planProjection(),
        source: { kind: 'file-unavailable', warning }
      })
    })

    await harness.workflow.run(request(), { kind: 'user' })

    const prepared = harness.preparation.mock.calls[0][0]
    expect(prepared.protectedContext).toContain(
      'expectedArtifactVersionId=plan-version-1 expectedRevision=2'
    )
    expect(prepared.protectedContext).toContain('task=Analyze the result')
    expect(prepared.protectedContext).toContain('- Analyze: not_started')
    expect(prepared.protectedContext).toContain(
      'an authoritative summary of the Plan as read for this request'
    )
    expect(prepared.protectedContext).toContain('report it as a blocker instead of guessing')
    expect(prepared.protectedContext).toContain(warning)
  })

  it('reads the current Session Compute execution targets for every Turn preparation', async () => {
    const resolveComputeExecutionTargetIds = vi.fn(() => ['ssh:cedar-gpu'])
    const harness = createHarness({ resolveComputeExecutionTargetIds })

    await harness.workflow.run(request(), { kind: 'user' })

    expect(resolveComputeExecutionTargetIds).toHaveBeenCalledWith('s1')
    expect(harness.preparation).toHaveBeenCalledWith(
      expect.objectContaining({ selectedComputeHostIds: ['ssh:cedar-gpu'] })
    )
  })

  it('passes a rejected Plan delivery as protected guidance', async () => {
    const rejected = {
      ...planProjection(),
      approval: 'rejected' as const,
      lifecycle: 'rejected' as const
    }
    const harness = createHarness({ admitPlan: () => ({ protectedRejected: rejected }) })

    await harness.workflow.run(request(), { kind: 'app-continuation' })

    expect(harness.preparation).toHaveBeenCalledWith(
      expect.objectContaining({
        protectedContext: expect.stringContaining('approval=rejected')
      })
    )
  })
})

it('does not dispatch after cancellation is accepted during framework preparation', async () => {
  const gate = deferred<void>()
  const entered = deferred<void>()
  const providerPrompt = vi.fn(async () => undefined)
  const executor = new AcpProviderPromptExecutor({
    backendGeneration: { current: backend, openCodeUsageApi: () => undefined }
  })
  const harness = createHarness({
    beforePromptDispatch: async () => {
      entered.resolve()
      await gate.promise
    },
    execute: (input) => executor.execute(input)
  })
  harness.setSession({
    sessionId: 'provider-1',
    prompt: providerPrompt,
    nextUpdate: async () => ({ kind: 'stop', response: { stopReason: 'end_turn' } })
  } as unknown as ActiveSession)
  const run = harness.workflow.run(request(), { kind: 'user' })
  try {
    await entered.promise
    await harness.owner.cancelPrompt({
      sessionId: 's1',
      notify: async () => undefined,
      onAccepted: () => undefined,
      onTimeout: () => undefined
    })
    gate.resolve()
    await run
    expect(providerPrompt).not.toHaveBeenCalled()
    expect(harness.onProviderPromptAccepted).not.toHaveBeenCalled()
  } finally {
    gate.resolve()
    await run
    harness.owner.supersedeAll()
  }
})

it('acknowledges a credential snapshot only when the foreground prompt is accepted', async () => {
  const commit = vi.fn()
  const text = 'credential metadata'
  let cancelled = true
  const harness = createHarness({
    prepareSessionCredentials: () => ({ text, commit }),
    finalize: (handles, outcome) => new AcpPromptOutcomeFinalizer().finalize(handles, outcome),
    execute: async (input) => {
      if (cancelled) return { kind: 'not-dispatched' }
      await input.onAccepted()
      input.captureStop({ stopReason: 'end_turn' })
      return { kind: 'stopped', response: { stopReason: 'end_turn' }, facts: {} }
    }
  })
  const send = async (): Promise<string | undefined> => {
    await harness.workflow.run(request(), { kind: 'user' })
    return harness.preparation.mock.calls.at(-1)?.[0].sessionCredentials
  }
  expect(await send()).toBe(text)
  expect(commit).not.toHaveBeenCalled()
  cancelled = false
  expect(await send()).toBe(text)
  expect(commit).toHaveBeenCalledTimes(1)
})

describe('local access block delivery', () => {
  it('delivers once, then only after the grant set changes', async () => {
    let revision = 'a'
    const delivery = new AuthorizedDirectoriesDelivery(async () => ({ revision, directories: [] }))
    const harness = createHarness({
      authorizedDirectories: delivery,
      finalize: (handles, outcome) => new AcpPromptOutcomeFinalizer().finalize(handles, outcome)
    })
    const send = (): Promise<PromptResponse> => harness.workflow.run(request(), { kind: 'user' })
    const reminders = (): readonly string[] | undefined =>
      harness.preparation.mock.calls.at(-1)?.[0].turnPromptReminders
    await send()
    expect(reminders()).toHaveLength(1)
    expect(reminders()![0]).toContain('<open_science_local_access>')
    expect(reminders()![0]).toContain('Current working directory: "/session"')
    expect(reminders()![0]).not.toContain('Local folder access has changed.')
    // The revision is an internal diffing detail, never described to the agent.
    expect(reminders()![0]).not.toContain('revision')
    await send()
    expect(reminders()).toEqual([])
    revision = 'b'
    await send()
    expect(reminders()).toHaveLength(1)
    expect(reminders()![0]).toContain('Local folder access has changed.')
    await send()
    expect(reminders()).toEqual([])
  })

  it('keeps the changed grant set pending when the send fails', async () => {
    let revision = 'a'
    const delivery = new AuthorizedDirectoriesDelivery(async () => ({
      revision,
      directories: [{ path: '/data/shared', name: 'shared', access: 'rw' as const, grantedAt: '' }]
    }))
    let failure = false
    const harness = createHarness({
      authorizedDirectories: delivery,
      finalize: (handles, outcome) => new AcpPromptOutcomeFinalizer().finalize(handles, outcome),
      execute: async (input) => {
        if (failure) throw new Error('send failed')
        await input.onAccepted()
        input.captureStop({ stopReason: 'end_turn' })
        return { kind: 'stopped', response: { stopReason: 'end_turn' }, facts: {} }
      }
    })
    const send = (): Promise<PromptResponse> => harness.workflow.run(request(), { kind: 'user' })
    const reminders = (): readonly string[] | undefined =>
      harness.preparation.mock.calls.at(-1)?.[0].turnPromptReminders
    await send()
    expect(reminders()).toHaveLength(1)
    await send()
    expect(reminders()).toEqual([])
    revision = 'b'
    failure = true
    await expect(send()).rejects.toThrow('send failed')
    expect(reminders()![0]).toContain('Local folder access has changed.')
    failure = false
    await send()
    expect(reminders()![0]).toContain('Local folder access has changed.')
    await send()
    expect(reminders()).toEqual([])
  })

  it.each([
    [
      'specialist-handoff continuation',
      {
        continuation: {
          kind: 'specialist-handoff' as const,
          originatingTurnToken: 'prior-turn',
          targetName: null,
          completion: { kind: 'returned' as const, value: null }
        }
      },
      { kind: 'user' as const }
    ],
    ['autonomous', {}, { kind: 'app-continuation' as const }],
    ['suppressed', { suppressUserMessage: true }, { kind: 'user' as const }]
  ])('delivers the block on a %s turn', async (_name, fields, mode) => {
    const commit = vi.fn()
    const prepare = vi.fn(async () => ({
      text: '<open_science_local_access>\n</open_science_local_access>',
      commit
    }))
    const harness = createHarness({ authorizedDirectories: { prepare } })
    await harness.workflow.run({ ...request(), ...fields }, mode)
    expect(prepare).toHaveBeenCalledOnce()
    expect(harness.preparation.mock.calls.at(-1)?.[0].turnPromptReminders).toEqual([
      '<open_science_local_access>\n</open_science_local_access>'
    ])
    expect(commit).toHaveBeenCalledOnce()
  })

  it('does not commit the block when the prompt is cancelled before acceptance', async () => {
    const commit = vi.fn()
    const harness = createHarness({
      authorizedDirectories: {
        prepare: async () => ({
          text: '<open_science_local_access>\n</open_science_local_access>',
          commit
        })
      },
      prepare: async () => ({ status: 'cancelled', close: () => {} })
    })
    await harness.workflow.run(request(), { kind: 'user' })
    expect(commit).not.toHaveBeenCalled()
  })
})

it.each([false, true])(
  'records definitive no-dispatch evidence only before the adapter boundary (adapter throws=%s)',
  async (atAdapter) => {
    const executor = new AcpProviderPromptExecutor({
      backendGeneration: { current: backend, openCodeUsageApi: () => undefined }
    })
    const failure = new Error('request failure')
    const providerPrompt = vi.fn(() => {
      throw failure
    })
    const harness = createHarness({
      ...(atAdapter
        ? {}
        : {
            prepare: async () => {
              throw failure
            }
          }),
      execute: (input) => executor.execute(input)
    })
    harness.setSession({
      sessionId: 'provider-1',
      prompt: providerPrompt,
      nextUpdate: async () => ({ kind: 'stop', response: { stopReason: 'end_turn' } })
    } as unknown as ActiveSession)
    await expect(harness.workflow.run(request(), { kind: 'user' })).rejects.toThrow(
      'request failure'
    )
    const outcome = harness.finalizer.mock.calls[0][1]
    expect(outcome).toMatchObject({ kind: 'failed' })
    expect('execution' in outcome ? outcome.execution : undefined).toBe(
      atAdapter ? undefined : 'not-started'
    )
    expect(providerPrompt).toHaveBeenCalledTimes(atAdapter ? 1 : 0)
  }
)
