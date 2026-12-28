import { z } from 'zod'
import type { TeamView } from './team'

export const TEAM_CASE_DEFAULT_PAGE_SIZE = 20
export const TEAM_CASE_MAX_PAGE_SIZE = 50
export const TEAM_CASE_MAX_QUERY_LENGTH = 200
export const TEAM_CASE_NAME_MAX_LENGTH = 200
export const TEAM_CASE_DESCRIPTION_MAX_LENGTH = 4000
export const TEAM_CASE_ID_REGEX = /^[A-Za-z0-9_-]{3,96}$/
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i

export function unicodeCharacterLength(value: string): number {
  return Array.from(value).length
}

export function clampTeamCaseName(value: string | undefined, fallback = 'Session'): string {
  const cleanFallback = Array.from((fallback || 'Session').replaceAll('\0', '').trim())
    .slice(0, TEAM_CASE_NAME_MAX_LENGTH)
    .join('')
    .trim()
  const cleaned = (value ?? '').replaceAll('\0', '').trim()
  if (!cleaned) return cleanFallback || 'Session'
  return (
    Array.from(cleaned).slice(0, TEAM_CASE_NAME_MAX_LENGTH).join('').trim() ||
    cleanFallback ||
    'Session'
  )
}

export function isValidTeamCaseId(value: string): boolean {
  return TEAM_CASE_ID_REGEX.test(value)
}

export function normalizeTeamCaseSearchQuery(value?: string): string {
  return value ? value.trim() : ''
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]'
}

export function isAllowedTeamCaseDownloadUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl)
    if (url.username || url.password) return false
    if (url.protocol === 'https:') return true
    return url.protocol === 'http:' && isLoopbackHost(url.hostname)
  } catch {
    return false
  }
}

export function isAllowedTeamDownloadUrlForServer(
  rawUrl: string,
  serverUrl?: string | null
): boolean {
  if (!isAllowedTeamCaseDownloadUrl(rawUrl)) return false
  if (new URL(rawUrl).protocol !== 'http:') return true
  return (
    Boolean(serverUrl) &&
    isAllowedTeamCaseDownloadUrl(serverUrl!) &&
    new URL(serverUrl!).protocol === 'http:'
  )
}

/**
 * Computes an identity key representing the active Team connection/session context so both main and
 * renderer can discard stale Team case searches and cancel in-flight downloads when the user signs
 * out or switches account, team, or server.
 */
export function buildTeamConnectionKey(
  team: Pick<TeamView, 'state' | 'serverUrl' | 'accountId' | 'orgId'> | undefined
): string {
  if (!team) return 'none'
  if (team.state !== 'authenticated') return `${team.state}:${team.serverUrl ?? ''}`
  return JSON.stringify([team.state, team.serverUrl ?? '', team.orgId ?? '', team.accountId])
}

export const teamCaseIdSchema = z.string().regex(TEAM_CASE_ID_REGEX)

export const listTeamCasesQuerySchema = z.object({
  q: z
    .string()
    .refine((value) => !value.includes('\0'), {
      message: 'Search query must not contain NUL characters.'
    })
    .refine((value) => Array.from(value.trim()).length <= TEAM_CASE_MAX_QUERY_LENGTH, {
      message: `Search query must be at most ${TEAM_CASE_MAX_QUERY_LENGTH} characters.`
    })
    .optional(),
  page: z.number().int().min(1).max(2_147_483_647).optional(),
  pageSize: z.number().int().min(1).max(TEAM_CASE_MAX_PAGE_SIZE).optional()
})

export const teamCaseOwnerSchema = z.object({
  id: z.string().min(1),
  display_name: z
    .string()
    .nullish()
    .transform((value) => value ?? '')
})

export const teamCaseOmissionSchema = z.object({
  kind: z.string().min(1),
  description: z
    .string()
    .nullish()
    .transform((value) => value ?? '')
})

export const teamCaseSummarySchema = z.object({
  schema_version: z.number().int().min(1),
  features: z
    .array(z.string())
    .nullish()
    .transform((value) => value ?? []),
  file_count: z.number().int().nonnegative(),
  total_bytes: z.number().int().nonnegative(),
  excluded_files: z.number().int().nonnegative(),
  omission_count: z.number().int().nonnegative(),
  omissions: z
    .array(teamCaseOmissionSchema)
    .nullish()
    .transform((value) => value ?? [])
})

export const teamCaseItemSchema = z.object({
  id: teamCaseIdSchema,
  name: z.string().min(1),
  code: z.string().min(1),
  description: z
    .string()
    .nullish()
    .transform((value) => value ?? ''),
  size_bytes: z.number().int().nonnegative(),
  sha256: z
    .string()
    .regex(SHA256_HEX_REGEX)
    .transform((value) => value.toLowerCase()),
  created_at: z.string().min(1),
  owner: teamCaseOwnerSchema,
  can_delete: z
    .boolean()
    .nullish()
    .transform((value) => value ?? undefined),
  summary: teamCaseSummarySchema
})

export const teamCasesPageSchema = z.object({
  items: z.array(teamCaseItemSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().min(1),
  page_size: z.number().int().min(1).max(TEAM_CASE_MAX_PAGE_SIZE)
})

export const teamCaseDetailSchema = teamCaseItemSchema.extend({
  original_filename: z
    .string()
    .nullish()
    .transform((value) => value ?? '')
})

export const teamCaseDetailResponseSchema = z.object({
  case: teamCaseDetailSchema
})

export const teamCaseDownloadTicketSchema = z.object({
  url: z.string().refine(isAllowedTeamCaseDownloadUrl, {
    message: 'Download URL must use https (or localhost http for development).'
  }),
  expires_at: z.string().refine((value) => Number.isFinite(Date.parse(value)), {
    message: 'Download ticket expiration must be a valid ISO timestamp.'
  }),
  size_bytes: z.number().int().positive(),
  sha256: z
    .string()
    .regex(SHA256_HEX_REGEX)
    .transform((value) => value.toLowerCase()),
  name: z.string().min(1),
  code: z.string().min(1)
})

export const teamCaseUploadMetadataSchema = z
  .object({
    name: z
      .string()
      .refine((value) => !value.includes('\0'), {
        message: 'Case name must not contain NUL characters.'
      })
      .transform((value) => value.trim())
      .refine((value) => value.length >= 1, {
        message: 'Case name is required.'
      })
      .refine((value) => unicodeCharacterLength(value) <= TEAM_CASE_NAME_MAX_LENGTH, {
        message: `Case name must be at most ${TEAM_CASE_NAME_MAX_LENGTH} characters.`
      }),
    description: z
      .string()
      .refine((value) => !value.includes('\0'), {
        message: 'Case description must not contain NUL characters.'
      })
      .transform((value) => value.trim())
      .refine((value) => unicodeCharacterLength(value) <= TEAM_CASE_DESCRIPTION_MAX_LENGTH, {
        message: `Case description must be at most ${TEAM_CASE_DESCRIPTION_MAX_LENGTH} characters.`
      })
      .default('')
  })
  .strict()

export const teamCaseUploadedSummarySchema = z
  .object({
    id: teamCaseIdSchema,
    name: z.string().min(1),
    code: z.string().min(1)
  })
  .strict()

export const teamCaseErrorCodeSchema = z.enum([
  'unconfigured',
  'signed-out',
  'expired',
  'storage-not-configured',
  'storage-unavailable',
  'not-found',
  'forbidden',
  'license-inactive',
  'seat-required',
  'org-inactive',
  'account-disabled',
  'no-organization',
  'rate-limited',
  'package-too-large',
  'package-invalid',
  'unsupported-package',
  'upload-in-progress',
  'upload-timeout',
  'network',
  'timeout',
  'cancelled',
  'invalid-response',
  'verification-failed',
  'url-expired',
  'capacity',
  'import-busy',
  'unknown'
])

export type TeamCaseOwner = z.infer<typeof teamCaseOwnerSchema>
export type TeamCaseOmission = z.infer<typeof teamCaseOmissionSchema>
export type TeamCaseSummary = z.infer<typeof teamCaseSummarySchema>
export type TeamCaseItem = z.infer<typeof teamCaseItemSchema>
export type TeamCasesPage = z.infer<typeof teamCasesPageSchema>
export type TeamCaseDetail = z.infer<typeof teamCaseDetailSchema>
export type TeamCaseDownloadTicket = z.infer<typeof teamCaseDownloadTicketSchema>
export type ListTeamCasesQuery = z.infer<typeof listTeamCasesQuerySchema>
export type TeamCaseUploadMetadata = z.infer<typeof teamCaseUploadMetadataSchema>
export type TeamCaseUploadedSummary = z.infer<typeof teamCaseUploadedSummarySchema>
export type TeamCaseErrorCode = z.infer<typeof teamCaseErrorCodeSchema>

export type TeamCaseDownloadState =
  'preparing' | 'downloading' | 'verifying' | 'handed-off' | 'cancelled' | 'failed'

export type TeamCaseDownloadSnapshot = {
  caseId: string
  name: string
  code: string
  state: TeamCaseDownloadState
  completedBytes: number
  totalBytes?: number
  errorCode?: TeamCaseErrorCode
  message?: string
}

export const listTeamCasesResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), page: teamCasesPageSchema }),
  z.object({
    ok: z.literal(false),
    errorCode: teamCaseErrorCodeSchema,
    message: z.string().optional()
  })
])

export const getTeamCaseDetailResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), case: teamCaseDetailSchema }),
  z.object({
    ok: z.literal(false),
    errorCode: teamCaseErrorCodeSchema,
    message: z.string().optional()
  })
])

export const importTeamCaseResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('handed-off'), caseId: teamCaseIdSchema }),
  z.object({ status: z.literal('cancelled'), caseId: teamCaseIdSchema }),
  z.object({
    status: z.literal('failed'),
    caseId: teamCaseIdSchema,
    errorCode: teamCaseErrorCodeSchema,
    message: z.string().optional()
  })
])

export const cancelTeamCaseImportResultSchema = z.object({
  cancelled: z.boolean()
})

export type ListTeamCasesResult = z.infer<typeof listTeamCasesResultSchema>
export type GetTeamCaseDetailResult = z.infer<typeof getTeamCaseDetailResultSchema>
export type ImportTeamCaseResult = z.infer<typeof importTeamCaseResultSchema>
export type CancelTeamCaseImportResult = z.infer<typeof cancelTeamCaseImportResultSchema>

export const teamCaseCommandContracts = {
  list: {
    args: z.union([z.tuple([]), z.tuple([listTeamCasesQuerySchema.optional()])]),
    result: listTeamCasesResultSchema
  },
  detail: {
    args: z.tuple([teamCaseIdSchema]),
    result: getTeamCaseDetailResultSchema
  },
  import: {
    args: z.tuple([teamCaseIdSchema]),
    result: importTeamCaseResultSchema
  },
  cancelImport: {
    args: z.union([z.tuple([]), z.tuple([teamCaseIdSchema.optional()])]),
    result: cancelTeamCaseImportResultSchema
  }
}

export function parseTeamCasesPage(raw: unknown): TeamCasesPage | null {
  const parsed = teamCasesPageSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

export function parseTeamCaseDetailResponse(raw: unknown): TeamCaseDetail | null {
  const parsed = teamCaseDetailResponseSchema.safeParse(raw)
  return parsed.success ? parsed.data.case : null
}

export function parseTeamCaseDownloadTicket(raw: unknown): TeamCaseDownloadTicket | null {
  const parsed = teamCaseDownloadTicketSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}
