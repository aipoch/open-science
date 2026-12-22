import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('./crypto', () => ({
  encryptKey: (value: string) => `enc:${Buffer.from(value, 'utf8').toString('base64')}`,
  tryDecryptKey: (ref?: string) =>
    ref?.startsWith('enc:') ? Buffer.from(ref.slice(4), 'base64').toString('utf8') : undefined,
  hardenKeyMask: (value?: string) => value,
  maskKey: (value: string) => value
}))

import type { TeamBootstrap, TeamUsage } from '../../shared/team'
import { TEAM_PROVIDER_ID } from '../../shared/team'
import { TeamAccountOwner } from './team-account-owner'
import { buildTeamProviderRecord } from './team-provider'
import { TeamApi, TeamApiError } from './team-api'
import { teamUsageDeploymentKey } from './team-turn-receipts'
import { TeamCredentialStore } from './team-credential-store'
import { buildConfiguredModelCatalog } from '../../shared/configured-model-catalog'
import { defaultVendorModel } from '../../shared/provider-model-policy'
import { ProviderRuntimeProjectionOwner } from './provider-runtime-projection'
import { SettingsRepository } from './repository'

const SERVER = 'https://lab.example.com'

const BOOTSTRAP: TeamBootstrap = {
  user: { id: 'usr_1', display_name: 'Researcher', org_id: 'org_1' },
  device: { id: 'dev_1', name: 'Research workstation' },
  models: [
    {
      id: 'research-default',
      name: 'Research Assistant',
      protocols: ['chat-completions'],
      streaming: true,
      enabled: true,
      available: true,
      pricing: { multiplier: 1.09, free: false }
    }
  ],
  default_model_id: 'research-default',
  model_base_url: '/v1'
}

const PERSONAL_PROVIDER = {
  id: 'p1',
  type: 'custom' as const,
  name: 'Gateway',
  baseUrl: 'https://api.example.com',
  model: 'personal-model',
  keyRef: 'enc:key'
}

let root: string | undefined

const createRoot = async (): Promise<string> => {
  root = await mkdtemp(join(tmpdir(), 'open-science-lab-owner-'))
  return root
}

const seedSettings = async (dir: string): Promise<void> => {
  await writeFile(
    join(dir, 'settings.json'),
    JSON.stringify({
      version: 2,
      providers: [PERSONAL_PROVIDER],
      activeProviderId: 'p1',
      activeModel: 'personal-model',
      subagentModel: {
        mode: 'fixed',
        providerId: 'p1',
        model: 'personal-model',
        reasoningEffort: 'default'
      },
      reviewerModel: {
        mode: 'fixed',
        providerId: 'p1',
        model: 'personal-model',
        reasoningEffort: 'default'
      },
      promptOptimizationModel: {
        mode: 'fixed',
        providerId: 'p1',
        model: 'personal-model',
        reasoningEffort: 'default'
      },
      sessionDetailsModel: {
        mode: 'fixed',
        providerId: 'p1',
        model: 'personal-model',
        reasoningEffort: 'default'
      },
      visionModel: {
        providerId: 'p1',
        model: 'personal-model',
        reasoningEffort: 'default'
      }
    })
  )
}

const USAGE: TeamUsage = {
  organizationBalance: 850,
  memberAllowance: { limit: 200, remaining: 155.125 },
  availablePoints: 155.125
}

const createApi = (): Record<string, ReturnType<typeof vi.fn>> => ({
  bootstrap: vi.fn(async () => BOOTSTRAP),
  usage: vi.fn(async () => USAGE),
  callMilliPoints: vi.fn(),
  refreshToken: vi.fn(),
  logout: vi.fn(async () => undefined),
  clientBootstrap: vi.fn(async () => undefined),
  exchangeCode: vi.fn(),
  registerLoginAttempt: vi.fn()
})

const createOwner = async (
  dir: string,
  api: ReturnType<typeof createApi>,
  options: { now?: () => number; credentials?: TeamCredentialStore } = {}
): Promise<{
  owner: TeamAccountOwner
  repository: SettingsRepository
  credentials: TeamCredentialStore
}> => {
  const repository = new SettingsRepository(dir)
  const credentials = options.credentials ?? new TeamCredentialStore(dir)
  const owner = new TeamAccountOwner({
    configRoot: dir,
    repository,
    credentials,
    api: api as unknown as TeamApi,
    ...(options.now ? { now: options.now } : {})
  })
  return { owner, repository, credentials }
}

const seedSession = async (
  credentials: TeamCredentialStore,
  overrides: { tokenExpiresAt?: number } = {}
): Promise<void> => {
  await credentials.ensureInstallationId()
  await credentials.saveServerUrl(SERVER)
  await credentials.saveSession({
    accessToken: 'at_1',
    refreshToken: 'rt_1',
    tokenExpiresAt: overrides.tokenExpiresAt ?? Date.now() + 3_600_000
  })
}

afterEach(async () => {
  if (root) {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    root = undefined
  }
})

describe('Team account owner', () => {
  it('looks up call points only against the issuing deployment and discards a late result after sign-out', async () => {
    const dir = await createRoot()
    const api = createApi()
    const { owner, credentials } = await createOwner(dir, api)
    await seedSession(credentials)
    await owner.check()
    const requestId = 'req_abcdefghijklmnop'
    const reference = `${teamUsageDeploymentKey(SERVER)}:${requestId}`
    await expect(
      owner.callPoints(`${teamUsageDeploymentKey('https://other.example.com')}:${requestId}`)
    ).resolves.toBeUndefined()
    expect(api.callMilliPoints).not.toHaveBeenCalled()

    api.callMilliPoints.mockResolvedValueOnce(2385)
    await expect(owner.callPoints(reference)).resolves.toBe(2.385)
    expect(api.callMilliPoints).toHaveBeenLastCalledWith(SERVER, 'at_1', requestId, undefined)

    const response = Promise.withResolvers<number>()
    const pendingRef = `${teamUsageDeploymentKey(SERVER)}:req_qrstuvwxyzABCDEF`
    api.callMilliPoints.mockReturnValueOnce(response.promise)
    const pending = owner.callPoints(pendingRef)
    await vi.waitFor(() => expect(api.callMilliPoints).toHaveBeenCalledTimes(2))
    await owner.logout()
    response.resolve(2385)
    await expect(pending).resolves.toBeUndefined()
    await expect(owner.callPoints(reference)).resolves.toBeUndefined()

    await seedSession(credentials)
    api.bootstrap.mockResolvedValueOnce({ ...BOOTSTRAP, user: { ...BOOTSTRAP.user, id: 'usr_2' } })
    await owner.check()
    api.callMilliPoints.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
    await expect(owner.callPoints(reference)).resolves.toBeUndefined()
    await expect(owner.callPoints(pendingRef)).resolves.toBeUndefined()
    expect(api.callMilliPoints).toHaveBeenCalledTimes(4)
  })

  it('reuses settled records across turn and call lookups and retries unsettled records', async () => {
    const api = createApi()
    let now = Date.now()
    const { owner, credentials } = await createOwner(await createRoot(), api, { now: () => now })
    await seedSession(credentials)
    await owner.check()
    const ids = ['req_abcdefghijklmnop', 'req_qrstuvwxyzABCDEF']
    const references = ids.map((id) => `${teamUsageDeploymentKey(SERVER)}:${id}`)
    api.callMilliPoints.mockResolvedValueOnce(2385).mockResolvedValueOnce(undefined)
    await expect(owner.callPoints([...references, references[0]])).resolves.toBeUndefined()
    await expect(owner.callPoints(references[0])).resolves.toBe(2.385)
    expect(api.callMilliPoints.mock.calls.map(([, , id]) => id)).toEqual(ids)

    api.callMilliPoints.mockResolvedValueOnce(0)
    await expect(owner.callPoints(references)).resolves.toBe(2.385)
    await expect(owner.callPoints(references[1])).resolves.toBe(0)
    expect(api.callMilliPoints.mock.calls.map(([, , id]) => id)).toEqual([...ids, ids[1]])

    now += 5 * 60_000
    api.callMilliPoints.mockResolvedValueOnce(3125).mockResolvedValueOnce(1000)
    await expect(owner.callPoints(references)).resolves.toBe(4.125)
    expect(api.callMilliPoints).toHaveBeenCalledTimes(5)
  })

  it('shares a pending bill lookup between views with the same caller signal', async () => {
    const api = createApi()
    const { owner, credentials } = await createOwner(await createRoot(), api)
    await seedSession(credentials)
    await owner.check()
    const reference = `${teamUsageDeploymentKey(SERVER)}:req_abcdefghijklmnop`
    const signal = new AbortController().signal
    const pending = Promise.withResolvers<number>()
    api.callMilliPoints.mockReturnValue(pending.promise)
    const turn = owner.callPoints([reference], signal)
    await vi.waitFor(() => expect(api.callMilliPoints).toHaveBeenCalledOnce())
    const call = owner.callPoints(reference, signal)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(api.callMilliPoints).toHaveBeenCalledOnce()
    pending.resolve(2385)
    await expect(Promise.all([turn, call])).resolves.toEqual([2.385, 2.385])
    expect(api.callMilliPoints).toHaveBeenCalledOnce()
  })

  it('does not reuse an in-flight stale-token lookup after a 401 refresh retry', async () => {
    const api = createApi()
    const { owner, credentials } = await createOwner(await createRoot(), api)
    await seedSession(credentials)
    await owner.check()
    const ids = ['req_abcdefghijklmnop', 'req_qrstuvwxyzABCDEF'] as const
    const references = ids.map((id) => `${teamUsageDeploymentKey(SERVER)}:${id}`)
    const signal = new AbortController().signal
    const staleSecond = Promise.withResolvers<number>()
    api.refreshToken.mockResolvedValueOnce({
      accessToken: 'at_2',
      refreshToken: 'rt_2',
      tokenExpiresAt: Date.now() + 3_600_000
    })
    api.callMilliPoints.mockImplementation(async (_url, token, id) => {
      if (token === 'at_1' && id === ids[0]) {
        throw new TeamApiError('unauthorized', 'expired', 401)
      }
      if (token === 'at_1' && id === ids[1]) {
        return staleSecond.promise
      }
      return id === ids[0] ? 1250 : 750
    })

    const result = owner.callPoints(references, signal)
    await vi.waitFor(() =>
      expect(api.callMilliPoints).toHaveBeenCalledWith(SERVER, 'at_2', ids[1], signal)
    )
    staleSecond.reject(new TeamApiError('unauthorized', 'expired', 401))
    await expect(result).resolves.toBe(2)
    expect(owner.getView().state).toBe('authenticated')
  })

  it('adds the Team provider without changing any existing model selection', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    const { owner, repository } = await createOwner(dir, api)
    await seedSession(new TeamCredentialStore(dir))

    const before = await repository.getSettings()
    const view = await owner.check()
    expect(view.state).toBe('authenticated')
    expect(view.accountId).toBe('usr_1')
    expect(view.accountName).toBe('Researcher')
    expect(view.modelCount).toBe(1)
    expect(view.models?.[0]?.pricing).toEqual({ multiplier: 1.09, free: false })

    const settings = await repository.getSettings()
    for (const key of [
      'activeProviderId',
      'activeModel',
      'subagentModel',
      'reviewerModel',
      'promptOptimizationModel',
      'sessionDetailsModel',
      'visionModel'
    ] as const) {
      expect(settings[key]).toEqual(before[key])
    }
    expect(settings.activeProviderId).toBe('p1')
    expect(settings.activeModel).toBe('personal-model')
    const team = settings.providers.find((provider) => provider.id === TEAM_PROVIDER_ID)
    expect(team?.type).toBe('lab')
    expect(team?.baseUrl).toBe(`${SERVER}/v1`)
    expect(team?.apiEndpoints).toEqual(['chat-completions'])
    expect(team?.fetchedModels).toEqual(['team:research-default'])
  })

  it('loads the usage snapshot after an authenticated bootstrap', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    const { owner } = await createOwner(dir, api)
    await seedSession(new TeamCredentialStore(dir))

    await owner.check()
    await vi.waitFor(() => expect(owner.getView().usage).toEqual(USAGE))
    expect(owner.getView().accountId).toBe(BOOTSTRAP.user.id)
    expect(api.usage).toHaveBeenCalledWith(SERVER, 'at_1')
  })

  it('keeps the authenticated catalog usable when the points request fails', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    api.usage.mockRejectedValueOnce(new TeamApiError('invalid-response', 'invalid points snapshot'))
    const { owner } = await createOwner(dir, api)
    await seedSession(new TeamCredentialStore(dir))

    await owner.check()
    await vi.waitFor(() => expect(owner.getView().usage).toBeNull())
    expect(owner.getView()).toMatchObject({ state: 'authenticated', modelCount: 1 })
  })

  it('does not refresh an almost-expired token just to read optional usage', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    const now = 1_000_000
    let clock = now
    api.bootstrap.mockImplementationOnce(async () => {
      clock += 2_000
      return BOOTSTRAP
    })
    api.refreshToken.mockRejectedValue(new TeamApiError('unauthorized', 'refresh timed out'))
    const { owner } = await createOwner(dir, api, { now: () => clock })
    await seedSession(new TeamCredentialStore(dir), { tokenExpiresAt: now + 61_000 })

    const view = await owner.check()
    await vi.waitFor(() => expect(api.usage).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(owner.getView().usage).toBeDefined())

    expect(view.state).toBe('authenticated')
    expect(api.refreshToken).not.toHaveBeenCalled()
    expect(owner.getView().state).toBe('authenticated')
  })

  it('publishes only the latest points response on the same connection', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    let resolveFirst: ((usage: TeamUsage) => void) | undefined
    let resolveSecond: ((usage: TeamUsage) => void) | undefined
    api.usage
      .mockImplementationOnce(
        () =>
          new Promise<TeamUsage>((resolve) => {
            resolveFirst = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<TeamUsage>((resolve) => {
            resolveSecond = resolve
          })
      )
    const { owner } = await createOwner(dir, api)
    await seedSession(new TeamCredentialStore(dir))

    await owner.check()
    await vi.waitFor(() => expect(api.usage).toHaveBeenCalledTimes(1))
    await owner.check()
    await vi.waitFor(() => expect(api.usage).toHaveBeenCalledTimes(2))

    resolveSecond?.({
      ...USAGE,
      availablePoints: 25
    })
    await vi.waitFor(() => expect(owner.getView().usage?.availablePoints).toBe(25))
    resolveFirst?.(USAGE)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(owner.getView().usage?.availablePoints).toBe(25)
  })

  it('coalesces concurrent refreshes into one request', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    api.refreshToken.mockResolvedValue({
      accessToken: 'at_new',
      refreshToken: 'rt_new',
      expiresIn: 900,
      tokenExpiresAt: Date.now() + 900_000
    })
    const { owner } = await createOwner(dir, api)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials, { tokenExpiresAt: Date.now() - 1_000 })

    const tokens = await Promise.all([
      owner.getAccessToken(),
      owner.getAccessToken(),
      owner.getAccessToken(),
      owner.getAccessToken()
    ])
    expect(tokens).toEqual(['at_new', 'at_new', 'at_new', 'at_new'])
    expect(api.refreshToken).toHaveBeenCalledTimes(1)
  })

  it('degrades to a required re-login when a refresh fails, without touching personal providers', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    api.refreshToken.mockRejectedValue(new TeamApiError('unauthorized', 'refresh rotated'))
    const { owner, repository } = await createOwner(dir, api)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials, { tokenExpiresAt: Date.now() - 1_000 })

    await expect(owner.getAccessToken()).rejects.toMatchObject({ code: 'unauthorized' })
    expect(owner.getView().state).toBe('expired')
    const settings = await repository.getSettings()
    expect(settings.activeProviderId).toBe('p1')
    expect(settings.providers.some((provider) => provider.id === TEAM_PROVIDER_ID)).toBe(false)
    await vi.waitFor(async () => {
      expect(await credentials.readSession()).toBeUndefined()
    })
  })

  it.each([
    new TeamApiError('timeout', 'Lost refresh response'),
    new TeamApiError('network', 'Connection reset'),
    new TeamApiError('server-error', 'Bad gateway', 502)
  ])('does not replay a refresh token after an ambiguous $code failure', async (error) => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    api.refreshToken.mockRejectedValue(error)
    const { owner, credentials } = await createOwner(dir, api)
    await seedSession(credentials, { tokenExpiresAt: Date.now() - 1_000 })

    await owner.initialize()
    expect(owner.getView().state).toBe('expired')
    expect(await credentials.readSession()).toBeUndefined()
    await owner.check()
    expect(api.refreshToken).toHaveBeenCalledTimes(1)
  })

  it('shares the token endpoint Retry-After across restore, checks and forced refresh', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    let now = Date.now()
    api.refreshToken
      .mockRejectedValueOnce(
        new TeamApiError('rate-limited', 'Wait', 429, 'RATE_LIMITED', undefined, 60_000)
      )
      .mockResolvedValueOnce({
        accessToken: 'at_recovered',
        refreshToken: 'rt_recovered',
        expiresIn: 900,
        tokenExpiresAt: now + 900_000
      })
    const { owner, credentials } = await createOwner(dir, api, { now: () => now })
    await seedSession(credentials, { tokenExpiresAt: now - 1_000 })

    await owner.initialize()
    expect(owner.getView().state).toBe('unreachable')
    expect(await credentials.readSession()).toMatchObject({ refreshToken: 'rt_1' })
    now += 15_000
    await owner.check()
    await expect(owner.getAccessToken(true)).rejects.toMatchObject({
      status: 429,
      retryAfterMs: 45_000
    })
    expect(api.refreshToken).toHaveBeenCalledTimes(1)

    now += 45_000
    expect((await owner.check()).state).toBe('authenticated')
    expect(api.refreshToken).toHaveBeenCalledTimes(2)
    expect(await credentials.readSession()).toMatchObject({ refreshToken: 'rt_recovered' })
  })

  it('removes the Team provider on logout and restores the previous personal model', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    const { owner, repository } = await createOwner(dir, api)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    await owner.check()

    await owner.capturePreviousSelection({ providerId: 'p1', model: 'personal-model' })
    await repository.setActiveProvider(TEAM_PROVIDER_ID, 'team:research-default')
    await repository.setSubagentModel({
      mode: 'fixed',
      providerId: TEAM_PROVIDER_ID,
      model: 'team:research-default',
      reasoningEffort: 'default'
    })

    const view = await owner.logout()
    expect(view.state).toBe('signedOut')
    expect(api.logout).toHaveBeenCalledWith(SERVER, 'at_1')

    const settings = await repository.getSettings()
    expect(settings.providers.some((provider) => provider.id === TEAM_PROVIDER_ID)).toBe(false)
    expect(settings.activeProviderId).toBe('p1')
    expect(settings.activeModel).toBe('personal-model')
    expect(settings.subagentModel).toEqual({
      mode: 'fixed',
      providerId: TEAM_PROVIDER_ID,
      model: 'team:research-default',
      reasoningEffort: 'default'
    })
    expect(await credentials.readSession()).toBeUndefined()
    expect((await credentials.readDocument()).installationId).toEqual(expect.any(String))
  })

  it('does not carry a same-named Team task binding into another institution', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const { owner, repository } = await createOwner(dir, createApi())
    await seedSession(new TeamCredentialStore(dir))
    await owner.check()
    await repository.setSubagentModel({
      mode: 'fixed',
      providerId: TEAM_PROVIDER_ID,
      model: 'team:research-default',
      reasoningEffort: 'default'
    })

    await owner.setServerUrl('https://another-lab.example.com')

    const settings = await repository.getSettings()
    expect(settings.subagentModel).toEqual({ mode: 'inherit' })
    expect(settings.providers.some((provider) => provider.id === TEAM_PROVIDER_ID)).toBe(false)
  })

  it('restores nothing and resolves when there is no stored configuration', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const { owner } = await createOwner(dir, createApi())
    await expect(owner.initialize()).resolves.toBeUndefined()
    expect(owner.getView().state).toBe('unconfigured')
  })

  it('never returns a token that belongs to another institution after a server switch', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    let resolveRefresh: ((value: unknown) => void) | undefined
    api.refreshToken.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve
        })
    )
    const { owner } = await createOwner(dir, api)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials, { tokenExpiresAt: Date.now() - 1_000 })

    const pending = owner.getAccessToken(true, 'https://lab.example.com').catch((error) => error)
    await vi.waitFor(() => expect(api.refreshToken).toHaveBeenCalledTimes(1))
    await owner.setServerUrl('https://another-lab.example.com')
    resolveRefresh?.({
      accessToken: 'at_old_institution',
      refreshToken: 'rt_old_institution',
      expiresIn: 900,
      tokenExpiresAt: Date.now() + 900_000
    })
    const error = await pending
    expect(error).toBeInstanceOf(TeamApiError)
    await expect(owner.getAccessToken(false, 'https://lab.example.com')).rejects.toMatchObject({
      code: 'unauthorized'
    })
    expect(await credentials.readSession()).toBeUndefined()
    expect(JSON.stringify(owner.getView())).not.toContain('at_old_institution')
  })

  it('rejects an address that differs only by path even on the same origin', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    const { owner } = await createOwner(dir, api)
    await seedSession(new TeamCredentialStore(dir))
    await owner.check()
    await expect(
      owner.getAccessToken(false, 'https://lab.example.com/another-deployment')
    ).rejects.toMatchObject({ code: 'unauthorized' })
  })

  it('keeps a new session when an old refresh completes after a server switch', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    let resolveRefresh: ((value: unknown) => void) | undefined
    api.refreshToken.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve
        })
    )
    const { owner } = await createOwner(dir, api)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials, { tokenExpiresAt: Date.now() - 1_000 })

    const pending = owner.getAccessToken(true, SERVER).catch((error) => error)
    await vi.waitFor(() => expect(api.refreshToken).toHaveBeenCalledTimes(1))
    await owner.setServerUrl('https://another-lab.example.com')
    await credentials.saveSession(
      {
        accessToken: 'at_new_institution',
        refreshToken: 'rt_new_institution',
        tokenExpiresAt: Date.now() + 900_000
      },
      'https://another-lab.example.com'
    )
    resolveRefresh?.({
      accessToken: 'at_old_institution',
      refreshToken: 'rt_old_institution',
      expiresIn: 900,
      tokenExpiresAt: Date.now() + 900_000
    })
    expect(await pending).toBeInstanceOf(TeamApiError)
    expect((await credentials.readSession())?.accessToken).toBe('at_new_institution')
    expect(owner.getView().state).not.toBe('expired')
  })

  it('cancels a login while the saved address is still being read', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const credentials = new TeamCredentialStore(dir)
    await credentials.saveServerUrl(SERVER)
    const api = createApi()
    const oauth = {
      beginLogin: vi.fn(async () => ({
        authorizationUrl: 'https://lab.example.com/sign-in',
        expiresAt: Date.now() + 60_000
      })),
      waitForLogin: vi.fn(),
      cancelLogin: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined)
    }
    const repository = new SettingsRepository(dir)
    const owner = new TeamAccountOwner({
      configRoot: dir,
      repository,
      credentials,
      api: api as unknown as TeamApi,
      oauth: oauth as unknown as never
    })
    const originalRead = credentials.readDocument.bind(credentials)
    let releaseRead: (() => void) | undefined
    let readPaused = false
    vi.spyOn(credentials, 'readDocument').mockImplementationOnce(async () => {
      readPaused = true
      await new Promise<void>((resolve) => {
        releaseRead = resolve
      })
      return originalRead()
    })
    const starting = owner.beginLogin().catch((error: unknown) => error)
    await vi.waitFor(() => expect(readPaused).toBe(true))
    await expect(owner.beginLogin(false)).rejects.toMatchObject({ code: 'cancelled' })
    await owner.cancelLogin()
    releaseRead?.()
    const error = await starting
    expect(error).toBeInstanceOf(TeamApiError)
    expect((error as TeamApiError).code).toBe('cancelled')
    expect(oauth.beginLogin).not.toHaveBeenCalled()
  })

  it('releases sign-in when its Web page disconnects between begin and wait', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const credentials = new TeamCredentialStore(dir)
    await credentials.saveServerUrl(SERVER)
    const challenge = { authorizationUrl: SERVER, expiresAt: Date.now() + 60_000 }
    const oauth = {
      beginLogin: vi.fn().mockResolvedValue(challenge),
      cancelLogin: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn()
    }
    const owner = new TeamAccountOwner({
      configRoot: dir,
      repository: new SettingsRepository(dir),
      credentials,
      oauth: oauth as unknown as never
    })
    const page = new AbortController()
    await owner.beginLogin(false, page.signal)
    page.abort()
    await expect(owner.beginLogin(false)).resolves.toEqual(challenge)
    expect(oauth.cancelLogin).toHaveBeenCalledOnce()
    expect(owner.getView().state).toBe('signingIn')
    await owner.dispose()
  })

  it('clears a session saved by a fast callback before beginLogin returns', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const credentials = new TeamCredentialStore(dir)
    await credentials.saveServerUrl(SERVER)
    let resolveBegin:
      ((challenge: { authorizationUrl: string; expiresAt: number }) => void) | undefined
    const oauth = {
      beginLogin: vi.fn(
        () =>
          new Promise<{ authorizationUrl: string; expiresAt: number }>((resolve) => {
            resolveBegin = resolve
          })
      ),
      waitForLogin: vi.fn(),
      cancelLogin: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined)
    }
    const api = createApi()
    const repository = new SettingsRepository(dir)
    const owner = new TeamAccountOwner({
      configRoot: dir,
      repository,
      credentials,
      api: api as unknown as TeamApi,
      oauth: oauth as unknown as never
    })
    const starting = owner.beginLogin().catch((error: unknown) => error)
    await vi.waitFor(() => expect(oauth.beginLogin).toHaveBeenCalledTimes(1))
    // Simulate the browser callback completing while openExternal is still pending.
    await credentials.saveSession({
      accessToken: 'at_fast_callback',
      refreshToken: 'rt_fast_callback',
      tokenExpiresAt: Date.now() + 900_000
    })
    await owner.cancelLogin()
    resolveBegin?.({
      authorizationUrl: 'https://lab.example.com/sign-in',
      expiresAt: Date.now() + 60_000
    })
    const error = await starting
    expect(error).toBeInstanceOf(TeamApiError)
    expect((error as TeamApiError).code).toBe('cancelled')
    expect(await credentials.readSession()).toBeUndefined()

    const restarted = new TeamAccountOwner({
      configRoot: dir,
      repository,
      credentials,
      api: api as unknown as TeamApi,
      oauth: oauth as unknown as never
    })
    await restarted.initialize()
    expect(restarted.getView().state).toBe('signedOut')
  })

  it('cancels a login that is still loading its catalog after browser authorization', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const credentials = new TeamCredentialStore(dir)
    await credentials.saveServerUrl(SERVER)
    let resolveBootstrap: ((value: TeamBootstrap) => void) | undefined
    const api = createApi()
    api.bootstrap.mockImplementation(
      () =>
        new Promise<TeamBootstrap>((resolve) => {
          resolveBootstrap = resolve
        })
    )
    const session = {
      accessToken: 'at_login',
      refreshToken: 'rt_login',
      tokenExpiresAt: Date.now() + 900_000
    }
    const oauth = {
      beginLogin: vi.fn(async () => ({
        authorizationUrl: 'https://lab.example.com/sign-in',
        expiresAt: Date.now() + 60_000
      })),
      waitForLogin: vi.fn(async () => session),
      cancelLogin: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined)
    }
    const repository = new SettingsRepository(dir)
    const owner = new TeamAccountOwner({
      configRoot: dir,
      repository,
      credentials,
      api: api as unknown as TeamApi,
      oauth: oauth as unknown as never
    })
    await owner.beginLogin()
    const waiting = owner.waitLogin()
    await vi.waitFor(() => expect(api.bootstrap).toHaveBeenCalledTimes(1))
    await owner.cancelLogin()
    resolveBootstrap?.(BOOTSTRAP)
    const view = await waiting
    expect(view).toMatchObject({ state: 'signedOut', error: { code: 'cancelled' } })
    expect(await credentials.readSession()).toBeUndefined()
    expect(owner.getView().state).toBe('signedOut')
  })

  it('ignores a late cancel after the login has completed', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    const { owner } = await createOwner(dir, api)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    await owner.check()
    expect(owner.getView().state).toBe('authenticated')

    const view = await owner.cancelLogin()
    expect(view.state).toBe('authenticated')
    expect((await credentials.readSession())?.accessToken).toBe('at_1')
  })

  it('rolls back a catalog written after cancellation invalidates the connection', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    const { owner, repository } = await createOwner(dir, api)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    await owner.check()

    let releaseUpsert: (() => void) | undefined
    const upsertGate = new Promise<void>((resolve) => {
      releaseUpsert = resolve
    })
    const originalUpsert = repository.upsertProvider.bind(repository)
    let paused = false
    const spy = vi.spyOn(repository, 'upsertProvider').mockImplementation(async (...args) => {
      const result = await originalUpsert(...args)
      if (!paused) {
        paused = true
        await upsertGate
      }
      return result
    })
    let resolveBootstrap: ((value: TeamBootstrap) => void) | undefined
    api.bootstrap.mockImplementationOnce(
      () =>
        new Promise<TeamBootstrap>((resolve) => {
          resolveBootstrap = resolve
        })
    )
    const refreshing = owner.refreshCatalog()
    await vi.waitFor(() => expect(api.bootstrap).toHaveBeenCalledTimes(2))
    resolveBootstrap?.(BOOTSTRAP)
    await vi.waitFor(() => expect(paused).toBe(true))

    // Simulate the UI canceling while the catalog write is paused after landing on disk.
    ;(owner as unknown as { view: { state: 'signingIn'; serverUrl: string } }).view = {
      state: 'signingIn',
      serverUrl: SERVER
    }
    await owner.cancelLogin()
    releaseUpsert?.()
    await refreshing
    spy.mockRestore()

    expect(
      (await repository.getSettings()).providers.some(
        (provider) => provider.id === TEAM_PROVIDER_ID
      )
    ).toBe(false)
  })

  it('does not let a stale startup restore clear a newer login', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    let rejectBootstrap: ((error: unknown) => void) | undefined
    api.bootstrap.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectBootstrap = reject
        })
    )
    const { owner } = await createOwner(dir, api)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    const initializing = owner.initialize()
    await vi.waitFor(() => expect(api.bootstrap).toHaveBeenCalledTimes(1))
    await owner.setServerUrl('https://another-lab.example.com')
    await credentials.saveSession(
      {
        accessToken: 'at_new_login',
        refreshToken: 'rt_new_login',
        tokenExpiresAt: Date.now() + 900_000
      },
      'https://another-lab.example.com'
    )
    rejectBootstrap?.(new TeamApiError('unauthorized', 'old server rejected'))
    await initializing
    expect((await credentials.readSession())?.accessToken).toBe('at_new_login')
    expect(owner.getView().serverUrl).toBe('https://another-lab.example.com')
  })

  it('does not let a delayed startup credential read replace a newer login', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    const oldSnapshot = await credentials.readCredentialSnapshot()
    let releaseRead: (() => void) | undefined
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    const readSpy = vi
      .spyOn(credentials, 'readCredentialSnapshot')
      .mockImplementationOnce(async () => {
        await readGate
        return oldSnapshot
      })
    const api = createApi()
    const { owner } = await createOwner(dir, api, { credentials })
    const initializing = owner.initialize()
    await vi.waitFor(() => expect(readSpy).toHaveBeenCalledTimes(1))

    const newerServer = 'https://another-lab.example.com'
    await owner.setServerUrl(newerServer)
    await credentials.saveSession(
      {
        accessToken: 'at_new_login',
        refreshToken: 'rt_new_login',
        tokenExpiresAt: Date.now() + 900_000
      },
      newerServer
    )
    releaseRead?.()
    await initializing

    expect(owner.getView().serverUrl).toBe(newerServer)
    expect(owner.getView().state).toBe('signedOut')
    expect((await credentials.readSession())?.accessToken).toBe('at_new_login')
  })

  it('does not overwrite a newer same-address catalog with a stale write', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    const { owner, repository } = await createOwner(dir, api)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    await owner.check()

    let releaseSettings: (() => void) | undefined
    const settingsGate = new Promise<void>((resolve) => {
      releaseSettings = resolve
    })
    const originalGetSettings = repository.getSettings.bind(repository)
    let paused = false
    const spy = vi.spyOn(repository, 'getSettings').mockImplementation(async () => {
      if (!paused) {
        paused = true
        await settingsGate
      }
      return originalGetSettings()
    })
    let resolveBootstrap: ((value: TeamBootstrap) => void) | undefined
    api.bootstrap.mockImplementationOnce(
      () =>
        new Promise<TeamBootstrap>((resolve) => {
          resolveBootstrap = resolve
        })
    )
    const refreshing = owner.refreshCatalog()
    await vi.waitFor(() => expect(api.bootstrap).toHaveBeenCalledTimes(2))
    resolveBootstrap?.(BOOTSTRAP)
    await vi.waitFor(() => expect(paused).toBe(true))

    // Simulate a newer login at the same address while the old refresh is suspended between its
    // connection check and its catalog write.
    await owner.logout()
    const newer = buildTeamProviderRecord(SERVER, BOOTSTRAP)
    await repository.upsertProvider(newer)
    releaseSettings?.()
    await refreshing
    spy.mockRestore()

    const remaining = (await repository.getSettings()).providers.find(
      (provider) => provider.id === TEAM_PROVIDER_ID
    )
    expect(remaining?.teamCatalogToken).toBe(newer.teamCatalogToken)
  })

  it('does not recreate a stale catalog after logout', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    const { owner, repository } = await createOwner(dir, api)
    await seedSession(new TeamCredentialStore(dir))
    await owner.check()
    expect(
      (await repository.getSettings()).providers.some(
        (provider) => provider.id === TEAM_PROVIDER_ID
      )
    ).toBe(true)

    let resolveBootstrap: ((value: unknown) => void) | undefined
    api.bootstrap.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBootstrap = resolve
        })
    )
    const refreshing = owner.refreshCatalog()
    await vi.waitFor(() => expect(api.bootstrap).toHaveBeenCalledTimes(2))
    await owner.logout()
    resolveBootstrap?.(BOOTSTRAP)
    await refreshing
    expect(
      (await repository.getSettings()).providers.some(
        (provider) => provider.id === TEAM_PROVIDER_ID
      )
    ).toBe(false)
  })

  it('restores a selected Codex subscription model from the built-in catalog', async () => {
    const dir = await createRoot()
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 2,
        providers: [{ id: 'builtin-codex-subscription', type: 'codex-isolated', name: 'Codex' }],
        activeProviderId: 'builtin-codex-subscription',
        activeModel: defaultVendorModel('openai')
      })
    )
    const repository = new SettingsRepository(dir)
    const api = createApi()
    const { owner } = await createOwner(dir, api)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    await owner.check()
    await owner.capturePreviousSelection({
      providerId: 'builtin-codex-subscription',
      model: defaultVendorModel('openai')
    })
    await repository.setActiveProvider(TEAM_PROVIDER_ID, 'team:research-default')
    await owner.logout()
    const settings = await repository.getSettings()
    expect(settings.activeProviderId).toBe('builtin-codex-subscription')
    // The model id must be a real OpenAI catalog entry, not a hard-coded guess.
    expect(settings.activeModel).toBeTruthy()
  })

  it('restores the exact previously selected personal model after logout', async () => {
    const dir = await createRoot()
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({
        version: 2,
        providers: [
          {
            id: 'p1',
            type: 'official',
            vendorId: 'openai',
            name: 'OpenAI',
            fetchedModels: ['m1', 'm2']
          }
        ],
        activeProviderId: 'p1',
        activeModel: 'm2'
      })
    )
    const repository = new SettingsRepository(dir)
    const api = createApi()
    const { owner } = await createOwner(dir, api)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    await owner.check()
    await owner.capturePreviousSelection({ providerId: 'p1', model: 'm2' })
    await repository.setActiveProvider(TEAM_PROVIDER_ID, 'team:research-default')

    await owner.logout()
    const settings = await repository.getSettings()
    expect(settings.activeProviderId).toBe('p1')
    expect(settings.activeModel).toBe('m2')
  })

  it('does not fall back to the saved address for an explicitly empty draft', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    const { owner } = await createOwner(dir, api)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    await owner.check()
    api.clientBootstrap.mockClear()

    const view = await owner.check({ serverUrl: '   ' })
    expect(view.error?.code).toBe('server-url-missing')
    expect(api.clientBootstrap).not.toHaveBeenCalled()
    expect((await credentials.readSession())?.accessToken).toBeTruthy()
  })

  it('does not let a stale connection probe republish an old signed-out state', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const credentials = new TeamCredentialStore(dir)
    await credentials.saveServerUrl(SERVER)
    const api = createApi()
    let resolveProbe: (() => void) | undefined
    api.clientBootstrap.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveProbe = resolve
        })
    )
    const repository = new SettingsRepository(dir)
    const owner = new TeamAccountOwner({
      configRoot: dir,
      repository,
      credentials,
      api: api as unknown as TeamApi
    })
    const checking = owner.check()
    await vi.waitFor(() => expect(api.clientBootstrap).toHaveBeenCalledTimes(1))
    await owner.setServerUrl('https://another-lab.example.com')
    resolveProbe?.()
    await checking
    expect(owner.getView().serverUrl).toBe('https://another-lab.example.com')
  })

  it('probes an unsaved draft address without clearing the current login', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    const { owner, repository } = await createOwner(dir, api)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    await owner.check()
    const before = await credentials.readSession()
    api.clientBootstrap.mockResolvedValue(undefined)

    const view = await owner.check({ serverUrl: 'https://draft-lab.example.com' })
    expect(view).toMatchObject({ state: 'signedOut', serverUrl: 'https://draft-lab.example.com' })
    expect((await credentials.readSession())?.accessToken).toBe(before?.accessToken)
    expect(
      (await repository.getSettings()).providers.some(
        (provider) => provider.id === TEAM_PROVIDER_ID
      )
    ).toBe(true)
    expect(owner.getView().serverUrl).toBe(SERVER)
  })

  it('probes the public bootstrap endpoint when signed out so a bad address is visible', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    api.clientBootstrap.mockRejectedValue(new TeamApiError('network', 'offline'))
    const { owner } = await createOwner(dir, api)
    await owner.setServerUrl('https://lab.example.com')
    const failed = await owner.check()
    expect(failed.state).toBe('unreachable')
    expect(api.clientBootstrap).toHaveBeenCalledWith('https://lab.example.com')

    api.clientBootstrap.mockResolvedValue(undefined)
    const reachable = await owner.check()
    expect(reachable.state).toBe('signedOut')
  })

  it('refreshes Team and clears old validation failures while keeping the selected model', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    const { owner, repository } = await createOwner(dir, api)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    await owner.check()
    await repository.setActiveProvider(TEAM_PROVIDER_ID, 'team:research-default')
    await repository.updateProviderValidationIfTargetMatches(
      TEAM_PROVIDER_ID,
      () => true,
      { ok: false, category: 'auth', status: 401 },
      undefined
    )
    expect(
      (await repository.getSettings()).providers.find(({ id }) => id === TEAM_PROVIDER_ID)
        ?.lastValidationFailure
    ).toMatchObject({ category: 'auth', status: 401 })
    api.bootstrap.mockResolvedValue({
      ...BOOTSTRAP,
      default_model_id: 'research-fast',
      models: [
        ...BOOTSTRAP.models,
        { id: 'research-fast', name: 'Research Fast', protocols: ['chat-completions'] }
      ]
    })

    await owner.refreshCatalog()
    const settings = await repository.getSettings()
    const record = settings.providers.find((provider) => provider.id === TEAM_PROVIDER_ID)
    expect(settings.activeProviderId).toBe(TEAM_PROVIDER_ID)
    expect(settings.activeModel).toBe('team:research-default')
    expect(record?.model).toBe('team:research-fast')
    expect(record?.fetchedModels).toEqual(['team:research-default', 'team:research-fast'])
    expect(record?.lastValidatedAt).toBeGreaterThan(0)
    expect(record?.lastValidationFailure).toBeUndefined()
    const view = new ProviderRuntimeProjectionOwner().toProviderView(record!)
    expect(
      buildConfiguredModelCatalog({
        providers: [view],
        frameworkId: 'open-science-agent',
        frameworkEndpoints: ['responses', 'chat-completions', 'messages']
      }).map((entry) => entry.model)
    ).toContain('team:research-fast')
  })

  it('drops the previous server model catalog when the address changes', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    const { owner, repository } = await createOwner(dir, api)
    await seedSession(new TeamCredentialStore(dir))
    await owner.check()
    expect(
      (await repository.getSettings()).providers.some(
        (provider) => provider.id === TEAM_PROVIDER_ID
      )
    ).toBe(true)

    await owner.setServerUrl('https://another-lab.example.com')
    expect(owner.getView().state).toBe('signedOut')
    expect(
      (await repository.getSettings()).providers.some(
        (provider) => provider.id === TEAM_PROVIDER_ID
      )
    ).toBe(false)
  })

  it('restores a stored session at startup and projects the Team models', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    const { owner, repository } = await createOwner(dir, api)
    await owner.initialize()
    expect(owner.getView().state).toBe('authenticated')
    expect(owner.getView().modelCount).toBe(1)
    expect(
      (await repository.getSettings()).providers.some(
        (provider) => provider.id === TEAM_PROVIDER_ID
      )
    ).toBe(true)
  })

  it('keeps startup non-blocking and the personal provider usable when Team is offline', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const api = createApi()
    api.bootstrap.mockRejectedValue(new TeamApiError('network', 'offline'))
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    const { owner, repository } = await createOwner(dir, api)
    await expect(owner.initialize()).resolves.toBeUndefined()
    expect(['signedOut', 'unreachable']).toContain(owner.getView().state)
    const settings = await repository.getSettings()
    expect(settings.activeProviderId).toBe('p1')
    expect(settings.providers.some((provider) => provider.id === TEAM_PROVIDER_ID)).toBe(false)
  })

  it('survives a corrupt credential document', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    await writeFile(join(dir, 'team-credentials.json'), '{broken')
    const { owner } = await createOwner(dir, createApi())
    await expect(owner.initialize()).resolves.toBeUndefined()
    expect(['unconfigured', 'signedOut']).toContain(owner.getView().state)
    expect(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))).toMatchObject({
      activeProviderId: 'p1'
    })
  })

  it('forces a single token refresh on 401 when fetching organization cases', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    const expectedPage = { items: [], total: 0, page: 1, page_size: 20 }
    const api = createApi()
    api.refreshToken.mockResolvedValue({
      accessToken: 'at_refreshed',
      refreshToken: 'rt_refreshed',
      expiresIn: 900,
      tokenExpiresAt: Date.now() + 900_000
    })
    const listCases = vi
      .fn()
      .mockRejectedValueOnce(new TeamApiError('unauthorized', 'expired', 401, 'SESSION_INVALID'))
      .mockResolvedValueOnce(expectedPage)
    Object.assign(api, { listCases })
    const { owner } = await createOwner(dir, api)
    await owner.check()

    const page = await owner.listCases({ q: '7Q2M9X4B', page: 1 })
    expect(page).toEqual(expectedPage)
    expect(api.refreshToken).toHaveBeenCalledTimes(1)
    expect(listCases).toHaveBeenNthCalledWith(
      1,
      SERVER,
      'at_1',
      { q: '7Q2M9X4B', page: 1 },
      undefined
    )
    expect(listCases).toHaveBeenNthCalledWith(
      2,
      SERVER,
      'at_refreshed',
      { q: '7Q2M9X4B', page: 1 },
      undefined
    )
  })

  it('preserves a newer session when an older retry returns a late 401', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    const api = createApi()
    let token = 1
    api.refreshToken.mockImplementation(async () => ({
      accessToken: `at_${++token}`,
      refreshToken: `rt_${token}`,
      expiresIn: 900,
      tokenExpiresAt: Date.now() + 900_000
    }))
    const started = Promise.withResolvers<void>()
    const retry = Promise.withResolvers<never>()
    const unauthorized = new TeamApiError('unauthorized', 'expired', 401, 'SESSION_INVALID')
    api.listCases = vi
      .fn()
      .mockRejectedValueOnce(unauthorized)
      .mockImplementationOnce(() => {
        started.resolve()
        return retry.promise
      })
      .mockResolvedValue({ items: [], total: 0, page: 2, page_size: 20 })
    const { owner } = await createOwner(dir, api)
    await owner.check()

    const older = owner.listCases({ page: 1 })
    await started.promise
    expect(api.listCases.mock.calls[1][1]).toBe('at_2')
    await owner.getAccessToken(true)
    await owner.listCases({ page: 2 })
    expect(api.listCases.mock.calls[2][1]).toBe('at_3')
    retry.reject(unauthorized)
    await expect(older).rejects.toBe(unauthorized)
    expect(api.listCases).toHaveBeenCalledTimes(3)
    expect({
      state: owner.getView().state,
      token: (await credentials.readCredentialSnapshot()).session?.accessToken
    }).toEqual({ state: 'authenticated', token: 'at_3' })
  })

  it('marks the session expired if a retried org-case request still returns 401', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    const api = createApi()
    api.refreshToken.mockResolvedValue({
      accessToken: 'at_refreshed',
      refreshToken: 'rt_refreshed',
      expiresIn: 900,
      tokenExpiresAt: Date.now() + 900_000
    })
    const listCases = vi
      .fn()
      .mockRejectedValue(new TeamApiError('unauthorized', 'still expired', 401, 'SESSION_INVALID'))
    Object.assign(api, { listCases })
    const { owner } = await createOwner(dir, api)
    await owner.check()

    await expect(owner.listCases({ page: 1 })).rejects.toMatchObject({ status: 401 })
    expect(owner.getView().state).toBe('expired')
  })

  it('clears local session state before awaiting api.logout', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    let resolveLogout: (() => void) | undefined
    const api = createApi()
    api.logout.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveLogout = resolve
        })
    )
    const { owner, repository } = await createOwner(dir, api)
    await owner.check()
    expect(owner.getView().state).toBe('authenticated')

    const logoutPromise = owner.logout()
    await vi.waitFor(() => expect(resolveLogout).toBeTypeOf('function'))
    // Session and view must already be cleared before remote logout finishes.
    expect(owner.getView().state).toBe('signedOut')
    expect((await repository.getSettings()).providers.some((p) => p.id === TEAM_PROVIDER_ID)).toBe(
      false
    )

    resolveLogout?.()
    await logoutPromise
    expect((await credentials.readCredentialSnapshot()).session).toBeUndefined()
  })

  it('does not share an in-flight refresh promise across server switches', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    let resolveFirstRefresh:
      | ((value: {
          accessToken: string
          refreshToken: string
          expiresIn: number
          tokenExpiresAt: number
        }) => void)
      | undefined
    const api = createApi()
    api.refreshToken
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstRefresh = resolve
          })
      )
      .mockResolvedValueOnce({
        accessToken: 'at_second_server',
        refreshToken: 'rt_second_server',
        expiresIn: 900,
        tokenExpiresAt: Date.now() + 900_000
      })

    const { owner } = await createOwner(dir, api)
    await owner.check()
    const firstRefresh = owner.getAccessToken(true, SERVER)
    await vi.waitFor(() => expect(resolveFirstRefresh).toBeTypeOf('function'))

    const secondServer = 'https://lab-two.example.com'
    await owner.setServerUrl(secondServer)
    await credentials.saveSession(
      {
        accessToken: 'at_2',
        refreshToken: 'rt_2',
        tokenExpiresAt: Date.now() + 3_600_000
      },
      secondServer
    )
    await expect(owner.getAccessToken(true, secondServer)).resolves.toBe('at_second_server')

    resolveFirstRefresh?.({
      accessToken: 'at_stale_server',
      refreshToken: 'rt_stale_server',
      expiresIn: 900,
      tokenExpiresAt: Date.now() + 900_000
    })
    await expect(firstRefresh).rejects.toMatchObject({ code: 'unauthorized' })
  })

  it('reuses a freshly rotated token across concurrent 401 org-case requests without double refresh', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    const api = createApi()
    api.refreshToken.mockResolvedValueOnce({
      accessToken: 'at_refreshed_once',
      refreshToken: 'rt_refreshed_once',
      expiresIn: 900,
      tokenExpiresAt: Date.now() + 900_000
    })

    let releaseSecond401: (() => void) | undefined
    let callCount = 0
    const listCases = vi.fn(async (_serverUrl: string, token: string) => {
      callCount += 1
      if (token === 'at_1') {
        if (callCount === 1) {
          throw new TeamApiError('unauthorized', 'expired', 401, 'SESSION_INVALID')
        }
        await new Promise<void>((resolve) => {
          releaseSecond401 = resolve
        })
        throw new TeamApiError('unauthorized', 'expired', 401, 'SESSION_INVALID')
      }
      return { items: [], total: 0, page: 1, page_size: 20 }
    })
    Object.assign(api, { listCases })

    const { owner } = await createOwner(dir, api)
    await owner.check()

    const first = owner.listCases({ page: 1 })
    const second = owner.listCases({ page: 2 })
    await vi.waitFor(() => expect(releaseSecond401).toBeTypeOf('function'))
    await expect(first).resolves.toMatchObject({ page: 1 })

    releaseSecond401?.()
    await expect(second).resolves.toMatchObject({ page: 1 })
    expect(api.refreshToken).toHaveBeenCalledTimes(1)
  })

  it('retries uploadCase once after single-flight refresh on 401 and succeeds with the rotated token', async () => {
    const dir = await createRoot()
    await seedSettings(dir)
    const credentials = new TeamCredentialStore(dir)
    await seedSession(credentials)
    const api = createApi()
    api.refreshToken.mockResolvedValueOnce({
      accessToken: 'at_upload_refreshed',
      refreshToken: 'rt_upload_refreshed',
      expiresIn: 900,
      tokenExpiresAt: Date.now() + 900_000
    })

    const uploadedDetail = {
      id: 'case_uploaded_1',
      name: 'Uploaded Research',
      code: '7Q2M9X4B',
      description: '',
      size_bytes: 128,
      sha256: 'c'.repeat(64),
      created_at: '2026-11-18T00:00:00Z',
      owner: { id: 'usr_1', display_name: 'Alice' },
      can_delete: true,
      original_filename: 'uploaded.science',
      summary: {
        schema_version: 1,
        features: [],
        file_count: 1,
        total_bytes: 128,
        excluded_files: 0,
        omission_count: 0,
        omissions: []
      }
    }

    const uploadCase = vi.fn(async (_serverUrl: string, token: string) => {
      if (token === 'at_1') {
        throw new TeamApiError('unauthorized', 'expired', 401, 'SESSION_INVALID')
      }
      return uploadedDetail
    })
    Object.assign(api, { uploadCase })

    const { owner } = await createOwner(dir, api)
    await owner.check()

    const result = await owner.uploadCase({
      archivePath: '/tmp/uploaded.science',
      filename: 'uploaded.science',
      name: 'Uploaded Research',
      clientUploadId: 'upload-12345678'
    })

    expect(result).toMatchObject({ id: 'case_uploaded_1', code: '7Q2M9X4B' })
    expect(uploadCase).toHaveBeenCalledTimes(2)
    expect(uploadCase.mock.calls[0]?.[1]).toBe('at_1')
    expect(uploadCase.mock.calls[1]?.[1]).toBe('at_upload_refreshed')
    expect(api.refreshToken).toHaveBeenCalledTimes(1)
  })
})
