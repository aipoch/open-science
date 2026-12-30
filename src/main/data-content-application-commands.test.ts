import { describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import * as desktopInteraction from './desktop-interaction'
import { currentDesktopCaller } from './desktop-native-contract'
import { connectDesktopRuntime } from './desktop-runtime-client'
import { startDesktopRuntimeTransport } from './desktop-runtime-transport'

import {
  createApplicationCommandRouter,
  type ApplicationCommandRouter,
  type ApplicationInvocation
} from './application-command-router'
import { ArtifactFinalizationExecutionError } from './artifacts/ipc'
import {
  createCallerContext,
  createTaskCallerContext,
  createWebCallerContext,
  type CallerContext
} from './caller-context'
import {
  ArtifactFinalizationProofError,
  ArtifactOwnershipPersistenceRaceError
} from './artifacts/provenance-repository'
import {
  dataContentApplicationCommandGroups,
  dataContentApplicationCommands,
  registerDataContentApplicationCommands,
  type DataContentApplicationCommandDependencies
} from './data-content-application-commands'
import {
  materializeSessionConversationGraph,
  sessionMetadataReceipt,
  SessionDetailsConflictError,
  SessionRevisionConflictError,
  SessionSizeLimitError,
  type PersistedChatSession,
  type SaveSessionOptions,
  type SessionDeletionResult
} from '../shared/session-persistence'
import { ApplicationCommandError } from '../shared/application-command-contract'
import { SessionHistoryCursorStaleError } from '../shared/session-history'
import * as Artifacts from '../shared/artifacts'
import { MAIN_DELEGATION_POLICY_LIFECYCLE_CLIENT_ID } from '../shared/lifecycle-events'
import { ApplicationEventHub } from './application-events'
import {
  beginMigration,
  clearMigrationPending,
  waitForDataRootWriters,
  withDataRootWrite
} from './storage/migration-state'

const callerContext = createCallerContext({
  clientId: 'renderer-1',
  lifecycleClientId: 'web:renderer-1',
  leaseId: 'renderer-lease-1',
  surface: 'web',
  location: 'local',
  principalKind: 'human',
  actionOrigin: 'human'
})

const electronCaller = createCallerContext({
  clientId: 'renderer-electron',
  lifecycleClientId: 'electron:renderer-electron',
  leaseId: 'electron-lease-1',
  surface: 'electron',
  location: 'local',
  principalKind: 'human',
  actionOrigin: 'human'
})

const remoteCaller = createCallerContext({
  clientId: 'renderer-remote',
  lifecycleClientId: 'web:renderer-remote',
  leaseId: 'remote-lease-1',
  surface: 'web',
  location: 'remote',
  principalKind: 'human',
  actionOrigin: 'human'
})

const invocation = <Args extends readonly unknown[]>(
  args: Args,
  caller: CallerContext = callerContext
): ApplicationInvocation<Args> => ({
  callerContext: caller,
  callerLease: {
    leaseId: caller.leaseId,
    generation: 7,
    signal: new AbortController().signal,
    isCurrent: () => true
  },
  args
})

const registeredCommands = (): Array<{ name: string }> => {
  const commands: Array<{ name: string }> = []
  for (const group of dataContentApplicationCommandGroups) commands.push(...group.commands)
  return commands
}

it('routes research video export to the connected desktop document save dialog', async () => {
  const deps = createDependencies()
  const content = Buffer.from('<meta name="open-science-research-video" content="1">')
  deps.managedPreview.readRange.mockImplementation(async () => ({
    begin: 0,
    end: content.length,
    total: content.length,
    data: content
  }))
  const router = createApplicationCommandRouter()
  registerDataContentApplicationCommands(router.registrar, {
    ...deps.dependencies,
    videoExportTools: {
      available: async () => true,
      snapshot: vi.fn(),
      acquire: vi.fn()
    }
  })
  const command = dataContentApplicationCommands.previewResearchVideoExport
  const server = await startDesktopRuntimeTransport({
    version: 'test',
    events: new ApplicationEventHub(),
    commands: {
      commandNames: () => [command.name],
      invoke: (_name, call) =>
        router.dispatcher.invoke(command, { ...call, args: [{ resourceId: 'resource-1' }] })
    }
  })
  const fileInteraction = vi.spyOn(desktopInteraction, 'desktopFileInteraction').mockReturnValue(
    desktopInteraction.createRemoteDesktopFileInteraction((request, callerId) => {
      const caller = currentDesktopCaller()
      return server.requestNative(request, callerId ?? caller?.clientId, caller?.signal)
    })
  )
  const onNativeRequest = vi.fn(async () => ({ canceled: true }))
  const client = await connectDesktopRuntime({
    endpoint: server.endpoint,
    onNativeRequest,
    onEvent: () => {},
    onDisconnect: () => {}
  })
  try {
    const documentId = randomUUID()
    await expect(
      client.invoke(documentId, command.name, [{ resourceId: 'resource-1' }])
    ).resolves.toEqual({ canceled: true })
    expect(onNativeRequest).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        clientId: documentId,
        request: expect.objectContaining({ operation: 'save-dialog' })
      }),
      expect.any(AbortSignal)
    )
  } finally {
    client.close()
    await server.close()
    router.dispose()
    fileInteraction.mockRestore()
  }
})

// The inferred spy surface is intentionally retained so each assertion keeps its exact Vitest type.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
const createDependencies = () => {
  const reproducibility = {
    sessionCommand: vi.fn(),
    outputStorage: vi.fn(),
    clearOutputs: vi.fn(),
    previewOutput: vi.fn(),
    describeEnvironmentLock: vi.fn(),
    createEnvironmentFromLock: vi.fn(),
    exportEnvironmentLock: vi.fn(),
    exportReceipt: vi.fn(),
    importEnvironmentLock: vi.fn(),
    getCheck: vi.fn(),
    getCheckLog: vi.fn(),
    listReceipts: vi.fn(),
    start: vi.fn(),
    cancel: vi.fn(),
    dispose: vi.fn()
  }
  const artifacts = {
    finalizeRunArtifacts: vi.fn(async () => []),
    reconcilePendingArtifacts: vi.fn(async () => []),
    openFile: vi.fn(async () => undefined),
    openInBrowser: vi.fn(async () => undefined),
    readPreview: vi.fn(async () => ({
      content: '',
      encoding: 'utf8' as const,
      size: 0,
      truncated: false
    })),
    getLineage: vi.fn(async () => undefined),
    getVersionProvenance: vi.fn(),
    getVersionLiterature: vi.fn(),
    getVersionExecution: vi.fn(),
    getVersionMessages: vi.fn(),
    getVersionReview: vi.fn(),
    getCodeReconstruction: vi.fn(),
    generateCodeReconstruction: vi.fn(),
    resolveVersionDescriptors: vi.fn(async () => [])
  }
  const events = { publish: vi.fn() }
  const managedFileVersions = {
    inspect: vi.fn(async () => ({ ok: false })),
    resolveMetadata: vi.fn(async () => ({ ok: false })),
    saveTextEdit: vi.fn(async () => ({ ok: false })),
    saveBinaryEdit: vi.fn(async () => ({ ok: false })),
    diffText: vi.fn(async () => ({ ok: false })),
    cancelDiff: vi.fn(() => ({ ok: true, value: { cancelled: false } }))
  }
  const managedPreview = {
    acquire: vi.fn(async () => ({
      id: 'resource-1',
      url: 'open-science-preview://resource-1/file',
      size: 10,
      mimeType: 'text/plain',
      version: 1
    })),
    readRange: vi.fn(async () => ({
      begin: 0,
      end: 1,
      total: 1,
      data: new Uint8Array([1])
    })),
    register: vi.fn(),
    release: vi.fn()
  }
  const preview = { load: vi.fn(), save: vi.fn(), delete: vi.fn() }
  const projectFiles = {
    getOverview: vi.fn(),
    listArtifactGroups: vi.fn(),
    readExportFiles: vi.fn(),
    listFiles: vi.fn(),
    repairIndex: vi.fn(),
    resolveFile: vi.fn(),
    searchArtifacts: vi.fn()
  }
  const project = {
    id: 'project-1',
    name: 'Project',
    description: '',
    isExample: false,
    createdAt: 1,
    updatedAt: 1
  }
  const projects = {
    optimizePrompt: vi.fn(async () => ({ text: 'Improved' })),
    cancelPromptOptimization: vi.fn(async () => undefined),
    recordOptimizationEvent: vi.fn(async () => undefined),
    create: vi.fn(async () => project),
    delete: vi.fn(async () => ({ status: 'cleanup-pending' as const })),
    get: vi.fn(async () => project),
    list: vi.fn(async () => [project]),
    listDeletionCleanup: vi.fn(async () => []),
    retryDeletionCleanup: vi.fn(async () => undefined),
    updateArchive: vi.fn(async () => project),
    update: vi.fn(async () => project)
  }
  const session = {
    id: 'session-1',
    projectId: 'project-1',
    title: 'Session',
    cwd: '/workspace',
    status: 'idle' as const,
    createdAt: 1,
    updatedAt: 1,
    messages: []
  }
  const sessions = {
    deleteRecoveryFile: vi.fn(async () => undefined),
    listRuntimeTerminalFailures: vi.fn(async () => []),
    retryRuntimeTerminalCommit: vi.fn(async () => undefined),
    searchMessages: vi.fn(),
    editDetails: vi.fn(async () => session),
    rename: vi.fn(async () => sessionMetadataReceipt(session)),
    setPinned: vi.fn(async () => sessionMetadataReceipt(session)),
    filterPdfContextCandidates: vi.fn(async () => ({
      sources: [],
      pendingAttachmentIds: []
    })),
    linkPdfContext: vi.fn(async () => ({ version: 1 as const, revision: 1 })),
    unlinkPdfContext: vi.fn(async () => ({ version: 1 as const, revision: 1 })),
    list: vi.fn(),
    loadAll: vi.fn(),
    loadOne: vi.fn(),
    loadHistoryPage: vi.fn(),
    loadUsage: vi.fn(),
    saveSession: vi.fn(async () => ({ created: true, session })),
    bindTaskSession: vi.fn(async () => session),
    admitTaskTurn: vi.fn(async () => session),
    stageTaskCompletion: vi.fn(async () => session),
    settleTaskCompletion: vi.fn(async () => session),
    failTaskRun: vi.fn(async () => session),
    setDelegationPolicy: vi.fn(async () => session),
    updateSessionConfiguration: vi.fn(async () => session),
    deleteSession: vi.fn(async (): Promise<SessionDeletionResult> => ({
      status: 'deleted',
      runtimeDetached: true
    })),
    saveManifest: vi.fn(),
    updateArchive: vi.fn(async () => session)
  }
  const attachment = {
    id: 'upload-1',
    sessionId: 'standalone-uploads',
    name: 'report.txt',
    originalName: 'report.txt',
    path: 'upload-version:version-1',
    size: 10
  }
  const uploads = {
    recoverDraft: vi.fn(async () => null),
    claimLocalFile: vi.fn(),
    stageLocalPath: vi.fn(async () => attachment),
    beginTransfer: vi.fn(),
    appendTransfer: vi.fn(),
    transferStatus: vi.fn(),
    finishTransfer: vi.fn(),
    abortTransfer: vi.fn(),
    deleteUpload: vi.fn(),
    finalizeSession: vi.fn(async () => []),
    readPreview: vi.fn()
  }
  const electron = {
    openRecoveryFolder: vi.fn(),
    forkSession: vi.fn(async () => null),
    inspectSessionDiagnostics: vi.fn(async () => ({ items: [] })),
    exportSessionDiagnostics: vi.fn(async () => ({ status: 'cancelled' as const })),
    cancelSessionDiagnostics: vi.fn(async () => undefined),
    exportSessionPackage: vi.fn(async () => ({ saved: false })),
    sessionPackageOperation: vi.fn(async () => null),
    importSessionPackage: vi.fn(async () => null),
    exportConversationFromInvokingWindow: vi.fn(async () => ({ saved: false as const })),
    stageLocalFileWithProgress: vi.fn(async () => attachment)
  }
  const withDataRootWrite = vi.fn(async <Result>(operation: () => Promise<Result>) => operation())
  const dependencies = {
    officePreviewCommands: {
      open: vi.fn(),
      attachFrame: vi.fn(),
      close: vi.fn(),
      reportState: vi.fn(),
      dispose: vi.fn()
    },
    pptxEditCommands: {
      open: vi.fn(),
      apply: vi.fn(),
      save: vi.fn(),
      close: vi.fn()
    },
    pptxDraftCommands: {
      get: vi.fn(),
      accept: vi.fn(),
      reject: vi.fn()
    },
    fileSaveCommands: {
      'file:artifact-save-progress': vi.fn(),
      'file:cancel-artifact-save': vi.fn(),
      'file:save-blob': vi.fn(),
      'file:save-managed': vi.fn(),
      'file:save-session-artifacts': vi.fn(),
      'file:save-project-artifacts': vi.fn()
    },
    reproducibility,
    artifacts,
    electron,
    events,
    managedFileVersions,
    managedPreview,
    preview,
    projectFiles,
    projects,
    sessions,
    teamCases: {
      listCases: vi.fn(async () => ({
        ok: true as const,
        page: { items: [], total: 0, page: 1, page_size: 20 }
      })),
      getCase: vi.fn(async () => ({ ok: false as const, errorCode: 'not-found' as const })),
      importCase: vi.fn(async (caseId: string) => ({
        status: 'handed-off' as const,
        caseId
      })),
      cancelImport: vi.fn(() => ({ cancelled: false }))
    },
    uploads,
    withDataRootWrite
  } as unknown as DataContentApplicationCommandDependencies
  return {
    dependencies,
    reproducibility,
    artifacts,
    attachment,
    electron,
    events,
    managedFileVersions,
    managedPreview,
    preview,
    project,
    projectFiles,
    projects,
    session,
    sessions,
    teamCases: {
      listCases: vi.fn(async () => ({
        ok: true as const,
        page: { items: [], total: 0, page: 1, page_size: 20 }
      })),
      getCase: vi.fn(async () => ({ ok: false as const, errorCode: 'not-found' as const })),
      importCase: vi.fn(async (caseId: string) => ({
        status: 'handed-off' as const,
        caseId
      })),
      cancelImport: vi.fn(() => ({ cancelled: false }))
    },
    uploads,
    withDataRootWrite
  }
}

type DataContentCommandKey = keyof typeof dataContentApplicationCommands
const WRAPPED_COMMAND_KEYS = [
  'packageAttachmentExpand',
  'packageAttachmentCancelDrop',
  'packageAttachmentList',
  'packageAttachmentPreparePreview',
  'packageAttachmentRead',
  'packageAttachmentResourceStatus',
  'packageAttachmentDelete',
  'packageAttachmentStageForChat',

  'imageTaskStart',
  'imageTaskGet',
  'imageTaskList',
  'imageTaskCancel',
  'previewResearchVideoExport',
  'previewResearchVideoCancel',
  'researchVideoPresentationActive',
  'filmPreview',
  'researchVideoPresentationStart',
  'researchVideoPresentationStatus',
  'researchVideoPresentationRemove',
  'researchVideoPresentationCancel',
  'previewResearchVideoProgress',
  'artifactFinalizeRun',
  'artifactOpenFile',
  'artifactOpenInBrowser',
  'lifecycleClientId',
  'runtimeWriterClaim',
  'projectCreate',
  'projectDelete',
  'projectUpdate',
  'projectUpdateSessionDefaults',
  'sessionDelete',
  'sessionDeleteRecoveryFile',
  'sessionEditDetails',
  'sessionExportConversation',
  'sessionFork',
  'sessionExportPackage',
  'sessionImportPackage',
  'sessionPackageOperation',
  'caseAttachmentOpen',
  'caseAttachmentRead',
  'caseAttachmentClose',
  'caseAttachmentProgress',
  'useCaseCatalog',
  'useCaseHasAttachments',
  'useCaseIntroduction',
  'teamCasesList',
  'teamCaseDetail',
  'teamCaseImport',
  'teamCaseCancelImport',
  'sessionInspectDiagnostics',
  'sessionExportDiagnostics',
  'sessionCancelDiagnostics',
  'sessionFilterPdfContextCandidates',
  'sessionLinkPdfContext',
  'sessionList',
  'sessionLoadAll',
  'sessionLoadOne',
  'sessionLoadHistoryPage',
  'sessionListRuntimeTerminalFailures',
  'sessionRetryRuntimeTerminalCommit',
  'sessionSearchMessages',
  'sessionLoadUsage',
  'sessionSaveManifest',
  'sessionSave',
  'sessionBindTask',
  'sessionAdmitTaskTurn',
  'sessionStageTaskCompletion',
  'sessionSettleTaskCompletion',
  'sessionFailTaskRun',
  'sessionSetDelegationPolicy',
  'sessionUpdateConfiguration',
  'sessionUnlinkPdfContext',
  'uploadStageLocalFile',
  'uploadStageLocalPath'
] as const satisfies readonly DataContentCommandKey[]
type DispatchedCommand = {
  invocation: ApplicationInvocation<readonly unknown[]>
  result: Promise<unknown>
}

const dispatchCommand = (
  router: ApplicationCommandRouter,
  key: DataContentCommandKey,
  args: readonly unknown[],
  caller: CallerContext = callerContext
): DispatchedCommand => {
  const commandInvocation = invocation(args, caller)
  const invoke = router.dispatcher.invoke as unknown as (
    command: { name: string },
    currentInvocation: ApplicationInvocation<readonly unknown[]>
  ) => Promise<unknown>
  return {
    invocation: commandInvocation,
    result: invoke(dataContentApplicationCommands[key], commandInvocation)
  }
}

describe('Data and content application commands', () => {
  it('scopes case preview commands to local renderer leases and rejects source injection', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    const caseAttachments = {
      open: vi.fn(async () => ({ index: null })),
      read: vi.fn(async () => ({
        content: 'note',
        encoding: 'utf8' as const,
        size: 4,
        truncated: false
      })),
      close: vi.fn(async () => {}),
      progress: vi.fn(() => null)
    }
    const register = vi.fn(() => ({ ownerId: -1, ownershipKey: 'lease', generation: 7 }))
    registerDataContentApplicationCommands(router.registrar, {
      ...deps.dependencies,
      caseAttachments,
      managedPreview: { ...deps.dependencies.managedPreview, register }
    })
    const identity = { requestId: randomUUID() }
    const request = { ...identity, source: { kind: 'official', slug: 'example' } }
    const read = { ...identity, attachmentId: 'att_note', expectedSha256: 'a'.repeat(64) }
    await expect(dispatchCommand(router, 'caseAttachmentOpen', [request]).result).resolves.toEqual({
      index: null
    })
    expect(caseAttachments.open).toHaveBeenCalledWith(
      -1,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
      request
    )
    await expect(
      dispatchCommand(router, 'caseAttachmentProgress', [identity]).result
    ).resolves.toBeNull()
    expect(caseAttachments.progress).toHaveBeenCalledWith(-1, identity)
    await expect(
      dispatchCommand(router, 'caseAttachmentRead', [read], electronCaller).result
    ).resolves.toMatchObject({ content: 'note' })
    expect(caseAttachments.read).toHaveBeenCalledWith(-1, read)
    await expect(
      dispatchCommand(router, 'caseAttachmentClose', [identity]).result
    ).resolves.toBeUndefined()
    expect(caseAttachments.close).toHaveBeenCalledWith(-1, identity)
    await expect(
      dispatchCommand(router, 'caseAttachmentOpen', [
        {
          ...request,
          source: { ...request.source, url: 'https://example.test/archive' }
        }
      ]).result
    ).rejects.toMatchObject({ code: 'invalid-command-arguments' })
    await expect(
      dispatchCommand(router, 'caseAttachmentOpen', [request], remoteCaller).result
    ).rejects.toThrow()
    await expect(
      dispatchCommand(router, 'caseAttachmentRead', [read], createTaskCallerContext()).result
    ).rejects.toThrow()
    await expect(
      dispatchCommand(
        router,
        'previewResourceAcquire',
        [
          {
            source: 'caseAttachment',
            path: `${identity.requestId}/att_note:${read.expectedSha256}`
          }
        ],
        remoteCaller
      ).result
    ).rejects.toThrow()
    expect(caseAttachments.open).toHaveBeenCalledOnce()
    expect(caseAttachments.read).toHaveBeenCalledOnce()
    expect(deps.managedPreview.acquire).not.toHaveBeenCalled()
    router.dispose()
  })

  it('gates each package attachment command on a current human caller and the storage write guard', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    const owner = {
      resourceStatus: vi.fn().mockResolvedValue(null),
      list: vi.fn().mockResolvedValue([]),
      preparePreview: vi.fn().mockResolvedValue({ status: 'file' }),
      read: vi
        .fn()
        .mockResolvedValue({ content: 'attachment', encoding: 'utf8', size: 10, truncated: false }),
      delete: vi.fn().mockResolvedValue(undefined),
      stageForChat: vi.fn().mockResolvedValue(deps.attachment)
    }
    registerDataContentApplicationCommands(router.registrar, {
      ...deps.dependencies,
      packageAttachments: owner
    })
    const project = { projectId: 'project-1' }
    const file = { ...project, sessionId: 'session-1', attachmentId: 'att_1' }
    const removal = { ...file, expectedSha256: 'a'.repeat(64) }
    const stage = { ...file, targetSessionId: 'session-2' }
    const invokeAll = (
      caller: CallerContext,
      isCurrent: () => boolean = () => true,
      dispatcher = router.dispatcher
    ): Promise<PromiseSettledResult<unknown>[]> => {
      const input = <T>(request: T): ApplicationInvocation<readonly [T]> => {
        const source = invocation([request] as const, caller)
        return { ...source, callerLease: { ...source.callerLease, isCurrent } }
      }
      return Promise.allSettled([
        dispatcher.invoke(dataContentApplicationCommands.packageAttachmentList, input(project)),
        dispatcher.invoke(dataContentApplicationCommands.packageAttachmentRead, input(file)),
        dispatcher.invoke(
          dataContentApplicationCommands.packageAttachmentPreparePreview,
          input(removal)
        ),
        dispatcher.invoke(dataContentApplicationCommands.packageAttachmentDelete, input(removal)),
        dispatcher.invoke(
          dataContentApplicationCommands.packageAttachmentStageForChat,
          input(stage)
        )
      ])
    }
    for (const [caller, isCurrent] of [
      [createTaskCallerContext(), () => true],
      [createWebCallerContext('attachment-agent', { principalKind: 'agent-session' }), () => true],
      [
        createWebCallerContext('revoked-human', { isAuthorizationCurrent: () => false }),
        () => true
      ],
      [callerContext, () => false]
    ] as const) {
      expect((await invokeAll(caller, isCurrent)).map((result) => result.status)).toEqual(
        Array(5).fill('rejected')
      )
    }
    expect(deps.withDataRootWrite).not.toHaveBeenCalled()
    Object.values(owner).forEach((operation) => expect(operation).not.toHaveBeenCalled())
    const unavailable = createApplicationCommandRouter()
    registerDataContentApplicationCommands(unavailable.registrar, deps.dependencies)
    expect(
      (await invokeAll(callerContext, () => true, unavailable.dispatcher)).map(
        ({ status }) => status
      )
    ).toEqual(Array(5).fill('rejected'))
    expect(deps.withDataRootWrite).not.toHaveBeenCalled()
    for (let index = 0; index < 5; index++) {
      deps.withDataRootWrite.mockRejectedValueOnce(new Error('Storage migration in progress'))
    }
    const guarded = await invokeAll(remoteCaller)
    expect(guarded.map((result) => result.status)).toEqual(Array(5).fill('rejected'))
    Object.values(owner).forEach((operation) => expect(operation).not.toHaveBeenCalled())
    expect((await invokeAll(electronCaller)).map((result) => result.status)).toEqual(
      Array(5).fill('fulfilled')
    )
    expect(deps.withDataRootWrite).toHaveBeenCalledTimes(10)
    expect(owner.list).toHaveBeenCalledWith(project)
    expect(owner.read).toHaveBeenCalledWith(file)
    expect(owner.preparePreview).toHaveBeenCalledWith(removal)
    const query = dataContentApplicationCommands.packageAttachmentResourceStatus
    await expect(
      router.dispatcher.invoke(query, invocation([removal], remoteCaller))
    ).rejects.toThrow()
    await expect(
      router.dispatcher.invoke(query, invocation([removal], electronCaller))
    ).resolves.toBeNull()
    expect(owner.resourceStatus).toHaveBeenCalledWith(removal)
    expect(owner.delete).toHaveBeenCalledWith(removal)
    expect(owner.stageForChat).toHaveBeenCalledWith(
      expect.objectContaining({
        args: [stage],
        callerContext: expect.objectContaining({ surface: 'electron', principalKind: 'human' })
      })
    )
  })
  it('publishes a path-free Film card and acquires only the matching scoped player for paired callers', async () => {
    const deps = createDependencies()
    const scope = { projectId: 'p', sessionId: 's', branchId: 'b', mode: 'scene-video' } as const
    const film = {
      id: 'published',
      title: 'A Film',
      duration: 46,
      playerPath: '/host/player.html',
      sourcePath: '/host/source.zip'
    }
    const animation = {
      animationFile: 'anims/plot.js',
      role: 'shared',
      completed: 2,
      total: 5,
      category: 'syntax'
    }
    const status = vi.fn(async () => ({
      result: film,
      animationFailure: { ...animation, syntaxMessage: 'Unexpected token in /host/private.js' },
      error: '/host/model.log',
      blockingSession: { projectId: 'other', sessionId: 'private' }
    }))
    const start = vi.fn(async () => ({
      error: 'Invalid script',
      animationFailure: { ...animation, animationFile: '/host/private.js', syntaxMessage: '' }
    }))
    const cancel = vi.fn()
    const router = createApplicationCommandRouter()
    registerDataContentApplicationCommands(router.registrar, {
      ...deps.dependencies,
      researchVideoPresentation: {
        status,
        start,
        cancel
      } as unknown as DataContentApplicationCommandDependencies['researchVideoPresentation']
    })
    const card = await dispatchCommand(
      router,
      'researchVideoPresentationStatus',
      [scope],
      remoteCaller
    ).result
    expect(card).toMatchObject({
      result: { id: film.id, duration: 46 },
      animationFailure: animation
    })
    expect(JSON.stringify(card)).not.toMatch(/\/host|private|playerPath|sourcePath/)
    const started = await dispatchCommand(
      router,
      'researchVideoPresentationStart',
      [scope],
      remoteCaller
    ).result
    expect(started).not.toHaveProperty('animationFailure')
    expect(started).toMatchObject({ error: 'Research film generation failed.' })
    expect(start).toHaveBeenCalledExactlyOnceWith(scope, 'web', false)
    await expect(
      dispatchCommand(
        router,
        'researchVideoPresentationStart',
        [{ ...scope, installNarration: true }],
        remoteCaller
      ).result
    ).rejects.toThrow()
    expect(start).toHaveBeenCalledTimes(1)
    await dispatchCommand(router, 'researchVideoPresentationCancel', [scope], remoteCaller).result
    expect(cancel).toHaveBeenCalledWith(scope)
    await expect(
      dispatchCommand(router, 'filmPreview', [{ ...scope, filmId: 'different' }], remoteCaller)
        .result
    ).rejects.toThrow()
    expect(deps.managedPreview.acquire).not.toHaveBeenCalled()
    await dispatchCommand(router, 'filmPreview', [{ ...scope, filmId: film.id }], remoteCaller)
      .result
    expect(status).toHaveBeenLastCalledWith(scope)
    expect(deps.managedPreview.acquire).toHaveBeenCalledWith(
      expect.objectContaining({ leaseId: remoteCaller.leaseId }),
      {
        source: 'local',
        path: film.playerPath,
        projectId: scope.projectId,
        sessionId: scope.sessionId,
        maxBytes: 200 * 1024 * 1024
      },
      { publishedFilm: true }
    )
  })

  it('routes organization case commands to teamCases for local callers and rejects remote or malformed requests', async () => {
    const deps = createDependencies()
    const router = createApplicationCommandRouter()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.teamCasesList,
        invocation([{ q: '7Q2M9X4B', page: 1, pageSize: 20 }], electronCaller)
      )
    ).resolves.toEqual({ ok: true, page: { items: [], total: 0, page: 1, page_size: 20 } })
    expect(deps.dependencies.teamCases.listCases).toHaveBeenCalledWith({
      q: '7Q2M9X4B',
      page: 1,
      pageSize: 20
    })

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.teamCasesList,
        invocation([{ q: '7Q2M9X4B' }], remoteCaller)
      )
    ).rejects.toThrow()

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.teamCasesList,
        invocation([{ q: '7Q2M9X4B' }], createTaskCallerContext())
      )
    ).rejects.toThrow()

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.teamCaseImport,
        invocation(['case_1'], createTaskCallerContext())
      )
    ).rejects.toThrow()

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.teamCasesList,
        invocation([{ q: '7Q2M9X4B' }], createWebCallerContext('local-web'))
      )
    ).resolves.toEqual({ ok: true, page: { items: [], total: 0, page: 1, page_size: 20 } })

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.teamCaseDetail,
        invocation(['../evil'], electronCaller)
      )
    ).rejects.toThrow()

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.teamCaseDetail,
        invocation(['case_1'], electronCaller)
      )
    ).resolves.toEqual({ ok: false, errorCode: 'not-found' })
    expect(deps.dependencies.teamCases.getCase).toHaveBeenCalledWith('case_1')

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.teamCaseImport,
        invocation(['case_1'], electronCaller)
      )
    ).resolves.toEqual({ status: 'handed-off', caseId: 'case_1' })
    expect(deps.dependencies.teamCases.importCase).toHaveBeenCalledWith('case_1')

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.teamCaseCancelImport,
        invocation(['case_1'], electronCaller)
      )
    ).resolves.toEqual({ cancelled: false })
    expect(deps.dependencies.teamCases.cancelImport).toHaveBeenCalledWith('case_1')
  })

  it('loads bounded history pages and transports stale cursors without falling back to full reads', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)
    const request = { projectId: 'project-1', sessionId: 'session-1', limit: 80 }
    const page = {
      ...request,
      revision: 1,
      session: deps.session,
      hasMore: false,
      totalItems: 0
    }
    deps.sessions.loadHistoryPage.mockResolvedValueOnce(page)
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionLoadHistoryPage,
        invocation([request])
      )
    ).resolves.toBe(page)
    expect(deps.sessions.loadHistoryPage).toHaveBeenCalledExactlyOnceWith(request)
    expect(deps.withDataRootWrite).toHaveBeenCalledOnce()
    deps.sessions.loadHistoryPage.mockRejectedValueOnce(new SessionHistoryCursorStaleError())
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionLoadHistoryPage,
        invocation([{ ...request, beforeCursor: 'stale' }])
      )
    ).rejects.toMatchObject({ code: 'SESSION_HISTORY_CURSOR_STALE' })
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionLoadHistoryPage,
        invocation([{ ...request, limit: 201 }])
      )
    ).rejects.toThrow()
    expect(deps.sessions.loadHistoryPage).toHaveBeenCalledTimes(2)
    expect(deps.sessions.loadOne).not.toHaveBeenCalled()
  })

  it('routes manual catalog reloads to a fresh fetch and rejects remote callers', async () => {
    const deps = createDependencies()
    const refresh = vi.fn(async () => [])
    const router = createApplicationCommandRouter()
    registerDataContentApplicationCommands(router.registrar, {
      ...deps.dependencies,
      useCaseCatalog: {
        refresh
      } as unknown as DataContentApplicationCommandDependencies['useCaseCatalog']
    })
    await expect(dispatchCommand(router, 'useCaseCatalog', ['reload']).result).resolves.toEqual([])
    expect(refresh).toHaveBeenCalledExactlyOnceWith(true)
    await expect(
      dispatchCommand(router, 'useCaseCatalog', ['reload'], remoteCaller).result
    ).rejects.toThrow()
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('restricts attachment probes to local callers and validated slugs', async () => {
    const deps = createDependencies()
    const hasAttachments = vi.fn(async () => true)
    const router = createApplicationCommandRouter()
    registerDataContentApplicationCommands(router.registrar, {
      ...deps.dependencies,
      useCaseCatalog: {
        hasAttachments
      } as unknown as DataContentApplicationCommandDependencies['useCaseCatalog']
    })
    await expect(
      dispatchCommand(router, 'useCaseHasAttachments', ['research']).result
    ).resolves.toBe(true)
    await expect(
      dispatchCommand(router, 'useCaseHasAttachments', ['../private']).result
    ).rejects.toThrow()
    await expect(
      dispatchCommand(router, 'useCaseHasAttachments', ['research'], remoteCaller).result
    ).rejects.toThrow()
    expect(hasAttachments).toHaveBeenCalledExactlyOnceWith('research')
  })

  it('routes introduction reads by validated slug and rejects remote callers', async () => {
    const deps = createDependencies()
    const introduction = vi.fn(async () => '# Research')
    const router = createApplicationCommandRouter()
    registerDataContentApplicationCommands(router.registrar, {
      ...deps.dependencies,
      useCaseCatalog: {
        introduction
      } as unknown as DataContentApplicationCommandDependencies['useCaseCatalog']
    })
    await expect(dispatchCommand(router, 'useCaseIntroduction', ['research']).result).resolves.toBe(
      '# Research'
    )
    expect(introduction).toHaveBeenCalledExactlyOnceWith('research')
    await expect(
      dispatchCommand(router, 'useCaseIntroduction', ['../private']).result
    ).rejects.toThrow()
    await expect(
      dispatchCommand(router, 'useCaseIntroduction', ['research'], remoteCaller).result
    ).rejects.toThrow()
    expect(introduction).toHaveBeenCalledOnce()
  })
  it('routes explicit terminal retries to their exact Main execution and rejects malformed identity', async () => {
    const deps = createDependencies()
    const router = createApplicationCommandRouter()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)
    const request = {
      projectId: 'project',
      sessionId: 'session',
      promptMessageId: 'prompt',
      executionId: 'execution'
    }
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionListRuntimeTerminalFailures,
        invocation([])
      )
    ).resolves.toEqual([])
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionRetryRuntimeTerminalCommit,
        invocation([request])
      )
    ).resolves.toBeUndefined()
    expect(deps.sessions.retryRuntimeTerminalCommit).toHaveBeenCalledExactlyOnceWith(request)
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionRetryRuntimeTerminalCommit,
        invocation([{ ...request, executionId: '' }])
      )
    ).rejects.toThrow()
    expect(deps.sessions.retryRuntimeTerminalCommit).toHaveBeenCalledOnce()
  })
  it('owns exactly the current data and content invoke channels', () => {
    expect(registeredCommands()).toEqual(
      [
        'artifacts:finalize-run',
        'artifacts:generate-code-reconstruction',
        'artifacts:get-code-reconstruction',
        'artifacts:get-lineage',
        'artifacts:get-version-execution',
        'artifacts:get-version-literature',
        'artifacts:get-version-messages',
        'artifacts:get-version-provenance',
        'artifacts:get-version-review',
        'artifacts:open-file',
        'artifacts:open-in-browser',
        'artifacts:read-preview',
        'artifacts:reconcile-pending',
        'artifacts:resolve-version-descriptors',
        'lifecycle:client-id',
        'lifecycle:claim-runtime-writer',
        'preview:delete',
        'preview:load',
        'preview:save',
        'preview-resources:acquire',
        'preview-resources:read-range',
        'preview-resources:release',
        'preview-resources:export-research-video',
        'preview-resources:cancel-research-video-export',
        'image-tasks:start',
        'image-tasks:get',
        'image-tasks:list',
        'image-tasks:cancel',
        'research-video:active-sessions',
        'research-video:acquire-preview',
        'research-video:start',
        'research-video:status',
        'research-video:remove',
        'research-video:cancel',
        'preview-resources:research-video-progress',
        'packageAttachments:expand-dropped-paths',
        'packageAttachments:cancel-dropped-paths',
        'packageAttachments:list',
        'packageAttachments:prepare-preview',
        'packageAttachments:read',
        'packageAttachments:resource-status',
        'packageAttachments:delete',
        'packageAttachments:stage-for-chat',
        'project-files:get-overview',
        'project-files:list-artifact-groups',
        'project-files:list-files',
        'project-files:read-export-files',
        'project-files:repair-index',
        'project-files:resolve-file',
        'project-files:search-artifacts',
        'projects:optimize-prompt',
        'projects:cancel-prompt-optimization',
        'projects:record-optimization-event',
        'projects:create',
        'projects:update-archive',
        'projects:delete',
        'projects:get',
        'projects:list',
        'projects:list-deletion-cleanup',
        'projects:retry-deletion-cleanup',
        'projects:update',
        'projects:update-session-defaults',
        'sessions:open-recovery-folder',
        'sessions:delete-session',
        'sessions:delete-recovery-file',
        'sessions:edit-details',
        'sessions:rename',
        'sessions:set-pinned',
        'sessions:export-conversation',
        'sessions:inspect-diagnostics',
        'sessions:export-diagnostics',
        'sessions:cancel-diagnostics',
        'sessions:fork',
        'sessions:export-package',
        'sessions:import-package',
        'sessions:package-operation',
        'caseAttachments:open',
        'caseAttachments:read',
        'caseAttachments:close',
        'caseAttachments:progress',
        'sessions:org-cases-list',
        'sessions:org-case-detail',
        'sessions:org-case-import',
        'sessions:org-case-cancel-import',
        'sessions:use-case-catalog',
        'sessions:use-case-has-attachments',
        'sessions:use-case-introduction',
        'sessions:filter-pdf-context-candidates',
        'sessions:link-pdf-context',
        'sessions:list',
        'sessions:load-all',
        'sessions:load-one',
        'sessions:load-history-page',
        'sessions:list-runtime-terminal-failures',
        'sessions:retry-runtime-terminal-commit',
        'sessions:search-messages',
        'sessions:load-usage',
        'sessions:save-manifest',
        'sessions:update-archive',
        'sessions:unlink-pdf-context',
        'sessions:save-session',
        'sessions:bind-task-session',
        'sessions:admit-task-turn',
        'sessions:stage-task-completion',
        'sessions:settle-task-completion',
        'sessions:fail-task-run',
        'sessions:set-delegation-policy',
        'sessions:update-configuration',
        'uploads:abort-transfer',
        'uploads:append-transfer',
        'uploads:begin-transfer',
        'uploads:claim-local-file',
        'uploads:delete',
        'uploads:finalize-session',
        'uploads:finish-transfer',
        'uploads:read-preview',
        'uploads:recover-draft',
        'uploads:stage-local-file',
        'uploads:stage-local-path',
        'uploads:transfer-status',
        'managed-file-versions:inspect',
        'managed-file-versions:resolve-metadata',
        'managed-file-versions:save-text-edit',
        'managed-file-versions:save-binary-edit',
        'managed-file-versions:diff-text',
        'managed-file-versions:cancel-diff',
        'artifacts:session-reproducibility',
        'artifacts:get-reproducibility-output-storage',
        'artifacts:clear-reproducibility-outputs',
        'artifacts:read-reproducibility-output',
        'artifacts:describe-environment-lock',
        'artifacts:create-environment-from-lock',
        'artifacts:export-environment-lock',
        'artifacts:export-reproducibility-receipt',
        'artifacts:import-environment-lock',
        'artifacts:get-reproducibility-check',
        'artifacts:get-reproducibility-check-log',
        'artifacts:list-reproducibility-receipts',
        'artifacts:start-reproducibility-check',
        'artifacts:cancel-reproducibility-check',
        'file:artifact-save-progress',
        'file:cancel-artifact-save',
        'file:save-blob',
        'file:save-managed',
        'file:save-session-artifacts',
        'file:save-project-artifacts',
        'office-preview:open',
        'office-preview:attach-frame',
        'office-preview:close',
        'office-preview:report-state',
        'pptx-edit:open',
        'pptx-edit:apply',
        'pptx-edit:save',
        'pptx-edit:close',
        'pptx-draft:get',
        'pptx-draft:accept',
        'pptx-draft:reject'
      ].map((name) => expect.objectContaining({ name }))
    )
  })

  it('registers the exact inventory and resolves lifecycle identity from caller authority', async () => {
    const router = createApplicationCommandRouter()
    const installation = registerDataContentApplicationCommands(
      router.registrar,
      createDependencies().dependencies
    )

    expect(router.dispatcher.commandNames()).toEqual(
      registeredCommands()
        .map((command) => command.name)
        .sort()
    )
    await expect(
      router.dispatcher.invoke(dataContentApplicationCommands.lifecycleClientId, invocation([]))
    ).resolves.toBe('web:renderer-1')

    installation.uninstall()
    expect(router.dispatcher.commandNames()).toEqual([])
  })

  it('maps every pass-through command to its exact existing owner method', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)
    const request = (key: string): Readonly<{ key: string }> => Object.freeze({ key })
    const cases = [
      {
        key: 'sessionOpenRecoveryFolder',
        args: [request('openRecoveryFolder')],
        owner: deps.electron.openRecoveryFolder,
        passInvocation: true
      },
      {
        key: 'officePreviewOpen',
        args: [request('office')],
        owner: deps.dependencies.officePreviewCommands.open,
        passInvocation: true
      },
      {
        key: 'officePreviewAttachFrame',
        args: ['session-1'],
        owner: deps.dependencies.officePreviewCommands.attachFrame,
        passInvocation: true
      },
      {
        key: 'officePreviewClose',
        args: ['session-1'],
        owner: deps.dependencies.officePreviewCommands.close,
        passInvocation: true
      },
      {
        key: 'officePreviewReportState',
        args: ['session-1', { sessionId: 'session-1', phase: 'ready' }],
        owner: deps.dependencies.officePreviewCommands.reportState,
        passInvocation: true
      },
      {
        key: 'pptxEditOpen',
        args: [{ source: 'upload', projectId: 'p', fileId: 'f', versionId: 'v' }],
        owner: deps.dependencies.pptxEditCommands.open,
        passInvocation: true
      },
      {
        key: 'pptxEditApply',
        args: [{ sessionId: 's', operations: [] }],
        owner: deps.dependencies.pptxEditCommands.apply,
        passInvocation: true
      },
      {
        key: 'pptxEditSave',
        args: [{ sessionId: 's', operations: [], expectedHeadVersionId: 'v', operationId: 'o' }],
        owner: deps.dependencies.pptxEditCommands.save,
        passInvocation: true
      },
      {
        key: 'pptxEditClose',
        args: ['s'],
        owner: deps.dependencies.pptxEditCommands.close,
        passInvocation: true
      },
      {
        key: 'pptxDraftGet',
        args: [{ source: 'upload', projectId: 'p', fileId: 'f' }],
        owner: deps.dependencies.pptxDraftCommands.get,
        passInvocation: true
      },
      {
        key: 'pptxDraftAccept',
        args: [{ identity: { source: 'upload', projectId: 'p', fileId: 'f' }, draftId: 'd' }],
        owner: deps.dependencies.pptxDraftCommands.accept,
        passInvocation: true
      },
      {
        key: 'pptxDraftReject',
        args: [{ identity: { source: 'upload', projectId: 'p', fileId: 'f' }, draftId: 'd' }],
        owner: deps.dependencies.pptxDraftCommands.reject,
        passInvocation: true
      },
      {
        key: 'artifactSaveProgress',
        args: [{ operationId: 'download' }],
        owner: deps.dependencies.fileSaveCommands['file:artifact-save-progress'],
        passInvocation: true
      },
      {
        key: 'cancelArtifactSave',
        args: [{ operationId: 'download' }],
        owner: deps.dependencies.fileSaveCommands['file:cancel-artifact-save'],
        passInvocation: true
      },
      {
        key: 'fileSaveBlob',
        args: [request('file:save-blob')],
        owner: deps.dependencies.fileSaveCommands['file:save-blob'],
        passInvocation: true
      },
      {
        key: 'fileSaveManaged',
        args: [request('file:save-managed')],
        owner: deps.dependencies.fileSaveCommands['file:save-managed'],
        passInvocation: true
      },
      {
        key: 'fileSaveSessionArtifacts',
        args: [request('file:save-session-artifacts')],
        owner: deps.dependencies.fileSaveCommands['file:save-session-artifacts'],
        passInvocation: true
      },
      {
        key: 'fileSaveProjectArtifacts',
        args: [request('file:save-project-artifacts')],
        owner: deps.dependencies.fileSaveCommands['file:save-project-artifacts'],
        passInvocation: true
      },

      {
        key: 'reproducibilitySessionCommand',
        args: [request('sessionCommand')],
        owner: deps.reproducibility.sessionCommand,
        passInvocation: true
      },
      {
        key: 'reproducibilityOutputStorage',
        args: [request('outputStorage')],
        owner: deps.reproducibility.outputStorage,
        passInvocation: true
      },
      {
        key: 'reproducibilityClearOutputs',
        args: [request('clearOutputs')],
        owner: deps.reproducibility.clearOutputs,
        passInvocation: true
      },
      {
        key: 'reproducibilityPreviewOutput',
        args: [request('previewOutput')],
        owner: deps.reproducibility.previewOutput,
        passInvocation: true
      },
      {
        key: 'reproducibilityDescribeEnvironmentLock',
        args: [request('describeEnvironmentLock')],
        owner: deps.reproducibility.describeEnvironmentLock,
        passInvocation: true
      },
      {
        key: 'reproducibilityCreateEnvironmentFromLock',
        args: [request('createEnvironmentFromLock')],
        owner: deps.reproducibility.createEnvironmentFromLock,
        passInvocation: true
      },
      {
        key: 'reproducibilityExportEnvironmentLock',
        args: [request('exportEnvironmentLock')],
        owner: deps.reproducibility.exportEnvironmentLock,
        passInvocation: true
      },
      {
        key: 'reproducibilityExportReceipt',
        args: [request('exportReceipt')],
        owner: deps.reproducibility.exportReceipt,
        passInvocation: true
      },
      {
        key: 'reproducibilityImportEnvironmentLock',
        args: [request('importEnvironmentLock')],
        owner: deps.reproducibility.importEnvironmentLock,
        passInvocation: true
      },
      {
        key: 'reproducibilityGetCheck',
        args: [request('getCheck')],
        owner: deps.reproducibility.getCheck,
        passInvocation: true
      },
      {
        key: 'reproducibilityGetCheckLog',
        args: [request('getCheckLog')],
        owner: deps.reproducibility.getCheckLog,
        passInvocation: true
      },
      {
        key: 'reproducibilityListReceipts',
        args: [request('listReceipts')],
        owner: deps.reproducibility.listReceipts,
        passInvocation: true
      },
      {
        key: 'reproducibilityStart',
        args: [request('start')],
        owner: deps.reproducibility.start,
        passInvocation: true
      },
      {
        key: 'reproducibilityCancel',
        args: [request('cancel')],
        owner: deps.reproducibility.cancel,
        passInvocation: true
      },
      {
        key: 'managedFileInspect',
        args: [request('inspect')],
        owner: deps.managedFileVersions.inspect
      },
      {
        key: 'managedFileResolveMetadata',
        args: [request('resolve-metadata')],
        owner: deps.managedFileVersions.resolveMetadata
      },
      {
        key: 'managedFileSaveTextEdit',
        args: [request('save')],
        owner: deps.managedFileVersions.saveTextEdit
      },
      {
        key: 'managedFileSaveBinaryEdit',
        args: [request('save')],
        owner: deps.managedFileVersions.saveBinaryEdit
      },
      {
        key: 'managedFileDiffText',
        args: [request('diff')],
        owner: deps.managedFileVersions.diffText,
        passInvocation: true
      },
      {
        key: 'managedFileCancelDiff',
        args: [request('cancel')],
        owner: deps.managedFileVersions.cancelDiff,
        passInvocation: true
      },
      {
        key: 'artifactGenerateCodeReconstruction',
        args: [request('generate-code-reconstruction')],
        owner: deps.artifacts.generateCodeReconstruction
      },
      {
        key: 'artifactGetCodeReconstruction',
        args: [request('get-code-reconstruction')],
        owner: deps.artifacts.getCodeReconstruction
      },
      {
        key: 'artifactGetLineage',
        args: [request('lineage')],
        owner: deps.artifacts.getLineage
      },
      {
        key: 'artifactGetVersionExecution',
        args: [request('version-execution')],
        owner: deps.artifacts.getVersionExecution
      },
      {
        key: 'artifactGetVersionMessages',
        args: [request('version-messages')],
        owner: deps.artifacts.getVersionMessages
      },
      {
        key: 'artifactGetVersionProvenance',
        args: [request('version-provenance')],
        owner: deps.artifacts.getVersionProvenance
      },
      {
        key: 'artifactGetVersionLiterature',
        args: [request('version-literature')],
        owner: deps.artifacts.getVersionLiterature
      },
      {
        key: 'artifactGetVersionReview',
        args: [request('version-review')],
        owner: deps.artifacts.getVersionReview
      },
      {
        key: 'artifactReadPreview',
        args: [request('artifact-preview')],
        owner: deps.artifacts.readPreview
      },
      {
        key: 'artifactReconcilePending',
        args: [request('artifact-reconcile')],
        owner: deps.artifacts.reconcilePendingArtifacts
      },
      {
        key: 'artifactResolveVersionDescriptors',
        args: [request('artifact-version-descriptors')],
        owner: deps.artifacts.resolveVersionDescriptors
      },
      {
        key: 'sessionRename',
        args: [
          { projectId: 'project-1', sessionId: 'session-1', expectedTitle: 'Session', title: 'New' }
        ],
        owner: deps.sessions.rename
      },
      {
        key: 'sessionSetPinned',
        args: [
          { projectId: 'project-1', sessionId: 'session-1', expectedPinned: false, pinned: true }
        ],
        owner: deps.sessions.setPinned
      },
      { key: 'previewDelete', args: [request('preview-delete')], owner: deps.preview.delete },
      { key: 'previewLoad', args: [request('preview-load')], owner: deps.preview.load },
      { key: 'previewSave', args: [request('preview-save')], owner: deps.preview.save },
      {
        key: 'previewResourceAcquire',
        args: [{ source: 'upload', projectId: 'project', fileId: 'file' }],
        owner: deps.managedPreview.acquire,
        passCallerLease: true
      },
      {
        key: 'previewResourceReadRange',
        args: [request('preview-resource-read')],
        owner: deps.managedPreview.readRange,
        passCallerLease: true
      },
      {
        key: 'previewResourceRelease',
        args: [request('preview-resource-release')],
        owner: deps.managedPreview.release,
        passCallerLease: true
      },
      {
        key: 'projectFilesGetOverview',
        args: [request('project-files-overview')],
        owner: deps.projectFiles.getOverview
      },
      {
        key: 'projectFilesListArtifactGroups',
        args: [request('project-files-groups')],
        owner: deps.projectFiles.listArtifactGroups
      },
      {
        key: 'projectFilesListFiles',
        args: [request('project-files-list')],
        owner: deps.projectFiles.listFiles
      },
      {
        key: 'projectFilesReadExportFiles',
        args: [request('project-files-export')],
        owner: deps.projectFiles.readExportFiles
      },
      {
        key: 'projectFilesRepairIndex',
        args: [request('project-files-repair')],
        owner: deps.projectFiles.repairIndex
      },
      {
        key: 'projectFilesResolveFile',
        args: [request('project-files-resolve')],
        owner: deps.projectFiles.resolveFile
      },
      {
        key: 'projectFilesSearchArtifacts',
        args: [request('project-files-search')],
        owner: deps.projectFiles.searchArtifacts
      },
      {
        key: 'projectOptimizePrompt',
        args: [
          {
            projectId: 'project-1',
            input: 'Research this',
            agentConfiguration: { providerId: 'test', model: 'test', reasoningEffort: 'default' }
          }
        ],
        owner: deps.projects.optimizePrompt
      },
      {
        key: 'projectCancelPromptOptimization',
        args: [{ projectId: 'project-1', requestId: '50bf17e1-f178-4253-90a0-fd5845b49d26' }],
        owner: deps.projects.cancelPromptOptimization
      },
      {
        key: 'projectRecordOptimizationEvent',
        args: [{ action: 'undo' }],
        owner: deps.projects.recordOptimizationEvent
      },
      { key: 'projectGet', args: ['project-1'], owner: deps.projects.get },
      { key: 'projectList', args: [], owner: deps.projects.list },
      {
        key: 'projectListDeletionCleanup',
        args: [],
        owner: deps.projects.listDeletionCleanup
      },
      {
        key: 'projectRetryDeletionCleanup',
        args: [],
        owner: deps.projects.retryDeletionCleanup
      },
      {
        key: 'projectUpdateArchive',
        args: [{ id: 'project-1', archived: true, expectedArchiveRevision: 0 }],
        owner: deps.projects.updateArchive
      },
      {
        key: 'sessionUpdateArchive',
        args: [
          {
            projectId: 'project-1',
            sessionId: 'session-1',
            archived: true,
            expectedRevision: 0
          }
        ],
        owner: deps.sessions.updateArchive
      },
      {
        key: 'uploadAbortTransfer',
        args: [request('upload-abort')],
        owner: deps.uploads.abortTransfer,
        passInvocation: true
      },
      {
        key: 'uploadAppendTransfer',
        args: [request('upload-append')],
        owner: deps.uploads.appendTransfer,
        passInvocation: true
      },
      {
        key: 'uploadBeginTransfer',
        args: [request('upload-begin')],
        owner: deps.uploads.beginTransfer,
        passInvocation: true
      },
      {
        key: 'uploadClaimLocalFile',
        args: [request('upload-claim')],
        owner: deps.uploads.claimLocalFile,
        passInvocation: true
      },
      {
        key: 'uploadDelete',
        args: [request('upload-delete')],
        owner: deps.uploads.deleteUpload,
        passInvocation: true
      },
      {
        key: 'uploadFinalizeSession',
        args: [{ projectId: 'project-1', sessionId: 'session-1', attachments: [] }],
        owner: deps.uploads.finalizeSession,
        passInvocation: true
      },
      {
        key: 'uploadFinishTransfer',
        args: [request('upload-finish')],
        owner: deps.uploads.finishTransfer,
        passInvocation: true
      },
      {
        key: 'uploadRecoverDraft',
        args: [{ receipt: 'receipt' }],
        owner: deps.uploads.recoverDraft,
        passInvocation: true
      },
      {
        key: 'uploadReadPreview',
        args: [request('upload-preview')],
        owner: deps.uploads.readPreview,
        passInvocation: true
      },
      {
        key: 'uploadTransferStatus',
        args: [request('upload-status')],
        owner: deps.uploads.transferStatus,
        passInvocation: true
      }
    ] as const

    for (const testCase of cases) {
      const dispatched = dispatchCommand(
        router,
        testCase.key,
        testCase.args,
        testCase.key === 'sessionOpenRecoveryFolder' ? electronCaller : callerContext
      )
      await dispatched.result
      const expectedArgs =
        'passInvocation' in testCase
          ? [dispatched.invocation]
          : 'passCallerLease' in testCase
            ? [dispatched.invocation.callerLease, ...testCase.args]
            : testCase.args
      expect(testCase.owner, testCase.key).toHaveBeenCalledWith(...expectedArgs)
    }

    expect(
      [...cases.map(({ key }) => key), ...WRAPPED_COMMAND_KEYS]
        .map((key) => dataContentApplicationCommands[key].name)
        .sort()
    ).toEqual(
      registeredCommands()
        .map(({ name }) => name)
        .sort()
    )
  })

  it.each([
    {
      label: 'malformed attachment',
      request: {
        projectId: 'project-1',
        sessionId: 'session-1',
        attachments: [
          {
            id: 'upload-1',
            sessionId: '.pending',
            name: 'report.txt',
            path: 'upload-version:version-1',
            size: 10
          }
        ]
      }
    },
    {
      label: 'more than ten attachments',
      request: {
        projectId: 'project-1',
        sessionId: 'session-1',
        attachments: Array.from({ length: 11 }, (_, index) => ({
          id: `upload-${index}`,
          sessionId: '.pending',
          name: `report-${index}.txt`,
          originalName: `report-${index}.txt`,
          path: `upload-version:version-${index}`,
          size: 10
        }))
      }
    },
    {
      label: 'duplicate attachment ids',
      request: {
        projectId: 'project-1',
        sessionId: 'session-1',
        attachments: [
          {
            id: 'upload-1',
            sessionId: '.pending',
            name: 'report-1.txt',
            originalName: 'report-1.txt',
            path: 'upload-version:version-1',
            size: 10
          },
          {
            id: 'upload-1',
            sessionId: '.pending',
            name: 'report-2.txt',
            originalName: 'report-2.txt',
            path: 'upload-version:version-2',
            size: 10
          }
        ]
      }
    },
    {
      label: 'duplicate attachment paths',
      request: {
        projectId: 'project-1',
        sessionId: 'session-1',
        attachments: [
          {
            id: 'upload-1',
            sessionId: '.pending',
            name: 'report-1.txt',
            originalName: 'report-1.txt',
            path: 'upload-version:version-1',
            size: 10
          },
          {
            id: 'upload-2',
            sessionId: '.pending',
            name: 'report-2.txt',
            originalName: 'report-2.txt',
            path: 'upload-version:version-1',
            size: 10
          }
        ]
      }
    }
  ])(
    'rejects an invalid finalize upload request ($label) before reaching the owner',
    async ({ request }) => {
      const router = createApplicationCommandRouter()
      const deps = createDependencies()
      registerDataContentApplicationCommands(router.registrar, deps.dependencies)

      const { result: dispatched } = dispatchCommand(
        router,
        'uploadFinalizeSession',
        [request],
        remoteCaller
      )

      await expect(dispatched).rejects.toMatchObject({ code: 'invalid-command-arguments' })
      expect(deps.uploads.finalizeSession).not.toHaveBeenCalled()
    }
  )

  it('routes existing owner seams and passes the exact caller lease to owned resources', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)
    const managedInvocation = invocation([
      { source: 'local' as const, path: '/managed/report' }
    ] as const)
    const uploadInvocation = invocation([
      { transferId: 'transfer-1', offset: 0, chunk: new Uint8Array([1]) }
    ] as const)

    await router.dispatcher.invoke(
      dataContentApplicationCommands.previewResourceAcquire,
      managedInvocation
    )
    await router.dispatcher.invoke(
      dataContentApplicationCommands.uploadAppendTransfer,
      uploadInvocation
    )
    await router.dispatcher.invoke(
      dataContentApplicationCommands.projectFilesRepairIndex,
      invocation([{ projectId: 'project-1' }] as const)
    )
    await router.dispatcher.invoke(
      dataContentApplicationCommands.previewLoad,
      invocation([{ projectId: 'project-1' }] as const)
    )

    expect(deps.managedPreview.acquire).toHaveBeenCalledWith(
      managedInvocation.callerLease,
      managedInvocation.args[0]
    )
    expect(deps.uploads.appendTransfer).toHaveBeenCalledWith(uploadInvocation)
    expect(deps.projectFiles.repairIndex).toHaveBeenCalledWith({ projectId: 'project-1' })
    expect(deps.preview.load).toHaveBeenCalledWith({ projectId: 'project-1' })
  })

  it('keeps artifact finalization recovery and local-file authority unchanged', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)
    const finalizeRequest = { claimId: 'claim-1', messageId: 'message-1' }

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.artifactFinalizeRun,
        invocation([finalizeRequest] as const)
      )
    ).resolves.toEqual({ ok: true, artifacts: [] })

    deps.artifacts.finalizeRunArtifacts.mockRejectedValueOnce(
      new ArtifactOwnershipPersistenceRaceError('ownership is pending')
    )
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.artifactFinalizeRun,
        invocation([finalizeRequest] as const)
      )
    ).resolves.toEqual({
      ok: false,
      code: 'ownership-persistence-race',
      message: 'ownership is pending'
    })

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.artifactOpenFile,
        invocation([{ path: 'artifact://report' }] as const, remoteCaller)
      )
    ).rejects.toThrow('Channel only available from the local app: artifacts:open-file')
    expect(deps.artifacts.openFile).not.toHaveBeenCalled()

    await router.dispatcher.invoke(
      dataContentApplicationCommands.artifactOpenFile,
      invocation([{ path: 'artifact://report' }] as const)
    )
    expect(deps.artifacts.openFile).toHaveBeenCalledWith({ path: 'artifact://report' })
  })

  it('classifies permanent artifact finalization proof failures for public transports', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)
    deps.artifacts.finalizeRunArtifacts.mockRejectedValueOnce(
      new ArtifactFinalizationProofError(
        'version-message-conflict',
        'Artifact Version private-version-id is already finalized to a different message.'
      )
    )

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.artifactFinalizeRun,
        invocation([{ claimId: 'claim-1', messageId: 'message-1' }] as const)
      )
    ).rejects.toMatchObject({
      name: 'ApplicationCommandError',
      code: 'command-failed',
      message:
        'Artifact finalization was rejected because its ownership no longer matches the saved Session.'
    })
  })

  it('fences runtime saves by caller while retaining explicit observer edits', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)
    const lease = await router.dispatcher.invoke(
      dataContentApplicationCommands.runtimeWriterClaim,
      invocation([] as const, electronCaller)
    )
    expect(lease.token).toBeTruthy()
    const observer = await router.dispatcher.invoke(
      dataContentApplicationCommands.runtimeWriterClaim,
      invocation([] as const, remoteCaller)
    )
    expect(observer.token).toBeUndefined()
    await router.dispatcher.invoke(
      dataContentApplicationCommands.sessionSave,
      invocation([deps.session, { runtimeWriterToken: lease.token }] as const, electronCaller)
    )
    expect(deps.sessions.saveSession).toHaveBeenCalledTimes(1)
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionSave,
        invocation([deps.session, { runtimeWriterToken: lease.token }] as const, remoteCaller)
      )
    ).rejects.toMatchObject({ code: 'SESSION_RUNTIME_WRITER_LOST' })
    expect(deps.sessions.saveSession).toHaveBeenCalledTimes(1)
    await router.dispatcher.invoke(
      dataContentApplicationCommands.sessionSave,
      invocation([{ ...deps.session, title: 'Explicit mobile edit' }] as const, remoteCaller)
    )
    expect(deps.sessions.saveSession).toHaveBeenCalledTimes(2)
  })

  it('returns bounded committed execution facts without exposing an operational cause', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)
    deps.artifacts.finalizeRunArtifacts.mockRejectedValueOnce(
      new ArtifactFinalizationExecutionError(
        {
          stage: 'activation',
          projectId: 'project-1',
          sessionId: 'session-1',
          runId: 'run-1',
          messageId: 'message-1',
          artifactVersionIds: ['version-1'],
          durableFinalizationCompleted: true,
          compatibilityPublicationCompleted: true,
          activationCompleted: false
        },
        Artifacts.ARTIFACT_FINALIZATION_OPERATIONAL_FAILURE,
        new Error('SECRET_TOKEN=synthetic-secret /Users/private/artifact.txt')
      )
    )

    const result = await router.dispatcher.invoke(
      dataContentApplicationCommands.artifactFinalizeRun,
      invocation([{ claimId: 'claim-1', messageId: 'message-1' }] as const)
    )

    expect(result).toMatchObject({
      ok: false,
      code: Artifacts.ARTIFACT_FINALIZATION_OPERATIONAL_FAILURE,
      execution: {
        stage: 'activation',
        projectId: 'project-1',
        sessionId: 'session-1',
        runId: 'run-1',
        messageId: 'message-1',
        artifactVersionIds: ['version-1'],
        durableFinalizationCompleted: true,
        compatibilityPublicationCompleted: true,
        activationCompleted: false
      }
    })
    expect(JSON.stringify(result)).not.toContain('synthetic-secret')
    expect(JSON.stringify(result)).not.toContain('/Users/private')
  })

  it('publishes project and session mutations after durable owner completion without failing commits', async () => {
    const order: string[] = []
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    deps.projects.create.mockImplementationOnce(async () => {
      order.push('project:commit')
      return deps.project
    })
    deps.sessions.saveSession.mockImplementationOnce(async () => {
      order.push('session:commit')
      return { created: true, session: deps.session }
    })
    deps.events.publish.mockImplementation((channel: string) => {
      order.push(`publish:${channel}`)
      throw new Error('renderer disconnected')
    })
    deps.withDataRootWrite.mockImplementation(async <Result>(operation: () => Promise<Result>) => {
      order.push('write:start')
      const result = await operation()
      order.push('write:end')
      return result
    })
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.projectCreate,
        invocation([{ name: 'Project' }] as const)
      )
    ).resolves.toBe(deps.project)
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionSave,
        invocation([deps.session] as const)
      )
    ).resolves.toBe(deps.session)

    expect(order).toEqual([
      'write:start',
      'project:commit',
      'publish:project:created',
      'write:end',
      'write:start',
      'session:commit',
      'publish:session:created',
      'write:end'
    ])
    expect(deps.events.publish).toHaveBeenLastCalledWith('session:created', {
      session: deps.session,
      originClientId: 'web:renderer-1'
    })
  })

  it('rejects Project repository access while a data-root migration is pending', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    deps.withDataRootWrite.mockImplementation(withDataRootWrite)
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)
    const operations = [
      {
        command: 'projectCreate' as const,
        args: [{ name: 'Project' }]
      },
      {
        command: 'projectGet' as const,
        args: ['project-1']
      },
      {
        command: 'projectList' as const,
        args: []
      },
      {
        command: 'projectUpdateArchive' as const,
        args: [{ id: 'project-1', archived: true, expectedArchiveRevision: 0 }]
      },
      {
        command: 'projectUpdate' as const,
        args: [{ id: 'project-1', name: 'Updated project', expectedUpdatedAt: 1 }]
      }
    ]

    beginMigration()
    try {
      for (const operation of operations) {
        await expect(
          dispatchCommand(router, operation.command, operation.args).result
        ).rejects.toThrow('Open-Science is moving your data.')
      }
    } finally {
      clearMigrationPending()
    }

    expect(deps.projects.create).not.toHaveBeenCalled()
    expect(deps.projects.get).not.toHaveBeenCalled()
    expect(deps.projects.list).not.toHaveBeenCalled()
    expect(deps.projects.updateArchive).not.toHaveBeenCalled()
    expect(deps.projects.update).not.toHaveBeenCalled()
  })

  it('keeps migration drain pending until an already-started Project operation finishes', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    let finishProject: (() => void) | undefined
    deps.projects.create.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishProject = () => resolve(deps.project)
        })
    )
    deps.withDataRootWrite.mockImplementation(withDataRootWrite)
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)

    const projectResult = dispatchCommand(router, 'projectCreate', [{ name: 'Project' }]).result
    await vi.waitFor(() => expect(finishProject).toBeTypeOf('function'))

    beginMigration()
    let drained = false
    const drain = waitForDataRootWriters().then(() => {
      drained = true
    })
    await Promise.resolve()

    try {
      expect(drained).toBe(false)
      finishProject?.()
      await expect(projectResult).resolves.toBe(deps.project)
      await drain
      expect(drained).toBe(true)
    } finally {
      finishProject?.()
      clearMigrationPending()
      await projectResult.catch(() => undefined)
    }
  })

  it('preserves the Session revision conflict code across the application command boundary', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    deps.sessions.saveSession.mockRejectedValueOnce(new SessionRevisionConflictError(1, 2))
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionSave,
        invocation([deps.session] as const)
      )
    ).rejects.toMatchObject({
      code: 'session-revision-conflict',
      message: expect.stringContaining('expected 1, actual 2')
    })
    expect(deps.events.publish).not.toHaveBeenCalled()
  })

  it('preserves the Session size-limit code for every authority mutation', async () => {
    type Dependencies = ReturnType<typeof createDependencies>
    type MutationOwner =
      | 'editDetails'
      | 'linkPdfContext'
      | 'unlinkPdfContext'
      | 'updateArchive'
      | 'saveSession'
      | 'bindTaskSession'
      | 'admitTaskTurn'
      | 'stageTaskCompletion'
      | 'settleTaskCompletion'
      | 'failTaskRun'
      | 'setDelegationPolicy'
      | 'updateSessionConfiguration'
    type MutationCase = Readonly<{
      label: string
      command: DataContentCommandKey
      owner: MutationOwner
      args: (dependencies: Dependencies) => readonly unknown[]
      caller?: CallerContext
    }>
    const taskCaller = createTaskCallerContext()
    const cases: readonly MutationCase[] = [
      {
        label: 'details',
        command: 'sessionEditDetails',
        owner: 'editDetails',
        args: () => [
          {
            projectId: 'project-1',
            sessionId: 'session-1',
            expectedTitle: 'Session',
            expectedDescription: '',
            title: 'Edited',
            description: ''
          }
        ]
      },
      {
        label: 'PDF link',
        command: 'sessionLinkPdfContext',
        owner: 'linkPdfContext',
        args: () => [
          {
            projectId: 'project-1',
            sessionId: 'session-1',
            expectedRevision: 1,
            sources: [
              {
                sourceKind: 'artifact-version',
                sourceFileId: 'artifact-1',
                sourceVersionId: 'version-1'
              }
            ]
          }
        ]
      },
      {
        label: 'PDF unlink',
        command: 'sessionUnlinkPdfContext',
        owner: 'unlinkPdfContext',
        args: () => [
          {
            projectId: 'project-1',
            sessionId: 'session-1',
            expectedRevision: 1,
            bindingId: 'binding-1'
          }
        ]
      },
      {
        label: 'archive',
        command: 'sessionUpdateArchive',
        owner: 'updateArchive',
        args: () => [
          {
            projectId: 'project-1',
            sessionId: 'session-1',
            archived: true,
            expectedRevision: 0
          }
        ]
      },
      {
        label: 'save',
        command: 'sessionSave',
        owner: 'saveSession',
        args: (dependencies) => [dependencies.session]
      },
      {
        label: 'task completion staging',
        command: 'sessionStageTaskCompletion',
        owner: 'stageTaskCompletion',
        args: () => [
          {
            projectId: 'project-1',
            sessionId: 'session-1',
            promptMessageId: 'message-1',
            activities: [],
            updatedAt: 2
          }
        ],
        caller: taskCaller
      },
      {
        label: 'task completion settlement',
        command: 'sessionSettleTaskCompletion',
        owner: 'settleTaskCompletion',
        args: () => [
          {
            projectId: 'project-1',
            sessionId: 'session-1',
            promptMessageId: 'message-1',
            taskRunCommitId: 'commit-1',
            artifacts: [],
            updatedAt: 2
          }
        ],
        caller: taskCaller
      },
      {
        label: 'task provider binding',
        command: 'sessionBindTask',
        owner: 'bindTaskSession',
        args: (deps) => [{ session: deps.session, contextReset: false }],
        caller: taskCaller
      },
      {
        label: 'task turn admission',
        command: 'sessionAdmitTaskTurn',
        owner: 'admitTaskTurn',
        args: (deps) => [{ session: deps.session, contextReset: false }],
        caller: taskCaller
      },
      {
        label: 'task run failure',
        command: 'sessionFailTaskRun',
        owner: 'failTaskRun',
        args: () => [
          {
            projectId: 'project-1',
            sessionId: 'session-1',
            promptMessageId: 'message-1',
            taskRunCommitId: 'commit-1',
            artifacts: [],
            updatedAt: 2,
            error: 'failed'
          }
        ],
        caller: taskCaller
      },
      {
        label: 'delegation policy',
        command: 'sessionSetDelegationPolicy',
        owner: 'setDelegationPolicy',
        args: () => ['project-1', 'session-1', 'deny']
      },
      {
        label: 'Task configuration',
        command: 'sessionUpdateConfiguration',
        owner: 'updateSessionConfiguration',
        args: (dependencies) => [dependencies.session, 1],
        caller: taskCaller
      }
    ]

    for (const mutation of cases) {
      const router = createApplicationCommandRouter()
      const dependencies = createDependencies()
      dependencies.sessions[mutation.owner].mockRejectedValueOnce(new SessionSizeLimitError())
      registerDataContentApplicationCommands(router.registrar, dependencies.dependencies)

      await expect(
        dispatchCommand(router, mutation.command, mutation.args(dependencies), mutation.caller)
          .result,
        mutation.label
      ).rejects.toMatchObject({
        name: 'ApplicationCommandError',
        code: 'session-size-limit',
        message: expect.stringContaining('persistence limit')
      })
      expect(dependencies.events.publish, mutation.label).not.toHaveBeenCalled()
    }
  })

  it.each([
    {
      command: 'sessionRename' as const,
      owner: 'rename' as const,
      request: {
        projectId: 'project-1',
        sessionId: 'session-1',
        expectedTitle: 'Before',
        title: 'After'
      }
    },
    {
      command: 'sessionSetPinned' as const,
      owner: 'setPinned' as const,
      request: {
        projectId: 'project-1',
        sessionId: 'session-1',
        expectedPinned: false,
        pinned: true
      }
    }
  ])(
    'keeps a narrow $command request and preserves its field conflict',
    async ({ command, owner, request }) => {
      const router = createApplicationCommandRouter()
      const deps = createDependencies()
      registerDataContentApplicationCommands(router.registrar, deps.dependencies)
      await expect(dispatchCommand(router, command, [request]).result).resolves.toEqual(
        sessionMetadataReceipt(deps.session)
      )
      expect(deps.sessions.loadOne).not.toHaveBeenCalled()
      expect(deps.sessions.saveSession).not.toHaveBeenCalled()
      deps.sessions[owner].mockRejectedValueOnce(new SessionDetailsConflictError())
      await expect(dispatchCommand(router, command, [request]).result).rejects.toMatchObject({
        name: 'ApplicationCommandError',
        code: 'session-details-conflict'
      })
    }
  )

  it('preserves the Session details conflict code across the application command boundary', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    deps.sessions.editDetails.mockRejectedValueOnce(new SessionDetailsConflictError())
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionEditDetails,
        invocation([
          {
            projectId: 'project-1',
            sessionId: 'session-1',
            expectedTitle: 'Session',
            expectedDescription: '',
            title: 'Edited',
            description: ''
          }
        ] as const)
      )
    ).rejects.toMatchObject({
      code: 'session-details-conflict'
    })
    expect(deps.events.publish).not.toHaveBeenCalled()
  })

  it('allows current Electron/Web humans and Task automation to update main-owned delegation policy', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)
    const args = ['project-1', 'session-1', 'deny'] as const

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionSetDelegationPolicy,
        invocation(args, createTaskCallerContext())
      )
    ).resolves.toBe(deps.session)
    expect(deps.sessions.setDelegationPolicy).toHaveBeenCalledWith(...args)
    expect(deps.events.publish).toHaveBeenCalledWith('session:updated', {
      session: deps.session,
      originClientId: MAIN_DELEGATION_POLICY_LIFECYCLE_CLIENT_ID
    })

    for (const currentHuman of [electronCaller, callerContext, remoteCaller]) {
      await expect(
        router.dispatcher.invoke(
          dataContentApplicationCommands.sessionSetDelegationPolicy,
          invocation(args, currentHuman)
        )
      ).resolves.toBe(deps.session)
    }
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionSetDelegationPolicy,
        invocation(args, createTaskCallerContext({ isAuthorizationCurrent: () => false }))
      )
    ).rejects.toThrow('Caller authorization is no longer current.')
    const rejectedCallers = [
      createWebCallerContext('agent', {
        principalKind: 'agent-session',
        actionOrigin: 'agent-session'
      }),
      createWebCallerContext('human-agent-origin', { actionOrigin: 'agent-session' }),
      createWebCallerContext('automation-human-origin', {
        principalKind: 'automation',
        actionOrigin: 'human'
      })
    ]
    for (const rejectedCaller of rejectedCallers) {
      await expect(
        router.dispatcher.invoke(
          dataContentApplicationCommands.sessionSetDelegationPolicy,
          invocation(args, rejectedCaller)
        )
      ).rejects.toThrow(
        'Channel only available from current human or Task automation: sessions:set-delegation-policy'
      )
    }
    expect(deps.sessions.setDelegationPolicy).toHaveBeenCalledTimes(4)
  })

  it('runtime-validates delegation policy arguments and shared authoritative Session results', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionSetDelegationPolicy,
        invocation(['project-1', 'session-1', 'sometimes'] as never)
      )
    ).rejects.toMatchObject({ code: 'invalid-command-arguments' })
    expect(deps.sessions.setDelegationPolicy).not.toHaveBeenCalled()

    deps.sessions.setDelegationPolicy.mockResolvedValueOnce({ id: 'malformed' } as never)
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionSetDelegationPolicy,
        invocation(['project-1', 'session-1', 'allow'] as const)
      )
    ).rejects.toMatchObject({ code: 'invalid-command-result' })

    deps.sessions.editDetails.mockResolvedValueOnce({ id: 'malformed' } as never)
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionEditDetails,
        invocation([
          {
            projectId: 'project-1',
            sessionId: 'session-1',
            expectedTitle: 'Session',
            expectedDescription: '',
            title: 'Updated title',
            description: 'Updated description'
          }
        ] as const)
      )
    ).rejects.toMatchObject({ code: 'invalid-command-result' })
  })

  it('allows only Task automation to atomically update authoritative Session configuration', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)
    const configured = {
      ...deps.session,
      revision: 5,
      memoryEnabled: false,
      delegationPolicy: 'deny' as const,
      enabledComputeHosts: ['ssh:alpha'],
      selectedComputeHosts: ['ssh:alpha']
    }
    deps.sessions.updateSessionConfiguration.mockResolvedValueOnce(configured)

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionUpdateConfiguration,
        invocation([configured, 4] as const, createTaskCallerContext())
      )
    ).resolves.toEqual(configured)
    expect(deps.sessions.updateSessionConfiguration).toHaveBeenCalledWith(configured, 4)
    expect(deps.events.publish).toHaveBeenCalledWith('session:updated', {
      session: configured,
      originClientId: 'web:headless-task-api'
    })

    for (const rejectedCaller of [electronCaller, callerContext, remoteCaller]) {
      await expect(
        router.dispatcher.invoke(
          dataContentApplicationCommands.sessionUpdateConfiguration,
          invocation([configured, 5] as const, rejectedCaller)
        )
      ).rejects.toThrow(
        'Channel only available from Task automation: sessions:update-configuration'
      )
    }
    expect(deps.sessions.updateSessionConfiguration).toHaveBeenCalledOnce()
  })

  it('keeps Project Session defaults behind the Task-only validated command', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)
    const request = {
      id: deps.project.id,
      expectedUpdatedAt: deps.project.updatedAt,
      sessionDefaults: { memoryEnabled: false }
    }

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.projectUpdate,
        invocation([request] as const)
      )
    ).rejects.toThrow(
      'Project Session defaults must be changed through the Task configuration API.'
    )
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.projectUpdateSessionDefaults,
        invocation([request] as const, callerContext)
      )
    ).rejects.toThrow(
      'Channel only available from Task automation: projects:update-session-defaults'
    )
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.projectUpdateSessionDefaults,
        invocation([request] as const, createTaskCallerContext())
      )
    ).resolves.toBe(deps.project)
    expect(deps.projects.update).toHaveBeenCalledOnce()
    expect(deps.projects.update).toHaveBeenCalledWith(request)
  })

  it.each([true, false])(
    'accepts a project tracing setting of %s from Project Settings',
    async (enabled) => {
      const router = createApplicationCommandRouter()
      const deps = createDependencies()
      registerDataContentApplicationCommands(router.registrar, deps.dependencies)
      const request = {
        id: deps.project.id,
        expectedUpdatedAt: deps.project.updatedAt,
        agentTracingEnabled: enabled
      }

      await expect(
        router.dispatcher.invoke(
          dataContentApplicationCommands.projectUpdate,
          invocation([request])
        )
      ).resolves.toBe(deps.project)
      expect(deps.projects.update).toHaveBeenCalledWith(request)
    }
  )

  it('preserves configuration revision conflicts across the Task command boundary', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    deps.sessions.updateSessionConfiguration.mockRejectedValueOnce(
      new SessionRevisionConflictError(4, 5)
    )
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionUpdateConfiguration,
        invocation([{ ...deps.session, revision: 4 }, 4] as const, createTaskCallerContext())
      )
    ).rejects.toMatchObject({ code: 'session-revision-conflict' })
    expect(deps.events.publish).not.toHaveBeenCalled()
  })

  it('sanitizes the complete authoritative Session result instead of passing malformed fields', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    deps.sessions.editDetails.mockResolvedValueOnce({
      ...deps.session,
      status: 'future-status',
      revision: -1,
      createdAt: 'yesterday',
      updatedAt: Number.NaN,
      runtimeContext: { version: 1, revision: 'invalid' }
    } as never)
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)

    const result = await router.dispatcher.invoke(
      dataContentApplicationCommands.sessionEditDetails,
      invocation([
        {
          projectId: 'project-1',
          sessionId: 'session-1',
          expectedTitle: 'Session',
          expectedDescription: '',
          title: 'Updated title',
          description: 'Updated description'
        }
      ] as const)
    )

    expect(result).toMatchObject({ status: 'idle', revision: 0, createdAt: 0, updatedAt: 0 })
    expect(result.runtimeContext).toBeUndefined()
  })

  it('rejects a malformed Session conversation graph returned by archive', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    deps.sessions.updateArchive.mockResolvedValueOnce({
      ...deps.session,
      conversationGraph: { schemaVersion: 1 }
    } as never)
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionUpdateArchive,
        invocation([
          {
            projectId: 'project-1',
            sessionId: 'session-1',
            archived: true,
            expectedRevision: 0
          }
        ] as const)
      )
    ).rejects.toMatchObject({ code: 'invalid-command-result' })
  })

  it('sanitizes a renderer Session once at the main-process save boundary', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)

    const malformedSession = {
      ...deps.session,
      status: 'future-status',
      revision: -1,
      createdAt: 'yesterday',
      runtimeContext: { version: 1, revision: 'invalid' }
    }
    await dispatchCommand(router, 'sessionSave', [malformedSession]).result

    expect(deps.sessions.saveSession).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'idle', revision: 0, createdAt: 0 }),
      undefined
    )
    const savedSession = (
      deps.sessions.saveSession.mock.calls as unknown as Array<readonly [Record<string, unknown>]>
    )[0]?.[0]
    expect(savedSession?.runtimeContext).toBeUndefined()
  })

  it('grants Task callers authority to advance the Task Run commit witness', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)

    await dispatchCommand(
      router,
      'sessionSave',
      [{ ...deps.session, taskRunCommitId: 'run-1' }],
      createTaskCallerContext()
    ).result

    expect(deps.sessions.saveSession).toHaveBeenCalledWith(
      expect.objectContaining({ taskRunCommitId: 'run-1' }),
      undefined,
      { taskRunCommit: true }
    )
  })

  it.each([callerContext, electronCaller])(
    'binds renderer prompt preparation to its calling document: $surface',
    async (caller) => {
      const router = createApplicationCommandRouter()
      const deps = createDependencies()
      registerDataContentApplicationCommands(router.registrar, deps.dependencies)
      const session = materializeSessionConversationGraph({
        ...deps.session,
        messages: [
          {
            id: 'prompt-1',
            role: 'user',
            content: 'Research this.',
            status: 'complete',
            eventIds: [],
            createdAt: 1,
            updatedAt: 1
          }
        ]
      })
      const request = invocation<readonly [PersistedChatSession, SaveSessionOptions]>(
        [
          session,
          {
            conversationCommands: [
              {
                kind: 'prepare-prompt' as const,
                id: 'prepare-1',
                promptMessageId: 'prompt-1',
                mode: 'rearm' as const,
                timestamp: 2
              }
            ]
          }
        ],
        caller
      )
      await router.dispatcher.invoke(dataContentApplicationCommands.sessionSave, request)
      expect(deps.sessions.saveSession).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
        taskRunCommit: false,
        callerSignal: request.callerLease.signal,
        callerDocument: request.callerLease
      })
    }
  )

  it('normalizes graph-only Session arguments and results without preserving incomplete objects', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    const graphOnlySession: Partial<PersistedChatSession> = structuredClone(
      materializeSessionConversationGraph(deps.session as PersistedChatSession)
    )
    delete graphOnlySession.messages
    deps.sessions.updateArchive.mockResolvedValueOnce(graphOnlySession as never)
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)

    await dispatchCommand(router, 'sessionSave', [graphOnlySession]).result
    const submitted = (
      deps.sessions.saveSession.mock.calls as unknown as Array<readonly [PersistedChatSession]>
    )[0]?.[0]
    expect(submitted?.messages).toEqual([])

    const result = await router.dispatcher.invoke(
      dataContentApplicationCommands.sessionUpdateArchive,
      invocation([
        {
          projectId: 'project-1',
          sessionId: 'session-1',
          archived: true,
          expectedRevision: 0
        }
      ] as const)
    )
    expect(result).not.toBe(graphOnlySession)
    expect(result.messages).toEqual([])
  })

  it('normalizes incomplete nested Session messages before persistence', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)

    await dispatchCommand(router, 'sessionSave', [
      {
        ...deps.session,
        messages: [{ id: 'message-1', role: 'user', content: 'Hello' }]
      }
    ]).result

    const submitted = (
      deps.sessions.saveSession.mock.calls as unknown as Array<readonly [PersistedChatSession]>
    )[0]?.[0]
    expect(submitted?.messages[0]).toMatchObject({
      status: 'complete',
      eventIds: [],
      createdAt: 0,
      updatedAt: 0
    })
  })

  it('preserves legacy upload paths through live save and archive command boundaries', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    const legacyPath = '/data/uploads/project-1/session-1/legacy.csv'
    const legacySession = materializeSessionConversationGraph({
      ...deps.session,
      messages: [
        {
          id: 'message-1',
          role: 'user',
          content: 'Analyze this upload',
          status: 'complete',
          eventIds: [],
          uploads: [
            {
              id: 'upload-1',
              sessionId: 'session-1',
              name: 'legacy.csv',
              originalName: 'legacy.csv',
              path: legacyPath,
              size: 12
            }
          ],
          createdAt: 1,
          updatedAt: 1
        }
      ]
    } as PersistedChatSession)
    deps.sessions.updateArchive.mockResolvedValueOnce(legacySession as never)
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)

    await dispatchCommand(router, 'sessionSave', [legacySession]).result
    const submitted = (
      deps.sessions.saveSession.mock.calls as unknown as Array<readonly [PersistedChatSession]>
    )[0]?.[0]
    expect(submitted?.messages[0]?.uploads?.[0]).toMatchObject({ path: legacyPath })

    const archived = await router.dispatcher.invoke(
      dataContentApplicationCommands.sessionUpdateArchive,
      invocation([
        {
          projectId: 'project-1',
          sessionId: 'session-1',
          archived: true,
          expectedRevision: 0
        }
      ] as const)
    )
    expect(archived.messages[0]?.uploads?.[0]).toMatchObject({ path: legacyPath })
  })

  it('dispatches every remaining Project and Session wrapper to its existing owner', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    const loadResult = { sessions: [], manifest: { version: 1 as const } }
    const listResult = { sessions: [], manifest: { version: 1 as const } }
    const usageResult = {
      sessionCreatedAt: [],
      projectCreatedAt: [],
      artifactCreatedAt: [],
      runsAt: [],
      usageEvents: [],
      totalArtifacts: 0
    }
    const loadedSession = deps.session
    deps.sessions.list.mockResolvedValueOnce(listResult)
    deps.sessions.loadAll.mockResolvedValueOnce(loadResult)
    deps.sessions.loadOne.mockResolvedValueOnce(loadedSession)
    const searchRequest = { projectIds: ['project-1'], query: 'needle', limit: 10 }
    const searchPage = { items: [], totalCount: 0, isComplete: true }
    deps.sessions.searchMessages.mockResolvedValueOnce(searchPage)
    deps.sessions.loadUsage.mockResolvedValueOnce(usageResult)
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)
    const updateRequest = { id: 'project-1', name: 'Updated project', expectedUpdatedAt: 1 }
    const deleteProjectRequest = { id: 'project-1' }
    const manifestRequest = { lastSessionId: 'session-1' }
    const deleteSessionRequest = { projectId: 'project-1', sessionId: 'session-1' }
    const editDetailsRequest = {
      projectId: 'project-1',
      sessionId: 'session-1',
      expectedTitle: 'Session',
      expectedDescription: '',
      title: 'Edited',
      description: 'Description'
    }

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.projectUpdate,
        invocation([updateRequest] as const)
      )
    ).resolves.toBe(deps.project)
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.projectDelete,
        invocation([deleteProjectRequest] as const)
      )
    ).resolves.toEqual({ status: 'cleanup-pending' })
    await expect(
      router.dispatcher.invoke(dataContentApplicationCommands.sessionLoadAll, invocation([]))
    ).resolves.toBe(loadResult)
    await expect(
      router.dispatcher.invoke(dataContentApplicationCommands.sessionList, invocation([]))
    ).resolves.toBe(listResult)
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionLoadOne,
        invocation([deleteSessionRequest] as const)
      )
    ).resolves.toBe(loadedSession)
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionSearchMessages,
        invocation([searchRequest])
      )
    ).resolves.toBe(searchPage)
    expect(deps.sessions.searchMessages).toHaveBeenCalledWith(searchRequest)
    await expect(
      router.dispatcher.invoke(dataContentApplicationCommands.sessionLoadUsage, invocation([]))
    ).resolves.toBe(usageResult)
    await router.dispatcher.invoke(
      dataContentApplicationCommands.sessionSaveManifest,
      invocation([manifestRequest] as const)
    )
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionDelete,
        invocation([deleteSessionRequest] as const)
      )
    ).resolves.toEqual({ status: 'deleted', runtimeDetached: true })
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionEditDetails,
        invocation([editDetailsRequest] as const)
      )
    ).resolves.toBe(deps.session)

    expect(deps.projects.update).toHaveBeenCalledWith(updateRequest)
    expect(deps.projects.delete).toHaveBeenCalledWith('project-1')
    expect(deps.sessions.loadAll).toHaveBeenCalledOnce()
    expect(deps.sessions.list).toHaveBeenCalledOnce()
    expect(deps.sessions.loadOne).toHaveBeenCalledWith(deleteSessionRequest)
    expect(deps.sessions.loadUsage).toHaveBeenCalledOnce()
    expect(deps.sessions.saveManifest).toHaveBeenCalledWith(manifestRequest)
    expect(deps.sessions.deleteSession).toHaveBeenCalledWith(deleteSessionRequest)
    expect(deps.sessions.editDetails).toHaveBeenCalledWith(editDetailsRequest)
    expect(deps.withDataRootWrite).toHaveBeenCalledTimes(8)
    expect(deps.events.publish).toHaveBeenCalledWith('project:updated', deps.project)
    expect(deps.events.publish).not.toHaveBeenCalledWith('project:deleted', expect.anything())
    expect(deps.events.publish).toHaveBeenCalledWith('session:deleted', deleteSessionRequest)
  })

  it('returns a failed Session deletion without publishing a committed lifecycle event', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    const request = { projectId: 'project-1', sessionId: 'session-1' }
    const result = {
      status: 'failed' as const,
      reason: 'runtime' as const,
      runtimeDetached: false as const
    }
    deps.sessions.deleteSession.mockResolvedValueOnce(result)
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionDelete,
        invocation([request] as const)
      )
    ).resolves.toEqual(result)

    expect(deps.sessions.deleteSession).toHaveBeenCalledWith(request)
    expect(deps.withDataRootWrite).not.toHaveBeenCalled()
    expect(deps.events.publish).not.toHaveBeenCalledWith('session:deleted', request)
  })

  it.each([
    {
      label: 'unknown extra field',
      request: { projectId: 'project-1', sessionId: 'session-1', force: true }
    },
    { label: 'empty project id', request: { projectId: '', sessionId: 'session-1' } },
    { label: 'empty session id', request: { projectId: 'project-1', sessionId: '' } },
    { label: 'missing session id', request: { projectId: 'project-1' } },
    { label: 'scalar payload', request: 'session-1' }
  ])(
    'rejects a malformed Session deletion request ($label) before reaching the owner',
    async ({ request }) => {
      const router = createApplicationCommandRouter()
      const deps = createDependencies()
      registerDataContentApplicationCommands(router.registrar, deps.dependencies)

      // Malformed payloads are intentionally outside the command's static arg type; dispatch
      // through the type-widened harness so the runtime codec is what rejects them.
      const { result: dispatched } = dispatchCommand(router, 'sessionDelete', [request])

      const error = await dispatched.catch((error: unknown) => error)
      expect(error).toBeInstanceOf(ApplicationCommandError)
      expect(error).toMatchObject({ code: 'invalid-command-arguments' })
      expect(deps.sessions.deleteSession).not.toHaveBeenCalled()
      expect(deps.events.publish).not.toHaveBeenCalled()
    }
  )

  it.each([
    {
      label: 'archive request with a surplus field',
      command: 'sessionUpdateArchive' as const,
      request: {
        projectId: 'project-1',
        sessionId: 'session-1',
        archived: true,
        expectedRevision: 0,
        force: true
      },
      owner: 'updateArchive' as const
    },
    {
      label: 'archive request with an invalid timestamp',
      command: 'sessionUpdateArchive' as const,
      request: {
        projectId: 'project-1',
        sessionId: 'session-1',
        archived: false,
        expectedRevision: Number.NaN
      },
      owner: 'updateArchive' as const
    },
    {
      label: 'manifest request with the removed project id',
      command: 'sessionSaveManifest' as const,
      request: { lastProjectId: 'project-1', lastSessionId: 'session-1' },
      owner: 'saveManifest' as const
    },
    {
      label: 'manifest request with a surplus field',
      command: 'sessionSaveManifest' as const,
      request: { lastSessionId: 'session-1', path: '/private/data' },
      owner: 'saveManifest' as const
    }
  ])('rejects a malformed Session $label before reaching the owner', async (testCase) => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)

    const { result: dispatched } = dispatchCommand(router, testCase.command, [testCase.request])

    await expect(dispatched).rejects.toMatchObject({ code: 'invalid-command-arguments' })
    expect(deps.sessions[testCase.owner]).not.toHaveBeenCalled()
  })

  it('rejects a malformed Session deletion owner result without publishing deletion', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    deps.sessions.deleteSession.mockResolvedValueOnce({
      status: 'failed',
      reason: 'runtime',
      runtimeDetached: 'yes'
    } as unknown as SessionDeletionResult)
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)

    const dispatched = router.dispatcher.invoke(
      dataContentApplicationCommands.sessionDelete,
      invocation([{ projectId: 'project-1', sessionId: 'session-1' }] as const)
    )

    const error = await dispatched.catch((error: unknown) => error)
    expect(error).toBeInstanceOf(ApplicationCommandError)
    expect(error).toMatchObject({ code: 'invalid-command-result' })
    expect(deps.sessions.deleteSession).toHaveBeenCalledTimes(1)
    expect(deps.events.publish).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: 'unknown extra field',
      request: {
        projectId: 'project-1',
        sessionId: 'session-1',
        expectedTitle: 'Session',
        expectedDescription: '',
        title: 'Edited',
        description: '',
        force: true
      }
    },
    {
      label: 'empty session id',
      request: {
        projectId: 'project-1',
        sessionId: '',
        expectedTitle: 'Session',
        expectedDescription: '',
        title: 'Edited',
        description: ''
      }
    },
    {
      label: 'missing description',
      request: {
        projectId: 'project-1',
        sessionId: 'session-1',
        expectedTitle: 'Session',
        expectedDescription: '',
        title: 'Edited'
      }
    },
    {
      label: 'missing expected title',
      request: {
        projectId: 'project-1',
        sessionId: 'session-1',
        expectedDescription: '',
        title: 'Edited',
        description: ''
      }
    }
  ])('rejects a malformed Session details edit request ($label)', async ({ request }) => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)

    const { result: dispatched } = dispatchCommand(router, 'sessionEditDetails', [request])

    await expect(dispatched).rejects.toMatchObject({ code: 'invalid-command-arguments' })
    expect(deps.sessions.editDetails).not.toHaveBeenCalled()
  })

  it('accepts the legacy Web RPC v1 Session details request without edit baselines', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)
    const request = {
      projectId: 'project-1',
      sessionId: 'session-1',
      title: 'Edited',
      description: 'Description'
    }

    const { result: dispatched } = dispatchCommand(router, 'sessionEditDetails', [request])

    await expect(dispatched).resolves.toBe(deps.session)
    expect(deps.sessions.editDetails).toHaveBeenCalledWith(request)
  })

  it.each(['session', 'application'] as const)(
    'routes %s diagnostics without acquiring business write leases or loading sessions',
    async (scope) => {
      const router = createApplicationCommandRouter()
      const deps = createDependencies()
      registerDataContentApplicationCommands(router.registrar, deps.dependencies)
      const request =
        scope === 'application'
          ? { scope, operationId: 'diagnostic-1' }
          : { projectId: 'project-1', sessionId: 'session-1', operationId: 'diagnostic-1' }
      deps.withDataRootWrite.mockRejectedValue(new Error('Business storage unavailable'))
      await expect(
        router.dispatcher.invoke(
          dataContentApplicationCommands.sessionInspectDiagnostics,
          invocation([request], electronCaller)
        )
      ).resolves.toEqual({ items: [] })
      await expect(
        router.dispatcher.invoke(
          dataContentApplicationCommands.sessionExportDiagnostics,
          invocation([{ ...request, selectedItems: [] }], electronCaller)
        )
      ).resolves.toEqual({ status: 'cancelled' })
      await router.dispatcher.invoke(
        dataContentApplicationCommands.sessionCancelDiagnostics,
        invocation([{ operationId: request.operationId }], electronCaller)
      )
      expect(deps.withDataRootWrite).not.toHaveBeenCalled()
      expect(deps.sessions.loadOne).not.toHaveBeenCalled()
      expect(deps.sessions.saveSession).not.toHaveBeenCalled()
      await expect(
        router.dispatcher.invoke(
          dataContentApplicationCommands.sessionInspectDiagnostics,
          invocation([request])
        )
      ).rejects.toThrow('Channel only available from the Electron app')
      await expect(
        router.dispatcher.invoke(
          dataContentApplicationCommands.sessionInspectDiagnostics,
          invocation(
            [{ projectId: 'project-1', sessionId: '../session', operationId: request.operationId }],
            electronCaller
          )
        )
      ).rejects.toMatchObject({ code: 'invalid-command-arguments' })
    }
  )

  it('keeps native and local upload/export capability restrictions and standalone invalidation', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    registerDataContentApplicationCommands(router.registrar, deps.dependencies)
    const nativeUpload = {
      transferId: 'transfer-1',
      sourcePath: '/tmp/report.txt',
      name: 'report.txt',
      size: 10
    }
    const pathUpload = {
      transferId: 'transfer-2',
      sourcePath: '/tmp/report.txt',
      name: 'report.txt',
      projectId: 'project-1'
    }

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.uploadStageLocalFile,
        invocation([nativeUpload] as const)
      )
    ).rejects.toThrow('Channel only available from the Electron app: uploads:stage-local-file')
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionExportConversation,
        invocation(
          [{ projectId: 'project-1', sessionId: 'session-1', format: 'markdown' }] as const,
          remoteCaller
        )
      )
    ).rejects.toThrow('Channel only available from the local app: sessions:export-conversation')
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.uploadStageLocalPath,
        invocation([pathUpload] as const, remoteCaller)
      )
    ).rejects.toThrow('Channel only available from the local app: uploads:stage-local-path')

    const exportRequest = {
      projectId: 'project-1',
      sessionId: 'session-1',
      format: 'markdown' as const,
      selectedPromptMessageIds: ['prompt-1']
    }
    const forkInvocation = invocation(
      [{ projectId: 'project-1', sessionId: 'session-1' }] as const,
      electronCaller
    )
    await expect(
      router.dispatcher.invoke(dataContentApplicationCommands.sessionFork, forkInvocation)
    ).resolves.toBeNull()
    expect(deps.electron.forkSession).toHaveBeenCalledWith(forkInvocation)
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionFork,
        invocation([{ projectId: 'project-1', sessionId: 'session-1' }] as const)
      )
    ).resolves.toBeNull()
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionFork,
        invocation([{ projectId: 'project-1', sessionId: 'session-1' }] as const, remoteCaller)
      )
    ).rejects.toThrow('local')

    const exportInvocation = invocation([exportRequest] as const, electronCaller)
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionExportConversation,
        exportInvocation
      )
    ).resolves.toEqual({ saved: false })
    expect(deps.electron.exportConversationFromInvokingWindow).toHaveBeenCalledWith(
      exportInvocation
    )
    const nativeUploadInvocation = invocation([nativeUpload] as const, electronCaller)
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.uploadStageLocalFile,
        nativeUploadInvocation
      )
    ).resolves.toBe(deps.attachment)
    expect(deps.electron.stageLocalFileWithProgress).toHaveBeenCalledWith(nativeUploadInvocation)
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.uploadStageLocalPath,
        invocation([pathUpload] as const)
      )
    ).resolves.toBe(deps.attachment)
    expect(deps.events.publish).toHaveBeenCalledWith('project-files:changed', {
      projectId: 'project-1',
      sessionId: 'standalone-uploads',
      sources: ['upload'],
      kind: 'upsert'
    })
  })

  it('returns a committed standalone upload when one event subscriber fails', async () => {
    const router = createApplicationCommandRouter()
    const deps = createDependencies()
    const events = new ApplicationEventHub()
    const publicationFailure = new Error('renderer broadcast failed')
    const laterSubscriber = vi.fn()
    events.subscribe(() => {
      throw publicationFailure
    })
    events.subscribe(laterSubscriber)
    registerDataContentApplicationCommands(router.registrar, {
      ...deps.dependencies,
      events
    })
    const request = {
      transferId: 'transfer-standalone',
      sourcePath: '/tmp/report.txt',
      name: 'report.txt',
      projectId: 'project-1'
    }

    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.uploadStageLocalPath,
        invocation([request] as const)
      )
    ).resolves.toBe(deps.attachment)
    expect(deps.uploads.stageLocalPath).toHaveBeenCalledOnce()
    expect(laterSubscriber).toHaveBeenCalledWith({
      channel: 'project-files:changed',
      payload: {
        projectId: 'project-1',
        sessionId: 'standalone-uploads',
        sources: ['upload'],
        kind: 'upsert'
      }
    })
  })
})

it('validates recovery-file deletion and holds the data-root lease for the mutation', async () => {
  const deps = createDependencies()
  const router = createApplicationCommandRouter()
  registerDataContentApplicationCommands(router.registrar, deps.dependencies)
  const request = { projectId: 'project-a', fileName: 'session-1.json' }
  await expect(
    router.dispatcher.invoke(
      dataContentApplicationCommands.sessionDeleteRecoveryFile,
      invocation([request])
    )
  ).resolves.toBeUndefined()
  expect(deps.sessions.deleteRecoveryFile).toHaveBeenCalledExactlyOnceWith(request)
  expect(deps.dependencies.withDataRootWrite).toHaveBeenCalledOnce()
  for (const invalid of [
    { ...request, fileName: '../session-1.json' },
    { ...request, projectId: 'C:foo' },
    { ...request, path: '/tmp/file' }
  ]) {
    await expect(
      router.dispatcher.invoke(
        dataContentApplicationCommands.sessionDeleteRecoveryFile,
        invocation([invalid] as never)
      )
    ).rejects.toThrow()
  }
  expect(deps.sessions.deleteRecoveryFile).toHaveBeenCalledOnce()
})
