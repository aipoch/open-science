import { traceMainSendWait } from '../send-attempt-diagnostics'
import { DEFAULT_AGENT_FRAMEWORK_ID } from '../../shared/agent-framework-id'
import { HARNESS_CHECKPOINT_LOCK_METHOD, harnessCheckpointLockSchema } from '../harness-acp/config'
import { recordCheckpointLock } from './checkpoint-lock-diagnostics'
import { OPENCODE_CLASSIFICATION_FAILURE_EVENT } from '../diagnostics/opencode-classification'
import { bindMainAgentConnection, spawnMainAgentProcess } from './main-agent-process-ownership'
import { observeResourceProcess } from '../resource-diagnostics/recorder'
import * as acp from '@agentclientprotocol/sdk'
import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'
import type {
  AuthenticateRequest,
  ClientConnection,
  CreateElicitationRequest,
  CreateElicitationResponse,
  InitializeRequest,
  InitializeResponse,
  ListProvidersResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SetProviderRequest,
  SessionNotification
} from '@agentclientprotocol/sdk'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { finished, Readable, Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

import type { AgentFramework, AgentProcessSpawner, ResolvedAgentBackend } from '../agent-framework'
import {
  startOpenCodeService,
  OpenCodeServiceCleanupError,
  type OpenCodeServiceLease
} from './opencode-service'
import { acquireOpenCodeStore, type OpenCodeStoreLease } from './opencode-store'
import { createOpenCodeCompactionStream } from './opencode-compaction-stream'
import type { GrantedLocalRoot } from '../../shared/local-fs'
import { onProcessTreeReaped } from '../process-tree'
import type {
  AcpBackendGenerationAttempt,
  AcpBackendGenerationView
} from './backend-generation-owner'
import type {
  AcpConnectionResourceAttempt,
  AcpConnectionResourceOwner
} from './connection-resource-owner'
import { readWorkspaceTextFile, writeWorkspaceTextFile } from './filesystem'

type ResponsesTransportLease = ResolvedAgentBackend['responsesTransportLease']
type MessagesBridgeLease = ResolvedAgentBackend['messagesBridgeLease']
type ProviderTransportLease = ResolvedAgentBackend['providerTransportLease']
const log = createLogger('acp-connection')
type CandidateCleanupStage = 'connection' | 'agent-process'
type AcpProcessEventContext = Readonly<{
  process: ChildProcessWithoutNullStreams
  framework: AgentFramework['id']
  epoch: number
}>
type AcpProcessExitContext = AcpProcessEventContext &
  Readonly<{
    pid: number | undefined
  }>

type AcpAgentConnectionHooks = Readonly<{
  createElicitation: (
    request: CreateElicitationRequest
  ) => CreateElicitationResponse | Promise<CreateElicitationResponse>
  requestPermission: (
    request: RequestPermissionRequest
  ) => RequestPermissionResponse | Promise<RequestPermissionResponse>
  captureUserStop?: (providerSessionId: string) => (() => boolean) | undefined
  observeSessionUpdate: (notification: SessionNotification) => void
  observeClaudeSdkMessage: (message: Record<string, unknown>) => void
  toolLess?: boolean
  dedicatedRole?: 'codebuddy-reviewer'
  filesystem: Readonly<{
    resolveSessionCwd: (sessionId: string) => string
    protectedReadRoots: () => readonly string[]
    listGrantedRoots?: () => Promise<readonly Pick<GrantedLocalRoot, 'path' | 'access'>[]>
  }>
  onBackendResolved: (framework: AgentFramework['id']) => void
  onProcessSpawned: (framework: AgentFramework['id']) => void
  onBackendPublished: (backend: AcpBackendGenerationView) => void
  onProcessTreeReaped: (reaped: boolean) => void
  markProcessExitExpected: (process: ChildProcessWithoutNullStreams, epoch: number) => void
  onProcessStderr: (text: string, context: AcpProcessEventContext) => void
  onProcessStderrEnd?: (context: AcpProcessEventContext) => void
  onProcessError: (error: unknown, context: AcpProcessEventContext) => void
  onProcessExit: (
    code: number | null,
    signal: NodeJS.Signals | null,
    context: AcpProcessExitContext
  ) => void
  onConnectionClosed: () => void
  reportCleanupFailure: (
    stage: CandidateCleanupStage,
    error: unknown,
    framework: AgentFramework['id'],
    epoch: number
  ) => void
}>

type AcpAgentConnectionCandidateInput = Readonly<{
  epoch: number
  resourceRuntimeId?: string
  resourceExitExpected?: (child: ChildProcessWithoutNullStreams) => boolean | undefined
  resolveBackend: () => Promise<ResolvedAgentBackend>
  prepareBackend: (backend: ResolvedAgentBackend) => AcpBackendGenerationAttempt
  isCurrent: () => boolean
  isShuttingDown: () => boolean
  cleanupUnattached: AcpConnectionResourceOwner['cleanupUnattached']
  spawnAgent?: () => ChildProcessWithoutNullStreams
  spawnProcess?: AgentProcessSpawner
  registerOpenCodeStoreRelease?: (release: () => void) => void
}>

type AcpTransferredAgentConnection = Readonly<{
  backendAttempt: AcpBackendGenerationAttempt
  initialize: (request: InitializeRequest) => Promise<InitializeResponse>
  authenticate: (request: AuthenticateRequest) => Promise<void>
  listProviders: () => Promise<ListProvidersResponse>
  setProvider: (request: SetProviderRequest) => Promise<void>
}>

type AcpAgentConnectionCandidate = Readonly<{
  transferTo: (attempt: AcpConnectionResourceAttempt) => AcpTransferredAgentConnection
  dispose: () => Promise<void>
}>

// Owns one spawned provider process, ACP client/stream, and bridge lease until their single transfer
// to the existing resource owner. Runtime supplies policy/projection hooks but never receives those
// provisional physical resources.
class AcpAgentConnectionAdapter {
  async open(
    input: AcpAgentConnectionCandidateInput,
    hooks: AcpAgentConnectionHooks
  ): Promise<AcpAgentConnectionCandidate> {
    let process: ChildProcessWithoutNullStreams | undefined
    let connection: ReturnType<AcpAgentConnectionAdapter['createClientConnection']> | undefined
    let bridgeLease: ResponsesTransportLease
    let messagesBridgeLease: MessagesBridgeLease
    let providerTransportLease: ProviderTransportLease
    let openCodeService: OpenCodeServiceLease | undefined
    let openCodeStore: OpenCodeStoreLease | undefined
    let backendAttempt: AcpBackendGenerationAttempt | undefined
    let cleanupUnconfirmed = false
    let framework: AgentFramework['id'] = DEFAULT_AGENT_FRAMEWORK_ID
    let startupPhase = 'resolve-backend'
    let opening = true
    let storeWriters = 0
    const releaseRecoveredStore = (): void => {
      if (!opening && storeWriters === 0) openCodeStore?.release()
    }
    const retainStoreWriter = (): (() => void) | undefined => {
      if (!openCodeStore) return undefined
      storeWriters++
      return () => {
        storeWriters--
        releaseRecoveredStore()
      }
    }

    const reportCleanupFailure = (stage: CandidateCleanupStage, error: unknown): void => {
      try {
        hooks.reportCleanupFailure(stage, error, framework, input.epoch)
      } catch {
        // Cleanup and the original failure take precedence over diagnostic sinks.
      }
    }
    const cleanup = async (): Promise<void> => {
      if (cleanupUnconfirmed) hooks.onProcessTreeReaped(false)
      if (process) hooks.markProcessExitExpected(process, input.epoch)
      await input.cleanupUnattached(
        {
          process,
          connection,
          bridgeLease,
          messagesBridgeLease,
          providerTransportLease,
          openCodeService,
          // A native spawn may throw without returning its child handle. Only the existing
          // receipt recovery callback can release that unknown writer's storage ownership.
          openCodeStore: cleanupUnconfirmed ? undefined : openCodeStore
        },
        reportCleanupFailure
      )
    }

    try {
      let backend = await traceMainSendWait('resolve-agent-backend', () => input.resolveBackend())
      framework = backend.framework.id
      bridgeLease = backend.responsesTransportLease
      messagesBridgeLease = backend.messagesBridgeLease
      providerTransportLease = backend.providerTransportLease
      startupPhase = 'prepare-backend'
      if (backend.framework.id === 'opencode' && backend.opencodeMajorVersion) {
        const { XDG_DATA_HOME } = backend.env
        const major = backend.opencodeMajorVersion
        openCodeStore = await traceMainSendWait('acquire-opencode-store', () =>
          acquireOpenCodeStore(XDG_DATA_HOME, major)
        )
        input.registerOpenCodeStoreRelease?.(openCodeStore.release)
      }
      let serviceExited = false
      if (backend.framework.id === 'opencode' && backend.opencodeMajorVersion === 2) {
        const service = await startOpenCodeService(
          backend,
          () => {
            serviceExited = true
            if (process && input.isCurrent()) {
              process.emit('error', new Error('OpenCode HTTP service exited unexpectedly.'))
              process.kill()
            }
          },
          input.spawnProcess,
          retainStoreWriter(),
          { runtimeId: input.resourceRuntimeId, epoch: input.epoch, framework }
        )
        openCodeService = service
        backend = { ...backend, opencodeUsageApi: service.api }
      }
      if (input.isShuttingDown()) throw new Error('ACP runtime is shutting down.')
      if (!input.isCurrent()) throw new Error('ACP connection superseded during preparation.')
      if (serviceExited) throw new Error('OpenCode HTTP service exited during preparation.')
      backendAttempt = input.prepareBackend(backend)
      hooks.onBackendResolved(framework)
      if (serviceExited) throw new Error('OpenCode HTTP service exited during preparation.')
      const writerReaped = retainStoreWriter()
      const trackWriter = (
        child: ChildProcessWithoutNullStreams
      ): ChildProcessWithoutNullStreams => {
        observeResourceProcess(
          child,
          { runtimeId: input.resourceRuntimeId, epoch: input.epoch, framework, role: 'acp' },
          () => input.resourceExitExpected?.(child)
        )
        if (writerReaped) onProcessTreeReaped(child, writerReaped)
        return child
      }
      startupPhase = 'framework-spawn'
      let spawnAttempted = Boolean(input.spawnAgent)
      try {
        process = input.spawnAgent
          ? trackWriter(input.spawnAgent())
          : await traceMainSendWait('spawn-agent-process', () =>
              spawnMainAgentProcess(
                framework,
                (spawnProcess) => {
                  spawnAttempted = !spawnProcess
                  return trackWriter(
                    backend.framework.spawn({
                      executablePath: backend.executablePath,
                      env: backend.env,
                      args: backend.args ?? [],
                      proxyEnvironmentMode: backend.proxyEnvironmentMode,
                      spawnProcess: spawnProcess
                        ? (...args) => {
                            startupPhase = 'owned-process-spawn'
                            spawnAttempted = true
                            return spawnProcess(...args)
                          }
                        : undefined
                    })
                  )
                },
                writerReaped
              )
            )
      } catch (error) {
        // A native spawn can throw after recording a starting receipt; only cancel before admission.
        if (!spawnAttempted) writerReaped?.()
        else cleanupUnconfirmed = true
        throw error
      }
      hooks.onProcessSpawned(framework)
      startupPhase = 'publish-backend'
      if (serviceExited) throw new Error('OpenCode HTTP service exited during spawn.')
      if (input.isShuttingDown() || !input.isCurrent()) {
        throw new Error(
          input.isShuttingDown()
            ? 'ACP runtime is shutting down.'
            : 'ACP connection superseded during spawn.'
        )
      }
      if (!process) throw new Error('ACP agent process did not spawn.')
      const spawnedProcess = process
      hooks.onBackendPublished(backendAttempt.publish())
      const stderrDecoder = new StringDecoder('utf8')
      const stderrContext = { process: spawnedProcess, framework, epoch: input.epoch }
      let stderrEnded = false
      spawnedProcess.stderr.on('data', (data: Buffer) => {
        if (!stderrEnded) hooks.onProcessStderr(stderrDecoder.write(data), stderrContext)
      })
      const finishStderr = (): void => {
        if (stderrEnded) return
        stderrEnded = true
        const tail = stderrDecoder.end()
        if (tail) hooks.onProcessStderr(tail, stderrContext)
        hooks.onProcessStderrEnd?.(stderrContext)
      }
      spawnedProcess.stderr.once('end', finishStderr)
      spawnedProcess.stderr.once('close', finishStderr)
      spawnedProcess.on('error', (error) => {
        hooks.onProcessError(error, {
          process: spawnedProcess,
          framework,
          epoch: input.epoch
        })
      })
      spawnedProcess.on('exit', (code, signal) => {
        hooks.onProcessExit(code, signal, {
          process: spawnedProcess,
          framework,
          epoch: input.epoch,
          pid: spawnedProcess.pid
        })
      })
      startupPhase = 'create-connection'
      connection = this.createClientConnection(spawnedProcess, hooks, backend)
      bindMainAgentConnection(connection, spawnedProcess)
    } catch (error) {
      try {
        log.error('agent candidate open failed', {
          framework,
          startupPhase,
          ...diagnosticErrorFields(error)
        })
      } catch {
        // Logging must not change cleanup or the original failure.
      }
      if (error instanceof OpenCodeServiceCleanupError) {
        openCodeService = error.service
        cleanupUnconfirmed = !error.service
      }
      backendAttempt?.fail()
      await cleanup()
      throw error
    } finally {
      // Recovery may settle after this candidate has transferred or failed startup.
      opening = false
      releaseRecoveredStore()
    }

    const openedProcess = process
    const openedConnection = connection
    const openedAttempt = backendAttempt
    if (!openedProcess || !openedConnection || !openedAttempt) {
      throw new Error('ACP agent connection candidate did not open.')
    }
    let state: 'open' | 'transferred' | 'disposed' = 'open'

    return Object.freeze({
      transferTo: (attempt) => {
        if (state === 'disposed') throw new Error('ACP agent connection candidate is disposed.')
        if (state === 'transferred') {
          throw new Error('ACP agent connection candidate was already transferred.')
        }
        if (attempt.epoch !== input.epoch) throw new Error('ACP connection was superseded.')
        attempt.attach({
          process: openedProcess,
          connection: openedConnection,
          framework,
          bridgeLease,
          messagesBridgeLease,
          providerTransportLease,
          openCodeService,
          openCodeStore
        })
        state = 'transferred'
        openedConnection.closed.then(() => {
          if (attempt.owns(openedConnection)) hooks.onConnectionClosed()
        })
        return Object.freeze({
          backendAttempt: openedAttempt,
          initialize: (request) =>
            openedConnection.agent.request(acp.methods.agent.initialize, request),
          authenticate: async (request) => {
            await openedConnection.agent.request(acp.methods.agent.authenticate, request)
          },
          listProviders: () => openedConnection.agent.request(acp.methods.agent.providers.list, {}),
          setProvider: async (request) => {
            await openedConnection.agent.request(acp.methods.agent.providers.set, request)
          }
        })
      },
      dispose: async () => {
        if (state !== 'open') return
        state = 'disposed'
        openedAttempt.fail()
        await cleanup()
      }
    })
  }

  private createClientConnection(
    process: ChildProcessWithoutNullStreams,
    hooks: AcpAgentConnectionHooks,
    backend: ResolvedAgentBackend
  ): ClientConnection {
    let stream = acp.ndJsonStream(
      Writable.toWeb(process.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(process.stdout) as ReadableStream<Uint8Array>
    )

    const abort = new AbortController()
    if (backend.framework.id === 'opencode' && backend.opencodeMajorVersion === 1) {
      stream = createOpenCodeCompactionStream(stream, {
        api: backend.opencodeUsageApi,
        captureUserStop: hooks.captureUserStop,
        reportFailure: (diagnostic) => log.warn(OPENCODE_CLASSIFICATION_FAILURE_EVENT, diagnostic),
        resolveSessionCwd: hooks.filesystem.resolveSessionCwd,
        signal: abort.signal
      })
    }
    const client = acp
      .client({ name: 'open-science' })
      .onRequest(acp.methods.client.session.requestPermission, (context) =>
        hooks.requestPermission(context.params)
      )
      .onNotification(acp.methods.client.session.update, (context) =>
        hooks.observeSessionUpdate(context.params)
      )
      .onNotification(
        '_claude/sdkMessage',
        (params) => params as Record<string, unknown>,
        (context) => hooks.observeClaudeSdkMessage(context.params)
      )
    if (backend.framework.id === DEFAULT_AGENT_FRAMEWORK_ID)
      client.onNotification(
        HARNESS_CHECKPOINT_LOCK_METHOD,
        harnessCheckpointLockSchema,
        ({ params }) => recordCheckpointLock(connection, params)
      )
    const connection = (
      hooks.toolLess
        ? client
        : client
            .onRequest(acp.methods.client.elicitation.create, (context) =>
              hooks.createElicitation(context.params)
            )
            .onRequest(acp.methods.client.fs.readTextFile, async (context) =>
              readWorkspaceTextFile(
                hooks.filesystem.resolveSessionCwd(context.params.sessionId),
                context.params,
                [...hooks.filesystem.protectedReadRoots()],
                (await hooks.filesystem.listGrantedRoots?.()) ?? []
              )
            )
            .onRequest(acp.methods.client.fs.writeTextFile, async (context) =>
              writeWorkspaceTextFile(
                hooks.filesystem.resolveSessionCwd(context.params.sessionId),
                context.params,
                (await hooks.filesystem.listGrantedRoots?.()) ?? []
              )
            )
    ).connect(stream)
    if (hooks.dedicatedRole === 'codebuddy-reviewer' && backend.framework.id === 'codebuddy') {
      // CodeBuddy can keep stdout open after losing stdin. End this private
      // connection so pending Reviewer requests settle and normal teardown runs.
      const unwatch = finished(process.stdin, { readable: false }, () => connection.close())
      void connection.closed.then(unwatch)
    }
    void connection.closed.then(() => abort.abort())
    return connection
  }
}

export { AcpAgentConnectionAdapter }
export type { AcpAgentConnectionCandidate, AcpAgentConnectionHooks }
