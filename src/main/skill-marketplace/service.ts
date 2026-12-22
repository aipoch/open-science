import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { ApplicationCommandErrorCode } from '../../shared/application-command-contract'
import {
  OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID,
  type AddSkillMarketplaceSourceRequest,
  type InspectSkillMarketplaceSourceRequest,
  type RemoveSkillMarketplaceSourceRequest,
  type SkillMarketplaceCatalog,
  type SkillMarketplaceCatalogRequest,
  type SkillMarketplaceDetail,
  type SkillMarketplaceDetailRequest,
  type SkillMarketplaceBatchRequest,
  type SkillMarketplaceEntry,
  type SkillMarketplaceResult,
  type SkillMarketplaceSourceCandidate,
  type SkillMarketplaceSourceView
} from '../../shared/skill-marketplace'
import type { FetchLike } from '@aipoch/skills/sources'
import { createLogger } from '@aipoch/diagnostics/node'
import {
  AdapterIntegrityError,
  AdapterNetworkError,
  AdapterValidationError,
  SourceCredentialUnavailableError,
  defaultResolveHostAddresses,
  downloadSubscribedSourcePackage,
  evictSourceAdapterCaches,
  inspectExternalSkillSource,
  loadSubscribedSourceCatalog,
  loadSubscribedSourceDetail,
  mapWithConcurrency
} from './adapters'
import {
  marketplaceReceiptSchema,
  verifyMarketplacePackage,
  type AnyMarketplacePackage
} from './package'
import {
  toMarketplaceEntry,
  verifyMarketplaceDetail,
  verifyMarketplaceIndex,
  verifyMarketplaceRoot,
  type MarketplaceRoot
} from './protocol'
import { sha256 } from './protocol'
import {
  OFFICIAL_SKILL_MARKETPLACE_SOURCE as source,
  OFFICIAL_SKILL_MARKETPLACE_SOURCE_VIEW
} from './source'
import {
  isSourceRecoveryError,
  SkillMarketplaceSourceRepository,
  toSkillMarketplaceSourceView,
  type StoredSkillMarketplaceSource
} from './source-repository'
import { subscribedInstallationKey } from './source-package'

const CATALOG_TTL_MS = 5 * 60 * 1000
const DETAIL_CACHE_LIMIT = 128
const CANDIDATE_TTL_MS = 10 * 60 * 1000
const MAX_PENDING_CANDIDATES = 20
const MAX_SUBSCRIBED_SNAPSHOTS = 24
const REFRESH_MARK_THROTTLE_MS = 60 * 1000

export function classifySkillMarketplaceSourceError(error: unknown): {
  code: ApplicationCommandErrorCode
  message: string
} {
  if (error instanceof AdapterValidationError || error instanceof z.ZodError) {
    return {
      code: 'invalid-command-arguments',
      message:
        error instanceof AdapterValidationError
          ? error.message
          : 'Invalid Skill Marketplace source request.'
    }
  }
  if (error instanceof SourceCredentialUnavailableError) {
    return { code: 'settings-credential-unavailable', message: error.message }
  }
  if (isSourceRecoveryError(error)) {
    return { code: 'settings-storage-unavailable', message: error.message }
  }
  if (
    error instanceof Error &&
    /credential storage|keychain|decrypt|encrypt|safeStorage/i.test(error.message)
  ) {
    return { code: 'settings-credential-unavailable', message: error.message }
  }
  return {
    code: 'command-failed',
    message: error instanceof Error ? error.message : 'Skill Marketplace operation failed.'
  }
}

const safeDetailId = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !value.includes('\0') && !value.includes('\r') && !value.includes('\n'))

const officialSlug = z
  .string()
  .max(128)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)

const inspectSourceRequest = z.strictObject({
  url: z.string().trim().min(1).max(4096),
  kind: z
    .enum([
      'github',
      'openscience-skill-json',
      'openscience-specialist-json',
      'skillhub',
      'skills-sh'
    ])
    .optional(),
  name: z.string().trim().min(1).max(200).optional(),
  authToken: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .refine((value) => !/[\r\n\0]/.test(value))
    .optional()
})

const addSourceRequest = z.strictObject({
  candidateToken: z.string().uuid(),
  name: z.string().trim().min(1).max(200).optional()
})

const removeSourceRequest = z.strictObject({
  sourceId: z.string().min(1).max(128)
})

const catalogRequest = z
  .strictObject({
    forceRefresh: z.boolean().optional(),
    snapshotId: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    sourceId: z.string().min(1).max(128).optional(),
    query: z.string().max(256).optional(),
    category: z.string().max(200).optional(),
    sort: z.string().max(64).optional(),
    page: z.number().int().min(1).max(1000).optional(),
    pageSize: z.number().int().min(1).max(200).optional(),
    locale: z.string().max(32).optional()
  })
  .refine((value) => !value.snapshotId || value.forceRefresh === undefined)

const detailRequest = z
  .strictObject({
    snapshotId: z.string().regex(/^[a-f0-9]{64}$/),
    id: safeDetailId,
    sourceId: z.string().min(1).max(128).optional()
  })
  .refine(
    (value) =>
      (value.sourceId && value.sourceId !== OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID) ||
      officialSlug.safeParse(value.id).success
  )

class NetworkError extends Error {}

export type SkillMarketplaceServiceOptions = {
  sourceRepository?: SkillMarketplaceSourceRepository
  getGitHubFetch?: (tokenOverride?: string) => Promise<FetchLike>
  encryptToken?: (plaintext: string) => string
  decryptToken?: (encrypted: string) => string | undefined
  onSourceInvalidated?: (sourceId: string) => void
  installedEntryIds?: (entries: SkillMarketplaceEntry[]) => Promise<Set<string>>
  enableDnsPreflight?: boolean
  resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>
}

type SubscribedSnapshot = {
  source: StoredSkillMarketplaceSource
  snapshotId: string
  revision: string
  queryKey: string
  entryMap: Map<string, SkillMarketplaceEntry>
  entryContexts: Map<string, unknown>
  allEntries: SkillMarketplaceEntry[]
  catalogMeta: Omit<
    SkillMarketplaceCatalog,
    'snapshotId' | 'revision' | 'entries' | 'installations' | 'revalidate'
  >
}

function isOfficialSourceId(sourceId?: string): boolean {
  return !sourceId || sourceId === OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID
}

function isRemoteSearchSource(kind: StoredSkillMarketplaceSource['kind']): boolean {
  return kind === 'skillhub' || kind === 'skills-sh'
}

function isNetworkOrAbortError(error: unknown): boolean {
  if (error instanceof NetworkError || error instanceof AdapterNetworkError) return true
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

// Owns remote verification; package writes remain in the existing UserSkillRepository transaction.
export class SkillMarketplaceService {
  private readonly snapshots = new Map<string, MarketplaceRoot>()
  private readonly subscribedSnapshots = new Map<string, SubscribedSnapshot>()
  private readonly retainedSnapshots = new Map<string, number>()
  private readonly sourceLifetimes = new Map<string, AbortController>()
  private pending?: Promise<SkillMarketplaceResult<SkillMarketplaceCatalog>>
  private current?: { catalog: SkillMarketplaceCatalog; checkedAt: number }
  private readonly subscribedPending = new Map<
    string,
    Promise<SkillMarketplaceResult<SkillMarketplaceCatalog>>
  >()
  private readonly subscribedCurrent = new Map<
    string,
    { catalog: SkillMarketplaceCatalog; checkedAt: number; snapshotId: string }
  >()
  private readonly latestSubscribedByQuery = new Map<string, string>()
  private readonly details = new Map<string, SkillMarketplaceDetail>()
  private readonly pendingDetails = new Map<
    string,
    Promise<SkillMarketplaceResult<SkillMarketplaceDetail>>
  >()
  private readonly pendingCandidates = new Map<
    string,
    {
      candidate: SkillMarketplaceSourceCandidate
      source: Omit<StoredSkillMarketplaceSource, 'createdAt'>
      callerId: string
      expiresAt: number
    }
  >()
  private readonly sourceGenerations = new Map<string, number>()
  private readonly lastRefreshedMarkedAt = new Map<string, number>()

  constructor(
    private readonly fetch: typeof globalThis.fetch = globalThis.fetch,
    private readonly options: SkillMarketplaceServiceOptions = {}
  ) {}

  private get resolveHostAddresses():
    ((hostname: string) => Promise<readonly string[]>) | undefined {
    return (
      this.options.resolveHostAddresses ??
      (this.options.enableDnsPreflight ? defaultResolveHostAddresses : undefined)
    )
  }

  private generationFor(sourceId: string): number {
    return this.sourceGenerations.get(sourceId) ?? 0
  }

  private bumpSourceGeneration(sourceId: string): number {
    const next = this.generationFor(sourceId) + 1
    this.sourceGenerations.set(sourceId, next)
    return next
  }

  private gitHubFetch(tokenOverride?: string): Promise<FetchLike> {
    return this.options.getGitHubFetch
      ? this.options.getGitHubFetch(tokenOverride)
      : Promise.resolve(this.fetch)
  }

  private pruneCandidates(): void {
    const now = Date.now()
    for (const [token, entry] of this.pendingCandidates) {
      if (entry.expiresAt <= now) this.pendingCandidates.delete(token)
    }
    while (this.pendingCandidates.size >= MAX_PENDING_CANDIDATES) {
      const oldest = this.pendingCandidates.keys().next().value
      if (!oldest) break
      this.pendingCandidates.delete(oldest)
    }
  }

  async listSources(): Promise<SkillMarketplaceSourceView[]> {
    const stored = (await this.options.sourceRepository?.list()) ?? []
    return [OFFICIAL_SKILL_MARKETPLACE_SOURCE_VIEW, ...stored.map(toSkillMarketplaceSourceView)]
  }

  async inspectSource(
    request: InspectSkillMarketplaceSourceRequest,
    callerId = 'electron'
  ): Promise<SkillMarketplaceSourceCandidate> {
    if (request.authToken !== undefined && /[\r\n\0]/.test(request.authToken)) {
      throw new AdapterValidationError('Invalid API token.')
    }
    const normalizedToken = request.authToken?.trim()
    const parsed = inspectSourceRequest.parse({
      ...request,
      ...(request.authToken !== undefined ? { authToken: normalizedToken || undefined } : {})
    })
    const inspected = await inspectExternalSkillSource(parsed, {
      fetch: this.fetch,
      getGitHubFetch: (token) => this.gitHubFetch(token),
      encryptToken: this.options.encryptToken,
      resolveHostAddresses: this.resolveHostAddresses
    })
    this.pruneCandidates()
    const candidateToken = randomUUID()
    const candidate: SkillMarketplaceSourceCandidate = {
      ...inspected.candidate,
      candidateToken
    }
    this.pendingCandidates.set(candidateToken, {
      candidate,
      source: inspected.source,
      callerId,
      expiresAt: Date.now() + CANDIDATE_TTL_MS
    })
    return structuredClone(candidate)
  }

  async addSource(
    request: AddSkillMarketplaceSourceRequest,
    callerId = 'electron'
  ): Promise<SkillMarketplaceSourceView> {
    const parsed = addSourceRequest.parse(request)
    if (!this.options.sourceRepository) {
      throw new Error('Skill Marketplace source repository is unavailable.')
    }
    const pending = this.pendingCandidates.get(parsed.candidateToken)
    if (!pending || pending.expiresAt <= Date.now()) {
      this.pendingCandidates.delete(parsed.candidateToken)
      throw new AdapterValidationError('Source inspection expired. Inspect the source again.')
    }
    if (pending.callerId !== callerId) {
      throw new AdapterValidationError('Source inspection expired. Inspect the source again.')
    }
    this.pendingCandidates.delete(parsed.candidateToken)
    const name = parsed.name?.trim() || pending.source.name
    const stored: StoredSkillMarketplaceSource = {
      ...pending.source,
      name,
      createdAt: new Date().toISOString()
    }
    await this.options.sourceRepository.add(stored)
    this.bumpSourceGeneration(stored.id)
    this.evictSourceCaches(stored.id)
    return toSkillMarketplaceSourceView(stored)
  }

  async removeSource(request: RemoveSkillMarketplaceSourceRequest): Promise<boolean> {
    const parsed = removeSourceRequest.parse(request)
    if (parsed.sourceId === OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID) {
      throw new Error('The Official Skill Marketplace source cannot be removed.')
    }
    if (!this.options.sourceRepository) {
      throw new Error('Skill Marketplace source repository is unavailable.')
    }
    const before = await this.options.sourceRepository.list()
    const exists = before.some((item) => item.id === parsed.sourceId)
    if (exists) {
      await this.options.sourceRepository.remove(parsed.sourceId)
    }
    this.bumpSourceGeneration(parsed.sourceId)
    this.evictSourceCaches(parsed.sourceId)
    return exists
  }

  private sourceLifetime(sourceId: string): AbortSignal {
    const existing = this.sourceLifetimes.get(sourceId)
    if (existing) return existing.signal
    const controller = new AbortController()
    this.sourceLifetimes.set(sourceId, controller)
    return controller.signal
  }

  private evictSourceCaches(sourceId: string): void {
    this.sourceLifetimes.get(sourceId)?.abort()
    this.sourceLifetimes.delete(sourceId)
    this.subscribedCurrent.delete(sourceId)
    this.lastRefreshedMarkedAt.delete(sourceId)
    evictSourceAdapterCaches(sourceId)
    for (const [key] of this.latestSubscribedByQuery) {
      if (key.startsWith(`${sourceId}\0`)) this.latestSubscribedByQuery.delete(key)
    }
    for (const [snapshotId, snap] of this.subscribedSnapshots) {
      if (snap.source.id === sourceId) {
        // Retention protects against cache pressure only, never against revocation.
        this.subscribedSnapshots.delete(snapshotId)
        for (const detailKey of this.details.keys()) {
          if (detailKey.startsWith(`${snapshotId}/`)) this.details.delete(detailKey)
        }
      }
    }
    this.options.onSourceInvalidated?.(sourceId)
  }

  retainSnapshot(request: SkillMarketplaceBatchRequest): (() => void) | undefined {
    const officialRoot = isOfficialSourceId(request.sourceId)
      ? this.snapshots.get(request.snapshotId)
      : undefined
    const subscribedRoot = !officialRoot
      ? this.subscribedSnapshots.get(request.snapshotId)
      : undefined
    if (officialRoot) {
      const versions = new Map(officialRoot.skills.map(({ id, version }) => [id, version]))
      if (request.items.some(({ id, version }) => versions.get(id) !== version)) return
    } else if (subscribedRoot) {
      if (subscribedRoot.source.id !== request.sourceId) return
      if (subscribedRoot.source.kind === 'skillhub' || subscribedRoot.source.kind === 'skills-sh') {
        return
      }
      if (
        request.items.some(({ id, version }) => {
          const entry = subscribedRoot.entryMap.get(id)
          return !entry || entry.version !== version || entry.installable === false
        })
      ) {
        return
      }
    } else {
      return
    }
    const { snapshotId } = request
    this.retainedSnapshots.set(snapshotId, (this.retainedSnapshots.get(snapshotId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const count = (this.retainedSnapshots.get(snapshotId) ?? 1) - 1
      if (count > 0) {
        this.retainedSnapshots.set(snapshotId, count)
      } else {
        this.retainedSnapshots.delete(snapshotId)
      }
      this.pruneSnapshots()
    }
  }

  private pruneSnapshots(): void {
    for (const id of this.snapshots.keys()) {
      if (this.snapshots.size <= 4) break
      if (!this.retainedSnapshots.has(id)) {
        this.snapshots.delete(id)
        for (const key of this.details.keys())
          if (key.startsWith(`${id}/`)) this.details.delete(key)
      }
    }
    for (const id of this.subscribedSnapshots.keys()) {
      if (this.subscribedSnapshots.size <= MAX_SUBSCRIBED_SNAPSHOTS) break
      if (!this.retainedSnapshots.has(id)) {
        const removed = this.subscribedSnapshots.get(id)
        this.subscribedSnapshots.delete(id)
        if (removed && this.latestSubscribedByQuery.get(removed.queryKey) === id) {
          this.latestSubscribedByQuery.delete(removed.queryKey)
        }
        for (const key of this.details.keys()) {
          if (key.startsWith(`${id}/`)) this.details.delete(key)
        }
      }
    }
  }

  private async read(
    url: string,
    limit: number,
    signal = AbortSignal.timeout(15000),
    githubAsset = false
  ): Promise<Uint8Array> {
    try {
      // Leave time within the operation deadline for the other mirror to answer.
      const binary = githubAsset || url.endsWith('.zip')
      signal = AbortSignal.any([signal, AbortSignal.timeout(binary ? 10000 : 5000)])
      let response = await this.fetch(url, {
        signal,
        credentials: 'omit',
        redirect: githubAsset ? 'manual' : 'error',
        headers: { Accept: binary ? 'application/octet-stream' : 'application/json' }
      })
      // GitHub Release downloads redirect to its asset host. Never forward credentials or follow
      // publisher-controlled hosts, local addresses, or a redirect chain beyond this single hop.
      if (githubAsset && [301, 302, 303, 307, 308].includes(response.status)) {
        const location = new URL(response.headers.get('location') ?? '', url)
        await response.body?.cancel()
        if (
          location.protocol !== 'https:' ||
          location.hostname !== 'release-assets.githubusercontent.com' ||
          location.port ||
          location.username ||
          location.password
        )
          throw new NetworkError('Invalid asset redirect')
        response = await this.fetch(location.href, {
          signal,
          redirect: 'error',
          credentials: 'omit'
        })
      }
      if (!response.ok || !response.body) throw new NetworkError('Metadata unavailable')
      const reader = response.body.getReader()
      let done = false
      try {
        if (Number(response.headers.get('content-length')) > limit)
          throw new Error('Metadata exceeds limit')
        const chunks: Uint8Array[] = []
        let size = 0
        while (true) {
          const next = await reader.read()
          if (next.done) {
            done = true
            break
          }
          size += next.value.byteLength
          if (size > limit) throw new Error('Metadata exceeds limit')
          chunks.push(next.value)
        }
        return Buffer.concat(chunks, size)
      } finally {
        if (!done) await reader.cancel().catch(() => undefined)
        reader.releaseLock()
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'Metadata exceeds limit') throw error
      createLogger('skill-marketplace').warn('Marketplace request failed', {
        origin: new URL(url).origin,
        reason: error instanceof Error ? error.message : 'Unknown network failure'
      })
      throw new NetworkError('Metadata request failed')
    }
  }

  private assetUrl(revision: string, path: string): string {
    const extension = path.endsWith('.zip') ? '.zip' : '.json'
    return `https://github.com/${source.repository}/releases/download/catalog-${revision}/${sha256(Buffer.from(path))}${extension}`
  }

  private async readObject<T>(
    root: MarketplaceRoot,
    path: string,
    limit: number,
    verify: (bytes: Uint8Array) => T,
    signal = AbortSignal.timeout(25000)
  ): Promise<T> {
    let failure: unknown
    const urls = [new URL(path, source.cdnBaseUrl).href, this.assetUrl(root.revision, path)]
    for (const [index, url] of urls.entries()) {
      try {
        // GitHub metadata assets redirect too; CDN requests never follow redirects.
        return verify(await this.read(url, limit, signal, index === 1))
      } catch (error) {
        // Preserve an integrity failure when the other mirror is merely unavailable.
        if (!failure || !(error instanceof NetworkError)) failure = error
        if (signal.aborted) break
      }
    }
    throw failure
  }

  private async readRoot(baseUrl: string, signal: AbortSignal): Promise<MarketplaceRoot> {
    // Keep each root/signature pair on one mirror. Never mix independently promoted pairs.
    const [bytes, signature] = await Promise.all([
      this.read(new URL('marketplace.json', baseUrl).href, 4 * 1024 * 1024, signal),
      this.read(new URL('marketplace.json.sig', baseUrl).href, 4096, signal)
    ])
    const root = verifyMarketplaceRoot(bytes, signature)
    if (!this.snapshots.has(root.revision)) {
      await this.readObject(
        root,
        root.release_index.path,
        8 * 1024 * 1024,
        (bytes) => verifyMarketplaceIndex(bytes, root),
        signal
      )
    }
    return root
  }

  list(
    request?: SkillMarketplaceCatalogRequest
  ): Promise<SkillMarketplaceResult<SkillMarketplaceCatalog>> {
    const parsed = catalogRequest.safeParse(request ?? {})
    if (!parsed.success) return Promise.resolve({ ok: false, error: 'integrity' })
    const data = parsed.data
    if (!isOfficialSourceId(data.sourceId)) {
      return this.listSubscribed(data)
    }
    if (data.snapshotId) {
      const root = this.snapshots.get(data.snapshotId)
      if (root) {
        return Promise.resolve({
          ok: true,
          value: {
            snapshotId: data.snapshotId,
            revision: root.revision,
            entries: root.skills.map((listing) => ({
              ...toMarketplaceEntry(listing),
              installationKey: subscribedInstallationKey(
                OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID,
                listing.id,
                listing.id
              )
            })),
            sourceId: OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID,
            sourceKind: 'official',
            sourceName: OFFICIAL_SKILL_MARKETPLACE_SOURCE_VIEW.name,
            sourceTrust: 'official'
          }
        })
      }
      return Promise.resolve({ ok: false, error: 'snapshot-unavailable' })
    }
    if (!data.forceRefresh && this.current) {
      return Promise.resolve({
        ok: true,
        value: {
          ...structuredClone(this.current.catalog),
          revalidate: Date.now() - this.current.checkedAt >= CATALOG_TTL_MS
        }
      })
    }
    // Only remote discovery is coalesced; local installation state is projected by Settings.
    if (!this.pending) {
      this.pending = this.load().finally(() => {
        this.pending = undefined
      })
    }
    return this.pending
  }

  private async listSubscribed(
    request: SkillMarketplaceCatalogRequest
  ): Promise<SkillMarketplaceResult<SkillMarketplaceCatalog>> {
    const sourceId = request.sourceId!
    const generation = this.generationFor(sourceId)
    const stored = await this.options.sourceRepository?.get(sourceId)
    if (!stored || this.generationFor(sourceId) !== generation)
      return { ok: false, error: 'snapshot-unavailable' }

    if (request.snapshotId) {
      const snapshot = this.subscribedSnapshots.get(request.snapshotId)
      if (!snapshot || snapshot.source.id !== sourceId) {
        return { ok: false, error: 'snapshot-unavailable' }
      }
      return {
        ok: true,
        value: structuredClone({
          snapshotId: snapshot.snapshotId,
          revision: snapshot.revision,
          entries: snapshot.allEntries,
          ...snapshot.catalogMeta
        })
      }
    }

    const remoteSearch = isRemoteSearchSource(stored.kind)
    if (!remoteSearch && !request.forceRefresh) {
      const cached = this.subscribedCurrent.get(sourceId)
      if (cached && this.subscribedSnapshots.has(cached.snapshotId)) {
        return {
          ok: true,
          value: {
            ...structuredClone(cached.catalog),
            revalidate: Date.now() - cached.checkedAt >= CATALOG_TTL_MS
          }
        }
      }
    }

    const requestKey = JSON.stringify([
      sourceId,
      generation,
      request.query ?? '',
      request.category ?? '',
      request.sort ?? '',
      request.page ?? 1,
      request.pageSize ?? 36,
      request.locale ?? '',
      Boolean(request.forceRefresh)
    ])
    const existingPending = this.subscribedPending.get(requestKey)
    if (existingPending) return existingPending

    const run = this.loadSubscribed(stored, request).finally(() => {
      this.subscribedPending.delete(requestKey)
    })
    this.subscribedPending.set(requestKey, run)
    return run
  }

  private async loadSubscribed(
    stored: StoredSkillMarketplaceSource,
    request: SkillMarketplaceCatalogRequest
  ): Promise<SkillMarketplaceResult<SkillMarketplaceCatalog>> {
    const remoteSearch = isRemoteSearchSource(stored.kind)
    const generation = this.generationFor(stored.id)
    try {
      const dependencies = {
        sourceSignal: this.sourceLifetime(stored.id),
        fetch: this.fetch,
        getGitHubFetch: (token?: string) => this.gitHubFetch(token),
        decryptToken: this.options.decryptToken,
        resolveHostAddresses: this.resolveHostAddresses
      }
      const loaded = await loadSubscribedSourceCatalog(stored, request, dependencies)
      for (const entry of loaded.entries) {
        const legacyName = entry.skillName ?? entry.id
        entry.installationKey = subscribedInstallationKey(
          stored.id,
          entry.remoteId ?? entry.id,
          legacyName
        )
      }
      // Avoid downloading an entire leaderboard. Resolve mutable entries for installed
      // skills on refresh, and for other entries on first inspection or installation.
      const mutable = remoteSearch
        ? loaded.entries.filter((entry) => entry.version === 'latest')
        : []
      if (mutable.length) {
        const installed = await this.options.installedEntryIds?.(mutable)
        const controller = AbortSignal.timeout(15_000)
        await mapWithConcurrency(
          mutable.filter((entry) => installed?.has(entry.id)),
          3,
          async (entry) => {
            if (controller.aborted) return
            try {
              const pkg = await downloadSubscribedSourcePackage(
                stored,
                entry,
                loaded.entryContexts.get(entry.id),
                dependencies,
                controller
              )
              entry.version = pkg.receipt.version
            } catch {
              // Keep the entry browsable and retry version discovery on detail.
            }
          }
        )
      }
      // Re-subscribing to the same revision must not revive a previous batch's identity.
      loaded.snapshotId = sha256(
        Buffer.from(
          JSON.stringify([loaded.snapshotId, generation, mutable.length ? randomUUID() : null])
        )
      )
      if (this.generationFor(stored.id) !== generation) {
        return { ok: false, error: 'snapshot-unavailable' }
      }

      const queryKey = `${stored.id}\0${request.query ?? ''}\0${request.category ?? ''}\0${request.sort ?? ''}\0${request.locale ?? ''}\0${request.pageSize ?? ''}`
      const page = request.page ?? 1
      const previousId = page > 1 ? this.latestSubscribedByQuery.get(queryKey) : undefined
      const previousSnapshot = previousId ? this.subscribedSnapshots.get(previousId) : undefined

      const entryMap = new Map<string, SkillMarketplaceEntry>()
      const entryContexts = new Map<string, unknown>()
      const allEntries: SkillMarketplaceEntry[] = []

      if (previousSnapshot && previousSnapshot.source.id === stored.id) {
        for (const prevEntry of previousSnapshot.allEntries) {
          entryMap.set(prevEntry.id, prevEntry)
          allEntries.push(prevEntry)
          const prevCtx = previousSnapshot.entryContexts.get(prevEntry.id)
          if (prevCtx !== undefined) entryContexts.set(prevEntry.id, prevCtx)
        }
      }
      for (const nextEntry of loaded.entries) {
        if (!entryMap.has(nextEntry.id)) {
          allEntries.push(nextEntry)
        } else {
          const idx = allEntries.findIndex((item) => item.id === nextEntry.id)
          if (idx >= 0) allEntries[idx] = nextEntry
        }
        entryMap.set(nextEntry.id, nextEntry)
        const nextCtx = loaded.entryContexts.get(nextEntry.id)
        if (nextCtx !== undefined) entryContexts.set(nextEntry.id, nextCtx)
      }

      const catalogMeta: SubscribedSnapshot['catalogMeta'] = {
        sourceId: stored.id,
        sourceKind: stored.kind,
        sourceName: stored.name,
        sourceTrust: stored.trust,
        ...(loaded.categories ? { categories: loaded.categories } : {}),
        ...(loaded.sortOptions ? { sortOptions: loaded.sortOptions } : {}),
        ...(loaded.pagination ? { pagination: loaded.pagination } : {}),
        ...(loaded.notice ? { notice: loaded.notice } : {})
      }
      const snapshot: SubscribedSnapshot = {
        source: stored,
        snapshotId: loaded.snapshotId,
        revision: loaded.revision,
        queryKey,
        entryMap,
        entryContexts,
        allEntries,
        catalogMeta
      }

      const detailPrefix = `${loaded.snapshotId}/${stored.id}/`
      for (const detailKey of this.details.keys()) {
        if (detailKey.startsWith(detailPrefix)) this.details.delete(detailKey)
      }
      this.subscribedSnapshots.delete(loaded.snapshotId)
      this.subscribedSnapshots.set(loaded.snapshotId, snapshot)
      this.latestSubscribedByQuery.set(queryKey, loaded.snapshotId)
      this.pruneSnapshots()

      const now = Date.now()
      const lastMarked =
        this.lastRefreshedMarkedAt.get(stored.id) ??
        (stored.lastRefreshedAt ? Date.parse(stored.lastRefreshedAt) || 0 : 0)
      if (
        !stored.lastRefreshedAt ||
        request.forceRefresh ||
        (page === 1 && now - lastMarked >= REFRESH_MARK_THROTTLE_MS)
      ) {
        this.lastRefreshedMarkedAt.set(stored.id, now)
        await this.options.sourceRepository
          ?.markRefreshed(stored.id, new Date(now).toISOString())
          .catch(() => undefined)
      }

      if (this.generationFor(stored.id) !== generation) {
        return { ok: false, error: 'snapshot-unavailable' }
      }
      const catalog: SkillMarketplaceCatalog = {
        snapshotId: loaded.snapshotId,
        revision: loaded.revision,
        entries: loaded.entries,
        ...catalogMeta
      }
      if (!remoteSearch) {
        this.subscribedCurrent.set(stored.id, {
          catalog: { ...catalog, entries: allEntries },
          checkedAt: now,
          snapshotId: loaded.snapshotId
        })
      }
      return { ok: true, value: structuredClone(catalog) }
    } catch (error) {
      if (
        this.generationFor(stored.id) === generation &&
        isNetworkOrAbortError(error) &&
        !remoteSearch
      ) {
        const cached = this.subscribedCurrent.get(stored.id)
        if (cached && this.subscribedSnapshots.has(cached.snapshotId)) {
          cached.checkedAt = -Infinity
          return {
            ok: true,
            value: { ...structuredClone(cached.catalog), revalidate: true }
          }
        }
      }
      return { ok: false, error: isNetworkOrAbortError(error) ? 'network' : 'integrity' }
    }
  }

  private async load(): Promise<SkillMarketplaceResult<SkillMarketplaceCatalog>> {
    try {
      // One deadline covers discovery and streamed bodies, below the Web RPC's 30s deadline.
      const signal = AbortSignal.timeout(25000)
      let cdnFailure: unknown
      try {
        return this.remember(await this.readRoot(source.cdnBaseUrl, signal))
      } catch (error) {
        cdnFailure = error
      }
      try {
        const refBytes = await this.read(
          `https://api.github.com/repos/${source.repository}/git/ref/heads/${source.ref}`,
          16384,
          signal
        )
        const ref = z
          .object({
            object: z.object({ type: z.literal('commit'), sha: z.string().regex(/^[a-f0-9]{40}$/) })
          })
          .parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(refBytes)))
        const commit = ref.object.sha
        return this.remember(
          await this.readRoot(
            `https://raw.githubusercontent.com/${source.repository}/${commit}/`,
            signal
          )
        )
      } catch (error) {
        throw cdnFailure instanceof NetworkError ? error : cdnFailure
      }
    } catch (error) {
      if (error instanceof NetworkError && this.current) {
        // Keep only previously verified bytes. Expire the cache so the next visit retries;
        // installation still re-fetches and verifies the descriptor and package independently.
        this.current.checkedAt = -Infinity
        return {
          ok: true,
          value: { ...structuredClone(this.current.catalog), revalidate: true }
        }
      }
      this.current = undefined
      return { ok: false, error: error instanceof NetworkError ? 'network' : 'integrity' }
    }
  }

  private remember(root: MarketplaceRoot): SkillMarketplaceResult<SkillMarketplaceCatalog> {
    const snapshotId = root.revision
    this.snapshots.delete(snapshotId)
    this.snapshots.set(snapshotId, root)
    // Bounded, memory-only history lets an open detail survive a catalog refresh.
    this.pruneSnapshots()
    const catalog: SkillMarketplaceCatalog = {
      snapshotId,
      revision: root.revision,
      entries: root.skills.map((listing) => ({
        ...toMarketplaceEntry(listing),
        installationKey: subscribedInstallationKey(
          OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID,
          listing.id,
          listing.id
        )
      })),
      sourceId: OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID,
      sourceKind: 'official',
      sourceName: OFFICIAL_SKILL_MARKETPLACE_SOURCE_VIEW.name,
      sourceTrust: 'official'
    }
    this.current = { catalog, checkedAt: Date.now() }
    return { ok: true, value: structuredClone(catalog) }
  }

  async detail(
    request: SkillMarketplaceDetailRequest
  ): Promise<SkillMarketplaceResult<SkillMarketplaceDetail>> {
    const parsed = detailRequest.safeParse(request)
    if (!parsed.success) return { ok: false, error: 'snapshot-unavailable' }
    const { snapshotId, id, sourceId } = parsed.data
    const officialRoot = isOfficialSourceId(sourceId) ? this.snapshots.get(snapshotId) : undefined
    if (officialRoot) {
      const listing = officialRoot.skills.find((entry) => entry.id === id)
      if (!listing) return { ok: false, error: 'snapshot-unavailable' }
      const key = `${snapshotId}/${id}`
      const cached = this.details.get(key)
      if (cached) {
        this.details.delete(key)
        this.details.set(key, cached)
        return { ok: true, value: structuredClone(cached) }
      }
      let pending = this.pendingDetails.get(key)
      if (!pending) {
        pending = this.loadDetail(snapshotId, listing).finally(() =>
          this.pendingDetails.delete(key)
        )
        this.pendingDetails.set(key, pending)
      }
      return structuredClone(await pending)
    }

    const subscribed = this.subscribedSnapshots.get(snapshotId)
    if (!subscribed || subscribed.source.id !== sourceId) {
      return { ok: false, error: 'snapshot-unavailable' }
    }
    const entry = subscribed.entryMap.get(id)
    if (!entry) return { ok: false, error: 'snapshot-unavailable' }

    const generation = this.generationFor(subscribed.source.id)
    const sourceSignal = this.sourceLifetime(subscribed.source.id)
    const key = `${snapshotId}/${subscribed.source.id}/${generation}/${id}`
    const cached = this.details.get(key)
    if (cached) {
      this.details.delete(key)
      this.details.set(key, cached)
      return { ok: true, value: structuredClone(cached) }
    }
    let pending = this.pendingDetails.get(key)
    if (!pending) {
      pending = (async (): Promise<SkillMarketplaceResult<SkillMarketplaceDetail>> => {
        try {
          if (isRemoteSearchSource(subscribed.source.kind) && entry.version === 'latest') {
            const resolved = await this.download({ snapshotId, sourceId, id }, undefined, true)
            if (!resolved.ok) return resolved
          }
          const value = await loadSubscribedSourceDetail(
            subscribed.source,
            entry,
            subscribed.entryContexts.get(id),
            {
              sourceSignal,
              fetch: this.fetch,
              getGitHubFetch: (token) => this.gitHubFetch(token),
              decryptToken: this.options.decryptToken,
              resolveHostAddresses: this.resolveHostAddresses
            }
          )
          if (isRemoteSearchSource(subscribed.source.kind)) value.entry.version = entry.version
          if (this.generationFor(subscribed.source.id) !== generation) {
            return { ok: false, error: 'snapshot-unavailable' }
          }
          if (this.subscribedSnapshots.get(snapshotId) === subscribed) {
            this.details.set(key, value)
            while (this.details.size > DETAIL_CACHE_LIMIT) {
              this.details.delete(this.details.keys().next().value!)
            }
          }
          return { ok: true, value }
        } catch (error) {
          return {
            ok: false,
            error: isNetworkOrAbortError(error) ? 'network' : 'integrity'
          }
        }
      })().finally(() => this.pendingDetails.delete(key))
      this.pendingDetails.set(key, pending)
    }
    return structuredClone(await pending)
  }

  private async loadDetail(
    snapshotId: string,
    listing: MarketplaceRoot['skills'][number]
  ): Promise<SkillMarketplaceResult<SkillMarketplaceDetail>> {
    try {
      const root = this.snapshots.get(snapshotId)!
      const value = await this.readObject(root, listing.release.path, 1024 * 1024, (bytes) => {
        const detail = verifyMarketplaceDetail(bytes, listing)
        detail.entry.installationKey = subscribedInstallationKey(
          OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID,
          listing.id,
          listing.id
        )
        return detail
      })
      if (this.snapshots.has(snapshotId)) {
        this.details.set(`${snapshotId}/${listing.id}`, value)
        while (this.details.size > DETAIL_CACHE_LIMIT)
          this.details.delete(this.details.keys().next().value!)
      }
      return { ok: true, value }
    } catch (error) {
      return { ok: false, error: isNetworkOrAbortError(error) ? 'network' : 'integrity' }
    }
  }

  async download(
    request: SkillMarketplaceDetailRequest,
    cancellation?: AbortSignal,
    allowMutableResolution = false
  ): Promise<SkillMarketplaceResult<AnyMarketplacePackage>> {
    const parsed = detailRequest.safeParse(request)
    if (!parsed.success) return { ok: false, error: 'snapshot-unavailable' }
    const { snapshotId, id, sourceId } = parsed.data
    const root = isOfficialSourceId(sourceId) ? this.snapshots.get(snapshotId) : undefined
    if (root) {
      const listing = root.skills.find((entry) => entry.id === id)
      if (!listing) return { ok: false, error: 'snapshot-unavailable' }
      try {
        // Reject unsupported versions before any descriptor or package download.
        marketplaceReceiptSchema.shape.version.parse(listing.version)
        const deadline = AbortSignal.timeout(25000)
        const signal = cancellation ? AbortSignal.any([deadline, cancellation]) : deadline
        signal.throwIfAborted()
        const descriptor = await this.readObject(
          root,
          listing.release.path,
          1024 * 1024,
          (bytes) => verifyMarketplaceDetail(bytes, listing),
          signal
        )
        const receipt = marketplaceReceiptSchema.omit({ installedContentSha256: true }).parse({
          marketplace: 'openscience-skills',
          id: subscribedInstallationKey(OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID, id, id),
          legacyId: id,
          version: listing.version,
          snapshotId,
          revision: root.revision,
          descriptorSha256: listing.release.sha256,
          artifactSha256: listing.artifact.sha256,
          contentSha256: listing.content_sha256
        })
        const files = await this.readObject(
          root,
          listing.artifact.path,
          Math.min(listing.artifact.bytes, 64 * 1024 * 1024),
          (bytes) =>
            verifyMarketplacePackage(Buffer.from(bytes), id, listing.artifact, descriptor.package),
          signal
        )
        return {
          ok: true,
          value: {
            receipt,
            files
          }
        }
      } catch (error) {
        return { ok: false, error: isNetworkOrAbortError(error) ? 'network' : 'integrity' }
      }
    }

    const subscribed = this.subscribedSnapshots.get(snapshotId)
    if (!subscribed || subscribed.source.id !== sourceId) {
      return { ok: false, error: 'snapshot-unavailable' }
    }
    const entry = subscribed.entryMap.get(id)
    if (!entry) return { ok: false, error: 'snapshot-unavailable' }
    if (entry.installable === false) return { ok: false, error: 'integrity' }
    if (
      isRemoteSearchSource(subscribed.source.kind) &&
      entry.version === 'latest' &&
      !allowMutableResolution
    ) {
      return { ok: false, error: 'snapshot-unavailable' }
    }
    const generation = this.generationFor(subscribed.source.id)
    const lifetime = this.sourceLifetime(subscribed.source.id)
    try {
      const pkg = await downloadSubscribedSourcePackage(
        subscribed.source,
        entry,
        subscribed.entryContexts.get(id),
        {
          fetch: this.fetch,
          getGitHubFetch: (token) => this.gitHubFetch(token),
          decryptToken: this.options.decryptToken,
          resolveHostAddresses: this.resolveHostAddresses
        },
        cancellation ? AbortSignal.any([cancellation, lifetime]) : lifetime
      )
      if (lifetime.aborted || this.generationFor(subscribed.source.id) !== generation) {
        return { ok: false, error: 'snapshot-unavailable' }
      }
      if (isRemoteSearchSource(subscribed.source.kind)) {
        if (entry.version !== 'latest' && entry.version !== pkg.receipt.version) {
          return { ok: false, error: 'snapshot-unavailable' }
        }
        entry.version = pkg.receipt.version
      }
      return { ok: true, value: pkg }
    } catch (error) {
      if (lifetime.aborted) return { ok: false, error: 'snapshot-unavailable' }
      if (error instanceof AdapterValidationError || error instanceof AdapterIntegrityError) {
        return { ok: false, error: 'integrity' }
      }
      return { ok: false, error: isNetworkOrAbortError(error) ? 'network' : 'integrity' }
    }
  }
}
