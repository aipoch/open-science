import { mkdir, mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { createLogger } from '@aipoch/diagnostics/node'
import {
  extractRestrictedInferenceUsage,
  RestrictedInferenceError,
  type RestrictedInferenceClient,
  type RestrictedInferenceResult,
  type RestrictedInferenceRunInput
} from './restricted-inference-contract'

import { type AcpRuntimeEvent } from '../../shared/acp'
import type { AcpTurnTokenUsage } from '../../shared/acp-usage-contract'
import { isCodexSubscriptionProviderId } from '../../shared/settings-runtime'
import type { ResolvedAgentBackend } from '../agent-framework/types'
import { releaseResolvedAgentBackendLeases } from '../agent-framework/resolved-agent-backend-leases'
import type { ExplicitAgentBackendTarget } from '../settings/backend-target'
import { prepareRestrictedBackend, removeRuntimeProfile } from './restricted-runtime-profile'
import {
  createRestrictedRuntime,
  sweepStaleRestrictedProfiles,
  type RestrictedInferencePool,
  type RestrictedInferenceRuntime
} from './restricted-inference-pool'
import type { AcpRuntimeCallbacks, AcpRuntimeOptions } from './runtime-contract'
import { extractProviderPromptFailure } from './provider-session-notice'

const DEFAULT_OUTPUT_LIMIT_BYTES = 256 * 1024
const LATE_RESOLUTION_GRACE_MS = 1000
const PROVIDER_DEFAULT_MODEL = 'provider-default'
const log = createLogger('restricted-inference')

type RestrictedInferenceRunnerOptions = Readonly<{
  appVersion: string
  configRoot: string
  profileNamespace: string
  resolveTarget: (
    target: ExplicitAgentBackendTarget,
    context: {
      storageRoot: string
      systemPromptAppends: string[]
      includeSkillAndConnectorContext: false
      useResolvedModelOutputLimit?: true
      emptyOutputRecovery?: RestrictedInferenceRunInput['emptyOutputRecovery']
      maxOutputTokens?: number
      forceCodexNativeResponsesCompatibility?: true
    }
  ) => Promise<ResolvedAgentBackend>
  now?: () => number
  createRuntime?: (options: AcpRuntimeOptions) => RestrictedInferenceRuntime
  restrictedInferencePool?: RestrictedInferencePool
  // Use the supplied task contract without Workspace instructions, skills or client tools.
  taskOnly?: boolean
  allowNativeCodexSubscription?: boolean
  allowCodeBuddySubscription?: boolean
  // Validation must exercise the configured route, including native Responses.
  preserveModelRoute?: boolean
  // Automatic Film retries must not overlap a disposable runtime whose exit is unconfirmed.
  requireConfirmedCleanup?: boolean
}>

type ActiveRun = {
  controller: AbortController
  done: Promise<void>
  finish: () => void
}

const deferred = (): Pick<ActiveRun, 'done' | 'finish'> => {
  let finish = (): void => undefined
  const done = new Promise<void>((resolve) => {
    finish = resolve
  })
  return { done, finish }
}

const resolveRestrictedInferenceModel = (
  backend: Pick<ResolvedAgentBackend, 'contextUsageModel' | 'sessionModel'>,
  target: ExplicitAgentBackendTarget
): string =>
  backend.contextUsageModel?.trim() ||
  backend.sessionModel?.trim() ||
  (target.model.kind === 'required' ? target.model.id : PROVIDER_DEFAULT_MODEL)

class RestrictedInferenceRunner implements RestrictedInferenceClient {
  private readonly root: string
  private readonly now: () => number
  private readonly runtimeFactory: NonNullable<RestrictedInferenceRunnerOptions['createRuntime']>
  private readonly activeRuns = new Set<ActiveRun>()
  private readonly lateCleanups = new Set<Promise<void>>()
  private shuttingDown = false

  constructor(private readonly options: RestrictedInferenceRunnerOptions) {
    this.root = join(options.configRoot, 'runtime-support', options.profileNamespace)
    this.now = options.now ?? Date.now
    this.runtimeFactory = options.createRuntime ?? createRestrictedRuntime
  }

  supportsTarget(target: ExplicitAgentBackendTarget): boolean {
    return !(
      target.frameworkId === 'codex' &&
      isCodexSubscriptionProviderId(target.providerId) &&
      this.options.allowNativeCodexSubscription !== true
    )
  }

  sweepStaleProfiles(): Promise<void> {
    return sweepStaleRestrictedProfiles(this.root, this.now)
  }

  async run(input: RestrictedInferenceRunInput): Promise<RestrictedInferenceResult> {
    if (this.shuttingDown) {
      throw new RestrictedInferenceError('shutting-down', 'Restricted inference is shutting down.')
    }
    if (!this.supportsTarget(input.target)) {
      throw new RestrictedInferenceError(
        'transport-unavailable',
        'The selected Codex transport cannot enforce a tool-less session.'
      )
    }

    // Do not admit dedicated frameworks to the pool's lifecycle gates. Connection
    // validation and film retries also require a fresh, fully reaped process.
    const pool =
      !this.options.preserveModelRoute &&
      !this.options.requireConfirmedCleanup &&
      input.target.frameworkId !== 'claude-code' &&
      input.target.frameworkId !== 'codebuddy'
        ? this.options.restrictedInferencePool
        : undefined
    const generation = pool?.admissionGeneration()
    const lifecycle = deferred()
    const active: ActiveRun = {
      controller: new AbortController(),
      ...lifecycle
    }
    this.activeRuns.add(active)
    const forwardAbort = (): void => active.controller.abort(input.signal?.reason)
    input.signal?.addEventListener('abort', forwardAbort, { once: true })
    if (input.signal?.aborted) forwardAbort()

    let jobRoot: string | undefined
    let backend: ResolvedAgentBackend | undefined
    let backendTransferred = false
    let deferredProfileCleanup = false
    let runtime: RestrictedInferenceRuntime | undefined
    let pooled = false
    let runtimeShutdown: Promise<{ reaped: boolean } | undefined> | undefined
    let inferenceFailure: unknown
    let sessionId: string | undefined
    const started = performance.now()
    const elapsed = (): number => Math.round(performance.now() - started)
    let promptSentMs: number | undefined
    let onOutputActivity: RestrictedInferenceRunInput['onOutputActivity']
    let firstUpdateMs: number | undefined
    let firstTextTimer: ReturnType<typeof setTimeout> | undefined
    let firstTextMs: number | undefined
    let lastTextMs: number | undefined
    let toolLessBridgeScopeRegistered = false
    let toolViolation = false
    let outputLimitExceeded = false
    let cancelRequested = false
    let assistantBytes = 0
    let turnUsage: AcpTurnTokenUsage | undefined
    const assistantChunks: string[] = []
    const outputLimitBytes = input.outputLimitBytes
    const cancelPrompt = (): void => {
      if (!runtime || !sessionId || cancelRequested) return
      cancelRequested = true
      assistantChunks.length = 0
      void runtime.cancelPrompt({ sessionId }).catch(() => undefined)
    }
    const close = async (owned: RestrictedInferenceRuntime): Promise<{ reaped: boolean }> => {
      try {
        return await owned.shutdownForQuit()
      } catch {
        return { reaped: false }
      }
    }
    const shutdownRuntime = (): typeof runtimeShutdown => {
      if (runtime) runtimeShutdown ??= close(runtime)
      return runtimeShutdown
    }
    const finishRuntime = async (): Promise<void> => {
      const outcome = await shutdownRuntime()
      if (backend && !backendTransferred) await releaseResolvedAgentBackendLeases(backend)
      // A pooled lease can report reaped=false while another Session is using the
      // worker. Only a dedicated runtime owns the job's profile and its writers.
      if (runtime && !pooled && !outcome?.reaped && !(await close(runtime)).reaped) {
        log.warn('Restricted inference cleanup unconfirmed, retaining the job directory')
        if (!this.options.requireConfirmedCleanup) return
        const failure = new RestrictedInferenceError(
          'transport-unavailable',
          'Research film model cleanup could not be confirmed. Automatic retry was stopped.',
          turnUsage
        )
        failure.cause = inferenceFailure
        throw failure
      }
      if (jobRoot && !deferredProfileCleanup)
        await removeRuntimeProfile(jobRoot, 3).catch(() =>
          log.warn('Restricted inference job directory cleanup failed')
        )
    }
    const onAbort = (): void => {
      cancelPrompt()
      // ACP cancellation requires a session id; while connecting, stop the disposable runtime.
      if (!sessionId || this.options.preserveModelRoute) void shutdownRuntime()
    }
    active.controller.signal.addEventListener('abort', onAbort, { once: true })
    const ensureActive = (): void => {
      if (active.controller.signal.aborted) {
        throw new RestrictedInferenceError('cancelled', 'Restricted inference was cancelled.')
      }
    }

    const onEvent = (event: AcpRuntimeEvent): void => {
      if (input.onTimings && promptSentMs !== undefined) firstUpdateMs ??= elapsed()
      if (event.kind === 'system' && event.status === 'provider-notice') {
        log[event.level === 'warning' ? 'warn' : event.level](
          'Restricted inference provider notice',
          {
            code: 'provider-notice',
            level: event.level
          }
        )
        return
      }
      if (
        onOutputActivity &&
        !cancelRequested &&
        !active.controller.signal.aborted &&
        event.sessionId === sessionId &&
        (event.kind === 'message' || event.kind === 'thought') &&
        event.role === 'assistant' &&
        event.text.trim()
      ) {
        onOutputActivity()
      }
      if (event.kind === 'message' && event.role === 'assistant' && event.text) {
        if (cancelRequested) return
        if (firstTextTimer && event.text.trim()) {
          clearTimeout(firstTextTimer)
          firstTextTimer = undefined
        }
        if (input.onTimings && promptSentMs !== undefined) {
          lastTextMs = elapsed()
          firstTextMs ??= lastTextMs
        }
        assistantBytes += Buffer.byteLength(event.text, 'utf8')
        if (outputLimitBytes !== undefined && assistantBytes > outputLimitBytes) {
          outputLimitExceeded = true
          cancelPrompt()
        } else {
          assistantChunks.push(event.text)
        }
      }
      if (event.kind === 'stop' && event.turnUsage) turnUsage = event.turnUsage
      if (event.kind === 'tool') {
        toolViolation = true
        cancelPrompt()
      }
    }

    try {
      ensureActive()
      await mkdir(this.root, { recursive: true })
      ensureActive()
      jobRoot = await mkdtemp(join(this.root, 'job-'))
      const cwd = join(jobRoot, 'cwd')
      const profileRoot = join(jobRoot, 'profile')
      await Promise.all([mkdir(cwd), mkdir(profileRoot)])
      ensureActive()
      const nativeCodexSubscriptionAllowed =
        input.target.frameworkId === 'codex' &&
        isCodexSubscriptionProviderId(input.target.providerId) &&
        this.options.allowNativeCodexSubscription === true
      const resolvingBackend = this.options.resolveTarget(input.target, {
        // Install instructions only on the restricted Session or in its disposable profile. OpenCode
        // materializes resolver appends into the shared Main Agent config before this isolation step.
        storageRoot: profileRoot,
        systemPromptAppends: [],
        includeSkillAndConnectorContext: false,
        ...(input.target.frameworkId === 'claude-code'
          ? {
              useResolvedModelOutputLimit: true,
              ...(input.emptyOutputRecovery && { emptyOutputRecovery: input.emptyOutputRecovery }),
              ...(input.maxOutputTokens && { maxOutputTokens: input.maxOutputTokens })
            }
          : {}),
        ...(nativeCodexSubscriptionAllowed || this.options.preserveModelRoute
          ? {}
          : { forceCodexNativeResponsesCompatibility: true })
      })
      const signal = active.controller.signal
      let abortResolution = (): void => undefined
      const cancelled = new Promise<never>((_resolve, reject) => {
        abortResolution = () =>
          reject(new RestrictedInferenceError('cancelled', 'Restricted inference was cancelled.'))
        signal.addEventListener('abort', abortResolution, { once: true })
        if (signal.aborted) abortResolution()
      })
      try {
        backend = await Promise.race([resolvingBackend, cancelled])
      } catch (error) {
        if (signal.aborted) {
          // A non-cancellable version probe/config writer may finish later. Never launch it;
          // release its acquired transports before removing the profile it may still write to.
          deferredProfileCleanup = true
          const abandonedRoot = jobRoot
          const cleanup = resolvingBackend
            .then(releaseResolvedAgentBackendLeases, () => undefined)
            .finally(() => removeRuntimeProfile(abandonedRoot, 3))
            .catch(() => log.warn('Abandoned restricted inference profile cleanup failed'))
          this.lateCleanups.add(cleanup)
          void cleanup.then(() => this.lateCleanups.delete(cleanup))
        }
        throw error
      } finally {
        signal.removeEventListener('abort', abortResolution)
      }
      ensureActive()
      const callbacks: AcpRuntimeCallbacks = {
        onEvent,
        onPermissionRequest: (request) => {
          toolViolation = true
          void runtime
            ?.respondToPermission({ requestId: request.requestId, cancelled: true })
            .catch(() => undefined)
          cancelPrompt()
        }
      }
      const profile = {
        taskOnly: this.options.taskOnly,
        allowCodeBuddySubscription: this.options.allowCodeBuddySubscription,
        agentName: input.agentName,
        description: input.description,
        systemPrompt: input.systemPrompt,
        // Disposable jobs have no title consumer. Match the managed OpenCode pool
        // even when this job runs without a pool or cannot acquire a lease.
        disableOpenCodeAutoTitle:
          backend.opencodeMajorVersion === 1 && Boolean(backend.opencodeDesktopPlugin),
        // OpenCode's step cap forces a summary on the last step. Deny tools
        // without overriding the requested first-turn output format.
        openCodePermissions: { '*': 'deny' }
      } as const
      const shared = pool?.acquire(backend, callbacks, profile, generation)
      if (shared) {
        pooled = true
        backendTransferred = true
        runtime = shared
      }
      const resolvedBackend = shared
        ? backend
        : await prepareRestrictedBackend(backend, profileRoot, profile)
      backend = resolvedBackend
      ensureActive()
      const bridge = resolvedBackend.responsesTransportLease
      const nativeCodexSubscriptionToolingDisabled =
        resolvedBackend.framework.id === 'codex' &&
        (nativeCodexSubscriptionAllowed ||
          (this.options.preserveModelRoute === true &&
            resolvedBackend.modelRoute === 'codex-responses'))
      if (
        resolvedBackend.framework.id === 'codex' &&
        !nativeCodexSubscriptionToolingDisabled &&
        (!bridge?.registerToolLessSession || !bridge.unregisterToolLessSession)
      ) {
        throw new RestrictedInferenceError(
          'transport-unavailable',
          'The selected Codex transport cannot enforce a tool-less session.'
        )
      }

      runtime ??= this.runtimeFactory({
        appVersion: this.options.appVersion,
        separateProviderNotices: true,
        recoverOutputTruncation: true,
        sessionCapabilityPolicy:
          this.options.taskOnly || resolvedBackend.framework.id === 'open-science-agent'
            ? { role: 'restricted-inference', delegation: 'denied' }
            : undefined,
        defaultCwd: cwd,
        resolveBackend: () => {
          backendTransferred = true
          return Promise.resolve(resolvedBackend)
        },
        callbacks
      })
      ensureActive()
      const created = await runtime
        .createSession({ cwd, permissionProfile: 'ask' })
        .catch((error) => {
          ensureActive()
          throw error
        })
      sessionId = created.sessionId
      ensureActive()
      if (!shared && bridge?.registerToolLessSession && bridge.unregisterToolLessSession) {
        bridge.registerToolLessSession!(sessionId)
        toolLessBridgeScopeRegistered = true
      }
      ensureActive()
      promptSentMs = elapsed()
      const firstTextDeadline = input.firstTextTimeoutMs
        ? new Promise<never>((_, reject) => {
            firstTextTimer = setTimeout(() => {
              reject(
                new RestrictedInferenceError(
                  'first-text-timeout',
                  'The model produced no film content before the first-text deadline.'
                )
              )
              cancelPrompt()
            }, input.firstTextTimeoutMs)
          })
        : undefined
      onOutputActivity = input.onOutputActivity
      const prompt = runtime.sendPrompt({
        sessionId,
        text: input.prompt,
        ...(input.images?.length ? { historyImages: [...input.images] } : {}),
        suppressUserMessage: true
      })

      const response = await (firstTextDeadline
        ? Promise.race([prompt, firstTextDeadline])
        : prompt)

      if (toolViolation) {
        throw new RestrictedInferenceError(
          'tool-violation',
          'The selected agent attempted to use a tool during restricted inference.'
        )
      }
      if (outputLimitExceeded) {
        throw new RestrictedInferenceError(
          'output-limit',
          `Restricted inference exceeded the ${outputLimitBytes}-byte output limit.`
        )
      }
      ensureActive()
      // Only this prompt response owns the outcome; earlier session notices do not.
      const failure = extractProviderPromptFailure(response._meta, backend.framework.id)
      if (failure === 'invalid')
        throw new RestrictedInferenceError(
          'transport-unavailable',
          'The provider returned an unsupported inference outcome.'
        )
      if (failure)
        throw new RestrictedInferenceError(
          'provider-failed',
          'The provider reported a failed inference.',
          undefined,
          failure
        )
      if (toolLessBridgeScopeRegistered || shared) {
        const observed = shared
          ? shared.finishToolLessSession(sessionId)
          : bridge!.unregisterToolLessSession!(sessionId)
        toolLessBridgeScopeRegistered = false
        if (!observed) {
          throw new RestrictedInferenceError(
            'transport-unavailable',
            'The selected Codex transport did not apply its tool-less session scope.'
          )
        }
      }

      return Object.freeze({
        text: assistantChunks.join(''),
        frameworkId: resolvedBackend.framework.id,
        model: resolveRestrictedInferenceModel(resolvedBackend, input.target),
        stopReason: response.stopReason,
        ...(turnUsage ? { usage: Object.freeze({ ...turnUsage }) } : {})
      })
    } catch (error) {
      inferenceFailure = error
      if (turnUsage && error instanceof RestrictedInferenceError && !error.usage) {
        throw new RestrictedInferenceError(
          error.code,
          error.message,
          Object.freeze({ ...turnUsage }),
          error.providerFailure
        )
      }
      if (turnUsage && error instanceof Error && Object.isExtensible(error)) {
        Object.defineProperty(error, 'usage', {
          value: Object.freeze({ ...turnUsage }),
          enumerable: true
        })
      }
      throw error
    } finally {
      onOutputActivity = undefined
      clearTimeout(firstTextTimer)
      input.signal?.removeEventListener('abort', forwardAbort)
      active.controller.signal.removeEventListener('abort', onAbort)
      if (sessionId && toolLessBridgeScopeRegistered) {
        backend?.responsesTransportLease?.unregisterToolLessSession?.(sessionId)
      }
      const cleanupStartedMs = elapsed()
      try {
        await finishRuntime()
      } finally {
        this.activeRuns.delete(active)
        active.finish()
        input.onTimings?.({
          runtimeSessionId: sessionId,
          promptSentMs,
          firstUpdateMs,
          firstTextMs,
          lastTextMs,
          cleanupStartedMs,
          finishedMs: elapsed()
        })
      }
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    const active = [...this.activeRuns]
    for (const run of active) run.controller.abort()
    await Promise.all(active.map((run) => run.done))
    if (this.lateCleanups.size === 0) return
    // Cancellation must not wait for a non-cancellable provider probe. At exit,
    // give all late writers one shared grace period and let slower ones finish in place.
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.all(this.lateCleanups),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, LATE_RESOLUTION_GRACE_MS)
        })
      ])
    } finally {
      clearTimeout(timer)
    }
  }
}

export {
  DEFAULT_OUTPUT_LIMIT_BYTES,
  extractRestrictedInferenceUsage,
  resolveRestrictedInferenceModel,
  RestrictedInferenceError,
  RestrictedInferenceRunner
}
export type {
  RestrictedInferenceResult,
  RestrictedInferenceRunInput,
  RestrictedInferenceRunnerOptions,
  RestrictedInferenceRuntime
}
