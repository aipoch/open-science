import { describe, expect, it } from 'vitest'

import type { TeamBootstrap } from '../../shared/team'
import { resolveProviderEffectiveModel } from '../../shared/provider-reasoning-effort'
import { buildTeamProviderRecord } from './team-provider'

const BOOTSTRAP: TeamBootstrap = {
  user: { id: 'usr_1' },
  device: { id: 'dev_1' },
  models: [
    {
      id: 'research-default',
      protocols: ['chat-completions'],
      capabilities: {
        reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
        modalities: { input: ['text', 'image'] },
        limit: { context: 1_000_000, output: 64_000 }
      }
    },
    { id: 'plain-chat', protocols: ['chat-completions'] },
    { id: 'lab:research-default', protocols: ['responses'], streaming: false },
    { id: 'haiku', protocols: ['messages'] },
    { id: 'unsupported-model', protocols: ['gemini'] },
    { id: 'disabled-model', protocols: ['chat-completions'], enabled: false },
    { id: 'unavailable-model', protocols: ['chat-completions'], available: false }
  ],
  model_base_url: '/v1'
}

describe('buildTeamProviderRecord', () => {
  it('stores raw capabilities under the namespaced model id', () => {
    const record = buildTeamProviderRecord('https://lab.example.com', BOOTSTRAP)
    expect(record.modelCapabilities).toEqual({
      'team:research-default': {
        reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
        modalities: { input: ['text', 'image'] },
        limit: { context: 1_000_000, output: 64_000 }
      }
    })
    expect(record.fetchedModels).toEqual([
      'team:research-default',
      'team:plain-chat',
      'team:lab:research-default',
      'team:haiku',
      'team:unsupported-model'
    ])
    expect(record.modelProtocols).toMatchObject({
      'team:research-default': ['chat-completions'],
      'team:plain-chat': ['chat-completions'],
      'team:lab:research-default': ['responses'],
      'team:haiku': ['messages'],
      'team:unsupported-model': []
    })
    expect(record.apiEndpoints).toEqual(['chat-completions', 'responses', 'messages'])
    expect(record.modelStreaming).toEqual({ 'team:lab:research-default': false })
  })

  it.each([null, 'disabled-model', 'unavailable-model', 'unsupported-model', 'unknown-model'])(
    'leaves the default unset when the published default is %s',
    (default_model_id) => {
      const record = buildTeamProviderRecord('https://lab.example.com', {
        ...BOOTSTRAP,
        default_model_id
      })
      expect(record.model).toBeUndefined()
      expect(
        resolveProviderEffectiveModel({ ...record, models: record.fetchedModels }, undefined)
      ).toBe('team:research-default')
    }
  )

  it('retains models without a desktop-compatible protocol', () => {
    const record = buildTeamProviderRecord('https://lab.example.com', {
      ...BOOTSTRAP,
      models: [{ id: 'unsupported', protocols: ['gemini'] }]
    })
    expect(record.fetchedModels).toEqual(['team:unsupported'])
    expect(record.modelProtocols).toEqual({ 'team:unsupported': [] })
    expect(record.apiEndpoints).toEqual([])
  })

  it('skips an unsupported model when choosing an implicit default', () => {
    const record = buildTeamProviderRecord('https://lab.example.com', {
      ...BOOTSTRAP,
      models: [
        { id: 'gemini', protocols: ['gemini'] },
        { id: 'haiku', protocols: ['messages'] }
      ]
    })
    expect(
      resolveProviderEffectiveModel({ ...record, models: record.fetchedModels }, undefined)
    ).toBe('team:haiku')
  })

  it('omits the map when no model advertises capabilities', () => {
    const record = buildTeamProviderRecord('https://lab.example.com', {
      ...BOOTSTRAP,
      models: [{ id: 'plain-chat', protocols: ['chat-completions'] }]
    })
    expect(record).not.toHaveProperty('modelCapabilities')
  })
})
