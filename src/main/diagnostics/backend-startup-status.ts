import { z } from 'zod'
import {
  credentialDiagnosticSchema,
  credentialReasonSchema
} from '../credential-identity/diagnostic'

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
