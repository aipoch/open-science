import type { WorkspaceSendAttemptTrace } from './workspace-send-attempt'
import { classifySendAttemptError } from '../../../../shared/send-attempt-diagnostics'
import type { SessionSendStorageOperation } from '../../../../shared/diagnostics'
import { i18next } from '../../i18n'
import { projectRendererFailure } from '../../renderer-diagnostics'
import { getDesktopRuntimeEpoch } from '../../stores/desktop-runtime-recovery-store'

const SEND_STORAGE_DEADLINE_MS = 15_000

type SendStorageWait = {
  operation: SessionSendStorageOperation
  sessionId: string
  projectId?: string
  promptMessageId: string
}

export class WorkspaceSendStorageTimeout extends Error {
  constructor(readonly wait: SendStorageWait) {
    super(
      wait.operation === 'flush-before-send'
        ? i18next.t('Waiting for earlier conversation changes timed out.')
        : i18next.t('Saving the message before sending timed out.')
    )
    this.name = 'WorkspaceSendStorageTimeout'
  }
}

export async function waitForWorkspaceSendStorage<Result>(
  wait: SendStorageWait,
  work: Promise<Result>,
  trace?: WorkspaceSendAttemptTrace
): Promise<Result> {
  const finish = trace?.start(wait.operation, { timeoutMs: SEND_STORAGE_DEADLINE_MS })
  const startedAt = performance.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new WorkspaceSendStorageTimeout(wait)
          reject(error)
          try {
            window.api?.diagnostics?.reportRendererFailure(
              projectRendererFailure('handled-error', error, 'workspace', 'session-save', {
                target: 'session',
                sessionId: wait.sessionId,
                projectId: wait.projectId,
                code: 'session-save-unconfirmed',
                epoch: getDesktopRuntimeEpoch(),
                phase: 'result-unknown',
                recovery: {
                  event: 'send-timeout',
                  operation: wait.operation,
                  promptMessageId: wait.promptMessageId,
                  elapsedMs: Math.max(0, Math.round(performance.now() - startedAt))
                }
              })
            )
          } catch {
            // A diagnostics failure must leave the send deadline in effect.
          }
        }, SEND_STORAGE_DEADLINE_MS)
      })
    ])
    finish?.('completed', 'acknowledged')
    return result
  } catch (error) {
    finish?.(
      error instanceof WorkspaceSendStorageTimeout ? 'timed-out' : classifySendAttemptError(error)
    )
    throw error
  } finally {
    clearTimeout(timer)
  }
}

// A slow acknowledgement still belongs to the original send. Stop and transport errors own
// cancellation and recovery respectively; the observation timer never settles the write.
export async function observeInteractiveSendStorage<Result>(
  phase: SessionSendStorageOperation | 'hydrate-session',
  work: Promise<Result>,
  {
    trace,
    stopStorage,
    setStorageSlow
  }: {
    trace: WorkspaceSendAttemptTrace
    stopStorage: AbortController
    setStorageSlow: (slow: boolean) => void
  }
): Promise<Result> {
  const stop = stopStorage.signal
  const started = performance.now()
  const finish = trace.start(phase)
  const timer = setTimeout(() => {
    setStorageSlow(true)
    trace.record({
      phase,
      result: 'slow',
      durationMs: Math.round(performance.now() - started),
      timeoutMs: SEND_STORAGE_DEADLINE_MS
    })
  }, SEND_STORAGE_DEADLINE_MS)
  const cancelled = Promise.withResolvers<never>()
  const onStop = (): void => cancelled.reject(stop.reason)
  stop.addEventListener('abort', onStop, { once: true })
  if (stop.aborted) onStop()
  try {
    const result = await Promise.race([work, cancelled.promise])
    finish('completed', 'acknowledged')
    return result
  } catch (error) {
    finish(classifySendAttemptError(error))
    throw error
  } finally {
    stop.removeEventListener('abort', onStop)
    clearTimeout(timer)
    setStorageSlow(false)
  }
}
