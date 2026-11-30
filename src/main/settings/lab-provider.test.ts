import { describe, expect, it } from 'vitest'

import type { LabBootstrap } from '../../shared/lab'
import { resolveProviderEffectiveModel } from '../../shared/provider-reasoning-effort'
import { buildLabProviderRecord } from './lab-provider'

const BOOTSTRAP: LabBootstrap = {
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

describe('buildLabProviderRecord', () => {
  it('stores raw capabilities under the namespaced model id', () => {
    const record = buildLabProviderRecord('https://lab.example.com', BOOTSTRAP)
    expect(record.modelCapabilities).toEqual({
      'lab:research-default': {
        reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
        modalities: { input: ['text', 'image'] },
        limit: { context: 1_000_000, output: 64_000 }
      }
    })
    expect(record.fetchedModels).toEqual([
      'lab:research-default',
      'lab:plain-chat',
      'lab:lab:research-default',
      'lab:haiku',
      'lab:unsupported-model'
    ])
    expect(record.modelProtocols).toMatchObject({
      'lab:research-default': ['chat-completions'],
      'lab:plain-chat': ['chat-completions'],
      'lab:lab:research-default': ['responses'],
      'lab:haiku': ['messages'],
      'lab:unsupported-model': []
    })
    expect(record.apiEndpoints).toEqual(['chat-completions', 'responses', 'messages'])
    expect(record.modelStreaming).toEqual({ 'lab:lab:research-default': false })
  })

  it.each([null, 'disabled-model', 'unavailable-model', 'unsupported-model', 'unknown-model'])(
    'leaves the default unset when the published default is %s',
    (default_model_id) => {
      const record = buildLabProviderRecord('https://lab.example.com', {
        ...BOOTSTRAP,
        default_model_id
      })
      expect(record.model).toBeUndefined()
      expect(
        resolveProviderEffectiveModel({ ...record, models: record.fetchedModels }, undefined)
      ).toBe('lab:research-default')
    }
  )

  it('retains models without a desktop-compatible protocol', () => {
    const record = buildLabProviderRecord('https://lab.example.com', {
      ...BOOTSTRAP,
      models: [{ id: 'unsupported', protocols: ['gemini'] }]
    })
    expect(record.fetchedModels).toEqual(['lab:unsupported'])
    expect(record.modelProtocols).toEqual({ 'lab:unsupported': [] })
    expect(record.apiEndpoints).toEqual([])
  })

  it('skips an unsupported model when choosing an implicit default', () => {
    const record = buildLabProviderRecord('https://lab.example.com', {
      ...BOOTSTRAP,
      models: [
        { id: 'gemini', protocols: ['gemini'] },
        { id: 'haiku', protocols: ['messages'] }
      ]
    })
    expect(
      resolveProviderEffectiveModel({ ...record, models: record.fetchedModels }, undefined)
    ).toBe('lab:haiku')
  })

  it('omits the map when no model advertises capabilities', () => {
    const record = buildLabProviderRecord('https://lab.example.com', {
      ...BOOTSTRAP,
      models: [{ id: 'plain-chat', protocols: ['chat-completions'] }]
    })
    expect(record).not.toHaveProperty('modelCapabilities')
  })
})
