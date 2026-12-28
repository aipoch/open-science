import { isRecord } from '../value-guards'
import {
  isNotebookMemoryRejectionCode,
  type NotebookExecutionRecovery
} from '../../shared/execution-recovery'

/** Project trusted, bounded facts; never infer recovery instructions from command output. */
export const executionRecoveryContext = (
  value: unknown
): (NotebookExecutionRecovery & { guidance: string }) | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { execution, retryAfter, kernel: rawKernel } = value as Record<string, unknown>
  if (
    (execution !== 'not-started' && execution !== 'may-have-run') ||
    (retryAfter !== 'runtime-ready' && retryAfter !== 'cleanup-verified')
  )
    return undefined
  const { memoryRejectionCode } = value as Record<string, unknown>
  if (isNotebookMemoryRejectionCode(memoryRejectionCode)) {
    return {
      execution,
      retryAfter,
      memoryRejectionCode,
      guidance:
        'Report the failure and wait for a new user request before retrying Notebook execution.'
    }
  }
  const candidate =
    rawKernel && typeof rawKernel === 'object' ? (rawKernel as Record<string, unknown>) : undefined
  const kernel: NotebookExecutionRecovery['kernel'] =
    candidate &&
    ['python', 'r', 'repl'].includes(String(candidate.kind)) &&
    (candidate.kind === 'repl' ||
      (typeof candidate.environment === 'string' && candidate.environment.length > 0)) &&
    (candidate.signal === null ||
      (typeof candidate.signal === 'string' && /^SIG[A-Z0-9]+$/.test(candidate.signal))) &&
    (candidate.exitCode === null || Number.isInteger(candidate.exitCode)) &&
    ['unknown', 'os-memory-pressure', 'nul-initialization-unavailable'].includes(
      String(candidate.cause)
    )
      ? {
          kind: candidate.kind as 'python' | 'r' | 'repl',
          ...(candidate.kind !== 'repl' ? { environment: candidate.environment as string } : {}),
          signal: candidate.signal as string | null,
          exitCode: candidate.exitCode as number | null,
          cause: candidate.cause as
            'unknown' | 'os-memory-pressure' | 'nul-initialization-unavailable'
        }
      : undefined
  const prerequisite =
    retryAfter === 'cleanup-verified'
      ? 'At failure, cleanup was unverified. The affected runtime can resume after Open-Science verifies cleanup.'
      : 'Check that the affected runtime is available before retrying.'
  const effects =
    execution === 'not-started'
      ? 'This command was not started.'
      : 'This command may have changed files or external state; its output is not verified completion. Review its effects before deciding whether to rerun it.'
  if (kernel) {
    const cause =
      kernel.cause === 'os-memory-pressure'
        ? 'OS logs confirm memory pressure; consider reducing memory demand.'
        : kernel.cause === 'nul-initialization-unavailable'
          ? 'Electron could not initialize the Windows NUL device inside the restricted process.'
          : 'Exit cause: unknown.'
    return {
      execution,
      retryAfter: 'runtime-ready',
      kernel,
      guidance: `${effects} ${cause} The next execution starts a fresh interpreter if needed. Rebuild the exited interpreter's in-memory state as needed.`
    }
  }
  return {
    execution,
    retryAfter,
    guidance: `${effects} ${prerequisite}`
  }
}

export function sessionCredentialNotice(
  result: unknown,
  source: unknown,
  selected: readonly string[],
  available: readonly string[]
): string | undefined {
  if (
    !available.length ||
    !isRecord(result) ||
    result.status === 'cancelled' ||
    result.status === 'denied' ||
    result.status === 'rejected'
  )
    return
  if (typeof source !== 'string') return
  const names = available.filter(
    (name) =>
      !selected.includes(name) && new RegExp(`(?<![A-Z0-9_])${name}(?![A-Z0-9_])`).test(source)
  )
  return names.length
    ? `Granted session variables (select as needed via requiredEnvVars): ${JSON.stringify(names)}`
    : undefined
}
