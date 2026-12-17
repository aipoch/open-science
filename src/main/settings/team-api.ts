import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { fetchProviderRequest, readBoundedResponseText } from '@aipoch/providers/transport'

import type {
  TeamBootstrap,
  TeamBootstrapModel,
  TeamDeviceInfo,
  TeamErrorCode,
  TeamUsage
} from '../../shared/team'
import {
  TEAM_CLIENT_ID,
  TeamApiError,
  isTeamUsageRequestId,
  readTeamUsage
} from '../../shared/team'
import {
  TEAM_CASE_DEFAULT_PAGE_SIZE,
  TEAM_CASE_MAX_PAGE_SIZE,
  TEAM_CASE_MAX_QUERY_LENGTH,
  isValidTeamCaseId,
  isAllowedTeamDownloadUrlForServer,
  normalizeTeamCaseSearchQuery,
  teamCaseUploadMetadataSchema,
  parseTeamCaseDetailResponse,
  parseTeamCaseDownloadTicket,
  parseTeamCasesPage,
  type TeamCaseDetail,
  type TeamCaseDownloadTicket,
  type TeamCasesPage
} from '../../shared/team-cases'
import {
  TEAM_LITERATURE_FILE_LIMITS,
  teamLiteratureConflictDetailSchema,
  teamLiteratureWireResponses,
  type TeamLiteratureRequest,
  type TeamLiteratureWireResponse
} from '../../shared/team-literature'
import {
  teamAnnouncementDetailSchema,
  teamAnnouncementListResponseSchema,
  teamAnnouncementMarkReadResponseSchema,
  teamSyncResponseSchema,
  type TeamAnnouncementDetail,
  type TeamAnnouncementListResponse,
  type TeamAnnouncementMarkReadResponse,
  type TeamSyncResponse
} from '../../shared/team-notifications'
import { netFetchStandard } from '../network-fetch'
import { TEAM_RESOURCE_LIMITS } from './team-resource-limits'

// Small, bounded HTTP client for the Team API. It never retries: a retried registration or token
// exchange would be wrong (one-time codes) and a retried refresh can revoke the whole client session.
// Every method has a deadline and a response-size cap, and no token is ever written to a log.

export { TeamApiError }

export type TeamConditionalSyncResult =
  | Readonly<{ notModified: true; etag?: string }>
  | Readonly<{ notModified: false; sync: TeamSyncResponse; etag?: string }>

export type TeamSyncStreamHandlers = Readonly<{
  onReady: () => void
  onSync: () => void
}>

const SSE_INACTIVITY_TIMEOUT_MS = 65_000
const SSE_MAX_LINE_BUFFER_CHARS = 64 * 1024

type FetchLike = typeof globalThis.fetch

type TeamApiOptions = {
  fetch?: FetchLike
  now?: () => number
  caseUploadTimeoutMs?: number
}

export type UploadTeamCaseInput = Readonly<{
  archivePath: string
  filename: string
  name: string
  description?: string
  clientUploadId: string
  onProgress?: (completedBytes: number, totalBytes: number) => void
}>

export type TeamSkillApiRequest =
  | { kind: 'list'; filters: { q?: string; category?: string; name?: string; page?: number } }
  | { kind: 'detail' | 'ticket'; id: string }
  | { kind: 'lookup'; ids: string[] }
  | { kind: 'categories' }
  | {
      kind: 'publish'
      id?: string
      fields: Record<string, string>
      archive: Uint8Array
      onProgress: (sent: number, total: number) => void
    }

type LiteratureFile = { path: string } | { bytes: Uint8Array }
type LiteratureAssetKind = 'attachment' | 'journal' | 'style'
type LiteratureAttachmentFields = {
  item_id: string
  attachment_kind: 'fullText' | 'supplement' | 'other'
  filename: string
  content_type?: string
  title?: string
  sha256: string
  page_count?: number
  provenance?: Record<string, unknown>
}
type LiteratureRequestFor<Action extends TeamLiteratureRequest['action']> = Extract<
  TeamLiteratureRequest,
  { action: Action }
>
export type TeamLiteratureApiRequest =
  | LiteratureRequestFor<
      | 'summary'
      | 'list'
      | 'get'
      | 'lookup'
      | 'create'
      | 'patch'
      | 'delete'
      | 'createCollection'
      | 'patchCollection'
      | 'deleteCollection'
    >
  | { action: 'uploadAttachment'; fields: LiteratureAttachmentFields; file?: LiteratureFile }
  | {
      action: 'publishJournalDataset'
      file: LiteratureFile
      filename: string
      expectedRevision?: number
    }
  | ({
      action: 'publishCitationStyle'
      replace?: boolean
    } & ({ filename: string; file: LiteratureFile } | { content: string }))
  | { action: 'downloadBlob'; kind: 'attachment' | 'journal'; id: string }
  | { action: 'downloadStyle'; id: string }
  | { action: 'deleteAsset'; kind: LiteratureAssetKind; id: string }

// Fetch blobs without team credentials or redirects. Allow HTTP loopback only for a local HTTP team server.
export function fetchTeamLiteratureBlob(
  url: string,
  signal: AbortSignal,
  serverUrl?: string | null,
  fetch: FetchLike = netFetchStandard
): Promise<Response> {
  if (!isAllowedTeamDownloadUrlForServer(url, serverUrl))
    throw new TeamApiError('invalid-response', 'The team download address is invalid.')
  return fetch(url, { credentials: 'omit', redirect: 'error', signal })
}

function literatureMultipart(
  fields: { kind: LiteratureAssetKind } & Record<string, string | number | boolean | undefined>,
  file: LiteratureFile,
  filename: string,
  signal: AbortSignal,
  expectedDigest?: string
): RequestInit {
  const boundary = '----OpenScienceBoundary' + randomUUID().replaceAll('-', '')
  const safeName = Array.from(filename, (character) =>
    character < ' ' || character === '\u007f' || '"\\/'.includes(character) ? '_' : character
  ).join('')
  const preamble =
    Object.entries(fields)
      .filter(([, value]) => value !== undefined)
      .map(
        ([name, value]) =>
          `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
      )
      .join('') +
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: application/octet-stream\r\n\r\n`
  async function* chunks(): AsyncGenerator<Uint8Array> {
    signal.throwIfAborted()
    yield Buffer.from(preamble)
    const limit = TEAM_LITERATURE_FILE_LIMITS[fields.kind]
    if ('path' in file) {
      const stream = createReadStream(file.path, { signal, highWaterMark: 256 * 1024 })
      const hash = expectedDigest ? createHash('sha256') : undefined
      let size = 0
      for await (const chunk of stream) {
        size += chunk.length
        if (size > limit)
          throw new TeamApiError(
            'server-error',
            'The upload exceeds its limit.',
            413,
            'ASSET_TOO_LARGE'
          )
        hash?.update(chunk)
        yield chunk
      }
      // Omit the closing multipart boundary if the file changed after the digest check.
      if (hash && hash.digest('hex') !== expectedDigest)
        throw new TeamApiError('invalid-response', 'The upload file changed.')
    } else {
      if (file.bytes.length > limit)
        throw new TeamApiError(
          'server-error',
          'The upload exceeds its limit.',
          413,
          'ASSET_TOO_LARGE'
        )
      for (let offset = 0; offset < file.bytes.length; offset += 256 * 1024) {
        signal.throwIfAborted()
        yield file.bytes.subarray(offset, offset + 256 * 1024)
      }
    }
    signal.throwIfAborted()
    yield Buffer.from(`\r\n--${boundary}--\r\n`)
  }
  return {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: Readable.toWeb(Readable.from(chunks())) as unknown as BodyInit,
    duplex: 'half'
  } as RequestInit
}

type LiteratureHttpRequest = {
  path: string
  init: (signal: AbortSignal) => RequestInit
  upload?: boolean
}

// Send only API fields to keep desktop connection details local.
function literatureHttpRequest(input: TeamLiteratureApiRequest): LiteratureHttpRequest {
  const json = (path: string, method: string, body?: object): LiteratureHttpRequest => ({
    path,
    init: () => ({
      method,
      ...(body && {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
    })
  })
  const multipart = (
    fields: Parameters<typeof literatureMultipart>[0],
    file: LiteratureFile,
    filename: string,
    expectedDigest?: string
  ): LiteratureHttpRequest => ({
    path: '/assets',
    init: (signal: AbortSignal) =>
      literatureMultipart(fields, file, filename, signal, expectedDigest),
    upload: true
  })
  switch (input.action) {
    case 'summary':
      return json('/summary', 'GET')
    case 'list': {
      const q = input.query
      const params = new URLSearchParams()
      for (const [name, value] of Object.entries({
        q: q.q,
        collection_id: q.collectionId,
        year_from: q.yearFrom,
        year_to: q.yearTo,
        item_type: q.itemType,
        has_pdf: q.hasPdf,
        reading_status: q.readingStatus,
        status: q.status,
        sort: q.sort,
        order: q.order,
        page: q.page,
        page_size: q.pageSize
      })) {
        if (value !== undefined) params.set(name, String(value))
      }
      return json('/items?' + params, 'GET')
    }
    case 'get':
      return json('/items/' + encodeURIComponent(input.itemId), 'GET')
    case 'lookup':
      return json('/items/lookup', 'POST', { identifiers: input.identifiers })
    case 'create':
      return json('/items', 'POST', {
        item: input.item,
        sources: input.sources,
        client_request_id: input.clientRequestId,
        duplicate_policy: input.duplicatePolicy
      })
    case 'patch':
      return json('/items/' + encodeURIComponent(input.itemId), 'PATCH', {
        item: input.item,
        sources: input.sources,
        expected_metadata_revision: input.expectedMetadataRevision,
        publication_check: input.publicationCheck,
        journal_binding: input.journalBinding,
        overview: input.overview,
        status: input.status,
        user_state: input.userState && {
          reading_status: input.userState.readingStatus,
          rating: input.userState.rating,
          personal_note: input.userState.personalNote
        }
      })
    case 'delete':
      return json(
        '/items/' + encodeURIComponent(input.itemId) + (input.permanent ? '?permanent=true' : ''),
        'DELETE'
      )
    case 'createCollection':
      return json('/collections', 'POST', {
        name: input.name,
        description: input.description,
        parent_id: input.parentId
      })
    case 'patchCollection':
      return json('/collections/' + encodeURIComponent(input.collectionId), 'PATCH', {
        name: input.name,
        description: input.description,
        parent_id: input.parentId,
        expected_revision: input.expectedRevision,
        add_item_ids: input.addItemIds,
        remove_item_ids: input.removeItemIds
      })
    case 'deleteCollection':
      return json('/collections/' + encodeURIComponent(input.collectionId), 'DELETE')
    case 'uploadAttachment': {
      const fields = { kind: 'attachment' as const, ...input.fields }
      if (!input.file) return { ...json('/assets', 'POST', fields), upload: true }
      const { sha256, provenance, ...multipartFields } = fields
      return multipart(
        { ...multipartFields, provenance: provenance && JSON.stringify(provenance) },
        input.file,
        input.fields.filename,
        sha256
      )
    }
    case 'publishJournalDataset':
      return multipart(
        {
          kind: 'journal',
          expected_revision: input.expectedRevision
        },
        input.file,
        input.filename
      )
    case 'publishCitationStyle':
      return 'file' in input
        ? multipart({ kind: 'style', replace: input.replace }, input.file, input.filename)
        : {
            ...json('/assets', 'POST', {
              kind: 'style',
              content: input.content,
              replace: input.replace
            }),
            upload: true
          }
    case 'downloadBlob':
    case 'downloadStyle':
      return json(
        '/downloads?' +
          new URLSearchParams({
            kind: input.action === 'downloadStyle' ? 'style' : input.kind,
            id: input.id
          }),
        'GET'
      )
    case 'deleteAsset':
      return json('/assets/' + input.kind + '/' + encodeURIComponent(input.id), 'DELETE')
  }
}

const CLIENT_UPLOAD_ID_REGEX = /^[A-Za-z0-9._:-]{8,64}$/
const UPLOAD_PROGRESS_THROTTLE_MS = 100

const sanitizeMultipartFilename = (filename: string): string => {
  const cleaned = filename.replace(/["\\\r\n\0]/g, '').trim()
  if (!cleaned) return 'session.science'
  return /\.science$/i.test(cleaned) ? cleaned : `${cleaned}.science`
}

const createCaseMultipartBody = (
  input: UploadTeamCaseInput,
  metadata: { name: string; description: string },
  fileSize: number,
  signal: AbortSignal
): { boundary: string; body: ReadableStream<Uint8Array> } => {
  const boundary = `----OpenScienceBoundary${randomUUID().replace(/-/g, '')}`
  const safeFilename = sanitizeMultipartFilename(input.filename)
  const fields: Array<[string, string]> = [
    ['name', metadata.name],
    ...(metadata.description ? [['description', metadata.description] as [string, string]] : []),
    ['client_upload_id', input.clientUploadId]
  ]
  const preambleText =
    fields
      .map(
        ([fieldName, fieldValue]) =>
          `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"\r\n\r\n${fieldValue}\r\n`
      )
      .join('') +
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeFilename}"\r\nContent-Type: application/octet-stream\r\n\r\n`
  const preamble = Buffer.from(preambleText, 'utf8')
  const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')

  const iterator = (async function* (): AsyncGenerator<Uint8Array> {
    if (signal.aborted) throw new TeamApiError('cancelled', 'The team request was cancelled.')
    const fileStream = createReadStream(input.archivePath, {
      highWaterMark: 256 * 1024
    })
    const onAbort = (): void => {
      fileStream.destroy()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    let completedBytes = 0
    let lastProgressAt = 0
    input.onProgress?.(0, fileSize)
    try {
      yield preamble
      for await (const rawChunk of fileStream) {
        if (signal.aborted) throw new TeamApiError('cancelled', 'The team request was cancelled.')
        const chunk = rawChunk as Uint8Array
        completedBytes = Math.min(fileSize, completedBytes + chunk.byteLength)
        const now = Date.now()
        if (completedBytes >= fileSize || now - lastProgressAt >= UPLOAD_PROGRESS_THROTTLE_MS) {
          lastProgressAt = now
          if (!signal.aborted) input.onProgress?.(completedBytes, fileSize)
        }
        yield chunk
      }
      if (signal.aborted) throw new TeamApiError('cancelled', 'The team request was cancelled.')
      yield epilogue
    } finally {
      signal.removeEventListener('abort', onAbort)
      fileStream.destroy()
    }
  })()

  return {
    boundary,
    body: Readable.toWeb(Readable.from(iterator)) as unknown as ReadableStream<Uint8Array>
  }
}

export type TeamTokenResponse = Readonly<{
  accessToken: string
  refreshToken: string
  expiresIn: number
  tokenExpiresAt: number
  sessionExpiresAt?: string
}>

export type RegisterLoginAttemptInput = Readonly<{
  serverUrl: string
  redirectUri: string
  state: string
  codeChallenge: string
  installationId: string
  deviceName?: string
  deviceInfo?: TeamDeviceInfo
  signal?: AbortSignal
}>

export type ExchangeCodeInput = Readonly<{
  serverUrl: string
  code: string
  redirectUri: string
  codeVerifier: string
  signal?: AbortSignal
}>

const withDeadline = async <T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
  parent?: AbortSignal
): Promise<T> => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(timeoutMessage)), timeoutMs)
  timer.unref?.()
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal
  try {
    return await work(signal)
  } catch (error) {
    if (parent?.aborted) throw new TeamApiError('cancelled', 'The team request was cancelled.')
    if (controller.signal.aborted) throw new TeamApiError('timeout', timeoutMessage)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const readTeamProtocols = (model: Record<string, unknown>): string[] => {
  // Older servers may omit the declaration or send the legacy field and protocol names.
  if (!Object.hasOwn(model, 'protocols') && !Object.hasOwn(model, 'protocol')) {
    return ['chat-completions']
  }
  const protocols = Array.isArray(model.protocols) ? model.protocols : []
  return [
    ...new Set(
      [...protocols, model.protocol]
        .filter((value): value is string => typeof value === 'string')
        .map((value) => {
          const protocol = value.trim().toLowerCase()
          switch (protocol) {
            case 'openai':
              return 'chat-completions'
            case 'openai-response':
              return 'responses'
            case 'anthropic':
              return 'messages'
            default:
              return protocol
          }
        })
        .filter(Boolean)
    )
  ]
}

const parseRetryAfterMs = (rawHeader: string | null, nowMs: number): number | undefined => {
  if (!rawHeader) return undefined
  const value = rawHeader.trim()
  if (!value) return undefined
  if (/^[0-9]+$/u.test(value)) {
    const seconds = Number.parseInt(value, 10)
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(300_000, Math.max(1_000, seconds * 1_000))
    }
  }
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) return undefined
  const delta = timestamp - nowMs
  return Math.min(300_000, Math.max(1_000, delta))
}

const errorCodeFrom = (status: number, body: unknown): { code: TeamErrorCode; reason?: string } => {
  const record = isRecord(body) ? body : {}
  const errorValue = record.error
  const errorRecord = isRecord(errorValue) ? errorValue : undefined
  const oauthError = typeof errorValue === 'string' ? errorValue : undefined
  const rawReason =
    typeof record.reason === 'string'
      ? record.reason
      : typeof errorRecord?.code === 'string'
        ? errorRecord.code
        : typeof record.code === 'string'
          ? record.code
          : undefined
  const description =
    typeof record.error_description === 'string'
      ? record.error_description
      : typeof errorRecord?.message === 'string'
        ? errorRecord.message
        : undefined
  const reason = rawReason?.toUpperCase()

  if (reason === 'LICENSE_INACTIVE') return { code: 'license-inactive', reason }
  if (reason === 'SEAT_REQUIRED') return { code: 'seat-required', reason }
  if (reason === 'ORG_INACTIVE') return { code: 'org-inactive', reason }
  if (reason === 'ACCOUNT_DISABLED') return { code: 'account-disabled', reason }
  if (oauthError === 'invalid_grant' || oauthError === 'invalid_client') {
    return { code: 'unauthorized', reason }
  }
  const deviceLimitText = `${oauthError ?? ''} ${description ?? ''}`.toLowerCase()
  if (deviceLimitText.includes('device limit')) return { code: 'device-limit', reason }
  if (status === 401) return { code: 'unauthorized', reason }
  if (status === 408) return { code: 'timeout', reason }
  if (status === 429) return { code: 'rate-limited', reason }
  if (status >= 500) return { code: 'server-error', reason }
  return { code: 'server-error', reason }
}

export class TeamApi {
  private readonly fetch: FetchLike
  private readonly now: () => number
  private readonly caseUploadTimeoutMs: number

  constructor(options: TeamApiOptions = {}) {
    const baseFetch = options.fetch ?? (netFetchStandard as unknown as FetchLike)
    // Never send Chromium cookies or let Electron net.fetch silently follow 3xx redirects with Bearer auth.
    this.fetch = (input, init) =>
      baseFetch(input, {
        ...init,
        credentials: 'omit',
        redirect: 'error'
      })
    this.now = options.now ?? Date.now
    this.caseUploadTimeoutMs =
      options.caseUploadTimeoutMs ?? TEAM_RESOURCE_LIMITS.caseUploadTimeoutMs
  }

  async registerLoginAttempt(input: RegisterLoginAttemptInput): Promise<{
    requestId: string
    authorizationUrl: string
    expiresAt: number
  }> {
    const body = await this.request(
      `${input.serverUrl}/api/auth/login-attempts`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: TEAM_CLIENT_ID,
          redirect_uri: input.redirectUri,
          state: input.state,
          code_challenge: input.codeChallenge,
          code_challenge_method: 'S256',
          installation_id: input.installationId,
          ...(input.deviceName ? { device_name: input.deviceName } : {}),
          ...(input.deviceInfo ? { device_info: input.deviceInfo } : {})
        })
      },
      TEAM_RESOURCE_LIMITS.loginAttemptTimeoutMs,
      { signal: input.signal }
    )
    if (
      typeof body.request_id !== 'string' ||
      typeof body.authorization_url !== 'string' ||
      typeof body.expires_at !== 'string' ||
      Number.isNaN(Date.parse(body.expires_at))
    ) {
      throw new TeamApiError('invalid-response', 'team returned an invalid sign-in challenge.')
    }
    return {
      requestId: body.request_id,
      authorizationUrl: body.authorization_url,
      expiresAt: Date.parse(body.expires_at)
    }
  }

  async exchangeCode(input: ExchangeCodeInput): Promise<TeamTokenResponse> {
    const body = await this.request(
      `${input.serverUrl}/oauth/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: TEAM_CLIENT_ID,
          code: input.code,
          redirect_uri: input.redirectUri,
          code_verifier: input.codeVerifier
        }).toString()
      },
      TEAM_RESOURCE_LIMITS.tokenTimeoutMs,
      { signal: input.signal }
    )
    return this.readTokenResponse(body)
  }

  async refreshToken(serverUrl: string, refreshToken: string): Promise<TeamTokenResponse> {
    const body = await this.request(
      `${serverUrl}/oauth/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: TEAM_CLIENT_ID,
          refresh_token: refreshToken
        }).toString()
      },
      TEAM_RESOURCE_LIMITS.tokenTimeoutMs
    )
    return this.readTokenResponse(body)
  }

  // Public reachability probe used by "Test connection" before sign-in. It does not authenticate and
  // returns no user or model data.
  async clientBootstrap(serverUrl: string): Promise<void> {
    const body = await this.request(
      `${serverUrl}/api/client/bootstrap`,
      { method: 'GET' },
      TEAM_RESOURCE_LIMITS.bootstrapTimeoutMs
    )
    if (body.service !== 'open-science-lab' || typeof body.protocol_version !== 'string') {
      throw new TeamApiError(
        'invalid-response',
        'The address did not return an Open-Science team service identity.'
      )
    }
  }

  async usage(serverUrl: string, accessToken: string): Promise<TeamUsage> {
    const body = await this.request(
      `${serverUrl}/api/me/usage`,
      { method: 'GET', headers: { authorization: `Bearer ${accessToken}` } },
      TEAM_RESOURCE_LIMITS.usageTimeoutMs
    )
    const usage = readTeamUsage(body)
    if (!usage) throw new TeamApiError('invalid-response', 'team returned invalid usage data.')
    return usage
  }

  async callMilliPoints(
    serverUrl: string,
    accessToken: string,
    requestId: string,
    signal?: AbortSignal
  ): Promise<number | undefined> {
    if (!isTeamUsageRequestId(requestId)) return undefined
    const body = await this.request(
      `${serverUrl}/api/me/usage/records/${requestId}`,
      { method: 'GET', headers: { authorization: `Bearer ${accessToken}` } },
      TEAM_RESOURCE_LIMITS.usageTimeoutMs,
      { signal }
    ).catch((error: unknown) => {
      if (error instanceof TeamApiError && error.status === 404) return undefined
      throw error
    })
    const record = body?.record
    if (
      !isRecord(record) ||
      record.id !== requestId ||
      record.status !== 'settled' ||
      record.needs_reconcile !== false ||
      typeof record.billed_mp !== 'number' ||
      !Number.isSafeInteger(record.billed_mp) ||
      record.billed_mp < 0
    ) {
      return undefined
    }
    return record.billed_mp
  }

  async logout(serverUrl: string, accessToken: string): Promise<void> {
    await this.request(
      `${serverUrl}/api/me/logout`,
      { method: 'POST', headers: { authorization: `Bearer ${accessToken}` } },
      TEAM_RESOURCE_LIMITS.logoutTimeoutMs,
      { allowEmpty: true }
    )
  }

  async bootstrap(serverUrl: string, accessToken: string): Promise<TeamBootstrap> {
    const body = await this.request(
      `${serverUrl}/api/me/bootstrap`,
      { method: 'GET', headers: { authorization: `Bearer ${accessToken}` } },
      TEAM_RESOURCE_LIMITS.bootstrapTimeoutMs
    )
    const user = isRecord(body.user) ? body.user : undefined
    const device = isRecord(body.device) ? body.device : undefined
    if (typeof user?.id !== 'string' || !user.id.trim() || typeof device?.id !== 'string') {
      throw new TeamApiError('invalid-response', 'team returned an invalid bootstrap response.')
    }
    const models: TeamBootstrapModel[] = Array.isArray(body.models)
      ? body.models.flatMap((candidate): TeamBootstrapModel[] => {
          if (!isRecord(candidate) || typeof candidate.id !== 'string') return []
          const pricing = isRecord(candidate.pricing) ? candidate.pricing : undefined
          const multiplier = pricing?.display_multiplier
          return [
            {
              id: candidate.id,
              ...(typeof candidate.name === 'string' ? { name: candidate.name } : {}),
              protocols: readTeamProtocols(candidate),
              ...(typeof candidate.streaming === 'boolean'
                ? { streaming: candidate.streaming }
                : {}),
              ...(typeof candidate.enabled === 'boolean' ? { enabled: candidate.enabled } : {}),
              ...(typeof candidate.available === 'boolean'
                ? { available: candidate.available }
                : {}),
              ...(isRecord(candidate.capabilities) ? { capabilities: candidate.capabilities } : {}),
              ...(typeof multiplier === 'number' && Number.isFinite(multiplier) && multiplier >= 0
                ? { pricing: { multiplier, free: pricing?.free === true } }
                : {})
            }
          ]
        })
      : []
    return {
      user: {
        id: user.id,
        ...(typeof user.display_name === 'string' ? { display_name: user.display_name } : {}),
        ...(typeof user.org_id === 'string' ? { org_id: user.org_id } : {})
      },
      device: {
        id: device.id,
        ...(typeof device.name === 'string' ? { name: device.name } : {})
      },
      models,
      ...(typeof body.default_model_id === 'string' || body.default_model_id === null
        ? { default_model_id: body.default_model_id }
        : {}),
      ...(typeof body.model_base_url === 'string' ? { model_base_url: body.model_base_url } : {})
    }
  }

  private readTokenResponse(body: Record<string, unknown>): TeamTokenResponse {
    if (
      typeof body.access_token !== 'string' ||
      !body.access_token ||
      typeof body.refresh_token !== 'string' ||
      !body.refresh_token
    ) {
      throw new TeamApiError('invalid-response', 'team returned an invalid token response.')
    }
    const expiresIn =
      typeof body.expires_in === 'number' && Number.isFinite(body.expires_in)
        ? Math.max(1, body.expires_in)
        : 900
    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      expiresIn,
      tokenExpiresAt: this.now() + expiresIn * 1000,
      ...(typeof body.session_expires_at === 'string'
        ? { sessionExpiresAt: body.session_expires_at }
        : {})
    }
  }

  async listCases(
    serverUrl: string,
    accessToken: string,
    query: { q?: string; page?: number; pageSize?: number } = {},
    signal?: AbortSignal
  ): Promise<TeamCasesPage> {
    const url = new URL(`${serverUrl}/api/cases`)
    const normalizedQuery = normalizeTeamCaseSearchQuery(query.q)
    if (normalizedQuery) {
      if (normalizedQuery.includes('\0')) {
        throw new TeamApiError('invalid-response', 'Search query must not contain NUL characters.')
      }
      if (Array.from(normalizedQuery).length > TEAM_CASE_MAX_QUERY_LENGTH) {
        throw new TeamApiError('invalid-response', 'Search query exceeds maximum length.')
      }
      url.searchParams.set('q', normalizedQuery)
    }
    const page =
      typeof query.page === 'number' && Number.isInteger(query.page) && query.page >= 1
        ? query.page
        : 1
    const pageSize =
      typeof query.pageSize === 'number' &&
      Number.isInteger(query.pageSize) &&
      query.pageSize >= 1 &&
      query.pageSize <= TEAM_CASE_MAX_PAGE_SIZE
        ? query.pageSize
        : TEAM_CASE_DEFAULT_PAGE_SIZE
    url.searchParams.set('page', String(page))
    url.searchParams.set('page_size', String(pageSize))
    const body = await this.request(
      url.toString(),
      { method: 'GET', headers: { authorization: `Bearer ${accessToken}` } },
      TEAM_RESOURCE_LIMITS.bootstrapTimeoutMs,
      { signal, maxResponseBytes: Math.max(TEAM_RESOURCE_LIMITS.maxResponseBytes, 1024 * 1024) }
    )
    const parsed = parseTeamCasesPage(body)
    if (!parsed) {
      throw new TeamApiError('invalid-response', 'team returned invalid team cases data.')
    }
    return parsed
  }

  async getCase(
    serverUrl: string,
    accessToken: string,
    caseId: string,
    signal?: AbortSignal
  ): Promise<TeamCaseDetail> {
    if (!isValidTeamCaseId(caseId)) {
      throw new TeamApiError('invalid-response', 'Invalid team case identifier.')
    }
    const body = await this.request(
      `${serverUrl}/api/cases/${encodeURIComponent(caseId)}`,
      { method: 'GET', headers: { authorization: `Bearer ${accessToken}` } },
      TEAM_RESOURCE_LIMITS.bootstrapTimeoutMs,
      { signal }
    )
    const parsed = parseTeamCaseDetailResponse(body)
    if (!parsed) {
      throw new TeamApiError('invalid-response', 'team returned invalid team case details.')
    }
    return parsed
  }

  async getCaseDownload(
    serverUrl: string,
    accessToken: string,
    caseId: string,
    signal?: AbortSignal
  ): Promise<TeamCaseDownloadTicket> {
    if (!isValidTeamCaseId(caseId)) {
      throw new TeamApiError('invalid-response', 'Invalid team case identifier.')
    }
    const body = await this.request(
      `${serverUrl}/api/cases/${encodeURIComponent(caseId)}/download`,
      { method: 'GET', headers: { authorization: `Bearer ${accessToken}` } },
      TEAM_RESOURCE_LIMITS.usageTimeoutMs,
      { signal }
    )
    const parsed = parseTeamCaseDownloadTicket(body)
    if (!parsed) {
      throw new TeamApiError(
        'invalid-response',
        'team returned an invalid team case download ticket.'
      )
    }
    return parsed
  }

  async uploadCase(
    serverUrl: string,
    accessToken: string,
    input: UploadTeamCaseInput,
    signal?: AbortSignal
  ): Promise<TeamCaseDetail> {
    if (!CLIENT_UPLOAD_ID_REGEX.test(input.clientUploadId)) {
      throw new TeamApiError('invalid-response', 'Invalid team case upload identifier.')
    }
    const parsedMeta = teamCaseUploadMetadataSchema.safeParse({
      name: input.name,
      description: input.description ?? ''
    })
    if (!parsedMeta.success) {
      throw new TeamApiError(
        'invalid-response',
        parsedMeta.error.issues[0]?.message ?? 'Invalid team case metadata.',
        400,
        'INVALID_REQUEST'
      )
    }
    const fileStats = await stat(input.archivePath).catch(() => null)
    if (!fileStats || !fileStats.isFile() || fileStats.size <= 0) {
      throw new TeamApiError(
        'invalid-response',
        'The packaged session archive could not be read.',
        400,
        'PACKAGE_INVALID'
      )
    }

    const body = await this.executeRequest(
      `${serverUrl}/api/cases`,
      (requestSignal) => {
        const { boundary, body: multipartBody } = createCaseMultipartBody(
          input,
          parsedMeta.data,
          fileStats.size,
          requestSignal
        )
        return {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'content-type': `multipart/form-data; boundary=${boundary}`
          },
          body: multipartBody as unknown as BodyInit,
          duplex: 'half'
        } as RequestInit
      },
      this.caseUploadTimeoutMs,
      {
        signal,
        timeoutMessage: 'Uploading the team case timed out.'
      }
    )
    const parsed = parseTeamCaseDetailResponse(body)
    if (!parsed) {
      throw new TeamApiError('invalid-response', 'team returned invalid team case details.')
    }
    return parsed
  }

  async teamSkill(
    serverUrl: string,
    accessToken: string,
    input: TeamSkillApiRequest,
    signal: AbortSignal
  ): Promise<Record<string, unknown>> {
    const url = new URL(
      serverUrl + (input.kind === 'categories' ? '/api/dictionaries/skill_category' : '/api/skills')
    )
    const headers = { authorization: `Bearer ${accessToken}` }
    if (input.kind === 'publish') {
      if (input.id) url.pathname += '/' + encodeURIComponent(input.id)
      return this.executeRequest(
        url.href,
        (requestSignal) => {
          const boundary = '----OpenScienceBoundary' + randomUUID().replaceAll('-', '')
          const preamble =
            Object.entries(input.fields)
              .map(
                ([name, value]) =>
                  `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
              )
              .join('') +
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="skill.zip"\r\nContent-Type: application/zip\r\n\r\n`
          const iterator = (async function* (): AsyncGenerator<Uint8Array> {
            requestSignal.throwIfAborted()
            yield Buffer.from(preamble)
            const total = input.archive.length
            let lastProgressAt = 0
            for (let sent = 0; sent < total;) {
              requestSignal.throwIfAborted()
              const end = Math.min(sent + 256 * 1024, total)
              yield input.archive.subarray(sent, end)
              sent = end
              const now = Date.now()
              if (sent === total || now - lastProgressAt >= UPLOAD_PROGRESS_THROTTLE_MS) {
                input.onProgress(sent, total)
                lastProgressAt = now
              }
            }
            requestSignal.throwIfAborted()
            yield Buffer.from(`\r\n--${boundary}--\r\n`)
          })()
          const body = Readable.toWeb(
            Readable.from(iterator)
          ) as unknown as ReadableStream<Uint8Array>
          return {
            method: input.id ? 'PUT' : 'POST',
            headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
            body: body as unknown as BodyInit,
            duplex: 'half'
          } as RequestInit
        },
        5 * 60_000,
        { signal }
      )
    }
    if (input.kind === 'list') {
      for (const [key, value] of Object.entries(input.filters)) {
        if (value) url.searchParams.set(key, String(value))
      }
    }
    if (input.kind === 'detail' || input.kind === 'ticket') {
      url.pathname += '/' + encodeURIComponent(input.id)
      if (input.kind === 'ticket') url.pathname += '/download'
    }
    if (input.kind === 'lookup') {
      url.pathname += '/lookup'
      return this.request(
        url.href,
        {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ ids: input.ids })
        },
        TEAM_RESOURCE_LIMITS.bootstrapTimeoutMs,
        { signal }
      )
    }
    return this.request(
      url.href,
      { method: 'GET', headers },
      TEAM_RESOURCE_LIMITS.bootstrapTimeoutMs,
      { signal }
    )
  }

  async teamLiterature<Request extends TeamLiteratureApiRequest>(
    serverUrl: string,
    accessToken: string,
    input: Request,
    signal: AbortSignal
  ): Promise<TeamLiteratureWireResponse[Request['action']]> {
    const { path, init, upload } = literatureHttpRequest(input)
    const body = await this.executeRequest(
      serverUrl + '/api/literature' + path,
      (requestSignal) => {
        const request = init(requestSignal)
        const headers = new Headers(request.headers)
        headers.set('authorization', `Bearer ${accessToken}`)
        return { ...request, headers }
      },
      upload ? 5 * 60_000 : TEAM_RESOURCE_LIMITS.bootstrapTimeoutMs,
      {
        allowEmpty:
          input.action === 'delete' ||
          input.action === 'deleteAsset' ||
          input.action === 'deleteCollection',
        maxResponseBytes: 16 * 1024 * 1024,
        signal
      }
    )
    const parsed = teamLiteratureWireResponses[input.action].safeParse(body)
    if (!parsed.success)
      throw new TeamApiError('invalid-response', 'The team literature response is invalid.')
    return parsed.data as TeamLiteratureWireResponse[Request['action']]
  }

  async syncTeamNotifications(
    serverUrl: string,
    accessToken: string,
    signal?: AbortSignal
  ): Promise<TeamSyncResponse> {
    const body = await this.request(
      `${serverUrl}/api/me/sync`,
      {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}` }
      },
      TEAM_RESOURCE_LIMITS.syncTimeoutMs,
      { signal }
    )
    const parsed = teamSyncResponseSchema.safeParse(body)
    if (!parsed.success) {
      throw new TeamApiError('invalid-response', 'The team sync response is invalid.')
    }
    return parsed.data
  }

  async syncTeamNotificationsConditional(
    serverUrl: string,
    accessToken: string,
    options: { ifNoneMatch?: string; signal?: AbortSignal } = {}
  ): Promise<TeamConditionalSyncResult> {
    return withDeadline(
      async (signal) => {
        if (signal.aborted) {
          throw new TeamApiError('cancelled', 'The team request was cancelled.')
        }
        const headers: Record<string, string> = { authorization: `Bearer ${accessToken}` }
        if (options.ifNoneMatch) {
          headers['if-none-match'] = options.ifNoneMatch
        }
        let response: Response
        try {
          response = await fetchProviderRequest(this.fetch, `${serverUrl}/api/me/sync`, {
            method: 'GET',
            headers,
            signal
          })
        } catch (error) {
          if (error instanceof TeamApiError) throw error
          if (error instanceof Error && error.cause instanceof TeamApiError) throw error.cause
          if (error instanceof TypeError && /redirect/i.test(error.message)) {
            throw new TeamApiError(
              'server-error',
              'The team server returned an unexpected redirect.'
            )
          }
          throw new TeamApiError('network', 'The team server could not be reached.')
        }
        if (response.status === 304) {
          await response.body?.cancel()
          const nextEtag = response.headers.get('etag') ?? options.ifNoneMatch
          return {
            notModified: true,
            ...(nextEtag ? { etag: nextEtag } : {})
          }
        }
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel()
          throw new TeamApiError('server-error', 'The team server returned an unexpected redirect.')
        }
        let text: string
        try {
          text = await readBoundedResponseText(
            response,
            TEAM_RESOURCE_LIMITS.maxResponseBytes,
            'team response',
            undefined,
            signal
          )
        } catch {
          if (signal.aborted) {
            throw new TeamApiError('timeout', 'The team server did not respond in time.')
          }
          throw new TeamApiError('invalid-response', 'team returned an unreadable response.')
        }
        if (!response.ok) {
          let parsedErr: unknown
          try {
            parsedErr = text ? JSON.parse(text) : undefined
          } catch {
            parsedErr = undefined
          }
          const { code, reason } = errorCodeFrom(response.status, parsedErr)
          const retryAfterMs =
            response.status === 429
              ? parseRetryAfterMs(response.headers.get('retry-after'), this.now())
              : undefined
          throw new TeamApiError(
            code,
            'The team request failed.',
            response.status,
            reason,
            undefined,
            retryAfterMs
          )
        }
        let rawJson: unknown
        try {
          rawJson = JSON.parse(text)
        } catch {
          throw new TeamApiError('invalid-response', 'team returned an invalid response.')
        }
        const parsed = teamSyncResponseSchema.safeParse(rawJson)
        if (!parsed.success) {
          throw new TeamApiError('invalid-response', 'The team sync response is invalid.')
        }
        const nextEtag = response.headers.get('etag') ?? undefined
        return {
          notModified: false,
          sync: parsed.data,
          ...(nextEtag ? { etag: nextEtag } : {})
        }
      },
      TEAM_RESOURCE_LIMITS.syncTimeoutMs,
      'The team request timed out.',
      options.signal
    )
  }

  async streamTeamNotifications(
    serverUrl: string,
    accessToken: string,
    handlers: TeamSyncStreamHandlers,
    signal: AbortSignal
  ): Promise<void> {
    if (signal.aborted) {
      throw new TeamApiError('cancelled', 'The team stream was cancelled.')
    }
    const watchdogController = new AbortController()
    const streamSignal = AbortSignal.any([signal, watchdogController.signal])
    let inactivityTimer: ReturnType<typeof setTimeout> | undefined
    const armWatchdog = (): void => {
      if (inactivityTimer !== undefined) clearTimeout(inactivityTimer)
      inactivityTimer = setTimeout(() => {
        watchdogController.abort()
      }, SSE_INACTIVITY_TIMEOUT_MS)
    }
    const clearWatchdog = (): void => {
      if (inactivityTimer !== undefined) {
        clearTimeout(inactivityTimer)
        inactivityTimer = undefined
      }
    }

    armWatchdog()
    try {
      let response: Response
      try {
        response = await fetchProviderRequest(this.fetch, `${serverUrl}/api/me/sync/stream`, {
          method: 'GET',
          headers: {
            authorization: `Bearer ${accessToken}`,
            accept: 'text/event-stream'
          },
          signal: streamSignal
        })
      } catch (error) {
        if (signal.aborted) {
          throw new TeamApiError('cancelled', 'The team stream was cancelled.')
        }
        if (watchdogController.signal.aborted) {
          throw new TeamApiError('timeout', 'The team sync stream timed out.')
        }
        if (error instanceof TeamApiError) throw error
        if (error instanceof Error && error.cause instanceof TeamApiError) throw error.cause
        throw new TeamApiError('network', 'The team sync stream could not be reached.')
      }

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel()
        throw new TeamApiError('server-error', 'The team server returned an unexpected redirect.')
      }
      if (!response.ok) {
        let text = ''
        try {
          text = await readBoundedResponseText(
            response,
            TEAM_RESOURCE_LIMITS.maxResponseBytes,
            'team stream error',
            undefined,
            streamSignal
          )
        } catch {
          text = ''
        }
        let parsedErr: unknown
        try {
          parsedErr = text ? JSON.parse(text) : undefined
        } catch {
          parsedErr = undefined
        }
        const { code, reason } = errorCodeFrom(response.status, parsedErr)
        const retryAfterMs =
          response.status === 429
            ? parseRetryAfterMs(response.headers.get('retry-after'), this.now())
            : undefined
        throw new TeamApiError(
          code,
          'The team sync stream failed.',
          response.status,
          reason,
          undefined,
          retryAfterMs
        )
      }

      const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
      if (!contentType.includes('text/event-stream') || !response.body) {
        await response.body?.cancel()
        throw new TeamApiError(
          'invalid-response',
          'The team sync stream did not return an event-stream response.'
        )
      }

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let currentEvent = ''

      const processLine = (line: string): void => {
        if (line === '') {
          if (currentEvent === 'ready') {
            handlers.onReady()
          } else if (currentEvent === 'sync') {
            handlers.onSync()
          }
          currentEvent = ''
          return
        }
        if (line.startsWith(':')) {
          return
        }
        const colonIdx = line.indexOf(':')
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx)
        let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1)
        if (value.startsWith(' ')) value = value.slice(1)
        if (field === 'event') {
          currentEvent = value.trim()
        }
      }

      try {
        while (true) {
          armWatchdog()
          const { done, value } = await reader.read()
          if (done) break
          armWatchdog()
          buffer += decoder.decode(value, { stream: true })
          if (buffer.length > SSE_MAX_LINE_BUFFER_CHARS) {
            throw new TeamApiError('invalid-response', 'The team sync stream frame is oversized.')
          }
          let start = 0
          for (let i = 0; i < buffer.length; i += 1) {
            const ch = buffer.charCodeAt(i)
            if (ch === 10 || ch === 13) {
              if (ch === 13 && i + 1 === buffer.length) break
              processLine(buffer.slice(start, i))
              if (ch === 13 && buffer.charCodeAt(i + 1) === 10) {
                i += 1
              }
              start = i + 1
            }
          }
          if (start > 0) {
            buffer = buffer.slice(start)
          }
        }
        buffer += decoder.decode()
        if (buffer.length > 0) {
          processLine(buffer.replace(/\r?\n$/, ''))
          processLine('')
        }
      } catch (error) {
        await reader.cancel().catch(() => undefined)
        if (signal.aborted) {
          throw new TeamApiError('cancelled', 'The team stream was cancelled.')
        }
        if (watchdogController.signal.aborted) {
          throw new TeamApiError('timeout', 'The team sync stream timed out.')
        }
        if (error instanceof TeamApiError) throw error
        throw new TeamApiError('network', 'The team sync stream closed unexpectedly.')
      }
    } finally {
      clearWatchdog()
    }
  }

  async listTeamAnnouncements(
    serverUrl: string,
    accessToken: string,
    options: { limit?: number; cursor?: string } = {},
    signal?: AbortSignal
  ): Promise<TeamAnnouncementListResponse> {
    const query = new URLSearchParams()
    if (options.limit !== undefined) query.set('limit', String(options.limit))
    if (options.cursor) query.set('cursor', options.cursor)
    const suffix = query.toString() ? `?${query.toString()}` : ''
    const body = await this.request(
      `${serverUrl}/api/me/announcements${suffix}`,
      {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}` }
      },
      TEAM_RESOURCE_LIMITS.syncTimeoutMs,
      { signal }
    )
    const parsed = teamAnnouncementListResponseSchema.safeParse(body)
    if (!parsed.success) {
      throw new TeamApiError('invalid-response', 'The team announcements response is invalid.')
    }
    return parsed.data
  }

  async getTeamAnnouncement(
    serverUrl: string,
    accessToken: string,
    id: string,
    signal?: AbortSignal
  ): Promise<TeamAnnouncementDetail> {
    const body = await this.request(
      `${serverUrl}/api/me/announcements/${encodeURIComponent(id)}`,
      {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}` }
      },
      TEAM_RESOURCE_LIMITS.syncTimeoutMs,
      { signal }
    )
    const parsed = teamAnnouncementDetailSchema.safeParse(body)
    if (!parsed.success) {
      throw new TeamApiError(
        'invalid-response',
        'The team announcement detail response is invalid.'
      )
    }
    return parsed.data
  }

  async markTeamAnnouncementRead(
    serverUrl: string,
    accessToken: string,
    id: string,
    signal?: AbortSignal
  ): Promise<TeamAnnouncementMarkReadResponse> {
    const body = await this.request(
      `${serverUrl}/api/me/announcements/${encodeURIComponent(id)}/read`,
      {
        method: 'PUT',
        headers: { authorization: `Bearer ${accessToken}` }
      },
      TEAM_RESOURCE_LIMITS.syncTimeoutMs,
      { signal }
    )
    const parsed = teamAnnouncementMarkReadResponseSchema.safeParse(body)
    if (!parsed.success) {
      throw new TeamApiError('invalid-response', 'The team announcement read response is invalid.')
    }
    return parsed.data
  }

  private async request(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    options: { allowEmpty?: boolean; signal?: AbortSignal; maxResponseBytes?: number } = {}
  ): Promise<Record<string, unknown>> {
    return this.executeRequest(url, () => init, timeoutMs, options)
  }

  private async executeRequest(
    url: string,
    buildInit: (signal: AbortSignal) => RequestInit,
    timeoutMs: number,
    options: {
      allowEmpty?: boolean
      signal?: AbortSignal
      maxResponseBytes?: number
      timeoutMessage?: string
    } = {}
  ): Promise<Record<string, unknown>> {
    return withDeadline(
      async (signal) => {
        if (signal.aborted) {
          throw new TeamApiError('cancelled', 'The team request was cancelled.')
        }
        let response: Response
        try {
          response = await fetchProviderRequest(this.fetch, url, { ...buildInit(signal), signal })
        } catch (error) {
          if (error instanceof TeamApiError) throw error
          if (error instanceof Error && error.cause instanceof TeamApiError) throw error.cause
          if (error instanceof TypeError && /redirect/i.test(error.message)) {
            throw new TeamApiError(
              'server-error',
              'The team server returned an unexpected redirect.'
            )
          }
          throw new TeamApiError('network', 'The team server could not be reached.')
        }
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel()
          throw new TeamApiError('server-error', 'The team server returned an unexpected redirect.')
        }
        let text: string
        try {
          text = await readBoundedResponseText(
            response,
            options.maxResponseBytes ?? TEAM_RESOURCE_LIMITS.maxResponseBytes,
            'team response',
            undefined,
            signal
          )
        } catch {
          if (signal.aborted)
            throw new TeamApiError(
              'timeout',
              options.timeoutMessage ?? 'The team server did not respond in time.'
            )
          throw new TeamApiError('invalid-response', 'team returned an unreadable response.')
        }
        if (!response.ok) {
          let parsed: unknown
          try {
            parsed = text ? JSON.parse(text) : undefined
          } catch {
            parsed = undefined
          }
          const { code, reason } = errorCodeFrom(response.status, parsed)
          let details: Record<string, unknown> | undefined =
            reason === 'SKILL_NAME_TAKEN' &&
            isRecord(parsed) &&
            isRecord(parsed.error) &&
            isRecord(parsed.error.details)
              ? {
                  owner_display_name: parsed.error.details.owner_display_name,
                  code: parsed.error.details.code
                }
              : undefined
          if (
            reason === 'REVISION_CONFLICT' &&
            response.status === 409 &&
            isRecord(parsed) &&
            isRecord(parsed.error)
          ) {
            const conflict = teamLiteratureConflictDetailSchema.safeParse(parsed.error.details)
            if (conflict.success) details = { ...conflict.data }
          }
          const retryAfterMs =
            response.status === 429
              ? parseRetryAfterMs(response.headers.get('retry-after'), this.now())
              : undefined
          throw new TeamApiError(
            code,
            'The team request failed.',
            response.status,
            reason,
            details,
            retryAfterMs
          )
        }
        if (!text && options.allowEmpty) return {}
        try {
          const parsed: unknown = JSON.parse(text)
          if (!isRecord(parsed)) throw new Error('not an object')
          return parsed
        } catch {
          throw new TeamApiError('invalid-response', 'team returned an invalid response.')
        }
      },
      timeoutMs,
      options.timeoutMessage ?? 'The team request timed out.',
      options.signal
    )
  }
}
