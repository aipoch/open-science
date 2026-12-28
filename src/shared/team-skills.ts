import { z } from 'zod'
import type { SkillMarketplaceUpdatePreview } from './skill-marketplace'

const teamSkillId = z.string().regex(/^skl_[a-zA-Z0-9_-]{1,92}$/)
export const teamSkillName = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
export const teamSkillVersion = z.string().regex(/^[vV]?[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}$/)
const version = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})$/)
const code = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{8}$/)
const bytes = z.number().int().nonnegative()
const unicode = (max: number): z.ZodString =>
  z.string().refine((value) => !value.includes('\0') && Array.from(value).length <= max)
const ownerName = z
  .string()
  .nullish()
  .transform((value) => value ?? '')
const release = z.object({
  skill_name: teamSkillName,
  display_name: unicode(200),
  code,
  version,
  size_bytes: bytes.positive().max(64 * 1024 * 1024),
  sha256,
  content_sha256: sha256,
  descriptor_sha256: sha256,
  updated_at: z.string()
})
const summary = z.object({
  file_count: z.number().int().positive().max(16_384),
  total_bytes: bytes.max(128 * 1024 * 1024),
  has_scripts: z.boolean(),
  author: z.string(),
  license: z.string()
})
const item = release.extend({
  id: teamSkillId,
  description: unicode(4000),
  category: unicode(64),
  changelog: unicode(1000),
  created_at: z.string(),
  owner: z.object({ id: z.string(), display_name: ownerName }),
  can_update: z.boolean(),
  can_delete: z.boolean(),
  summary
})
const detail = item.extend({
  original_filename: z.string(),
  summary: summary.extend({
    files: z.array(z.object({ path: z.string(), size_bytes: bytes })).max(200),
    files_truncated: z.boolean(),
    skill_md_preview: z.string().max(64 * 1024),
    preview_truncated: z.boolean(),
    declared_version: z.string()
  })
})
const lookup = release.extend({
  id: teamSkillId,
  owner_id: z.string(),
  can_update: z.boolean(),
  changelog: unicode(1000)
})
const categoryItem = z.object({
  value: unicode(64).refine(Boolean),
  label: z.string(),
  labels: z.record(z.string(), z.string()).nullish(),
  enabled: z.boolean(),
  is_default: z.boolean()
})
export const teamSkillResponses = {
  list: z.object({
    items: z.array(item).max(50),
    total: bytes,
    page: z.number().int().positive(),
    page_size: z.number().int().positive().max(50)
  }),
  detail: z.object({ skill: detail }),
  lookup: z.object({ items: z.array(lookup).max(100) }),
  ticket: release.extend({ url: z.string().max(8192), expires_at: z.string() }),
  categories: z.object({
    dictionary: z.object({ code: z.literal('skill_category'), items: z.array(categoryItem) })
  })
}
export type TeamSkill = z.infer<typeof item>
export type TeamSkillDetail = z.infer<typeof detail>
export type TeamSkillLookup = z.infer<typeof lookup>
export type TeamSkillTicket = z.infer<typeof teamSkillResponses.ticket>
export type TeamSkillCategory = z.infer<typeof categoryItem>

export const teamSkillReceiptSchema = z.strictObject({
  serverUrl: z.string().min(1).max(2048),
  orgId: z.string().min(1).max(128),
  skillId: teamSkillId,
  code,
  id: teamSkillName,
  version,
  artifactSha256: sha256,
  contentSha256: sha256,
  descriptorSha256: sha256,
  installedContentSha256: sha256
})
export type TeamSkillReceipt = z.infer<typeof teamSkillReceiptSchema>

const localId = z.string().min(1).max(256)
const token = z.uuid()
export const teamSkillPublishFields = z.strictObject({
  display_name: unicode(200).refine((value) => Boolean(value.trim())),
  description: unicode(4000),
  version: teamSkillVersion,
  category: unicode(64).optional(),
  changelog: unicode(1000).optional()
})
export const teamSkillsRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('local') }),
  z.strictObject({ action: z.literal('categories') }),
  z.strictObject({
    action: z.literal('list'),
    q: unicode(200),
    category: unicode(64),
    page: bytes.positive().max(2_147_483_647)
  }),
  z.strictObject({ action: z.literal('detail'), id: teamSkillId }),
  z.strictObject({ action: z.literal('prepare'), localId }),
  z.strictObject({
    action: z.literal('publish'),
    token,
    fields: teamSkillPublishFields,
    confirmed: z.literal(true)
  }),
  z.strictObject({ action: z.literal('progress'), token }),
  z.strictObject({ action: z.literal('cancel'), token }),
  z.strictObject({ action: z.literal('preview'), id: teamSkillId, descriptor: sha256 }),
  z.strictObject({
    action: z.literal('install'),
    id: teamSkillId,
    descriptor: sha256,
    token: token.optional()
  })
])
export type TeamSkillsRequest = z.infer<typeof teamSkillsRequest>

export type TeamSkillStatus = {
  kind:
    | 'available'
    | 'builtin'
    | 'source-conflict'
    | 'personal'
    | 'local-conflict'
    | 'modified'
    | 'update'
    | 'installed'
    | 'removed'
  localId?: string
  remoteId?: string
  localSource?: 'personal' | 'imported' | 'official' | 'github'
  installedVersion?: string
  offeredVersion?: string
  enabled?: boolean
}
export type TeamSkillLocal = {
  share?: 'share' | 'update'
  status?: TeamSkillStatus
}
export type TeamSkillPrepared = {
  token: string
  skillName: string
  displayName: string
  description: string
  fileCount: number
  sizeBytes: number
  unpackedBytes: number
  hasScripts: boolean
  existing?: TeamSkill
}
export type TeamSkillError =
  | 'cancelled'
  | 'unavailable'
  | 'network'
  | 'timeout'
  | 'integrity'
  | 'package-limit'
  | 'package-invalid'
  | 'source-conflict'
  | 'builtin'
  | 'review-required'
  | 'hidden-files'
  | 'version-changed'
  | 'name-taken'
  | 'version-not-newer'
  | 'storage'
  | 'upload-busy'
  | 'unknown'

export type TeamSkillsResponse = {
  local: Record<string, TeamSkillLocal>
  categories: TeamSkillCategory[]
  list: z.infer<typeof teamSkillResponses.list> & { statuses: Record<string, TeamSkillStatus> }
  detail: { skill: TeamSkillDetail; status: TeamSkillStatus }
  prepare: TeamSkillPrepared
  publish: { skill: TeamSkillDetail; receiptRefreshFailed?: boolean }
  progress: { sent: number; total: number } | null
  cancel: boolean
  preview: SkillMarketplaceUpdatePreview
  install: { id: string; refreshFailed?: boolean }
}
export type TeamSkillsResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: TeamSkillError; owner?: string; code?: string; files?: string[] }

export function isNewerTeamSkillVersion(offered: string, installed: string): boolean {
  if (
    !teamSkillVersion.safeParse(offered).success ||
    !teamSkillVersion.safeParse(installed).success
  )
    return false
  const parts = (value: string): number[] => value.replace(/^[vV]/, '').split('.').map(Number)
  const left = parts(offered)
  const right = parts(installed)
  const changed = left.findIndex((part, index) => part !== right[index])
  return changed >= 0 && left[changed] > right[changed]
}

export function teamSkillCategoryLabel(item: TeamSkillCategory, language: string): string {
  return item.labels?.[language] || item.label || item.value
}

export function teamSkillPublishCategories(
  items: readonly TeamSkillCategory[],
  current?: string
): TeamSkillCategory[] {
  return items.filter((item) => item.enabled === true || item.value === current)
}
