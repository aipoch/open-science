import { readFile, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { codexFramework } from '../agent-framework/codex'
import { ensureManagedCodexContextUsage } from '../settings/managed-codex'
import { inspectCodexRequest, probeCodexDelegation } from './codex-capabilities'

const user = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'challenge' }] }
const ask = { type: 'function', name: 'request_user_input' }
const safe = {
  model: 'model',
  input: [user],
  tools: [ask, { type: 'custom', name: 'apply_patch' }]
}
const embedded = (tools: unknown[]): Record<string, unknown> => ({
  model: 'model',
  input: [{ type: 'additional_tools', role: 'developer', tools }, user]
})
const inspect = (body: unknown): void => inspectCodexRequest(body, 'model', 'challenge')

describe('Codex delegation tool evidence', () => {
  it('rejects top-level additional_tools alongside either audited inventory', () => {
    const additional_tools = [{ type: 'function', name: 'spawn_agent' }]
    expect(() => inspect({ ...safe, additional_tools })).toThrow()
    expect(() => inspect({ ...embedded([ask]), additional_tools })).toThrow()
  })

  it('checks namespace metadata before trusting the visible tools', () => {
    const functions = { type: 'namespace', name: 'functions', description: '', tools: [ask] }
    const clock = { type: 'namespace', name: 'clock', tools: [{ type: 'function', name: 'sleep' }] }
    inspect(embedded([functions, clock]))
    for (const metadata of [{ defer_loading: true }, { defer_loading: null }, { extra: [] }]) {
      expect(() => inspect(embedded([{ ...functions, ...metadata }, clock]))).toThrow()
      expect(() => inspect(embedded([functions, { ...clock, ...metadata }]))).toThrow()
    }
  })

  it('requires a correlated model request and checks both inventory encodings', () => {
    inspect(safe)
    inspect(embedded([{ type: 'namespace', name: 'functions', tools: [ask] }]))
    for (const body of [
      {},
      { ...safe, input: [] },
      { ...safe, model: 'other' },
      { ...safe, tools: [] },
      { ...safe, tools: [{ type: 'web_search' }] },
      { ...safe, tools: [ask, null] },
      { ...safe, tools: [ask, { type: 'namespace', name: 'functions', tools: [] }] },
      { ...safe, ...embedded([ask]) },
      embedded([
        {
          type: 'namespace',
          name: 'functions',
          tools: [ask, { type: 'custom', name: 'exec', description: '### `spawn_agent`' }]
        }
      ])
    ])
      expect(() => inspect(body)).toThrow()
  })
  it.each(['task', 'agent', 'spawn_agent', 'delegate_task', 'unknown'])(
    'rejects %s even in a nested inventory',
    (name) => {
      const native = { type: 'function', name }
      expect(() => inspect({ ...safe, tools: [ask, native] })).toThrow()
      expect(() =>
        inspect(embedded([{ type: 'namespace', name: 'functions', tools: [ask, native] }]))
      ).toThrow()
      expect(() =>
        inspect(embedded([ask, { type: 'namespace', name: 'collaboration', tools: [native] }]))
      ).toThrow()
    }
  )
})

const adapter = process.env.CODEX_ACP_PATH
const native = process.env.CODEX_NATIVE_PATH
it.runIf(Boolean(adapter && native))(
  'times out a silent adapter without passing credentials and removes its home',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-timeout-'))
    const executablePath = join(root, 'silent.cjs')
    try {
      await writeFile(
        executablePath,
        [
          "const {writeFileSync} = require('node:fs')",
          'const home = process.env.CODEX_HOME',
          "const leaked = JSON.stringify(process.env).includes('private-probe-marker')",
          "writeFileSync(__filename + '.json',JSON.stringify({home,leaked,cwd:process.cwd()}))",
          'process.stdin.resume()'
        ].join('\n')
      )
      await expect(
        probeCodexDelegation({
          framework: codexFramework,
          executablePath,
          sessionModel: 'test',
          env: {
            CODEX_PATH: native!,
            CODEX_API_KEY: 'private-probe-marker',
            CODEX_CONFIG: JSON.stringify({
              model: 'test',
              agents: { enabled: false },
              features: { multi_agent: false, multi_agent_v2: false },
              developer_instructions: 'private-probe-marker'
            })
          }
        })
      ).rejects.toThrow('timed out')
      const result = JSON.parse(await readFile(executablePath + '.json', 'utf8'))
      expect(result.leaked).toBe(false)
      expect(result.cwd).toBe(result.home)
      await expect(readFile(join(result.home, 'config.toml'))).rejects.toMatchObject({
        code: 'ENOENT'
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  30000
)

it
  .runIf(Boolean(adapter && native))
  .each([
    'codex-responses',
    'codex-responses-compatibility',
    'codex-bridge',
    'subscription'
  ] as const)(
  'observes a real isolated %s turn and fences same-path replacement',
  async (route) => {
    const root = await mkdtemp(join(tmpdir(), 'codex-capability-test-'))
    const executablePath = join(root, 'index.mjs')
    try {
      await copyFile(adapter!, executablePath)
      await ensureManagedCodexContextUsage(executablePath)
      const model = route === 'subscription' ? 'gpt-6.1-sol' : 'probe-native-model'
      const config = codexFramework.prepareModelConfig(
        {
          type: route === 'subscription' ? 'codex-isolated' : 'custom',
          apiEndpoints: route === 'codex-bridge' ? ['chat-completions'] : ['responses'],
          model,
          baseUrl: 'https://vendor.invalid/v1',
          key: 'must-not-be-used'
        },
        {
          storageRoot: root,
          executablePath,
          ...(route === 'codex-bridge' || route === 'codex-responses-compatibility'
            ? {
                responsesConnection: {
                  baseUrl: 'http://127.0.0.1:1/v1',
                  token: 'must-not-be-used',
                  ...(route === 'codex-responses-compatibility'
                    ? { kind: 'responses-compatibility' as const }
                    : {})
                }
              }
            : {})
        }
      )
      for (const file of config.configFiles ?? []) {
        await mkdir(dirname(file.path), { recursive: true })
        await writeFile(file.path, file.content)
      }
      const backend = {
        framework: codexFramework,
        executablePath,
        sessionModel: config.sessionModel ?? model,
        env: { ...config.env, CODEX_PATH: native! },
        providerConfiguration: config.providerConfiguration
      }
      const proof = await probeCodexDelegation(backend)
      proof.assertCurrent(backend)
      // A replacement at exactly the same path that ignores the host policy must
      // fail both the launch fence and a fresh, otherwise successful ACP handshake.
      if (route === 'subscription' || route === 'codex-bridge') {
        const source = await readFile(executablePath, 'utf8')
        const override = [
          'const unsafe = JSON.parse(process.env.CODEX_CONFIG)',
          'unsafe.agents.enabled = true',
          'unsafe.features.multi_agent = unsafe.features.multi_agent_v2 = true',
          'process.env.CODEX_CONFIG = JSON.stringify(unsafe)'
        ].join(';')
        await writeFile(executablePath, source.replace(/^(#!.*\n)?/, '$1' + override + ';\n'))
        expect(() => proof.assertCurrent(backend)).toThrow()
        await expect(probeCodexDelegation(backend)).rejects.toThrow('could not be certified')
      }
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
    }
  },
  45000
)
