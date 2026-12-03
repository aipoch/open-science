import {
  MODEL_HTTP_DESTINATION_NOT_ALLOWED,
  parseApplicationCommandError
} from '../../../../shared/application-command-contract'
import { classifyFailure } from '../../../../shared/failure/classify'
import type { ClassifiedFailure } from '../../../../shared/failure/contract'
import { hasNewPromptAdmission } from '../session-persistence/session-write-recovery'
import { create } from 'zustand'

import {
  captureProviderValidationSnapshot,
  type ProviderValidationSnapshot
} from '@/lib/provider-validation-snapshot'
import { errorDetail } from '@/lib/error-detail'

export type WorkspaceSendCheck = {
  projectId: string
  sessionId: string
  promptMessageId: string
  id: string
  previousAdmissionIds: ReadonlySet<string>
}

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
  failures: Record<
    string,
    ClassifiedFailure & { sendCheck?: WorkspaceSendCheck; acceptedSessionId?: string }
  >
  errors: Record<string, string>
  providerValidations: Record<string, ProviderValidationSnapshot>
  providerTargets: Record<string, ProviderTarget | undefined>
  diagnostics: Record<string, OperationDiagnostic>
}>(() => ({
  contextResets: {},
  errors: {},
  failures: {},
  providerValidations: {},
  providerTargets: {},
  diagnostics: {}
}))

const reportWorkspaceOperationError = (
  sessionId: string,
  error: string,
  context?: { providerTarget?: ProviderTarget; sendCheck?: WorkspaceSendCheck } & (
    { operation: 'resume'; rawError: unknown } | { operation?: undefined; rawError?: unknown }
  )
): void => {
  useWorkspaceOperationErrors.setState(
    ({ errors, failures, providerValidations, providerTargets, diagnostics }) => {
      const rawCode = parseApplicationCommandError(context?.rawError)?.code
      const code =
        context?.sendCheck && rawCode === 'desktop-runtime-disconnected'
          ? 'payload-write-unconfirmed'
          : rawCode
      const next = { ...diagnostics }
      if (context?.operation) {
        const raw = context.rawError
        next[sessionId] = {
          occurredAt: Date.now(),
          operation: context.operation,
          message: error,
          detail: capturedErrorDetail(raw)
        }
      } else delete next[sessionId]
      return {
        errors: { ...errors, [sessionId]: error },
        failures: {
          ...failures,
          [sessionId]: {
            ...classifyFailure({
              origin: 'operation',
              code:
                code === MODEL_HTTP_DESTINATION_NOT_ALLOWED || code?.startsWith('payload-')
                  ? code
                  : context?.operation === 'resume'
                    ? 'resume-operation'
                    : undefined,
              text:
                context?.operation === 'resume' ? (errorDetail(context.rawError) ?? error) : error,
              model: context?.providerTarget?.model
            }),
            ...(code === 'payload-write-unconfirmed' && context?.sendCheck
              ? { sendCheck: context.sendCheck }
              : {})
          }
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

// Read the durable admission for this attempt. An absent or pruned receipt proves nothing.
export async function checkWorkspaceSendStatus(
  displaySessionId: string,
  check: WorkspaceSendCheck
): Promise<void> {
  const session = await window.api.sessions.loadOne({
    projectId: check.projectId,
    sessionId: check.sessionId
  })
  if (
    session?.projectId !== check.projectId ||
    session.id !== check.sessionId ||
    !hasNewPromptAdmission(session, check.promptMessageId, check.previousAdmissionIds)
  )
    return
  useWorkspaceOperationErrors.setState((state) => {
    const failure = state.failures[displaySessionId]
    if (failure?.sendCheck !== check) return state
    return {
      failures: {
        ...state.failures,
        [displaySessionId]: { ...failure, sendCheck: undefined, acceptedSessionId: session.id }
      }
    }
  })
}

export function confirmWorkspaceSendRollback(preparationId: string): void {
  const store = useWorkspaceOperationErrors.getState()
  for (const [key, failure] of Object.entries(store.failures)) {
    if (failure.sendCheck?.id !== preparationId) continue
    useWorkspaceOperationErrors.setState(({ failures }) => ({
      failures: {
        ...failures,
        [key]: {
          ...failure,
          sendCheck: undefined,
          reason: 'internal/payload-prompt-not-sent'
        }
      }
    }))
  }
}

const clearWorkspaceOperationError = (sessionId: string): void => {
  useWorkspaceOperationErrors.setState(
    ({ errors, failures, providerValidations, providerTargets, diagnostics }) => {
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
      return {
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
  clearWorkspaceOperationError,
  useWorkspaceElicitationFailures,
  reportWorkspaceElicitationFailure
}
