import {
  CODEX_HISTORY_REPLAY_DESTINATION_CHANGED,
  CODEX_SESSION_PROVIDER_MISMATCH,
  MODEL_HTTP_DESTINATION_NOT_ALLOWED,
  parseApplicationCommandError,
  parseCodexSessionProviderMismatchParameters,
  type CodexSessionProviderMismatchParameters
} from '../../../../shared/application-command-contract'
import { classifyFailure } from '../../../../shared/failure/classify'
import type { ClassifiedFailure } from '../../../../shared/failure/contract'
import { create } from 'zustand'
import {
  captureProviderValidationSnapshot,
  type ProviderValidationSnapshot
} from '@/lib/provider-validation-snapshot'
import { errorDetail } from '@/lib/error-detail'

// Keep structured RPC fields in the local disclosure; message normalization is separate.
const capturedErrorDetail = (raw: unknown): string => {
  if (raw instanceof Error) return raw.stack ?? raw.message
  if (raw !== null && typeof raw === 'object') {
    try {
      return JSON.stringify(raw, null, 2) ?? String(raw)
    } catch {
      // Follow the existing diagnostic display fallback for non-serializable values.
    }
  }
  return errorDetail(raw) ?? String(raw)
}

type ProviderTarget = { providerId: string; model?: string }
type CodexResumeRecovery =
  | CodexSessionProviderMismatchParameters
  | {
      recoverableTransport?: never
    }

type OperationDiagnostic = {
  occurredAt: number
  operation: 'resume'
  detail: string
  message: string
}

// Failed continuation recovery cannot enter durable history. Keep its disclosure scoped to the
// saved question across responder remounts; only Main can grant retry permission.
const useWorkspaceElicitationFailures = create<{
  failures: Record<string, { requestId: string; error: string }>
}>(() => ({ failures: {} }))

const reportWorkspaceElicitationFailure = (
  sessionId: string,
  requestId: string,
  error: string
): void => {
  useWorkspaceElicitationFailures.setState(({ failures }) => ({
    failures: { ...failures, [sessionId]: { requestId, error } }
  }))
}

// Operation failures belong to the initiating surface, never to the durable Session projection.
// Keep the Session identity so an asynchronous rejection cannot appear in another conversation.
const useWorkspaceOperationErrors = create<{
  contextResets: Record<string, boolean>
  codexResumeRecoveries: Record<string, CodexResumeRecovery>
  failures: Record<string, ClassifiedFailure>
  errors: Record<string, string>
  providerValidations: Record<string, ProviderValidationSnapshot>
  providerTargets: Record<string, ProviderTarget | undefined>
  diagnostics: Record<string, OperationDiagnostic>
}>(() => ({
  contextResets: {},
  codexResumeRecoveries: {},
  errors: {},
  failures: {},
  providerValidations: {},
  providerTargets: {},
  diagnostics: {}
}))

const readCodexResumeRecovery = (error: unknown): CodexResumeRecovery | undefined => {
  const command = parseApplicationCommandError(error)
  if (command?.code === CODEX_HISTORY_REPLAY_DESTINATION_CHANGED) return {}
  return command?.code === CODEX_SESSION_PROVIDER_MISMATCH
    ? parseCodexSessionProviderMismatchParameters(command.parameters)
    : undefined
}

const reportWorkspaceOperationError = (
  sessionId: string,
  error: string,
  context?: { providerTarget?: ProviderTarget } & (
    { operation: 'resume'; rawError: unknown } | { operation?: undefined; rawError?: unknown }
  )
): void => {
  const commandError = parseApplicationCommandError(context?.rawError)
  const recovery = readCodexResumeRecovery(commandError)
  useWorkspaceOperationErrors.setState(
    ({
      errors,
      failures,
      providerValidations,
      providerTargets,
      diagnostics,
      codexResumeRecoveries
    }) => {
      const next = { ...diagnostics }
      const operation = context?.operation ?? (recovery ? 'resume' : undefined)
      if (operation) {
        const raw = context?.rawError
        next[sessionId] = {
          occurredAt: Date.now(),
          operation,
          message: error,
          detail: capturedErrorDetail(raw)
        }
      } else delete next[sessionId]
      const recoveries = { ...codexResumeRecoveries }
      if (recovery) recoveries[sessionId] = recovery
      else delete recoveries[sessionId]
      return {
        codexResumeRecoveries: recoveries,
        errors: { ...errors, [sessionId]: error },
        failures: {
          ...failures,
          [sessionId]: classifyFailure({
            origin: 'operation',
            code: recovery
              ? recovery.recoverableTransport
                ? 'codex-session-transport-mismatch'
                : CODEX_SESSION_PROVIDER_MISMATCH
              : commandError?.code === MODEL_HTTP_DESTINATION_NOT_ALLOWED
                ? MODEL_HTTP_DESTINATION_NOT_ALLOWED
                : operation === 'resume'
                  ? 'resume-operation'
                  : undefined,
            text:
              context?.operation === 'resume' ? (errorDetail(context.rawError) ?? error) : error,
            model: context?.providerTarget?.model
          })
        },
        providerValidations: {
          ...providerValidations,
          [sessionId]: captureProviderValidationSnapshot()
        },
        providerTargets: {
          ...providerTargets,
          [sessionId]: context?.providerTarget
            ? { providerId: context.providerTarget.providerId, model: context.providerTarget.model }
            : undefined
        },
        diagnostics: next
      }
    }
  )
}

const clearWorkspaceOperationError = (sessionId: string): void => {
  useWorkspaceOperationErrors.setState(
    ({
      errors,
      failures,
      providerValidations,
      providerTargets,
      diagnostics,
      codexResumeRecoveries
    }) => {
      if (!Object.hasOwn(errors, sessionId)) return { errors }
      const next = { ...errors }
      const nextFailures = { ...failures }
      delete nextFailures[sessionId]
      delete next[sessionId]
      const nextDiagnostics = { ...diagnostics }
      delete nextDiagnostics[sessionId]
      const nextProviderValidations = { ...providerValidations }
      delete nextProviderValidations[sessionId]
      const nextProviderTargets = { ...providerTargets }
      delete nextProviderTargets[sessionId]
      const recoveries = { ...codexResumeRecoveries }
      delete recoveries[sessionId]
      return {
        codexResumeRecoveries: recoveries,
        errors: next,
        failures: nextFailures,
        providerValidations: nextProviderValidations,
        providerTargets: nextProviderTargets,
        diagnostics: nextDiagnostics
      }
    }
  )
}

export {
  useWorkspaceOperationErrors,
  reportWorkspaceOperationError,
  readCodexResumeRecovery,
  clearWorkspaceOperationError,
  useWorkspaceElicitationFailures,
  reportWorkspaceElicitationFailure
}
