import type { AcpRuntimeEvent } from '../../shared/acp'
import type { AcpPermissionRequest } from '../../shared/acp-permission-contract'
import type { NotebookExecutionIntent } from '../notebook/execution-intent'
import type { NotebookRpcConnection } from '../notebook/mcp-server'

export type SessionRuntimeCallbacks = {
  onEvent?: (event: AcpRuntimeEvent) => void
  onPermissionRequest?: (request: AcpPermissionRequest) => void
  onPromptStarted?: (sessionId: string, turnToken: string, promptAttemptId?: string) => void
  // The provider accepted the request and produced its first update or terminal response.
  onProviderPromptAccepted?: (sessionId: string, promptAttemptId?: string) => void
  onPromptEnded?: (sessionId: string, turnToken: string) => void
}

/**
 * Everything a delegated Attempt needs that the Agent runtime cannot share between Sessions.
 *
 * One runtime owns one provider process and can host many Sessions (the app already runs every
 * root Session that way). Delegated Attempts were kept out of it because their notebook route,
 * artifact handoff file, permission scope and event listeners belong to the Attempt, not to the
 * process. Passing them per Session lets several Attempts share one framework process while each
 * keeps its own isolation.
 */
export type DelegateNotebookConnection = NotebookRpcConnection & {
  refreshExecutionIntent?(intent: NotebookExecutionIntent): Promise<NotebookRpcConnection>
}

export type DelegateSessionContext = Readonly<{
  notebook: DelegateNotebookConnection
  /** Handoff file owned by this Attempt's artifact turn. */
  artifactCurrentRunFile?: string
  /** Permission grants resolve against the Attempt, not the originating app Session. */
  permissionGrant: Readonly<{ projectId: string; sessionId: string }>
  /** Events for this Attempt's listeners; the shared runtime dispatches by provider Session id. */
  callbacks?: SessionRuntimeCallbacks
}>

/**
 * Session-scoped delegate context for one shared runtime. Registration happens as soon as the
 * provider Session is published, so late lookups (events, permissions, artifacts) are keyed by the
 * provider Session id the runtime itself generates.
 */
export class DelegateSessionRegistry {
  private readonly contexts = new Map<string, DelegateSessionContext>()

  register(sessionId: string, context: DelegateSessionContext): void {
    this.contexts.set(sessionId, context)
  }

  lookup(sessionId: string): DelegateSessionContext | undefined {
    return this.contexts.get(sessionId)
  }

  release(sessionId: string): void {
    this.contexts.delete(sessionId)
  }

  clear(): void {
    this.contexts.clear()
  }
}
