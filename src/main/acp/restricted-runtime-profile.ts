import { HARNESS_ACP_ARG } from '../harness-acp/config'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import type { ResolvedAgentBackend } from '../agent-framework'
import { isolateCodeBuddyEnvironment } from '../agent-framework/codebuddy'
import { isolatePiProfile } from '../agent-framework/pi'
import { CODEX_SUBSCRIPTION_PROVIDER_ID } from '../../shared/settings-runtime'
import { prepareCodexRuntimeHomeAuthentication } from '../settings/codex-auth'
import { OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION } from '../skills/runtime-mcp-constants'

type RestrictedRuntimeProfile = Readonly<{
  allowCodeBuddySubscription?: boolean
  taskOnly?: boolean
  agentName: string
  description: string
  systemPrompt: string
  openCodePermissions: Readonly<Record<string, 'allow' | 'deny'>>
  disableOpenCodeAutoTitle?: boolean
  steps?: number
  persistSession?: boolean
}>

export function createTemporaryReviewerProfile(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'open-science-reviewer-profile-'))
}

// Match fs.rm's transient failures, but apply the backoff once to the entire
// profile. Recursive maxRetries can repeat it at each level of a locked tree.
const retryableRemovalErrors = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM'])

export async function removeRuntimeProfile(path: string, maxRetries: number): Promise<void> {
  for (let retries = 0; ; retries++) {
    try {
      await rm(path, { recursive: true, force: true })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (retries >= maxRetries || !code || !retryableRemovalErrors.has(code)) throw error
      await delay(100 * (retries + 1))
    }
  }
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

// Keep this denylist aligned with the built-in tool features of every supported native Codex
// version. The runtime's permission and tool-event guards remain the second fail-closed boundary.
const RESTRICTED_CODEX_FEATURES = Object.freeze({
  multi_agent: false,
  multi_agent_v2: false,
  shell_tool: false,
  code_mode: false,
  code_mode_host: false,
  code_mode_only: false,
  apply_patch_freeform: false,
  apps: false,
  enable_mcp_apps: false,
  browser_use: false,
  browser_use_external: false,
  browser_use_full_cdp_access: false,
  computer_use: false,
  image_generation: false,
  workspace_dependencies: false,
  goals: false,
  tool_suggest: false,
  request_permissions_tool: false,
  enable_fanout: false,
  default_mode_request_user_input: false,
  plugin_sharing: false
})

const removeSkillRuntimeCapability = (
  source: Readonly<Record<string, unknown>> | undefined
): Record<string, unknown> => {
  const sessionOptions = { ...source }
  const runtime = record(sessionOptions[OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION])
  delete sessionOptions[OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION]
  if (typeof runtime.root !== 'string') return sessionOptions

  const withoutRuntimeRoot = (value: unknown): unknown[] | undefined => {
    if (!Array.isArray(value)) return undefined
    const filtered = value.filter((entry) => entry !== runtime.root)
    return filtered.length > 0 ? filtered : undefined
  }
  const additionalDirectories = withoutRuntimeRoot(sessionOptions.additionalDirectories)
  if (additionalDirectories) sessionOptions.additionalDirectories = additionalDirectories
  else delete sessionOptions.additionalDirectories

  const sandbox = { ...record(sessionOptions.sandbox) }
  const filesystem = { ...record(sandbox.filesystem) }
  for (const key of ['allowRead', 'denyWrite'] as const) {
    const filtered = withoutRuntimeRoot(filesystem[key])
    if (filtered) filesystem[key] = filtered
    else delete filesystem[key]
  }
  if (Object.keys(filesystem).length > 0) sandbox.filesystem = filesystem
  else delete sandbox.filesystem
  if (Object.keys(sandbox).length > 0) sessionOptions.sandbox = sandbox
  else delete sessionOptions.sandbox
  return sessionOptions
}

const prepareOpenCodeBackend = async (
  backend: ResolvedAgentBackend,
  profileRoot: string,
  profile: RestrictedRuntimeProfile
): Promise<ResolvedAgentBackend> => {
  const configHome = join(profileRoot, 'opencode', 'config')
  const dataHome = join(profileRoot, 'opencode', 'data')
  const home = join(profileRoot, 'opencode', 'home')
  const configDir = join(configHome, 'opencode')
  await Promise.all([
    mkdir(configDir, { recursive: true }),
    mkdir(dataHome, { recursive: true }),
    mkdir(home, { recursive: true })
  ])
  const configured = record(JSON.parse(backend.env.OPENCODE_CONFIG_CONTENT ?? '{}'))
  const restricted = {
    ...configured,
    ...(profile.taskOnly ? { instructions: [] } : {}),
    default_agent: profile.agentName,
    permission: profile.openCodePermissions,
    agent: {
      // An explicit title task still needs its primary agent.
      ...(profile.disableOpenCodeAutoTitle && profile.agentName !== 'title'
        ? { title: { disable: true } }
        : {}),
      [profile.agentName]: {
        description: profile.description,
        mode: 'primary',
        ...(profile.steps === undefined ? {} : { steps: profile.steps }),
        permission: profile.openCodePermissions
      }
    }
  }
  await writeFile(join(configDir, 'opencode.json'), `${JSON.stringify(restricted, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  })
  return {
    ...backend,
    env: {
      ...backend.env,
      XDG_CONFIG_HOME: configHome,
      XDG_DATA_HOME: dataHome,
      OPENCODE_TEST_HOME: home,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(restricted)
    },
    systemPromptAppends: [profile.systemPrompt],
    persistentSystemPrompt: undefined
  }
}

const prepareCodexBackend = async (
  backend: ResolvedAgentBackend,
  profileRoot: string,
  profile: RestrictedRuntimeProfile
): Promise<ResolvedAgentBackend> => {
  const codexHome = join(profileRoot, 'codex')
  await prepareCodexRuntimeHomeAuthentication({
    sourceHome: backend.env.CODEX_HOME,
    runtimeHome: codexHome,
    useSubscriptionAuthentication: backend.providerId === CODEX_SUBSCRIPTION_PROVIDER_ID,
    subscriptionTransport: backend.codexSubscriptionTransport
  })
  const codexConfig = record(JSON.parse(backend.env.CODEX_CONFIG ?? '{}'))
  if (profile.taskOnly) {
    const instructionFile = join(codexHome, 'task-instructions.md')
    await writeFile(instructionFile, profile.systemPrompt, { mode: 0o600 })
    codexConfig.model_instructions_file = instructionFile
    codexConfig.skills = { ...record(codexConfig.skills), include_instructions: false }
  }
  delete codexConfig.developer_instructions
  codexConfig.experimental_use_unified_exec_tool = false
  codexConfig.features = {
    ...record(codexConfig.features),
    ...RESTRICTED_CODEX_FEATURES
  }
  codexConfig.tools = { ...record(codexConfig.tools), web_search: false }
  return {
    ...backend,
    env: {
      ...backend.env,
      CODEX_HOME: codexHome,
      HOME: codexHome,
      USERPROFILE: codexHome,
      CODEX_CONFIG: JSON.stringify(codexConfig)
    },
    systemPromptAppends: profile.taskOnly ? [] : [profile.systemPrompt],
    persistentSystemPrompt: profile.taskOnly ? profile.systemPrompt : undefined
  }
}

const prepareClaudeBackend = async (
  backend: ResolvedAgentBackend,
  profileRoot: string,
  profile: RestrictedRuntimeProfile
): Promise<ResolvedAgentBackend> => {
  const env = { ...backend.env }
  const sessionOptions = removeSkillRuntimeCapability(backend.sessionOptions)
  // Token-authenticated Claude backends can move into this runtime's durable profile because the
  // credential is portable. claude-shared cannot: its OAuth state lives in the user's existing
  // CLAUDE_CONFIG_DIR, so keep that directory while asking the SDK to persist the Side chat there.
  if (env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY) {
    env.CLAUDE_CONFIG_DIR = join(profileRoot, 'claude')
    await mkdir(env.CLAUDE_CONFIG_DIR, { recursive: true })
  }
  return {
    ...backend,
    env,
    sessionOptions: {
      ...sessionOptions,
      ...(profile.taskOnly ? { strictMcpConfig: true, mcpServers: {} } : {}),
      tools: [],
      skills: [],
      plugins: [],
      settings: {},
      settingSources: [],
      persistSession: profile.persistSession ?? false
    },
    systemPromptAppends: [profile.systemPrompt],
    persistentSystemPrompt: undefined
  }
}

const prepareCodeBuddyBackend = async (
  backend: ResolvedAgentBackend,
  profileRoot: string,
  profile: RestrictedRuntimeProfile
): Promise<ResolvedAgentBackend> => {
  const configDir = join(profileRoot, 'codebuddy')
  const args: string[] = []
  for (let index = 0; index < (backend.args?.length ?? 0); index += 1) {
    const value = backend.args![index]!
    if (value === '--tools' || value === '--system-prompt-file') {
      index += 1
      continue
    }
    args.push(value)
  }
  return {
    ...backend,
    env: await isolateCodeBuddyEnvironment(backend, configDir, profile.allowCodeBuddySubscription),
    args: [...args, '--tools', ''],
    sessionOptions: removeSkillRuntimeCapability(backend.sessionOptions),
    systemPromptAppends: [profile.systemPrompt],
    persistentSystemPrompt: undefined
  }
}

// The app-owned Pi adapter already disables native tools, extensions, and Skills; app MCP tools
// still pass the permission guard and the session capability policy. Keep Main's native sessions
// and Skill runtime out of this profile.
const preparePiBackend = async (
  backend: ResolvedAgentBackend,
  profileRoot: string,
  profile: RestrictedRuntimeProfile
): Promise<ResolvedAgentBackend> => ({
  ...backend,
  ...(await isolatePiProfile(backend, profileRoot)),
  sessionOptions: removeSkillRuntimeCapability(backend.sessionOptions),
  systemPromptAppends: [profile.systemPrompt],
  persistentSystemPrompt: undefined
})

const prepareRestrictedBackend = (
  backend: ResolvedAgentBackend,
  profileRoot: string,
  profile: RestrictedRuntimeProfile
): Promise<ResolvedAgentBackend> => {
  if (backend.framework.id === 'open-science-agent') {
    return Promise.resolve({
      ...backend,
      args: [HARNESS_ACP_ARG, join(profileRoot, 'sessions')],
      sessionOptions: removeSkillRuntimeCapability(backend.sessionOptions),
      systemPromptAppends: [profile.systemPrompt],
      persistentSystemPrompt: undefined
    })
  }
  if (backend.framework.id === 'opencode') {
    return prepareOpenCodeBackend(backend, profileRoot, profile)
  }
  if (backend.framework.id === 'codex') return prepareCodexBackend(backend, profileRoot, profile)
  if (backend.framework.id === 'codebuddy') {
    return prepareCodeBuddyBackend(backend, profileRoot, profile)
  }
  if (backend.framework.id === 'pi') return preparePiBackend(backend, profileRoot, profile)
  return prepareClaudeBackend(backend, profileRoot, profile)
}

export { prepareRestrictedBackend }
export type { RestrictedRuntimeProfile }
