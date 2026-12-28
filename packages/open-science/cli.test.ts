import {
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readdirSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

import type { ReasoningEffort } from './index'
import { PUBLIC_TERMINAL_FIXTURE } from './test/fixtures'
import {
  buildBackendLaunchEnvironment,
  classifyStartupFailure,
  CliUsageError,
  initCommand,
  parseCliArgs,
  reportCliError,
  repairMcpCommand,
  restartCommand,
  runCli,
  runTaskCommand as dispatchTaskCommand,
  startCommand,
  stopCommand,
  statusCommand,
  toAgentStopServiceResult,
  urlCommand
} from './cli.mjs'

const runTaskCommand = (
  command: Parameters<typeof dispatchTaskCommand>[0],
  dependencies: Parameters<typeof dispatchTaskCommand>[1]
): ReturnType<typeof dispatchTaskCommand> =>
  dispatchTaskCommand(command, { persistRunRequest: async () => undefined, ...dependencies })

const listProjects = async (): Promise<Array<{ id: string; name: string }>> => [
  { id: 'project-1', name: 'Research' }
]

const acceptedSubmission = (runId = 'run-1'): ReturnType<typeof vi.fn> =>
  vi.fn(async (requestId: string) => ({ requestId, runId, status: 'accepted', createdAt: 1 }))

const running = { id: 'run-1', sessionId: 'session-1', status: 'running' }
const artifactList = (): Promise<Array<{ id: string; name: string }>> =>
  Promise.resolve([{ id: 'artifact-1', name: 'report.md' }])

it('classifies a port conflict with the selected Profile and recovery action', () => {
  expect(
    classifyStartupFailure(
      { kind: 'exit', code: 1, signal: null },
      {
        configRoot: 'C:\\profiles\\research',
        port: 44100,
        logPath: 'C:\\profiles\\research\\cli-daemon.log',
        launcherPid: 1234,
        logTail: 'Error: listen EADDRINUSE: address already in use'
      }
    )
  ).toMatchObject({
    code: 'service_port_conflict',
    phase: 'bind',
    configRoot: 'C:\\profiles\\research',
    port: 44100,
    next: [
      {
        action: 'get_service_status',
        executable: process.execPath,
        argv: expect.arrayContaining(['status', '--json', '--profile', 'C:\\profiles\\research'])
      }
    ]
  })
})

it('keeps profile failures and backend exits distinct', () => {
  expect(
    classifyStartupFailure(
      {
        kind: 'error',
        error: Object.assign(new Error('Profile is not readable.'), { code: 'EACCES' })
      },
      { configRoot: 'C:\\profiles\\research', port: 44100, phase: 'profile' }
    )
  ).toMatchObject({ code: 'profile_read_failed', phase: 'profile' })
  expect(
    classifyStartupFailure(
      { kind: 'exit', code: 1, signal: null },
      { configRoot: 'C:\\profiles\\research', port: 44100 }
    )
  ).toMatchObject({ code: 'service_process_exit', phase: 'process-exit' })
})

it('removes only recognized host loaders and task broker markers from a backend environment', () => {
  expect(
    buildBackendLaunchEnvironment({
      PATH: 'C:\\Windows\\System32',
      NODE_OPTIONS: '--require C:\\host\\node-safe-delete-shim.cjs',
      NODE_PATH: 'C:\\host\\node_modules',
      CODEBUDDY_SANDBOX_BROKER_TOOL_CALL_ID: 'tool-call-1',
      OPEN_SCIENCE_CONFIG_ROOT: 'C:\\profiles\\research'
    })
  ).toEqual({
    PATH: 'C:\\Windows\\System32',
    OPEN_SCIENCE_CONFIG_ROOT: 'C:\\profiles\\research',
    NODE_PATH: 'C:\\host\\node_modules'
  })
  expect(
    buildBackendLaunchEnvironment({
      NODE_OPTIONS: '--preserve-symlinks --require C:\\host\\preload.cjs',
      NODE_PATH: 'C:\\host\\node_modules'
    })
  ).toMatchObject({
    NODE_OPTIONS: '--preserve-symlinks --require C:\\host\\preload.cjs',
    NODE_PATH: 'C:\\host\\node_modules'
  })
})

it('does not include startup log contents or arbitrary error text in Agent diagnostics', () => {
  const failure = classifyStartupFailure(
    { kind: 'exit', code: 1, signal: null },
    {
      configRoot: 'C:\\profiles\\research',
      port: 44100,
      logPath: 'C:\\profiles\\research\\cli-daemon.log',
      logTail: 'private startup output'
    }
  )
  expect(failure).toMatchObject({ code: 'service_process_exit', logPath: expect.any(String) })
  expect(JSON.stringify(failure)).not.toContain('private startup output')
})

it.each([
  { stage: 'recorded', code: 'host_key_unknown', json: false },
  { stage: 'submitted', code: 'host_key_unknown', json: false },
  { stage: 'submitted', code: 'host_key_changed', json: false },
  { stage: 'recorded', code: 'host_key_unknown', json: true },
  { stage: 'submitted', code: 'host_key_changed', json: true }
])(
  'reports the password handoff failure after $stage ($code, json=$json)',
  async ({ stage, code, json }) => {
    const failure = {
      handoffId: 'handoff-1',
      action: 'create',
      status: 'failed',
      errorCode: code,
      sshAlias: 'cluster',
      username: 'ubuntu',
      port: 2222
    }
    const getComputeHostPasswordHandoff = vi.fn(async () =>
      stage === 'recorded' ? failure : { ...failure, status: 'pending', errorCode: undefined }
    )
    const submitComputeHostPassword = vi.fn(async () => failure)
    const readComputePassword = vi.fn(async () => 'synthetic test password')
    const log = vi.fn()
    const warn = vi.fn()
    const setExitCode = vi.fn()
    await runTaskCommand(
      parseCliArgs([
        'compute',
        'host',
        'set-password',
        '--handoff-id',
        failure.handoffId,
        ...(json ? ['--json'] : [])
      ]),
      {
        connect: vi.fn(async () => ({ getComputeHostPasswordHandoff, submitComputeHostPassword })),
        stdinIsTTY: stage === 'submitted',
        stderrIsTTY: stage === 'submitted',
        readComputePassword,
        log,
        warn,
        setExitCode
      }
    )
    expect(setExitCode).toHaveBeenCalledWith(1)
    expect(getComputeHostPasswordHandoff).toHaveBeenCalledOnce()
    expect(submitComputeHostPassword).toHaveBeenCalledTimes(stage === 'submitted' ? 1 : 0)
    expect(readComputePassword).toHaveBeenCalledTimes(stage === 'submitted' ? 1 : 0)
    if (json) {
      expect(JSON.parse(log.mock.calls[0][0])).toEqual(failure)
      expect(warn).not.toHaveBeenCalled()
    } else {
      const message = warn.mock.calls.flat().join(' ')
      expect(message).toContain(code)
      expect(message).toContain('SHA-256 fingerprint')
      expect(message).toContain('trusted')
      expect(message).toContain('new handoff')
      expect(message).toContain(
        'ssh -o StrictHostKeyChecking=ask -o PreferredAuthentications=none -o ControlMaster=no -o ControlPath=none -p 2222 -l ubuntu cluster'
      )
      if (code === 'host_key_changed') expect(message).toContain('key rotation')
      expect(message).not.toContain('synthetic test password')
    }
  }
)

it('uploads a file with an explicit Session and retained request ID', async () => {
  const uploadProjectFile = vi.fn(async () => ({
    status: 'completed',
    sourceFileId: 'file-1',
    sourceVersionId: 'version-1'
  }))
  const log = vi.fn()
  await runTaskCommand(
    parseCliArgs([
      'project',
      'file',
      'upload',
      '/selected/input.csv',
      '--project',
      'Research',
      '--session',
      'session-1',
      '--request-id',
      'upload-1',
      '--json'
    ]),
    { connect: async () => ({ listProjects, uploadProjectFile }), log }
  )
  expect(uploadProjectFile).toHaveBeenCalledWith(
    'project-1',
    { sessionId: 'session-1', sourcePath: '/selected/input.csv', requestId: 'upload-1' },
    expect.any(Object)
  )
  expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
    status: 'completed',
    sourceVersionId: 'version-1'
  })
})

describe('CLI help', () => {
  it.each([undefined, 'run', 'project', 'version', 'paths', 'mcp', 'repair'])(
    'makes help %s equivalent to the help flag',
    async (command) => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      try {
        await runCli([...(command ? [command] : []), '--help'])
        const expected = log.mock.calls.at(-1)?.[0]
        await runCli(['help', ...(command ? [command] : [])])
        expect(log).toHaveBeenLastCalledWith(expected)
        await expect(runCli(['help', 'unknown-command'])).rejects.toThrow('Unknown command')
      } finally {
        log.mockRestore()
      }
    }
  )

  it.each([
    ['--version', 'start'],
    ['version', '--port', '44100'],
    ['version', '--prompt', 'hello'],
    ['mcp', '--json'],
    ['mcp', '--port', '44100'],
    ['mcp', 'extra'],
    ['paths', '--force'],
    ['paths', 'extra'],
    ['paths', '--jsonl'],
    ['help', 'run', 'extra'],
    ['help', '--json'],
    ['start', '--version'],
    ['run', '-v']
  ])('rejects unrelated inputs to local commands: %j', (...argv) => {
    expect(() => parseCliArgs(argv)).toThrow(CliUsageError)
  })

  it('parses the npm MCP repair command with an explicit profile', () => {
    expect(parseCliArgs(['repair', 'mcp', '--profile', '/tmp/profile', '--json'])).toMatchObject({
      command: 'repair',
      subcommand: 'mcp',
      options: { configRoot: '/tmp/profile', json: true }
    })
    expect(() => parseCliArgs(['repair', 'mcp', '--profile', '/tmp/profile'])).not.toThrow()
    expect(() => parseCliArgs(['repair', 'mcp', '--profile', '/tmp/profile', 'extra'])).toThrow(
      'repair mcp accepts no arguments.'
    )
  })

  it('parses and validates an MCP server group', () => {
    expect(parseCliArgs(['mcp', '--group', 'core', '--profile', '/tmp/profile'])).toMatchObject({
      command: 'mcp',
      options: { mcpGroup: 'core', configRoot: '/tmp/profile' }
    })
    expect(parseCliArgs(['mcp', '--group=literature'])).toMatchObject({
      options: { mcpGroup: 'literature' }
    })
    expect(() => parseCliArgs(['mcp', '--group', 'unknown'])).toThrow('Invalid MCP group')
    expect(() => parseCliArgs(['run', '--group', 'core'])).toThrow(
      '--group requires the mcp command'
    )
  })

  it('preserves version-looking prompt values', () => {
    expect(parseCliArgs(['run', '--project', 'demo', '--prompt', '--version'])).toMatchObject({
      command: 'run',
      options: { prompt: '--version' }
    })
  })

  it('accepts each exact model reasoning level as a CLI option', () => {
    const efforts: readonly ReasoningEffort[] = [
      'model:none',
      'model:minimal',
      'model:low',
      'model:medium',
      'model:high',
      'model:xhigh',
      'model:max',
      'model:ultra'
    ]
    for (const effort of efforts) {
      const parsed = parseCliArgs([
        'session',
        'config',
        'update',
        'session-1',
        '--revision',
        '1',
        '--reasoning-effort',
        effort
      ])
      expect(parsed.options.reasoningEffort).toBe(effort)
    }
    expect(() =>
      parseCliArgs(['run', '--project', 'demo', '--reasoning-effort', 'model:unknown'])
    ).toThrow('Invalid --reasoning-effort')
  })

  it('omits the application update command while retaining resource updates', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      await runCli(['--help'])
      const help = log.mock.calls.flat().join('\n')
      expect(help).not.toMatch(/^\s+update\s/m)
      expect(help).not.toContain('start/update')
      expect(help).toContain('project update')
      expect(help).toContain('session config update')
      expect(help).toMatch(
        /--framework <id>\s+open-science-agent, claude-code, opencode, codex, codebuddy, or pi/
      )
      expect(help).toContain('connector add | update')
      expect(help).toContain('credential list | add | update')
    } finally {
      log.mockRestore()
    }
  })

  it.each([
    'project',
    'runtime',
    'provider',
    'connector',
    'credential',
    'cli',
    'codex',
    'session',
    'settings',
    'plan',
    'artifacts',
    'literature'
  ])(
    'recognizes help flags for the %s group without consuming them as subcommands',
    async (command) => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      try {
        for (const flag of ['--help', '-h']) {
          expect(parseCliArgs([command, flag])).toMatchObject({ command, options: { help: true } })
          expect(parseCliArgs([command, flag]).subcommand).toBeUndefined()
          await runCli([command, flag])
          expect(log).toHaveBeenLastCalledWith(
            expect.stringContaining(`Usage: open-science ${command} <subcommand>`)
          )
        }
      } finally {
        log.mockRestore()
      }
    }
  )

  it.each([
    ['doctor', '--help'],
    ['project', 'create', '--help'],
    ['project', 'session-defaults', 'update', '--help'],
    ['session', 'config', 'update', '--help'],
    ['provider', 'add', '--help'],
    ['run', '--help']
  ])('prints help for %j without execution arguments or backend access', async (...argv) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await runCli(argv)
      expect(log).toHaveBeenCalledWith(expect.stringContaining(`Usage: open-science ${argv[0]}`))
    } finally {
      log.mockRestore()
    }
  })

  it('renders import-specific help for both import help forms', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await runCli(['session', 'import', '--help'])
      const importHelp = String(log.mock.calls.at(-1)?.[0])
      await runCli(['help', 'session', 'import'])
      const explicitImportHelp = String(log.mock.calls.at(-1)?.[0])
      await runCli(['session', '--help'])
      const sessionHelp = String(log.mock.calls.at(-1)?.[0])

      expect(importHelp).toBe(explicitImportHelp)
      expect(importHelp).toContain('session import <path>')
      expect(importHelp).toContain('--non-interactive')
      expect(importHelp).toContain('read-only')
      expect(importHelp).toContain('get_package_operation')
      expect(importHelp).not.toBe(sessionHelp)
    } finally {
      log.mockRestore()
    }
  })

  it('limits project help to project commands and retains errors for unknown input', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await runCli(['project', '--help'])
      const output = String(log.mock.calls[0][0])
      expect(output).toContain('project create <name>')
      expect(output).toContain('project session-defaults update')
      expect(output).not.toContain('runtime install')
      await expect(runCli(['unknown-command', '--help'])).rejects.toThrow('Unknown command')
      expect(() => parseCliArgs(['project', '--typo'])).toThrow('Unknown option')
      expect(() => parseCliArgs(['doctor'])).toThrow('doctor requires --json.')
    } finally {
      log.mockRestore()
    }
  })

  it('documents MCP repair in command help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await runCli(['repair', '--help'])
      expect(log).toHaveBeenLastCalledWith(expect.stringContaining('repair mcp'))
    } finally {
      log.mockRestore()
    }
  })
})

describe('task CLI', () => {
  it('runs MCP repair without connecting to the service', async () => {
    const log = vi.fn()
    const repair = vi.fn().mockResolvedValue({
      status: 'repaired',
      profile: '/tmp/profile',
      installation: 'npm',
      version: '1.3.3',
      platform: 'win32',
      arch: 'x64'
    })
    await repairMcpCommand(
      parseCliArgs(['repair', 'mcp', '--profile', '/tmp/profile', '--json']).options,
      { repairMcp: repair, log }
    )
    expect(repair).toHaveBeenCalledWith({ profile: '/tmp/profile' })
    expect(log).toHaveBeenCalledWith(
      JSON.stringify({
        status: 'repaired',
        profile: '/tmp/profile',
        installation: 'npm',
        version: '1.3.3',
        platform: 'win32',
        arch: 'x64'
      })
    )
  })
  it('reads only the named API credential environment variable and does not print it', async () => {
    const bootstrap = vi.fn().mockResolvedValue({ ok: true, providerId: 'cli-openai' })
    const log = vi.fn()
    await runTaskCommand(
      parseCliArgs([
        'provider',
        'add',
        '--type',
        'official',
        '--vendor',
        'openai',
        '--model',
        'gpt-test',
        '--api-key-env',
        'LAB_KEY',
        '--json'
      ]),
      {
        connect: async () => ({ bootstrap }),
        env: { LAB_KEY: 'synthetic-secret', OTHER_KEY: 'ambient' },
        log
      }
    )
    expect(bootstrap).toHaveBeenCalledWith(
      { action: 'provider', key: 'synthetic-secret', model: 'gpt-test' },
      expect.any(Object)
    )
    expect(JSON.stringify(log.mock.calls)).not.toContain('synthetic-secret')
    expect(() => parseCliArgs(['provider', 'add', '--api-key', 'secret'])).toThrow()
  })
  it('accepts --profile as the forward-compatible profile spelling', () => {
    expect(parseCliArgs(['init', '--profile', '/tmp/open-science-profile']).options).toMatchObject({
      configRoot: '/tmp/open-science-profile'
    })
  })

  it('initializes a config root without starting the desktop app', async () => {
    const root = await mkdtemp(join(tmpdir(), 'open-science-cli-init-'))
    const log = vi.fn()
    await expect(
      initCommand(
        { configRoot: root, json: true },
        { log, locateBackend: vi.fn().mockResolvedValue({ development: true }) }
      )
    ).resolves.toEqual({
      configRoot: root,
      initialized: true
    })
    expect(log).toHaveBeenCalledWith(JSON.stringify({ configRoot: root, initialized: true }))
    await expect(stat(root)).resolves.toMatchObject({ isDirectory: expect.any(Function) })
    await rm(root, { recursive: true, force: true })
  })

  it('allows an explicit profile for an installed Node backend', async () => {
    const root = await mkdtemp(join(tmpdir(), 'open-science-installed-profile-'))
    try {
      await expect(
        initCommand(
          { configRoot: root },
          { log: vi.fn(), locateBackend: vi.fn().mockResolvedValue({ development: false }) }
        )
      ).resolves.toMatchObject({ configRoot: root })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')(
    'closes the launch log descriptor when installation protection fails',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'open-science-start-protection-'))
      const stateFile = join(root, 'state-file')
      await writeFile(stateFile, '')
      vi.stubEnv('OPEN_SCIENCE_INSTALLATION_STATE_ROOT', stateFile)
      const openDescriptors = (): number => readdirSync('/dev/fd').length
      const before = openDescriptors()
      try {
        await expect(
          startCommand(
            { configRoot: join(root, 'profile'), port: 1 },
            {
              log: vi.fn(),
              warn: vi.fn(),
              findServiceState: vi.fn().mockResolvedValue(undefined),
              fetch: vi.fn().mockRejectedValue(new Error('offline')),
              locateBackend: vi.fn().mockResolvedValue({
                development: false,
                command: process.execPath,
                entry: join(root, 'backend/out/backend/index.cjs')
              })
            }
          )
        ).rejects.toThrow()
        expect(openDescriptors()).toBe(before)
      } finally {
        vi.unstubAllEnvs()
        await rm(root, { recursive: true, force: true })
      }
    }
  )

  it('requires JSON output for doctor', () => {
    expect(() => parseCliArgs(['doctor'])).toThrow('doctor requires --json.')
  })

  it('parses runtime list', () => {
    expect(parseCliArgs(['runtime', 'list'])).toMatchObject({
      command: 'runtime',
      subcommand: 'list',
      options: { json: false }
    })
    expect(parseCliArgs(['runtime', 'list', '--json'])).toMatchObject({
      command: 'runtime',
      subcommand: 'list',
      options: { json: true }
    })
  })

  it('parses Compute Host password handoff without accepting a password flag', () => {
    expect(
      parseCliArgs(['compute', 'host', 'set-password', '--handoff-id', 'handoff-1'])
    ).toMatchObject({
      command: 'compute',
      subcommand: 'host',
      positionals: ['set-password'],
      options: { handoffId: 'handoff-1' }
    })
    expect(() =>
      parseCliArgs([
        'compute',
        'host',
        'set-password',
        '--handoff-id',
        'handoff-1',
        '--password',
        'x'
      ])
    ).toThrow()
  })

  it('keeps the web service port separate from the SSH host port', () => {
    expect(
      parseCliArgs([
        'compute',
        'host',
        'add',
        '--address',
        '122.51.204.160',
        '--user',
        'ubuntu',
        '--host-port',
        '22',
        '--port',
        '53333'
      ])
    ).toMatchObject({
      options: { address: '122.51.204.160', user: 'ubuntu', hostPort: 22, port: 53333 }
    })
    expect(() => parseCliArgs(['compute', 'host', 'add', '--host-port', '0'])).toThrow(
      'Invalid host port: 0'
    )
    expect(() => parseCliArgs(['compute', 'host', 'add', '--host-port', '22xyz'])).toThrow(
      'Invalid port: 22xyz'
    )
  })

  it('prints runtime list in human-readable and JSON forms', async () => {
    const runtimes = [
      { framework: 'claude-code', status: 'ready', version: '2.1.0', source: 'managed' },
      { framework: 'codex', status: 'missing' }
    ]
    const listRuntimes = vi.fn().mockResolvedValue(runtimes)
    const humanLog = vi.fn()
    const jsonLog = vi.fn()

    await runTaskCommand(parseCliArgs(['runtime', 'list']), {
      connect: vi.fn().mockResolvedValue({ listRuntimes }),
      log: humanLog,
      stdinIsTTY: true
    })
    await runTaskCommand(parseCliArgs(['runtime', 'list', '--json']), {
      connect: vi.fn().mockResolvedValue({ listRuntimes }),
      log: jsonLog,
      stdinIsTTY: true
    })

    expect(humanLog.mock.calls.map(([line]) => line)).toEqual([
      'FRAMEWORK\tSTATUS\tVERSION\tSOURCE',
      'claude-code\tready\t2.1.0\tmanaged',
      'codex\tmissing\t-\t-'
    ])
    expect(JSON.parse(jsonLog.mock.calls[0][0])).toEqual(runtimes)
  })

  it('rejects ports that are not complete decimal values', () => {
    expect(() => parseCliArgs(['start', '--port', '44100xyz'])).toThrow('Invalid port: 44100xyz')
    expect(parseCliArgs(['start', '--port', '0']).options.port).toBe(0)
    expect(() => parseCliArgs(['start', '--port', '-1'])).toThrow('Invalid port: -1')
  })

  it('parses guarded restart and idle-only stop options', () => {
    expect(
      parseCliArgs(['restart', '--force', '--generation', 'generation-1', '--profile', '/tmp/p'])
    ).toMatchObject({
      command: 'restart',
      options: { force: true, generation: 'generation-1', configRoot: '/tmp/p' }
    })
    expect(parseCliArgs(['stop', '--require-idle', '--profile', '/tmp/p']).options).toMatchObject({
      requireIdle: true,
      configRoot: '/tmp/p'
    })
  })

  it.each([
    { argv: ['start', 'unexpected'], message: 'start accepts no arguments.' },
    { argv: ['stop', 'unexpected'], message: 'stop accepts no arguments.' },
    { argv: ['status', 'unexpected'], message: 'status accepts no arguments.' },
    { argv: ['url', 'unexpected'], message: 'url accepts no arguments.' },
    {
      argv: ['codex', 'login', 'unexpected'],
      message: 'codex login accepts no arguments.'
    },
    { argv: ['project', 'list', 'unexpected'], message: 'project list accepts no arguments.' },
    {
      argv: ['run', 'unexpected', '--project', 'project-1', '--prompt', 'Research this.'],
      message: 'run accepts no arguments.'
    },
    { argv: ['run', 'status', 'run-1', 'run-2'], message: 'run status accepts one argument.' },
    { argv: ['run', 'cancel', 'run-1', 'run-2'], message: 'run cancel accepts one argument.' },
    {
      argv: ['session', 'status', 'session-1', 'session-2'],
      message: 'session status accepts one argument.'
    },
    {
      argv: ['session', 'config', 'show', 'session-1', 'session-2'],
      message: 'session config accepts two arguments.'
    },
    {
      argv: ['session', 'config', 'update', 'session-1', 'session-2'],
      message: 'session config accepts two arguments.'
    },
    {
      argv: ['settings', 'agent-routing', 'show', 'unexpected'],
      message: 'settings agent-routing accepts one argument.'
    },
    {
      argv: ['settings', 'agent-routing', 'update', 'unexpected'],
      message: 'settings agent-routing accepts one argument.'
    },
    {
      argv: ['plan', 'show', 'session-1', 'session-2'],
      message: 'plan show accepts one argument.'
    },
    {
      argv: ['plan', 'approve', 'session-1', 'session-2'],
      message: 'plan approve accepts one argument.'
    },
    {
      argv: ['plan', 'reject', 'session-1', 'session-2'],
      message: 'plan reject accepts one argument.'
    },
    {
      argv: ['plan', 'revise', 'session-1', 'session-2'],
      message: 'plan revise accepts one argument.'
    },
    {
      argv: ['artifacts', 'list', 'session-1', 'session-2'],
      message: 'artifacts list accepts one argument.'
    },
    {
      argv: ['artifacts', 'download', 'artifact-1', 'artifact-2'],
      message: 'artifacts download accepts one argument.'
    }
  ])('rejects unused positional arguments before dispatch', ({ argv, message }) => {
    expect(() => parseCliArgs(argv)).toThrow(message)
  })

  it.each([
    ['create', ['project', 'create', 'Systematic', 'review'], ['Systematic', 'review']],
    ['update', ['project', 'update', 'Systematic', 'review'], ['Systematic', 'review']],
    [
      'session-defaults show',
      ['project', 'session-defaults', 'show', 'Systematic', 'review'],
      ['show', 'Systematic', 'review']
    ],
    [
      'session-defaults update',
      ['project', 'session-defaults', 'update', 'Systematic', 'review'],
      ['update', 'Systematic', 'review']
    ]
  ])('preserves a multi-word Project name for project %s', (_label, argv, positionals) => {
    expect(parseCliArgs(argv).positionals).toEqual(positionals)
  })

  it('parses the first milestone run interface', () => {
    expect(
      parseCliArgs(['project', 'create', 'Research', '--agent-context', 'Always cite sources.'])
    ).toMatchObject({
      command: 'project',
      subcommand: 'create',
      options: { agentContext: 'Always cite sources.' }
    })
    expect(
      parseCliArgs([
        'project',
        'update',
        'Research',
        '--name',
        'Evidence review',
        '--clear-agent-context'
      ])
    ).toMatchObject({
      command: 'project',
      subcommand: 'update',
      options: { name: 'Evidence review', clearAgentContext: true }
    })
    expect(() =>
      parseCliArgs([
        'project',
        'create',
        'Research',
        '--agent-context',
        'Inline',
        '--agent-context-file',
        'context.md'
      ])
    ).toThrow('Use only one Agent Context source.')
    expect(() =>
      parseCliArgs(['project', 'create', 'Research', '--agent-context', 'x'.repeat(16_001)])
    ).toThrow('Agent Context must not exceed 16000 characters.')
    expect(
      parseCliArgs([
        'run',
        '--project',
        'systematic-review',
        '--prompt-file',
        'task.md',
        '--session',
        'session-1',
        '--cwd',
        'workspace',
        '--approval-profile',
        'auto',
        '--wait',
        '--json'
      ])
    ).toEqual({
      command: 'run',
      options: {
        open: true,
        json: true,
        jsonl: false,
        wait: true,
        project: 'systematic-review',
        promptFile: 'task.md',
        session: 'session-1',
        cwd: 'workspace',
        approvalProfile: 'auto'
      }
    })
    expect(parseCliArgs(['run', 'status', 'run-1', '--json'])).toEqual({
      command: 'run',
      subcommand: 'status',
      positionals: ['run-1'],
      options: { open: true, json: true, jsonl: false, wait: false }
    })
    expect(parseCliArgs(['run', 'cancel', 'run-1', '--json'])).toEqual({
      command: 'run',
      subcommand: 'cancel',
      positionals: ['run-1'],
      options: { open: true, json: true, jsonl: false, wait: false }
    })
    expect(
      parseCliArgs([
        'run',
        '--project',
        'project-1',
        '--prompt',
        'Research this.',
        '--wait',
        '--timeout-ms',
        '30000'
      ]).options.timeoutMs
    ).toBe(30_000)
    expect(() => parseCliArgs(['run', '--jsonl'])).toThrow('--jsonl requires run --wait.')
    expect(() => parseCliArgs(['run', '--timeout-ms', '0', '--wait'])).toThrow('Invalid timeout: 0')
    expect(() => parseCliArgs(['run', '--timeout-ms', '1000'])).toThrow(
      '--timeout-ms requires start, run --wait, run wait, session export/import/fork, or artifacts list/download.'
    )
    expect(
      parseCliArgs(['artifacts', 'list', 'session-1', '--timeout-ms', '120000']).options.timeoutMs
    ).toBe(120_000)
    expect(
      parseCliArgs(['artifacts', 'download', 'artifact-1', '--timeout-ms', '600000']).options
        .timeoutMs
    ).toBe(600_000)
    expect(() => parseCliArgs(['artifacts', 'list', 'session-1', '--timeout-ms', '0'])).toThrow(
      'Invalid timeout: 0'
    )
    for (const subcommand of ['list', 'download']) {
      expect(
        parseCliArgs(['artifacts', subcommand, 'artifact-1', '--timeout-ms', '2147483647']).options
          .timeoutMs
      ).toBe(2_147_483_647)
      expect(() =>
        parseCliArgs(['artifacts', subcommand, 'artifact-1', '--timeout-ms', '2147483648'])
      ).toThrow('Invalid timeout: 2147483648')
    }
    expect(() => parseCliArgs(['run', '--cancel-on-timeout', '--wait'])).toThrow(
      '--cancel-on-timeout requires --timeout-ms.'
    )
    expect(
      parseCliArgs([
        'run',
        '--project',
        'project-1',
        '--prompt',
        'Research this.',
        '--wait',
        '--timeout-ms',
        '1000',
        '--cancel-on-timeout'
      ]).options.cancelOnTimeout
    ).toBe(true)
    expect(
      parseCliArgs([
        'run',
        '--project',
        'project-1',
        '--prompt',
        'Research this.',
        '--session',
        'session-1',
        '--approval-profile',
        'full',
        '--skill',
        'literature-review',
        '--skill',
        'citation-check',
        '--plan-first',
        '--auto-review',
        '--specialist',
        'literature-specialist',
        '--delegation',
        'deny',
        '--wait',
        '--return-on-attention'
      ])
    ).toMatchObject({
      command: 'run',
      options: {
        session: 'session-1',
        approvalProfile: 'full',
        skills: ['literature-review', 'citation-check'],
        planFirst: true,
        autoReviewEnabled: true,
        specialist: 'literature-specialist',
        delegation: 'deny',
        returnOnAttention: true
      }
    })
    expect(() => parseCliArgs(['run', '--delegation', 'sometimes'])).toThrow(
      'Invalid delegation policy: sometimes'
    )
    expect(() => parseCliArgs(['run', '--return-on-attention'])).toThrow(
      '--return-on-attention requires run --wait.'
    )
    expect(() => parseCliArgs(['run', '--auto-review', '--no-auto-review'])).toThrow(
      'Use only one of --auto-review or --no-auto-review.'
    )
    expect(parseCliArgs(['plan', 'show', 'session-1', '--json'])).toMatchObject({
      command: 'plan',
      subcommand: 'show',
      positionals: ['session-1']
    })
    expect(() => parseCliArgs(['run', '--approval-profile', 'unsafe'])).toThrow(
      'Invalid approval profile: unsafe'
    )
    expect(() => parseCliArgs(['run', '--json', '--jsonl', '--wait'])).toThrow(
      'Use only one of --json or --jsonl.'
    )
    expect(() => parseCliArgs(['run', 'status', 'run-1', '--cwd', '.'])).toThrow(
      '--cwd requires run.'
    )
    expect(() => parseCliArgs(['run', '--cwd', '   '])).toThrow('--cwd requires a non-empty path.')
    expect(() => parseCliArgs(['status', '--unknown'])).toThrow('Unknown option: --unknown')
    expect(parseCliArgs(['codex', 'login', '--force'])).toEqual({
      command: 'codex',
      subcommand: 'login',
      options: { open: true, json: false, force: true }
    })
    expect(() => parseCliArgs(['codex', 'login', '--json'])).toThrow(
      'codex login does not support machine-readable output.'
    )
    expect(() => parseCliArgs(['codex', 'login', 'extra'])).toThrow(
      'codex login accepts no arguments.'
    )
    expect(() => parseCliArgs(['status', '--force'])).toThrow(
      '--force requires stop or codex login.'
    )
    expect(
      parseCliArgs([
        'run',
        '--compute-host',
        'ssh:alpha',
        '--compute-host',
        'ssh:beta',
        '--compute-host',
        'ssh:alpha'
      ]).options.computeHosts
    ).toEqual(['ssh:alpha', 'ssh:beta', 'ssh:alpha'])
    expect(() => parseCliArgs(['run', '--compute-host'])).toThrow(
      '--compute-host requires a value.'
    )
  })

  it('parses Session, Project-default, and Agent-routing configuration commands', () => {
    expect(() => parseCliArgs(['run', '--provider', 'provider-1'])).toThrow(
      '--provider requires --model or --provider-default-model.'
    )
    expect(
      parseCliArgs([
        'session',
        'config',
        'update',
        'session-1',
        '--revision',
        '4',
        '--provider',
        'provider-1',
        '--provider-default-model',
        '--reasoning-effort',
        'high',
        '--no-memory',
        '--enable-compute-host',
        'ssh:alpha',
        '--compute-host',
        'ssh:alpha'
      ])
    ).toMatchObject({
      command: 'session',
      subcommand: 'config',
      positionals: ['update', 'session-1'],
      options: {
        revision: 4,
        provider: 'provider-1',
        providerDefaultModel: true,
        reasoningEffort: 'high',
        memoryEnabled: false,
        enabledComputeHosts: ['ssh:alpha'],
        computeHosts: ['ssh:alpha']
      }
    })
    expect(
      parseCliArgs([
        'project',
        'session-defaults',
        'update',
        'Research',
        '--clear-provider',
        '--clear-specialist'
      ])
    ).toMatchObject({
      command: 'project',
      subcommand: 'session-defaults',
      positionals: ['update', 'Research'],
      options: { clearProvider: true, clearSpecialist: true }
    })
    expect(
      parseCliArgs([
        'settings',
        'agent-routing',
        'update',
        '--framework',
        'codex',
        '--reviewer-inherit',
        '--subagent-provider',
        'provider-1',
        '--subagent-model',
        'model-1'
      ])
    ).toMatchObject({
      command: 'settings',
      subcommand: 'agent-routing',
      positionals: ['update'],
      options: {
        framework: 'codex',
        reviewerInherit: true,
        subagentProvider: 'provider-1',
        subagentModel: 'model-1'
      }
    })
    expect(() =>
      parseCliArgs([
        'session',
        'config',
        'update',
        'session-1',
        '--revision',
        '4',
        '--clear-compute-hosts',
        '--enable-compute-host',
        'ssh:alpha'
      ])
    ).toThrow('Use only one of Compute Host selection options or --clear-compute-hosts.')
    expect(() =>
      parseCliArgs(['run', '--session', 'session-1', '--enable-compute-host', 'ssh:alpha'])
    ).toThrow('--enable-compute-host cannot update an existing Session; use session config update.')
    expect(() => parseCliArgs(['run', '--session', 'session-1', '--clear-compute-hosts'])).toThrow(
      '--clear-compute-hosts cannot update an existing Session; use session config update.'
    )
  })

  it.each(['open-science-agent', 'claude-code', 'opencode', 'codex', 'codebuddy', 'pi'])(
    'dispatches the supported framework %s without changing its identity',
    async (framework) => {
      const client = { updateAgentRouting: vi.fn().mockResolvedValue({ configured: {} }) }
      await runTaskCommand(
        parseCliArgs(['settings', 'agent-routing', 'update', '--framework', framework]),
        { connect: vi.fn().mockResolvedValue(client), log: vi.fn(), stdinIsTTY: true }
      )
      expect(client.updateAgentRouting).toHaveBeenCalledWith({ framework })
    }
  )

  it('rejects unknown framework identities', () => {
    expect(() =>
      parseCliArgs(['settings', 'agent-routing', 'update', '--framework', 'unknown-agent'])
    ).toThrow('Invalid framework: unknown-agent')
  })

  it('dispatches atomic configuration updates with their concurrency tokens', async () => {
    const client = {
      listProjects: vi.fn(listProjects),
      getProjectSessionDefaults: vi.fn().mockResolvedValue({
        projectId: 'project-1',
        updatedAt: 10,
        configured: { computeHosts: { enabled: [], selected: [] } }
      }),
      updateProjectSessionDefaults: vi.fn().mockResolvedValue({ projectId: 'project-1' }),
      getSessionConfiguration: vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        revision: 4,
        persisted: { computeHosts: { enabled: ['ssh:alpha'], selected: [] } }
      }),
      updateSessionConfiguration: vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
      updateAgentRouting: vi.fn().mockResolvedValue({ configured: {} })
    }
    const deps = { connect: vi.fn().mockResolvedValue(client), log: vi.fn(), stdinIsTTY: true }

    await runTaskCommand(
      parseCliArgs([
        'project',
        'session-defaults',
        'update',
        'Research',
        '--approval-profile',
        'auto',
        '--clear-memory'
      ]),
      deps
    )
    expect(client.updateProjectSessionDefaults).toHaveBeenCalledWith(
      'project-1',
      {
        expectedUpdatedAt: 10,
        patch: { permissionProfile: 'auto', memoryEnabled: null }
      },
      expect.any(Object)
    )

    await runTaskCommand(
      parseCliArgs([
        'session',
        'config',
        'update',
        'session-1',
        '--revision',
        '4',
        '--compute-host',
        'ssh:alpha'
      ]),
      deps
    )
    expect(client.updateSessionConfiguration).toHaveBeenCalledWith(
      'session-1',
      {
        expectedRevision: 4,
        computeHosts: { enabled: ['ssh:alpha'], selected: ['ssh:alpha'] }
      },
      expect.any(Object)
    )

    await runTaskCommand(
      parseCliArgs([
        'settings',
        'agent-routing',
        'update',
        '--framework',
        'codex',
        '--reviewer-inherit'
      ]),
      deps
    )
    expect(client.updateAgentRouting).toHaveBeenCalledWith({
      framework: 'codex',
      reviewer: { mode: 'inherit' }
    })
  })

  it('submits selected Compute Hosts and returns the durable receipt', async () => {
    const client = {
      listProjects,
      submitRun: acceptedSubmission('run-compute')
    }
    const log = vi.fn()

    await runTaskCommand(
      {
        command: 'run',
        options: {
          project: 'project-1',
          prompt: 'Research this.',
          session: 'session-1',
          computeHosts: ['ssh:alpha', 'ssh:beta', 'ssh:alpha'],
          wait: false,
          json: true,
          jsonl: false
        }
      },
      { connect: vi.fn().mockResolvedValue(client), log, stdinIsTTY: true }
    )

    expect(client.submitRun).toHaveBeenCalledWith(
      expect.any(String),
      {
        project: 'project-1',
        prompt: 'Research this.',
        sessionId: 'session-1',
        computeHostIds: ['ssh:alpha', 'ssh:beta', 'ssh:alpha']
      },
      expect.any(Object)
    )
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
      requestId: client.submitRun.mock.calls[0][0],
      runId: 'run-compute',
      status: 'accepted'
    })
  })

  it('clears inherited Compute Host access and selection for a new Session', async () => {
    const client = {
      listProjects,
      submitRun: acceptedSubmission()
    }

    await runTaskCommand(
      {
        command: 'run',
        options: {
          project: 'project-1',
          prompt: 'Run locally.',
          clearComputeHosts: true,
          wait: false,
          json: true,
          jsonl: false
        }
      },
      { connect: vi.fn().mockResolvedValue(client), log: vi.fn(), stdinIsTTY: true }
    )

    expect(client.submitRun).toHaveBeenCalledWith(
      expect.any(String),
      {
        project: 'project-1',
        prompt: 'Run locally.',
        enabledComputeHostIds: [],
        computeHostIds: []
      },
      expect.any(Object)
    )
  })

  it('rejects the startup sandbox option on other commands', () => {
    expect(() => parseCliArgs(['status', '--no-sandbox'])).toThrow('--no-sandbox requires start.')
  })

  it('reads a prompt file, waits for completion, and emits one JSON result', async () => {
    const client = {
      listProjects,
      submitRun: acceptedSubmission(),
      waitForRun: vi.fn().mockResolvedValue({
        id: 'run-1',
        sessionId: 'session-1',
        projectId: 'project-1',
        status: 'completed',
        startedAt: 1,
        completedAt: 2,
        output: 'Done',
        artifacts: []
      })
    }
    const log = vi.fn()

    await runTaskCommand(
      {
        command: 'run',
        options: {
          project: 'project-1',
          promptFile: 'task.md',
          cwd: 'workspace',
          approvalProfile: 'auto',
          wait: true,
          json: true,
          jsonl: false
        }
      },
      {
        connect: vi.fn().mockResolvedValue(client),
        readFile: vi.fn().mockResolvedValue('Research this.\n'),
        log,
        stdinIsTTY: true
      }
    )

    expect(client.submitRun).toHaveBeenCalledWith(
      expect.any(String),
      {
        project: 'project-1',
        prompt: 'Research this.',
        cwd: resolve('workspace'),
        permissionProfile: 'auto'
      },
      expect.any(Object)
    )
    expect(client.waitForRun).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ returnOnAttention: true, timeoutMs: expect.any(Number) })
    )
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
      status: 'completed',
      output: 'Done',
      timeoutMs: 10_000
    })
    expect(log).toHaveBeenCalledTimes(1)
  })

  it('resolves an exact project name to its id before starting a run', async () => {
    const client = {
      listProjects: vi.fn(listProjects),
      submitRun: acceptedSubmission()
    }

    await runTaskCommand(
      {
        command: 'run',
        options: {
          project: 'Research',
          prompt: 'Review these papers.',
          wait: false,
          json: true,
          jsonl: false
        }
      },
      { connect: vi.fn().mockResolvedValue(client), log: vi.fn(), stdinIsTTY: true }
    )

    expect(client.submitRun).toHaveBeenCalledWith(
      expect.any(String),
      {
        project: 'project-1',
        prompt: 'Review these papers.'
      },
      expect.any(Object)
    )
  })

  it('requires an id when project names are duplicated', async () => {
    const client = {
      listProjects: vi.fn().mockResolvedValue([
        { id: 'project-1', name: 'Research' },
        { id: 'project-2', name: 'Research' }
      ]),
      submitRun: vi.fn()
    }

    await expect(
      runTaskCommand(
        {
          command: 'run',
          options: {
            project: 'Research',
            prompt: 'Review these papers.',
            wait: false,
            json: true,
            jsonl: false
          }
        },
        { connect: vi.fn().mockResolvedValue(client), stdinIsTTY: true }
      )
    ).rejects.toThrow('Project name is ambiguous: Research. Use a project ID.')
    expect(client.submitRun).not.toHaveBeenCalled()
  })

  it('forwards execution controls and can return on actionable Plan attention', async () => {
    const attention = {
      kind: 'plan-approval',
      plan: { artifactVersionId: 'plan-version', revision: 4 }
    }
    const client = {
      listProjects,
      submitRun: acceptedSubmission(),
      waitForRun: vi.fn().mockResolvedValue({
        id: 'run-1',
        sessionId: 'session-1',
        projectId: 'project-1',
        status: 'running',
        startedAt: 1,
        artifacts: [],
        attention
      })
    }
    const log = vi.fn()

    await runTaskCommand(
      {
        command: 'run',
        options: {
          project: 'project-1',
          prompt: 'Plan this.',
          wait: true,
          planFirst: true,
          autoReviewEnabled: true,
          specialist: 'literature-specialist',
          delegation: 'deny',
          json: false,
          jsonl: false
        }
      },
      {
        connect: vi.fn().mockResolvedValue(client),
        log,
        stdinIsTTY: true
      }
    )

    expect(client.submitRun).toHaveBeenCalledWith(
      expect.any(String),
      {
        project: 'project-1',
        prompt: 'Plan this.',
        turnIntent: 'plan-first',
        autoReviewEnabled: true,
        specialist: 'literature-specialist',
        delegationPolicy: 'deny'
      },
      expect.any(Object)
    )
    expect(client.waitForRun).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ returnOnAttention: true })
    )
    expect(log).toHaveBeenCalledWith(
      'Run is waiting for Plan approval: open-science plan show session-1 --json'
    )
  })

  it('rejects the retired rollback command and its exclusive options', async () => {
    await expect(runCli(['rollback-to-0.7.3'])).rejects.toThrow(
      'Unknown command: rollback-to-0.7.3'
    )
    for (const option of ['--yes', '--data-root']) {
      expect(() => parseCliArgs(['status', option])).toThrow(`Unknown option: ${option}`)
    }
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      await runCli(['--help'])
      const help = log.mock.calls.flat().join('\n')
      expect(help).not.toMatch(/rollback-to-0\.7\.3|--yes|--data-root/)
      expect(help).toContain('--output <path>')
    } finally {
      log.mockRestore()
    }
  })

  it('dispatches project, session, and artifact commands through the SDK', async () => {
    const client = {
      listProjects: vi.fn().mockResolvedValue([{ id: 'project-1', name: 'Research' }]),
      createProject: vi.fn().mockResolvedValue({ id: 'project-2', name: 'Created' }),
      getSession: vi.fn().mockResolvedValue({ id: 'session-1', status: 'idle' }),
      getRun: vi.fn().mockResolvedValue({ id: 'run-1', status: 'completed' }),
      cancelRun: vi.fn().mockResolvedValue({ id: 'run-1', status: 'cancelled' }),
      listArtifacts: vi.fn(artifactList)
    }
    const connect = vi.fn().mockResolvedValue(client)
    const log = vi.fn()
    const deps = { connect, log }

    await runTaskCommand(
      { command: 'project', subcommand: 'list', options: { json: true, jsonl: false } },
      deps
    )
    await runTaskCommand(
      {
        command: 'run',
        subcommand: 'cancel',
        positionals: ['run-1'],
        options: { json: true, jsonl: false }
      },
      deps
    )
    await runTaskCommand(
      {
        command: 'project',
        subcommand: 'create',
        positionals: ['Created'],
        options: { json: true, jsonl: false }
      },
      deps
    )
    await runTaskCommand(
      {
        command: 'session',
        subcommand: 'status',
        positionals: ['session-1'],
        options: { json: true, jsonl: false }
      },
      deps
    )
    await runTaskCommand(
      {
        command: 'run',
        subcommand: 'status',
        positionals: ['run-1'],
        options: { json: true, jsonl: false }
      },
      deps
    )
    await runTaskCommand(
      {
        command: 'artifacts',
        subcommand: 'list',
        positionals: ['session-1'],
        options: { json: true, jsonl: false }
      },
      deps
    )
    expect(client.createProject).toHaveBeenCalledWith(
      { name: 'Created', description: undefined },
      expect.any(Object)
    )
    expect(client.getSession).toHaveBeenCalledWith('session-1', expect.any(Object))
    expect(client.getRun).toHaveBeenCalledWith('run-1', expect.any(Object))
    expect(client.cancelRun).toHaveBeenCalledWith('run-1', expect.any(Object))
    expect(client.listArtifacts).toHaveBeenCalledWith('session-1', expect.any(Object))
    expect(JSON.parse(log.mock.calls.at(-1)![0])).toEqual([
      { downloadId: 'artifact-1', name: 'report.md' }
    ])
  })

  it('uses the Artifact request budget for listing and download preflight, with CLI overrides', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'open-science-artifact-timeout-'))
    try {
      const client = {
        listArtifacts: vi.fn().mockResolvedValue([{ id: 'artifact-1', name: 'report.md' }]),
        downloadArtifact: vi.fn().mockResolvedValue(new Response('report'))
      }
      const deps = { connect: vi.fn().mockResolvedValue(client), log: vi.fn() }
      await runTaskCommand(parseCliArgs(['artifacts', 'list', 'session-1', '--json']), deps)
      expect(client.listArtifacts).toHaveBeenLastCalledWith(
        'session-1',
        expect.objectContaining({ timeoutMs: 300_000 })
      )

      await runTaskCommand(
        parseCliArgs(['artifacts', 'list', 'session-1', '--timeout-ms', '120000', '--json']),
        deps
      )
      expect(client.listArtifacts).toHaveBeenLastCalledWith(
        'session-1',
        expect.objectContaining({ timeoutMs: 120_000 })
      )

      await runTaskCommand(
        parseCliArgs([
          'artifacts',
          'download',
          'artifact-1',
          '--session',
          'session-1',
          '--output',
          join(directory, 'report.md'),
          '--timeout-ms',
          '600000',
          '--json'
        ]),
        deps
      )
      expect(client.listArtifacts).toHaveBeenLastCalledWith(
        'session-1',
        expect.objectContaining({ timeoutMs: 600_000 })
      )
      expect(client.downloadArtifact).toHaveBeenCalledWith(
        'artifact-1',
        expect.objectContaining({ timeoutMs: 600_000 })
      )
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('routes read-only literature commands and scopes their options', async () => {
    const client = {
      listProjects: vi.fn().mockResolvedValue([{ id: 'project-1', name: 'First review' }]),
      searchLiterature: vi.fn().mockResolvedValue({
        entries: [{ id: 'item-1', item: { title: 'Atlas' } }],
        nextOffset: 20
      }),
      formatReferences: vi.fn().mockResolvedValue({
        references: [{ itemId: 'item-1', reference: 'Doe (2020). Atlas.', inText: '(Doe, 2020)' }],
        exports: { bibtex: '@article{}', ris: 'TY  - JOUR' }
      })
    }
    const log = vi.fn()
    const deps = { connect: vi.fn().mockResolvedValue(client), log }

    await runTaskCommand(
      parseCliArgs(['literature', 'search', 'cell', 'atlas', '--project', 'First review']),
      deps
    )
    await runTaskCommand(
      parseCliArgs(['literature', 'format', 'item-1', 'item-2', '--style', 'apa']),
      deps
    )

    expect(client.searchLiterature).toHaveBeenCalledWith(
      { query: 'cell atlas', projectId: 'project-1', limit: 20 },
      expect.any(Object)
    )
    expect(client.formatReferences).toHaveBeenCalledWith(
      { itemIds: ['item-1', 'item-2'], styleId: 'apa', locale: 'en-US' },
      expect.any(Object)
    )
    expect(log.mock.calls.map(([line]) => line)).toEqual([
      'item-1\tAtlas',
      'More results: --offset 20',
      'Doe (2020). Atlas.'
    ])
    expect(() => parseCliArgs(['literature', 'search', '--limit', '101'])).toThrow('Invalid limit')
    expect(() => parseCliArgs(['literature', 'show', 'item-1', '--style', 'apa'])).toThrow(
      '--style and --locale require literature format.'
    )
    expect(() => parseCliArgs(['project', 'list', '--offset', '1'])).toThrow(
      '--limit and --offset require literature search.'
    )
  })

  it('previews literature imports unless committed and maps trash to the lifecycle state', async () => {
    const client = {
      importLiterature: vi.fn().mockResolvedValue({
        entries: [{ index: 0, status: 'ready', title: 'Atlas' }],
        errors: [],
        truncated: false
      }),
      setLiteratureLifecycle: vi.fn().mockResolvedValue({ itemIds: ['i1'], state: 'deleted' })
    }
    const log = vi.fn()
    const deps = {
      connect: vi.fn().mockResolvedValue(client),
      log,
      readStdin: vi.fn().mockResolvedValue('@article{a}')
    }

    await runTaskCommand(parseCliArgs(['literature', 'import', '-']), deps)
    await runTaskCommand(parseCliArgs(['literature', 'trash', 'i1', '--json']), deps)

    expect(client.importLiterature).toHaveBeenCalledWith(
      { mode: 'preview', content: '@article{a}' },
      expect.any(Object)
    )
    expect(log).toHaveBeenCalledWith(
      'Preview only; nothing was saved. Re-run with --commit to import.'
    )
    expect(client.setLiteratureLifecycle).toHaveBeenCalledWith(
      ['i1'],
      'deleted',
      expect.any(Object)
    )
    expect(() => parseCliArgs(['literature', 'import', 'refs.bib', '--project', 'p1'])).toThrow(
      '--project requires literature import --commit.'
    )
    expect(() =>
      parseCliArgs(['literature', 'import', 'refs.bib', '--duplicates', 'reuse'])
    ).toThrow('--duplicates and --collection require literature import --commit.')
    expect(() => parseCliArgs(['literature', 'search', '--commit'])).toThrow(
      '--commit requires literature import.'
    )
  })

  describe.each([
    { label: '255-byte ASCII', filename: 'a'.repeat(252) + '.md', bytes: 255 },
    { label: '254-byte Unicode', filename: '文'.repeat(8) + 'a'.repeat(227) + '.md', bytes: 254 }
  ])('artifact downloads with $label filenames', ({ filename, bytes }) => {
    it('downloads successfully to a new path', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'open-science-cli-download-'))
      const output = join(directory, filename)
      try {
        expect(Buffer.byteLength(filename, 'utf8')).toBe(bytes)
        const client = {
          listArtifacts: artifactList,
          downloadArtifact: vi.fn().mockResolvedValue(new Response('downloaded report'))
        }

        await runTaskCommand(
          parseCliArgs([
            'artifacts',
            'download',
            'artifact-1',
            '--session',
            'session-1',
            '--output',
            output,
            '--json'
          ]),
          { connect: vi.fn().mockResolvedValue(client), log: vi.fn() }
        )

        expect(await readFile(output, 'utf8')).toBe('downloaded report')
        expect(await readdir(directory)).toEqual([filename])
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })

    it('removes partial files on stream failure', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'open-science-cli-download-'))
      const output = join(directory, filename)
      try {
        const failure = new Error('download interrupted')
        let pullCount = 0
        const response = new Response(
          new ReadableStream({
            async pull(controller) {
              if (pullCount++ === 0) {
                controller.enqueue(new TextEncoder().encode('partial replacement'))
              } else {
                await new Promise((resolveDelay) => setTimeout(resolveDelay, 20))
                controller.error(failure)
              }
            }
          })
        )
        const client = {
          listArtifacts: artifactList,
          downloadArtifact: vi.fn().mockResolvedValue(response)
        }

        await expect(
          runTaskCommand(
            parseCliArgs([
              'artifacts',
              'download',
              'artifact-1',
              '--session',
              'session-1',
              '--output',
              output,
              '--json'
            ]),
            { connect: vi.fn().mockResolvedValue(client), log: vi.fn() }
          )
        ).rejects.toMatchObject({ details: { code: 'request_failed' } })

        await expect(stat(output)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await readdir(directory)).toEqual([])
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })
  })

  it('refuses to replace an existing artifact output', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'open-science-cli-download-'))
    const output = join(directory, 'report.md')
    await writeFile(output, 'existing report')
    const client = {
      listArtifacts: artifactList,
      downloadArtifact: vi.fn().mockResolvedValue(new Response('replacement report'))
    }

    try {
      await expect(
        runTaskCommand(
          {
            command: 'artifacts',
            subcommand: 'download',
            positionals: ['artifact-1'],
            options: { session: 'session-1', output, json: true, jsonl: false }
          },
          { connect: vi.fn().mockResolvedValue(client), log: vi.fn() }
        )
      ).rejects.toMatchObject({ details: { code: 'delivery_target_exists' } })

      expect(await readFile(output, 'utf8')).toBe('existing report')
      expect(await readdir(directory)).toEqual(['report.md'])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')(
    'refuses an existing artifact output symlink',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'open-science-cli-download-'))
      const target = join(directory, 'target.md')
      const output = join(directory, 'report.md')
      await writeFile(target, 'existing report')
      await symlink('target.md', output)
      const client = {
        listArtifacts: artifactList,
        downloadArtifact: vi.fn().mockResolvedValue(new Response('replacement report'))
      }

      try {
        await expect(
          runTaskCommand(
            {
              command: 'artifacts',
              subcommand: 'download',
              positionals: ['artifact-1'],
              options: { session: 'session-1', output, json: true, jsonl: false }
            },
            { connect: vi.fn().mockResolvedValue(client), log: vi.fn() }
          )
        ).rejects.toMatchObject({ details: { code: 'delivery_target_exists' } })

        expect(await readlink(output)).toBe('target.md')
        expect(await readFile(target, 'utf8')).toBe('existing report')
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    }
  )

  it.runIf(process.platform !== 'win32')('refuses a dangling artifact output symlink', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'open-science-cli-download-'))
    const target = join(directory, 'target.md')
    const output = join(directory, 'report.md')
    await symlink('target.md', output)
    const client = {
      listArtifacts: artifactList,
      downloadArtifact: vi.fn().mockResolvedValue(new Response('downloaded report'))
    }

    try {
      await expect(
        runTaskCommand(
          {
            command: 'artifacts',
            subcommand: 'download',
            positionals: ['artifact-1'],
            options: { session: 'session-1', output, json: true, jsonl: false }
          },
          { connect: vi.fn().mockResolvedValue(client), log: vi.fn() }
        )
      ).rejects.toMatchObject({ details: { code: 'delivery_target_exists' } })

      expect(await readlink(output)).toBe('target.md')
      await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('creates, updates, and clears persistent Project Agent Context without printing it', async () => {
    const projects = [
      {
        id: 'project-1',
        name: 'Research',
        description: '',
        updatedAt: 7,
        hasAgentContext: false
      }
    ]
    const client = {
      listProjects: vi.fn().mockResolvedValue(projects),
      createProject: vi.fn().mockResolvedValue({
        ...projects[0],
        id: 'project-2',
        hasAgentContext: true
      }),
      updateProject: vi.fn().mockResolvedValue({ ...projects[0], hasAgentContext: true })
    }
    const log = vi.fn()
    const dependencies = {
      connect: vi.fn().mockResolvedValue(client),
      readBinaryFile: vi.fn().mockResolvedValue(new TextEncoder().encode('Prefer Python.\n')),
      log,
      stdinIsTTY: true
    }

    await runTaskCommand(
      {
        command: 'project',
        subcommand: 'create',
        positionals: ['Created'],
        options: {
          agentContext: 'Always cite sources.',
          json: true,
          jsonl: false
        }
      },
      dependencies
    )
    await runTaskCommand(
      {
        command: 'project',
        subcommand: 'update',
        positionals: ['Research'],
        options: {
          agentContextFile: 'context.md',
          json: true,
          jsonl: false
        }
      },
      dependencies
    )
    await runTaskCommand(
      {
        command: 'project',
        subcommand: 'update',
        positionals: ['project-1'],
        options: {
          clearAgentContext: true,
          json: true,
          jsonl: false
        }
      },
      dependencies
    )

    expect(client.createProject).toHaveBeenCalledWith(
      { name: 'Created', description: undefined, agentContext: 'Always cite sources.' },
      expect.any(Object)
    )
    expect(client.updateProject).toHaveBeenNthCalledWith(
      1,
      'project-1',
      { expectedUpdatedAt: 7, agentContext: 'Prefer Python.' },
      expect.any(Object)
    )
    expect(client.updateProject).toHaveBeenNthCalledWith(
      2,
      'project-1',
      { expectedUpdatedAt: 7, agentContext: '' },
      expect.any(Object)
    )
    expect(JSON.stringify(log.mock.calls)).not.toContain('Always cite sources.')
    expect(JSON.stringify(log.mock.calls)).not.toContain('Prefer Python.')
  })

  it('rejects invalid Agent Context files before mutating a Project', async () => {
    const client = {
      listProjects: vi
        .fn()
        .mockResolvedValue([
          { id: 'project-1', name: 'Research', updatedAt: 7, hasAgentContext: false }
        ]),
      updateProject: vi.fn()
    }
    const readBinaryFile = vi
      .fn()
      .mockResolvedValueOnce(Uint8Array.from([0xc3, 0x28]))
      .mockResolvedValueOnce(new TextEncoder().encode('  \n'))
      .mockResolvedValueOnce(new TextEncoder().encode('x'.repeat(16_001)))
    const dependencies = {
      connect: vi.fn().mockResolvedValue(client),
      readBinaryFile,
      stdinIsTTY: true
    }
    const updateFrom = (agentContextFile: string): Promise<void> =>
      runTaskCommand(
        {
          command: 'project',
          subcommand: 'update',
          positionals: ['Research'],
          options: { agentContextFile, json: true, jsonl: false }
        },
        dependencies
      )

    await expect(updateFrom('invalid.md')).rejects.toThrow(
      'Agent Context file must contain valid UTF-8 text.'
    )
    await expect(updateFrom('empty.md')).rejects.toThrow('Agent Context must not be empty.')
    await expect(updateFrom('oversized.md')).rejects.toThrow(
      'Agent Context must not exceed 16000 characters.'
    )
    expect(client.updateProject).not.toHaveBeenCalled()
  })

  it('dispatches Plan show, decision, and revision feedback through the SDK', async () => {
    const client = {
      getSessionPlan: vi.fn().mockResolvedValue({
        artifactVersionId: 'plan-version',
        revision: 2
      }),
      respondSessionPlan: vi.fn().mockResolvedValue({ changed: true })
    }
    const deps = {
      connect: vi.fn().mockResolvedValue(client),
      log: vi.fn()
    }
    const outputOptions = { json: true, jsonl: false }

    await runTaskCommand(
      {
        command: 'plan',
        subcommand: 'show',
        positionals: ['session-1'],
        options: outputOptions
      },
      deps
    )
    await runTaskCommand(
      {
        command: 'plan',
        subcommand: 'approve',
        positionals: ['session-1'],
        options: {
          ...outputOptions,
          artifactVersion: 'plan-version',
          branchId: 'branch-1',
          revision: 2
        }
      },
      deps
    )
    await runTaskCommand(
      {
        command: 'plan',
        subcommand: 'revise',
        positionals: ['session-1'],
        options: {
          ...outputOptions,
          artifactVersion: 'plan-version',
          branchId: 'branch-1',
          revision: 2,
          feedback: 'Split the validation step.'
        }
      },
      deps
    )

    expect(client.getSessionPlan).toHaveBeenCalledWith('session-1', expect.anything())
    expect(client.respondSessionPlan).toHaveBeenNthCalledWith(
      1,
      'session-1',
      {
        decision: 'approved',
        artifactVersionId: 'plan-version',
        expectedRevision: 2,
        expectedBranchId: 'branch-1',
        source: 'user_relay'
      },
      expect.anything()
    )
    expect(client.respondSessionPlan).toHaveBeenNthCalledWith(
      2,
      'session-1',
      {
        feedback: 'Split the validation step.',
        artifactVersionId: 'plan-version',
        expectedRevision: 2,
        expectedBranchId: 'branch-1',
        source: 'user_relay'
      },
      expect.anything()
    )
  })

  it('reads stdin, emits JSONL events, and sets a failed-run exit code', async () => {
    const client = {
      listProjects,
      events: async function* () {
        yield PUBLIC_TERMINAL_FIXTURE
      },
      submitRun: acceptedSubmission(),
      waitForRun: vi.fn().mockResolvedValue({
        id: 'run-1',
        sessionId: 'session-1',
        status: 'failed',
        error: 'Provider failed',
        artifacts: []
      })
    }
    const log = vi.fn()
    const setExitCode = vi.fn()

    await runTaskCommand(
      {
        command: 'run',
        options: {
          project: 'project-1',
          wait: true,
          json: false,
          jsonl: true
        }
      },
      {
        connect: vi.fn().mockResolvedValue(client),
        readStdin: vi.fn().mockResolvedValue('Research from stdin.\n'),
        stdinIsTTY: false,
        log,
        setExitCode
      }
    )

    expect(client.submitRun).toHaveBeenCalledWith(
      expect.any(String),
      {
        project: 'project-1',
        prompt: 'Research from stdin.'
      },
      expect.any(Object)
    )
    expect(log.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      PUBLIC_TERMINAL_FIXTURE,
      expect.objectContaining({ id: 'run-1', status: 'failed' })
    ])
    expect(setExitCode).toHaveBeenCalledWith(1)
  })

  it('keeps run --session on the stable app id for Task API calls and events', async () => {
    const stableSessionId = 'stable-app-session'
    const providerSessionId = 'provider-session'
    const stableEvent = {
      runId: 'run-1',
      sessionId: stableSessionId,
      projectId: 'project-1',
      type: 'run.event',
      data: { sessionId: stableSessionId, kind: 'tool' }
    }
    const client = {
      listProjects,
      events: async function* () {
        yield {
          runId: 'previous-run',
          sessionId: stableSessionId,
          projectId: 'project-1',
          type: 'run.event',
          data: { sessionId: stableSessionId, kind: 'tool' }
        }
        yield { type: 'run.event', data: { sessionId: providerSessionId, kind: 'tool' } }
        yield stableEvent
      },
      submitRun: acceptedSubmission(),
      waitForRun: vi.fn().mockResolvedValue({
        id: 'run-1',
        sessionId: stableSessionId,
        status: 'completed',
        output: 'Done',
        artifacts: []
      })
    }
    const log = vi.fn()

    await runTaskCommand(
      parseCliArgs([
        'run',
        '--project',
        'project-1',
        '--session',
        stableSessionId,
        '--prompt',
        'Continue research.',
        '--wait',
        '--jsonl'
      ]),
      { connect: vi.fn().mockResolvedValue(client), stdinIsTTY: true, log }
    )

    expect(client.submitRun).toHaveBeenCalledWith(
      expect.any(String),
      {
        project: 'project-1',
        prompt: 'Continue research.',
        sessionId: stableSessionId
      },
      expect.any(Object)
    )
    expect(log.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      stableEvent,
      expect.objectContaining({ id: 'run-1', sessionId: stableSessionId, status: 'completed' })
    ])
  })

  it('passes the wait timeout and warns when a run needs approval', async () => {
    const events = async function* (): AsyncGenerator<{
      type: string
      data: { sessionId: string }
    }> {
      yield {
        type: 'stream.resync-required',
        data: { sessionId: 'session-1' }
      }
      yield { type: 'permission.requested', data: { sessionId: 'session-1' } }
    }
    const client = {
      listProjects,
      events,
      submitRun: acceptedSubmission(),
      waitForRun: vi.fn().mockResolvedValue({
        id: 'run-1',
        sessionId: 'session-1',
        status: 'completed',
        output: 'Done',
        artifacts: []
      })
    }
    const warn = vi.fn()

    await runTaskCommand(
      {
        command: 'run',
        options: {
          project: 'project-1',
          prompt: 'Research this.',
          wait: true,
          timeoutMs: 30_000,
          json: false,
          jsonl: false
        }
      },
      {
        connect: vi.fn().mockResolvedValue(client),
        stdinIsTTY: true,
        log: vi.fn(),
        warn
      }
    )

    expect(client.waitForRun).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ timeoutMs: expect.any(Number) })
    )
    expect(client.waitForRun.mock.calls[0][1].timeoutMs).toBeGreaterThan(0)
    expect(client.waitForRun.mock.calls[0][1].timeoutMs).toBeLessThanOrEqual(30_000)
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      'Run event history could not be fully replayed. Final Run state will still be read from Open-Science.',
      'Run is waiting for approval. Use list_interactions with this Run ID to review the request.'
    ])
  })

  it('prints provider-neutral Run progress and liveness heartbeats while waiting', async () => {
    const events = async function* (): AsyncGenerator<{
      type: string
      data: Record<string, unknown>
    }> {
      yield {
        type: 'run.progress',
        data: {
          runId: 'run-1',
          sessionId: 'session-1',
          projectId: 'project-1',
          phase: 'prompt-dispatched',
          timestamp: 1,
          elapsedMs: 0,
          heartbeat: false
        }
      }
      yield {
        type: 'run.progress',
        data: {
          runId: 'run-1',
          sessionId: 'session-1',
          projectId: 'project-1',
          phase: 'prompt-dispatched',
          timestamp: 10_001,
          elapsedMs: 10_000,
          heartbeat: true
        }
      }
    }
    const client = {
      listProjects,
      events,
      submitRun: acceptedSubmission(),
      waitForRun: vi.fn().mockResolvedValue({
        id: 'run-1',
        sessionId: 'session-1',
        status: 'completed',
        output: 'Done',
        artifacts: []
      })
    }
    const log = vi.fn()

    await runTaskCommand(
      parseCliArgs(['run', '--project', 'project-1', '--prompt', 'Research this.', '--wait']),
      { connect: vi.fn().mockResolvedValue(client), stdinIsTTY: true, log }
    )

    expect(log.mock.calls.map(([line]) => line)).toEqual([
      'Prompt dispatched to the agent.',
      'Still waiting for the provider (10s elapsed).',
      'Done'
    ])
  })

  it('observes an existing Run even if the event stream is never ready', async () => {
    const submitRun = vi.fn()
    const getRun = vi.fn().mockResolvedValue(running)
    const waitForRun = vi
      .fn()
      .mockResolvedValue({ ...running, status: 'completed', output: 'Done' })
    const events = (): { ready: Promise<void> } => ({ ready: new Promise<void>(() => {}) })
    const log = vi.fn()
    await runTaskCommand(parseCliArgs(['run', 'wait', 'run-1', '--timeout-ms', '100']), {
      connect: async () => ({ events, submitRun, getRun, waitForRun }),
      log
    })
    expect(submitRun).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith('Done')
  })

  it('stops only the CLI event wait when a timeout occurs by default', async () => {
    const timeout = Object.assign(new Error('Timed out waiting for run run-1.'), {
      code: 'timeout'
    })
    let eventSignal: AbortSignal | undefined
    const events = vi.fn(({ signal }: { signal: AbortSignal }) => {
      eventSignal = signal
      return {
        ready: Promise.resolve(),
        [Symbol.asyncIterator]() {
          return {
            next: () =>
              new Promise<IteratorResult<never>>((resolve) => {
                signal.addEventListener(
                  'abort',
                  () => resolve({ value: undefined as never, done: true }),
                  { once: true }
                )
              })
          }
        }
      }
    })
    const client = {
      listProjects,
      events,
      submitRun: acceptedSubmission(),
      waitForRun: vi.fn().mockRejectedValue(timeout),
      cancelRun: vi.fn()
    }

    await expect(
      runTaskCommand(
        {
          command: 'run',
          options: {
            project: 'project-1',
            prompt: 'Research this.',
            wait: true,
            timeoutMs: 25,
            json: false,
            jsonl: false
          }
        },
        { connect: vi.fn().mockResolvedValue(client), stdinIsTTY: true }
      )
    ).rejects.toMatchObject({
      details: {
        code: 'timeout',
        runId: 'run-1',
        timeoutMs: 25,
        next: [{ action: 'get_run', runId: 'run-1' }]
      }
    })

    expect(client.waitForRun).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ timeoutMs: expect.any(Number) })
    )
    expect(client.waitForRun.mock.calls[0][1].timeoutMs).toBeGreaterThan(0)
    expect(client.waitForRun.mock.calls[0][1].timeoutMs).toBeLessThanOrEqual(25)
    expect(eventSignal?.aborted).toBe(true)
    expect(client.cancelRun).not.toHaveBeenCalled()
  })

  it('keeps the authoritative Run result when the event stream times out mid-run', async () => {
    const streamFailure = Object.assign(
      new Error('Open-Science event stream timed out after 30000 milliseconds.'),
      { code: 'timeout' }
    )
    const events = (): {
      ready: Promise<void>
      [Symbol.asyncIterator](): {
        next(): Promise<IteratorResult<never>>
      }
    } => ({
      ready: Promise.resolve(),
      [Symbol.asyncIterator]() {
        return {
          next: () =>
            new Promise<IteratorResult<never>>((_, reject) => {
              setTimeout(() => reject(streamFailure), 5)
            })
        }
      }
    })
    const client = {
      listProjects,
      events,
      submitRun: acceptedSubmission(),
      waitForRun: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(
              () =>
                resolve({
                  id: 'run-1',
                  sessionId: 'session-1',
                  status: 'completed',
                  output: 'Done',
                  artifacts: []
                }),
              15
            )
          })
      )
    }
    const log = vi.fn()
    const warn = vi.fn()
    const setExitCode = vi.fn()

    await runTaskCommand(
      {
        command: 'run',
        options: {
          project: 'project-1',
          prompt: 'Research this.',
          wait: true,
          json: false,
          jsonl: false
        }
      },
      {
        connect: vi.fn().mockResolvedValue(client),
        stdinIsTTY: true,
        log,
        warn,
        setExitCode
      }
    )

    expect(client.waitForRun).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ returnOnAttention: true })
    )
    expect(warn).toHaveBeenCalledWith(
      'Run event stream stopped: Open-Science event stream timed out after 30000 milliseconds. Final Run state will still be read from Open-Science.'
    )
    expect(log).toHaveBeenCalledWith('Done')
    expect(setExitCode).not.toHaveBeenCalled()
  })

  it('keeps the authoritative Run failure in JSONL when the event stream times out', async () => {
    const streamFailure = Object.assign(
      new Error('Open-Science event stream timed out after 30000 milliseconds.'),
      { code: 'timeout' }
    )
    const events = (): {
      ready: Promise<void>
      [Symbol.asyncIterator](): {
        next(): Promise<IteratorResult<never>>
      }
    } => ({
      ready: Promise.resolve(),
      [Symbol.asyncIterator]() {
        return {
          next: () =>
            new Promise<IteratorResult<never>>((_, reject) => {
              setTimeout(() => reject(streamFailure), 5)
            })
        }
      }
    })
    const client = {
      listProjects,
      events,
      submitRun: acceptedSubmission(),
      waitForRun: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(
              () =>
                resolve({
                  id: 'run-1',
                  sessionId: 'session-1',
                  status: 'failed',
                  error: 'Provider failed',
                  artifacts: []
                }),
              15
            )
          })
      )
    }
    const log = vi.fn()
    const warn = vi.fn()
    const setExitCode = vi.fn()

    await runTaskCommand(
      {
        command: 'run',
        options: {
          project: 'project-1',
          prompt: 'Research this.',
          wait: true,
          json: false,
          jsonl: true
        }
      },
      {
        connect: vi.fn().mockResolvedValue(client),
        stdinIsTTY: true,
        log,
        warn,
        setExitCode
      }
    )

    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
      id: 'run-1',
      status: 'failed',
      error: 'Provider failed'
    })
    expect(JSON.parse(warn.mock.calls[0][0])).toEqual({
      warning: { code: 'event_stream_stopped', message: streamFailure.message }
    })
    expect(setExitCode).toHaveBeenCalledWith(1)
  })

  it('explicitly cancels the server run after a wait timeout and preserves the timeout error', async () => {
    const timeout = Object.assign(new Error('Timed out waiting for run run-1.'), {
      code: 'timeout'
    })
    const client = {
      listProjects,
      submitRun: acceptedSubmission(),
      waitForRun: vi.fn().mockRejectedValue(timeout),
      cancelRun: vi.fn().mockResolvedValue({
        id: 'run-1',
        sessionId: 'session-1',
        status: 'cancelled'
      })
    }

    await expect(
      runTaskCommand(
        {
          command: 'run',
          options: {
            project: 'project-1',
            prompt: 'Research this.',
            wait: true,
            timeoutMs: 25,
            cancelOnTimeout: true,
            json: true,
            jsonl: false
          }
        },
        { connect: vi.fn().mockResolvedValue(client), stdinIsTTY: true }
      )
    ).rejects.toMatchObject({ details: { code: 'timeout', runId: 'run-1' } })

    expect(client.waitForRun).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ timeoutMs: expect.any(Number) })
    )
    expect(client.waitForRun.mock.calls[0][1].timeoutMs).toBeGreaterThan(0)
    expect(client.waitForRun.mock.calls[0][1].timeoutMs).toBeLessThanOrEqual(25)
    expect(client.cancelRun).toHaveBeenCalledWith('run-1', expect.any(Object))
  })

  it('reports when cancellation after a wait timeout also fails', async () => {
    const timeout = Object.assign(new Error('Timed out waiting for run run-1.'), {
      code: 'timeout'
    })
    const cancelError = new Error('daemon disconnected')
    const client = {
      listProjects,
      submitRun: acceptedSubmission(),
      waitForRun: vi.fn().mockRejectedValue(timeout),
      cancelRun: vi.fn().mockRejectedValue(cancelError)
    }

    await expect(
      runTaskCommand(
        {
          command: 'run',
          options: {
            project: 'project-1',
            prompt: 'Research this.',
            wait: true,
            timeoutMs: 25,
            cancelOnTimeout: true,
            json: true,
            jsonl: false
          }
        },
        { connect: vi.fn().mockResolvedValue(client), stdinIsTTY: true }
      )
    ).rejects.toMatchObject({
      details: {
        code: 'timeout',
        runId: 'run-1',
        message: expect.stringContaining('cancellation was not confirmed')
      }
    })
  })

  it.each([[], ['--session', 'session-1']])(
    'submits --otel-traces for one Run %j',
    async (...sessionArgs) => {
      const submitRun = acceptedSubmission()
      await runTaskCommand(
        parseCliArgs([
          'run',
          '--project',
          'project-1',
          '--prompt',
          'Trace',
          '--otel-traces',
          '--json',
          ...sessionArgs
        ]),
        {
          connect: async () => ({ listProjects, submitRun }),
          log: vi.fn(),
          stdinIsTTY: true
        }
      )
      expect(submitRun).toHaveBeenCalledWith(
        expect.any(String),
        {
          project: 'project-1',
          prompt: 'Trace',
          otelTraces: true,
          ...(sessionArgs.length ? { sessionId: 'session-1' } : {})
        },
        { signal: undefined }
      )
    }
  )

  it('limits --otel-traces to Run creation and avoids receipt lookup for unsupported hosts', async () => {
    for (const args of [
      ['run', 'status', 'r'],
      ['run', 'wait', 'r'],
      ['run', 'cancel', 'r'],
      ['settings', 'agent-routing']
    ]) {
      expect(() => parseCliArgs([...args, '--otel-traces'])).toThrow(
        '--otel-traces requires starting a run'
      )
    }
    const message = 'Update the server before submitting.'
    const submitRun = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error(message), { code: 'unsupported_capability' }))
    await expect(
      runTaskCommand(
        parseCliArgs(['run', '--project', 'project-1', '--prompt', 'Trace', '--otel-traces']),
        {
          connect: async () => ({ listProjects, submitRun }),
          stdinIsTTY: true
        }
      )
    ).rejects.toMatchObject({
      details: {
        code: 'unsupported_capability',
        message: expect.stringContaining('does not support')
      }
    })
  })

  it('accepts unattended runs and rejects incompatible prompt controls', () => {
    expect(parseCliArgs(['run', '--permission-prompts', 'none']).options.permissionPrompts).toBe(
      'none'
    )
    expect(() => parseCliArgs(['run', '--permission-prompts', 'all'])).toThrow(
      '--permission-prompts must be none'
    )
    expect(() => parseCliArgs(['run', '--permission-prompts', 'none', '--plan-first'])).toThrow(
      '--plan-first cannot be combined'
    )
    expect(() => parseCliArgs(['session', 'status', 's1', '--permission-prompts', 'none'])).toThrow(
      '--permission-prompts requires run'
    )
  })

  it('keeps capability management surfaces outside the CLI', async () => {
    for (const command of ['permission', 'specialist', 'notebook-env', 'reviewer']) {
      await expect(runCli([command])).rejects.toThrow(`Unknown command: ${command}`)
    }
  })

  it('emits structured machine errors with stable exit codes', () => {
    const error = vi.fn()
    const setExitCode = vi.fn()

    expect(
      reportCliError(new CliUsageError('--project is required.'), ['run', '--json'], {
        error,
        setExitCode
      })
    ).toBe(2)
    expect(JSON.parse(error.mock.calls[0][0])).toEqual({
      error: { code: 'invalid_cli_usage', message: '--project is required.' },
      exitCode: 2
    })
    expect(setExitCode).toHaveBeenCalledWith(2)

    const cases = [
      { code: 'daemon_unavailable', exitCode: 3 },
      { code: 'project_not_found', exitCode: 4 },
      { code: 'session_not_found', exitCode: 4 },
      { code: 'run_not_found', exitCode: 4 },
      { code: 'artifact_not_found', exitCode: 4 },
      { code: 'timeout', exitCode: 1 },
      { code: 'session_busy', exitCode: 1 },
      { code: 'command_failed', exitCode: 1 }
    ]
    for (const contract of cases) {
      error.mockClear()
      setExitCode.mockClear()
      const failure = Object.assign(new Error(`${contract.code} message`), {
        code: contract.code
      })
      expect(reportCliError(failure, ['run', '--json'], { error, setExitCode })).toBe(
        contract.exitCode
      )
      expect(JSON.parse(error.mock.calls[0][0])).toEqual({
        error: { code: contract.code, message: `${contract.code} message` },
        exitCode: contract.exitCode
      })
      expect(setExitCode).toHaveBeenCalledWith(contract.exitCode)
    }
  })
})

describe('Session package CLI', () => {
  it('requires confirmation and rejects conflicting destinations', () => {
    expect(() => parseCliArgs(['session', 'import', 'input.science'])).toThrow(
      '--non-interactive is required.'
    )
    expect(() =>
      parseCliArgs([
        'session',
        'import',
        'input.science',
        '--non-interactive',
        '--project',
        'existing',
        '--new-project',
        'Restored'
      ])
    ).toThrow('Use only one of --project and --new-project.')
  })

  it('accepts a source path for doctor import readiness', () => {
    expect(
      parseCliArgs(['doctor', '--json', '--source-path', 'C:\\packages\\research.science']).options
        .sourcePath
    ).toBe('C:\\packages\\research.science')
  })
})

describe('service interruption results', () => {
  it.each(['ready', 'create'])(
    'keeps submission available when the advisory event stream %s fails',
    async (phase) => {
      const failure = Object.assign(new Error('Event stream setup failed.'), { code: 'timeout' })
      let signal: AbortSignal | undefined
      const release = vi.fn().mockResolvedValue({ done: true })
      const submitRun = acceptedSubmission()
      const waitForRun = vi.fn().mockResolvedValue({
        ...running,
        status: 'completed',
        output: 'Done'
      })
      const log = vi.fn()
      await runTaskCommand(
        parseCliArgs(['run', '--project', 'Research', '--prompt', 'work', '--wait']),
        {
          connect: async () => ({
            listProjects,
            submitRun,
            waitForRun,
            events: (options: { signal: AbortSignal }) => {
              signal = options.signal
              if (phase === 'create') throw failure
              return { ready: Promise.reject(failure), return: release }
            }
          }),
          stdinIsTTY: true,
          log
        }
      )
      expect(signal?.aborted).toBe(true)
      expect(submitRun).toHaveBeenCalledOnce()
      expect(log).toHaveBeenCalledWith('Done')
      if (phase === 'ready') expect(release).toHaveBeenCalledOnce()
    }
  )

  it('retains an acknowledged run ID when terminal state cannot be read, preserving the original error code', async () => {
    const failure = Object.assign(new Error('The local service is stopping.'), {
      code: 'command-unavailable',
      status: 503
    })
    const submitRun = acceptedSubmission('run-accepted')
    await expect(
      runTaskCommand(
        parseCliArgs(['run', '--project', 'Research', '--prompt', 'work', '--wait', '--json']),
        {
          connect: async () => ({
            listProjects,
            submitRun,
            waitForRun: async () => {
              throw failure
            }
          }),
          stdinIsTTY: true
        }
      )
    ).rejects.toMatchObject({
      details: { code: 'request_failed', runId: 'run-accepted', completionStatus: 'unconfirmed' }
    })
    expect(submitRun).toHaveBeenCalledOnce()
    const error = vi.fn(),
      setExitCode = vi.fn()
    reportCliError(failure, ['run', '--json'], { error, setExitCode })
    expect(JSON.parse(error.mock.calls[0][0]).error.code).toBe('command-unavailable')
    expect(setExitCode).toHaveBeenCalledWith(1)
  })

  it('keeps a known submission rejection distinct from a lost submission response', async () => {
    const failure = Object.assign(new Error('The local service is stopping.'), {
      code: 'command-unavailable',
      status: 503
    })
    failure.completionStatus = 'submission-unconfirmed'
    const submitRun = vi.fn().mockRejectedValue(failure)
    await expect(
      runTaskCommand(parseCliArgs(['run', '--project', 'Research', '--prompt', 'work', '--json']), {
        connect: async () => ({ listProjects, submitRun }),
        stdinIsTTY: true
      })
    ).rejects.toMatchObject({
      details: { code: 'request_failed', completionStatus: 'submission-unconfirmed' }
    })
    expect(submitRun).toHaveBeenCalledOnce()
  })

  it.each([false, true])(
    'returns nonzero for cancelled waiting (reattach=%s) while keeping cancel successful',
    async (reattach) => {
      const cancelled = { id: 'run-1', sessionId: 'session-1', status: 'cancelled' }
      const client = {
        listProjects,
        submitRun: acceptedSubmission(),
        waitForRun: async () => cancelled,
        cancelRun: async () => cancelled
      }
      const setExitCode = vi.fn(),
        log = vi.fn()
      await runTaskCommand(
        parseCliArgs(
          reattach
            ? ['run', 'wait', 'run-1', '--json']
            : ['run', '--project', 'Research', '--prompt', 'work', '--wait', '--json']
        ),
        {
          connect: async () => client,
          stdinIsTTY: true,
          setExitCode,
          log
        }
      )
      expect(client.submitRun).toHaveBeenCalledTimes(reattach ? 0 : 1)
      expect(setExitCode).toHaveBeenCalledExactlyOnceWith(1)
      setExitCode.mockClear()
      await runTaskCommand(parseCliArgs(['run', 'cancel', 'run-1', '--json']), {
        connect: async () => client,
        setExitCode,
        log
      })
      expect(setExitCode).not.toHaveBeenCalled()
    }
  )

  it.each(['text', 'json'])(
    'returns a durable receipt for a submit-only Run in %s output',
    async (format) => {
      const submitRun = acceptedSubmission()
      const log = vi.fn()
      await runTaskCommand(
        parseCliArgs([
          'run',
          '--project',
          'Research',
          '--prompt',
          'work',
          ...(format === 'text' ? [] : [`--${format}`])
        ]),
        {
          connect: async () => ({ listProjects, submitRun }),
          stdinIsTTY: true,
          log
        }
      )
      if (format === 'text') {
        expect(log).toHaveBeenCalledWith(expect.stringContaining('Submission accepted'))
      } else {
        expect(log).toHaveBeenCalledOnce()
        expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
          requestId: expect.any(String),
          runId: 'run-1',
          status: 'accepted'
        })
      }
    }
  )

  it.each([true, false])(
    'reports an unconfirmed result without fabricating an ID (submitted=%s)',
    async (submitted) => {
      const failure = Object.assign(new Error('Local service disconnected.'), {
        code: 'daemon_unavailable'
      })
      const client = {
        listProjects,
        submitRun: submitted
          ? acceptedSubmission('run-observed')
          : vi.fn().mockRejectedValue({ ...failure, completionStatus: 'submission-unconfirmed' }),
        waitForRun: vi.fn().mockRejectedValue(failure)
      }
      let caught
      try {
        await runTaskCommand(
          parseCliArgs(['run', '--project', 'Research', '--prompt', 'work', '--wait', '--json']),
          { connect: async () => client, stdinIsTTY: true }
        )
      } catch (error) {
        caught = error
      }
      expect(caught).toMatchObject({
        details: {
          code: 'daemon_unavailable',
          completionStatus: submitted ? 'unconfirmed' : 'submission-unconfirmed'
        }
      })
      if (submitted) expect(client.waitForRun).toHaveBeenCalledOnce()
      else expect(client.waitForRun).not.toHaveBeenCalled()
      const error = vi.fn()
      const setExitCode = vi.fn()
      reportCliError(caught, ['run', '--json'], { error, setExitCode })
      expect(JSON.parse(error.mock.calls[0][0]).error.completionStatus).toBe(
        submitted ? 'unconfirmed' : 'submission-unconfirmed'
      )
      expect(setExitCode).not.toHaveBeenCalledWith(0)
    }
  )

  it('returns a confirmed terminal outcome even if the advisory event iterator never closes', async () => {
    const client = {
      listProjects,
      events: () => ({
        ready: Promise.resolve(),
        [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) })
      }),
      submitRun: acceptedSubmission(),
      waitForRun: async () => ({
        id: 'run-1',
        sessionId: 'session-1',
        status: 'completed',
        output: 'confirmed'
      })
    }
    const log = vi.fn()
    const started = Date.now()
    await runTaskCommand(
      parseCliArgs(['run', '--project', 'Research', '--prompt', 'work', '--wait']),
      {
        connect: async () => client,
        stdinIsTTY: true,
        log
      }
    )
    expect(Date.now() - started).toBeLessThan(1800)
    expect(log).toHaveBeenCalledWith('confirmed')
  })
})

describe('local service CLI status', () => {
  it('does not launch a second backend while a recorded instance is still starting', async () => {
    const state = { pid: 12345, port: 12345, configRoot: '/private-fixture' }
    const locateBackend = vi.fn()
    await expect(
      startCommand(
        { configRoot: state.configRoot, open: false },
        {
          findServiceState: async () => state,
          isAlive: () => true,
          fetch: async () => ({ ok: false }),
          readWebToken: async () => 'fixture-token',
          locateBackend
        }
      )
    ).rejects.toMatchObject({
      code: 'service_status_unconfirmed',
      completionStatus: 'unconfirmed',
      reason: 'process_unreachable'
    })
    expect(locateBackend).not.toHaveBeenCalled()
  })

  it('prints an authenticated URL for a validated target Session', async () => {
    const log = vi.fn()
    await urlCommand(
      { project: 'project-1', session: 'session-1' },
      {
        findServiceState: async () => ({
          pid: 12345,
          port: 44100,
          configRoot: tmpdir()
        }),
        isAlive: () => true,
        readWebToken: async () => 'fixture-token',
        fetch: async () => ({
          ok: true,
          json: async () => ({ configRoot: tmpdir() })
        }),
        connect: async () => ({
          configRoot: tmpdir(),
          baseUrl: 'http://127.0.0.1:44100',
          token: 'fixture-token',
          health: async () => ({ configRoot: tmpdir() }),
          getSessionUrl: async () => ({
            projectId: 'project-1',
            sessionId: 'session-1',
            url: 'http://127.0.0.1:44100/?project=project-1&session=session-1',
            access: 'local',
            requiresLogin: true
          })
        }),
        log
      }
    )
    expect(log).toHaveBeenCalledWith(
      'http://127.0.0.1:44100/?token=fixture-token&project=project-1&session=session-1'
    )
  })

  it('identifies unsupported legacy force-stop without falling back to shutdown', async () => {
    const fetch = vi.fn()
    await expect(
      stopCommand(
        { force: true },
        {
          findServiceState: async () => ({
            pid: 12345,
            port: 12345,
            configRoot: '/private-fixture'
          }),
          isAlive: () => true,
          requestServiceLifetime: async () => undefined,
          fetch
        }
      )
    ).rejects.toMatchObject({
      code: 'legacy_force_stop_unsupported',
      message: expect.stringContaining('Stop it from its App or update it first.')
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('does not send a legacy shutdown request when the authenticated bootstrap belongs to another root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cli-legacy-root-unit-'))
    const copy = await mkdtemp(join(tmpdir(), 'cli-legacy-copy-unit-'))
    try {
      const fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ configRoot: root })
      })
      await expect(
        stopCommand(
          { json: true },
          {
            findServiceState: async () => ({ pid: 12345, port: 12345, configRoot: copy }),
            isAlive: () => true,
            requestServiceLifetime: async () => undefined,
            readWebToken: async () => 'fixture-token',
            fetch,
            log: vi.fn()
          }
        )
      ).rejects.toMatchObject({ code: 'service_identity_unverified' })
      expect(fetch.mock.calls.every(([url]) => url.endsWith('/api/bootstrap'))).toBe(true)
    } finally {
      await Promise.all([root, copy].map((path) => rm(path, { recursive: true, force: true })))
    }
  })

  it.each([false, true])(
    'marks accepted legacy shutdown as nonzero unconfirmed (json=%s)',
    async (json) => {
      const log = vi.fn(),
        setExitCode = vi.fn()
      await stopCommand(
        { json },
        {
          findServiceState: async () => ({
            pid: 12345,
            port: 12345,
            configRoot: '/private-fixture'
          }),
          isAlive: () => false,
          requestServiceLifetime: async () => undefined,
          readWebToken: async () => 'fixture-token',
          fetch: async () => ({
            ok: true,
            json: async () => ({ configRoot: '/private-fixture' }),
            arrayBuffer: async () => new ArrayBuffer(0)
          }),
          verifyServiceConfigRoot: async () => undefined,
          log,
          setExitCode
        }
      )
      expect(setExitCode).toHaveBeenCalledExactlyOnceWith(1)
      if (json)
        expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
          result: 'shutdown-requested',
          completionStatus: 'unconfirmed'
        })
      else expect(log).toHaveBeenCalledWith(expect.stringContaining('older service protocol'))
      expect(log.mock.calls.flat().join(' ')).not.toContain('Local service stopped.')
    }
  )

  it.each([undefined, 25_000])(
    'observes the accepted owner through the auth-aware stop window: %s',
    async (exitAfter) => {
      let clock = 0
      const oldState = { pid: 11111, port: 12345, configRoot: '/private-fixture' }
      const generation = 'd1ed69cd-9883-452a-9ddd-e67c4a530a1e'
      const serviceGeneration = '042a3798-beda-4e60-9d8a-179223668d45'
      const service = {
        pid: 22222,
        generation,
        lifetime: {
          version: 1,
          generation: serviceGeneration,
          stopping: true,
          explicit: false,
          apps: 0
        },
        identity: {
          configRoot: oldState.configRoot,
          pid: 22222,
          generation,
          serviceGeneration,
          birthToken: 'birth-B',
          version: '9.2.1'
        }
      }
      const isAlive = vi.fn(
        (pid) => pid === service.pid && (exitAfter === undefined || clock < exitAfter)
      )
      const log = vi.fn()
      const stopping = stopCommand(
        { json: true },
        {
          findServiceState: async () => oldState,
          isAlive,
          requestServiceLifetime: async () => service,
          log,
          now: () => clock,
          sleep: async (ms: number) => {
            clock += ms
          },
          readServiceProcessBirth: async () => 'birth-B',
          readRuntimeOwner: async () =>
            JSON.stringify({ generation, pid: service.pid, birthToken: 'birth-B' })
        }
      )
      if (exitAfter === undefined)
        await expect(stopping).rejects.toMatchObject({
          code: 'service_stop_unconfirmed',
          completionStatus: 'unconfirmed'
        })
      else await expect(stopping).resolves.toMatchObject({ result: 'stopped' })
      expect(isAlive).toHaveBeenCalledWith(service.pid)
      if (exitAfter === undefined) expect(log).not.toHaveBeenCalled()
      else
        expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
          result: 'stopped',
          pid: service.pid
        })
      expect(clock).toBe(exitAfter ?? 42_000)
    }
  )

  it('returns keep-alive revocation and binds agent stop to the observed instance', async () => {
    const state = {
      pid: 22222,
      port: 12345,
      generation: 'generation-1',
      configRoot: '/private-fixture'
    }
    const service = {
      pid: state.pid,
      port: state.port,
      generation: state.generation,
      lifetime: { stopping: false }
    }
    const result = await stopCommand(
      {
        json: true,
        instance: { pid: state.pid, port: state.port, generation: state.generation }
      },
      {
        findServiceState: async () => state,
        isAlive: () => true,
        requestServiceLifetime: async () => service,
        log: vi.fn()
      }
    )
    expect(result).toMatchObject({ result: 'keep-alive-revoked' })
    expect(toAgentStopServiceResult(result, { mode: 'normal', instance: state })).toEqual({
      status: 'keep-alive-revoked',
      mode: 'normal',
      instance: state
    })
    await expect(
      stopCommand(
        {
          json: true,
          instance: { pid: state.pid, port: state.port + 1, generation: state.generation }
        },
        {
          findServiceState: async () => state,
          isAlive: () => true,
          requestServiceLifetime: async () => service,
          log: vi.fn()
        }
      )
    ).rejects.toMatchObject({ code: 'state_conflict', status: 409 })
  })

  it.each([
    ['start', startCommand],
    ['restart', restartCommand]
  ] as const)(
    'asks for a host handoff before %s can touch a service from a WorkBuddy shell',
    async (_command, run) => {
      vi.stubEnv('CODEBUDDY_SANDBOX_BROKER_TOOL_CALL_ID', 'sandboxed-terminal-fixture')
      const findServiceState = vi.fn(async () => {
        throw new Error('Service discovery must not run from the sandboxed terminal.')
      })
      try {
        await expect(run({ configRoot: '/fixture' }, { findServiceState })).rejects.toMatchObject({
          code: 'host_service_start_requires_handoff'
        })
        expect(findServiceState).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllEnvs()
      }
    }
  )

  it('rejects force restart when the authenticated service generation changed', async () => {
    const state = { pid: 22222, port: 12345, configRoot: '/private-fixture' }
    await expect(
      restartCommand(
        { force: true, generation: 'stale-generation', open: false, json: true },
        {
          findServiceState: async () => state,
          isAlive: () => true,
          readWebToken: async () => 'fixture-token',
          fetch: async () => ({ ok: true, json: async () => ({}) }),
          requestServiceLifetime: async () => ({
            pid: state.pid,
            lifetime: { generation: 'current-generation' },
            identity: { generation: 'owner-generation' }
          })
        }
      )
    ).rejects.toMatchObject({ code: 'state_conflict', status: 409 })
  })

  it('checks that the launch configuration can be restored before stopping a service', async () => {
    const state = { pid: 22222, port: 12345, configRoot: '/private-fixture' }
    const requestServiceLifetime = vi.fn().mockResolvedValue({
      pid: state.pid,
      lifetime: { generation: 'current-generation' },
      identity: { generation: 'owner-generation' },
      launch: 'cli',
      restartAdmission: 'idle'
    })
    const locateBackend = vi.fn()
    await expect(
      restartCommand(
        { open: false },
        {
          findServiceState: async () => state,
          isAlive: () => true,
          readWebToken: async () => 'fixture-token',
          fetch: async () => ({ ok: true, json: async () => ({}) }),
          requestServiceLifetime,
          locateBackend
        }
      )
    ).rejects.toMatchObject({ code: 'restart_startup_options_unavailable' })
    expect(requestServiceLifetime.mock.calls.map(([, operation]) => operation)).toEqual(['status'])
    expect(locateBackend).not.toHaveBeenCalled()
  })

  it('keeps an unreachable service distinct from a corrupt Profile during restart', async () => {
    const state = { pid: 22222, port: 12345, configRoot: '/private-fixture' }
    await expect(
      restartCommand(
        { open: false },
        {
          findServiceState: async () => state,
          isAlive: () => true,
          readWebToken: async () => 'fixture-token',
          fetch: async () => ({ ok: true, json: async () => ({}) }),
          requestServiceLifetime: async () => {
            throw new Error('fetch failed')
          }
        }
      )
    ).rejects.toMatchObject({
      code: 'service_status_unconfirmed',
      completionStatus: 'unconfirmed',
      reason: 'process_unreachable'
    })
  })

  it('does not classify a corrupt Profile without Local State as a stopped service', async () => {
    await expect(
      restartCommand(
        { configRoot: '/private-fixture', open: false },
        {
          findServiceState: async () => undefined,
          isAlive: () => false,
          requestServiceLifetime: async () => {
            throw new SyntaxError('Unexpected end of JSON input')
          }
        }
      )
    ).rejects.toMatchObject({ code: 'profile_read_failed', phase: 'profile' })
  })

  it('keeps a corrupt owner record classified as a Profile failure during restart', async () => {
    const state = { pid: 22222, port: 12345, configRoot: '/private-fixture' }
    await expect(
      restartCommand(
        { open: false },
        {
          findServiceState: async () => state,
          isAlive: () => true,
          readWebToken: async () => 'fixture-token',
          fetch: async () => ({ ok: true, json: async () => ({}) }),
          requestServiceLifetime: async () => {
            throw new SyntaxError('Unexpected end of JSON input')
          }
        }
      )
    ).rejects.toMatchObject({ code: 'profile_read_failed', phase: 'profile' })
  })

  it('does not restart when the same service reports active work', async () => {
    const state = { pid: 22222, port: 12345, configRoot: '/private-fixture' }
    const generation = 'd1ed69cd-9883-452a-9ddd-e67c4a530a1e'
    const serviceGeneration = '042a3798-beda-4e60-9d8a-179223668d45'
    const startupOptions = {
      configRoot: state.configRoot,
      dataRoot: state.configRoot,
      profilePath: state.configRoot,
      host: '127.0.0.1',
      port: 12345,
      credentialStore: 'os'
    }
    await expect(
      restartCommand(
        { open: false },
        {
          findServiceState: async () => state,
          isAlive: () => true,
          readWebToken: async () => 'fixture-token',
          fetch: async () => ({ ok: true, json: async () => ({}) }),
          locateBackend: async () => {
            throw new Error('busy restart must stop before locating a backend')
          },
          verifyServiceConfigRoot: async () => undefined,
          requestServiceLifetime: async (_root, operation) => {
            if (operation === 'status')
              return {
                pid: state.pid,
                lifetime: { generation: serviceGeneration },
                identity: { generation },
                launch: 'cli',
                restartAdmission: 'active',
                startupOptions
              }
            throw Object.assign(
              new Error('The local service refused the bound shutdown request.'),
              {
                code: 'service_busy',
                status: 409
              }
            )
          }
        }
      )
    ).rejects.toMatchObject({ code: 'service_busy', status: 409 })
  })

  it('does not stop a service that becomes idle after the restart precheck', async () => {
    const root = await mkdtemp(join(tmpdir(), 'open-science-restart-busy-'))
    const state = { pid: 22222, port: 12345, configRoot: root }
    const status = {
      pid: state.pid,
      lifetime: { generation: 'service-generation', stopping: false },
      identity: { generation: 'owner-generation' },
      launch: 'cli',
      startupOptions: {
        configRoot: root,
        dataRoot: root,
        profilePath: root,
        host: '127.0.0.1',
        port: state.port,
        credentialStore: 'os'
      }
    }
    let reads = 0
    const requestServiceLifetime = vi.fn(async (_root, operation) => {
      if (operation === 'status')
        return { ...status, restartAdmission: ++reads === 1 ? 'active' : 'idle' }
      return { ...status, lifetime: { ...status.lifetime, stopping: true } }
    })
    try {
      await expect(
        restartCommand(
          { open: false },
          {
            findServiceState: async () => state,
            isAlive: () => true,
            readWebToken: async () => 'fixture-token',
            fetch: async () => ({ ok: true, json: async () => ({}) }),
            locateBackend: async () => ({ development: true, entry: 'fixture-backend' }),
            waitForServiceStopped: async () => ({ stopped: true }),
            requestServiceLifetime
          }
        )
      ).rejects.toMatchObject({ code: 'service_busy', status: 409 })
      expect(requestServiceLifetime.mock.calls.map(([, operation]) => operation)).toEqual([
        'status'
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reports a live but unreachable service as unknown rather than stopped', async () => {
    const state = { pid: 12345, port: 12345, configRoot: '/private-fixture' }
    const log = vi.fn(),
      setExitCode = vi.fn(),
      requestServiceLifetime = vi.fn()
    await statusCommand(
      { json: true },
      {
        findServiceState: async () => state,
        isAlive: () => true,
        readWebToken: async () => 'fixture-token',
        fetch: async () => ({ ok: false }),
        log,
        setExitCode,
        requestServiceLifetime
      }
    )
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
      ...state,
      running: null,
      status: 'unreachable',
      lifetime: 'unknown'
    })
    expect(setExitCode).toHaveBeenCalledWith(1)
    expect(requestServiceLifetime).not.toHaveBeenCalled()
  })

  it('does not require Windows Notebook protection capabilities for a Unix status response', async () => {
    const root = await mkdtemp(join(tmpdir(), 'open-science-status-unix-'))
    const state = { pid: 12345, port: 12345, configRoot: root }
    const log = vi.fn()
    try {
      await statusCommand(
        { json: true },
        {
          findServiceState: async () => state,
          isAlive: () => true,
          readWebToken: async () => 'fixture-token',
          fetch: async () => ({
            ok: true,
            json: async () => ({
              configRoot: root,
              platform: 'linux',
              taskCapabilities: [],
              identity: { version: '0.0.0' }
            })
          }),
          log,
          requestServiceLifetime: async () => ({
            pid: state.pid,
            lifetime: { generation: 'backend-a' },
            identity: {}
          })
        }
      )
      const result = JSON.parse(log.mock.calls[0][0])
      expect(result.upgrade.backend.platform).toBe('linux')
      expect(result.upgrade.mcp.groups.core.missingCapabilities).not.toContain(
        'notebook-network-protection-setup'
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not report a corrupt Profile as stopped when Local State is absent', async () => {
    await expect(
      statusCommand(
        { configRoot: '/private-fixture', json: true },
        {
          findServiceState: async () => undefined,
          isAlive: () => false,
          requestServiceLifetime: async () => {
            throw new SyntaxError('Unexpected end of JSON input')
          }
        }
      )
    ).rejects.toMatchObject({ code: 'profile_read_failed', phase: 'profile' })
  })

  it('asks the host to launch the manual browser session without returning credentials', async () => {
    const state = { pid: 12345, port: 12345, configRoot: '/private-fixture' }
    const fetch = vi.fn().mockResolvedValue({ ok: true })
    const log = vi.fn()
    const result = await startCommand(parseCliArgs(['start', '--json']).options, {
      findServiceState: async () => state,
      isAlive: () => true,
      readWebToken: async () => 'fixture-token',
      fetch,
      log,
      requestServiceLifetime: async () => ({ lifetime: 'explicit' })
    })
    expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:12345/api/open-local-browser', {
      method: 'POST',
      headers: { authorization: 'Bearer fixture-token' },
      redirect: 'error'
    })
    expect(JSON.stringify([result, log.mock.calls])).not.toContain('fixture-token')
  })

  it('emits a single JSON result when start reuses an existing App service', async () => {
    const state = { pid: 12345, port: 12345, configRoot: '/private-fixture' }
    const lifetime = {
      version: 1,
      generation: 'fixture-generation',
      explicit: true,
      stopping: false,
      apps: 1
    }
    const requestServiceLifetime = vi.fn().mockResolvedValue({ lifetime })
    const locateBackend = vi.fn().mockRejectedValue(new Error('No local backend is installed'))
    const log = vi.fn()
    await startCommand(parseCliArgs(['start', '--json', '--no-open']).options, {
      findServiceState: async () => state,
      isAlive: () => true,
      readWebToken: async () => 'fixture-token',
      fetch: async () => ({ ok: true }),
      log,
      requestServiceLifetime,
      locateBackend
    })
    expect(requestServiceLifetime).toHaveBeenCalledWith(
      state.configRoot,
      'start',
      expect.any(Function)
    )
    expect(log).toHaveBeenCalledOnce()
    expect(locateBackend).not.toHaveBeenCalled()
    expect(JSON.parse(log.mock.calls[0][0])).toEqual({
      result: 'already-running',
      ...state,
      lifetime
    })
  })
})
