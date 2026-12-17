import type {
  TeamBootstrap,
  TeamCheckRequest,
  TeamErrorCode,
  TeamUsage,
  TeamView
} from '../../shared/team'
import {
  getTeamServerUrlError,
  isTeamUsageRecordRef,
  MAX_TEAM_TURN_RECORDS,
  teamModelSummaries,
  normalizeTeamServerUrl
} from '../../shared/team'
import { TEAM_PROVIDER_ID } from '../../shared/settings-runtime'
import { isCurrentInFlight } from '../../shared/in-flight-promise'

import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'

import type {
  ListTeamCasesQuery,
  TeamCaseDetail,
  TeamCaseDownloadTicket,
  TeamCasesPage
} from '../../shared/team-cases'
import {
  TeamApi,
  TeamApiError,
  type TeamLiteratureApiRequest,
  type UploadTeamCaseInput
} from './team-api'
import type { TeamLiteratureWireResponse } from '../../shared/team-literature'
import { teamUsageDeploymentKey } from './team-turn-receipts'
import { TeamCredentialStore, type TeamPreviousSelection } from './team-credential-store'
import { TeamOAuthController } from './team-oauth'
import { assertTeamModelCatalog, assertTeamServerUrlLength } from './team-resource-limits'
import { buildTeamProviderRecord } from './team-provider'
import { ProviderRuntimeProjectionOwner } from './provider-runtime-projection'
import type { SettingsRepository } from './repository'
import type { StoredProvider } from './types'
import type { TeamSignInChallenge } from '../../shared/team'

// Owns the optional Team connection: encrypted credentials, the strictly single-flight token refresh,
// the status state machine and the derived `builtin-lab` provider record. Every network call is
// bounded; failures only change this owner's status and never touch another provider or the app
// startup path.

export type TeamAccountOwnerOptions = {
  configRoot: string
  repository: SettingsRepository
  onChange?: () => void
  now?: () => number
  credentials?: TeamCredentialStore
  api?: TeamApi
  oauth?: TeamOAuthController
}

const toViewError = (error: unknown): { code: TeamErrorCode; message?: string } => {
  if (error instanceof TeamApiError) return { code: error.code, message: error.message }
  return { code: 'unknown', message: error instanceof Error ? error.message : undefined }
}

const isUnauthorized = (error: unknown): boolean =>
  error instanceof TeamApiError && (error.code === 'unauthorized' || error.code === 'expired')

const isTransientRefreshError = (error: unknown): error is TeamApiError => {
  if (!(error instanceof TeamApiError)) return false
  if (error.code === 'network' || error.code === 'timeout' || error.code === 'rate-limited') {
    return true
  }
  if (error.code === 'server-error') {
    return error.status === undefined || error.status >= 500
  }
  return false
}

const log = createLogger('team')
const CALL_POINTS_TTL_MS = 5 * 60_000
const MAX_CACHED_CALL_POINTS = 512

const hostOf = (value: string | undefined): string | undefined => {
  if (!value) return undefined
  try {
    return new URL(value).host
  } catch {
    return undefined
  }
}

class StaleTeamConnectionError extends Error {}

export class TeamAccountOwner {
  private readonly repository: SettingsRepository
  private readonly credentials: TeamCredentialStore
  private readonly api: TeamApi
  private readonly oauth: TeamOAuthController
  private readonly now: () => number
  private readonly onChange?: () => void
  private readonly viewListeners = new Set<() => void>()
  private readonly projection = new ProviderRuntimeProjectionOwner()

  private view: TeamView = { state: 'unconfigured' }
  private initializePromise: Promise<void> | undefined
  private initialized = false
  private access: { token: string; expiresAt: number; serverUrl: string } | undefined
  private refreshState:
    { promise: Promise<string>; generation: number; serverUrl: string } | undefined
  private refreshGeneration = 0
  private callPointsCache = new Map<string, { amount: number; expiresAt: number }>()
  private callPointsInFlight = new Map<
    string,
    { token: string; signal?: AbortSignal; promise: Promise<number | undefined> }
  >()
  private loginAttempt = 0
  private activeLoginAttempt: number | undefined
  private releaseLoginLease?: () => void
  private loginExpiry?: ReturnType<typeof setTimeout>
  private loginCancellation?: Promise<TeamView>
  // Distinguishes concurrent quota reads on the same connection. A slower earlier response must
  // not overwrite a newer snapshot.
  private usageRequest = 0
  private pendingSessionClear: Promise<void> | undefined

  constructor(options: TeamAccountOwnerOptions) {
    this.repository = options.repository
    this.now = options.now ?? Date.now
    this.onChange = options.onChange
    this.credentials =
      options.credentials ?? new TeamCredentialStore(options.configRoot, { now: this.now })
    this.api = options.api ?? new TeamApi({ now: this.now })
    this.oauth =
      options.oauth ??
      new TeamOAuthController({ api: this.api, credentials: this.credentials, now: this.now })
  }

  getView(): TeamView {
    return this.view
  }

  subscribeViewChanged(listener: () => void): () => void {
    this.viewListeners.add(listener)
    return () => {
      this.viewListeners.delete(listener)
    }
  }

  // Called once during app startup and never awaited by the bootstrap path. A failure only changes
  // the Team status; it cannot block startup, the provider list or a personal conversation.
  initialize(): Promise<void> {
    if (this.initialized) return Promise.resolve()
    this.initializePromise ??= this.restore().finally(() => {
      this.initialized = true
      this.initializePromise = undefined
    })
    return this.initializePromise
  }

  private async restore(): Promise<void> {
    let hadSession = false
    const generation = this.refreshGeneration
    const loginAttempt = this.loginAttempt
    try {
      const snapshot = await this.credentials.readCredentialSnapshot()
      // A server switch or a sign-in can advance the connection while this disk read is in flight.
      // Never let that older snapshot replace the newer connection.
      if (generation !== this.refreshGeneration || loginAttempt !== this.loginAttempt) return
      if (!snapshot.serverUrl) {
        this.publish({ state: 'unconfigured' })
        return
      }
      const serverUrl = snapshot.serverUrl
      const session = snapshot.session
      if (!session) {
        const hadCredentials = await this.credentials.hasStoredCredentials()
        this.publish({
          state: hadCredentials ? 'expired' : 'signedOut',
          serverUrl,
          ...(hadCredentials ? { error: { code: 'expired' as const } } : {})
        })
        return
      }
      hadSession = true
      this.access = {
        token: session.accessToken,
        expiresAt: session.tokenExpiresAt,
        serverUrl
      }
      this.publish({ state: 'signedOut', serverUrl })
      const bootstrap = await this.bootstrapWithAuth()
      if (generation !== this.refreshGeneration || loginAttempt !== this.loginAttempt) return
      await this.applyBootstrap(serverUrl, bootstrap, generation)
    } catch (error) {
      log.warn('team restore failed', {
        state: this.view.state,
        ...diagnosticErrorFields(error)
      })
      if (generation !== this.refreshGeneration) return
      const serverUrl = this.view.serverUrl
      if (isUnauthorized(error)) {
        await this.clearInvalidSession()
        this.publish({
          state: 'expired',
          ...(serverUrl ? { serverUrl } : {}),
          error: toViewError(error)
        })
      } else {
        this.publish({
          state: hadSession || this.view.state === 'authenticated' ? 'unreachable' : 'signedOut',
          ...(serverUrl ? { serverUrl } : {}),
          error: toViewError(error)
        })
      }
    }
  }

  async setServerUrl(serverUrlValue: string): Promise<TeamView> {
    const errorCode = getTeamServerUrlError(serverUrlValue)
    if (errorCode) return this.publishError(errorCode)
    const serverUrl = normalizeTeamServerUrl(serverUrlValue)
    try {
      assertTeamServerUrlLength(serverUrl)
    } catch {
      return this.publishError('server-url-invalid')
    }
    const previous = (await this.credentials.readDocument()).serverUrl
    if (previous !== serverUrl) {
      // Bump the connection generation first so an in-flight refresh from the old institution cannot
      // commit, then atomically swap the address and drop the old token pair.
      this.advanceConnectionGeneration()
      this.access = undefined
      this.loginAttempt += 1
      this.releaseLoginAttempt()
      await this.oauth.cancelLogin().catch(() => undefined)
      await this.credentials.replaceServer(serverUrl)
      // Switching institutions must not silently reuse a same-named model from the previous
      // institution. Reset only fixed Team task bindings to inherit; personal bindings stay put.
      await this.removeProviderRecord('inherit')
      this.publish({ state: 'signedOut', serverUrl })
    } else {
      await this.credentials.saveServerUrl(serverUrl)
      this.publish({ ...this.view, serverUrl })
    }
    return this.view
  }

  async check(request?: TeamCheckRequest): Promise<TeamView> {
    const hasDraft = request !== undefined && Object.hasOwn(request, 'serverUrl')
    const draftServerUrl = request?.serverUrl?.trim()
    if (hasDraft) {
      if (!draftServerUrl) {
        return { ...this.view, error: { code: 'server-url-missing' } }
      }
      const errorCode = getTeamServerUrlError(draftServerUrl)
      if (errorCode) {
        return { ...this.view, serverUrl: draftServerUrl, error: { code: errorCode } }
      }
      const normalizedDraft = normalizeTeamServerUrl(draftServerUrl)
      const saved = (await this.credentials.readDocument()).serverUrl
      if (!saved || normalizeTeamServerUrl(saved) !== normalizedDraft) {
        // Probe the draft only; never clear the current login or model catalog for a test.
        try {
          await this.api.clientBootstrap(normalizedDraft)
          return { state: 'signedOut', serverUrl: normalizedDraft }
        } catch (error) {
          return { state: 'unreachable', serverUrl: normalizedDraft, error: toViewError(error) }
        }
      }
    }
    const snapshot = await this.credentials.readCredentialSnapshot()
    const document = { serverUrl: snapshot.serverUrl }
    if (!document.serverUrl) return this.publish({ state: 'unconfigured' })
    const session = snapshot.session
    const generation = this.refreshGeneration
    if (!session) {
      // Without credentials, still prove the address is reachable through the public client
      // bootstrap endpoint so "Test connection" can distinguish a typo from an offline server.
      try {
        await this.api.clientBootstrap(document.serverUrl)
        // The probe may finish after a switch or a new login. Its success must not republish the
        // old institution as the current signedOut connection.
        if (!this.isCurrentConnection(generation, document.serverUrl)) return this.view
        return this.publish({ state: 'signedOut', serverUrl: document.serverUrl })
      } catch (error) {
        return this.handleRequestFailure(error, document.serverUrl, generation)
      }
    }
    try {
      const bootstrap = await this.bootstrapWithAuth()
      return await this.applyBootstrap(document.serverUrl, bootstrap, generation)
    } catch (error) {
      return this.handleRequestFailure(error, document.serverUrl, generation)
    }
  }

  private releaseLoginAttempt(): void {
    this.activeLoginAttempt = undefined
    clearTimeout(this.loginExpiry)
    this.loginExpiry = undefined
    this.releaseLoginLease?.()
    this.releaseLoginLease = undefined
  }

  async beginLogin(openBrowser = true, signal?: AbortSignal): Promise<TeamSignInChallenge> {
    // Register the attempt before reading the saved address: Cancel/leaving the panel may arrive
    // while that read is still pending, and it must invalidate this flow before OAuth starts.
    if (this.loginCancellation) await this.loginCancellation
    signal?.throwIfAborted()
    if (this.activeLoginAttempt !== undefined) {
      throw new TeamApiError('cancelled', 'Sign-in cancelled because another sign-in is pending.')
    }
    const attempt = ++this.loginAttempt
    this.activeLoginAttempt = attempt
    const cancelIfCurrent = (): void => {
      if (this.activeLoginAttempt === attempt) {
        void this.cancelLogin().catch((error) =>
          log.warn('team login cancellation failed', diagnosticErrorFields(error))
        )
      }
    }
    if (signal) {
      signal.addEventListener('abort', cancelIfCurrent, { once: true })
      this.releaseLoginLease = () => signal.removeEventListener('abort', cancelIfCurrent)
    }
    let serverUrl: string | undefined
    try {
      const document = await this.credentials.readDocument()
      if (this.activeLoginAttempt !== attempt) {
        throw new TeamApiError('cancelled', 'team sign-in was cancelled.')
      }
      serverUrl = document.serverUrl
      if (!serverUrl) {
        throw new TeamApiError('server-url-missing', 'Configure the team server address first.')
      }
      const challenge = await this.oauth.beginLogin(serverUrl, openBrowser)
      // Cancel covers the whole attempt, including the window where a fast browser callback has
      // already saved a session but openExternal has not returned yet.
      if (this.activeLoginAttempt !== attempt) {
        throw new TeamApiError('cancelled', 'team sign-in was cancelled.')
      }
      if (signal)
        this.loginExpiry = setTimeout(
          cancelIfCurrent,
          Math.max(0, challenge.expiresAt - this.now())
        )
      this.publish({ state: 'signingIn', serverUrl })
      return challenge
    } catch (error) {
      if (this.activeLoginAttempt === attempt) {
        this.releaseLoginAttempt()
        this.publish({
          state: 'signedOut',
          ...(serverUrl ? { serverUrl } : {}),
          error: toViewError(error)
        })
      }
      throw error
    }
  }

  async waitLogin(): Promise<TeamView> {
    const attempt = this.activeLoginAttempt
    if (attempt === undefined) return this.view
    clearTimeout(this.loginExpiry)
    let serverUrl: string | undefined
    let generation = this.refreshGeneration
    try {
      serverUrl = (await this.credentials.readDocument()).serverUrl
      if (this.activeLoginAttempt !== attempt) return this.view
      const session = await this.oauth.waitForLogin()
      if (this.activeLoginAttempt !== attempt) {
        throw new TeamApiError('cancelled', 'team sign-in was cancelled.')
      }
      this.access = {
        token: session.accessToken,
        expiresAt: session.tokenExpiresAt,
        serverUrl: serverUrl!
      }
      this.advanceConnectionGeneration()
      generation = this.refreshGeneration
      await this.credentials.clearPreviousSelection().catch(() => undefined)
      const bootstrap = await this.bootstrapWithAuth()
      if (this.activeLoginAttempt !== attempt) {
        throw new TeamApiError('cancelled', 'team sign-in was cancelled.')
      }
      return await this.applyBootstrap(serverUrl!, bootstrap, generation)
    } catch (error) {
      if (this.activeLoginAttempt !== attempt) return this.view
      return this.handleRequestFailure(error, serverUrl, generation)
    } finally {
      if (this.activeLoginAttempt === attempt) {
        this.releaseLoginAttempt()
      }
    }
  }

  cancelLogin(): Promise<TeamView> {
    this.loginCancellation ??= this.cancelCurrentLogin().finally(() => {
      this.loginCancellation = undefined
    })
    return this.loginCancellation
  }

  private async cancelCurrentLogin(): Promise<TeamView> {
    const wasLoginActive = this.activeLoginAttempt !== undefined || this.view.state === 'signingIn'
    if (!wasLoginActive) {
      // A late cancel (e.g. panel unmount after the login already completed) must not turn a
      // healthy authenticated session into signedOut.
      await this.oauth.cancelLogin().catch(() => undefined)
      return this.view
    }
    // Cancel covers the whole sign-in flow, including the window before beginLogin publishes
    // signingIn and the catalog load after the browser callback. Advance the attempt and
    // generation so old results cannot publish, and remove any session the callback saved.
    this.loginAttempt += 1
    this.releaseLoginAttempt()
    this.advanceConnectionGeneration()
    this.access = undefined
    await this.oauth.cancelLogin()
    await this.credentials.clearSession().catch(() => undefined)
    const document = await this.credentials.readDocument()
    return this.publish({
      state: document.serverUrl ? 'signedOut' : 'unconfigured',
      ...(document.serverUrl ? { serverUrl: document.serverUrl } : {}),
      error: { code: 'cancelled' }
    })
  }

  async refreshCatalog(): Promise<TeamView> {
    const document = await this.credentials.readDocument()
    if (!document.serverUrl) return this.publish({ state: 'unconfigured' })
    const generation = this.refreshGeneration
    try {
      const bootstrap = await this.bootstrapWithAuth()
      return await this.applyBootstrap(document.serverUrl, bootstrap, generation)
    } catch (error) {
      return this.handleRequestFailure(error, document.serverUrl, generation)
    }
  }

  async logout(): Promise<TeamView> {
    const document = await this.credentials.readDocument()
    const serverUrl = document.serverUrl
    let token: string | undefined
    if (serverUrl) {
      token = await this.getAccessToken(false, serverUrl).catch(() => undefined)
    }
    await this.oauth.cancelLogin().catch(() => undefined)
    await this.credentials.clearSession().catch(() => undefined)
    this.access = undefined
    this.refreshState = undefined
    this.advanceConnectionGeneration()
    this.loginAttempt += 1
    this.releaseLoginAttempt()
    await this.removeProviderRecord()
    const view = this.publish({
      state: serverUrl ? 'signedOut' : 'unconfigured',
      ...(serverUrl ? { serverUrl } : {})
    })
    if (serverUrl && token) {
      await this.api.logout(serverUrl, token).catch(() => undefined)
    }
    return view
  }

  // Resolves a live bearer token for the provider bridges. Refreshes are strictly single-flight and
  // never retried after a failure: the server rotates refresh tokens and a duplicate request can
  // revoke the whole client session, so a failed refresh means "sign in again".
  async listCases(query: ListTeamCasesQuery = {}, signal?: AbortSignal): Promise<TeamCasesPage> {
    return this.withAuthorizedCaseRequest(signal, (serverUrl, accessToken) =>
      this.api.listCases(serverUrl, accessToken, query, signal)
    )
  }

  async getCase(caseId: string, signal?: AbortSignal): Promise<TeamCaseDetail> {
    return this.withAuthorizedCaseRequest(signal, (serverUrl, accessToken) =>
      this.api.getCase(serverUrl, accessToken, caseId, signal)
    )
  }

  async getCaseDownload(caseId: string, signal?: AbortSignal): Promise<TeamCaseDownloadTicket> {
    return this.withAuthorizedCaseRequest(signal, (serverUrl, accessToken) =>
      this.api.getCaseDownload(serverUrl, accessToken, caseId, signal)
    )
  }

  async callPoints(reference: unknown, signal?: AbortSignal): Promise<number | undefined> {
    const { serverUrl, state } = this.view
    if (!serverUrl || state !== 'authenticated') return undefined
    const references: unknown[] = Array.isArray(reference) ? reference : [reference]
    if (!references.length || references.length > MAX_TEAM_TURN_RECORDS) return undefined
    const deploymentKey = teamUsageDeploymentKey(serverUrl)
    const requestIds = new Set<string>()
    for (const ref of references) {
      if (!isTeamUsageRecordRef(ref) || !ref.startsWith(`${deploymentKey}:`)) return undefined
      requestIds.add(ref.split(':')[1])
    }
    const ids = [...requestIds]
    const cache = this.callPointsCache
    return this.withAuthorizedCaseRequest(signal, async (url, token) => {
      let milliPoints = 0
      const batchSize = 8
      for (let start = 0; start < ids.length; start += batchSize) {
        if (this.callPointsCache !== cache || signal?.aborted) return undefined
        const batch = await Promise.all(
          ids
            .slice(start, start + batchSize)
            .map((id) => this.readCallMilliPoints(url, token, id, signal))
        )
        if (this.callPointsCache !== cache || signal?.aborted) return undefined
        for (const amount of batch) {
          if (amount === undefined) return undefined
          milliPoints += amount
          if (!Number.isSafeInteger(milliPoints)) return undefined
        }
      }
      return milliPoints / 1000
    })
  }

  private readCallMilliPoints(
    serverUrl: string,
    token: string,
    requestId: string,
    signal?: AbortSignal
  ): Promise<number | undefined> {
    const cache = this.callPointsCache
    const cached = cache.get(requestId)
    if (cached && cached.expiresAt > this.now()) return Promise.resolve(cached.amount)
    cache.delete(requestId)

    const inFlight = this.callPointsInFlight
    const pending = inFlight.get(requestId)
    // Requests from the same desktop caller and access token can share work; a 401 refresh retry
    // must not reuse an in-flight call issued with the expired token.
    if (pending && pending.signal === signal && pending.token === token) return pending.promise
    const promise = this.api
      .callMilliPoints(serverUrl, token, requestId, signal)
      .then((amount) => {
        if (amount !== undefined && cache === this.callPointsCache && !signal?.aborted) {
          cache.delete(requestId)
          cache.set(requestId, { amount, expiresAt: this.now() + CALL_POINTS_TTL_MS })
          if (cache.size > MAX_CACHED_CALL_POINTS) {
            const oldest = cache.keys().next().value
            if (oldest !== undefined) cache.delete(oldest)
          }
        }
        return amount
      })
      .finally(() => {
        if (isCurrentInFlight(inFlight.get(requestId)?.promise, promise)) inFlight.delete(requestId)
      })
    inFlight.set(requestId, { token, signal, promise })
    return promise
  }

  async uploadCase(input: UploadTeamCaseInput, signal?: AbortSignal): Promise<TeamCaseDetail> {
    return this.withAuthorizedCaseRequest(signal, (serverUrl, accessToken) =>
      this.api.uploadCase(serverUrl, accessToken, input, signal)
    )
  }

  teamSkill(
    request: import('./team-api').TeamSkillApiRequest,
    signal: AbortSignal
  ): Promise<Record<string, unknown>> {
    return this.withAuthorizedCaseRequest(signal, (serverUrl, accessToken) =>
      this.api.teamSkill(serverUrl, accessToken, request, signal)
    )
  }

  getConnectionGeneration(): number {
    return this.refreshGeneration
  }

  teamNotifications<T>(
    execute: (api: TeamApi, serverUrl: string, accessToken: string) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    return this.withAuthorizedCaseRequest(signal, (serverUrl, accessToken) =>
      execute(this.api, serverUrl, accessToken)
    )
  }

  teamLiterature<Request extends TeamLiteratureApiRequest>(
    request: Request,
    signal: AbortSignal
  ): Promise<TeamLiteratureWireResponse[Request['action']]> {
    return this.withAuthorizedCaseRequest(signal, (serverUrl, accessToken) =>
      this.api.teamLiterature(serverUrl, accessToken, request, signal)
    )
  }

  private async withAuthorizedCaseRequest<T>(
    signal: AbortSignal | undefined,
    execute: (serverUrl: string, accessToken: string) => Promise<T>
  ): Promise<T> {
    if (signal?.aborted) {
      throw new TeamApiError('cancelled', 'The team request was cancelled.')
    }
    const expectedServerUrl = this.view.serverUrl
    const startGeneration = this.refreshGeneration
    if (!expectedServerUrl || this.view.state !== 'authenticated') {
      throw new TeamApiError('unauthorized', 'Sign in to team first.')
    }
    const token = await this.getAccessToken(false, expectedServerUrl)
    if (signal?.aborted) {
      throw new TeamApiError('cancelled', 'The team request was cancelled.')
    }
    if (this.refreshGeneration !== startGeneration || this.view.serverUrl !== expectedServerUrl) {
      throw new TeamApiError('cancelled', 'The team session changed.')
    }
    try {
      return await execute(expectedServerUrl, token)
    } catch (error) {
      if (signal?.aborted || (error instanceof TeamApiError && error.code === 'cancelled')) {
        throw new TeamApiError('cancelled', 'The team request was cancelled.')
      }
      if (this.refreshGeneration !== startGeneration || this.view.serverUrl !== expectedServerUrl) {
        throw new TeamApiError('cancelled', 'The team session changed.')
      }
      if (!(error instanceof TeamApiError) || error.code !== 'unauthorized') {
        throw error
      }
      const latest = this.access
      const expectedNormalized = normalizeTeamServerUrl(expectedServerUrl)
      const alreadyRotated =
        latest &&
        normalizeTeamServerUrl(latest.serverUrl) === expectedNormalized &&
        latest.token !== token &&
        latest.expiresAt > this.now()
      const refreshed = alreadyRotated
        ? latest.token
        : await this.getAccessToken(true, expectedServerUrl)
      if (signal?.aborted) {
        throw new TeamApiError('cancelled', 'The team request was cancelled.')
      }
      if (this.refreshGeneration !== startGeneration || this.view.serverUrl !== expectedServerUrl) {
        throw new TeamApiError('cancelled', 'The team session changed.')
      }
      try {
        return await execute(expectedServerUrl, refreshed)
      } catch (retryError) {
        if (
          signal?.aborted ||
          (retryError instanceof TeamApiError && retryError.code === 'cancelled')
        ) {
          throw new TeamApiError('cancelled', 'The team request was cancelled.')
        }
        if (
          this.refreshGeneration !== startGeneration ||
          this.view.serverUrl !== expectedServerUrl
        ) {
          throw new TeamApiError('cancelled', 'The team session changed.')
        }
        // Refreshing credentials on the same connection does not advance its generation.
        if (
          retryError instanceof TeamApiError &&
          retryError.code === 'unauthorized' &&
          this.access?.token === refreshed
        ) {
          await this.expire('unauthorized', startGeneration)
        }
        throw retryError
      }
    }
  }

  async getAccessToken(forceRefresh = false, expectedServerUrl?: string): Promise<string> {
    const resolvedServerUrl =
      expectedServerUrl ??
      this.view.serverUrl ??
      (await this.credentials.readDocument().catch(() => undefined))?.serverUrl
    if (!resolvedServerUrl) {
      throw new TeamApiError('unauthorized', 'The team connection changed. Sign in again.')
    }
    const expected = normalizeTeamServerUrl(resolvedServerUrl)
    const current = this.view.serverUrl ? normalizeTeamServerUrl(this.view.serverUrl) : undefined
    if (current !== undefined && current !== expected) {
      throw new TeamApiError('unauthorized', 'The team connection changed. Sign in again.')
    }
    if (current === undefined) this.view = { ...this.view, serverUrl: resolvedServerUrl }
    if (!this.access) {
      const snapshot = await this.credentials.readCredentialSnapshot()
      if (
        snapshot.session &&
        snapshot.serverUrl &&
        normalizeTeamServerUrl(snapshot.serverUrl) === expected &&
        snapshot.session.tokenExpiresAt - this.now() > 60_000
      ) {
        this.access = {
          token: snapshot.session.accessToken,
          expiresAt: snapshot.session.tokenExpiresAt,
          serverUrl: snapshot.serverUrl
        }
      }
    }
    const cached = this.access
    if (
      !forceRefresh &&
      cached &&
      normalizeTeamServerUrl(cached.serverUrl) === expected &&
      cached.expiresAt - this.now() > 60_000
    )
      return cached.token
    const generation = this.refreshGeneration
    if (
      this.refreshState &&
      this.refreshState.generation === generation &&
      this.refreshState.serverUrl === expected
    ) {
      return this.refreshState.promise
    }
    const pending = this.refreshAccessToken(generation, expected)
    this.refreshState = { promise: pending, generation, serverUrl: expected }
    try {
      return await pending
    } finally {
      if (isCurrentInFlight(this.refreshState?.promise, pending)) this.refreshState = undefined
    }
  }

  async isUsable(): Promise<boolean> {
    try {
      await this.getAccessToken()
      return true
    } catch {
      return false
    }
  }

  async capturePreviousSelection(selection: TeamPreviousSelection): Promise<void> {
    if (selection.providerId === TEAM_PROVIDER_ID) return
    await this.credentials.savePreviousSelection(selection)
  }

  async dispose(): Promise<void> {
    this.viewListeners.clear()
    this.releaseLoginAttempt()
    await Promise.all([this.oauth.dispose(), this.pendingSessionClear, this.loginCancellation])
  }

  private async refreshAccessToken(generation: number, expectedServerUrl: string): Promise<string> {
    const snapshot = await this.credentials.readCredentialSnapshot()
    if (!snapshot.serverUrl || !snapshot.session) {
      this.expire('unauthorized', generation)
      throw new TeamApiError('unauthorized', 'Sign in to team to continue.')
    }
    if (
      normalizeTeamServerUrl(snapshot.serverUrl) !== expectedServerUrl ||
      generation !== this.refreshGeneration
    ) {
      throw new TeamApiError('unauthorized', 'The team connection changed. Sign in again.')
    }
    try {
      const tokens = await this.api.refreshToken(snapshot.serverUrl, snapshot.session.refreshToken)
      // Re-check before persisting: a switch or logout may have happened while the request was in
      // flight. A stale result must never overwrite the current session.
      const after = await this.credentials.readCredentialSnapshot()
      if (
        generation !== this.refreshGeneration ||
        !after.serverUrl ||
        normalizeTeamServerUrl(after.serverUrl) !== expectedServerUrl
      ) {
        throw new StaleTeamConnectionError('The team connection changed while refreshing.')
      }
      await this.credentials.saveSession(
        {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          tokenExpiresAt: tokens.tokenExpiresAt,
          ...(tokens.sessionExpiresAt ? { sessionExpiresAt: tokens.sessionExpiresAt } : {})
        },
        snapshot.serverUrl
      )
      this.access = {
        token: tokens.accessToken,
        expiresAt: tokens.tokenExpiresAt,
        serverUrl: snapshot.serverUrl
      }
      return tokens.accessToken
    } catch (error) {
      if (error instanceof StaleTeamConnectionError) {
        throw new TeamApiError('unauthorized', 'The team connection changed. Sign in again.')
      }
      const current = await this.credentials.readCredentialSnapshot()
      if (
        generation !== this.refreshGeneration ||
        !current.serverUrl ||
        normalizeTeamServerUrl(current.serverUrl) !== expectedServerUrl
      ) {
        throw new TeamApiError('unauthorized', 'The team connection changed. Sign in again.')
      }
      if (isTransientRefreshError(error)) {
        // Keep the stored refresh token intact during temporary server outages or network drops so
        // callers recover automatically once the server comes back without forcing a re-login.
        throw error
      }
      // A definitive auth/policy rejection from the server requires a fresh browser sign-in.
      // A stale refresh must not clear a newer session.
      this.expire(error instanceof TeamApiError ? error.code : 'unauthorized', generation)
      throw new TeamApiError('unauthorized', 'Sign in to team again.')
    }
  }

  private expire(code: TeamErrorCode, generation?: number): Promise<void> {
    if (generation !== undefined && generation !== this.refreshGeneration) {
      return Promise.resolve()
    }
    this.access = undefined
    this.advanceConnectionGeneration()
    const serverUrl = this.view.serverUrl
    this.publish({ state: 'expired', ...(serverUrl ? { serverUrl } : {}), error: { code } })
    const clear = this.credentials
      .clearSession()
      .catch(() => undefined)
      .finally(() => {
        if (this.pendingSessionClear === clear) this.pendingSessionClear = undefined
      })
    this.pendingSessionClear = clear
    return clear
  }

  private async bootstrapWithAuth(): Promise<TeamBootstrap> {
    const document = await this.credentials.readDocument()
    if (!document.serverUrl)
      throw new TeamApiError('server-url-missing', 'No team server configured.')
    const token = await this.getAccessToken(false, document.serverUrl)
    try {
      return await this.api.bootstrap(document.serverUrl, token)
    } catch (error) {
      if (!(error instanceof TeamApiError) || error.code !== 'unauthorized') throw error
    }
    const refreshed = await this.getAccessToken(true, document.serverUrl)
    return this.api.bootstrap(document.serverUrl, refreshed)
  }

  // A slow or failed points request must never fail a Team login or
  // catalog refresh. Fetch it after publishing the authenticated view and update the view later.
  private async loadUsage(serverUrl: string, generation: number): Promise<TeamUsage | undefined> {
    if (generation !== this.refreshGeneration) return undefined
    const cached = this.access
    if (
      !cached ||
      normalizeTeamServerUrl(cached.serverUrl) !== normalizeTeamServerUrl(serverUrl) ||
      cached.expiresAt <= this.now()
    )
      return undefined
    try {
      // Reuse the access token that just authenticated the catalog. Calling getAccessToken() here
      // would eagerly refresh inside the 60-second lead window and could turn an otherwise valid
      // session into expired when the refresh fails.
      const usage = await this.api.usage(serverUrl, cached.token)
      return this.isCurrentConnection(generation, serverUrl) ? usage : undefined
    } catch {
      return undefined
    }
  }

  private refreshUsageInBackground(serverUrl: string, generation: number): void {
    const request = ++this.usageRequest
    void this.loadUsage(serverUrl, generation)
      .then((usage) => {
        if (
          request === this.usageRequest &&
          this.isCurrentConnection(generation, serverUrl) &&
          this.view.state === 'authenticated'
        ) {
          this.publish({ ...this.view, usage: usage ?? null })
        }
      })
      .catch(() => undefined)
  }

  private async applyBootstrap(
    serverUrl: string,
    bootstrap: TeamBootstrap,
    generation: number
  ): Promise<TeamView> {
    if (!this.isCurrentConnection(generation, serverUrl)) return this.view
    assertTeamModelCatalog(bootstrap.models)
    const record = {
      ...buildTeamProviderRecord(serverUrl, bootstrap),
      // A successful bootstrap is the Team account's validation proof. Without it the renderer's
      // authentication recovery cannot distinguish a fresh sign-in from the failed attempt.
      lastValidatedAt: this.now()
    }
    const existing = (await this.repository.getSettings()).providers.find(
      (provider) => provider.id === TEAM_PROVIDER_ID
    )
    try {
      await this.repository.upsertProvider(record, undefined, undefined, {
        expectedTeamCatalogToken: existing?.teamCatalogToken,
        // Evaluate the connection generation inside the serialized repository mutation, not
        // before the asynchronous settings read: a new login may win between those two steps.
        isCurrent: () => this.isCurrentConnection(generation, serverUrl)
      })
    } catch (error) {
      // A concurrent catalog write or login won the race; never overwrite its record.
      if (
        !this.isCurrentConnection(generation, serverUrl) ||
        (error instanceof Error && error.message.startsWith('Team catalog changed'))
      ) {
        return this.view
      }
      throw error
    }
    if (!this.isCurrentConnection(generation, serverUrl)) {
      // A switch or logout raced this catalog response. Remove only the record derived from the
      // stale server; never delete a newer institution's record.
      const current = (await this.repository.getSettings()).providers.find(
        (provider) => provider.id === TEAM_PROVIDER_ID
      )
      // Only the exact catalog write we performed may be removed. A newer login at the same address
      // has a different token and must never be deleted by this stale cleanup.
      if (current?.teamCatalogToken && current.teamCatalogToken === record.teamCatalogToken) {
        // This branch is only reachable after the connection became stale, so an isCurrent guard
        // here would always reject the rollback. The unique catalog token is the exact write
        // identity and protects any newer login's record.
        await this.repository.deleteProvider(TEAM_PROVIDER_ID, 'inherit', {
          expectedTeamCatalogToken: record.teamCatalogToken
        })
      }
      return this.view
    }
    const models = teamModelSummaries(bootstrap.models)
    const view = this.publish({
      state: 'authenticated',
      serverUrl,
      accountId: bootstrap.user.id,
      accountName: bootstrap.user.display_name,
      orgId: bootstrap.user.org_id,
      deviceName: bootstrap.device.name,
      deviceId: bootstrap.device.id,
      modelCount: models.length,
      models,
      ...(this.view.sessionExpiresAt ? { sessionExpiresAt: this.view.sessionExpiresAt } : {})
    })
    this.refreshUsageInBackground(serverUrl, generation)
    return view
  }

  private async handleRequestFailure(
    error: unknown,
    serverUrl: string | undefined,
    generation?: number
  ): Promise<TeamView> {
    if (
      generation !== undefined &&
      !this.isCurrentConnection(generation, serverUrl ?? this.view.serverUrl ?? '')
    ) {
      // A stale request may fail after a switch or logout. It must not overwrite the current view.
      return this.view
    }
    const code = error instanceof TeamApiError ? error.code : 'unknown'
    log.warn('team request failed', {
      code,
      ...(error instanceof TeamApiError && error.status ? { status: error.status } : {}),
      ...(error instanceof TeamApiError && error.reason ? { reason: error.reason } : {}),
      ...(hostOf(serverUrl) ? { server: hostOf(serverUrl) } : {})
    })
    if (code === 'cancelled') {
      return this.publish({
        state: 'signedOut',
        ...(serverUrl ? { serverUrl } : {}),
        error: { code: 'cancelled' }
      })
    }
    if (isUnauthorized(error)) {
      if (generation !== undefined && generation !== this.refreshGeneration) return this.view
      await this.clearInvalidSession()
      return this.publish({
        state: 'expired',
        ...(serverUrl ? { serverUrl } : {}),
        error: { code: 'expired' }
      })
    }
    const blocked: TeamErrorCode[] = [
      'license-inactive',
      'seat-required',
      'org-inactive',
      'account-disabled',
      'device-limit'
    ]
    return this.publish({
      state: blocked.includes(code) ? 'blocked' : 'unreachable',
      ...(serverUrl ? { serverUrl } : {}),
      error: { code }
    })
  }

  private async clearInvalidSession(): Promise<void> {
    this.access = undefined
    this.advanceConnectionGeneration()
    await this.credentials.clearSession().catch(() => undefined)
  }

  private async removeProviderRecord(
    scenarioModelHandling: 'preserve' | 'inherit' = 'preserve'
  ): Promise<void> {
    const settings = await this.repository.getSettings()
    const existing = settings.providers.find((provider) => provider.id === TEAM_PROVIDER_ID)
    const previous = await this.credentials.readPreviousSelection().catch(() => undefined)
    const fallback =
      settings.activeProviderId === TEAM_PROVIDER_ID
        ? this.pickFallback(settings.providers, previous)
        : undefined
    // Restore the active pointer in the same mutation that deletes the Team record. Reading the
    // settings here and calling setActiveProvider afterwards would race a user's newer selection.
    await this.repository.deleteProvider(TEAM_PROVIDER_ID, scenarioModelHandling, {
      ...(fallback
        ? {
            restoreActive: {
              providerId: fallback.provider.id,
              ...(fallback.model ? { model: fallback.model } : {})
            }
          }
        : {})
    })
    if (existing) await this.credentials.clearPreviousSelection().catch(() => undefined)
  }

  private isCurrentConnection(generation: number, serverUrl: string): boolean {
    if (generation !== this.refreshGeneration) return false
    if (!this.view.serverUrl) return true
    return normalizeTeamServerUrl(this.view.serverUrl) === normalizeTeamServerUrl(serverUrl)
  }

  private pickFallback(
    providers: readonly StoredProvider[],
    previous: TeamPreviousSelection | undefined
  ): { provider: StoredProvider; model?: string } | undefined {
    const candidates = providers.filter((provider) => provider.id !== TEAM_PROVIDER_ID)
    const remembered = previous
      ? candidates.find((provider) => provider.id === previous.providerId)
      : undefined
    const provider = remembered ?? candidates[0]
    if (!provider) return undefined
    // Reuse the normal runtime catalog resolution so built-in subscription catalogs (for example
    // Codex models) are considered, not only fetchedModels/provider.model.
    const restoredModel = this.projection.resolveActiveModel(
      provider,
      remembered ? previous?.model : undefined
    )
    return { provider, ...(restoredModel ? { model: restoredModel } : {}) }
  }

  private resetCallPointsCache(): void {
    this.callPointsCache = new Map()
    this.callPointsInFlight = new Map()
  }

  private advanceConnectionGeneration(): void {
    this.refreshGeneration += 1
    this.resetCallPointsCache()
  }

  private publish(view: TeamView): TeamView {
    if (
      view.state !== this.view.state ||
      view.serverUrl !== this.view.serverUrl ||
      view.orgId !== this.view.orgId ||
      view.accountId !== this.view.accountId
    )
      this.resetCallPointsCache()
    this.view = Object.freeze(view)
    for (const listener of this.viewListeners) listener()
    this.onChange?.()
    return this.view
  }

  private publishError(code: TeamErrorCode): TeamView {
    return this.publish({ ...this.view, error: { code } })
  }
}
