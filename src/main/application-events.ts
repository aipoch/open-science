import { createLogger, errorLogFields } from '@aipoch/diagnostics/node'
import type { ProvisionProgress } from '@aipoch/environment/contracts'
import type { LiteratureChangedEvent } from '@aipoch/literature-library/contracts'
import type { DownloadProgress } from '@aipoch/resilient-download'
import type { AcpAgentRuntimeUpdate, AcpRuntimeEvent, AcpStateUpdate } from '../shared/acp'
import type { AcpPermissionRequest } from '../shared/acp-permission-contract'
import type { ProjectBackgroundActivityChangedEvent } from '../shared/background-result-delivery'
import type { ComputeApprovalRequest, JobSummary } from '../shared/compute'
import type {
  Project,
  ProjectDeletedEvent,
  SessionDeletedEvent,
  SessionUpsertEvent
} from '../shared/lifecycle-events'
import type { LocalePreferenceSnapshot } from '../shared/locale'
import type { MemoryChangedEvent } from '../shared/memory'
import type { NotebookAvailableEvent, NotebookChangedEvent } from '../shared/notebook'
import type { NotificationInboxChanged } from '../shared/notifications'
import type { TeamCaseDownloadSnapshot } from '../shared/team-cases'
import type { TeamNotificationSnapshot } from '../shared/team-notifications'
import type {
  PdfAnnotationsChangedEvent,
  PdfNativeAnnotationImportProgress
} from '../shared/pdf-annotations'
import type { PermissionGrantsChangedEvent } from '../shared/permission-grants'
import type { PptxDraftChangedEvent } from '../shared/pptx-draft'
import type { ProjectFilesChangedEvent } from '../shared/project-files'
import type {
  ReviewSessionRequest,
  ReviewSuppressionEvent,
  ReviewUpdateEvent
} from '../shared/reviewer'
import type { PackageOperationSnapshot } from '../shared/session-package'
import type {
  SessionPersistenceFlushAbortedEvent,
  SessionPersistenceFlushRequest
} from '../shared/session-persistence-flush'
import type {
  ClaudeInstallEvent,
  ConnectorApprovalRequest,
  ConnectorCredentialRequest,
  ConversationSkillImportApprovalRequest,
  SettingsSnapshot
} from '../shared/settings'
import type { SideChatRelayDeliveredEvent, SideChatRuntimeEvent } from '../shared/side-chat'
import type { CompletionHandoffLifecycleEvent, PendingSwitchBroadcast } from '../shared/specialist'
import type { MigrationProgress } from '../shared/storage'
import type { TagsChangedEvent } from '../shared/tags'
import type { UpdateStatus } from '../shared/update'
import type { WslSetupStatus } from '../shared/wsl-setup'
import type { ResearchVideoActiveSession } from '../shared/research-video-presentation'
import type { CompletionGateLifecycleEvent } from './agents/completion-gate-contract'

const log = createLogger('application-events')

// This catalog describes only events that already flow through renderer-broadcast. Window-only
// signals and generated Web-only channels stay on their existing transports until their owner moves
// them deliberately.
export type ApplicationEventMap = {
  'resource-recording:changed': import('../shared/resource-recording').ResourceRecordingState
  'research-video:activity-changed': readonly ResearchVideoActiveSession[]
  'sessions:package-operation-changed': PackageOperationSnapshot
  'sessions:catalog-changed': undefined
  'sessions:org-case-download-changed': TeamCaseDownloadSnapshot | null
  'acp:state': AcpStateUpdate
  'acp:event': readonly AcpRuntimeEvent[]
  'acp:agent-runtime-update': AcpAgentRuntimeUpdate
  'acp:permission-request': AcpPermissionRequest
  'side-chat:event': SideChatRuntimeEvent
  'side-chat:relay-delivered': SideChatRelayDeliveredEvent
  'notebook:available': NotebookAvailableEvent
  'notebook:changed': NotebookChangedEvent
  'notebook:execution-refused': import('../shared/execution-recovery').NotebookExecutionRefusal
  'notebook:memory-rejected': import('../shared/notebook-memory').NotebookMemoryRejectedEvent
  'notebook:memory-policy-changed': import('../shared/notebook-memory').NotebookMemoryPolicyChangedEvent
  'notebook-env:progress': ProvisionProgress
  'runtime:policy-changed': undefined
  'notifications:changed': NotificationInboxChanged
  'schedules:changed': { projectId: string; sessionId: string | null }
  'background-result-delivery:changed': ProjectBackgroundActivityChangedEvent
  'project:created': Project
  'project:updated': Project
  'project:deleted': ProjectDeletedEvent
  'project:deletion-cleanup-changed': undefined
  'session:created': SessionUpsertEvent
  'session:updated': SessionUpsertEvent
  'session:deleted': SessionDeletedEvent
  'sessions:flush-aborted': SessionPersistenceFlushAbortedEvent | undefined
  'sessions:flush-request': SessionPersistenceFlushRequest
  'project-files:changed': ProjectFilesChangedEvent
  'permissions:changed': PermissionGrantsChangedEvent
  'literature:changed': LiteratureChangedEvent
  'pdf-annotations:changed': PdfAnnotationsChangedEvent
  'pptx-draft:changed': PptxDraftChangedEvent
  'pdf-annotations:import-progress': PdfNativeAnnotationImportProgress
  'tags:changed': TagsChangedEvent
  'memory:changed': MemoryChangedEvent
  'connectors:approval-request': ConnectorApprovalRequest
  'connectors:approval-settled': string
  'session-secrets:changed': undefined
  'connectors:credential-request': ConnectorCredentialRequest
  'connectors:credential-settled': string
  'skills:conversation-import-request': ConversationSkillImportApprovalRequest
  'skills:conversation-import-settled': string
  'skills:catalog-changed': undefined
  'compute:approval-request': ComputeApprovalRequest
  'compute:approval-settled': string
  'compute:job-updated': JobSummary
  'specialist:catalog-changed': undefined
  'specialist:pending-switch': PendingSwitchBroadcast
  'specialist:handoff-lifecycle-changed': CompletionHandoffLifecycleEvent
  'specialist:handoff-lifecycle': CompletionGateLifecycleEvent
  'settings:connector-runtime-changed': undefined
  'settings:install-log': ClaudeInstallEvent
  'settings:changed': SettingsSnapshot
  'settings:team-notifications-changed': TeamNotificationSnapshot
  'settings:wsl-setup-changed': WslSetupStatus
  'storage:migrate-progress': MigrationProgress
  'reviewer:updated': ReviewUpdateEvent
  'reviewer:suppress-next-auto-review': ReviewSuppressionEvent
  'reviewer:fix-loop-start': ReviewSessionRequest
  'reviewer:fix-loop-end': ReviewSessionRequest
  'remote-access:changed': Record<string, never>
  'locale:changed': LocalePreferenceSnapshot
  'update:status': UpdateStatus
  'update:progress': DownloadProgress
}

export type ApplicationEventChannel = keyof ApplicationEventMap

export type ApplicationEvent<Channel extends ApplicationEventChannel = ApplicationEventChannel> = {
  [CurrentChannel in Channel]: Readonly<{
    channel: CurrentChannel
    payload: ApplicationEventMap[CurrentChannel]
  }>
}[Channel]

export type ApplicationEventListener = (event: ApplicationEvent) => void

export type ApplicationEventPublisher = {
  publish<Channel extends ApplicationEventChannel>(
    channel: Channel,
    payload: ApplicationEventMap[Channel]
  ): void
}

export type ApplicationEventSource = {
  subscribe(listener: ApplicationEventListener): () => void
}

export type ApplicationEvents = ApplicationEventPublisher & ApplicationEventSource

export type ApplicationEventInstaller = (events: ApplicationEvents) => () => void

export type ApplicationEventModule = {
  name: 'application-events'
  capability: ApplicationEvents
  start(): void
  rollback(): void
  dispose(): void
}

// Owns in-process publication order and subscription lifetime. It deliberately knows nothing about
// Electron, WebSocket serialization, public allowlists, or durable state.
export class ApplicationEventHub implements ApplicationEvents {
  private readonly listeners = new Set<ApplicationEventListener>()
  private disposed = false

  publish<Channel extends ApplicationEventChannel>(
    channel: Channel,
    payload: ApplicationEventMap[Channel]
  ): void {
    if (this.disposed) return
    const event = Object.freeze({ channel, payload }) as ApplicationEvent

    // Iterate the live Set deliberately so removing a not-yet-called listener still skips it in the
    // active publication. Isolate subscriber failures because notification delivery cannot roll back
    // an already-committed owner mutation or suppress healthy later projections.
    let failures: unknown[] | undefined
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        if (failures) failures.push(error)
        else failures = [error]
      }
    }
    if (failures) {
      log.warn('Application event subscriber delivery failed (non-fatal)', {
        channel,
        subscriberFailureCount: failures.length,
        ...errorLogFields(
          new AggregateError(failures, 'One or more application event subscribers failed.')
        )
      })
    }
  }

  subscribe(listener: ApplicationEventListener): () => void {
    if (this.disposed) return () => undefined
    this.listeners.add(listener)

    return () => {
      this.listeners.delete(listener)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.listeners.clear()
  }
}

// The runtime registers this module first, so reverse disposal keeps publication and every
// projection alive while later-owned backends emit their final shutdown events.
export const createApplicationEventModule = (
  install: ApplicationEventInstaller
): ApplicationEventModule => {
  const hub = new ApplicationEventHub()
  let uninstall: (() => void) | undefined
  const dispose = (): void => {
    uninstall?.()
    uninstall = undefined
    hub.dispose()
  }

  return {
    name: 'application-events',
    capability: hub,
    start: () => {
      uninstall = install(hub)
    },
    rollback: dispose,
    dispose
  }
}
