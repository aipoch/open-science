import { describe, expect, it } from 'vitest'

import { buildConfiguredModelCatalog } from '../../shared/configured-model-catalog'
import { TEAM_PROVIDER_ID } from '../../shared/settings-runtime'
import { buildTeamProviderRecord } from './team-provider'
import { ProviderRuntimeProjectionOwner } from './provider-runtime-projection'
import type { StoredProvider } from './types'

const teamProvider = (): StoredProvider => ({
  id: TEAM_PROVIDER_ID,
  type: 'lab',
  name: 'team',
  baseUrl: 'https://lab.example.com/v1',
  apiEndpoints: ['chat-completions', 'responses'],
  fetchedModels: ['team:research-default', 'team:research-fast']
})

const personalProvider: StoredProvider = {
  id: 'p1',
  type: 'custom',
  name: 'Gateway',
  baseUrl: 'https://api.example.com',
  model: 'research-default',
  keyRef: 'enc:key'
}

describe('Team provider model routing', () => {
  it('strips the renderer namespace before the model reaches the gateway', () => {
    const projection = new ProviderRuntimeProjectionOwner()
    const resolved = projection.resolveProvider(teamProvider(), 'team:research-default')
    expect(resolved.type).toBe('lab')
    expect(resolved.model).toBe('research-default')
    expect(resolved.baseUrl).toBe('https://lab.example.com/v1')
    expect(resolved.key).toBeUndefined()
    expect(resolved.apiEndpoints).toEqual(['chat-completions', 'responses'])
  })

  it('lists Team models next to personal models without colliding', () => {
    const projection = new ProviderRuntimeProjectionOwner()
    const team = projection.toProviderView(teamProvider())
    const personal = projection.toProviderView(personalProvider)
    expect(team.models).toEqual(['team:research-default', 'team:research-fast'])
    expect(personal.models).toEqual(['research-default'])

    const catalog = buildConfiguredModelCatalog({
      providers: [personal, team],
      activeProviderId: 'p1',
      frameworkId: 'open-science-agent',
      frameworkEndpoints: ['responses', 'messages', 'chat-completions']
    })
    expect(catalog.filter((entry) => entry.providerType === 'lab')).toEqual([
      expect.objectContaining({
        model: 'team:research-default',
        label: 'research-default',
        selectable: true
      }),
      expect.objectContaining({
        model: 'team:research-fast',
        label: 'research-fast',
        selectable: true
      })
    ])
    const keys = catalog.map((entry) => entry.key)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('routes each model by its own protocols and disables unsupported framework pairings', () => {
    const provider = {
      ...teamProvider(),
      modelProtocols: {
        'team:research-default': ['chat-completions' as const],
        'team:research-fast': ['responses' as const]
      }
    }
    const projection = new ProviderRuntimeProjectionOwner()
    expect(projection.resolveProvider(provider, 'team:research-default').apiEndpoints).toEqual([
      'chat-completions'
    ])
    expect(projection.resolveProvider(provider, 'team:research-fast').apiEndpoints).toEqual([
      'responses'
    ])

    const agentCatalog = buildConfiguredModelCatalog({
      providers: [projection.toProviderView(provider)],
      frameworkId: 'open-science-agent',
      frameworkEndpoints: ['responses', 'messages', 'chat-completions']
    })
    expect(agentCatalog.every((entry) => entry.selectable)).toBe(true)

    const codexCatalog = buildConfiguredModelCatalog({
      providers: [projection.toProviderView(provider)],
      frameworkId: 'codex',
      frameworkEndpoints: ['responses']
    })
    expect(codexCatalog).toEqual([
      expect.objectContaining({ model: 'team:research-default', selectable: false }),
      expect.objectContaining({ model: 'team:research-fast', selectable: true })
    ])

    const codeBuddyCatalog = buildConfiguredModelCatalog({
      providers: [projection.toProviderView(provider)],
      frameworkId: 'codebuddy',
      frameworkEndpoints: ['chat-completions']
    })
    expect(codeBuddyCatalog).toEqual([
      expect.objectContaining({ model: 'team:research-default', selectable: true }),
      expect.objectContaining({ model: 'team:research-fast', selectable: false })
    ])
  })

  it('chooses an implicit Team model compatible with the Agent', () => {
    const stored = buildTeamProviderRecord('https://lab.example.com', {
      user: { id: 'usr_1' },
      device: { id: 'dev_1' },
      models: [
        { id: 'gemini', protocols: ['gemini'] },
        { id: 'haiku', protocols: ['messages'] },
        { id: 'responses', protocols: ['responses'] }
      ]
    })
    const projection = new ProviderRuntimeProjectionOwner()
    const framework = { id: 'codex', supportedApiTypes: ['responses'] } as const
    expect(
      projection.resolveRuntimeTarget(stored, { kind: 'configured' }, framework)
    ).toMatchObject({
      effectiveModel: 'team:responses',
      frameworkCompatible: true
    })
    expect(
      projection.resolveRuntimeTarget(stored, { kind: 'required', model: 'team:haiku' }, framework)
    ).toMatchObject({ effectiveModel: 'team:haiku', frameworkCompatible: false })
  })

  it('rejects a model gateway outside the configured deployment', () => {
    expect(() =>
      buildTeamProviderRecord('https://lab.example.com', {
        user: { id: 'usr_1' },
        device: { id: 'dev_1' },
        models: [{ id: 'research-default', protocols: ['chat-completions'] }],
        model_base_url: 'https://evil.example/v1'
      })
    ).toThrow('team model_base_url must stay on the configured deployment.')
  })

  it('marks Team models unusable for a Messages-only framework', () => {
    const projection = new ProviderRuntimeProjectionOwner()
    const catalog = buildConfiguredModelCatalog({
      providers: [projection.toProviderView(teamProvider())],
      frameworkId: 'claude-code',
      frameworkEndpoints: ['messages']
    })
    expect(catalog).toHaveLength(2)
    expect(catalog.every((entry) => !entry.selectable)).toBe(true)
    expect(catalog[0]?.unavailableReason).toBe('framework-incompatible')
  })
})
