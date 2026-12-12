import { createHash, randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { AcpCreateSessionResponse } from '../../shared/acp'
import { AgentMcpHttpHost } from '../acp/mcp-http-host'
import type { AcpRuntimeOptions } from '../acp/runtime-contract'
import { freshSessionAttachment } from '../acp/session-agent-target'
import { SIDE_CHAT_SESSION_CAPABILITY_POLICY } from '../acp/session-capability-owner'
import type { ResolvedAgentBackend } from '../agent-framework'
import { releaseResolvedAgentBackendLeases } from '../agent-framework/resolved-agent-backend-leases'
import type { AcpRuntime } from '../acp/runtime'

export type SideChatRuntimePort = Pick<
  AcpRuntime,
  | 'createSession'
  | 'resumeSession'
  | 'sendPrompt'
  | 'cancelPrompt'
  | 'deleteSession'
  | 'respondToPermission'
  | 'requestProviderReconnect'
  | 'shutdownForQuit'
> &
  Partial<Pick<AcpRuntime, 'sideChatSessionForRoute'>> & { isRetired?: () => boolean }

type Client = Pick<AcpRuntimeOptions, 'callbacks' | 'auxiliaryUsage' | 'sideChat'>
type RuntimeFactory = (options: AcpRuntimeOptions) => SideChatRuntimePort
type Prepare = (backend: ResolvedAgentBackend, root: string) => Promise<ResolvedAgentBackend>

// The resolver advertises the desktop plugin only for the tested OpenCode 1.19.5.
// Retain the restricted native MCP surface. Never install the primary Session plugins here.
export const canShareSideChat = (backend: ResolvedAgentBackend): boolean =>
  backend.framework.id === 'opencode' &&
  backend.opencodeMajorVersion === 1 &&
  Boolean(backend.opencodeDesktopPlugin && backend.opencodeUsageApi) &&
  (!backend.providerTransportLease || Boolean(backend.opencodeRestrictedLaunchKey)) &&
  !backend.responsesTransportLease &&
  !backend.messagesBridgeLease

// A managed bridge embeds its per-launch address and token into the environment
// and generated config. Its launch key covers the inputs to both. For direct
// providers retain the full configuration except the ephemeral usage listener.
const keyFor = (projectId: string, backend: ResolvedAgentBackend): string => {
  const args = backend.args ?? []
  const bridged = Boolean(backend.opencodeRestrictedLaunchKey)
  const port = new URL(backend.opencodeUsageApi!.baseUrl).port
  return createHash('sha256')
    .update(
      JSON.stringify({
        projectId,
        ...backend,
        framework: backend.framework.id,
        providerTransportLease: undefined,
        opencodeUsageApi: undefined,
        args: args.map((arg, i) => (args[i - 1] === '--port' && arg === port ? '<port>' : arg)),
        opencodeConfigFiles: bridged ? undefined : backend.opencodeConfigFiles,
        env: bridged ? undefined : { ...backend.env, OPENCODE_SERVER_PASSWORD: undefined }
      })
    )
    .digest('hex')
}

class SharedSideChatProcess {
  private readonly sessions = new Map<string, Client>()
  private readonly runtime: SideChatRuntimePort
  private pendingBackend?: ResolvedAgentBackend
  private leases = 0
  private closing?: Promise<{ reaped: boolean }>
  private failed = false
  retired = false

  constructor(
    readonly root: string,
    appVersion: string,
    backend: ResolvedAgentBackend,
    createRuntime: RuntimeFactory,
    prepare: Prepare,
    private readonly remove: () => void,
    private readonly disposed: () => void
  ) {
    this.pendingBackend = backend
    this.runtime = createRuntime({
      appVersion,
      defaultCwd: root,
      sessionCapabilityPolicy: SIDE_CHAT_SESSION_CAPABILITY_POLICY,
      mcpHttpHost: new AgentMcpHttpHost(),
      resolveBackend: async () => {
        const pending = this.pendingBackend
        if (!pending) throw new Error('Side chat connection has expired.')
        this.pendingBackend = undefined
        try {
          return await prepare(pending, root)
        } catch (error) {
          await releaseResolvedAgentBackendLeases(pending)
          throw error
        }
      },
      callbacks: {
        onEvent: (event) => {
          if (event.sessionId) this.sessions.get(event.sessionId)?.callbacks?.onEvent?.(event)
        },
        onProviderPromptAccepted: (id) =>
          this.sessions.get(id)?.callbacks?.onProviderPromptAccepted?.(id),
        onPermissionRequest: (request) => {
          const handler = this.sessions.get(request.sessionId)?.callbacks?.onPermissionRequest
          if (handler) handler(request)
          else
            void this.runtime
              .respondToPermission({ requestId: request.requestId, cancelled: true })
              .catch(() => undefined)
        },
        onStateChanged: (state) => {
          if (this.failed || (state.status !== 'error' && state.status !== 'closed')) return
          this.failed = true
          this.retire()
          for (const client of [...this.sessions.values()])
            client.callbacks?.onStateChanged?.(state)
        }
      },
      auxiliaryUsage: {
        projectIdForSession: async (id) =>
          this.sessions.get(id)?.auxiliaryUsage?.projectIdForSession(id),
        record: async (record) =>
          this.sessions.get(record.sessionId)?.auxiliaryUsage?.record(record)
      },
      sideChat: {
        sendMessage: async (route, input) => {
          const id = this.runtime.sideChatSessionForRoute?.(route)
          const sender = id && this.sessions.get(id)?.sideChat
          if (!sender || this.failed) throw new Error('Side chat sender is no longer active.')
          return sender.sendMessage(route, input)
        }
      }
    })
  }

  private retire(): void {
    this.retired = true
    this.remove()
  }

  // Reserve synchronously, before either startup awaits ACP. Pending admissions also
  // pin the process when a sibling closes or fails to create its Session.
  acquire(client: Client): SideChatRuntimePort {
    this.leases++
    let sessionId: string | undefined
    let released = false
    let last = false
    const runtime = this.runtime
    const bind = (response: AcpCreateSessionResponse): AcpCreateSessionResponse => {
      if (this.failed || released || this.sessions.has(response.sessionId))
        throw new Error('Side chat Session could not be attached.')
      sessionId = response.sessionId
      this.sessions.set(sessionId, client)
      return response
    }
    return {
      isRetired: () => this.retired,
      createSession: async (request) => bind(await runtime.createSession(request)),
      // The previous private profile may already have been reaped. The existing
      // contextReset path replays the parent snapshot and this chat's transcript.
      resumeSession: async (request) => {
        const fresh = { ...request, [freshSessionAttachment]: true }
        return bind(await runtime.resumeSession(fresh))
      },
      sendPrompt: (request) => runtime.sendPrompt(request),
      cancelPrompt: (request) => runtime.cancelPrompt(request),
      respondToPermission: (request) => runtime.respondToPermission(request),
      requestProviderReconnect: async () => this.retire(),
      deleteSession: async (request) => {
        const result = await runtime.deleteSession(request)
        this.sessions.delete(request.sessionId)
        sessionId = undefined
        return result
      },
      shutdownForQuit: async () => {
        if (!released) {
          released = true
          if (sessionId) this.sessions.delete(sessionId)
          // A suspension has no explicit delete step. Keep the lease until cleanup
          // finishes, so another concurrent release cannot tear down the connection.
          if (this.leases > 1 && sessionId && !this.failed) {
            await runtime.deleteSession({ sessionId }).catch(() => this.retire())
          }
          last = --this.leases === 0
          if (last) this.retire()
        }
        return last ? this.close() : { reaped: true }
      }
    }
  }

  async retryCleanup(): Promise<void> {
    if (this.leases === 0 && !(await this.close()).reaped)
      throw new Error('Side chat process tree was not reaped.')
  }

  private close(): Promise<{ reaped: boolean }> {
    if (this.closing) return this.closing
    const closing = (async () => {
      const result = await this.runtime.shutdownForQuit()
      if (this.pendingBackend) {
        await releaseResolvedAgentBackendLeases(this.pendingBackend)
        this.pendingBackend = undefined
      }
      if (result.reaped) {
        await rm(this.root, { recursive: true, force: true })
        this.disposed()
      }
      return result
    })()
    this.closing = closing
    void closing.then(
      (result) => {
        if (!result.reaped) this.closing = undefined
      },
      () => {
        this.closing = undefined
      }
    )
    return closing
  }
}

export class SideChatOpenCodePool {
  private readonly current = new Map<string, SharedSideChatProcess>()
  // Retired processes still own their directories until reaping succeeds.
  private readonly owned = new Map<string, SharedSideChatProcess>()

  constructor(
    private readonly root: string,
    private readonly appVersion: string,
    private readonly createRuntime: RuntimeFactory,
    private readonly prepare: Prepare
  ) {}

  owns(directory: string): boolean {
    return this.owned.has(directory)
  }

  retryCleanup(): Promise<void>[] {
    return [...this.owned.values()].map((entry) => entry.retryCleanup())
  }

  async acquire(
    projectId: string,
    backend: ResolvedAgentBackend,
    client: Client
  ): Promise<SideChatRuntimePort> {
    const key = keyFor(projectId, backend)
    const existing = this.current.get(key)
    if (existing) {
      const lease = existing.acquire(client)
      await releaseResolvedAgentBackendLeases(backend)
      return lease
    }
    const root = join(this.root, 'chat-runtime-' + randomUUID())
    const entry = new SharedSideChatProcess(
      root,
      this.appVersion,
      backend,
      this.createRuntime,
      this.prepare,
      () => {
        if (this.current.get(key) === entry) this.current.delete(key)
      },
      () => this.owned.delete(root)
    )
    this.owned.set(root, entry)
    this.current.set(key, entry)
    return entry.acquire(client)
  }
}
