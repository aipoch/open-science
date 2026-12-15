import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'
import type { AgentFrameworkId } from '../../shared/agent-framework-id'
import type { ProviderReadinessReason, ReadinessStatus } from '../../shared/settings-types'

export const filmLog = createLogger('research-video')

export const FILM_FAILURE_CODES = [
  'runtime-not-ready',
  'provider-not-selected',
  'provider-not-ready',
  'provider-unavailable',
  'input-limit',
  'output-limit',
  'model-target-timeout',
  'readiness-timeout',
  'disk-timeout',
  'session-unavailable',
  'scene-required',
  'asset-unavailable',
  'asset-changed',
  'asset-size-limit',
  'asset-ownership-changed',
  'asset-reference-invalid',
  'asset-reference-unstaged',
  'narration-install-incomplete',
  'narration-model-missing',
  'renderer-unavailable',
  'player-unsupported',
  'player-not-ready',
  'player-invalid-stage',
  'player-load-failed',
  'render-timeout',
  'animation-syntax',
  'provider-inference',
  'output-missing',
  'export-tools-unavailable',
  'export-destination-missing'
] as const

export const FILM_PROVIDER_READINESS_REASONS = [
  'credential_invalid',
  'network',
  'model-not-found',
  'bad-url',
  'timeout',
  'incompatible',
  'server-error',
  'unknown'
] as const satisfies readonly ProviderReadinessReason[]

export type FilmFailureCode = (typeof FILM_FAILURE_CODES)[number]
type FilmReadinessDetails = {
  frameworkId?: AgentFrameworkId
  runtimeStatus?: ReadinessStatus
  providerReadinessReason?: ProviderReadinessReason
}

export class FilmDiagnosticError extends Error {
  constructor(
    readonly failureCode: FilmFailureCode,
    message: string,
    readonly readiness?: FilmReadinessDetails
  ) {
    super(message)
  }
}

const SYSTEM_FAILURE_CODES = new Set([
  'ENOENT',
  'ENOTDIR',
  'EACCES',
  'EPERM',
  'ENOSPC',
  'ENOMEM',
  'ETIMEDOUT',
  'ERR_WORKER_OUT_OF_MEMORY',
  'ERR_FAILED',
  'ERR_ABORTED'
])

export function filmFailureFields(error: unknown): {
  errorCategory: string
  code?: string
  failureCode?: FilmFailureCode
} & FilmReadinessDetails {
  let code: string | undefined
  try {
    code = (error as NodeJS.ErrnoException | null)?.code
  } catch {
    // Diagnostics cannot assume an error has safe accessors.
  }
  return {
    ...diagnosticErrorFields(error),
    ...(SYSTEM_FAILURE_CODES.has(code ?? '') && { code }),
    ...(error instanceof FilmDiagnosticError && {
      failureCode: error.failureCode,
      ...error.readiness
    })
  }
}
