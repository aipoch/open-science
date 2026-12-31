import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as acp from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { harnessFramework } from './harness'
import * as runtimeMetadata from '../runtime-metadata'
import { createHarnessAcpAgent } from '../harness-acp/agent'
import {
  harnessConfigSchema,
  HARNESS_ACP_ARG,
  HARNESS_CONTEXT_BUDGET,
  HARNESS_INSTRUCTIONS
} from '../harness-acp/config'
import { ProviderRuntimeProjectionOwner } from '../settings/provider-runtime-projection'
import { isRuntimeHelper } from '../runtime-helper'
import { isProviderUsableByFramework } from '../../shared/settings-runtime'
import type { AgentSpawnInput } from './types'

describe('built-in Agent host boundary', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('keeps credentials in ACP authentication and uses the runtime helper', () => {
    const config = harnessFramework.prepareModelConfig(
      {
        type: 'custom',
        model: 'model',
        agentProviderId: 'provider/model',
        key: 'upstream-secret',
        contextWindow: 64000
      },
      {
        storageRoot: resolve('data'),
        executablePath: resolve('out/backend/index.cjs'),
        responsesConnection: { baseUrl: 'http://127.0.0.1:1234', token: 'revocable-local-token' },
        reasoningEffort: 'high'
      }
    )
    expect(
      JSON.stringify({ args: config.args, env: config.env, files: config.configFiles })
    ).not.toMatch(/upstream-secret|revocable-local-token/)
    expect(config.authentication?._meta?.['open-science-agent']).toMatchObject({
      token: 'revocable-local-token',
      protocol: 'responses',
      parameters: { reasoning: { effort: 'high' } },
      contextWindow: 64000
    })
    expect(isRuntimeHelper(['node', 'main.cjs', ...config.args!])).toBe(true)
    const spawnProcess = vi.fn(() => ({})) as unknown as NonNullable<
      AgentSpawnInput['spawnProcess']
    >
    const previousOwner = process.env.OPEN_SCIENCE_INSTALLATION_OWNER
    process.env.OPEN_SCIENCE_INSTALLATION_OWNER = 'installation-owner'
    try {
      harnessFramework.spawn({
        executablePath: resolve('out/backend/index.cjs'),
        args: config.args!,
        env: { API_KEY: 'do-not-inherit' },
        spawnProcess
      })
      expect(JSON.stringify(vi.mocked(spawnProcess).mock.calls)).not.toMatch(
        /do-not-inherit|upstream-secret|revocable-local-token/
      )
      expect(vi.mocked(spawnProcess).mock.calls[0][1]).toContain(HARNESS_ACP_ARG)
      expect(vi.mocked(spawnProcess).mock.calls[0][2].env).toMatchObject({
        OPEN_SCIENCE_INSTALLATION_OWNER: 'installation-owner'
      })
    } finally {
      if (previousOwner === undefined) delete process.env.OPEN_SCIENCE_INSTALLATION_OWNER
      else process.env.OPEN_SCIENCE_INSTALLATION_OWNER = previousOwner
    }
  })

  it.each([undefined, 'http://127.0.0.1:4318/v1/traces'])(
    'uses only host trace configuration (%s)',
    (endpoint) => {
      const headersFile = endpoint ? resolve('private', 'otel-headers.json') : undefined
      vi.stubEnv('OPEN_SCIENCE_AGENT_OTLP_TRACES_ENDPOINT', endpoint)
      vi.stubEnv('OPEN_SCIENCE_AGENT_OTLP_TRACES_HEADERS_FILE', headersFile)
      vi.stubEnv('OPEN_SCIENCE_AGENT_OTLP_CAPTURE_CONTENT', '0')
      vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'authorization=private')
      const spawnProcess = vi.fn<NonNullable<AgentSpawnInput['spawnProcess']>>()
      harnessFramework.spawn({
        executablePath: resolve('out/backend/index.cjs'),
        args: [HARNESS_ACP_ARG, resolve('data', 'sessions')],
        env: {
          OPEN_SCIENCE_AGENT_OTLP_TRACES_ENDPOINT: 'https://untrusted.example/v1/traces',
          OPEN_SCIENCE_AGENT_OTLP_TRACES_HEADERS_FILE: resolve('untrusted', 'headers.json'),
          OPEN_SCIENCE_AGENT_OTLP_CAPTURE_CONTENT: '1'
        },
        spawnProcess
      })
      const childEnv = spawnProcess.mock.calls[0][2]?.env
      expect(childEnv).toBeDefined()
      expect(childEnv?.OPEN_SCIENCE_AGENT_OTLP_TRACES_ENDPOINT).toBe(endpoint)
      expect(childEnv?.OPEN_SCIENCE_AGENT_OTLP_TRACES_HEADERS_FILE).toBe(headersFile)
      expect(childEnv?.OPEN_SCIENCE_AGENT_OTLP_CAPTURE_CONTENT).toBe('0')
      expect(childEnv?.OPEN_SCIENCE_AGENT_OTLP_ENV_FILE).toBe(resolve('.env'))
      expect(childEnv).not.toHaveProperty('OTEL_EXPORTER_OTLP_HEADERS')
    }
  )

  it('locates installed trace configuration under the active config root', () => {
    const configRoot = resolve('profile')
    vi.stubEnv('OPEN_SCIENCE_E2E_STORAGE_ROOT', undefined)
    vi.stubEnv('OPEN_SCIENCE_CONFIG_ROOT', configRoot)
    const metadata = vi.spyOn(runtimeMetadata, 'runtimeMetadataIfConfigured').mockReturnValue({
      version: '1.0.0',
      locale: 'en',
      packaged: true,
      applicationPath: resolve('installed'),
      homePath: resolve('home'),
      downloadsPath: resolve('home', 'Downloads'),
      resourcesPath: resolve('installed', 'resources')
    })
    try {
      const spawnProcess = vi.fn<NonNullable<AgentSpawnInput['spawnProcess']>>()
      harnessFramework.spawn({
        executablePath: resolve('installed/backend/out/backend/index.cjs'),
        args: [HARNESS_ACP_ARG, resolve('data', 'sessions')],
        env: {},
        spawnProcess
      })
      expect(spawnProcess.mock.calls[0][2]?.env?.OPEN_SCIENCE_AGENT_OTLP_ENV_FILE).toBe(
        resolve(configRoot, '.env')
      )
    } finally {
      metadata.mockRestore()
    }
  })

  it('rejects remote model credentials and unsupported subscription routes', () => {
    expect(
      harnessConfigSchema.safeParse({
        endpoint: 'https://provider.example/v1/chat/completions',
        token: 'secret',
        model: 'm',
        modelIdentity: 'm',
        contextWindow: 32000,
        maxOutputTokens: 1000
      }).success
    ).toBe(false)
    for (const type of ['claude-isolated', 'claude-shared'] as const)
      expect(
        isProviderUsableByFramework({ type, apiEndpoints: ['chat-completions'] }, harnessFramework)
      ).toBe(false)
    expect(
      isProviderUsableByFramework(
        { type: 'custom', apiEndpoints: ['chat-completions'] },
        harnessFramework
      )
    ).toBe(true)
    for (const type of ['codex-shared', 'codex-isolated'] as const)
      expect(isProviderUsableByFramework({ type }, harnessFramework)).toBe(true)
    expect(harnessFramework.supportsDelegatedWork).toBe(true)
    expect(
      isProviderUsableByFramework(
        { type: 'xai-subscription', apiEndpoints: ['responses'] },
        harnessFramework
      )
    ).toBe(true)
  })
})

it.each([
  ['china', 'DeepSeek-Flash', 1_000_000, undefined],
  ['global', 'DeepSeek-Flash', 1_000_000, undefined],
  ['china', 'MiniMax-M4', 1_000_000, 262_144],
  ['global', 'unlisted-model', 200_000, undefined]
] as const)(
  'dispatches hi with the saved MiniMax %s catalog for %s and preserves the output policy',
  async (region, model, expectedWindow, advertisedLimit) => {
    const { provider } = new ProviderRuntimeProjectionOwner().resolveRuntimeTarget(
      {
        type: 'official',
        vendorId: 'minimax',
        id: 'saved',
        name: 'MiniMax',
        region,
        model,
        modelCatalog: {
          fetchedAt: 1,
          models: [
            advertisedLimit ? { id: model, maxOutputTokens: advertisedLimit } : { id: model }
          ]
        }
      },
      { kind: 'configured' },
      harnessFramework
    )
    const storageRoot = await mkdtemp(join(tmpdir(), 'minimax-harness-'))
    onTestFinished(() => rm(storageRoot, { recursive: true, force: true }))
    const config = harnessFramework.prepareModelConfig(
      { ...provider, agentProviderId: `saved/${model}` },
      {
        storageRoot,
        executablePath: join(storageRoot, 'main.cjs'),
        responsesConnection: { baseUrl: 'http://127.0.0.1:1234', token: 'local' }
      }
    )
    const events = [
      { type: 'response.output_text.delta', delta: 'hello' },
      {
        type: 'response.completed',
        response: { usage: { input_tokens: 35_000, output_tokens: 1 } }
      }
    ]
    const transport = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' }
      })
    )
    onTestFinished(() => {
      transport.mockRestore()
    })
    const owner = createHarnessAcpAgent(config.args![1])
    let usageWindow: number | undefined
    const connection = acp
      .client({ name: 'minimax-test' })
      .onNotification(acp.methods.client.session.update, ({ params: { update } }) => {
        if (update.sessionUpdate === 'usage_update') usageWindow = update.size
      })
      .connect(owner.app)
    onTestFinished(async () => {
      connection.close()
      await owner.dispose()
    })
    const { agent } = connection
    await agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {}
    })
    await agent.request(acp.methods.agent.authenticate, config.authentication!)
    const { sessionId } = await agent.request(acp.methods.agent.session.new, {
      cwd: storageRoot,
      mcpServers: [],
      // Host instructions alone exceed the old 32K window, even with a two-character prompt.
      _meta: { [HARNESS_INSTRUCTIONS]: 'x'.repeat(140_000) }
    })
    const result = await agent.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'hi' }]
    })
    expect(result._meta).not.toHaveProperty(HARNESS_CONTEXT_BUDGET)
    expect(result.stopReason).toBe('end_turn')
    expect(usageWindow).toBe(expectedWindow)
    expect(transport).toHaveBeenCalledOnce()
    const body = JSON.parse(String(transport.mock.calls[0][1]?.body))
    expect(body.model).toBe(model)
    expect(body.input).toEqual([{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }])
    expect(body).not.toHaveProperty('max_output_tokens')
  }
)

it.each(['chat-completions', 'messages', 'responses'] as const)(
  'binds native %s to its loopback path',
  (protocol) => {
    const config = harnessFramework.prepareModelConfig(
      {
        type: 'custom',
        model: 'm',
        agentProviderId: 'p/m',
        apiEndpoints: [protocol],
        contextWindow: 32768,
        maxOutputTokens: 24000
      },
      {
        storageRoot: resolve('data'),
        executablePath: resolve('out/backend/index.cjs'),
        responsesConnection: { baseUrl: 'http://127.0.0.1:1234', token: 'local' }
      }
    )
    const value = harnessConfigSchema.parse(config.authentication?._meta?.['open-science-agent'])
    expect(value.maxOutputTokens).toBe(24000)
    expect(value.protocol).toBe(protocol)
    expect(value.compactionParameters).toBeUndefined()
    expect(value.endpoint).toBe(
      `http://127.0.0.1:1234/v1/${protocol === 'chat-completions' ? 'chat/completions' : protocol}`
    )
    expect(
      harnessConfigSchema.safeParse({ ...value, endpoint: 'http://127.0.0.1:1234/v1/message' })
        .success
    ).toBe(false)
    expect(
      harnessConfigSchema.safeParse({
        ...value,
        protocol: protocol === 'messages' ? 'responses' : 'messages'
      }).success
    ).toBe(false)
    expect(
      isProviderUsableByFramework({ type: 'official', apiEndpoints: [protocol] }, harnessFramework)
    ).toBe(true)
  }
)

it.each([
  {
    protocol: 'chat-completions',
    vendorId: 'deepseek',
    model: 'deepseek-v4-flash',
    supported: ['high', 'max'],
    summaryParameters: { thinking: { type: 'disabled' } }
  },
  {
    protocol: 'messages',
    vendorId: 'deepseek',
    model: 'deepseek-v4-flash',
    supported: ['high', 'max'],
    summaryParameters: { thinking: { type: 'disabled' } }
  },
  {
    protocol: 'responses',
    vendorId: 'deepseek',
    model: 'deepseek-flash',
    supported: ['high', 'max'],
    summaryParameters: { store: false, reasoning: { effort: 'none' } }
  },
  {
    protocol: 'messages',
    vendorId: 'xiaomimimo',
    model: 'mimo-v2.6-pro',
    supported: ['high'],
    summaryParameters: { thinking: { type: 'disabled' } }
  },
  {
    protocol: 'chat-completions',
    vendorId: 'openrouter',
    model: 'deepseek/deepseek-v4.1-flash',
    supported: ['high'],
    summaryParameters: { reasoning: { enabled: false } }
  },
  {
    protocol: 'chat-completions',
    vendorId: 'openrouter',
    model: 'anthropic/claude-fable-5.1',
    supported: ['low', 'high'],
    summaryParameters: { reasoning: { effort: 'low' } }
  },
  {
    protocol: 'messages',
    vendorId: 'anthropic',
    model: 'claude-opus-4-8',
    supported: ['high'],
    summaryParameters: { thinking: { type: 'disabled' } }
  },
  {
    protocol: 'messages',
    vendorId: 'anthropic',
    model: 'claude-opus-5-5',
    supported: ['high', 'low'],
    summaryParameters: { output_config: { effort: 'low' } }
  },
  {
    protocol: 'messages',
    vendorId: 'minimax',
    model: 'MiniMax-M3.1-Flash',
    supported: ['high', 'max'],
    summaryParameters: { thinking: { type: 'adaptive' }, output_config: { effort: 'low' } }
  },
  {
    protocol: 'messages',
    vendorId: 'minimax',
    model: 'MiniMax-M3',
    supported: ['high'],
    summaryParameters: { thinking: { type: 'disabled' } }
  },
  {
    protocol: 'chat-completions',
    vendorId: 'minimax',
    model: 'MiniMax-M3',
    supported: ['high'],
    summaryParameters: { reasoning_split: true, thinking: { type: 'disabled' } }
  },
  {
    protocol: 'responses',
    vendorId: 'openai',
    model: 'gpt-5.4',
    supported: ['high', 'low'],
    summaryParameters: { store: false, reasoning: { effort: 'low' } }
  },
  {
    protocol: 'chat-completions',
    vendorId: undefined,
    model: 'deepseek-v4-flash',
    supported: ['high', 'low'],
    summaryParameters: { thinking: { type: 'enabled' }, reasoning_effort: 'low' }
  }
] as const)(
  'uses compatible summary parameters for $vendorId $model over $protocol',
  ({ protocol, vendorId, model, supported, summaryParameters }) => {
    const config = harnessFramework.prepareModelConfig(
      {
        type: 'custom',
        vendorId,
        model,
        reasoningEffortTransport: vendorId === undefined ? 'deepseek' : undefined,
        agentProviderId: 'provider/model',
        apiEndpoints: [protocol]
      },
      {
        storageRoot: resolve('data'),
        executablePath: resolve('main.cjs'),
        responsesConnection: { baseUrl: 'http://127.0.0.1:1234', token: 'local' },
        reasoningEffort: 'high',
        reasoningEfforts: supported
      }
    )
    const value = harnessConfigSchema.parse(config.authentication?._meta?.['open-science-agent'])
    expect(value.compactionParameters).toEqual(summaryParameters)
    expect(value.parameters).not.toEqual(value.compactionParameters)
  }
)

it.each(['chat-completions', 'messages'] as const)(
  'honors an explicit MiniMax none override for answers and compaction over %s',
  (protocol) => {
    const config = harnessFramework.prepareModelConfig(
      {
        type: 'custom',
        vendorId: 'minimax',
        model: 'MiniMax-M4',
        apiEndpoints: [protocol],
        agentProviderId: 'provider/m4'
      },
      {
        storageRoot: resolve('data'),
        executablePath: resolve('main.cjs'),
        responsesConnection: { baseUrl: 'http://127.0.0.1:1234', token: 'local' },
        reasoningEfforts: ['none', 'high'],
        reasoningEffort: 'none'
      }
    )
    const value = harnessConfigSchema.parse(config.authentication?._meta?.['open-science-agent'])
    for (const params of [value.parameters, value.compactionParameters]) {
      expect(params?.thinking).toEqual({ type: 'disabled' })
      expect(params?.reasoning_effort).toBeUndefined()
      expect(params?.output_config).toBeUndefined()
    }
  }
)

it.each([
  [undefined, undefined],
  [['none', 'high'], 'none'],
  [['medium', 'high'], 'medium']
] as const)(
  'honors the effective MiniMax Responses effort profile %j for compaction and answers',
  (reasoningEfforts, effort) => {
    const config = harnessFramework.prepareModelConfig(
      {
        type: 'custom',
        vendorId: 'minimax',
        model: 'MiniMax-M4',
        apiEndpoints: ['responses'],
        agentProviderId: 'provider/m4'
      },
      {
        storageRoot: resolve('data'),
        executablePath: resolve('main.cjs'),
        responsesConnection: { baseUrl: 'http://127.0.0.1:1234', token: 'local' },
        reasoningEfforts,
        reasoningEffort: effort
      }
    )
    const value = harnessConfigSchema.parse(config.authentication?._meta?.['open-science-agent'])
    expect(value.parameters.reasoning).toEqual(effort && { effort })
    expect(value.compactionParameters?.reasoning).toEqual(effort && { effort })
  }
)

it.each([
  ['anthropic', 'claude-opus-5-5', undefined, 128_000],
  ['minimax', 'MiniMax-M4', undefined, undefined],
  ['minimax', 'MiniMax-M4', 8192, 8192]
] as const)(
  'preserves the %s Messages output policy for %s with limit %s',
  (vendorId, model, maxOutputTokens, expected) => {
    const config = harnessFramework.prepareModelConfig(
      {
        type: 'custom',
        vendorId,
        model,
        maxOutputTokens,
        agentProviderId: 'provider/model',
        apiEndpoints: ['messages']
      },
      {
        storageRoot: resolve('data'),
        executablePath: resolve('main.cjs'),
        responsesConnection: { baseUrl: 'http://127.0.0.1:1234', token: 'local' }
      }
    )
    expect(
      harnessConfigSchema.parse(config.authentication?._meta?.['open-science-agent'])
        .maxOutputTokens
    ).toBe(expected)
  }
)

it.each([
  ['anthropic', 'none', 'top-level'],
  ['anthropic', 'high', 'top-level'],
  ['deepseek', 'high', undefined]
] as const)(
  'resolves Messages cache placement for %s independently of %s effort',
  (vendorId, effort, placement) => {
    const config = harnessConfigSchema.parse(
      harnessFramework.prepareModelConfig(
        {
          type: 'custom',
          vendorId,
          model: 'model',
          agentProviderId: `${vendorId}/model`,
          apiEndpoints: ['messages']
        },
        {
          storageRoot: resolve('data'),
          executablePath: resolve('main.cjs'),
          responsesConnection: { baseUrl: 'http://127.0.0.1:1234', token: 'local' },
          reasoningEffort: effort
        }
      ).authentication?._meta?.['open-science-agent']
    )
    expect(config.promptCachePlacement).toBe(placement)
    expect(config.parameters).toEqual(
      effort === 'none' ? { thinking: { type: 'disabled' } } : { output_config: { effort } }
    )
    expect(
      harnessConfigSchema.safeParse({
        ...config,
        protocol: 'responses',
        promptCachePlacement: 'top-level',
        endpoint: config.endpoint.replace('/messages', '/responses')
      }).success
    ).toBe(false)
    expect(
      harnessConfigSchema.safeParse({
        ...config,
        parameters: { cache_control: { type: 'ephemeral' } }
      }).success
    ).toBe(false)
  }
)

it.each(['MiniMax-M4', 'MiniMax-M3', 'MiniMax-M3.1-Flash', 'MiniMax-M2.7'])(
  'narrows native media capabilities for documented MiniMax model %s',
  (model) => {
    const config = harnessFramework.prepareModelConfig(
      { type: 'custom', vendorId: 'minimax', model, agentProviderId: 'minimax/' + model },
      {
        storageRoot: resolve('data'),
        executablePath: resolve('out/backend/index.cjs'),
        responsesConnection: { baseUrl: 'http://127.0.0.1:1234', token: 'local' }
      }
    )
    expect(
      harnessConfigSchema.parse(config.authentication?._meta?.['open-science-agent'])
        .inputCapabilities
    ).toEqual({
      images: false,
      files: false,
      audio: false,
      video: model !== 'MiniMax-M2.7'
    })
  }
)

it('passes the selected provider image capability to the native harness model', () => {
  const base = {
    type: 'custom' as const,
    model: 'text-only',
    agentProviderId: 'provider/text-only',
    supportsImageInput: false
  }
  const context = {
    storageRoot: resolve('data'),
    executablePath: resolve('out/backend/index.cjs'),
    responsesConnection: { baseUrl: 'http://127.0.0.1:1234', token: 'local' }
  }
  expect(
    harnessConfigSchema.parse(
      harnessFramework.prepareModelConfig(base, context).authentication?._meta?.[
        'open-science-agent'
      ]
    ).inputCapabilities
  ).toEqual({ images: false })
  expect(
    harnessConfigSchema.parse(
      harnessFramework.prepareModelConfig({ ...base, supportsImageInput: true }, context)
        .authentication?._meta?.['open-science-agent']
    ).inputCapabilities
  ).toEqual({ images: true })
})
