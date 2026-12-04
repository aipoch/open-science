import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  CODEX_SUBSCRIPTION_PROVIDER_ID,
  SETTINGS_FILE_VERSION
} from '../../shared/settings-runtime'
import { sanitizeSettings } from './document-codec'
import { PROVIDER_RESOURCE_LIMITS } from './provider-resource-limits'

describe('settings document codec', () => {
  it('discards legacy folder grants without a project owner', () => {
    expect(
      sanitizeSettings({
        grantedLocalRoots: [{ id: 'legacy', path: '/old', name: 'Old', access: 'rw' }]
      })
    ).not.toHaveProperty('grantedLocalRoots')
  })

  it('round-trips library consent without converting historical booleans to library grants', () => {
    const input = {
      notebookRuntimeEnablement: {
        r: {
          enabled: {},
          installAuthorized: { current: true, historical: true },
          installLibraries: { current: '/user/R/library', invalid: 42, empty: '' }
        }
      }
    }
    const document = sanitizeSettings(input)
    expect(document.notebookRuntimeEnablement?.r).toEqual({
      enabled: {},
      installAuthorized: { current: true, historical: true },
      installLibraries: { current: '/user/R/library' }
    })
    expect(sanitizeSettings(JSON.parse(JSON.stringify(document)))).toEqual(document)
  })
  it('exposes one pure document boundary', async () => {
    expect(Object.keys(await import('./document-codec')).sort()).toEqual([
      'sanitizeSessionDetailsModel',
      'sanitizeSettings',
      'sanitizeSubagentModel'
    ])
  })

  it('fails closed for corrupt input', () => {
    expect(sanitizeSettings(null)).toEqual({ version: SETTINGS_FILE_VERSION, providers: [] })
    expect(sanitizeSettings(['not', 'a', 'document'])).toEqual({
      version: SETTINGS_FILE_VERSION,
      providers: []
    })
  })

  it.each([
    { activeModel: undefined, hasCatalog: true, expected: 'synced-model' },
    { activeModel: 'retired-model', hasCatalog: true, expected: 'synced-model' },
    { activeModel: 'retired-model', hasCatalog: false, expected: 'legacy-sync' },
    { activeModel: 'manual-default', hasCatalog: true, expected: 'manual-default' }
  ])(
    'restores the local model as $expected with saved selection $activeModel and catalog $hasCatalog',
    ({ activeModel, hasCatalog, expected }) => {
      const provider = {
        id: 'magpie',
        type: 'custom',
        name: 'Magpie',
        localPresetId: 'magpie',
        model: 'manual-default',
        localModels: [{ id: 'manual-default' }, { id: 'synced-model' }, { id: 'legacy-sync' }],
        fetchedModels: ['legacy-sync'],
        modelCatalog: hasCatalog ? { fetchedAt: 1, models: [{ id: 'synced-model' }] } : undefined
      }

      const settings = sanitizeSettings({
        providers: [provider],
        activeProviderId: provider.id,
        activeModel
      })
      expect(settings.activeModel).toBe(expected)
      expect(settings.providers[0].model).toBe('manual-default')
    }
  )

  it('bounds providers and keeps the first valid record for duplicate IDs', () => {
    const providers = Array.from(
      { length: PROVIDER_RESOURCE_LIMITS.providers + 1 },
      (_, index) => ({ id: `provider-${index}`, type: 'custom', name: `Provider ${index}` })
    )
    providers.splice(1, 0, { id: 'provider-0', type: 'custom', name: 'Duplicate' })

    const settings = sanitizeSettings({ providers })

    expect(settings.providers).toHaveLength(PROVIDER_RESOURCE_LIMITS.providers)
    expect(settings.providers.filter(({ id }) => id === 'provider-0')).toEqual([
      expect.objectContaining({ name: 'Provider 0' })
    ])
    expect(settings.providers.at(-1)?.id).toBe(`provider-${PROVIDER_RESOURCE_LIMITS.providers - 1}`)
  })

  it('preserves a Codex provider that follows the non-Codex provider cap', () => {
    const providers = [
      ...Array.from({ length: PROVIDER_RESOURCE_LIMITS.providers }, (_, index) => ({
        id: `provider-${index}`,
        type: 'custom',
        name: `Provider ${index}`
      })),
      {
        id: 'builtin-codex-shared',
        type: 'codex-shared',
        name: 'Legacy Codex'
      }
    ]

    const settings = sanitizeSettings({ providers })

    expect(settings.providers).toHaveLength(PROVIDER_RESOURCE_LIMITS.providers)
    expect(settings.providers).toContainEqual(
      expect.objectContaining({ id: CODEX_SUBSCRIPTION_PROVIDER_ID, type: 'codex-isolated' })
    )
  })

  it('preserves current durable settings families and drops retired Runtime selections', () => {
    const dataRoot = resolve('portable-settings-data')
    const settings = sanitizeSettings({
      providers: [
        {
          id: 'builtin-codex-shared',
          type: 'codex-shared',
          name: 'Legacy Codex',
          model: 'codex-model',
          keyRef: 'encrypted:key',
          keyMask: 'sk-…abcd',
          apiKey: 'plaintext-must-not-survive'
        }
      ],
      activeProviderId: 'builtin-codex-shared',
      connectors: {
        enabledIds: ['pubmed'],
        autoAllowIds: [],
        pendingCustomServerDeletionIds: ['rna-reviewer', '', 'rna-reviewer', 42]
      },
      computeGrants: [{ projectId: 'p1', operation: 'download', providerId: 'c1' }],
      notebookRuntimes: { python: { source: 'managed' } },
      agentEnvironmentCreationEnabled: false,
      localShellRuntime: 'powershell',
      wslSelection: { distro: ' Ubuntu-24.04 ', user: ' scientist ' },
      activatedWslSelection: { distro: ' Ubuntu-22.04 ', user: ' active-user ' },
      defaultPermissionProfile: 'ask',
      dataRoot,
      unknown: true
    })

    expect(settings).toMatchObject({
      version: SETTINGS_FILE_VERSION,
      activeProviderId: CODEX_SUBSCRIPTION_PROVIDER_ID,
      activeModel: 'codex-model',
      connectors: {
        enabledIds: ['pubmed'],
        autoAllowIds: [],
        pendingCustomServerDeletionIds: ['rna-reviewer']
      },
      computeGrants: [{ projectId: 'p1', operation: 'download', providerId: 'c1' }],
      agentEnvironmentCreationEnabled: false,
      localShellRuntime: 'powershell',
      wslSelection: { distro: 'Ubuntu-24.04', user: 'scientist' },
      activatedWslSelection: { distro: 'Ubuntu-22.04', user: 'active-user' },
      defaultPermissionProfile: 'ask',
      dataRoot
    })
    expect(settings.providers).toEqual([
      expect.objectContaining({
        id: CODEX_SUBSCRIPTION_PROVIDER_ID,
        type: 'codex-isolated',
        keyRef: 'encrypted:key',
        keyMask: 'sk-…abcd'
      })
    ])
    expect(settings.providers[0]).not.toHaveProperty('apiKey')
    expect(settings).not.toHaveProperty('notebookRuntimes')
    expect(settings).not.toHaveProperty('unknown')
  })

  it('drops a malformed Agent environment creation policy', () => {
    expect(
      sanitizeSettings({ providers: [], agentEnvironmentCreationEnabled: 'false' })
    ).not.toHaveProperty('agentEnvironmentCreationEnabled')
  })

  it('drops an unknown Local Shell runtime instead of silently selecting a backend', () => {
    expect(sanitizeSettings({ providers: [], localShellRuntime: 'cmd' })).not.toHaveProperty(
      'localShellRuntime'
    )
  })

  it('does not promote a legacy WSL candidate into an activated execution profile', () => {
    const settings = sanitizeSettings({
      providers: [],
      localShellRuntime: 'wsl2-bash',
      wslSelection: { distro: 'Ubuntu-22.04', user: 'scientist' }
    })

    expect(settings).toMatchObject({
      localShellRuntime: 'wsl2-bash',
      wslSelection: { distro: 'Ubuntu-22.04', user: 'scientist' }
    })
    expect(settings).not.toHaveProperty('activatedWslSelection')
  })
})

describe('sanitizeSessionDetailsModel', () => {
  it('defaults missing and malformed values to inherit with Low effort', async () => {
    const { sanitizeSessionDetailsModel } = await import('./document-codec')
    expect(sanitizeSessionDetailsModel(undefined)).toEqual({
      mode: 'inherit',
      reasoningEffort: 'low'
    })
    expect(sanitizeSessionDetailsModel({ mode: 'inherit' })).toEqual({
      mode: 'inherit',
      reasoningEffort: 'low'
    })
  })

  it('round-trips inherit, fixed, and disabled policies', async () => {
    const { sanitizeSessionDetailsModel } = await import('./document-codec')
    expect(sanitizeSessionDetailsModel({ mode: 'inherit', reasoningEffort: 'high' })).toEqual({
      mode: 'inherit',
      reasoningEffort: 'high'
    })
    expect(
      sanitizeSessionDetailsModel({
        mode: 'fixed',
        providerId: 'provider-a',
        model: 'model-a',
        reasoningEffort: 'low'
      })
    ).toEqual({
      mode: 'fixed',
      providerId: 'provider-a',
      model: 'model-a',
      reasoningEffort: 'low'
    })
    expect(sanitizeSessionDetailsModel({ mode: 'disabled' })).toEqual({ mode: 'disabled' })
  })
})

it.each(['modalRuntime', 'huggingFaceRuntime'] as const)(
  'preserves explicit %s independently of account credentials and ignores malformed shapes',
  (field) => {
    expect(sanitizeSettings({})[field]).toBeUndefined()
    for (const modalRuntime of [
      { kind: 'managed' },
      { kind: 'custom', pythonPath: '/missing/venv/bin/python' }
    ]) {
      const settings = sanitizeSettings({ [field]: modalRuntime })
      expect(settings[field]).toEqual(modalRuntime)
      expect(sanitizeSettings(JSON.parse(JSON.stringify(settings)))[field]).toEqual(modalRuntime)
    }
    for (const modalRuntime of [
      null,
      { kind: 'custom' },
      { kind: 'unknown' },
      { kind: 'managed', token: 'secret' }
    ])
      expect(sanitizeSettings({ [field]: modalRuntime })[field]).toBeUndefined()
  }
)
