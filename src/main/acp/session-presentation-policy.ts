import {
  AGENT_BEHAVIOR_SYSTEM_PROMPT_APPEND,
  ARTIFACT_FILE_SYSTEM_PROMPT_APPEND,
  IMAGE_TOOL_GUIDANCE,
  LARGE_DATA_FILE_SYSTEM_PROMPT_APPEND,
  NOTEBOOK_SYSTEM_PROMPT_APPEND,
  REMOTE_COMPUTE_AWARENESS_SYSTEM_PROMPT_APPEND,
  SKILL_IMPORT_SYSTEM_PROMPT_APPEND,
  TURN_CONTINUITY_SYSTEM_PROMPT_APPEND,
  renderProjectAgentContext,
  renderShellRuntimeInstructions
} from '../../shared/agent-context/primary-system'
import { inheritSkillRuntimeAcpServerOwnership } from '../skills/runtime-mcp-config'
import { OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION } from '../skills/runtime-mcp-constants'
import type { McpServer } from '@agentclientprotocol/sdk'
import type { AgentFramework, SessionSetup } from '../agent-framework/types'
import type { EffectiveSpecialistSkills } from '@aipoch/specialists'
import type { AcpPromptRequest } from '../../shared/acp'
import type { ShellRuntimeAgentContract } from '../notebook/shell-runtime'
import type { SessionCapabilityPolicy } from './session-capability-owner'

type AcpSessionToolingAvailability = Readonly<{
  artifacts: boolean
  images?: boolean
  notebook: boolean
  skillImport: boolean
}>

type AcpSessionSetupPresentationInput = Readonly<{
  framework: Pick<AgentFramework, 'id' | 'buildSessionSetup'>
  tooling: AcpSessionToolingAvailability
  role?: SessionCapabilityPolicy['role']
  shellRuntimeAgentContract?: ShellRuntimeAgentContract
  backendSystemPromptAppends?: readonly string[]
  extraSystemPromptAppends?: readonly string[]
  persistentSystemPrompt?: string
  sessionOptions?: Record<string, unknown>
  specialistSkills?: EffectiveSpecialistSkills
}>

type AcpSessionSetupPresentation = Readonly<{
  metaArg: Readonly<{ _meta?: Readonly<Record<string, unknown>> }>
  mcpServers?: readonly McpServer[]
  promptPrefix?: string
  persistentSystemPrompt?: string
}>

type AcpTurnPromptPrefixInput = AcpSessionSetupPresentationInput &
  Readonly<{
    specialistPrefix?: string
    sessionSetupPromptPrefix?: string
    turnPromptReminders?: readonly string[]
  }>

type AcpCodexSkillInput = Readonly<{ name: string; path: string }>

type AcpTurnSkillPresentationInput = Readonly<{
  frameworkId: AgentFramework['id']
  text: string
  skillNames: readonly string[]
  codexSkillInputs: readonly AcpCodexSkillInput[]
}>

type AcpTurnSkillPresentation = Readonly<{
  text: string
  codexSkillInputs: readonly AcpCodexSkillInput[]
}>

const COMPUTE_EXECUTION_TARGET_REMINDER = [
  '<open_science_compute_execution_target>',
  'The user selected one or more Compute Hosts as the execution-target pool for this Session.',
  'If this turn requires command, code, Notebook, job, or other tool-backed execution, load the Remote Compute (SSH) Skill, call `host.compute.listHosts()`, and use one or more catalog entries whose role is `selected` as the task requires.',
  'For direct_ssh and slurm, read the selected host details before dispatch. If the required named environment is missing, load the Compute Environment Setup Skill and validate it. For Kubernetes, Hugging Face, Ray, and Modal targets, use `submitJob()` or `attachJob(job_id)` directly on the selected handle.',
  'The selected pool has no priority and does not imply automatic multi-host scheduling. Do not run task work in the local Notebook or shell, on an available-but-unselected host, or on a provider id absent from the Session catalog. Local tools may be used only for lightweight orchestration, input staging, and result inspection that cannot run through Remote Compute.',
  'If no selected host is usable, explain the blocker and ask the user how to proceed; do not silently fall back to local execution or another host.',
  '</open_science_compute_execution_target>'
].join('\n')

const immutableCopy = <Value>(value: Value): Value => {
  if (Array.isArray(value)) {
    return Object.freeze(value.map((entry) => immutableCopy(entry))) as Value
  }
  if (value && typeof value === 'object') {
    return Object.freeze(
      Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, immutableCopy(entry)]))
    ) as Value
  }
  return value
}

// Converts runtime-owned prompt facts into provider-specific setup and turn presentation without
// owning Session state or capability decisions.
class AcpSessionPresentationPolicy {
  computeExecutionTargetReminder(selectedProviderIds: readonly string[]): string | undefined {
    return selectedProviderIds.length > 0 ? COMPUTE_EXECUTION_TARGET_REMINDER : undefined
  }

  applicationSystemPromptAppends(
    tooling: AcpSessionToolingAvailability,
    role: SessionCapabilityPolicy['role'] = 'primary'
  ): readonly string[] {
    if (role !== 'primary') return Object.freeze([])
    return Object.freeze([
      AGENT_BEHAVIOR_SYSTEM_PROMPT_APPEND,
      TURN_CONTINUITY_SYSTEM_PROMPT_APPEND,
      LARGE_DATA_FILE_SYSTEM_PROMPT_APPEND,
      REMOTE_COMPUTE_AWARENESS_SYSTEM_PROMPT_APPEND,
      ...(tooling.artifacts ? [ARTIFACT_FILE_SYSTEM_PROMPT_APPEND] : []),
      ...(tooling.notebook ? [NOTEBOOK_SYSTEM_PROMPT_APPEND] : []),
      ...(tooling.images ? [IMAGE_TOOL_GUIDANCE] : []),
      ...(tooling.skillImport ? [SKILL_IMPORT_SYSTEM_PROMPT_APPEND] : [])
    ])
  }

  projectAgentContext(context: string | undefined): string | undefined {
    const prompt = context?.trim()
    return prompt ? renderProjectAgentContext(prompt) : undefined
  }

  buildSessionSetup(input: AcpSessionSetupPresentationInput): AcpSessionSetupPresentation {
    const runtime = input.sessionOptions?.[OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION] as
      { mainAllowedNames?: string[] } | undefined
    const skillWhitelist =
      input.specialistSkills?.kind === 'specialist'
        ? [...input.specialistSkills.frameworkNames]
        : input.specialistSkills?.kind === 'unavailable'
          ? []
          : runtime?.mainAllowedNames
    const skillRuntimeScope =
      input.role && input.role !== 'primary' ? undefined : (skillWhitelist ?? 'all')
    const sessionSpecificSystemPromptAppends =
      (input.role ?? 'primary') === 'primary' &&
      input.tooling.notebook &&
      input.shellRuntimeAgentContract
        ? [renderShellRuntimeInstructions(input.shellRuntimeAgentContract.sessionInstruction)]
        : []
    const setup = input.framework.buildSessionSetup({
      ...(input.role === 'restricted-inference' ? { toolLess: true } : {}),
      systemPromptAppends: [
        ...this.systemPromptAppends(input),
        ...sessionSpecificSystemPromptAppends
      ],
      turnPromptReminders: input.tooling.notebook
        ? [
            'Before the first local file operation after session creation or resume, call list_authorized_directories again; lists from restored history are not current. After that, follow its reuse rules. Pure in-memory computation needs no directory query.'
          ]
        : [],
      sessionOptions: input.sessionOptions,
      skillRuntimeScope,
      ...(skillWhitelist !== undefined ? { skillWhitelist } : {})
    })

    return this.immutableSessionSetup(setup, input.persistentSystemPrompt)
  }

  buildTurnPromptPrefix(input: AcpTurnPromptPrefixInput): string | undefined {
    const setup = input.framework.buildSessionSetup({
      ...(input.role === 'restricted-inference' ? { toolLess: true } : {}),
      // A launcher-owned Session setup prefix already contains the stable appends for frameworks
      // without dynamic system-prompt metadata. Reuse that exact prefix instead of duplicating the
      // same appends on every turn; turn-only reminders still flow through the framework adapter.
      systemPromptAppends: input.sessionSetupPromptPrefix ? [] : this.systemPromptAppends(input),
      turnPromptReminders: [...(input.turnPromptReminders ?? [])],
      sessionOptions: input.sessionOptions
    })

    const turnPromptPrefix =
      setup.promptPrefix === input.sessionSetupPromptPrefix ? undefined : setup.promptPrefix
    return (
      [input.sessionSetupPromptPrefix, input.specialistPrefix, turnPromptPrefix]
        .filter((segment): segment is string => Boolean(segment))
        .join('\n\n') || undefined
    )
  }

  continuationText(request: Pick<AcpPromptRequest, 'text' | 'continuation'>): string {
    const continuation = request.continuation
    if (!continuation) return request.text

    const outcome =
      continuation.completion.kind === 'returned'
        ? this.serializeHandoffValue(continuation.completion.value)
        : continuation.completion.errorMessage
    const outcomeLabel = continuation.completion.kind === 'returned' ? 'result' : 'error'
    const target = continuation.targetName ?? 'Main Agent'
    return [
      `Continue the original user task as ${target}. Do not repeat work already shown before the handoff.`,
      `Original user request:\n${request.text}`,
      `Captured outer tool ${outcomeLabel}:\n${outcome}`
    ].join('\n\n')
  }

  presentTurnSkills(input: AcpTurnSkillPresentationInput): AcpTurnSkillPresentation {
    if (input.frameworkId === 'codex') {
      return immutableCopy({
        text: input.text,
        codexSkillInputs: input.codexSkillInputs.map(({ name, path }) => ({ name, path }))
      })
    }
    if (input.frameworkId === 'codebuddy') {
      return Object.freeze({ text: input.text, codexSkillInputs: Object.freeze([]) })
    }

    const text =
      input.skillNames.length > 0
        ? `Use the following skill(s) for this task: ${input.skillNames.join(', ')}.\n\n${input.text}`
        : input.text
    return Object.freeze({ text, codexSkillInputs: Object.freeze([]) })
  }

  private immutableSessionSetup(
    setup: SessionSetup,
    installedPersistentSystemPrompt: string | undefined
  ): AcpSessionSetupPresentation {
    const persistentSystemPrompt = installedPersistentSystemPrompt ?? setup.persistentSystemPrompt
    const copy = immutableCopy({
      metaArg: setup.meta ? { _meta: setup.meta } : {},
      ...(setup.mcpServers ? { mcpServers: setup.mcpServers } : {}),
      ...(setup.promptPrefix ? { promptPrefix: setup.promptPrefix } : {}),
      ...(persistentSystemPrompt ? { persistentSystemPrompt } : {})
    })
    setup.mcpServers?.forEach((server, index) => {
      const copiedServer = copy.mcpServers?.[index]
      if (copiedServer) inheritSkillRuntimeAcpServerOwnership(server, copiedServer)
    })
    return copy
  }

  private systemPromptAppends(input: AcpSessionSetupPresentationInput): string[] {
    if (input.persistentSystemPrompt) return [...(input.extraSystemPromptAppends ?? [])]
    const application = this.applicationSystemPromptAppends(input.tooling, input.role)
    // Some backends carry the same stable appends from connection setup. Emit each only once;
    // leave session-specific instructions untouched, including their deliberate ordering.
    return [
      ...application,
      ...(input.backendSystemPromptAppends ?? []).filter((append) => !application.includes(append)),
      ...(input.extraSystemPromptAppends ?? [])
    ]
  }

  private serializeHandoffValue(value: unknown): string {
    if (typeof value === 'string') return value
    try {
      const serialized = JSON.stringify(value)
      // Preserve Runtime's template interpolation until the later behavior-neutral cutover.
      return serialized === undefined ? 'undefined' : serialized
    } catch {
      return String(value)
    }
  }
}

export { AcpSessionPresentationPolicy }
export type {
  AcpCodexSkillInput,
  AcpSessionSetupPresentation,
  AcpSessionSetupPresentationInput,
  AcpSessionToolingAvailability,
  AcpTurnPromptPrefixInput,
  AcpTurnSkillPresentation,
  AcpTurnSkillPresentationInput
}
