import type { StoreApi } from 'zustand'
import { createStore } from 'zustand/vanilla'
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

import type {
  AgentFrameworkId,
  ProviderView,
  SettingsSnapshot,
  ValidateProviderResult
} from '../../../shared/settings'
import { createProviderAuthSlice, type ProviderAuthActions } from './settings-provider-auth-slice'
import { createSettingsWriteCoordinator } from './settings-write-coordinator'

type ProviderCommands = Pick<
  Window['api']['settings'],
  | 'getSettings'
  | 'upsertProvider'
  | 'deleteProvider'
  | 'setActiveProvider'
  | 'setAgentFramework'
  | 'validateProvider'
  | 'saveValidatedProvider'
  | 'addOnboardingKiloProvider'
  | 'cancelCodexLogin'
  | 'cancelClaudeLogin'
  | 'codeBuddyAccount'
  | 'loginIsolatedCodex'
  | 'logoutIsolatedCodex'
  | 'loginSharedClaude'
  | 'logoutSharedClaude'
  | 'loginIsolatedClaude'
  | 'loginIsolatedClaudeBrowser'
  | 'cancelIsolatedClaudeLogin'
  | 'logoutIsolatedClaude'
  | 'refreshProviderModels'
  | 'beginXaiOAuthLogin'
  | 'waitXaiOAuthLogin'
  | 'cancelXaiOAuthLogin'
  | 'logoutXaiOAuth'
>

type CommandMocks = { [Command in keyof ProviderCommands]: Mock }

type TestStore = ProviderAuthActions & {
  providers: ProviderView[]
  activeProviderId: string | undefined
  activeModel: string | undefined
  agentFrameworkId: AgentFrameworkId
  settingsWriteError: string | undefined
}

const provider = (id: string): ProviderView => ({
  id,
  type: 'custom',
  name: id,
  model: 'model-1',
  models: ['model-1'],
  supportsImageInput: false,
  hasKey: true,
  needsKey: false
})

const snapshot = (
  providers: ProviderView[] = [],
  patch: Partial<SettingsSnapshot> = {}
): SettingsSnapshot => ({
  claude: {},
  activeProviderId: undefined,
  providers,
  agentFrameworkId: 'claude-code',
  agentFrameworks: [],
  opencode: {},
  codex: {},
  codebuddy: {},
  claudeManaged: false,
  opencodeManaged: false,
  codexManaged: false,
  codebuddyManaged: false,
  reasoningEffort: 'default',
  notificationsEnabled: true,
  conversationSkillImportEnabled: true,
  appIconVariant: 'light',
  ...patch
})

const deferred = <T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
} => {
  let resolve: (value: T) => void = () => undefined
  let reject: (error: unknown) => void = () => undefined
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

const createCommands = (): CommandMocks => ({
  getSettings: vi.fn().mockResolvedValue(snapshot()),
  upsertProvider: vi.fn().mockResolvedValue(snapshot()),
  deleteProvider: vi.fn().mockResolvedValue(snapshot()),
  setActiveProvider: vi.fn().mockResolvedValue(snapshot()),
  setAgentFramework: vi.fn().mockResolvedValue(snapshot()),
  saveValidatedProvider: vi.fn(),
  addOnboardingKiloProvider: vi.fn(),
  validateProvider: vi.fn().mockResolvedValue({ ok: true, category: 'ok' }),
  cancelCodexLogin: vi.fn().mockResolvedValue(undefined),
  cancelClaudeLogin: vi.fn().mockResolvedValue(undefined),
  codeBuddyAccount: vi.fn(),
  loginIsolatedCodex: vi.fn().mockResolvedValue({ ok: true, category: 'ok' }),
  logoutIsolatedCodex: vi.fn().mockResolvedValue({ ok: true, category: 'ok' }),
  loginSharedClaude: vi.fn().mockResolvedValue({ ok: true, category: 'ok' }),
  logoutSharedClaude: vi.fn().mockResolvedValue({ ok: true, category: 'ok' }),
  loginIsolatedClaude: vi.fn().mockResolvedValue({ ok: true, category: 'ok' }),
  loginIsolatedClaudeBrowser: vi.fn().mockResolvedValue({ ok: true, category: 'ok' }),
  cancelIsolatedClaudeLogin: vi.fn().mockResolvedValue(undefined),
  logoutIsolatedClaude: vi.fn().mockResolvedValue({ ok: true, category: 'ok' }),
  beginXaiOAuthLogin: vi.fn().mockResolvedValue({
    userCode: 'ABCD-EFGH',
    verificationUri: 'https://auth.x.ai/activate',
    expiresAt: Date.now() + 60_000,
    intervalSeconds: 5
  }),
  waitXaiOAuthLogin: vi.fn().mockResolvedValue({ validation: { ok: true, category: 'ok' } }),
  cancelXaiOAuthLogin: vi.fn().mockResolvedValue(undefined),
  logoutXaiOAuth: vi.fn().mockResolvedValue(snapshot()),
  refreshProviderModels: vi
    .fn()
    .mockResolvedValue({ ok: true, category: 'ok', models: ['model-1'] })
})

const createHarness = (): {
  commands: CommandMocks
  refreshPreflight: Mock
  refreshFrameworkStatus: Mock
  reconcileSnapshot: Mock
  store: StoreApi<TestStore>
} => {
  const commands = createCommands()
  const refreshPreflight = vi.fn().mockResolvedValue(undefined)
  const refreshFrameworkStatus = vi.fn().mockResolvedValue(undefined)
  const reconcileSnapshot = vi.fn((next: SettingsSnapshot) => {
    store.setState({
      providers: next.providers,
      activeProviderId: next.activeProviderId,
      activeModel: next.activeModel,
      agentFrameworkId: next.agentFrameworkId
    })
  })
  const store = createStore<TestStore>((set, get) => {
    const writeCoordinator = createSettingsWriteCoordinator((settingsWriteError) =>
      set({ settingsWriteError })
    )
    return {
      providers: [],
      activeProviderId: undefined,
      activeModel: undefined,
      agentFrameworkId: 'claude-code',
      settingsWriteError: undefined,
      ...createProviderAuthSlice({
        get,
        getCommands: () => commands as unknown as ProviderCommands,
        reconcileSnapshot,
        refreshPreflight,
        refreshFrameworkStatus,
        writeCoordinator
      })
    }
  })

  return { commands, refreshPreflight, refreshFrameworkStatus, reconcileSnapshot, store }
}

describe('provider auth slice: persistence and validation', () => {
  it('keeps the committed CodeBuddy selection when its readiness refresh fails', async () => {
    const { commands, refreshPreflight, store } = createHarness()
    commands.codeBuddyAccount.mockResolvedValue({ ok: true, category: 'ok' })
    commands.getSettings.mockResolvedValue(
      snapshot([], {
        agentFrameworkId: 'codebuddy',
        activeProviderId: 'builtin-codebuddy-international',
        activeModel: 'default-model'
      })
    )
    refreshPreflight.mockRejectedValue(new Error('Readiness check unavailable'))

    await expect(
      store.getState().codeBuddyAccount({ action: 'activate', site: 'external' })
    ).resolves.toMatchObject({ ok: true })
    expect(store.getState()).toMatchObject({
      agentFrameworkId: 'codebuddy',
      activeProviderId: 'builtin-codebuddy-international',
      activeModel: 'default-model'
    })
  })

  it('returns the xAI login validation after reconciling settings without probing again', async () => {
    const { store, commands, reconcileSnapshot, refreshPreflight } = createHarness()
    const result = {
      accountEmail: 'test@example.com',
      validation: { ok: false, category: 'network', applied: true }
    }
    commands.waitXaiOAuthLogin.mockResolvedValue(result)
    await expect(store.getState().waitXaiOAuthLogin()).resolves.toEqual(result)
    expect(commands.waitXaiOAuthLogin).toHaveBeenCalledOnce()
    expect(commands.validateProvider).not.toHaveBeenCalled()
    expect(reconcileSnapshot).toHaveBeenCalledOnce()
    expect(refreshPreflight).toHaveBeenCalledOnce()
  })

  it('keeps saved configuration when prospective validation fails without reconciling or writing', async () => {
    const { store, commands, reconcileSnapshot, refreshPreflight } = createHarness()
    const existing = provider('saved')
    store.setState({ providers: [existing] })
    const result = { validation: { ok: false, category: 'auth' } }
    commands.saveValidatedProvider.mockResolvedValue(result)
    await expect(
      store.getState().saveValidatedProvider({ id: 'saved', type: 'custom', name: 'changed' })
    ).resolves.toEqual(result)
    expect(store.getState().providers).toEqual([existing])
    expect(commands.upsertProvider).not.toHaveBeenCalled()
    expect(reconcileSnapshot).not.toHaveBeenCalled()
    expect(refreshPreflight).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'reconciles a saved connection failure without a configuration commit (snapshot: %s)',
    async (withSnapshot) => {
      const { store, commands, reconcileSnapshot } = createHarness()
      const failed = {
        ...provider('saved'),
        lastValidationFailure: { at: 10, category: 'auth' as const, status: 403 }
      }
      const next = snapshot([failed])
      const result = {
        validation: { ok: false, category: 'auth', status: 403, applied: true },
        ...(withSnapshot ? { snapshot: next } : {})
      }
      commands.saveValidatedProvider.mockResolvedValue(result)
      commands.getSettings.mockResolvedValue(next)
      await expect(
        store.getState().saveValidatedProvider({ id: 'saved', type: 'custom', name: 'saved' })
      ).resolves.toEqual(result)
      expect(reconcileSnapshot).toHaveBeenCalledWith(next)
      expect(store.getState().providers[0].lastValidationFailure?.status).toBe(403)
      expect(commands.upsertProvider).not.toHaveBeenCalled()
    }
  )

  it('preserves a committed save identity if the subsequent snapshot refresh fails', async () => {
    const { store, commands } = createHarness()
    const result = { providerId: 'saved', validation: { ok: true, category: 'ok' } }
    commands.saveValidatedProvider.mockResolvedValue(result)
    commands.getSettings.mockRejectedValue(new Error('refresh unavailable'))
    await expect(
      store.getState().saveValidatedProvider({ type: 'custom', name: 'new' })
    ).resolves.toEqual({ ...result, refreshFailed: true })
    expect(commands.saveValidatedProvider).toHaveBeenCalledOnce()
    expect(commands.upsertProvider).not.toHaveBeenCalled()
  })

  let commands: CommandMocks
  let refreshPreflight: Mock
  let reconcileSnapshot: Mock
  let store: StoreApi<TestStore>

  beforeEach(() => {
    ;({ commands, refreshPreflight, reconcileSnapshot, store } = createHarness())
  })

  it.each([
    ['custom create', { type: 'custom', name: 'new' }, 'new', 'new'],
    ['custom edit', { id: 'old', type: 'custom', name: 'old' }, 'old', 'old'],
    ['Codex builtin', { id: 'ignored', type: 'codex-shared' }, 'old', 'builtin-codex-subscription'],
    ['Claude shared builtin', { type: 'claude-shared' }, 'old', 'builtin-claude-shared'],
    ['Claude isolated builtin', { type: 'claude-isolated' }, 'old', 'builtin-claude-isolated']
  ] as const)(
    'resolves the stable affected id for %s',
    async (_label, request, addedId, expected) => {
      store.setState({ providers: [provider('old')] })
      commands.upsertProvider.mockResolvedValue(snapshot([provider('old'), provider(addedId)]))

      await expect(store.getState().persistProvider(request)).resolves.toBe(expected)
      expect(reconcileSnapshot).toHaveBeenCalledOnce()
      expect(refreshPreflight).toHaveBeenCalledOnce()
    }
  )

  it('M04: returns the saved identity even when the derived preflight fails', async () => {
    commands.upsertProvider.mockResolvedValue(snapshot([provider('created')]))
    refreshPreflight.mockRejectedValue(new Error('preflight unavailable'))

    const saved = store.getState().persistProvider({ type: 'custom', name: 'new' })
    await expect(saved).resolves.toBe('created')
    expect(store.getState().providers.map(({ id }) => id)).toEqual(['created'])
    expect(commands.upsertProvider).toHaveBeenCalledOnce()
  })

  it('keeps failed validation, refreshes the authoritative provider, and does not roll back', async () => {
    const failed = { ok: false, category: 'auth' } satisfies ValidateProviderResult
    commands.upsertProvider.mockResolvedValue(snapshot([provider('new')]))
    commands.validateProvider.mockResolvedValue(failed)
    commands.getSettings.mockResolvedValue(snapshot([provider('new')]))

    await expect(store.getState().saveProvider({ type: 'custom', name: 'new' })).resolves.toEqual({
      providerId: 'new',
      validation: failed
    })

    expect(commands.validateProvider).toHaveBeenCalledWith({ providerId: 'new' })
    expect(commands.deleteProvider).not.toHaveBeenCalled()
    expect(reconcileSnapshot).toHaveBeenCalledTimes(2)
    expect(refreshPreflight).toHaveBeenCalledOnce()
  })

  it('validates a saved provider with the model selected for activation', async () => {
    commands.upsertProvider.mockResolvedValue(snapshot([provider('new')]))
    commands.getSettings.mockResolvedValue(snapshot([provider('new')]))

    await store.getState().saveProvider({ type: 'custom', name: 'new', model: ' model-a ' })

    expect(commands.validateProvider).toHaveBeenCalledWith({
      providerId: 'new',
      model: 'model-a'
    })
  })

  it('returns unknown without validating or refreshing when an upsert has no affected id', async () => {
    commands.upsertProvider.mockResolvedValue(snapshot([]))

    await expect(
      store.getState().saveProvider({ type: 'custom', name: 'missing' })
    ).resolves.toEqual({
      providerId: '',
      validation: { ok: false, category: 'unknown' }
    })

    expect(commands.validateProvider).not.toHaveBeenCalled()
    expect(commands.getSettings).not.toHaveBeenCalled()
    expect(refreshPreflight).not.toHaveBeenCalled()
  })

  it('keeps the active model when the manual onboarding connection fails', async () => {
    const validation = { ok: false, category: 'network' } satisfies ValidateProviderResult
    const saveValidatedProvider = vi.fn().mockResolvedValue({ validation })
    const setActiveProvider = vi.fn().mockResolvedValue(undefined)
    store.setState({ saveValidatedProvider, setActiveProvider })

    await expect(
      store.getState().saveAndActivateProvider({ type: 'custom', name: 'new', model: ' model-a ' })
    ).resolves.toEqual({ providerId: '', validation })
    expect(setActiveProvider).not.toHaveBeenCalled()
  })

  it('refreshes saved validation outcomes but leaves draft validation projection untouched', async () => {
    await store.getState().validateProvider({ draft: { type: 'custom', name: 'draft' } })
    expect(commands.getSettings).not.toHaveBeenCalled()
    expect(refreshPreflight).not.toHaveBeenCalled()

    await store.getState().validateProvider({ providerId: 'saved' })
    expect(commands.getSettings).toHaveBeenCalledOnce()
    expect(refreshPreflight).toHaveBeenCalledOnce()
  })
})

describe('provider auth slice: authentication and catalogs', () => {
  let commands: CommandMocks
  let refreshPreflight: Mock
  let reconcileSnapshot: Mock
  let store: StoreApi<TestStore>

  beforeEach(() => {
    ;({ commands, refreshPreflight, reconcileSnapshot, store } = createHarness())
    commands.getSettings.mockResolvedValue(snapshot([provider('authenticated')]))
  })

  it.each([
    ['loginIsolatedCodex', 'loginIsolatedCodex'],
    ['logoutIsolatedCodex', 'logoutIsolatedCodex'],
    ['loginSharedClaude', 'loginSharedClaude'],
    ['logoutSharedClaude', 'logoutSharedClaude'],
    ['loginIsolatedClaudeBrowser', 'loginIsolatedClaudeBrowser'],
    ['logoutIsolatedClaude', 'logoutIsolatedClaude']
  ] as const)('%s reconciles the recorded outcome and preflight', async (action, command) => {
    commands[command].mockResolvedValue({ ok: false, category: 'auth' })

    await expect(store.getState()[action]()).resolves.toEqual({ ok: false, category: 'auth' })
    expect(commands[command]).toHaveBeenCalledOnce()
    expect(reconcileSnapshot).toHaveBeenCalledOnce()
    expect(refreshPreflight).toHaveBeenCalledOnce()
  })

  it('forwards an isolated Claude token before reconciling its recorded outcome', async () => {
    await store.getState().loginIsolatedClaude('sk-ant-test')

    expect(commands.loginIsolatedClaude).toHaveBeenCalledWith('sk-ant-test')
    expect(reconcileSnapshot).toHaveBeenCalledOnce()
    expect(refreshPreflight).toHaveBeenCalledOnce()
  })

  it('routes cancellation to each existing command without snapshot reconciliation', async () => {
    await Promise.all([
      store.getState().cancelCodexLogin(),
      store.getState().cancelSharedClaudeLogin(),
      store.getState().cancelIsolatedClaudeLogin()
    ])

    expect(commands.cancelCodexLogin).toHaveBeenCalledOnce()
    expect(commands.cancelClaudeLogin).toHaveBeenCalledOnce()
    expect(commands.cancelIsolatedClaudeLogin).toHaveBeenCalledOnce()
    expect(commands.getSettings).not.toHaveBeenCalled()
    expect(refreshPreflight).not.toHaveBeenCalled()
  })

  it.each(['edited', 'deleted'] as const)(
    'reconciles the %s provider state when a model refresh is discarded',
    async (change) => {
      const pending = deferred<{ ok: boolean; category: 'unknown'; message: string }>()
      const stale = { ...provider('saved'), name: 'Old name', models: ['old-model'] }
      const current = { ...provider('saved'), name: 'New name', models: ['new-model'] }
      store.setState({ providers: [stale] })
      commands.refreshProviderModels.mockReturnValueOnce(pending.promise)

      const refreshing = store.getState().refreshProviderModels('saved')
      const authoritative = snapshot(change === 'deleted' ? [] : [current])
      commands.getSettings.mockResolvedValueOnce(authoritative)
      const discarded = {
        ok: false,
        category: 'unknown' as const,
        message: 'The provider changed while loading models. Try again.'
      }
      pending.resolve(discarded)

      await expect(refreshing).resolves.toEqual(discarded)
      expect(store.getState().providers).toEqual(authoritative.providers)
    }
  )

  it('reconciles model catalog results after successful and failed vendor fetches', async () => {
    await store.getState().refreshProviderModels('saved')
    expect(commands.getSettings).toHaveBeenCalledOnce()
    expect(reconcileSnapshot).toHaveBeenCalledOnce()

    commands.refreshProviderModels.mockResolvedValue({
      ok: false,
      category: 'auth',
      message: 'nope'
    })
    await store.getState().refreshProviderModels('saved')
    expect(commands.getSettings).toHaveBeenCalledTimes(2)
    expect(reconcileSnapshot).toHaveBeenCalledTimes(2)
  })

  it('returns a successful preview without reading settings and preserves a committed refresh on read failure', async () => {
    const result = { ok: true, category: 'ok' as const, models: ['new'] }
    commands.refreshProviderModels.mockResolvedValue(result)
    commands.getSettings.mockRejectedValue(new Error('settings unavailable'))
    await expect(
      store.getState().refreshProviderModels({ draft: { type: 'official', vendorId: 'anthropic' } })
    ).resolves.toEqual(result)
    expect(commands.getSettings).not.toHaveBeenCalled()
    await expect(store.getState().refreshProviderModels('saved')).resolves.toEqual({
      ...result,
      refreshFailed: true
    })
  })

  it('preserves a discarded model refresh error when snapshot reconciliation fails', async () => {
    const discarded = {
      ok: false,
      category: 'unknown' as const,
      message: 'The provider changed while loading models. Try again.'
    }
    commands.refreshProviderModels.mockResolvedValueOnce(discarded)
    commands.getSettings.mockRejectedValueOnce(new Error('settings unavailable'))

    await expect(store.getState().refreshProviderModels('saved')).resolves.toEqual(discarded)
    expect(reconcileSnapshot).not.toHaveBeenCalled()
  })

  it('deletes through the authoritative snapshot and then refreshes readiness', async () => {
    commands.deleteProvider.mockResolvedValue(snapshot([provider('remaining')]))

    await store.getState().deleteProvider('removed', 'inherit')

    expect(commands.deleteProvider).toHaveBeenCalledWith({
      id: 'removed',
      scenarioModelHandling: 'inherit'
    })
    expect(store.getState().providers.map(({ id }) => id)).toEqual(['remaining'])
    expect(refreshPreflight).toHaveBeenCalledOnce()
  })
})

describe('provider auth slice: active selections', () => {
  it('normalizes an empty model and applies only the newest active-provider completion', async () => {
    const { commands, refreshPreflight, store } = createHarness()
    const first = deferred<SettingsSnapshot>()
    const second = deferred<SettingsSnapshot>()
    commands.setActiveProvider
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)

    const stale = store.getState().setActiveProvider('first', '')
    const current = store.getState().setActiveProvider('second', 'model-2')
    expect(commands.setActiveProvider).toHaveBeenNthCalledWith(1, {
      id: 'first',
      model: undefined
    })

    second.resolve(
      snapshot([provider('second')], { activeProviderId: 'second', activeModel: 'model-2' })
    )
    await current
    first.resolve(snapshot([provider('first')], { activeProviderId: 'first' }))
    await stale

    expect(store.getState()).toMatchObject({ activeProviderId: 'second', activeModel: 'model-2' })
    expect(refreshPreflight).toHaveBeenCalledOnce()
  })

  it('preserves rejection and exposes a path-safe active-provider write error', async () => {
    const { commands, store } = createHarness()
    const error = new Error('/Users/example/settings.json unavailable')
    commands.setActiveProvider.mockRejectedValue(error)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await expect(store.getState().setActiveProvider('next')).rejects.toBe(error)
    expect(store.getState().settingsWriteError).toBe('active-provider')
    expect(store.getState().settingsWriteError).not.toContain('/Users/example')
  })

  it('reconciles a framework before detection and keeps the saved choice if detection fails', async () => {
    const { commands, refreshFrameworkStatus, store } = createHarness()
    const error = new Error('probe unavailable')
    commands.setAgentFramework.mockResolvedValue(snapshot([], { agentFrameworkId: 'codex' }))
    refreshFrameworkStatus.mockRejectedValue(error)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await store.getState().setAgentFramework('codex')

    expect(store.getState().agentFrameworkId).toBe('codex')
    expect(refreshFrameworkStatus).toHaveBeenCalledWith('codex')
    expect(commands.setAgentFramework.mock.invocationCallOrder[0]).toBeLessThan(
      refreshFrameworkStatus.mock.invocationCallOrder[0]
    )
    expect(store.getState().settingsWriteError).toBeUndefined()
    expect(consoleError).toHaveBeenCalledWith('Failed to refresh agent framework status', error)
  })

  it('fences an older framework completion before reconciliation and runtime detection', async () => {
    const { commands, refreshFrameworkStatus, store } = createHarness()
    const first = deferred<SettingsSnapshot>()
    const second = deferred<SettingsSnapshot>()
    commands.setAgentFramework
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)

    const stale = store.getState().setAgentFramework('opencode')
    const current = store.getState().setAgentFramework('codex')
    second.resolve(snapshot([], { agentFrameworkId: 'codex' }))
    await current
    first.resolve(snapshot([], { agentFrameworkId: 'opencode' }))
    await stale

    expect(store.getState().agentFrameworkId).toBe('codex')
    expect(refreshFrameworkStatus).toHaveBeenCalledOnce()
    expect(refreshFrameworkStatus).toHaveBeenCalledWith('codex')
  })
})
