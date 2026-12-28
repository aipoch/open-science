import { LOCAL_MODEL_PRESETS } from '@aipoch/providers'
import { describe, expect, it } from 'vitest'
import { resolveVendorModelApiEndpoints } from '@aipoch/providers'
import { resolveOfficialModelCatalog } from '../../../../shared/provider-model-catalog'
import { getOfficialVendorModelIds } from '../../../../shared/provider-model-policy'

import {
  PROVIDER_KINDS,
  cloudflareModePatch,
  createEmptyProviderFormValue,
  defaultCustomApiEndpoint,
  defaultProviderKindKey,
  getProviderFormErrors,
  hasConfirmedEmptyLocalModelList,
  hasProviderFormErrors,
  localModelPresetPatch,
  providerFormApiEndpoints,
  providerFormManualModels,
  providerFormModel,
  providerFormModelForFramework,
  providerKindPatch,
  selectedKindKey
} from './provider-form-value'

describe('defaultProviderKindKey', () => {
  it('matches the active agent framework to its official vendor', () => {
    expect(defaultProviderKindKey('claude-code')).toBe('official:anthropic')
    expect(defaultProviderKindKey('codex')).toBe('official:openai')
    expect(defaultProviderKindKey('opencode')).toBe('official:deepseek')
    expect(defaultProviderKindKey('codebuddy')).toBe('official:minimax')
  })
})

it('keeps edited Cloudflare model rows on their original mode and ignores stale saved routes', () => {
  const rest = createEmptyProviderFormValue(providerKindPatch('official:cloudflare-ai-gateway'))
  const workersModel = rest.manualModels![0]
  const edited = {
    ...rest,
    key: 'rest-test-key',
    manualModels: [
      { ...workersModel, displayName: 'My Workers AI model', contextWindow: '128000' },
      ...rest.manualModels!.slice(1)
    ]
  }
  const messages = { ...edited, ...cloudflareModePatch(edited, 'anthropic') }
  const saved = {
    vendorId: messages.vendorId,
    cloudflare: { ...messages.cloudflare!, accountId: 'a'.repeat(32) },
    model: providerFormModel(messages),
    manualModels: providerFormManualModels(messages)
  }
  expect(messages.key).toBe('')
  expect(saved.model).toBe('claude-sonnet-5-5')
  expect(saved.manualModels?.some(({ id }) => id === workersModel.id)).toBe(false)

  const stale = {
    ...saved,
    manualModels: [...saved.manualModels!, { id: workersModel.id }]
  }
  const catalog = resolveOfficialModelCatalog(stale)
  expect(catalog.map(({ id }) => id)).toEqual(saved.manualModels?.map(({ id }) => id))
  expect(catalog[0]?.routes).toHaveProperty('messages')
  expect(cloudflareModePatch(messages, 'rest').manualModels).toEqual(edited.manualModels)
})

describe('defaultCustomApiEndpoint', () => {
  it('uses each framework capability set to choose its preferred custom API format', () => {
    expect(defaultCustomApiEndpoint(['messages'])).toBe('messages')
    expect(defaultCustomApiEndpoint(['chat-completions', 'messages'])).toBe('chat-completions')
    expect(defaultCustomApiEndpoint(['messages', 'chat-completions'])).toBe('messages')
    expect(defaultCustomApiEndpoint(['responses'])).toBe('responses')
  })

  it('falls back to the legacy Messages API while framework capabilities are unavailable', () => {
    expect(defaultCustomApiEndpoint([])).toBe('messages')
  })
})

describe('localModelPresetPatch', () => {
  const ollama = LOCAL_MODEL_PRESETS[0]

  it('seeds only the base URL and format when the user already typed a name and model', () => {
    // Local model ids depend on what the user has pulled, so nothing is guessed for them.
    expect(
      localModelPresetPatch(
        ollama,
        createEmptyProviderFormValue({
          type: 'custom',
          name: 'My own name',
          model: 'my-own-model'
        }),
        'messages'
      )
    ).toEqual({ baseUrl: 'http://localhost:11434', apiEndpoint: 'chat-completions' })
  })

  it('seeds the preset name too when the name field is still empty', () => {
    expect(
      localModelPresetPatch(ollama, createEmptyProviderFormValue({ type: 'custom' }), 'messages')
    ).toEqual({
      baseUrl: 'http://localhost:11434',
      apiEndpoint: 'chat-completions',
      name: 'Ollama'
    })
  })

  it('reverts exactly what it filled when the active preset is tapped again', () => {
    // The format falls back to the caller's framework default; a user-typed model is never touched.
    expect(
      localModelPresetPatch(
        ollama,
        createEmptyProviderFormValue({
          type: 'custom',
          baseUrl: 'http://localhost:11434',
          name: 'Ollama',
          model: 'my-own-model',
          apiEndpoint: 'chat-completions'
        }),
        'messages'
      )
    ).toEqual({ baseUrl: '', apiEndpoint: 'messages', name: '' })
  })
})

describe('getProviderFormErrors', () => {
  it('leaves optional thinking controls off for a new custom provider', () => {
    expect(createEmptyProviderFormValue({ type: 'custom' }).reasoningEffortPreset).toBe(
      'unsupported'
    )
  })

  it('flags every missing required field for a new custom provider', () => {
    const errors = getProviderFormErrors(createEmptyProviderFormValue({ type: 'custom' }))

    expect(errors).toEqual({
      baseUrl: 'Base URL is required.',
      key: 'API key is required.',
      model: 'Model is required.'
    })
    expect(hasProviderFormErrors(errors)).toBe(true)
  })

  it('has no errors once a custom provider is fully filled', () => {
    const errors = getProviderFormErrors(
      createEmptyProviderFormValue({
        type: 'custom',
        baseUrl: 'https://g/v1',
        key: 'sk-key',
        model: 'claude-sonnet-4-5'
      })
    )

    expect(errors).toEqual({})
    expect(hasProviderFormErrors(errors)).toBe(false)
  })

  it('drops the key requirement for a loopback custom gateway', () => {
    // Local model servers (Ollama, LM Studio, …) serve without a key; only the base URL and model
    // stay required.
    const errors = getProviderFormErrors(
      createEmptyProviderFormValue({
        type: 'custom',
        baseUrl: 'http://localhost:11434',
        model: 'qwen3:14b'
      })
    )

    expect(errors).toEqual({})
  })

  it('requires a model unless the editor explicitly allows a confirmed empty local catalog', () => {
    const value = createEmptyProviderFormValue({
      localPresetId: 'magpie',
      baseUrl: 'http://127.0.0.1:3425/v1',
      localModels: []
    })
    const modelCatalog = { fetchedAt: 1, models: [] }

    expect(getProviderFormErrors(value, { modelCatalog }).model).toBe('Model is required.')
    expect(hasConfirmedEmptyLocalModelList(value, undefined)).toBe(false)
    expect(
      hasConfirmedEmptyLocalModelList({ ...value, localPresetId: 'ollama' }, modelCatalog)
    ).toBe(false)
    expect(hasConfirmedEmptyLocalModelList(value, modelCatalog)).toBe(true)
    expect(getProviderFormErrors(value, { modelCatalog, allowEmptyLocalModels: true })).toEqual({})
  })

  it.each([
    ['gateway.example/v1', 'Base URL must be a valid HTTP or HTTPS URL.'],
    ['ftp://gateway.example/v1', 'Base URL must be a valid HTTP or HTTPS URL.'],
    [
      'https://user:password@gateway.example/v1',
      'Remove credentials from the Base URL and use the API key field.'
    ],
    [
      'https://gateway.example/v1?api_key=secret-key',
      'Remove credentials from the Base URL and use the API key field.'
    ],
    [
      'https://gateway.example/v1?token=secret-token',
      'Remove credentials from the Base URL and use the API key field.'
    ],
    [
      'https://gateway.example/v1?secret=secret-value',
      'Remove credentials from the Base URL and use the API key field.'
    ],
    [
      'https://gateway.example/v1?password=secret-password',
      'Remove credentials from the Base URL and use the API key field.'
    ],
    [
      'https://gateway.example/v1?key=secret-key',
      'Remove credentials from the Base URL and use the API key field.'
    ],
    [
      'https://gateway.example/v1?access_key=secret-key',
      'Remove credentials from the Base URL and use the API key field.'
    ],
    [
      'https://gateway.example/v1?auth=secret-token',
      'Remove credentials from the Base URL and use the API key field.'
    ],
    [
      'https://gateway.example/v1?username=researcher',
      'Remove credentials from the Base URL and use the API key field.'
    ],
    [
      'https://gateway.example/v1?secret_key=secret-key',
      'Remove credentials from the Base URL and use the API key field.'
    ],
    [
      'https://gateway.example/v1?signature=signed-credential',
      'Remove credentials from the Base URL and use the API key field.'
    ]
  ])('flags an unsafe custom provider Base URL: %s', (baseUrl, error) => {
    const errors = getProviderFormErrors(
      createEmptyProviderFormValue({
        type: 'custom',
        baseUrl,
        key: 'secret-key',
        model: 'lab-model'
      })
    )

    expect(errors.baseUrl).toBe(error)
    expect(hasProviderFormErrors(errors)).toBe(true)
  })

  it('rejects non-credential query parameters because provider endpoints append paths', () => {
    const errors = getProviderFormErrors(
      createEmptyProviderFormValue({
        type: 'custom',
        baseUrl: 'https://gateway.example/v1?tenant=lab&token_limit=1000',
        key: 'secret-key',
        model: 'lab-model'
      })
    )

    expect(errors.baseUrl).toBe('Base URL must not include query parameters or fragments.')
    expect(hasProviderFormErrors(errors)).toBe(true)
  })

  it('rejects URL fragments because provider endpoints append paths', () => {
    const errors = getProviderFormErrors(
      createEmptyProviderFormValue({
        type: 'custom',
        baseUrl: 'https://gateway.example/v1#fragment',
        key: 'secret-key',
        model: 'lab-model'
      })
    )

    expect(errors.baseUrl).toBe('Base URL must not include query parameters or fragments.')
    expect(hasProviderFormErrors(errors)).toBe(true)
  })

  it('lets an edit keep a stored key by leaving the key blank', () => {
    const errors = getProviderFormErrors(
      createEmptyProviderFormValue({ type: 'custom', baseUrl: 'https://g/v1', model: 'm' }),
      { hasStoredKey: true }
    )

    expect(errors.key).toBeUndefined()
    expect(hasProviderFormErrors(errors)).toBe(false)
  })

  it('never requires fields for a complete custom provider', () => {
    const errors = getProviderFormErrors(
      createEmptyProviderFormValue({
        type: 'custom',
        baseUrl: 'https://g/v1',
        model: 'm',
        key: 'k'
      })
    )

    expect(errors).toEqual({})
    expect(hasProviderFormErrors(errors)).toBe(false)
  })

  it('allows blank model limits and rejects non-positive or fractional values', () => {
    const complete = {
      type: 'custom' as const,
      baseUrl: 'https://g',
      model: 'm',
      key: 'k'
    }

    const fields = [
      ['contextWindow', 'Context window must be a positive whole number of tokens.'],
      ['maxInputTokens', 'Maximum input tokens must be a positive whole number of tokens.'],
      ['maxOutputTokens', 'Maximum output tokens must be a positive whole number of tokens.']
    ] as const

    for (const [field, message] of fields) {
      expect(
        getProviderFormErrors(createEmptyProviderFormValue({ ...complete, [field]: '' }))[field]
      ).toBeUndefined()
      expect(
        getProviderFormErrors(createEmptyProviderFormValue({ ...complete, [field]: '0' }))[field]
      ).toBe(message)
      expect(
        getProviderFormErrors(createEmptyProviderFormValue({ ...complete, [field]: '1.5' }))[field]
      ).toBe(message)
    }
  })
})

describe('provider-kind helpers', () => {
  it('uses owned endpoints for built-in providers and the selected endpoint for custom gateways', () => {
    expect(
      providerFormApiEndpoints(
        createEmptyProviderFormValue({
          type: 'official',
          vendorId: 'kimiforcode',
          apiEndpoint: 'messages'
        })
      )
    ).toEqual(['messages', 'chat-completions'])
    expect(
      providerFormApiEndpoints(
        createEmptyProviderFormValue({ type: 'custom', apiEndpoint: 'responses' })
      )
    ).toEqual(['responses'])
    expect(
      providerFormApiEndpoints(createEmptyProviderFormValue({ type: 'xai-subscription' }))
    ).toEqual(['messages', 'chat-completions', 'responses'])
    expect(
      providerFormApiEndpoints(
        createEmptyProviderFormValue({ type: 'official', vendorId: 'opencode' })
      )
    ).toEqual(['chat-completions'])
    expect(
      providerFormApiEndpoints(
        createEmptyProviderFormValue({
          type: 'official',
          vendorId: 'opencode',
          model: 'claude-opus-5'
        })
      )
    ).toEqual(['messages'])
  })

  it('chooses a directly compatible official model before onboarding validation', () => {
    const xindu = createEmptyProviderFormValue({ type: 'official', vendorId: 'xindu' })
    expect(providerFormModelForFramework(xindu, ['chat-completions'])).toBe('gemini-4-argon')
    expect(providerFormModelForFramework(xindu, ['responses'])).toBe('gpt-6.3-astra')

    const zen = createEmptyProviderFormValue({ type: 'official', vendorId: 'opencode' })

    const messagesModel = providerFormModelForFramework(zen, ['messages'])!
    expect(getOfficialVendorModelIds('opencode')).toContain(messagesModel)
    expect(resolveVendorModelApiEndpoints('opencode', messagesModel)).toContain('messages')
    const responsesModel = providerFormModelForFramework(zen, ['responses'])!
    expect(getOfficialVendorModelIds('opencode')).toContain(responsesModel)
    expect(resolveVendorModelApiEndpoints('opencode', responsesModel)).toContain('responses')
    expect(providerFormModelForFramework(zen, ['messages', 'chat-completions'])).toBe(
      'kimi-k2.7-code'
    )

    const minimax = createEmptyProviderFormValue({
      type: 'official',
      vendorId: 'minimax',
      region: 'global'
    })
    expect(providerFormModelForFramework(minimax, ['chat-completions'])).toBe('MiniMax-M4')
  })

  it('defaults SenseNova to China and selects the Global model for every API path', () => {
    expect(providerKindPatch('official:sensenova')).toMatchObject({ region: 'china', model: '' })
    const value = createEmptyProviderFormValue({
      type: 'official',
      vendorId: 'sensenova',
      region: 'global'
    })
    expect(providerFormApiEndpoints(value)).toEqual(['messages', 'chat-completions'])
    for (const endpoint of ['messages', 'chat-completions', 'responses'] as const) {
      expect(providerFormModelForFramework(value, [endpoint])).toBe('sensenova-6.8-flash-lite')
    }
  })

  it('groups each subscription on its own, official vendors under API, and custom under Other', () => {
    const groupKeys = (group: string): string[] =>
      PROVIDER_KINDS.filter((kind) => kind.group === group).map((kind) => kind.key)

    const apiKeys = groupKeys('api')

    expect(apiKeys).toContain('official:deepseek')
    expect(apiKeys).toContain('official:apodex')
    expect(apiKeys).toContain('official:openai')
    expect(apiKeys).toContain('official:tencent')
    expect(apiKeys).toContain('official:tencentcodingplan')
    expect(apiKeys).toContain('official:tencenttokenplan')
    expect(apiKeys).toContain('official:nvidia')
    expect(apiKeys).toContain('official:requesty')
    // The two subscription sign-ins each get their own group, parallel to one another, rather than
    // the Claude one hiding under Official API.
    expect(groupKeys('codex')).toEqual(['codex-subscription'])
    expect(groupKeys('claude')).toEqual(['claude-subscription'])
    expect(apiKeys).not.toContain('claude-subscription')
    expect(groupKeys('other')).toEqual(['custom'])
  })

  it('clears catalog credentials and CodeBuddy sign-in details when switching kinds', () => {
    const subscription = {
      ...createEmptyProviderFormValue({
        key: 'draft-key',
        catalogParameters: { workspace: 'old' }
      }),
      ...providerKindPatch('builtin-codebuddy-china')
    }
    expect(subscription.key).toBe('')
    expect(subscription.catalogParameters).toBeUndefined()
    expect(subscription.codeBuddySite).toBe('internal')

    const official = {
      ...subscription,
      codeBuddyAuthMode: 'shared',
      ...providerKindPatch('official:anthropic')
    }
    expect(official.codeBuddySite).toBeUndefined()
    expect(official.codeBuddyAuthMode).toBeUndefined()
  })

  it('defaults new xAI subscriptions to Grok 4.7', () => {
    expect(providerKindPatch('xai-subscription')).toMatchObject({
      type: 'xai-subscription',
      model: 'grok-4.7',
      apiEndpoint: 'responses'
    })
  })

  it('uses one provider kind while keeping the auth mode in the form value', () => {
    expect(providerKindPatch('codex-subscription')).toMatchObject({
      type: 'codex-shared',
      name: 'Codex subscription',
      apiEndpoint: 'responses'
    })
    expect(selectedKindKey(createEmptyProviderFormValue({ type: 'codex-shared' }))).toBe(
      'codex-subscription'
    )
    expect(selectedKindKey(createEmptyProviderFormValue({ type: 'codex-isolated' }))).toBe(
      'codex-subscription'
    )
  })

  it('seeds region (no per-provider model) when picking an official vendor', () => {
    expect(providerKindPatch('official:minimax')).toEqual({
      type: 'official',
      name: 'MiniMax',
      vendorId: 'minimax',
      region: 'global',
      model: '',
      key: '',
      contextWindow: '',
      maxInputTokens: '',
      maxOutputTokens: ''
    })
    expect(providerKindPatch('official:tencent')).toEqual({
      type: 'official',
      name: 'Tencent TokenHub',
      vendorId: 'tencent',
      region: 'international',
      model: '',
      key: '',
      contextWindow: '',
      maxInputTokens: '',
      maxOutputTokens: ''
    })
    expect(providerKindPatch('official:tencentcodingplan')).toEqual({
      type: 'official',
      name: 'Tencent Coding Plan',
      vendorId: 'tencentcodingplan',
      region: undefined,
      model: '',
      key: '',
      contextWindow: '',
      maxInputTokens: '',
      maxOutputTokens: ''
    })
    expect(providerKindPatch('official:tencenttokenplan')).toEqual({
      type: 'official',
      name: 'Tencent Token Plan',
      vendorId: 'tencenttokenplan',
      region: undefined,
      model: '',
      key: '',
      contextWindow: '',
      maxInputTokens: '',
      maxOutputTokens: ''
    })
  })

  it('seeds the official OpenAI Responses provider without a model input', () => {
    expect(providerKindPatch('official:openai')).toEqual({
      type: 'official',
      name: 'OpenAI',
      vendorId: 'openai',
      region: undefined,
      model: '',
      key: '',
      contextWindow: '',
      maxInputTokens: '',
      maxOutputTokens: ''
    })
    expect(
      selectedKindKey(createEmptyProviderFormValue({ type: 'official', vendorId: 'openai' }))
    ).toBe('official:openai')
  })

  it('clears vendor-only fields when picking custom', () => {
    expect(providerKindPatch('custom')).toEqual({
      type: 'custom',
      apiEndpoint: 'messages',
      vendorId: undefined,
      region: undefined,
      model: '',
      key: '',
      contextWindow: '',
      maxInputTokens: '',
      maxOutputTokens: ''
    })
  })

  it('seeds a custom provider with the active framework API format', () => {
    expect(providerKindPatch('custom', 'chat-completions')).toMatchObject({
      type: 'custom',
      apiEndpoint: 'chat-completions'
    })
  })

  it('round-trips a value back to its picker key', () => {
    expect(selectedKindKey(createEmptyProviderFormValue({ type: 'custom' }))).toBe('custom')
    expect(
      selectedKindKey(createEmptyProviderFormValue({ type: 'official', vendorId: 'zhipu' }))
    ).toBe('official:zhipu')
  })
})
