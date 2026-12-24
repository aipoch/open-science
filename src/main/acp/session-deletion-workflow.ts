import * as acp from '@agentclientprotocol/sdk'
import type { ClientConnection } from '@agentclientprotocol/sdk'
import { randomUUID } from 'node:crypto'
import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'

import type { AcpRuntimeEventInput, AcpStateSnapshot } from '../../shared/acp'
import type { AcpAppContinuationOwner } from './app-continuation-owner'
import type { ContextUsageTracker } from './context-usage-tracker'
import type { AcpElicitationOwner } from './elicitation-owner'
import type { AcpHandoffContinuityOwner } from './handoff-continuity-owner'
import type { AcpPermissionContext } from './permission-context'
import type { AcpPromptContentOwner } from './prompt-content-owner'
import type { AcpSessionCapabilityOwner } from './session-capability-owner'
import type { AcpSessionInteractionOwner } from './session-interaction-owner'
import type {
  SessionDeletionTarget,
  AcpSessionRegistry,
  AcpSessionRegistryEntry
} from './session-registry'
import type { AcpSessionUpdateProjector } from './session-update-projector'

type SessionDeletedEvent = AcpRuntimeEventInput
type OperationLease = <Result>(work: () => Promise<Result>) => Promise<Result>

const log = createLogger('acp-session-deletion')
const DEFAULT_PROVIDER_DELETE_TIMEOUT_MS = 5_000
const CODEX_ARCHIVE_RETRY_MS = 250

const isMissingCodexArchive = (error: unknown, providerSessionId: string): boolean =>
  error instanceof acp.RequestError &&
  error.code === -32603 &&
  typeof error.data === 'object' &&
  error.data !== null &&
  'details' in error.data &&
  error.data.details === `failed to archive session: thread ${providerSessionId} not found`

type DeletionStage = (stage: string) => void

const reportDeletion = (data: Readonly<Record<string, unknown>>, error?: unknown): void => {
  try {
    if (error !== undefined)
      log.warn('session deletion failed', { ...data, ...diagnosticErrorFields(error) })
    else log.info('session deletion phase', data)
  } catch {
    // Logging must not interrupt provider cleanup or hide its original failure.
  }
}

class AcpProviderSessionDeletionTimeoutError extends Error {
  constructor() {
    super('ACP provider Session deletion timed out.')
    this.name = 'AcpProviderSessionDeletionTimeoutError'
  }
}

type AcpSessionDeletionWorkflowDependencies = Readonly<{
  registry: Pick<AcpSessionRegistry, 'beginDelete' | 'lookup' | 'detach' | 'clearPendingDeletion'>
  withOperation: OperationLease
  currentConnection: () => ClientConnection | undefined
  currentGeneration: () => number
  supportsSessionDelete: () => boolean
  supportsSessionClose: () => boolean
  permission: Pick<AcpPermissionContext, 'cancelForSession' | 'clearSession'>
  elicitation: Pick<AcpElicitationOwner, 'cancelForSession'>
  clearUserChoiceProvenanceForSession: (sessionId: string) => void
  appContinuations: Pick<AcpAppContinuationOwner, 'delete'>
  interactions: Pick<AcpSessionInteractionOwner, 'supersedeCurrent'>
  capabilities: Pick<AcpSessionCapabilityOwner, 'revokeSession'> &
    Partial<Pick<AcpSessionCapabilityOwner, 'forgetSetupSession'>>
  forgetProviderSession: (sessionId: string) => void
  promptContent: Pick<AcpPromptContentOwner, 'resetSession'>
  releasePromptResourcesForSession: (sessionId: string) => void
  handoff: Pick<AcpHandoffContinuityOwner, 'clearSession'>
  contextUsage: Pick<ContextUsageTracker, 'deleteSession'>
  projector: Pick<AcpSessionUpdateProjector, 'clearSession'>
  pushEvent: (event: SessionDeletedEvent) => void
  emitState: () => void
  getSnapshot: () => AcpStateSnapshot
}>

// Statelessly sequences provider teardown and app-keyed cleanup. The Registry owns identity,
// deletion epochs, and selection; each injected owner cleans only the state it created.
class AcpSessionDeletionWorkflow {
  constructor(private readonly deps: AcpSessionDeletionWorkflowDependencies) {}

  captureResumeCleanup(appSessionId: string, providerSessionId?: string): () => Promise<void> {
    const attachment = this.deps.registry.lookup(appSessionId)?.attachment
    let operation: Promise<void> | undefined
    return () => {
      if (operation) return operation
      operation = this.deps
        .withOperation(async () => {
          if (
            !attachment ||
            attachment.providerSessionId !== providerSessionId ||
            this.deps.registry.lookup(appSessionId)?.attachment !== attachment
          )
            return
          const connection = this.deps.currentConnection()
          if (connection && this.deps.supportsSessionClose()) {
            await this.requestProviderDeletion(
              connection,
              acp.methods.agent.session.close,
              attachment
            )
          } else {
            await connection?.agent.notify(acp.methods.agent.session.cancel, {
              sessionId: providerSessionId
            })
          }
          // Never delete provider history or durable setup authority for an unaccepted resume.
          if (this.deps.registry.lookup(appSessionId)?.attachment !== attachment) return
          this.deps.permission.cancelForSession(appSessionId)
          this.deps.elicitation.cancelForSession(appSessionId)
          this.deps.clearUserChoiceProvenanceForSession(appSessionId)
          this.deps.appContinuations.delete(appSessionId)
          this.deps.registry.detach(attachment, 'connection')
          this.releaseRuntimeResources(appSessionId)
          attachment.session.dispose()
          this.deps.emitState()
        })
        .catch((error) => {
          operation = undefined
          throw error
        })
      return operation
    }
  }

  async delete(appSessionId: string): Promise<AcpStateSnapshot> {
    // Hold the deletion epoch through active-transition waits and protected provider cleanup.
    const deletion = this.deps.registry.beginDelete(appSessionId)
    const operationId = randomUUID()
    const started = Date.now()
    let phase = 'started'
    const reportStage: DeletionStage = (stage) => {
      phase = stage
      reportDeletion({
        operationId,
        sessionId: appSessionId,
        generation: this.deps.currentGeneration(),
        phase,
        elapsedMs: Date.now() - started
      })
    }
    reportStage('started')
    try {
      const snapshot = await this.deps.withOperation(() => {
        reportStage('cleanup-admitted')
        return this.deleteWithLease(appSessionId, deletion, reportStage)
      })
      reportStage('completed')
      return snapshot
    } catch (error) {
      reportDeletion(
        { operationId, sessionId: appSessionId, phase, elapsedMs: Date.now() - started },
        error
      )
      throw error
    } finally {
      deletion.finish()
    }
  }

  private async deleteWithLease(
    appSessionId: string,
    deletion: ReturnType<AcpSessionRegistry['beginDelete']>,
    reportStage: DeletionStage
  ): Promise<AcpStateSnapshot> {
    const generation = this.deps.currentGeneration()
    const target = this.deps.registry.lookup(appSessionId)
    const attachment = target?.attachment

    this.deps.permission.cancelForSession(appSessionId)
    this.deps.clearUserChoiceProvenanceForSession(appSessionId)
    this.deps.elicitation.cancelForSession(appSessionId)
    this.deps.appContinuations.delete(appSessionId)
    reportStage('target-interactions-cancelled')
    if (generation !== this.deps.currentGeneration()) {
      throw new Error('ACP Session deletion connection was superseded.')
    }
    const providerTarget = attachment ?? target?.pendingDeletion
    if (target && providerTarget) {
      const connection = this.deps.currentConnection()
      const method = this.deps.supportsSessionDelete()
        ? acp.methods.agent.session.delete
        : this.deps.supportsSessionClose()
          ? acp.methods.agent.session.close
          : undefined
      if (
        target.pendingDeletion &&
        (!connection || !method || target.pendingDeletion.connectionEpoch !== generation)
      ) {
        throw new Error('ACP Session archive retry requires the original provider connection.')
      }
      const connectionIsCurrent = (): boolean =>
        generation === this.deps.currentGeneration() && connection === this.deps.currentConnection()
      reportStage('provider-request-started')
      try {
        if (connection && method) {
          await this.requestProviderDeletion(connection, method, providerTarget)
        } else {
          await connection?.agent.notify(acp.methods.agent.session.cancel, {
            sessionId: providerTarget.providerSessionId
          })
        }
        if (!connectionIsCurrent()) {
          throw new Error('ACP Session deletion connection was superseded.')
        }
      } catch (error) {
        // Codex closes the writer before archiving. Only the original connection can retry.
        if (
          attachment &&
          connection &&
          method &&
          target.aggregate.snapshot().frameworkId === 'codex' &&
          this.deps.registry.detach(
            attachment,
            connectionIsCurrent() ? { failedDeletionEpoch: generation } : 'connection'
          )
        ) {
          this.publishFailedDetach(appSessionId, () => attachment.session.dispose())
        }
        throw error
      }
      if (target.pendingDeletion) this.deps.registry.clearPendingDeletion(target.pendingDeletion)
      reportStage('provider-request-completed')
    }

    // Provider teardown has committed. Local SDK or setup cleanup failures cannot
    // restore the writer, and retries must not delete the provider thread again.
    const detached = attachment && this.deps.registry.detach(attachment, 'provider')
    try {
      attachment?.session.dispose()
      if (!this.stillOwnsTarget(appSessionId, target)) {
        deletion.finish(target)
        return this.deps.getSnapshot()
      }
      reportStage('setup-authority-cleanup')
      await this.deps.capabilities.forgetSetupSession?.(appSessionId)
    } catch (error) {
      if (detached && this.stillOwnsTarget(appSessionId, target))
        this.publishFailedDetach(appSessionId)
      throw error
    }
    // No await occurs between this ownership check and local cleanup. A stale captured generation
    // may dispose its own provider object, but cannot erase app-keyed state owned by a replacement.
    if (!this.stillOwnsTarget(appSessionId, target)) {
      deletion.finish(target)
      return this.deps.getSnapshot()
    }

    this.releaseRuntimeResources(appSessionId)
    const removal = deletion.finish(target)

    reportStage('runtime-cleanup-completed')
    if (removal.wasActive) {
      this.deps.pushEvent({
        kind: 'system',
        level: 'info',
        sessionId: appSessionId,
        title: 'Session deleted'
      })
      this.deps.emitState()
    }

    return this.deps.getSnapshot()
  }

  private publishFailedDetach(sessionId: string, dispose?: () => void): void {
    // Keep independent cleanup steps running without masking the original error.
    for (const cleanup of [
      () => this.releaseRuntimeResources(sessionId),
      dispose,
      this.deps.emitState
    ]) {
      try {
        cleanup?.()
      } catch (error) {
        reportDeletion({ sessionId, phase: 'failed-deletion-cleanup' }, error)
      }
    }
  }

  private releaseRuntimeResources(appSessionId: string): void {
    this.deps.permission.clearSession(appSessionId)
    this.deps.interactions.supersedeCurrent(appSessionId)
    this.deps.capabilities.revokeSession(appSessionId)
    this.deps.forgetProviderSession(appSessionId)
    this.deps.promptContent.resetSession(appSessionId)
    this.deps.releasePromptResourcesForSession(appSessionId)
    this.deps.handoff.clearSession(appSessionId)
    this.deps.contextUsage.deleteSession(appSessionId)
    this.deps.projector.clearSession(appSessionId)
  }

  private async requestProviderDeletion(
    connection: ClientConnection,
    method: typeof acp.methods.agent.session.delete | typeof acp.methods.agent.session.close,
    attachment: SessionDeletionTarget
  ): Promise<void> {
    const { appSessionId, providerSessionId } = attachment
    const cancellation = new AbortController()
    const generation = this.deps.currentGeneration()
    const send = (): Promise<unknown> =>
      connection.agent.request(
        method,
        { sessionId: providerSessionId },
        { cancellationSignal: cancellation.signal }
      )
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new AcpProviderSessionDeletionTimeoutError()
        cancellation.abort(error)
        reject(error)
      }, DEFAULT_PROVIDER_DELETE_TIMEOUT_MS)
    })
    try {
      await Promise.race([
        send().catch(async (error: unknown) => {
          // Codex closes the thread before archiving it. Immediate unload can make that
          // first archive miss a persisted thread. Keep both attempts under one deadline.
          if (
            method !== acp.methods.agent.session.delete ||
            !isMissingCodexArchive(error, providerSessionId) ||
            this.deps.registry.lookup(appSessionId)?.aggregate.snapshot().frameworkId !== 'codex' ||
            cancellation.signal.aborted
          )
            throw error
          await new Promise((resolve) => setTimeout(resolve, CODEX_ARCHIVE_RETRY_MS))
          const current = this.deps.registry.lookup(appSessionId)
          if (
            cancellation.signal.aborted ||
            this.deps.currentGeneration() !== generation ||
            this.deps.currentConnection() !== connection ||
            (current?.attachment ?? current?.pendingDeletion) !== attachment
          )
            throw error
          return send()
        }),
        timeout
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private stillOwnsTarget(
    appSessionId: string,
    target: AcpSessionRegistryEntry | undefined
  ): boolean {
    const current = this.deps.registry.lookup(appSessionId)
    return target ? current?.generation === target.generation : current === undefined
  }
}

export { AcpSessionDeletionWorkflow }
export type { AcpSessionDeletionWorkflowDependencies }
