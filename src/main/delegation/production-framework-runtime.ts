import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'
import { notebookExecutionIntent } from '../notebook/execution-intent'
import { createHash } from 'node:crypto'
import { resolveEffectiveSpecialistSkills } from '@aipoch/specialists'
import { OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION } from '../skills/runtime-mcp-constants'
import { DelegatedProcessOwnership } from './process-ownership'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { chmod, lstat, mkdir, readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { filterSpecialistConnectorSkills } from '../../shared/specialist'
import {
  materializeSessionConversationGraph,
  type PersistedChatSession
} from '../../shared/session-persistence'
import {
  DEFAULT_PERMISSION_PROFILE,
  type PermissionProfileId
} from '../../shared/permission-profiles'
import {
  releaseResolvedAgentBackendLeases,
  type AgentModelConfig,
  type AgentProcessSpawner,
  type AgentSpawnInput,
  type ResolvedAgentBackend,
  type SessionSetup
} from '../agent-framework'
import { removeRuntimeProfile } from '../acp/restricted-runtime-profile'
import { createAcpRuntime, type AcpRuntimeCompositionOptions } from '../acp/runtime-composition'
import {
  DelegateSessionRegistry,
  type DelegateSessionContext
} from '../acp/delegate-session-context'
import type { NotebookLocalRpcServer } from '../notebook/local-rpc-server'
import type { NotebookRpcConnection } from '../notebook/mcp-server'
import type { SessionKey } from './session-records'
import type {
  AcpDelegateExecutionCallbacks,
  AcpDelegateRuntime,
  PreparedDelegateExecution
} from './acp-execution'
import { DelegateIdleBudget, DelegateRuntimePool } from './delegate-runtime-pool'
import { assertCodexLaunchIsolated } from './codex-execution'
import { assertPiNativeDelegationDisabled } from './pi-execution'
import { probeCodexDelegation, type CodexCapabilities } from './codex-capabilities'
import { DurableDelegatedWorkError } from './durable-delegated-work'
import type {
  CertifyDelegateBackend,
  DelegateExecutionBackendClaim,
  DelegateExecutionInput
} from './execution-port'
import {
  prepareOpenCodeRuntime,
  type PreparedOpenCodeRuntime
} from './opencode-runtime-preparation'
import {
  createProductionDelegatedFrameworks,
  type PreparedProductionFrameworkScope,
  type ProductionDelegatedFrameworks
} from './production-frameworks'

type ProductionFrameworkRuntimeOptions = Readonly<{
  capacity: number
  dataRoot: string
  runtime: Omit<
    AcpRuntimeCompositionOptions,
    | 'notebookRpcServer'
    | 'fixedBackend'
    | 'runtimeCallbacks'
    | 'delegatedNotebookConnection'
    | 'delegatedArtifactCurrentRunFile'
    | 'spawnAgent'
    | 'delegatedWork'
    | 'preparedSkills'
  > & {
    // Provider Session IDs identify Attempts. Durable mutations belong to the parent Session.
    sessionPersistenceCoordinator?: never
  }
  notebookRpcServer(): NotebookLocalRpcServer
  readSession(key: SessionKey): Promise<PersistedChatSession | undefined>
  resolvePermissionProfile?(sessionId: string): PermissionProfileId | undefined
  /**
   * Share one framework process between Attempts that resolve the same process configuration.
   * OpenCode, Codex and Pi can reuse a compatible process across batches. The built-in Agent
   * can reuse a compatible process within one multi-child admission.
   * Off by default: the shared runtime changes Attempt isolation and cleanup guarantees.
   */
  shareDelegateRuntimes?: boolean
}>

const DELEGATED_CHILD_SYSTEM_PROMPT_APPEND = [
  'You are a Subagent executing a delegated Attempt for the Main Agent.',
  'Your final response is automatically preserved as the canonical terminal result for this Attempt, including ordinary conclusions, change summaries, validation results, Artifacts, and any required structured output.',
  "Use host.sendFrameMessage('parent', ...) only while the Attempt is still running when the Main Agent needs an early actionable update, must answer a question, or must coordinate around a blocker or material risk.",
  'When a structured-output schema is configured, submitting it with host.submitOutput(value) remains mandatory; that submission supplements and never replaces your ordinary final response.',
  'Do not duplicate your final response through parent messaging when completing normally.'
].join(' ')

// An idle shared runtime is closed after this long. Delegated Attempts arrive in bursts, so the
// window only has to cover the next fan-out of the same configuration.
const SHARED_RUNTIME_IDLE_MS = 3 * 60 * 1000

const log = createLogger('delegation:framework-runtime')

type SharedDelegateRuntime = Readonly<{
  runtime: ReturnType<typeof createAcpRuntime>
  sessions: DelegateSessionRegistry
  home: string
}>

type SharedDelegateRuntimeConfig = Readonly<{
  backend: ResolvedAgentBackend
  codexCapabilities?: CodexCapabilities
  home: string
  projectId: string
  sessionId: string
  frameworkId: string
  /** Pooled Attempts with the same Specialist Skill scope share one prepared configuration. */
  specialist?: SharedSpecialistScope
}>

type SharedDelegateRuntimePool = DelegateRuntimePool<
  SharedDelegateRuntime,
  SharedDelegateRuntimeConfig
>

// Everything OpenCode reads once at process start, plus the delegated Session the pool belongs to.
// Credentials are hashed rather than stored in the key.
type SharedSpecialistScope = Readonly<{
  profileId: string
  revision: number
  skillIds: readonly string[]
  frameworkNames: readonly string[]
  connectorSkills: readonly string[]
  prepareSkills: NonNullable<
    AcpRuntimeCompositionOptions['settingsService']['prepareDelegatedSkills']
  >
}>

// Provider Session options are JSON. Preserve array order while ignoring object insertion order.
const canonicalSessionOptions = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalSessionOptions)
  if (value === null || typeof value !== 'object') return value
  const options = value as Record<string, unknown>
  return Object.fromEntries(
    Object.keys(options)
      .sort()
      .map((key) => [key, canonicalSessionOptions(options[key])])
  )
}

const sharedDelegateRuntimeKey = (
  backend: ResolvedAgentBackend,
  session: Readonly<{ projectId: string; sessionId: string }>,
  specialist?: SharedSpecialistScope,
  launchFiles: ReadonlyArray<readonly [string, string]> = [],
  delegateBatchId?: string,
  codexRuntimeKey?: string
): string => {
  const args = backend.args ?? []
  // prepareOpenCodeRuntime replaces the 1.x usage listener with a pool-owned one.
  const ownsUsageListener = Boolean(backend.opencodeUsageApi && backend.opencodeMajorVersion !== 2)
  const processArgs = ownsUsageListener
    ? args.filter(
        (arg, index) =>
          !/^--(?:port|hostname)(?:=|$)/.test(arg) &&
          args[index - 1] !== '--port' &&
          args[index - 1] !== '--hostname'
      )
    : args
  const processEnv = Object.entries(backend.env).filter(
    ([name]) => !ownsUsageListener || name !== 'OPENCODE_SERVER_PASSWORD'
  )
  return createHash('sha256')
    .update(
      JSON.stringify({
        delegateBatchId,
        codexRuntimeKey,
        framework: backend.framework.id,
        executablePath: backend.executablePath,
        args: processArgs,
        env: processEnv.sort(([left], [right]) => left.localeCompare(right)),
        ownsUsageListener,
        backendId: backend.backendId,
        providerId: backend.providerId,
        modelRoute: backend.modelRoute,
        sessionModel: backend.sessionModel,
        // Initialize-time launch inputs: a pooled process keeps the credential, provider route and
        // transport it was started with, so any change must start a fresh process.
        authentication: backend.authentication ?? null,
        providerConfiguration: backend.providerConfiguration ?? null,
        codexSubscriptionTransport: backend.codexSubscriptionTransport ?? null,
        sessionOptions: canonicalSessionOptions(backend.sessionOptions ?? {}),
        proxyEnvironmentMode: backend.proxyEnvironmentMode,
        majorVersion: backend.opencodeMajorVersion,
        files: (backend.opencodeConfigFiles ?? []).map((file) => [file.path, file.content]),
        launchFiles,
        projectId: session.projectId,
        sessionId: session.sessionId,
        ...(specialist
          ? {
              specialist: {
                profileId: specialist.profileId,
                revision: specialist.revision,
                skillIds: [...specialist.skillIds].sort(),
                frameworkNames: [...specialist.frameworkNames].sort(),
                connectorSkills: [...specialist.connectorSkills].sort()
              }
            }
          : {})
      })
    )
    .digest('hex')
}

// Pi reads its model catalog from the admitted agent directory, which the pool copies once into its
// shared home. Key on that file's content so a changed catalog never reuses a stale process.
const piLaunchFiles = async (
  backend: ResolvedAgentBackend
): Promise<ReadonlyArray<readonly [string, string]>> => {
  const args = backend.args ?? []
  const agentDirectory = args[0] === '--agent-dir' ? args[1] : undefined
  if (!agentDirectory) return []
  const models = join(agentDirectory, 'models.json')
  return [[models, await readFile(models, 'utf8')]]
}
const withDelegatedChildContext = (backend: ResolvedAgentBackend): ResolvedAgentBackend => ({
  ...backend,
  systemPromptAppends: [
    ...(backend.systemPromptAppends ?? []),
    DELEGATED_CHILD_SYSTEM_PROMPT_APPEND
  ]
})

const sessionSetup = (backend: ResolvedAgentBackend): SessionSetup =>
  backend.framework.buildSessionSetup({
    systemPromptAppends: [
      ...(backend.systemPromptAppends ?? []),
      ...(backend.persistentSystemPrompt ? [backend.persistentSystemPrompt] : [])
    ],
    ...(backend.sessionOptions ? { sessionOptions: backend.sessionOptions } : {})
  })

// Called before a child is spawned or after its process tree is confirmed reaped.
// Skip remaining symlinks so cleanup does not chmod their external targets.
const makeRuntimeCopyRemovable = async (path: string): Promise<void> => {
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (!entry || entry.isSymbolicLink()) return
  if (entry.isDirectory()) {
    await chmod(path, (entry.mode & 0o777) | 0o700)
    for (const child of await readdir(path, { withFileTypes: true })) {
      if (child.isDirectory() || (process.platform === 'win32' && child.isFile())) {
        await makeRuntimeCopyRemovable(join(path, child.name))
      }
    }
  } else if (process.platform === 'win32' && entry.isFile()) {
    // Windows also checks the readonly file attribute when deleting a file.
    await chmod(path, (entry.mode & 0o777) | 0o600)
  }
}

const createProductionDelegatedFrameworkRuntime = (
  options: ProductionFrameworkRuntimeOptions
): ProductionDelegatedFrameworks & {
  shutdown(): Promise<void>
  shutdownScope(scope: { projectId: string; sessionId?: string }): Promise<void>
} => {
  let standaloneOwnership: DelegatedProcessOwnership | undefined
  const pools = new Map<SessionKey, SharedDelegateRuntimePool>()
  const idleBudget = new DelegateIdleBudget()
  let draining: Promise<void> | undefined
  const frameworks = createProductionDelegatedFrameworks({
    capacity: options.capacity,
    async certify(session, suppliedOwnership) {
      const ownership =
        suppliedOwnership ??
        (standaloneOwnership ??= new DelegatedProcessOwnership(options.dataRoot))
      const frameworkId = session.agentFrameworkId
      if (!frameworkId) throw new Error('Delegated Work Session has no framework identity.')
      const preparedAttempts = new Map<
        string,
        Readonly<{
          backend: ResolvedAgentBackend
          sharedConfig?: SharedDelegateRuntimeConfig
          connection: NotebookRpcConnection
          preparedSkills?: AcpRuntimeCompositionOptions['preparedSkills']
          assertProcessAdmission(): void
          registerOpenCodeStoreRelease(release: () => void): void
          sharedCleanup: { retry?: () => Promise<void> }
        }>
      >()
      // Each entry owns a process and its prepared Specialist configuration.
      const poolId = { projectId: session.projectId, sessionId: session.id }
      // Both pooled and dedicated Attempts belong to this root. Re-read it for each decision
      // so a downgrade takes effect before the provider acknowledges the root mode change.
      const resolveProfile = options.resolvePermissionProfile
      const permissionProfileCeiling = resolveProfile
        ? () => resolveProfile(poolId.sessionId) ?? DEFAULT_PERMISSION_PROFILE
        : undefined
      const getPool = (): SharedDelegateRuntimePool => {
        if (draining) throw new Error('Shared delegate runtimes are shutting down.')
        const existing = pools.get(poolId)
        if (existing) return existing
        const sharedRuntimes = new DelegateRuntimePool<
          SharedDelegateRuntime,
          SharedDelegateRuntimeConfig
        >({
          // The built-in Agent only serves this batch; a later batch has its own admission.
          idleMs: frameworkId === 'open-science-agent' ? 0 : SHARED_RUNTIME_IDLE_MS,
          idleBudget,
          onEmpty: () => {
            if (pools.get(poolId) === sharedRuntimes) pools.delete(poolId)
          },
          onDisposeError: (_key, error) =>
            log.warn('Shared delegate runtime cleanup failed.', diagnosticErrorFields(error)),
          async create(key, config) {
            let prepared: PreparedOpenCodeRuntime | undefined
            const sharedId = `shared-runtime-${key.slice(0, 32)}`
            const processScope = {
              projectId: config.projectId,
              sessionId: config.sessionId,
              frameId: sharedId,
              attemptId: sharedId,
              frameworkId: config.frameworkId
            }
            const releasePreparation = async (): Promise<void> => {
              prepared?.dispose()
              await makeRuntimeCopyRemovable(config.home)
              await removeRuntimeProfile(config.home, 10)
            }
            // The home path is deterministic per configuration, so an interrupted run (crash or
            // failed cleanup) can leave its profile and session files behind. Settle any process
            // still recorded for this scope first. If that cannot be proven, keep the home and the
            // ownership receipt so cleanup can be retried; deleting it could strand a live process.
            await ownership.recover(processScope, true)
            ownership.assertClear(processScope)
            try {
              await releasePreparation()
              await mkdir(config.home, { recursive: true, mode: 0o700 })
              // OpenCode reads its provider, model and agent configuration once at start, so a
              // pooled process bakes the Specialist scope in. Codex and Pi scope Skills per
              // Session instead and only need the isolated profile in the shared home.
              let backend = config.backend
              let preparedSkills: AcpRuntimeCompositionOptions['preparedSkills']
              let spawnInput: AgentSpawnInput
              if (config.frameworkId === 'opencode') {
                prepared = await prepareOpenCodeRuntime(config.backend, config.home)
                backend = prepared.backend
              } else if (
                config.frameworkId === 'pi' ||
                config.frameworkId === 'codex' ||
                config.frameworkId === 'open-science-agent'
              ) {
                const prepare = config.backend.framework.prepareDelegatedSpawn
                if (!prepare)
                  throw new Error(
                    `Shared ${config.frameworkId} delegation cannot prepare an isolated launch.`
                  )
                spawnInput = await prepare.call(
                  config.backend.framework,
                  config.backend,
                  config.home
                )
                // The shared process must satisfy the same certification guard as a per-Attempt
                // launch; the Attempt no longer spawns one to be audited.
                if (config.frameworkId === 'pi') assertPiNativeDelegationDisabled(spawnInput)
                else if (config.frameworkId === 'codex') {
                  assertCodexLaunchIsolated(spawnInput, config.home)
                  if (!config.codexCapabilities)
                    throw new Error('Missing Codex capability evidence.')
                  config.codexCapabilities.assertCurrent(spawnInput)
                }
              } else {
                throw new Error(`Framework ${config.frameworkId} cannot share a delegated runtime.`)
              }
              if (config.specialist) {
                const specialist = await prepareSharedSpecialist(
                  backend,
                  config.home,
                  config.frameworkId,
                  config.specialist
                )
                backend = specialist.backend
                preparedSkills = specialist.preparedSkills
              }
              // OpenCode's launch carries the provider and Skill configuration in its environment.
              if (config.frameworkId === 'opencode') {
                spawnInput = {
                  executablePath: backend.executablePath,
                  args: backend.args ?? [],
                  env: backend.env,
                  proxyEnvironmentMode: backend.proxyEnvironmentMode
                }
              }
              const sessions = new DelegateSessionRegistry()
              const spawnProcess = ownership.createProcessSpawner(processScope)
              const storeReleases = new Set<() => void>()
              const runtime = createAcpRuntime({
                ...options.runtime,
                permissionProfileCeiling,
                // A lost connection makes the process unusable for later Attempts; never hand it out
                // again. Attempts still attached fail through their own runtime callbacks.
                onDisconnected: () => {
                  log.warn('shared delegate runtime lost its connection', {
                    framework: config.frameworkId
                  })
                  void sharedRuntimes.evict(key, value)
                  options.runtime.onDisconnected?.()
                },
                notebookRpcServer: options.notebookRpcServer(),
                fixedBackend: withDelegatedChildContext(backend),
                preparedSkills,
                delegateSessions: sessions,
                delegatedRuntimeHome: config.home,
                registerOpenCodeStoreRelease: (release) => storeReleases.add(release),
                spawnProcess,
                spawnAgent: () => {
                  config.codexCapabilities?.assertCurrent(spawnInput)
                  return backend.framework.spawn({ ...spawnInput, spawnProcess })
                }
              })
              const value: SharedDelegateRuntime = { runtime, sessions, home: config.home }
              // Pool reuse and cold starts are the inputs for tuning the idle window.
              log.info('shared delegate runtime started', {
                framework: config.frameworkId,
                specialist: config.specialist !== undefined
              })
              let shutdown: Promise<boolean> | undefined
              let recordedOwnership = false
              return {
                value,
                async dispose() {
                  recordedOwnership ||= ownership.receipts(processScope).length > 0
                  // A second shutdown on a detached coordinator cannot prove the old tree exited.
                  shutdown ??= runtime.shutdownForQuit().then(
                    ({ reaped }) => reaped,
                    () => false
                  )
                  const reaped = await shutdown
                  await ownership.recover(processScope, true)
                  ownership.assertClear(processScope)
                  if (!reaped && !recordedOwnership)
                    throw new Error(
                      'Shared delegate runtime process cleanup could not be confirmed.'
                    )
                  for (const release of storeReleases) release()
                  await releasePreparation()
                }
              }
            } catch (error) {
              await releasePreparation()
              throw error
            }
          }
        })
        pools.set(poolId, sharedRuntimes)
        return sharedRuntimes
      }
      // Resolves the Specialist's effective Skill scope. A pooled runtime materializes it into the
      // shared home instead of an Attempt home, so the pool key carries the scope identity.
      const resolveSpecialistScope = async (profileId: string): Promise<SharedSpecialistScope> => {
        const specialist = await options.runtime.specialistService?.resolveRunnableById(profileId)
        const prepareSkills = options.runtime.settingsService.prepareDelegatedSkills
        if (!specialist?.enabled || !prepareSkills)
          throw new Error('Delegated Specialist Skill preparation is unavailable.')
        const effective = resolveEffectiveSpecialistSkills(
          specialist,
          await options.runtime.settingsService.listSpecialistSkillCatalog()
        )
        if (effective.kind !== 'specialist')
          throw new Error('Delegated Specialist Skill scope is unavailable.')
        const settingsService = options.runtime.settingsService
        const [connectorNames, connectors] = await Promise.all([
          settingsService.provisionedConnectorSkillNames(),
          settingsService.getConnectors()
        ])
        const namesById = new Map(
          (connectors?.customMcpServers ?? []).map((server) => [server.id, server.name])
        )
        const publicName = (id: string): string => namesById.get(id) ?? id
        const connectorSkills = filterSpecialistConnectorSkills(connectorNames, {
          ...specialist,
          selectedCapabilities: {
            ...specialist.selectedCapabilities,
            connectorIds: specialist.selectedCapabilities.connectorIds.map(publicName)
          },
          fullAccess: {
            ...specialist.fullAccess,
            excludedConnectorIds: specialist.fullAccess.excludedConnectorIds.map(publicName)
          }
        })
        return {
          profileId: specialist.id,
          revision: specialist.revision,
          skillIds: [...effective.skillIds],
          frameworkNames: [...effective.frameworkNames],
          connectorSkills: [...connectorSkills],
          prepareSkills
        }
      }
      // Materializes a Specialist's Skill projection once in the pooled home. A shared runtime's
      // Session options are runtime-wide, so an Attempt home would never be read by the loader.
      const prepareSharedSpecialist = async (
        backend: ResolvedAgentBackend,
        home: string,
        frameworkId: string,
        scope: SharedSpecialistScope
      ): Promise<{
        backend: ResolvedAgentBackend
        preparedSkills: NonNullable<AcpRuntimeCompositionOptions['preparedSkills']>
      }> => {
        const root =
          frameworkId === 'opencode'
            ? join(home, 'config', 'opencode')
            : frameworkId === 'codex'
              ? home
              : join(home, 'skill-runtime')
        const preparedSkills = await scope.prepareSkills.call(
          options.runtime.settingsService,
          root,
          scope.skillIds,
          scope.connectorSkills
        )
        const allowed = new Set([...scope.frameworkNames, ...scope.connectorSkills])
        const catalog = preparedSkills.catalog.filter(({ name }) => allowed.has(name))
        const sessionOptions = backend.sessionOptions ?? {}
        if (frameworkId !== 'opencode') {
          const skillRuntime = sessionOptions[OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION] as
            Record<string, unknown> | undefined
          if (
            frameworkId === 'codex' &&
            (typeof skillRuntime?.command !== 'string' ||
              typeof skillRuntime.entryPath !== 'string')
          )
            throw new Error('Delegated Specialist Skill loader is unavailable.')
          return {
            preparedSkills: { ...preparedSkills, skillIds: [...scope.skillIds], catalog },
            backend: {
              ...backend,
              sessionOptions: {
                ...sessionOptions,
                [OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION]: {
                  ...skillRuntime,
                  root,
                  skillsDirectory: join(root, 'skills')
                }
              }
            }
          }
        }
        const config = JSON.parse(backend.env.OPENCODE_CONFIG_CONTENT ?? '{}')
        return {
          // The pool removes the entire private projection after confirming process exit.
          preparedSkills: { ...preparedSkills, skillIds: [...scope.skillIds], catalog },
          backend: {
            ...backend,
            env: {
              ...backend.env,
              OPENCODE_CONFIG_CONTENT: JSON.stringify({
                ...config,
                permission: {
                  ...config.permission,
                  skill: {
                    '*': 'deny',
                    ...Object.fromEntries(catalog.map(({ name }) => [name, 'ask']))
                  },
                  external_directory: {
                    '*': 'deny',
                    ...Object.fromEntries(
                      catalog.map(({ path }) => [join(dirname(path), '*'), 'allow'])
                    )
                  }
                }
              })
            },
            sessionOptions: {
              ...backend.sessionOptions,
              [OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION]: {
                ...(backend.sessionOptions?.[OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION] as
                  Record<string, unknown> | undefined),
                nativeAllowedNames: catalog.map(({ name }) => name)
              }
            }
          }
        }
      }
      // The exact provider/model is validated by admission's model resolver. This certification hook
      // must not read the process-wide Active model, which may differ from the originating Session.
      const assertProviderAvailable = async (): Promise<void> => undefined
      // Evidence belongs to a single in-memory model admission, never a version or saved path.
      const evidence = new WeakMap<ResolvedAgentBackend, CodexCapabilities>()
      const certifyBackend: CertifyDelegateBackend = async ({ snapshot, backendLease }) => {
        let claim: DelegateExecutionBackendClaim | undefined
        try {
          if (backendLease) claim = backendLease.claim()
          else {
            const settings = options.runtime.settingsService
            if (!settings.resolveAdmittedSubagentBackend)
              throw new Error('Admitted delegated backend resolution is unavailable.')
            const backend = await settings.resolveAdmittedSubagentBackend(snapshot)
            claim = { backend, release: () => releaseResolvedAgentBackendLeases(backend) }
          }
          evidence.set(claim.backend, await probeCodexDelegation(claim.backend))
          return claim
        } catch {
          await claim?.release().catch(() => undefined)
          throw new DurableDelegatedWorkError(
            'unsupported_framework',
            'Codex native delegation entry points could not be certified.'
          )
        }
      }
      const prepareScope = async (
        input: DelegateExecutionInput
      ): Promise<PreparedProductionFrameworkScope> => {
        if (
          input.session.projectId !== poolId.projectId ||
          input.session.sessionId !== poolId.sessionId
        ) {
          throw new Error('Delegated Attempt does not belong to the certified Session.')
        }
        const permissionPrompts = input.permissionPrompts
        if (!input.workspaceCwd) throw new Error('Delegated Attempt has no prepared Frame cwd.')
        if (!input.executionModel) {
          throw new Error('Delegated Attempt has no admitted model snapshot.')
        }
        ownership.assertClear({ ...input.session, frameId: input.frameId })
        const resolveAdmitted = options.runtime.settingsService.resolveAdmittedSubagentBackend
        if (!input.executionBackend && !resolveAdmitted) {
          throw new Error('Admitted delegated backend resolution is unavailable.')
        }
        const releaseResolvedBackend = input.executionBackend === undefined
        const backend =
          input.executionBackend ??
          (await resolveAdmitted!.call(options.runtime.settingsService, input.executionModel))
        if (backend.framework.id !== frameworkId) {
          if (releaseResolvedBackend) await releaseResolvedAgentBackendLeases(backend)
          throw new Error('Resolved delegated backend changed framework during admission.')
        }
        const runtimeHome = join(
          options.dataRoot,
          'delegation',
          input.session.projectId,
          input.session.sessionId,
          'runtime',
          input.attemptId
        )
        const removeRuntimeHome = async (): Promise<void> => {
          // OpenCode copies Main's read-only Skills even without a Specialist. Clear only
          // this Attempt's projection before removing its home, also after partial setup.
          if (frameworkId === 'opencode') {
            await makeRuntimeCopyRemovable(runtimeHome)
          }
          await removeRuntimeProfile(runtimeHome, 10)
        }
        let processCleanupStarted = false
        const openCodeStoreReleases = new Set<() => void>()
        const assertProcessAdmission = (): void => {
          if (processCleanupStarted) throw new Error('Delegated Attempt cleanup has started.')
        }
        const registerOpenCodeStoreRelease = (release: () => void): void => {
          assertProcessAdmission()
          openCodeStoreReleases.add(release)
        }
        let openCodeRuntime: PreparedOpenCodeRuntime | undefined
        let preparedSkills: AcpRuntimeCompositionOptions['preparedSkills']
        try {
          const codexCapabilities =
            frameworkId === 'codex'
              ? (evidence.get(backend) ?? (await probeCodexDelegation(backend)))
              : undefined
          codexCapabilities?.assertCurrent(backend)
          await mkdir(runtimeHome, { recursive: true, mode: 0o700 })
          const durable = await options.readSession(input.session)
          const graph = durable && materializeSessionConversationGraph(durable).conversationGraph
          const frame = graph?.frames.find((candidate) => candidate.id === input.frameId)
          const branch = graph?.branches.find((candidate) => candidate.id === frame?.activeBranchId)
          const prompt = graph?.messages.find(
            (candidate) => candidate.id === branch?.headMessageId && candidate.role === 'user'
          )
          if (!durable || !graph || !frame || !branch || !prompt) {
            throw new Error('Delegated Attempt has no durable Frame provenance.')
          }
          const specialistScope = input.profile
            ? await resolveSpecialistScope(input.profile)
            : undefined
          const harnessBatchId =
            frameworkId === 'open-science-agent' && input.executionBackend
              ? input.delegateBatchId
              : undefined
          const shareableFramework =
            frameworkId === 'opencode' ||
            frameworkId === 'pi' ||
            frameworkId === 'codex' ||
            harnessBatchId !== undefined
          // Codex keeps Skill roots in one process-wide registry, so a Session that grants extra
          // directories would race every other Session in the pool. Keep those Attempts separate.
          const extraRootsBlockSharing =
            frameworkId === 'codex' &&
            Array.isArray(backend.sessionOptions?.additionalDirectories) &&
            backend.sessionOptions.additionalDirectories.length > 0
          const sharedRuntimeKey =
            shareableFramework && options.shareDelegateRuntimes === true && !extraRootsBlockSharing
              ? sharedDelegateRuntimeKey(
                  backend,
                  input.session,
                  specialistScope,
                  frameworkId === 'pi' ? await piLaunchFiles(backend) : [],
                  harnessBatchId,
                  codexCapabilities?.key
                )
              : undefined
          const sharedConfig = sharedRuntimeKey
            ? {
                backend,
                codexCapabilities,
                home: join(
                  options.dataRoot,
                  'delegation',
                  input.session.projectId,
                  input.session.sessionId,
                  'shared-runtimes',
                  sharedRuntimeKey.slice(0, 24)
                ),
                projectId: input.session.projectId,
                sessionId: input.session.sessionId,
                frameworkId,
                ...(specialistScope ? { specialist: specialistScope } : {})
              }
            : undefined
          if (frameworkId === 'opencode' && !sharedRuntimeKey) {
            openCodeRuntime = await prepareOpenCodeRuntime(backend, runtimeHome)
          }
          // Spawn preparation copies authentication/configuration first; project Skills afterwards
          // so copied Main configuration cannot overwrite the Attempt-owned bound packages.
          // For a pooled process, the pool prepares the launch once in its own home.
          const delegatedSpawn =
            sharedRuntimeKey && frameworkId !== 'opencode'
              ? undefined
              : await backend.framework.prepareDelegatedSpawn?.(backend, runtimeHome)
          let runtimeBackend = openCodeRuntime?.backend ?? backend
          // A pooled runtime materializes the Specialist projection in the shared home, because a
          // shared runtime's Session options are runtime-wide and cannot point at this Attempt.
          if (specialistScope && !sharedRuntimeKey) {
            const { skillIds, frameworkNames, connectorSkills, prepareSkills } = specialistScope
            const root =
              frameworkId === 'opencode'
                ? join(runtimeHome, 'config', 'opencode')
                : frameworkId === 'codebuddy'
                  ? join(runtimeHome, 'codebuddy', 'skill-runtime')
                  : frameworkId === 'codex'
                    ? runtimeHome
                    : join(runtimeHome, 'skill-runtime')
            const configRoot =
              frameworkId === 'claude-code' || frameworkId === 'codebuddy'
                ? join(root, '.claude')
                : root
            const settingsService = options.runtime.settingsService
            preparedSkills = await prepareSkills.call(
              settingsService,
              configRoot,
              skillIds,
              connectorSkills
            )
            if (frameworkId === 'opencode') {
              const allowed = new Set([...frameworkNames, ...connectorSkills])
              const catalog = preparedSkills.catalog.filter(({ name }) => allowed.has(name))
              const config = JSON.parse(runtimeBackend.env.OPENCODE_CONFIG_CONTENT ?? '{}')
              runtimeBackend = {
                ...runtimeBackend,
                env: {
                  ...runtimeBackend.env,
                  OPENCODE_CONFIG_CONTENT: JSON.stringify({
                    ...config,
                    permission: {
                      ...config.permission,
                      skill: {
                        '*': 'deny',
                        ...Object.fromEntries(catalog.map(({ name }) => [name, 'ask']))
                      },
                      external_directory: {
                        '*': 'deny',
                        ...Object.fromEntries(
                          catalog.map(({ path }) => [join(dirname(path), '*'), 'allow'])
                        )
                      }
                    }
                  })
                }
              }
              runtimeBackend.sessionOptions = {
                ...runtimeBackend.sessionOptions,
                [OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION]: {
                  ...(runtimeBackend.sessionOptions?.[
                    OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION
                  ] as Record<string, unknown>),
                  nativeAllowedNames: catalog.map(({ name }) => name)
                }
              }
            }
            const sessionOptions = runtimeBackend.sessionOptions ?? {}
            const skillRuntime = sessionOptions[OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION] as
              Record<string, unknown> | undefined
            if (frameworkId === 'claude-code' || frameworkId === 'codex') {
              if (
                typeof skillRuntime?.command !== 'string' ||
                typeof skillRuntime.entryPath !== 'string'
              )
                throw new Error('Delegated Specialist Skill loader is unavailable.')
            }
            const sandbox = sessionOptions.sandbox as Record<string, unknown> | undefined
            const filesystem = sandbox?.filesystem as Record<string, unknown> | undefined
            const replaceRoot = (paths: unknown): string[] => [
              ...(Array.isArray(paths)
                ? paths.filter(
                    (path): path is string =>
                      typeof path === 'string' && path !== skillRuntime?.root
                  )
                : []),
              root
            ]
            runtimeBackend = {
              ...runtimeBackend,
              ...(delegatedSpawn ? { env: delegatedSpawn.env } : {}),
              sessionOptions: {
                ...sessionOptions,
                [OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION]: {
                  ...skillRuntime,
                  root,
                  skillsDirectory: join(configRoot, 'skills')
                },
                ...(frameworkId === 'claude-code'
                  ? {
                      additionalDirectories: replaceRoot(sessionOptions.additionalDirectories),
                      sandbox: {
                        ...sandbox,
                        filesystem: {
                          ...filesystem,
                          allowRead: replaceRoot(filesystem?.allowRead),
                          denyWrite: replaceRoot(filesystem?.denyWrite)
                        }
                      }
                    }
                  : {})
              }
            }
          }
          const capability = await options.notebookRpcServer().issueDelegatedNotebookConnection({
            viewImageBackend: {
              frameworkId: runtimeBackend.framework.id,
              backendId: runtimeBackend.backendId,
              modelRoute: runtimeBackend.modelRoute,
              model: runtimeBackend.contextUsageModel ?? runtimeBackend.sessionModel,
              supportsImageInput: runtimeBackend.supportsImageInput === true
            },
            permissionPrompts,
            executionIntent: notebookExecutionIntent(input),
            projectId: input.session.projectId,
            sessionId: input.session.sessionId,
            rootFrameId: graph.rootFrameId,
            agentFrameId: input.frameId,
            attemptId: input.attemptId,
            messageBranchId: branch.id,
            runtimeSegmentId: input.runtimeSegmentId,
            promptMessageId: prompt.id,
            workspaceCwd: input.workspaceCwd,
            isAttemptWritable: async () => {
              const latest = await options.readSession(input.session)
              const attempt = latest?.runtimeContext?.delegatedWork?.records
                .find((record) => record.agentFrameId === input.frameId)
                ?.attempts.at(-1)
              return attempt?.id === input.attemptId && attempt.status === 'running'
            }
          })
          const sharedCleanup: { retry?: () => Promise<void> } = {}
          preparedAttempts.set(input.attemptId, {
            sharedCleanup,
            backend: runtimeBackend,
            sharedConfig,
            preparedSkills,
            connection: capability,
            assertProcessAdmission,
            registerOpenCodeStoreRelease
          })
          const base: PreparedDelegateExecution = {
            executionId: input.attemptId,
            provenance: {
              projectId: input.session.projectId,
              sessionId: input.session.sessionId,
              agentFrameId: input.frameId,
              runtimeSegmentId: input.runtimeSegmentId,
              promptMessageId: prompt.id,
              messageBranchId: branch.id
            },
            workspace: { cwd: input.workspaceCwd },
            runtimeHome,
            frameworkId,
            runtimeConstructionIsProcessFree:
              Boolean(sharedRuntimeKey) ||
              frameworkId === 'claude-code' ||
              frameworkId === 'opencode' ||
              frameworkId === 'open-science-agent',
            permissionPrompts,
            permissionProfile:
              permissionProfileCeiling?.() ??
              durable.permissionProfile ??
              DEFAULT_PERMISSION_PROFILE,
            capability,
            ...(input.artifactCurrentRunFile
              ? { artifactCurrentRunFile: input.artifactCurrentRunFile }
              : {}),
            async confirmProcessCleanup() {
              processCleanupStarted = true
              const retryRetirement = sharedCleanup.retry
              await retryRetirement?.()
              const selection = { ...input.session, attemptId: input.attemptId }
              const hadOwnership = ownership.receipts(selection).length > 0
              await ownership.recover(selection, true)
              ownership.assertClear(selection)
              // A failed runtime shutdown retains these locks until Attempt recovery proves exit.
              for (const release of openCodeStoreReleases) release()
              openCodeStoreReleases.clear()
              // Empty receipts alone are not evidence: a runtime can fail before registering
              // a process. Only successful recovery of recorded ownership supersedes its failure.
              return hadOwnership || retryRetirement ? true : undefined
            },
            async releaseResources() {
              preparedAttempts.delete(input.attemptId)
              if (releaseResolvedBackend) await releaseResolvedAgentBackendLeases(backend)
            },
            async disposeResources() {
              ownership.assertClear({ ...input.session, attemptId: input.attemptId })
              // Port ownership also outlives a possibly surviving or still-starting child.
              openCodeRuntime?.dispose()
              try {
                // OpenCode copies read-only Skills into its config tree; the cleanup below
                // restores directory permissions while skipping remaining symlinks.
                if (frameworkId !== 'opencode') await preparedSkills?.dispose()
              } finally {
                await removeRuntimeHome()
              }
            }
          }
          if (delegatedSpawn)
            return {
              ...base,
              codexCapabilities,
              spawn: {
                ...delegatedSpawn,
                spawnProcess: (command, args, spawnOptions) =>
                  ownership.spawn(
                    {
                      ...input.session,
                      frameId: input.frameId,
                      attemptId: input.attemptId,
                      frameworkId
                    },
                    command,
                    args,
                    spawnOptions
                  )
              }
            }
          if (frameworkId === 'claude-code') {
            return { ...base, sessionSetup: sessionSetup(runtimeBackend) }
          }
          if (sharedRuntimeKey) {
            if (frameworkId !== 'opencode') return { ...base, sharedRuntimeKey, codexCapabilities }
            // The admission audit needs the exact project and overlay configuration, but the pool
            // owns the materialized copy; describe it from the admitted snapshot instead.
            const modelConfig: AgentModelConfig = {
              env: backend.env,
              configFiles: [
                ...(backend.opencodeConfigFiles ?? [
                  {
                    path: join(runtimeHome, 'config', 'opencode', 'opencode.json'),
                    content: backend.env.OPENCODE_CONFIG_CONTENT ?? '{}'
                  }
                ])
              ]
            }
            return { ...base, sharedRuntimeKey, modelConfig }
          }
          if (frameworkId === 'opencode') {
            return { ...base, modelConfig: openCodeRuntime!.modelConfig }
          }
          throw new Error(
            `Delegated-work framework ${frameworkId} does not prepare an execution scope.`
          )
        } catch (error) {
          if (frameworkId !== 'opencode') await preparedSkills?.dispose().catch(() => undefined)
          openCodeRuntime?.dispose()
          preparedAttempts.delete(input.attemptId)
          if (releaseResolvedBackend) await releaseResolvedAgentBackendLeases(backend)
          try {
            await removeRuntimeHome()
          } catch {
            /* Preserve the preparation failure. */
          }
          throw error
        }
      }
      const prepare = (input: DelegateExecutionInput): Promise<PreparedProductionFrameworkScope> =>
        ownership.withWorkspace({ ...input.session, frameId: input.frameId }, () =>
          prepareScope(input)
        )
      const createRuntime = (
        scope: PreparedProductionFrameworkScope,
        callbacks: AcpDelegateExecutionCallbacks,
        agentProcess?: ChildProcessWithoutNullStreams
      ): AcpDelegateRuntime => {
        const owned = preparedAttempts.get(scope.executionId)
        if (!owned) throw new Error('Delegated runtime scope is unavailable.')
        if (scope.sharedRuntimeKey) {
          const key = scope.sharedRuntimeKey
          const config = owned.sharedConfig
          if (!config) throw new Error('Shared delegate runtime configuration is unavailable.')
          let pool: SharedDelegateRuntimePool | undefined
          let shared: SharedDelegateRuntime | undefined
          let leaseReleased = false
          const attached = (): SharedDelegateRuntime => {
            if (!shared) throw new Error('Shared delegate runtime is not attached.')
            return shared
          }
          const releaseLease = (): void => {
            if (leaseReleased) return
            leaseReleased = true
            if (shared) pool?.release(key, shared)
          }
          return {
            async createSession(request) {
              config.codexCapabilities?.assertCurrent(config.backend)
              pool = getPool()
              shared = await pool.acquire(key, config)
              try {
                config.codexCapabilities?.assertCurrent(config.backend)
                const delegate: DelegateSessionContext = {
                  notebook: owned.connection,
                  ...(scope.artifactCurrentRunFile
                    ? { artifactCurrentRunFile: scope.artifactCurrentRunFile }
                    : {}),
                  permissionGrant: {
                    projectId: scope.provenance.projectId,
                    sessionId: scope.provenance.sessionId
                  },
                  callbacks
                }
                return await shared.runtime.createSession(request, delegate)
              } catch (error) {
                releaseLease()
                throw error
              }
            },
            sendAppContinuation: (request) => attached().runtime.sendAppContinuation(request),
            cancelPrompt: (request) => attached().runtime.cancelPrompt(request),
            setPermissionProfile: (request) => attached().runtime.setPermissionProfile(request),
            respondToPermission: (response) => attached().runtime.respondToPermission(response),
            respondTaskPermission: (sessionId, promptMessageId, requestId, optionId, decision) =>
              attached().runtime.respondTaskPermission(
                sessionId,
                promptMessageId,
                requestId,
                optionId,
                decision
              ),
            async deleteSession(request) {
              const attachedRuntime = attached()
              const attachedPool = pool!
              let deletionFailed = false
              try {
                return await attachedRuntime.runtime.deleteSession(request)
              } catch (error) {
                deletionFailed = true
                throw error
              } finally {
                attachedRuntime.sessions.release(request.sessionId)
                releaseLease()
                if (deletionFailed) {
                  const retire = (): Promise<void> => attachedPool.retire(key, attachedRuntime)
                  await retire().catch(() => {
                    // Retain the exact generation's cleanup proof for Attempt recovery.
                    owned.sharedCleanup.retry = retire
                  })
                }
              }
            },
            async shutdownForQuit() {
              // The Attempt never owned this process; the pool closes it after the idle window.
              releaseLease()
              return { reaped: !owned.sharedCleanup.retry }
            }
          }
        }
        let initialProcess = agentProcess
        const backend = withDelegatedChildContext(owned.backend)
        const spawnOwnedProcess = ownership.createProcessSpawner({
          projectId: scope.provenance.projectId,
          sessionId: scope.provenance.sessionId,
          frameId: scope.provenance.agentFrameId,
          attemptId: scope.executionId,
          frameworkId
        })
        const spawnProcess: AgentProcessSpawner = (...args) => {
          owned.assertProcessAdmission()
          return spawnOwnedProcess(...args)
        }
        const spawnOwned = (): ChildProcessWithoutNullStreams => {
          owned.assertProcessAdmission()
          if (initialProcess) {
            const process = initialProcess
            initialProcess = undefined
            return process
          }
          return backend.framework.spawn({
            ...(scope.spawn ?? {
              executablePath: backend.executablePath,
              args: backend.args ?? [],
              env: backend.env,
              proxyEnvironmentMode: backend.proxyEnvironmentMode
            }),
            spawnProcess
          })
        }
        return createAcpRuntime({
          ...options.runtime,
          permissionProfileCeiling,
          notebookRpcServer: options.notebookRpcServer(),
          fixedBackend: backend,
          preparedSkills: owned.preparedSkills,
          runtimeCallbacks: callbacks,
          delegatedNotebookConnection: owned.connection,
          delegatedRuntimeHome: scope.runtimeHome,
          permissionGrantContext: {
            projectId: scope.provenance.projectId,
            sessionId: scope.provenance.sessionId
          },
          ...(scope.artifactCurrentRunFile
            ? { delegatedArtifactCurrentRunFile: scope.artifactCurrentRunFile }
            : {}),
          spawnAgent: spawnOwned,
          spawnProcess,
          registerOpenCodeStoreRelease: owned.registerOpenCodeStoreRelease
        })
      }

      return {
        frameworkId,
        assertProviderAvailable,
        ...(frameworkId === 'codex' ? { certifyBackend } : {}),
        prepare,
        createRuntime
      }
    }
  })
  return {
    ...frameworks,
    async shutdownScope(scope) {
      const matching = [...pools].filter(
        ([key]) =>
          key.projectId === scope.projectId &&
          (scope.sessionId === undefined || key.sessionId === scope.sessionId)
      )
      const results = await Promise.allSettled(matching.map(([, pool]) => pool.dispose()))
      const failure = results.find((result) => result.status === 'rejected')
      if (failure) throw failure.reason
    },
    shutdown() {
      draining ??= Promise.allSettled([...pools.values()].map((pool) => pool.dispose()))
        .then(() => undefined)
        .finally(() => {
          draining = undefined
        })
      return draining
    }
  }
}

export {
  createProductionDelegatedFrameworkRuntime,
  DELEGATED_CHILD_SYSTEM_PROMPT_APPEND,
  withDelegatedChildContext
}
export type { ProductionFrameworkRuntimeOptions }
