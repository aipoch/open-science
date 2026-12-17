import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createLogger } from '@aipoch/diagnostics/node'
import { releaseResolvedAgentBackendLeases } from '../agent-framework/resolved-agent-backend-leases'
import type { ResolvedAgentBackend } from '../agent-framework/types'
import { nativeCodexSharingKey } from '../agent-framework/codex'
import { RestrictedInferenceError } from './restricted-inference-contract'
import {
  prepareRestrictedBackend,
  type RestrictedRuntimeProfile
} from './restricted-runtime-profile'
import type { AcpRuntimeCallbacks, AcpRuntimeOptions } from './runtime-contract'
import { AcpRuntime } from './runtime'
import { composeAcpRuntimeBaseOwners } from './runtime-base-composition'
import { composeAcpRuntimeSessionOwners } from './runtime-session-composition'

const log = createLogger('restricted-inference-pool')
const IDLE_MS = 60_000
// Match the ACP idle connection budget. A model switch creates a distinct
// process and bridge even if there are no outstanding prompts.
const MAX_IDLE_ENTRIES = 2
// Continuous batches never reach the idle timeout. Stop admitting work to a
// long-lived process without cancelling any of its outstanding Sessions.
const MAX_COMPLETED_SESSIONS = 256
const STALE_PROFILE_AGE_MS = 24 * 60 * 60 * 1000

export async function sweepStaleRestrictedProfiles(root: string, now = Date.now): Promise<void> {
  await mkdir(root, { recursive: true })
  const entries = await readdir(root, { withFileTypes: true })
  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.isDirectory() || !entry.name.startsWith('job-')) return
      const path = join(root, entry.name)
      const info = await stat(path).catch(() => undefined)
      if (info && now() - info.mtimeMs >= STALE_PROFILE_AGE_MS)
        await rm(path, { recursive: true, force: true }).catch(() => undefined)
    })
  )
}

export type RestrictedInferenceRuntime = Pick<
  AcpRuntime,
  'cancelPrompt' | 'createSession' | 'respondToPermission' | 'sendPrompt' | 'shutdownForQuit'
>
type Runtime = RestrictedInferenceRuntime & Pick<AcpRuntime, 'deleteSession'>
type Lease = RestrictedInferenceRuntime & {
  finishToolLessSession: (sessionId: string) => boolean
}
type Factory = (options: AcpRuntimeOptions) => Runtime
type Outcome = { reaped: boolean }

export const createRestrictedRuntime: Factory = (options) => {
  const base = composeAcpRuntimeBaseOwners(options)
  return new AcpRuntime(options, base, composeAcpRuntimeSessionOwners(options, base))
}

type Client = {
  callbacks: AcpRuntimeCallbacks
  stop: (error: Error) => void
}

class Entry {
  private readonly runtime: Runtime
  private readonly sessions = new Map<string, Client>()
  private readonly clients = new Set<Client>()
  private pending?: ResolvedAgentBackend
  private readonly profileRoot: string
  private readonly usesDiskProfile: boolean
  private readonly concurrentOnly: boolean
  private readonly codex: boolean
  private readonly bridge: ResolvedAgentBackend['responsesTransportLease']
  private readonly guardedSessions = new Set<string>()
  private completed = 0
  private timer?: ReturnType<typeof setTimeout>
  private closing?: Promise<Outcome>
  private retired = false

  constructor(
    backend: ResolvedAgentBackend,
    profile: RestrictedRuntimeProfile,
    root: string,
    appVersion: string,
    factory: Factory,
    private readonly onIdle: () => void,
    private readonly remove: () => void,
    private readonly disposed: (profileRoot?: string) => Promise<void>
  ) {
    // The process profile outlives each caller's disposable workspace.
    this.profileRoot = join(root, 'job-' + randomUUID())
    this.usesDiskProfile = backend.framework.id !== 'open-science-agent'
    this.codex = backend.framework.id === 'codex'
    this.concurrentOnly = this.codex || backend.framework.id === 'opencode'
    this.bridge = backend.responsesTransportLease
    this.pending = backend
    this.runtime = factory({
      appVersion,
      defaultCwd: root,
      separateProviderNotices: true,
      recoverOutputTruncation: true,
      sessionCapabilityPolicy: { role: 'restricted-inference', delegation: 'denied' },
      resolveBackend: async () => {
        const pending = this.pending
        if (!pending) throw new Error('Restricted inference connection expired.')
        this.pending = undefined
        try {
          const prepared = await prepareRestrictedBackend(pending, this.profileRoot, {
            ...profile,
            disableOpenCodeAutoTitle: true
          })
          return { ...prepared, systemPromptAppends: [] }
        } catch (error) {
          await releaseResolvedAgentBackendLeases(pending)
          throw error
        }
      },
      onInferenceCancelTimeout: (id) => {
        // An unresponsive Session must not disconnect a healthy sibling. Quarantine
        // this generation until the last sibling releases it.
        this.retire()
        this.sessions
          .get(id)
          ?.stop(new RestrictedInferenceError('cancelled', 'Inference cancellation timed out.'))
      },
      callbacks: {
        onEvent: (event) => {
          if (event.sessionId) this.sessions.get(event.sessionId)?.callbacks.onEvent?.(event)
        },
        onPermissionRequest: (request) => {
          const handler = this.sessions.get(request.sessionId)?.callbacks.onPermissionRequest
          if (handler) handler(request)
          else
            void this.runtime
              .respondToPermission({ requestId: request.requestId, cancelled: true })
              .catch(() => undefined)
        },
        onStateChanged: (state) => {
          if (state.status !== 'error' && state.status !== 'closed') return
          this.retire()
          for (const client of this.clients)
            client.stop(new Error('Restricted inference connection lost.'))
          if (!this.clients.size && !this.closing) this.closeInBackground()
        }
      }
    })
  }

  private retire(): void {
    this.retired = true
    this.remove()
    clearTimeout(this.timer)
  }

  get idle(): boolean {
    return !this.retired && this.clients.size === 0
  }

  // Pin before awaiting session/new, including concurrent cold starts.
  acquire(callbacks: AcpRuntimeCallbacks, instructions: string): Lease {
    clearTimeout(this.timer)
    const stopped = Promise.withResolvers<never>()
    let failure: Error | undefined
    const client: Client = {
      callbacks,
      stop: (error) => {
        failure = error
        stopped.reject(error)
      }
    }
    this.clients.add(client)
    // A shutdown may land between creation and the first prompt.
    void stopped.promise.catch(() => undefined)
    let id: string | undefined
    let releasing: Promise<Outcome> | undefined
    const release = async (): Promise<Outcome> => {
      // OpenCode closes Sessions in SQLite and Codex archives rollouts. Never
      // admit another job after the first release, or keep these profiles idle.
      if (this.concurrentOnly) this.retire()
      if (id) this.sessions.delete(id)
      if (!id) {
        this.retire()
        client.stop(new RestrictedInferenceError('cancelled', 'Inference startup interrupted.'))
      } else if (!failure && !this.closing) {
        await this.runtime.deleteSession({ sessionId: id }).catch(() => this.retire())
      }
      this.clients.delete(client)
      if (++this.completed === MAX_COMPLETED_SESSIONS) this.retire()
      if (this.clients.size === 0) {
        if (this.retired) return this.close()
        this.timer = setTimeout(() => this.closeInBackground(), IDLE_MS)
        this.timer.unref()
        this.onIdle()
      }
      return { reaped: false }
    }
    return {
      createSession: async (request) => {
        if (failure) throw failure
        // Codex can hold a Windows cwd handle until the process exits. Keep
        // each cwd isolated, but delete it along with the process profile.
        if (this.codex) {
          const cwd = join(this.profileRoot, randomUUID())
          mkdirSync(cwd, { recursive: true, mode: 0o700 })
          request = { ...request, cwd }
        }
        const created = await Promise.race([
          this.runtime.createSession(request, undefined, undefined, instructions),
          stopped.promise
        ])
        if (failure) throw failure
        if (this.sessions.has(created.sessionId)) throw new Error('Duplicate inference Session.')
        id = created.sessionId
        this.sessions.set(id, client)
        if (this.bridge) {
          this.bridge.registerToolLessSession!(id)
          this.guardedSessions.add(id)
        }
        return created
      },
      sendPrompt: async (request) => {
        if (failure) throw failure
        return Promise.race([this.runtime.sendPrompt(request), stopped.promise])
      },
      finishToolLessSession: (sessionId) => {
        if (!this.bridge) return true
        // Check the bridge actually used by the process, never the redundant
        // lease released when this caller joined the pool.
        if (sessionId !== id || !this.guardedSessions.delete(sessionId)) return false
        return this.bridge.unregisterToolLessSession!(sessionId)
      },
      respondToPermission: (request) => this.runtime.respondToPermission(request),
      cancelPrompt: (request) => this.runtime.cancelPrompt(request),
      shutdownForQuit: () => (releasing ??= release())
    }
  }

  closeInBackground(): void {
    void this.close().then(({ reaped }) => {
      if (!reaped) log.warn('Restricted inference process cleanup was not confirmed')
    })
  }

  close(): Promise<Outcome> {
    if (this.closing) return this.closing
    this.retire()
    for (const client of this.clients) client.stop(new Error('Restricted inference stopped.'))
    this.closing = Promise.resolve().then(async () => {
      const result = await this.runtime.shutdownForQuit().catch(() => ({ reaped: false }))
      if (this.pending) await releaseResolvedAgentBackendLeases(this.pending)
      this.pending = undefined
      if (result.reaped) {
        // A cancelled provider may still retry until it exits. Keep the bridge
        // tool-less for every Session on that process until reaping is confirmed.
        for (const id of this.guardedSessions) this.bridge?.unregisterToolLessSession?.(id)
        this.guardedSessions.clear()
        await this.disposed(this.usesDiskProfile ? this.profileRoot : undefined)
      } else this.closing = undefined
      return result
    })
    return this.closing
  }
}

export class RestrictedInferencePool {
  private readonly root: string
  private readonly entries = new Map<string, Entry>()
  private readonly owned = new Set<Entry>()
  // A Windows lock can outlive its process. Retain only the private path for
  // another attempt at the gate, without pinning the runtime or its credentials.
  private readonly pendingProfileRemovals = new Set<string>()
  private readonly releases = new Set<Promise<void>>()
  private draining?: Promise<Outcome>
  private generation = 0
  private stopped = false

  constructor(
    configRoot: string,
    private readonly appVersion: string,
    private readonly factory: Factory = createRestrictedRuntime
  ) {
    this.root = join(configRoot, 'runtime-support', 'restricted-inference')
  }

  sweepStaleProfiles(): Promise<void> {
    return sweepStaleRestrictedProfiles(this.root)
  }

  private trackRelease(release: Promise<void>): void {
    this.releases.add(release)
    void release.then(() => this.releases.delete(release))
  }

  private async removeProfile(path: string): Promise<boolean> {
    try {
      await rm(path, { recursive: true, force: true })
      return true
    } catch {
      return false
    }
  }

  private async retryProfileRemoval(path: string): Promise<void> {
    // Bound retries across the whole tree. Recursive rm with maxRetries can
    // repeat the backoff at every level when Windows holds one nested file.
    for (const ms of [100, 200, 300]) {
      await delay(ms)
      if (await this.removeProfile(path)) return
    }
    this.pendingProfileRemovals.add(path)
    log.warn('Restricted inference profile cleanup deferred')
  }

  private retainIdle(key: string, entry: Entry): void {
    // Use release order, not creation order. No await between checking idle
    // and retiring the oldest entry, so a new admission cannot race eviction.
    if (this.entries.get(key) !== entry) return
    this.entries.delete(key)
    this.entries.set(key, entry)
    if (this.entries.size <= MAX_IDLE_ENTRIES) return
    const idle = [...this.entries.values()].filter((candidate) => candidate.idle)
    if (idle.length > MAX_IDLE_ENTRIES) idle[0].closeInBackground()
  }

  // Capture before resolving the provider. An update may finish while the resolver
  // is awaiting credentials, and the old request must not restart the process.
  admissionGeneration(): number {
    if (this.stopped || this.draining)
      throw new Error('Restricted inference pool is shutting down.')
    return this.generation
  }

  acquire(
    backend: ResolvedAgentBackend,
    callbacks: AcpRuntimeCallbacks,
    task: RestrictedRuntimeProfile,
    generation = this.generation
  ): Lease | undefined {
    // The resolver hashes the complete provider target, configuration revision,
    // effort and protocol before issuing the per-connection loopback credential.
    if (!backend.restrictedLaunchKey || backend.messagesBridgeLease) return
    const id = backend.framework.id
    const bridge = backend.responsesTransportLease
    const native = nativeCodexSharingKey(backend)
    if (id === 'codex') {
      if (
        !native &&
        (backend.providerTransportLease ||
          backend.codexSubscriptionTransport ||
          !bridge?.registerToolLessSession ||
          !bridge.unregisterToolLessSession)
      )
        return
    } else {
      if (!backend.providerTransportLease || bridge) return
      if (id === 'opencode') {
        if (
          backend.opencodeMajorVersion !== 1 ||
          !backend.opencodeDesktopPlugin ||
          !backend.opencodeUsageApi
        )
          return
      } else if (id !== 'open-science-agent' && id !== 'pi') return
    }
    if (generation !== this.admissionGeneration())
      throw new RestrictedInferenceError(
        'cancelled',
        'Restricted inference was superseded by an update.'
      )
    // OpenCode selects a process-wide agent. These two tasks carry their
    // instructions on session/new and need the same tool-less launch.
    const sharedRole =
      id === 'opencode' &&
      (task.agentName === 'Session details' || task.agentName === 'open-science-host-llm') &&
      !task.taskOnly &&
      task.steps === undefined &&
      task.openCodePermissions['*'] === 'deny' &&
      Object.keys(task.openCodePermissions).length === 1
    const profile = sharedRole
      ? {
          ...task,
          agentName: 'open-science-inference',
          description: 'One-shot inference without tools.'
        }
      : task
    // Codex task-only mode reads an instructions file, so different file
    // contents must never share a process.
    const fileInstructions = id === 'codex' && profile.taskOnly
    const instructions = fileInstructions ? '' : profile.systemPrompt
    const key = JSON.stringify([
      id,
      backend.restrictedLaunchKey,
      native,
      backend.executablePath,
      backend.modelRoute,
      backend.proxyEnvironmentMode,
      backend.sessionModel,
      backend.sessionEffort,
      id === 'opencode'
        ? [
            backend.opencodeDesktopPlugin,
            sharedRole ? null : profile.agentName,
            sharedRole ? null : profile.description,
            !!profile.taskOnly,
            profile.openCodePermissions,
            profile.steps
          ]
        : null,
      fileInstructions ? createHash('sha256').update(profile.systemPrompt).digest('hex') : null
    ])
    const existing = this.entries.get(key)
    if (existing) {
      // A fresh resolution supplied a redundant bridge. The process keeps its original bridge.
      this.trackRelease(releaseResolvedAgentBackendLeases(backend))
      return existing.acquire(callbacks, instructions)
    }
    const entry: Entry = new Entry(
      backend,
      { ...profile, systemPrompt: fileInstructions ? profile.systemPrompt : '' },
      this.root,
      this.appVersion,
      this.factory,
      () => this.retainIdle(key, entry),
      () => {
        if (this.entries.get(key) === entry) this.entries.delete(key)
      },
      async (profileRoot) => {
        if (profileRoot && !(await this.removeProfile(profileRoot))) {
          this.trackRelease(this.retryProfileRemoval(profileRoot))
        }
        this.owned.delete(entry)
      }
    )
    this.entries.set(key, entry)
    this.owned.add(entry)
    return entry.acquire(callbacks, instructions)
  }

  shutdownForUpdateGate(): Promise<Outcome> {
    if (this.draining) return this.draining
    this.generation++
    this.draining = Promise.all([...this.owned].map((entry) => entry.close()))
      .then(async (results) => {
        // Closing an entry can itself schedule a profile retry.
        await Promise.all(this.releases)
        await Promise.all(
          [...this.pendingProfileRemovals].map(async (path) => {
            if (await this.removeProfile(path)) this.pendingProfileRemovals.delete(path)
          })
        )
        return {
          reaped: this.pendingProfileRemovals.size === 0 && results.every((result) => result.reaped)
        }
      })
      .finally(() => {
        this.draining = undefined
      })
    return this.draining
  }

  shutdown(): Promise<Outcome> {
    this.stopped = true
    return this.shutdownForUpdateGate()
  }
}
