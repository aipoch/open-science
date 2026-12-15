import { canShareSideChat } from './opencode-runtime-pool'
import { getAgentFramework } from '../agent-framework/registry'
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as flushImmediate } from 'node:timers/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

const profileRemoval = vi.hoisted(() => ({
  failPath: '',
  path: '',
  wait: undefined as (() => Promise<void>) | undefined
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    rm: async (...args: Parameters<typeof fs.rm>): Promise<void> => {
      if (args[0] === profileRemoval.failPath) {
        throw new Error('simulated profile removal failure')
      }
      if (args[0] === profileRemoval.path) await profileRemoval.wait?.()
      return fs.rm(...args)
    }
  }
})

import type { PersistedSideChat } from '../../shared/session-persistence'
import { BackendShutdownCoordinator } from '../lifecycle-shutdown'
import {
  SIDE_CHAT_FALLBACK_HISTORY_LIMIT,
  SIDE_CHAT_INPUT_LIMIT,
  SIDE_CHAT_TRANSCRIPT_JSON_LIMIT,
  type SideChatModelSelection
} from '../../shared/side-chat'
import { createSideChatCommandOwner } from './command-owner'
import type { AcpCreateSessionResponse, AcpStateSnapshot, AcpRuntimeEvent } from '../../shared/acp'
import type { AcpRuntimeOptions } from '../acp/runtime'
import { SideChatRelayOwner } from '../acp/side-chat-relay-owner'
import type { AgentModelConfig, ResolvedAgentBackend } from '../agent-framework'
import { codeBuddyFramework } from '../agent-framework/codebuddy'
import { claudeCodeFramework } from '../agent-framework/claude-code'
import { codexFramework } from '../agent-framework/codex'
import { opencodeFramework } from '../agent-framework/opencode'
import type { ExplicitAgentBackendTarget } from '../settings/backend-resolver'
import {
  SIDE_CHAT_SYSTEM_PROMPT,
  SideChatRuntimeOwner,
  prepareSideChatBackend,
  type SideChatRuntimePort
} from './runtime-owner'

const createRelayOwner = (targetState: 'idle' | 'completed' = 'idle'): SideChatRelayOwner =>
  new SideChatRelayOwner({
    targetState: () => targetState,
    appendRelay: async () => undefined
  })

type PersistenceSave = (input: {
  projectId: string
  parentSessionId: string
  sideChat: PersistedSideChat
}) => Promise<PersistedSideChat>

type PersistenceClear = (input: {
  projectId: string
  parentSessionId: string
  sideChatId: string
}) => Promise<boolean>

const createPersistence = (): {
  save: ReturnType<typeof vi.fn<PersistenceSave>>
  clear: ReturnType<typeof vi.fn<PersistenceClear>>
} => ({
  save: vi.fn<PersistenceSave>(async (input) => input.sideChat),
  clear: vi.fn<PersistenceClear>(async () => true)
})

const deferred = <Value>(): {
  promise: Promise<Value>
  resolve: (value: Value) => void
} => {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}

let temporaryRoot: string | undefined

afterEach(async () => {
  profileRemoval.failPath = ''
  profileRemoval.wait = undefined
  profileRemoval.path = ''
  if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true })
  temporaryRoot = undefined
})

const backend = (
  framework: ResolvedAgentBackend['framework'],
  env: Record<string, string> = {}
): ResolvedAgentBackend => ({
  framework,
  providerId: 'provider-a',
  executablePath: `/managed/${framework.id}`,
  env,
  sessionModel: 'model-a',
  contextUsageModel: 'model-a'
})

const target: ExplicitAgentBackendTarget = {
  frameworkId: 'claude-code',
  providerId: 'provider-a',
  model: { kind: 'required', id: 'model-a' },
  reasoningEffort: 'medium'
}

describe('Side chat relay instructions', () => {
  it('requires a new explicit user request before every message sent to Main', () => {
    expect(SIDE_CHAT_SYSTEM_PROMPT).toContain(
      'Do not call send_message for ordinary Side chat questions, requests, follow-ups, or suggestions.'
    )
    expect(SIDE_CHAT_SYSTEM_PROMPT).toContain(
      'Call it only when the user explicitly asks in the current Side chat turn to send, relay, forward, or tell something to Main.'
    )
    expect(SIDE_CHAT_SYSTEM_PROMPT).toContain(
      'Do not call it again on a later turn unless the user explicitly asks again.'
    )
    expect(SIDE_CHAT_SYSTEM_PROMPT).toContain(
      'While Main is running, it tries to inject advisory context into that turn'
    )
    expect(SIDE_CHAT_SYSTEM_PROMPT).toContain(
      'Send only the advisory content; do not prepend a Side chat source or relay label.'
    )
  })
})

describe('Side chat OpenCode instruction isolation', () => {
  it.each([
    { operation: 'start', mainFirst: true },
    { operation: 'resume', mainFirst: true },
    { operation: 'start', mainFirst: false },
    { operation: 'resume', mainFirst: false }
  ] as const)(
    'isolates Side chat $operation with mainFirst=$mainFirst through repeated reconnects',
    async ({ operation, mainFirst }) => {
      temporaryRoot = await mkdtemp(join(tmpdir(), 'side-chat-main-instructions-'))
      const provider = {
        type: 'custom' as const,
        baseUrl: 'https://example.test/v1',
        model: 'm',
        key: 'test-key'
      }
      const materialize = async (appends: string[]): Promise<AgentModelConfig> => {
        const config = opencodeFramework.prepareModelConfig(provider, {
          storageRoot: temporaryRoot!,
          executablePath: '/managed/opencode',
          systemPromptAppends: appends
        })
        for (const file of config.configFiles ?? []) {
          await mkdir(join(file.path, '..'), { recursive: true })
          await writeFile(file.path, file.content)
        }
        return config
      }
      const mainPrompt = 'You are the Main Agent. Execute the user request.'
      let main = mainFirst ? await materialize([mainPrompt]) : undefined
      const resolvedBackends: ResolvedAgentBackend[] = []
      const resolveTarget = vi.fn(async (_target, context) => {
        const config = await materialize(context.systemPromptAppends)
        return {
          ...backend(opencodeFramework, config.env),
          persistentSystemPrompt: config.persistentSystemPrompt
        }
      })
      let runtimeOptions: AcpRuntimeOptions | undefined
      const owner = new SideChatRuntimeOwner({
        appVersion: 'test',
        configRoot: temporaryRoot,
        captureTarget: async () => ({ ...target, frameworkId: 'opencode' }),
        resolveTarget,
        relay: createRelayOwner(),
        persistence: createPersistence(),
        onEvent: vi.fn(),
        createRuntime: (options) => {
          runtimeOptions = options
          const connect = async (): Promise<AcpCreateSessionResponse> => {
            // Consume the initial backend exactly as ACP does. Later calls must re-resolve,
            // rather than accidentally testing the cached initial backend as a reconnect.
            resolvedBackends.push(
              await options.resolveBackend!({ forcedSkillIds: [], systemPromptAppends: [] })
            )
            return { sessionId: 'side-chat-test', frameworkId: 'opencode' }
          }
          return {
            createSession: connect,
            resumeSession: connect,
            sendPrompt: async () => {
              options.callbacks?.onProviderPromptAccepted?.('side-chat-test')
              return { stopReason: 'end_turn' }
            },
            shutdownForQuit: async () => ({ reaped: true }),
            deleteSession: async () => ({ sessionIds: [] })
          } as never
        }
      })
      if (operation === 'resume') {
        owner.hydrate([
          {
            projectId: 'project',
            parentSessionId: 'main',
            sideChat: {
              version: 1,
              id: 'side-chat-test',
              lifecycle: 'open',
              frameworkId: 'opencode',
              providerId: 'provider-a',
              providerSessionId: 'provider-side',
              historyPreamble: 'Main conversation snapshot.',
              entries: [],
              createdAt: 1,
              updatedAt: 1
            }
          }
        ])
        await owner.send({ sideSessionId: 'side-chat-test', text: 'Continue' })
      } else {
        await owner.start({
          sideSessionId: 'side-chat-test',
          parentSessionId: 'main',
          projectId: 'project',
          text: 'Hello'
        })
      }
      const assertMainInstructions = async (): Promise<void> => {
        const configFile = main!.configFiles!.find((file) => file.path.endsWith('opencode.json'))!
        expect(JSON.parse(configFile.content).instructions ?? []).toEqual([])
        const paths = JSON.parse(main!.env!.OPENCODE_CONFIG_CONTENT!).instructions as string[]
        expect(paths).toHaveLength(1)
        const delivered = (await Promise.all(paths.map((path) => readFile(path, 'utf8')))).join(
          '\n\n'
        )
        expect(delivered).toBe(mainPrompt)
      }
      const assertSideInstructions = async (resolved: ResolvedAgentBackend): Promise<void> => {
        const setup = resolved.framework.buildSessionSetup({
          systemPromptAppends: resolved.systemPromptAppends ?? []
        })
        expect(setup.promptPrefix).toContain('You are in a Side chat')
        expect(setup.promptPrefix).toContain('open_science_host_message_send_message')
        expect(setup.promptPrefix).not.toContain(mainPrompt)
        expect(resolved.persistentSystemPrompt).toBeUndefined()
        expect(resolved.env.XDG_CONFIG_HOME).toContain(join('side-chat-test', 'profile'))
        const diskConfig = JSON.parse(
          await readFile(join(resolved.env.XDG_CONFIG_HOME!, 'opencode/opencode.json'), 'utf8')
        )
        expect(diskConfig).toEqual(JSON.parse(resolved.env.OPENCODE_CONFIG_CONTENT!))
        expect(diskConfig).toMatchObject({
          default_agent: 'open-science-side-chat',
          permission: { '*': 'deny', open_science_host_message_send_message: 'allow' }
        })
        expect(diskConfig.instructions ?? []).toEqual([])
      }
      try {
        expect(resolveTarget).toHaveBeenCalledTimes(1)
        expect(resolvedBackends).toHaveLength(1)
        await assertSideInstructions(resolvedBackends[0])
        if (!main) main = await materialize([mainPrompt])
        await assertMainInstructions()
        for (let reconnect = 0; reconnect < 2; reconnect++) {
          // A fresh Main backend can be prepared between Side chat connections.
          main = await materialize([mainPrompt])
          const resolved = await runtimeOptions!.resolveBackend!({
            forcedSkillIds: [],
            systemPromptAppends: []
          })
          expect(resolveTarget).toHaveBeenCalledTimes(reconnect + 2)
          await assertSideInstructions(resolved)
          await assertMainInstructions()
        }
      } finally {
        await owner.shutdown()
      }
    }
  )
})

describe('Side chat restricted backend profile', () => {
  it('uses an isolated OpenCode deny-all agent with one exact host-message allow', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-opencode-'))
    const prepared = await prepareSideChatBackend(
      {
        ...backend(opencodeFramework, {
          OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'provider/model-a' })
        }),
        opencodeDesktopPlugin: 'supported'
      },
      temporaryRoot
    )

    const config = JSON.parse(
      await readFile(join(prepared.env.XDG_CONFIG_HOME!, 'opencode', 'opencode.json'), 'utf8')
    ) as Record<string, unknown>
    expect(JSON.parse(prepared.env.OPENCODE_CONFIG_CONTENT!)).toEqual(config)
    expect(config).toMatchObject({
      model: 'provider/model-a',
      default_agent: 'open-science-side-chat',
      permission: {
        '*': 'deny',
        open_science_host_message_send_message: 'allow'
      },
      agent: {
        title: { disable: true },
        'open-science-side-chat': {
          mode: 'primary',
          permission: {
            '*': 'deny',
            open_science_host_message_send_message: 'allow'
          }
        }
      }
    })
  })

  it('stores built-in Agent checkpoints beneath the Side chat profile', async () => {
    const profile = join(tmpdir(), 'side-chat-profile')
    const prepared = await prepareSideChatBackend(
      backend(getAgentFramework('open-science-agent')),
      profile
    )
    expect(prepared.args).toEqual(['--internal-agent-acp', join(profile, 'sessions')])
  })

  it('preserves the regional subscription login and disables native tools in a Side chat', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'codebuddy-side-chat-'))
    const source = join(temporaryRoot, 'account')
    await mkdir(source)
    await writeFile(join(source, 'settings.json'), '{}')
    const prepared = await prepareSideChatBackend(
      {
        ...backend(codeBuddyFramework, {
          HOME: source,
          USERPROFILE: source,
          CODEBUDDY_CONFIG_DIR: source,
          CODEBUDDY_INTERNET_ENVIRONMENT: 'external'
        }),
        modelRoute: 'codebuddy-subscription',
        args: ['--tools', 'Read,Write']
      },
      join(temporaryRoot, 'chat')
    )
    expect(prepared.env.CODEBUDDY_CONFIG_DIR).toBe(
      join(temporaryRoot, 'chat', 'codebuddy', 'external')
    )
    expect(prepared.env.HOME).toBe(source)
    expect(prepared.args).toEqual(['--tools', ''])
  })

  it('keeps Claude resumable with no built-in tool-loading surface', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-claude-'))
    const prepared = await prepareSideChatBackend(
      backend(claudeCodeFramework, { CLAUDE_CONFIG_DIR: '/profiles/shared-claude' }),
      temporaryRoot
    )

    expect(prepared.sessionOptions).toMatchObject({
      tools: [],
      skills: [],
      plugins: [],
      settings: {},
      settingSources: [],
      persistSession: true
    })
    expect(prepared.env.CLAUDE_CONFIG_DIR).toBe('/profiles/shared-claude')
    expect(prepared.systemPromptAppends?.join(' ')).toContain('Side chat')
  })

  it('persists token-authenticated Claude inside the Side chat profile', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-claude-token-'))
    const prepared = await prepareSideChatBackend(
      backend(claudeCodeFramework, {
        CLAUDE_CONFIG_DIR: '/profiles/shared-claude',
        CLAUDE_CODE_OAUTH_TOKEN: 'portable-token'
      }),
      temporaryRoot
    )

    expect(prepared.env.CLAUDE_CONFIG_DIR).toBe(join(temporaryRoot, 'claude'))
    expect(prepared.sessionOptions).toMatchObject({ persistSession: true })
  })

  it('keeps Codex provider state in the Side chat-owned home', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-codex-'))
    const prepared = await prepareSideChatBackend(backend(codexFramework), temporaryRoot)

    expect(prepared.env.CODEX_HOME).toBe(join(temporaryRoot, 'codex'))
    await expect(
      readFile(join(prepared.env.CODEX_HOME!, 'config.toml'), 'utf8')
    ).resolves.toContain('cli_auth_credentials_store = "ephemeral"')
    expect(prepared.systemPromptAppends?.join(' ')).toContain('Side chat')
  })
})

describe('SideChatRuntimeOwner lifecycle', () => {
  it.each([
    { mode: 'start', gate: 'all' },
    { mode: 'resume', gate: 'all' },
    { mode: 'start', gate: 'project' },
    { mode: 'start', gate: 'parent' }
  ] as const)(
    'retains failed $mode cleanup after user close for the $gate teardown gate',
    async ({ mode, gate }) => {
      temporaryRoot = await mkdtemp(join(tmpdir(), 'side-chat-closed-startup-'))
      const id = 'side-chat-closed-startup'
      const startup = Promise.withResolvers<AcpCreateSessionResponse>()
      const openSession = vi.fn(() => startup.promise)
      const shutdown = vi
        .fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({ reaped: true }))
        .mockResolvedValueOnce({ reaped: false })
      const owner = new SideChatRuntimeOwner({
        appVersion: 'test',
        configRoot: temporaryRoot,
        captureTarget: async () => target,
        resolveTarget: async () => backend(claudeCodeFramework),
        relay: createRelayOwner(),
        onEvent: vi.fn(),
        createRuntime: () =>
          ({
            createSession: openSession,
            resumeSession: openSession,
            shutdownForQuit: shutdown
          }) as never
      })
      if (mode === 'resume')
        owner.hydrate([
          {
            projectId: 'project',
            parentSessionId: 'main',
            sideChat: {
              version: 1,
              id,
              lifecycle: 'open',
              frameworkId: 'claude-code',
              historyPreamble: '',
              entries: [],
              createdAt: 1,
              updatedAt: 1
            }
          }
        ])
      const operation =
        mode === 'start'
          ? owner.start({
              sideSessionId: id,
              parentSessionId: 'main',
              projectId: 'project',
              text: 'Question'
            })
          : owner.send({ sideSessionId: id, text: 'Continue' })
      const failed = expect(operation).rejects.toThrow('Provider startup failed')
      await vi.waitFor(() => expect(openSession).toHaveBeenCalledOnce())
      const profile = join(temporaryRoot, 'runtime-support', 'side-chat', id)
      await writeFile(join(profile, 'sentinel'), 'owned')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        await owner.close({ sideSessionId: id })
        startup.reject(new Error('Provider startup failed'))
        await failed
        await flushImmediate()
        expect(owner.list().chats).toEqual([])
        await owner.sweepStaleProfiles()
        expect(await readFile(join(profile, 'sentinel'), 'utf8')).toBe('owned')
        if (gate === 'project') await owner.invalidateProject('project')
        else if (gate === 'parent') await owner.invalidateParents(['main'])
        else await owner.suspendAll()
        expect(shutdown).toHaveBeenCalledTimes(2)
        await expect(access(profile)).rejects.toThrow()
      } finally {
        await owner.shutdown()
        vi.useRealTimers()
      }
    }
  )

  it('starts sibling shutdown while a user-closed runtime is still being reaped', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'side-chat-close-sibling-'))
    const cleanup = deferred<void>()
    const siblingShutdown = vi.fn(async () => ({ reaped: true }))
    let runtimeNumber = 0
    const owner = new SideChatRuntimeOwner({
      appVersion: 'test',
      configRoot: temporaryRoot,
      captureTarget: async () => target,
      resolveTarget: async () => backend(claudeCodeFramework),
      relay: createRelayOwner(),
      onEvent: vi.fn(),
      createRuntime: (options) => {
        const first = ++runtimeNumber === 1
        return {
          createSession: async () => ({ sessionId: `provider-${runtimeNumber}` }),
          sendPrompt: async (request: { sessionId: string }) => {
            options.callbacks?.onProviderPromptAccepted?.(request.sessionId)
            return { stopReason: 'end_turn' }
          },
          deleteSession: async () => ({}),
          shutdownForQuit: first
            ? async () => {
                await cleanup.promise
                return { reaped: true }
              }
            : siblingShutdown
        } as never
      }
    })
    const first = await owner.start({ parentSessionId: 'main-a', projectId: 'project', text: 'A' })
    await owner.start({ parentSessionId: 'main-b', projectId: 'project', text: 'B' })
    await owner.close({ sideSessionId: first.sideSessionId })
    const shutdown = owner.shutdown()
    try {
      await flushImmediate()
      expect(siblingShutdown).toHaveBeenCalledOnce()
    } finally {
      cleanup.resolve()
      await shutdown
    }
  })

  it('acknowledges close before process cleanup and retries failures without restoring the chat', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'side-chat-background-close-'))
    const persistence = createPersistence()
    const onEvent = vi.fn()
    const paused = vi.fn()
    const cleanup = deferred<void>()
    const shutdownForQuit = vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
      reaped: true
    }))
    shutdownForQuit.mockImplementationOnce(async () => {
      await cleanup.promise
      return { reaped: false }
    })
    const owner = new SideChatRuntimeOwner({
      appVersion: 'test',
      configRoot: temporaryRoot,
      captureTarget: async () => target,
      resolveTarget: async () => backend(claudeCodeFramework),
      relay: createRelayOwner(),
      persistence,
      onEvent,
      setParentInteractionsPaused: paused,
      createRuntime: (options) =>
        ({
          createSession: async () => ({ sessionId: 'provider-background-close' }),
          sendPrompt: async (request: { sessionId: string }) => {
            options.callbacks?.onProviderPromptAccepted?.(request.sessionId)
            return { stopReason: 'end_turn' }
          },
          deleteSession: async () => ({}),
          shutdownForQuit
        }) as never
    })
    const started = await owner.start({
      parentSessionId: 'main',
      projectId: 'project',
      text: 'Question'
    })
    const profile = join(temporaryRoot, 'runtime-support', 'side-chat', started.sideSessionId)
    await writeFile(join(profile, 'sentinel'), 'owned')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const close = owner.close({ sideSessionId: started.sideSessionId })
    let acknowledged = false
    void close.then(
      () => {
        acknowledged = true
      },
      () => undefined
    )
    try {
      await flushImmediate()
      expect(acknowledged).toBe(true)
      expect(owner.list().chats).toEqual([])
      expect(owner.hasForParent('main')).toBe(false)
      expect(paused).toHaveBeenLastCalledWith('main', false)
      expect(
        onEvent.mock.calls.filter(([envelope]) => envelope.event.kind === 'closed')
      ).toHaveLength(1)
      expect(persistence.clear).not.toHaveBeenCalled()
      await owner.sweepStaleProfiles()
      expect(await readFile(join(profile, 'sentinel'), 'utf8')).toBe('owned')
      cleanup.resolve()
      await flushImmediate()
      expect(owner.list().chats).toEqual([])
      await vi.advanceTimersToNextTimerAsync()
      await vi.waitFor(() => expect(persistence.clear).toHaveBeenCalledOnce())
      await owner.shutdown()
      expect(shutdownForQuit).toHaveBeenCalledTimes(2)
      expect(
        onEvent.mock.calls.filter(([envelope]) => envelope.event.kind === 'closed')
      ).toHaveLength(1)
      await expect(access(profile)).rejects.toThrow()
    } finally {
      cleanup.resolve()
      await close.catch(() => undefined)
      await owner.shutdown().catch(() => undefined)
      vi.useRealTimers()
    }
  })

  it('rejects oversized initial prompts before creating provider state', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-input-limit-'))
    const captureTarget = vi.fn(async () => target)
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget,
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay: createRelayOwner(),
      persistence: createPersistence(),
      onEvent: vi.fn()
    })

    await expect(
      owner.start({
        parentSessionId: 'main-oversized',
        projectId: 'project-1',
        text: 'x'.repeat(SIDE_CHAT_INPUT_LIMIT + 1)
      })
    ).rejects.toThrow('must not exceed 128,000 characters')
    expect(captureTarget).not.toHaveBeenCalled()
    expect(owner.hasForParent('main-oversized')).toBe(false)
  })

  it('rejects oversized follow-ups before provider dispatch or transcript mutation', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-follow-up-limit-'))
    let runtimeOptions: AcpRuntimeOptions | undefined
    const sendPrompt = vi.fn(async (request: { sessionId: string }) => {
      runtimeOptions!.callbacks?.onProviderPromptAccepted?.(request.sessionId)
      return { stopReason: 'end_turn' as const }
    })
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => target),
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay: createRelayOwner(),
      persistence: createPersistence(),
      onEvent: vi.fn(),
      createRuntime: (options) => {
        runtimeOptions = options
        return {
          createSession: vi.fn(async () => ({
            sessionId: 'side-session-input-limit',
            frameworkId: 'claude-code' as const
          })),
          sendPrompt,
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession: vi.fn(async () => ({ sessionIds: [] })),
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit: vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
            reaped: true
          }))
        } as never
      }
    })
    const started = await owner.start({
      parentSessionId: 'main-follow-up-limit',
      projectId: 'project-1',
      text: 'Initial prompt'
    })
    const entriesBefore = owner.list().chats[0]?.entries

    await expect(
      owner.send({
        sideSessionId: started.sideSessionId,
        text: 'x'.repeat(SIDE_CHAT_INPUT_LIMIT + 1)
      })
    ).rejects.toThrow('must not exceed 128,000 characters')

    expect(sendPrompt).toHaveBeenCalledOnce()
    expect(owner.list().chats[0]?.entries).toEqual(entriesBefore)
    await owner.close({ sideSessionId: started.sideSessionId })
  })

  it('removes every leftover chat profile at startup because none can resume', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-sweep-'))
    const stale = join(temporaryRoot, 'runtime-support', 'side-chat', 'chat-leftover')
    await mkdir(stale, { recursive: true })
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(),
      resolveTarget: vi.fn(),
      relay: createRelayOwner('completed'),
      persistence: createPersistence(),
      onEvent: vi.fn()
    })

    await owner.sweepStaleProfiles()

    await expect(access(stale)).rejects.toThrow()
  })

  it('sweeps only unreferenced profiles after a complete durable catalog scan', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-safe-sweep-'))
    const root = join(temporaryRoot, 'runtime-support', 'side-chat')
    const retained = join(root, 'side-chat-retained')
    const orphan = join(root, 'side-chat-orphan')
    await Promise.all([mkdir(retained, { recursive: true }), mkdir(orphan, { recursive: true })])
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(),
      resolveTarget: vi.fn(),
      relay: createRelayOwner(),
      persistence: createPersistence(),
      onEvent: vi.fn()
    })

    await owner.sweepStaleProfiles(new Set(['side-chat-retained']), true)

    await expect(access(retained)).resolves.toBeUndefined()
    await expect(access(orphan)).rejects.toThrow()

    await mkdir(orphan, { recursive: true })
    await owner.sweepStaleProfiles(new Set(['side-chat-retained']), false)
    await expect(access(orphan)).resolves.toBeUndefined()
  })

  it.each([
    ['Claude', claudeCodeFramework, false],
    ['OpenCode', opencodeFramework, false],
    ['Codex API', codexFramework, false],
    ['Codex subscription', codexFramework, true]
  ] as const)(
    '%s admits a first turn with only host-message permissions and cleans up on close',
    async (_label, framework, subscription) => {
      temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-owner-'))
      const closeOrder: string[] = []
      const registerHostMessageSession = vi.fn()
      const unregisterHostMessageSession = vi.fn(() => {
        closeOrder.push('scope')
        return true
      })
      const resolved: ResolvedAgentBackend = {
        ...backend(framework),
        ...(subscription ? { providerId: 'builtin-codex-subscription' } : {}),
        responsesTransportLease: subscription
          ? undefined
          : {
              selectSkills: vi.fn(async () => []),
              registerReviewerSession: vi.fn(),
              unregisterReviewerSession: vi.fn(() => false),
              registerHostMessageSession,
              unregisterHostMessageSession,
              release: vi.fn(async () => undefined)
            }
      }
      const relay = createRelayOwner()
      const deliverRelay = vi.fn(async (_parentSessionId, queued) => queued)
      const setParentInteractionsPaused = vi.fn()
      let runtimeOptions: AcpRuntimeOptions | undefined
      const createSession = vi.fn(async () => ({
        sessionId: 'side-session-1',
        providerSessionId: 'provider-session-1',
        frameworkId: framework.id
      }))
      const permissionDecision = deferred<{
        requestId: string
        optionId?: string
        cancelled?: boolean
      }>()
      const respondToPermission = vi.fn(async (decision) => {
        permissionDecision.resolve(decision)
        return true
      })
      const sendPrompt = vi.fn(async (request: { sessionId: string }) => {
        runtimeOptions!.callbacks?.onProviderPromptAccepted?.(request.sessionId)
        runtimeOptions!.callbacks?.onPermissionRequest?.({
          requestId: 'host-message-permission',
          sessionId: request.sessionId,
          toolCallId: 'host-message-call',
          title: 'mcp.open-science-host-message.send_message',
          providerToolName: 'send_message',
          isMcp: true,
          mcpIdentity: 'open-science-host-message/send_message',
          options: [
            { optionId: 'allow-once', name: 'Allow', kind: 'allow_once', scope: 'once' },
            { optionId: 'decline', name: 'Decline', kind: 'reject_once' }
          ]
        })
        const decision = await permissionDecision.promise
        if (decision.optionId !== 'allow-once')
          throw new Error('Host message permission was denied.')
        await runtimeOptions!.sideChat!.sendMessage('trusted-routing-1', {
          target: 'main',
          text: 'Use a black line.'
        })
        return { stopReason: 'end_turn' as const }
      })
      const deleteSession = vi.fn(async () => ({ sessionIds: [] }))
      const shutdownForQuit = vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => {
        closeOrder.push('runtime')
        return { reaped: true }
      })
      const owner = new SideChatRuntimeOwner({
        appVersion: '0.11.0',
        configRoot: temporaryRoot,
        captureTarget: vi.fn(async () => ({
          ...target,
          frameworkId: framework.id,
          providerId: subscription ? 'builtin-codex-subscription' : 'provider-a'
        })),
        resolveTarget: vi.fn(async (_target, context) => {
          expect(context.forceCodexNativeResponsesCompatibility).toBe(!subscription)
          expect(context.includeSkillAndConnectorContext).toBe(false)
          return resolved
        }),
        relay,
        deliverRelay,
        persistence: createPersistence(),
        onEvent: vi.fn(),
        setParentInteractionsPaused,
        createRuntime: (options) => {
          runtimeOptions = options
          return {
            createSession,
            sendPrompt,
            cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
            deleteSession,
            respondToPermission,
            shutdownForQuit
          } as never
        }
      })

      const started = await owner.start({
        parentSessionId: 'main-session-1',
        projectId: 'project-1',
        text: 'What context do you have?',
        historyPreamble: 'Main snapshot.'
      })

      expect(started).toMatchObject({
        sideSessionId: expect.stringMatching(/^side-chat-/),
        frameworkId: framework.id,
        model: 'model-a'
      })
      expect(owner.hasForParent('main-session-1')).toBe(true)
      expect(setParentInteractionsPaused).toHaveBeenCalledWith('main-session-1', true)
      expect(runtimeOptions?.sessionCapabilityPolicy).toMatchObject({ role: 'side-chat' })
      expect(sendPrompt).toHaveBeenCalledWith({
        sessionId: 'side-session-1',
        text: 'What context do you have?',
        historyPreamble: 'Main snapshot.',
        resumeFallback: { historyPreamble: expect.stringContaining('Main snapshot.') }
      })
      if (subscription) expect(registerHostMessageSession).not.toHaveBeenCalled()
      else
        expect(registerHostMessageSession).toHaveBeenCalledWith(
          'provider-session-1',
          [expect.objectContaining({ name: 'send_message' })],
          { failClosedUnknownKeys: true }
        )
      runtimeOptions!.callbacks!.onPermissionRequest!({
        requestId: 'forbidden-shell',
        sessionId: 'side-session-1',
        toolCallId: 'shell-call',
        title: 'Shell',
        providerToolName: 'shell',
        options: [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once', scope: 'once' }]
      })
      expect(respondToPermission).toHaveBeenCalledWith({
        requestId: 'forbidden-shell',
        cancelled: true
      })
      expect(respondToPermission).toHaveBeenCalledWith({
        requestId: 'host-message-permission',
        optionId: 'allow-once'
      })
      expect(deliverRelay).toHaveBeenCalledWith(
        'main-session-1',
        expect.objectContaining({ status: 'queued', delivery: 'next-user-turn' })
      )
      const queuedRelay = relay.claim('main-session-1')
      expect(queuedRelay?.messages).toEqual([
        expect.objectContaining({ text: 'Use a black line.', sideSessionId: 'trusted-routing-1' })
      ])
      queuedRelay?.restore()

      await runtimeOptions?.sideChat?.sendMessage(started.sideSessionId, {
        target: 'main',
        text: 'Keep the labels.'
      })
      const reconnectedRelay = relay.claim('main-session-1')
      expect(reconnectedRelay?.messages).toEqual([
        expect.objectContaining({ text: 'Use a black line.', sideSessionId: 'trusted-routing-1' }),
        expect.objectContaining({ text: 'Keep the labels.', sideSessionId: started.sideSessionId })
      ])
      reconnectedRelay?.restore()

      await owner.closeForParent('main-session-1')
      await owner.suspendAll()

      if (subscription) expect(unregisterHostMessageSession).not.toHaveBeenCalled()
      else expect(unregisterHostMessageSession).toHaveBeenCalledWith('provider-session-1')
      expect(closeOrder).toEqual(subscription ? ['runtime'] : ['runtime', 'scope'])
      expect(deleteSession).toHaveBeenCalledWith({ sessionId: 'side-session-1' })
      expect(shutdownForQuit).toHaveBeenCalledOnce()
      expect(owner.hasForParent('main-session-1')).toBe(false)
      expect(setParentInteractionsPaused).toHaveBeenLastCalledWith('main-session-1', false)
      await expect(stat(join(temporaryRoot, 'runtime-support', 'side-chat'))).resolves.toBeDefined()
      expect(relay.claim('main-session-1')?.messages).toEqual([
        expect.objectContaining({ text: 'Use a black line.', sideSessionId: 'trusted-routing-1' }),
        expect.objectContaining({ text: 'Keep the labels.', sideSessionId: started.sideSessionId })
      ])
    }
  )

  it('coalesces streamed transcript chunks into the latest durable projection', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-coalesce-'))
    const persistence = createPersistence()
    const recordUsage = vi.fn(async () => undefined)
    let runtimeOptions: AcpRuntimeOptions | undefined
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => target),
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay: createRelayOwner(),
      persistence,
      recordUsage,
      onEvent: vi.fn(),
      createRuntime: (options) => {
        runtimeOptions = options
        return {
          createSession: vi.fn(async () => ({
            sessionId: 'provider-coalesce',
            frameworkId: 'claude-code' as const
          })),
          sendPrompt: vi.fn(async (request: { sessionId: string }) => {
            runtimeOptions!.callbacks?.onProviderPromptAccepted?.(request.sessionId)
            runtimeOptions!.callbacks?.onEvent?.({
              id: 'thought-private',
              messageId: 'assistant-coalesced:thought',
              timestamp: 0,
              sessionId: request.sessionId,
              kind: 'thought',
              role: 'assistant',
              text: 'private analysis'
            } as never)
            for (let index = 0; index < 100; index += 1) {
              runtimeOptions!.callbacks?.onEvent?.({
                id: `event-${index}`,
                messageId: 'assistant-coalesced',
                timestamp: index,
                sessionId: request.sessionId,
                kind: 'message',
                role: 'assistant',
                text: 'x'.repeat(200)
              } as never)
            }
            runtimeOptions!.callbacks?.onEvent?.({
              id: 'stop-coalesced',
              timestamp: 101,
              sessionId: request.sessionId,
              kind: 'stop',
              turnUsage: { inputTokens: 9, cacheTokens: 2, outputTokens: 3, turnCount: 1 }
            } as never)
            return { stopReason: 'end_turn' as const }
          }),
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession: vi.fn(async () => ({ sessionIds: [] })),
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit: vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
            reaped: true
          }))
        } as never
      }
    })

    const started = await owner.start({
      parentSessionId: 'main-coalesce',
      projectId: 'project-1',
      text: 'Stream'
    })
    await expect(
      runtimeOptions!.auxiliaryUsage!.projectIdForSession('provider-coalesce')
    ).resolves.toBe('project-1')
    await runtimeOptions!.auxiliaryUsage!.record({
      projectId: 'project-1',
      sessionId: 'provider-coalesce',
      eventId: 'context-compaction:side-chat',
      source: 'context-compaction',
      frameworkId: 'claude-code',
      providerId: 'provider-a',
      model: 'model-a',
      completedAtMs: 100,
      usage: { inputTokens: 7, cacheTokens: 1, outputTokens: 2, turnCount: 1 }
    })
    await vi.waitFor(() => expect(persistence.save).toHaveBeenCalledTimes(2))
    await vi.waitFor(() =>
      expect(recordUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 'project-1',
          sessionId: 'main-coalesce',
          eventId: `${started.sideSessionId}:user-1`,
          source: 'side-chat',
          frameworkId: 'claude-code',
          providerId: 'provider-a',
          model: 'model-a',
          completedAtMs: 101,
          usage: expect.objectContaining({ inputTokens: 9, outputTokens: 3 })
        })
      )
    )
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'project-1',
        sessionId: 'main-coalesce',
        eventId: 'context-compaction:side-chat',
        source: 'context-compaction',
        providerId: 'provider-a'
      })
    )
    expect(owner.list().chats[0]?.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'assistant-coalesced', text: 'x'.repeat(20_000) })
      ])
    )
    expect(JSON.stringify(owner.list().chats[0]?.entries)).not.toContain('private analysis')
    expect(persistence.save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sideChat: expect.objectContaining({
          entries: expect.arrayContaining([
            expect.objectContaining({
              id: 'assistant-coalesced',
              text: 'x'.repeat(20_000)
            })
          ])
        })
      })
    )

    const previous = persistence.save.mock.lastCall![0].sideChat.entries
    const appendReply = (id: string, text: string): void => {
      runtimeOptions!.callbacks?.onEvent?.({
        sessionId: 'provider-coalesce',
        kind: 'message',
        role: 'assistant',
        id,
        text
      } as AcpRuntimeEvent)
    }
    // Escaping takes this entry over the JSON budget even though its text is shorter.
    const oversized = '"'.repeat(SIDE_CHAT_TRANSCRIPT_JSON_LIMIT / 2)
    appendReply('oversized', oversized)
    await vi.waitFor(() => expect(persistence.save).toHaveBeenCalledTimes(3))
    expect(persistence.save.mock.lastCall![0].sideChat.entries).toEqual(previous)
    expect(owner.list().chats[0].entries.at(-1)).toMatchObject({ text: oversized })

    appendReply('later', 'Continue')
    await vi.waitFor(() => expect(persistence.save).toHaveBeenCalledTimes(4))
    expect(persistence.save.mock.lastCall![0].sideChat.entries).toEqual([
      ...previous,
      expect.objectContaining({ id: 'later', text: 'Continue' })
    ])

    await owner.close({ sideSessionId: started.sideSessionId })
  })

  it('keeps send_message-like assistant text in the transcript without relaying it', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-text-tool-call-'))
    const relay = createRelayOwner()
    let runtimeOptions: AcpRuntimeOptions | undefined
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => target),
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay,
      persistence: createPersistence(),
      onEvent: vi.fn(),
      createRuntime: (options) => {
        runtimeOptions = options
        return {
          createSession: vi.fn(async () => ({
            sessionId: 'side-session-text-tool-call',
            frameworkId: 'claude-code' as const
          })),
          sendPrompt: vi.fn(async (request: { sessionId: string }) => {
            runtimeOptions!.callbacks?.onProviderPromptAccepted?.(request.sessionId)
            runtimeOptions!.callbacks?.onEvent?.({
              id: 'assistant-text-tool-call',
              messageId: 'assistant-text-tool-call',
              timestamp: 1,
              sessionId: request.sessionId,
              kind: 'message',
              role: 'assistant',
              text: '<send_message>draw a cosine curve</send_message>'
            } as never)
            return { stopReason: 'end_turn' as const }
          }),
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession: vi.fn(async () => ({ sessionIds: [] })),
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit: vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
            reaped: true
          }))
        } as never
      }
    })

    const started = await owner.start({
      parentSessionId: 'main-text-tool-call',
      projectId: 'project-1',
      text: 'Draw a cosine curve.'
    })

    expect(owner.list().chats[0]?.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          text: '<send_message>draw a cosine curve</send_message>'
        })
      ])
    )
    expect(relay.claim('main-text-tool-call')).toBeUndefined()

    await owner.close({ sideSessionId: started.sideSessionId })
  })

  it('honors a panel close requested while the temporary runtime is starting', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-close-starting-'))
    let releaseTarget!: (value: ExplicitAgentBackendTarget) => void
    const pendingTarget = new Promise<ExplicitAgentBackendTarget>((resolve) => {
      releaseTarget = resolve
    })
    const captureTarget = vi.fn(() => pendingTarget)
    const sendPrompt = vi.fn()
    const deleteSession = vi.fn(async () => ({ sessionIds: [] }))
    const shutdownForQuit = vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
      reaped: true
    }))
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget,
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay: createRelayOwner(),
      persistence: createPersistence(),
      onEvent: vi.fn(),
      createRuntime: () =>
        ({
          createSession: vi.fn(async () => ({
            sessionId: 'side-session-starting',
            frameworkId: 'claude-code'
          })),
          sendPrompt,
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession,
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit
        }) as never
    })

    const start = owner.start({
      parentSessionId: 'main-session-starting',
      projectId: 'project-1',
      text: 'Hello'
    })
    const rejection = expect(start).rejects.toThrow('closed before startup completed')
    await vi.waitFor(() => expect(captureTarget).toHaveBeenCalledOnce())
    const close = owner.closeActiveForParent('main-session-starting')
    releaseTarget(target)

    await close
    await rejection
    expect(sendPrompt).not.toHaveBeenCalled()
    expect(deleteSession).toHaveBeenCalledWith({ sessionId: 'side-session-starting' })
    expect(shutdownForQuit).toHaveBeenCalledOnce()
  })

  it.each([false, true])(
    'drains sibling cleanup after deletion fails (separate parents: %s)',
    async (separateParents) => {
      temporaryRoot = await mkdtemp(join(tmpdir(), 'side-chat-deletion-drain-'))
      const gate = deferred<void>()
      const started = deferred<void>()
      const profileRoot = join(temporaryRoot, 'runtime-support', 'side-chat')
      profileRemoval.failPath = join(profileRoot, 'side-chat-failed')
      profileRemoval.path = join(profileRoot, 'side-chat-blocked')
      profileRemoval.wait = async () => {
        started.resolve()
        await gate.promise
      }
      await mkdir(profileRemoval.failPath, { recursive: true })
      await mkdir(profileRemoval.path, { recursive: true })
      const owner = new SideChatRuntimeOwner({
        appVersion: 'test',
        configRoot: temporaryRoot,
        captureTarget: vi.fn(),
        resolveTarget: vi.fn(),
        relay: createRelayOwner(),
        persistence: createPersistence(),
        onEvent: vi.fn()
      })
      owner.hydrate(
        ['side-chat-failed', 'side-chat-blocked'].map((id, index) => ({
          projectId: 'project',
          parentSessionId: separateParents ? `parent-${index}` : 'parent-0',
          sideChat: {
            version: 1,
            id,
            lifecycle: 'open',
            frameworkId: 'claude-code',
            historyPreamble: '',
            entries: [],
            createdAt: 1,
            updatedAt: 1
          }
        }))
      )
      let settled = false
      const cleanup = owner
        .invalidateParents(['parent-0', ...(separateParents ? ['parent-1'] : [])])
        .catch((error: unknown) => {
          settled = true
          return error
        })
      await started.promise
      try {
        await flushImmediate()
        expect(settled).toBe(false)
      } finally {
        gate.resolve()
      }
      await expect(cleanup).resolves.toEqual(new Error('simulated profile removal failure'))
      profileRemoval.failPath = ''
      await owner.shutdown()
    }
  )

  it('rejects a preflighted start after authoritative parent deletion wins the race', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-invalid-parent-'))
    const captureTarget = vi.fn(async () => target)
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget,
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay: createRelayOwner(),
      persistence: createPersistence(),
      onEvent: vi.fn()
    })

    await owner.invalidateParents(['main-session-deleted'])

    await expect(
      owner.start({
        parentSessionId: 'main-session-deleted',
        projectId: 'project-1',
        text: 'Too late'
      })
    ).rejects.toThrow('parent Session is unavailable')
    expect(captureTarget).not.toHaveBeenCalled()
  })

  it('cleans a dormant provider profile after parent deletion without rewriting deleted JSON', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-parent-deleted-'))
    const persistence = createPersistence()
    const profile = join(temporaryRoot, 'runtime-support', 'side-chat', 'side-chat-parent-deleted')
    await mkdir(profile, { recursive: true })
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(),
      resolveTarget: vi.fn(),
      relay: createRelayOwner(),
      persistence,
      onEvent: vi.fn()
    })
    owner.hydrate([
      {
        projectId: 'project-1',
        parentSessionId: 'main-parent-deleted',
        sideChat: {
          version: 1,
          id: 'side-chat-parent-deleted',
          lifecycle: 'open',
          frameworkId: 'claude-code',
          historyPreamble: '',
          entries: [],
          createdAt: 10,
          updatedAt: 20
        }
      }
    ])

    await owner.invalidateParents(['main-parent-deleted'])

    expect(persistence.clear).not.toHaveBeenCalled()
    await expect(access(profile)).rejects.toThrow()
    expect(owner.list().chats).toEqual([])
  })

  it('invalidates every Side chat in a deleted Project and rejects concurrent starts', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-project-deleted-'))
    const persistence = createPersistence()
    const captureTarget = vi.fn()
    const relay = createRelayOwner()
    const deletedProfile = join(
      temporaryRoot,
      'runtime-support',
      'side-chat',
      'side-chat-project-deleted'
    )
    await mkdir(deletedProfile, { recursive: true })
    relay.hydrate([
      {
        projectId: 'project-deleted',
        parentSessionId: 'parent-deleted',
        relays: [
          {
            sideChatId: 'side-chat-project-deleted',
            id: 'relay-deleted',
            text: 'Do not deliver after deletion.',
            createdAt: 10
          }
        ]
      },
      {
        projectId: 'project-kept',
        parentSessionId: 'parent-kept',
        relays: [
          {
            sideChatId: 'side-chat-project-kept',
            id: 'relay-kept',
            text: 'Keep this advisory.',
            createdAt: 20
          }
        ]
      }
    ])
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget,
      resolveTarget: vi.fn(),
      relay,
      persistence,
      onEvent: vi.fn()
    })
    owner.hydrate([
      {
        projectId: 'project-deleted',
        parentSessionId: 'parent-deleted',
        sideChat: {
          version: 1,
          id: 'side-chat-project-deleted',
          lifecycle: 'open',
          frameworkId: 'claude-code',
          historyPreamble: '',
          entries: [],
          createdAt: 10,
          updatedAt: 20
        }
      },
      {
        projectId: 'project-kept',
        parentSessionId: 'parent-kept',
        sideChat: {
          version: 1,
          id: 'side-chat-project-kept',
          lifecycle: 'open',
          frameworkId: 'claude-code',
          historyPreamble: '',
          entries: [],
          createdAt: 10,
          updatedAt: 20
        }
      }
    ])

    await owner.invalidateProject('project-deleted')
    await owner.invalidateParents(['parent-deleted'])
    const deletedRelayClaim = relay.claim('parent-deleted')

    expect(owner.list().chats).toEqual([
      expect.objectContaining({ parentSessionId: 'parent-kept', projectId: 'project-kept' })
    ])
    await expect(access(deletedProfile)).resolves.toBeUndefined()
    expect(deletedRelayClaim?.messages).toEqual([expect.objectContaining({ id: 'relay-deleted' })])
    expect(persistence.clear).not.toHaveBeenCalled()
    await expect(
      owner.start({
        parentSessionId: 'another-parent',
        projectId: 'project-deleted',
        text: 'Too late'
      })
    ).rejects.toThrow('parent Project is unavailable')
    expect(captureTarget).not.toHaveBeenCalled()

    owner.restoreProject('project-deleted')

    expect(owner.list().chats).toEqual([
      expect.objectContaining({ parentSessionId: 'parent-deleted', projectId: 'project-deleted' }),
      expect.objectContaining({ parentSessionId: 'parent-kept', projectId: 'project-kept' })
    ])
    captureTarget.mockRejectedValueOnce(new Error('backend unavailable'))
    await expect(
      owner.start({
        parentSessionId: 'another-parent',
        projectId: 'project-deleted',
        text: 'Available after rollback'
      })
    ).rejects.toThrow('backend unavailable')
    expect(captureTarget).toHaveBeenCalledOnce()

    await owner.invalidateProject('project-deleted')
    await owner.completeProjectDeletion('project-deleted')
    await expect(access(deletedProfile)).rejects.toThrow()
    expect(deletedRelayClaim?.commit()).toEqual([])
    deletedRelayClaim?.restore()
    expect(relay.claim('parent-deleted')).toBeUndefined()
    expect(relay.claim('parent-kept')?.messages).toEqual([
      expect.objectContaining({ id: 'relay-kept' })
    ])
    owner.restoreProject('project-deleted')
    expect(owner.list().chats).toEqual([
      expect.objectContaining({ parentSessionId: 'parent-kept', projectId: 'project-kept' })
    ])
  })

  it('retains dormant Side chats when Project profile cleanup fails', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-project-cleanup-'))
    const relay = createRelayOwner()
    relay.hydrate([
      {
        projectId: 'project-deleted',
        parentSessionId: 'parent-deleted',
        relays: [
          {
            sideChatId: 'side-chat-\u0000-invalid',
            id: 'relay-retry',
            text: 'Retain until cleanup succeeds.',
            createdAt: 10
          }
        ]
      }
    ])
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(),
      resolveTarget: vi.fn(),
      relay,
      persistence: createPersistence(),
      onEvent: vi.fn()
    })
    owner.hydrate([
      {
        projectId: 'project-deleted',
        parentSessionId: 'parent-deleted',
        sideChat: {
          version: 1,
          id: 'side-chat-\u0000-invalid',
          lifecycle: 'open',
          frameworkId: 'claude-code',
          historyPreamble: '',
          entries: [],
          createdAt: 10,
          updatedAt: 20
        }
      }
    ])
    await owner.invalidateProject('project-deleted')

    await expect(owner.completeProjectDeletion('project-deleted')).rejects.toThrow(
      'Side chat Project cleanup failed: project-deleted'
    )
    const retryRelayClaim = relay.claim('parent-deleted')
    expect(retryRelayClaim?.messages).toEqual([expect.objectContaining({ id: 'relay-retry' })])
    retryRelayClaim?.restore()

    owner.restoreProject('project-deleted')
    expect(owner.list().chats).toEqual([
      expect.objectContaining({
        parentSessionId: 'parent-deleted',
        projectId: 'project-deleted'
      })
    ])
  })

  it('publishes a terminal lifecycle event and keeps a disconnected runtime dormant', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-disconnected-'))
    let runtimeOptions: AcpRuntimeOptions | undefined
    const onEvent = vi.fn()
    const deleteSession = vi.fn(async () => ({ sessionIds: [] }))
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => target),
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay: createRelayOwner(),
      persistence: createPersistence(),
      onEvent,
      createRuntime: (options) => {
        runtimeOptions = options
        return {
          createSession: vi.fn(async () => ({
            sessionId: 'side-session-disconnected',
            frameworkId: 'claude-code'
          })),
          sendPrompt: vi.fn(async (request: { sessionId: string }) => {
            runtimeOptions!.callbacks?.onProviderPromptAccepted?.(request.sessionId)
            return { stopReason: 'end_turn' as const }
          }),
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession,
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit: vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
            reaped: true
          }))
        } as never
      }
    })

    const started = await owner.start({
      parentSessionId: 'main-session-disconnected',
      projectId: 'project-1',
      text: 'Hello'
    })
    runtimeOptions?.callbacks?.onStateChanged?.({ status: 'error' } as never)

    expect(onEvent).toHaveBeenCalledWith({
      revision: expect.any(Number),
      parentSessionId: 'main-session-disconnected',
      projectId: 'project-1',
      sideSessionId: started.sideSessionId,
      event: { kind: 'closed', reason: 'connection-error' }
    })
    await vi.waitFor(() =>
      expect(owner.list().chats).toContainEqual(
        expect.objectContaining({
          sideSessionId: started.sideSessionId,
          running: false,
          notice: 'connection-ended'
        })
      )
    )
    expect(deleteSession).not.toHaveBeenCalled()
  })

  it('hydrates a dormant Side chat without starting ACP and resumes it on the next Follow up', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-resume-'))
    const persistence = createPersistence()
    const recordUsage = vi.fn(async () => undefined)
    const resumeSession = vi.fn(async () => ({
      sessionId: 'side-chat-restored',
      providerSessionId: 'provider-restored',
      frameworkId: 'claude-code' as const,
      backendId: 'claude-code:provider-a'
    }))
    const sendPrompt = vi.fn(async (request: { sessionId: string }) => {
      runtimeOptions!.callbacks?.onProviderPromptAccepted?.(request.sessionId)
      return { stopReason: 'end_turn' as const }
    })
    const createRuntime = vi.fn((options: AcpRuntimeOptions) => {
      runtimeOptions = options
      return {
        createSession: vi.fn(),
        resumeSession,
        sendPrompt,
        cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
        deleteSession: vi.fn(async () => ({ sessionIds: [] })),
        respondToPermission: vi.fn(async () => undefined),
        shutdownForQuit: vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
          reaped: true
        }))
      } as never
    })
    let runtimeOptions: AcpRuntimeOptions | undefined
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => target),
      resolveTarget: vi.fn(async () => ({
        ...backend(claudeCodeFramework),
        backendId: 'claude-code:provider-a'
      })),
      relay: createRelayOwner(),
      persistence,
      recordUsage,
      onEvent: vi.fn(),
      createRuntime
    })
    owner.hydrate([
      {
        projectId: 'project-1',
        parentSessionId: 'main-restored',
        sideChat: {
          version: 1,
          id: 'side-chat-restored',
          lifecycle: 'open',
          frameworkId: 'claude-code',
          providerId: 'provider-a',
          backendId: 'claude-code:provider-a',
          providerSessionId: 'provider-restored',
          historyPreamble: 'Original Main snapshot.',
          entries: [
            { id: 'user-1001', kind: 'message', role: 'user', text: 'Earlier question' },
            { id: 'assistant-1', kind: 'message', role: 'assistant', text: 'Earlier answer' }
          ],
          createdAt: 10,
          updatedAt: 20
        }
      }
    ])

    expect(createRuntime).not.toHaveBeenCalled()
    expect(owner.list().chats).toEqual([
      expect.objectContaining({
        parentSessionId: 'main-restored',
        sideSessionId: 'side-chat-restored',
        running: false
      })
    ])

    await owner.send({ sideSessionId: 'side-chat-restored', text: 'Continue' })

    await expect(
      runtimeOptions!.auxiliaryUsage!.projectIdForSession('side-chat-restored')
    ).resolves.toBe('project-1')
    await runtimeOptions!.auxiliaryUsage!.record({
      projectId: 'project-1',
      sessionId: 'side-chat-restored',
      eventId: 'context-compaction:restored-side-chat',
      source: 'context-compaction',
      frameworkId: 'claude-code',
      providerId: 'provider-a',
      completedAtMs: 30,
      usage: { inputTokens: 5, cacheTokens: 0, outputTokens: 1, turnCount: 1 }
    })

    expect(resumeSession).toHaveBeenCalledWith({
      sessionId: 'side-chat-restored',
      providerSessionId: 'provider-restored',
      cwd: join(temporaryRoot, 'runtime-support', 'side-chat', 'side-chat-restored', 'cwd'),
      projectId: 'project-1',
      previousFrameworkId: 'claude-code',
      previousBackendId: 'claude-code:provider-a'
    })
    expect(sendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'side-chat-restored', text: 'Continue' })
    )
    expect(sendPrompt.mock.calls[0]?.[0]).not.toHaveProperty('historyPreamble')
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'project-1',
        sessionId: 'main-restored',
        eventId: 'context-compaction:restored-side-chat',
        source: 'context-compaction',
        providerId: 'provider-a'
      })
    )
    expect(persistence.save).toHaveBeenCalledWith(
      expect.objectContaining({
        parentSessionId: 'main-restored',
        sideChat: expect.objectContaining({
          id: 'side-chat-restored',
          entries: expect.arrayContaining([
            expect.objectContaining({ id: 'user-1002', role: 'user', text: 'Continue' })
          ])
        })
      })
    )
  })

  it('scopes every Responses bridge resolved while a dormant Side chat resumes', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-resume-bridge-'))
    const registrations = [vi.fn(), vi.fn()]
    const bridges = registrations.map((registerHostMessageSession) => ({
      selectSkills: vi.fn(async () => []),
      registerReviewerSession: vi.fn(),
      unregisterReviewerSession: vi.fn(() => false),
      registerHostMessageSession,
      unregisterHostMessageSession: vi.fn(() => true),
      release: vi.fn(async () => undefined)
    }))
    let resolution = 0
    let runtimeOptions: AcpRuntimeOptions | undefined
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => ({ ...target, frameworkId: 'codex' as const })),
      resolveTarget: vi.fn(async () => ({
        ...backend(codexFramework),
        backendId: 'codex:provider-a',
        responsesTransportLease: bridges[Math.min(resolution++, bridges.length - 1)]
      })),
      relay: createRelayOwner(),
      persistence: createPersistence(),
      onEvent: vi.fn(),
      createRuntime: (options) => {
        runtimeOptions = options
        return {
          createSession: vi.fn(),
          resumeSession: vi.fn(async () => {
            await options.resolveBackend?.({ forcedSkillIds: [], systemPromptAppends: [] })
            await options.resolveBackend?.({ forcedSkillIds: [], systemPromptAppends: [] })
            return {
              sessionId: 'side-chat-restored',
              providerSessionId: 'provider-restored',
              frameworkId: 'codex' as const,
              backendId: 'codex:provider-a'
            }
          }),
          sendPrompt: vi.fn(async (request: { sessionId: string }) => {
            runtimeOptions!.callbacks?.onProviderPromptAccepted?.(request.sessionId)
            return { stopReason: 'end_turn' as const }
          }),
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession: vi.fn(async () => ({ sessionIds: [] })),
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit: vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
            reaped: true
          }))
        } as never
      }
    })
    owner.hydrate([
      {
        projectId: 'project-1',
        parentSessionId: 'main-restored',
        sideChat: {
          version: 1,
          id: 'side-chat-restored',
          lifecycle: 'open',
          frameworkId: 'codex',
          backendId: 'codex:provider-a',
          providerSessionId: 'provider-restored',
          historyPreamble: 'Original Main snapshot.',
          entries: [],
          createdAt: 10,
          updatedAt: 20
        }
      }
    ])

    await owner.send({ sideSessionId: 'side-chat-restored', text: 'Continue' })

    for (const registerHostMessageSession of registrations) {
      expect(registerHostMessageSession).toHaveBeenCalledWith(
        'provider-restored',
        [expect.objectContaining({ name: 'send_message' })],
        { failClosedUnknownKeys: true }
      )
      expect(registerHostMessageSession).not.toHaveBeenCalledWith(
        'side-chat-restored',
        expect.any(Array),
        expect.any(Object)
      )
    }
  })

  it('rolls back an unadmitted follow-up when its durable write fails', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-save-retry-'))
    const persistence = createPersistence()
    let runtimeOptions: AcpRuntimeOptions | undefined
    const sendPrompt = vi.fn(async (request: { sessionId: string }) => {
      runtimeOptions!.callbacks?.onProviderPromptAccepted?.(request.sessionId)
      return { stopReason: 'end_turn' as const }
    })
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => target),
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay: createRelayOwner(),
      persistence,
      onEvent: vi.fn(),
      createRuntime: (options) => {
        runtimeOptions = options
        return {
          createSession: vi.fn(async () => ({
            sessionId: 'provider-save-retry',
            frameworkId: 'claude-code' as const
          })),
          sendPrompt,
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession: vi.fn(async () => ({ sessionIds: [] })),
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit: vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
            reaped: true
          }))
        } as never
      }
    })
    const started = await owner.start({
      parentSessionId: 'main-save-retry',
      projectId: 'project-1',
      text: 'Initial turn'
    })
    await vi.waitFor(() => expect(persistence.save.mock.calls.length).toBeGreaterThanOrEqual(2))
    persistence.save.mockRejectedValueOnce(new Error('Session file is busy'))

    await expect(
      owner.send({ sideSessionId: started.sideSessionId, text: 'Retry this exact turn' })
    ).rejects.toThrow('Session file is busy')
    expect(sendPrompt).toHaveBeenCalledTimes(1)
    expect(owner.list().chats).toContainEqual(
      expect.objectContaining({
        sideSessionId: started.sideSessionId,
        running: false,
        entries: [expect.objectContaining({ kind: 'message', role: 'user', text: 'Initial turn' })]
      })
    )

    await owner.send({ sideSessionId: started.sideSessionId, text: 'Retry this exact turn' })
    expect(sendPrompt).toHaveBeenCalledTimes(2)
  })

  it('restores dormant ownership when resumed identity persistence fails', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-resume-save-retry-'))
    const persistence = createPersistence()
    persistence.save.mockRejectedValueOnce(new Error('Session file is busy'))
    let runtimeNumber = 0
    const sendPrompt = vi.fn(async (request: { sessionId: string }) => {
      runtimeOptions!.callbacks?.onProviderPromptAccepted?.(request.sessionId)
      return { stopReason: 'end_turn' as const }
    })
    let runtimeOptions: AcpRuntimeOptions | undefined
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => target),
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay: createRelayOwner(),
      persistence,
      onEvent: vi.fn(),
      createRuntime: (options) => {
        runtimeOptions = options
        runtimeNumber += 1
        return {
          createSession: vi.fn(),
          resumeSession: vi.fn(async () => ({
            sessionId: `provider-resume-${runtimeNumber}`,
            providerSessionId: `provider-resume-${runtimeNumber}`,
            frameworkId: 'claude-code' as const
          })),
          sendPrompt,
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession: vi.fn(async () => ({ sessionIds: [] })),
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit: vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
            reaped: true
          }))
        } as never
      }
    })
    owner.hydrate([
      {
        projectId: 'project-1',
        parentSessionId: 'main-resume-save-retry',
        sideChat: {
          version: 1,
          id: 'side-chat-resume-save-retry',
          lifecycle: 'open',
          frameworkId: 'claude-code',
          providerSessionId: 'provider-old',
          historyPreamble: 'Main snapshot.',
          entries: [],
          createdAt: 10,
          updatedAt: 20
        }
      }
    ])

    const profile = join(
      temporaryRoot,
      'runtime-support',
      'side-chat',
      'side-chat-resume-save-retry'
    )
    await mkdir(profile, { recursive: true })
    await writeFile(join(profile, 'sentinel'), 'provider history')
    await expect(
      owner.send({ sideSessionId: 'side-chat-resume-save-retry', text: 'First attempt' })
    ).rejects.toThrow('Session file is busy')
    expect(await readFile(join(profile, 'sentinel'), 'utf8')).toBe('provider history')
    expect(sendPrompt).not.toHaveBeenCalled()
    expect(owner.list().chats).toContainEqual(
      expect.objectContaining({
        sideSessionId: 'side-chat-resume-save-retry',
        running: false,
        notice: 'connection-ended'
      })
    )

    await owner.send({ sideSessionId: 'side-chat-resume-save-retry', text: 'Second attempt' })
    expect(runtimeNumber).toBe(2)
    expect(sendPrompt).toHaveBeenCalledOnce()
  })

  it('injects bounded replay only when dormant provider resume adopts fresh context', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-replay-'))
    let runtimeOptions: AcpRuntimeOptions | undefined
    const sent: Array<Record<string, unknown>> = []
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => target),
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay: createRelayOwner(),
      persistence: createPersistence(),
      onEvent: vi.fn(),
      createRuntime: (options) => {
        runtimeOptions = options
        return {
          createSession: vi.fn(),
          resumeSession: vi.fn(async () => ({
            sessionId: 'side-chat-reset',
            providerSessionId: 'provider-new',
            frameworkId: 'claude-code' as const,
            contextReset: true
          })),
          sendPrompt: vi.fn(async (request: Record<string, unknown>) => {
            sent.push(request)
            runtimeOptions!.callbacks?.onProviderPromptAccepted?.(request.sessionId as string)
            return { stopReason: 'end_turn' as const }
          }),
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession: vi.fn(async () => ({ sessionIds: [] })),
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit: vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
            reaped: true
          }))
        } as never
      }
    })
    owner.hydrate([
      {
        projectId: 'project-1',
        parentSessionId: 'main-reset',
        sideChat: {
          version: 1,
          id: 'side-chat-reset',
          lifecycle: 'interrupted',
          frameworkId: 'claude-code',
          providerSessionId: 'provider-old',
          historyPreamble: 'Original Main snapshot.',
          entries: [
            { id: 'user-1', kind: 'message', role: 'user', text: 'Earlier question' },
            { id: 'assistant-1', kind: 'message', role: 'assistant', text: 'Earlier answer' }
          ],
          createdAt: 10,
          updatedAt: 20
        }
      }
    ])

    await owner.send({ sideSessionId: 'side-chat-reset', text: 'Continue after restart' })

    expect(sent[0]).toMatchObject({
      sessionId: 'side-chat-reset',
      text: 'Continue after restart',
      historyPreamble: expect.stringContaining('Original Main snapshot.'),
      resumeFallback: { historyPreamble: expect.stringContaining('Earlier answer') }
    })
    expect(String(sent[0].historyPreamble)).not.toContain('Continue after restart')
  })

  it('retains context-reset replay until the provider admits a follow-up', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-replay-admission-'))
    let runtimeOptions: AcpRuntimeOptions | undefined
    const sent: Array<Record<string, unknown>> = []
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => target),
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay: createRelayOwner(),
      persistence: createPersistence(),
      onEvent: vi.fn(),
      createRuntime: (options) => {
        runtimeOptions = options
        return {
          createSession: vi.fn(),
          resumeSession: vi.fn(async () => ({
            sessionId: 'side-chat-replay-admission',
            providerSessionId: 'provider-new',
            frameworkId: 'claude-code' as const,
            contextReset: true
          })),
          sendPrompt: vi.fn(async (request: Record<string, unknown>) => {
            sent.push(request)
            if (sent.length === 1) throw new Error('Provider rejected before admission')
            runtimeOptions!.callbacks?.onProviderPromptAccepted?.(request.sessionId as string)
            return { stopReason: 'end_turn' as const }
          }),
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession: vi.fn(async () => ({ sessionIds: [] })),
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit: vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
            reaped: true
          }))
        } as never
      }
    })
    owner.hydrate([
      {
        projectId: 'project-1',
        parentSessionId: 'main-replay-admission',
        sideChat: {
          version: 1,
          id: 'side-chat-replay-admission',
          lifecycle: 'interrupted',
          frameworkId: 'claude-code',
          providerSessionId: 'provider-old',
          historyPreamble: 'Original Main snapshot.',
          entries: [
            { id: 'assistant-1', kind: 'message', role: 'assistant', text: 'Earlier answer' }
          ],
          createdAt: 10,
          updatedAt: 20
        }
      }
    ])

    await expect(
      owner.send({ sideSessionId: 'side-chat-replay-admission', text: 'First attempt' })
    ).rejects.toThrow('before admission')
    await owner.send({ sideSessionId: 'side-chat-replay-admission', text: 'Retry attempt' })

    expect(sent[0]).toMatchObject({
      historyPreamble: expect.stringContaining('Earlier answer')
    })
    expect(sent[1]).toMatchObject({
      historyPreamble: expect.stringContaining('Earlier answer')
    })
    expect(String(sent[1].historyPreamble)).not.toContain('First attempt')
  })

  it('lets close win while a dormant provider Session is reconnecting', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-close-resume-'))
    const persistence = createPersistence()
    const resumed = deferred<{
      sessionId: string
      providerSessionId: string
      frameworkId: 'claude-code'
    }>()
    const resumeSession = vi.fn(() => resumed.promise)
    const sendPrompt = vi.fn()
    const deleteSession = vi.fn(async () => ({ sessionIds: [] }))
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => target),
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay: createRelayOwner(),
      persistence,
      onEvent: vi.fn(),
      createRuntime: () =>
        ({
          createSession: vi.fn(),
          resumeSession,
          sendPrompt,
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession,
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit: vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
            reaped: true
          }))
        }) as never
    })
    owner.hydrate([
      {
        projectId: 'project-1',
        parentSessionId: 'main-close-resume',
        sideChat: {
          version: 1,
          id: 'side-chat-close-resume',
          lifecycle: 'open',
          frameworkId: 'claude-code',
          providerSessionId: 'provider-old',
          historyPreamble: 'Main snapshot.',
          entries: [{ id: 'user-1', kind: 'message', role: 'user', text: 'Earlier' }],
          createdAt: 10,
          updatedAt: 20
        }
      }
    ])

    const send = owner.send({ sideSessionId: 'side-chat-close-resume', text: 'Continue' })
    await vi.waitFor(() => expect(resumeSession).toHaveBeenCalledOnce())
    const close = owner.close({ sideSessionId: 'side-chat-close-resume' })
    resumed.resolve({
      sessionId: 'provider-restored',
      providerSessionId: 'provider-restored',
      frameworkId: 'claude-code'
    })

    await expect(send).rejects.toThrow('closed while reconnecting')
    await close
    expect(sendPrompt).not.toHaveBeenCalled()
    expect(persistence.clear).toHaveBeenCalledWith({
      projectId: 'project-1',
      parentSessionId: 'main-close-resume',
      sideChatId: 'side-chat-close-resume'
    })
    expect(deleteSession).toHaveBeenCalledWith({ sessionId: 'provider-restored' })
    expect(owner.list().chats).toEqual([])
  })

  it('keeps ordinary follow-ups in place and replays after an incompatible reconnect', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-reconfigure-'))
    let selectedFramework: ResolvedAgentBackend['framework'] = claudeCodeFramework
    let runtimeOptions: AcpRuntimeOptions | undefined
    let initialBackendConsumed = false
    const captureTarget = vi.fn(async () => ({
      ...target,
      frameworkId: selectedFramework.id
    }))
    const registerHostMessageSession = vi.fn()
    const unregisterHostMessageSession = vi.fn(() => true)
    const resolveTarget = vi.fn(async (capturedTarget: ExplicitAgentBackendTarget) => {
      const resolved = backend(
        capturedTarget.frameworkId === 'opencode' ? opencodeFramework : claudeCodeFramework
      )
      return capturedTarget.frameworkId === 'opencode'
        ? {
            ...resolved,
            responsesTransportLease: {
              selectSkills: vi.fn(async () => []),
              registerReviewerSession: vi.fn(),
              unregisterReviewerSession: vi.fn(() => false),
              registerHostMessageSession,
              unregisterHostMessageSession,
              release: vi.fn(async () => undefined)
            }
          }
        : resolved
    })
    const requestProviderReconnect = vi.fn(async () => {
      await runtimeOptions?.resolveBackend?.({ forcedSkillIds: [], systemPromptAppends: [] })
    })
    const resumeSession = vi.fn(async () => ({
      sessionId:
        selectedFramework.id === 'opencode'
          ? 'side-session-reconfigured'
          : 'side-session-reconfigure',
      providerSessionId:
        selectedFramework.id === 'opencode'
          ? 'provider-session-reconfigured'
          : 'side-session-reconfigure',
      frameworkId: selectedFramework.id,
      ...(selectedFramework.id === 'opencode' ? { contextReset: true } : {})
    }))
    const sent: Array<Record<string, unknown>> = []
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget,
      resolveTarget,
      relay: createRelayOwner(),
      persistence: createPersistence(),
      onEvent: vi.fn(),
      createRuntime: (options) => {
        runtimeOptions = options
        return {
          createSession: vi.fn(async () => {
            if (!initialBackendConsumed) {
              initialBackendConsumed = true
              await options.resolveBackend?.({ forcedSkillIds: [], systemPromptAppends: [] })
            }
            return {
              sessionId: 'side-session-reconfigure',
              frameworkId: 'claude-code' as const
            }
          }),
          resumeSession,
          sendPrompt: vi.fn(async (request: Record<string, unknown>) => {
            sent.push(request)
            options.callbacks?.onProviderPromptAccepted?.(request.sessionId as string)
            if (sent.length === 1) {
              options.callbacks?.onEvent?.({
                id: 'assistant-1',
                timestamp: 1,
                sessionId: 'side-session-reconfigure',
                kind: 'message',
                role: 'assistant',
                text: 'First answer.'
              } as never)
            }
            return { stopReason: 'end_turn' as const }
          }),
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession: vi.fn(async () => ({ sessionIds: [] })),
          respondToPermission: vi.fn(async () => undefined),
          requestProviderReconnect,
          shutdownForQuit: vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
            reaped: true
          }))
        } as never
      }
    })

    const started = await owner.start({
      parentSessionId: 'main-session-reconfigure',
      projectId: 'project-1',
      text: 'First question',
      historyPreamble: 'Main snapshot.'
    })
    expect(requestProviderReconnect).not.toHaveBeenCalled()
    await Promise.resolve()
    await owner.send({ sideSessionId: started.sideSessionId, text: 'Another question' })
    expect(sent[1]).not.toHaveProperty('historyPreamble')
    expect(resumeSession).not.toHaveBeenCalled()
    await Promise.resolve()

    selectedFramework = opencodeFramework
    await owner.requestProviderReconnect()
    await owner.send({ sideSessionId: started.sideSessionId, text: 'Follow up' })

    expect(captureTarget).toHaveBeenCalledTimes(2)
    expect(resolveTarget.mock.calls[1]?.[0]).toMatchObject({ frameworkId: 'opencode' })
    expect(resumeSession).toHaveBeenLastCalledWith({
      sessionId: 'side-session-reconfigure',
      providerSessionId: 'side-session-reconfigure',
      cwd: join(temporaryRoot, 'runtime-support', 'side-chat', started.sideSessionId, 'cwd'),
      projectId: 'project-1',
      previousFrameworkId: 'claude-code'
    })
    expect(sent[2]).toMatchObject({
      sessionId: 'side-session-reconfigured',
      text: 'Follow up',
      historyPreamble: expect.stringContaining('First answer.'),
      resumeFallback: { historyPreamble: expect.stringContaining('First question') }
    })
    expect(String(sent[2]?.historyPreamble)).not.toContain('User: Follow up')
    expect(registerHostMessageSession).toHaveBeenCalledWith(
      'side-session-reconfigure',
      expect.any(Array),
      { failClosedUnknownKeys: true }
    )
    expect(registerHostMessageSession).toHaveBeenCalledWith(
      'provider-session-reconfigured',
      expect.any(Array),
      { failClosedUnknownKeys: true }
    )
    expect(registerHostMessageSession).not.toHaveBeenCalledWith(
      'side-session-reconfigured',
      expect.any(Array),
      expect.any(Object)
    )

    await owner.close({ sideSessionId: started.sideSessionId })
    await owner.suspendAll()
    expect(unregisterHostMessageSession).toHaveBeenCalledWith('side-session-reconfigure')
    expect(unregisterHostMessageSession).toHaveBeenCalledWith('provider-session-reconfigured')
  })

  it('retains context-reset replay when reconnect identity persistence fails', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-reconnect-save-retry-'))
    const persistence = createPersistence()
    let runtimeOptions: AcpRuntimeOptions | undefined
    const sent: Array<Record<string, unknown>> = []
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => target),
      resolveTarget: vi.fn(async () => ({
        ...backend(claudeCodeFramework),
        backendId: 'claude-code:provider-a'
      })),
      relay: createRelayOwner(),
      persistence,
      onEvent: vi.fn(),
      createRuntime: (options) => {
        runtimeOptions = options
        return {
          createSession: vi.fn(async () => ({
            sessionId: 'provider-before-reset',
            providerSessionId: 'provider-before-reset',
            frameworkId: 'claude-code' as const,
            backendId: 'claude-code:provider-a'
          })),
          resumeSession: vi.fn(async () => ({
            sessionId: 'provider-after-reset',
            providerSessionId: 'provider-after-reset',
            frameworkId: 'claude-code' as const,
            backendId: 'claude-code:provider-a',
            contextReset: true
          })),
          sendPrompt: vi.fn(async (request: Record<string, unknown>) => {
            sent.push(request)
            runtimeOptions!.callbacks?.onProviderPromptAccepted?.(request.sessionId as string)
            if (sent.length === 1) {
              runtimeOptions!.callbacks?.onEvent?.({
                id: 'assistant-before-reset',
                messageId: 'assistant-before-reset',
                timestamp: 1,
                sessionId: request.sessionId as string,
                kind: 'message',
                role: 'assistant',
                text: 'Initial answer.'
              } as never)
            }
            return { stopReason: 'end_turn' as const }
          }),
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession: vi.fn(async () => ({ sessionIds: [] })),
          respondToPermission: vi.fn(async () => undefined),
          requestProviderReconnect: vi.fn(async () => undefined),
          shutdownForQuit: vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
            reaped: true
          }))
        } as never
      }
    })
    const started = await owner.start({
      parentSessionId: 'main-reconnect-save-retry',
      projectId: 'project-1',
      text: 'Initial question'
    })
    await vi.waitFor(() => expect(persistence.save.mock.calls.length).toBeGreaterThanOrEqual(2))
    await owner.requestProviderReconnect()
    persistence.save.mockRejectedValueOnce(new Error('Session file is busy'))

    await expect(
      owner.send({ sideSessionId: started.sideSessionId, text: 'Failed follow-up' })
    ).rejects.toThrow('Session file is busy')
    expect(sent).toHaveLength(1)

    await owner.send({ sideSessionId: started.sideSessionId, text: 'Retry follow-up' })
    expect(sent[1]).toMatchObject({
      sessionId: 'provider-after-reset',
      text: 'Retry follow-up',
      historyPreamble: expect.stringContaining('Initial answer.')
    })
    expect(String(sent[1]?.historyPreamble)).not.toContain('Failed follow-up')
  })

  it('keeps durable state and blocks prompt admission until a handoff is released', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-shutdown-'))
    const persistence = createPersistence()
    let runtimeOptions: AcpRuntimeOptions | undefined
    let finishTurn!: () => void
    const turn = new Promise<{ stopReason: 'cancelled' }>((resolve) => {
      finishTurn = () => resolve({ stopReason: 'cancelled' })
    })
    const cancelPrompt = vi.fn(async () => {
      finishTurn()
      return { stopReason: 'cancelled' as const }
    })
    const deleteSession = vi.fn(async () => ({ sessionIds: [] }))
    const shutdownForQuit = vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
      reaped: true
    }))
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => target),
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay: createRelayOwner(),
      persistence,
      onEvent: vi.fn(),
      createRuntime: (options) => {
        runtimeOptions = options
        return {
          createSession: vi.fn(async () => ({
            sessionId: 'provider-shutdown',
            frameworkId: 'claude-code' as const
          })),
          resumeSession: vi.fn(async () => ({
            sessionId: 'provider-shutdown',
            providerSessionId: 'provider-shutdown',
            frameworkId: 'claude-code' as const
          })),
          sendPrompt: vi.fn((request: { sessionId: string }) => {
            runtimeOptions!.callbacks?.onProviderPromptAccepted?.(request.sessionId)
            return turn
          }),
          cancelPrompt,
          deleteSession,
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit
        } as never
      }
    })

    const started = await owner.start({
      parentSessionId: 'main-shutdown',
      projectId: 'project-1',
      text: 'Still running'
    })
    await owner.suspendAll({ holdAdmission: true })

    expect(cancelPrompt).toHaveBeenCalledWith({ sessionId: 'provider-shutdown' })
    expect(deleteSession).not.toHaveBeenCalled()
    expect(persistence.clear).not.toHaveBeenCalled()
    expect(shutdownForQuit).toHaveBeenCalledOnce()
    expect(persistence.save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sideChat: expect.objectContaining({
          id: started.sideSessionId,
          lifecycle: 'interrupted'
        })
      })
    )
    expect(owner.list().chats).toContainEqual(
      expect.objectContaining({
        sideSessionId: started.sideSessionId,
        running: false,
        notice: 'interrupted'
      })
    )
    await expect(
      stat(join(temporaryRoot, 'runtime-support', 'side-chat', started.sideSessionId))
    ).resolves.toBeDefined()

    await expect(
      owner.send({ sideSessionId: started.sideSessionId, text: 'Blocked during handoff' })
    ).rejects.toThrow('Side chat is shutting down.')

    owner.resumeAfterHandoff()
    await expect(
      owner.send({ sideSessionId: started.sideSessionId, text: 'Continue after handoff' })
    ).resolves.toBeUndefined()

    await owner.suspendAll()
    await expect(
      owner.send({
        sideSessionId: started.sideSessionId,
        text: 'Continue after ordinary suspension'
      })
    ).resolves.toBeUndefined()
    await owner.close({ sideSessionId: started.sideSessionId })
  })

  it('waits for an admitted prompt before completing handoff suspension', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-handoff-dispatch-'))
    const persistence = createPersistence()
    const followUpSave = deferred<void>()
    let blockedFollowUpSave = false
    persistence.save.mockImplementation(async (input) => {
      if (
        !blockedFollowUpSave &&
        input.sideChat.entries.some(
          (entry) => entry.kind === 'message' && entry.text === 'Admitted before handoff'
        )
      ) {
        blockedFollowUpSave = true
        await followUpSave.promise
      }
      return input.sideChat
    })

    let runtimeOptions: AcpRuntimeOptions | undefined
    const followUpTurn = deferred<{ stopReason: 'cancelled' }>()
    let promptCount = 0
    const sendPrompt = vi.fn((request: { sessionId: string }) => {
      promptCount += 1
      runtimeOptions!.callbacks?.onProviderPromptAccepted?.(request.sessionId)
      if (promptCount === 1) return Promise.resolve({ stopReason: 'end_turn' as const })
      return followUpTurn.promise
    })
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => target),
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay: createRelayOwner(),
      persistence,
      onEvent: vi.fn(),
      createRuntime: (options) => {
        runtimeOptions = options
        return {
          createSession: vi.fn(async () => ({
            sessionId: 'provider-handoff-dispatch',
            frameworkId: 'claude-code' as const
          })),
          sendPrompt,
          cancelPrompt: vi.fn(async () => {
            followUpTurn.resolve({ stopReason: 'cancelled' })
            return { stopReason: 'cancelled' as const }
          }),
          deleteSession: vi.fn(async () => ({ sessionIds: [] })),
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit: vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
            reaped: true
          }))
        } as never
      }
    })

    const started = await owner.start({
      parentSessionId: 'main-handoff-dispatch',
      projectId: 'project-1',
      text: 'Initial question'
    })
    await vi.waitFor(() => expect(owner.list().chats[0]?.running).toBe(false))

    const send = owner.send({
      sideSessionId: started.sideSessionId,
      text: 'Admitted before handoff'
    })
    await vi.waitFor(() => expect(blockedFollowUpSave).toBe(true))
    const suspension = owner.suspendAll({ holdAdmission: true })
    followUpSave.resolve()
    await expect(send).rejects.toThrow('Side chat is shutting down.')
    await suspension
    expect(sendPrompt).toHaveBeenCalledOnce()
    expect(persistence.save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sideChat: expect.objectContaining({
          lifecycle: 'interrupted',
          entries: expect.arrayContaining([
            expect.objectContaining({ text: 'Admitted before handoff' })
          ])
        })
      })
    )
  })

  it('waits for dormant activation and blocks prompt admission during app shutdown', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-shutdown-resume-'))
    const resumed = deferred<{
      sessionId: string
      providerSessionId: string
      frameworkId: 'claude-code'
    }>()
    const resumeSession = vi.fn(() => resumed.promise)
    const sendPrompt = vi.fn()
    const shutdownForQuit = vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
      reaped: true
    }))
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => target),
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay: createRelayOwner(),
      persistence: createPersistence(),
      onEvent: vi.fn(),
      createRuntime: () =>
        ({
          createSession: vi.fn(),
          resumeSession,
          sendPrompt,
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession: vi.fn(async () => ({ sessionIds: [] })),
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit
        }) as never
    })
    owner.hydrate([
      {
        projectId: 'project-1',
        parentSessionId: 'main-shutdown-resume',
        sideChat: {
          version: 1,
          id: 'side-chat-shutdown-resume',
          lifecycle: 'open',
          frameworkId: 'claude-code',
          providerSessionId: 'provider-old',
          historyPreamble: 'Main snapshot.',
          entries: [],
          createdAt: 10,
          updatedAt: 20
        }
      }
    ])

    const send = owner.send({ sideSessionId: 'side-chat-shutdown-resume', text: 'Continue' })
    await vi.waitFor(() => expect(resumeSession).toHaveBeenCalledOnce())
    let shutdownFinished = false
    const shutdown = owner.shutdown().then(() => {
      shutdownFinished = true
    })
    await Promise.resolve()
    expect(shutdownFinished).toBe(false)
    resumed.resolve({
      sessionId: 'provider-restored',
      providerSessionId: 'provider-restored',
      frameworkId: 'claude-code'
    })

    await expect(send).rejects.toThrow('shutting down')
    await shutdown
    expect(sendPrompt).not.toHaveBeenCalled()
    expect(shutdownForQuit).toHaveBeenCalledOnce()
  })

  it.each(['degraded', 'rejected'] as const)(
    'blocks the update gate after %s Side chat process cleanup',
    async (mode) => {
      temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-shutdown-save-fail-'))
      const persistence = createPersistence()
      let runtimeOptions: AcpRuntimeOptions | undefined
      const shutdownForQuit = vi.fn(async () => {
        if (mode === 'rejected') throw new Error('provider process remains alive')
        return { reaped: false }
      })
      const owner = new SideChatRuntimeOwner({
        appVersion: '0.11.0',
        configRoot: temporaryRoot,
        captureTarget: vi.fn(async () => target),
        resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
        relay: createRelayOwner(),
        persistence,
        onEvent: vi.fn(),
        createRuntime: (options) => {
          runtimeOptions = options
          return {
            createSession: vi.fn(async () => ({
              sessionId: 'provider-shutdown-save-fail',
              frameworkId: 'claude-code' as const
            })),
            sendPrompt: vi.fn(async (request: { sessionId: string }) => {
              runtimeOptions!.callbacks?.onProviderPromptAccepted?.(request.sessionId)
              return { stopReason: 'end_turn' as const }
            }),
            cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
            deleteSession: vi.fn(async () => ({ sessionIds: [] })),
            respondToPermission: vi.fn(async () => undefined),
            shutdownForQuit
          } as never
        }
      })
      await owner.start({
        parentSessionId: 'main-shutdown-save-fail',
        projectId: 'project-1',
        text: 'Initial turn'
      })
      await vi.waitFor(() => expect(persistence.save.mock.calls.length).toBeGreaterThanOrEqual(2))
      const clean = async (): Promise<{ reaped: boolean }> => ({ reaped: true })
      const coordinator = new BackendShutdownCoordinator({
        runtime: { shutdownForQuit: clean, shutdownForUpdateGate: clean },
        notebook: { dispose: clean, shutdownAll: clean },
        sideChat: owner
      })
      await expect(coordinator.runForUpdateGate(1000)).resolves.toEqual({
        completed: true,
        reaped: false
      })
      expect(shutdownForQuit).toHaveBeenCalledOnce()
      await expect(coordinator.runForUpdateGate(1000)).resolves.toEqual({
        completed: true,
        reaped: false
      })
      expect(shutdownForQuit).toHaveBeenCalledTimes(2)
      shutdownForQuit.mockResolvedValue({ reaped: true })
      await expect(coordinator.runForUpdateGate(1000)).resolves.toEqual({
        completed: true,
        reaped: true
      })
      expect(shutdownForQuit).toHaveBeenCalledTimes(3)
    }
  )

  it.each([
    { mode: 'degraded', retry: 'background' },
    { mode: 'rejected', retry: 'background' },
    { mode: 'degraded', retry: 'shutdown' },
    { mode: 'rejected', retry: 'shutdown' }
  ] as const)(
    'retains durable state and physical ownership after $mode direct close for $retry retry',
    async ({ mode, retry }) => {
      temporaryRoot = await mkdtemp(join(tmpdir(), 'side-chat-direct-close-retry-'))
      const persistence = createPersistence()
      const onEvent = vi.fn()
      const state: AcpStateSnapshot = {
        status: 'closed',
        cwd: temporaryRoot,
        sessionIds: [],
        pendingPermissions: [],
        permissionProfiles: {},
        permissionGrants: {},
        contextUsageBySession: {},
        promptInFlight: false,
        promptInFlightSessionIds: [],
        events: []
      }
      const shutdownForQuit = vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
        reaped: true
      }))
      if (mode === 'rejected')
        shutdownForQuit.mockRejectedValueOnce(new Error('provider process remains alive'))
      else shutdownForQuit.mockResolvedValueOnce({ reaped: false })
      const owner = new SideChatRuntimeOwner({
        appVersion: 'test',
        configRoot: temporaryRoot,
        captureTarget: async () => target,
        resolveTarget: async () => backend(claudeCodeFramework),
        relay: createRelayOwner(),
        persistence,
        onEvent,
        createRuntime: (options) =>
          ({
            createSession: async () => ({
              sessionId: 'provider-close-retry',
              frameworkId: 'claude-code'
            }),
            resumeSession: async () => ({
              sessionId: 'provider-close-retry',
              frameworkId: 'claude-code'
            }),
            sendPrompt: async (request) => {
              options.callbacks?.onProviderPromptAccepted?.(request.sessionId)
              return { stopReason: 'end_turn' }
            },
            cancelPrompt: async () => state,
            deleteSession: async () => state,
            respondToPermission: async () => state,
            requestProviderReconnect: async () => undefined,
            shutdownForQuit
          }) satisfies SideChatRuntimePort
      })
      const started = await owner.start({
        parentSessionId: 'main-close-retry',
        projectId: 'project',
        text: 'Initial turn'
      })
      const profile = join(temporaryRoot, 'runtime-support', 'side-chat', started.sideSessionId)
      await writeFile(join(profile, 'sentinel'), 'owned')
      const close = (): Promise<void> => owner.close({ sideSessionId: started.sideSessionId })

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        await expect(close()).resolves.toBeUndefined()
        await flushImmediate()
        expect(owner.list().chats).toEqual([])
        expect(persistence.clear).not.toHaveBeenCalled()
        expect(await readFile(join(profile, 'sentinel'), 'utf8')).toBe('owned')
        expect(onEvent.mock.calls.some(([event]) => event.event.kind === 'closed')).toBe(true)
        await expect(
          owner.send({ sideSessionId: started.sideSessionId, text: 'Too early' })
        ).rejects.toThrow('not active')
        await owner.sweepStaleProfiles()
        expect(await readFile(join(profile, 'sentinel'), 'utf8')).toBe('owned')
        if (retry === 'background') {
          await vi.advanceTimersToNextTimerAsync()
          await vi.waitFor(() => expect(persistence.clear).toHaveBeenCalledOnce())
        }
        await owner.shutdown()
        expect(shutdownForQuit).toHaveBeenCalledTimes(2)
        expect(persistence.clear).toHaveBeenCalledOnce()
        await expect(access(profile)).rejects.toThrow()
        expect(owner.hasForParent('main-close-retry')).toBe(false)
      } finally {
        await owner.shutdown().catch(() => undefined)
        vi.useRealTimers()
      }
    }
  )

  it.each(['session', 'parent'] as const)(
    'retries a failed Side chat suspension through the %s close entry',
    async (entry) => {
      temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-shutdown-save-fail-'))
      const persistence = createPersistence()
      let runtimeOptions: AcpRuntimeOptions | undefined
      const shutdownForQuit = vi.fn(async () => {
        return { reaped: false }
      })
      const owner = new SideChatRuntimeOwner({
        appVersion: '0.11.0',
        configRoot: temporaryRoot,
        captureTarget: vi.fn(async () => target),
        resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
        relay: createRelayOwner(),
        persistence,
        onEvent: vi.fn(),
        createRuntime: (options) => {
          runtimeOptions = options
          return {
            createSession: vi.fn(async () => ({
              sessionId: 'provider-shutdown-save-fail',
              frameworkId: 'claude-code' as const
            })),
            sendPrompt: vi.fn(async (request: { sessionId: string }) => {
              runtimeOptions!.callbacks?.onProviderPromptAccepted?.(request.sessionId)
              return { stopReason: 'end_turn' as const }
            }),
            cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
            deleteSession: vi.fn(async () => ({ sessionIds: [] })),
            respondToPermission: vi.fn(async () => undefined),
            shutdownForQuit
          } as never
        }
      })
      const started = await owner.start({
        parentSessionId: 'main-shutdown-save-fail',
        projectId: 'project-1',
        text: 'Initial turn'
      })
      await vi.waitFor(() => expect(persistence.save.mock.calls.length).toBeGreaterThanOrEqual(2))
      await expect(owner.suspendAll()).rejects.toThrow()
      const close = (): Promise<void> =>
        entry === 'session'
          ? owner.close({ sideSessionId: started.sideSessionId })
          : owner.closeForParent('main-shutdown-save-fail')
      await expect(close()).resolves.toBeUndefined()
      await flushImmediate()
      expect(owner.list().chats).toEqual([])
      expect(shutdownForQuit).toHaveBeenCalledTimes(2)
      expect(persistence.clear).not.toHaveBeenCalled()
      shutdownForQuit.mockResolvedValue({ reaped: true })
      await expect(owner.suspendAll()).resolves.toBeUndefined()
      expect(shutdownForQuit.mock.calls.length).toBeGreaterThanOrEqual(3)
      expect(persistence.clear).toHaveBeenCalledOnce()
      expect(owner.hasForParent('main-shutdown-save-fail')).toBe(false)
    }
  )

  it('reports a final durable write failure while still shutting down the provider', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-shutdown-save-fail-'))
    const persistence = createPersistence()
    let runtimeOptions: AcpRuntimeOptions | undefined
    const shutdownForQuit = vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
      reaped: true
    }))
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => target),
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay: createRelayOwner(),
      persistence,
      onEvent: vi.fn(),
      createRuntime: (options) => {
        runtimeOptions = options
        return {
          createSession: vi.fn(async () => ({
            sessionId: 'provider-shutdown-save-fail',
            frameworkId: 'claude-code' as const
          })),
          sendPrompt: vi.fn(async (request: { sessionId: string }) => {
            runtimeOptions!.callbacks?.onProviderPromptAccepted?.(request.sessionId)
            return { stopReason: 'end_turn' as const }
          }),
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession: vi.fn(async () => ({ sessionIds: [] })),
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit
        } as never
      }
    })
    const started = await owner.start({
      parentSessionId: 'main-shutdown-save-fail',
      projectId: 'project-1',
      text: 'Initial turn'
    })
    await vi.waitFor(() => expect(persistence.save.mock.calls.length).toBeGreaterThanOrEqual(2))
    persistence.save.mockRejectedValueOnce(new Error('Session file is busy'))

    await expect(owner.shutdown()).rejects.toThrow(
      'Side chat shutdown did not finish cleaning up every runtime.'
    )
    expect(shutdownForQuit).toHaveBeenCalledOnce()
    expect(owner.list().chats).toContainEqual(
      expect.objectContaining({
        sideSessionId: started.sideSessionId,
        running: false,
        notice: 'connection-ended'
      })
    )
  })

  it('drains a failed in-flight close before Project invalidation and keeps it retryable', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-close-retry-'))
    const persistence = createPersistence()
    const clearStarted = deferred<void>()
    const failClear = deferred<void>()
    persistence.clear.mockImplementationOnce(async () => {
      clearStarted.resolve()
      await failClear.promise
      throw new Error('Session file is busy')
    })
    const deleteSession = vi.fn(async () => ({ sessionIds: [] }))
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => target),
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay: createRelayOwner(),
      persistence,
      onEvent: vi.fn(),
      createRuntime: (options) =>
        ({
          createSession: vi.fn(async () => ({
            sessionId: 'provider-close-retry',
            frameworkId: 'claude-code' as const
          })),
          sendPrompt: vi.fn(async (request: { sessionId: string }) => {
            options.callbacks?.onProviderPromptAccepted?.(request.sessionId)
            return { stopReason: 'end_turn' as const }
          }),
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession,
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit: vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
            reaped: true
          }))
        }) as never
    })
    const started = await owner.start({
      parentSessionId: 'main-close-retry',
      projectId: 'project-1',
      text: 'Hello'
    })

    await expect(owner.close({ sideSessionId: started.sideSessionId })).resolves.toBeUndefined()
    await clearStarted.promise
    const invalidationFailure = expect(owner.invalidateProject('project-1')).rejects.toThrow(
      'Side chat Project invalidation failed: project-1'
    )
    failClear.resolve()

    await invalidationFailure
    expect(deleteSession).toHaveBeenCalledOnce()
    owner.restoreProject('project-1')
    await expect(
      owner.start({
        parentSessionId: 'main-close-retry',
        projectId: 'project-1',
        sideSessionId: started.sideSessionId,
        text: 'Too early'
      })
    ).rejects.toThrow('already open')

    await owner.suspendAll()
    expect(deleteSession).toHaveBeenCalledWith({ sessionId: 'provider-close-retry' })
    expect(owner.list().chats).toEqual([])
  })

  it.each(['main-session-1', 'main-session-2'])(
    'keeps independent Side chats when the second parent is %s',
    async (secondParent) => {
      temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-concurrent-'))
      const shutdowns: Array<ReturnType<typeof vi.fn>> = []
      let runtimeNumber = 0
      const owner = new SideChatRuntimeOwner({
        appVersion: '0.11.0',
        configRoot: temporaryRoot,
        captureTarget: vi.fn(async () => target),
        resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
        relay: createRelayOwner(),
        persistence: createPersistence(),
        onEvent: vi.fn(),
        createRuntime: (options) => {
          runtimeNumber += 1
          const sideSessionId = `side-session-${runtimeNumber}`
          const shutdownForQuit = vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
            reaped: true
          }))
          shutdowns.push(shutdownForQuit)
          return {
            createSession: vi.fn(async () => ({
              sessionId: sideSessionId,
              frameworkId: 'claude-code' as const
            })),
            sendPrompt: vi.fn(async (request: { sessionId: string }) => {
              options.callbacks?.onProviderPromptAccepted?.(request.sessionId)
              return { stopReason: 'end_turn' as const }
            }),
            cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
            deleteSession: vi.fn(async () => ({ sessionIds: [] })),
            respondToPermission: vi.fn(async () => undefined),
            shutdownForQuit
          } as never
        }
      })

      const first = await owner.start({
        parentSessionId: 'main-session-1',
        projectId: 'project-1',
        text: 'First parent'
      })
      await expect(
        owner.start({
          parentSessionId: 'main-session-1',
          projectId: 'project-1',
          sideSessionId: first.sideSessionId,
          text: 'Duplicate ID'
        })
      ).rejects.toThrow('already open')
      const second = await owner.start({
        parentSessionId: secondParent,
        projectId: 'project-1',
        text: 'Second parent'
      })

      expect(owner.list().chats).toEqual([
        expect.objectContaining({
          parentSessionId: 'main-session-1',
          sideSessionId: first.sideSessionId
        }),
        expect.objectContaining({
          parentSessionId: secondParent,
          sideSessionId: second.sideSessionId
        })
      ])

      await owner.close({ sideSessionId: first.sideSessionId })

      await vi.waitFor(() => expect(shutdowns[0]).toHaveBeenCalledOnce())
      expect(shutdowns[1]).not.toHaveBeenCalled()
      expect(owner.list().chats).toEqual([
        expect.objectContaining({
          parentSessionId: secondParent,
          sideSessionId: second.sideSessionId
        })
      ])
      await owner.close({ sideSessionId: second.sideSessionId })
      await owner.shutdown()
    }
  )

  it('reconnects every live Side chat when provider credentials change', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-settings-fanout-'))
    const reconnects: Array<ReturnType<typeof vi.fn>> = []
    let runtimeNumber = 0
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => target),
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay: createRelayOwner(),
      persistence: createPersistence(),
      onEvent: vi.fn(),
      createRuntime: (options) => {
        runtimeNumber += 1
        const sideSessionId = `side-settings-${runtimeNumber}`
        const requestProviderReconnect = vi.fn(async () => undefined)
        reconnects.push(requestProviderReconnect)
        return {
          createSession: vi.fn(async () => ({
            sessionId: sideSessionId,
            frameworkId: 'claude-code' as const
          })),
          resumeSession: vi.fn(async () => ({
            sessionId: sideSessionId,
            frameworkId: 'claude-code' as const
          })),
          sendPrompt: vi.fn(async (request: { sessionId: string }) => {
            options.callbacks?.onProviderPromptAccepted?.(request.sessionId)
            return { stopReason: 'end_turn' as const }
          }),
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession: vi.fn(async () => ({ sessionIds: [] })),
          respondToPermission: vi.fn(async () => undefined),
          requestProviderReconnect,
          shutdownForQuit: vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
            reaped: true
          }))
        } as never
      }
    })
    await owner.start({ parentSessionId: 'main-a', projectId: 'project-1', text: 'A' })
    await owner.start({ parentSessionId: 'main-b', projectId: 'project-1', text: 'B' })

    await owner.requestProviderReconnect()

    for (const reconnect of reconnects) expect(reconnect).toHaveBeenCalledOnce()
    await owner.shutdown()
  })

  it('does not reuse a Side chat ID until asynchronous teardown finishes', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-close-drain-'))
    let finishShutdown!: (result: { reaped: boolean }) => void
    const shutdown = new Promise<{ reaped: boolean }>((resolve) => {
      finishShutdown = resolve
    })
    let runtimeOptions: AcpRuntimeOptions | undefined
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.11.0',
      configRoot: temporaryRoot,
      captureTarget: vi.fn(async () => target),
      resolveTarget: vi.fn(async () => backend(claudeCodeFramework)),
      relay: createRelayOwner(),
      persistence: createPersistence(),
      onEvent: vi.fn(),
      createRuntime: (options) => {
        runtimeOptions = options
        return {
          createSession: vi.fn(async () => ({
            sessionId: 'side-session-drain',
            frameworkId: 'claude-code'
          })),
          sendPrompt: vi.fn(async (request: { sessionId: string }) => {
            runtimeOptions!.callbacks?.onProviderPromptAccepted?.(request.sessionId)
            return { stopReason: 'end_turn' as const }
          }),
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession: vi.fn(async () => ({ sessionIds: [] })),
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit: vi.fn(() => shutdown)
        } as never
      }
    })

    const started = await owner.start({
      parentSessionId: 'main-session-drain',
      projectId: 'project-1',
      text: 'Hello'
    })
    const close = owner.close({ sideSessionId: started.sideSessionId })

    await expect(
      owner.start({
        parentSessionId: 'main-session-drain',
        projectId: 'project-1',
        sideSessionId: started.sideSessionId,
        text: 'Too early'
      })
    ).rejects.toThrow('already open')
    finishShutdown({ reaped: true })
    await close
    await owner.shutdown()
  })
})

// Exercise preflight and recovery through the existing runtime/persistence ports.
describe('Side chat recovery and preflight regressions', () => {
  const setup = async (
    dormant = false,
    framework: ResolvedAgentBackend['framework'] = claudeCodeFramework
  ): Promise<{
    owner: SideChatRuntimeOwner
    sideSessionId: string
    persistence: ReturnType<typeof createPersistence>
    onEvent: ReturnType<typeof vi.fn>
    sendPrompt: ReturnType<
      typeof vi.fn<
        (request: {
          sessionId: string
          historyPreamble?: string
        }) => Promise<{ stopReason: 'end_turn' }>
      >
    >
    resumeSession: ReturnType<
      typeof vi.fn<
        () => Promise<{
          sessionId: string
          providerSessionId: string
          frameworkId: ResolvedAgentBackend['framework']['id']
          contextReset: boolean
        }>
      >
    >
    identity: {
      sessionId: string
      providerSessionId: string
      frameworkId: ResolvedAgentBackend['framework']['id']
      contextReset: boolean
    }
    accept: (sessionId: string) => void
    emit: NonNullable<NonNullable<AcpRuntimeOptions['callbacks']>['onEvent']>
  }> => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'open-science-side-chat-reliability-'))
    const persistence = createPersistence()
    const onEvent = vi.fn()
    let callbacks: AcpRuntimeOptions['callbacks']
    const identity = {
      sessionId: 'provider-reliability',
      providerSessionId: 'provider-reliability',
      frameworkId: framework.id,
      contextReset: true
    }
    const resumeSession = vi.fn(async () => identity)
    const sendPrompt = vi.fn(async (request: { sessionId: string; historyPreamble?: string }) => {
      callbacks?.onProviderPromptAccepted?.(request.sessionId)
      return { stopReason: 'end_turn' as const }
    })
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.25.1',
      configRoot: temporaryRoot,
      captureTarget: async () => ({ ...target, frameworkId: framework.id }),
      resolveTarget: async () => backend(framework),
      relay: createRelayOwner(),
      persistence,
      onEvent,
      createRuntime: (options) => {
        callbacks = options.callbacks
        return {
          createSession: vi.fn(async () => identity),
          resumeSession,
          sendPrompt,
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          requestProviderReconnect: vi.fn(async () => undefined),
          deleteSession: vi.fn(async () => ({ sessionIds: [] })),
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit: vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
            reaped: true
          }))
        } as never
      }
    })
    let sideSessionId = 'side-reliability'
    if (dormant) {
      owner.hydrate([
        {
          projectId: 'project-1',
          parentSessionId: 'main-reliability',
          sideChat: {
            version: 1,
            id: sideSessionId,
            lifecycle: 'interrupted',
            frameworkId: framework.id,
            providerSessionId: 'provider-old',
            historyPreamble: 'Original Main snapshot.',
            entries: [
              {
                id: 'assistant-earlier',
                kind: 'message',
                role: 'assistant',
                text: 'Earlier side answer.'
              }
            ],
            createdAt: 10,
            updatedAt: 20
          }
        }
      ])
    } else {
      sideSessionId = (
        await owner.start({
          parentSessionId: 'main-reliability',
          projectId: 'project-1',
          text: 'Initial question',
          historyPreamble: 'Original Main snapshot.'
        })
      ).sideSessionId
      await vi.waitFor(() => expect(owner.list().chats[0].running).toBe(false))
      await vi.waitFor(() => expect(persistence.save.mock.calls.length).toBeGreaterThanOrEqual(2))
    }
    return {
      owner,
      sideSessionId,
      persistence,
      onEvent,
      sendPrompt,
      resumeSession,
      identity,
      accept: (sessionId: string) => callbacks?.onProviderPromptAccepted?.(sessionId),
      emit: (
        event: Parameters<NonNullable<NonNullable<AcpRuntimeOptions['callbacks']>['onEvent']>>[0]
      ) => callbacks?.onEvent?.(event)
    }
  }

  it.each(['dormant', 'reconnect'] as const)(
    'preserves the latest Main snapshot when %s adopts fresh context',
    async (mode) => {
      const { owner, sideSessionId, sendPrompt, persistence } = await setup(mode === 'dormant')
      if (mode === 'reconnect') {
        await owner.send({
          sideSessionId,
          text: 'Normal follow-up',
          historyPreamble: 'Main result before reconnect.'
        })
        await vi.waitFor(() => expect(owner.list().chats[0].running).toBe(false))
        await owner.requestProviderReconnect()
      }
      await owner.send({
        sideSessionId,
        text: 'Explain the latest Main result',
        historyPreamble: 'LATEST_MAIN_RESULT'
      })
      expect(sendPrompt.mock.lastCall?.[0].historyPreamble).toContain('LATEST_MAIN_RESULT')
      expect(sendPrompt.mock.lastCall?.[0]).toMatchObject({
        resumeFallback: { historyPreamble: expect.stringContaining('LATEST_MAIN_RESULT') }
      })
      expect(persistence.save.mock.lastCall?.[0].sideChat.historyPreamble).toContain(
        'LATEST_MAIN_RESULT'
      )
    }
  )

  it('does not send a follow-up cancelled while dormant provider resume is pending', async () => {
    const { owner, sideSessionId, sendPrompt, resumeSession, identity } = await setup(true)
    const resumed = deferred<typeof identity>()
    resumeSession.mockImplementationOnce(() => resumed.promise)
    const sending = owner
      .send({ sideSessionId, text: 'Do not send after cancellation' })
      .catch((error: unknown) => error)
    await vi.waitFor(() => expect(resumeSession).toHaveBeenCalledOnce())
    const cancelled = await owner.cancel({ sideSessionId }).catch((error: unknown) => error)
    resumed.resolve(identity)
    await sending
    expect.soft(cancelled).toBeUndefined()
    expect(sendPrompt).not.toHaveBeenCalled()
  })

  it('does not send a follow-up cancelled while its transcript save is pending', async () => {
    const { owner, sideSessionId, sendPrompt, persistence } = await setup()
    const saveEntered = deferred<void>()
    const saved = deferred<void>()
    persistence.save.mockImplementationOnce(async (input) => {
      saveEntered.resolve()
      await saved.promise
      return input.sideChat
    })
    const sending = owner
      .send({ sideSessionId, text: 'Do not send after cancellation' })
      .catch((error: unknown) => error)
    await saveEntered.promise
    await owner.cancel({ sideSessionId })
    saved.resolve()
    await sending
    expect(sendPrompt).toHaveBeenCalledTimes(1)
  })

  it('publishes a streaming save failure and keeps the provider turn running', async () => {
    const { owner, sideSessionId, sendPrompt, persistence, onEvent, emit, accept } = await setup()
    const finished = deferred<{ stopReason: 'end_turn' }>()
    sendPrompt.mockImplementationOnce((request) => {
      accept(request.sessionId)
      return finished.promise
    })
    const sending = owner
      .send({ sideSessionId, text: 'Stream an answer' })
      .catch((error: unknown) => error)
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledTimes(2))
    persistence.save.mockRejectedValueOnce(new Error('Disk full while saving Side chat'))
    onEvent.mockClear()
    emit({
      id: 'stream-event',
      messageId: 'stream-message',
      sessionId: 'provider-reliability',
      timestamp: 30,
      kind: 'message',
      level: 'info',
      role: 'assistant',
      text: 'Still streaming'
    })
    await vi.waitFor(() => {
      const snapshot = owner.list().chats[0]
      expect(snapshot.persistenceError ?? snapshot.error).toContain('Disk full')
    })
    const snapshot = owner.list().chats[0]
    const events = JSON.stringify(onEvent.mock.calls)
    finished.resolve({ stopReason: 'end_turn' })
    await sending
    expect.soft(snapshot.running).toBe(true)
    expect(events).toContain('Disk full while saving Side chat')
  })
  it('clears a streaming save error after a later save without stopping output', async () => {
    const { owner, sideSessionId, persistence, sendPrompt, emit, accept, onEvent } = await setup()
    const finished = deferred<{ stopReason: 'end_turn' }>()
    sendPrompt.mockImplementationOnce((request) => {
      accept(request.sessionId)
      return finished.promise
    })
    await owner.send({ sideSessionId, text: 'Keep streaming' })
    persistence.save.mockRejectedValueOnce(new Error('Disk temporarily full'))
    const chunk = {
      sessionId: 'provider-reliability',
      timestamp: 1,
      kind: 'message' as const,
      level: 'info' as const,
      role: 'assistant' as const,
      messageId: 'answer',
      text: 'More text'
    }
    emit({ ...chunk, id: 'chunk-first' })
    await vi.waitFor(() =>
      expect(owner.list().chats[0].persistenceError).toBe('Disk temporarily full')
    )
    emit({ ...chunk, id: 'chunk-next' })
    await vi.waitFor(() => expect(owner.list().chats[0].persistenceError).toBeUndefined())
    expect(owner.list().chats[0].running).toBe(true)
    expect(onEvent.mock.lastCall?.[0]).toMatchObject({
      event: { kind: 'persistence', error: undefined }
    })
    expect(onEvent.mock.lastCall?.[0].event.error).toBeUndefined()
    finished.resolve({ stopReason: 'end_turn' })
  })

  it('preserves both context sources and labels within the replay budget', async () => {
    const { owner, sideSessionId, sendPrompt } = await setup(true)
    await owner.send({
      sideSessionId,
      text: 'Expand the analysis',
      historyPreamble: 'Old Main details. '.repeat(1000) + 'LATEST_MAIN_RESULT'
    })
    const preamble = sendPrompt.mock.lastCall?.[0].historyPreamble ?? ''
    expect(preamble.length).toBeLessThanOrEqual(SIDE_CHAT_FALLBACK_HISTORY_LIMIT)
    expect(preamble).toContain('Main conversation snapshot:')
    expect(preamble).toContain('LATEST_MAIN_RESULT')
    expect(preamble).toContain('Side chat transcript before this follow-up:')
    expect(preamble).toContain('Earlier side answer.')
  })
  it.each([
    ['claude-code', claudeCodeFramework],
    ['opencode', opencodeFramework],
    ['codex', codexFramework]
  ] as const)(
    'refreshes a restored %s owner and prevents preflight cancellation from reaching its provider',
    async (_name, framework) => {
      const { owner, sideSessionId, sendPrompt, persistence } = await setup(true, framework)
      await owner.send({
        sideSessionId,
        text: 'Latest context',
        historyPreamble: 'LATEST_MAIN_RESULT'
      })
      expect(sendPrompt.mock.lastCall?.[0].historyPreamble).toContain('LATEST_MAIN_RESULT')
      await vi.waitFor(() => expect(owner.list().chats[0].running).toBe(false))
      const saved = deferred<void>()
      const entered = deferred<void>()
      persistence.save.mockImplementationOnce(async (input) => {
        entered.resolve()
        await saved.promise
        return input.sideChat
      })
      const sending = owner
        .send({ sideSessionId, text: 'Do not dispatch' })
        .catch((error: unknown) => error)
      await entered.promise
      await owner.cancel({ sideSessionId })
      saved.resolve()
      await sending
      expect(sendPrompt).toHaveBeenCalledTimes(1)
    }
  )
})

describe('Side chat conversation model selection', () => {
  const setup = async (): Promise<{
    owner: SideChatRuntimeOwner
    persistence: ReturnType<typeof createPersistence>
    captureTarget: ReturnType<typeof vi.fn>
    resolveTarget: ReturnType<typeof vi.fn>
    runtimes: Array<{
      sendPrompt: ReturnType<typeof vi.fn>
      resumeSession: ReturnType<typeof vi.fn>
      shutdownForQuit: ReturnType<typeof vi.fn>
      deleteSession: ReturnType<typeof vi.fn>
    }>
    idle: () => Promise<void>
    setDefaultModel: (model: string) => void
    setFailResume: (fail: boolean) => void
  }> => {
    temporaryRoot ??= await mkdtemp(join(tmpdir(), 'open-science-side-chat-model-'))
    let defaultModel = 'global-model'
    let failResume = false
    const persistence = createPersistence()
    const captureTarget = vi.fn(async (selection?: SideChatModelSelection) => ({
      ...target,
      reasoningEffort: selection?.reasoningEffort ?? target.reasoningEffort,
      providerId: selection?.providerId ?? 'global-provider',
      model:
        selection && !selection.model
          ? { kind: 'provider-default' as const }
          : { kind: 'required' as const, id: selection?.model ?? defaultModel }
    }))
    const resolveTarget = vi.fn(async (selection: ExplicitAgentBackendTarget) => ({
      ...backend(claudeCodeFramework),
      providerId: selection.providerId,
      backendId: `claude-code:${selection.providerId}`,
      sessionModel: selection.model.kind === 'required' ? selection.model.id : defaultModel,
      contextUsageModel: selection.model.kind === 'required' ? selection.model.id : defaultModel
    }))
    const runtimes: Array<{
      sendPrompt: ReturnType<typeof vi.fn>
      resumeSession: ReturnType<typeof vi.fn>
      shutdownForQuit: ReturnType<typeof vi.fn>
      deleteSession: ReturnType<typeof vi.fn>
    }> = []
    const owner = new SideChatRuntimeOwner({
      appVersion: '0.29.0',
      configRoot: temporaryRoot,
      captureTarget,
      resolveTarget,
      relay: createRelayOwner(),
      persistence,
      onEvent: vi.fn(),
      createRuntime: (options) => {
        const runtimeNumber = runtimes.length + 1
        let resolved: ResolvedAgentBackend | undefined
        const identity = async (): Promise<AcpCreateSessionResponse> => {
          resolved ??= await options.resolveBackend!({
            forcedSkillIds: [],
            systemPromptAppends: []
          })
          return {
            sessionId: `provider-session-${runtimeNumber}`,
            providerSessionId: `provider-session-${runtimeNumber}`,
            frameworkId: resolved.framework.id,
            backendId: resolved.backendId
          }
        }
        const runtime = {
          createSession: vi.fn(identity),
          resumeSession: vi.fn(async () => {
            if (failResume) throw new Error('Provider resume unavailable')
            return { ...(await identity()), contextReset: true }
          }),
          sendPrompt: vi.fn(async (request: { sessionId: string; text: string }) => {
            options.callbacks?.onProviderPromptAccepted?.(request.sessionId)
            options.callbacks?.onEvent?.({
              id: `answer-${runtimeNumber}-${request.text}`,
              timestamp: 1,
              sessionId: request.sessionId,
              kind: 'message',
              role: 'assistant',
              text: `Answer to ${request.text}`
            } as never)
            return { stopReason: 'end_turn' as const }
          }),
          requestProviderReconnect: vi.fn(async () => {
            resolved = undefined
          }),
          cancelPrompt: vi.fn(async () => ({ stopReason: 'cancelled' })),
          deleteSession: vi.fn(async () => ({ sessionIds: [] })),
          respondToPermission: vi.fn(async () => undefined),
          shutdownForQuit: vi.fn<SideChatRuntimePort['shutdownForQuit']>(async () => ({
            reaped: true
          }))
        }
        runtimes.push(runtime)
        return runtime as never
      }
    })
    const idle = (): Promise<void> =>
      vi.waitFor(() => expect(owner.list().chats.every((chat) => !chat.running)).toBe(true))
    return {
      owner,
      persistence,
      captureTarget,
      resolveTarget,
      runtimes,
      idle,
      setDefaultModel: (model: string) => {
        defaultModel = model
      },
      setFailResume: (fail: boolean) => {
        failResume = fail
      }
    }
  }
  const modelA = { providerId: 'provider-a', model: 'model-a' }
  const modelB = { providerId: 'provider-b', model: 'model-b' }

  it('switches only the selected chat on its next send, retaining identity, transcript and replay', async () => {
    const { owner, runtimes, persistence, idle } = await setup()
    const a = await owner.start({
      parentSessionId: 'main',
      projectId: 'project',
      text: 'Question A',
      modelSelection: modelA
    })
    const b = await owner.start({
      parentSessionId: 'main',
      projectId: 'project',
      text: 'Question B',
      modelSelection: modelA
    })
    await idle()
    await owner.send({
      sideSessionId: a.sideSessionId,
      text: 'Follow up',
      modelSelection: modelB,
      historyPreamble: 'Latest Main context'
    })
    await idle()
    expect(owner.list().chats.find((chat) => chat.sideSessionId === a.sideSessionId)).toMatchObject(
      { modelSelection: modelB }
    )
    expect(owner.list().chats.find((chat) => chat.sideSessionId === b.sideSessionId)).toMatchObject(
      { modelSelection: modelA }
    )
    expect(runtimes[0].shutdownForQuit).toHaveBeenCalledOnce()
    expect(runtimes[1].shutdownForQuit).not.toHaveBeenCalled()
    expect(runtimes[2].resumeSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: a.sideSessionId,
        providerSessionId: 'provider-session-1'
      })
    )
    expect(runtimes[2].sendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Follow up',
        historyPreamble: expect.stringContaining('Answer to Question A'),
        resumeFallback: { historyPreamble: expect.stringContaining('Latest Main context') }
      })
    )
    const saved = persistence.save.mock.calls
      .map(([input]) => input.sideChat)
      .filter((chat) => chat.id === a.sideSessionId)
      .at(-1)!
    expect(saved).toMatchObject({ version: 1, providerId: modelB.providerId, model: modelB.model })
    expect(saved.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'user', text: 'Question A' }),
        expect.objectContaining({ role: 'assistant', text: 'Answer to Question A' }),
        expect.objectContaining({ role: 'user', text: 'Follow up' })
      ])
    )
    expect(persistence.clear).not.toHaveBeenCalled()
    expect(runtimes[0].deleteSession).not.toHaveBeenCalled()
    await owner.send({ sideSessionId: a.sideSessionId, text: 'Same model', modelSelection: modelB })
    await idle()
    expect(runtimes).toHaveLength(3)
    await owner.shutdown()
  })

  it('keeps the previous durable model and transcript when the selected provider cannot resume', async () => {
    const { owner, persistence, runtimes, idle, setFailResume } = await setup()
    const started = await owner.start({
      parentSessionId: 'main',
      projectId: 'project',
      text: 'Keep this',
      modelSelection: modelA
    })
    await idle()
    const entries = owner.list().chats[0].entries
    setFailResume(true)
    await expect(
      owner.send({
        sideSessionId: started.sideSessionId,
        text: 'Not admitted',
        modelSelection: modelB
      })
    ).rejects.toThrow('Provider resume unavailable')
    expect(owner.list().chats[0]).toMatchObject({ modelSelection: modelA, entries })
    expect(persistence.save.mock.calls.at(-1)?.[0].sideChat).toMatchObject({
      providerId: modelA.providerId,
      model: modelA.model,
      entries
    })
    expect(runtimes[1].sendPrompt).not.toHaveBeenCalled()
    expect(persistence.clear).not.toHaveBeenCalled()
    setFailResume(false)
    await owner.send({
      sideSessionId: started.sideSessionId,
      text: 'Retry old model',
      modelSelection: modelA
    })
    await idle()
    expect(owner.list().chats[0].modelSelection).toEqual(modelA)
    await owner.shutdown()
  })

  it('restores the saved model after restart and ignores later global model changes on reconnect', async () => {
    const first = await setup()
    await first.owner.start({
      parentSessionId: 'main',
      projectId: 'project',
      text: 'Keep history',
      modelSelection: modelB
    })
    await first.idle()
    await first.owner.shutdown()
    const saved = first.persistence.save.mock.calls.at(-1)![0].sideChat
    const second = await setup()
    second.setDefaultModel('different-global-model')
    second.owner.hydrate([{ parentSessionId: 'main', projectId: 'project', sideChat: saved }])
    expect(second.owner.list().chats[0].modelSelection).toEqual(modelB)
    await second.owner.send({ sideSessionId: saved.id, text: 'After restart' })
    await second.idle()
    expect(second.captureTarget).toHaveBeenLastCalledWith(modelB)
    await second.owner.requestProviderReconnect()
    await second.owner.send({ sideSessionId: saved.id, text: 'After reconnect' })
    await second.idle()
    expect(second.captureTarget).toHaveBeenLastCalledWith(modelB)
    await second.owner.shutdown()
  })

  it('applies effort-only changes on the next turn and restores their persisted intent', async () => {
    const first = await setup()
    const started = await first.owner.start({
      parentSessionId: 'main',
      projectId: 'project',
      text: 'First',
      modelSelection: { ...modelA, reasoningEffort: 'low' }
    })
    await first.idle()
    await first.owner.send({
      sideSessionId: started.sideSessionId,
      text: 'Think more',
      modelSelection: { ...modelA, reasoningEffort: 'high' }
    })
    await first.idle()
    expect(first.resolveTarget).toHaveBeenLastCalledWith(
      expect.objectContaining({ reasoningEffort: 'high' }),
      expect.anything()
    )
    expect(first.runtimes).toHaveLength(2)
    await first.owner.shutdown()
    const saved = first.persistence.save.mock.calls.at(-1)![0].sideChat
    expect(saved.reasoningEffort).toBe('high')
    const second = await setup()
    second.owner.hydrate([{ parentSessionId: 'main', projectId: 'project', sideChat: saved }])
    expect(second.owner.list().chats[0].modelSelection?.reasoningEffort).toBe('high')
    await second.owner.send({ sideSessionId: saved.id, text: 'After restart' })
    await second.idle()
    expect(second.resolveTarget).toHaveBeenLastCalledWith(
      expect.objectContaining({ reasoningEffort: 'high' }),
      expect.anything()
    )
    await second.owner.shutdown()
  })

  it('does not restore an old model or effort when saving a successfully resumed default fails', async () => {
    const { owner, persistence, idle } = await setup()
    const started = await owner.start({
      parentSessionId: 'main',
      projectId: 'project',
      text: 'Keep history',
      modelSelection: { ...modelA, reasoningEffort: 'high' }
    })
    await idle()
    let failed = false
    persistence.save.mockImplementation(async ({ sideChat }) => {
      if (!failed && sideChat.lifecycle === 'open' && sideChat.reasoningEffort === undefined) {
        failed = true
        throw new Error('Disk unavailable after resume')
      }
      return sideChat
    })
    await expect(
      owner.send({
        sideSessionId: started.sideSessionId,
        text: 'Not sent',
        modelSelection: { providerId: modelA.providerId }
      })
    ).rejects.toThrow('Disk unavailable after resume')
    const saved = persistence.save.mock.calls.at(-1)![0].sideChat
    expect(saved.reasoningEffort).toBeUndefined()
    expect(saved.model).toBeUndefined()
    expect(saved.entries).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: 'Keep history' })])
    )
    expect(saved.entries).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ text: 'Not sent' })])
    )
    await owner.shutdown()
  })

  it('preserves provider-default intent through snapshots and restart instead of pinning the resolved model', async () => {
    const selection = { providerId: 'provider-a', reasoningEffort: 'high' as const }
    const first = await setup()
    first.setDefaultModel('first-default')
    await first.owner.start({
      parentSessionId: 'main',
      projectId: 'project',
      text: 'Default model',
      modelSelection: selection
    })
    await first.idle()
    expect(first.owner.list().chats[0].modelSelection).toEqual(selection)
    await first.owner.shutdown()
    const saved = first.persistence.save.mock.calls.at(-1)![0].sideChat
    expect(saved.model).toBeUndefined()
    const second = await setup()
    second.setDefaultModel('new-default')
    second.owner.hydrate([{ parentSessionId: 'main', projectId: 'project', sideChat: saved }])
    expect(second.owner.list().chats[0].modelSelection).toEqual(selection)
    await second.owner.send({ sideSessionId: saved.id, text: 'Continue' })
    await second.idle()
    expect(second.resolveTarget).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: { kind: 'provider-default' } }),
      expect.anything()
    )
    expect(await second.resolveTarget.mock.results.at(-1)!.value).toMatchObject({
      sessionModel: 'new-default'
    })
    await second.owner.shutdown()
  })

  it('rejects invalid selection before stopping a live chat and reuses provider-default selections', async () => {
    const { owner, runtimes, idle } = await setup()
    const selection = { providerId: modelA.providerId }
    const started = await owner.start({
      parentSessionId: 'main',
      projectId: 'project',
      text: 'Default',
      modelSelection: selection
    })
    await idle()
    await expect(
      owner.send({
        sideSessionId: started.sideSessionId,
        text: 'Invalid',
        modelSelection: { providerId: '' }
      })
    ).rejects.toThrow()
    expect(runtimes[0].shutdownForQuit).not.toHaveBeenCalled()
    await owner.send({
      sideSessionId: started.sideSessionId,
      text: 'Same default',
      modelSelection: selection
    })
    await idle()
    expect(runtimes).toHaveLength(1)
    await owner.shutdown()
  })
})

describe('Side chat without durable recovery', () => {
  it('keeps streaming and same-run reconnect history, but a fresh owner starts empty', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'side-chat-ephemeral-runtime-'))
    const onEvent = vi.fn()
    const runtimes: Array<{ shutdown: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn> }> =
      []
    const options = {
      appVersion: '0.30.2',
      configRoot: temporaryRoot,
      captureTarget: async () => target,
      resolveTarget: async () => backend(claudeCodeFramework),
      relay: new SideChatRelayOwner({ targetState: () => 'idle' }),
      onEvent,
      createRuntime: (runtimeOptions: AcpRuntimeOptions) => {
        const identity = async (): Promise<AcpCreateSessionResponse> => ({
          sessionId: 'provider-ephemeral',
          frameworkId: 'claude-code' as const
        })
        const shutdown = vi.fn(async () => ({ reaped: true }))
        const send = vi.fn(async (request: { sessionId: string }) => {
          runtimeOptions.callbacks?.onProviderPromptAccepted?.(request.sessionId)
          for (let index = 0; index < 20; index++) {
            runtimeOptions.callbacks?.onEvent?.({
              id: `chunk-${index}`,
              messageId: `answer-${runtimes.length}`,
              kind: 'message',
              role: 'assistant',
              text: 'chunk ',
              sessionId: request.sessionId,
              timestamp: index
            } as never)
            await Promise.resolve()
          }
          return { stopReason: 'end_turn' as const }
        })
        runtimes.push({ shutdown, send })
        return {
          createSession: identity,
          resumeSession: identity,
          sendPrompt: send,
          cancelPrompt: async () => ({ stopReason: 'cancelled' }),
          deleteSession: async () => ({ sessionIds: [] }),
          respondToPermission: async () => undefined,
          shutdownForQuit: shutdown
        } as never
      }
    }
    const owner = new SideChatRuntimeOwner(options)
    const started = await owner.start({
      parentSessionId: 'main',
      projectId: 'project',
      text: 'First question'
    })
    await vi.waitFor(() => expect(owner.list().chats[0].running).toBe(false))
    expect(owner.list().chats[0].entries).toContainEqual(
      expect.objectContaining({ text: 'chunk '.repeat(20) })
    )
    // Background cleanup must preserve the live provider profile.
    const profile = join(temporaryRoot, 'runtime-support', 'side-chat', started.sideSessionId)
    await writeFile(join(profile, 'sentinel'), 'active')
    await owner.sweepStaleProfiles()
    expect(await readFile(join(profile, 'sentinel'), 'utf8')).toBe('active')
    await owner.suspendAll()
    expect(runtimes[0].shutdown).toHaveBeenCalledOnce()
    await owner.sweepStaleProfiles()
    expect(await readFile(join(profile, 'sentinel'), 'utf8')).toBe('active')
    await owner.send({ sideSessionId: started.sideSessionId, text: 'Follow up' })
    await vi.waitFor(() => expect(owner.list().chats[0].running).toBe(false))
    expect(owner.list().chats[0].entries).toContainEqual(
      expect.objectContaining({ text: 'First question' })
    )
    expect(owner.list().chats[0].entries).toContainEqual(
      expect.objectContaining({ text: 'Follow up' })
    )
    expect(onEvent.mock.calls.some(([event]) => event.event.kind === 'persistence')).toBe(false)
    await owner.shutdown()
    const restarted = new SideChatRuntimeOwner({
      ...options,
      relay: new SideChatRelayOwner({ targetState: () => 'idle' })
    })
    expect(restarted.list().chats).toEqual([])
    await restarted.sweepStaleProfiles()
    await expect(access(profile)).rejects.toThrow()
  })
})

describe('Side chat profile cleanup barriers', () => {
  it.each(['history', 'profile'] as const)(
    'retries dormant %s cleanup without restoring a user-closed chat',
    async (failure) => {
      temporaryRoot = await mkdtemp(join(tmpdir(), 'side-chat-dormant-close-'))
      const id = 'side-chat-dormant-close'
      const profile = join(temporaryRoot, 'runtime-support', 'side-chat', id)
      await mkdir(profile, { recursive: true })
      await writeFile(join(profile, 'sentinel'), 'owned')
      const persistence = createPersistence()
      if (failure === 'history')
        persistence.clear.mockRejectedValueOnce(new Error('Session file is busy'))
      else profileRemoval.failPath = profile
      const onEvent = vi.fn()
      const owner = new SideChatRuntimeOwner({
        appVersion: 'test',
        configRoot: temporaryRoot,
        captureTarget: vi.fn(),
        resolveTarget: vi.fn(),
        relay: createRelayOwner(),
        persistence,
        onEvent
      })
      owner.hydrate([
        {
          projectId: 'project',
          parentSessionId: 'main',
          sideChat: {
            version: 1,
            id,
            lifecycle: 'open',
            frameworkId: 'claude-code',
            historyPreamble: '',
            entries: [],
            createdAt: 1,
            updatedAt: 1
          }
        }
      ])
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        await Promise.all([owner.close({ sideSessionId: id }), owner.closeForParent('main')])
        await flushImmediate()
        expect(owner.list().chats).toEqual([])
        expect(owner.hasForParent('main')).toBe(false)
        expect(onEvent).toHaveBeenCalledOnce()
        expect(onEvent.mock.calls[0][0].event).toEqual({ kind: 'closed', reason: 'closed' })
        await owner.sweepStaleProfiles()
        expect(await readFile(join(profile, 'sentinel'), 'utf8')).toBe('owned')
        profileRemoval.failPath = ''
        await vi.advanceTimersToNextTimerAsync()
        await owner.suspendAll()
        await expect(access(profile)).rejects.toThrow()
        expect(owner.list().chats).toEqual([])
        expect(onEvent).toHaveBeenCalledOnce()
      } finally {
        profileRemoval.failPath = ''
        await owner.shutdown()
        vi.useRealTimers()
      }
    }
  )

  it('waits for an in-flight deletion before reusing a profile identity and shutting down', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'side-chat-profile-race-'))
    const profile = join(temporaryRoot, 'runtime-support', 'side-chat', 'side-chat-reused')
    await mkdir(profile, { recursive: true })
    await writeFile(join(profile, 'old'), 'old process')
    let release!: () => void
    let deleting!: () => void
    const deletionStarted = new Promise<void>((resolve) => {
      deleting = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    profileRemoval.path = profile
    profileRemoval.wait = async () => {
      deleting()
      await gate
    }
    const captureTarget = vi.fn(async () => {
      throw new Error('test stops before provider launch')
    })
    const owner = new SideChatRuntimeOwner({
      appVersion: 'test',
      configRoot: temporaryRoot,
      relay: new SideChatRelayOwner({ targetState: () => 'idle' }),
      captureTarget,
      resolveTarget: vi.fn(),
      onEvent: vi.fn()
    })
    const sweep = owner.sweepStaleProfiles()
    await deletionStarted
    const start = owner.start({
      sideSessionId: 'side-chat-reused',
      parentSessionId: 'main',
      projectId: 'project',
      text: 'New run'
    })
    const rejectedStart = expect(start).rejects.toThrow('test stops before provider launch')
    let stopped = false
    const shutdown = owner.shutdown().then(() => {
      stopped = true
    })
    await Promise.resolve()
    expect(captureTarget).not.toHaveBeenCalled()
    expect(stopped).toBe(false)
    release()
    await sweep
    await rejectedStart
    await shutdown
    expect(captureTarget).toHaveBeenCalledOnce()
    await expect(access(join(profile, 'old'))).rejects.toThrow()
  })

  it('drains every in-flight profile deletion before reporting a sweep failure', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'side-chat-profile-failure-'))
    const failedProfile = join(temporaryRoot, 'runtime-support', 'side-chat', 'side-chat-failed')
    const blockedProfile = join(temporaryRoot, 'runtime-support', 'side-chat', 'side-chat-blocked')
    await Promise.all([
      mkdir(failedProfile, { recursive: true }),
      mkdir(blockedProfile, { recursive: true })
    ])
    let release!: () => void
    let blockedDeletionStarted!: () => void
    const blockedDeletion = new Promise<void>((resolve) => {
      blockedDeletionStarted = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    profileRemoval.failPath = failedProfile
    profileRemoval.path = blockedProfile
    profileRemoval.wait = async () => {
      blockedDeletionStarted()
      await gate
    }
    const owner = new SideChatRuntimeOwner({
      appVersion: 'test',
      configRoot: temporaryRoot,
      relay: new SideChatRelayOwner({ targetState: () => 'idle' }),
      captureTarget: vi.fn(),
      resolveTarget: vi.fn(),
      onEvent: vi.fn()
    })
    const sweep = owner.sweepStaleProfiles()
    let sweepSettled = false
    void sweep
      .finally(() => {
        sweepSettled = true
      })
      .catch(() => undefined)
    const rejectedSweep = expect(sweep).rejects.toThrow('Side chat profile cleanup failed.')
    await blockedDeletion
    let shutdownSettled = false
    const shutdown = owner.shutdown().then(() => {
      shutdownSettled = true
    })
    try {
      await flushImmediate()
      expect(sweepSettled).toBe(false)
      expect(shutdownSettled).toBe(false)
    } finally {
      release()
    }
    await rejectedSweep
    await shutdown
    expect(shutdownSettled).toBe(true)
    await expect(access(blockedProfile)).rejects.toThrow()
  })
})

describe('shared restricted Side chats', () => {
  const pooledFrameworks = [
    'opencode',
    'open-science-agent',
    'pi',
    'codex',
    'codex-subscription'
  ] as const
  type Framework = (typeof pooledFrameworks)[number]
  const bridge = (): NonNullable<ResolvedAgentBackend['responsesTransportLease']> => ({
    selectSkills: vi.fn(async () => []),
    registerReviewerSession: vi.fn(),
    unregisterReviewerSession: vi.fn(() => false),
    registerHostMessageSession: vi.fn(),
    unregisterHostMessageSession: vi.fn(() => true),
    release: vi.fn(async () => undefined)
  })
  class SharedChatFixture {
    constructor(public variant: Framework | 'claude-code') {}
    get frameworkId(): Exclude<Framework, 'codex-subscription'> | 'claude-code' {
      return this.variant === 'codex-subscription' ? 'codex' : this.variant
    }
    subscriptionTransport: 'https' | 'websocket' = 'https'
    subscriptionConfig = '{}'
    readonly modelWindows = new Map<string, number>()
    beforeResolve?: () => Promise<void>
    destination = 'account-a'
    readonly bridges: ReturnType<typeof bridge>[] = []
    private port = 4100
    private secret = 'first'
    managedBridge = false
    supported = true
    readonly release = vi.fn(async () => undefined)
    readonly relay = createRelayOwner()

    readonly recordUsage = vi.fn(async () => undefined)
    private blocked: Promise<void> | undefined
    readonly createRuntime = vi.fn((options: AcpRuntimeOptions) => {
      const callbacks = options.callbacks!
      const routes = new Map<string, string>()
      const connected = Promise.resolve(
        options.resolveBackend!({ forcedSkillIds: [], systemPromptAppends: [] })
      )
      const attach = async (request: {
        cwd?: string
        sessionId?: string
      }): Promise<AcpCreateSessionResponse> => {
        const initial = await connected
        await this.blocked
        const id = request.sessionId ?? request.cwd!.split(/[\\/]/).at(-2)!
        routes.set('route-' + id, id)
        return {
          sessionId: id,
          providerSessionId: 'provider-' + id,
          frameworkId: initial.framework.id,
          backendId: initial.backendId,
          contextReset: !!request.sessionId
        }
      }
      return {
        connected,
        options,
        routes,
        sideChatSessionForRoute: (route: string) => routes.get(route),
        createSession: vi.fn(attach),
        resumeSession: vi.fn(attach),
        sendPrompt: vi.fn(
          async (request: { sessionId: string; text: string; historyPreamble?: string }) => {
            callbacks.onProviderPromptAccepted?.(request.sessionId)
            callbacks.onEvent?.({
              kind: 'message',
              role: 'assistant',
              sessionId: request.sessionId,
              id: 'reply-' + request.text,
              text: 'Answer ' + request.text
            } as AcpRuntimeEvent)
            return { stopReason: 'end_turn' as const }
          }
        ),
        respondToPermission: vi.fn(async () => true),
        cancelPrompt: vi.fn(async () => ({}) as AcpStateSnapshot),
        deleteSession: vi.fn(async ({ sessionId }: { sessionId: string }) => {
          routes.delete('route-' + sessionId)
          return {} as AcpStateSnapshot
        }),
        requestProviderReconnect: vi.fn(async () => undefined),
        shutdownForQuit: vi.fn(async () => ({ reaped: true }))
      }
    })
    readonly owner = new SideChatRuntimeOwner({
      configRoot: temporaryRoot!,
      appVersion: '1',
      relay: this.relay,
      onEvent: vi.fn(),
      recordUsage: this.recordUsage,
      captureTarget: async (selection) => ({
        ...target,
        frameworkId: this.frameworkId,
        ...(this.variant === 'codex-subscription'
          ? { providerId: 'builtin-codex-subscription' }
          : {}),
        model: { kind: 'required', id: selection?.model ?? 'model-a' }
      }),
      resolveTarget: async (target): Promise<ResolvedAgentBackend> => {
        await this.beforeResolve?.()
        const model = target.model.kind === 'required' ? target.model.id : 'model-a'
        const contextWindow = this.modelWindows.get(model)
        const n = ++this.port
        if (this.frameworkId !== 'opencode') {
          const base = {
            ...backend(getAgentFramework(this.frameworkId)),
            contextWindow,
            sessionModel: model,
            contextUsageModel: model,
            restrictedLaunchKey: this.secret
          }
          if (this.variant === 'claude-code') return base
          if (this.variant === 'codex-subscription') {
            return {
              ...base,
              providerId: target.providerId,
              modelRoute: 'codex-responses' as const,
              codexSubscriptionTransport: this.subscriptionTransport,
              codexHistoryReplayDestination: this.destination,
              env: {
                CODEX_HOME: join(temporaryRoot!, 'codex-subscription'),
                CODEX_CONFIG: this.subscriptionConfig
              }
            }
          }
          if (this.frameworkId === 'codex') {
            const responsesTransportLease = bridge()
            this.bridges.push(responsesTransportLease)
            return {
              ...base,
              responsesTransportLease,
              providerContinuityToken: 'bridge-' + n,
              providerConfiguration: {
                providerId: 'openai' as const,
                apiType: 'openai' as const,
                baseUrl: 'http://127.0.0.1:' + n,
                headers: { authorization: 'Bearer ' + n }
              },
              env: { CODEX_CONFIG: JSON.stringify({ port: n }) }
            }
          }
          const providerTransportLease = { setTarget: () => false, release: this.release }
          if (this.frameworkId === 'pi') {
            const agent = join(temporaryRoot!, 'generation-' + n)
            await mkdir(agent)
            await writeFile(join(agent, 'models.json'), '{}')
            return {
              ...base,
              providerTransportLease,
              args: ['--agent-dir', agent, '--session-dir', 'sessions']
            }
          }
          return {
            ...base,
            providerTransportLease,
            authentication: { methodId: 'managed', _meta: { token: String(n) } }
          }
        }
        return {
          ...backend(opencodeFramework, {
            OPENCODE_SERVER_PASSWORD: String(n),
            API_KEY: this.secret
          }),
          ...(this.managedBridge
            ? {
                restrictedLaunchKey: this.secret,
                opencodeConfigFiles: [{ path: 'managed', content: 'http://127.0.0.1:' + n }],
                providerTransportLease: { setTarget: () => true, release: this.release }
              }
            : {}),
          opencodeDesktopPlugin: this.supported ? 'supported' : undefined,
          opencodeMajorVersion: 1,
          contextWindow,
          sessionModel: model,
          contextUsageModel: model,
          args: ['acp', '--port', String(n), '--hostname', '127.0.0.1'],
          opencodeUsageApi: { baseUrl: 'http://127.0.0.1:' + n, authorization: String(n) }
        }
      },
      createRuntime: (options) => this.createRuntime(options) as unknown as SideChatRuntimePort
    })
    readonly start = (
      id: string,
      projectId = 'project'
    ): ReturnType<SideChatRuntimeOwner['start']> =>
      this.owner.start({
        projectId,
        parentSessionId: 'parent-' + id,
        sideSessionId: 'side-chat-' + id,
        text: 'question-' + id
      })
    readonly send = (id: string, model?: string): Promise<void> =>
      this.owner.send({
        sideSessionId: 'side-chat-' + id,
        text: 'next-' + id,
        ...(model ? { modelSelection: { providerId: 'provider-a', model } } : {})
      })
    readonly processAt = (index = 0): ReturnType<SharedChatFixture['createRuntime']> =>
      this.createRuntime.mock.results[index].value as ReturnType<SharedChatFixture['createRuntime']>
    readonly block = (gate: Promise<void>): void => {
      this.blocked = gate
    }
    readonly rotate = (): void => {
      this.secret = 'second'
    }
  }
  async function fixture(
    frameworkId: Framework | 'claude-code' = 'opencode'
  ): Promise<SharedChatFixture> {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'side-chat-shared-'))
    return new SharedChatFixture(frameworkId)
  }

  describe('pooled Side chat idle suspension', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    const idleMs = 10 * 60_000
    it.each([...pooledFrameworks, 'claude-code'] as const)(
      '%s resets the ten-minute idle timer on a completed turn and queues a follow-up during teardown',
      async (framework) => {
        const { owner, start, send, processAt, createRuntime } = await fixture(framework)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        await start('a')
        const first = processAt()
        const gate = deferred<void>()
        first.shutdownForQuit.mockImplementationOnce(async () => {
          await gate.promise
          return { reaped: true }
        })
        await vi.advanceTimersByTimeAsync(idleMs - 1)
        expect(first.shutdownForQuit).not.toHaveBeenCalled()
        await send('a')
        await vi.advanceTimersByTimeAsync(idleMs - 1)
        expect(first.shutdownForQuit).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(first.shutdownForQuit).toHaveBeenCalledOnce()
        expect(owner.parentFor('side-chat-a')).toEqual({
          parentSessionId: 'parent-a',
          projectId: 'project'
        })
        const entries = owner.list().chats[0].entries
        const sending = owner.send({ sideSessionId: 'side-chat-a', text: 'after sleep' })
        await expect(send('a')).rejects.toThrow(/already running/)
        expect(createRuntime).toHaveBeenCalledOnce()
        gate.resolve()
        await sending
        expect(processAt(1).sendPrompt).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            text: 'after sleep',
            historyPreamble: expect.stringContaining('Answer question-a')
          })
        )
        expect(processAt(1).sendPrompt.mock.lastCall?.[0].historyPreamble).toContain(
          'Answer next-a'
        )
        expect(owner.list().chats[0].entries.slice(0, entries.length)).toEqual(entries)
        await owner.shutdown()
        expect(vi.getTimerCount()).toBe(0)
      }
    )

    it.each(['cancel', 'close'] as const)(
      'honors %s while a message waits for idle cleanup',
      async (action) => {
        const { owner, start, send, processAt, createRuntime } = await fixture('open-science-agent')
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        await start('a')
        const gate = deferred<void>()
        processAt().shutdownForQuit.mockImplementationOnce(async () => {
          await gate.promise
          return { reaped: true }
        })
        await vi.advanceTimersByTimeAsync(idleMs)
        const rejected = expect(send('a')).rejects.toThrow(
          action === 'cancel' ? /cancelled/ : /not active/
        )
        await owner[action]({ sideSessionId: 'side-chat-a' })
        gate.resolve()
        await rejected
        expect(createRuntime).toHaveBeenCalledOnce()
        if (action === 'close') expect(owner.parentFor('side-chat-a')).toBeUndefined()
        await owner.shutdown()
      }
    )

    it.each(pooledFrameworks)(
      '%s releases just the idle lease while another turn is still running',
      async (framework) => {
        const { owner, start, send, processAt } = await fixture(framework)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        await start('a')
        await start('b')
        const p = processAt()
        const gate = deferred<void>()
        p.sendPrompt.mockImplementationOnce(async ({ sessionId }) => {
          p.options.callbacks?.onProviderPromptAccepted?.(sessionId)
          await gate.promise
          return { stopReason: 'end_turn' }
        })
        await send('b')
        await vi.advanceTimersByTimeAsync(idleMs + 30_000)
        expect(p.deleteSession).toHaveBeenCalledExactlyOnceWith({ sessionId: 'side-chat-a' })
        expect(p.shutdownForQuit).not.toHaveBeenCalled()
        expect(p.cancelPrompt).not.toHaveBeenCalled()
        gate.resolve()
        await vi.advanceTimersByTimeAsync(idleMs + 1)
        expect(p.shutdownForQuit).toHaveBeenCalledOnce()
        await owner.shutdown()
      }
    )

    it.each([0, 1])('checks the exact replay limit with %i extra characters', async (extra) => {
      const { owner, start, send, processAt } = await fixture('open-science-agent')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await start('a')
      const header = 'Main conversation snapshot:\n'
      const transcript = [
        'Side chat transcript before this follow-up:\nUser: question-a',
        'Assistant: Answer question-a',
        'User: next',
        'Assistant: Answer next'
      ].join('\n\n')
      const main = 'x'.repeat(
        SIDE_CHAT_FALLBACK_HISTORY_LIMIT - header.length - 2 - transcript.length + extra
      )
      await owner.send({ sideSessionId: 'side-chat-a', text: 'next', historyPreamble: main })
      await vi.advanceTimersByTimeAsync(idleMs)
      expect(processAt().shutdownForQuit).toHaveBeenCalledTimes(extra ? 0 : 1)
      if (!extra) {
        await send('a')
        expect(processAt(1).sendPrompt.mock.lastCall?.[0].historyPreamble).toBe(
          header + main + '\n\n' + transcript
        )
      }
      await owner.shutdown()
    })

    it.each(['transcript', 'snapshot'])(
      'keeps the process when the %s would be truncated',
      async (source) => {
        const { owner, start, processAt } = await fixture('open-science-agent')
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        await start('a')
        await owner.send({
          sideSessionId: 'side-chat-a',
          text: source === 'transcript' ? 'x'.repeat(6100) : 'short',
          historyPreamble:
            source === 'snapshot' ? 'y'.repeat(SIDE_CHAT_FALLBACK_HISTORY_LIMIT - 100) : ''
        })
        await vi.advanceTimersByTimeAsync(idleMs * 2)
        expect(processAt().shutdownForQuit).not.toHaveBeenCalled()
        await owner.shutdown()
      }
    )

    it.each(pooledFrameworks)(
      '%s keeps the full Side chat when Main grows during sleep',
      async (framework) => {
        const { owner, start, processAt } = await fixture(framework)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        await start('a')
        await owner.send({ sideSessionId: 'side-chat-a', text: 'x'.repeat(4000) })
        await vi.advanceTimersByTimeAsync(idleMs)
        await owner.send({
          sideSessionId: 'side-chat-a',
          text: 'continue',
          historyPreamble: 'y'.repeat(9000) + 'latest main message'
        })
        const history = processAt(1).sendPrompt.mock.lastCall?.[0].historyPreamble
        expect(history).toContain('latest main message')
        expect(history).toContain('User: question-a')
        expect(history).toContain('Answer ' + 'x'.repeat(4000))
        expect(history!.length).toBeLessThanOrEqual(SIDE_CHAT_FALLBACK_HISTORY_LIMIT)
        await owner.shutdown()
      }
    )

    it.each(['count', 'size'])(
      'skips suspension when tool entry %s exceeds the snapshot limit',
      async (limit) => {
        const { owner, start, processAt } = await fixture('open-science-agent')
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        await start('a')
        const p = processAt()
        for (let i = 0; i < (limit === 'count' ? 1000 : 1); i++) {
          p.options.callbacks?.onEvent?.({
            sessionId: 'side-chat-a',
            kind: 'tool',
            toolCallId: 'tool-' + i,
            title: limit === 'size' ? 'x'.repeat(512_000) : 'tool'
          } as AcpRuntimeEvent)
        }
        await vi.advanceTimersByTimeAsync(idleMs)
        expect(p.shutdownForQuit).not.toHaveBeenCalled()
        await owner.shutdown()
      }
    )

    it('wakes on a new lease and retries a failed idle reap at shutdown', async () => {
      const { owner, start, send, processAt } = await fixture('open-science-agent')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await start('a')
      const first = processAt()
      first.shutdownForQuit.mockResolvedValueOnce({ reaped: false })
      await vi.advanceTimersByTimeAsync(idleMs)
      await send('a')
      expect(processAt(1).sendPrompt.mock.lastCall?.[0].historyPreamble).toContain(
        'Answer question-a'
      )
      await owner.shutdown()
      expect(first.shutdownForQuit).toHaveBeenCalledTimes(2)
      expect(processAt(1).shutdownForQuit).toHaveBeenCalledOnce()
    })

    it('keeps a locked OpenCode profile for cleanup without reusing it on wake', async () => {
      const { owner, start, send, processAt } = await fixture('opencode')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await start('a')
      const original = processAt().options.defaultCwd
      profileRemoval.failPath = original
      try {
        await vi.advanceTimersByTimeAsync(idleMs)
        await send('a')
        const next = processAt(1)
        expect(next.options.defaultCwd).not.toBe(original)
        expect(next.sendPrompt.mock.lastCall?.[0].historyPreamble).toContain('Answer question-a')
        await access(original)
      } finally {
        profileRemoval.failPath = ''
        await owner.shutdown()
      }
      expect(processAt().shutdownForQuit).toHaveBeenCalledOnce()
      await expect(access(original)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it.each(pooledFrameworks)(
      '%s keeps a long transcript live when the context window is unknown',
      async (framework) => {
        const { owner, start, processAt } = await fixture(framework)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        await start('a')
        await owner.send({ sideSessionId: 'side-chat-a', text: 'long'.repeat(2000) })
        await vi.advanceTimersByTimeAsync(idleMs * 2)
        expect(processAt().shutdownForQuit).not.toHaveBeenCalled()
        await owner.shutdown()
      }
    )

    it.each(['pi', 'open-science-agent', 'claude-code'] as const)(
      '%s reserves the next message before suspending even below the legacy character cap',
      async (framework) => {
        const f = await fixture(framework)
        f.modelWindows.set('model-a', 8192)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        await f.start('a')
        await f.owner.send({ sideSessionId: 'side-chat-a', text: '文'.repeat(680) })
        await vi.advanceTimersByTimeAsync(idleMs)
        expect(f.processAt().shutdownForQuit).not.toHaveBeenCalled()
        await f.send('a')
        expect(f.createRuntime).toHaveBeenCalledOnce()
        await f.owner.shutdown()
      }
    )
    it('rejects excess UTF-8 bytes before creating a worker and frees the candidate bridge', async () => {
      const f = await fixture('codex')
      f.modelWindows.set('model-a', 8_192)
      const request = {
        sideSessionId: 'side-chat-a',
        parentSessionId: 'parent',
        projectId: 'project'
      }
      const exact = '文'.repeat(682) + 'ab'
      await expect(f.owner.start({ ...request, text: exact + 'x' })).rejects.toThrow(
        'too long for the selected model'
      )
      expect(f.createRuntime).not.toHaveBeenCalled()
      expect(f.bridges[0].release).toHaveBeenCalledOnce()
      expect(f.owner.list().chats).toEqual([])
      await f.owner.start({ ...request, text: exact })
      expect(f.processAt().sendPrompt.mock.lastCall?.[0].text).toBe(exact)
      await f.owner.shutdown()
    })

    it('keeps the 32k fallback when the window is missing and accepts 128k on a large target', async () => {
      const f = await fixture('opencode')
      const request = {
        sideSessionId: 'side-chat-a',
        parentSessionId: 'parent',
        projectId: 'project'
      }
      await expect(f.owner.start({ ...request, text: 'x'.repeat(32_001) })).rejects.toThrow(
        'window is unknown'
      )
      expect(f.createRuntime).not.toHaveBeenCalled()
      f.modelWindows.set('model-a', 512_000)
      const text = 'x'.repeat(128_000)
      await f.owner.start({ ...request, text })
      expect(f.processAt().sendPrompt.mock.lastCall?.[0].text).toBe(text)
      await f.owner.shutdown()
    })

    it.each(pooledFrameworks)(
      '%s rejects repeated overflows before dispatch, leaving both chats usable',
      async (framework) => {
        const f = await fixture(framework)
        f.modelWindows.set('model-a', 8192).set('smaller', 4096)
        await f.start('a')
        await f.start('b')
        const before = f.owner.list()
        const sideSessionId = 'side-chat-a'
        for (let i = 0; i < 2; i++) {
          await expect(f.owner.send({ sideSessionId, text: 'x'.repeat(2049) })).rejects.toThrow(
            'too long for the selected model'
          )
        }
        await expect(
          f.owner.send({
            sideSessionId,
            text: 'x'.repeat(1025),
            modelSelection: { providerId: 'provider-a', model: 'smaller' }
          })
        ).rejects.toThrow('too long for the selected model')
        expect(f.owner.list()).toEqual(before)
        expect(f.processAt().sendPrompt).toHaveBeenCalledTimes(2)
        expect(f.processAt().deleteSession).not.toHaveBeenCalled()
        await f.send('a')
        await f.send('b')
        expect(f.processAt().sendPrompt).toHaveBeenCalledTimes(4)
        expect(f.createRuntime).toHaveBeenCalledOnce()
        await f.owner.shutdown()
      }
    )

    it('counts existing turns and the new input together before sending or switching', async () => {
      const f = await fixture('opencode')
      f.modelWindows.set('model-a', 8_192).set('medium', 8_192).set('large', 131_072)
      const sideSessionId = 'side-chat-a'
      await f.start('a')
      await f.owner.send({ sideSessionId, text: 'x'.repeat(2048) })
      const before = f.owner.list()
      // Each message fits 25%, but together with both earlier replies they exceed 75%.
      for (const model of [undefined, 'medium']) {
        await expect(
          f.owner.send({
            sideSessionId,
            text: 'y'.repeat(2048),
            ...(model ? { modelSelection: { providerId: 'provider-a', model } } : {})
          })
        ).rejects.toThrow('exceeds the target replay budget')
      }
      expect(f.owner.list()).toEqual(before)
      expect(f.processAt().sendPrompt).toHaveBeenCalledTimes(2)
      expect(f.processAt().shutdownForQuit).not.toHaveBeenCalled()
      await f.send('a')
      await f.send('a', 'large')
      expect(f.processAt(1).sendPrompt.mock.lastCall?.[0].historyPreamble).toContain(
        'Answer next-a'
      )
      await f.owner.shutdown()
    })

    const longTurn = '研究数据'.repeat(1600)
    const longTranscript = [
      'Side chat transcript before this follow-up:\nUser: question-a',
      'Assistant: Answer question-a',
      'User: ' + longTurn,
      'Assistant: Answer ' + longTurn
    ].join('\n\n')

    describe.each(pooledFrameworks)('%s long history', (framework) => {
      const sideSessionId = 'side-chat-a'

      it('replays every turn at the exact byte limit and keeps the latest Main context', async () => {
        const { owner, start, processAt, modelWindows } = await fixture(framework)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const main = 'main'.repeat(30)
        const capacity = Buffer.byteLength(
          'Main conversation snapshot:\n' + main + '\n\n' + longTranscript
        )
        modelWindows.set('model-a', capacity * 2)
        await start('a')
        await owner.send({ sideSessionId, text: longTurn, historyPreamble: main })
        expect(processAt().sendPrompt).toHaveBeenCalledTimes(2)
        expect(processAt().sendPrompt.mock.lastCall?.[0].historyPreamble).toBe(main)
        expect(processAt().createSession).toHaveBeenCalledOnce()
        expect(processAt().resumeSession).not.toHaveBeenCalled()
        expect(processAt().deleteSession).not.toHaveBeenCalled()
        expect(processAt().shutdownForQuit).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(idleMs)
        expect(processAt().shutdownForQuit).toHaveBeenCalledOnce()
        await owner.send({
          sideSessionId,
          text: 'continue',
          historyPreamble: '文'.repeat(300) + 'latest'
        })
        const replay = processAt(1).sendPrompt.mock.lastCall?.[0].historyPreamble ?? ''
        expect(replay).toContain('latest\n\n' + longTranscript)
        expect(replay).not.toContain('\uFFFD')
        expect(Buffer.byteLength(replay) + 'continue'.length).toBeLessThanOrEqual(
          Math.floor(capacity * 1.5)
        )
        await owner.shutdown()
      })

      it('keeps the old lease on overflow and can retry on a larger model', async () => {
        const f = await fixture(framework)
        const { owner, start, send, processAt, modelWindows, createRuntime } = f
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const tooSmall = 2 * (Buffer.byteLength(longTranscript) - 1)
        modelWindows
          .set('model-a', tooSmall)
          .set('small', Math.floor((Buffer.byteLength(longTranscript) * 4) / 3))
          .set('large', 131_072)
        await start('a')
        await owner.send({ sideSessionId, text: longTurn })
        await vi.advanceTimersByTimeAsync(idleMs)
        const before = owner.list()
        await expect(send('a', 'small')).rejects.toThrow('exceeds the target replay budget')
        expect(owner.list()).toEqual(before)
        expect(createRuntime).toHaveBeenCalledOnce()
        expect(processAt().shutdownForQuit).not.toHaveBeenCalled()
        expect(processAt().deleteSession).not.toHaveBeenCalled()
        if (framework === 'codex') {
          expect(f.bridges[1].release).toHaveBeenCalledOnce()
          expect(f.bridges[0].release).not.toHaveBeenCalled()
        }
        await send('a')
        expect(processAt().sendPrompt).toHaveBeenCalledTimes(3)
        await send('a', 'large')
        expect(processAt(1).sendPrompt.mock.lastCall?.[0].historyPreamble).toBe(
          longTranscript + '\n\nUser: next-a\n\nAssistant: Answer next-a'
        )
        await owner.shutdown()
      })

      it('rejects a smaller target while dormant without starting a worker', async () => {
        const { owner, start, send, processAt, modelWindows, createRuntime } =
          await fixture(framework)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        modelWindows.set('model-a', 131_072).set('small', 8192)
        await start('a')
        await owner.send({ sideSessionId, text: longTurn })
        const liveRevision = owner.list().revision
        await vi.advanceTimersByTimeAsync(idleMs)
        expect(processAt().shutdownForQuit).toHaveBeenCalledOnce()
        // Process shutdown precedes asynchronous profile cleanup and dormant registration.
        await vi.waitFor(() => expect(owner.list().revision).toBeGreaterThan(liveRevision))
        const before = owner.list()
        await expect(send('a', 'small')).rejects.toThrow('exceeds the target replay budget')
        expect(owner.list()).toEqual(before)
        expect(createRuntime).toHaveBeenCalledOnce()
        await send('a')
        expect(processAt(1).sendPrompt.mock.lastCall?.[0].historyPreamble).toBe(longTranscript)
        await owner.shutdown()
      })
    })

    it.each([
      ['open-science-agent', 'pi'],
      ['pi', 'open-science-agent'],
      ['opencode', 'open-science-agent'],
      ['codex', 'pi']
    ] as const)(
      'protects full history on a %s to %s reconnect with the same model',
      async (from, to) => {
        const f = await fixture(from)
        const sideSessionId = 'side-chat-a'
        f.modelWindows.set('model-a', 131_072)
        await f.start('a')
        await f.owner.send({ sideSessionId, text: longTurn })
        f.variant = to
        await f.owner.requestProviderReconnect()
        const before = f.owner.list()

        // A framework switch retires the lease even when the model selection is unchanged.
        f.modelWindows.delete('model-a')
        await expect(f.send('a')).rejects.toThrow('exceeds the target replay budget')
        f.modelWindows.set('model-a', 8192)
        await expect(f.send('a')).rejects.toThrow('exceeds the target replay budget')
        expect(f.owner.list()).toEqual(before)
        expect(f.createRuntime).toHaveBeenCalledOnce()
        expect(f.processAt().deleteSession).not.toHaveBeenCalled()

        f.modelWindows.set('model-a', 131_072)
        await f.send('a')
        expect((await f.processAt(1).connected).framework.id).toBe(to)
        expect(f.processAt(1).sendPrompt.mock.lastCall?.[0].historyPreamble).toBe(longTranscript)
        expect(f.owner.parentFor(sideSessionId)).toEqual({
          parentSessionId: 'parent-a',
          projectId: 'project'
        })
        await f.owner.shutdown()
      }
    )

    it('does not tear down the original chat when a model change is cancelled during preflight', async () => {
      const f = await fixture('codex')
      f.modelWindows.set('model-a', 131_072).set('large', 131_072)
      await f.start('a')
      const resolving = deferred<void>()
      const gate = deferred<void>()
      f.beforeResolve = () => {
        resolving.resolve()
        return gate.promise
      }
      const pending = f.send('a', 'large')
      await resolving.promise
      await f.owner.cancel({ sideSessionId: 'side-chat-a' })
      gate.resolve()
      await expect(pending).rejects.toThrow('cancelled')
      expect(f.bridges[1].release).toHaveBeenCalledOnce()
      expect(f.processAt().shutdownForQuit).not.toHaveBeenCalled()
      await f.send('a')
      expect(f.createRuntime).toHaveBeenCalledOnce()
      expect(f.processAt().sendPrompt).toHaveBeenCalledTimes(2)
      await f.owner.shutdown()
    })

    it.each(pooledFrameworks)(
      '%s bounds a saved Main snapshot when switching to an unknown window',
      async (framework) => {
        const f = await fixture(framework)
        f.modelWindows.set('model-a', 131_072)
        const sideSessionId = 'side-chat-a'
        const historyPreamble = '文'.repeat(6000) + 'latest'
        await f.start('a')
        await f.owner.send({ sideSessionId, text: 'second', historyPreamble })
        expect(f.processAt().sendPrompt.mock.lastCall?.[0].historyPreamble).toBe(historyPreamble)

        await f.send('a', 'unknown')
        const replay = f.processAt(1).sendPrompt.mock.lastCall?.[0].historyPreamble ?? ''
        const main = replay
          .split('\n\nSide chat transcript')[0]
          .replace('Main conversation snapshot:\n', '')
        expect(Buffer.byteLength(main)).toBe(SIDE_CHAT_FALLBACK_HISTORY_LIMIT)
        expect(historyPreamble.endsWith(main)).toBe(true)
        expect(replay).toContain('User: question-a\n\nAssistant: Answer question-a')
        expect(replay).toContain('User: second\n\nAssistant: Answer second')

        await f.owner.send({ sideSessionId, text: 'continue', historyPreamble })
        expect(f.processAt(1).sendPrompt.mock.lastCall?.[0].historyPreamble).toBe(main)
        await f.owner.shutdown()
      }
    )

    it('shrinks Main first on switch and rejects unknown long replay windows', async () => {
      const f = await fixture('opencode')
      f.modelWindows.set('model-a', 131_072).set('medium', 20_000)
      await f.start('a')
      await f.owner.send({ sideSessionId: 'side-chat-a', text: 'x'.repeat(6500) })
      await expect(f.send('a', 'unknown')).rejects.toThrow('exceeds the target replay budget')
      expect(f.processAt().shutdownForQuit).not.toHaveBeenCalled()
      await f.owner.send({
        sideSessionId: 'side-chat-a',
        text: 's'.repeat(1000),
        historyPreamble: '文'.repeat(2000) + 'latest',
        modelSelection: { providerId: 'provider-a', model: 'medium' }
      })
      const replay = f.processAt(1).sendPrompt.mock.lastCall?.[0].historyPreamble ?? ''
      expect(replay).toContain('User: question-a')
      expect(replay).toContain('Assistant: Answer ' + 'x'.repeat(6500))
      expect(replay).toContain('latest')
      expect(replay).not.toContain('\uFFFD')
      expect(Buffer.byteLength(replay) + 1000).toBeLessThanOrEqual(15_000)
      await f.owner.shutdown()
    })

    it.each(pooledFrameworks)(
      '%s keeps 32k prompts and larger replies intact through idle and model changes',
      async (framework) => {
        const f = await fixture(framework)
        f.modelWindows.set('model-a', 262_144).set('large', 262_144)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const sideSessionId = 'side-chat-a'
        const text = 'x'.repeat(32_000)
        await f.owner.start({
          sideSessionId,
          parentSessionId: 'parent',
          projectId: 'project',
          text
        })
        await vi.advanceTimersByTimeAsync(idleMs)
        expect(f.processAt().shutdownForQuit).toHaveBeenCalledOnce()
        await f.send('a')
        const transcript = 'User: ' + text + '\n\nAssistant: Answer ' + text
        expect(f.processAt(1).sendPrompt.mock.lastCall?.[0].historyPreamble).toContain(transcript)
        await f.send('a', 'large')
        expect(f.processAt(2).sendPrompt.mock.lastCall?.[0].historyPreamble).toContain(transcript)
        await f.owner.send({ sideSessionId, text })
        expect(f.processAt(2).sendPrompt.mock.lastCall?.[0].text).toBe(text)
        await f.owner.shutdown()
      }
    )

    it('sizes the Main snapshot using the selected model on start and switch', async () => {
      const f = await fixture('opencode')
      f.modelWindows.set('model-a', 131_072).set('medium', 32_768)
      const mainText = '研究'.repeat(4000)
      const command = createSideChatCommandOwner(f.owner, {
        withParentAvailable: async (_id, operation) => operation(),
        loadParentSession: async () =>
          ({ messages: [{ role: 'user', content: mainText }] }) as never,
        hasLiveParentSession: () => true
      })
      const sideSessionId = 'side-chat-a'
      await command.start({
        sideSessionId,
        parentSessionId: 'parent',
        projectId: 'project',
        text: 'first'
      })
      expect(f.processAt().sendPrompt.mock.lastCall?.[0].historyPreamble).toContain(mainText)
      await command.send({
        sideSessionId,
        text: 'second',
        modelSelection: { providerId: 'provider-a', model: 'medium' }
      })
      const replay = f.processAt(1).sendPrompt.mock.lastCall?.[0].historyPreamble ?? ''
      expect(replay).toContain('研究')
      expect(replay).toContain('User: first\n\nAssistant: Answer first')
      expect(Buffer.byteLength(replay)).toBeLessThanOrEqual(16_384)
      await command.send({ sideSessionId, text: 'third' })
      const main = f.processAt(1).sendPrompt.mock.lastCall?.[0].historyPreamble ?? ''
      expect(main).toContain('研究')
      expect(Buffer.byteLength(main)).toBeLessThanOrEqual(Math.floor(32_768 / 5))
      await f.owner.shutdown()
    })

    it('keeps the live chat when an assistant response exceeds the total snapshot limit', async () => {
      const f = await fixture('opencode')
      f.modelWindows.set('model-a', 2_000_000).set('large', 2_000_000)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await f.start('a')
      f.processAt().options.callbacks?.onEvent?.({
        sessionId: 'side-chat-a',
        kind: 'message',
        role: 'assistant',
        id: 'oversized',
        text: 'x'.repeat(SIDE_CHAT_TRANSCRIPT_JSON_LIMIT)
      } as AcpRuntimeEvent)
      await vi.advanceTimersByTimeAsync(idleMs)
      await expect(f.send('a', 'large')).rejects.toThrow('snapshot limit')
      expect(f.processAt().shutdownForQuit).not.toHaveBeenCalled()
      await f.send('a')
      expect(f.createRuntime).toHaveBeenCalledOnce()
      await f.owner.shutdown()
    })

    it('reaps a failed Claude worker before reusing its private profile on wake', async () => {
      const { owner, start, send, processAt } = await fixture('claude-code')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await start('a')
      processAt().shutdownForQuit.mockResolvedValueOnce({ reaped: false })
      await vi.advanceTimersByTimeAsync(idleMs)
      await send('a')
      expect(processAt().shutdownForQuit).toHaveBeenCalledTimes(2)
      expect(processAt(1).resumeSession).toHaveBeenCalledWith(
        expect.objectContaining({
          providerSessionId: 'provider-side-chat-a'
        })
      )
      await owner.shutdown()
    })
  })

  it('releases the unused bridge and keeps a rotated upstream credential separate', async () => {
    const f = await fixture()
    f.managedBridge = true
    await Promise.all([f.start('a'), f.start('b')])
    expect(f.createRuntime).toHaveBeenCalledOnce()
    expect(f.release).toHaveBeenCalledOnce()
    f.rotate()
    await f.start('c')
    expect(f.createRuntime).toHaveBeenCalledTimes(2)
    await f.owner.shutdown()
  })

  it('uses independent restricted profiles when the provider version is not certified', async () => {
    const f = await fixture()
    f.supported = false
    await Promise.all([f.start('a'), f.start('b')])
    expect(f.createRuntime).toHaveBeenCalledTimes(2)
    const profiles = await Promise.all([f.processAt().connected, f.processAt(1).connected])
    expect(profiles[0].env.XDG_DATA_HOME).not.toBe(profiles[1].env.XDG_DATA_HOME)
    await f.owner.shutdown()
  })

  it('registers each Codex sender on the live bridge and only removes the closing sender', async () => {
    const { start, owner, bridges, send } = await fixture('codex')
    await start('a')
    await start('b')
    const [live, unused] = bridges
    expect(unused.release).toHaveBeenCalledOnce()
    expect(unused.registerHostMessageSession).not.toHaveBeenCalled()
    for (const id of ['a', 'b']) {
      expect(live.registerHostMessageSession).toHaveBeenCalledWith(
        'provider-side-chat-' + id,
        expect.any(Array),
        { failClosedUnknownKeys: true }
      )
    }
    await owner.closeForParent('parent-a')
    await vi.waitFor(() =>
      expect(live.unregisterHostMessageSession).toHaveBeenCalledExactlyOnceWith(
        'provider-side-chat-a'
      )
    )
    await send('b')
    await owner.shutdown()
    expect(live.unregisterHostMessageSession).toHaveBeenCalledWith('provider-side-chat-b')
  })

  it('separates native subscriptions by account, transport and native configuration', async () => {
    const f = await fixture('codex-subscription')
    await f.start('a')
    await f.start('b')
    expect(f.createRuntime).toHaveBeenCalledOnce()
    expect(f.bridges).toHaveLength(0)
    f.destination = 'account-b'
    await f.start('c')
    f.subscriptionTransport = 'websocket'
    await f.start('d')
    f.subscriptionConfig = JSON.stringify({ model_context_window: 32000 })
    await f.start('e')
    expect(f.createRuntime).toHaveBeenCalledTimes(4)
    await f.send('a')
    expect(f.processAt().sendPrompt.mock.lastCall?.[0].sessionId).toBe('side-chat-a')
    await f.owner.shutdown()
  })

  it('never treats an unbound or mixed subscription as a native shared connection', () => {
    const native: ResolvedAgentBackend = {
      ...backend(codexFramework),
      providerId: 'builtin-codex-subscription',
      modelRoute: 'codex-responses',
      codexSubscriptionTransport: 'auto',
      codexHistoryReplayDestination: 'account-a',
      restrictedLaunchKey: 'configuration'
    }
    expect(canShareSideChat(native)).toBe(true)
    expect(canShareSideChat({ ...native, restrictedLaunchKey: undefined })).toBe(false)
    expect(canShareSideChat({ ...native, codexHistoryReplayDestination: undefined })).toBe(false)
    expect(canShareSideChat({ ...native, responsesTransportLease: bridge() })).toBe(false)
    expect(canShareSideChat({ ...native, providerId: 'provider-a' })).toBe(false)
  })

  it('keeps unverified transports, Claude and CodeBuddy dedicated', () => {
    for (const id of pooledFrameworks)
      expect(
        canShareSideChat(backend(getAgentFramework(id === 'codex-subscription' ? 'codex' : id)))
      ).toBe(false)
    for (const framework of [codeBuddyFramework, claudeCodeFramework]) {
      expect(
        canShareSideChat({
          ...backend(framework),
          restrictedLaunchKey: 'same',
          providerTransportLease: { setTarget: () => true, release: vi.fn() }
        })
      ).toBe(false)
    }
    expect(
      canShareSideChat({
        ...backend(codexFramework),
        restrictedLaunchKey: 'same',
        responsesTransportLease: { ...bridge(), unregisterHostMessageSession: undefined }
      })
    ).toBe(false)
  })

  describe.each(pooledFrameworks)('%s', (frameworkId) => {
    it('pins a single launch across concurrent starts, and routes messages and usage by the current binding', async () => {
      const { owner, start, createRuntime, processAt, block, relay, recordUsage } =
        await fixture(frameworkId)
      const gate = deferred<void>()
      block(gate.promise)
      const starts = Promise.all([start('a'), start('b')])
      await vi.waitFor(() => expect(processAt().createSession).toHaveBeenCalledTimes(2))
      expect(createRuntime).toHaveBeenCalledOnce()
      gate.resolve()
      await starts
      const p = processAt()
      expect(p.createSession.mock.calls[0][0].cwd).not.toBe(p.createSession.mock.calls[1][0].cwd)
      const send = p.options.sideChat!.sendMessage
      await Promise.all(
        ['a', 'b'].map((id) =>
          send('route-side-chat-' + id, { target: 'main', text: 'note-' + id })
        )
      )
      for (const id of ['a', 'b']) {
        expect(relay.claim('parent-' + id)?.messages.map((m) => m.text)).toEqual(['note-' + id])
        const chat = owner.list().chats.find((c) => c.sideSessionId === 'side-chat-' + id)
        expect(JSON.stringify(chat?.entries)).toContain('Answer question-' + id)
        expect(JSON.stringify(chat?.entries)).not.toContain(
          'Answer question-' + (id === 'a' ? 'b' : 'a')
        )
      }
      await p.options.auxiliaryUsage!.record({ sessionId: 'side-chat-b' } as never)
      expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'parent-b' }))
      await owner.closeForParent('parent-a')
      expect(p.shutdownForQuit).not.toHaveBeenCalled()
      await expect(send('route-side-chat-a', { target: 'main', text: 'late' })).rejects.toThrow()
      await owner.shutdown()
      expect(p.shutdownForQuit).toHaveBeenCalledOnce()
      await expect(access(p.options.defaultCwd)).rejects.toThrow()
    })

    it('keeps an admitted sibling usable when another Session fails during startup', async () => {
      const { owner, start, send, processAt } = await fixture(frameworkId)
      await start('a')
      const p = processAt()
      p.createSession.mockRejectedValueOnce(new Error('creation failed'))
      await expect(start('b')).rejects.toThrow('creation failed')
      expect(p.shutdownForQuit).not.toHaveBeenCalled()
      await send('a')
      await owner.shutdown()
      expect(p.shutdownForQuit).toHaveBeenCalledOnce()
    })

    it('waits for an outstanding Session release before reaping the last lease', async () => {
      const { owner, start, processAt } = await fixture(frameworkId)
      await Promise.all([start('a'), start('b')])
      const p = processAt()
      const barrier = deferred<void>()
      p.deleteSession.mockImplementationOnce(async () => {
        await barrier.promise
        return {} as AcpStateSnapshot
      })
      const stop = owner.suspendAll()
      await vi.waitFor(() => expect(p.deleteSession).toHaveBeenCalled())
      expect(p.shutdownForQuit).not.toHaveBeenCalled()
      barrier.resolve()
      await stop
      expect(p.shutdownForQuit).toHaveBeenCalledOnce()
    })

    it('separates projects and changed launch credentials even with identical models', async () => {
      const { owner, start, createRuntime, rotate } = await fixture(frameworkId)
      await start('a')
      await start('b', 'other')
      rotate()
      await start('c')
      expect(createRuntime).toHaveBeenCalledTimes(3)
      await owner.shutdown()
    })

    it('moves only the edited chat to another model and replays only its own transcript', async () => {
      const { owner, start, send, processAt, createRuntime } = await fixture(frameworkId)
      await Promise.all([start('a'), start('b')])
      await send('a', 'model-b')
      await send('b')
      expect(createRuntime).toHaveBeenCalledTimes(2)
      expect(processAt().shutdownForQuit).not.toHaveBeenCalled()
      expect(processAt().sendPrompt.mock.lastCall?.[0].sessionId).toBe('side-chat-b')
      expect((await processAt(1).connected).sessionModel).toBe('model-b')
      const history = processAt(1).sendPrompt.mock.lastCall?.[0].historyPreamble
      expect(history).toContain('Answer question-a')
      expect(history).not.toContain('question-b')
      await owner.shutdown()
      expect(processAt().shutdownForQuit).toHaveBeenCalledOnce()
      expect(processAt(1).shutdownForQuit).toHaveBeenCalledOnce()
    })

    it.each(['suspend', 'crash', 'reconnect'])(
      'reattaches siblings once after %s and rejects obsolete senders',
      async (mode) => {
        const { owner, start, send, processAt, createRuntime } = await fixture(frameworkId)
        await Promise.all([start('a'), start('b')])
        const old = processAt()
        if (mode === 'crash') {
          old.options.callbacks?.onStateChanged?.({ status: 'error' } as never)
          old.options.callbacks?.onStateChanged?.({ status: 'closed' } as never)
          await vi.waitFor(() =>
            expect(owner.list().chats.filter((c) => c.notice === 'connection-ended')).toHaveLength(
              2
            )
          )
        } else if (mode === 'suspend') await owner.suspendAll()
        else await owner.requestProviderReconnect()
        await Promise.all([send('a'), send('b')])
        expect(createRuntime).toHaveBeenCalledTimes(2)
        expect(old.shutdownForQuit).toHaveBeenCalledOnce()
        expect(processAt(1).resumeSession).toHaveBeenCalledTimes(2)
        for (const [request] of processAt(1).sendPrompt.mock.calls) {
          expect(request.historyPreamble).toContain('Answer question-' + request.sessionId.at(-1))
        }
        await expect(
          old.options.sideChat!.sendMessage('route-side-chat-a', { target: 'main', text: 'late' })
        ).rejects.toThrow()
        await owner.shutdown()
        expect(processAt(1).shutdownForQuit).toHaveBeenCalledOnce()
      }
    )

    it('drains unfinished starts on exit before reaping the shared process', async () => {
      const { owner, start, block, processAt } = await fixture(frameworkId)
      const gate = deferred<void>()
      block(gate.promise)
      const starts = Promise.allSettled([start('a'), start('b')])
      await vi.waitFor(() => expect(processAt().createSession).toHaveBeenCalledTimes(2))
      const quitting = owner.shutdown()
      await flushImmediate()
      expect(processAt().shutdownForQuit).not.toHaveBeenCalled()
      gate.resolve()
      await quitting
      expect((await starts).every((s) => s.status === 'rejected')).toBe(true)
      expect(processAt().shutdownForQuit).toHaveBeenCalledOnce()
      await expect(start('c')).rejects.toThrow('shutting down')
    })
    it('does not report a failed reap as success or remove its profile before retry', async () => {
      const { owner, start, processAt } = await fixture(frameworkId)
      await start('a')
      const p = processAt()
      // The mock does not spawn the harness that normally creates the session directory.
      await mkdir(p.options.defaultCwd, { recursive: true })
      p.shutdownForQuit.mockResolvedValueOnce({ reaped: false })
      await expect(owner.shutdown()).rejects.toThrow()
      await access(p.options.defaultCwd)
      await owner.shutdown()
      expect(p.shutdownForQuit).toHaveBeenCalledTimes(2)
      await expect(access(p.options.defaultCwd)).rejects.toThrow()
    })
  })
})
