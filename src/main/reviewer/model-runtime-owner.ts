import { homedir } from 'node:os'

import {
  createTemporaryReviewerProfile,
  removeRuntimeProfile
} from '../acp/restricted-runtime-profile'
import { AcpRuntime } from '../acp/runtime'
import { composeAcpRuntimeBaseOwners } from '../acp/runtime-base-composition'
import type { AcpRuntimeOptions } from '../acp/runtime-contract'
import { composeAcpRuntimeSessionOwners } from '../acp/runtime-session-composition'
import { releaseResolvedAgentBackendLeases, type ResolvedAgentBackend } from '../agent-framework'
import { nativeCodexSharingKey } from '../agent-framework/codex'
import type {
  AgentBackendResolutionContext,
  ExplicitAgentBackendTarget
} from '../settings/backend-resolver'
import type { ReviewerAcpRuntime } from './acp-runtime'

type CapturedReviewerModel = Readonly<{
  model: string
  fixedTarget?: ExplicitAgentBackendTarget
}>

type OwnedReviewerAcpRuntime = ReviewerAcpRuntime & Pick<AcpRuntime, 'shutdownForQuit'>

type ActiveReviewerRuntime = {
  readonly runtime: OwnedReviewerAcpRuntime
  readonly shareKey?: string
  leases: number
  close: () => Promise<{ reaped: boolean }>
}

const fixedReviewerKey = (backend: ResolvedAgentBackend, model: string): string | undefined => {
  const id = backend.framework?.id
  const bridge = backend.responsesTransportLease
  if (
    backend.sessionOptions ||
    backend.systemPromptAppends?.length ||
    !backend.restrictedLaunchKey ||
    backend.messagesBridgeLease
  )
    return undefined

  const native = nativeCodexSharingKey(backend)
  if (backend.codexSubscriptionTransport && !native) return undefined
  if (id === 'codex') {
    if (
      !native &&
      (backend.modelRoute !== 'codex-bridge' ||
        backend.providerTransportLease ||
        !bridge?.registerReviewerSession ||
        !bridge.unregisterReviewerSession)
    )
      return undefined
  } else {
    if (!backend.providerTransportLease || bridge) return undefined
    if (id === 'opencode') {
      if (
        backend.modelRoute !== 'opencode-openai' ||
        backend.opencodeMajorVersion !== 1 ||
        !backend.opencodeDesktopPlugin ||
        !backend.opencodeUsageApi
      )
        return undefined
    } else if ((id !== 'pi' && id !== 'open-science-agent') || backend.modelRoute !== id) {
      return undefined
    }
  }

  // The resolver fingerprints the upstream configuration before substituting per-launch
  // credentials. A private OpenCode profile path is also unique to one resolution.
  return JSON.stringify([
    id,
    backend.modelRoute,
    backend.restrictedLaunchKey,
    native,
    backend.providerId,
    backend.backendId,
    backend.executablePath,
    backend.proxyEnvironmentMode,
    backend.sessionModel,
    backend.sessionEffort,
    model
  ])
}

type ReviewerModelRuntimeAdmission = Readonly<{
  model: string
  reviewerAcpRuntime?: ReviewerAcpRuntime
  release: () => Promise<void>
}>

type ReviewerModelRuntimeOwnerOptions = Readonly<{
  appVersion: string
  isDataRootHandoffActive?: () => boolean
  captureModel: () => Promise<CapturedReviewerModel>
  resolveTarget: (
    target: ExplicitAgentBackendTarget,
    context: AgentBackendResolutionContext
  ) => Promise<ResolvedAgentBackend>
  createRuntime?: (
    options: AcpRuntimeOptions,
    dedicatedRole?: 'codebuddy-reviewer'
  ) => OwnedReviewerAcpRuntime
}>

const createRuntime: NonNullable<ReviewerModelRuntimeOwnerOptions['createRuntime']> = (
  options,
  dedicatedRole
) => {
  const base = composeAcpRuntimeBaseOwners(options)
  return new AcpRuntime(options, base, composeAcpRuntimeSessionOwners(options, base), dedicatedRole)
}

const unavailableRuntime = (error: unknown): ReviewerAcpRuntime => {
  const detail = error instanceof Error ? error.message : String(error)
  const fail = async (): Promise<never> => {
    throw new Error(`The configured Reviewer model is unavailable: ${detail}`)
  }
  return Object.freeze({
    buildReviewerSession: fail,
    disposeReviewerSession: () => ({
      rejectedToolCalls: 0,
      reviewerBridgeScoped: undefined
    }),
    sendPrompt: fail,
    sendApplicationPrompt: fail
  })
}

class ReviewerModelRuntimeOwner {
  private readonly runtimeFactory: NonNullable<ReviewerModelRuntimeOwnerOptions['createRuntime']>
  private readonly activeRuntimes = new Set<ActiveReviewerRuntime>()
  private readonly pendingProfileRemovals = new Set<string>()
  private readonly activeSharedRuntimeAdmissions = new Set<object>()
  private readonly pendingAdmissions = new Set<Promise<void>>()
  private updateGatePromise: Promise<{ reaped: boolean }> | undefined
  private shuttingDown = false

  constructor(private readonly options: ReviewerModelRuntimeOwnerOptions) {
    this.runtimeFactory = options.createRuntime ?? createRuntime
  }

  admit(): Promise<ReviewerModelRuntimeAdmission> {
    if (this.options.isDataRootHandoffActive?.()) {
      return Promise.reject(
        new Error(
          'Reviewer cannot start while Open-Science is moving data. Retry after it finishes.'
        )
      )
    }
    if (this.updateGatePromise) {
      return Promise.reject(
        new Error(
          'Reviewer cannot start while an update is preparing to install. Retry if the update does not proceed.'
        )
      )
    }
    const admission = this.admitOwned()
    const settled = admission.then(
      () => undefined,
      () => undefined
    )
    this.pendingAdmissions.add(settled)
    void settled.finally(() => this.pendingAdmissions.delete(settled))
    return admission
  }

  hasActiveWork(): boolean {
    // A failed reap is still owned for the shutdown gate. Reporting that
    // retired runtime as work would prevent the preflight from reaching it.
    return (
      [...this.activeRuntimes].some((active) => active.leases > 0) ||
      this.activeSharedRuntimeAdmissions.size > 0 ||
      this.pendingAdmissions.size > 0
    )
  }

  // These profiles never acquired a runtime. Live profiles remain owned by
  // activeRuntimes until their process trees have been reaped.
  private async discardProfile(profile: string | undefined): Promise<void> {
    if (!profile) return
    this.pendingProfileRemovals.add(profile)
    try {
      await removeRuntimeProfile(profile, 4)
      this.pendingProfileRemovals.delete(profile)
    } catch {
      // Keep the path for the next gate without masking the admission outcome.
    }
  }

  private async admitOwned(): Promise<ReviewerModelRuntimeAdmission> {
    if (this.shuttingDown) throw new Error('Reviewer model runtime is shutting down.')
    const captured = await this.options.captureModel()
    if (this.shuttingDown) throw new Error('Reviewer model runtime is shutting down.')
    if (!captured.fixedTarget) {
      const admission = Object.freeze({})
      this.activeSharedRuntimeAdmissions.add(admission)
      return Object.freeze({
        model: captured.model,
        release: async () => {
          this.activeSharedRuntimeAdmissions.delete(admission)
        }
      })
    }

    const target = captured.fixedTarget
    let backend: ResolvedAgentBackend
    let profile: string | undefined
    try {
      // Resolution writes opencode.json or CodeBuddy's models.json before ACP
      // startup. Allocate private paths before concurrent resolutions can collide.
      if (target.frameworkId === 'opencode' || target.frameworkId === 'codebuddy') {
        profile = await createTemporaryReviewerProfile()
      }
      backend = await this.options.resolveTarget(target, {
        ...(profile && target.frameworkId === 'opencode'
          ? { opencodeProfile: { root: profile } }
          : {}),
        ...(profile && target.frameworkId === 'codebuddy'
          ? { codeBuddyReviewerProfile: profile }
          : {}),
        forcedSkillIds: [],
        systemPromptAppends: [],
        includeSkillAndConnectorContext: false
      })
    } catch (error) {
      await this.discardProfile(profile)
      if (this.shuttingDown) throw new Error('Reviewer model runtime is shutting down.')
      return Object.freeze({
        model: captured.model,
        reviewerAcpRuntime: unavailableRuntime(error),
        release: async () => undefined
      })
    }
    const discard = async (): Promise<void> => {
      await releaseResolvedAgentBackendLeases(backend)
      await this.discardProfile(profile)
    }
    if (this.shuttingDown) {
      await discard()
      throw new Error('Reviewer model runtime is shutting down.')
    }

    let shareKey = fixedReviewerKey(backend, captured.model)
    if (shareKey) {
      for (const active of this.activeRuntimes) {
        if (active.shareKey !== shareKey) continue
        // Pin the live connection before yielding to dispose of the redundant bridge.
        const admission = this.acquire(active, captured.model)
        try {
          await discard()
          if (this.shuttingDown) throw new Error('Reviewer model runtime is shutting down.')
        } catch (error) {
          await admission.release()
          throw error
        }
        return admission
      }
    }

    let claimed = false
    let runtime: OwnedReviewerAcpRuntime
    try {
      runtime = this.runtimeFactory(
        {
          appVersion: this.options.appVersion,
          defaultCwd: homedir(),
          callbacks: {
            onStateChanged: ({ status }) => {
              if (status === 'error' || status === 'closed') shareKey = undefined
            }
          },
          resolveBackend: () => {
            if (claimed) {
              throw new Error('The admitted Reviewer backend connection is no longer available.')
            }
            claimed = true
            return backend
          }
        },
        target.frameworkId === 'codebuddy' ? 'codebuddy-reviewer' : undefined
      )
    } catch (error) {
      await discard()
      throw error
    }

    let closePromise: Promise<{ reaped: boolean }> | undefined
    let reaped = false
    const active: ActiveReviewerRuntime = {
      runtime,
      leases: 0,
      get shareKey() {
        return shareKey
      },
      close: () => {
        shareKey = undefined
        if (closePromise) return closePromise
        const closing = (async () => {
          try {
            if (!reaped) reaped = (await runtime.shutdownForQuit()).reaped
          } finally {
            if (!claimed) await releaseResolvedAgentBackendLeases(backend)
          }
          if (reaped) {
            if (profile) await removeRuntimeProfile(profile, 4)
            this.activeRuntimes.delete(active)
          }
          return { reaped }
        })()
        closePromise = closing
        // A failed reap or a lingering Windows file lock remains owned for the next gate.
        void closing.then(
          ({ reaped }) => {
            if (!reaped) closePromise = undefined
          },
          () => {
            closePromise = undefined
          }
        )
        return closing
      }
    }
    this.activeRuntimes.add(active)
    return this.acquire(active, captured.model)
  }

  private acquire(active: ActiveReviewerRuntime, model: string): ReviewerModelRuntimeAdmission {
    active.leases++
    let release: Promise<void> | undefined
    return Object.freeze({
      model,
      reviewerAcpRuntime: active.runtime,
      release: () => (release ??= this.release(active))
    })
  }

  private async release(active: ActiveReviewerRuntime): Promise<void> {
    if (--active.leases > 0 || !this.activeRuntimes.has(active)) return
    await active.close()
  }

  shutdownForUpdateGate(): Promise<{ reaped: boolean }> {
    if (this.shuttingDown) return this.shutdown()
    if (this.updateGatePromise) return this.updateGatePromise

    const gate = this.closeActiveRuntimes()
    this.updateGatePromise = gate
    void gate.finally(() => {
      if (this.updateGatePromise === gate) this.updateGatePromise = undefined
    })
    return gate
  }

  async shutdown(): Promise<{ reaped: boolean }> {
    this.shuttingDown = true
    const updateGateOutcome = await this.updateGatePromise
    const activeOutcome = await this.closeActiveRuntimes()
    return {
      reaped: (updateGateOutcome?.reaped ?? true) && activeOutcome.reaped
    }
  }

  private async closeActiveRuntimes(): Promise<{ reaped: boolean }> {
    await Promise.all([...this.pendingAdmissions])
    const runtimes = [...this.activeRuntimes]
    const [outcomes] = await Promise.all([
      Promise.allSettled(runtimes.map((runtime) => runtime.close())),
      Promise.all([...this.pendingProfileRemovals].map((profile) => this.discardProfile(profile)))
    ])
    return {
      reaped:
        this.pendingProfileRemovals.size === 0 &&
        outcomes.every((outcome) => outcome.status === 'fulfilled' && outcome.value.reaped === true)
    }
  }
}

export { ReviewerModelRuntimeOwner }
export type {
  CapturedReviewerModel,
  ReviewerModelRuntimeAdmission,
  ReviewerModelRuntimeOwnerOptions
}
