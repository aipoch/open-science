import { z } from 'zod'

export const teamSyncResponseSchema = z.discriminatedUnion('enabled', [
  z.object({
    enabled: z.literal(false)
  }),
  z.object({
    enabled: z.literal(true),
    server_time: z.string().min(1),
    announcement_revision: z.string().regex(/^[0-9]+$/u),
    skills_revision: z.string().regex(/^[0-9]+$/u),
    skills_enabled: z.boolean()
  })
])

export type TeamSyncResponse = z.infer<typeof teamSyncResponseSchema>

export const KNOWN_TEAM_ANNOUNCEMENT_PRIORITIES = ['normal', 'important'] as const
export type TeamAnnouncementPriority = (typeof KNOWN_TEAM_ANNOUNCEMENT_PRIORITIES)[number]
export const teamAnnouncementPrioritySchema = z
  .string()
  .transform((val): TeamAnnouncementPriority => (val === 'important' ? 'important' : 'normal'))

export const KNOWN_TEAM_ANNOUNCEMENT_KINDS = [
  'announcement',
  'skill_uploaded',
  'case_shared'
] as const
export type TeamAnnouncementKind = (typeof KNOWN_TEAM_ANNOUNCEMENT_KINDS)[number]
export const teamAnnouncementKindSchema = z
  .string()
  .transform((val): TeamAnnouncementKind =>
    val === 'skill_uploaded' || val === 'case_shared' ? val : 'announcement'
  )

export const teamAnnouncementSummarySchema = z.object({
  id: z.string().min(1),
  kind: teamAnnouncementKindSchema.optional(),
  target_id: z.string().nullable().optional(),
  target_name: z.string().nullable().optional(),
  title: z.string().min(1),
  priority: teamAnnouncementPrioritySchema,
  publisher: z.string(),
  published_at: z.string().min(1),
  expires_at: z.string().nullable(),
  read_at: z.string().nullable()
})

export type TeamAnnouncementSummary = z.infer<typeof teamAnnouncementSummarySchema>

export const teamAnnouncementListResponseSchema = z.object({
  announcement_revision: z.string().regex(/^[0-9]+$/u),
  server_time: z.string().min(1),
  unread_count: z.number().int().min(0),
  next_expiry_at: z.string().nullable(),
  next_cursor: z.string().nullable(),
  items: z.array(teamAnnouncementSummarySchema)
})

export type TeamAnnouncementListResponse = z.infer<typeof teamAnnouncementListResponseSchema>

export const teamAnnouncementDetailSchema = teamAnnouncementSummarySchema.extend({
  body: z.string()
})

export type TeamAnnouncementDetail = z.infer<typeof teamAnnouncementDetailSchema>

export const teamAnnouncementMarkReadResponseSchema = z.object({
  id: z.string().min(1),
  read_at: z.string().min(1)
})

export type TeamAnnouncementMarkReadResponse = z.infer<
  typeof teamAnnouncementMarkReadResponseSchema
>

export type TeamSkillChangeKind = 'update' | 'removed'

export type TeamSkillChangeItem = Readonly<{
  kind: TeamSkillChangeKind
  dedupeKey: string
  skillId: string
  localSkillId: string
  skillName: string
  displayName: string
  installedVersion: string
  latestVersion?: string
  changelog?: string
  updatedAt?: string
}>

export type TeamNotificationNotice = Readonly<{
  id: string
  connectionKey: string
  importantAnnouncementCount: number
  newSkillCount: number
  newCaseCount: number
  skillUpdateCount: number
  skillRemovedCount: number
  firstAnnouncementTitle?: string
  firstNewSkillName?: string
  firstNewCaseName?: string
  firstSkillName?: string
}>

export type TeamNotificationStatus = 'idle' | 'ready' | 'disabled' | 'unsupported'

export type TeamNotificationSnapshot = Readonly<{
  revision: number
  status: TeamNotificationStatus
  // Opaque identity including the login generation, echoed by actions on this snapshot.
  connectionKey: string
  serverClockOffsetMs?: number
  serverUrl?: string
  orgId?: string
  accountId?: string
  syncing: boolean
  syncError: boolean
  lastSyncedAt?: string
  announcementRevision?: string
  skillsEnabled: boolean
  announcements: readonly TeamAnnouncementSummary[]
  unreadAnnouncementCount: number
  hasMoreAnnouncements: boolean
  loadingMoreAnnouncements: boolean
  skillChanges: readonly TeamSkillChangeItem[]
  unseenSkillChangeKeys: readonly string[]
  hasBadgeDot: boolean
  notice?: TeamNotificationNotice
}>

export type TeamAnnouncementDetailResult =
  | Readonly<{ ok: true; announcement: TeamAnnouncementDetail }>
  | Readonly<{
      ok: false
      code: 'not-found' | 'session-changed' | 'unavailable'
      message?: string
    }>

export type TeamAnnouncementMarkReadResult =
  | Readonly<{ ok: true; id: string; readAt: string }>
  | Readonly<{
      ok: false
      code: 'not-found' | 'session-changed' | 'unavailable'
      message?: string
    }>

export const EMPTY_TEAM_NOTIFICATION_SNAPSHOT: TeamNotificationSnapshot = Object.freeze({
  revision: 0,
  status: 'idle',
  connectionKey: 'none',
  syncing: false,
  syncError: false,
  skillsEnabled: false,
  announcements: [],
  unreadAnnouncementCount: 0,
  hasMoreAnnouncements: false,
  loadingMoreAnnouncements: false,
  skillChanges: [],
  unseenSkillChangeKeys: [],
  hasBadgeDot: false
})
