import { probeCodexDelegation } from './codex-capabilities'

vi.mock('./codex-capabilities', () => ({
  probeCodexDelegation: vi.fn(async () => ({ key: 'fixture', assertCurrent: vi.fn() }))
}))

import { SettingsService } from '../settings/service'
import { SettingsRepository } from '../settings/repository'
import { SkillRegistry } from '@aipoch/skills'
import { ClaudeCodeSkillMaterializer } from '../skills/materializer'
import {
  loadSkillDocument,
  OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION
} from '../skills/runtime-mcp-server'
import { describe, expect, it, vi } from 'vitest'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFileSync } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import type { PersistedChatSession } from '../../shared/session-persistence'
import type { AgentFrameworkId } from '../../shared/settings'
import { CODEX_SUBSCRIPTION_PROVIDER_ID } from '../../shared/settings-runtime'
import {
  claudeCodeFramework,
  codeBuddyFramework,
  codexFramework,
  opencodeFramework,
  type AgentSpawnInput,
  type ResolvedAgentBackend
} from '../agent-framework'
import * as runtimeComposition from '../acp/runtime-composition'
import * as openCodeProcess from '../agent-framework/opencode'
import { AcpAgentConnectionAdapter } from '../acp/agent-connection-adapter'
import { AcpBackendGenerationOwner } from '../acp/backend-generation-owner'
import { AcpConnectionResourceOwner } from '../acp/connection-resource-owner'
import { terminateProcessTree } from '../process-tree'
import { acquireRuntimeDirectorySync } from '../runtime-ownership'
import * as fsPromises from 'node:fs/promises'
import * as processTree from '../process-tree'
import * as openCodePreparation from './opencode-runtime-preparation'
import { createDelegateExecutionBackendLease } from './execution-backend-lease'
import type { DelegateExecutionOutcome, RunningDelegateExecution } from './execution-port'
import {
  createProductionDelegatedFrameworkRuntime,
  DELEGATED_CHILD_SYSTEM_PROMPT_APPEND,
  withDelegatedChildContext
} from './production-framework-runtime'

import { DelegatedProcessOwnership } from './process-ownership'
import { getAgentFramework } from '../agent-framework/registry'

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>())
}))

const safeOpenCodeConfig = JSON.stringify({
  permission: { task: 'deny' },
  agent: {
    general: { disable: true },
    explore: { disable: true },
    scout: { disable: true }
  }
})

const session = (frameworkId: AgentFrameworkId): PersistedChatSession => ({
  id: `session-${frameworkId}`,
  projectId: 'project-1',
  title: frameworkId,
  cwd: '/root',
  status: 'idle',
  agentFrameworkId: frameworkId,
  messages: [],
  filesRevision: 1,
  createdAt: 1,
  updatedAt: 1
})

const backend = (frameworkId: AgentFrameworkId): ResolvedAgentBackend => {
  if (frameworkId === 'claude-code') {
    return {
      framework: claudeCodeFramework,
      executablePath: '/claude-agent-acp.js',
      env: {}
    }
  }
  if (frameworkId === 'opencode') {
    return {
      framework: opencodeFramework,
      executablePath: '/opencode',
      env: {
        OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
        OPENCODE_CONFIG_CONTENT: safeOpenCodeConfig
      }
    }
  }
  if (frameworkId === 'codebuddy') {
    return {
      framework: codeBuddyFramework,
      executablePath: '/codebuddy',
      args: ['--tools', 'Read,Write,Edit,Glob,Grep,Bash'],
      env: {
        CODEBUDDY_DISABLE_FORK_SUBAGENT: '1',
        CODEBUDDY_DISABLE_BACKGROUND_TASKS: '1',
        CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: '1'
      }
    }
  }
  return {
    framework: codexFramework,
    executablePath: '/codex-acp.js',
    env: {
      CODEX_CONFIG: JSON.stringify({
        agents: { enabled: false },
        features: { multi_agent: false, multi_agent_v2: false }
      })
    }
  }
}

const delegatedSession = (frameworkId: AgentFrameworkId): PersistedChatSession => ({
  ...session(frameworkId),
  conversationGraph: {
    schemaVersion: 1,
    rootFrameId: 'root-frame',
    activeFrameId: 'child-frame',
    frames: [
      {
        id: 'root-frame',
        originBindingState: 'root',
        kind: 'root',
        status: 'completed',
        activeBranchId: 'root-branch',
        createdAt: 1,
        completedAt: 2
      },
      {
        id: 'child-frame',
        parentFrameId: 'root-frame',
        originMessageId: 'root-prompt',
        originBindingState: 'validated',
        kind: 'delegate',
        status: 'running',
        activeBranchId: 'child-branch',
        createdAt: 2
      }
    ],
    branches: [
      {
        id: 'root-branch',
        agentFrameId: 'root-frame',
        headMessageId: 'root-prompt',
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 'child-branch',
        agentFrameId: 'child-frame',
        headMessageId: 'child-prompt',
        createdAt: 2,
        updatedAt: 2
      }
    ],
    messages: [
      {
        id: 'root-prompt',
        role: 'user',
        content: 'Coordinate',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1,
        agentFrameId: 'root-frame',
        introducedOnBranchId: 'root-branch',
        revisionRootMessageId: 'root-prompt'
      },
      {
        id: 'child-prompt',
        role: 'user',
        content: 'Investigate',
        status: 'complete',
        eventIds: [],
        createdAt: 2,
        updatedAt: 2,
        agentFrameId: 'child-frame',
        introducedOnBranchId: 'child-branch',
        revisionRootMessageId: 'child-prompt'
      }
    ],
    activities: [],
    activityGroups: [],
    runtimeSegments: []
  }
})

describe('production delegated framework runtime bridge', () => {
  it.each([
    ['claude-code', true],
    ['opencode', true],
    ['codex', true],
    ['codebuddy', true],
    ['opencode', false]
  ] as const)(
    'prepares bound Skills before %s starts and requires tree shutdown to remove them (reaped: %s)',
    async (frameworkId, reaped) => {
      const prepareOpenCode = openCodePreparation.prepareOpenCodeRuntime
      let releasePort: (() => void) | undefined
      const disposePort = vi.fn(() => releasePort?.())
      const prepareSpy = vi
        .spyOn(openCodePreparation, 'prepareOpenCodeRuntime')
        .mockImplementation(async (...args) => {
          const prepared = await prepareOpenCode(...args)
          releasePort = prepared.dispose
          return { ...prepared, dispose: disposePort }
        })
      const dataRoot = await mkdtemp(join(tmpdir(), 'delegated-bound-skills-'))
      const bundle = join(dataRoot, 'bundle')
      await mkdir(join(bundle, 'research', 'references'), { recursive: true })
      await writeFile(
        join(bundle, 'research', 'SKILL.md'),
        '---\nname: research\ndescription: Research experiments.\n---\nDELEGATED_RESEARCH_DOCUMENT'
      )
      await writeFile(
        join(bundle, 'research', 'references', 'method.md'),
        'complete research resource'
      )
      await writeFile(
        join(bundle, 'manifest.json'),
        JSON.stringify({
          version: 1,
          skills: [
            {
              id: 'research',
              name: 'Research',
              source: 'featured',
              updatedAt: '2026-01-01T00:00:00.000Z'
            }
          ]
        })
      )
      const settings = new SettingsService({
        repository: new SettingsRepository(dataRoot),
        configRoot: dataRoot,
        skillRegistry: new SkillRegistry(bundle)
      })
      await settings.setSkillEnabled({ id: 'research', enabled: false })
      const admitted = backend(frameworkId)
      admitted.sessionOptions = {
        [OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION]: {
          root: join(dataRoot, 'main-projection'),
          command: process.execPath,
          entryPath: '/skill-runtime.js'
        }
      }
      const original = JSON.stringify(admitted)
      let child: ChildProcessWithoutNullStreams | undefined
      let spawnInput: AgentSpawnInput | undefined
      const spawnSpy =
        frameworkId === 'codex' || frameworkId === 'codebuddy'
          ? vi.spyOn(admitted.framework, 'spawn').mockImplementation((input) => {
              spawnInput = input
              // Native delegates spawn before createRuntime: the complete file must already exist.
              const skillFile =
                frameworkId === 'codex'
                  ? join(input.env.CODEX_HOME, 'skills', 'research', 'references', 'method.md')
                  : join(
                      input.env.CODEBUDDY_CONFIG_DIR,
                      'skill-runtime',
                      '.claude',
                      'skills',
                      'research',
                      'references',
                      'method.md'
                    )
              expect(readFileSync(skillFile, 'utf8')).toBe('complete research resource')
              child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: 'pipe' })
              return child
            })
          : undefined
      let observed: runtimeComposition.AcpRuntimeCompositionOptions | undefined
      let finish!: () => void
      const pending = new Promise<{ stopReason: 'end_turn' }>((resolve) => {
        finish = () => resolve({ stopReason: 'end_turn' })
      })
      const runtimeSpy = vi
        .spyOn(runtimeComposition, 'createAcpRuntime')
        .mockImplementation((options) => {
          observed = options
          return {
            createSession: async () => ({ sessionId: 'ephemeral-child' }),
            sendAppContinuation: (request: { permissionPrompts?: 'none' }) => {
              expect(request.permissionPrompts).toBe('none')
              options.runtimeCallbacks!.onProviderPromptAccepted?.('ephemeral-child')
              return pending
            },
            deleteSession: async () => undefined,
            shutdownForQuit: async () => {
              child?.kill()
              return { reaped }
            }
          } as never
        })
      let completion: Promise<unknown> | undefined
      try {
        const frameworks = createProductionDelegatedFrameworkRuntime({
          capacity: 1,
          dataRoot,
          runtime: {
            settingsService: settings,
            specialistService: {
              resolveRunnableById: async () => ({
                enabled: true,
                capabilityMode: 'selected',
                selectedCapabilities: { skillIds: ['research'], connectorIds: [] },
                fullAccess: { excludedSkillIds: [], excludedConnectorIds: [] }
              })
            }
          } as never,
          notebookRpcServer: () =>
            ({
              issueDelegatedNotebookConnection: async (scope: { permissionPrompts?: 'none' }) => {
                expect(scope.permissionPrompts).toBe('none')
                return {
                  endpoint: 'http://127.0.0.1:1',
                  token: 'test',
                  release: () => undefined,
                  revoke: async () => undefined
                }
              }
            }) as never,
          readSession: async () => delegatedSession(frameworkId)
        })
        const selected = await frameworks.forSession(session(frameworkId))
        const reservation = await selected.execution.reserve(1)
        const running = selected.execution.run(
          {
            session: { projectId: 'project-1', sessionId: `session-${frameworkId}` },
            frameId: 'child-frame',
            attemptId: 'bound-attempt',
            permissionPrompts: 'none',
            runtimeSegmentId: 'child-segment',
            executionModel: {
              frameworkId,
              providerId: 'provider',
              backendId: `${frameworkId}:provider`,
              modelRoute:
                frameworkId === 'claude-code'
                  ? 'claude-anthropic'
                  : frameworkId === 'opencode'
                    ? 'opencode-openai'
                    : frameworkId === 'codebuddy'
                      ? 'codebuddy-openai'
                      : 'codex-responses',
              model: 'admitted-model',
              reasoningEffort: 'default'
            },
            executionBackend: admitted,
            task: 'Research experiments.',
            inputs: [],
            workspaceCwd: join(dataRoot, 'workspace'),
            profile: 'researcher',
            continuation: false
          },
          reservation.slotIds[0]
        )
        completion = running.completion
        await running.accepted
        const runtimeHome = join(
          dataRoot,
          'delegation',
          'project-1',
          `session-${frameworkId}`,
          'runtime',
          'bound-attempt'
        )
        expect(observed!.delegatedRuntimeHome).toBe(runtimeHome)
        const projection = observed!.fixedBackend!.sessionOptions![
          OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION
        ] as { root: string; skillsDirectory: string }
        expect(observed!.preparedSkills?.skillIds).toEqual(['research'])
        expect(observed!.preparedSkills?.catalog).toContainEqual(
          expect.objectContaining({
            name: 'research',
            path: join(projection.skillsDirectory, 'research', 'SKILL.md')
          })
        )
        await expect(
          loadSkillDocument({ ...projection, allowedNames: new Set(['research']) }, 'research')
        ).resolves.toContain('DELEGATED_RESEARCH_DOCUMENT')
        await expect(
          readFile(join(projection.skillsDirectory, 'research', 'references', 'method.md'), 'utf8')
        ).resolves.toBe('complete research resource')
        expect(await settings.skillsNeedingForceLoad(['research'])).toEqual(['research'])
        if (frameworkId === 'opencode')
          expect(projection.skillsDirectory).toBe(
            join(observed!.fixedBackend!.env.XDG_CONFIG_HOME, 'opencode', 'skills')
          )
        if (frameworkId === 'claude-code')
          expect(observed!.fixedBackend!.sessionOptions).toMatchObject({
            additionalDirectories: [projection.root],
            sandbox: { filesystem: { allowRead: [projection.root], denyWrite: [projection.root] } }
          })
        if (spawnInput) expect(observed!.fixedBackend!.env).toEqual(spawnInput.env)
        finish()
        if (reaped) {
          await expect(completion).resolves.toMatchObject({ status: 'completed' })
          await expect(stat(runtimeHome)).rejects.toMatchObject({ code: 'ENOENT' })
        } else {
          await expect(completion).resolves.toMatchObject({
            status: 'completed',
            cleanupError: expect.objectContaining({ name: 'DelegateExecutionCleanupError' })
          })
          expect((await stat(runtimeHome)).isDirectory()).toBe(true)
          expect(
            await readFile(join(projection.skillsDirectory, 'research', 'SKILL.md'), 'utf8')
          ).toContain('DELEGATED_RESEARCH_DOCUMENT')
        }
        if (frameworkId === 'opencode') {
          expect(disposePort).toHaveBeenCalledTimes(reaped ? 1 : 0)
        }
        expect(JSON.stringify(admitted)).toBe(original)
      } finally {
        finish()
        await completion?.catch(() => undefined)
        child?.kill()
        spawnSpy?.mockRestore()
        runtimeSpy.mockRestore()
        prepareSpy.mockRestore()
        releasePort?.()
        await settings.dispose()
        await observed?.preparedSkills?.dispose()
        await rm(dataRoot, { recursive: true, force: true })
      }
    }
  )

  it.each([false, true])(
    'cleans copied read-only OpenCode Skills without a Specialist (prepare failure: %s)',
    async (prepareFailure) => {
      const dataRoot = await mkdtemp(join(tmpdir(), 'delegated-readonly-copy-'))
      const sourceRoot = join(dataRoot, 'main-config', 'opencode')
      const sourceSkill = join(sourceRoot, 'skills', 'os-example')
      const sourceFile = join(sourceSkill, '.catalog_stamp')
      await mkdir(sourceSkill, { recursive: true })
      await writeFile(sourceFile, 'main-owned snapshot')
      await chmod(sourceFile, 0o444)
      await chmod(sourceSkill, 0o555)
      const admitted = backend('opencode')
      admitted.env.XDG_CONFIG_HOME = dirname(sourceRoot)
      const runtimeHome = join(
        dataRoot,
        'delegation',
        'project-1',
        'session-opencode',
        'runtime',
        'copied-attempt'
      )
      const revoke = vi.fn(async () => undefined)
      const runtimeSpy = vi.spyOn(runtimeComposition, 'createAcpRuntime').mockImplementation(
        (options) =>
          ({
            createSession: async () => ({ sessionId: 'ephemeral-child' }),
            sendAppContinuation: async () => {
              options.runtimeCallbacks!.onProviderPromptAccepted?.('ephemeral-child')
              const copy = join(runtimeHome, 'config', 'opencode', 'skills', 'os-example')
              expect(await readFile(join(copy, '.catalog_stamp'), 'utf8')).toBe(
                'main-owned snapshot'
              )
              if (process.platform !== 'win32') {
                expect((await stat(copy)).mode & 0o222).toBe(0)
                // Reproduce a child removing every permission before it exits.
                await chmod(copy, 0o000)
              }
              await symlink(
                sourceSkill,
                join(dirname(copy), 'external-skill'),
                process.platform === 'win32' ? 'junction' : 'dir'
              )

              return { stopReason: 'end_turn' }
            },
            deleteSession: async () => undefined,
            shutdownForQuit: async () => ({ reaped: true })
          }) as never
      )
      try {
        const frameworks = createProductionDelegatedFrameworkRuntime({
          capacity: 1,
          dataRoot,
          runtime: { settingsService: {} } as never,
          notebookRpcServer: () =>
            ({
              issueDelegatedNotebookConnection: async () => {
                if (prepareFailure) throw new Error('Notebook preparation failed')
                return {
                  endpoint: 'http://127.0.0.1:1',
                  token: 'test',
                  release: () => undefined,
                  revoke
                }
              }
            }) as never,
          readSession: async () => delegatedSession('opencode')
        })
        const selected = await frameworks.forSession(session('opencode'))
        const reservation = await selected.execution.reserve(1)
        const running = selected.execution.run(
          {
            session: { projectId: 'project-1', sessionId: 'session-opencode' },
            frameId: 'child-frame',
            attemptId: 'copied-attempt',
            runtimeSegmentId: 'child-segment',
            executionModel: {
              frameworkId: 'opencode',
              providerId: 'provider',
              backendId: 'opencode:provider',
              modelRoute: 'opencode-openai',
              model: 'admitted-model',
              reasoningEffort: 'default'
            },
            executionBackend: admitted,
            task: 'Investigate',
            inputs: [],
            workspaceCwd: dataRoot,
            continuation: false
          },
          reservation.slotIds[0]
        )
        if (prepareFailure) {
          await expect(running.completion).rejects.toThrow('Notebook preparation failed')
        } else {
          await expect(running.completion).resolves.toMatchObject({ status: 'completed' })
          expect(revoke).toHaveBeenCalledOnce()
        }
        await expect(stat(runtimeHome)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await readFile(sourceFile, 'utf8')).toBe('main-owned snapshot')
        if (process.platform !== 'win32') expect((await stat(sourceSkill)).mode & 0o222).toBe(0)
      } finally {
        runtimeSpy.mockRestore()
        await new ClaudeCodeSkillMaterializer().sync(join(runtimeHome, 'config', 'opencode'), [], {
          directoryLayout: 'agent-facing'
        })
        await chmod(sourceSkill, 0o755)
        await chmod(sourceFile, 0o644)
        await rm(dataRoot, { recursive: true, force: true })
      }
    }
  )

  it('copies CodeBuddy configuration into each delegated Attempt runtime', async () => {
    const root = await mkdtemp(join(tmpdir(), 'delegated-codebuddy-config-'))
    const sourceConfigDir = join(root, 'shared-codebuddy')
    const runtimeHome = join(root, 'attempt')
    await mkdir(sourceConfigDir, { recursive: true })
    await writeFile(join(sourceConfigDir, 'models.json'), '{"models":[]}\n')

    try {
      const spawn = await codeBuddyFramework.prepareDelegatedSpawn!(
        {
          ...backend('codebuddy'),
          env: {
            ...backend('codebuddy').env,
            CODEBUDDY_CONFIG_DIR: sourceConfigDir,
            CODEBUDDY_API_KEY: 'secret'
          }
        },
        runtimeHome
      )

      expect(spawn.env.CODEBUDDY_CONFIG_DIR).toBe(join(runtimeHome, 'codebuddy'))
      expect(spawn.env.CODEBUDDY_API_KEY).toBe('secret')
      await expect(readFile(join(runtimeHome, 'codebuddy', 'models.json'), 'utf8')).resolves.toBe(
        '{"models":[]}\n'
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('starts a subscription Attempt with its own configuration and the admitted regional credentials', async () => {
    const root = await mkdtemp(join(tmpdir(), 'delegated-codebuddy-subscription-'))
    try {
      const source = join(root, 'source')
      await mkdir(source)
      await writeFile(join(source, 'settings.json'), '{}')
      await writeFile(join(source, 'main-session'), 'private')
      const input = await codeBuddyFramework.prepareDelegatedSpawn!(
        {
          ...backend('codebuddy'),
          modelRoute: 'codebuddy-subscription',
          args: ['--system-prompt-file', join(source, 'system-prompt.md')],
          persistentSystemPrompt: 'admitted instructions',
          env: {
            CODEBUDDY_CONFIG_DIR: source,
            CODEBUDDY_INTERNET_ENVIRONMENT: 'internal',
            USERPROFILE: root,
            HOME: root
          }
        },
        join(root, 'attempt')
      )
      const config = input.env.CODEBUDDY_CONFIG_DIR!
      expect(input.env.HOME).toBe(root)
      expect(config).toBe(join(root, 'attempt', 'codebuddy', 'internal'))
      expect(input.args).toEqual(['--system-prompt-file', join(config, 'system-prompt.md')])
      expect(await readFile(input.args[1]!, 'utf8')).toBe('admitted instructions')
      await expect(stat(join(config, 'main-session'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('copies app-owned Codex subscription authentication before spawning a delegated Attempt', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'delegated-codex-auth-'))
    const workspaceCwd = await mkdtemp(join(tmpdir(), 'delegated-codex-workspace-'))
    const sourceHome = join(dataRoot, 'codex-subscription')
    await mkdir(sourceHome, { recursive: true })
    await writeFile(join(sourceHome, 'auth.json'), '{"tokens":{"access_token":"secret"}}\n', {
      mode: 0o600
    })
    await writeFile(
      join(sourceHome, 'config.toml'),
      [
        'cli_auth_credentials_store = "file"',
        'model_provider = "subscription-route"',
        '',
        '[model_providers."subscription-route"]',
        'name = "Subscription route"',
        'base_url = "http://127.0.0.1:43123/v1"',
        'wire_api = "responses"',
        'requires_openai_auth = true',
        '',
        '[mcp_servers.persisted-tool]',
        'command = "unsafe-tool"',
        ''
      ].join('\n'),
      { mode: 0o600 }
    )
    const issueDelegatedNotebookConnection = vi.fn(async () => ({
      endpoint: 'http://127.0.0.1:1',
      token: 'attempt-token',
      release: () => undefined,
      revoke: async () => undefined
    }))
    const admittedBackend: ResolvedAgentBackend = {
      ...backend('codex'),
      providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
      env: {
        ...backend('codex').env,
        HOME: sourceHome,
        CODEX_HOME: sourceHome
      }
    }
    let spawnedInput: AgentSpawnInput | undefined
    let spawnedAuthJson: string | undefined
    let spawnedConfigToml: string | undefined
    let child: ChildProcessWithoutNullStreams | undefined
    const spawnSpy = vi.spyOn(codexFramework, 'spawn').mockImplementation((input) => {
      spawnedInput = input
      spawnedAuthJson = readFileSync(join(input.env.CODEX_HOME!, 'auth.json'), 'utf8')
      spawnedConfigToml = readFileSync(join(input.env.CODEX_HOME!, 'config.toml'), 'utf8')
      child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
        stdio: 'pipe'
      })
      return child
    })
    const frameworks = createProductionDelegatedFrameworkRuntime({
      capacity: 1,
      dataRoot,
      runtime: { settingsService: {} } as never,
      notebookRpcServer: () => ({ issueDelegatedNotebookConnection }) as never,
      readSession: async () => delegatedSession('codex')
    })

    try {
      const selected = await frameworks.forSession(session('codex'))
      const reservation = await selected.execution.reserve(1)
      const running = selected.execution.run(
        {
          session: { projectId: 'project-1', sessionId: 'session-codex' },
          frameId: 'child-frame',
          attemptId: 'attempt-1',
          runtimeSegmentId: 'runtime-1',
          executionModel: {
            frameworkId: 'codex',
            providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
            backendId: `codex:${CODEX_SUBSCRIPTION_PROVIDER_ID}`,
            modelRoute: 'codex-responses',
            model: 'gpt-5.4',
            reasoningEffort: 'medium'
          },
          executionBackend: admittedBackend,
          task: 'Investigate',
          inputs: [],
          workspaceCwd,
          continuation: false
        },
        reservation.slotIds[0]
      )

      await vi.waitFor(() => expect(spawnedInput).toBeDefined())
      const childHome = spawnedInput!.env.CODEX_HOME!
      expect(childHome).not.toBe(sourceHome)
      expect(spawnedAuthJson).toContain('secret')
      expect(spawnedConfigToml).toContain('cli_auth_credentials_store = "file"')
      expect(spawnedConfigToml).toContain('model_provider = "subscription-route"')
      expect(spawnedConfigToml).toContain('base_url = "http://127.0.0.1:43123/v1"')
      expect(spawnedConfigToml).not.toContain('mcp_servers')
      expect(spawnedConfigToml).not.toContain('unsafe-tool')

      child?.kill()
      await expect(running.completion).rejects.toBeDefined()
    } finally {
      child?.kill()
      spawnSpy.mockRestore()
      await Promise.all([
        rm(dataRoot, { recursive: true, force: true }),
        rm(workspaceCwd, { recursive: true, force: true })
      ])
    }
  })

  it.each(['claude-code', 'opencode', 'codex', 'codebuddy'] as const)(
    'adds child-only identity and canonical delivery context for %s without replacing backend rules',
    (frameworkId) => {
      const decorated = withDelegatedChildContext({
        ...backend(frameworkId),
        systemPromptAppends: ['Keep the existing specialist and safety rules.']
      })
      expect(decorated.systemPromptAppends).toEqual([
        'Keep the existing specialist and safety rules.',
        DELEGATED_CHILD_SYSTEM_PROMPT_APPEND
      ])
      expect(DELEGATED_CHILD_SYSTEM_PROMPT_APPEND).toContain('delegated Attempt for the Main Agent')
      expect(DELEGATED_CHILD_SYSTEM_PROMPT_APPEND).toContain(
        'final response is automatically preserved'
      )
      expect(DELEGATED_CHILD_SYSTEM_PROMPT_APPEND).toContain(
        "host.sendFrameMessage('parent', ...) only while the Attempt is still running"
      )
      expect(DELEGATED_CHILD_SYSTEM_PROMPT_APPEND).toContain(
        'submitting it with host.submitOutput(value) remains mandatory'
      )
      expect(DELEGATED_CHILD_SYSTEM_PROMPT_APPEND).toContain(
        'never replaces your ordinary final response'
      )
      expect(DELEGATED_CHILD_SYSTEM_PROMPT_APPEND).toContain('Do not duplicate your final response')
    }
  )
  it('prepares an admitted Attempt from its transient backend after the provider was deleted', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'delegated-framework-deleted-provider-'))
    const workspaceCwd = await mkdtemp(join(tmpdir(), 'delegated-framework-workspace-'))
    const resolveAdmittedSubagentBackend = vi.fn(async () => {
      throw new Error('configured provider is unavailable')
    })
    const issueDelegatedNotebookConnection = vi.fn(async () => ({
      endpoint: 'http://127.0.0.1:1',
      token: 'attempt-token',
      release: () => undefined,
      revoke: async () => undefined
    }))
    const durable = delegatedSession('opencode')
    const admittedBackend = backend('opencode')
    const frameworks = createProductionDelegatedFrameworkRuntime({
      capacity: 1,
      dataRoot,
      runtime: { settingsService: { resolveAdmittedSubagentBackend } } as never,
      notebookRpcServer: () => ({ issueDelegatedNotebookConnection }) as never,
      readSession: async () => durable
    })

    try {
      const selected = await frameworks.forSession(session('opencode'))
      const reservation = await selected.execution.reserve(1)
      const executionModel = {
        frameworkId: 'opencode' as const,
        providerId: 'deleted-provider',
        backendId: 'opencode:deleted-provider',
        modelRoute: 'opencode-openai' as const,
        model: 'admitted-model',
        reasoningEffort: 'high' as const
      }
      const running = selected.execution.run(
        {
          session: { projectId: 'project-1', sessionId: 'session-opencode' },
          frameId: 'child-frame',
          attemptId: 'attempt-1',
          runtimeSegmentId: 'runtime-1',
          executionModel,
          executionBackend: admittedBackend,
          task: 'Investigate',
          inputs: [],
          workspaceCwd,
          continuation: true
        },
        reservation.slotIds[0]
      )

      await expect(running.completion).rejects.not.toThrow('configured provider is unavailable')
      expect(resolveAdmittedSubagentBackend).not.toHaveBeenCalled()
      expect(issueDelegatedNotebookConnection).toHaveBeenCalledOnce()
      expect(issueDelegatedNotebookConnection).toHaveBeenCalledWith(
        expect.objectContaining({
          viewImageBackend: {
            frameworkId: admittedBackend.framework.id,
            backendId: admittedBackend.backendId,
            modelRoute: admittedBackend.modelRoute,
            model: admittedBackend.contextUsageModel ?? admittedBackend.sessionModel,
            supportsImageInput: admittedBackend.supportsImageInput === true
          }
        })
      )
    } finally {
      await Promise.all([
        rm(dataRoot, { recursive: true, force: true }),
        rm(workspaceCwd, { recursive: true, force: true })
      ])
    }
  })

  it('certifies framework availability without consulting the process Active model', async () => {
    const selected: AgentFrameworkId[] = []
    const release = vi.fn(async () => undefined)
    const frameworks = createProductionDelegatedFrameworkRuntime({
      capacity: 3,
      dataRoot: '/data',
      runtime: {
        settingsService: {
          async resolveAgentBackend({ frameworkId }: { frameworkId: AgentFrameworkId }) {
            selected.push(frameworkId)
            return {
              ...backend(frameworkId),
              providerTransportLease: { setTarget: () => true, release }
            }
          }
        }
      } as never,
      notebookRpcServer: () => {
        throw new Error('runtime must not start during pre-admission certification')
      },
      readSession: async () => undefined
    })

    for (const frameworkId of ['claude-code', 'opencode', 'codex', 'codebuddy'] as const) {
      const selectionsBeforeComposition = selected.length
      const certified = await frameworks.forSession(session(frameworkId))
      expect(certified.frameworkId).toBe(frameworkId)
      expect(selected).toHaveLength(selectionsBeforeComposition)
      await expect(certified.assertAvailable()).resolves.toBeUndefined()
    }

    expect(selected).toEqual([])
    expect(release).not.toHaveBeenCalled()
  })

  it('keeps Session certification non-secret and defers exact model resolution to Attempt preparation', async () => {
    const release = vi.fn(async () => undefined)
    const resolveAgentBackend = vi.fn(async () => ({
      ...backend('opencode'),
      env: {
        ...backend('opencode').env,
        OPENAI_API_KEY: 'attempt-only-secret'
      },
      providerTransportLease: { setTarget: () => true, release }
    }))
    const frameworks = createProductionDelegatedFrameworkRuntime({
      capacity: 1,
      dataRoot: '/data',
      runtime: { settingsService: { resolveAgentBackend } } as never,
      notebookRpcServer: () => {
        throw new Error('runtime must not start during pre-admission certification')
      },
      readSession: async () => undefined
    })

    const certified = await frameworks.forSession(session('opencode'))

    expect(resolveAgentBackend).not.toHaveBeenCalled()
    expect(JSON.stringify(certified)).not.toContain('attempt-only-secret')

    await certified.assertAvailable()

    expect(resolveAgentBackend).not.toHaveBeenCalled()
    expect(release).not.toHaveBeenCalled()
    expect(JSON.stringify(certified)).not.toContain('attempt-only-secret')
  })

  it('re-resolves changed Settings for a new Attempt and releases the rejected fresh lease', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'delegated-framework-fresh-attempt-'))
    const workspaceCwd = await mkdtemp(join(tmpdir(), 'delegated-framework-workspace-'))
    const release = vi.fn(async () => undefined)
    let currentConfig = safeOpenCodeConfig
    const durable: PersistedChatSession = {
      ...session('opencode'),
      conversationGraph: {
        schemaVersion: 1,
        rootFrameId: 'root-frame',
        activeFrameId: 'child-frame',
        frames: [
          {
            id: 'root-frame',
            originBindingState: 'root',
            kind: 'root',
            status: 'completed',
            activeBranchId: 'root-branch',
            createdAt: 1,
            completedAt: 2
          },
          {
            id: 'child-frame',
            parentFrameId: 'root-frame',
            originMessageId: 'root-prompt',
            originBindingState: 'validated',
            kind: 'delegate',
            status: 'running',
            activeBranchId: 'child-branch',
            createdAt: 2
          }
        ],
        branches: [
          {
            id: 'root-branch',
            agentFrameId: 'root-frame',
            headMessageId: 'root-prompt',
            createdAt: 1,
            updatedAt: 1
          },
          {
            id: 'child-branch',
            agentFrameId: 'child-frame',
            headMessageId: 'child-prompt',
            createdAt: 2,
            updatedAt: 2
          }
        ],
        messages: [
          {
            id: 'root-prompt',
            role: 'user',
            content: 'Coordinate',
            status: 'complete',
            eventIds: [],
            createdAt: 1,
            updatedAt: 1,
            agentFrameId: 'root-frame',
            introducedOnBranchId: 'root-branch',
            revisionRootMessageId: 'root-prompt'
          },
          {
            id: 'child-prompt',
            role: 'user',
            content: 'Investigate',
            status: 'complete',
            eventIds: [],
            createdAt: 2,
            updatedAt: 2,
            agentFrameId: 'child-frame',
            introducedOnBranchId: 'child-branch',
            revisionRootMessageId: 'child-prompt'
          }
        ],
        activities: [],
        activityGroups: [],
        runtimeSegments: []
      },
      runtimeContext: {
        version: 1,
        revision: 1,
        delegatedWork: {
          records: [
            {
              agentFrameId: 'child-frame',
              attempts: [
                {
                  id: 'attempt-1',
                  status: 'running',
                  resolvedAgent: { kind: 'main' },
                  runtimeSegmentIds: ['runtime-1'],
                  startedAt: 2
                }
              ]
            }
          ]
        }
      }
    }
    const frameworks = createProductionDelegatedFrameworkRuntime({
      capacity: 1,
      dataRoot,
      runtime: {
        settingsService: {
          async resolveAdmittedSubagentBackend() {
            return {
              ...backend('opencode'),
              env: {
                OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
                OPENCODE_CONFIG_CONTENT: currentConfig,
                OPENAI_API_KEY: currentConfig === safeOpenCodeConfig ? 'old-secret' : 'new-secret'
              },
              providerTransportLease: { setTarget: () => true, release }
            }
          }
        }
      } as never,
      notebookRpcServer: () =>
        ({
          issueDelegatedNotebookConnection: async () => ({
            endpoint: 'http://127.0.0.1:1',
            token: 'attempt-token',
            release: () => undefined,
            revoke: async () => undefined
          })
        }) as never,
      readSession: async () => durable
    })

    try {
      const selected = await frameworks.forSession(durable)
      await selected.assertAvailable()
      currentConfig = JSON.stringify({ permission: { task: 'allow' }, agent: {} })
      const reservation = await selected.execution.reserve(1)
      const running = selected.execution.run(
        {
          session: { projectId: durable.projectId, sessionId: durable.id },
          frameId: 'child-frame',
          attemptId: 'attempt-1',
          runtimeSegmentId: 'runtime-1',
          executionModel: {
            frameworkId: 'opencode',
            providerId: 'provider-a',
            backendId: 'opencode:provider-a',
            modelRoute: 'opencode-openai',
            model: 'model-a',
            reasoningEffort: 'default'
          },
          task: 'Investigate',
          inputs: [],
          workspaceCwd,
          continuation: false
        },
        reservation.slotIds[0]
      )

      await expect(running.completion).rejects.toMatchObject({ code: 'unsupported_framework' })
      expect(release).toHaveBeenCalledOnce()
    } finally {
      await Promise.all([
        rm(dataRoot, { recursive: true, force: true }),
        rm(workspaceCwd, { recursive: true, force: true })
      ])
    }
  })
})

// Production composition is exercised up to ACP; pending prompts keep sibling resources live.
it('isolates concurrent OpenCode Attempts and a continuation without releasing sibling resources', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'delegated-opencode-isolation-'))
  const admitted = backend('opencode')
  const sourceConfig = join(dataRoot, 'shared-config', 'opencode')
  admitted.env.XDG_CONFIG_HOME = join(dataRoot, 'shared-config')
  admitted.env.XDG_DATA_HOME = join(dataRoot, 'shared-data')
  admitted.env.OPENCODE_APP_API_KEY = 'synthetic-provider-key'
  admitted.args = ['--port', '42424', '--hostname', '127.0.0.1']
  admitted.opencodeUsageApi = {
    baseUrl: 'http://127.0.0.1:42424',
    authorization: 'Basic synthetic'
  }
  admitted.opencodeConfigFiles = [
    { path: join(sourceConfig, 'opencode.json'), content: safeOpenCodeConfig }
  ]
  const release = vi.fn(async () => undefined)
  admitted.providerTransportLease = { setTarget: () => true, release }
  const admission = createDelegateExecutionBackendLease(admitted)
  const original = JSON.stringify({
    env: admitted.env,
    args: admitted.args,
    files: admitted.opencodeConfigFiles
  })
  const controls: Array<{ backend: ResolvedAgentBackend; finish(): void; fail(): void }> = []
  const settlements: Promise<unknown>[] = []
  const spy = vi.spyOn(runtimeComposition, 'createAcpRuntime').mockImplementation((options) => {
    const childBackend = options.fixedBackend!
    const key = childBackend.env.XDG_CONFIG_HOME
    let finish!: () => void
    let fail!: () => void
    const completion = new Promise<{ stopReason: 'end_turn' }>((resolve, reject) => {
      finish = () => resolve({ stopReason: 'end_turn' })
      fail = () => reject(new Error('Synthetic child failure'))
    })
    controls.push({ backend: childBackend, finish, fail })
    return {
      createSession: async () => ({ sessionId: key }),
      sendAppContinuation: () => {
        options.runtimeCallbacks!.onProviderPromptAccepted?.(key)
        return completion
      },
      deleteSession: async () => undefined,
      shutdownForQuit: async () => ({ reaped: true })
    } as never
  })
  try {
    await mkdir(sourceConfig, { recursive: true })
    await writeFile(join(sourceConfig, 'opencode.json'), 'shared source must stay untouched')
    const skillSource = join(dataRoot, 'skill-source')
    await mkdir(join(skillSource, 'references'), { recursive: true })
    await writeFile(join(skillSource, 'SKILL.md'), '---\nname: example\n---\nExample')
    await writeFile(join(skillSource, '.catalog_stamp'), 'catalog-stamp')
    await writeFile(join(skillSource, 'references', 'guide.md'), 'nested resource')
    await new ClaudeCodeSkillMaterializer().sync(sourceConfig, [
      {
        id: 'example',
        name: 'example',
        displayName: 'Example',
        description: 'Example',
        source: 'featured',
        sourceDir: skillSource,
        updatedAt: '2026-09-17'
      }
    ])
    const ceiling = vi.fn(() => 'full' as 'ask' | 'full')
    const frameworks = createProductionDelegatedFrameworkRuntime({
      resolvePermissionProfile: ceiling,
      capacity: 3,
      dataRoot,
      runtime: { settingsService: {} } as never,
      notebookRpcServer: () =>
        ({
          issueDelegatedNotebookConnection: async () => ({
            endpoint: 'http://127.0.0.1:1',
            token: 'synthetic',
            release: () => undefined,
            revoke: async () => undefined
          })
        }) as never,
      readSession: async () => delegatedSession('opencode')
    })
    const selected = await frameworks.forSession(session('opencode'))
    const reservation = await selected.execution.reserve(3)
    const start = (
      index: number,
      slotId: string,
      continuation = false
    ): { handle: ReturnType<typeof selected.execution.run>; settled: Promise<unknown> } => {
      const claim = admission.claim()
      const handle = selected.execution.run(
        {
          session: { projectId: 'project-1', sessionId: 'session-opencode' },
          frameId: 'child-frame',
          attemptId: `isolation-${index}`,
          runtimeSegmentId: `runtime-${index}`,
          executionModel: {
            frameworkId: 'opencode',
            providerId: 'provider',
            backendId: 'opencode:provider',
            modelRoute: 'opencode-openai',
            model: 'admitted-model',
            reasoningEffort: 'default'
          },
          executionBackend: claim.backend,
          task: 'Investigate',
          inputs: [],
          workspaceCwd: join(dataRoot, 'workspace', String(index)),
          continuation
        },
        slotId
      )
      // The durable work owner, not the runtime, owns this claim.
      const settled = handle.completion.then(
        async (value) => {
          await claim.release()
          return { value }
        },
        async (error: unknown) => {
          await claim.release()
          return { error }
        }
      )
      settlements.push(settled)
      return { handle, settled }
    }
    const running = [0, 1, 2].map((index) => start(index, reservation.slotIds[index]))
    await Promise.all(running.map(({ handle }) => handle.accepted))
    expect(controls.length).toBe(3)
    ceiling.mockReturnValue('ask')
    expect(spy.mock.calls.map(([options]) => options.permissionProfileCeiling?.())).toEqual([
      'ask',
      'ask',
      'ask'
    ])
    expect(ceiling).toHaveBeenLastCalledWith('session-opencode')
    const first = [...controls]
    for (const key of [
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_CACHE_HOME',
      'XDG_STATE_HOME',
      'OPENCODE_TEST_HOME'
    ]) {
      expect(new Set(first.map(({ backend }) => backend.env[key])).size).toBe(3)
    }
    expect(new Set(first.map(({ backend }) => backend.opencodeUsageApi!.baseUrl)).size).toBe(3)
    expect(new Set(first.map(({ backend }) => backend.env.OPENCODE_SERVER_PASSWORD)).size).toBe(3)
    for (const { backend: child } of first) {
      const port = child.args![child.args!.indexOf('--port') + 1]
      expect(child.opencodeUsageApi).toEqual({
        baseUrl: `http://127.0.0.1:${port}`,
        authorization: `Basic ${Buffer.from(`opencode:${child.env.OPENCODE_SERVER_PASSWORD}`).toString('base64')}`
      })
      expect(child.env.OPENCODE_APP_API_KEY).toBe('synthetic-provider-key')
      expect(child.providerTransportLease).toBeUndefined()
      expect(
        await readFile(join(child.env.XDG_CONFIG_HOME, 'opencode', 'opencode.json'), 'utf8')
      ).toBe(safeOpenCodeConfig)
    }
    // A child can replace any runtime directory or add nested links before it exits.
    const external = join(dataRoot, 'external-private')
    await mkdir(external, { mode: 0o700 })
    await writeFile(join(external, 'secret'), 'private data', { mode: 0o600 })
    const externalMode = (await stat(external)).mode
    const secretMode = (await stat(join(external, 'secret'))).mode
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    const firstConfig = join(first[0].backend.env.XDG_CONFIG_HOME, 'opencode')
    await symlink(external, join(firstConfig, 'skills', 'os-linked'), linkType)
    const nested = join(firstConfig, 'skills', 'os-example', 'references')
    await chmod(nested, 0o755)
    await symlink(external, join(nested, 'linked-directory'), linkType)
    if (process.platform !== 'win32') {
      await symlink(join(external, 'secret'), join(nested, 'linked-file'), 'file')
    }
    await chmod(nested, 0o555)
    const secondConfig = join(first[1].backend.env.XDG_CONFIG_HOME, 'opencode')
    await new ClaudeCodeSkillMaterializer().sync(secondConfig, [])
    await rm(join(secondConfig, 'skills'), { recursive: true })
    await symlink(external, join(secondConfig, 'skills'), linkType)
    first[0].fail()
    const failedIndex = Number(
      basename(dirname(first[0].backend.env.XDG_CONFIG_HOME)).slice('isolation-'.length)
    )
    const failed = running[failedIndex]
    expect(await failed.settled).toHaveProperty('error')
    await expect(
      readFile(join(first[0].backend.env.XDG_CONFIG_HOME, 'opencode', 'opencode.json'))
    ).rejects.toMatchObject({ code: 'ENOENT' })
    for (const { backend: child } of first.slice(1)) {
      await expect(
        readFile(join(child.env.XDG_CONFIG_HOME, 'opencode', 'opencode.json'), 'utf8')
      ).resolves.toBe(safeOpenCodeConfig)
    }
    expect(release).not.toHaveBeenCalled()
    const nextReservation = await selected.execution.reserve(1)
    const next = start(3, nextReservation.slotIds[0], true)
    await next.handle.accepted
    await admission.release()
    expect(controls.length).toBe(4)
    const continued = [...controls][3]
    expect(first.slice(1).map(({ backend }) => backend.opencodeUsageApi!.baseUrl)).not.toContain(
      continued.backend.opencodeUsageApi!.baseUrl
    )
    for (const control of [...first.slice(1), continued]) control.finish()
    const completed = await Promise.all([
      ...running.filter((_, index) => index !== failedIndex).map(({ settled }) => settled),
      next.settled
    ])
    for (const result of completed) expect(result).toHaveProperty('value')
    for (const { backend: child } of controls) {
      await expect(stat(dirname(child.env.XDG_CONFIG_HOME))).rejects.toMatchObject({
        code: 'ENOENT'
      })
    }
    expect(
      await readFile(join(sourceConfig, 'skills', 'os-example', '.catalog_stamp'), 'utf8')
    ).toBe('catalog-stamp')
    if (process.platform !== 'win32') {
      expect((await stat(join(sourceConfig, 'skills', 'os-example'))).mode & 0o222).toBe(0)
    }
    expect(await readFile(join(external, 'secret'), 'utf8')).toBe('private data')
    expect((await stat(external)).mode).toBe(externalMode)
    expect((await stat(join(external, 'secret'))).mode).toBe(secretMode)
    expect(release).toHaveBeenCalledOnce()
    expect(
      JSON.stringify({
        env: admitted.env,
        args: admitted.args,
        files: admitted.opencodeConfigFiles
      })
    ).toBe(original)
    expect(await readFile(join(sourceConfig, 'opencode.json'), 'utf8')).toBe(
      'shared source must stay untouched'
    )
  } finally {
    for (const control of controls) control.finish()
    await Promise.allSettled(settlements)
    await admission.release()
    spy.mockRestore()
    for (const { backend: child } of controls) {
      const config = join(child.env.XDG_CONFIG_HOME, 'opencode')
      const skills = join(config, 'skills')
      const entry = await lstat(skills).catch(() => undefined)
      if (entry?.isSymbolicLink()) await rm(skills, { force: true })
      else {
        await chmod(join(skills, 'os-example', 'references'), 0o755).catch(() => undefined)
        for (const relativePath of [
          'os-linked',
          'os-example/references/linked-directory',
          'os-example/references/linked-file'
        ]) {
          await rm(join(skills, relativePath), { force: true }).catch(() => undefined)
        }
      }
      await new ClaudeCodeSkillMaterializer().sync(config, [])
    }
    await new ClaudeCodeSkillMaterializer().sync(sourceConfig, [])
    await rm(dataRoot, { recursive: true, force: true })
  }
})

it.each([
  'malformed-config',
  'unsafe-file-policy',
  'capability-failure',
  'construction-failure',
  'shared-construction-failure'
] as const)(
  'fails %s without spawning a child process and cleans only the failed Attempt runtime directory',
  async (failure) => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'opencode-preparation-failure-'))
    const admitted = backend('opencode')
    const source = join(dataRoot, 'source', 'opencode')
    admitted.env.XDG_CONFIG_HOME = dirname(source)
    admitted.opencodeConfigFiles = [
      {
        path: join(source, 'opencode.json'),
        content:
          failure === 'malformed-config'
            ? '{synthetic-secret-must-not-escape'
            : failure === 'unsafe-file-policy'
              ? JSON.stringify({ permission: { task: 'allow' } })
              : safeOpenCodeConfig
      }
    ]
    const createRuntime = vi.spyOn(runtimeComposition, 'createAcpRuntime')
    const shared = failure === 'shared-construction-failure'
    const constructionFailure = shared || failure === 'construction-failure'
    if (constructionFailure)
      createRuntime.mockImplementation(() => {
        throw new Error('Runtime construction failed')
      })
    const revoke = vi.fn(async () => undefined)
    const capability = vi.fn(async () => {
      if (failure === 'capability-failure') throw new Error('Synthetic capability failure')
      return {
        endpoint: 'http://127.0.0.1:1',
        token: 'synthetic',
        release: () => undefined,
        revoke
      }
    })
    try {
      await mkdir(source, { recursive: true })
      await writeFile(join(source, 'keep'), 'shared')
      const skill = join(source, 'skills', 'os-example')
      await mkdir(skill, { recursive: true })
      await writeFile(join(skill, '.catalog_stamp'), 'preserve source')
      await chmod(skill, 0o555)
      const frameworks = createProductionDelegatedFrameworkRuntime({
        capacity: 1,
        dataRoot,
        shareDelegateRuntimes: shared,
        runtime: { settingsService: {} } as never,
        notebookRpcServer: () => ({ issueDelegatedNotebookConnection: capability }) as never,
        readSession: async () => delegatedSession('opencode')
      })
      const selected = await frameworks.forSession(session('opencode'))
      const reservation = await selected.execution.reserve(1)
      const handle = selected.execution.run(
        {
          session: { projectId: 'project-1', sessionId: 'session-opencode' },
          frameId: 'child-frame',
          attemptId: 'failed-preparation',
          runtimeSegmentId: 'runtime-failure',
          executionModel: {
            frameworkId: 'opencode',
            providerId: 'provider',
            backendId: 'opencode:provider',
            modelRoute: 'opencode-openai',
            model: 'admitted-model',
            reasoningEffort: 'default'
          },
          executionBackend: admitted,
          task: 'Investigate',
          inputs: [],
          workspaceCwd: join(dataRoot, 'workspace'),
          continuation: false
        },
        reservation.slotIds[0]
      )
      await expect(handle.accepted).rejects.toBeInstanceOf(Error)
      const failureResult = await handle.completion.catch((error: Error) => error)
      expect(failureResult).toBeInstanceOf(Error)
      expect(String(failureResult)).not.toContain('synthetic-secret')
      if (failure === 'capability-failure') {
        expect(String(failureResult)).toContain('Synthetic capability failure')
      }
      await expect(
        stat(
          join(
            dataRoot,
            'delegation',
            'project-1',
            'session-opencode',
            'runtime',
            'failed-preparation'
          )
        )
      ).rejects.toMatchObject({ code: 'ENOENT' })
      expect(String(failureResult).length).toBeLessThan(1024)
      expect(createRuntime).toHaveBeenCalledTimes(constructionFailure ? 1 : 0)
      if (shared) {
        await expect(
          readdir(join(dataRoot, 'delegation', 'project-1', 'session-opencode', 'shared-runtimes'))
        ).resolves.toEqual([])
      }
      expect(revoke).toHaveBeenCalledTimes(
        failure === 'unsafe-file-policy' || constructionFailure ? 1 : 0
      )
      await expect(
        readFile(
          join(
            dataRoot,
            'delegation',
            'project-1',
            'session-opencode',
            'runtime',
            'failed-preparation',
            'config',
            'opencode',
            'opencode.json'
          )
        )
      ).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(join(source, 'keep'), 'utf8')).toBe('shared')
      await expect(selected.execution.reserve(1)).resolves.toBeDefined()
    } finally {
      createRuntime.mockRestore()
      await new ClaudeCodeSkillMaterializer().sync(source, [])
      await rm(dataRoot, { recursive: true, force: true })
    }
  }
)
it('does not retain backend leases when pending ownership rejects repeated preparation', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'delegated-blocked-backend-'))
  const durable = delegatedSession('opencode')
  const key = { projectId: durable.projectId, sessionId: durable.id }
  let liveLeases = 0
  const owner = new DelegatedProcessOwnership(dataRoot)
  owner.recordFailure({
    ...key,
    frameId: 'child-frame',
    attemptId: 'old-attempt',
    frameworkId: 'opencode'
  })
  const frameworks = createProductionDelegatedFrameworkRuntime({
    capacity: 1,
    dataRoot,
    runtime: {
      settingsService: {
        async resolveAdmittedSubagentBackend() {
          liveLeases++
          return {
            ...backend('opencode'),
            providerTransportLease: {
              setTarget: () => true,
              release: async () => {
                liveLeases--
              }
            }
          }
        }
      }
    } as never,
    notebookRpcServer: () => {
      throw new Error('blocked preparation must not start Notebook')
    },
    readSession: async () => durable
  })
  try {
    const selected = await frameworks.forSession(durable, owner)
    for (let index = 0; index < 2; index++) {
      const reservation = await selected.execution.reserve(1)
      const running = selected.execution.run(
        {
          session: key,
          frameId: 'child-frame',
          attemptId: `retry-${index}`,
          runtimeSegmentId: `runtime-${index}`,
          task: 'Investigate',
          inputs: [],
          workspaceCwd: dataRoot,
          continuation: false,
          executionModel: {
            frameworkId: 'opencode',
            providerId: 'provider-a',
            backendId: 'opencode:provider-a',
            modelRoute: 'opencode-openai',
            model: 'model-a',
            reasoningEffort: 'default'
          }
        },
        reservation.slotIds[0]
      )
      await expect(running.completion).rejects.toThrow(/cleanup is unconfirmed/)
      await reservation.releaseAll()
    }
    expect(liveLeases).toBe(0)
  } finally {
    await rm(dataRoot, { recursive: true, force: true })
  }
})

it('settles owned CodeBuddy processes when ACP runtime construction throws', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'codebuddy-construction-cleanup-'))
  const owner = new DelegatedProcessOwnership(dataRoot)
  const key = { projectId: 'project-1', sessionId: 'session-codebuddy' }
  let child: ChildProcessWithoutNullStreams | undefined
  const spawnSpy = vi.spyOn(codeBuddyFramework, 'spawn').mockImplementation((input) => {
    child = input.spawnProcess!(process.execPath, ['-e', 'process.stdin.resume()'], {
      stdio: 'pipe',
      env: process.env
    })
    return child
  })
  const createRuntime = vi.spyOn(runtimeComposition, 'createAcpRuntime').mockImplementation(() => {
    throw new Error('controlled ACP construction failure')
  })
  try {
    const frameworks = createProductionDelegatedFrameworkRuntime({
      capacity: 1,
      dataRoot,
      runtime: { settingsService: {} } as never,
      notebookRpcServer: () =>
        ({
          issueDelegatedNotebookConnection: async () => ({
            endpoint: 'http://127.0.0.1:1',
            token: 'synthetic',
            release: () => undefined,
            revoke: async () => undefined
          })
        }) as never,
      readSession: async () => delegatedSession('codebuddy')
    })
    const selected = await frameworks.forSession(session('codebuddy'), owner)
    const reservation = await selected.execution.reserve(1)
    const running = selected.execution.run(
      {
        session: key,
        frameId: 'child-frame',
        attemptId: 'failed-start',
        runtimeSegmentId: 'runtime-1',
        executionModel: {
          frameworkId: 'codebuddy',
          providerId: 'provider',
          backendId: 'codebuddy:provider',
          modelRoute: 'codebuddy-openai',
          model: 'admitted-model',
          reasoningEffort: 'default'
        },
        executionBackend: backend('codebuddy'),
        task: 'Investigate',
        inputs: [],
        workspaceCwd: dataRoot,
        continuation: false
      },
      reservation.slotIds[0]
    )
    await expect(running.completion).rejects.toThrow('controlled ACP construction failure')
    expect(spawnSpy).toHaveBeenCalledOnce()
    expect(createRuntime).toHaveBeenCalledOnce()
    // Windows confirms the native Job is empty before its ChildProcess exit poll runs.
    await expect.poll(() => child?.exitCode !== null || child?.signalCode !== null).toBe(true)
    expect(owner.receipts(key)).toEqual([])
    await expect(
      stat(join(dataRoot, 'delegation', key.projectId, key.sessionId, 'runtime', 'failed-start'))
    ).rejects.toMatchObject({ code: 'ENOENT' })
    const next = await selected.execution.reserve(1)
    await next.releaseAll()
  } finally {
    await owner.recover(key, true)
    spawnSpy.mockRestore()
    createRuntime.mockRestore()
    await rm(dataRoot, { recursive: true, force: true })
  }
})

it('cleans copied read-only OpenCode Skills after successful execution without changing the source', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'opencode-readonly-cleanup-'))
  const source = join(dataRoot, 'shared-config', 'opencode', 'skills', 'os-example')
  const runtimeHome = join(
    dataRoot,
    'delegation',
    'project-1',
    'session-opencode',
    'runtime',
    'readonly-attempt'
  )
  const copied = join(runtimeHome, 'config', 'opencode', 'skills', 'os-example')
  const admitted = backend('opencode')
  admitted.env.XDG_CONFIG_HOME = join(dataRoot, 'shared-config')
  const runtime = vi.spyOn(runtimeComposition, 'createAcpRuntime').mockReturnValue({
    createSession: async () => ({ sessionId: 'provider' }),
    sendAppContinuation: async () => ({ stopReason: 'end_turn' }),
    deleteSession: async () => undefined,
    shutdownForQuit: async () => ({ reaped: true })
  } as never)
  try {
    await mkdir(source, { recursive: true })
    await writeFile(join(source, '.catalog_stamp'), 'shared evidence')
    await chmod(source, 0o555)
    const frameworks = createProductionDelegatedFrameworkRuntime({
      capacity: 1,
      dataRoot,
      runtime: { settingsService: {} } as never,
      notebookRpcServer: () =>
        ({
          issueDelegatedNotebookConnection: async () => ({
            endpoint: 'http://127.0.0.1:1',
            token: 'synthetic',
            release: () => undefined,
            revoke: async () => undefined
          })
        }) as never,
      readSession: async () => delegatedSession('opencode')
    })
    const selected = await frameworks.forSession(session('opencode'))
    const reservation = await selected.execution.reserve(1)
    const running = selected.execution.run(
      {
        session: { projectId: 'project-1', sessionId: 'session-opencode' },
        frameId: 'child-frame',
        attemptId: 'readonly-attempt',
        runtimeSegmentId: 'runtime-1',
        executionModel: {
          frameworkId: 'opencode',
          providerId: 'provider',
          backendId: 'opencode:provider',
          modelRoute: 'opencode-openai',
          model: 'admitted-model',
          reasoningEffort: 'default'
        },
        executionBackend: admitted,
        task: 'Investigate',
        inputs: [],
        workspaceCwd: dataRoot,
        continuation: false
      },
      reservation.slotIds[0]
    )
    await expect(running.completion).resolves.toMatchObject({ status: 'completed' })
    await expect(stat(runtimeHome)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(source, '.catalog_stamp'), 'utf8')).toBe('shared evidence')
    if (process.platform !== 'win32') expect((await stat(source)).mode & 0o777).toBe(0o555)
  } finally {
    runtime.mockRestore()
    await chmod(source, 0o755)
    await chmod(copied, 0o755).catch(() => undefined)
    await rm(dataRoot, { recursive: true, force: true })
  }
})

it.each([true, false])(
  'keeps delegated OpenCode processes and runtime cleanup consistent (confirmed: %s)',
  async (confirmed) => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'delegated-opencode-companion-'))
    const owner = new DelegatedProcessOwnership(dataRoot)
    const key = { projectId: 'project-1', sessionId: 'session-opencode' }
    const runtimeHome = join(
      dataRoot,
      'delegation',
      key.projectId,
      key.sessionId,
      'runtime',
      'companion-attempt'
    )
    const storeRoot = join(runtimeHome, 'data', 'opencode')
    const remove = fsPromises.rm
    const removal = vi.spyOn(fsPromises, 'rm').mockImplementation(async (path, options) => {
      if (path === runtimeHome) {
        // POSIX permits unlinking an open lock file; check the Windows cleanup precondition here.
        const lease = acquireRuntimeDirectorySync(storeRoot)
        lease.release()
      }
      return remove(path, options)
    })
    const children: ChildProcessWithoutNullStreams[] = []
    const spawnChild = (spawnProcess = spawn): ChildProcessWithoutNullStreams => {
      const child = spawnProcess(
        process.execPath,
        [
          '-e',
          'process.stdout.write(JSON.stringify({url:"http://127.0.0.1:42876"})+"\\n");process.stdin.resume();setInterval(()=>{},1000)'
        ],
        { stdio: 'pipe', env: process.env }
      ) as ChildProcessWithoutNullStreams
      children.push(child)
      return child
    }
    const serviceSpawn = vi
      .spyOn(openCodeProcess, 'spawnOpenCodeProcess')
      .mockImplementation((input) => spawnChild(input.spawnProcess as typeof spawn))
    const admitted: ResolvedAgentBackend = {
      ...backend('opencode'),
      opencodeMajorVersion: 2,
      framework: {
        ...opencodeFramework,
        spawn: (input) => spawnChild(input.spawnProcess as typeof spawn)
      }
    }
    let candidate: Awaited<ReturnType<AcpAgentConnectionAdapter['open']>> | undefined
    let recoverCleanup: (() => Promise<void>) | undefined
    let runtimeOptions: runtimeComposition.AcpRuntimeCompositionOptions | undefined
    let receiptsAtStartup = 0
    const realTerminate = processTree.terminateProcessTree
    let initialCleanup = true
    const termination = vi
      .spyOn(processTree, 'terminateProcessTree')
      .mockImplementation((child, ...args) =>
        (initialCleanup || !confirmed) && child === children[0]
          ? Promise.resolve({ reaped: false })
          : realTerminate(child, ...args)
      )
    const runtime = vi
      .spyOn(runtimeComposition, 'createAcpRuntime')
      .mockImplementation((options) => {
        runtimeOptions = options
        return {
          createSession: async () => {
            const backendOwner = new AcpBackendGenerationOwner(opencodeFramework)
            const resources = new AcpConnectionResourceOwner()
            candidate = await new AcpAgentConnectionAdapter().open(
              {
                epoch: 1,
                resolveBackend: async () => options.fixedBackend!,
                prepareBackend: (resolved) =>
                  backendOwner.prepare({ epoch: 1, assertCurrent: vi.fn() }, resolved),
                isCurrent: () => true,
                isShuttingDown: () => false,
                cleanupUnattached: (resource, onFailure) =>
                  resources.cleanupUnattached(resource, onFailure),
                spawnAgent: options.spawnAgent,
                spawnProcess: options.spawnProcess,
                registerOpenCodeStoreRelease: options.registerOpenCodeStoreRelease
              },
              {
                createElicitation: async () => ({ action: 'decline' }),
                requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
                observeSessionUpdate: vi.fn(),
                observeClaudeSdkMessage: vi.fn(),
                filesystem: { resolveSessionCwd: () => dataRoot, protectedReadRoots: () => [] },
                onBackendResolved: vi.fn(),
                onProcessSpawned: vi.fn(),
                onBackendPublished: vi.fn(),
                onProcessTreeReaped: vi.fn(),
                markProcessExitExpected: vi.fn(),
                onProcessStderr: vi.fn(),
                onProcessError: vi.fn(),
                onProcessExit: vi.fn(),
                onConnectionClosed: vi.fn(),
                reportCleanupFailure: vi.fn()
              }
            )
            receiptsAtStartup = owner.receipts({ ...key, attemptId: 'companion-attempt' }).length
            throw new Error('controlled failure after both processes start')
          },
          // Force the public Attempt recovery path to establish cleanup itself.
          shutdownForQuit: async () => {
            await candidate?.dispose()
            expect(() => acquireRuntimeDirectorySync(storeRoot)).toThrow('already using')
            initialCleanup = false
            return { reaped: false }
          }
        } as never
      })
    try {
      const frameworks = createProductionDelegatedFrameworkRuntime({
        capacity: 1,
        dataRoot,
        runtime: { settingsService: {} } as never,
        notebookRpcServer: () =>
          ({
            issueDelegatedNotebookConnection: async () => ({
              endpoint: 'http://127.0.0.1:1',
              token: 'synthetic',
              release: () => undefined,
              revoke: async () => undefined
            })
          }) as never,
        readSession: async () => delegatedSession('opencode')
      })
      const selected = await frameworks.forSession(session('opencode'), owner)
      recoverCleanup = () => selected.execution.recoverCleanup!()
      const reservation = await selected.execution.reserve(1)
      const running = selected.execution.run(
        {
          session: key,
          frameId: 'child-frame',
          attemptId: 'companion-attempt',
          runtimeSegmentId: 'runtime-1',
          executionModel: {
            frameworkId: 'opencode',
            providerId: 'provider',
            backendId: 'opencode:provider',
            modelRoute: 'opencode-openai',
            model: 'admitted-model',
            reasoningEffort: 'default'
          },
          executionBackend: admitted,
          task: 'Investigate',
          inputs: [],
          workspaceCwd: dataRoot,
          continuation: false
        },
        reservation.slotIds[0]
      )
      await expect(running.completion).rejects.toThrow(
        confirmed ? 'controlled failure after both processes start' : /cleanup/i
      )
      expect(children).toHaveLength(2)
      expect(receiptsAtStartup).toBe(2)
      expect(() => runtimeOptions!.spawnProcess!(process.execPath, [], { stdio: 'pipe' })).toThrow(
        'cleanup has started'
      )
      expect(() => runtimeOptions!.registerOpenCodeStoreRelease!(() => undefined)).toThrow(
        'cleanup has started'
      )
      if (confirmed) {
        await expect
          .poll(() =>
            children.every((child) => child.exitCode !== null || child.signalCode !== null)
          )
          .toBe(true)
        expect(owner.receipts(key)).toEqual([])
        await expect(stat(runtimeHome)).rejects.toMatchObject({ code: 'ENOENT' })
      } else {
        expect(children[0].exitCode).toBeNull()
        expect(children[0].signalCode).toBeNull()
        expect(owner.receipts(key).length).toBeGreaterThan(0)
        expect((await stat(runtimeHome)).isDirectory()).toBe(true)
        expect(() => acquireRuntimeDirectorySync(storeRoot)).toThrow('already using')
        await expect(recoverCleanup()).rejects.toThrow('Delegated resource recovery failed')
        expect(() => acquireRuntimeDirectorySync(storeRoot)).toThrow('already using')
        termination.mockRestore()
        await recoverCleanup()
        expect(owner.receipts(key)).toEqual([])
        await expect(stat(runtimeHome)).rejects.toMatchObject({ code: 'ENOENT' })
      }
      await reservation.releaseAll()
    } finally {
      removal.mockRestore()
      termination.mockRestore()
      await candidate?.dispose()
      await Promise.all(children.map((child) => terminateProcessTree(child)))
      await recoverCleanup?.().catch(() => undefined)
      await owner.recover(key, true).catch(() => undefined)
      serviceSpawn.mockRestore()
      runtime.mockRestore()
      await rm(dataRoot, { recursive: true, force: true })
    }
  }
)

it.each(['normal', 'delete failed', 'recovery pending'] as const)(
  'shares an OpenCode runtime until its leases drain (%s)',
  async (scenario) => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'delegated-opencode-shared-'))
    const failDelete = scenario !== 'normal'
    let recoveryPending = scenario === 'recovery pending'
    let runtimeCreations = 0
    const ownership = new DelegatedProcessOwnership(dataRoot)
    const recover = ownership.recover.bind(ownership)
    vi.spyOn(ownership, 'recover').mockImplementation(async (scope, stopLive) => {
      // Only a started pooled process can have an unconfirmed cleanup.
      if (
        recoveryPending &&
        runtimeCreations > 0 &&
        scope?.attemptId?.startsWith('shared-runtime-')
      )
        throw new Error('shared process recovery unconfirmed')
      return recover(scope, stopLive)
    })
    const admitted = backend('opencode')
    admitted.env = { ...admitted.env, OPENCODE_APP_API_KEY: 'synthetic-provider-key' }
    const delegateBySession = new Map<
      string,
      {
        notebook: { token: string }
        callbacks?: { onProviderPromptAccepted?(sessionId: string): void }
      }
    >()
    const deleted: string[] = []
    const firstDeletion = Promise.withResolvers<void>()
    const deleteError = new Error('provider session deletion failed')
    const secondPrompt = Promise.withResolvers<void>()
    const finishSecond = Promise.withResolvers<void>()
    const provider = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'])
    const providerExited = new Promise<void>((resolve) => provider.once('exit', () => resolve()))
    const shutdownProvider = vi.fn(async () => {
      provider.kill()
      await providerExited
      return { reaped: true }
    })
    let sessionCount = 0
    const spy = vi.spyOn(runtimeComposition, 'createAcpRuntime').mockImplementation((options) => {
      runtimeCreations += 1
      expect(options.fixedBackend?.framework.id).toBe('opencode')
      expect(options.delegateSessions).toBeDefined()
      return {
        createSession: async (
          _request: unknown,
          delegate:
            | {
                notebook: { token: string }
                callbacks?: { onProviderPromptAccepted?(sessionId: string): void }
              }
            | undefined
        ) => {
          expect(delegate).toBeDefined()
          sessionCount += 1
          const sessionId = `shared-session-${sessionCount}`
          delegateBySession.set(sessionId, delegate!)
          return { sessionId }
        },
        sendAppContinuation: async (request: { sessionId: string }) => {
          delegateBySession
            .get(request.sessionId)
            ?.callbacks?.onProviderPromptAccepted?.(request.sessionId)
          if (request.sessionId === 'shared-session-1') await secondPrompt.promise
          if (request.sessionId === 'shared-session-2') {
            secondPrompt.resolve()
            await finishSecond.promise
          }
          return { stopReason: 'end_turn' }
        },
        deleteSession: async (request: { sessionId: string }) => {
          deleted.push(request.sessionId)
          if (request.sessionId === 'shared-session-1') {
            firstDeletion.resolve()
            if (failDelete) throw deleteError
          }
          return undefined
        },
        cancelPrompt: async () => undefined,
        setPermissionProfile: async () => undefined,
        respondToPermission: async () => undefined,
        respondTaskPermission: async () => false,
        shutdownForQuit: shutdownProvider
      } as never
    })
    const tokens: string[] = []
    try {
      const frameworks = createProductionDelegatedFrameworkRuntime({
        capacity: 2,
        dataRoot,
        shareDelegateRuntimes: true,
        runtime: { settingsService: {} } as never,
        notebookRpcServer: () =>
          ({
            issueDelegatedNotebookConnection: async () => {
              const token = `attempt-token-${tokens.length + 1}`
              tokens.push(token)
              return {
                endpoint: 'http://127.0.0.1:1',
                token,
                release: () => undefined,
                revoke: async () => undefined
              }
            }
          }) as never,
        readSession: async () => delegatedSession('opencode')
      })
      const selected = await frameworks.forSession(session('opencode'), ownership)
      const reservation = await selected.execution.reserve(2)
      const attempt = async (
        attemptId: string,
        slotId: string
      ): Promise<RunningDelegateExecution> => {
        const workspace = join(dataRoot, attemptId)
        await mkdir(workspace, { recursive: true })
        return selected.execution.run(
          {
            session: { projectId: 'project-1', sessionId: 'session-opencode' },
            frameId: 'child-frame',
            attemptId,
            runtimeSegmentId: `segment-${attemptId}`,
            executionModel: {
              frameworkId: 'opencode',
              providerId: 'provider',
              backendId: 'opencode:provider',
              modelRoute: 'opencode-openai',
              model: 'admitted-model',
              reasoningEffort: 'default'
            },
            executionBackend: admitted,
            task: 'Investigate',
            inputs: [],
            workspaceCwd: workspace,
            continuation: false
          },
          slotId
        )
      }
      const first = await attempt('shared-attempt-a', reservation.slotIds[0])
      const second = await attempt('shared-attempt-b', reservation.slotIds[1])
      await firstDeletion.promise
      if (!failDelete)
        await expect(first.completion).resolves.toMatchObject({ status: 'completed' })
      expect(shutdownProvider).not.toHaveBeenCalled()
      expect(provider.exitCode).toBeNull()
      finishSecond.resolve()
      await expect(second.completion).resolves.toMatchObject({ status: 'completed' })
      const firstOutcome = await first.completion
      expect(firstOutcome.status).toBe('completed')
      if (recoveryPending) {
        expect(firstOutcome.cleanupError?.message).toContain('cleanup could not be confirmed')
        await expect(selected.execution.reserve(2)).rejects.toThrow()
        await expect(selected.execution.recoverCleanup!()).rejects.toThrow()
        recoveryPending = false
        await selected.execution.recoverCleanup!()
        await (await selected.execution.reserve(2)).releaseAll()
      } else {
        expect(firstOutcome.cleanupError).toBe(failDelete ? deleteError : undefined)
      }
      expect(runtimeCreations).toBe(1)
      expect(tokens).toHaveLength(2)
      expect(deleted.sort()).toEqual(['shared-session-1', 'shared-session-2'])
      expect(
        new Set([...delegateBySession.values()].map((value) => value.notebook.token)).size
      ).toBe(2)
      const homes = join(dataRoot, 'delegation', 'project-1', 'session-opencode', 'shared-runtimes')
      expect(await readdir(homes)).toHaveLength(failDelete ? 0 : 1)
      expect(shutdownProvider).toHaveBeenCalledTimes(failDelete ? 1 : 0)
      await frameworks.shutdown()
      expect(shutdownProvider).toHaveBeenCalledOnce()
      expect(provider.exitCode !== null || provider.signalCode !== null).toBe(true)
      expect(await readdir(homes)).toEqual([])
    } finally {
      finishSecond.resolve()
      secondPrompt.resolve()
      provider.kill()
      spy.mockRestore()
      await rm(dataRoot, { recursive: true, force: true })
    }
  }
)

it('shares one pooled OpenCode runtime for Attempts with the same Specialist Skill scope', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'delegated-opencode-pooled-specialist-'))
  const bundle = join(dataRoot, 'bundle')
  await mkdir(join(bundle, 'research'), { recursive: true })
  await writeFile(
    join(bundle, 'research', 'SKILL.md'),
    '---\nname: research\ndescription: Research experiments.\n---\nPOOLED_RESEARCH_DOCUMENT'
  )
  await writeFile(
    join(bundle, 'manifest.json'),
    JSON.stringify({
      version: 1,
      skills: [
        {
          id: 'research',
          name: 'research',
          source: 'featured',
          updatedAt: '2026-01-01T00:00:00.000Z'
        }
      ]
    })
  )
  const settings = new SettingsService({
    repository: new SettingsRepository(dataRoot),
    configRoot: dataRoot,
    skillRegistry: new SkillRegistry(bundle)
  })
  const admitted = backend('opencode')
  admitted.env = { ...admitted.env, OPENCODE_APP_API_KEY: 'synthetic-provider-key' }
  const backends: Array<{ env: Record<string, string>; sessionOptions?: Record<string, unknown> }> =
    []
  const projections: runtimeComposition.AcpRuntimeCompositionOptions['preparedSkills'][] = []
  let selectedSkills: string[] = []
  let admissionCount = 0
  let runtimeCreations = 0
  let sessionCount = 0
  const spy = vi.spyOn(runtimeComposition, 'createAcpRuntime').mockImplementation((options) => {
    runtimeCreations += 1
    const fixed = options.fixedBackend!
    projections.push(options.preparedSkills)
    backends.push({ env: fixed.env, sessionOptions: fixed.sessionOptions })
    return {
      createSession: async () => {
        sessionCount += 1
        return { sessionId: `pooled-session-${sessionCount}` }
      },
      sendAppContinuation: async (request: { sessionId: string }) => {
        options.delegateSessions
          ?.lookup(request.sessionId)
          ?.callbacks?.onProviderPromptAccepted?.(request.sessionId)
        return { stopReason: 'end_turn' }
      },
      deleteSession: async () => undefined,
      cancelPrompt: async () => undefined,
      setPermissionProfile: async () => undefined,
      respondToPermission: async () => undefined,
      respondTaskPermission: async () => false,
      shutdownForQuit: async () => ({ reaped: true })
    } as never
  })
  try {
    const frameworks = createProductionDelegatedFrameworkRuntime({
      capacity: 3,
      dataRoot,
      shareDelegateRuntimes: true,
      runtime: {
        settingsService: settings,
        specialistService: {
          resolveRunnableById: async () => ({
            id: 'specialist-1',
            revision: 1,
            enabled: true,
            capabilityMode: 'selected',
            selectedCapabilities: { skillIds: selectedSkills, connectorIds: [] },
            fullAccess: { excludedSkillIds: [], excludedConnectorIds: [] }
          })
        }
      } as never,
      notebookRpcServer: () =>
        ({
          issueDelegatedNotebookConnection: async () => {
            // Settings change after admission and before the first pooled runtime is created.
            selectedSkills = ['research']
            return {
              endpoint: 'http://127.0.0.1:1',
              token: `notebook-${Math.random()}`,
              release: () => undefined,
              revoke: async () => undefined
            }
          }
        }) as never,
      readSession: async () => delegatedSession('opencode')
    })
    const selected = await frameworks.forSession(session('opencode'))
    const reservation = await selected.execution.reserve(3)
    const attempt = async (
      attemptId: string,
      slotId: string,
      profile?: string,
      providerKey = 'synthetic-provider-key',
      parent = session('opencode'),
      execution = selected.execution
    ): Promise<RunningDelegateExecution> => {
      const workspace = join(dataRoot, attemptId)
      await mkdir(workspace, { recursive: true })
      const port = String(32000 + ++admissionCount)
      const password = `listener-${admissionCount}`
      return execution.run(
        {
          session: { projectId: parent.projectId, sessionId: parent.id },
          frameId: 'child-frame',
          attemptId,
          runtimeSegmentId: `segment-${attemptId}`,
          executionModel: {
            frameworkId: 'opencode',
            providerId: 'provider',
            backendId: 'opencode:provider',
            modelRoute: 'opencode-openai',
            model: 'admitted-model',
            reasoningEffort: 'default'
          },
          executionBackend: {
            ...admitted,
            opencodeMajorVersion: 1,
            args: ['acp', '--port', port, '--hostname', '127.0.0.1'],
            env: {
              ...admitted.env,
              OPENCODE_SERVER_PASSWORD: password,
              OPENCODE_APP_API_KEY: providerKey
            },
            opencodeUsageApi: {
              baseUrl: `http://127.0.0.1:${port}`,
              authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`
            }
          },
          task: 'Investigate',
          inputs: [],
          workspaceCwd: workspace,
          continuation: false,
          ...(profile ? { profile } : {})
        },
        slotId
      )
    }
    const beforeGrant = await attempt('pool-before-grant', reservation.slotIds[0], 'specialist-1')
    await expect(beforeGrant.completion).resolves.toMatchObject({ status: 'completed' })
    expect(JSON.parse(backends[0]!.env.OPENCODE_CONFIG_CONTENT!).permission.skill).toEqual({
      '*': 'deny'
    })
    const next = await selected.execution.reserve(1)
    const first = await attempt('pool-specialist-a', next.slotIds[0], 'specialist-1')
    const second = await attempt('pool-specialist-b', reservation.slotIds[1], 'specialist-1')
    await expect(first.completion).resolves.toMatchObject({ status: 'completed' })
    await expect(second.completion).resolves.toMatchObject({ status: 'completed' })
    expect(runtimeCreations).toBe(2)
    const content = JSON.parse(backends[1]!.env.OPENCODE_CONFIG_CONTENT!)
    const skillPermission = content.permission?.skill as Record<string, string>
    expect(skillPermission['*']).toBe('deny')
    expect(Object.values(skillPermission)).toContain('ask')
    const skillRuntime = backends[1]!.sessionOptions?.[
      OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION
    ] as { nativeAllowedNames?: string[] }
    expect(skillRuntime?.nativeAllowedNames?.length).toBe(1)
    expect(projections[0]).toMatchObject({ skillIds: [], catalog: [] })
    expect(projections[1]?.skillIds).toEqual(['research'])
    expect(projections[1]?.catalog.map(({ name }) => name)).toEqual(skillRuntime.nativeAllowedNames)
    const skillPath = projections[1]!.catalog[0]!.path
    expect(await readFile(skillPath, 'utf8')).toContain('POOLED_RESEARCH_DOCUMENT')

    admitted.sessionOptions = {
      [OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION]: {
        mainAllowedNames: ['research'],
        nativeAllowedNames: ['research']
      }
    }
    const generic = await attempt('pool-generic', reservation.slotIds[2])
    await expect(generic.completion).resolves.toMatchObject({ status: 'completed' })
    expect(runtimeCreations).toBe(3)
    const rotated = await selected.execution.reserve(1)
    const rotatedAttempt = await attempt(
      'pool-rotated-key',
      rotated.slotIds[0],
      undefined,
      'rotated-provider-key'
    )
    await expect(rotatedAttempt.completion).resolves.toMatchObject({ status: 'completed' })
    expect(runtimeCreations).toBe(4)
    expect(backends[3]!.env.OPENCODE_APP_API_KEY).toBe('rotated-provider-key')

    const credentialsUnchanged = await selected.execution.reserve(2)
    admitted.sessionOptions = {
      [OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION]: {
        nativeAllowedNames: ['research'],
        mainAllowedNames: ['research']
      }
    }
    const reordered = await attempt('pool-reordered-options', credentialsUnchanged.slotIds[0])
    await expect(reordered.completion).resolves.toMatchObject({ status: 'completed' })
    expect(runtimeCreations).toBe(4)

    admitted.sessionOptions = {
      [OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION]: {
        mainAllowedNames: ['research'],
        nativeAllowedNames: []
      }
    }
    const restricted = await attempt('pool-restricted-options', credentialsUnchanged.slotIds[1])
    await expect(restricted.completion).resolves.toMatchObject({ status: 'completed' })
    expect(runtimeCreations).toBe(5)
    expect(backends[4]!.sessionOptions).toEqual(admitted.sessionOptions)
    expect(projections[4]).toBeUndefined()
    const sibling = { ...session('opencode'), id: 'sibling' }
    const other = { ...session('opencode'), projectId: 'project-2' }
    const runFor = async (
      parent: PersistedChatSession,
      id: string,
      execution: typeof selected.execution
    ): Promise<void> => {
      const slots = await execution.reserve(1)
      const handle = await attempt(id, slots.slotIds[0], undefined, undefined, parent, execution)
      await expect(handle.completion).resolves.toMatchObject({ status: 'completed' })
    }
    const siblingExecution = (await frameworks.forSession(sibling)).execution
    const otherExecution = (await frameworks.forSession(other)).execution
    await runFor(sibling, 'sibling-before', siblingExecution)
    await runFor(other, 'other-before', otherExecution)
    await frameworks.shutdownScope({ projectId: 'project-1', sessionId: 'session-opencode' })
    await expect(stat(skillPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await runFor(sibling, 'sibling-after', siblingExecution)
    await frameworks.shutdownScope({ projectId: 'project-1' })
    expect(
      await readdir(join(dataRoot, 'delegation', 'project-1', sibling.id, 'shared-runtimes'))
    ).toEqual([])
    await runFor(other, 'other-after', otherExecution)
    expect(runtimeCreations).toBe(7)
    await frameworks.shutdown()
    await runFor(other, 'other-after-update-gate', otherExecution)
    expect(runtimeCreations).toBe(8)
    await frameworks.shutdown()
    expect(
      await readdir(
        join(dataRoot, 'delegation', 'project-1', 'session-opencode', 'shared-runtimes')
      )
    ).toEqual([])
    expect(await readFile(join(bundle, 'research', 'SKILL.md'), 'utf8')).toContain(
      'POOLED_RESEARCH_DOCUMENT'
    )
  } finally {
    spy.mockRestore()
    await rm(dataRoot, { recursive: true, force: true })
  }
})

it('shares compatible built-in Agent Attempts only inside their own delegate batch', async () => {
  const frameworkId = 'open-science-agent'
  const admitted: ResolvedAgentBackend = {
    framework: getAgentFramework(frameworkId),
    executablePath: join(tmpdir(), 'internal-agent.cjs'),
    env: {}
  }
  const dataRoot = await mkdtemp(join(tmpdir(), 'delegated-harness-batches-'))
  const finish = Promise.withResolvers<void>()
  const hosts: string[][] = []
  const spy = vi.spyOn(runtimeComposition, 'createAcpRuntime').mockImplementation(() => {
    const sessions: string[] = []
    hosts.push(sessions)
    return {
      createSession: async (_: unknown, delegate: { notebook: { token: string } }) => {
        sessions.push(delegate.notebook.token)
        return { sessionId: delegate.notebook.token }
      },
      sendAppContinuation: async () => {
        await finish.promise
        return { stopReason: 'end_turn' }
      },
      setPermissionProfile: async () => undefined,
      deleteSession: async () => undefined,
      shutdownForQuit: async () => ({ reaped: true })
    } as never
  })
  const frameworks = createProductionDelegatedFrameworkRuntime({
    capacity: 4,
    dataRoot,
    shareDelegateRuntimes: true,
    runtime: { settingsService: {} } as never,
    notebookRpcServer: () =>
      ({
        issueDelegatedNotebookConnection: async ({ attemptId }: { attemptId: string }) => ({
          endpoint: 'http://127.0.0.1:1',
          token: attemptId,
          release: () => undefined,
          revoke: async () => undefined
        })
      }) as never,
    readSession: async () => delegatedSession(frameworkId)
  })
  try {
    const { execution } = await frameworks.forSession(session(frameworkId))
    const { slotIds } = await execution.reserve(4)
    const inputs = [
      { attemptId: 'first', batch: 'a', backend: admitted },
      { attemptId: 'sibling', batch: 'a', backend: admitted },
      { attemptId: 'other-batch', batch: 'b', backend: admitted },
      {
        attemptId: 'other-config',
        batch: 'a',
        backend: { ...admitted, env: { MODEL_ROUTE: 'other' } }
      }
    ]
    const attempts = inputs.map(({ attemptId, batch, backend }, index) =>
      execution.run(
        {
          session: { projectId: 'project-1', sessionId: 'session-open-science-agent' },
          frameId: 'child-frame',
          attemptId,
          runtimeSegmentId: attemptId,
          executionModel: {
            frameworkId,
            providerId: 'provider',
            backendId: 'harness:provider',
            modelRoute: frameworkId,
            model: 'admitted-model',
            reasoningEffort: 'default'
          },
          executionBackend: backend,
          delegateBatchId: batch,
          task: 'Investigate',
          inputs: [],
          workspaceCwd: join(dataRoot, attemptId),
          continuation: false
        },
        slotIds[index]
      )
    )
    await expect.poll(() => hosts.flat().length, { timeout: 10000 }).toBe(4)
    expect(hosts.map((sessions) => sessions.sort()).sort()).toEqual([
      ['first', 'sibling'],
      ['other-batch'],
      ['other-config']
    ])
    finish.resolve()
    for (const attempt of attempts)
      await expect(attempt.completion).resolves.toMatchObject({ status: 'completed' })
    const homes = join(
      dataRoot,
      'delegation',
      'project-1',
      'session-open-science-agent',
      'shared-runtimes'
    )
    await expect.poll(() => readdir(homes)).toEqual([])
  } finally {
    finish.resolve()
    await frameworks.shutdown()
    spy.mockRestore()
    await rm(dataRoot, { recursive: true, force: true })
  }
})

it('certifies the claimed Codex backend and resolves the historical target again for a continuation', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'delegated-codex-certify-'))
  const admitted = backend('codex')
  const lease = createDelegateExecutionBackendLease(admitted)
  const resolveAdmittedSubagentBackend = vi.fn(async () => ({
    ...admitted,
    executablePath: '/replacement'
  }))
  const frameworks = createProductionDelegatedFrameworkRuntime({
    capacity: 1,
    dataRoot,
    runtime: { settingsService: { resolveAdmittedSubagentBackend } } as never,
    notebookRpcServer: vi.fn(),
    readSession: async () => delegatedSession('codex')
  })
  try {
    const selected = await frameworks.forSession(session('codex'))
    await selected.assertAvailable()
    const snapshot = {
      frameworkId: 'codex',
      providerId: 'provider',
      backendId: 'codex:provider',
      modelRoute: 'codex-responses',
      model: 'historical',
      reasoningEffort: 'default'
    } as const
    const claim = await selected.certifyBackend!({ snapshot, backendLease: lease })
    expect(resolveAdmittedSubagentBackend).not.toHaveBeenCalled()
    expect(vi.mocked(probeCodexDelegation).mock.lastCall?.[0]).toBe(claim.backend)
    await claim.release()
    vi.mocked(probeCodexDelegation).mockRejectedValueOnce(new Error('private diagnostic'))
    await expect(selected.certifyBackend!({ snapshot })).rejects.toMatchObject({
      code: 'unsupported_framework'
    })
    expect(resolveAdmittedSubagentBackend).toHaveBeenCalledWith(snapshot)
    expect(probeCodexDelegation).toHaveBeenLastCalledWith(
      expect.objectContaining({ executablePath: '/replacement' })
    )
  } finally {
    await lease.release()
    await frameworks.shutdown()
    await rm(dataRoot, { recursive: true, force: true })
  }
})

it('shares one pooled Codex runtime between Attempts with the same launch configuration', async () => {
  const ceiling = vi.fn(() => 'full' as 'ask' | 'full' | undefined)
  const dataRoot = await mkdtemp(join(tmpdir(), 'delegated-codex-shared-'))
  const admitted = backend('codex')
  const spawnSpy = vi.spyOn(codexFramework, 'spawn')
  let runtimeCreations = 0
  let sessionCount = 0
  const fixedBackends: ResolvedAgentBackend[] = []
  const deleted: string[] = []
  const spy = vi.spyOn(runtimeComposition, 'createAcpRuntime').mockImplementation((options) => {
    runtimeCreations += 1
    fixedBackends.push(options.fixedBackend!)
    expect(options.delegateSessions).toBeDefined()
    return {
      createSession: async () => {
        sessionCount += 1
        return { sessionId: `shared-codex-${sessionCount}` }
      },
      sendAppContinuation: async (request: { sessionId: string }) => {
        options.delegateSessions
          ?.lookup(request.sessionId)
          ?.callbacks?.onProviderPromptAccepted?.(request.sessionId)
        return { stopReason: 'end_turn' }
      },
      deleteSession: async (request: { sessionId: string }) => {
        deleted.push(request.sessionId)
        return undefined
      },
      cancelPrompt: async () => undefined,
      setPermissionProfile: async () => undefined,
      respondToPermission: async () => undefined,
      respondTaskPermission: async () => false,
      shutdownForQuit: async () => ({ reaped: true })
    } as never
  })
  try {
    const frameworks = createProductionDelegatedFrameworkRuntime({
      resolvePermissionProfile: ceiling,
      capacity: 2,
      dataRoot,
      shareDelegateRuntimes: true,
      runtime: { settingsService: {} } as never,
      notebookRpcServer: () =>
        ({
          issueDelegatedNotebookConnection: async () => ({
            endpoint: 'http://127.0.0.1:1',
            token: `codex-notebook-${Math.random()}`,
            release: () => undefined,
            revoke: async () => undefined
          })
        }) as never,
      readSession: async () => delegatedSession('codex')
    })
    const selected = await frameworks.forSession(session('codex'))
    const reservation = await selected.execution.reserve(2)
    const attempt = async (
      attemptId: string,
      slotId: string,
      sessionId = 'session-codex'
    ): Promise<RunningDelegateExecution> => {
      const workspace = join(dataRoot, attemptId)
      await mkdir(workspace, { recursive: true })
      return selected.execution.run(
        {
          session: { projectId: 'project-1', sessionId },
          frameId: 'child-frame',
          attemptId,
          runtimeSegmentId: `segment-${attemptId}`,
          executionModel: {
            frameworkId: 'codex',
            providerId: 'provider',
            backendId: 'codex:provider',
            modelRoute: 'codex-responses',
            model: 'admitted-model',
            reasoningEffort: 'default'
          },
          executionBackend: admitted,
          task: 'Investigate',
          inputs: [],
          workspaceCwd: workspace,
          continuation: false
        },
        slotId
      )
    }
    const foreignSlot = reservation.slotIds[0]
    const foreign = await attempt('foreign', foreignSlot, 'other-session')
    await expect(foreign.completion).rejects.toThrow('does not belong to the certified Session')
    expect(ceiling).not.toHaveBeenCalled()
    const replacement = await selected.execution.reserve(1)
    const first = await attempt('codex-shared-a', replacement.slotIds[0])
    const second = await attempt('codex-shared-b', reservation.slotIds[1])
    await expect(first.completion).resolves.toMatchObject({ status: 'completed' })
    ceiling.mockReturnValue('ask')
    expect(spy.mock.calls[0][0].permissionProfileCeiling?.()).toBe('ask')
    expect(ceiling).toHaveBeenLastCalledWith('session-codex')
    ceiling.mockReturnValue(undefined)
    expect(spy.mock.calls[0][0].permissionProfileCeiling?.()).toBe('ask')
    await expect(second.completion).resolves.toMatchObject({ status: 'completed' })
    expect(runtimeCreations).toBe(1)
    expect(fixedBackends).toHaveLength(1)
    // The Attempt never spawns its own Codex process; the pool owns the shared one.
    expect(spawnSpy).not.toHaveBeenCalled()
    // The pooled home holds the isolated Codex profile, not the Attempt home.
    const codexHomes = await readdir(
      join(dataRoot, 'delegation', 'project-1', 'session-codex', 'shared-runtimes')
    )
    expect(codexHomes).toHaveLength(1)
    const sharedCodexHome = join(
      dataRoot,
      'delegation',
      'project-1',
      'session-codex',
      'shared-runtimes',
      codexHomes[0]!
    )
    expect(await readdir(sharedCodexHome)).toContain('config.toml')
    await expect(readFile(join(sharedCodexHome, 'config.toml'), 'utf8')).resolves.toContain(
      'ephemeral'
    )
    // The Attempt home is still removed on completion; only the pooled home survives.
    await expect(
      stat(join(dataRoot, 'delegation', 'project-1', 'session-codex', 'runtime', 'codex-shared-a'))
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(deleted.sort()).toEqual(['shared-codex-1', 'shared-codex-2'])
    vi.mocked(probeCodexDelegation).mockResolvedValueOnce({
      key: 'replacement',
      assertCurrent: vi.fn()
    })
    const third = await attempt('codex-replaced', (await selected.execution.reserve(1)).slotIds[0])
    await expect(third.completion).resolves.toMatchObject({ status: 'completed' })
    expect(runtimeCreations).toBe(2)
    await frameworks.shutdown()
  } finally {
    spy.mockRestore()
    spawnSpy.mockRestore()
    await rm(dataRoot, { recursive: true, force: true })
  }
})

it('shares one pooled Pi runtime and audits the shared launch once', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'delegated-pi-shared-'))
  const sourceAgent = join(dataRoot, 'pi-source', 'agent')
  await mkdir(sourceAgent, { recursive: true })
  await writeFile(join(sourceAgent, 'models.json'), '{"models":[]}')
  const piBackend = (delegationArgs: string[]): ResolvedAgentBackend => ({
    framework: getAgentFramework('pi'),
    executablePath: '/pi-acp.js',
    env: { HOME: join(dataRoot, 'pi-source') },
    args: delegationArgs
  })
  const admitted = piBackend([
    '--agent-dir',
    sourceAgent,
    '--session-dir',
    join(dataRoot, 'pi-source', 'sessions'),
    '--no-delegation'
  ])
  let runtimeCreations = 0
  let sessionCount = 0
  const fixedBackends: ResolvedAgentBackend[] = []
  const spy = vi.spyOn(runtimeComposition, 'createAcpRuntime').mockImplementation((options) => {
    runtimeCreations += 1
    fixedBackends.push(options.fixedBackend!)
    return {
      createSession: async () => {
        sessionCount += 1
        return { sessionId: `shared-pi-${sessionCount}` }
      },
      sendAppContinuation: async (request: { sessionId: string }) => {
        options.delegateSessions
          ?.lookup(request.sessionId)
          ?.callbacks?.onProviderPromptAccepted?.(request.sessionId)
        return { stopReason: 'end_turn' }
      },
      deleteSession: async () => undefined,
      cancelPrompt: async () => undefined,
      setPermissionProfile: async () => undefined,
      respondToPermission: async () => undefined,
      respondTaskPermission: async () => false,
      shutdownForQuit: async () => ({ reaped: true })
    } as never
  })
  try {
    const frameworks = createProductionDelegatedFrameworkRuntime({
      capacity: 3,
      dataRoot,
      shareDelegateRuntimes: true,
      runtime: { settingsService: {} } as never,
      notebookRpcServer: () =>
        ({
          issueDelegatedNotebookConnection: async () => ({
            endpoint: 'http://127.0.0.1:1',
            token: `pi-notebook-${Math.random()}`,
            release: () => undefined,
            revoke: async () => undefined
          })
        }) as never,
      readSession: async () => delegatedSession('pi')
    })
    const selected = await frameworks.forSession(session('pi'))
    const reservation = await selected.execution.reserve(3)
    const attempt = async (
      executionBackend: ResolvedAgentBackend,
      attemptId: string,
      slotId: string
    ): Promise<RunningDelegateExecution> => {
      const workspace = join(dataRoot, attemptId)
      await mkdir(workspace, { recursive: true })
      return selected.execution.run(
        {
          session: { projectId: 'project-1', sessionId: 'session-pi' },
          frameId: 'child-frame',
          attemptId,
          runtimeSegmentId: `segment-${attemptId}`,
          executionModel: {
            frameworkId: 'pi',
            providerId: 'provider',
            backendId: 'pi:provider',
            modelRoute: 'pi',
            model: 'admitted-model',
            reasoningEffort: 'default'
          },
          executionBackend,
          task: 'Investigate',
          inputs: [],
          workspaceCwd: workspace,
          continuation: false
        },
        slotId
      )
    }
    const first = await attempt(admitted, 'pi-shared-a', reservation.slotIds[0])
    const second = await attempt(admitted, 'pi-shared-b', reservation.slotIds[1])
    await expect(first.completion).resolves.toMatchObject({ status: 'completed' })
    await expect(second.completion).resolves.toMatchObject({ status: 'completed' })
    expect(runtimeCreations).toBe(1)
    // The pooled home holds the isolated Pi profile, not the Attempt home.
    const piHomes = await readdir(
      join(dataRoot, 'delegation', 'project-1', 'session-pi', 'shared-runtimes')
    )
    expect(piHomes).toHaveLength(1)
    await expect(
      readFile(
        join(
          dataRoot,
          'delegation',
          'project-1',
          'session-pi',
          'shared-runtimes',
          piHomes[0]!,
          'pi',
          'agent',
          'models.json'
        ),
        'utf8'
      )
    ).resolves.toBe('{"models":[]}')
    // The shared launch is audited; an Attempt never spawns its own Pi process.
    const unsafe = piBackend([
      '--agent-dir',
      sourceAgent,
      '--session-dir',
      join(dataRoot, 'pi-source', 'sessions')
    ])
    const rejected = await attempt(unsafe, 'pi-unsafe', reservation.slotIds[2])
    await expect(rejected.completion).rejects.toThrow(/Pi native delegation is not disabled/)
  } finally {
    spy.mockRestore()
    await rm(dataRoot, { recursive: true, force: true })
  }
})

it('materializes a pooled Codex Specialist projection in the shared home', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'delegated-codex-shared-specialist-'))
  const admitted = backend('codex')
  admitted.sessionOptions = {
    [OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION]: {
      root: join(dataRoot, 'main-projection'),
      command: process.execPath,
      entryPath: '/skill-runtime.js'
    }
  }
  let runtimeCreations = 0
  let sessionCount = 0
  const fixedBackends: ResolvedAgentBackend[] = []
  const spy = vi.spyOn(runtimeComposition, 'createAcpRuntime').mockImplementation((options) => {
    runtimeCreations += 1
    fixedBackends.push(options.fixedBackend!)
    return {
      createSession: async () => {
        sessionCount += 1
        return { sessionId: `shared-codex-specialist-${sessionCount}` }
      },
      sendAppContinuation: async (request: { sessionId: string }) => {
        options.delegateSessions
          ?.lookup(request.sessionId)
          ?.callbacks?.onProviderPromptAccepted?.(request.sessionId)
        return { stopReason: 'end_turn' }
      },
      deleteSession: async () => undefined,
      cancelPrompt: async () => undefined,
      setPermissionProfile: async () => undefined,
      respondToPermission: async () => undefined,
      respondTaskPermission: async () => false,
      shutdownForQuit: async () => ({ reaped: true })
    } as never
  })
  const prepareDelegatedSkills = vi.fn(async (configRoot: string, skillIds: readonly string[]) => {
    const path = join(configRoot, 'skills', 'research')
    await mkdir(path, { recursive: true })
    await writeFile(join(path, 'SKILL.md'), 'POOLED_CODEX_SKILL')
    return {
      skillIds: [...skillIds],
      catalog: [{ name: 'research', path }],
      dispose: async () => undefined
    }
  })
  try {
    const frameworks = createProductionDelegatedFrameworkRuntime({
      capacity: 2,
      dataRoot,
      shareDelegateRuntimes: true,
      runtime: {
        settingsService: {
          prepareDelegatedSkills,
          listSpecialistSkillCatalog: async () => [
            {
              id: 'research',
              frameworkName: 'research',
              displayName: 'Research',
              source: 'featured',
              mainEnabled: true,
              available: true
            }
          ],
          provisionedConnectorSkillNames: async () => [],
          getConnectors: async () => ({ customMcpServers: [] })
        },
        specialistService: {
          resolveRunnableById: async () => ({
            id: 'specialist-1',
            revision: 1,
            enabled: true,
            capabilityMode: 'selected',
            selectedCapabilities: { skillIds: ['research'], connectorIds: [] },
            fullAccess: { excludedSkillIds: [], excludedConnectorIds: [] }
          })
        }
      } as never,
      notebookRpcServer: () =>
        ({
          issueDelegatedNotebookConnection: async () => ({
            endpoint: 'http://127.0.0.1:1',
            token: `codex-specialist-notebook-${Math.random()}`,
            release: () => undefined,
            revoke: async () => undefined
          })
        }) as never,
      readSession: async () => delegatedSession('codex')
    })
    const selected = await frameworks.forSession(session('codex'))
    const reservation = await selected.execution.reserve(2)
    const attempt = async (
      attemptId: string,
      slotId: string
    ): Promise<RunningDelegateExecution> => {
      const workspace = join(dataRoot, attemptId)
      await mkdir(workspace, { recursive: true })
      return selected.execution.run(
        {
          session: { projectId: 'project-1', sessionId: 'session-codex' },
          frameId: 'child-frame',
          attemptId,
          runtimeSegmentId: `segment-${attemptId}`,
          executionModel: {
            frameworkId: 'codex',
            providerId: 'provider',
            backendId: 'codex:provider',
            modelRoute: 'codex-responses',
            model: 'admitted-model',
            reasoningEffort: 'default'
          },
          executionBackend: admitted,
          task: 'Investigate',
          inputs: [],
          workspaceCwd: workspace,
          continuation: false,
          profile: 'specialist-1'
        },
        slotId
      )
    }
    const first = await attempt('codex-specialist-a', reservation.slotIds[0])
    const second = await attempt('codex-specialist-b', reservation.slotIds[1])
    await expect(first.completion).resolves.toMatchObject({ status: 'completed' })
    await expect(second.completion).resolves.toMatchObject({ status: 'completed' })
    expect(runtimeCreations).toBe(1)
    expect(prepareDelegatedSkills).toHaveBeenCalledOnce()
    const runtimeOptions = fixedBackends[0]!.sessionOptions?.[
      OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION
    ] as { root?: string; skillsDirectory?: string }
    expect(runtimeOptions.root).toContain('shared-runtimes')
    expect(runtimeOptions.skillsDirectory).toBe(join(runtimeOptions.root!, 'skills'))
    await expect(
      readFile(join(runtimeOptions.skillsDirectory!, 'research', 'SKILL.md'), 'utf8')
    ).resolves.toBe('POOLED_CODEX_SKILL')
  } finally {
    spy.mockRestore()
    await rm(dataRoot, { recursive: true, force: true })
  }
})

it('keeps Codex Attempts with extra Skill roots out of the shared runtime', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'delegated-codex-extra-roots-'))
  const admitted = backend('codex')
  admitted.sessionOptions = {
    ...admitted.sessionOptions,
    additionalDirectories: ['/workspace/shared-skill-root']
  }
  let runtimeCreations = 0
  const spy = vi.spyOn(runtimeComposition, 'createAcpRuntime').mockImplementation((options) => {
    runtimeCreations += 1
    expect(options.delegateSessions).toBeUndefined()
    return {
      createSession: async () => ({ sessionId: `codex-extra-${runtimeCreations}` }),
      sendAppContinuation: async (request: { sessionId: string }) => {
        options.runtimeCallbacks!.onProviderPromptAccepted?.(request.sessionId)
        return { stopReason: 'end_turn' }
      },
      deleteSession: async () => undefined,
      cancelPrompt: async () => undefined,
      setPermissionProfile: async () => undefined,
      respondToPermission: async () => undefined,
      respondTaskPermission: async () => false,
      shutdownForQuit: async () => ({ reaped: true })
    } as never
  })
  const spawnSpy = vi
    .spyOn(codexFramework, 'spawn')
    .mockImplementation(() => ({ kill: () => true }) as never)
  try {
    const frameworks = createProductionDelegatedFrameworkRuntime({
      capacity: 2,
      dataRoot,
      shareDelegateRuntimes: true,
      runtime: { settingsService: {} } as never,
      notebookRpcServer: () =>
        ({
          issueDelegatedNotebookConnection: async () => ({
            endpoint: 'http://127.0.0.1:1',
            token: `codex-extra-notebook-${Math.random()}`,
            release: () => undefined,
            revoke: async () => undefined
          })
        }) as never,
      readSession: async () => delegatedSession('codex')
    })
    const selected = await frameworks.forSession(session('codex'))
    const reservation = await selected.execution.reserve(2)
    const attempt = async (
      attemptId: string,
      slotId: string
    ): Promise<RunningDelegateExecution> => {
      const workspace = join(dataRoot, attemptId)
      await mkdir(workspace, { recursive: true })
      return selected.execution.run(
        {
          session: { projectId: 'project-1', sessionId: 'session-codex' },
          frameId: 'child-frame',
          attemptId,
          runtimeSegmentId: `segment-${attemptId}`,
          executionModel: {
            frameworkId: 'codex',
            providerId: 'provider',
            backendId: 'codex:provider',
            modelRoute: 'codex-responses',
            model: 'admitted-model',
            reasoningEffort: 'default'
          },
          executionBackend: admitted,
          task: 'Investigate',
          inputs: [],
          workspaceCwd: workspace,
          continuation: false
        },
        slotId
      )
    }
    const first = await attempt('codex-extra-a', reservation.slotIds[0])
    const second = await attempt('codex-extra-b', reservation.slotIds[1])
    await expect(first.completion).resolves.toMatchObject({ status: 'completed' })
    await expect(second.completion).resolves.toMatchObject({ status: 'completed' })
    // A process-wide Skill root registry cannot serve two Sessions safely: keep one process each.
    expect(runtimeCreations).toBe(2)
    expect(spawnSpy).toHaveBeenCalledTimes(2)
  } finally {
    spy.mockRestore()
    spawnSpy.mockRestore()
    await rm(dataRoot, { recursive: true, force: true })
  }
})

it.each(['provider', 'catalog'] as const)(
  'starts a new pooled process when the %s launch input changes',
  async (changed) => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'delegated-pooled-launch-key-'))
    const sourceAgent = join(dataRoot, 'pi-source', 'agent')
    await mkdir(sourceAgent, { recursive: true })
    await writeFile(join(sourceAgent, 'models.json'), '{"models":["a"]}')
    const piBackend = (providerUrl: string): ResolvedAgentBackend => ({
      framework: getAgentFramework('pi'),
      executablePath: '/pi-acp.js',
      env: { HOME: join(dataRoot, 'pi-source') },
      args: [
        '--agent-dir',
        sourceAgent,
        '--session-dir',
        join(dataRoot, 'pi-source', 'sessions'),
        '--no-delegation'
      ],
      providerConfiguration: {
        providerId: 'openai',
        apiType: 'openai',
        baseUrl: providerUrl,
        headers: {}
      }
    })
    let runtimeCreations = 0
    let sessionCount = 0
    const spy = vi.spyOn(runtimeComposition, 'createAcpRuntime').mockImplementation((options) => {
      runtimeCreations += 1
      return {
        createSession: async () => {
          sessionCount += 1
          return { sessionId: `pooled-key-${sessionCount}` }
        },
        sendAppContinuation: async (request: { sessionId: string }) => {
          options.delegateSessions
            ?.lookup(request.sessionId)
            ?.callbacks?.onProviderPromptAccepted?.(request.sessionId)
          return { stopReason: 'end_turn' }
        },
        deleteSession: async () => undefined,
        cancelPrompt: async () => undefined,
        setPermissionProfile: async () => undefined,
        respondToPermission: async () => undefined,
        respondTaskPermission: async () => false,
        shutdownForQuit: async () => ({ reaped: true })
      } as never
    })
    try {
      const frameworks = createProductionDelegatedFrameworkRuntime({
        capacity: 2,
        dataRoot,
        shareDelegateRuntimes: true,
        runtime: { settingsService: {} } as never,
        notebookRpcServer: () =>
          ({
            issueDelegatedNotebookConnection: async () => ({
              endpoint: 'http://127.0.0.1:1',
              token: `pooled-key-notebook-${Math.random()}`,
              release: () => undefined,
              revoke: async () => undefined
            })
          }) as never,
        readSession: async () => delegatedSession('pi')
      })
      const selected = await frameworks.forSession(session('pi'))
      const reservation = await selected.execution.reserve(2)
      const attempt = async (
        executionBackend: ResolvedAgentBackend,
        attemptId: string,
        slotId: string
      ): Promise<RunningDelegateExecution> => {
        const workspace = join(dataRoot, attemptId)
        await mkdir(workspace, { recursive: true })
        return selected.execution.run(
          {
            session: { projectId: 'project-1', sessionId: 'session-pi' },
            frameId: 'child-frame',
            attemptId,
            runtimeSegmentId: `segment-${attemptId}`,
            executionModel: {
              frameworkId: 'pi',
              providerId: 'provider',
              backendId: 'pi:provider',
              modelRoute: 'pi',
              model: 'admitted-model',
              reasoningEffort: 'default'
            },
            executionBackend,
            task: 'Investigate',
            inputs: [],
            workspaceCwd: workspace,
            continuation: false
          },
          slotId
        )
      }
      const first = await attempt(
        piBackend('http://127.0.0.1:1/v1'),
        'pooled-key-a',
        reservation.slotIds[0]
      )
      await expect(first.completion).resolves.toMatchObject({ status: 'completed' })
      if (changed === 'catalog') {
        await writeFile(join(sourceAgent, 'models.json'), '{"models":["b"]}')
      }
      const second = await attempt(
        piBackend(changed === 'provider' ? 'http://127.0.0.1:2/v1' : 'http://127.0.0.1:1/v1'),
        'pooled-key-b',
        reservation.slotIds[1]
      )
      await expect(second.completion).resolves.toMatchObject({ status: 'completed' })
      // The second Attempt must not attach to the process started with the stale launch input.
      expect(runtimeCreations).toBe(2)
      await frameworks.shutdown()
    } finally {
      spy.mockRestore()
      await rm(dataRoot, { recursive: true, force: true })
    }
  }
)

it('starts a pooled process from an empty home after an interrupted run left one behind', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'delegated-pooled-stale-home-'))
  const sourceAgent = join(dataRoot, 'pi-source', 'agent')
  await mkdir(sourceAgent, { recursive: true })
  await writeFile(join(sourceAgent, 'models.json'), '{"models":[]}')
  const admitted: ResolvedAgentBackend = {
    framework: getAgentFramework('pi'),
    executablePath: '/pi-acp.js',
    env: { HOME: join(dataRoot, 'pi-source') },
    args: [
      '--agent-dir',
      sourceAgent,
      '--session-dir',
      join(dataRoot, 'pi-source', 'sessions'),
      '--no-delegation'
    ]
  }
  let sessionCount = 0
  const spy = vi.spyOn(runtimeComposition, 'createAcpRuntime').mockImplementation((options) => {
    return {
      createSession: async () => {
        sessionCount += 1
        return { sessionId: `stale-home-${sessionCount}` }
      },
      sendAppContinuation: async (request: { sessionId: string }) => {
        options.delegateSessions
          ?.lookup(request.sessionId)
          ?.callbacks?.onProviderPromptAccepted?.(request.sessionId)
        return { stopReason: 'end_turn' }
      },
      deleteSession: async () => undefined,
      cancelPrompt: async () => undefined,
      setPermissionProfile: async () => undefined,
      respondToPermission: async () => undefined,
      respondTaskPermission: async () => false,
      shutdownForQuit: async () => ({ reaped: true })
    } as never
  })
  // Each composition stands in for one app run sharing the same data root.
  const compose = (): ReturnType<typeof createProductionDelegatedFrameworkRuntime> =>
    createProductionDelegatedFrameworkRuntime({
      capacity: 1,
      dataRoot,
      shareDelegateRuntimes: true,
      runtime: { settingsService: {} } as never,
      notebookRpcServer: () =>
        ({
          issueDelegatedNotebookConnection: async () => ({
            endpoint: 'http://127.0.0.1:1',
            token: `stale-home-notebook-${Math.random()}`,
            release: () => undefined,
            revoke: async () => undefined
          })
        }) as never,
      readSession: async () => delegatedSession('pi')
    })
  const runOnce = async (
    frameworks: ReturnType<typeof createProductionDelegatedFrameworkRuntime>,
    attemptId: string,
    ownership?: DelegatedProcessOwnership
  ): Promise<DelegateExecutionOutcome> => {
    const selected = await frameworks.forSession(session('pi'), ownership)
    const reservation = await selected.execution.reserve(1)
    const workspace = join(dataRoot, attemptId)
    await mkdir(workspace, { recursive: true })
    const running = selected.execution.run(
      {
        session: { projectId: 'project-1', sessionId: 'session-pi' },
        frameId: 'child-frame',
        attemptId,
        runtimeSegmentId: `segment-${attemptId}`,
        executionModel: {
          frameworkId: 'pi',
          providerId: 'provider',
          backendId: 'pi:provider',
          modelRoute: 'pi',
          model: 'admitted-model',
          reasoningEffort: 'default'
        },
        executionBackend: admitted,
        task: 'Investigate',
        inputs: [],
        workspaceCwd: workspace,
        continuation: false
      },
      reservation.slotIds[0]
    )
    try {
      return await running.completion
    } finally {
      await reservation.releaseAll()
    }
  }
  try {
    const sharedRoot = join(dataRoot, 'delegation', 'project-1', 'session-pi', 'shared-runtimes')
    await expect(runOnce(compose(), 'stale-home-first')).resolves.toMatchObject({
      status: 'completed'
    })
    const [home] = await readdir(sharedRoot)
    expect(home).toBeDefined()
    // The first run is abandoned without shutdown; a previous Attempt's session file remains.
    const leftover = join(sharedRoot, home!, 'pi', 'sessions', 'previous-attempt.jsonl')
    await mkdir(dirname(leftover), { recursive: true })
    await writeFile(leftover, 'previous Attempt transcript')

    // While the leftover process cannot be proven gone, its home and receipt must survive so the
    // cleanup can be retried; deleting the profile could strand a live process.
    const unconfirmed = new DelegatedProcessOwnership(dataRoot)
    const recover = unconfirmed.recover.bind(unconfirmed)
    vi.spyOn(unconfirmed, 'recover').mockImplementation(async (scope, stopLive) => {
      if (scope?.attemptId?.startsWith('shared-runtime-'))
        throw new Error('previous pooled process recovery unconfirmed')
      return recover(scope, stopLive)
    })
    await expect(runOnce(compose(), 'stale-home-blocked', unconfirmed)).rejects.toThrow(
      'previous pooled process recovery unconfirmed'
    )
    await expect(readFile(leftover, 'utf8')).resolves.toBe('previous Attempt transcript')

    const restarted = compose()
    await expect(runOnce(restarted, 'stale-home-second')).resolves.toMatchObject({
      status: 'completed'
    })
    await expect(stat(leftover)).rejects.toMatchObject({ code: 'ENOENT' })
    // The new process still received its own isolated profile.
    await expect(
      readFile(join(sharedRoot, home!, 'pi', 'agent', 'models.json'), 'utf8')
    ).resolves.toBe('{"models":[]}')
    await restarted.shutdown()
  } finally {
    spy.mockRestore()
    await rm(dataRoot, { recursive: true, force: true })
  }
})
