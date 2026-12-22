import { createPublicKey, verify } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import ipaddr from 'ipaddr.js'
import { Agent, buildConnector, fetch as pinnedFetch } from 'undici'
import { tunnelThroughProxy } from '@aipoch/notebook-network-sandbox'
import { runtimeNetwork } from '../runtime-network'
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
import {
  subscribedSourceReleasePolicy,
  sha256,
  marketplaceContentDigest,
  normalizeMarketplaceSkillName,
  type SubscribedMarketplacePackage
} from './source-package'
import { isDisallowedIpAddress, parseSafeExternalHttpsUrl } from './source-url'
import {
  buildSkillMarketplaceSourceId,
  type StoredSkillMarketplaceSource
} from './source-repository'
import {
  extractSkillFilesFromZip,
  isSafeSkillRelativePath,
  listZipEntryPaths
} from './zip-extract-safe'

const MAX_JSON_BYTES = 16 * 1024 * 1024
const MAX_REDIRECTS = 3
const SKILLHUB_CATEGORIES_TTL_MS = 30 * 60 * 1000
const MAX_SKILLHUB_CATEGORY_CACHE = 32
const MAX_CACHED_GITHUB_ZIPS = 2
const MAX_CACHED_GITHUB_ZIP_BYTES = 64 * 1024 * 1024
const GITHUB_ZIP_CACHE_TTL_MS = 5 * 60 * 1000

export class AdapterNetworkError extends Error {
  constructor(
    message: string,
    public readonly status?: number
  ) {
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

export class SourceCredentialUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SourceCredentialUnavailableError'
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
const lossyTextDecoder = new TextDecoder('utf-8', { fatal: false })

function decodeUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes)
}

function decodeUtf8Lossy(bytes: Uint8Array): string {
  return lossyTextDecoder.decode(bytes)
}

class AdapterMalformedJsonError extends AdapterIntegrityError {}

function parseJsonBytes(bytes: Uint8Array): unknown {
  return JSON.parse(decodeUtf8(bytes))
}

function isSafeExternalHttpsUrl(input: string): URL {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new AdapterValidationError('Enter a valid HTTPS URL.')
  }
  const safe = parseSafeExternalHttpsUrl(url.href)
  if (!safe) {
    throw new AdapterValidationError('Only public HTTPS URLs are supported.')
  }
  return safe
}

export function assertSafeExternalHttpsUrl(input: string): URL {
  return isSafeExternalHttpsUrl(input)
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

export async function defaultResolveHostAddresses(hostname: string): Promise<readonly string[]> {
  try {
    const records = await dnsLookup(hostname, { all: true })
    return records.map((record) => record.address)
  } catch {
    return []
  }
}

export function marketplaceProxyRoute(directive: string): URL | undefined {
  // Use the host's preferred route. Never fall back to DIRECT after a proxy error.
  const first = directive.split(';')[0].trim()
  if (first.toUpperCase() === 'DIRECT') return
  const route =
    /^(PROXY|HTTP|HTTPS|SOCKS|SOCKS4|SOCKS5)\s+((?:\[[a-f\d:]+\]|[a-z\d._-]+)(?::[1-9]\d{0,4})?)$/i.exec(
      first
    )
  if (!route) throw new AdapterNetworkError('Unsupported Marketplace proxy route.')
  const kind = route[1].toLowerCase()
  return new URL(`${kind === 'proxy' ? 'http' : kind}://${route[2]}`)
}

async function publicAddressAgent(
  fetchImpl: typeof globalThis.fetch,
  url: URL,
  signal: AbortSignal,
  resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>
): Promise<Agent | undefined> {
  const resolver =
    resolveHostAddresses ??
    (fetchImpl === globalThis.fetch ? defaultResolveHostAddresses : undefined)
  if (!resolver) return
  const host = url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
  if (ipaddr.isValid(host)) return
  const addresses = await resolver(host)
  if (!addresses.length) {
    throw new AdapterNetworkError('Marketplace hostname could not be resolved.')
  }
  if (addresses.some((address) => isDisallowedIpAddress(address))) {
    throw new AdapterValidationError('Only public HTTPS URLs are supported.')
  }
  // Keep the URL hostname for Host and TLS, but never resolve it again at connection time.
  const address = addresses[0]
  if (resolveHostAddresses === defaultResolveHostAddresses) {
    const directive = await raceWithAbort(runtimeNetwork().resolveProxy(url.href), signal)
    const proxy = marketplaceProxyRoute(directive)
    if (proxy) {
      const tls = buildConnector({ timeout: 15_000 })
      return new Agent({
        connect(options, callback) {
          void tunnelThroughProxy(proxy, address, 443, undefined, signal).then(
            (socket) => {
              if (signal.aborted) {
                socket.destroy()
                callback(new Error('Marketplace request aborted.'), null)
                return
              }
              tls({ ...options, servername: host, httpSocket: socket }, callback)
            },
            () => callback(new Error('Marketplace proxy tunnel failed.'), null)
          )
        }
      })
    }
  }
  const family = ipaddr.parse(address).kind() === 'ipv4' ? 4 : 6
  return new Agent({
    connect: {
      family,
      lookup: (_name, _options, callback) => callback(null, address, family)
    }
  })
}

export async function safeMarketplaceFetch(
  fetchImpl: typeof globalThis.fetch,
  urlInput: string,
  options: {
    credentialOrigin?: string
    headers?: Record<string, string>
    maxBytes?: number
    signal?: AbortSignal
    resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>
  } = {}
): Promise<{ bytes: Uint8Array; finalUrl: string; status: number }> {
  const signal = options.signal ?? AbortSignal.timeout(20_000)
  const initialUrl = assertSafeExternalHttpsUrl(urlInput)
  let currentUrl = initialUrl
  let currentHeaders: Record<string, string> = { ...(options.headers ?? {}) }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const agent = await publicAddressAgent(
      fetchImpl,
      currentUrl,
      signal,
      options.resolveHostAddresses
    )
    let response: Response
    try {
      signal.throwIfAborted()
      const request = agent ? (pinnedFetch as unknown as typeof globalThis.fetch) : fetchImpl
      response = await request(currentUrl.href, {
        ...(agent ? { dispatcher: agent } : {}),
        method: 'GET',
        headers: currentHeaders,
        credentials: 'omit',
        redirect: 'manual',
        signal
      })

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers?.get('location')
        await response.body?.cancel().catch(() => undefined)
        if (!location || hop === MAX_REDIRECTS) {
          throw new AdapterNetworkError(
            'Too many redirects from Marketplace source.',
            response.status
          )
        }
        let resolvedLocation: string
        try {
          resolvedLocation = new URL(location, currentUrl).href
        } catch {
          throw new AdapterValidationError('Invalid redirect URL from Marketplace source.')
        }
        const nextUrl = assertSafeExternalHttpsUrl(resolvedLocation)
        // A manifest becomes the base URL for signature, descriptor and package requests.
        // A redirect must not transfer the source's credential scope to a new origin.
        if (options.credentialOrigin && nextUrl.origin !== options.credentialOrigin) {
          throw new AdapterIntegrityError(
            'Authenticated Marketplace JSON redirected to a different origin.'
          )
        }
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
        throw new AdapterNetworkError(`Request failed (${response.status}).`, response.status)
      }

      const bytes = await readBoundedResponseBytes(
        response,
        options.maxBytes ?? MAX_JSON_BYTES,
        signal
      )
      return { bytes, finalUrl: currentUrl.href, status: response.status }
    } catch (error) {
      if (
        error instanceof AdapterValidationError ||
        error instanceof AdapterIntegrityError ||
        error instanceof AdapterNetworkError
      ) {
        throw error
      }
      throw new AdapterNetworkError(
        error instanceof Error ? error.message : 'Marketplace network request failed.'
      )
    } finally {
      if (agent) await agent.destroy()
    }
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
    resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>
  } = {}
): Promise<{ data: unknown; bytes: Uint8Array; finalUrl: string }> {
  const authenticated = Object.keys(options.headers ?? {}).some((name) =>
    /^(authorization|x-api-key)$/i.test(name)
  )
  const { bytes, finalUrl } = await safeMarketplaceFetch(fetchImpl, url, {
    ...options,
    ...(authenticated ? { credentialOrigin: new URL(url).origin } : {}),
    headers: { Accept: 'application/json', ...(options.headers ?? {}) }
  })
  try {
    return { data: parseJsonBytes(bytes), bytes, finalUrl }
  } catch {
    throw new AdapterMalformedJsonError('Marketplace returned invalid JSON.')
  }
}

const signatureEnvelopeSchema = z.strictObject({
  schema_version: z.literal(1),
  algorithm: z.literal('ed25519'),
  key_id: z.string().min(1).max(128),
  public_key: z.string().min(1).max(1024),
  signature: z.string().min(1).max(1024)
})

function decodeStrictBase64(value: string): Buffer {
  const cleaned = value.trim()
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new AdapterIntegrityError('Marketplace signature contains invalid base64 encoding.')
  }
  return Buffer.from(cleaned, 'base64')
}

function verifyEd25519Envelope(
  rootBytes: Uint8Array,
  signatureBytes: Uint8Array,
  pinned?: { keyId: string; publicKey: string; keyFingerprint: string }
): { keyId: string; publicKey: string; keyFingerprint: string } {
  let envelope: z.infer<typeof signatureEnvelopeSchema>
  try {
    envelope = signatureEnvelopeSchema.parse(parseJsonBytes(signatureBytes))
  } catch {
    throw new AdapterIntegrityError('Marketplace signature envelope is malformed.')
  }
  const publicKeyDer = decodeStrictBase64(envelope.public_key)
  const signatureRaw = decodeStrictBase64(envelope.signature)
  const keyFingerprint = sha256(publicKeyDer)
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
      key: publicKeyDer,
      format: 'der',
      type: 'spki'
    })
    if (publicKey.asymmetricKeyType !== 'ed25519') {
      throw new AdapterIntegrityError('Unsupported Marketplace signing key algorithm.')
    }
    valid = verify(null, rootBytes, publicKey, signatureRaw)
  } catch (error) {
    if (error instanceof AdapterIntegrityError) throw error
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
  pinned?: { keyId: string; publicKey: string; keyFingerprint: string },
  headers?: Record<string, string>,
  resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>
): Promise<
  | { trust: 'verified'; keyId: string; publicKey: string; keyFingerprint: string }
  | { trust: 'user-approved' }
> {
  const sigUrlObj = new URL(manifestUrl)
  sigUrlObj.pathname = `${sigUrlObj.pathname}.sig`
  const sigUrl = sigUrlObj.href
  const manifestOrigin = sigUrlObj.origin
  try {
    const sigResponse = await safeMarketplaceFetch(fetchImpl, sigUrl, {
      maxBytes: 16 * 1024,
      signal,
      headers: { Accept: 'application/json', ...(headers ?? {}) },
      credentialOrigin: manifestOrigin,
      resolveHostAddresses
    })
    if (new URL(sigResponse.finalUrl).origin !== manifestOrigin) {
      throw new AdapterIntegrityError('Marketplace signature redirected to a different origin.')
    }
    const verified = verifyEd25519Envelope(manifestBytes, sigResponse.bytes, pinned)
    return { trust: 'verified', ...verified }
  } catch (error) {
    if (error instanceof AdapterIntegrityError || error instanceof AdapterValidationError) {
      throw error
    }
    if (pinned) {
      throw new AdapterIntegrityError('Pinned Marketplace signature file is unavailable.')
    }
    if (error instanceof AdapterNetworkError && error.status === 404) {
      return { trust: 'user-approved' }
    }
    throw error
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
      !value.includes('%') &&
      !value.includes('?') &&
      !value.includes('#') &&
      value.split('/').every((segment) => Boolean(segment) && segment !== '.' && segment !== '..')
  )

function resolveSafeManifestUrl(relPath: string, baseUrl: string): string {
  const validated = safeRelPath.parse(relPath)
  const base = new URL(baseUrl)
  const resolved = new URL(validated, base)
  assertSafeExternalHttpsUrl(resolved.href)
  if (resolved.origin !== base.origin || !resolved.pathname.startsWith(base.pathname)) {
    throw new AdapterIntegrityError('Marketplace manifest relative path escapes base URL.')
  }
  return resolved.href
}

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

function requireSignedListingDigests(
  listing: z.infer<typeof openScienceSkillJsonListingSchema>
): void {
  if (
    !listing.artifact.sha256 ||
    !listing.content_sha256 ||
    (listing.release && !listing.release.sha256)
  ) {
    throw new AdapterIntegrityError(
      'Signed Marketplace listing is missing required SHA-256 digests.'
    )
  }
}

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

function encodePathSegments(value: string): string {
  return value
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

function isValidGitHubOwner(owner: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner)
}

function isValidGitHubRepo(repo: string): boolean {
  return (
    repo !== '.' && repo !== '..' && !repo.includes('..') && /^[A-Za-z0-9_.-]{1,100}$/.test(repo)
  )
}

function isValidGitRef(ref: string): boolean {
  if (!ref || ref.length > 255) return false
  if (
    ref.startsWith('/') ||
    ref.endsWith('/') ||
    ref.startsWith('-') ||
    ref.endsWith('.lock') ||
    ref.includes('..') ||
    ref.includes('//') ||
    ref.includes('@{') ||
    /[\s\0\\?%#]/.test(ref)
  ) {
    return false
  }
  return ref.split('/').every((segment) => Boolean(segment) && segment !== '.' && segment !== '..')
}

function isValidWellKnownDomain(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed || /[/\\?#\s:@\0]/.test(trimmed)) return false
  try {
    const parsed = assertSafeExternalHttpsUrl(`https://${trimmed}`)
    return parsed.hostname.toLowerCase() === trimmed.toLowerCase().replace(/\.+$/, '')
  } catch {
    return false
  }
}

function matchesHostDomain(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`)
}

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
        source: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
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

export async function mapWithConcurrency<T, R>(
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
type GitHubZipDownload = {
  controller: AbortController
  promise: Promise<CachedGitHubZip>
  consumers: number
}
const inFlightGitHubZips = new Map<string, GitHubZipDownload>()

const skillHubCategoryCache = new Map<
  string,
  { checkedAt: number; categories: { id: string; label: string; labelZh?: string }[] }
>()

export function clearGitHubArchiveCacheForTest(): void {
  githubZipCache.clear()
  for (const download of inFlightGitHubZips.values()) download.controller.abort()
  inFlightGitHubZips.clear()
}

export function clearSkillHubCategoryCacheForTest(): void {
  skillHubCategoryCache.clear()
}

export function evictSourceAdapterCaches(sourceId?: string): void {
  for (const [key, download] of inFlightGitHubZips) {
    if (!sourceId || key.startsWith(`${sourceId}::`)) {
      inFlightGitHubZips.delete(key)
      download.controller.abort()
    }
  }
  if (!sourceId) {
    githubZipCache.clear()
    skillHubCategoryCache.clear()
    return
  }
  const prefix = `${sourceId}::`
  for (const key of githubZipCache.keys()) {
    if (key.startsWith(prefix)) githubZipCache.delete(key)
  }
  for (const key of skillHubCategoryCache.keys()) {
    if (key.startsWith(prefix)) skillHubCategoryCache.delete(key)
  }
}

type GitHubAdapterDependencies = {
  sourceSignal?: AbortSignal
  fetch: typeof globalThis.fetch
  getGitHubFetch: (tokenOverride?: string) => Promise<FetchLike>
  decryptToken?: (encrypted: string) => string | undefined
  resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>
}

function requireSourceToken(
  source: StoredSkillMarketplaceSource,
  dependencies: Pick<GitHubAdapterDependencies, 'decryptToken'>
): string | undefined {
  if (!source.authTokenRef) return undefined
  const token = dependencies.decryptToken?.(source.authTokenRef)?.trim()
  if (!token) {
    throw new SourceCredentialUnavailableError(
      'Stored credentials for this Marketplace source are unavailable.'
    )
  }
  return token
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
    const repo = short[2].replace(/\.git$/i, '')
    const ref = short[3] || undefined
    if (isValidGitHubOwner(owner) && isValidGitHubRepo(repo) && (!ref || isValidGitRef(ref))) {
      return { owner, repo, ref }
    }
  }
  const normalizedUrl = /^(?:www\.)?github\.com\//i.test(trimmed) ? `https://${trimmed}` : trimmed
  try {
    const url = new URL(normalizedUrl)
    const hostname = url.hostname.toLowerCase().replace(/\.+$/, '')
    if (
      url.protocol !== 'https:' ||
      (hostname !== 'github.com' && hostname !== 'www.github.com') ||
      url.port ||
      url.username ||
      url.password
    ) {
      return null
    }
    const rawSegments = url.pathname.split('/').filter(Boolean)
    if (rawSegments.length < 2) return null
    const segments = rawSegments.map((segment) => decodeURIComponent(segment))
    const owner = segments[0]
    const repo = segments[1].replace(/\.git$/i, '')
    if (!isValidGitHubOwner(owner) || !isValidGitHubRepo(repo)) {
      return null
    }
    if (segments.length === 2) return { owner, repo }
    const [kind, ref, ...rest] = segments.slice(2)
    if (!ref || !isValidGitRef(ref)) return null
    const restJoined = rest.join('/')
    if (rest.length > 0 && !isSafeSkillRelativePath(restJoined)) return null
    if (kind === 'tree') {
      return { owner, repo, ref, ...(rest.length ? { subpath: restJoined } : {}) }
    }
    if (kind === 'blob' && rest.length) {
      return { owner, repo, ref, blobPath: restJoined }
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
    const rawLine = decodeUtf8Lossy(lineBytes).replace(/\r?\n$/, '')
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
  authToken?: string,
  resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>
): Promise<{ ref: string; commitSha: string }> {
  const url = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git/info/refs?service=git-upload-pack`
  const basicAuth = authToken
    ? Buffer.from(`x-access-token:${authToken}`, 'utf8').toString('base64')
    : undefined
  const { bytes } = await safeMarketplaceFetch(fetchImpl, url, {
    maxBytes: 2 * 1024 * 1024,
    headers: {
      'User-Agent': 'git/2.40.0',
      Accept: 'application/x-git-upload-pack-advertisement',
      ...(basicAuth ? { Authorization: `Basic ${basicAuth}` } : {})
    },
    signal,
    resolveHostAddresses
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
      throw new AdapterNetworkError(
        `GitHub API rate limit exceeded (${response.status}).`,
        response.status
      )
    }
    throw new AdapterNetworkError(`GitHub request failed (${response.status}).`, response.status)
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
    throw new AdapterNetworkError(
      `Failed to resolve GitHub ref (${response.status}).`,
      response.status
    )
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
  authToken?: string,
  resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>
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
        authToken,
        resolveHostAddresses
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
  const trimmedSkill = rawSkill.trim()
  const trimmedBase = rawBase?.trim()
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(trimmedSkill) ||
    (trimmedBase && /^[a-z][a-z0-9+.-]*:/i.test(trimmedBase))
  ) {
    return null
  }
  const base = (trimmedBase ?? '.')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+|\/+$/g, '')
  const cleanBase = base === '.' ? '' : base
  if (cleanBase && !isSafeSkillRelativePath(cleanBase)) return null

  let cleanSkill = trimmedSkill
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+|\/+$/g, '')
  if (!cleanSkill || /^[?#%]/.test(cleanSkill)) return null
  if (/^SKILL\.md$/i.test(cleanSkill)) {
    cleanSkill = '.'
  } else if (/\/SKILL\.md$/i.test(cleanSkill)) {
    cleanSkill = cleanSkill.replace(/\/SKILL\.md$/i, '') || '.'
  }
  if (cleanSkill === '.') {
    return cleanBase || null
  }
  if (!isSafeSkillRelativePath(cleanSkill)) return null
  const combined =
    cleanBase && cleanSkill !== cleanBase && !cleanSkill.startsWith(`${cleanBase}/`)
      ? `${cleanBase}/${cleanSkill}`
      : cleanSkill
  return isSafeSkillRelativePath(combined) ? combined : null
}

function extractClaudePluginSkills(
  manifest: z.infer<typeof claudePluginMarketplaceSchema>,
  subpath?: string
): Array<{ path: string; name: string; category: string }> {
  const seen = new Set<string>()
  const normalizedSubpath = subpath?.replace(/^\/+|\/+$/g, '')
  const skills: Array<{ path: string; name: string; category: string }> = []
  for (const plugin of manifest.plugins) {
    if (plugin.source !== undefined && typeof plugin.source !== 'string') continue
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
  authToken?: string,
  resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>
): Promise<
  | {
      manifest: z.infer<typeof claudePluginMarketplaceSchema>
      skills: Array<{ path: string; name: string; category: string }>
    }
  | undefined
> {
  const url = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodePathSegments(refOrSha)}/.claude-plugin/marketplace.json`
  try {
    const { data } = await fetchJsonSafe(fetchImpl, url, {
      maxBytes: 4 * 1024 * 1024,
      headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      resolveHostAddresses
    })
    const parsed = claudePluginMarketplaceSchema.safeParse(data)
    if (!parsed.success) return undefined
    const skills = extractClaudePluginSkills(parsed.data)
    if (skills.length === 0) return undefined
    return { manifest: parsed.data, skills }
  } catch (error) {
    if (signal.aborted) throw error
    return undefined
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

function pruneAndInsertGitHubZipCache(key: string, cached: CachedGitHubZip): void {
  const now = Date.now()
  let totalBytes = 0
  for (const [entryKey, entryVal] of githubZipCache) {
    if (now - entryVal.fetchedAt >= GITHUB_ZIP_CACHE_TTL_MS) {
      githubZipCache.delete(entryKey)
    } else {
      totalBytes += entryVal.bytes.byteLength
    }
  }
  if (cached.bytes.byteLength > MAX_CACHED_GITHUB_ZIP_BYTES) return
  while (
    githubZipCache.size >= MAX_CACHED_GITHUB_ZIPS ||
    (githubZipCache.size > 0 && totalBytes + cached.bytes.byteLength > MAX_CACHED_GITHUB_ZIP_BYTES)
  ) {
    const oldestKey = githubZipCache.keys().next().value
    if (!oldestKey) break
    const oldestVal = githubZipCache.get(oldestKey)
    githubZipCache.delete(oldestKey)
    totalBytes -= oldestVal?.bytes.byteLength ?? 0
  }
  githubZipCache.set(key, cached)
}

async function downloadGitHubRepoArchive(
  owner: string,
  repo: string,
  commitSha: string,
  fetchImpl: typeof globalThis.fetch,
  signal: AbortSignal,
  authToken?: string,
  sourceId?: string,
  resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>
): Promise<CachedGitHubZip> {
  signal.throwIfAborted()
  const authDigest = authToken ? sha256(Buffer.from(authToken)).slice(0, 12) : 'anon'
  const key = `${sourceId ?? '_inspect'}::${owner.toLowerCase()}/${repo.toLowerCase()}@${commitSha.toLowerCase()}#${authDigest}`
  const existing = githubZipCache.get(key)
  if (existing && Date.now() - existing.fetchedAt < GITHUB_ZIP_CACHE_TTL_MS) {
    githubZipCache.delete(key)
    githubZipCache.set(key, existing)
    return existing
  }
  if (existing) githubZipCache.delete(key)

  let pending = inFlightGitHubZips.get(key)
  if (!pending) {
    const controller = new AbortController()
    const downloadSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])
    const promise = (async (): Promise<CachedGitHubZip> => {
      const zipUrl = `https://codeload.github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/zip/${encodePathSegments(commitSha)}`
      const { bytes } = await safeMarketplaceFetch(fetchImpl, zipUrl, {
        maxBytes: limits.maxBundleBytes,
        headers: {
          Accept: 'application/zip, application/octet-stream',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {})
        },
        signal: downloadSignal,
        resolveHostAddresses
      })
      downloadSignal.throwIfAborted()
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
      pruneAndInsertGitHubZipCache(key, cached)
      return cached
    })()

    pending = { controller, promise, consumers: 0 }
    inFlightGitHubZips.set(key, pending)
  }

  // A ZIP can serve several simultaneous skill downloads. Stop it only when the
  // last caller leaves, or immediately when the source is evicted.
  const download = pending
  download.consumers++
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    if (--download.consumers === 0 && inFlightGitHubZips.get(key) === download) {
      inFlightGitHubZips.delete(key)
      if (signal.aborted) download.controller.abort()
    }
  }
  signal.addEventListener('abort', release, { once: true })
  try {
    return await raceWithAbort(download.promise, signal)
  } finally {
    signal.removeEventListener('abort', release)
    release()
  }
}

async function scanGitHubRepoViaZip(
  owner: string,
  repo: string,
  commitSha: string,
  fetchImpl: typeof globalThis.fetch,
  signal: AbortSignal,
  authToken?: string,
  sourceId?: string,
  resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>
): Promise<ScannedSkill[]> {
  const archive = await downloadGitHubRepoArchive(
    owner,
    repo,
    commitSha,
    fetchImpl,
    signal,
    authToken,
    sourceId,
    resolveHostAddresses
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
  authToken?: string,
  sourceId?: string,
  resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>
): Promise<FetchedSkillFile[]> {
  const archive = await downloadGitHubRepoArchive(
    owner,
    repo,
    commitSha,
    fetchImpl,
    signal,
    authToken,
    sourceId,
    resolveHostAddresses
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
  const legacyName = entry.skillName ?? normalizeMarketplaceSkillName(entry.id, entry.id)
  const localName = entry.installationKey ?? legacyName
  const policy = subscribedSourceReleasePolicy(source.id, entry.remoteId ?? entry.id, source.name)
  const contentSha256 = marketplaceContentDigest(files)
  const descriptorSha256 = sha256(Buffer.from(JSON.stringify(descriptorSeed)))
  return {
    files,
    receipt: {
      sourceId: source.id,
      remoteId: entry.remoteId ?? entry.id,
      id: localName,
      ...(localName !== legacyName ? { legacyId: legacyName } : {}),
      version:
        (source.kind === 'skills-sh' || source.kind === 'skillhub') &&
        (entry.version === 'latest' || /^sha256-[a-f0-9]{64}$/.test(entry.version))
          ? `sha256-${contentSha256}`
          : entry.version,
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
  signal: AbortSignal,
  headers?: Record<string, string>,
  resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>
): Promise<
  Array<{
    specialist: z.infer<typeof specialistJsonRootSchema>['specialists'][number]
    release: z.infer<typeof specialistReleaseSchema>
  }>
> {
  const baseUrl = new URL('./', rootUrl).href
  const settled = await mapWithConcurrency(root.specialists, 6, async (specialist) => {
    try {
      const releaseUrl = resolveSafeManifestUrl(specialist.latest.release.path, baseUrl)
      const { bytes } = await safeMarketplaceFetch(fetchImpl, releaseUrl, {
        maxBytes: 8 * 1024 * 1024,
        signal,
        headers: { Accept: 'application/json', ...(headers ?? {}) },
        resolveHostAddresses
      })
      if (sha256(bytes) !== specialist.latest.release.sha256.toLowerCase()) {
        throw new AdapterIntegrityError(`Specialist release digest mismatch for ${specialist.id}.`)
      }
      const release = specialistReleaseSchema.parse(parseJsonBytes(bytes))
      if (
        release.specialist_id !== specialist.id ||
        release.version !== specialist.latest.version
      ) {
        throw new AdapterIntegrityError(
          `Specialist release metadata mismatch for ${specialist.id}.`
        )
      }
      return { ok: true as const, value: { specialist, release } }
    } catch (error) {
      return { ok: false as const, error }
    }
  })

  const integrityFailure = settled.find(
    (item): item is { ok: false; error: AdapterIntegrityError } =>
      !item.ok && item.error instanceof AdapterIntegrityError
  )
  if (integrityFailure) {
    throw integrityFailure.error
  }

  const loaded = settled
    .filter(
      (
        item
      ): item is {
        ok: true
        value: {
          specialist: z.infer<typeof specialistJsonRootSchema>['specialists'][number]
          release: z.infer<typeof specialistReleaseSchema>
        }
      } => item.ok
    )
    .map((item) => item.value)

  if (root.specialists.length > 0 && loaded.length === 0) {
    const firstFailure = settled.find((item): item is { ok: false; error: unknown } => !item.ok)
    throw firstFailure?.error ?? new AdapterNetworkError('Failed to load specialist releases.')
  }
  // A skill may be shared by multiple specialists. Keep each release intact and
  // let the catalog projection emit one installable entry for the first reference.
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
  const seenSkillIds = new Set<string>()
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
    let emitted = 0
    for (const skill of release.skills) {
      const skillName = normalizeMarketplaceSkillName(skill.name || skill.id, skill.id)
      if (seenSkillIds.has(skill.id) || seenSkillNames.has(skillName)) continue
      seenSkillIds.add(skill.id)
      seenSkillNames.add(skillName)
      emitted += 1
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
    if (emitted > 0) {
      categoriesSet.add(specialist.display_name)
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

function countUniqueSpecialistSkills(
  releases: Awaited<ReturnType<typeof loadSpecialistReleases>>
): number {
  const seenSkillNames = new Set<string>()
  for (const { release } of releases) {
    for (const skill of release.skills) {
      seenSkillNames.add(normalizeMarketplaceSkillName(skill.name || skill.id, skill.id))
    }
  }
  return seenSkillNames.size
}

function assertPersistableSourceUrl(url: URL): void {
  if (url.search || url.hash) {
    throw new AdapterValidationError('Marketplace source URLs cannot contain a query or fragment.')
  }
}

export async function inspectExternalSkillSource(
  request: InspectSkillMarketplaceSourceRequest,
  dependencies: GitHubAdapterDependencies & {
    encryptToken?: (plaintext: string) => string
  }
): Promise<InspectedExternalSourceResult> {
  const signal = AbortSignal.timeout(25_000)
  const resolveHostAddresses = dependencies.resolveHostAddresses
  const rawInput = request.url?.trim() ?? ''
  if (!rawInput) throw new AdapterValidationError('Enter a Marketplace URL or GitHub repository.')
  const authToken = request.authToken?.trim() || undefined
  if (authToken && !dependencies.encryptToken) {
    throw new AdapterValidationError('Secure token storage is unavailable on this device.')
  }
  const authTokenRef = authToken ? dependencies.encryptToken!(authToken) : undefined
  const bearerHeaders = authToken ? { Authorization: `Bearer ${authToken}` } : undefined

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
    const blobSkillSubpath =
      github.blobPath && !blobLower?.endsWith('.json')
        ? (() => {
            if (!blobLower || !blobLower.endsWith('skill.md')) {
              throw new AdapterValidationError(
                'GitHub blob URLs must point to SKILL.md or marketplace.json.'
              )
            }
            const parent = github.blobPath.slice(0, github.blobPath.lastIndexOf('/'))
            return parent || '.'
          })()
        : undefined
    const requestedSubpath = github.subpath ?? blobSkillSubpath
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
            authToken,
            resolveHostAddresses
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
      normalizedInput = `https://raw.githubusercontent.com/${encodeURIComponent(github.owner)}/${encodeURIComponent(github.repo)}/${encodePathSegments(ref)}/${encodePathSegments(github.blobPath)}`
    } else {
      const buildGitHubSourceResult = (
        skillCount: number,
        manifestName?: string
      ): InspectedExternalSourceResult => {
        const subpath = requestedSubpath?.replace(/^\/+|\/+$/g, '')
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
        !requestedSubpath &&
        !isClaudePluginManifestBlob &&
        (!inferredKind || inferredKind !== 'github')
      ) {
        const rawMarketplaceUrl = `https://raw.githubusercontent.com/${encodeURIComponent(github.owner)}/${encodeURIComponent(github.repo)}/${encodePathSegments(ref)}/marketplace.json`
        try {
          const { data, bytes } = await fetchJsonSafe(dependencies.fetch, rawMarketplaceUrl, {
            headers: bearerHeaders,
            signal,
            resolveHostAddresses
          })
          const parsedSkillJson = openScienceSkillJsonRootSchema.safeParse(data)
          if (parsedSkillJson.success) {
            const sig = await fetchOptionalSignatureVerification(
              dependencies.fetch,
              rawMarketplaceUrl,
              bytes,
              signal,
              undefined,
              bearerHeaders,
              resolveHostAddresses
            )
            if (sig.trust === 'verified')
              parsedSkillJson.data.skills.forEach(requireSignedListingDigests)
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
                skillCount: parsedSkillJson.data.skills.length,
                ...(authToken ? { hasAuthToken: true } : {})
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
                  : {}),
                ...(authTokenRef ? { authTokenRef } : {})
              }
            }
          }
          const parsedSpecialistJson = specialistJsonRootSchema.safeParse(data)
          if (parsedSpecialistJson.success) {
            const sig = await fetchOptionalSignatureVerification(
              dependencies.fetch,
              rawMarketplaceUrl,
              bytes,
              signal,
              undefined,
              bearerHeaders,
              resolveHostAddresses
            )
            const releases = await loadSpecialistReleases(
              dependencies.fetch,
              rawMarketplaceUrl,
              parsedSpecialistJson.data,
              signal,
              bearerHeaders,
              resolveHostAddresses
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
                skillCount: countUniqueSpecialistSkills(releases),
                ...(authToken ? { hasAuthToken: true } : {})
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
                  : {}),
                ...(authTokenRef ? { authTokenRef } : {})
              }
            }
          }
        } catch (error) {
          if (error instanceof AdapterIntegrityError) throw error
          // Fall back to Claude plugin marketplace or scanning SKILL.md directories.
        }
      }

      const subpath = requestedSubpath?.replace(/^\/+|\/+$/g, '')
      if (!inferredKind || inferredKind === 'github') {
        const pluginMarketplace = await fetchClaudePluginMarketplace(
          github.owner,
          github.repo,
          commitSha ?? ref,
          dependencies.fetch,
          signal,
          authToken,
          resolveHostAddresses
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
            authToken,
            resolveHostAddresses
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
            authToken,
            undefined,
            resolveHostAddresses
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
  assertPersistableSourceUrl(parsedUrl)
  const hostname = parsedUrl.hostname.toLowerCase().replace(/\.+$/, '')

  if (inferredKind === 'skillhub' || matchesHostDomain(hostname, 'skillhub.cn')) {
    const baseUrl = normalizeSkillHubUrl(parsedUrl.href)
    const headers: Record<string, string> = authToken ? { 'X-API-Key': authToken } : {}
    const { data } = await fetchJsonSafe(
      dependencies.fetch,
      `${baseUrl}/api/skills?page=1&pageSize=1`,
      { headers, signal, resolveHostAddresses }
    )
    const parsed = skillHubListSchema.safeParse(data)
    if (!parsed.success) {
      throw new AdapterIntegrityError('Unexpected response from SkillHub API.')
    }
    const name =
      request.name?.trim() ||
      (matchesHostDomain(hostname, 'skillhub.cn') ? 'SkillHub' : parsedUrl.hostname)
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

  if (inferredKind === 'skills-sh' || matchesHostDomain(hostname, 'skills.sh')) {
    const baseUrl = normalizeSkillsShUrl(parsedUrl.href)
    let skillCount: number | undefined
    if (authToken) {
      const { data } = await fetchJsonSafe(
        dependencies.fetch,
        `${baseUrl}/api/v1/skills?per_page=1`,
        { headers: { Authorization: `Bearer ${authToken}` }, signal, resolveHostAddresses }
      )
      const parsed = skillsShV1ListSchema.safeParse(data)
      if (!parsed.success) {
        throw new AdapterIntegrityError('Unexpected response from skills.sh v1 API.')
      }
      skillCount = parsed.data.pagination?.total ?? parsed.data.data.length
    } else {
      const { data } = await fetchJsonSafe(dependencies.fetch, `${baseUrl}/api/skills/all-time/0`, {
        signal,
        resolveHostAddresses
      })
      const parsed = skillsShPublicListSchema.safeParse(data)
      if (!parsed.success) {
        throw new AdapterIntegrityError('Unexpected response from skills.sh API.')
      }
      skillCount = parsed.data.total ?? parsed.data.skills.length
    }
    const name =
      request.name?.trim() ||
      (matchesHostDomain(hostname, 'skills.sh') ? 'skills.sh' : parsedUrl.hostname)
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
  const candidateUrls = parsedUrl.pathname.toLowerCase().endsWith('.json')
    ? [parsedUrl.href]
    : (() => {
        const manifestUrl = new URL(parsedUrl.href)
        manifestUrl.pathname = manifestUrl.pathname.endsWith('/')
          ? `${manifestUrl.pathname}marketplace.json`
          : `${manifestUrl.pathname}/marketplace.json`
        manifestUrl.search = ''
        manifestUrl.hash = ''
        return [...new Set([parsedUrl.href, manifestUrl.href])]
      })()

  let lastError: unknown
  for (let index = 0; index < candidateUrls.length; index += 1) {
    const probeUrl = candidateUrls[index]
    try {
      const { data, bytes, finalUrl } = await fetchJsonSafe(dependencies.fetch, probeUrl, {
        headers: bearerHeaders,
        signal,
        resolveHostAddresses
      })

      assertPersistableSourceUrl(new URL(finalUrl))
      const skillJson = openScienceSkillJsonRootSchema.safeParse(data)
      if (skillJson.success && (!inferredKind || inferredKind === 'openscience-skill-json')) {
        const sig = await fetchOptionalSignatureVerification(
          dependencies.fetch,
          finalUrl,
          bytes,
          signal,
          undefined,
          bearerHeaders,
          resolveHostAddresses
        )
        if (sig.trust === 'verified') skillJson.data.skills.forEach(requireSignedListingDigests)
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
            skillCount: skillJson.data.skills.length,
            ...(authToken ? { hasAuthToken: true } : {})
          },
          source: {
            id,
            kind: 'openscience-skill-json',
            name,
            url: finalUrl,
            trust: sig.trust,
            ...(sig.trust === 'verified'
              ? { keyId: sig.keyId, publicKey: sig.publicKey, keyFingerprint: sig.keyFingerprint }
              : {}),
            ...(authTokenRef ? { authTokenRef } : {})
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
          signal,
          undefined,
          bearerHeaders,
          resolveHostAddresses
        )
        const releases = await loadSpecialistReleases(
          dependencies.fetch,
          finalUrl,
          specialistJson.data,
          signal,
          bearerHeaders,
          resolveHostAddresses
        )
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
            skillCount: countUniqueSpecialistSkills(releases),
            ...(authToken ? { hasAuthToken: true } : {})
          },
          source: {
            id,
            kind: 'openscience-specialist-json',
            name,
            url: finalUrl,
            trust: sig.trust,
            ...(sig.trust === 'verified'
              ? { keyId: sig.keyId, publicKey: sig.publicKey, keyFingerprint: sig.keyFingerprint }
              : {}),
            ...(authTokenRef ? { authTokenRef } : {})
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
          if (isValidGitHubOwner(owner) && isValidGitHubRepo(repo) && isValidGitRef(rawRef)) {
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
      lastError = error
      const canFallbackToManifest =
        index === 0 && candidateUrls.length > 1 && error instanceof AdapterMalformedJsonError
      if (error instanceof AdapterIntegrityError && !canFallbackToManifest) {
        throw error
      }
    }
  }

  if (lastError instanceof AdapterIntegrityError || lastError instanceof AdapterNetworkError) {
    throw lastError
  }
  throw new AdapterValidationError('The URL does not expose a recognized Skill Marketplace format.')
}

function pruneAndSetSkillHubCategoryCache(
  key: string,
  categories: { id: string; label: string; labelZh?: string }[]
): void {
  const now = Date.now()
  for (const [entryKey, entryVal] of skillHubCategoryCache) {
    if (now - entryVal.checkedAt >= SKILLHUB_CATEGORIES_TTL_MS) {
      skillHubCategoryCache.delete(entryKey)
    }
  }
  while (skillHubCategoryCache.size >= MAX_SKILLHUB_CATEGORY_CACHE) {
    const oldestKey = skillHubCategoryCache.keys().next().value
    if (!oldestKey) break
    skillHubCategoryCache.delete(oldestKey)
  }
  skillHubCategoryCache.set(key, { checkedAt: now, categories })
}

export async function loadSubscribedSourceCatalog(
  source: StoredSkillMarketplaceSource,
  request: SkillMarketplaceCatalogRequest,
  dependencies: GitHubAdapterDependencies
): Promise<LoadedSourceCatalog> {
  const deadline = AbortSignal.timeout(25_000)
  const signal = dependencies.sourceSignal
    ? AbortSignal.any([deadline, dependencies.sourceSignal])
    : deadline
  const resolveHostAddresses = dependencies.resolveHostAddresses

  switch (source.kind) {
    case 'github': {
      const github = parseGitHubInput(source.url)
      if (!github) throw new AdapterValidationError('Invalid GitHub repository URL.')
      const ref = source.ref ?? github.ref ?? 'main'
      const token = requireSourceToken(source, dependencies)
      const githubFetch = await resolveGitHubFetch(dependencies, token)
      const commitSha = await resolveGitHubCommitShaWithFallback(
        github.owner,
        github.repo,
        ref,
        githubFetch,
        dependencies.fetch,
        signal,
        token,
        resolveHostAddresses
      )
      const subpath = source.subpath?.replace(/^\/+|\/+$/g, '')
      const pluginMarketplace = await fetchClaudePluginMarketplace(
        github.owner,
        github.repo,
        commitSha,
        dependencies.fetch,
        signal,
        token,
        resolveHostAddresses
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
              token,
              source.id,
              resolveHostAddresses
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
        const encodedDir = item.path ? `${encodePathSegments(item.path)}/` : ''
        const rawSkillMdUrl = `https://raw.githubusercontent.com/${encodeURIComponent(github.owner)}/${encodeURIComponent(github.repo)}/${encodePathSegments(commitSha)}/${encodedDir}SKILL.md`
        try {
          const { bytes } = await safeMarketplaceFetch(dependencies.fetch, rawSkillMdUrl, {
            maxBytes: 512 * 1024,
            headers: token ? { Authorization: `Bearer ${token}` } : undefined,
            signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
            resolveHostAddresses
          })
          const parsed = parseSkillDocument(decodeUtf8(bytes))
          return {
            item,
            displayName: parsed.name?.trim() || item.name,
            summary: parsed.description?.trim() || item.path || source.name,
            version: parsed.metadata?.version?.trim() || commitSha.slice(0, 8),
            license: parsed.metadata?.license?.trim() || 'See repository'
          }
        } catch (error) {
          if (signal.aborted) throw error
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
          const skillName = normalizeMarketplaceSkillName(item.name || entryId, entryId)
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
      const token = requireSourceToken(source, dependencies)
      const authHeaders = token ? { Authorization: `Bearer ${token}` } : undefined
      const { data, bytes, finalUrl } = await fetchJsonSafe(dependencies.fetch, source.url, {
        headers: authHeaders,
        signal,
        resolveHostAddresses
      })
      if (source.publicKey && source.keyId && source.keyFingerprint) {
        await fetchOptionalSignatureVerification(
          dependencies.fetch,
          finalUrl,
          bytes,
          signal,
          {
            keyId: source.keyId,
            publicKey: source.publicKey,
            keyFingerprint: source.keyFingerprint
          },
          authHeaders,
          resolveHostAddresses
        )
      }
      const root = openScienceSkillJsonRootSchema.parse(data)
      if (source.trust === 'verified') root.skills.forEach(requireSignedListingDigests)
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
      const token = requireSourceToken(source, dependencies)
      const authHeaders = token ? { Authorization: `Bearer ${token}` } : undefined
      const { data, bytes, finalUrl } = await fetchJsonSafe(dependencies.fetch, source.url, {
        headers: authHeaders,
        signal,
        resolveHostAddresses
      })
      if (source.publicKey && source.keyId && source.keyFingerprint) {
        await fetchOptionalSignatureVerification(
          dependencies.fetch,
          finalUrl,
          bytes,
          signal,
          {
            keyId: source.keyId,
            publicKey: source.publicKey,
            keyFingerprint: source.keyFingerprint
          },
          authHeaders,
          resolveHostAddresses
        )
      }
      const root = specialistJsonRootSchema.parse(data)
      const releases = await loadSpecialistReleases(
        dependencies.fetch,
        finalUrl,
        root,
        signal,
        authHeaders,
        resolveHostAddresses
      )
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
      const token = requireSourceToken(source, dependencies)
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

      const categoryCacheKey = `${source.id}::${source.url}`
      const cachedCats = skillHubCategoryCache.get(categoryCacheKey)
      const shouldFetchCats =
        !cachedCats || Date.now() - cachedCats.checkedAt >= SKILLHUB_CATEGORIES_TTL_MS
      const [listResult, catsResult] = await Promise.all([
        fetchJsonSafe(dependencies.fetch, `${source.url}/api/skills?${params.toString()}`, {
          headers,
          signal,
          resolveHostAddresses
        }),
        shouldFetchCats
          ? fetchJsonSafe(dependencies.fetch, `${source.url}/api/v1/categories`, {
              headers,
              signal,
              resolveHostAddresses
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
          pruneAndSetSkillHubCategoryCache(categoryCacheKey, categories)
        }
      }

      const parsedList = skillHubListSchema.parse(listResult.data)
      const isZh = request.locale?.toLowerCase().startsWith('zh') ?? false
      const catLookup = new Map(categories.map((cat) => [cat.id, cat]))

      const entryContexts = new Map<string, unknown>()
      const uniqueSkills = parsedList.data.skills.filter(
        (item, index, all) => all.findIndex((candidate) => candidate.slug === item.slug) === index
      )
      const entries: SkillMarketplaceEntry[] = uniqueSkills.map((item) => {
        const summary = isZh
          ? item.description_zh || item.description || item.slug
          : item.description || item.description_zh || item.slug
        const cat = item.category ? catLookup.get(item.category) : undefined
        const catLabel = cat
          ? isZh
            ? cat.labelZh || cat.label
            : cat.label
          : item.category || 'Other'
        const explicitVersion = item.version?.trim()
        const version = explicitVersion || 'latest'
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
        entryContexts.set(item.slug, {
          slug: item.slug,
          version,
          hasExplicitVersion: Boolean(explicitVersion),
          entry
        })
        return entry
      })

      const total = parsedList.data.total
      const hasMore =
        typeof total === 'number' ? page * pageSize < total : uniqueSkills.length >= pageSize
      const snapshotId = sha256(
        Buffer.from(
          JSON.stringify([
            source.id,
            page,
            pageSize,
            sortBy,
            request.query ?? '',
            request.category ?? '',
            request.locale ?? '',
            entries.map((entry) => [entry.id, entry.version, entry.summary])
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
      const token = requireSourceToken(source, dependencies)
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
            { headers, signal, resolveHostAddresses }
          )
          const parsed = skillsShV1ListSchema.parse(data)
          rawItems = parsed.data
          total = parsed.data.length
          hasMore = false
        } else {
          const { data } = await fetchJsonSafe(
            dependencies.fetch,
            `${source.url}/api/v1/skills?view=${encodeURIComponent(sort)}&page=${apiPage}&per_page=${pageSize}`,
            { headers, signal, resolveHostAddresses }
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
            { signal, resolveHostAddresses }
          )
          const parsed = skillsShPublicListSchema.parse(data)
          rawItems = parsed.skills
          total = parsed.skills.length
          hasMore = false
        } else {
          const { data } = await fetchJsonSafe(
            dependencies.fetch,
            `${source.url}/api/skills/${encodeURIComponent(sort)}/${apiPage}`,
            { signal, resolveHostAddresses }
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
      const skillNameCounts = new Map<string, number>()
      for (const item of rawItems) {
        if (item.isDuplicate) continue
        const slug = (item.slug || item.skillId || item.name).trim()
        const entryId = (item.id || `${item.source}/${slug}`).trim()
        if (seenIds.has(entryId)) continue
        seenIds.add(entryId)
        const baseSkillName = normalizeMarketplaceSkillName(slug, slug || entryId)
        skillNameCounts.set(baseSkillName, (skillNameCounts.get(baseSkillName) ?? 0) + 1)
      }
      seenIds.clear()
      const entries: SkillMarketplaceEntry[] = []
      for (const item of rawItems) {
        if (item.isDuplicate) continue
        const slug = (item.slug || item.skillId || item.name).trim()
        const entryId = (item.id || `${item.source}/${slug}`).trim()
        if (seenIds.has(entryId)) continue
        seenIds.add(entryId)
        const sourceType = item.sourceType ?? (item.source.includes('/') ? 'github' : 'well-known')
        const isGitHubSource = sourceType === 'github'
        const fallbackRepo = isGitHubSource
          ? `https://github.com/${encodePathSegments(item.source)}`
          : isValidWellKnownDomain(item.source)
            ? `https://${item.source.trim()}`
            : source.url
        const repoUrl = safeHttpsOrFallback(item.installUrl, fallbackRepo)
        const publisherName = isGitHubSource ? item.source.split('/')[0] : item.source
        const baseSkillName = normalizeMarketplaceSkillName(slug, slug || entryId)
        const skillName =
          (skillNameCounts.get(baseSkillName) ?? 0) > 1
            ? normalizeMarketplaceSkillName(
                `${baseSkillName}-${sha256(Buffer.from(entryId)).slice(0, 10)}`,
                entryId
              )
            : baseSkillName
        const homepageUrl = safeHttpsOrFallback(
          item.url,
          `${source.url}/${encodePathSegments(entryId)}`
        )
        const entry: SkillMarketplaceEntry = {
          id: entryId,
          remoteId: entryId,
          skillName,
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
          sourceType
        })
      }

      const snapshotId = sha256(
        Buffer.from(
          JSON.stringify([
            source.id,
            page,
            pageSize,
            sort,
            query,
            request.locale ?? '',
            entries.map((entry) => [entry.id, entry.version, entry.summary])
          ])
        )
      )
      return {
        snapshotId,
        revision: snapshotId,
        entries,
        sortOptions: [
          { id: 'all-time', labelKey: 'All-time' },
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

function selectMatchedRepoSkill(
  scanned: ScannedSkill[],
  slug: string,
  entryName: string
): ScannedSkill | undefined {
  const normalizedSlug = normalizeMarketplaceSkillName(slug)
  const normalizedName = normalizeMarketplaceSkillName(entryName)
  return (
    scanned.find((s) => s.path.split('/').pop()?.toLowerCase() === slug.toLowerCase()) ??
    scanned.find((s) => normalizeMarketplaceSkillName(s.name) === normalizedSlug) ??
    scanned.find((s) => normalizeMarketplaceSkillName(s.name) === normalizedName) ??
    (scanned.length === 1 ? scanned[0] : undefined)
  )
}

async function resolveSkillsShPublicGitHubFiles(
  sourceRepo: string,
  slug: string,
  entryName: string,
  mode: 'preview' | 'files',
  dependencies: {
    fetch: typeof globalThis.fetch
    getGitHubFetch: () => Promise<FetchLike>
    resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>
  },
  signal: AbortSignal,
  sourceId?: string
): Promise<{
  files?: FetchedSkillFile[]
  previewFiles?: string[]
  skillMdText: string
  path: string
}> {
  const parts = sourceRepo.split('/')
  if (parts.length !== 2) throw new AdapterValidationError('Invalid skills.sh GitHub repository.')
  const [owner, repo] = parts
  if (
    !isValidGitHubOwner(owner) ||
    !isValidGitHubRepo(repo) ||
    !slug ||
    !isSafeSkillRelativePath(slug)
  ) {
    throw new AdapterValidationError('Invalid skills.sh GitHub repository.')
  }
  const githubFetch = await dependencies.getGitHubFetch()

  let resolvedPath: string | undefined
  try {
    const scanned = await scanRepoForSkills({ owner, repo }, githubFetch, { signal })
    const match = selectMatchedRepoSkill(scanned, slug, entryName)
    if (match) resolvedPath = match.path
  } catch (scanError) {
    if (signal.aborted) throw scanError
    // Fall back to raw.githubusercontent.com preview probes or full codeload ZIP below.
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
      } catch (previewError) {
        if (signal.aborted) throw previewError
      }
    } else {
      try {
        const files = await fetchSkillFiles(location, githubFetch, { signal })
        const skillMd = files.find((f) => f.relativePath.toLowerCase() === 'skill.md')
        if (!skillMd) {
          throw new AdapterIntegrityError('Skill repository is missing SKILL.md.')
        }
        return { files, skillMdText: decodeUtf8(skillMd.content), path: resolvedPath }
      } catch (filesError) {
        if (signal.aborted || filesError instanceof AdapterIntegrityError) throw filesError
      }
    }
  }

  if (mode === 'files') {
    let defaultBranch: string
    try {
      defaultBranch = await resolveGitHubDefaultBranch(owner, repo, githubFetch, signal)
    } catch (branchError) {
      if (branchError instanceof AdapterValidationError || signal.aborted) throw branchError
      const resolved = await resolveGitHubRefViaSmartHttp(
        owner,
        repo,
        undefined,
        dependencies.fetch,
        signal,
        undefined,
        dependencies.resolveHostAddresses
      )
      defaultBranch = resolved.commitSha
    }
    const commitSha = await resolveGitHubCommitShaWithFallback(
      owner,
      repo,
      defaultBranch,
      githubFetch,
      dependencies.fetch,
      signal,
      undefined,
      dependencies.resolveHostAddresses
    )
    const zipScanned = await scanGitHubRepoViaZip(
      owner,
      repo,
      commitSha,
      dependencies.fetch,
      signal,
      undefined,
      sourceId,
      dependencies.resolveHostAddresses
    )
    const zipMatch = selectMatchedRepoSkill(zipScanned, slug, entryName)
    const targetPath = resolvedPath ?? zipMatch?.path
    if (targetPath === undefined) {
      throw new AdapterValidationError('Could not locate skill files in the source repository.')
    }
    const files = await extractSkillFilesFromGitHubArchive(
      owner,
      repo,
      commitSha,
      targetPath,
      dependencies.fetch,
      signal,
      undefined,
      sourceId,
      dependencies.resolveHostAddresses
    )
    const skillMd = files.find((f) => f.relativePath.toLowerCase() === 'skill.md')
    if (!skillMd) {
      throw new AdapterIntegrityError('Skill archive is missing SKILL.md.')
    }
    return { files, skillMdText: decodeUtf8(skillMd.content), path: targetPath }
  }

  const candidatePaths = [
    ...new Set([`skills/${slug}`, `.agents/skills/${slug}`, `.claude/skills/${slug}`, slug, ''])
  ]
  for (const candidatePath of candidatePaths) {
    const encoded = candidatePath ? `${encodePathSegments(candidatePath)}/` : ''
    const rawUrl = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/HEAD/${encoded}SKILL.md`
    try {
      const { bytes } = await safeMarketplaceFetch(dependencies.fetch, rawUrl, {
        maxBytes: 1024 * 1024,
        signal,
        resolveHostAddresses: dependencies.resolveHostAddresses
      })
      const text = decodeUtf8(bytes)
      parseSkillDocument(text)
      return {
        previewFiles: ['SKILL.md'],
        skillMdText: text,
        path: candidatePath
      }
    } catch (error) {
      if (signal.aborted) throw error
    }
  }

  throw new AdapterNetworkError('Could not locate SKILL.md in the source repository.')
}

async function resolveSkillsShWellKnownFiles(
  domain: string,
  slug: string,
  fetchImpl: typeof globalThis.fetch,
  signal: AbortSignal,
  resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>
): Promise<{ files: FetchedSkillFile[]; skillMdText: string }> {
  if (!isValidWellKnownDomain(domain)) {
    throw new AdapterValidationError('Invalid well-known skill host.')
  }
  const normalizedDomain = domain.trim().toLowerCase().replace(/\.+$/, '')
  const baseUrl = `https://${normalizedDomain}/.well-known/skills`
  const { data } = await fetchJsonSafe(fetchImpl, `${baseUrl}/index.json`, {
    signal,
    resolveHostAddresses
  })
  const index = wellKnownIndexSchema.parse(data)
  const item =
    index.skills.find((s) => s.name.toLowerCase() === slug.toLowerCase()) ??
    index.skills.find(
      (s) => normalizeMarketplaceSkillName(s.name) === normalizeMarketplaceSkillName(slug)
    )
  if (!item) throw new AdapterValidationError('Skill not found in well-known index.')
  if (!isSafeSkillRelativePath(item.name) || item.name.includes('/')) {
    throw new AdapterIntegrityError('Well-known skill entry name is invalid.')
  }
  const relPaths = item.files?.length ? item.files : ['SKILL.md']
  if (relPaths.length > limits.maxFiles) {
    throw new AdapterIntegrityError(
      `Well-known skill has too many files (limit ${limits.maxFiles}).`
    )
  }
  const files: FetchedSkillFile[] = []
  const seen = new Set<string>()
  let totalBytes = 0
  for (const relPath of relPaths) {
    if (!isSafeSkillRelativePath(relPath)) {
      throw new AdapterIntegrityError(`Unsafe relative path in well-known skill: ${relPath}`)
    }
    if (isAppOwnedSkillRootFile(relPath) || isSkillPackageIgnoredPath(relPath)) continue
    const targetPath = relPath.toLowerCase() === 'skill.md' ? 'SKILL.md' : relPath
    const normalizedKey = targetPath.normalize('NFC').toLowerCase()
    if (seen.has(normalizedKey)) {
      throw new AdapterIntegrityError(`Duplicate file path in well-known skill: ${targetPath}`)
    }
    seen.add(normalizedKey)
    const fileUrl = `${baseUrl}/${encodePathSegments(item.name)}/${encodePathSegments(relPath)}`
    const { bytes } = await safeMarketplaceFetch(fetchImpl, fileUrl, {
      maxBytes: Math.min(limits.maxFileBytes, limits.maxTotalBytes - totalBytes),
      signal,
      resolveHostAddresses
    })
    totalBytes += bytes.byteLength
    files.push({
      relativePath: targetPath,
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
  const deadline = AbortSignal.timeout(25_000)
  const signal = dependencies.sourceSignal
    ? AbortSignal.any([deadline, dependencies.sourceSignal])
    : deadline
  const resolveHostAddresses = dependencies.resolveHostAddresses

  switch (source.kind) {
    case 'github': {
      const ctx = context as { owner: string; repo: string; commitSha: string; path: string }
      const token = requireSourceToken(source, dependencies)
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
            token,
            source.id,
            resolveHostAddresses
          )
          const skillMd = extracted.find((file) => file.relativePath === 'SKILL.md')
          if (!skillMd) {
            throw new AdapterIntegrityError('GitHub archive skill is missing SKILL.md.')
          }
          skillMdBuffer = skillMd.content
          files = extracted.map((file) => file.relativePath)
        } catch (zipError) {
          const encodedDir = ctx.path ? `${encodePathSegments(ctx.path)}/` : ''
          const rawUrl = `https://raw.githubusercontent.com/${encodeURIComponent(ctx.owner)}/${encodeURIComponent(ctx.repo)}/${encodePathSegments(ctx.commitSha)}/${encodedDir}SKILL.md`
          try {
            const { bytes } = await safeMarketplaceFetch(dependencies.fetch, rawUrl, {
              maxBytes: 1024 * 1024,
              headers: token ? { Authorization: `Bearer ${token}` } : undefined,
              signal,
              resolveHostAddresses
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
      const token = requireSourceToken(source, dependencies)
      const authHeaders = token ? { Authorization: `Bearer ${token}` } : undefined
      let licenseEvidence: { url: string; sha256: string }[] = []
      if (ctx.listing.release?.path) {
        const releaseUrl = resolveSafeManifestUrl(ctx.listing.release.path, ctx.baseUrl)
        const { bytes, data } = await fetchJsonSafe(dependencies.fetch, releaseUrl, {
          headers: authHeaders,
          signal,
          resolveHostAddresses
        })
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
      const ctx = context as { hasExplicitVersion?: boolean } | undefined
      const token = requireSourceToken(source, dependencies)
      const headers: Record<string, string> = token ? { 'X-API-Key': token } : {}
      const slug = entry.remoteId ?? entry.id
      const [detailRes, filesRes] = await Promise.allSettled([
        fetchJsonSafe(
          dependencies.fetch,
          `${source.url}/api/v1/skills/${encodeURIComponent(slug)}`,
          {
            headers,
            signal,
            resolveHostAddresses
          }
        ),
        fetchJsonSafe(
          dependencies.fetch,
          `${source.url}/api/v1/skills/${encodeURIComponent(slug)}/files`,
          { headers, signal, resolveHostAddresses }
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
      const resolvedVersion = ctx?.hasExplicitVersion
        ? entry.version
        : parsedDetail.latestVersion?.version?.trim() || entry.version
      return {
        entry: {
          ...entry,
          displayName: parsedDetail.skill.displayName || entry.displayName,
          summary: updatedSummary,
          version: resolvedVersion,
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
        sourceType?: string
      }
      const token = requireSourceToken(source, dependencies)
      if (token) {
        const headers = { Authorization: `Bearer ${token}` }
        const encodedId = encodePathSegments(entry.id)
        const [detailRes, auditRes] = await Promise.allSettled([
          fetchJsonSafe(dependencies.fetch, `${source.url}/api/v1/skills/${encodedId}`, {
            headers,
            signal,
            resolveHostAddresses
          }),
          fetchJsonSafe(dependencies.fetch, `${source.url}/api/v1/skills/audit/${encodedId}`, {
            headers,
            signal,
            resolveHostAddresses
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

      const isGitHub = ctx.sourceType ? ctx.sourceType === 'github' : ctx.sourceRepo.includes('/')
      if (isGitHub) {
        const resolved = await resolveSkillsShPublicGitHubFiles(
          ctx.sourceRepo,
          ctx.slug,
          entry.displayName,
          'preview',
          dependencies,
          signal,
          source.id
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
        signal,
        resolveHostAddresses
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
  const signals = [deadline]
  if (dependencies.sourceSignal) signals.push(dependencies.sourceSignal)
  if (cancellation) signals.push(cancellation)
  const signal = signals.length === 1 ? deadline : AbortSignal.any(signals)
  signal.throwIfAborted()
  const resolveHostAddresses = dependencies.resolveHostAddresses

  switch (source.kind) {
    case 'github': {
      const ctx = context as { owner: string; repo: string; commitSha: string; path: string }
      const token = requireSourceToken(source, dependencies)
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
            token,
            source.id,
            resolveHostAddresses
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
      const token = requireSourceToken(source, dependencies)
      if (source.trust === 'verified') requireSignedListingDigests(ctx.listing)
      const artifactUrl = resolveSafeManifestUrl(ctx.listing.artifact.path, ctx.baseUrl)
      const { bytes } = await safeMarketplaceFetch(dependencies.fetch, artifactUrl, {
        maxBytes: limits.maxBundleBytes,
        signal,
        headers: {
          Accept: 'application/octet-stream',
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        resolveHostAddresses
      })
      if (
        ctx.listing.artifact.bytes !== undefined &&
        bytes.byteLength !== ctx.listing.artifact.bytes
      ) {
        throw new AdapterIntegrityError('Skill artifact byte size mismatch.')
      }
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
      const token = requireSourceToken(source, dependencies)
      const primaryUrl = resolveSafeManifestUrl(ctx.release.artifact.path, ctx.baseUrl)
      const candidates: Array<{ url: string; headers: Record<string, string> }> = [
        {
          url: primaryUrl,
          headers: {
            Accept: 'application/octet-stream',
            ...(token ? { Authorization: `Bearer ${token}` } : {})
          }
        }
      ]
      const rawPrefix = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\//.exec(
        ctx.baseUrl
      )
      if (rawPrefix && ctx.release.artifact.github_release) {
        const ghOwner = decodeURIComponent(rawPrefix[1])
        const ghRepo = decodeURIComponent(rawPrefix[2])
        if (isValidGitHubOwner(ghOwner) && isValidGitHubRepo(ghRepo)) {
          candidates.push({
            url: `https://github.com/${encodeURIComponent(ghOwner)}/${encodeURIComponent(ghRepo)}/releases/download/${encodeURIComponent(ctx.release.artifact.github_release.tag)}/${encodeURIComponent(ctx.release.artifact.github_release.asset_name)}`,
            headers: { Accept: 'application/octet-stream' }
          })
        }
      }
      let zipBytes: Uint8Array | undefined
      let lastError: unknown
      for (const candidate of candidates) {
        try {
          const downloaded = await safeMarketplaceFetch(dependencies.fetch, candidate.url, {
            maxBytes: limits.maxBundleBytes,
            signal,
            headers: candidate.headers,
            resolveHostAddresses
          })
          zipBytes = downloaded.bytes
          break
        } catch (error) {
          lastError = error
        }
      }
      if (!zipBytes) throw lastError ?? new AdapterNetworkError('Specialist archive unavailable.')
      if (
        ctx.release.artifact.compressed_bytes !== undefined &&
        zipBytes.byteLength !== ctx.release.artifact.compressed_bytes
      ) {
        throw new AdapterIntegrityError('Specialist archive byte size mismatch.')
      }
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
      const ctx = context as { hasExplicitVersion?: boolean } | undefined
      const token = requireSourceToken(source, dependencies)
      const headers: Record<string, string> = {
        Accept: 'application/octet-stream',
        ...(token ? { 'X-API-Key': token } : {})
      }
      const slug = entry.remoteId ?? entry.id
      const query = new URLSearchParams({ slug })
      if ((ctx?.hasExplicitVersion ?? true) && entry.version) {
        query.set('version', entry.version)
      }
      const { bytes } = await safeMarketplaceFetch(
        dependencies.fetch,
        `${source.url}/api/v1/download?${query.toString()}`,
        { headers, maxBytes: limits.maxSkillArchiveBytes, signal, resolveHostAddresses }
      )
      const files = extractSkillFilesFromZip(Buffer.from(bytes))
      return buildSubscribedPackage(source, entry, files, {
        slug,
        version: ctx?.hasExplicitVersion === false ? null : entry.version
      })
    }

    case 'skills-sh': {
      const ctx = context as {
        entry: SkillMarketplaceEntry
        sourceRepo: string
        slug: string
        sourceType?: string
      }
      const token = requireSourceToken(source, dependencies)
      if (token) {
        const { data } = await fetchJsonSafe(
          dependencies.fetch,
          `${source.url}/api/v1/skills/${encodePathSegments(entry.id)}`,
          { headers: { Authorization: `Bearer ${token}` }, signal, resolveHostAddresses }
        )
        const detail = skillsShDetailSchema.parse(data)
        if (!detail.files || detail.files.length === 0) {
          throw new AdapterIntegrityError('Skill snapshot files are unavailable.')
        }
        if (detail.files.length > limits.maxFiles) {
          throw new AdapterIntegrityError(
            `Skill snapshot has too many files (limit ${limits.maxFiles}).`
          )
        }
        const files: FetchedSkillFile[] = []
        const seenPaths = new Set<string>()
        let totalBytes = 0
        for (const item of detail.files) {
          if (!isSafeSkillRelativePath(item.path)) {
            throw new AdapterIntegrityError(`Unsafe skill file path in snapshot: ${item.path}`)
          }
          if (isAppOwnedSkillRootFile(item.path) || isSkillPackageIgnoredPath(item.path)) {
            continue
          }
          const targetPath = item.path.toLowerCase() === 'skill.md' ? 'SKILL.md' : item.path
          const normalizedKey = targetPath.normalize('NFC').toLowerCase()
          if (seenPaths.has(normalizedKey)) {
            throw new AdapterIntegrityError(`Duplicate file path in snapshot: ${targetPath}`)
          }
          seenPaths.add(normalizedKey)
          const content = Buffer.from(item.contents, 'utf8')
          totalBytes += content.length
          if (content.length > limits.maxFileBytes || totalBytes > limits.maxTotalBytes) {
            throw new AdapterIntegrityError('Skill exceeds maximum package size.')
          }
          files.push({ relativePath: targetPath, content })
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

      const isGitHub = ctx.sourceType ? ctx.sourceType === 'github' : ctx.sourceRepo.includes('/')
      if (isGitHub) {
        const resolved = await resolveSkillsShPublicGitHubFiles(
          ctx.sourceRepo,
          ctx.slug,
          entry.displayName,
          'files',
          dependencies,
          signal,
          source.id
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
        signal,
        resolveHostAddresses
      )
      return buildSubscribedPackage(source, entry, wellKnown.files, {
        id: entry.id,
        source: ctx.sourceRepo
      })
    }
  }
}
