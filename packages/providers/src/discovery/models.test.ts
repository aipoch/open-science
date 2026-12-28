import { describe, expect, it, vi } from 'vitest'

import { bearerCatalog, magpieCatalog } from '../providers/catalog-configurations'
import {
  hasLocalModelOverrides,
  mergeLocalCatalogModels,
  resolveLocalModelCapabilities,
  resolveLocalModelCatalogOptions
} from '../providers/local-connection'
import { listProviderModels, parseModelIds } from './models'

describe('parseModelIds', () => {
  it('extracts non-empty string ids from a { data: [{ id }] } payload', () => {
    expect(parseModelIds({ data: [{ id: 'a' }, { id: 'b' }, { id: '' }, { id: 5 }, {}] })).toEqual([
      'a',
      'b'
    ])
  })

  it('returns [] for non-list shapes', () => {
    expect(parseModelIds(null)).toEqual([])
    expect(parseModelIds({ data: 'nope' })).toEqual([])
    expect(parseModelIds({})).toEqual([])
  })
})

describe('listProviderModels', () => {
  it('rejects a blank key before contacting an authenticated catalog', async () => {
    const fetchImpl = vi.fn()
    const result = await listProviderModels(
      { url: 'https://gateway.test/v1/models', key: '   ', options: bearerCatalog },
      { fetchImpl }
    )

    expect(result).toMatchObject({ ok: false, code: 'missing-key' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rejects a successful HTTP response carrying an error alongside stale models', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({
        error: { message: 'Invalid key: test-credential' },
        request_id: 'req-42',
        data: [{ id: 'stale-model' }]
      })
    )
    const result = await listProviderModels(
      { url: 'https://gateway.test/v1/models', key: 'test-credential', options: bearerCatalog },
      { fetchImpl }
    )

    expect(result).toMatchObject({
      ok: false,
      status: 200,
      code: 'invalid-response',
      requestId: 'req-42'
    })
    expect(result.message).toContain('Invalid key')
    expect(result.message).not.toContain('test-credential')
    expect(result.models).toBeUndefined()
  })

  it('requires opt-in for HTTP discovery and keeps the permission out of fetch options', async () => {
    const target = { url: 'http://gateway.test/v1/models' }
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({ data: [{ id: 'model-a' }] }))
    expect((await listProviderModels(target, { fetchImpl })).ok).toBe(false)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(await listProviderModels(target, { fetchImpl, allowInsecureHttp: true })).toMatchObject({
      ok: true,
      models: ['model-a']
    })
    expect(fetchImpl.mock.calls[0][1]).not.toHaveProperty('allowInsecureHttp')
    expect(fetchImpl.mock.calls[0][1].redirect).toBe('manual')
  })

  it('requests the given models URL with auth and returns the parsed ids', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        Response.json({ data: [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-v4-flash' }] })
      )

    const result = await listProviderModels(
      { url: 'https://api.deepseek.com/v1/models', vendorId: 'deepseek', key: 'sk-1' },
      { fetchImpl: fetchImpl as unknown as typeof fetch }
    )

    expect(result).toMatchObject({ ok: true, models: ['deepseek-v4-pro', 'deepseek-v4-flash'] })
    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toBe('https://api.deepseek.com/v1/models')
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-1')
    expect((init.headers as Record<string, string>)['x-api-key']).toBeUndefined()
  })

  it('uses only x-api-key for the Anthropic model catalog', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({ data: [{ id: 'claude-opus-5' }] }))

    await expect(
      listProviderModels(
        { url: 'https://api.anthropic.com/v1/models', vendorId: 'anthropic', key: 'sk-ant-1' },
        { fetchImpl: fetchImpl as unknown as typeof fetch }
      )
    ).resolves.toMatchObject({ ok: true })

    const headers = fetchImpl.mock.calls[0][1].headers as Record<string, string>
    expect(headers.authorization).toBeUndefined()
    expect(headers['x-api-key']).toBe('sk-ant-1')
    expect(headers['anthropic-version']).toBe('2023-06-01')
  })

  it('reports a non-2xx status without throwing', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({}, { status: 401 }))

    const result = await listProviderModels(
      { url: 'https://api.deepseek.com/v1/models', key: 'k' },
      { fetchImpl: fetchImpl as unknown as typeof fetch }
    )

    expect(result.ok).toBe(false)
    expect(result).toMatchObject({ status: 401, code: 'authentication' })
  })

  it('cancels an unread error body before returning the failure', async () => {
    const cancel = vi.fn()
    const fetchImpl = vi.fn(
      async () => new Response(new ReadableStream({ cancel }), { status: 429 })
    )
    await expect(
      listProviderModels({ url: 'https://example.test/models' }, { fetchImpl })
    ).resolves.toMatchObject({ ok: false, status: 429, code: 'rate-limit' })
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('requires at least one usable advertised route across the complete catalog', async () => {
    const target = {
      url: 'https://example.test/models',
      options: { auth: 'none', routes: { type: 'map', path: 'api', baseUrlPath: 'base_url' } }
    } as const
    const unknown = { id: 'unknown', api: { future: { base_url: target.url } } }
    const supported = { id: 'supported', api: { messages: { base_url: target.url } } }
    for (const data of [
      [unknown],
      [{ id: 'missing' }],
      [{ id: 'malformed', api: { messages: { base_url: '?' } } }]
    ]) {
      expect(
        await listProviderModels(target, { fetchImpl: async () => Response.json({ data }) })
      ).toMatchObject({ ok: false, code: 'invalid-response' })
    }
    expect(
      await listProviderModels(target, {
        fetchImpl: async () => Response.json({ data: [unknown, supported] })
      })
    ).toMatchObject({
      ok: true,
      catalog: [
        { id: 'unknown', routes: {} },
        { id: 'supported', routes: { messages: target.url } }
      ]
    })
  })

  it('fails on an invalid model-list URL', async () => {
    expect((await listProviderModels({ url: 'not a url' })).ok).toBe(false)
  })

  it('rejects a model-list response that exceeds the byte budget', async () => {
    const body = JSON.stringify({
      data: [{ id: 'model-a' }],
      padding: 'x'.repeat(2 * 1024 * 1024)
    })
    const fetchImpl = vi.fn().mockResolvedValue(new Response(body, { status: 200 }))

    await expect(
      listProviderModels(
        { url: 'https://api.deepseek.com/v1/models', key: 'k' },
        { fetchImpl: fetchImpl as unknown as typeof fetch }
      )
    ).resolves.toEqual({
      ok: false,
      code: 'resource-limit',
      message: 'Model list response exceeded 2097152 bytes.'
    })
  })

  it.each(['declared', 'streamed'] as const)(
    'classifies an oversized configured catalog as a resource limit (%s bytes)',
    async (source) => {
      const response =
        source === 'declared'
          ? new Response(null, { headers: { 'content-length': '10' } })
          : new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode('{"data":'))
                  controller.enqueue(new TextEncoder().encode('[]}'))
                  controller.close()
                }
              })
            )

      const result = await listProviderModels(
        { url: 'https://example.test/models', options: { auth: 'none' } },
        { fetchImpl: async () => response, limits: { modelListResponseBytes: 8 } }
      )

      expect(result).toMatchObject({ ok: false, code: 'resource-limit' })
    }
  )

  it('rejects a model catalog with more than 2000 model ids', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      Response.json({
        data: Array.from({ length: 2_001 }, (_, index) => ({ id: `model-${index}` }))
      })
    )

    await expect(
      listProviderModels(
        { url: 'https://api.deepseek.com/v1/models', key: 'k' },
        { fetchImpl: fetchImpl as unknown as typeof fetch }
      )
    ).resolves.toEqual({
      ok: false,
      status: 200,
      code: 'resource-limit',
      message: 'The vendor returned more than 2000 models.'
    })
  })

  it('rejects a model catalog containing an oversized model id', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({ data: [{ id: 'm'.repeat(513) }] }))

    await expect(
      listProviderModels(
        { url: 'https://api.deepseek.com/v1/models', key: 'k' },
        { fetchImpl: fetchImpl as unknown as typeof fetch }
      )
    ).resolves.toEqual({
      ok: false,
      status: 200,
      code: 'resource-limit',
      message: 'The vendor returned a model ID longer than 512 characters.'
    })
  })
})

it('does not send a pre-cancelled discovery request', async () => {
  const fetchImpl = vi.fn()
  const result = await listProviderModels(
    { url: 'https://example.test/models' },
    {
      fetchImpl,
      signal: AbortSignal.abort(new Error('caller cancelled'))
    }
  )
  expect(result).toEqual({ ok: false, code: 'network', message: 'caller cancelled' })
  expect(fetchImpl).not.toHaveBeenCalled()
})

it.each(['caller', 'timeout'])(
  'cancels stalled response reads on %s cancellation',
  async (source) => {
    vi.useFakeTimers()
    try {
      const cancel = vi.fn(),
        controller = new AbortController()
      const fetchImpl = vi.fn(async () => new Response(new ReadableStream({ cancel })))
      const request = listProviderModels(
        { url: 'https://example.test/models' },
        {
          fetchImpl,
          signal: controller.signal,
          timeoutMs: 10
        }
      )
      await vi.advanceTimersByTimeAsync(0)
      if (source === 'caller') controller.abort(new Error('caller cancelled'))
      else await vi.advanceTimersByTimeAsync(10)
      expect(await request).toMatchObject({ ok: false })
      expect(cancel).toHaveBeenCalledOnce()
      expect(fetchImpl.mock.calls).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  }
)

it.each(['modelListResponseBytes', 'fetchedModels', 'modelIdCharacters'] as const)(
  'rejects invalid %s limits before sending',
  async (field) => {
    for (const value of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      const fetchImpl = vi.fn()
      expect(
        await listProviderModels(
          { url: 'https://example.test/models' },
          { fetchImpl, limits: { [field]: value } }
        )
      ).toEqual({
        ok: false,
        code: 'resource-limit',
        message: 'Invalid model-list resource limits.'
      })
      expect(fetchImpl).not.toHaveBeenCalled()
    }
  }
)

it('retains default limits for undefined options and rejects overflowing timeouts', async () => {
  const fetchImpl = vi.fn(async () =>
    Response.json({ data: Array.from({ length: 2001 }, (_, index) => ({ id: `m${index}` })) })
  )
  expect(
    await listProviderModels(
      { url: 'https://example.test/models' },
      { fetchImpl, timeoutMs: undefined, limits: { fetchedModels: undefined } }
    )
  ).toMatchObject({ ok: false, message: 'The vendor returned more than 2000 models.' })
  for (const timeoutMs of [0, -1, Infinity, 2_147_483_648]) {
    expect(
      await listProviderModels({ url: 'https://example.test/models' }, { fetchImpl, timeoutMs })
    ).toEqual({ ok: false, code: 'resource-limit', message: 'Invalid model-list resource limits.' })
  }
  expect(fetchImpl).toHaveBeenCalledOnce()
})

describe('Magpie catalog metadata parsing and local capability merge', () => {
  it('parses Magpie /v1/models capabilities, fallbacks, and unknown vs explicit modalities', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        object: 'list',
        data: [
          {
            id: 'openai/gpt-5.4',
            display_name: 'GPT-5.4',
            context_window: 1_000_000,
            max_input_tokens: 900_000,
            max_output_tokens: 128_000,
            tool_call: true,
            reasoning: true,
            reasoning_levels: ['minimal', 'low', 'medium', 'high', 'xhigh', 'unknown-level'],
            modalities: { input: ['text', 'image', 'video', 'audio'], output: ['text'] }
          },
          {
            id: 'anthropic/claude-fallback',
            display_name: 'Claude Fallback',
            context_length: 200_000,
            max_output_tokens: 64_000,
            reasoning: true,
            supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'low' }],
            modalities: { input: ['text'] }
          },
          {
            id: 'local/thinking-no-levels',
            reasoning: true,
            reasoning_levels: [],
            modalities: {}
          },
          {
            id: 'local/minimal-metadata'
          }
        ]
      })
    )

    const result = await listProviderModels(
      { url: 'http://127.0.0.1:3425/v1/models', options: magpieCatalog },
      { fetchImpl }
    )

    expect(result.ok).toBe(true)
    expect(result.models).toEqual([
      'openai/gpt-5.4',
      'anthropic/claude-fallback',
      'local/thinking-no-levels',
      'local/minimal-metadata'
    ])
    expect(result.catalog).toEqual([
      {
        id: 'openai/gpt-5.4',
        name: 'GPT-5.4',
        contextWindow: 1_000_000,
        maxInputTokens: 900_000,
        maxOutputTokens: 128_000,
        supportsImageInput: true,
        supportsTools: true,
        supportsReasoning: true,
        reasoningEffort: { supported: true, values: ['minimal', 'low', 'medium', 'high', 'xhigh'] },
        source: 'http://127.0.0.1:3425/v1/models'
      },
      {
        id: 'anthropic/claude-fallback',
        name: 'Claude Fallback',
        contextWindow: 200_000,
        maxOutputTokens: 64_000,
        supportsImageInput: false,
        supportsReasoning: true,
        reasoningEffort: { supported: true, values: ['low', 'high'] },
        source: 'http://127.0.0.1:3425/v1/models'
      },
      {
        id: 'local/thinking-no-levels',
        supportsReasoning: true,
        reasoningEffort: { supported: false },
        source: 'http://127.0.0.1:3425/v1/models'
      },
      {
        id: 'local/minimal-metadata',
        source: 'http://127.0.0.1:3425/v1/models'
      }
    ])
    expect(resolveLocalModelCatalogOptions('magpie')).toBe(magpieCatalog)
    expect(resolveLocalModelCatalogOptions('ollama')).toBeUndefined()
  })

  it('resolves local capabilities with explicit override > synced > fallback precedence', () => {
    const synced = {
      id: 'openai/gpt-5.4',
      name: 'GPT-5.4',
      contextWindow: 1_000_000,
      maxInputTokens: 900_000,
      maxOutputTokens: 128_000,
      supportsImageInput: true,
      reasoningEffort: {
        supported: true as const,
        values: ['minimal', 'low', 'medium', 'high', 'xhigh'] as const
      }
    }

    expect(resolveLocalModelCapabilities({ id: 'openai/gpt-5.4' }, synced)).toEqual({
      displayName: 'GPT-5.4',
      contextWindow: 1_000_000,
      maxInputTokens: 900_000,
      maxOutputTokens: 128_000,
      reasoningEffort: synced.reasoningEffort,
      supportsImageInput: true
    })

    expect(
      resolveLocalModelCapabilities(
        {
          id: 'openai/gpt-5.4',
          displayName: 'My GPT',
          contextWindow: 256_000,
          maxOutputTokens: 16_000,
          reasoningEffortPreset: 'unsupported',
          supportsImageInput: false
        },
        synced
      )
    ).toEqual({
      displayName: 'My GPT',
      contextWindow: 256_000,
      maxInputTokens: 900_000,
      maxOutputTokens: 16_000,
      reasoningEffortPreset: 'unsupported',
      supportsImageInput: false
    })
  })

  it('merges refreshed local catalogs while preserving overrides and manual rows and pruning untouched removed synced rows', () => {
    const previousCatalog = [
      { id: 'synced-kept' },
      { id: 'synced-removed' },
      { id: 'synced-customized' }
    ]
    const nextCatalog = [{ id: 'synced-kept' }, { id: 'synced-added' }]
    const existing = [
      { id: 'synced-kept' },
      { id: 'synced-removed' },
      { id: 'synced-customized', contextWindow: 500_000 },
      { id: 'manual-only' }
    ]

    const merged = mergeLocalCatalogModels(existing, nextCatalog, {
      previousCatalog,
      createModel: ({ id }) => ({ id })
    })

    expect(merged).toEqual([
      { id: 'synced-kept' },
      { id: 'synced-customized', contextWindow: 500_000 },
      { id: 'manual-only' },
      { id: 'synced-added' }
    ])
    expect(hasLocalModelOverrides({ id: 'synced-kept' })).toBe(false)
    expect(hasLocalModelOverrides({ id: 'synced-customized', contextWindow: 500_000 })).toBe(true)
  })
})
