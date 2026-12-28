import { describe, expect, it, vi } from 'vitest'

import { parseSettingsSnapshot } from '../../shared/settings-runtime'
import { RENDERER_CONTRACT_GROUPS } from '../../shared/renderer-contract-catalog'
import {
  createApplicationCommandRouter,
  type ApplicationCallerLease,
  type ApplicationCommand,
  type ApplicationInvocation
} from '../application-command-router'
import { createWebCallerContext, createElectronCallerContext } from '../caller-context'
import {
  registerCoreSettingsApplicationCommands,
  settingsCoreApplicationCommandGroup,
  settingsCoreApplicationCommands,
  type CoreSettingsApplicationCommandDependencies
} from './application-commands'
import { SettingsSnapshotCommitOwner } from './settings-snapshot-commit-owner'

const validSnapshot = (): ReturnType<typeof parseSettingsSnapshot> =>
  parseSettingsSnapshot({
    providers: [],
    agentFrameworks: [],
    agentFrameworkId: 'opencode',
    claude: {},
    opencode: {}
  })

const passThroughSnapshotCommits = {
  currentSnapshotAfter: (pending: Promise<unknown>) => pending,
  projectAfter: (pending: Promise<unknown>) => pending,
  readCurrentSnapshot: () => Promise.resolve(validSnapshot())
} as unknown as SettingsSnapshotCommitOwner

const deferred = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const expectedChannels = [
  'settings:cancel-claude-login',
  'settings:cancel-codex-login',
  'settings:cancel-isolated-claude-login',
  'settings:check-environment',
  'settings:detect-claude',
  'settings:detect-codebuddy',
  'settings:detect-codex',
  'settings:detect-opencode',
  'settings:get-connector-detail',
  'settings:get-classification',
  'settings:get-speech-models',
  'settings:update-speech-models',
  'settings:test-speech-model',
  'settings:cancel-speech-test',
  'settings:test-image-model',
  'settings:refresh-image-model-catalog',
  'settings:get-image-models',
  'settings:update-image-models',
  'settings:get-github-token-status',
  'settings:get-package-mirror',
  'settings:review-notebook-private-destination',
  'settings:get-source-link-metadata',
  'settings:get-source-link-image',
  'settings:get-notebook-network-status',
  'settings:get-local-shell-runtime-preference',
  'settings:get-wsl2-bash-preview-status',
  'settings:get-wsl-setup-status',
  'settings:get-preflight',
  'settings:get-settings',
  'settings:resolve-skill-document',
  'settings:list-agent-home-skills',
  'settings:preview-custom-server-template-export',
  'settings:get-skill-detail',
  'settings:install-claude',
  'settings:install-codebuddy',
  'settings:install-pi',
  'settings:install-codex',
  'settings:install-opencode',
  'settings:install-notebook-network',
  'settings:cancel-notebook-network-setup',
  'settings:remove-notebook-network',
  'settings:encryption-available',
  'settings:npm-available',
  'settings:list-app-icons',
  'settings:list-connectors',
  'settings:list-skills',
  'settings:list-skill-marketplace',
  'settings:list-skill-marketplace-sources',
  'settings:inspect-skill-marketplace-source',
  'settings:add-skill-marketplace-source',
  'settings:remove-skill-marketplace-source',
  'settings:get-skill-marketplace-batch',
  'settings:stop-skill-marketplace-batch',
  'settings:get-skill-marketplace-detail',
  'settings:mark-onboarding-complete',
  'settings:add-onboarding-kilo-provider',
  'settings:preview-agent-home-skill',
  'settings:preview-github-skill',
  'settings:preview-skill-zip',
  'settings:probe-wsl-setup',
  'settings:install-wsl-platform',
  'settings:install-missing-wsl-dependencies',
  'settings:create-wsl-support-handoff',
  'settings:install-recommended-wsl-distro',
  'settings:open-wsl-terminal',
  'settings:refresh-provider-models',
  'settings:list-skill-sources',
  'settings:add-skill-source',
  'settings:remove-skill-source',
  'settings:scan-repo-skills',
  'settings:save-github-token',
  'settings:remove-github-token',
  'settings:set-app-icon-variant',
  'settings:set-close-preference',
  'settings:set-default-permission-profile',
  'settings:set-notebook-folder-restriction-enabled',
  'settings:set-notifications-enabled',
  'settings:set-show-notification-content',
  'settings:set-package-mirror',
  'settings:set-network-proxy',
  'settings:set-notebook-network',
  'settings:set-project-files-filter',
  'settings:set-reviewer-model',
  'settings:set-prompt-optimization-model',
  'settings:select-wsl-profile',
  'settings:switch-local-shell-to-powershell',
  'settings:use-wsl2-bash',
  'settings:set-session-details-model',
  'settings:set-subagent-model',
  'settings:set-vision-model',
  'settings:update-classification',
  'settings:test-classification',
  'settings:save-validated-provider',
  'settings:validate-provider'
] as const

type CommandArgs<Command> =
  Command extends ApplicationCommand<string, infer Args, unknown> ? Args : never

const callerLease = (): ApplicationCallerLease =>
  Object.freeze({
    leaseId: 'settings-client',
    generation: 1,
    signal: new AbortController().signal,
    isCurrent: () => true
  })

const invocation = <Args extends readonly unknown[]>(
  args: Args,
  location: 'local' | 'remote' = 'local'
): ApplicationInvocation<Args> =>
  Object.freeze({
    callerContext: createWebCallerContext('settings-client', { location }),
    callerLease: callerLease(),
    args
  })

const createDependencies = (
  snapshotCommits: SettingsSnapshotCommitOwner = passThroughSnapshotCommits
): Readonly<{
  appearance: ReturnType<typeof vi.fn>
  switchToPowerShell: ReturnType<typeof vi.fn>
  useWsl2Bash: ReturnType<typeof vi.fn>
  dependencies: CoreSettingsApplicationCommandDependencies
  emitInstallEvent: ReturnType<typeof vi.fn>
  serviceMethod: (
    name: keyof CoreSettingsApplicationCommandDependencies['service']
  ) => ReturnType<typeof vi.fn>
}> => {
  const methods = new Map<PropertyKey, ReturnType<typeof vi.fn>>()
  const service = new Proxy(
    {},
    {
      get: (_target, property) => {
        let method = methods.get(property)
        if (!method) {
          method = vi.fn()
          methods.set(property, method)
        }
        return method
      }
    }
  ) as CoreSettingsApplicationCommandDependencies['service']
  const appearance = vi.fn()
  const switchToPowerShell = vi.fn()
  const useWsl2Bash = vi.fn()
  const emitInstallEvent = vi.fn()

  return {
    appearance,
    switchToPowerShell,
    useWsl2Bash,
    dependencies: {
      service,
      runtime: {
        refreshProviderModels: (request) => service.refreshProviderModels(request),
        saveValidatedProvider: vi.fn()
      },
      appearance: { setAppIconVariant: appearance },
      localShell: { switchToPowerShell, useWsl2Bash },
      snapshotCommits,
      emitInstallEvent,
      listAppIconPreviews: vi.fn(() => [])
    },
    emitInstallEvent,
    serviceMethod: (name) => service[name] as ReturnType<typeof vi.fn>
  }
}

describe('Settings core application commands', () => {
  it('validates snapshot reads for local and remote callers without rewriting optional preferences', async () => {
    const snapshot = validSnapshot()
    const getSettingsView = vi.fn().mockResolvedValue(snapshot)
    const events = { publish: vi.fn() }
    const { dependencies } = createDependencies(
      new SettingsSnapshotCommitOwner({ getSettingsView }, events)
    )
    const router = createApplicationCommandRouter()
    registerCoreSettingsApplicationCommands(router.registrar, dependencies)
    for (const location of ['local', 'remote'] as const) {
      const read = (args: readonly unknown[] = []): Promise<unknown> =>
        router.dispatcher.invoke(
          settingsCoreApplicationCommands.getSettings,
          invocation(args as readonly [], location)
        )
      await expect(read()).resolves.toBe(snapshot)
      expect(snapshot).not.toHaveProperty('localePreference')
      await expect(read(['unexpected'])).rejects.toMatchObject({
        code: 'invalid-command-arguments'
      })
      getSettingsView.mockResolvedValueOnce({ ...snapshot, providers: null })
      await expect(read()).rejects.toMatchObject({ code: 'invalid-command-result' })
      getSettingsView.mockRejectedValueOnce(
        Object.assign(new Error('private path'), { code: 'EACCES' })
      )
      await expect(read()).rejects.toMatchObject({ code: 'settings-storage-unavailable' })
      await expect(read()).resolves.toBe(snapshot)
    }
    expect(events.publish).not.toHaveBeenCalled()
  })

  it('returns validated-save outcomes intact through local and remote command serialization', async () => {
    const { dependencies, serviceMethod } = createDependencies()
    const result = {
      validation: { ok: true, category: 'ok' as const },
      providerId: 'committed',
      runtimeReconnectFailed: true
    }
    vi.mocked(dependencies.runtime.saveValidatedProvider).mockResolvedValue(result)
    const router = createApplicationCommandRouter()
    registerCoreSettingsApplicationCommands(router.registrar, dependencies)
    serviceMethod('validateProvider').mockResolvedValue(result.validation)
    for (const location of ['local', 'remote'] as const) {
      const edit = {
        id: 'committed',
        type: 'custom' as const,
        allowInsecureHttp: location === 'remote'
      }
      const validate = { providerId: edit.id, allowInsecureHttp: edit.allowInsecureHttp }
      const returned = await router.dispatcher.invoke(
        settingsCoreApplicationCommands.saveValidatedProvider,
        invocation([edit] as const, location)
      )
      expect(dependencies.runtime.saveValidatedProvider).toHaveBeenLastCalledWith({
        ...edit,
        allowInsecureHttp: location === 'local'
      })
      await expect(
        router.dispatcher.invoke(
          settingsCoreApplicationCommands.validateProvider,
          invocation([validate] as const, location)
        )
      ).resolves.toEqual(result.validation)
      expect(serviceMethod('validateProvider')).toHaveBeenLastCalledWith({
        ...validate,
        allowInsecureHttp: location === 'local'
      })
      expect(JSON.parse(JSON.stringify(returned))).toEqual(result)
    }
  })

  it('dispatches queue progress and identity-bound stop from local and remote callers', async () => {
    const { dependencies, serviceMethod } = createDependencies()
    const router = createApplicationCommandRouter()
    registerCoreSettingsApplicationCommands(router.registrar, dependencies)
    serviceMethod('getSkillMarketplaceBatch').mockReturnValue(null)
    serviceMethod('stopSkillMarketplaceBatch').mockReturnValue(true)
    for (const location of ['local', 'remote'] as const) {
      await expect(
        router.dispatcher.invoke(
          settingsCoreApplicationCommands.getSkillMarketplaceBatch,
          invocation([] as const, location)
        )
      ).resolves.toBeNull()
      await expect(
        router.dispatcher.invoke(
          settingsCoreApplicationCommands.stopSkillMarketplaceBatch,
          invocation(['current-batch'] as const, location)
        )
      ).resolves.toBe(true)
    }
    expect(serviceMethod('stopSkillMarketplaceBatch')).toHaveBeenCalledWith('current-batch')
  })
  it('dispatches read-only Skill Marketplace browsing from local and remote callers', async () => {
    const { dependencies, serviceMethod } = createDependencies()
    const router = createApplicationCommandRouter()
    registerCoreSettingsApplicationCommands(router.registrar, dependencies)
    const result = { ok: true, value: { entries: [] } }
    const request = { snapshotId: 'a'.repeat(64), id: 'abstract-trimmer' }
    serviceMethod('listSkillMarketplace').mockResolvedValue(result)
    serviceMethod('getSkillMarketplaceDetail').mockResolvedValue(result)
    for (const location of ['local', 'remote'] as const) {
      await expect(
        router.dispatcher.invoke(
          settingsCoreApplicationCommands.listSkillMarketplace,
          invocation([{ snapshotId: request.snapshotId }] as const, location)
        )
      ).resolves.toBe(result)
      await expect(
        router.dispatcher.invoke(
          settingsCoreApplicationCommands.getSkillMarketplaceDetail,
          invocation([request] as const, location)
        )
      ).resolves.toBe(result)
    }
    expect(serviceMethod('getSkillMarketplaceDetail')).toHaveBeenCalledWith(request)
    expect(serviceMethod('listSkillMarketplace')).toHaveBeenCalledWith({
      snapshotId: request.snapshotId
    })
  })
  it('dispatches Skill Marketplace source management commands to the service', async () => {
    const { dependencies, serviceMethod } = createDependencies()
    const router = createApplicationCommandRouter()
    registerCoreSettingsApplicationCommands(router.registrar, dependencies)
    serviceMethod('listSkillMarketplaceSources').mockResolvedValue([])
    serviceMethod('inspectSkillMarketplaceSource').mockResolvedValue({
      candidateToken: 'tok',
      kind: 'github',
      name: 'Repo',
      url: 'https://github.com/o/r',
      trust: 'user-approved'
    })
    serviceMethod('addSkillMarketplaceSource').mockResolvedValue({
      id: 'github-1',
      kind: 'github',
      name: 'Repo',
      url: 'https://github.com/o/r',
      trust: 'user-approved',
      removable: true
    })
    serviceMethod('removeSkillMarketplaceSource').mockResolvedValue(true)

    await expect(
      router.dispatcher.invoke(
        settingsCoreApplicationCommands.listSkillMarketplaceSources,
        invocation([])
      )
    ).resolves.toEqual([])
    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.inspectSkillMarketplaceSource,
      invocation([{ url: 'o/r' }] as const)
    )
    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.addSkillMarketplaceSource,
      invocation([{ candidateToken: 'tok' }] as const)
    )
    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.removeSkillMarketplaceSource,
      invocation([{ sourceId: 'github-1' }] as const)
    )
    expect(serviceMethod('listSkillMarketplaceSources')).toHaveBeenCalledWith()
    expect(serviceMethod('inspectSkillMarketplaceSource')).toHaveBeenCalledWith(
      { url: 'o/r' },
      'web:settings-client'
    )
    expect(serviceMethod('addSkillMarketplaceSource')).toHaveBeenCalledWith(
      {
        candidateToken: 'tok'
      },
      'web:settings-client'
    )
    expect(serviceMethod('removeSkillMarketplaceSource')).toHaveBeenCalledWith({
      sourceId: 'github-1'
    })
  })
  it('routes model refresh through the runtime workflow before publishing the snapshot', async () => {
    const { dependencies, serviceMethod } = createDependencies()
    const result = { ok: true, category: 'ok', models: ['new-default'] } as const
    const refreshProviderModels = vi.fn().mockResolvedValue(result)
    const router = createApplicationCommandRouter()
    registerCoreSettingsApplicationCommands(router.registrar, {
      ...dependencies,
      runtime: { refreshProviderModels, saveValidatedProvider: vi.fn() }
    })
    for (const location of ['local', 'remote'] as const) {
      const request = { providerId: 'provider-1', allowInsecureHttp: location === 'remote' }
      await expect(
        router.dispatcher.invoke(
          settingsCoreApplicationCommands.refreshProviderModels,
          invocation([request] as const, location)
        )
      ).resolves.toEqual(result)
      expect(refreshProviderModels).toHaveBeenLastCalledWith({
        providerId: 'provider-1',
        allowInsecureHttp: location === 'local'
      })
    }
    expect(serviceMethod('refreshProviderModels')).not.toHaveBeenCalled()
  })

  it('returns and publishes current snapshots when an older command result resolves late', async () => {
    const currentSnapshot = {
      claude: {},
      providers: [],
      notificationsEnabled: false,
      showNotificationContent: false
    }
    const staleSnapshot = { claude: {}, providers: [], notificationsEnabled: false }
    const staleMutation = deferred<typeof staleSnapshot>()
    const published: unknown[] = []
    const snapshotCommits = new SettingsSnapshotCommitOwner(
      { getSettingsView: vi.fn().mockResolvedValue(currentSnapshot) },
      {
        publish: (channel, payload) => {
          if (channel === 'settings:changed') published.push(payload)
        }
      }
    )
    const { dependencies, serviceMethod } = createDependencies(snapshotCommits)
    serviceMethod('setNotificationsEnabled').mockReturnValueOnce(staleMutation.promise)
    serviceMethod('setShowNotificationContent').mockResolvedValueOnce({
      ...currentSnapshot,
      notificationsEnabled: true
    })
    const router = createApplicationCommandRouter()
    registerCoreSettingsApplicationCommands(router.registrar, dependencies)

    const older = router.dispatcher.invoke(
      settingsCoreApplicationCommands.setNotificationsEnabled,
      invocation([{ enabled: false }] as const)
    )
    const newer = router.dispatcher.invoke(
      settingsCoreApplicationCommands.setShowNotificationContent,
      invocation([{ enabled: false }] as const)
    )

    await expect(newer).resolves.toBe(currentSnapshot)
    staleMutation.resolve(staleSnapshot)
    await expect(older).resolves.toBe(currentSnapshot)
    expect(published).toEqual([currentSnapshot, currentSnapshot])
  })

  it('commits notebook network writes through the authoritative snapshot owner', async () => {
    const currentSnapshot = {
      claude: {},
      providers: [],
      notebookNetwork: {
        allowedDomains: ['pypi.org'],
        disabledOpenScienceDomainGroups: [],
        disabledOpenScienceDomains: []
      }
    }
    const savedNetwork = currentSnapshot.notebookNetwork
    const published: unknown[] = []
    const snapshotCommits = new SettingsSnapshotCommitOwner(
      { getSettingsView: vi.fn().mockResolvedValue(currentSnapshot) },
      {
        publish: (channel, payload) => {
          if (channel === 'settings:changed') published.push(payload)
        }
      }
    )
    const { dependencies, serviceMethod } = createDependencies(snapshotCommits)
    serviceMethod('setNotebookNetwork').mockResolvedValue(savedNetwork)
    const router = createApplicationCommandRouter()
    registerCoreSettingsApplicationCommands(router.registrar, dependencies)

    await expect(
      router.dispatcher.invoke(
        settingsCoreApplicationCommands.setNotebookNetwork,
        invocation([savedNetwork] as const)
      )
    ).resolves.toBe(savedNetwork)
    expect(published).toEqual([currentSnapshot])
  })

  it('routes local WSL setup commands through the Settings owner', async () => {
    const { dependencies, serviceMethod, switchToPowerShell, useWsl2Bash } = createDependencies()
    const snapshot = { state: 'ready', distros: [], operationReference: 'wsl-setup-1' }
    serviceMethod('probeWslSetup').mockResolvedValue(snapshot)
    serviceMethod('selectWslProfile').mockResolvedValue(snapshot)
    const router = createApplicationCommandRouter()
    registerCoreSettingsApplicationCommands(router.registrar, dependencies)

    await expect(
      router.dispatcher.invoke(
        settingsCoreApplicationCommands.probeWslSetup,
        invocation([] as const)
      )
    ).resolves.toBe(snapshot)
    const switched = {
      runtimeBinding: { kind: 'powershell' as const, version: '7.6' as const },
      appliesTo: 'subsequent-executions' as const,
      wslProfilePreserved: true
    }
    switchToPowerShell.mockResolvedValue(switched)
    const wslEnabled = {
      runtime: 'wsl2-bash' as const,
      selection: { distro: 'Ubuntu-24.04', user: 'scientist' },
      appliesTo: 'subsequent-executions' as const
    }
    useWsl2Bash.mockResolvedValue(wslEnabled)
    await expect(
      router.dispatcher.invoke(
        settingsCoreApplicationCommands.switchLocalShellToPowerShell,
        invocation([] as const)
      )
    ).resolves.toBe(switched)
    await expect(
      router.dispatcher.invoke(settingsCoreApplicationCommands.useWsl2Bash, invocation([] as const))
    ).resolves.toBe(wslEnabled)
    await expect(
      router.dispatcher.invoke(
        settingsCoreApplicationCommands.selectWslProfile,
        invocation([{ distro: 'Ubuntu-24.04', user: 'scientist' }] as const)
      )
    ).resolves.toBe(snapshot)
    expect(serviceMethod('probeWslSetup')).toHaveBeenCalledOnce()
    expect(serviceMethod('selectWslProfile')).toHaveBeenCalledWith({
      distro: 'Ubuntu-24.04',
      user: 'scientist'
    })
    expect(switchToPowerShell).toHaveBeenCalledOnce()
    expect(useWsl2Bash).toHaveBeenCalledOnce()
  })

  it('routes revision-bound WSL dependency installation only for a local caller', async () => {
    const { dependencies, serviceMethod } = createDependencies()
    const snapshot = { state: 'ready', distros: [], operationReference: 'dependencies-1' }
    const request = { expectedRevision: 17 }
    serviceMethod('installMissingWslDependencies').mockResolvedValue(snapshot)
    const router = createApplicationCommandRouter()
    registerCoreSettingsApplicationCommands(router.registrar, dependencies)

    await expect(
      router.dispatcher.invoke(
        settingsCoreApplicationCommands.installMissingWslDependencies,
        invocation([request] as const)
      )
    ).resolves.toBe(snapshot)
    expect(serviceMethod('installMissingWslDependencies')).toHaveBeenCalledWith(request)

    await expect(
      router.dispatcher.invoke(
        settingsCoreApplicationCommands.installMissingWslDependencies,
        invocation([request] as const, 'remote')
      )
    ).rejects.toThrow(
      'Channel only available from the local app: settings:install-missing-wsl-dependencies'
    )
    expect(serviceMethod('installMissingWslDependencies')).toHaveBeenCalledOnce()
  })

  it('installs the exact command inventory and dispatches a remote-safe preflight query', async () => {
    const { dependencies, serviceMethod } = createDependencies()
    const preflight = { agentReady: true }
    serviceMethod('getPreflight').mockResolvedValue(preflight)
    const router = createApplicationCommandRouter()
    registerCoreSettingsApplicationCommands(router.registrar, dependencies)
    const settingsChannels = RENDERER_CONTRACT_GROUPS.find(
      (group) => group.capability === 'settings'
    )?.contracts.map((contract) => contract.channel)

    expect(settingsCoreApplicationCommandGroup.commands.map((command) => command.name)).toEqual(
      expectedChannels
    )
    expect(settingsChannels).toEqual(expect.arrayContaining([...expectedChannels]))
    expect(router.dispatcher.commandNames()).toEqual([...expectedChannels].sort())
    await expect(
      router.dispatcher.invoke(
        settingsCoreApplicationCommands.getPreflight,
        invocation([] as const, 'remote')
      )
    ).resolves.toBe(preflight)
    expect(serviceMethod('getPreflight')).toHaveBeenCalledOnce()
  })

  it('delegates canonical requests for every direct remote-safe owner command', async () => {
    const { dependencies, serviceMethod } = createDependencies()
    const router = createApplicationCommandRouter()
    registerCoreSettingsApplicationCommands(router.registrar, dependencies)
    const invoke = <Command extends keyof typeof settingsCoreApplicationCommands>(
      command: Command,
      args: CommandArgs<(typeof settingsCoreApplicationCommands)[Command]>
    ): Promise<unknown> =>
      router.dispatcher.invoke(settingsCoreApplicationCommands[command], invocation(args, 'remote'))

    await invoke('checkEnvironment', [])
    await invoke('detectClaude', [])
    await invoke('detectCodex', [])
    await invoke('detectOpencode', [])
    await invoke('getConnectorDetail', ['connector-1'])
    await invoke('getPackageMirror', [])
    await invoke('getSettings', [])
    await invoke('getSkillDetail', ['skill-1'])
    await invoke('isEncryptionAvailable', [])
    await invoke('isNpmAvailable', [])
    await invoke('listAppIcons', [])
    await invoke('listConnectors', [])
    await invoke('listSkills', [])
    await invoke('markOnboardingComplete', [])
    await invoke('previewGitHubSkill', [{ url: 'https://github.com/org/repo' }])
    await invoke('previewSkillZip', [{ dataBase64: 'AA==' }])
    await invoke('refreshProviderModels', [{ providerId: 'provider-1' }])
    await invoke('listSkillSources', [])
    await invoke('addSkillSource', [{ repository: 'org/repo' }])
    await invoke('removeSkillSource', [{ id: 'saved' }])
    expect(serviceMethod('listSkillSources')).toHaveBeenCalledWith()
    expect(serviceMethod('addSkillSource')).toHaveBeenCalledWith({ repository: 'org/repo' })
    expect(serviceMethod('removeSkillSource')).toHaveBeenCalledWith({ id: 'saved' })
    await invoke('scanRepoSkills', [{ repo: 'org/repo' }])
    await invoke('setReviewerModel', [{ configuration: { mode: 'inherit' } }])
    await invoke('setSessionDetailsModel', [
      { configuration: { mode: 'inherit', reasoningEffort: 'low' } }
    ])
    await invoke('setSubagentModel', [{ configuration: { mode: 'inherit' } }])
    await invoke('validateProvider', [{ providerId: 'provider-1' }])

    expect(serviceMethod('getConnectorDetail')).toHaveBeenCalledWith('connector-1')
    expect(serviceMethod('getSkillDetail')).toHaveBeenCalledWith('skill-1')
    expect(serviceMethod('previewGitHubSkill')).toHaveBeenCalledWith({
      url: 'https://github.com/org/repo'
    })
    expect(serviceMethod('previewSkillZip')).toHaveBeenCalledWith({ dataBase64: 'AA==' })
    expect(serviceMethod('refreshProviderModels')).toHaveBeenCalledWith({
      providerId: 'provider-1',
      allowInsecureHttp: false
    })
    expect(serviceMethod('scanRepoSkills')).toHaveBeenCalledWith({ repo: 'org/repo' })
    expect(serviceMethod('setReviewerModel')).toHaveBeenCalledWith({ mode: 'inherit' })
    expect(serviceMethod('setSessionDetailsModel')).toHaveBeenCalledWith({
      mode: 'inherit',
      reasoningEffort: 'low'
    })
    expect(serviceMethod('setSubagentModel')).toHaveBeenCalledWith({ mode: 'inherit' })
    expect(serviceMethod('validateProvider')).toHaveBeenCalledWith({
      providerId: 'provider-1',
      allowInsecureHttp: false
    })
  })

  it('rejects local-only commands before an owner can run', async () => {
    const { appearance, dependencies, serviceMethod } = createDependencies()
    const router = createApplicationCommandRouter()
    registerCoreSettingsApplicationCommands(router.registrar, dependencies)
    for (const [command, args] of [
      [settingsCoreApplicationCommands.getSpeechModels, []],
      [settingsCoreApplicationCommands.cancelSpeechTest, ['preview']],
      [settingsCoreApplicationCommands.updateSpeechModels, [{ kind: 'bind', revision: 'initial' }]],
      [
        settingsCoreApplicationCommands.testSpeechModel,
        [
          {
            revision: 'initial',
            requestId: crypto.randomUUID(),
            choiceId: crypto.randomUUID(),
            service: {
              id: crypto.randomUUID(),
              name: 'Voice',
              baseUrl: 'https://example.test/v1',
              choices: []
            },
            key: 'clear'
          } satisfies import('../../shared/speech-model-settings').SpeechTest
        ]
      ]
    ] as const) {
      await expect(router.dispatcher.invoke(command, invocation(args, 'remote'))).rejects.toThrow(
        'local human caller'
      )
    }

    const attempts = [
      [settingsCoreApplicationCommands.cancelClaudeLogin, []],
      [settingsCoreApplicationCommands.cancelNotebookNetworkSetup, []],
      [settingsCoreApplicationCommands.cancelCodexLogin, []],
      [settingsCoreApplicationCommands.cancelIsolatedClaudeLogin, []],
      [settingsCoreApplicationCommands.installClaude, [{ source: 'managed' }]],
      [settingsCoreApplicationCommands.installCodex, [{ source: 'managed' }]],
      [settingsCoreApplicationCommands.installOpencode, [{ source: 'managed' }]],
      [
        settingsCoreApplicationCommands.testImageModel,
        [
          {
            kind: 'save',
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Images',
            adapter: 'openai-images',
            models: []
          } satisfies import('../../shared/image-model-settings').ImageModelTestRequest
        ]
      ],
      [
        settingsCoreApplicationCommands.refreshImageModelCatalog,
        [{ id: '11111111-1111-4111-8111-111111111111', adapter: 'openai-images' }]
      ],
      [settingsCoreApplicationCommands.getImageModels, []],
      [settingsCoreApplicationCommands.updateImageModels, [{ kind: 'bind' }]],
      [settingsCoreApplicationCommands.getGitHubTokenStatus, []],
      [settingsCoreApplicationCommands.saveGitHubToken, [{ token: 'github_pat_test' }]],
      [settingsCoreApplicationCommands.removeGitHubToken, []],
      [settingsCoreApplicationCommands.setAppIconVariant, [{ variant: 'dark' }]],
      [settingsCoreApplicationCommands.setClosePreference, [{ preference: 'quit' }]],
      [settingsCoreApplicationCommands.setDefaultPermissionProfile, [{ profile: 'auto' }]],
      [settingsCoreApplicationCommands.setNotificationsEnabled, [{ enabled: true }]],
      [settingsCoreApplicationCommands.setShowNotificationContent, [{ enabled: true }]],
      [settingsCoreApplicationCommands.setPackageMirror, [{}]],
      [settingsCoreApplicationCommands.setNetworkProxy, [{ mode: 'direct' }]],
      [
        settingsCoreApplicationCommands.reviewNotebookPrivateDestination,
        [{ hostname: 'lab.internal.example', port: 8443 }]
      ],
      [
        settingsCoreApplicationCommands.setNotebookNetwork,
        [
          {
            allowedDomains: [],
            disabledOpenScienceDomains: [],
            disabledOpenScienceDomainGroups: []
          }
        ]
      ]
    ] as const

    for (const [command, args] of attempts) {
      await expect(router.dispatcher.invoke(command, invocation(args, 'remote'))).rejects.toThrow(
        `Channel only available from the local app: ${command.name}`
      )
    }
    expect(serviceMethod('reviewNotebookPrivateDestination')).not.toHaveBeenCalled()
    expect(serviceMethod('setNotebookNetwork')).not.toHaveBeenCalled()
    expect(serviceMethod('cancelNotebookNetworkSetup')).not.toHaveBeenCalled()
    expect(serviceMethod('cancelClaudeLogin')).not.toHaveBeenCalled()
    expect(serviceMethod('cancelCodexLogin')).not.toHaveBeenCalled()
    expect(serviceMethod('cancelClaudeIsolatedLogin')).not.toHaveBeenCalled()
    expect(serviceMethod('installClaude')).not.toHaveBeenCalled()
    expect(serviceMethod('installCodex')).not.toHaveBeenCalled()
    expect(serviceMethod('installOpencode')).not.toHaveBeenCalled()
    expect(serviceMethod('getGitHubTokenStatus')).not.toHaveBeenCalled()
    expect(serviceMethod('saveGitHubToken')).not.toHaveBeenCalled()
    expect(serviceMethod('removeGitHubToken')).not.toHaveBeenCalled()
    expect(appearance).not.toHaveBeenCalled()
    expect(serviceMethod('setClosePreference')).not.toHaveBeenCalled()
    expect(serviceMethod('setDefaultPermissionProfile')).not.toHaveBeenCalled()
    expect(serviceMethod('setNotificationsEnabled')).not.toHaveBeenCalled()
    expect(serviceMethod('setShowNotificationContent')).not.toHaveBeenCalled()
    expect(serviceMethod('setPackageMirror')).not.toHaveBeenCalled()
  })

  it('delegates local requests without taking persistence or native-effect ownership', async () => {
    const { appearance, dependencies, emitInstallEvent, serviceMethod } = createDependencies()
    const installEvent = {
      kind: 'log' as const,
      installId: 'install-1',
      stream: 'system' as const,
      chunk: 'started'
    }
    const installProgressEvent = {
      kind: 'progress' as const,
      installId: 'install-1',
      phase: 'download' as const,
      percent: 50
    }
    serviceMethod('installClaude').mockImplementation(async (_request, onEvent) => {
      onEvent(installEvent)
      onEvent(installProgressEvent)
      return { installId: 'install-1', ok: true }
    })
    const router = createApplicationCommandRouter()
    registerCoreSettingsApplicationCommands(router.registrar, dependencies)

    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.cancelClaudeLogin,
      invocation([] as const)
    )
    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.cancelCodexLogin,
      invocation([] as const)
    )
    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.cancelIsolatedClaudeLogin,
      invocation([] as const)
    )
    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.installClaude,
      invocation([{ source: 'managed' }] as const)
    )
    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.installCodex,
      invocation([{ source: 'npm' }] as const)
    )
    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.installOpencode,
      invocation([{ source: 'official-script' }] as const)
    )
    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.getGitHubTokenStatus,
      invocation([] as const)
    )
    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.saveGitHubToken,
      invocation([{ token: ' github_pat_test ' }] as const)
    )
    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.removeGitHubToken,
      invocation([] as const)
    )
    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.setAppIconVariant,
      invocation([{ variant: 'dark' }] as const)
    )
    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.setClosePreference,
      invocation([{}] as const)
    )
    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.setDefaultPermissionProfile,
      invocation([{ profile: 'auto' }] as const)
    )
    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.setNotificationsEnabled,
      invocation([{ enabled: false }] as const)
    )
    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.setShowNotificationContent,
      invocation([{ enabled: true }] as const)
    )
    const mirror = { pypiIndex: 'https://pypi.example/simple' }
    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.setPackageMirror,
      invocation([mirror] as const)
    )

    expect(serviceMethod('cancelClaudeLogin')).toHaveBeenCalledOnce()
    expect(serviceMethod('cancelCodexLogin')).toHaveBeenCalledOnce()
    const networkProxy = { mode: 'direct' as const }
    await router.dispatcher.invoke(
      settingsCoreApplicationCommands.setNetworkProxy,
      invocation([networkProxy] as const)
    )
    expect(serviceMethod('cancelClaudeIsolatedLogin')).toHaveBeenCalledOnce()
    expect(serviceMethod('installClaude')).toHaveBeenCalledWith(
      { source: 'managed' },
      emitInstallEvent
    )
    expect(serviceMethod('installCodex')).toHaveBeenCalledWith({ source: 'npm' }, emitInstallEvent)
    expect(serviceMethod('installOpencode')).toHaveBeenCalledWith(
      { source: 'official-script' },
      emitInstallEvent
    )
    expect(serviceMethod('getGitHubTokenStatus')).toHaveBeenCalledOnce()
    expect(serviceMethod('saveGitHubToken')).toHaveBeenCalledWith('github_pat_test')
    expect(serviceMethod('removeGitHubToken')).toHaveBeenCalledOnce()
    expect(emitInstallEvent.mock.calls.map(([event]) => event)).toEqual([
      installEvent,
      installProgressEvent
    ])
    expect(emitInstallEvent.mock.calls[0]?.[0]).toBe(installEvent)
    expect(emitInstallEvent.mock.calls[1]?.[0]).toBe(installProgressEvent)
    expect(appearance).toHaveBeenCalledWith('dark')
    expect(serviceMethod('setClosePreference')).toHaveBeenCalledWith(undefined)
    expect(serviceMethod('setDefaultPermissionProfile')).toHaveBeenCalledWith('auto')
    expect(serviceMethod('setNotificationsEnabled')).toHaveBeenCalledWith(false)
    expect(serviceMethod('setShowNotificationContent')).toHaveBeenCalledWith(true)
    expect(serviceMethod('setPackageMirror')).toHaveBeenCalledWith(mirror)
    expect(serviceMethod('setNetworkProxy')).toHaveBeenCalledWith(networkProxy)
  })

  it('preserves exact validation errors before Settings or appearance owners run', async () => {
    const { appearance, dependencies, serviceMethod } = createDependencies()
    const router = createApplicationCommandRouter()
    registerCoreSettingsApplicationCommands(router.registrar, dependencies)

    await expect(
      router.dispatcher.invoke(
        settingsCoreApplicationCommands.setAppIconVariant,
        invocation([{ variant: 'sparkle' } as never] as const)
      )
    ).rejects.toThrow('Unknown app icon variant: sparkle')
    await expect(
      router.dispatcher.invoke(
        settingsCoreApplicationCommands.setClosePreference,
        invocation([{ preference: 'close' } as never] as const)
      )
    ).rejects.toThrow('Invalid close preference: close')
    await expect(
      router.dispatcher.invoke(
        settingsCoreApplicationCommands.setDefaultPermissionProfile,
        invocation([{ profile: 'always' } as never] as const)
      )
    ).rejects.toThrow('Unknown default permission profile: always')
    await expect(
      router.dispatcher.invoke(
        settingsCoreApplicationCommands.setNotificationsEnabled,
        invocation([{ enabled: 'yes' } as never] as const)
      )
    ).rejects.toThrow('Invalid notifications-enabled flag: yes')
    await expect(
      router.dispatcher.invoke(
        settingsCoreApplicationCommands.setShowNotificationContent,
        invocation([{ enabled: 'yes' } as never] as const)
      )
    ).rejects.toThrow('Invalid show-notification-content flag: yes')

    expect(appearance).not.toHaveBeenCalled()
    expect(serviceMethod('setClosePreference')).not.toHaveBeenCalled()
    expect(serviceMethod('setDefaultPermissionProfile')).not.toHaveBeenCalled()
    expect(serviceMethod('setNotificationsEnabled')).not.toHaveBeenCalled()
    expect(serviceMethod('setShowNotificationContent')).not.toHaveBeenCalled()
  })
})

it('restricts Skill document reads and Agent-home scans and previews to local users', async () => {
  const { dependencies, serviceMethod } = createDependencies()
  const router = createApplicationCommandRouter()
  registerCoreSettingsApplicationCommands(router.registrar, dependencies)
  const { resolveSkillDocument, listAgentHomeSkills } = settingsCoreApplicationCommands
  const args = [{ name: 'demo' }] as const
  await expect(
    router.dispatcher.invoke(resolveSkillDocument, invocation(args, 'remote'))
  ).rejects.toThrow('local human caller')
  await router.dispatcher.invoke(resolveSkillDocument, invocation(args, 'local'))
  expect(serviceMethod('resolveSkillDocument')).toHaveBeenCalledExactlyOnceWith(...args)
  await expect(
    router.dispatcher.invoke(listAgentHomeSkills, invocation([], 'remote'))
  ).rejects.toThrow('local human caller')
  await router.dispatcher.invoke(listAgentHomeSkills, invocation([]))
  const preview = settingsCoreApplicationCommands.previewAgentHomeSkill
  const selected = [{ source: 'agents', slug: 'demo' }] as const
  await expect(router.dispatcher.invoke(preview, invocation(selected, 'remote'))).rejects.toThrow(
    'local human caller'
  )
  await router.dispatcher.invoke(preview, invocation(selected))
  expect(serviceMethod('previewAgentHomeSkill')).toHaveBeenCalledExactlyOnceWith(...selected)
  const desktop = createElectronCallerContext(1)
  await router.dispatcher.invoke(listAgentHomeSkills, {
    ...invocation([]),
    callerContext: desktop,
    callerLease: { ...callerLease(), leaseId: desktop.leaseId }
  })
  expect(serviceMethod('listAgentHomeSkills')).toHaveBeenCalledTimes(2)
})

it('allows only local callers to preview portable connector exports', async () => {
  const { dependencies, serviceMethod } = createDependencies()
  const router = createApplicationCommandRouter()
  registerCoreSettingsApplicationCommands(router.registrar, dependencies)
  const command = settingsCoreApplicationCommands.previewCustomServerTemplateExport
  await expect(
    router.dispatcher.invoke(command, invocation(['server-1'] as const, 'remote'))
  ).rejects.toThrow('local app')
  await router.dispatcher.invoke(command, invocation(['server-1'] as const, 'local'))
  expect(serviceMethod('previewCustomServerTemplateExport')).toHaveBeenCalledExactlyOnceWith(
    'server-1'
  )
})

it('keeps folder isolation writes local and validates them before mutation', async () => {
  const { dependencies, serviceMethod } = createDependencies()
  const router = createApplicationCommandRouter()
  registerCoreSettingsApplicationCommands(router.registrar, dependencies)
  const command = settingsCoreApplicationCommands.setNotebookFolderRestrictionEnabled
  await expect(
    router.dispatcher.invoke(command, invocation([{ enabled: false }] as const, 'remote'))
  ).rejects.toThrow()
  await expect(
    router.dispatcher.invoke(
      command,
      invocation([{ enabled: 'false' as unknown as boolean }] as const)
    )
  ).rejects.toThrow('Invalid Notebook folder restriction flag')
  expect(serviceMethod('setNotebookFolderRestrictionEnabled')).not.toHaveBeenCalled()
  await router.dispatcher.invoke(command, invocation([{ enabled: false }] as const))
  expect(serviceMethod('setNotebookFolderRestrictionEnabled')).toHaveBeenCalledExactlyOnceWith(
    false
  )
})
