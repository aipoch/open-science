import type { AcpSpecialistResolutionContext } from './runtime-contract'
import { traceMainSendWait } from '../send-attempt-diagnostics'
import { recordMainAgentContext } from './main-agent-process-ownership'
import { HARNESS_OWNER } from '../harness-acp/config'
import type { ActiveSession, ClientConnection } from '@agentclientprotocol/sdk'
import type { AcpCreateSessionResponse } from '../../shared/acp'
import {
  normalizePermissionProfile,
  type PermissionProfileId
} from '../../shared/permission-profiles'
import type { EffectiveSpecialistSkills } from '@aipoch/specialists'
import { startDiagnosticOperation } from '@aipoch/diagnostics/node'
import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'
import type { AcpBackendGenerationView } from './backend-generation-owner'
import type { AuthorizedDirectoriesDelivery } from '../local-fs/authorized-directories'
import {
  type AcpSessionCapabilityOwner,
  type SessionCapabilityPolicy,
  type SessionCapabilityProvision
} from './session-capability-owner'
import type { AcpSessionConfigurator } from './session-configurator'
import { AcpSessionPresentationPolicy } from './session-presentation-policy'
import type {
  AcpPrimarySessionIdentityReservation,
  AcpPrimarySessionIdentityReservationResult,
  AcpSessionRegistry
} from './session-registry'

const log = createLogger('acp')

type AcpProviderSessionAdoptionRequest = Readonly<{
  connection: ClientConnection
  cwd: string
  projectId: string
  // The enclosing resume/reset transaction transfers its opaque stable-ID reservation here after
  // reconnect renewal. Adoption owns extension, publication, and terminal release; the caller's
  // finally may release the same handle only as an idempotent fallback.
  identity: AcpPrimarySessionIdentityReservation
  permissionProfile?: PermissionProfileId
  specialistId?: string
  specialistBindingPending?: true
  memoryEnabled?: boolean
}>

type AcpProviderSessionAdopterDependencies = Readonly<{
  currentBackend: () => AcpBackendGenerationView
  registry: AcpSessionRegistry
  reserveIdentity: (
    reservation: AcpPrimarySessionIdentityReservation,
    sessionIds: string[]
  ) => AcpPrimarySessionIdentityReservationResult
  capabilities: Pick<AcpSessionCapabilityOwner, 'provision'>
  capabilityPolicy: SessionCapabilityPolicy
  configurator: Pick<AcpSessionConfigurator, 'configure'>
  resolveSpecialistIdentity?: (
    specialistId: string,
    frameworkId: string
  ) => Promise<{ append: string; prefix: string } | undefined>
  resolveSpecialistSkills?: (
    specialistId: string,
    context?: AcpSpecialistResolutionContext
  ) => Promise<EffectiveSpecialistSkills>
  registerSessionSpecialist?: (sessionId: string, specialistId: string | undefined) => void
  // The ACP projectId carries the Project id (see workspace-conversation-controller). Returns
  // undefined when the project has no Agent Context or the lookup fails; failures never block
  // session adoption.
  resolveProjectAgentContext?: (projectId: string) => Promise<string | undefined>
  peekClaudeReplay: (sessionId: string) => string | undefined
  // The adopted provider context has not been told the current folder grants yet.
  authorizedDirectories?: Pick<AuthorizedDirectoriesDelivery, 'initialize'>
  updateCwd: (cwd: string) => void
  emitState: () => void
  diagnosticContext: () => Readonly<Record<string, unknown>>
}>

export class AcpProviderSessionAdopter {
  private readonly presentation = new AcpSessionPresentationPolicy()

  constructor(private readonly deps: AcpProviderSessionAdopterDependencies) {}

  async adopt(
    stableAppSessionId: string,
    request: AcpProviderSessionAdoptionRequest
  ): Promise<AcpCreateSessionResponse> {
    const diagnostics = startDiagnosticOperation(log, {
      operation: 'acp-provider-session-adoption',
      fields: {
        sessionId: stableAppSessionId,
        target: request.specialistId === undefined ? 'main-agent' : 'specialist'
      }
    })
    let capability: SessionCapabilityProvision | undefined
    let provisionalSession: ActiveSession | undefined
    let adoptedProviderSessionId: string | undefined
    let wslSetup = false
    let identity = request.identity
    try {
      const startupBackend = this.deps.currentBackend()
      diagnostics.phase('provision-capabilities', {
        frameworkId: startupBackend.framework.id
      })
      capability = await this.deps.capabilities.provision({
        stableAppSessionId,
        framework: startupBackend.framework,
        nativeMcpEnabled: startupBackend.adapter.nativeMcpEnabled,
        bridgeMcpAliasesEnabled: startupBackend.adapter.bridgeMcpAliasesEnabled,
        policy: this.deps.capabilityPolicy,
        sessionCwd: request.cwd,
        projectId: request.projectId,
        memoryEnabled: request.memoryEnabled
      })
      wslSetup = capability.wslSetup === true
      const hasAuthoritativeSpecialistBinding =
        request.specialistBindingPending === true || request.specialistId !== undefined
      const specialistBindingRevision =
        this.deps.registry.lookup(stableAppSessionId)?.aggregate.specialistBindingRevision() ?? 0
      const specialistId = hasAuthoritativeSpecialistBinding
        ? request.specialistId
        : this.deps.registry.lookup(stableAppSessionId)?.aggregate.snapshot().specialistId
      diagnostics.phase('resolve-specialist', {
        specialistId,
        bindingRevision: specialistBindingRevision,
        bindingSource: hasAuthoritativeSpecialistBinding ? 'request' : 'registry'
      })
      const [specialistIdentity, specialistSkills] = await Promise.all([
        this.resolveSpecialistIdentity(specialistId, startupBackend, stableAppSessionId),
        this.resolveSpecialistSkills(specialistId, startupBackend, stableAppSessionId)
      ])
      const handoffAppend = this.deps.peekClaudeReplay(stableAppSessionId)
      diagnostics.phase('resolve-project-context')
      const projectContextAppend = await this.resolveProjectAgentContext(request.projectId)
      const setup = this.presentation.buildSessionSetup({
        framework: startupBackend.framework,
        tooling: {
          artifacts: capability.descriptor.capabilities.includes('artifacts'),
          notebook: capability.descriptor.capabilities.includes('notebook'),
          skillImport: capability.descriptor.capabilities.includes('skill-import')
        },
        role: capability.descriptor.role,
        shellRuntimeAgentContract: capability.shellRuntimeAgentContract,
        backendSystemPromptAppends: startupBackend.prompt.systemPromptAppends,
        extraSystemPromptAppends: [
          handoffAppend,
          projectContextAppend,
          specialistIdentity?.append
        ].filter((append): append is string => Boolean(append)),
        persistentSystemPrompt: startupBackend.prompt.persistentSystemPrompt,
        sessionOptions: startupBackend.session.options,
        specialistSkills
      })
      const sessionCapabilities = capability.includeFrameworkMcpServers(setup.mcpServers ?? [])
      diagnostics.phase('start-provider-session')
      provisionalSession = await traceMainSendWait(
        'acp-session-new',
        () =>
          request.connection.agent
            .buildSession({
              cwd: request.cwd,
              mcpServers: sessionCapabilities.mcpServers,
              ...setup.metaArg,
              ...(startupBackend.framework.id === 'open-science-agent'
                ? {
                    _meta: {
                      ...setup.metaArg._meta,
                      [HARNESS_OWNER]: {
                        projectId: request.projectId,
                        sessionId: stableAppSessionId
                      }
                    }
                  }
                : {})
            })
            .start(),
        { detail: 'session/new' }
      )
      adoptedProviderSessionId = provisionalSession.sessionId
      recordMainAgentContext(request.connection, adoptedProviderSessionId)

      const reserved = this.deps.reserveIdentity(identity, [
        stableAppSessionId,
        provisionalSession.sessionId
      ])
      if (reserved.collision) {
        this.disposeProvisional(provisionalSession, 'primary collision session disposal failed')
        provisionalSession = undefined
        throw reserved.collision
      }
      identity = reserved.reservation

      const permissionProfile = normalizePermissionProfile(request.permissionProfile)
      let backend = this.deps.currentBackend()
      diagnostics.phase('configure-provider-session')
      let configuration = await this.deps.configurator.configure({
        backend,
        connection: request.connection,
        session: provisionalSession,
        permissionProfile
      })
      for (;;) {
        // Live effort may change outside the operation lease. Replay against the newest immutable
        // generation view before synchronous publication, matching fresh creation semantics.
        const currentBackend = this.deps.currentBackend()
        if (currentBackend !== backend) {
          backend = currentBackend
          configuration = await this.deps.configurator.configure({
            backend,
            connection: request.connection,
            session: provisionalSession,
            permissionProfile
          })
          continue
        }
        diagnostics.phase('publish-provider-session')
        identity.assertCurrent()
        if (
          startupBackend.framework.id === 'codex' &&
          startupBackend.session.options?.openScienceSkillRuntime &&
          specialistBindingRevision !==
            (this.deps.registry.lookup(stableAppSessionId)?.aggregate.specialistBindingRevision() ??
              0)
        ) {
          throw new Error('ACP session startup was superseded.')
        }
        const { aggregate } = this.deps.registry.publish(identity, stableAppSessionId, {
          session: provisionalSession,
          cwd: request.cwd,
          projectId: request.projectId,
          frameworkId: backend.framework.id,
          backendId: backend.backendId,
          permissionProfile: structuredClone(configuration.permissionProfile),
          memoryEnabled: request.memoryEnabled !== false,
          appliedModel: configuration.appliedModel,
          configOptions: structuredClone(configuration.configOptions)
        })
        aggregate.setSessionSetupPromptPrefix(setup.promptPrefix)
        this.deps.updateCwd(request.cwd)
        if (specialistIdentity) {
          aggregate.setSpecialistPrefix(specialistIdentity.prefix || undefined)
        } else if (!specialistId) {
          aggregate.setSpecialistPrefix(undefined)
        }
        if (hasAuthoritativeSpecialistBinding) aggregate.setSpecialistId(specialistId)
        capability.commit(stableAppSessionId)
        capability.registerBridgeMcpSession?.(stableAppSessionId, provisionalSession.sessionId)
        // Adoption always installs a fresh provider context, so the next prompt re-delivers the
        // current folder grants instead of relying on a previous attachment's delivery state.
        this.deps.authorizedDirectories?.initialize(provisionalSession)
        provisionalSession = undefined
        capability = undefined
        identity.release()
        break
      }

      try {
        this.deps.registerSessionSpecialist?.(
          stableAppSessionId,
          this.deps.registry.lookup(stableAppSessionId)?.aggregate.snapshot().specialistId
        )
      } catch (error) {
        this.safeLogError('register adopted session specialist failed', error, stableAppSessionId)
      }
      try {
        this.deps.emitState()
      } catch (error) {
        this.safeLogError('adopted session state callback failed', error, stableAppSessionId)
      }
      diagnostics.complete({ frameworkId: backend.framework.id })
      return {
        sessionId: stableAppSessionId,
        ...(adoptedProviderSessionId ? { providerSessionId: adoptedProviderSessionId } : {}),
        ...(backend.providerContinuityToken
          ? { providerContinuityToken: backend.providerContinuityToken }
          : {}),
        cwd: request.cwd,
        frameworkId: backend.framework.id,
        ...(backend.backendId ? { backendId: backend.backendId } : {}),
        contextReset: true,
        ...(wslSetup ? { wslSetup: true as const } : {})
      }
    } catch (caught) {
      let startupError = caught
      let ownsStableIdentity = true
      try {
        identity.assertCurrent()
      } catch (supersededError) {
        startupError = supersededError
        ownsStableIdentity = false
      }
      if (capability) {
        try {
          capability.release({ ownsStableIdentity })
        } catch (cleanupError) {
          this.safeLogError('adopted capability release failed', cleanupError, stableAppSessionId)
        }
      }
      this.disposeProvisional(provisionalSession, 'adopted startup session disposal failed')
      diagnostics.fail(startupError)
      throw startupError
    } finally {
      identity.release()
    }
  }

  private async resolveProjectAgentContext(projectId: string): Promise<string | undefined> {
    if (!this.deps.resolveProjectAgentContext) return undefined
    const context = await this.deps.resolveProjectAgentContext(projectId)
    return this.presentation.projectAgentContext(context)
  }

  private async resolveSpecialistIdentity(
    specialistId: string | undefined,
    backend: AcpBackendGenerationView,
    sessionId: string
  ): Promise<{ append: string; prefix: string } | undefined> {
    if (!specialistId) return undefined
    const context = {
      operation: 'specialist-resolution',
      mode: 'adopt',
      phase: 'identity',
      sessionId,
      specialistId,
      frameworkId: backend.framework.id,
      backendId: backend.backendId,
      modelRoute: backend.modelRoute
    }
    if (!this.deps.resolveSpecialistIdentity) {
      log.warn('bound specialist identity resolution failed', {
        ...context,
        reason: 'resolver-missing'
      })
      throw new Error('The bound specialist is unavailable.')
    }
    let identity
    try {
      identity = await this.deps.resolveSpecialistIdentity(specialistId, backend.framework.id)
    } catch (error) {
      log.warn('bound specialist identity resolution failed', {
        ...context,
        reason: 'resolver-threw',
        ...diagnosticErrorFields(error)
      })
      throw new Error('The bound specialist is unavailable.')
    }
    if (!identity) {
      log.warn('bound specialist identity resolution failed', { ...context, reason: 'unavailable' })
      throw new Error('The bound specialist is unavailable.')
    }
    return identity
  }

  private async resolveSpecialistSkills(
    specialistId: string | undefined,
    backend: AcpBackendGenerationView,
    sessionId: string
  ): Promise<EffectiveSpecialistSkills | undefined> {
    if (!specialistId || !this.deps.resolveSpecialistSkills) return undefined
    try {
      return await this.deps.resolveSpecialistSkills(specialistId, {
        sessionId,
        frameworkId: backend.framework.id,
        modelRoute: backend.modelRoute
      })
    } catch (error) {
      log.warn('bound specialist capability resolution failed', {
        operation: 'specialist-resolution',
        mode: 'adopt',
        phase: 'skills',
        reason: 'resolver-threw',
        sessionId,
        specialistId,
        frameworkId: backend.framework.id,
        modelRoute: backend.modelRoute,
        ...diagnosticErrorFields(error)
      })
      return { kind: 'unavailable', reason: 'The bound specialist is unavailable.' }
    }
  }

  private disposeProvisional(session: ActiveSession | undefined, message: string): void {
    if (!session) return
    try {
      session.dispose()
    } catch (error) {
      this.safeLogError(message, error, session.sessionId, false)
    }
  }

  private safeLogError(
    message: string,
    error: unknown,
    sessionId: string,
    includeContext = true
  ): void {
    try {
      log.error(message, {
        ...diagnosticErrorFields(error),
        ...(includeContext ? this.deps.diagnosticContext() : {}),
        sessionId
      })
    } catch {
      // Diagnostics must never replace provider, cleanup, or observer outcomes.
    }
  }
}

export type { AcpProviderSessionAdoptionRequest }
