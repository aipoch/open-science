import { createPublicKey, verify } from 'node:crypto'
import ipaddr from 'ipaddr.js'
import { z } from 'zod'
import { parseSkillDocument } from '@aipoch/skills/document'
import {
  createAuthenticatedGitHubFetch,
  fetchSkillFiles,
  fetchSkillPreview,
  isAppOwnedSkillRootFile,
  isGitHubRateLimitResponse,
  isSkillPackageIgnoredPath,
  scanRepoForSkills,
  SKILL_IMPORT_LIMITS as limits,
  type FetchLike,
  type FetchedSkillFile,
  type GitHubSkillLocation,
  type ScannedSkill,
  type SkillReleasePolicy
} from '@aipoch/skills/sources'
import {
  isSkillMarketplaceEntryInstallable,
  type InspectSkillMarketplaceSourceRequest,
  type SkillMarketplaceCatalogRequest,
  type SkillMarketplaceDetail,
  type SkillMarketplaceEntry,
  type SkillMarketplaceSecurityAudit,
  type SkillMarketplaceSourceCandidate
} from '../../shared/skill-marketplace'
import { policyForSkillMarketplaceEntry } from './installation'
import {
  marketplaceContentDigest,
  normalizeMarketplaceSkillName,
  type SubscribedMarketplacePackage
} from './package'
import { sha256 } from './protocol'
import {
  buildSkillMarketplaceSourceId,
  type StoredSkillMarketplaceSource
} from './source-repository'
import { extractSkillFilesFromZip, listZipEntryPaths } from './zip-extract-safe'

const MAX_JSON_BYTES = 16 * 1024 * 1024
const MAX_REDIRECTS = 3
const SKILLHUB_CATEGORIES_TTL_MS = 30 * 60 * 1000
const MAX_CACHED_GITHUB_ZIPS = 3
const GITHUB_ZIP_CACHE_TTL_MS = 5 * 60 * 1000

export class AdapterNetworkError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AdapterNetworkError'
  }
}

export class AdapterIntegrityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AdapterIntegrityError'
  }
}

export class AdapterValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AdapterValidationError'
  }
}

export type LoadedSourceCatalog = {
  snapshotId: string
  revision: string
  entries: SkillMarketplaceEntry[]
  categories?: { id: string; label: string; labelZh?: string }[]
  sortOptions?: { id: string; labelKey: string }[]
  pagination?: { page: number; pageSize: number; total?: number; hasMore: boolean }
  notice?: string
  entryContexts: Map<string, unknown>
}

export type DownloadedSourcePackage = SubscribedMarketplacePackage & {
  policy: SkillReleasePolicy
}

export type InspectedExternalSourceResult = {
  candidate: Omit<SkillMarketplaceSourceCandidate, 'candidateToken'>
  source: Omit<StoredSkillMarketplaceSource, 'createdAt'>
}

const textDecoder = new TextDecoder('utf-8', { fatal: true })

function decodeUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes)
}

function parseJsonBytes(bytes: Uint8Array): unknown {
  return JSON.parse(decodeUtf8(bytes))
}

function isDisallowedHostname(rawHostname: string): boolean {
  const hostname = rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
  if (!hostname) return true
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    return true
  }
  if (ipaddr.isValid(hostname)) {
    const parsed = ipaddr.parse(hostname)
    if (parsed.kind() === 'ipv6') {
      const ipv6 = parsed as ipaddr.IPv6
      if (ipv6.isIPv4MappedAddress()) {
        return ipv6.toIPv4Address().range() !== 'unicast'
      }
    }
    return parsed.range() !== 'unicast'
  }
  return false
}

export function assertSafeExternalHttpsUrl(input: string): URL {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new AdapterValidationError('Enter a valid HTTPS URL.')
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    isDisallowedHostname(url.hostname)
  ) {
    throw new AdapterValidationError('Only public HTTPS URLs are supported.')
  }
  return url
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  signal: AbortSignal
): Promise<Uint8Array> {
  const declared = Number(response.headers?.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new AdapterIntegrityError('Response exceeds maximum allowed size.')
  }
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.byteLength > maxBytes) {
      throw new AdapterIntegrityError('Response exceeds maximum allowed size.')
    }
    return buffer
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  let done = false
  try {
    while (true) {
      signal.throwIfAborted()
      const next = await reader.read()
      if (next.done) {
        done = true
        break
      }
      if (next.value) {
        size += next.value.byteLength
        if (size > maxBytes) {
          throw new AdapterIntegrityError('Response exceeds maximum allowed size.')
        }
        chunks.push(next.value)
      }
    }
    return Buffer.concat(chunks, size)
  } finally {
    if (!done) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export async function safeMarketplaceFetch(
  fetchImpl: typeof globalThis.fetch,
  urlInput: string,
  options: {
    headers?: Record<string, string>
    maxBytes?: number
    signal?: AbortSignal
  } = {}
): Promise<{ bytes: Uint8Array; finalUrl: string; status: number }> {
  const signal = options.signal ?? AbortSignal.timeout(20_000)
  const initialUrl = assertSafeExternalHttpsUrl(urlInput)
  let currentUrl = initialUrl
  let currentHeaders: Record<string, string> = { ...(options.headers ?? {}) }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let response: Response
    try {
      response = await fetchImpl(currentUrl.href, {
        method: 'GET',
        headers: currentHeaders,
        credentials: 'omit',
        redirect: 'manual',
        signal
      })
    } catch (error) {
      if (error instanceof AdapterValidationError || error instanceof AdapterIntegrityError) {
        throw error
      }
      throw new AdapterNetworkError(
        error instanceof Error ? error.message : 'Marketplace network request failed.'
      )
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers?.get('location')
      await response.body?.cancel().catch(() => undefined)
      if (!location || hop === MAX_REDIRECTS) {
        throw new AdapterNetworkError('Too many redirects from Marketplace source.')
      }
      const nextUrl = assertSafeExternalHttpsUrl(new URL(location, currentUrl).href)
      if (nextUrl.origin !== currentUrl.origin) {
        const sanitized: Record<string, string> = {}
        for (const [key, value] of Object.entries(currentHeaders)) {
          const lower = key.toLowerCase()
          if (lower !== 'authorization' && lower !== 'x-api-key') {
            sanitized[key] = value
          }
        }
        currentHeaders = sanitized
      }
      currentUrl = nextUrl
      continue
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new AdapterNetworkError(`Request failed (${response.status}).`)
    }

    const bytes = await readBoundedResponseBytes(
      response,
      options.maxBytes ?? MAX_JSON_BYTES,
      signal
    )
    return { bytes, finalUrl: currentUrl.href, status: response.status }
  }
  throw new AdapterNetworkError('Redirect limit exceeded.')
}

async function fetchJsonSafe(
  fetchImpl: typeof globalThis.fetch,
  url: string,
  options: {
    headers?: Record<string, string>
    maxBytes?: number
    signal?: AbortSignal
  } = {}
): Promise<{ data: unknown; bytes: Uint8Array; finalUrl: string }> {
  const { bytes, finalUrl } = await safeMarketplaceFetch(fetchImpl, url, {
    ...options,
    headers: { Accept: 'application/json', ...(options.headers ?? {}) }
  })
  try {
    return { data: parseJsonBytes(bytes), bytes, finalUrl }
  } catch {
    throw new AdapterIntegrityError('Marketplace returned invalid JSON.')
  }
}

const signatureEnvelopeSchema = z.strictObject({
  schema_version: z.literal(1),
  algorithm: z.literal('ed25519'),
  key_id: z.string().min(1).max(128),
  public_key: z.string().min(1).max(1024),
  signature: z.string().min(1).max(1024)
})

function verifyEd25519Envelope(
  rootBytes: Uint8Array,
  signatureBytes: Uint8Array,
  pinned?: { keyId: string; publicKey: string; keyFingerprint: string }
): { keyId: string; publicKey: string; keyFingerprint: string } {
  const envelope = signatureEnvelopeSchema.parse(parseJsonBytes(signatureBytes))
  const keyFingerprint = sha256(Buffer.from(envelope.public_key, 'base64'))
  if (
    pinned &&
    (envelope.key_id !== pinned.keyId ||
      envelope.public_key !== pinned.publicKey ||
      keyFingerprint !== pinned.keyFingerprint)
  ) {
    throw new AdapterIntegrityError('Marketplace signing key does not match pinned source key.')
  }
  let valid = false
  try {
    const publicKey = createPublicKey({
      key: Buffer.from(envelope.public_key, 'base64'),
      format: 'der',
      type: 'spki'
    })
    valid = verify(null, rootBytes, publicKey, Buffer.from(envelope.signature, 'base64'))
  } catch {
    valid = false
  }
  if (!valid) {
    throw new AdapterIntegrityError('Marketplace signature verification failed.')
  }
  return { keyId: envelope.key_id, publicKey: envelope.public_key, keyFingerprint }
}

async function fetchOptionalSignatureVerification(
  fetchImpl: typeof globalThis.fetch,
  manifestUrl: string,
  manifestBytes: Uint8Array,
  signal?: AbortSignal,
  pinned?: { keyId: string; publicKey: string; keyFingerprint: string }
): Promise<
  | { trust: 'verified'; keyId: string; publicKey: string; keyFingerprint: string }
  | { trust: 'user-approved' }
> {
  const sigUrl = `${manifestUrl}.sig`
  try {
    const sigResponse = await safeMarketplaceFetch(fetchImpl, sigUrl, {
      maxBytes: 16 * 1024,
      signal,
      headers: { Accept: 'application/json' }
    })
    const verified = verifyEd25519Envelope(manifestBytes, sigResponse.bytes, pinned)
    return { trust: 'verified', ...verified }
  } catch (error) {
    if (error instanceof AdapterIntegrityError) throw error
    if (pinned) {
      throw new AdapterIntegrityError('Pinned Marketplace signature file is unavailable.')
    }
    return { trust: 'user-approved' }
  }
}

const httpsString = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => {
    try {
      assertSafeExternalHttpsUrl(value)
      return true
    } catch {
      return false
    }
  })

const safeRelPath = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (value) =>
      !value.startsWith('/') &&
      !value.includes('\\') &&
      !value.includes('\0') &&
      value.split('/').every((segment) => Boolean(segment) && segment !== '.' && segment !== '..')
  )

const openScienceSkillJsonListingSchema = z.object({
  id: z.string().min(1).max(200),
  version: z.string().min(1).max(128),
  display_name: z.string().min(1).max(500),
  summary: z.string().max(10000).default(''),
  category: z.string().min(1).max(200).default('Other'),
  source: z.object({
    repository: httpsString,
    commit: z.string().min(1).max(128).default('0'.repeat(40)),
    path: z.string().max(1024).default('')
  }),
  publisher: z.object({
    id: z.string().optional(),
    name: z.string().min(1).max(200),
    url: httpsString.optional()
  }),
  authors: z.array(z.object({ name: z.string().min(1), url: httpsString.optional() })).optional(),
  license: z.string().min(1).max(500).default('Unknown'),
  evaluation: z
    .object({
      kind: z.literal('upstream-self-assessment'),
      score: z.number(),
      max_score: z.number().positive(),
      report_url: httpsString,
      evaluated_on: z.string().optional(),
      evaluator_version: z.string().optional(),
      skill_version: z.string().optional(),
      static_score: z.object({ score: z.number(), max_score: z.number().positive() }).optional(),
      dynamic_score: z.object({ score: z.number(), max_score: z.number().positive() }).optional()
    })
    .optional(),
  release: z
    .object({
      path: safeRelPath,
      sha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/i)
        .optional()
    })
    .optional(),
  artifact: z.object({
    path: safeRelPath,
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/i)
      .optional(),
    bytes: z.number().int().positive().max(limits.maxBundleBytes).optional(),
    skill_path: z.string().max(512).optional()
  }),
  content_sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .optional()
})

const openScienceSkillJsonRootSchema = z.object({
  schema_version: z.literal(1),
  protocol: z.literal('openscience-skill-marketplace'),
  revision: z.string().min(1).max(128).optional(),
  marketplace: z.object({ id: z.string().min(1).max(128), name: z.string().min(1).max(200) }),
  skills: z.array(openScienceSkillJsonListingSchema).max(5000)
})

const openScienceSkillReleaseDetailSchema = z.object({
  skill: z
    .object({
      license: z
        .object({
          expression: z.string().optional(),
          evidence: z
            .array(z.object({ url: httpsString, sha256: z.string().regex(/^[a-f0-9]{64}$/i) }))
            .optional()
        })
        .optional()
    })
    .optional()
})

const specialistJsonRootSchema = z.object({
  schema_version: z.literal(1),
  revision: z.string().min(1).max(128),
  marketplace: z.object({ id: z.string().min(1).max(128), name: z.string().min(1).max(200) }),
  specialists: z
    .array(
      z.object({
        id: z.string().min(1).max(128),
        display_name: z.string().min(1).max(200),
        summary: z.string().max(1000).default(''),
        author: z.string().optional(),
        publisher: z.object({
          id: z.string().optional(),
          name: z.string().min(1).max(200),
          url: httpsString.optional()
        }),
        latest: z.object({
          version: z.string().min(1).max(128),
          release: z.object({
            path: safeRelPath,
            sha256: z.string().regex(/^[a-f0-9]{64}$/i)
          })
        })
      })
    )
    .max(2000)
})

const specialistReleaseSchema = z.object({
  schema_version: z.literal(1),
  specialist_id: z.string().min(1).max(128),
  version: z.string().min(1).max(128),
  source: z.object({
    repository: httpsString,
    commit: z.string().min(1).max(128),
    license: z.string().min(1).max(200)
  }),
  artifact: z.object({
    path: safeRelPath,
    github_release: z
      .object({ tag: z.string().min(1).max(255), asset_name: z.string().min(1).max(255) })
      .optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/i),
    compressed_bytes: z.number().int().nonnegative().optional()
  }),
  skills: z
    .array(
      z.object({
        id: z.string().min(1).max(128),
        name: z.string().min(1).max(128),
        display_name: z.string().min(1).max(200),
        description: z.string().max(2000).default(''),
        path: safeRelPath,
        content_digest: z.string().optional()
      })
    )
    .max(4096)
})

const skillHubListSchema = z.object({
  code: z.literal(0),
  data: z.object({
    total: z.number().int().nonnegative().optional(),
    skills: z.array(
      z.object({
        slug: z.string().min(1).max(200),
        source: z.string().optional(),
        ownerName: z.string().optional().nullable(),
        category: z.string().optional().nullable(),
        name: z.string().optional().nullable(),
        description: z.string().optional().nullable(),
        description_zh: z.string().optional().nullable(),
        version: z.string().optional().nullable(),
        homepage: z.string().optional().nullable(),
        downloads: z.number().optional(),
        stars: z.number().optional(),
        installs: z.number().optional(),
        publisher: z.object({ name: z.string().optional().nullable() }).optional().nullable(),
        upstream_url: z.string().optional().nullable()
      })
    )
  })
})

const skillHubCategoriesSchema = z.object({
  items: z.array(
    z.object({
      key: z.string().min(1),
      name: z.string().min(1),
      nameEn: z.string().optional(),
      active: z.boolean().optional()
    })
  )
})

const skillHubDetailSchema = z.object({
  skill: z.object({
    slug: z.string().min(1),
    category: z.string().optional().nullable(),
    displayName: z.string().optional().nullable(),
    summary: z.string().optional().nullable(),
    summary_zh: z.string().optional().nullable(),
    overviewMd: z.string().optional().nullable(),
    sourceUrl: z.string().optional().nullable(),
    stats: z
      .object({
        downloads: z.number().optional(),
        stars: z.number().optional(),
        installs: z.number().optional()
      })
      .optional()
  }),
  latestVersion: z
    .object({
      version: z.string().optional().nullable()
    })
    .optional(),
  owner: z
    .object({
      handle: z.string().optional().nullable(),
      displayName: z.string().optional().nullable()
    })
    .optional(),
  securityReports: z
    .record(
      z.string(),
      z.object({
        status: z.string().optional(),
        statusText: z.string().optional(),
        reportUrl: z.string().optional()
      })
    )
    .optional()
})

const skillHubFilesSchema = z.object({
  files: z.array(z.object({ path: z.string().min(1) }))
})

const skillsShItemSchema = z.object({
  id: z.string().optional(),
  slug: z.string().optional(),
  skillId: z.string().optional(),
  name: z.string().min(1),
  source: z.string().min(1),
  installs: z.number().optional(),
  sourceType: z.string().optional(),
  installUrl: z.string().nullable().optional(),
  url: z.string().optional(),
  description: z.string().optional(),
  isDuplicate: z.boolean().optional()
})

const skillsShPublicListSchema = z.object({
  skills: z.array(skillsShItemSchema),
  total: z.number().optional(),
  hasMore: z.boolean().optional(),
  page: z.number().optional()
})

const skillsShV1ListSchema = z.object({
  data: z.array(skillsShItemSchema),
  pagination: z
    .object({
      page: z.number().optional(),
      perPage: z.number().optional(),
      total: z.number().optional(),
      hasMore: z.boolean().optional()
    })
    .optional()
})

const skillsShDetailSchema = z.object({
  id: z.string(),
  source: z.string(),
  slug: z.string(),
  installs: z.number().optional(),
  hash: z.string().nullable().optional(),
  files: z
    .array(z.object({ path: z.string().min(1), contents: z.string() }))
    .nullable()
    .optional()
})

const skillsShAuditSchema = z.object({
  audits: z.array(
    z.object({
      provider: z.string(),
      slug: z.string().optional(),
      status: z.string(),
      summary: z.string().optional(),
      riskLevel: z.string().optional()
    })
  )
})

const wellKnownIndexSchema = z.object({
  skills: z.array(
    z.object({
      name: z.string().min(1),
      description: z.string().optional(),
      files: z.array(safeRelPath).optional()
    })
  )
})

const claudePluginMarketplaceSchema = z.object({
  name: z.string().min(1).optional(),
  owner: z
    .object({
      name: z.string().optional()
    })
    .optional(),
  metadata: z
    .object({
      description: z.string().optional(),
      version: z.string().optional()
    })
    .optional(),
  plugins: z
    .array(
      z.object({
        name: z.string().min(1),
        description: z.string().optional(),
        source: z.string().optional(),
        category: z.string().optional(),
        skills: z.array(z.string().min(1)).default([])
      })
    )
    .min(1)
})

function safeHttpsOrFallback(candidate: string | null | undefined, fallback: string): string {
  if (!candidate) return fallback
  try {
    return assertSafeExternalHttpsUrl(candidate).href
  } catch {
    return fallback
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await mapper(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

type CachedGitHubZip = {
  bytes: Buffer
  rootFolder: string
  entryPaths: string[]
  fetchedAt: number
}

const githubZipCache = new Map<string, CachedGitHubZip>()

export function clearGitHubArchiveCacheForTest(): void {
  githubZipCache.clear()
}

type GitHubAdapterDependencies = {
  fetch: typeof globalThis.fetch
  getGitHubFetch: (tokenOverride?: string) => Promise<FetchLike>
  decryptToken?: (encrypted: string) => string | undefined
}

async function resolveGitHubFetch(
  dependencies: Pick<GitHubAdapterDependencies, 'getGitHubFetch'>,
  explicitToken?: string
): Promise<FetchLike> {
  const baseFetch = await dependencies.getGitHubFetch(explicitToken)
  const trimmed = explicitToken?.trim()
  return trimmed ? createAuthenticatedGitHubFetch(baseFetch, trimmed) : baseFetch
}

function parseGitHubInput(
  rawInput: string
): { owner: string; repo: string; ref?: string; subpath?: string; blobPath?: string } | null {
  const trimmed = rawInput.trim()
  const short = /^([^/\s@]+)\/([^/\s@]+)(?:@([^\s]+))?$/.exec(trimmed)
  if (short) {
    const owner = short[1]
    const repo = short[2].replace(/\.git$/, '')
    if (/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner) && /^[A-Za-z0-9_.-]+$/.test(repo)) {
      return { owner, repo, ref: short[3] || undefined }
    }
  }
  const normalizedUrl = /^(?:www\.)?github\.com\//i.test(trimmed) ? `https://${trimmed}` : trimmed
  try {
    const url = new URL(normalizedUrl)
    if (
      url.protocol !== 'https:' ||
      (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') ||
      url.username ||
      url.password
    ) {
      return null
    }
    const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
    if (segments.length < 2) return null
    const owner = segments[0]
    const repo = segments[1].replace(/\.git$/, '')
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
      return null
    }
    if (segments.length === 2) return { owner, repo }
    const [kind, ref, ...rest] = segments.slice(2)
    if (!ref) return null
    if (kind === 'tree') {
      return { owner, repo, ref, ...(rest.length ? { subpath: rest.join('/') } : {}) }
    }
    if (kind === 'blob' && rest.length) {
      return { owner, repo, ref, blobPath: rest.join('/') }
    }
  } catch {
    return null
  }
  return null
}

function isRateLimitErrorMessage(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return /\b(403|429)\b|rate limit|denied access/i.test(error.message)
}

function parseGitSmartHttpRefs(bytes: Uint8Array): {
  defaultBranch?: string
  refs: Map<string, string>
} {
  const refs = new Map<string, string>()
  let defaultBranch: string | undefined
  let cursor = 0

  while (cursor + 4 <= bytes.length) {
    const hex = Buffer.from(bytes.subarray(cursor, cursor + 4)).toString('ascii')
    if (!/^[0-9a-f]{4}$/i.test(hex)) break
    const len = parseInt(hex, 16)
    if (len === 0) {
      cursor += 4
      continue
    }
    if (len < 4 || cursor + len > bytes.length) break
    const lineBytes = bytes.subarray(cursor + 4, cursor + len)
    cursor += len
    const rawLine = decodeUtf8(lineBytes).replace(/\r?\n$/, '')
    if (!rawLine || rawLine.startsWith('#')) continue

    const nulIndex = rawLine.indexOf('\0')
    const refPart = nulIndex >= 0 ? rawLine.slice(0, nulIndex) : rawLine
    const capsPart = nulIndex >= 0 ? rawLine.slice(nulIndex + 1) : ''
    if (capsPart) {
      const symrefMatch = /\bsymref=HEAD:refs\/heads\/([^\s]+)/.exec(capsPart)
      if (symrefMatch?.[1]) {
        defaultBranch = symrefMatch[1]
      }
    }
    const refMatch = /^([0-9a-f]{40})\s+(.+)$/i.exec(refPart)
    if (refMatch) {
      refs.set(refMatch[2].trim(), refMatch[1].toLowerCase())
    }
  }

  return { defaultBranch, refs }
}

async function resolveGitHubRefViaSmartHttp(
  owner: string,
  repo: string,
  requestedRef: string | undefined,
  fetchImpl: typeof globalThis.fetch,
  signal: AbortSignal,
  authToken?: string
): Promise<{ ref: string; commitSha: string }> {
  const url = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git/info/refs?service=git-upload-pack`
  const { bytes } = await safeMarketplaceFetch(fetchImpl, url, {
    maxBytes: 2 * 1024 * 1024,
    headers: {
      'User-Agent': 'git/2.40.0',
      Accept: 'application/x-git-upload-pack-advertisement',
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {})
    },
    signal
  })
  const parsed = parseGitSmartHttpRefs(bytes)
  const ref = requestedRef?.trim() || parsed.defaultBranch || 'main'
  if (/^[0-9a-f]{40}$/i.test(ref)) {
    return { ref, commitSha: ref.toLowerCase() }
  }
  const commitSha =
    parsed.refs.get(`refs/heads/${ref}`) ??
    parsed.refs.get(`refs/tags/${ref}^{}`) ??
    parsed.refs.get(`refs/tags/${ref}`) ??
    parsed.refs.get(ref) ??
    (!requestedRef ? parsed.refs.get('HEAD') : undefined)
  if (!commitSha) {
    throw new AdapterValidationError('GitHub repository ref not found.')
  }
  return { ref, commitSha }
}

async function resolveGitHubDefaultBranch(
  owner: string,
  repo: string,
  githubFetch: FetchLike,
  signal: AbortSignal
): Promise<string> {
  const response = await githubFetch(`https://api.github.com/repos/${owner}/${repo}`, {
    headers: { 'User-Agent': 'open-science', Accept: 'application/vnd.github+json' },
    signal
  })
  if (!response.ok) {
    if (response.status === 404) throw new AdapterValidationError('GitHub repository not found.')
    if (isGitHubRateLimitResponse(response) || response.status === 403 || response.status === 429) {
      throw new AdapterNetworkError(`GitHub API rate limit exceeded (${response.status}).`)
    }
    throw new AdapterNetworkError(`GitHub request failed (${response.status}).`)
  }
  const meta = (await response.json()) as { default_branch?: string }
  return meta.default_branch?.trim() || 'main'
}

async function resolveGitHubCommitSha(
  owner: string,
  repo: string,
  ref: string,
  githubFetch: FetchLike,
  signal: AbortSignal
): Promise<string> {
  if (/^[0-9a-f]{40}$/i.test(ref)) return ref.toLowerCase()
  const response = await githubFetch(
    `https://api.github.com/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}`,
    {
      headers: { 'User-Agent': 'open-science', Accept: 'application/vnd.github+json' },
      signal
    }
  )
  if (!response.ok) {
    if (response.status === 404) throw new AdapterValidationError('GitHub ref not found.')
    throw new AdapterNetworkError(`Failed to resolve GitHub ref (${response.status}).`)
  }
  const payload = (await response.json()) as { sha?: string }
  if (!payload.sha || !/^[a-f0-9]{40}$/i.test(payload.sha)) {
    throw new AdapterIntegrityError('GitHub did not return a valid commit SHA.')
  }
  return payload.sha.toLowerCase()
}

async function resolveGitHubCommitShaWithFallback(
  owner: string,
  repo: string,
  ref: string,
  githubFetch: FetchLike,
  plainFetch: typeof globalThis.fetch,
  signal: AbortSignal,
  authToken?: string
): Promise<string> {
  try {
    return await resolveGitHubCommitSha(owner, repo, ref, githubFetch, signal)
  } catch (error) {
    if (error instanceof AdapterValidationError || error instanceof AdapterIntegrityError) {
      throw error
    }
    try {
      const resolved = await resolveGitHubRefViaSmartHttp(
        owner,
        repo,
        ref,
        plainFetch,
        signal,
        authToken
      )
      return resolved.commitSha
    } catch {
      if (isRateLimitErrorMessage(error)) {
        throw new AdapterNetworkError(
          'GitHub API rate limit exceeded. Configure a GitHub token or try again later.'
        )
      }
      throw error
    }
  }
}

function normalizePluginSkillPath(rawBase: string | undefined, rawSkill: string): string | null {
  const base = (rawBase ?? '.')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+|\/+$/g, '')
  const cleanBase = base === '.' ? '' : base
  const cleanSkill = rawSkill
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+|\/+$/g, '')
  if (!cleanSkill || cleanSkill === '.' || /^[a-z]+:/i.test(cleanSkill)) return null
  const combined = cleanBase && cleanSkill !== cleanBase ? `${cleanBase}/${cleanSkill}` : cleanSkill
  const segments = combined.split('/').filter(Boolean)
  if (segments.length === 0 || segments.some((seg) => seg === '..' || seg === '.')) return null
  return segments.join('/')
}

function extractClaudePluginSkills(
  manifest: z.infer<typeof claudePluginMarketplaceSchema>,
  subpath?: string
): Array<{ path: string; name: string; category: string }> {
  const seen = new Set<string>()
  const normalizedSubpath = subpath?.replace(/^\/+|\/+$/g, '')
  const skills: Array<{ path: string; name: string; category: string }> = []
  for (const plugin of manifest.plugins) {
    const category = plugin.category?.trim() || plugin.name.trim() || 'Other'
    for (const rawSkill of plugin.skills) {
      const normalized = normalizePluginSkillPath(plugin.source, rawSkill)
      if (!normalized || seen.has(normalized)) continue
      if (
        normalizedSubpath &&
        normalized !== normalizedSubpath &&
        !normalized.startsWith(`${normalizedSubpath}/`)
      ) {
        continue
      }
      seen.add(normalized)
      skills.push({
        path: normalized,
        name: normalized.split('/').pop() || normalized,
        category
      })
    }
  }
  return skills
}

async function fetchClaudePluginMarketplace(
  owner: string,
  repo: string,
  refOrSha: string,
  fetchImpl: typeof globalThis.fetch,
  signal: AbortSignal,
  authToken?: string
): Promise<
  | {
      manifest: z.infer<typeof claudePluginMarketplaceSchema>
      skills: Array<{ path: string; name: string; category: string }>
    }
  | undefined
> {
  const url = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(refOrSha)}/.claude-plugin/marketplace.json`
  try {
    const { data } = await fetchJsonSafe(fetchImpl, url, {
      maxBytes: 4 * 1024 * 1024,
      headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)])
    })
    const parsed = claudePluginMarketplaceSchema.safeParse(data)
    if (!parsed.success) return undefined
    const skills = extractClaudePluginSkills(parsed.data)
    if (skills.length === 0) return undefined
    return { manifest: parsed.data, skills }
  } catch {
    return undefined
  }
}

async function downloadGitHubRepoArchive(
  owner: string,
  repo: string,
  commitSha: string,
  fetchImpl: typeof globalThis.fetch,
  signal: AbortSignal,
  authToken?: string
): Promise<CachedGitHubZip> {
  const key = `${owner.toLowerCase()}/${repo.toLowerCase()}@${commitSha.toLowerCase()}`
  const existing = githubZipCache.get(key)
  if (existing && Date.now() - existing.fetchedAt < GITHUB_ZIP_CACHE_TTL_MS) {
    githubZipCache.delete(key)
    githubZipCache.set(key, existing)
    return existing
  }
  if (existing) githubZipCache.delete(key)

  const zipUrl = `https://codeload.github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/zip/${encodeURIComponent(commitSha)}`
  const { bytes } = await safeMarketplaceFetch(fetchImpl, zipUrl, {
    maxBytes: limits.maxBundleBytes,
    headers: {
      Accept: 'application/zip, application/octet-stream',
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {})
    },
    signal
  })
  const buffer = Buffer.from(bytes)
  const entryPaths = listZipEntryPaths(buffer)
  const firstSegment = entryPaths[0]?.split('/')[0] ?? ''
  const rootFolder =
    firstSegment && entryPaths.every((entryPath) => entryPath.startsWith(`${firstSegment}/`))
      ? firstSegment
      : ''

  const cached: CachedGitHubZip = {
    bytes: buffer,
    rootFolder,
    entryPaths,
    fetchedAt: Date.now()
  }
  githubZipCache.set(key, cached)
  while (githubZipCache.size > MAX_CACHED_GITHUB_ZIPS) {
    const oldest = githubZipCache.keys().next().value
    if (!oldest) break
    githubZipCache.delete(oldest)
  }
  return cached
}

async function scanGitHubRepoViaZip(
  owner: string,
  repo: string,
  commitSha: string,
  fetchImpl: typeof globalThis.fetch,
  signal: AbortSignal,
  authToken?: string
): Promise<ScannedSkill[]> {
  const archive = await downloadGitHubRepoArchive(
    owner,
    repo,
    commitSha,
    fetchImpl,
    signal,
    authToken
  )
  const rootPrefix = archive.rootFolder ? `${archive.rootFolder}/` : ''
  const seenDirs = new Set<string>()
  const skills: ScannedSkill[] = []
  for (const entryPath of archive.entryPaths) {
    const rel =
      rootPrefix && entryPath.startsWith(rootPrefix)
        ? entryPath.slice(rootPrefix.length)
        : entryPath
    if (!/(^|\/)SKILL\.md$/i.test(rel)) continue
    const dir = rel.replace(/\/?SKILL\.md$/i, '')
    if (seenDirs.has(dir)) continue
    seenDirs.add(dir)
    const encodedDir = dir.split('/').map(encodeURIComponent).join('/')
    const encodedRef = encodeURIComponent(commitSha)
    skills.push({
      name: dir.split('/').filter(Boolean).pop() ?? repo,
      path: dir,
      url: dir
        ? `https://github.com/${owner}/${repo}/tree/${encodedRef}/${encodedDir}`
        : `https://github.com/${owner}/${repo}/tree/${encodedRef}`
    })
  }
  return skills
}

async function extractSkillFilesFromGitHubArchive(
  owner: string,
  repo: string,
  commitSha: string,
  skillPath: string,
  fetchImpl: typeof globalThis.fetch,
  signal: AbortSignal,
  authToken?: string
): Promise<FetchedSkillFile[]> {
  const archive = await downloadGitHubRepoArchive(
    owner,
    repo,
    commitSha,
    fetchImpl,
    signal,
    authToken
  )
  const normalizedPath = skillPath.replace(/^\/+|\/+$/g, '')
  const prefix = normalizedPath
    ? archive.rootFolder
      ? `${archive.rootFolder}/${normalizedPath}`
      : normalizedPath
    : archive.rootFolder
  return extractSkillFilesFromZip(archive.bytes, { prefix: prefix || undefined })
}

function normalizeSkillMarkdownFile(files: FetchedSkillFile[]): FetchedSkillFile[] {
  let seen = false
  return files.map((file) => {
    if (!seen && file.relativePath.toLowerCase() === 'skill.md') {
      seen = true
      return { ...file, relativePath: 'SKILL.md' }
    }
    return file
  })
}

function buildSubscribedPackage(
  source: StoredSkillMarketplaceSource,
  entry: SkillMarketplaceEntry,
  rawFiles: FetchedSkillFile[],
  descriptorSeed: unknown
): DownloadedSourcePackage {
  const files = normalizeSkillMarkdownFile(rawFiles)
  const localName = entry.skillName ?? normalizeMarketplaceSkillName(entry.id, entry.id)
  const policy = policyForSkillMarketplaceEntry({
    sourceId: source.id,
    id: entry.id,
    remoteId: entry.remoteId ?? entry.id,
    sourceName: source.name
  })
  const contentSha256 = marketplaceContentDigest(files)
  const descriptorSha256 = sha256(Buffer.from(JSON.stringify(descriptorSeed)))
  return {
    files,
    receipt: {
      sourceId: source.id,
      remoteId: entry.remoteId ?? entry.id,
      id: localName,
      version: entry.version || '1.0.0',
      descriptorSha256,
      contentSha256
    },
    policy
  }
}

async function loadSpecialistReleases(
  fetchImpl: typeof globalThis.fetch,
  rootUrl: string,
  root: z.infer<typeof specialistJsonRootSchema>,
  signal: AbortSignal
): Promise<
  Array<{
    specialist: z.infer<typeof specialistJsonRootSchema>['specialists'][number]
    release: z.infer<typeof specialistReleaseSchema>
  }>
> {
  const baseUrl = new URL('./', rootUrl).href
  const loaded = await mapWithConcurrency(root.specialists, 6, async (specialist) => {
    const releaseUrl = new URL(specialist.latest.release.path, baseUrl).href
    const { bytes } = await safeMarketplaceFetch(fetchImpl, releaseUrl, {
      maxBytes: 8 * 1024 * 1024,
      signal,
      headers: { Accept: 'application/json' }
    })
    if (sha256(bytes) !== specialist.latest.release.sha256.toLowerCase()) {
      throw new AdapterIntegrityError(`Specialist release digest mismatch for ${specialist.id}.`)
    }
    const release = specialistReleaseSchema.parse(parseJsonBytes(bytes))
    return { specialist, release }
  })
  return loaded
}

function buildSpecialistSkillEntries(
  source: StoredSkillMarketplaceSource,
  rootUrl: string,
  releases: Awaited<ReturnType<typeof loadSpecialistReleases>>
): {
  entries: SkillMarketplaceEntry[]
  categories: { id: string; label: string }[]
  contexts: Map<
    string,
    {
      specialist: (typeof releases)[number]['specialist']
      release: (typeof releases)[number]['release']
      skill: (typeof releases)[number]['release']['skills'][number]
      baseUrl: string
    }
  >
} {
  const baseUrl = new URL('./', rootUrl).href
  const seenSkillNames = new Set<string>()
  const entries: SkillMarketplaceEntry[] = []
  const categoriesSet = new Set<string>()
  const contexts = new Map<
    string,
    {
      specialist: (typeof releases)[number]['specialist']
      release: (typeof releases)[number]['release']
      skill: (typeof releases)[number]['release']['skills'][number]
      baseUrl: string
    }
  >()

  for (const { specialist, release } of releases) {
    categoriesSet.add(specialist.display_name)
    for (const skill of release.skills) {
      const skillName = normalizeMarketplaceSkillName(skill.name || skill.id, skill.id)
      if (seenSkillNames.has(skillName)) continue
      seenSkillNames.add(skillName)
      const entryId = skill.id
      entries.push({
        id: entryId,
        remoteId: entryId,
        skillName,
        sourceId: source.id,
        sourceKind: source.kind,
        sourceName: source.name,
        displayName: skill.display_name || skill.name,
        summary: skill.description || specialist.summary || '',
        category: specialist.display_name,
        categoryLabel: specialist.display_name,
        version: release.version,
        ...(specialist.author ? { authors: [{ name: specialist.author }] } : {}),
        publisher: {
          name: specialist.publisher.name,
          url: specialist.publisher.url ?? source.url
        },
        source: {
          repository: release.source.repository,
          commit: release.source.commit,
          path: skill.path
        },
        license: release.source.license,
        installable: true,
        providedBySpecialist: {
          id: specialist.id,
          displayName: specialist.display_name,
          version: release.version
        }
      })
      contexts.set(entryId, { specialist, release, skill, baseUrl })
    }
  }
  const categories = [...categoriesSet]
    .sort((left, right) => left.localeCompare(right))
    .map((label) => ({ id: label, label }))
  return { entries, categories, contexts }
}

function parseOpenScienceSkillJsonEntries(
  source: StoredSkillMarketplaceSource,
  rootUrl: string,
  root: z.infer<typeof openScienceSkillJsonRootSchema>
): {
  entries: SkillMarketplaceEntry[]
  contexts: Map<
    string,
    { listing: z.infer<typeof openScienceSkillJsonListingSchema>; baseUrl: string }
  >
} {
  const baseUrl = new URL('./', rootUrl).href
  const entries: SkillMarketplaceEntry[] = []
  const contexts = new Map<
    string,
    { listing: z.infer<typeof openScienceSkillJsonListingSchema>; baseUrl: string }
  >()
  const seenIds = new Set<string>()
  for (const listing of root.skills) {
    if (seenIds.has(listing.id)) continue
    seenIds.add(listing.id)
    const skillName = normalizeMarketplaceSkillName(listing.id, listing.id)
    const entry: SkillMarketplaceEntry = {
      id: listing.id,
      remoteId: listing.id,
      skillName,
      sourceId: source.id,
      sourceKind: source.kind,
      sourceName: source.name,
      displayName: listing.display_name,
      summary: listing.summary,
      category: listing.category,
      categoryLabel: listing.category,
      version: listing.version,
      ...(listing.authors ? { authors: listing.authors } : {}),
      publisher: {
        name: listing.publisher.name,
        url: listing.publisher.url ?? source.url
      },
      source: {
        repository: listing.source.repository,
        commit: listing.source.commit,
        path: listing.source.path
      },
      license: listing.license,
      installable: isSkillMarketplaceEntryInstallable({ version: listing.version }),
      ...(listing.evaluation
        ? {
            evaluation: {
              kind: listing.evaluation.kind,
              score: listing.evaluation.score,
              maxScore: listing.evaluation.max_score,
              reportUrl: listing.evaluation.report_url,
              ...(listing.evaluation.evaluated_on
                ? { evaluatedOn: listing.evaluation.evaluated_on }
                : {}),
              ...(listing.evaluation.evaluator_version
                ? { evaluatorVersion: listing.evaluation.evaluator_version }
                : {}),
              ...(listing.evaluation.skill_version
                ? { skillVersion: listing.evaluation.skill_version }
                : {}),
              ...(listing.evaluation.static_score
                ? {
                    staticScore: {
                      score: listing.evaluation.static_score.score,
                      maxScore: listing.evaluation.static_score.max_score
                    }
                  }
                : {}),
              ...(listing.evaluation.dynamic_score
                ? {
                    dynamicScore: {
                      score: listing.evaluation.dynamic_score.score,
                      maxScore: listing.evaluation.dynamic_score.max_score
                    }
                  }
                : {})
            }
          }
        : {})
    }
    entries.push(entry)
    contexts.set(listing.id, { listing, baseUrl })
  }
  return { entries, contexts }
}

function normalizeSkillHubUrl(rawUrl: string): string {
  const parsed = assertSafeExternalHttpsUrl(rawUrl)
  if (parsed.hostname === 'skillhub.cn' || parsed.hostname === 'www.skillhub.cn') {
    return 'https://api.skillhub.cn'
  }
  const stripped = parsed.pathname.replace(/\/api(?:\/v1)?\/?.*$/, '').replace(/\/+$/, '')
  return `${parsed.origin}${stripped}`
}

function normalizeSkillsShUrl(rawUrl: string): string {
  const parsed = assertSafeExternalHttpsUrl(rawUrl)
  if (parsed.hostname === 'www.skills.sh' || parsed.hostname === 'skills.sh') {
    return 'https://skills.sh'
  }
  const stripped = parsed.pathname
    .replace(/\/docs(?:\/api)?\/?.*$/, '')
    .replace(/\/api(?:\/v1)?\/?.*$/, '')
    .replace(/\/+$/, '')
  return `${parsed.origin}${stripped}`
}

function encodePathSegments(value: string): string {
  return value
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

export async function inspectExternalSkillSource(
  request: InspectSkillMarketplaceSourceRequest,
  dependencies: GitHubAdapterDependencies & {
    encryptToken?: (plaintext: string) => string
  }
): Promise<InspectedExternalSourceResult> {
  const signal = AbortSignal.timeout(25_000)
  const rawInput = request.url?.trim() ?? ''
  if (!rawInput) throw new AdapterValidationError('Enter a Marketplace URL or GitHub repository.')
  const authToken = request.authToken?.trim() || undefined
  const authTokenRef = authToken
    ? dependencies.encryptToken
      ? dependencies.encryptToken(authToken)
      : authToken
    : undefined

  // 1. Named shortcuts for SkillHub / skills.sh
  let normalizedInput = rawInput
  let inferredKind = request.kind
  if (/^skillhub$/i.test(rawInput)) {
    normalizedInput = 'https://api.skillhub.cn'
    inferredKind = inferredKind ?? 'skillhub'
  } else if (/^skills[.-]?sh$/i.test(rawInput)) {
    normalizedInput = 'https://skills.sh'
    inferredKind = inferredKind ?? 'skills-sh'
  }

  // 2. GitHub repository / tree / blob inputs
  const github = parseGitHubInput(normalizedInput)
  if (github) {
    const githubFetch = await resolveGitHubFetch(dependencies, authToken)
    const blobLower = github.blobPath?.toLowerCase()
    const isClaudePluginManifestBlob = blobLower === '.claude-plugin/marketplace.json'
    let ref = github.ref
    let commitSha: string | undefined

    const ensureRef = async (): Promise<string> => {
      if (ref) return ref
      try {
        ref = await resolveGitHubDefaultBranch(github.owner, github.repo, githubFetch, signal)
        return ref
      } catch (error) {
        if (error instanceof AdapterValidationError || signal.aborted) throw error
        try {
          const resolved = await resolveGitHubRefViaSmartHttp(
            github.owner,
            github.repo,
            undefined,
            dependencies.fetch,
            signal,
            authToken
          )
          ref = resolved.ref
          commitSha = resolved.commitSha
          return ref
        } catch (fallbackError) {
          if (isRateLimitErrorMessage(error)) {
            throw new AdapterNetworkError(
              'GitHub API rate limit exceeded. Configure a GitHub token or try again later.'
            )
          }
          throw fallbackError instanceof Error ? fallbackError : error
        }
      }
    }

    ref = await ensureRef()

    if (github.blobPath && !isClaudePluginManifestBlob && blobLower?.endsWith('.json')) {
      normalizedInput = `https://raw.githubusercontent.com/${encodeURIComponent(github.owner)}/${encodeURIComponent(github.repo)}/${encodeURIComponent(ref)}/${github.blobPath}`
    } else {
      const buildGitHubSourceResult = (
        skillCount: number,
        manifestName?: string
      ): InspectedExternalSourceResult => {
        const subpath = github.subpath?.replace(/^\/+|\/+$/g, '')
        const repoUrl = `https://github.com/${github.owner}/${github.repo}`
        const name =
          request.name?.trim() ||
          (subpath
            ? `${github.owner}/${github.repo}/${subpath}`
            : manifestName || `${github.owner}/${github.repo}`)
        const id = buildSkillMarketplaceSourceId('github', repoUrl, ref!, subpath)
        return {
          candidate: {
            kind: 'github',
            name,
            url: repoUrl,
            ref,
            ...(subpath ? { subpath } : {}),
            trust: 'user-approved',
            skillCount,
            ...(authToken ? { hasAuthToken: true } : {})
          },
          source: {
            id,
            kind: 'github',
            name,
            url: repoUrl,
            ref,
            ...(subpath ? { subpath } : {}),
            trust: 'user-approved',
            ...(authTokenRef ? { authTokenRef } : {})
          }
        }
      }

      if (
        !github.subpath &&
        !isClaudePluginManifestBlob &&
        (!inferredKind || inferredKind !== 'github')
      ) {
        const rawMarketplaceUrl = `https://raw.githubusercontent.com/${encodeURIComponent(github.owner)}/${encodeURIComponent(github.repo)}/${encodeURIComponent(ref)}/marketplace.json`
        try {
          const { data, bytes } = await fetchJsonSafe(dependencies.fetch, rawMarketplaceUrl, {
            headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
            signal
          })
          const parsedSkillJson = openScienceSkillJsonRootSchema.safeParse(data)
          if (parsedSkillJson.success) {
            const sig = await fetchOptionalSignatureVerification(
              dependencies.fetch,
              rawMarketplaceUrl,
              bytes,
              signal
            )
            const name =
              request.name?.trim() ||
              parsedSkillJson.data.marketplace.name ||
              `${github.owner}/${github.repo}`
            const id = buildSkillMarketplaceSourceId(
              'openscience-skill-json',
              rawMarketplaceUrl,
              ref
            )
            return {
              candidate: {
                kind: 'openscience-skill-json',
                name,
                url: rawMarketplaceUrl,
                ref,
                trust: sig.trust,
                ...(sig.trust === 'verified'
                  ? { keyId: sig.keyId, keyFingerprint: sig.keyFingerprint }
                  : {}),
                skillCount: parsedSkillJson.data.skills.length
              },
              source: {
                id,
                kind: 'openscience-skill-json',
                name,
                url: rawMarketplaceUrl,
                ref,
                trust: sig.trust,
                ...(sig.trust === 'verified'
                  ? {
                      keyId: sig.keyId,
                      publicKey: sig.publicKey,
                      keyFingerprint: sig.keyFingerprint
                    }
                  : {})
              }
            }
          }
          const parsedSpecialistJson = specialistJsonRootSchema.safeParse(data)
          if (parsedSpecialistJson.success) {
            const sig = await fetchOptionalSignatureVerification(
              dependencies.fetch,
              rawMarketplaceUrl,
              bytes,
              signal
            )
            const releases = await loadSpecialistReleases(
              dependencies.fetch,
              rawMarketplaceUrl,
              parsedSpecialistJson.data,
              signal
            )
            const skillIds = new Set(
              releases.flatMap(({ release }) => release.skills.map((s) => s.id))
            )
            const name =
              request.name?.trim() ||
              parsedSpecialistJson.data.marketplace.name ||
              `${github.owner}/${github.repo}`
            const id = buildSkillMarketplaceSourceId(
              'openscience-specialist-json',
              rawMarketplaceUrl,
              ref
            )
            return {
              candidate: {
                kind: 'openscience-specialist-json',
                name,
                url: rawMarketplaceUrl,
                ref,
                trust: sig.trust,
                ...(sig.trust === 'verified'
                  ? { keyId: sig.keyId, keyFingerprint: sig.keyFingerprint }
                  : {}),
                skillCount: skillIds.size
              },
              source: {
                id,
                kind: 'openscience-specialist-json',
                name,
                url: rawMarketplaceUrl,
                ref,
                trust: sig.trust,
                ...(sig.trust === 'verified'
                  ? {
                      keyId: sig.keyId,
                      publicKey: sig.publicKey,
                      keyFingerprint: sig.keyFingerprint
                    }
                  : {})
              }
            }
          }
        } catch (error) {
          if (error instanceof AdapterIntegrityError) throw error
          // Fall back to Claude plugin marketplace or scanning SKILL.md directories.
        }
      }

      const subpath = github.subpath?.replace(/^\/+|\/+$/g, '')
      if (!inferredKind || inferredKind === 'github') {
        const pluginMarketplace = await fetchClaudePluginMarketplace(
          github.owner,
          github.repo,
          commitSha ?? ref,
          dependencies.fetch,
          signal,
          authToken
        )
        if (pluginMarketplace) {
          const matchingPluginSkills = extractClaudePluginSkills(
            pluginMarketplace.manifest,
            subpath
          )
          if (matchingPluginSkills.length > 0) {
            return buildGitHubSourceResult(
              matchingPluginSkills.length,
              pluginMarketplace.manifest.name
            )
          }
        }
      }

      let scanned: ScannedSkill[]
      try {
        scanned = await scanRepoForSkills(
          { owner: github.owner, repo: github.repo, ref },
          githubFetch,
          { signal }
        )
      } catch (scanError) {
        if (signal.aborted) throw scanError
        const resolvedSha =
          commitSha ??
          (await resolveGitHubCommitShaWithFallback(
            github.owner,
            github.repo,
            ref,
            githubFetch,
            dependencies.fetch,
            signal,
            authToken
          ).catch((shaError) => {
            if (isRateLimitErrorMessage(scanError)) {
              throw new AdapterNetworkError(
                'GitHub API rate limit exceeded. Configure a GitHub token or try again later.'
              )
            }
            throw shaError
          }))
        try {
          scanned = await scanGitHubRepoViaZip(
            github.owner,
            github.repo,
            resolvedSha,
            dependencies.fetch,
            signal,
            authToken
          )
        } catch (zipError) {
          if (isRateLimitErrorMessage(scanError)) {
            throw new AdapterNetworkError(
              'GitHub API rate limit exceeded. Configure a GitHub token or try again later.'
            )
          }
          throw zipError instanceof AdapterValidationError ||
            zipError instanceof AdapterIntegrityError
            ? zipError
            : scanError
        }
      }
      const matching = subpath
        ? scanned.filter((skill) => skill.path === subpath || skill.path.startsWith(`${subpath}/`))
        : scanned
      if (matching.length === 0) {
        throw new AdapterValidationError('No SKILL.md files were found in that GitHub repository.')
      }
      return buildGitHubSourceResult(matching.length)
    }
  }

  // 3. Direct HTTPS URL inspection
  const parsedUrl = assertSafeExternalHttpsUrl(normalizedInput)
  const hostname = parsedUrl.hostname.toLowerCase()

  if (inferredKind === 'skillhub' || hostname === 'skillhub.cn' || hostname === 'api.skillhub.cn') {
    const baseUrl = normalizeSkillHubUrl(parsedUrl.href)
    const headers: Record<string, string> = authToken ? { 'X-API-Key': authToken } : {}
    const { data } = await fetchJsonSafe(
      dependencies.fetch,
      `${baseUrl}/api/skills?page=1&pageSize=1`,
      { headers, signal }
    )
    const parsed = skillHubListSchema.safeParse(data)
    if (!parsed.success) {
      throw new AdapterIntegrityError('Unexpected response from SkillHub API.')
    }
    const name =
      request.name?.trim() || (hostname.includes('skillhub.cn') ? 'SkillHub' : parsedUrl.hostname)
    const id = buildSkillMarketplaceSourceId('skillhub', baseUrl)
    return {
      candidate: {
        kind: 'skillhub',
        name,
        url: baseUrl,
        trust: 'user-approved',
        skillCount: parsed.data.data.total ?? parsed.data.data.skills.length,
        hasAuthToken: Boolean(authToken)
      },
      source: {
        id,
        kind: 'skillhub',
        name,
        url: baseUrl,
        trust: 'user-approved',
        ...(authTokenRef ? { authTokenRef } : {})
      }
    }
  }

  if (inferredKind === 'skills-sh' || hostname === 'skills.sh' || hostname === 'www.skills.sh') {
    const baseUrl = normalizeSkillsShUrl(parsedUrl.href)
    let skillCount: number | undefined
    if (authToken) {
      const { data } = await fetchJsonSafe(
        dependencies.fetch,
        `${baseUrl}/api/v1/skills?per_page=1`,
        { headers: { Authorization: `Bearer ${authToken}` }, signal }
      )
      const parsed = skillsShV1ListSchema.safeParse(data)
      if (!parsed.success) {
        throw new AdapterIntegrityError('Unexpected response from skills.sh v1 API.')
      }
      skillCount = parsed.data.pagination?.total ?? parsed.data.data.length
    } else {
      const { data } = await fetchJsonSafe(dependencies.fetch, `${baseUrl}/api/skills/all-time/0`, {
        signal
      })
      const parsed = skillsShPublicListSchema.safeParse(data)
      if (!parsed.success) {
        throw new AdapterIntegrityError('Unexpected response from skills.sh API.')
      }
      skillCount = parsed.data.total ?? parsed.data.skills.length
    }
    const name =
      request.name?.trim() || (hostname.endsWith('skills.sh') ? 'skills.sh' : parsedUrl.hostname)
    const id = buildSkillMarketplaceSourceId('skills-sh', baseUrl)
    return {
      candidate: {
        kind: 'skills-sh',
        name,
        url: baseUrl,
        trust: 'user-approved',
        skillCount,
        hasAuthToken: Boolean(authToken)
      },
      source: {
        id,
        kind: 'skills-sh',
        name,
        url: baseUrl,
        trust: 'user-approved',
        ...(authTokenRef ? { authTokenRef } : {})
      }
    }
  }

  // Probe arbitrary HTTPS URL for Open-Science Skill JSON, Specialist JSON, SkillHub, or skills.sh.
  const candidateUrls = parsedUrl.pathname.endsWith('.json')
    ? [parsedUrl.href]
    : [
        parsedUrl.href,
        new URL(
          'marketplace.json',
          parsedUrl.href.endsWith('/') ? parsedUrl.href : `${parsedUrl.href}/`
        ).href
      ]

  let lastError: unknown
  for (const probeUrl of candidateUrls) {
    try {
      const { data, bytes, finalUrl } = await fetchJsonSafe(dependencies.fetch, probeUrl, {
        headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
        signal
      })

      const skillJson = openScienceSkillJsonRootSchema.safeParse(data)
      if (skillJson.success && (!inferredKind || inferredKind === 'openscience-skill-json')) {
        const sig = await fetchOptionalSignatureVerification(
          dependencies.fetch,
          finalUrl,
          bytes,
          signal
        )
        const name = request.name?.trim() || skillJson.data.marketplace.name || parsedUrl.hostname
        const id = buildSkillMarketplaceSourceId('openscience-skill-json', finalUrl)
        return {
          candidate: {
            kind: 'openscience-skill-json',
            name,
            url: finalUrl,
            trust: sig.trust,
            ...(sig.trust === 'verified'
              ? { keyId: sig.keyId, keyFingerprint: sig.keyFingerprint }
              : {}),
            skillCount: skillJson.data.skills.length
          },
          source: {
            id,
            kind: 'openscience-skill-json',
            name,
            url: finalUrl,
            trust: sig.trust,
            ...(sig.trust === 'verified'
              ? { keyId: sig.keyId, publicKey: sig.publicKey, keyFingerprint: sig.keyFingerprint }
              : {})
          }
        }
      }

      const specialistJson = specialistJsonRootSchema.safeParse(data)
      if (
        specialistJson.success &&
        (!inferredKind || inferredKind === 'openscience-specialist-json')
      ) {
        const sig = await fetchOptionalSignatureVerification(
          dependencies.fetch,
          finalUrl,
          bytes,
          signal
        )
        const releases = await loadSpecialistReleases(
          dependencies.fetch,
          finalUrl,
          specialistJson.data,
          signal
        )
        const skillIds = new Set(releases.flatMap(({ release }) => release.skills.map((s) => s.id)))
        const name =
          request.name?.trim() || specialistJson.data.marketplace.name || parsedUrl.hostname
        const id = buildSkillMarketplaceSourceId('openscience-specialist-json', finalUrl)
        return {
          candidate: {
            kind: 'openscience-specialist-json',
            name,
            url: finalUrl,
            trust: sig.trust,
            ...(sig.trust === 'verified'
              ? { keyId: sig.keyId, keyFingerprint: sig.keyFingerprint }
              : {}),
            skillCount: skillIds.size
          },
          source: {
            id,
            kind: 'openscience-specialist-json',
            name,
            url: finalUrl,
            trust: sig.trust,
            ...(sig.trust === 'verified'
              ? { keyId: sig.keyId, publicKey: sig.publicKey, keyFingerprint: sig.keyFingerprint }
              : {})
          }
        }
      }

      const pluginManifest = claudePluginMarketplaceSchema.safeParse(data)
      if (pluginManifest.success && (!inferredKind || inferredKind === 'github')) {
        const rawPluginMatch =
          /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/\.claude-plugin\/marketplace\.json$/i.exec(
            finalUrl
          )
        if (rawPluginMatch) {
          const owner = decodeURIComponent(rawPluginMatch[1])
          const repo = decodeURIComponent(rawPluginMatch[2])
          const rawRef = decodeURIComponent(rawPluginMatch[3])
          const skills = extractClaudePluginSkills(pluginManifest.data)
          if (skills.length > 0) {
            const repoUrl = `https://github.com/${owner}/${repo}`
            const name = request.name?.trim() || pluginManifest.data.name || `${owner}/${repo}`
            const id = buildSkillMarketplaceSourceId('github', repoUrl, rawRef)
            return {
              candidate: {
                kind: 'github',
                name,
                url: repoUrl,
                ref: rawRef,
                trust: 'user-approved',
                skillCount: skills.length,
                ...(authToken ? { hasAuthToken: true } : {})
              },
              source: {
                id,
                kind: 'github',
                name,
                url: repoUrl,
                ref: rawRef,
                trust: 'user-approved',
                ...(authTokenRef ? { authTokenRef } : {})
              }
            }
          }
        }
      }

      const skillHub = skillHubListSchema.safeParse(data)
      if (skillHub.success && !inferredKind) {
        const baseUrl = normalizeSkillHubUrl(finalUrl)
        const name = request.name?.trim() || parsedUrl.hostname
        const id = buildSkillMarketplaceSourceId('skillhub', baseUrl)
        return {
          candidate: {
            kind: 'skillhub',
            name,
            url: baseUrl,
            trust: 'user-approved',
            skillCount: skillHub.data.data.total ?? skillHub.data.data.skills.length,
            hasAuthToken: Boolean(authToken)
          },
          source: {
            id,
            kind: 'skillhub',
            name,
            url: baseUrl,
            trust: 'user-approved',
            ...(authTokenRef ? { authTokenRef } : {})
          }
        }
      }

      const skillsShPublic = skillsShPublicListSchema.safeParse(data)
      const skillsShV1 = skillsShV1ListSchema.safeParse(data)
      if ((skillsShPublic.success || skillsShV1.success) && !inferredKind) {
        const baseUrl = normalizeSkillsShUrl(finalUrl)
        const name = request.name?.trim() || parsedUrl.hostname
        const id = buildSkillMarketplaceSourceId('skills-sh', baseUrl)
        const count = skillsShV1.success
          ? (skillsShV1.data.pagination?.total ?? skillsShV1.data.data.length)
          : skillsShPublic.success
            ? (skillsShPublic.data.total ?? skillsShPublic.data.skills.length)
            : 0
        return {
          candidate: {
            kind: 'skills-sh',
            name,
            url: baseUrl,
            trust: 'user-approved',
            skillCount: count,
            hasAuthToken: Boolean(authToken)
          },
          source: {
            id,
            kind: 'skills-sh',
            name,
            url: baseUrl,
            trust: 'user-approved',
            ...(authTokenRef ? { authTokenRef } : {})
          }
        }
      }
    } catch (error) {
      if (error instanceof AdapterIntegrityError && probeUrl === candidateUrls[0]) {
        lastError = error
      } else {
        lastError = error
      }
    }
  }

  if (lastError instanceof AdapterIntegrityError || lastError instanceof AdapterNetworkError) {
    throw lastError
  }
  throw new AdapterValidationError('The URL does not expose a recognized Skill Marketplace format.')
}

const skillHubCategoryCache = new Map<
  string,
  { checkedAt: number; categories: { id: string; label: string; labelZh?: string }[] }
>()

export async function loadSubscribedSourceCatalog(
  source: StoredSkillMarketplaceSource,
  request: SkillMarketplaceCatalogRequest,
  dependencies: GitHubAdapterDependencies
): Promise<LoadedSourceCatalog> {
  const signal = AbortSignal.timeout(25_000)

  switch (source.kind) {
    case 'github': {
      const github = parseGitHubInput(source.url)
      if (!github) throw new AdapterValidationError('Invalid GitHub repository URL.')
      const ref = source.ref ?? github.ref ?? 'main'
      const token = source.authTokenRef
        ? dependencies.decryptToken?.(source.authTokenRef)
        : undefined
      const githubFetch = await resolveGitHubFetch(dependencies, token)
      const commitSha = await resolveGitHubCommitShaWithFallback(
        github.owner,
        github.repo,
        ref,
        githubFetch,
        dependencies.fetch,
        signal,
        token
      )
      const subpath = source.subpath?.replace(/^\/+|\/+$/g, '')
      const pluginMarketplace = await fetchClaudePluginMarketplace(
        github.owner,
        github.repo,
        commitSha,
        dependencies.fetch,
        signal,
        token
      )

      let catalogItems: Array<{ path: string; name: string; category?: string }> = []
      const categories: { id: string; label: string }[] = []
      let publisherName = github.owner

      if (pluginMarketplace) {
        const pluginSkills = extractClaudePluginSkills(pluginMarketplace.manifest, subpath)
        if (pluginSkills.length > 0) {
          catalogItems = pluginSkills
          publisherName = pluginMarketplace.manifest.owner?.name?.trim() || github.owner
          const categorySet = new Set<string>()
          for (const skill of pluginSkills) {
            if (!categorySet.has(skill.category)) {
              categorySet.add(skill.category)
              categories.push({ id: skill.category, label: skill.category })
            }
          }
        }
      }

      if (catalogItems.length === 0) {
        let scanned: ScannedSkill[]
        try {
          scanned = await scanRepoForSkills(
            { owner: github.owner, repo: github.repo, ref },
            githubFetch,
            { signal }
          )
        } catch (scanError) {
          if (signal.aborted) throw scanError
          try {
            scanned = await scanGitHubRepoViaZip(
              github.owner,
              github.repo,
              commitSha,
              dependencies.fetch,
              signal,
              token
            )
          } catch (zipError) {
            if (isRateLimitErrorMessage(scanError)) {
              throw new AdapterNetworkError(
                'GitHub API rate limit exceeded. Configure a GitHub token or try again later.'
              )
            }
            throw zipError instanceof AdapterNetworkError ||
              zipError instanceof AdapterIntegrityError
              ? zipError
              : scanError
          }
        }
        const filtered = subpath
          ? scanned.filter((item) => item.path === subpath || item.path.startsWith(`${subpath}/`))
          : scanned
        catalogItems = filtered.map((item) => ({ path: item.path, name: item.name }))
      }

      const enriched = await mapWithConcurrency(catalogItems.slice(0, 60), 8, async (item) => {
        const encodedDir = item.path
          ? item.path.split('/').map(encodeURIComponent).join('/') + '/'
          : ''
        const rawSkillMdUrl = `https://raw.githubusercontent.com/${encodeURIComponent(github.owner)}/${encodeURIComponent(github.repo)}/${commitSha}/${encodedDir}SKILL.md`
        try {
          const { bytes } = await safeMarketplaceFetch(dependencies.fetch, rawSkillMdUrl, {
            maxBytes: 512 * 1024,
            headers: token ? { Authorization: `Bearer ${token}` } : undefined,
            signal: AbortSignal.any([signal, AbortSignal.timeout(8000)])
          })
          const parsed = parseSkillDocument(decodeUtf8(bytes))
          return {
            item,
            displayName: parsed.name?.trim() || item.name,
            summary: parsed.description?.trim() || item.path || source.name,
            version: parsed.metadata?.version?.trim() || commitSha.slice(0, 8),
            license: parsed.metadata?.license?.trim() || 'See repository'
          }
        } catch {
          return {
            item,
            displayName: item.name,
            summary: item.path || source.name,
            version: commitSha.slice(0, 8),
            license: 'See repository'
          }
        }
      })
      const remaining = catalogItems.slice(60).map((item) => ({
        item,
        displayName: item.name,
        summary: item.path || source.name,
        version: commitSha.slice(0, 8),
        license: 'See repository'
      }))
      const all = [...enriched, ...remaining]

      const entryContexts = new Map<string, unknown>()
      const entries: SkillMarketplaceEntry[] = all.map(
        ({ item, displayName, summary, version, license }) => {
          const entryId = item.path || github.repo
          const skillName = normalizeMarketplaceSkillName(displayName || item.name, entryId)
          entryContexts.set(entryId, {
            owner: github.owner,
            repo: github.repo,
            commitSha,
            path: item.path
          })
          return {
            id: entryId,
            remoteId: entryId,
            skillName,
            sourceId: source.id,
            sourceKind: source.kind,
            sourceName: source.name,
            displayName,
            summary,
            category: item.category ?? 'Other',
            version,
            publisher: { name: publisherName, url: `https://github.com/${github.owner}` },
            source: { repository: source.url, commit: commitSha, path: item.path },
            license,
            installable: true
          }
        }
      )
      const snapshotId = sha256(Buffer.from(JSON.stringify([source.id, commitSha])))
      return {
        snapshotId,
        revision: commitSha,
        entries,
        ...(categories.length > 0 ? { categories } : {}),
        entryContexts,
        ...(catalogItems.length > 60 ? { notice: 'github-metadata-truncated' } : {})
      }
    }

    case 'openscience-skill-json': {
      const { data, bytes, finalUrl } = await fetchJsonSafe(dependencies.fetch, source.url, {
        signal
      })
      if (source.publicKey && source.keyId && source.keyFingerprint) {
        await fetchOptionalSignatureVerification(dependencies.fetch, finalUrl, bytes, signal, {
          keyId: source.keyId,
          publicKey: source.publicKey,
          keyFingerprint: source.keyFingerprint
        })
      }
      const root = openScienceSkillJsonRootSchema.parse(data)
      const { entries, contexts } = parseOpenScienceSkillJsonEntries(source, finalUrl, root)
      const revision = root.revision ?? sha256(bytes)
      const snapshotId = sha256(Buffer.from(JSON.stringify([source.id, revision])))
      const categories = [...new Set(entries.map((e) => e.category))]
        .sort((a, b) => a.localeCompare(b))
        .map((id) => ({ id, label: id }))
      return {
        snapshotId,
        revision,
        entries,
        categories,
        entryContexts: contexts
      }
    }

    case 'openscience-specialist-json': {
      const { data, bytes, finalUrl } = await fetchJsonSafe(dependencies.fetch, source.url, {
        signal
      })
      if (source.publicKey && source.keyId && source.keyFingerprint) {
        await fetchOptionalSignatureVerification(dependencies.fetch, finalUrl, bytes, signal, {
          keyId: source.keyId,
          publicKey: source.publicKey,
          keyFingerprint: source.keyFingerprint
        })
      }
      const root = specialistJsonRootSchema.parse(data)
      const releases = await loadSpecialistReleases(dependencies.fetch, finalUrl, root, signal)
      const { entries, categories, contexts } = buildSpecialistSkillEntries(
        source,
        finalUrl,
        releases
      )
      const snapshotId = sha256(Buffer.from(JSON.stringify([source.id, root.revision])))
      return {
        snapshotId,
        revision: root.revision,
        entries,
        categories,
        entryContexts: contexts
      }
    }

    case 'skillhub': {
      const token = source.authTokenRef
        ? dependencies.decryptToken?.(source.authTokenRef)
        : undefined
      const headers: Record<string, string> = token ? { 'X-API-Key': token } : {}
      const page = Math.max(1, request.page ?? 1)
      const pageSize = Math.min(100, Math.max(1, request.pageSize ?? 36))
      const sortBy = ['downloads', 'updated_at', 'stars', 'installs', 'score'].includes(
        request.sort ?? ''
      )
        ? request.sort!
        : 'downloads'
      const params = new URLSearchParams({
        page: String(page),
        pageSize: String(pageSize),
        sortBy,
        order: 'desc'
      })
      if (request.query?.trim()) params.set('keyword', request.query.trim())
      if (request.category && request.category !== 'all') params.set('category', request.category)

      const cachedCats = skillHubCategoryCache.get(source.url)
      const shouldFetchCats =
        !cachedCats || Date.now() - cachedCats.checkedAt >= SKILLHUB_CATEGORIES_TTL_MS
      const [listResult, catsResult] = await Promise.all([
        fetchJsonSafe(dependencies.fetch, `${source.url}/api/skills?${params.toString()}`, {
          headers,
          signal
        }),
        shouldFetchCats
          ? fetchJsonSafe(dependencies.fetch, `${source.url}/api/v1/categories`, {
              headers,
              signal
            }).catch(() => undefined)
          : Promise.resolve(undefined)
      ])

      let categories = cachedCats?.categories ?? []
      if (catsResult) {
        const parsedCats = skillHubCategoriesSchema.safeParse(catsResult.data)
        if (parsedCats.success) {
          categories = parsedCats.data.items
            .filter((item) => item.active !== false)
            .map((item) => ({
              id: item.key,
              label: item.nameEn || item.name,
              labelZh: item.name
            }))
          skillHubCategoryCache.set(source.url, { checkedAt: Date.now(), categories })
        }
      }

      const parsedList = skillHubListSchema.parse(listResult.data)
      const isZh = request.locale?.toLowerCase().startsWith('zh') ?? false
      const catLookup = new Map(categories.map((cat) => [cat.id, cat]))

      const entryContexts = new Map<string, unknown>()
      const entries: SkillMarketplaceEntry[] = parsedList.data.skills.map((item) => {
        const summary = isZh
          ? item.description_zh || item.description || item.slug
          : item.description || item.description_zh || item.slug
        const cat = item.category ? catLookup.get(item.category) : undefined
        const catLabel = cat
          ? isZh
            ? cat.labelZh || cat.label
            : cat.label
          : item.category || 'Other'
        const version = item.version?.trim() || '1.0.0'
        const publisherName = item.publisher?.name || item.ownerName || 'SkillHub'
        const homepage = safeHttpsOrFallback(item.homepage, source.url)
        const repo = safeHttpsOrFallback(item.upstream_url, homepage)
        const entry: SkillMarketplaceEntry = {
          id: item.slug,
          remoteId: item.slug,
          skillName: normalizeMarketplaceSkillName(item.slug, item.slug),
          sourceId: source.id,
          sourceKind: source.kind,
          sourceName: source.name,
          displayName: item.name?.trim() || item.slug,
          summary,
          category: item.category || 'other',
          categoryLabel: catLabel,
          version,
          ...(item.ownerName ? { authors: [{ name: item.ownerName }] } : {}),
          publisher: { name: publisherName, url: homepage },
          source: { repository: repo, commit: '0'.repeat(40), path: item.slug },
          license: 'See SkillHub',
          installable: true,
          stats: {
            ...(typeof item.downloads === 'number' ? { downloads: item.downloads } : {}),
            ...(typeof item.installs === 'number' ? { installs: item.installs } : {}),
            ...(typeof item.stars === 'number' ? { stars: item.stars } : {})
          },
          homepageUrl: homepage
        }
        entryContexts.set(item.slug, { slug: item.slug, version, entry })
        return entry
      })

      const total = parsedList.data.total
      const hasMore =
        typeof total === 'number'
          ? page * pageSize < total
          : parsedList.data.skills.length >= pageSize
      const snapshotId = sha256(
        Buffer.from(
          JSON.stringify([
            source.id,
            page,
            pageSize,
            sortBy,
            request.query ?? '',
            request.category ?? ''
          ])
        )
      )
      return {
        snapshotId,
        revision: snapshotId,
        entries,
        categories,
        sortOptions: [
          { id: 'downloads', labelKey: 'Most downloaded' },
          { id: 'updated_at', labelKey: 'Recently updated' },
          { id: 'stars', labelKey: 'Most starred' },
          { id: 'score', labelKey: 'Top rated' }
        ],
        pagination: { page, pageSize, ...(typeof total === 'number' ? { total } : {}), hasMore },
        entryContexts
      }
    }

    case 'skills-sh': {
      const token = source.authTokenRef
        ? dependencies.decryptToken?.(source.authTokenRef)
        : undefined
      const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {}
      const page = Math.max(1, request.page ?? 1)
      const apiPage = page - 1
      const pageSize = Math.min(200, Math.max(1, request.pageSize ?? 36))
      const sort = ['all-time', 'trending', 'hot'].includes(request.sort ?? '')
        ? request.sort!
        : 'all-time'
      const query = request.query?.trim() ?? ''

      let rawItems: z.infer<typeof skillsShItemSchema>[] = []
      let total: number | undefined
      let hasMore = false

      if (token) {
        if (query.length >= 2) {
          const { data } = await fetchJsonSafe(
            dependencies.fetch,
            `${source.url}/api/v1/skills/search?q=${encodeURIComponent(query)}&limit=${pageSize}`,
            { headers, signal }
          )
          const parsed = skillsShV1ListSchema.parse(data)
          rawItems = parsed.data
          total = parsed.data.length
          hasMore = false
        } else {
          const { data } = await fetchJsonSafe(
            dependencies.fetch,
            `${source.url}/api/v1/skills?view=${encodeURIComponent(sort)}&page=${apiPage}&per_page=${pageSize}`,
            { headers, signal }
          )
          const parsed = skillsShV1ListSchema.parse(data)
          rawItems = parsed.data
          total = parsed.pagination?.total
          hasMore = Boolean(parsed.pagination?.hasMore)
        }
      } else {
        if (query.length >= 2) {
          const { data } = await fetchJsonSafe(
            dependencies.fetch,
            `${source.url}/api/search?q=${encodeURIComponent(query)}&limit=${pageSize}`,
            { signal }
          )
          const parsed = skillsShPublicListSchema.parse(data)
          rawItems = parsed.skills
          total = parsed.skills.length
          hasMore = false
        } else {
          const { data } = await fetchJsonSafe(
            dependencies.fetch,
            `${source.url}/api/skills/${encodeURIComponent(sort)}/${apiPage}`,
            { signal }
          )
          const parsed = skillsShPublicListSchema.parse(data)
          rawItems = parsed.skills
          total = parsed.total
          hasMore = Boolean(parsed.hasMore)
        }
      }

      if (query.length === 1) {
        const needle = query.toLowerCase()
        rawItems = rawItems.filter((item) =>
          [item.name, item.source, item.slug, item.skillId, item.id].some((value) =>
            value?.toLowerCase().includes(needle)
          )
        )
      }

      const entryContexts = new Map<string, unknown>()
      const seenIds = new Set<string>()
      const entries: SkillMarketplaceEntry[] = []
      for (const item of rawItems) {
        if (item.isDuplicate) continue
        const slug = (item.slug || item.skillId || item.name).trim()
        const entryId = (item.id || `${item.source}/${slug}`).trim()
        if (seenIds.has(entryId)) continue
        seenIds.add(entryId)
        const isGitHubSource = item.source.includes('/')
        const repoUrl = safeHttpsOrFallback(
          item.installUrl,
          isGitHubSource ? `https://github.com/${item.source}` : `https://${item.source}`
        )
        const publisherName = isGitHubSource ? item.source.split('/')[0] : item.source
        const homepageUrl = safeHttpsOrFallback(
          item.url,
          `${source.url}/${encodePathSegments(entryId)}`
        )
        const entry: SkillMarketplaceEntry = {
          id: entryId,
          remoteId: entryId,
          skillName: normalizeMarketplaceSkillName(slug || item.name, entryId),
          sourceId: source.id,
          sourceKind: source.kind,
          sourceName: source.name,
          displayName: item.name,
          summary: item.description?.trim() || item.source,
          category: 'Other',
          version: 'latest',
          publisher: { name: publisherName, url: repoUrl },
          source: { repository: repoUrl, commit: '0'.repeat(40), path: slug },
          license: 'See repository',
          installable: true,
          ...(typeof item.installs === 'number' ? { stats: { installs: item.installs } } : {}),
          homepageUrl
        }
        entries.push(entry)
        entryContexts.set(entryId, {
          entry,
          sourceRepo: item.source,
          slug,
          sourceType: item.sourceType ?? (isGitHubSource ? 'github' : 'well-known')
        })
      }

      const snapshotId = sha256(
        Buffer.from(JSON.stringify([source.id, page, sort, query, entries.map((e) => e.id)]))
      )
      return {
        snapshotId,
        revision: snapshotId,
        entries,
        sortOptions: [
          { id: 'all-time', labelKey: 'All time' },
          { id: 'trending', labelKey: 'Trending' },
          { id: 'hot', labelKey: 'Hot' }
        ],
        pagination: {
          page,
          pageSize: rawItems.length || pageSize,
          ...(typeof total === 'number' ? { total } : {}),
          hasMore
        },
        entryContexts
      }
    }
  }
}

async function resolveSkillsShPublicGitHubFiles(
  sourceRepo: string,
  slug: string,
  entryName: string,
  mode: 'preview' | 'files',
  dependencies: {
    fetch: typeof globalThis.fetch
    getGitHubFetch: () => Promise<FetchLike>
  },
  signal: AbortSignal
): Promise<{
  files?: FetchedSkillFile[]
  previewFiles?: string[]
  skillMdText: string
  path: string
}> {
  const [owner, repo] = sourceRepo.split('/')
  if (!owner || !repo) throw new AdapterValidationError('Invalid skills.sh GitHub repository.')
  const githubFetch = await dependencies.getGitHubFetch()

  let resolvedPath: string | undefined
  try {
    const scanned = await scanRepoForSkills({ owner, repo }, githubFetch, { signal })
    const normalizedSlug = normalizeMarketplaceSkillName(slug)
    const normalizedName = normalizeMarketplaceSkillName(entryName)
    const match =
      scanned.find((s) => s.path.split('/').pop()?.toLowerCase() === slug.toLowerCase()) ??
      scanned.find((s) => normalizeMarketplaceSkillName(s.name) === normalizedSlug) ??
      scanned.find((s) => normalizeMarketplaceSkillName(s.name) === normalizedName) ??
      (scanned.length === 1 ? scanned[0] : undefined)
    if (match) resolvedPath = match.path
  } catch {
    // Fall back to direct raw.githubusercontent.com probes when GitHub REST search/rate limit fails.
  }

  if (resolvedPath !== undefined) {
    const location: GitHubSkillLocation = { owner, repo, path: resolvedPath }
    if (mode === 'preview') {
      try {
        const preview = await fetchSkillPreview(location, githubFetch, { signal })
        return {
          previewFiles: preview.files,
          skillMdText: decodeUtf8(preview.skillMd),
          path: resolvedPath
        }
      } catch {
        // Fall through to raw SKILL.md probe below.
      }
    } else {
      try {
        const files = await fetchSkillFiles(location, githubFetch, { signal })
        const skillMd = files.find((f) => f.relativePath.toLowerCase() === 'skill.md')
        if (!skillMd) {
          throw new AdapterIntegrityError('Skill repository is missing SKILL.md.')
        }
        return { files, skillMdText: decodeUtf8(skillMd.content), path: resolvedPath }
      } catch {
        // Fall through to raw SKILL.md probe below.
      }
    }
  }

  const candidatePaths = [
    ...new Set([`skills/${slug}`, `.agents/skills/${slug}`, `.claude/skills/${slug}`, slug, ''])
  ]
  for (const candidatePath of candidatePaths) {
    const encoded = candidatePath
      ? candidatePath.split('/').map(encodeURIComponent).join('/') + '/'
      : ''
    const rawUrl = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/HEAD/${encoded}SKILL.md`
    try {
      const { bytes } = await safeMarketplaceFetch(dependencies.fetch, rawUrl, {
        maxBytes: 1024 * 1024,
        signal
      })
      const text = decodeUtf8(bytes)
      parseSkillDocument(text)
      return {
        files: [{ relativePath: 'SKILL.md', content: Buffer.from(bytes) }],
        previewFiles: ['SKILL.md'],
        skillMdText: text,
        path: candidatePath
      }
    } catch {
      // Try next candidate path.
    }
  }

  throw new AdapterNetworkError('Could not locate SKILL.md in the source repository.')
}

async function resolveSkillsShWellKnownFiles(
  domain: string,
  slug: string,
  fetchImpl: typeof globalThis.fetch,
  signal: AbortSignal
): Promise<{ files: FetchedSkillFile[]; skillMdText: string }> {
  const baseUrl = `https://${domain}/.well-known/skills`
  const { data } = await fetchJsonSafe(fetchImpl, `${baseUrl}/index.json`, { signal })
  const index = wellKnownIndexSchema.parse(data)
  const item =
    index.skills.find((s) => s.name.toLowerCase() === slug.toLowerCase()) ??
    index.skills.find(
      (s) => normalizeMarketplaceSkillName(s.name) === normalizeMarketplaceSkillName(slug)
    )
  if (!item) throw new AdapterValidationError('Skill not found in well-known index.')
  const relPaths = item.files?.length ? item.files : ['SKILL.md']
  const files: FetchedSkillFile[] = []
  let totalBytes = 0
  for (const relPath of relPaths.slice(0, limits.maxFiles)) {
    if (isAppOwnedSkillRootFile(relPath) || isSkillPackageIgnoredPath(relPath)) continue
    const fileUrl = `${baseUrl}/${encodePathSegments(item.name)}/${encodePathSegments(relPath)}`
    const { bytes } = await safeMarketplaceFetch(fetchImpl, fileUrl, {
      maxBytes: Math.min(limits.maxFileBytes, limits.maxTotalBytes - totalBytes),
      signal
    })
    totalBytes += bytes.byteLength
    files.push({
      relativePath: relPath.toLowerCase() === 'skill.md' ? 'SKILL.md' : relPath,
      content: Buffer.from(bytes)
    })
  }
  const skillMd = files.find((f) => f.relativePath === 'SKILL.md')
  if (!skillMd) throw new AdapterIntegrityError('Well-known skill has no SKILL.md.')
  return { files, skillMdText: decodeUtf8(skillMd.content) }
}

export async function loadSubscribedSourceDetail(
  source: StoredSkillMarketplaceSource,
  entry: SkillMarketplaceEntry,
  context: unknown,
  dependencies: GitHubAdapterDependencies
): Promise<SkillMarketplaceDetail> {
  const signal = AbortSignal.timeout(25_000)

  switch (source.kind) {
    case 'github': {
      const ctx = context as { owner: string; repo: string; commitSha: string; path: string }
      const token = source.authTokenRef
        ? dependencies.decryptToken?.(source.authTokenRef)
        : undefined
      const githubFetch = await resolveGitHubFetch(dependencies, token)
      let skillMdBuffer: Uint8Array | undefined
      let files: string[] = []
      try {
        const preview = await fetchSkillPreview(
          { owner: ctx.owner, repo: ctx.repo, ref: ctx.commitSha, path: ctx.path },
          githubFetch,
          { signal }
        )
        skillMdBuffer = preview.skillMd
        files = preview.files
      } catch (previewError) {
        if (signal.aborted) throw previewError
        try {
          const extracted = await extractSkillFilesFromGitHubArchive(
            ctx.owner,
            ctx.repo,
            ctx.commitSha,
            ctx.path,
            dependencies.fetch,
            signal,
            token
          )
          const skillMd = extracted.find((file) => file.relativePath === 'SKILL.md')
          if (!skillMd) {
            throw new AdapterIntegrityError('GitHub archive skill is missing SKILL.md.')
          }
          skillMdBuffer = skillMd.content
          files = extracted.map((file) => file.relativePath)
        } catch (zipError) {
          const encodedDir = ctx.path
            ? ctx.path.split('/').map(encodeURIComponent).join('/') + '/'
            : ''
          const rawUrl = `https://raw.githubusercontent.com/${encodeURIComponent(ctx.owner)}/${encodeURIComponent(ctx.repo)}/${encodeURIComponent(ctx.commitSha)}/${encodedDir}SKILL.md`
          try {
            const { bytes } = await safeMarketplaceFetch(dependencies.fetch, rawUrl, {
              maxBytes: 1024 * 1024,
              headers: token ? { Authorization: `Bearer ${token}` } : undefined,
              signal
            })
            skillMdBuffer = bytes
            files = ['SKILL.md']
          } catch {
            if (isRateLimitErrorMessage(previewError)) {
              throw new AdapterNetworkError(
                'GitHub API rate limit exceeded. Configure a GitHub token or try again later.'
              )
            }
            throw zipError
          }
        }
      }
      const parsed = parseSkillDocument(decodeUtf8(skillMdBuffer))
      return {
        entry: {
          ...entry,
          displayName: parsed.name?.trim() || entry.displayName,
          summary: parsed.description?.trim() || entry.summary
        },
        licenseEvidence: [],
        readmeMarkdown: parsed.body || undefined,
        files,
        sourceUrl: source.url,
        sourceTrust: source.trust
      }
    }

    case 'openscience-skill-json': {
      const ctx = context as {
        listing: z.infer<typeof openScienceSkillJsonListingSchema>
        baseUrl: string
      }
      let licenseEvidence: { url: string; sha256: string }[] = []
      if (ctx.listing.release?.path) {
        const releaseUrl = new URL(ctx.listing.release.path, ctx.baseUrl).href
        const { bytes, data } = await fetchJsonSafe(dependencies.fetch, releaseUrl, { signal })
        if (
          ctx.listing.release.sha256 &&
          sha256(bytes) !== ctx.listing.release.sha256.toLowerCase()
        ) {
          throw new AdapterIntegrityError('Release descriptor digest mismatch.')
        }
        const parsedRelease = openScienceSkillReleaseDetailSchema.safeParse(data)
        if (parsedRelease.success && parsedRelease.data.skill?.license?.evidence) {
          licenseEvidence = parsedRelease.data.skill.license.evidence
        }
      }
      return {
        entry,
        licenseEvidence,
        sourceUrl: source.url,
        sourceTrust: source.trust
      }
    }

    case 'openscience-specialist-json': {
      return {
        entry,
        licenseEvidence: [],
        sourceUrl: source.url,
        sourceTrust: source.trust
      }
    }

    case 'skillhub': {
      const token = source.authTokenRef
        ? dependencies.decryptToken?.(source.authTokenRef)
        : undefined
      const headers: Record<string, string> = token ? { 'X-API-Key': token } : {}
      const slug = entry.remoteId ?? entry.id
      const [detailRes, filesRes] = await Promise.allSettled([
        fetchJsonSafe(
          dependencies.fetch,
          `${source.url}/api/v1/skills/${encodeURIComponent(slug)}`,
          {
            headers,
            signal
          }
        ),
        fetchJsonSafe(
          dependencies.fetch,
          `${source.url}/api/v1/skills/${encodeURIComponent(slug)}/files`,
          { headers, signal }
        )
      ])
      if (detailRes.status === 'rejected') throw detailRes.reason
      const parsedDetail = skillHubDetailSchema.parse(detailRes.value.data)
      const files =
        filesRes.status === 'fulfilled'
          ? (skillHubFilesSchema.safeParse(filesRes.value.data).data?.files.map((f) => f.path) ??
            undefined)
          : undefined
      const securityAudits: SkillMarketplaceSecurityAudit[] = Object.entries(
        parsedDetail.securityReports ?? {}
      ).map(([provider, report]) => ({
        provider,
        status:
          report.status === 'benign' || report.status === 'pass'
            ? 'pass'
            : report.status === 'warn' || report.status === 'suspicious'
              ? 'warn'
              : report.status === 'malicious' || report.status === 'fail'
                ? 'fail'
                : 'unknown',
        ...(report.statusText ? { summary: report.statusText } : {}),
        ...(report.reportUrl
          ? { reportUrl: safeHttpsOrFallback(report.reportUrl, source.url) }
          : {})
      }))
      const updatedSummary =
        entry.summary && entry.summary !== entry.id
          ? entry.summary
          : parsedDetail.skill.summary_zh || parsedDetail.skill.summary || entry.summary
      return {
        entry: {
          ...entry,
          displayName: parsedDetail.skill.displayName || entry.displayName,
          summary: updatedSummary,
          version: parsedDetail.latestVersion?.version || entry.version,
          ...(parsedDetail.skill.sourceUrl
            ? {
                source: {
                  ...entry.source,
                  repository: safeHttpsOrFallback(
                    parsedDetail.skill.sourceUrl,
                    entry.source.repository
                  )
                }
              }
            : {})
        },
        licenseEvidence: [],
        ...(parsedDetail.skill.overviewMd ? { readmeMarkdown: parsedDetail.skill.overviewMd } : {}),
        ...(files ? { files } : {}),
        ...(securityAudits.length ? { securityAudits } : {}),
        sourceUrl: entry.homepageUrl ?? source.url,
        sourceTrust: source.trust
      }
    }

    case 'skills-sh': {
      const ctx = context as {
        entry: SkillMarketplaceEntry
        sourceRepo: string
        slug: string
        sourceType: string
      }
      const token = source.authTokenRef
        ? dependencies.decryptToken?.(source.authTokenRef)
        : undefined
      if (token) {
        const headers = { Authorization: `Bearer ${token}` }
        const encodedId = encodePathSegments(entry.id)
        const [detailRes, auditRes] = await Promise.allSettled([
          fetchJsonSafe(dependencies.fetch, `${source.url}/api/v1/skills/${encodedId}`, {
            headers,
            signal
          }),
          fetchJsonSafe(dependencies.fetch, `${source.url}/api/v1/skills/audit/${encodedId}`, {
            headers,
            signal
          })
        ])
        if (detailRes.status === 'rejected') throw detailRes.reason
        const detail = skillsShDetailSchema.parse(detailRes.value.data)
        const skillMdFile = detail.files?.find((f) => f.path.toLowerCase() === 'skill.md')
        const parsedMd = skillMdFile ? parseSkillDocument(skillMdFile.contents) : undefined
        const securityAudits: SkillMarketplaceSecurityAudit[] | undefined =
          auditRes.status === 'fulfilled'
            ? skillsShAuditSchema.safeParse(auditRes.value.data).data?.audits.map((a) => ({
                provider: a.provider,
                status:
                  a.status === 'pass' || a.status === 'warn' || a.status === 'fail'
                    ? a.status
                    : 'unknown',
                ...(a.summary ? { summary: a.summary } : {})
              }))
            : undefined
        return {
          entry: {
            ...entry,
            summary: parsedMd?.description?.trim() || entry.summary,
            version: detail.hash ? detail.hash.slice(0, 12) : entry.version
          },
          licenseEvidence: [],
          ...(parsedMd?.body ? { readmeMarkdown: parsedMd.body } : {}),
          ...(detail.files ? { files: detail.files.map((f) => f.path) } : {}),
          ...(securityAudits?.length ? { securityAudits } : {}),
          sourceUrl: entry.homepageUrl ?? source.url,
          sourceTrust: source.trust
        }
      }

      if (ctx.sourceRepo.includes('/')) {
        const resolved = await resolveSkillsShPublicGitHubFiles(
          ctx.sourceRepo,
          ctx.slug,
          entry.displayName,
          'preview',
          dependencies,
          signal
        )
        const parsedMd = parseSkillDocument(resolved.skillMdText)
        return {
          entry: {
            ...entry,
            summary: parsedMd.description?.trim() || entry.summary,
            source: { ...entry.source, path: resolved.path }
          },
          licenseEvidence: [],
          ...(parsedMd.body ? { readmeMarkdown: parsedMd.body } : {}),
          ...(resolved.previewFiles ? { files: resolved.previewFiles } : {}),
          sourceUrl: entry.homepageUrl ?? source.url,
          sourceTrust: source.trust
        }
      }

      const wellKnown = await resolveSkillsShWellKnownFiles(
        ctx.sourceRepo,
        ctx.slug,
        dependencies.fetch,
        signal
      )
      const parsedMd = parseSkillDocument(wellKnown.skillMdText)
      return {
        entry: {
          ...entry,
          summary: parsedMd.description?.trim() || entry.summary
        },
        licenseEvidence: [],
        ...(parsedMd.body ? { readmeMarkdown: parsedMd.body } : {}),
        files: wellKnown.files.map((f) => f.relativePath),
        sourceUrl: entry.homepageUrl ?? source.url,
        sourceTrust: source.trust
      }
    }
  }
}

export async function downloadSubscribedSourcePackage(
  source: StoredSkillMarketplaceSource,
  entry: SkillMarketplaceEntry,
  context: unknown,
  dependencies: GitHubAdapterDependencies,
  cancellation?: AbortSignal
): Promise<DownloadedSourcePackage> {
  const deadline = AbortSignal.timeout(60_000)
  const signal = cancellation ? AbortSignal.any([deadline, cancellation]) : deadline
  signal.throwIfAborted()

  switch (source.kind) {
    case 'github': {
      const ctx = context as { owner: string; repo: string; commitSha: string; path: string }
      const token = source.authTokenRef
        ? dependencies.decryptToken?.(source.authTokenRef)
        : undefined
      const githubFetch = await resolveGitHubFetch(dependencies, token)
      let files: FetchedSkillFile[]
      try {
        files = await fetchSkillFiles(
          { owner: ctx.owner, repo: ctx.repo, ref: ctx.commitSha, path: ctx.path },
          githubFetch,
          { signal }
        )
      } catch (fetchError) {
        if (signal.aborted) throw fetchError
        try {
          files = await extractSkillFilesFromGitHubArchive(
            ctx.owner,
            ctx.repo,
            ctx.commitSha,
            ctx.path,
            dependencies.fetch,
            signal,
            token
          )
        } catch (zipError) {
          if (isRateLimitErrorMessage(fetchError)) {
            throw new AdapterNetworkError(
              'GitHub API rate limit exceeded. Configure a GitHub token or try again later.'
            )
          }
          throw zipError instanceof AdapterIntegrityError || zipError instanceof AdapterNetworkError
            ? zipError
            : fetchError
        }
      }
      return buildSubscribedPackage(source, entry, files, {
        kind: 'github',
        commitSha: ctx.commitSha,
        path: ctx.path
      })
    }

    case 'openscience-skill-json': {
      const ctx = context as {
        listing: z.infer<typeof openScienceSkillJsonListingSchema>
        baseUrl: string
      }
      const artifactUrl = new URL(ctx.listing.artifact.path, ctx.baseUrl).href
      const { bytes } = await safeMarketplaceFetch(dependencies.fetch, artifactUrl, {
        maxBytes: limits.maxBundleBytes,
        signal,
        headers: { Accept: 'application/octet-stream' }
      })
      if (
        ctx.listing.artifact.sha256 &&
        sha256(bytes) !== ctx.listing.artifact.sha256.toLowerCase()
      ) {
        throw new AdapterIntegrityError('Skill artifact SHA-256 mismatch.')
      }
      const files = extractSkillFilesFromZip(Buffer.from(bytes), {
        prefix: ctx.listing.artifact.skill_path
      })
      if (
        ctx.listing.content_sha256 &&
        marketplaceContentDigest(files) !== ctx.listing.content_sha256.toLowerCase()
      ) {
        throw new AdapterIntegrityError('Skill package content digest mismatch.')
      }
      return buildSubscribedPackage(source, entry, files, ctx.listing)
    }

    case 'openscience-specialist-json': {
      const ctx = context as {
        specialist: z.infer<typeof specialistJsonRootSchema>['specialists'][number]
        release: z.infer<typeof specialistReleaseSchema>
        skill: z.infer<typeof specialistReleaseSchema>['skills'][number]
        baseUrl: string
      }
      const primaryUrl = new URL(ctx.release.artifact.path, ctx.baseUrl).href
      const urls = [primaryUrl]
      const rawPrefix = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\//.exec(
        ctx.baseUrl
      )
      if (rawPrefix && ctx.release.artifact.github_release) {
        urls.push(
          `https://github.com/${rawPrefix[1]}/${rawPrefix[2]}/releases/download/${encodeURIComponent(ctx.release.artifact.github_release.tag)}/${encodeURIComponent(ctx.release.artifact.github_release.asset_name)}`
        )
      }
      let zipBytes: Uint8Array | undefined
      let lastError: unknown
      for (const candidateUrl of urls) {
        try {
          const downloaded = await safeMarketplaceFetch(dependencies.fetch, candidateUrl, {
            maxBytes: limits.maxBundleBytes,
            signal,
            headers: { Accept: 'application/octet-stream' }
          })
          zipBytes = downloaded.bytes
          break
        } catch (error) {
          lastError = error
        }
      }
      if (!zipBytes) throw lastError ?? new AdapterNetworkError('Specialist archive unavailable.')
      if (sha256(zipBytes) !== ctx.release.artifact.sha256.toLowerCase()) {
        throw new AdapterIntegrityError('Specialist archive SHA-256 mismatch.')
      }
      const files = extractSkillFilesFromZip(Buffer.from(zipBytes), { prefix: ctx.skill.path })
      return buildSubscribedPackage(source, entry, files, {
        specialistId: ctx.specialist.id,
        version: ctx.release.version,
        skillId: ctx.skill.id
      })
    }

    case 'skillhub': {
      const token = source.authTokenRef
        ? dependencies.decryptToken?.(source.authTokenRef)
        : undefined
      const headers: Record<string, string> = {
        Accept: 'application/octet-stream',
        ...(token ? { 'X-API-Key': token } : {})
      }
      const slug = entry.remoteId ?? entry.id
      const query = new URLSearchParams({ slug })
      if (entry.version) query.set('version', entry.version)
      const { bytes } = await safeMarketplaceFetch(
        dependencies.fetch,
        `${source.url}/api/v1/download?${query.toString()}`,
        { headers, maxBytes: limits.maxSkillArchiveBytes, signal }
      )
      const files = extractSkillFilesFromZip(Buffer.from(bytes))
      return buildSubscribedPackage(source, entry, files, { slug, version: entry.version })
    }

    case 'skills-sh': {
      const ctx = context as {
        entry: SkillMarketplaceEntry
        sourceRepo: string
        slug: string
        sourceType: string
      }
      const token = source.authTokenRef
        ? dependencies.decryptToken?.(source.authTokenRef)
        : undefined
      if (token) {
        const { data } = await fetchJsonSafe(
          dependencies.fetch,
          `${source.url}/api/v1/skills/${encodePathSegments(entry.id)}`,
          { headers: { Authorization: `Bearer ${token}` }, signal }
        )
        const detail = skillsShDetailSchema.parse(data)
        if (!detail.files || detail.files.length === 0) {
          throw new AdapterIntegrityError('Skill snapshot files are unavailable.')
        }
        const files: FetchedSkillFile[] = []
        let totalBytes = 0
        for (const item of detail.files.slice(0, limits.maxFiles)) {
          const path = item.path.replace(/^\/+/, '')
          if (
            !path ||
            path.includes('..') ||
            path.includes('\\') ||
            isAppOwnedSkillRootFile(path) ||
            isSkillPackageIgnoredPath(path)
          ) {
            continue
          }
          const content = Buffer.from(item.contents, 'utf8')
          totalBytes += content.length
          if (content.length > limits.maxFileBytes || totalBytes > limits.maxTotalBytes) {
            throw new AdapterIntegrityError('Skill exceeds maximum package size.')
          }
          files.push({ relativePath: path, content })
        }
        const normalized = normalizeSkillMarkdownFile(files)
        if (!normalized.some((f) => f.relativePath === 'SKILL.md')) {
          throw new AdapterIntegrityError('Skill snapshot does not include SKILL.md.')
        }
        const version = detail.hash ? detail.hash.slice(0, 12) : entry.version
        return buildSubscribedPackage(source, { ...entry, version }, normalized, {
          id: entry.id,
          hash: detail.hash ?? null
        })
      }

      if (ctx.sourceRepo.includes('/')) {
        const resolved = await resolveSkillsShPublicGitHubFiles(
          ctx.sourceRepo,
          ctx.slug,
          entry.displayName,
          'files',
          dependencies,
          signal
        )
        return buildSubscribedPackage(source, entry, resolved.files!, {
          id: entry.id,
          path: resolved.path
        })
      }

      const wellKnown = await resolveSkillsShWellKnownFiles(
        ctx.sourceRepo,
        ctx.slug,
        dependencies.fetch,
        signal
      )
      return buildSubscribedPackage(source, entry, wellKnown.files, {
        id: entry.id,
        source: ctx.sourceRepo
      })
    }
  }
}
