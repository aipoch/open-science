import type {
  SkillReleaseConflictReason,
  SkillReleaseUpdateGuard,
  SkillReleaseUpdatePreview,
  SkillReleaseInstallation
} from '@aipoch/skills/document'

export const OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID = 'official'

export const skillMarketplaceCategories = [
  'Academic Writing',
  'Data Analysis',
  'Evidence Insight',
  'Protocol Design',
  'Other'
] as const

export const skillMarketplaceRepository = 'https://github.com/aipoch/openscience-skill-marketplace'

// Catalogs may describe prereleases, but installation and updates offer stable releases only.
export const skillMarketplaceStableVersionPattern =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

export type SkillMarketplaceSourceKind =
  | 'official'
  | 'github'
  | 'openscience-skill-json'
  | 'openscience-specialist-json'
  | 'skillhub'
  | 'skills-sh'

export type SkillMarketplaceSourceTrust = 'official' | 'verified' | 'user-approved'

export type SkillMarketplaceSourceView = {
  id: string
  kind: SkillMarketplaceSourceKind
  name: string
  url: string
  ref?: string
  subpath?: string
  trust: SkillMarketplaceSourceTrust
  removable: boolean
  hasAuthToken?: boolean
  keyId?: string
  keyFingerprint?: string
  remoteSearch?: boolean
  supportsBatch?: boolean
  lastRefreshedAt?: string
}

export type InspectSkillMarketplaceSourceRequest = {
  url: string
  kind?: Exclude<SkillMarketplaceSourceKind, 'official'>
  name?: string
  authToken?: string
}

export type SkillMarketplaceSourceCandidate = {
  candidateToken: string
  kind: Exclude<SkillMarketplaceSourceKind, 'official'>
  name: string
  url: string
  ref?: string
  subpath?: string
  trust: Exclude<SkillMarketplaceSourceTrust, 'official'>
  keyId?: string
  keyFingerprint?: string
  skillCount?: number
  hasAuthToken?: boolean
  summary?: string
}

export type AddSkillMarketplaceSourceRequest = {
  candidateToken: string
  name?: string
}

export type RemoveSkillMarketplaceSourceRequest = {
  sourceId: string
}

export type SkillMarketplaceSecurityAudit = {
  provider: string
  status: 'pass' | 'warn' | 'fail' | 'unknown'
  summary?: string
  reportUrl?: string
}

export type SkillMarketplaceEntry = {
  id: string
  displayName: string
  summary: string
  category: string
  version: string
  authors?: { name: string; url?: string }[]
  publisher: { name: string; url: string }
  source: { repository: string; commit: string; path: string }
  license: string
  evaluation?: {
    kind: 'upstream-self-assessment'
    score: number
    maxScore: number
    reportUrl: string
    evaluatedOn?: string
    evaluatorVersion?: string
    skillVersion?: string
    staticScore?: { score: number; maxScore: number }
    dynamicScore?: { score: number; maxScore: number }
  }
  sourceId?: string
  sourceKind?: SkillMarketplaceSourceKind
  sourceName?: string
  skillName?: string
  /** Stable source-scoped local identity. The card continues to display displayName. */
  installationKey?: string
  remoteId?: string
  installable?: boolean
  categoryLabel?: string
  stats?: { downloads?: number; installs?: number; stars?: number }
  homepageUrl?: string
  providedBySpecialist?: { id: string; displayName: string; version: string }
}

export function isSkillMarketplaceEntryInstallable(
  entry: Pick<SkillMarketplaceEntry, 'version' | 'installable'>
): boolean {
  return entry.installable ?? skillMarketplaceStableVersionPattern.test(entry.version)
}

export type SkillMarketplaceCatalog = {
  // Transient cache hint; never part of the signed catalog or installed receipts.
  revalidate?: boolean
  // The verified 64-hex catalog revision, independent of CDN/GitHub transport.
  snapshotId: string
  revision: string
  entries: SkillMarketplaceEntry[]
  // App-local projection, never part of the signed publisher catalog.
  installations?: Record<string, SkillMarketplaceInstallation>
  sourceId?: string
  sourceKind?: SkillMarketplaceSourceKind
  sourceName?: string
  sourceTrust?: SkillMarketplaceSourceTrust
  categories?: { id: string; label: string; labelZh?: string }[]
  sortOptions?: { id: string; labelKey: string }[]
  pagination?: { page: number; pageSize: number; total?: number; hasMore: boolean }
  notice?: string
}

export type SkillMarketplaceCatalogRequest = {
  forceRefresh?: boolean
  // Reconcile local installations against this verified snapshot without remote discovery.
  snapshotId?: string
  sourceId?: string
  query?: string
  category?: string
  sort?: string
  page?: number
  pageSize?: number
  locale?: string
}

export type SkillMarketplaceDetailRequest = {
  snapshotId: string
  id: string
  sourceId?: string
  previewUpdate?: boolean
}
export type SkillMarketplaceConflictReason = SkillReleaseConflictReason
export type SkillMarketplaceUpdateGuard = SkillReleaseUpdateGuard
export type SkillMarketplaceInstallation = SkillReleaseInstallation
export type SkillMarketplaceUpdateImpact = {
  mainEnabled: boolean
  specialists: { id: string; name: string }[]
}
export type SkillMarketplaceUpdatePreview = SkillReleaseUpdatePreview & SkillMarketplaceUpdateImpact

export type SkillMarketplaceInstallRequest = Pick<
  SkillMarketplaceDetailRequest,
  'snapshotId' | 'id' | 'sourceId'
> & {
  // null is an explicit first install, a version is an optimistic update precondition.
  expectedVersion: string | null
  updateToken?: string
}
export type SkillMarketplaceInstallResult =
  | {
      ok: true
      value: {
        id: string
        status: 'imported' | 'unchanged' | 'updated'
        version: string
        refreshFailed?: boolean
      }
    }
  | {
      ok: false
      error: 'network' | 'integrity' | 'snapshot-unavailable' | 'conflict' | 'installation-failed'
      reason?: SkillMarketplaceConflictReason
    }

// Memory-only installation jobs; these states are not persisted Skill states.
export type SkillMarketplaceBatchRequest = {
  snapshotId: string
  sourceId?: string
  items: { id: string; version: string; expectedVersion: string | null }[]
}
export type SkillMarketplaceBatch = Omit<SkillMarketplaceBatchRequest, 'items'> & {
  id: string
  status: 'running' | 'stopping' | 'completed' | 'stopped'
  items: (SkillMarketplaceBatchRequest['items'][number] & {
    status: 'queued' | 'installing' | 'succeeded' | 'failed' | 'skipped' | 'stopped'
    result?: SkillMarketplaceInstallResult
  })[]
  refreshFailed?: boolean
}
export type SkillMarketplaceBatchStartResult =
  | { ok: true; value: SkillMarketplaceBatch }
  | { ok: false; error: 'invalid-request' | 'busy' | 'snapshot-unavailable' }
export type SkillMarketplaceDetail = {
  entry: SkillMarketplaceEntry
  licenseEvidence: { url: string; sha256: string }[]
  installation?: SkillMarketplaceInstallation
  updatePreview?: SkillMarketplaceUpdatePreview
  readmeMarkdown?: string
  files?: string[]
  securityAudits?: SkillMarketplaceSecurityAudit[]
  sourceUrl?: string
  sourceTrust?: SkillMarketplaceSourceTrust
}

// Transport-safe failures; these are transient browsing results, not installed Skill states.
export type SkillMarketplaceResult<T> =
  { ok: true; value: T } | { ok: false; error: 'network' | 'integrity' | 'snapshot-unavailable' }
