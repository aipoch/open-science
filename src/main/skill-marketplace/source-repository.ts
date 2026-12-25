import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import {
  DurableJsonRecoveryBarrierError,
  readDurableJsonFile,
  writeDurableJsonFile
} from '@aipoch/durable-files'
import {
  OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID,
  type SkillMarketplaceSourceKind,
  type SkillMarketplaceSourceTrust,
  type SkillMarketplaceSourceView
} from '../../shared/skill-marketplace'
import { parseSafeExternalHttpsUrl } from './source-url'

export function isSourceRecoveryError(error: unknown): error is DurableJsonRecoveryBarrierError {
  return error instanceof DurableJsonRecoveryBarrierError
}

export type SubscribedSkillMarketplaceSourceKind = Exclude<SkillMarketplaceSourceKind, 'official'>
export type SubscribedSkillMarketplaceSourceTrust = Exclude<SkillMarketplaceSourceTrust, 'official'>

export type StoredSkillMarketplaceSource = {
  id: string
  kind: SubscribedSkillMarketplaceSourceKind
  name: string
  url: string
  ref?: string
  subpath?: string
  trust: SubscribedSkillMarketplaceSourceTrust
  keyId?: string
  publicKey?: string
  keyFingerprint?: string
  authTokenRef?: string
  createdAt: string
  lastRefreshedAt?: string
}

const sourceKindSchema = z.enum([
  'github',
  'openscience-skill-json',
  'openscience-specialist-json',
  'skillhub',
  'skills-sh'
])

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/i)

const httpsUrlSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => {
    const url = parseSafeExternalHttpsUrl(value)
    return url && !url.search && !url.hash
  })

const storedSourceSchema = z
  .strictObject({
    id: z
      .string()
      .min(1)
      .max(128)
      .refine((value) => value !== OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID),
    kind: sourceKindSchema,
    name: z.string().trim().min(1).max(200),
    url: httpsUrlSchema,
    ref: z.string().trim().min(1).max(255).optional(),
    subpath: z.string().trim().min(1).max(1024).optional(),
    trust: z.enum(['verified', 'user-approved']),
    keyId: z.string().min(1).max(128).optional(),
    publicKey: z.string().min(1).max(1024).optional(),
    keyFingerprint: sha256Schema.optional(),
    authTokenRef: z.string().min(1).max(16384).optional(),
    createdAt: z.string().datetime(),
    lastRefreshedAt: z.string().datetime().optional()
  })
  .refine((source) =>
    source.trust === 'verified'
      ? (source.kind === 'openscience-skill-json' ||
          source.kind === 'openscience-specialist-json') &&
        Boolean(source.publicKey && source.keyFingerprint && source.keyId)
      : !source.publicKey && !source.keyFingerprint && !source.keyId
  )

const documentSchema = z
  .strictObject({
    version: z.literal(1),
    sources: z.array(storedSourceSchema).max(50)
  })
  .refine(
    (document) =>
      new Set(document.sources.map((source) => source.id)).size === document.sources.length
  )

export function buildSkillMarketplaceSourceId(
  kind: SubscribedSkillMarketplaceSourceKind,
  canonicalUrl: string,
  ref?: string,
  subpath?: string
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([kind, canonicalUrl, ref ?? null, subpath ?? null]))
    .digest('hex')
    .slice(0, 24)
  return `${kind}-${digest}`
}

export function toSkillMarketplaceSourceView(
  source: StoredSkillMarketplaceSource
): SkillMarketplaceSourceView {
  return {
    id: source.id,
    kind: source.kind,
    name: source.name,
    url: source.url,
    ...(source.ref ? { ref: source.ref } : {}),
    ...(source.subpath ? { subpath: source.subpath } : {}),
    trust: source.trust,
    removable: true,
    ...(source.authTokenRef ? { hasAuthToken: true } : {}),
    ...(source.keyId ? { keyId: source.keyId } : {}),
    ...(source.keyFingerprint ? { keyFingerprint: source.keyFingerprint } : {}),
    remoteSearch: source.kind === 'skillhub' || source.kind === 'skills-sh',
    supportsBatch: source.kind !== 'skillhub' && source.kind !== 'skills-sh',
    ...(source.lastRefreshedAt ? { lastRefreshedAt: source.lastRefreshedAt } : {})
  }
}

export class SkillMarketplaceSourceRepository {
  private readonly path: string
  private queue: Promise<void> = Promise.resolve()

  constructor(configRoot: string) {
    this.path = join(configRoot, 'skill-marketplace-sources.json')
  }

  async list(): Promise<StoredSkillMarketplaceSource[]> {
    const result = await readDurableJsonFile(this.path, (contents) => {
      try {
        return documentSchema.parse(JSON.parse(contents)).sources
      } catch {
        throw new DurableJsonRecoveryBarrierError(
          'Skill Marketplace source configuration is unreadable. The original file has been preserved.'
        )
      }
    })
    return result.status === 'found' ? result.value : []
  }

  async get(sourceId: string): Promise<StoredSkillMarketplaceSource | undefined> {
    if (!sourceId || sourceId === OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID) return undefined
    const sources = await this.list()
    return sources.find((source) => source.id === sourceId)
  }

  async add(source: StoredSkillMarketplaceSource): Promise<StoredSkillMarketplaceSource[]> {
    const validated = storedSourceSchema.parse(source)
    return this.mutate((sources) => {
      // Compare against the last committed pin inside the same serialized update.
      const existing = sources.find((item) => item.id === validated.id)
      if (
        existing?.publicKey &&
        (validated.trust !== 'verified' ||
          validated.keyId !== existing.keyId ||
          validated.keyFingerprint !== existing.keyFingerprint ||
          validated.publicKey !== existing.publicKey)
      ) {
        throw new Error('Pinned Marketplace signing key mismatch.')
      }
      return [...sources.filter((item) => item.id !== validated.id), validated]
    })
  }

  async remove(sourceId: string): Promise<StoredSkillMarketplaceSource[]> {
    if (!sourceId || sourceId === OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID) {
      throw new Error('The Official Skill Marketplace source cannot be removed.')
    }
    return this.mutate((sources) => sources.filter((source) => source.id !== sourceId))
  }

  markRefreshed(sourceId: string, refreshedAt: string): Promise<StoredSkillMarketplaceSource[]> {
    return this.mutate((sources) =>
      sources.map((source) =>
        source.id === sourceId ? { ...source, lastRefreshedAt: refreshedAt } : source
      )
    )
  }

  private mutate(
    update: (sources: StoredSkillMarketplaceSource[]) => StoredSkillMarketplaceSource[]
  ): Promise<StoredSkillMarketplaceSource[]> {
    const run = this.queue.then(async () => {
      const document = documentSchema.parse({ version: 1, sources: update(await this.list()) })
      await writeDurableJsonFile(this.path, JSON.stringify(document, null, 2) + '\n')
      return document.sources
    })
    this.queue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }
}
