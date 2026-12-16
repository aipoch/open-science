import type { ActiveSession, SessionConfigOption } from '@agentclientprotocol/sdk'

import type { SessionPermissionProfileState } from '../../shared/permission-profiles'
import type { SkillDraft } from '../skills/codebuddy-skill-authoring'
import type { AgentFrameworkId } from '../../shared/settings'

type AcpSessionAggregateAttachInput = {
  session: ActiveSession
  preservesProviderContext?: boolean
  cwd: string
  projectId: string
  frameworkId: AgentFrameworkId
  backendId?: string
  permissionProfile: SessionPermissionProfileState
  memoryEnabled?: boolean
  appliedModel?: string
  configOptions?: SessionConfigOption[] | null
}

type DeepReadonly<Value> = Value extends (...args: never[]) => unknown
  ? Value
  : Value extends readonly (infer Item)[]
    ? readonly DeepReadonly<Item>[]
    : Value extends object
      ? { readonly [Key in keyof Value]: DeepReadonly<Value[Key]> }
      : Value

type AcpSessionAggregateSnapshot = DeepReadonly<{
  providerSessionId?: string
  cwd?: string
  projectId?: string
  frameworkId?: AgentFrameworkId
  backendId?: string
  permissionProfile?: SessionPermissionProfileState
  memoryEnabled: boolean
  specialistId?: string
  specialistPrefix?: string
  sessionSetupPromptPrefix?: string
  appliedModel?: string
  configOptions?: SessionConfigOption[]
}>

const cloneConfigOptions = (
  configOptions: SessionConfigOption[] | null | undefined
): SessionConfigOption[] | undefined =>
  configOptions === null || configOptions === undefined ? undefined : structuredClone(configOptions)

const deepFreeze = <Value>(value: Value): Value => {
  if (value === null || typeof value !== 'object') return value
  for (const nestedValue of Object.values(value)) deepFreeze(nestedValue)
  return Object.freeze(value)
}

class AcpSessionAggregate {
  readonly skillDrafts = new Map<string, SkillDraft>()

  private session: ActiveSession | undefined
  private providerContext: { sessionId: string } | undefined
  private freshMainProviderSessionId: string | undefined
  private cwd: string | undefined
  private projectId: string | undefined
  private frameworkId: AgentFrameworkId | undefined
  private backendId: string | undefined
  private permissionProfile: SessionPermissionProfileState | undefined
  private memoryEnabled = true
  private memoryController = new AbortController()
  private specialistId: string | undefined
  private specialistPrefix: string | undefined
  private specialistBindingRevisionValue = 0
  private sessionSetupPromptPrefix: string | undefined
  private appliedModel: string | undefined
  private configOptions: SessionConfigOption[] | undefined
  private snapshotValue: AcpSessionAggregateSnapshot

  constructor(readonly appSessionId: string) {
    this.snapshotValue = this.buildSnapshot()
  }

  activeSession(): ActiveSession | undefined {
    return this.session
  }

  providerContextKey(session: ActiveSession): object | undefined {
    return this.session === session ? this.providerContext : undefined
  }

  snapshot(): AcpSessionAggregateSnapshot {
    return this.snapshotValue
  }

  private buildSnapshot(): AcpSessionAggregateSnapshot {
    return deepFreeze({
      providerSessionId: this.session?.sessionId,
      cwd: this.cwd,
      projectId: this.projectId,
      frameworkId: this.frameworkId,
      backendId: this.backendId,
      permissionProfile:
        this.permissionProfile === undefined ? undefined : structuredClone(this.permissionProfile),
      memoryEnabled: this.memoryEnabled,
      specialistId: this.specialistId,
      specialistPrefix: this.specialistPrefix,
      sessionSetupPromptPrefix: this.sessionSetupPromptPrefix,
      appliedModel: this.appliedModel,
      configOptions: cloneConfigOptions(this.configOptions)
    })
  }

  private refreshSnapshot(): void {
    this.snapshotValue = this.buildSnapshot()
  }

  attach(input: AcpSessionAggregateAttachInput): ActiveSession | undefined {
    const previous = this.session
    // Keep the context across a detach only when the attachment resumes the same conversation.
    if (
      !input.preservesProviderContext ||
      this.providerContext?.sessionId !== input.session.sessionId ||
      this.frameworkId !== input.frameworkId ||
      (this.backendId !== undefined &&
        input.backendId !== undefined &&
        this.backendId !== input.backendId)
    ) {
      this.providerContext = { sessionId: input.session.sessionId }
    }
    this.session = input.session
    this.clearFreshMainContext()
    this.cwd = input.cwd
    this.projectId = input.projectId
    this.frameworkId = input.frameworkId
    if (input.backendId !== undefined) this.backendId = input.backendId
    this.permissionProfile = structuredClone(input.permissionProfile)
    this.setMemoryEnabled(input.memoryEnabled !== false)
    this.appliedModel = input.appliedModel
    this.configOptions = cloneConfigOptions(input.configOptions)
    this.refreshSnapshot()
    return previous
  }

  updateLocation(cwd: string, projectId: string): void {
    this.cwd = cwd
    this.projectId = projectId
    this.refreshSnapshot()
  }

  setPermissionProfile(state: SessionPermissionProfileState | undefined): void {
    this.permissionProfile = state === undefined ? undefined : structuredClone(state)
    this.refreshSnapshot()
  }

  memorySignal(): AbortSignal {
    return this.memoryController.signal
  }

  setMemoryEnabled(enabled: boolean): void {
    if (!enabled) this.memoryController.abort()
    else if (this.memoryController.signal.aborted) this.memoryController = new AbortController()
    this.memoryEnabled = enabled
    this.refreshSnapshot()
  }

  setSpecialistId(id: string | undefined): void {
    if (id !== undefined) this.clearFreshMainContext()
    if (this.specialistId === id) return
    this.specialistId = id
    this.specialistBindingRevisionValue += 1
    this.refreshSnapshot()
  }

  setSpecialistPrefix(prefix: string | undefined): void {
    if (this.specialistPrefix === prefix) return
    this.specialistPrefix = prefix
    this.specialistBindingRevisionValue += 1
    this.refreshSnapshot()
  }

  specialistBindingRevision(): number {
    return this.specialistBindingRevisionValue
  }

  isFreshMainContext(): boolean {
    return this.session !== undefined && this.session.sessionId === this.freshMainProviderSessionId
  }

  canResumeFreshMainContext(providerSessionId: string, frameworkId: AgentFrameworkId): boolean {
    return (
      this.session === undefined &&
      this.frameworkId === frameworkId &&
      this.freshMainProviderSessionId === providerSessionId
    )
  }

  confirmFreshMainContext(session: ActiveSession): void {
    if (this.session === session && this.specialistBindingRevisionValue === 0) {
      this.freshMainProviderSessionId = session.sessionId
    }
  }

  clearFreshMainContext(): void {
    this.freshMainProviderSessionId = undefined
  }

  // Frameworks without dynamic Session system-prompt metadata return a prompt prefix from setup.
  // Keep it separate from Specialist identity so Specialist changes cannot drop Project context.
  setSessionSetupPromptPrefix(prefix: string | undefined): void {
    this.sessionSetupPromptPrefix = prefix
    this.refreshSnapshot()
  }

  clearAppliedModel(): void {
    this.appliedModel = undefined
    this.refreshSnapshot()
  }

  updateModel(
    appliedModel: string,
    configOptions: SessionConfigOption[] | null | undefined,
    backendId?: string
  ): void {
    if (backendId !== undefined) this.backendId = backendId
    this.appliedModel = appliedModel
    this.configOptions = cloneConfigOptions(configOptions)
    this.refreshSnapshot()
  }

  detachProvider(): void {
    this.session = undefined
    this.clearFreshMainContext()
    this.appliedModel = undefined
    this.configOptions = undefined
    this.refreshSnapshot()
  }

  detachConnection(preserveFreshMainContext = false): void {
    this.memoryController.abort()
    this.session = undefined
    if (!preserveFreshMainContext) this.clearFreshMainContext()
    this.appliedModel = undefined
    this.configOptions = undefined
    // Project and workspace belong to the App Session, not its provider connection. A drained
    // Skill reload can detach before an approved handoff replaces the provider; retain this
    // affinity so replacement cannot silently adopt the default Project or another workspace.
    this.refreshSnapshot()
  }
}

export { AcpSessionAggregate }
export type { AcpSessionAggregateAttachInput, AcpSessionAggregateSnapshot }
