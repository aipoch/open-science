import { TEAM_PROVIDER_TYPE } from '../../shared/team'
import { providerValidationRoute } from '../../shared/settings-runtime'
import { installManagedPi, uninstallManagedPi } from './managed-pi'
import { nodeRuntimeEnvironment } from '../node-process-host'
import { resolveClaudeExecutableForSpawn } from '../acp/claude-executable'
import {
  runVerificationProcess,
  VerificationProcessUnsettledError,
  verificationDirectoryIsSettled
} from '../update/verification-process'
import {
  LEGACY_TEMPORARY_MAX_AGE_MS,
  createOwnedTemporaryDirectory,
  sweepOwnedTemporaryDirectories
} from '../owned-temporary-directory'
import { randomUUID } from 'node:crypto'
import { constants, existsSync, realpathSync, statSync } from 'node:fs'
import { access, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { applyPatch, parsePatch } from 'diff'
import { runtimeMetadataIfConfigured } from '../runtime-metadata'
import { createServer } from 'node:net'
import { BootstrapError } from '../../shared/bootstrap'
import {
  CLAUDE_CLI_INCOMPATIBLE_MESSAGE,
  isSupportedClaudeCliVersion
} from '../../shared/claude-runtime'

import type {
  ClaudeDetectResult,
  ClaudeInstallEvent,
  ClaudeInstallResult,
  EnvironmentCheckResult,
  InstallClaudeRequest,
  InstallCodeBuddyRequest,
  InstallPiRequest,
  InstallCodexRequest,
  InstallOpencodeRequest,
  ManagedClaudeRegistry,
  ReadinessPreflight,
  ValidateProviderResult
} from '../../shared/settings'
import {
  isProviderUsableByFramework,
  DEFAULT_ENDPOINT_ORDER,
  preferredEndpoint,
  requiresChatCompletionsBridge
} from '../../shared/settings-runtime'
import {
  buildUnsupportedCodexAcpVersionMessage,
  CODEX_CLI_INCOMPATIBLE_MESSAGE,
  isSupportedCodexCliVersion,
  isSupportedCodexAcpVersion,
  MINIMUM_CODEX_ACP_VERSION
} from '../../shared/codex-runtime'
import { isModelBridgeSupported } from '../../shared/provider-bridge-policy'
import {
  CLAUDE_ACP_MISSING_MESSAGE,
  CLAUDE_EXECUTABLE_MISSING_MESSAGE
} from '../../shared/failure/messages'
import {
  buildAgentSpawnEnv,
  claudeAcpAdapterPath,
  claudeAcpAdapterRevision,
  claudeAcpInstallationReceipt,
  isClaudeAgentAcpAvailable,
  managedClaudeAcpEntryAt,
  managedClaudeAcpRoot,
  resolveClaudeAgentAcpEntry
} from '../acp/agent-process'
import {
  DEFAULT_AGENT_FRAMEWORK_ID,
  getAgentFramework,
  type AgentFrameworkId
} from '../agent-framework'
import type { AgentConfigFile } from '../agent-framework/types'
import {
  connectorSkillSourceDir,
  syncConnectorSkillDocs,
  syncMaterializedCustomServerSkillDocs
} from '../connectors/provision'
import { createLogger } from '@aipoch/diagnostics/node'
import { OS_SKILL_PREFIX, type SkillDirectoryLayout } from '@aipoch/skills/projection'
import { isSkillEffectivelyEnabled } from '@aipoch/skills/document'
import { ALL_CONNECTOR_IDS } from '../connectors/registry'
import { writeAgentConfigFiles } from './agent-config-files'
import { createDefaultDetectDeps, detectClaude, type ClaudeDetectDeps } from './claude-detect'
import {
  createDefaultDetectDeps as createOpencodeDetectDeps,
  detectOpencode,
  type OpencodeDetectDeps
} from './opencode-detect'
import {
  detectCodeBuddy,
  checkCodeBuddyCandidate,
  type CodeBuddyDetectDeps
} from './codebuddy-detect'
import { probeCodeBuddy, readCodeBuddyVersion } from './codebuddy-probe'
import { codeBuddySiteForId, type CodeBuddySite } from '../../shared/codebuddy-subscription'
import {
  detectCodex,
  detectCodexComponents,
  detectNativeCodex,
  parseVersion as parseCodexVersion,
  runAcpInitializeSmoke,
  type CodexDetectDeps
} from './codex-detect'
import {
  assertPiAdapter,
  isPiAdapterAvailable,
  piAdapterPath,
  managedPiRoot,
  resolvePiExecutable as resolveManagedPiExecutable
} from '../agent-framework/pi-runtime'
import { detectNpmAvailable, runInstallWithFallback, type InstallTarget } from './claude-install'
import { probeOpenCodeDesktop } from '../agent-framework/opencode-desktop-probe'
import { OPENCODE_INSTALL_TARGET } from './opencode-install'
import { SettingsInstallCoordinator } from './settings-install-coordinator'
import type { ClaudeRuntimeModelConfig } from './claude-config-provision'
import { provisionAppClaudePrivateProfile } from './claude-config-provision'
import { provisionClaudeRuntime, type ClaudeRuntimeAssets } from './claude-runtime-provisioner'
import {
  describeManagedInstallError,
  installManagedClaude,
  isManagedClaudePath,
  managedClaudeDir,
  uninstallManagedClaude,
  type InstallManagedClaudeOptions,
  type ManagedInstallOutcome
} from './managed-claude'
import {
  installManagedOpencode,
  isManagedOpencodePath,
  managedOpencodeDir,
  uninstallManagedOpencode,
  type InstallManagedOpencodeOptions
} from './managed-opencode'
import {
  installManagedCodeBuddy,
  isManagedCodeBuddyPath,
  managedCodeBuddyDir,
  managedCodeBuddyRoot,
  uninstallManagedCodeBuddy,
  type InstallManagedCodeBuddyOptions
} from './managed-codebuddy'
import {
  ensureManagedCodexContextUsage,
  installManagedCodex,
  managedCodexAdapterEntry,
  managedCodexBinary,
  uninstallManagedCodex,
  type InstallManagedCodexOptions,
  type ManagedCodexInstallOutcome
} from './managed-codex'
import {
  resolveInstallRegistries,
  runEnvironmentCheck,
  type RegistryProbe
} from './environment-check'
import { computePreflight } from './preflight'
import { isEncryptionAvailable } from './crypto'
import { getCredentialStore } from './credential-store-mode'
import { augmentedPathEnv, npmBinDirsForCheck } from './shell-path'
import { buildProviderEnv, type ResolvedProvider } from './provider-env'
import { resolveSystemProxyEnvironment, type SystemProxyEnvironment } from './system-proxy'
import type { ProviderAccountsModule } from './provider-accounts'
import type { SettingsRepository } from './repository'
import type { SkillCatalogModule } from '../skills/catalog'
import type { ConnectorSettingsModule } from './connector-settings'
import type { StoredCodexInfo, StoredSettings } from './types'

const log = createLogger('agent-runtime-manager')
const CLAUDE_PROBE_TIMEOUT_MS = 20_000
const RUNTIME_PROBE_REUSE_WINDOW_MS = 2_000
const CODEX_INSTALL_TARGET: InstallTarget = {
  npmPackage: '@agentclientprotocol/codex-acp',
  // Codex exposes no supported shell installer; InstallCodexRequest cannot select this branch.
  scriptUnix: ''
}

const isManagedCodexPath = (adapterPath: string, configRoot: string): boolean =>
  adapterPath === managedCodexAdapterEntry(configRoot)

const claudeAcpPatchName = '@agentclientprotocol+claude-agent-acp+0.70.0.patch'

const resolveNpm = (env: NodeJS.ProcessEnv): string => {
  const directory = dirname(process.execPath)
  for (const candidate of [
    join(directory, 'node_modules/npm/bin/npm-cli.js'),
    resolve(directory, '../lib/node_modules/npm/bin/npm-cli.js'),
    ...(process.platform === 'win32'
      ? []
      : (env.PATH ?? '')
          .split(delimiter)
          .filter(isAbsolute)
          .map((dir) => join(dir, 'npm')))
  ]) {
    try {
      const path = realpathSync(candidate)
      if (path.endsWith(join('npm', 'bin', 'npm-cli.js'))) return path
    } catch {
      // Try the next location.
    }
  }
  throw new Error(
    'npm is unavailable. Install Open Science with its Node runtime or use Node.js with npm.'
  )
}

const applyAdapterPatch = async (root: string, patch: string): Promise<void> => {
  const prefix = 'b/' + claudeAcpAdapterPath + '/'
  for (const file of parsePatch(patch)) {
    const name = file.newFileName
    if (!name?.startsWith(prefix) || !/^[\w.-]+$/.test(name.slice(prefix.length)))
      throw new Error('Invalid Claude ACP patch path.')
    const destination = join(root, claudeAcpAdapterPath, name.slice(prefix.length))
    const source = file.oldFileName === '/dev/null' ? '' : await readFile(destination, 'utf8')
    const patched = applyPatch(source, file)
    if (patched === false) throw new Error('The Claude ACP patch could not be applied to ' + name)
    await writeFile(destination, patched)
  }
}

const CLAUDE_ACP_INSTALL_PREFIX = '.claude-acp-install-'
// npm and the verification probe run with the staging folder as cwd. A crashed host cannot report
// whether that tree stopped, so its staging is reclaimed only once the host PID in the name is gone
// and the folder has been quiet well past every verification deadline (180 s npm, 15 s probe).
const CLAUDE_ACP_ABANDONED_QUIET_MS = 60 * 60 * 1000

// `<configRoot>/.claude-acp-install-<pid>-XXXXXX` is private to the installing host. Staging this
// process still retains for an unsettled verification tree is never removed.
export const sweepAbandonedClaudeAcpInstalls = (
  configRoot: string,
  now = Date.now()
): Promise<string[]> =>
  sweepOwnedTemporaryDirectories(configRoot, [CLAUDE_ACP_INSTALL_PREFIX], {
    now,
    ownedMinimumAgeMs: CLAUDE_ACP_ABANDONED_QUIET_MS,
    legacyMaxAgeMs: LEGACY_TEMPORARY_MAX_AGE_MS,
    retain: (path) => !verificationDirectoryIsSettled(path)
  })

const installManagedClaudeAcp = async ({
  configRoot,
  installId,
  onEvent,
  registries,
  signal
}: {
  configRoot: string
  installId: string
  onEvent: (event: ClaudeInstallEvent) => void
  registries: readonly string[]
  signal: AbortSignal
}): Promise<void> => {
  const root = managedClaudeAcpRoot(configRoot)
  if (managedClaudeAcpEntryAt(root)) return
  const host = runtimeMetadataIfConfigured()
  const applicationPath = host?.applicationPath ?? process.cwd()
  const assets = join(applicationPath, 'resources', 'claude-acp')
  const stagedPatch = join(assets, claudeAcpPatchName)
  const patch = await readFile(stagedPatch, 'utf8')
  const env = { ...augmentedPathEnv(process.env), ...nodeRuntimeEnvironment() }
  const npm = resolveNpm(env)
  const staging = await createOwnedTemporaryDirectory(configRoot, CLAUDE_ACP_INSTALL_PREFIX)
  const log = (chunk: string): void =>
    onEvent({ kind: 'log', installId, stream: 'system', chunk: chunk + '\n' })
  try {
    for (const file of ['package.json', 'package-lock.json'])
      await copyFile(join(assets, file), join(staging, file))
    log('Installing the app-managed Claude ACP adapter from npm.')
    for (const [index, registry] of registries.entries()) {
      try {
        await runVerificationProcess(
          process.execPath,
          [
            npm,
            'ci',
            '--ignore-scripts',
            '--omit=optional',
            '--no-audit',
            '--no-fund',
            '--registry',
            registry,
            '--cache',
            join(staging, '.npm-cache')
          ],
          { cwd: staging, env, signal, timeoutMs: 180_000 }
        )
        break
      } catch (error) {
        signal.throwIfAborted()
        if (!verificationDirectoryIsSettled(staging) || index === registries.length - 1) throw error
        log('Could not download Claude ACP. Trying the next npm registry.')
      }
    }
    await applyAdapterPatch(staging, patch)
    await writeFile(join(staging, claudeAcpInstallationReceipt), claudeAcpAdapterRevision)
    const entry = managedClaudeAcpEntryAt(staging)
    if (!entry) throw new Error('The Claude ACP installation is incomplete.')
    const agent = pathToFileURL(join(dirname(entry), 'acp-agent.js')).href
    const launch = pathToFileURL(join(dirname(entry), 'open-science-launch.js')).href
    await runVerificationProcess(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { waitForMcpServers } from ${JSON.stringify(agent)};
        import { spawnWithFileConfiguration } from ${JSON.stringify(launch)};
        if (typeof waitForMcpServers !== 'function' || typeof spawnWithFileConfiguration !== 'function')
          throw new Error('The Claude ACP patch is incomplete.');`
      ],
      { cwd: staging, env, signal, timeoutMs: 15_000 }
    )
    await rm(join(staging, '.npm-cache'), { recursive: true, force: true })
    signal.throwIfAborted()
    // All work is verified before replacing incomplete files. A usable installation returned above.
    const backup = root + '.backup-' + randomUUID()
    const previousExists = existsSync(root)
    if (previousExists) await rename(root, backup)
    try {
      await rename(staging, root)
    } catch (error) {
      if (previousExists) await rename(backup, root)
      throw error
    }
    if (previousExists) await rm(backup, { recursive: true, force: true }).catch(() => undefined)
  } finally {
    if (verificationDirectoryIsSettled(staging))
      await rm(staging, { recursive: true, force: true }).catch(() => undefined)
  }
}

const uninstallManagedClaudeAcp = (configRoot: string): Promise<void> =>
  rm(managedClaudeAcpRoot(configRoot), { recursive: true, force: true })

const hasManagedClaudeAcp = (configRoot: string): boolean =>
  existsSync(join(managedClaudeAcpRoot(configRoot), claudeAcpInstallationReceipt))

export type ExecuteClaudeProbe = (
  executablePath: string,
  env: NodeJS.ProcessEnv,
  runtimeArgs?: string[]
) => Promise<void>

const executeClaudeProbe: ExecuteClaudeProbe = async (executablePath, env, runtimeArgs = []) => {
  const resolvedPath = resolveClaudeExecutableForSpawn(executablePath)
  const isScript = /\.(js|mjs)$/i.test(resolvedPath)
  // Match the auth controllers: resolve npm shims and preserve argument boundaries without a shell.
  await runVerificationProcess(
    isScript ? process.execPath : resolvedPath,
    [...(isScript ? [resolvedPath] : []), ...runtimeArgs, '-p', 'ok'],
    {
      env: isScript ? { ...env, ...nodeRuntimeEnvironment() } : env,
      timeoutMs: CLAUDE_PROBE_TIMEOUT_MS,
      maxBytes: 1024 * 1024
    }
  )
}

const runCodexAdapterVersion = async (
  adapterPath: string,
  fallback: (path: string, signal?: AbortSignal) => Promise<string | undefined>,
  signal?: AbortSignal
): Promise<string | undefined> => {
  signal?.throwIfAborted()
  if (!/\.[cm]?js$/i.test(adapterPath)) return fallback(adapterPath, signal)

  try {
    const { stdout } = await runVerificationProcess(process.execPath, [adapterPath, '--version'], {
      env: { ...process.env, ...nodeRuntimeEnvironment(), NO_BROWSER: '1' },
      timeoutMs: 5_000,
      maxBytes: 1024 * 1024,
      signal
    })
    return stdout
  } catch {
    signal?.throwIfAborted()
    return undefined
  }
}

async function openCodeExecutableKey(path: string): Promise<string | undefined> {
  if (!isAbsolute(path)) return
  const file = await stat(path, { bigint: true }).catch(() => undefined)
  if (!file?.isFile()) return
  return [path, file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':')
}

const allocateLoopbackPort = async (): Promise<number> => {
  const server = createServer()
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error('Could not reserve an OpenCode usage API port.')
    }
    return address.port
  } finally {
    if (server.listening) {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      )
    }
  }
}

const isTimeoutError = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null) return false

  const candidate = error as { killed?: boolean; signal?: string; code?: string }
  return (
    candidate.killed === true || candidate.signal === 'SIGTERM' || candidate.code === 'ETIMEDOUT'
  )
}

const classifyClaudeProbeFailure = (error: unknown): 'auth' | 'network' | 'unknown' => {
  if (typeof error !== 'object' || error === null) return 'unknown'

  const candidate = error as {
    code?: string | number
    message?: string
    stderr?: unknown
    stdout?: unknown
  }
  if (candidate.code === 'ENOENT' || candidate.code === 'EACCES') return 'unknown'

  const detail = [candidate.message, candidate.stderr, candidate.stdout]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
  if (
    /\b(?:401|403)\b|unauthori[sz]ed|not authenticated|not logged in|authentication failed|invalid api key|api key.*invalid|please run \/login|oauth.*(?:invalid|expired|reject)|(?:invalid|expired|rejected).*token|token.*(?:invalid|expired|rejected)/i.test(
      detail
    )
  ) {
    return 'auth'
  }
  if (
    /\b(?:ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN)\b|network|fetch failed|getaddrinfo/i.test(
      detail
    )
  ) {
    return 'network'
  }

  return 'unknown'
}

export type ProviderPreflightAccess = Pick<
  ProviderAccountsModule,
  'isProviderKeyUsable' | 'resolveActiveModel' | 'resolveProviderApiEndpoints'
>

export type RuntimeUninstallResult = {
  activeBackendAffected: boolean
}

function activeCodeBuddySite(settings: StoredSettings): CodeBuddySite | undefined {
  const active = settings.providers.find((provider) => provider.id === settings.activeProviderId)
  return active?.type === 'codebuddy-subscription' ? codeBuddySiteForId(active.id) : undefined
}

type ConfiguredRuntimeProbe = {
  fingerprint: string
  claudeVersion: string | null
  opencodeVersion: string | null
  codex: ConfiguredCodexRuntimeProbe
}

type ConfiguredCommandProbe = { output: string | null; path: string }

type ConfiguredCodexRuntimeProbe = {
  adapter?: ConfiguredCommandProbe
  native?: ConfiguredCommandProbe
}

type ReusableRuntimeProbe = {
  capturedAt: number
  probe: ConfiguredRuntimeProbe
}

const runtimeProbeFingerprint = (input: {
  claudePath?: string
  opencodePath?: string
  codebuddyPath?: string
  codexAdapterPath?: string
  codexNativePath?: string
}): string =>
  JSON.stringify([
    input.claudePath ?? null,
    input.opencodePath ?? null,
    input.codebuddyPath ?? null,
    input.codexAdapterPath ?? null,
    input.codexNativePath ?? null
  ])

const storedRuntimeProbeFingerprint = (settings: StoredSettings): string =>
  runtimeProbeFingerprint({
    claudePath: settings.claude?.resolvedPath,
    opencodePath: settings.opencodePath,
    codebuddyPath: settings.codebuddyPath,
    codexAdapterPath: settings.codex?.resolvedPath,
    codexNativePath: settings.codex?.nativePath
  })

const codexVersionsFromProbe = (
  probe: ConfiguredCodexRuntimeProbe
): Pick<StoredCodexInfo, 'version' | 'nativeVersion'> | undefined => {
  const version = probe.adapter?.output ? parseCodexVersion(probe.adapter.output) : undefined
  const nativeVersion = probe.native?.output ? parseCodexVersion(probe.native.output) : undefined
  return version &&
    nativeVersion &&
    isSupportedCodexCliVersion(nativeVersion) &&
    isSupportedCodexAcpVersion(version)
    ? { version, nativeVersion }
    : undefined
}

export type AgentRuntimeManagerOptions = {
  repository: SettingsRepository
  configRoot: string
  userClaudeDir: string
  skills: SkillCatalogModule
  connectors: ConnectorSettingsModule
  allocateSettingsIdSequence: () => number
  detectDeps?: ClaudeDetectDeps
  opencodeDetectDeps?: OpencodeDetectDeps
  codebuddyDetectDeps?: CodeBuddyDetectDeps
  codexDetectDeps?: CodexDetectDeps
  allocateOpenCodeUsagePort?: () => Promise<number>
  executeClaudeProbe?: ExecuteClaudeProbe
  installManagedClaudeImpl?: (
    options: InstallManagedClaudeOptions
  ) => Promise<ManagedInstallOutcome>
  installManagedClaudeAcpImpl?: typeof installManagedClaudeAcp
  installManagedOpencodeImpl?: (
    options: InstallManagedOpencodeOptions
  ) => Promise<ManagedInstallOutcome>
  installManagedCodeBuddyImpl?: (
    options: InstallManagedCodeBuddyOptions
  ) => Promise<ManagedInstallOutcome>
  installManagedCodexImpl?: (
    options: InstallManagedCodexOptions
  ) => Promise<ManagedCodexInstallOutcome>
  installManagedPiImpl?: typeof installManagedPi
  probeRegistry?: RegistryProbe
  resolveCodexProxyEnvironment?: () => Promise<SystemProxyEnvironment | undefined>
  installCoordinator?: SettingsInstallCoordinator
}

// Owns host runtime discovery, installation, executable preparation, and runtime-specific filesystem
// provisioning. Durable records remain serialized by SettingsRepository; live ACP generations and
// reconnect decisions remain outside this module.
export class AgentRuntimeManager {
  private readonly repository: SettingsRepository
  private readonly configRoot: string
  private readonly userClaudeDir: string
  private readonly skills: SkillCatalogModule
  private readonly connectors: ConnectorSettingsModule
  private readonly allocateSettingsIdSequence: () => number
  private readonly detectDeps: ClaudeDetectDeps
  private readonly opencodeDetectDeps: OpencodeDetectDeps
  private readonly codebuddyDetectDeps: CodeBuddyDetectDeps
  private readonly codexDetectDeps: CodexDetectDeps
  private readonly allocateOpenCodeUsagePort: () => Promise<number>
  private readonly executeClaudeProbe: ExecuteClaudeProbe
  private signInInstallId?: string
  private activeInstallAbort: AbortController | undefined
  private activeInstallCompletion: Promise<Error | undefined> | undefined
  private readonly installCoordinator: SettingsInstallCoordinator
  private readonly shutdownAbort = new AbortController()
  private readonly activeDetections = new Set<Promise<unknown>>()
  private environmentCheckRuntimeProbe: ReusableRuntimeProbe | undefined
  private preflightRuntimeProbe: ReusableRuntimeProbe | undefined
  private pendingNpmAvailability?: Promise<boolean>
  private npmAvailableUntil = 0
  private piProbe?: { installation: string; result: Promise<string> }
  // Invalidating a cached installation must not drop ownership of a running smoke process.
  private readonly pendingPiProbes = new Set<Promise<string>>()
  private desktopProbe?: { key: string; result: Promise<boolean>; expiresAt: number }
  private lastOpencodeLaunchProbe?: { executableKey: string; version: string; expiresAt: number }
  private readonly installManagedClaudeAcpImpl: typeof installManagedClaudeAcp
  private readonly installManagedClaudeImpl: (
    options: InstallManagedClaudeOptions
  ) => Promise<ManagedInstallOutcome>
  private readonly installManagedOpencodeImpl: (
    options: InstallManagedOpencodeOptions
  ) => Promise<ManagedInstallOutcome>
  private readonly installManagedCodeBuddyImpl: (
    options: InstallManagedCodeBuddyOptions
  ) => Promise<ManagedInstallOutcome>
  private readonly installManagedCodexImpl: (
    options: InstallManagedCodexOptions
  ) => Promise<ManagedCodexInstallOutcome>
  private readonly installManagedPiImpl: typeof installManagedPi
  private readonly probeRegistry: RegistryProbe | undefined
  private readonly resolveProxyEnvironment: () => Promise<SystemProxyEnvironment | undefined>

  hasActiveInstall(): boolean {
    return this.installCoordinator.getActiveId() !== undefined
  }

  getActiveInstallId(): string | undefined {
    return this.installCoordinator.getActiveId()
  }

  holdInstallAdmission(): () => void {
    return this.installCoordinator.holdAdmission()
  }

  async dispose(): Promise<void> {
    this.shutdownAbort.abort()
    const completion = this.activeInstallCompletion
    this.activeInstallAbort?.abort()
    await Promise.allSettled([
      completion,
      this.pendingNpmAvailability,
      ...this.pendingPiProbes,
      ...this.activeDetections
    ])
    const cleanupFailure = await completion
    if (cleanupFailure) throw cleanupFailure
  }

  constructor(options: AgentRuntimeManagerOptions) {
    this.repository = options.repository
    this.configRoot = options.configRoot
    this.userClaudeDir = options.userClaudeDir
    this.skills = options.skills
    this.connectors = options.connectors
    this.allocateSettingsIdSequence = options.allocateSettingsIdSequence

    const baseDetectDeps = options.detectDeps ?? createDefaultDetectDeps()
    this.detectDeps = {
      ...baseDetectDeps,
      extraDirs: [...(baseDetectDeps.extraDirs ?? []), managedClaudeDir(this.configRoot)]
    }

    const baseOpencodeDetectDeps = options.opencodeDetectDeps ?? createOpencodeDetectDeps()
    this.opencodeDetectDeps = {
      ...baseOpencodeDetectDeps,
      extraDirs: [...(baseOpencodeDetectDeps.extraDirs ?? []), managedOpencodeDir(this.configRoot)]
    }
    const baseCodeBuddyDetectDeps = options.codebuddyDetectDeps ?? {
      ...createOpencodeDetectDeps(),
      probe: probeCodeBuddy,
      getVersion: readCodeBuddyVersion
    }
    this.codebuddyDetectDeps = {
      ...baseCodeBuddyDetectDeps,
      managedRoot: managedCodeBuddyRoot(this.configRoot),
      extraDirs: [
        ...(baseCodeBuddyDetectDeps.extraDirs ?? []),
        managedCodeBuddyDir(this.configRoot)
      ]
    }

    const managedAdapterPath = managedCodexAdapterEntry(this.configRoot)
    const managedNativePath = managedCodexBinary(this.configRoot)
    this.codexDetectDeps = options.codexDetectDeps ?? {
      env: baseOpencodeDetectDeps.env,
      homePath: baseOpencodeDetectDeps.homePath,
      platform: baseOpencodeDetectDeps.platform,
      isRunnable: baseOpencodeDetectDeps.isExecutable,
      getAdapterVersion: (path, signal) =>
        runCodexAdapterVersion(path, baseOpencodeDetectDeps.getVersion, signal),
      getCodexVersion: baseOpencodeDetectDeps.getVersion,
      smokeInitialize: async (path, opts, signal) => {
        signal?.throwIfAborted()
        if (path === managedAdapterPath) await ensureManagedCodexContextUsage(path)
        signal?.throwIfAborted()
        return runAcpInitializeSmoke(baseOpencodeDetectDeps.platform)(path, opts, signal)
      },
      resolveNpmBinDirs: baseOpencodeDetectDeps.resolveNpmBinDirs,
      extraDirs: [dirname(managedAdapterPath)],
      managedAdapterPath,
      managedCodexPath: managedNativePath
    }

    this.allocateOpenCodeUsagePort = options.allocateOpenCodeUsagePort ?? allocateLoopbackPort
    this.executeClaudeProbe = options.executeClaudeProbe ?? executeClaudeProbe
    this.installCoordinator = options.installCoordinator ?? new SettingsInstallCoordinator()
    this.installManagedClaudeImpl = options.installManagedClaudeImpl ?? installManagedClaude
    this.installManagedClaudeAcpImpl =
      options.installManagedClaudeAcpImpl ?? installManagedClaudeAcp
    this.installManagedOpencodeImpl = options.installManagedOpencodeImpl ?? installManagedOpencode
    this.installManagedCodeBuddyImpl =
      options.installManagedCodeBuddyImpl ?? installManagedCodeBuddy
    this.installManagedCodexImpl = options.installManagedCodexImpl ?? installManagedCodex
    this.installManagedPiImpl = options.installManagedPiImpl ?? installManagedPi
    this.probeRegistry = options.probeRegistry
    this.resolveProxyEnvironment =
      options.resolveCodexProxyEnvironment ?? resolveSystemProxyEnvironment
  }

  async getPreflight(
    providers: ProviderPreflightAccess,
    callerSignal?: AbortSignal
  ): Promise<ReadinessPreflight> {
    return this.trackDetection(async (signal) => {
      const settings = await this.repository.getSettings()
      signal.throwIfAborted()
      const reusableProbe = this.takeReusableRuntimeProbe('preflightRuntimeProbe', settings)
      // A wrapper can point at a replaced package without its path or version changing.
      const [runtimeProbe, codebuddy] = await Promise.all([
        reusableProbe ?? this.probeConfiguredRuntimes(settings, signal),
        settings.codebuddyPath
          ? checkCodeBuddyCandidate(
              this.codebuddyDetectDeps,
              settings.codebuddyPath,
              activeCodeBuddySite(settings),
              signal
            )
          : undefined
      ])
      signal.throwIfAborted()
      // A fresh Preflight probe is the hand-off to the immediately following full environment check.
      // A consumed environment result is intentionally not re-published after the trailing refresh.
      if (!reusableProbe)
        this.storeReusableRuntimeProbe('environmentCheckRuntimeProbe', runtimeProbe)

      const agentFrameworkId = settings.agentFrameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID
      // Settings needs a cheap availability signal to show the managed Pi card for every framework.
      // Spawn the ACP smoke process only when Pi is selected; checkEnvironment owns the same probe.
      const piReady =
        agentFrameworkId === 'pi'
          ? await this.checkPiReadiness()
          : isPiAdapterAvailable({ configRoot: this.configRoot })
      signal.throwIfAborted()
      const framework = getAgentFramework(agentFrameworkId)
      const activeProvider = settings.activeProviderId
        ? settings.providers.find((provider) => provider.id === settings.activeProviderId)
        : undefined
      const activeModel = activeProvider
        ? providers.resolveActiveModel(activeProvider, settings.activeModel)
        : undefined
      const configuredModelAvailable =
        settings.activeModel === undefined || activeModel === settings.activeModel
      const activeEndpoints = activeProvider
        ? providers.resolveProviderApiEndpoints(activeProvider, activeModel)
        : undefined
      const activeProviderCompatible = activeProvider
        ? isProviderUsableByFramework(
            { apiEndpoints: activeEndpoints, type: activeProvider.type },
            framework
          ) &&
          (framework.id !== 'codex' || isModelBridgeSupported(activeProvider, activeModel))
        : false
      const activeProviderKeyUsable = activeProvider
        ? await providers.isProviderKeyUsable(activeProvider)
        : false
      const activeValidationTarget = activeProvider
        ? {
            ...providerValidationRoute(
              { ...activeProvider, apiEndpoints: activeEndpoints },
              framework.id
            ),
            model: activeModel,
            endpoint: preferredEndpoint(
              activeEndpoints ?? [],
              activeProvider.type === 'xai-subscription'
                ? (['responses'] as const)
                : activeProvider.type === TEAM_PROVIDER_TYPE
                  ? (['chat-completions', 'responses'] as const)
                  : framework.id === 'codex' ||
                      requiresChatCompletionsBridge({ apiEndpoints: activeEndpoints }, framework)
                    ? DEFAULT_ENDPOINT_ORDER
                    : framework.supportedApiTypes
            )
          }
        : undefined

      signal.throwIfAborted()
      return computePreflight({
        settings,
        claudePathExists:
          isSupportedClaudeCliVersion(runtimeProbe.claudeVersion) &&
          isClaudeAgentAcpAvailable(this.configRoot),
        opencodePathExists: runtimeProbe.opencodeVersion !== null,
        codebuddyPathExists: Boolean(codebuddy),
        codexPathExists: codexVersionsFromProbe(runtimeProbe.codex) !== undefined,
        piRuntimeReady: piReady,
        ...(existsSync(managedPiRoot(this.configRoot))
          ? { piRuntimePath: piAdapterPath({ configRoot: this.configRoot }) }
          : {}),
        agentFrameworkId,
        isProviderKeyUsable: (provider) =>
          provider.id === activeProvider?.id && activeProviderKeyUsable,
        activeProviderCompatible,
        activeProviderModelAvailable: configuredModelAvailable,
        activeValidationTarget
      })
    }, callerSignal)
  }

  async resolvePiExecutable(): Promise<string> {
    return this.probePi(false)
  }

  private piInstallation(): string {
    // A managed install atomically replaces pi-managed, even for the same version.
    const root = statSync(managedPiRoot(this.configRoot), { bigint: true })
    return `${root.dev}:${root.ino}:${root.ctimeNs}`
  }

  private async probePi(refresh: boolean): Promise<string> {
    this.shutdownAbort.signal.throwIfAborted()
    const options = { configRoot: this.configRoot }
    const current = this.piProbe
    let installation: string
    try {
      installation = this.piInstallation()
      if (current?.installation === installation) {
        if (this.pendingPiProbes.has(current.result)) return current.result
        if (!refresh) {
          // Reuse ACP initialization only. The adapter and its permission guard
          // must still match the pinned hashes on every subsequent launch.
          assertPiAdapter(piAdapterPath(options), options)
          return current.result
        }
      }
    } catch (error) {
      this.piProbe = undefined
      throw error
    }
    const result: Promise<string> = resolveManagedPiExecutable(options)
      .then((path): string => {
        if (this.piProbe?.result !== result || this.piInstallation() !== installation)
          throw new Error('Pi installation changed during initialization.')
        return path
      })
      .catch((error) => {
        if (this.piProbe?.result === result) this.piProbe = undefined
        throw error
      })
      .finally(() => this.pendingPiProbes.delete(result))
    this.pendingPiProbes.add(result)
    this.piProbe = { installation, result }
    return result
  }

  private async checkPiReadiness(): Promise<boolean> {
    // Explicit diagnostics always run a real probe, joining an ongoing one.
    return this.probePi(true).then(
      () => true,
      () => false
    )
  }

  async checkEnvironment(): Promise<EnvironmentCheckResult> {
    return this.trackDetection(async (signal) => {
      const settings = await this.repository.getSettings()
      signal.throwIfAborted()
      const agentFrameworkId = settings.agentFrameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID
      const runtimeProbe = this.takeReusableRuntimeProbe('environmentCheckRuntimeProbe', settings)
      const opencodeDeps = this.opencodeDetectDeps
      const codebuddyDeps = this.codebuddyDetectDeps
      const codexDeps = this.codexDetectDeps
      const sharedNpmDirs = npmBinDirsForCheck(opencodeDeps.resolveNpmBinDirs, signal)
      const [claudeRuntime, opencodeRuntime, codebuddyRuntime, codexRuntime, piReady] =
        await Promise.all([
          this.trackDetection(() =>
            this.resolveClaudeRuntime(settings, runtimeProbe?.claudeVersion, signal)
          ),
          this.trackDetection(() =>
            this.resolveOpencodeRuntime(settings, runtimeProbe?.opencodeVersion, signal, {
              ...opencodeDeps,
              resolveNpmBinDirs: sharedNpmDirs
            })
          ),
          this.trackDetection(() =>
            this.resolveCodeBuddyRuntime(
              settings,
              signal,
              codebuddyDeps.resolveNpmBinDirs === opencodeDeps.resolveNpmBinDirs
                ? { ...codebuddyDeps, resolveNpmBinDirs: sharedNpmDirs }
                : codebuddyDeps
            )
          ),
          this.trackDetection(() =>
            this.resolveCodexRuntime(settings, runtimeProbe?.codex, signal, {
              ...codexDeps,
              resolveNpmBinDirs:
                codexDeps.resolveNpmBinDirs === opencodeDeps.resolveNpmBinDirs
                  ? sharedNpmDirs
                  : npmBinDirsForCheck(codexDeps.resolveNpmBinDirs, signal)
            })
          ),
          agentFrameworkId === 'pi' ? this.checkPiReadiness() : Promise.resolve(false)
        ])

      signal.throwIfAborted()
      this.storeResolvedRuntimeProbe(
        settings,
        claudeRuntime,
        opencodeRuntime,
        codebuddyRuntime,
        codexRuntime
      )

      const result = await runEnvironmentCheck({
        storageRoot: this.configRoot,
        agentFrameworkId,
        frameworks: [
          {
            id: 'open-science-agent',
            label: 'Open-Science Agent',
            runtime: { found: true, version: '0.1.0' }
          },
          {
            id: 'claude-code',
            label: getAgentFramework('claude-code').displayName,
            runtime:
              claudeRuntime.found && !isClaudeAgentAcpAvailable(this.configRoot)
                ? { ...claudeRuntime, found: false, diagnostic: CLAUDE_ACP_MISSING_MESSAGE }
                : claudeRuntime
          },
          {
            id: 'opencode',
            label: getAgentFramework('opencode').displayName,
            runtime: opencodeRuntime
          },
          {
            id: 'codex',
            label: getAgentFramework('codex').displayName,
            runtime: codexRuntime
          },
          {
            id: 'codebuddy',
            label: getAgentFramework('codebuddy').displayName,
            runtime: codebuddyRuntime
          },
          ...(agentFrameworkId === 'pi'
            ? [
                {
                  id: 'pi' as const,
                  label: getAgentFramework('pi').displayName,
                  runtime: piReady
                    ? {
                        found: true,
                        path: piAdapterPath({ configRoot: this.configRoot }),
                        version: '0.1.8'
                      }
                    : { found: false }
                }
              ]
            : [])
        ],
        encryptionAvailable: isEncryptionAvailable(),
        credentialStore: getCredentialStore(),
        ...(this.probeRegistry ? { deps: { probeRegistry: this.probeRegistry } } : {}),
        signal
      })
      signal.throwIfAborted()
      return result
    })
  }

  private trackDetection<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    this.shutdownAbort.signal.throwIfAborted()
    // The install's own post-install detection is allowed; independent detection must not probe
    // files being replaced or publish an older snapshot after the installer commits its result.
    if (
      this.installCoordinator.getActiveId() !== undefined &&
      signal !== this.activeInstallAbort?.signal
    ) {
      throw new Error('Runtime installation is in progress. Wait before detecting agents.')
    }
    const operationSignal = signal
      ? AbortSignal.any([signal, this.shutdownAbort.signal])
      : this.shutdownAbort.signal
    operationSignal.throwIfAborted()
    const pending = operation(operationSignal)
    this.activeDetections.add(pending)
    void pending.then(
      () => this.activeDetections.delete(pending),
      () => this.activeDetections.delete(pending)
    )
    return pending
  }

  async detectClaude(signal?: AbortSignal): Promise<ClaudeDetectResult> {
    return this.trackDetection(async (operationSignal) => {
      const result = await detectClaude(this.detectDeps, operationSignal)
      operationSignal.throwIfAborted()

      if (result.found && result.path) {
        await this.repository.setClaudeInfo({ resolvedPath: result.path, version: result.version })
      } else {
        const cached = (await this.repository.getSettings()).claude
        if (cached?.resolvedPath && !(await this.pathExists(cached.resolvedPath))) {
          await this.repository.setClaudeInfo({})
        }
      }

      return result
    }, signal)
  }

  async detectOpencode(signal?: AbortSignal): Promise<void> {
    return this.trackDetection(async (operationSignal) => {
      const detected = await detectOpencode(this.opencodeDetectDeps, operationSignal)
      operationSignal.throwIfAborted()

      if (detected) {
        await this.repository.setOpencodeInfo(detected.resolvedPath, detected.version)
      } else {
        const cached = (await this.repository.getSettings()).opencodePath
        if (cached && !(await this.pathExists(cached))) await this.repository.clearOpencodeInfo()
      }
    }, signal)
  }

  async detectCodeBuddy(signal?: AbortSignal): Promise<void> {
    return this.trackDetection(async (operationSignal) => {
      await this.resolveCodeBuddyRuntime(
        await this.repository.getSettings(),
        operationSignal,
        this.codebuddyDetectDeps
      )
    }, signal)
  }

  async detectCodex(signal?: AbortSignal): Promise<void> {
    return this.trackDetection(async (operationSignal) => {
      const deps = {
        ...this.codexDetectDeps,
        resolveNpmBinDirs: npmBinDirsForCheck(
          this.codexDetectDeps.resolveNpmBinDirs,
          operationSignal
        )
      }
      const detected = await detectCodex(deps, operationSignal)
      operationSignal.throwIfAborted()

      if (detected) {
        await this.repository.setCodexInfo({
          resolvedPath: detected.adapterPath,
          version: detected.adapterVersion,
          nativePath: detected.nativeCodexPath,
          nativeVersion: detected.nativeCodexVersion
        })
      } else {
        const components = await detectCodexComponents(deps, operationSignal)
        operationSignal.throwIfAborted()
        if (
          components.adapterPath &&
          components.adapterVersion &&
          components.nativeCliPath &&
          components.nativeCliVersion &&
          (!isSupportedCodexCliVersion(components.nativeCliVersion) ||
            !isSupportedCodexAcpVersion(components.adapterVersion))
        ) {
          await this.repository.setCodexInfo({
            resolvedPath: components.adapterPath,
            version: components.adapterVersion,
            nativePath: components.nativeCliPath,
            nativeVersion: components.nativeCliVersion
          })
          return
        }
        const cached = (await this.repository.getSettings()).codex?.resolvedPath
        if (cached && !(await this.pathExists(cached))) await this.repository.clearCodexInfo()
      }
    }, signal)
  }

  async prepareCodexAuthenticationRuntime(): Promise<string> {
    const resolve = async (): Promise<string> => {
      const { codex } = await this.repository.getSettings()
      return this.resolveCodexExecutable(codex?.resolvedPath, codex?.nativePath)
    }
    try {
      return await resolve()
    } catch {
      await this.detectCodex()
    }
    try {
      return await resolve()
    } catch {
      const result = await this.installCodex({ source: 'managed' }, () => undefined)
      if (!result.ok)
        throw new Error(
          'Codex authentication runtime could not be prepared. Install Codex in Settings.'
        )
    }
    return resolve()
  }

  async bootstrapCodex(onEvent: (event: ClaudeInstallEvent) => void): Promise<void> {
    await this.repository.selectBootstrapCodex()
    const healthy = (): Promise<boolean> =>
      this.trackDetection(async (signal) => {
        const settings = await this.repository.getSettings()
        const codex = settings.codex
        if (
          !codex?.resolvedPath ||
          !codex.nativePath ||
          !codexVersionsFromProbe(await this.probeConfiguredCodexRuntime(codex, signal))
        )
          return false
        const ready = await this.codexDetectDeps.smokeInitialize(
          codex.resolvedPath,
          { codexPath: codex.nativePath },
          signal
        )
        signal.throwIfAborted()
        return ready
      })
    if (await healthy()) return this.repository.selectBootstrapCodex()
    await this.detectCodex()
    if (await healthy()) return this.repository.selectBootstrapCodex()
    const installed = await this.installCodex({ source: 'managed' }, onEvent)
    if (!installed.ok || !(await healthy())) throw new BootstrapError('runtime_unavailable')
    // Installation may overlap a human Settings change; never change the selection back.
    await this.repository.selectBootstrapCodex()
  }

  private async resolveManagedRegistries(
    agentFrameworkId: AgentFrameworkId,
    signal: AbortSignal,
    preferredRegistry?: ManagedClaudeRegistry
  ): Promise<string[]> {
    const startedAt = Date.now()
    const registries = await resolveInstallRegistries({
      agentFrameworkId,
      preferredRegistry,
      probeRegistry: this.probeRegistry,
      signal
    })
    log.info('resolved managed install registries', {
      agentFrameworkId,
      preferredRegistry: preferredRegistry ?? null,
      registries,
      durationMs: Date.now() - startedAt
    })
    return registries
  }

  async installClaude(
    request: InstallClaudeRequest,
    onEvent: (event: ClaudeInstallEvent) => void
  ): Promise<ClaudeInstallResult> {
    const installId = `install-${Date.now()}-${this.allocateSettingsIdSequence()}`

    return this.runExclusiveInstall(
      installId,
      async (signal, onCleanupFailure) => {
        let resolvedRegistries: Promise<string[]> | undefined
        const getRegistries = (): Promise<string[]> =>
          (resolvedRegistries ??= this.resolveManagedRegistries(
            'claude-code',
            signal,
            request.managedRegistry
          ))

        const complete = async (result: ClaudeInstallResult): Promise<ClaudeInstallResult> => {
          if (!result.ok) return result
          try {
            if (managedClaudeAcpEntryAt(managedClaudeAcpRoot(this.configRoot))) return result
            await this.installManagedClaudeAcpImpl({
              configRoot: this.configRoot,
              installId,
              onEvent,
              registries: await getRegistries(),
              signal
            })
            return result
          } catch (cause) {
            if (cause instanceof VerificationProcessUnsettledError) onCleanupFailure(cause)
            if (signal.aborted) {
              return { installId, ok: false, error: 'Installation cancelled.' }
            }
            const error = cause instanceof Error ? cause.message : String(cause)
            onEvent({
              kind: 'log',
              installId,
              stream: 'system',
              chunk: `Claude ACP installation failed: ${error}\n`
            })
            return { installId, ok: false, error }
          }
        }

        if (request.source === 'managed') {
          this.signInInstallId = request.signInAttemptId
          const outcome = await this.installManagedClaudeImpl({
            installId,
            onEvent,
            dataRoot: this.configRoot,
            registries: await getRegistries(),
            verifyBinary: this.detectDeps.getVersion,
            signal
          })

          if (outcome.result.ok && outcome.resolvedPath) {
            const installedVersion = await this.detectDeps.getVersion(outcome.resolvedPath, signal)
            signal.throwIfAborted()
            if (!installedVersion) {
              const error =
                'The installed Claude runtime could not report its version. It may be incompatible or incomplete. Delete it and install again.'
              onEvent({ kind: 'log', installId, stream: 'system', chunk: `${error}\n` })
              return { installId, ok: false, error }
            }

            if (request.signInAttemptId && !isSupportedClaudeCliVersion(installedVersion))
              return { installId, ok: false, error: CLAUDE_CLI_INCOMPATIBLE_MESSAGE }
            await this.repository.setClaudeInfo({
              resolvedPath: outcome.resolvedPath,
              version: installedVersion
            })
          }

          if (request.signInAttemptId && outcome.result.ok && !outcome.resolvedPath)
            return { installId, ok: false, error: CLAUDE_EXECUTABLE_MISSING_MESSAGE }
          return complete(outcome.result)
        }

        const result = await runInstallWithFallback({
          source: request.source,
          installId,
          onEvent,
          onCleanupFailure,
          signal
        })
        if (result.ok) await this.detectClaude(signal)
        return complete(result)
      },
      { agentFrameworkId: 'claude-code', source: request.source }
    )
  }

  async installOpencode(
    request: InstallOpencodeRequest,
    onEvent: (event: ClaudeInstallEvent) => void
  ): Promise<ClaudeInstallResult> {
    const installId = `install-opencode-${Date.now()}-${this.allocateSettingsIdSequence()}`

    return this.runExclusiveInstall(
      installId,
      async (signal, onCleanupFailure) => {
        if (request.source === 'managed') {
          const registries = await this.resolveManagedRegistries('opencode', signal)
          const outcome = await this.installManagedOpencodeImpl({
            installId,
            onEvent,
            dataRoot: this.configRoot,
            registries,
            signal
          })
          if (outcome.result.ok && outcome.resolvedPath) {
            await this.repository.setOpencodeInfo(outcome.resolvedPath, outcome.version)
          }
          return outcome.result
        }

        const result = await runInstallWithFallback({
          source: request.source,
          installId,
          onEvent,
          installTarget: OPENCODE_INSTALL_TARGET,
          onCleanupFailure,
          signal
        })
        if (result.ok) await this.detectOpencode(signal)
        return result
      },
      { agentFrameworkId: 'opencode', source: request.source }
    )
  }

  async installPi(
    _request: InstallPiRequest,
    onEvent: (event: ClaudeInstallEvent) => void
  ): Promise<ClaudeInstallResult> {
    const installId = `install-pi-${Date.now()}-${this.allocateSettingsIdSequence()}`
    return this.runExclusiveInstall(
      installId,
      async (signal) => {
        const registries = await this.resolveManagedRegistries('pi', signal)
        this.piProbe = undefined
        return this.installManagedPiImpl({
          configRoot: this.configRoot,
          installId,
          onEvent,
          registries,
          signal
        })
      },
      { agentFrameworkId: 'pi', source: 'managed' }
    )
  }

  async uninstallPi(): Promise<RuntimeUninstallResult> {
    const settings = await this.repository.getSettings()
    const result = await this.runExclusiveInstall(`uninstall-pi-${Date.now()}`, async () => {
      await uninstallManagedPi(this.configRoot)
      this.piProbe = undefined
      await this.autoSwitchAwayFrom('pi')
      return { installId: 'uninstall-pi', ok: true }
    })
    if (!result.ok) throw new Error(result.error)
    return { activeBackendAffected: settings.agentFrameworkId === 'pi' }
  }

  async installCodeBuddy(
    request: InstallCodeBuddyRequest,
    onEvent: (event: ClaudeInstallEvent) => void
  ): Promise<ClaudeInstallResult> {
    const installId = `install-codebuddy-${Date.now()}-${this.allocateSettingsIdSequence()}`
    return this.runExclusiveInstall(
      installId,
      async (signal) => {
        this.signInInstallId = request.signInAttemptId
        const registries = await this.resolveManagedRegistries('codebuddy', signal)
        const outcome = await this.installManagedCodeBuddyImpl({
          installId,
          onEvent,
          dataRoot: this.configRoot,
          registries,
          signal
        })
        if (outcome.result.ok && outcome.resolvedPath) {
          await this.repository.setCodeBuddyInfo(outcome.resolvedPath, outcome.version)
        }
        return outcome.result
      },
      { agentFrameworkId: 'codebuddy', source: 'managed' }
    )
  }

  async installCodex(
    request: InstallCodexRequest,
    onEvent: (event: ClaudeInstallEvent) => void
  ): Promise<ClaudeInstallResult> {
    const installId = `install-codex-${Date.now()}-${this.allocateSettingsIdSequence()}`

    return this.runExclusiveInstall(
      installId,
      async (signal, onCleanupFailure) => {
        if (request.source === 'managed') {
          this.signInInstallId = request.signInAttemptId
          const settings = await this.repository.getSettings()
          const configuredCodexPath = settings.codex?.nativePath
          const managedCodexPath =
            this.codexDetectDeps.managedCodexPath ?? managedCodexBinary(this.configRoot)
          let existingCodexPath: string | undefined
          if (request.signInAttemptId) {
            // An older ChatGPT-bundled CLI can precede a supported CLI on PATH. Use the same
            // supported executable for the ACP handshake and for an adapter-only installation.
            const native = await detectNativeCodex(this.codexDetectDeps, signal, {
              supportedOnly: true,
              preferredPaths: [configuredCodexPath, managedCodexPath]
            })
            if (native) {
              const pair = await detectCodex(
                {
                  ...this.codexDetectDeps,
                  managedAdapterPath:
                    this.codexDetectDeps.managedAdapterPath ??
                    managedCodexAdapterEntry(this.configRoot),
                  managedCodexPath: native.path
                },
                signal
              )
              signal.throwIfAborted()
              if (pair?.nativeCodexPath && pair.nativeCodexVersion) {
                await this.repository.setCodexInfo({
                  resolvedPath: pair.adapterPath,
                  version: pair.adapterVersion,
                  nativePath: pair.nativeCodexPath,
                  nativeVersion: pair.nativeCodexVersion
                })
                return { ok: true, installId }
              }
              if (native.path !== managedCodexPath) existingCodexPath = native.path
            }
            signal.throwIfAborted()
            onEvent({ kind: 'progress', phase: 'resolving', installId })
          } else if (
            configuredCodexPath &&
            configuredCodexPath !== managedCodexPath &&
            (await this.codexDetectDeps.getCodexVersion(configuredCodexPath, signal))
          ) {
            existingCodexPath = configuredCodexPath
          }
          signal.throwIfAborted()
          const registries = await this.resolveManagedRegistries('codex', signal)
          const outcome = await this.installManagedCodexImpl({
            registries,
            installId,
            onEvent,
            dataRoot: this.configRoot,
            signal,
            ...(existingCodexPath ? { existingCodexPath } : {})
          })
          signal.throwIfAborted()
          if (
            outcome.result.ok &&
            outcome.adapterPath &&
            outcome.adapterVersion &&
            outcome.codexPath &&
            outcome.codexVersion
          ) {
            await this.repository.setCodexInfo({
              resolvedPath: outcome.adapterPath,
              version: outcome.adapterVersion,
              nativePath: outcome.codexPath,
              nativeVersion: outcome.codexVersion
            })
          } else if (outcome.result.ok && request.signInAttemptId) {
            return {
              installId,
              ok: false,
              error:
                'Codex authentication runtime could not be prepared. Install Codex in Settings.'
            }
          }
          return outcome.result
        }

        const result = await runInstallWithFallback({
          source: request.source,
          installId,
          onEvent,
          installTarget: CODEX_INSTALL_TARGET,
          onCleanupFailure,
          signal
        })
        if (result.ok) await this.detectCodex(signal)
        return result
      },
      { agentFrameworkId: 'codex', source: request.source }
    )
  }

  async cancelSignInInstall(id: string): Promise<void> {
    if (!id || id !== this.signInInstallId) return
    this.activeInstallAbort?.abort()
    await this.activeInstallCompletion
  }

  private async runExclusiveInstall(
    installId: string,
    install: (
      signal: AbortSignal,
      onCleanupFailure: (error: Error) => void
    ) => Promise<ClaudeInstallResult>,
    target?: { agentFrameworkId: AgentFrameworkId; source: string }
  ): Promise<ClaudeInstallResult> {
    if (this.shutdownAbort.signal.aborted) {
      return { installId, ok: false, error: 'Settings service is shutting down.' }
    }
    // Check synchronously before claiming install admission. activeDetections includes repository
    // writes, so replacement cannot race a probe or its delayed snapshot commit.
    if (this.activeDetections.size > 0) {
      return {
        installId,
        ok: false,
        error: 'Runtime detection is in progress. Retry after it finishes.'
      }
    }
    const lease = this.installCoordinator.tryAcquire(installId)
    if (!lease) {
      return { installId, ok: false, error: 'Another install is already in progress.' }
    }
    const controller = new AbortController()
    const completion = Promise.withResolvers<Error | undefined>()
    const startedAt = Date.now()
    let cleanupFailure: Error | undefined
    this.activeInstallAbort = controller
    this.activeInstallCompletion = completion.promise
    if (target) {
      log.info('starting runtime install', { installId, ...target })
    }
    try {
      const result = await install(controller.signal, (error) => {
        cleanupFailure = error
      })
      if (target) {
        if (result.ok) {
          log.info('runtime install completed', {
            installId,
            ...target,
            durationMs: Date.now() - startedAt
          })
        } else {
          log.warn('runtime install failed', {
            installId,
            ...target,
            cancelled: controller.signal.aborted,
            error: result.error ?? 'Install failed.',
            durationMs: Date.now() - startedAt
          })
        }
      }
      return result
    } catch (error) {
      if (controller.signal.aborted) {
        if (target) {
          log.warn('runtime install cancelled', {
            installId,
            ...target,
            durationMs: Date.now() - startedAt
          })
        }
        return { installId, ok: false, error: 'Installation cancelled.' }
      }
      if (target) {
        log.error('runtime install errored', {
          installId,
          ...target,
          error: describeManagedInstallError(error),
          durationMs: Date.now() - startedAt
        })
      }
      throw error
    } finally {
      this.signInInstallId = undefined
      this.activeInstallAbort = undefined
      this.activeInstallCompletion = undefined
      lease.release()
      completion.resolve(cleanupFailure)
    }
  }

  async uninstallClaude(): Promise<RuntimeUninstallResult> {
    const settings = await this.repository.getSettings()
    const resolvedPath = settings.claude?.resolvedPath
    const wasActive = (settings.agentFrameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID) === 'claude-code'

    const ownsExecutable = resolvedPath && isManagedClaudePath(resolvedPath, this.configRoot)
    if (!ownsExecutable && !hasManagedClaudeAcp(this.configRoot))
      return { activeBackendAffected: false }

    if (ownsExecutable) {
      await uninstallManagedClaude(this.configRoot)
      await this.detectClaude()
    }
    await uninstallManagedClaudeAcp(this.configRoot)
    await this.autoSwitchAwayFrom('claude-code')
    return { activeBackendAffected: wasActive }
  }

  async uninstallOpencode(): Promise<RuntimeUninstallResult> {
    const settings = await this.repository.getSettings()
    const resolvedPath = settings.opencodePath
    const wasActive = (settings.agentFrameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID) === 'opencode'

    if (!resolvedPath || !isManagedOpencodePath(resolvedPath, this.configRoot)) {
      return { activeBackendAffected: false }
    }

    await uninstallManagedOpencode(this.configRoot)
    await this.detectOpencode()
    await this.autoSwitchAwayFrom('opencode')
    return { activeBackendAffected: wasActive }
  }

  async uninstallCodeBuddy(): Promise<RuntimeUninstallResult> {
    const settings = await this.repository.getSettings()
    const resolvedPath = settings.codebuddyPath
    const wasActive = (settings.agentFrameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID) === 'codebuddy'

    if (!resolvedPath || !isManagedCodeBuddyPath(resolvedPath, this.configRoot)) {
      return { activeBackendAffected: false }
    }

    await uninstallManagedCodeBuddy(this.configRoot)
    await this.detectCodeBuddy()
    await this.autoSwitchAwayFrom('codebuddy')
    return { activeBackendAffected: wasActive }
  }

  async uninstallCodex(): Promise<RuntimeUninstallResult> {
    const settings = await this.repository.getSettings()
    const resolvedPath = settings.codex?.resolvedPath
    const wasActive = (settings.agentFrameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID) === 'codex'

    if (!resolvedPath || !isManagedCodexPath(resolvedPath, this.configRoot)) {
      return { activeBackendAffected: false }
    }

    await uninstallManagedCodex(this.configRoot)
    await this.repository.clearCodexInfo()
    await this.detectCodex()
    await this.autoSwitchAwayFrom('codex')
    return { activeBackendAffected: wasActive }
  }

  isManagedCodexNativePath(path: string): boolean {
    return path === managedCodexBinary(this.configRoot)
  }

  isManagedRuntimePath(frameworkId: AgentFrameworkId, path: string): boolean {
    if (frameworkId === 'pi') return path === piAdapterPath({ configRoot: this.configRoot })
    if (frameworkId === 'claude-code') return isManagedClaudePath(path, this.configRoot)
    if (frameworkId === 'opencode') return isManagedOpencodePath(path, this.configRoot)
    if (frameworkId === 'codebuddy') return isManagedCodeBuddyPath(path, this.configRoot)
    return isManagedCodexPath(path, this.configRoot)
  }

  async isNpmAvailable(): Promise<boolean> {
    const signal = this.shutdownAbort.signal
    if (signal.aborted) return false
    if (performance.now() < this.npmAvailableUntil) return true

    // Startup settings and environment refresh both request the same host capability.
    this.pendingNpmAvailability ??= detectNpmAvailable(undefined, signal)
      .then(({ available }) => {
        if (available) this.npmAvailableUntil = performance.now() + RUNTIME_PROBE_REUSE_WINDOW_MS
        return available
      })
      .finally(() => {
        this.pendingNpmAvailability = undefined
      })
    return this.pendingNpmAvailability
  }

  async reserveOpenCodeUsagePort(): Promise<number> {
    return this.allocateOpenCodeUsagePort()
  }

  async resolveCodexProxyEnvironment(): Promise<SystemProxyEnvironment | undefined> {
    return this.resolveProxyEnvironment()
  }

  async materializeAgentSkills(
    settings: StoredSettings,
    configRoot: string,
    forcedSkillIds: ReadonlySet<string>,
    options: Readonly<{
      directoryLayout?: SkillDirectoryLayout
      connectorSkillNames?: readonly string[]
    }> = {}
  ): Promise<string[]> {
    return this.materializeSkillProjection(
      settings,
      configRoot,
      forcedSkillIds,
      options.connectorSkillNames === undefined
        ? this.connectors.enabledConnectorIds(settings.connectors)
        : ALL_CONNECTOR_IDS.filter((id) => options.connectorSkillNames!.includes(`mcp-${id}`)),
      options
    )
  }

  async prepareAgentSkillDiscovery(
    settings: StoredSettings,
    configRoot: string,
    _forcedSkillIds: ReadonlySet<string>,
    allowedNames?: readonly string[],
    options: Readonly<{ directoryLayout?: SkillDirectoryLayout }> = {}
  ): Promise<{
    connectorSkillNames: string[]
    allowedNames: string[]
    mainAllowedNames: string[]
    allowedPaths: string[]
  }> {
    // A parallel instance must never remove a document another instance is authorized to use.
    const connectorNames = await this.materializeSkillProjection(
      { ...settings, disabledSkillIds: [] },
      configRoot,
      new Set(),
      [...ALL_CONNECTOR_IDS],
      options
    )
    const skills = await this.skills.listHostSkills()
    const disabled = new Set(settings.disabledSkillIds ?? [])
    const mainConnectorNames = new Set(this.connectors.connectorSkillNames(settings.connectors))
    const entries = [
      ...skills.map((skill) => ({
        name: skill.name,
        path: join(
          configRoot,
          'skills',
          options.directoryLayout && options.directoryLayout !== 'app-owned'
            ? skill.name
            : `${OS_SKILL_PREFIX}${skill.id}`,
          'SKILL.md'
        ),
        enabled: isSkillEffectivelyEnabled(skill, disabled)
      })),
      ...connectorNames.map((name) => ({
        name,
        path: join(configRoot, 'skills', name, 'SKILL.md'),
        enabled: mainConnectorNames.has(name)
      }))
    ]
    const admitted = (entry: (typeof entries)[number]): boolean =>
      allowedNames === undefined ? entry.enabled : allowedNames.includes(entry.name)
    return {
      connectorSkillNames: connectorNames.filter((name) =>
        allowedNames === undefined ? mainConnectorNames.has(name) : allowedNames.includes(name)
      ),
      allowedNames: entries.filter(admitted).map(({ name }) => name),
      mainAllowedNames: entries.filter(({ enabled }) => enabled).map(({ name }) => name),
      allowedPaths: entries.filter(admitted).map(({ path }) => path)
    }
  }

  private async materializeSkillProjection(
    settings: StoredSettings,
    configRoot: string,
    forcedSkillIds: ReadonlySet<string>,
    bundledConnectorIds: string[],
    options: Readonly<{ directoryLayout?: SkillDirectoryLayout }> = {}
  ): Promise<string[]> {
    await this.skills.materializeSkills(
      configRoot,
      settings.disabledSkillIds ?? [],
      forcedSkillIds,
      options
    )
    await syncConnectorSkillDocs(join(configRoot, 'skills'), bundledConnectorIds)
    const customSkillSync = await syncMaterializedCustomServerSkillDocs(
      connectorSkillSourceDir(this.configRoot),
      join(configRoot, 'skills'),
      this.connectors.materializedCustomSkillNames()
    )
    for (const failure of customSkillSync.failures) {
      log.warn('Failed to materialize custom Connector Skill doc', failure)
    }
    return [
      ...bundledConnectorIds.map((id) => `mcp-${id}`),
      ...customSkillSync.materializedSkillNames
    ]
  }

  async materializeAgentConfigFiles(files: AgentConfigFile[] | undefined): Promise<void> {
    await writeAgentConfigFiles(files)
  }

  async provisionClaudeRuntimeConfig(
    settings: StoredSettings,
    forcedSkillIds: ReadonlySet<string> = new Set(),
    modelConfig?: ClaudeRuntimeModelConfig | null,
    includeSkillAndConnectorContext = true,
    allowedNames?: readonly string[]
  ): Promise<ClaudeRuntimeAssets & { mainAllowedNames: string[] }> {
    let mainAllowedNames: string[] = []
    const assets = await provisionClaudeRuntime({
      storageRoot: this.configRoot,
      provisionPrivateProfile: (privateProfileDir) =>
        provisionAppClaudePrivateProfile(privateProfileDir, modelConfig),
      materializeProjection: async (projectionRoot) => {
        const claudeProjectConfigRoot = join(projectionRoot, '.claude')
        if (!includeSkillAndConnectorContext) {
          await mkdir(join(claudeProjectConfigRoot, 'skills'), { recursive: true })
          return
        }
        const discovery = await this.prepareAgentSkillDiscovery(
          settings,
          claudeProjectConfigRoot,
          forcedSkillIds,
          allowedNames,
          { directoryLayout: 'agent-facing' }
        )
        mainAllowedNames = discovery.mainAllowedNames
      }
    })
    return { ...assets, mainAllowedNames }
  }

  async resolveClaudeExecutable(storedPath: string | undefined): Promise<string> {
    if (storedPath && (await this.pathExists(storedPath))) {
      const version = await this.detectDeps.getVersion(storedPath).catch(() => undefined)
      if (!isSupportedClaudeCliVersion(version)) throw new Error(CLAUDE_CLI_INCOMPATIBLE_MESSAGE)
      resolveClaudeAgentAcpEntry(this.configRoot)
      return storedPath
    }

    const detected = await detectClaude(this.detectDeps)
    if (detected.found && detected.path) {
      if (!isSupportedClaudeCliVersion(detected.version))
        throw new Error(CLAUDE_CLI_INCOMPATIBLE_MESSAGE)
      resolveClaudeAgentAcpEntry(this.configRoot)
      return detected.path
    }
    throw new Error(CLAUDE_EXECUTABLE_MISSING_MESSAGE)
  }

  async resolveOpencodeExecutable(storedPath: string | undefined): Promise<string> {
    if (storedPath && (await this.pathExists(storedPath))) return storedPath

    const detected = await detectOpencode(this.opencodeDetectDeps)
    if (!detected) {
      throw new Error(
        'opencode executable not found. Install opencode or set its path in settings.'
      )
    }
    return detected.resolvedPath
  }

  async supportsOpenCodeDesktop(executablePath: string, version: string): Promise<boolean> {
    const identity = await openCodeExecutableKey(executablePath)
    if (!identity) return false
    // Include the reported version because npm shims can outlive their target binary.
    const key = identity + ':' + version
    const cached = this.desktopProbe
    if (cached?.key === key && performance.now() < cached.expiresAt) return cached.result

    if (this.shutdownAbort.signal.aborted || this.installCoordinator.getActiveId() !== undefined)
      return false
    const result = this.trackDetection(async (signal) =>
      probeOpenCodeDesktop(executablePath, await this.allocateOpenCodeUsagePort(), signal)
    ).catch(() => false)
    const entry = { key, result, expiresAt: Infinity }
    this.desktopProbe = entry
    const supported = await result
    // Coalesce concurrent launches. Retry a transient startup failure after a short cooldown.
    if (!supported) entry.expiresAt = performance.now() + 60_000
    return supported
  }

  async probeOpencodeVersion(executablePath: string): Promise<string | undefined> {
    const probe = this.opencodeDetectDeps.probeVersion ?? this.opencodeDetectDeps.getVersion
    const executableKey = await openCodeExecutableKey(executablePath)
    if (!executableKey) return probe(executablePath)

    // The first turn and its metadata job each resolve a backend. Reuse only a completed probe.
    const cached = this.lastOpencodeLaunchProbe
    if (cached?.executableKey === executableKey && performance.now() < cached.expiresAt)
      return cached.version

    const version = await probe(executablePath)
    if (version) {
      this.lastOpencodeLaunchProbe = {
        executableKey,
        version,
        expiresAt: performance.now() + RUNTIME_PROBE_REUSE_WINDOW_MS
      }
    }
    return version
  }

  async resolveCodeBuddyExecutable(
    storedPath: string | undefined,
    site?: CodeBuddySite,
    signal?: AbortSignal
  ): Promise<string> {
    const detected = await this.trackDetection(
      (operationSignal) =>
        detectCodeBuddy(this.codebuddyDetectDeps, operationSignal, {
          storedPath,
          site,
          includeVersion: false
        }),
      signal
    )
    if (!detected) {
      throw new Error(
        'CodeBuddy executable not found. Install CodeBuddy or re-detect it in settings.'
      )
    }
    return detected.resolvedPath
  }

  async resolveCodexExecutable(
    storedPath: string | undefined,
    nativePath: string | undefined
  ): Promise<string> {
    void storedPath
    if (!nativePath) {
      throw new Error('Codex native executable not found. Re-detect or install Codex in settings.')
    }
    const adapterPath =
      this.codexDetectDeps.managedAdapterPath ?? managedCodexAdapterEntry(this.configRoot)
    if (!(await this.pathExists(adapterPath))) {
      throw new Error('Open-Science Codex ACP adapter not found. Install Codex in settings.')
    }

    const adapterOutput = await this.codexDetectDeps
      .getAdapterVersion(adapterPath)
      .catch(() => undefined)
    const adapterVersion = adapterOutput ? parseCodexVersion(adapterOutput) : undefined
    if (!adapterVersion) {
      throw new Error('Open-Science could not determine the Codex ACP adapter version.')
    }
    if (!isSupportedCodexAcpVersion(adapterVersion)) {
      throw new Error(buildUnsupportedCodexAcpVersionMessage(adapterVersion))
    }

    if (!isSupportedCodexCliVersion(await this.probeCodexNativeVersion(nativePath))) {
      throw new Error(CODEX_CLI_INCOMPATIBLE_MESSAGE)
    }

    await ensureManagedCodexContextUsage(adapterPath)
    return adapterPath
  }

  async probeCodexNativeVersion(nativePath: string | undefined): Promise<string | undefined> {
    if (!nativePath) return undefined
    const output = await this.codexDetectDeps.getCodexVersion(nativePath).catch(() => undefined)
    return output ? parseCodexVersion(output) : undefined
  }

  async runClaudeSubscriptionProbe(
    provider: ResolvedProvider,
    settings: StoredSettings
  ): Promise<ValidateProviderResult> {
    const executablePath = settings.claude?.resolvedPath
    if (!executablePath) {
      return {
        ok: false,
        category: 'unknown',
        message: 'Claude executable is not configured. Complete Claude detection in settings first.'
      }
    }

    const runtimeConfig = await this.provisionClaudeRuntimeConfig(settings)
    const envOverrides = buildProviderEnv(provider, {
      storageRoot: this.configRoot,
      claudeExecutablePath: executablePath,
      userClaudeConfigDir: this.userClaudeDir
    })
    const env = buildAgentSpawnEnv(augmentedPathEnv(process.env), envOverrides, executablePath)

    try {
      if (provider.type === 'claude-shared') {
        await this.executeClaudeProbe(executablePath, env, [
          '--settings',
          runtimeConfig.settingsPath,
          '--setting-sources',
          '',
          '--strict-mcp-config',
          '--permission-mode',
          'default',
          '--add-dir',
          runtimeConfig.skillProjection.root
        ])
      } else {
        await this.executeClaudeProbe(executablePath, env, [
          '--add-dir',
          runtimeConfig.skillProjection.root
        ])
      }
      return { ok: true, category: 'ok' }
    } catch (error) {
      if (isTimeoutError(error)) {
        return {
          ok: false,
          category: 'timeout',
          message:
            provider.type === 'claude-shared'
              ? 'Claude shared-profile validation timed out. Try again.'
              : 'Claude token validation timed out. Try again.'
        }
      }

      const category = classifyClaudeProbeFailure(error)
      const messages =
        provider.type === 'claude-shared'
          ? {
              auth: 'Claude rejected the shared profile. Sign in again and retry.',
              network:
                'Claude could not reach Anthropic while validating the shared profile. Check your network and try again.',
              unknown:
                'Claude could not run the shared-profile validation probe. Re-detect Claude and try again.'
            }
          : {
              auth: 'Claude rejected the setup token. Run `claude setup-token` again and paste a new token.',
              network:
                'Claude could not reach Anthropic while validating the token. Check your network and try again.',
              unknown:
                'Claude could not run the token validation probe. Re-detect Claude and try again.'
            }
      return { ok: false, category, message: messages[category] }
    }
  }

  private async resolveClaudeRuntime(
    settings: StoredSettings,
    probedVersion: string | null | undefined,
    signal: AbortSignal
  ): Promise<ClaudeDetectResult> {
    const cached = settings.claude
    if (cached?.resolvedPath) {
      const version =
        probedVersion === undefined
          ? await this.detectDeps.getVersion(cached.resolvedPath, signal)
          : (probedVersion ?? undefined)
      signal.throwIfAborted()
      if (version) {
        if (version !== cached.version) {
          await this.repository.setClaudeInfo({ resolvedPath: cached.resolvedPath, version })
        }
        return { found: true, path: cached.resolvedPath, version }
      }
    }
    return this.detectClaude(signal)
  }

  private async resolveOpencodeRuntime(
    settings: StoredSettings,
    probedVersion: string | null | undefined,
    signal: AbortSignal,
    deps: OpencodeDetectDeps
  ): Promise<ClaudeDetectResult> {
    const cachedPath = settings.opencodePath
    if (cachedPath) {
      const version =
        probedVersion === undefined
          ? await deps.getVersion(cachedPath, signal)
          : (probedVersion ?? undefined)
      signal.throwIfAborted()
      if (version) {
        if (version !== settings.opencodeVersion) {
          await this.repository.setOpencodeInfo(cachedPath, version)
        }
        return { found: true, path: cachedPath, version }
      }
    }

    const detected = await detectOpencode(deps, signal)
    signal.throwIfAborted()
    if (detected) {
      await this.repository.setOpencodeInfo(detected.resolvedPath, detected.version)
      return { found: true, path: detected.resolvedPath, version: detected.version }
    }
    if (cachedPath && !(await this.pathExists(cachedPath))) {
      signal.throwIfAborted()
      await this.repository.clearOpencodeInfo()
    }
    return { found: false }
  }

  private async resolveCodeBuddyRuntime(
    settings: StoredSettings,
    signal: AbortSignal,
    deps: CodeBuddyDetectDeps
  ): Promise<ClaudeDetectResult> {
    const cachedPath = settings.codebuddyPath
    const detected = await detectCodeBuddy(deps, signal, {
      storedPath: cachedPath,
      site: activeCodeBuddySite(settings)
    })
    signal.throwIfAborted()
    if (detected) {
      if (detected.resolvedPath !== cachedPath || detected.version !== settings.codebuddyVersion) {
        await this.repository.setCodeBuddyInfo(detected.resolvedPath, detected.version)
      }
      return { found: true, path: detected.resolvedPath, version: detected.version }
    }
    // A timeout, signed-out profile or unsupported site is not evidence of removal.
    if (cachedPath) {
      const removed = await stat(cachedPath).then(
        () => false,
        (error: NodeJS.ErrnoException) => error.code === 'ENOENT' || error.code === 'ENOTDIR'
      )
      signal.throwIfAborted()
      if (removed) await this.repository.clearCodeBuddyInfo()
    }
    return { found: false }
  }

  private async resolveCodexRuntime(
    settings: StoredSettings,
    probedRuntime: ConfiguredCodexRuntimeProbe | undefined,
    signal: AbortSignal,
    deps: CodexDetectDeps
  ): Promise<ClaudeDetectResult> {
    const cached = settings.codex
    const configuredProbe =
      probedRuntime ?? (await this.probeConfiguredCodexRuntime(cached, signal))
    signal.throwIfAborted()
    const cachedVersions = codexVersionsFromProbe(configuredProbe)
    const detectDeps = this.memoizedCodexDetectDeps(configuredProbe, deps)
    if (cached?.resolvedPath && cachedVersions) {
      await this.repository.setCodexInfo({ ...cached, ...cachedVersions })
      let nativeCliFound = !!cached.nativePath
      let nativeCliPath = cached.nativePath
      let nativeCliVersion = cachedVersions.nativeVersion

      if (!cached.nativePath) {
        nativeCliFound = true
        const { detectNativeCodex } = await import('./codex-detect')
        const nativeCodex = await detectNativeCodex(detectDeps, signal)
        if (nativeCodex) {
          nativeCliPath = nativeCodex.path
          nativeCliVersion = nativeCodex.version
        }
      }

      return {
        found: true,
        path: cached.resolvedPath,
        version: cachedVersions.version,
        codexComponents: {
          adapterFound: true,
          adapterPath: cached.resolvedPath,
          adapterVersion: cachedVersions.version,
          nativeCliFound,
          nativeCliPath,
          nativeCliVersion
        }
      }
    }

    const detected = await detectCodex(detectDeps, signal)
    signal.throwIfAborted()
    if (detected) {
      await this.repository.setCodexInfo({
        resolvedPath: detected.adapterPath,
        version: detected.adapterVersion,
        nativePath: detected.nativeCodexPath,
        nativeVersion: detected.nativeCodexVersion
      })
      let nativeCliFound = !!detected.nativeCodexPath
      let nativeCliPath = detected.nativeCodexPath
      let nativeCliVersion = detected.nativeCodexVersion

      if (!detected.nativeCodexPath) {
        nativeCliFound = true
        const { detectNativeCodex } = await import('./codex-detect')
        const nativeCodex = await detectNativeCodex(detectDeps, signal)
        if (nativeCodex) {
          nativeCliPath = nativeCodex.path
          nativeCliVersion = nativeCodex.version
        }
      }

      return {
        found: true,
        path: detected.adapterPath,
        version: detected.adapterVersion,
        codexComponents: {
          adapterFound: true,
          adapterPath: detected.adapterPath,
          adapterVersion: detected.adapterVersion,
          nativeCliFound,
          nativeCliPath,
          nativeCliVersion
        }
      }
    }

    if (cached?.resolvedPath && !(await this.pathExists(cached.resolvedPath))) {
      signal.throwIfAborted()
      await this.repository.clearCodexInfo()
    }

    const components = await detectCodexComponents(detectDeps, signal)
    // Retain discovered obsolete installs so Settings can offer repair with accurate versions.
    if (
      components.adapterPath &&
      components.adapterVersion &&
      components.nativeCliPath &&
      components.nativeCliVersion &&
      (!isSupportedCodexCliVersion(components.nativeCliVersion) ||
        !isSupportedCodexAcpVersion(components.adapterVersion))
    ) {
      await this.repository.setCodexInfo({
        resolvedPath: components.adapterPath,
        version: components.adapterVersion,
        nativePath: components.nativeCliPath,
        nativeVersion: components.nativeCliVersion
      })
      signal.throwIfAborted()
    }
    let diagnostic: string | undefined
    if (components.nativeCliFound && !isSupportedCodexCliVersion(components.nativeCliVersion)) {
      diagnostic = CODEX_CLI_INCOMPATIBLE_MESSAGE
    } else if (components.nativeCliFound && !components.adapterFound) {
      diagnostic = `Native Codex ${components.nativeCliVersion} is installed at ${components.nativeCliPath}, but the Codex ACP adapter required by Open-Science is missing.`
    } else if (!components.nativeCliFound && components.adapterFound) {
      diagnostic =
        components.adapterFailureReason === 'smoke-test-failed'
          ? `Codex ACP adapter ${components.adapterVersion} is installed at ${components.adapterPath}, but it failed to initialize (native Codex CLI may be missing or incompatible).`
          : components.adapterFailureReason === 'unsupported-version'
            ? `Codex ACP adapter ${components.adapterVersion} is installed at ${components.adapterPath}, but Open-Science requires ${MINIMUM_CODEX_ACP_VERSION} or later.`
            : `Codex ACP adapter is installed at ${components.adapterPath}, but version detection failed.`
    } else if (components.nativeCliFound && components.adapterFound) {
      if (components.adapterFailureReason === 'smoke-test-failed') {
        diagnostic = `Both native Codex ${components.nativeCliVersion} and ACP adapter ${components.adapterVersion} are installed, but the adapter failed to initialize with the native CLI.`
      } else if (components.adapterFailureReason === 'unsupported-version') {
        diagnostic = `Native Codex ${components.nativeCliVersion} and ACP adapter ${components.adapterVersion} are installed, but Open-Science requires ACP adapter ${MINIMUM_CODEX_ACP_VERSION} or later.`
      } else if (components.adapterFailureReason === 'version-probe-failed') {
        diagnostic = `Native Codex ${components.nativeCliVersion} is installed, and an ACP adapter exists at ${components.adapterPath}, but the adapter's version could not be determined.`
      }
    }

    return {
      found: false,
      diagnostic,
      codexComponents: {
        nativeCliFound: components.nativeCliFound,
        nativeCliPath: components.nativeCliPath,
        nativeCliVersion: components.nativeCliVersion,
        adapterFound: components.adapterFound,
        adapterPath: components.adapterPath,
        adapterVersion: components.adapterVersion,
        adapterFailureReason: components.adapterFailureReason
      }
    }
  }

  private async probeConfiguredCodexRuntime(
    codex: StoredCodexInfo | undefined,
    signal: AbortSignal
  ): Promise<ConfiguredCodexRuntimeProbe> {
    if (!codex?.resolvedPath) return {}
    const controlledAdapterPath =
      this.codexDetectDeps.managedAdapterPath ?? managedCodexAdapterEntry(this.configRoot)
    if (codex.resolvedPath !== controlledAdapterPath) return {}

    const [adapterOutput, nativeOutput] = await Promise.all([
      this.trackDetection(() =>
        this.codexDetectDeps.getAdapterVersion(codex.resolvedPath!, signal)
      ),
      codex.nativePath
        ? this.trackDetection(() => this.codexDetectDeps.getCodexVersion(codex.nativePath!, signal))
        : undefined
    ])
    return {
      adapter: { path: codex.resolvedPath, output: adapterOutput ?? null },
      ...(codex.nativePath
        ? { native: { path: codex.nativePath, output: nativeOutput ?? null } }
        : {})
    }
  }

  private memoizedCodexDetectDeps(
    probe: ConfiguredCodexRuntimeProbe,
    deps: CodexDetectDeps
  ): CodexDetectDeps {
    const adapterVersions = new Map<string, Promise<string | undefined>>()
    const nativeVersions = new Map<string, Promise<string | undefined>>()
    const smokeResults = new Map<string, Promise<boolean>>()
    if (probe.adapter) {
      adapterVersions.set(probe.adapter.path, Promise.resolve(probe.adapter.output ?? undefined))
    }
    if (probe.native) {
      nativeVersions.set(probe.native.path, Promise.resolve(probe.native.output ?? undefined))
    }

    const memoizedVersion = (
      cache: Map<string, Promise<string | undefined>>,
      path: string,
      read: (path: string) => Promise<string | undefined>
    ): Promise<string | undefined> => {
      const existing = cache.get(path)
      if (existing) return existing
      const pending = read(path)
      cache.set(path, pending)
      return pending
    }

    return {
      ...deps,
      getAdapterVersion: (path, signal) =>
        memoizedVersion(adapterVersions, path, (path) => deps.getAdapterVersion(path, signal)),
      getCodexVersion: (path, signal) =>
        memoizedVersion(nativeVersions, path, (path) => deps.getCodexVersion(path, signal)),
      smokeInitialize: (path, options, signal) => {
        const key = runtimeProbeFingerprint({
          codexAdapterPath: path,
          codexNativePath: options?.codexPath
        })
        const existing = smokeResults.get(key)
        if (existing) return existing
        const pending = deps.smokeInitialize(path, options, signal)
        smokeResults.set(key, pending)
        return pending
      }
    }
  }

  private async probeConfiguredRuntimes(
    settings: StoredSettings,
    signal: AbortSignal
  ): Promise<ConfiguredRuntimeProbe> {
    const [claudeVersion, opencodeVersion, codex] = await Promise.all([
      settings.claude?.resolvedPath
        ? this.trackDetection(() =>
            this.detectDeps.getVersion(settings.claude!.resolvedPath!, signal)
          )
        : undefined,
      settings.opencodePath
        ? this.trackDetection(() =>
            this.opencodeDetectDeps.getVersion(settings.opencodePath!, signal)
          )
        : undefined,
      this.probeConfiguredCodexRuntime(settings.codex, signal)
    ])
    return {
      fingerprint: storedRuntimeProbeFingerprint(settings),
      claudeVersion: claudeVersion ?? null,
      opencodeVersion: opencodeVersion ?? null,
      codex
    }
  }

  private takeReusableRuntimeProbe(
    slot: 'environmentCheckRuntimeProbe' | 'preflightRuntimeProbe',
    settings: StoredSettings
  ): ConfiguredRuntimeProbe | undefined {
    const reusable = this[slot]
    this[slot] = undefined
    if (!reusable) return undefined
    if (Date.now() - reusable.capturedAt > RUNTIME_PROBE_REUSE_WINDOW_MS) return undefined
    return reusable.probe.fingerprint === storedRuntimeProbeFingerprint(settings)
      ? reusable.probe
      : undefined
  }

  private storeReusableRuntimeProbe(
    slot: 'environmentCheckRuntimeProbe' | 'preflightRuntimeProbe',
    probe: ConfiguredRuntimeProbe
  ): void {
    this[slot] = { capturedAt: Date.now(), probe }
  }

  private storeResolvedRuntimeProbe(
    settings: StoredSettings,
    claudeRuntime: ClaudeDetectResult,
    opencodeRuntime: ClaudeDetectResult,
    codebuddyRuntime: ClaudeDetectResult,
    codexRuntime: ClaudeDetectResult
  ): void {
    const claudePath = claudeRuntime.found ? claudeRuntime.path : settings.claude?.resolvedPath
    const opencodePath = opencodeRuntime.found ? opencodeRuntime.path : settings.opencodePath
    const codebuddyPath = codebuddyRuntime.found ? codebuddyRuntime.path : settings.codebuddyPath
    const codexAdapterPath =
      codexRuntime.codexComponents?.adapterPath ??
      (codexRuntime.found ? codexRuntime.path : settings.codex?.resolvedPath)
    const codexNativePath =
      codexRuntime.codexComponents?.nativeCliPath ?? settings.codex?.nativePath
    const controlledAdapterPath =
      this.codexDetectDeps.managedAdapterPath ?? managedCodexAdapterEntry(this.configRoot)
    this.storeReusableRuntimeProbe('preflightRuntimeProbe', {
      fingerprint: runtimeProbeFingerprint({
        claudePath,
        opencodePath,
        codebuddyPath,
        codexAdapterPath,
        codexNativePath
      }),
      claudeVersion: claudeRuntime.found ? (claudeRuntime.version ?? null) : null,
      opencodeVersion: opencodeRuntime.found ? (opencodeRuntime.version ?? null) : null,
      codex: {
        ...(codexAdapterPath === controlledAdapterPath
          ? {
              adapter: {
                path: codexAdapterPath,
                output: codexRuntime.version ?? codexRuntime.codexComponents?.adapterVersion ?? null
              }
            }
          : {}),
        ...(codexNativePath
          ? {
              native: {
                path: codexNativePath,
                output: codexRuntime.codexComponents?.nativeCliVersion ?? null
              }
            }
          : {})
      }
    })
  }

  private async autoSwitchAwayFrom(uninstalled: AgentFrameworkId): Promise<void> {
    await this.repository.setAgentFramework(DEFAULT_AGENT_FRAMEWORK_ID, uninstalled)
  }

  private async pathExists(path: string): Promise<boolean> {
    try {
      await access(path, constants.X_OK)
      return true
    } catch {
      return false
    }
  }
}
