import { z } from 'zod'
import { CredentialIdentityError } from './credential-identity/identity-contract'
import {
  classifyCredentialFailure,
  credentialDiagnosticSchema,
  credentialReasonSchema
} from './credential-identity/diagnostic'
import { DataDirectoryUnavailableError } from './storage/data-directory-availability'

// Only fixed diagnostic codes cross this private pipe. Never send messages, paths, keys or stacks.
export const backendStartupStatusSchema = z
  .object({
    protocolVersion: z.literal(1),
    attemptId: z.string().uuid(),
    stage: z.enum(['bootstrap', 'credentials', 'storage', 'database', 'runtime', 'endpoint']),
    kind: z.enum(['progress', 'failed', 'ready']),
    code: z
      .enum(['credential-unavailable', 'data-directory-unavailable', 'startup-failed'])
      .optional(),
    reason: credentialReasonSchema.optional(),
    diagnostic: credentialDiagnosticSchema.optional()
  })
  .strict()
  .superRefine((status, context) => {
    if (
      (status.kind === 'failed') !== (status.code !== undefined) ||
      (status.code === 'data-directory-unavailable' && status.stage !== 'storage') ||
      (status.reason !== undefined && status.code !== 'credential-unavailable') ||
      (status.diagnostic !== undefined && status.code !== 'credential-unavailable')
    )
      context.addIssue({ code: 'custom', message: 'Invalid startup status fields.' })
  })
export type BackendStartupStatus = z.infer<typeof backendStartupStatusSchema>

export function backendStartupLogFields(
  status: BackendStartupStatus & { elapsedMs: number }
): Record<string, unknown> {
  return {
    requestId: status.attemptId,
    startupStage: status.stage,
    status: status.kind,
    errorCategory: status.code,
    elapsedMs: status.elapsedMs,
    ...(status.code === 'credential-unavailable'
      ? { startupFailure: classifyCredentialFailure(status.reason, status.diagnostic) }
      : {})
  }
}

export class DesktopBackendStartupError extends Error {
  readonly credentialFailure?: CredentialIdentityError
  readonly dataDirectoryUnavailable: boolean
  constructor(
    message: string,
    readonly stage: BackendStartupStatus['stage'],
    readonly canRetry: boolean,
    readonly logs: string,
    status?: BackendStartupStatus
  ) {
    super(message)
    this.name = 'DesktopBackendStartupError'
    this.dataDirectoryUnavailable = status?.code === 'data-directory-unavailable'
    if (status?.code === 'credential-unavailable')
      this.credentialFailure = new CredentialIdentityError(
        status.reason ?? 'credential-unavailable',
        undefined,
        status.diagnostic
      )
  }
}

// The reporter is owned by this launch attempt only. Its channel must not keep an otherwise
// finished backend alive, and losing Electron must not terminate the independent Node runtime.
// Capture the launch identity before the reporter removes it from the environment. The backend
// uses the same value to bind a credential inventory handoff without leaking it to descendants.
export let backendStartupAttemptId: string | undefined

export function createBackendStartupReporter(): {
  phase(stage: BackendStartupStatus['stage']): void
  failed(error: unknown): void
  ready(): void
} {
  const attemptId = process.env.OPEN_SCIENCE_STARTUP_ATTEMPT
  backendStartupAttemptId = attemptId
  delete process.env.OPEN_SCIENCE_STARTUP_ATTEMPT
  if (attemptId) process.channel?.unref()
  let stage: BackendStartupStatus['stage'] = 'bootstrap'
  const send = (fields: Partial<BackendStartupStatus>): void => {
    if (!attemptId || !process.send || !process.connected) return
    const status = backendStartupStatusSchema.safeParse({
      protocolVersion: 1,
      attemptId,
      stage,
      kind: 'progress',
      ...fields
    })
    if (!status.success) return
    try {
      process.send(status.data, () => {
        /* Closing the parent pipe is not a runtime failure. */
      })
    } catch {
      /* The parent may disappear between connected and send. */
    }
  }
  return {
    phase(next) {
      stage = next
      send({})
    },
    failed(error) {
      if (stage === 'storage' && error instanceof DataDirectoryUnavailableError) {
        send({ kind: 'failed', code: 'data-directory-unavailable' })
        return
      }
      if (error instanceof CredentialIdentityError) {
        send({
          kind: 'failed',
          code: 'credential-unavailable',
          ...classifyCredentialFailure(error.reason, error.diagnostic)
        })
        return
      }
      send({ kind: 'failed', code: 'startup-failed' })
    },
    ready() {
      send({ kind: 'ready' })
    }
  }
}
