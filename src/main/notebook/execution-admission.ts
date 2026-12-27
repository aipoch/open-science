// Main-process capability only. It is never accepted from RPC or written to a Run/package.
// Owners may compose further trusted checks (intent, lifecycle, cancellation) at these boundaries.
import type { MemoryPolicyObservation, MemoryPolicyService } from './memory-policy'
import { createLogger } from '@aipoch/diagnostics/node'
import {
  isNotebookMemoryRejectionCode,
  type NotebookExecutionRecovery
} from '../../shared/execution-recovery'
import { loadNotebookMemoryPolicyConfig } from './memory-policy-config'

export type NotebookMemoryPolicyPort = Pick<MemoryPolicyService, 'getState' | 'currentState'> &
  Partial<
    Pick<
      MemoryPolicyService,
      'matchesDefaultScope' | 'subscribe' | 'setActive' | 'invalidate' | 'dispose'
    >
  >

export const createNotebookMemoryPolicy = async (
  configRoot: string,
  platform?: NodeJS.Platform
): Promise<MemoryPolicyService> => {
  const [{ MemoryPolicyService }, { createPlatformMemoryPolicyAdapter }, config] =
    await Promise.all([
      import('./memory-policy'),
      import('./memory-policy-platform'),
      loadNotebookMemoryPolicyConfig(configRoot)
    ])
  if (config.source === 'fallback') {
    createLogger('notebook:memory-policy').error(
      'Notebook memory policy configuration fell back to defaults',
      {
        source: config.source,
        diagnostic: config.diagnostic
      }
    )
  }
  return new MemoryPolicyService({
    adapter: createPlatformMemoryPolicyAdapter({ platform }),
    policy: config.policy
  })
}

export type NotebookExecutionBoundary = 'submit' | 'create' | 'dispatch' | 'restart'
export type NotebookMemoryRecheck = (signal: AbortSignal) => Promise<void>

export type NotebookExecutionAdmission = {
  prepare(boundary: NotebookExecutionBoundary): Promise<void>
  assertCurrent(boundary: NotebookExecutionBoundary): void
  /** Main-only original-owner capability, preserving the same refusal and human-retry authority. */
  withExecutionDomain?(
    policy: NotebookMemoryPolicyPort,
    executionScope: string
  ): NotebookExecutionAdmission
}

const admissionKey = Symbol('Notebook host execution admission')
export const withNotebookExecutionAdmission = <T extends object>(
  request: T,
  admission: NotebookExecutionAdmission
): T => Object.assign({}, request, { [admissionKey]: admission })
export const notebookExecutionAdmission = (
  request: object
): NotebookExecutionAdmission | undefined =>
  (request as { [admissionKey]?: NotebookExecutionAdmission })[admissionKey]

export const prepareNotebookExecution = async (
  request: object,
  boundary: NotebookExecutionBoundary
): Promise<void> => {
  const admission = notebookExecutionAdmission(request)
  await admission?.prepare(boundary)
  admission?.assertCurrent(boundary)
}

export const guardNotebookExecutionAdmission = (
  admission: NotebookExecutionAdmission | undefined,
  signal: AbortSignal | undefined,
  assertHostCurrent: () => void
): NotebookExecutionAdmission | undefined =>
  admission && {
    ...(admission.withExecutionDomain
      ? {
          withExecutionDomain: (policy: NotebookMemoryPolicyPort, scope: string) =>
            guardNotebookExecutionAdmission(
              admission.withExecutionDomain!(policy, scope),
              signal,
              assertHostCurrent
            )!
        }
      : {}),
    prepare: async (boundary) => {
      signal?.throwIfAborted()
      assertHostCurrent()
      await admission.prepare(boundary)
    },
    assertCurrent: (boundary) => {
      signal?.throwIfAborted()
      assertHostCurrent()
      admission.assertCurrent(boundary)
    }
  }

export class NotebookExecutionAdmissionError extends Error {
  readonly recovery: NotebookExecutionRecovery
  constructor(
    readonly code: string,
    message: string,
    readonly memory?: MemoryPolicyObservation
  ) {
    super(`${code}: ${message}`)
    this.name = 'NotebookExecutionAdmissionError'
    this.recovery = {
      execution: 'not-started',
      retryAfter: 'runtime-ready',
      ...(isNotebookMemoryRejectionCode(code) ? { memoryRejectionCode: code } : {})
    }
  }
}

export const createNotebookExecutionAdmission = (options: {
  policy: () => Promise<NotebookMemoryPolicyPort>
  executionScope?: string
  expectedScope?: string
  force?: boolean
  freshAfterPending?: boolean
  signal?: AbortSignal
  assertHostCurrent?: (boundary: NotebookExecutionBoundary) => void
  onRejected?: (state: MemoryPolicyObservation, recheck: NotebookMemoryRecheck) => void
}): NotebookExecutionAdmission => {
  let policy: NotebookMemoryPolicyPort | undefined
  const assertMemory = (state: MemoryPolicyObservation): void => {
    if (options.freshAfterPending && state.reason.code === 'disposed')
      throw new NotebookExecutionAdmissionError(
        'NOTEBOOK_MEMORY_UNAVAILABLE',
        'The original Notebook execution domain is no longer available. Execution was not started.',
        state
      )
    if (options.expectedScope !== undefined && state.executionScope !== options.expectedScope)
      throw new NotebookExecutionAdmissionError(
        'NOTEBOOK_MEMORY_UNAVAILABLE',
        'The memory check no longer matches the refused execution domain.'
      )
    if (state.status === 'healthy') return
    // Pressure observations also drive idle reclamation. A fresh macOS warning or
    // normal recovery sample is advisory for new work; critical pressure still blocks.
    if (
      state.status === 'pressured' &&
      state.source === 'darwin-sysctl-dispatch' &&
      state.executionScope === 'darwin:host' &&
      ((state.facts?.pressureLevel === 'warning' && state.reason.code === 'mac-memory-warning') ||
        (state.facts?.pressureLevel === 'normal' && state.reason.code === 'mac-memory-recovering'))
    )
      return
    const rejectedPolicy = policy
    options.onRejected?.(state, async (signal) => {
      const retry = createNotebookExecutionAdmission({
        policy: rejectedPolicy ? async () => rejectedPolicy : options.policy,
        executionScope: options.executionScope,
        expectedScope: state.executionScope,
        force: true,
        freshAfterPending: true,
        signal
      })
      await retry.prepare('submit')
      retry.assertCurrent('submit')
    })
    throw new NotebookExecutionAdmissionError(
      state.status === 'pressured' ? 'NOTEBOOK_MEMORY_PRESSURE' : 'NOTEBOOK_MEMORY_UNAVAILABLE',
      state.status === 'pressured'
        ? 'Memory is under pressure. Execution was not started.'
        : 'Notebook memory checking is unavailable. Execution was not started.' +
            (state.reason.detail ? ` ${state.reason.detail}` : ''),
      state
    )
  }
  const admission: NotebookExecutionAdmission = {
    withExecutionDomain: (domainPolicy, executionScope) => {
      const guest = createNotebookExecutionAdmission({
        ...options,
        policy: async () => domainPolicy,
        executionScope
      })
      return {
        prepare: async (boundary) => {
          await admission.prepare(boundary)
          await guest.prepare(boundary)
        },
        assertCurrent: (boundary) => {
          admission.assertCurrent(boundary)
          guest.assertCurrent(boundary)
        }
      }
    },
    prepare: async (boundary) => {
      options.signal?.throwIfAborted()
      options.assertHostCurrent?.(boundary)
      let state: MemoryPolicyObservation
      try {
        policy = await options.policy()
        const read = (force: boolean): Promise<MemoryPolicyObservation> =>
          policy!.getState({
            signal: options.signal,
            executionScope: options.executionScope,
            force: force || options.force === true,
            ...(force || options.freshAfterPending ? { freshAfterPending: true } : {})
          })
        state = await read(false)
        if (state.status === 'unavailable' && state.reason.code === 'sample-expired') {
          // A sample can expire while it is being collected (for example when the event loop
          // was blocked). That is a transient observation-authority miss, not a memory
          // verdict. Take one fresh sample before refusing; the retry is bounded and the
          // new sample still has to pass the same freshness, suspend and pressure rules.
          state = await read(true)
        }
      } catch (error) {
        options.signal?.throwIfAborted()
        if (error instanceof NotebookExecutionAdmissionError) throw error
        state = {
          status: 'unavailable',
          source: 'memory-policy',
          executionScope: options.executionScope ?? 'unknown',
          reason: { code: 'memory-check-failed' }
        }
      }
      assertMemory(state)
    },
    assertCurrent: (boundary) => {
      options.signal?.throwIfAborted()
      options.assertHostCurrent?.(boundary)
      if (!policy)
        throw new NotebookExecutionAdmissionError(
          'NOTEBOOK_MEMORY_UNAVAILABLE',
          'Notebook memory checking was not prepared. Execution was not started.'
        )
      assertMemory(policy.currentState({ executionScope: options.executionScope }))
    }
  }
  return admission
}
