import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  codeBuddyProfileDir,
  importCodeBuddyHistory,
  removeCodeBuddyProfile
} from '../settings/codebuddy-session-profile'
import { describe, expect, it, vi } from 'vitest'

import {
  OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION,
  SKILL_RUNTIME_ALLOWED_NAMES_ENV,
  SKILL_RUNTIME_ROOT_ENV
} from '../skills/runtime-mcp-server'
import { writeAgentConfigFiles } from '../settings/agent-config-files'
import * as profiles from '../settings/codebuddy-profile'
import { createCodeBuddyFramework } from './codebuddy'

const provider = {
  type: 'custom' as const,
  baseUrl: 'https://gateway.example.test',
  model: 'test-model',
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
  supportsImageInput: true,
  key: 'test-key',
  apiEndpoints: ['chat-completions' as const]
}

describe('codebuddy framework', () => {
  it('materializes subscription settings in the session profile while retaining the regional account home', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codebuddy-subscription-'))
    try {
      const session = { projectId: 'project', sessionId: 'session' }
      const config = createCodeBuddyFramework().prepareModelConfig(
        {
          type: 'codebuddy-subscription',
          codeBuddySite: 'internal',
          codeBuddyAuthMode: 'isolated',
          model: 'model'
        },
        { storageRoot: root, executablePath: 'codebuddy', codeBuddySession: session }
      )
      const dest = join(codeBuddyProfileDir(root, session.projectId, session.sessionId), 'internal')
      expect(config.env).toMatchObject({
        CODEBUDDY_CONFIG_DIR: dest,
        CODEBUDDY_CODE_DISABLE_TERMINAL_TITLE: '1',
        CODEBUDDY_CODE_DISABLE_SESSION_SUMMARY: '1',
        HOME: join(root, 'codebuddy-cn')
      })
      await writeAgentConfigFiles(config.configFiles)
      expect(JSON.parse(await readFile(join(dest, 'settings.json'), 'utf8'))).toMatchObject({
        permissions: { deny: ['WebFetch', 'WebSearch'] }
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('restores a legacy transcript with its tool results once and deletes only its owned profile', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codebuddy-history-'))
    try {
      const legacy = join(root, 'codebuddy')
      const project = join('projects', 'workspace')
      const artifact = join(project, 'native-id', 'tool-results', 'result.txt')
      const transcript = join(project, 'native-id.jsonl')
      const sibling = join(project, 'other-id.jsonl')
      const profile = { projectId: 'project', sessionId: 'app-id', providerSessionId: 'native-id' }
      const config = createCodeBuddyFramework().prepareModelConfig(provider, {
        storageRoot: root,
        executablePath: 'codebuddy',
        codeBuddySession: profile
      })
      const dest = config.env!.CODEBUDDY_CONFIG_DIR!
      expect(dest).toBe(join(codeBuddyProfileDir(root, 'project', 'app-id'), 'api'))
      await mkdir(join(legacy, project, 'native-id', 'tool-results'), { recursive: true })
      await writeFile(join(legacy, artifact), 'tool result')
      await writeFile(join(legacy, transcript), 'legacy turn')
      await writeFile(join(legacy, sibling), 'unrelated')
      await importCodeBuddyHistory(legacy, dest, profile.providerSessionId)
      expect(await readFile(join(dest, artifact), 'utf8')).toBe('tool result')
      expect(await readFile(join(dest, transcript), 'utf8')).toBe('legacy turn')
      await expect(readFile(join(dest, sibling))).rejects.toMatchObject({ code: 'ENOENT' })
      await writeFile(join(dest, transcript), 'next turn')
      await importCodeBuddyHistory(legacy, dest, profile.providerSessionId)
      expect(await readFile(join(dest, transcript), 'utf8')).toBe('next turn')
      await removeCodeBuddyProfile(root, profile.projectId, profile.sessionId)
      await expect(readFile(join(dest, transcript))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(join(legacy, transcript), 'utf8')).toBe('legacy turn')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('starts ACP with isolated, login-free Chat Completions configuration', () => {
    const spawnProcess = vi.fn(() => ({}) as ChildProcessWithoutNullStreams)
    const framework = createCodeBuddyFramework({
      platform: 'linux',
      sourceEnv: {
        PATH: '/usr/bin',
        HTTPS_PROXY: 'http://inherited-proxy.example.test:3128',
        NO_PROXY: 'inherited-bypass.example.test'
      },
      spawnProcess
    })
    const storageRoot = '/app-data'
    const configDir = join(storageRoot, 'codebuddy')
    const config = framework.prepareModelConfig(provider, {
      storageRoot,
      executablePath: '/usr/bin/codebuddy',
      systemPromptAppends: ['APP GUIDANCE'],
      reasoningEfforts: ['none', 'high']
    })

    expect(config.env).toMatchObject({
      CODEBUDDY_CONFIG_DIR: configDir,
      CODEBUDDY_API_KEY: 'test-key',
      CODEBUDDY_BASE_URL: 'https://gateway.example.test/v1',
      CODEBUDDY_MODEL: 'test-model',
      OPEN_SCIENCE_CODEBUDDY_CHAT_COMPLETIONS_URL:
        'https://gateway.example.test/v1/chat/completions',
      CODEBUDDY_DISABLE_AUTO_MEMORY: '1',
      CODEBUDDY_CODE_DISABLE_AUTO_MEMORY: '1',
      CODEBUDDY_DISABLE_FORK_SUBAGENT: '1',
      CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: '1',
      DISABLE_AUTOUPDATER: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      NO_BROWSER: '1'
    })
    expect(config.args).toEqual([
      '--strict-mcp-config',
      '--setting-sources',
      'user',
      '--permission-mode',
      'default',
      '--tools',
      expect.not.stringMatching(/Agent|Skill|Workflow|Task|WebFetch|WebSearch|Bash/),
      '--disallowedTools',
      'Bash(curl:*)',
      'Bash(wget:*)',
      'Bash(aria2c:*)',
      'Bash(http:*)',
      'Bash(https:*)',
      'Bash(ftp:*)',
      'Bash(lftp:*)',
      'Bash(ssh:*)',
      'Bash(scp:*)',
      'Bash(sftp:*)',
      'Bash(telnet:*)',
      'Bash(nc:*)',
      'Bash(ncat:*)',
      'Bash(netcat:*)',
      'Bash(socat:*)',
      'Bash(rsync:*)',
      'Bash(git clone:*)',
      'Bash(git fetch:*)',
      'Bash(git pull:*)',
      'Bash(git push:*)',
      'Bash(git ls-remote:*)',
      'Bash(git submodule:*)',
      '--system-prompt-file',
      join(configDir, 'system-prompt.md')
    ])
    expect(config.configFiles).toEqual([
      {
        path: join(configDir, 'models.json'),
        mode: 0o600,
        content: `${JSON.stringify(
          {
            models: [
              {
                id: 'test-model',
                name: 'test-model',
                vendor: 'OpenAI-compatible',
                apiKey: '${CODEBUDDY_API_KEY}',
                maxInputTokens: 128_000,
                maxOutputTokens: 8_192,
                url: '${OPEN_SCIENCE_CODEBUDDY_CHAT_COMPLETIONS_URL}',
                supportsToolCall: true,
                supportsImages: true,
                supportsReasoning: true
              }
            ],
            availableModels: ['test-model']
          },
          null,
          2
        )}\n`
      },
      {
        path: join(configDir, 'settings.json'),
        mode: 0o600,
        content: `${JSON.stringify(
          {
            cleanupPeriodDays: 7,
            autoCompactEnabled: false,
            permissions: { deny: ['WebFetch', 'WebSearch'] },
            sandbox: {
              enabled: true,
              autoAllowBashIfSandboxed: false,
              excludedCommands: [],
              allowUnsandboxedCommands: false,
              network: { allowUnixSockets: [], allowLocalBinding: false }
            }
          },
          null,
          2
        )}\n`
      },
      {
        path: join(configDir, 'system-prompt.md'),
        mode: 0o600,
        content: 'APP GUIDANCE'
      }
    ])
    expect(config.configFiles?.[0]?.content).not.toContain('test-key')
    expect(config.args).not.toContain('APP GUIDANCE')
    expect(config).not.toHaveProperty('authentication')
    framework.spawn({
      executablePath: '/usr/bin/codebuddy',
      env: config.env ?? {},
      args: config.args ?? []
    })
    expect(spawnProcess).toHaveBeenCalledWith(
      '/usr/bin/codebuddy',
      ['--acp', ...(config.args ?? [])],
      expect.objectContaining({ stdio: 'pipe', shell: false })
    )
    const spawnedEnv = (
      spawnProcess.mock.calls[0] as unknown as [string, string[], { env?: NodeJS.ProcessEnv }]
    )[2].env
    expect(spawnedEnv?.HTTPS_PROXY).toBe('http://inherited-proxy.example.test:3128')
    expect(spawnedEnv?.NO_PROXY).toBe('inherited-bypass.example.test')
    expect(spawnedEnv?.CODEBUDDY_CODE_DISABLE_TERMINAL_TITLE).toBe('1')
    expect(spawnedEnv?.CODEBUDDY_CODE_DISABLE_SESSION_SUMMARY).toBe('1')
    expect(spawnedEnv?.DISABLE_TELEMETRY).toBe('1')
    expect(spawnedEnv?.DISABLE_ERROR_REPORTING).toBe('1')
  })

  it('preserves an empty restricted tool set through the Windows command wrapper', () => {
    const spawnProcess = vi.fn(() => ({}) as ChildProcessWithoutNullStreams)
    const framework = createCodeBuddyFramework({
      platform: 'win32',
      sourceEnv: {},
      spawnProcess
    })

    framework.spawn({
      executablePath: 'C:\\runtime\\codebuddy.cmd',
      env: {},
      args: ['--tools', '']
    })

    expect(spawnProcess).toHaveBeenCalledWith(
      '"C:\\runtime\\codebuddy.cmd"',
      ['--acp', '--tools', '""'],
      expect.objectContaining({ shell: true })
    )
  })

  it('keeps native Bash absent on Windows too', () => {
    const framework = createCodeBuddyFramework({ platform: 'win32' })
    const config = framework.prepareModelConfig(provider, {
      storageRoot: 'C:\\app-data',
      executablePath: 'C:\\codebuddy.cmd',
      systemPromptAppends: [],
      reasoningEfforts: []
    })
    const tools = config.args?.[config.args.indexOf('--tools') + 1]
    const settings = JSON.parse(config.configFiles?.[1]?.content ?? '{}')

    expect(tools).toBe('Read,Write,Edit')
    expect(config.args).toContain('Bash(curl:*)')
    expect(settings.sandbox.enabled).toBe(false)
  })

  it('routes shell work through the app-owned Notebook tool instead of native Bash', () => {
    const config = createCodeBuddyFramework({ platform: 'linux' }).prepareModelConfig(provider, {
      storageRoot: '/app-data',
      executablePath: '/usr/bin/codebuddy',
      systemPromptAppends: [],
      reasoningEfforts: []
    })
    const tools = config.args?.[config.args.indexOf('--tools') + 1]

    expect(tools).not.toContain('Bash')
  })

  it('renders app MCP names at CodeBuddy system and turn prompt boundaries', () => {
    const framework = createCodeBuddyFramework({ platform: 'linux' })
    const config = framework.prepareModelConfig(provider, {
      storageRoot: '/app-data',
      executablePath: '/usr/bin/codebuddy',
      systemPromptAppends: ['Read Plan details with `bash_execute`, then call `generate_plan`.'],
      reasoningEfforts: []
    })
    const persistentPrompt = config.configFiles?.find((file) =>
      file.path.endsWith('system-prompt.md')
    )?.content
    const setup = framework.buildSessionSetup({
      systemPromptAppends: ['Read Plan details with `bash_execute`.'],
      turnPromptReminders: ['Report progress with `update_step_status`.']
    })

    expect(persistentPrompt).toContain('`mcp__open_science_notebook__bash_execute`')
    expect(persistentPrompt).toContain('`mcp__open_science_plan__generate_plan`')
    expect(setup.promptPrefix).toContain('`mcp__open_science_notebook__bash_execute`')
    expect(setup.promptPrefix).toContain('`mcp__open_science_plan__update_step_status`')
    expect(`${persistentPrompt}${setup.promptPrefix}`).not.toMatch(
      /mcp__open_science_[a-z_]+__mcp__/u
    )
  })

  it('stops a shared conversation before resuming when the CLI changes site', async () => {
    const site = vi.spyOn(profiles, 'sharedCodeBuddySiteMatches').mockReturnValue(false)
    const request = vi.fn()
    try {
      await expect(
        createCodeBuddyFramework().beforePromptDispatch?.({
          connection: { agent: { request } } as never,
          providerSessionId: 'prior-session',
          cwd: '/workspace',
          mcpServers: [],
          codeBuddySharedSite: 'internal'
        })
      ).rejects.toThrow('Sign in to the selected site')
      expect(site).toHaveBeenCalledWith('internal')
      expect(request).not.toHaveBeenCalled()
    } finally {
      site.mockRestore()
    }
  })

  it('replays dynamic MCP servers when activating the target Session before a prompt', async () => {
    const request = vi.fn(async () => ({}))
    const mcpServers = [
      {
        name: 'skills',
        command: '/app/electron',
        args: ['/app/main.js'],
        env: [{ name: SKILL_RUNTIME_ROOT_ENV, value: '/app-data/skill-runtime' }]
      },
      { name: 'notebook', command: '/app/electron', args: ['/app/notebook.js'], env: [] }
    ]

    await createCodeBuddyFramework().beforePromptDispatch?.({
      connection: { agent: { request } } as never,
      providerSessionId: 'provider-session',
      cwd: '/workspace',
      mcpServers,
      skillRuntimeAllowlist: ['mcp-pubmed']
    })

    expect(request).toHaveBeenCalledWith('session/resume', {
      sessionId: 'provider-session',
      cwd: '/workspace',
      mcpServers: [
        {
          name: 'skills',
          command: '/app/electron',
          args: ['/app/main.js'],
          env: [
            { name: SKILL_RUNTIME_ROOT_ENV, value: '/app-data/skill-runtime' },
            { name: SKILL_RUNTIME_ALLOWED_NAMES_ENV, value: '["mcp-pubmed"]' }
          ]
        },
        { name: 'notebook', command: '/app/electron', args: ['/app/notebook.js'], env: [] }
      ]
    })
  })

  it('reapplies the selected model after resuming a history-bearing session', async () => {
    const request = vi.fn(async () => ({}))

    await createCodeBuddyFramework().beforePromptDispatch?.({
      connection: { agent: { request } } as never,
      providerSessionId: 'provider-session',
      cwd: '/workspace',
      mcpServers: [],
      sessionModel: 'hy4flash-free'
    })

    expect(request).toHaveBeenNthCalledWith(1, 'session/resume', {
      sessionId: 'provider-session',
      cwd: '/workspace',
      mcpServers: []
    })
    expect(request).toHaveBeenNthCalledWith(2, 'session/set_config_option', {
      sessionId: 'provider-session',
      configId: 'model',
      value: 'hy4flash-free'
    })
  })

  it('removes the Skill loader for a CodeBuddy turn with no routed Skill', async () => {
    const request = vi.fn(async () => ({}))

    await createCodeBuddyFramework().beforePromptDispatch?.({
      connection: { agent: { request } } as never,
      providerSessionId: 'provider-session',
      cwd: '/workspace',
      mcpServers: [
        { name: 'skills', command: '/app/electron', args: ['/app/main.js'], env: [] },
        { name: 'notebook', command: '/app/electron', args: ['/app/notebook.js'], env: [] }
      ],
      skillRuntimeAllowlist: []
    })

    expect(request).toHaveBeenCalledWith(
      'session/resume',
      expect.objectContaining({
        mcpServers: [
          { name: 'notebook', command: '/app/electron', args: ['/app/notebook.js'], env: [] }
        ]
      })
    )
  })

  it('fails closed when the reserved Skill loader cannot carry an allowlist', async () => {
    const request = vi.fn(async () => ({}))

    await createCodeBuddyFramework().beforePromptDispatch?.({
      connection: { agent: { request } } as never,
      providerSessionId: 'provider-session',
      cwd: '/workspace',
      mcpServers: [
        { type: 'http', name: 'skills', url: 'http://127.0.0.1:1/mcp', headers: [] },
        { name: 'notebook', command: '/app/electron', args: ['/app/notebook.js'], env: [] }
      ],
      skillRuntimeAllowlist: ['mcp-pubmed']
    })

    expect(request).toHaveBeenCalledWith(
      'session/resume',
      expect.objectContaining({
        mcpServers: [
          { name: 'notebook', command: '/app/electron', args: ['/app/notebook.js'], env: [] }
        ]
      })
    )
  })

  it('keeps Full access in the broker when CodeBuddy advertises fullAccess', () => {
    const framework = createCodeBuddyFramework()
    expect(
      framework.mapPermissionProfile('full', {
        currentModeId: 'default',
        availableModes: [
          { id: 'default', name: 'Default' },
          { id: 'fullAccess', name: 'Full access' }
        ]
      })
    ).toEqual({
      state: {
        selectedProfile: 'full',
        effectiveProfile: 'full',
        currentModeId: 'default',
        availableModeIds: ['default', 'fullAccess'],
        fullAccessAvailable: true
      }
    })
  })

  it('adapts only CodeBuddy reasoning-effort aliases', () => {
    const framework = createCodeBuddyFramework()

    expect(framework.adaptSessionEffort?.('none')).toBe('disabled')
    expect(framework.adaptSessionEffort?.('default')).toBe('enabled')
    expect(framework.adaptSessionEffort?.('high')).toBe('high')
    expect(framework.adaptSessionEffort?.('max')).toBe('max')
  })

  it('leaves automatic compaction to the host at ninety percent', () => {
    expect(createCodeBuddyFramework().contextCompaction).toEqual({
      kind: 'native-command',
      command: '/compact',
      triggerAtPercent: 90
    })
  })

  it('keeps the app-owned Skill projection out of CodeBuddy model-callable tools', () => {
    const framework = createCodeBuddyFramework()
    const setup = framework.buildSessionSetup({
      systemPromptAppends: ['Load the matching `mcp-*` skill before the first `host.mcp` call.'],
      skillRuntimeScope: ['mcp-pubmed'],
      sessionOptions: {
        [OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION]: {
          command: '/app/electron',
          entryPath: '/app/main.js',
          root: '/app-data/codebuddy/skill-runtime'
        }
      }
    })

    expect(setup.mcpServers).toBeUndefined()
    expect(setup.promptPrefix).toContain('pre-routes and loads required Skill documents')
    expect(setup.promptPrefix).toContain('do not call `mcp__skills__load_skill`')
    expect(setup.promptPrefix).toContain('use Notebook `host.skills` for Skill routing')
  })

  it('does not let an empty Skill route fall back to native or shell web access', () => {
    const setup = createCodeBuddyFramework().buildSessionSetup({
      systemPromptAppends: [],
      skillRuntimeScope: []
    })

    expect(setup.mcpServers).toBeUndefined()
    expect(setup.promptPrefix).toContain('Do not use WebFetch, WebSearch, or direct HTTP')
    expect(setup.promptPrefix).toContain('report that external retrieval is unavailable')
  })
})

it('prevents physical launch when delegated ownership admission fails', () => {
  const ordinarySpawn = vi.fn(() => ({}) as ChildProcessWithoutNullStreams)
  const ownedSpawn = vi.fn(() => {
    throw new Error('ownership receipt write failed')
  })
  const framework = createCodeBuddyFramework({
    platform: 'win32',
    sourceEnv: { PATH: 'C:\\bin' },
    spawnProcess: ordinarySpawn
  })
  const input = {
    executablePath: 'C:\\runtime\\codebuddy.exe',
    args: ['--trace'],
    env: { OWNED: 'yes' },
    spawnProcess: ownedSpawn
  }
  expect(() => framework.spawn(input)).toThrow('ownership receipt write failed')
  expect(ordinarySpawn).not.toHaveBeenCalled()
  expect(ownedSpawn).toHaveBeenCalledWith(
    input.executablePath,
    ['--acp', '--trace'],
    expect.objectContaining({
      env: expect.objectContaining({ OWNED: 'yes' }),
      stdio: 'pipe',
      windowsHide: true
    })
  )
})
