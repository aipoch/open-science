import { codeBuddyProfileDir } from '../settings/codebuddy-session-profile'
import {
  sharedCodeBuddySiteMatches,
  codeBuddyAccountEnvironment,
  codeBuddyHostEnvironment
} from '../settings/codebuddy-profile'
import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio
} from 'node:child_process'
import { copyFile, cp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import * as acp from '@agentclientprotocol/sdk'

import { DEFAULT_MODE_ID, resolveBrokerDefaultProfile } from '../acp/permission-profile-controller'
import {
  resolveChatCompletionsUrl,
  resolveChatCompletionsBaseUrl
} from '@aipoch/providers/protocol'
import type { ResolvedProvider } from '../settings/provider-env'
import { augmentedPathEnv } from '../settings/shell-path'
import { narrowSkillRuntimeAcpServers } from '../skills/runtime-mcp-config'
import { OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION } from '../skills/runtime-mcp-constants'
import { isProductionDelegatedWorkFramework } from '../delegation/production-readiness'
import { renderAppMcpToolReferences } from './app-mcp-names'
import type {
  AgentFramework,
  AgentModelConfig,
  AgentSpawnInput,
  ModelConfigContext,
  ResolvedAgentBackend,
  SessionSetup,
  SessionSetupContext
} from './types'

type SpawnProcess = (
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio & { stdio: 'pipe' }
) => ChildProcessWithoutNullStreams

type CodeBuddyFrameworkDeps = {
  platform?: NodeJS.Platform
  sourceEnv?: NodeJS.ProcessEnv
  spawnProcess?: SpawnProcess
}

const recordValue = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

// Keep the native capability surface deliberately narrow. Agent, Skill, Workflow, TaskOutput,
// TaskStop, WebFetch, and WebSearch stay absent so native capabilities cannot bypass Open-Science's
// lifecycle, Skill routing, Connector ownership, and permission owners.
// Glob/Grep bypass the app's scope checks; discovery uses the Notebook Shell instead.
const CODEBUDDY_LOCAL_TOOLS = ['Read', 'Write', 'Edit']
const CODEBUDDY_CLEANUP_PERIOD_DAYS = 7
const CODEBUDDY_NETWORK_DENY_RULES = [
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
  'Bash(git submodule:*)'
] as const

export const codeBuddyStorageDir = (storageRoot: string): string => join(storageRoot, 'codebuddy')

export const isolateCodeBuddyEnvironment = async (
  backend: ResolvedAgentBackend,
  configDir: string,
  allowSubscription = false
): Promise<Record<string, string>> => {
  const env = backend.env
  const sourceConfigDir = env.CODEBUDDY_CONFIG_DIR
  if (backend.modelRoute === 'codebuddy-subscription') {
    if (!allowSubscription) throw new Error('This task does not support CodeBuddy subscriptions.')
    if (backend.codeBuddySharedSite && !sharedCodeBuddySiteMatches(backend.codeBuddySharedSite))
      throw new Error('Sign in to the selected site in CodeBuddy CLI.')
    // The CLI finds credentials through HOME/platform data. Sessions, logs and caches stay local.
    const site = env.CODEBUDDY_INTERNET_ENVIRONMENT
    if (!sourceConfigDir || (site !== 'internal' && site !== 'external'))
      throw new Error('CodeBuddy subscription profile is unavailable.')
    const target = join(configDir, site)
    await mkdir(target, { recursive: true, mode: 0o700 })
    await copyFile(join(sourceConfigDir, 'settings.json'), join(target, 'settings.json'))
    return { ...env, CODEBUDDY_CONFIG_DIR: target }
  }
  if (sourceConfigDir && sourceConfigDir !== configDir) {
    await cp(sourceConfigDir, configDir, {
      recursive: true,
      filter: (path) => path !== join(sourceConfigDir, 'session-profiles')
    })
  } else {
    await mkdir(configDir, { recursive: true })
  }
  return { ...env, CODEBUDDY_CONFIG_DIR: configDir }
}

export const createCodeBuddyFramework = ({
  platform = process.platform,
  sourceEnv = process.env,
  spawnProcess = spawn as SpawnProcess
}: CodeBuddyFrameworkDeps = {}): AgentFramework => ({
  id: 'codebuddy',
  displayName: 'CodeBuddy',
  contextCompaction: { kind: 'native-command', command: '/compact', triggerAtPercent: 90 },
  supportsSkills: false,
  supportsDelegatedWork: isProductionDelegatedWorkFramework('codebuddy'),
  acceptsStdioMcp: true,
  supportsLiveEffortChange: true,
  adaptSessionEffort: (effort) =>
    effort === 'none' ? 'disabled' : effort === 'default' ? 'enabled' : effort,
  supportedApiTypes: ['chat-completions'],
  serializesProviderPrompts: true,

  spawn(input: AgentSpawnInput): ChildProcessWithoutNullStreams {
    const needsShell = platform === 'win32' && /\.(cmd|bat)$/i.test(input.executablePath)
    const args = ['--acp', ...input.args].map((arg) => (needsShell && arg === '' ? '""' : arg))
    return (input.spawnProcess ?? spawnProcess)(
      needsShell ? `"${input.executablePath}"` : input.executablePath,
      args,
      {
        env: {
          ...(input.env.CODEBUDDY_INTERNET_ENVIRONMENT && input.env.USERPROFILE
            ? codeBuddyHostEnvironment(sourceEnv)
            : augmentedPathEnv(sourceEnv)),
          ...input.env
        },
        stdio: 'pipe',
        windowsHide: true,
        shell: needsShell
      }
    )
  },

  async prepareDelegatedSpawn(
    backend: ResolvedAgentBackend,
    runtimeHome: string
  ): Promise<AgentSpawnInput> {
    const env = await isolateCodeBuddyEnvironment(backend, join(runtimeHome, 'codebuddy'), true)
    const args = [...(backend.args ?? [])]
    const promptFlag = args.indexOf('--system-prompt-file')
    if (backend.modelRoute === 'codebuddy-subscription' && promptFlag !== -1) {
      const target = join(env.CODEBUDDY_CONFIG_DIR!, 'system-prompt.md')
      if (!backend.persistentSystemPrompt)
        throw new Error('CodeBuddy system prompt is unavailable.')
      await writeFile(target, backend.persistentSystemPrompt, { mode: 0o600 })
      args[promptFlag + 1] = target
    }
    return {
      executablePath: backend.executablePath,
      args,
      env,
      proxyEnvironmentMode: backend.proxyEnvironmentMode
    }
  },

  async beforePromptDispatch({
    codeBuddySharedSite,
    connection,
    providerSessionId,
    cwd,
    mcpServers,
    sessionModel,
    skillRuntimeAllowlist
  }): Promise<void> {
    if (codeBuddySharedSite && !sharedCodeBuddySiteMatches(codeBuddySharedSite))
      throw new Error('Sign in to the selected site in CodeBuddy CLI.')
    await connection.agent.request(acp.methods.agent.session.resume, {
      sessionId: providerSessionId,
      cwd,
      mcpServers: narrowSkillRuntimeAcpServers(mcpServers, skillRuntimeAllowlist)
    })
    if (sessionModel) {
      await connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: providerSessionId,
        configId: 'model',
        value: sessionModel
      })
    }
  },

  prepareModelConfig(
    provider: ResolvedProvider,
    ctx: ModelConfigContext & { codeBuddyReviewerProfile?: string }
  ): AgentModelConfig {
    const baseUrl = resolveChatCompletionsBaseUrl(provider)
    const chatCompletionsUrl = resolveChatCompletionsUrl(provider)
    const account =
      provider.type === 'codebuddy-subscription' && provider.codeBuddySite
        ? codeBuddyAccountEnvironment(
            ctx.storageRoot,
            provider.codeBuddySite,
            provider.codeBuddyAuthMode
          )
        : undefined
    if (
      provider.codeBuddyAuthMode === 'shared' &&
      provider.codeBuddySite &&
      !sharedCodeBuddySiteMatches(provider.codeBuddySite)
    ) {
      throw new Error('Sign in to the selected site in CodeBuddy CLI.')
    }
    if (!account && (!baseUrl || !chatCompletionsUrl || !provider.key || !provider.model)) {
      throw new Error('CodeBuddy requires an OpenAI-compatible base URL, API key, and model.')
    }

    // A private config directory keeps subscription authentication in the account's HOME.
    const configDir = ctx.codeBuddySession
      ? join(
          codeBuddyProfileDir(
            ctx.storageRoot,
            ctx.codeBuddySession.projectId,
            ctx.codeBuddySession.sessionId
          ),
          account?.CODEBUDDY_INTERNET_ENVIRONMENT ?? 'api'
        )
      : (ctx.codeBuddyReviewerProfile ??
        account?.CODEBUDDY_CONFIG_DIR ??
        codeBuddyStorageDir(ctx.storageRoot))
    const persistentSystemPrompt = ctx.systemPromptAppends
      ?.filter((append): append is string => Boolean(append))
      .map((append) => renderAppMcpToolReferences('codebuddy', append))
      .join('\n\n')
    const systemPromptPath = join(configDir, 'system-prompt.md')
    const maxInputTokens = provider.maxInputTokens ?? provider.contextWindow
    const modelConfig = {
      id: provider.model,
      name: provider.model,
      vendor: provider.vendorId ?? 'OpenAI-compatible',
      apiKey: '${CODEBUDDY_API_KEY}',
      ...(maxInputTokens ? { maxInputTokens } : {}),
      ...(provider.maxOutputTokens ? { maxOutputTokens: provider.maxOutputTokens } : {}),
      url: '${OPEN_SCIENCE_CODEBUDDY_CHAT_COMPLETIONS_URL}',
      supportsToolCall: true,
      supportsImages: provider.supportsImageInput === true,
      supportsReasoning: Boolean(ctx.reasoningEfforts?.length)
    }
    return {
      env: {
        ...(account ?? {
          CODEBUDDY_API_KEY: provider.key!,
          CODEBUDDY_BASE_URL: baseUrl!,
          CODEBUDDY_MODEL: provider.model!,
          OPEN_SCIENCE_CODEBUDDY_CHAT_COMPLETIONS_URL: chatCompletionsUrl!
        }),
        CODEBUDDY_CONFIG_DIR: configDir,
        // CodeBuddy can advertise a previous model from its product cache after a cold retarget.
        ...((ctx.codeBuddySession || ctx.codeBuddyReviewerProfile) && !account
          ? { CODEBUDDY_DISABLE_PRODUCT_CACHE: '1' }
          : {}),
        CODEBUDDY_SKIP_BUILTIN_MARKETPLACE: '1',
        CODEBUDDY_DISABLE_HOT_RELOAD: '1',
        CODEBUDDY_DISABLE_AUTO_MEMORY: '1',
        CODEBUDDY_CODE_DISABLE_AUTO_MEMORY: '1',
        CODEBUDDY_DISABLE_FORK_SUBAGENT: '1',
        CODEBUDDY_DISABLE_BACKGROUND_TASKS: '1',
        CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: '1',
        // Desktop owns Session details. Skip CodeBuddy's terminal title and periodic
        // session-list summary requests without disabling transcript storage or compaction.
        CODEBUDDY_CODE_DISABLE_TERMINAL_TITLE: '1',
        CODEBUDDY_CODE_DISABLE_SESSION_SUMMARY: '1',
        CODEBUDDY_DEFER_TOOL_LOADING: '0',
        CODEBUDDY_SKIP_GIT_BASH_CHECK: '1',
        DISABLE_AUTOUPDATER: '1',
        DISABLE_TELEMETRY: '1',
        DISABLE_ERROR_REPORTING: '1',
        NO_BROWSER: '1'
      },
      configFiles: [
        ...(account
          ? []
          : [
              {
                path: join(configDir, 'models.json'),
                mode: 0o600,
                content: `${JSON.stringify(
                  { models: [modelConfig], availableModels: [provider.model] },
                  null,
                  2
                )}\n`
              }
            ]),
        {
          path: join(configDir, 'settings.json'),
          mode: 0o600,
          content: `${JSON.stringify(
            {
              cleanupPeriodDays: CODEBUDDY_CLEANUP_PERIOD_DAYS,
              autoCompactEnabled: false,
              permissions: { deny: ['WebFetch', 'WebSearch'] },
              sandbox: {
                enabled: platform !== 'win32',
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
        ...(persistentSystemPrompt
          ? [{ path: systemPromptPath, mode: 0o600, content: persistentSystemPrompt }]
          : [])
      ],
      args: [
        ...(ctx.codeBuddySession && !ctx.codeBuddySession.providerSessionId
          ? ['--session-id', ctx.codeBuddySession.sessionId]
          : []),
        '--strict-mcp-config',
        '--setting-sources',
        'user',
        '--permission-mode',
        DEFAULT_MODE_ID,
        '--tools',
        // Shell execution stays on the app-owned Notebook tool so Python/R requests follow its
        // kernel-routing contract instead of CodeBuddy's prefix-bypassable native Bash rules.
        CODEBUDDY_LOCAL_TOOLS.join(','),
        '--disallowedTools',
        ...CODEBUDDY_NETWORK_DENY_RULES,
        ...(persistentSystemPrompt ? ['--system-prompt-file', systemPromptPath] : [])
      ],
      sessionModel: provider.model,
      ...(persistentSystemPrompt ? { persistentSystemPrompt } : {})
    }
  },

  buildSessionSetup(ctx: SessionSetupContext): SessionSetup {
    const sessionOptions = { ...(ctx.sessionOptions ?? {}) }
    const skillRuntime = recordValue(sessionOptions[OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION])
    const externalRetrievalGuidance =
      'Open-Science owns external-data routing for CodeBuddy. Do not use WebFetch, WebSearch, or direct HTTP (including curl or wget from Bash or PowerShell) as a fallback for missing or failed Skill/Connector routing. If no routed Skill or Connector is available, report that external retrieval is unavailable.'
    const skillProjectionAvailable =
      ctx.skillRuntimeScope !== undefined &&
      (ctx.skillRuntimeScope === 'all' || ctx.skillRuntimeScope.length > 0) &&
      typeof skillRuntime.root === 'string'
    const skillLoaderGuidance = skillProjectionAvailable
      ? 'Open-Science pre-routes and loads required Skill documents into the current turn before CodeBuddy runs. Follow only that current route; do not call `mcp__skills__load_skill`, use Notebook `host.skills` for Skill routing, guess Connector names or methods, or replace a routed Connector with WebFetch, WebSearch, or direct HTTP.'
      : undefined
    const promptPrefix = [
      ...ctx.systemPromptAppends,
      ctx.toolLess ? undefined : externalRetrievalGuidance,
      skillLoaderGuidance,
      ...(ctx.turnPromptReminders ?? [])
    ]
      .filter((append): append is string => Boolean(append))
      .map((append) => renderAppMcpToolReferences('codebuddy', append))
      .join('\n\n')
    return { ...(promptPrefix ? { promptPrefix } : {}) }
  },

  mapPermissionProfile: resolveBrokerDefaultProfile
})

export const codeBuddyFramework = createCodeBuddyFramework()
