import { traceMainSendWait } from '../send-attempt-diagnostics'
import { assertTaskRunTracingReady, requiresTaskRunTracing } from './task-run-tracing'
import { recordMainAgentContext } from './main-agent-process-ownership'
import { HARNESS_EPHEMERAL_SESSION, HARNESS_OWNER } from '../harness-acp/config'
import type { ActiveSession, ClientConnection } from '@agentclientprotocol/sdk'
import { resolve } from 'node:path'
import type {
  AcpCreateSessionRequest,
  AcpCreateSessionResponse,
  AcpRuntimeEventInput
} from '../../shared/acp'
import { normalizePermissionProfile } from '../../shared/permission-profiles'
import type { EffectiveSpecialistSkills } from '@aipoch/specialists'
import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'
import type { AcpBackendGenerationView } from './backend-generation-owner'
import type { ContextUsageTracker, SessionEstimateInput } from './context-usage-tracker'
import {
  type AcpSessionCapabilityOwner,
  type SessionCapabilityPolicy,
  type SessionCapabilityProvision
} from './session-capability-owner'
import type { AcpSessionConfigurator } from './session-configurator'
import type { DelegateSessionContext, DelegateSessionRegistry } from './delegate-session-context'
import { AcpSessionPresentationPolicy } from './session-presentation-policy'
import { retainSessionCreationCleanup } from './session-creation-cleanup'
import type {
  AcpPrimarySessionIdentityReservationResult,
  AcpSessionRegistry
} from './session-registry'

const log = createLogger('acp')

type CreationEvent = AcpRuntimeEventInput

type AcpProviderSessionCreatorDependencies = Readonly<{
  defaultCwd: string
  defaultProjectId: string
  currentCwd: () => string | undefined
  ensureConnected: (cwd: string) => Promise<ClientConnection>
  assertCurrentConnection: (connection: ClientConnection) => void
  currentBackend: () => AcpBackendGenerationView
  registry: AcpSessionRegistry
  // Present only for a runtime that hosts several delegated Attempts; each Session carries its own
  // notebook route, artifact handoff and listeners.
  delegateSessions?: DelegateSessionRegistry
  reserveIdentity: (
    sessionId: string,
    startupGeneration: number
  ) => AcpPrimarySessionIdentityReservationResult
  capabilities: Pick<AcpSessionCapabilityOwner, 'provision'>
  capabilityPolicy: SessionCapabilityPolicy
  configurator: Pick<AcpSessionConfigurator, 'configure'>
  resolveSpecialistIdentity?: (
    specialistId: string,
    frameworkId: string
  ) => Promise<{ append: string; prefix: string } | undefined>
  resolveSpecialistSkills?: (specialistId: string) => Promise<EffectiveSpecialistSkills>
  // The ACP projectId carries the Project id (see workspace-conversation-controller). Returns
  // undefined when the project has no Agent Context or the lookup fails; failures never block
  // session creation.
  resolveProjectAgentContext?: (projectId: string) => Promise<string | undefined>
  registerSessionSpecialist?: (sessionId: string, specialistId: string | undefined) => void
  updateCwd: (cwd: string) => void
  pushEvent: (event: CreationEvent) => void
  emitState: () => void
  diagnosticContext: () => Readonly<Record<string, unknown>>
}>

export class AcpProviderSessionCreator {
  private readonly presentation = new AcpSessionPresentationPolicy()

  constructor(private readonly deps: AcpProviderSessionCreatorDependencies) {}

  async create(
    request: AcpCreateSessionRequest = {},
    beforePublish?: () => void,
    delegate?: DelegateSessionContext,
    restricted?: {
      instructions: string
      contextUsage: Pick<ContextUsageTracker, 'beginSession'>
      estimateInput: (sessionId: string) => SessionEstimateInput
    }
  ): Promise<AcpCreateSessionResponse> {
    let capability: SessionCapabilityProvision | undefined
    let provisionalSession: ActiveSession | undefined
    let reservation: ReturnType<AcpSessionRegistry['reserve']>['reservation']
    let wslSetup = false
    try {
      log.info('createSession: starting', this.deps.diagnosticContext())
      const cwd = resolve(request.cwd || this.deps.currentCwd() || this.deps.defaultCwd)
      const projectId = request.projectId?.trim() || this.deps.defaultProjectId
      log.info('createSession: ensureConnected', this.deps.diagnosticContext())
      const connection = await traceMainSendWait('acp-connect', () =>
        this.deps.ensureConnected(cwd)
      )
      this.deps.assertCurrentConnection(connection)
      const startupBackend = this.deps.currentBackend()
      if (requiresTaskRunTracing(request)) {
        await assertTaskRunTracingReady(startupBackend.framework.id, connection)
        this.deps.assertCurrentConnection(connection)
      }
      const startupGeneration = this.deps.registry.startupGeneration
      const specialist = await this.resolveSpecialist(request.specialistId, startupBackend)
      const projectContextAppend = await this.resolveProjectAgentContext(projectId)

      log.info('createSession: createMcpServers', this.deps.diagnosticContext())
      capability = await this.deps.capabilities.provision({
        framework: startupBackend.framework,
        nativeMcpEnabled: startupBackend.adapter.nativeMcpEnabled,
        bridgeMcpAliasesEnabled: startupBackend.adapter.bridgeMcpAliasesEnabled,
        policy: this.deps.capabilityPolicy,
        sessionCwd: cwd,
        projectId,
        memoryEnabled: request.memoryEnabled,
        literatureEnabled: request.literatureContext === true,
        ...(delegate ? { delegate } : {}),
        ...(request.setupSessionToken ? { setupSessionToken: request.setupSessionToken } : {})
      })
      wslSetup = capability.wslSetup === true
      const setup = this.presentation.buildSessionSetup({
        framework: startupBackend.framework,
        tooling: {
          artifacts: capability.descriptor.capabilities.includes('artifacts'),
          notebook: capability.descriptor.capabilities.includes('notebook'),
          skillImport: capability.descriptor.capabilities.includes('skill-import')
        },
        role: capability.descriptor.role,
        shellRuntimeAgentContract: capability.shellRuntimeAgentContract,
        backendSystemPromptAppends:
          capability.descriptor.role === 'restricted-inference' && restricted
            ? [restricted.instructions]
            : startupBackend.prompt.systemPromptAppends,
        extraSystemPromptAppends: [projectContextAppend, specialist.append].filter(
          (append): append is string => Boolean(append)
        ),
        persistentSystemPrompt: startupBackend.prompt.persistentSystemPrompt,
        sessionOptions: startupBackend.session.options,
        specialistSkills: specialist.skills
      })
      const role = capability.descriptor.role
      const sessionCapabilities = capability.includeFrameworkMcpServers(setup.mcpServers ?? [])
      const providerServers =
        (await capability.providerServers?.(sessionCapabilities.mcpServers)) ??
        sessionCapabilities.mcpServers
      log.info('createSession: buildSession', this.deps.diagnosticContext())
      const session = await traceMainSendWait(
        'acp-session-new',
        () =>
          connection.agent
            .buildSession({
              cwd,
              mcpServers: providerServers,
              ...setup.metaArg,
              ...(startupBackend.framework.id === 'open-science-agent'
                ? {
                    _meta: {
                      ...setup.metaArg._meta,
                      ...(role === 'restricted-inference'
                        ? { [HARNESS_EPHEMERAL_SESSION]: true }
                        : { [HARNESS_OWNER]: { projectId } })
                    }
                  }
                : {})
            })
            .start(),
        { detail: 'session/new' }
      )
      provisionalSession = session

      recordMainAgentContext(connection, session.sessionId)
      const reserved = this.deps.reserveIdentity(session.sessionId, startupGeneration)
      if (reserved.collision) {
        this.disposeProvisional(session, 'primary collision session disposal failed')
        provisionalSession = undefined
        throw reserved.collision
      }
      const identityReservation = reserved.reservation
      const provisionedCapability = capability
      reservation = identityReservation
      // Durable setup authority must finish before publication. Configuration and the final
      // reservation check below still run afterwards, so an invalidated startup cannot publish.
      await provisionedCapability.prepareCommit?.(session.sessionId)

      log.info('createSession: configurePermissionProfile', this.deps.diagnosticContext())
      log.info('createSession: applySessionModel', this.deps.diagnosticContext())
      const permissionProfile = normalizePermissionProfile(request.permissionProfile)
      let backend = this.deps.currentBackend()
      let configuration = await this.deps.configurator.configure({
        backend,
        connection,
        session,
        permissionProfile
      })
      for (;;) {
        // A live effort change can overlap the provider request above. Replay against the newest
        // immutable backend view until it is stable, then publish synchronously so the change either
        // precedes configuration or observes this Session in the Registry.
        const currentBackend = this.deps.currentBackend()
        if (currentBackend !== backend) {
          backend = currentBackend
          configuration = await this.deps.configurator.configure({
            backend,
            connection,
            session,
            permissionProfile
          })
          continue
        }
        identityReservation.assertCurrent()
        beforePublish?.()
        const startsFreshMainContext =
          provisionedCapability.descriptor.role === 'primary' &&
          request.specialistId === undefined &&
          !this.deps.registry.lookup(session.sessionId)
        const { aggregate } = this.deps.registry.publish(identityReservation, session.sessionId, {
          session,
          cwd,
          projectId,
          frameworkId: backend.framework.id,
          backendId: backend.backendId,
          permissionProfile: structuredClone(configuration.permissionProfile),
          memoryEnabled: request.memoryEnabled !== false,
          appliedModel: configuration.appliedModel,
          configOptions: structuredClone(configuration.configOptions)
        })
        aggregate.setSessionSetupPromptPrefix(setup.promptPrefix)
        // Seed the existing Session estimate with the exact metadata instructions before
        // turn preflight. Prefix-based adapters account for their text during the turn.
        if (role === 'restricted-inference' && restricted && setup.persistentSystemPrompt) {
          restricted.contextUsage.beginSession(session.sessionId, {
            ...restricted.estimateInput(session.sessionId),
            persistentSystemPrompt: [setup.persistentSystemPrompt]
          })
        }
        aggregate.setSpecialistPrefix(specialist.prefix || undefined)
        aggregate.setSpecialistId(request.specialistId)
        provisionedCapability.commit(session.sessionId)
        provisionedCapability.registerBridgeMcpSession?.(session.sessionId, session.sessionId)
        if (delegate) this.deps.delegateSessions?.register(session.sessionId, delegate)
        if (startsFreshMainContext) aggregate.confirmFreshMainContext(session)
        provisionalSession = undefined
        identityReservation.release()
        reservation = undefined
        capability = undefined
        break
      }

      this.publish(request, session.sessionId, cwd)
      log.info('createSession: completed successfully', this.deps.diagnosticContext())
      return {
        sessionId: session.sessionId,
        providerSessionId: session.sessionId,
        ...(backend.providerContinuityToken
          ? { providerContinuityToken: backend.providerContinuityToken }
          : {}),
        cwd,
        frameworkId: backend.framework.id,
        ...(backend.backendId ? { backendId: backend.backendId } : {}),
        ...(wslSetup ? { wslSetup: true as const } : {})
      }
    } catch (caught) {
      let startupError = caught
      if (reservation) {
        try {
          reservation.assertCurrent()
        } catch (supersededError) {
          startupError = supersededError
        }
      }
      this.disposeProvisional(provisionalSession, 'primary startup session disposal failed')
      if (capability) {
        const ownedCapability = capability
        const ownedReservation = reservation
        // Transfer protection to cleanup before returning the original startup error.
        reservation = undefined
        const cleanup = (async (): Promise<void> => {
          try {
            await ownedCapability.release({ ownsStableIdentity: true })
          } catch (cleanupError) {
            this.safeLogError('primary capability release failed', cleanupError, undefined, false)
          } finally {
            ownedReservation?.release()
          }
        })()
        retainSessionCreationCleanup(startupError, cleanup)
      }
      this.safeLogError('createSession: failed', startupError)
      throw startupError
    } finally {
      reservation?.release()
    }
  }

  private async resolveProjectAgentContext(projectId: string): Promise<string | undefined> {
    if (!this.deps.resolveProjectAgentContext) return undefined
    const context = await this.deps.resolveProjectAgentContext(projectId)
    return this.presentation.projectAgentContext(context)
  }

  private async resolveSpecialist(
    specialistId: string | undefined,
    backend: AcpBackendGenerationView
  ): Promise<{ append?: string; prefix?: string; skills?: EffectiveSpecialistSkills }> {
    if (!specialistId) return {}
    if (!this.deps.resolveSpecialistIdentity) {
      throw new Error('Specialist identity resolution is unavailable.')
    }
    const identity = await this.deps.resolveSpecialistIdentity(specialistId, backend.framework.id)
    if (!identity) {
      throw new Error(`Specialist ${specialistId} is unavailable (disabled, deleted, or corrupt).`)
    }
    return {
      append: identity.append || undefined,
      prefix: identity.prefix || undefined,
      skills: await this.deps.resolveSpecialistSkills?.(specialistId)
    }
  }

  private publish(request: AcpCreateSessionRequest, sessionId: string, cwd: string): void {
    this.tryPostPublish(
      'register session specialist failed',
      () => this.deps.registerSessionSpecialist?.(sessionId, request.specialistId),
      sessionId
    )
    this.deps.updateCwd(cwd)
    this.tryPostPublish(
      'session created event callback failed',
      () =>
        this.deps.pushEvent({
          kind: 'system',
          level: 'info',
          sessionId,
          title: 'Session created',
          text: cwd
        }),
      sessionId
    )
    this.tryPostPublish('session created state callback failed', this.deps.emitState, sessionId)
  }

  private disposeProvisional(session: ActiveSession | undefined, message: string): void {
    if (!session) return
    try {
      session.dispose()
    } catch (error) {
      this.safeLogError(message, error, session.sessionId, false)
    }
  }

  private tryPostPublish(message: string, callback: () => void, sessionId: string): void {
    try {
      callback()
    } catch (error) {
      this.safeLogError(message, error, sessionId, false)
    }
  }

  private safeLogError(
    message: string,
    error: unknown,
    sessionId?: string,
    includeContext = true
  ): void {
    try {
      log.error(message, {
        ...diagnosticErrorFields(error),
        ...(includeContext ? this.deps.diagnosticContext() : {}),
        ...(sessionId ? { sessionId } : {})
      })
    } catch {
      // Diagnostics must never replace the provider or cleanup failure.
    }
  }
}
