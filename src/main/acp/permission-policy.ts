import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'

import type {
  PermissionAutoReviewStrategy,
  PermissionProfileId
} from '../../shared/permission-profiles'
import type { AgentFrameworkId } from '../../shared/settings'
import type { CommandShellDialect } from '../agent-framework/types'
import type { ShellRuntimeBinding } from '../../shared/notebook'
import {
  ACTIVITY_GROUP_MCP_SERVER_NAME,
  isActivityGroupToolEvent
} from '../../shared/activity-groups'
import { extractProviderToolName } from './runtime-events'
import {
  APP_AUTO_OPERATION_IDENTITIES,
  IMAGE_MCP_TOOL_IDENTITIES,
  classifyAppAutoOperation,
  type AutoOperationDecision
} from './auto-operation-policy'
import {
  appMcpServerAliases,
  canonicalAppMcpServerName,
  resolveCanonicalMcpToolIdentity
} from '../agent-framework/app-mcp-names'

type PermissionPolicyContext = {
  // Classification from the authenticated OpenCode hook, never from ACP arguments.
  openCodeLocalRead?: boolean
  // Main-only handoff to the Notebook execution owner's per-code gate. Never read from tool input.
  notebookHostAdmission?: boolean
  // Separate main-only handoff to the validated Runtime binding boundary.
  notebookBindingHostAdmission?: boolean
  permissionPrompts?: 'none'
  profile: PermissionProfileId
  projectId?: string
  // Delegated runtimes have a provider-local Session id, while durable grants belong to the parent
  // app Session. Keep that owner identity separate from the request routing identity.
  permissionGrantSessionId?: string
  modelRoute?: import('../agent-framework/types').AgentModelRoute
  frameworkId?: AgentFrameworkId
  hostWebOperation?: 'search' | 'fetch'
  shellDialect?: CommandShellDialect
  notebookShellRuntime?: ShellRuntimeBinding['kind']
  notebookShellRuntimeQualifier?: string
  autoReviewStrategy?: PermissionAutoReviewStrategy
  cwd?: string
  // Canonical MCP server names, so framework-visible tools can resolve to stable policy identities.
  mcpServerNames?: readonly string[]
  // Main-owned identity of the user Message whose provider turn is parked on this request.
  promptMessageId?: string
  // Captured by Main from the active interaction, never supplied by the provider.
  interactionSequence?: number
}

const TRUSTED_MCP_TOOL_IDENTITY = Symbol('trusted-mcp-tool-identity')
const TRUSTED_NATIVE_TOOL_IDENTITY = Symbol('trusted-native-tool-identity')
const TRUSTED_AUTO_OPERATION = Symbol('trusted-auto-operation')
type TrustedAutoOperationRequest = RequestPermissionRequest & {
  [TRUSTED_AUTO_OPERATION]?: { identity: string; rawInput: unknown }
}
type TrustedMcpPermissionRequest = RequestPermissionRequest & {
  [TRUSTED_MCP_TOOL_IDENTITY]?: string
}
type TrustedNativePermissionRequest = RequestPermissionRequest & {
  [TRUSTED_NATIVE_TOOL_IDENTITY]?: string
}

// Carries a runtime-verified MCP identity across the broker without serializing it back to ACP. A
// symbol key cannot be supplied by provider JSON, while its enumerable value survives the broker's
// options projection spread before automatic policy resolution.
const withTrustedMcpToolIdentity = (
  params: RequestPermissionRequest,
  identity: string
): RequestPermissionRequest => Object.assign({}, params, { [TRUSTED_MCP_TOOL_IDENTITY]: identity })

const trustedMcpToolIdentity = (params: RequestPermissionRequest): string | undefined =>
  (params as TrustedMcpPermissionRequest)[TRUSTED_MCP_TOOL_IDENTITY]

// Additional correlation evidence for Auto only. Do not restore provider metadata or the general
// MCP identity: doing so would change historical remembered-grant matching outside the new policy.
const withTrustedAutoOperation = (
  params: RequestPermissionRequest,
  identity: string,
  rawInput: unknown
): RequestPermissionRequest =>
  Object.assign({}, params, {
    [TRUSTED_AUTO_OPERATION]: { identity, rawInput }
  })

// Marks a provider-native tool only after the runtime binds its preceding tool_call to the later
// request_permission by session and call id. ACP JSON cannot forge this process-local Symbol.
const withTrustedNativeToolIdentity = (
  params: RequestPermissionRequest,
  identity: string
): RequestPermissionRequest =>
  Object.assign({}, params, { [TRUSTED_NATIVE_TOOL_IDENTITY]: identity })

const trustedNativeToolIdentity = (params: RequestPermissionRequest): string | undefined =>
  (params as TrustedNativePermissionRequest)[TRUSTED_NATIVE_TOOL_IDENTITY]

// MCP tool naming differs per framework: Claude Code namespaces them mcp__<server>__<tool>, Codex
// reports mcp.<server>.<tool>, and opencode joins them <server>_<tool>. Claude's distinctive prefix is
// self-identifying; the shorter Codex/opencode forms are checked against known session servers.
const MCP_TOOL_PREFIX = 'mcp__'
const CODEX_MCP_TOOL_PREFIX = 'mcp.'
const MCP_PROVIDER_LEAF_ALIASES: Record<string, Readonly<Record<string, string>>> = {
  'open-science-notebook': { execute: 'notebook_execute' },
  'open-science-artifacts': { write: 'write_artifact_file' },
  'open-science-images': { write: 'generate_image' },
  'open-science-activity': { begin_activity_group: 'begin_activity_group' }
}

// Resolves provider leaf aliases only when the configured server set identifies exactly one app-owned
// MCP tool. Ambiguous leaf names remain MCP for conservative policy, but are not stable enough to grant.
const resolveMcpProviderLeafIdentity = (
  name: string | null | undefined,
  mcpServerNames: readonly string[]
): string | undefined => {
  if (!name) return undefined

  const identities = new Set(
    mcpServerNames.flatMap((server) => {
      const canonicalServer = canonicalAppMcpServerName(server)
      const tool = MCP_PROVIDER_LEAF_ALIASES[canonicalServer]?.[name]
      return tool ? [`${canonicalServer}/${tool}`] : []
    })
  )

  return identities.size === 1 ? identities.values().next().value : undefined
}

// Recognizes an MCP-originated tool name across frameworks (see MCP_TOOL_PREFIX): Claude's mcp__ prefix,
// or a known MCP server name used as the tool's own prefix (opencode's <server>_<tool>).
const isMcpToolName = (
  name: string | null | undefined,
  mcpServerNames: readonly string[]
): boolean =>
  name != null &&
  (name.startsWith(MCP_TOOL_PREFIX) ||
    resolveCanonicalMcpToolIdentity(name, mcpServerNames) != null ||
    mcpServerNames.some((server) => {
      const canonicalServer = canonicalAppMcpServerName(server)
      return (
        appMcpServerAliases(canonicalServer).includes(name) ||
        name.startsWith(`${CODEX_MCP_TOOL_PREFIX}${canonicalServer}.`) ||
        MCP_PROVIDER_LEAF_ALIASES[canonicalServer]?.[name] != null
      )
    }))

// Tests whether a tool-reported path stays within the workspace after resolving relative paths.
const isWithinWorkspace = (path: string, cwd: string): boolean => {
  const workspace = resolve(cwd)
  const target = isAbsolute(path) ? resolve(path) : resolve(workspace, path)
  const relation = relative(workspace, target)

  return relation === '' || (!relation.startsWith('..') && !isAbsolute(relation))
}

// MCP tools can report a benign kind (read/edit) while performing arbitrary side effects, so the
// conservative fallback treats any MCP-originated call as out of scope regardless of its kind.
const isMcpTool = (
  params: RequestPermissionRequest,
  mcpServerNames: readonly string[]
): boolean => {
  const { toolCall } = params
  const providerToolName = extractProviderToolName(toolCall)

  return (
    trustedMcpToolIdentity(params) != null ||
    isMcpToolName(toolCall.title, mcpServerNames) ||
    isMcpToolName(providerToolName, mcpServerNames)
  )
}

// Native writes do not use the ACP filesystem. Recheck on every automatic decision,
// including when a pending request is reconsidered after a profile change.
function isPhysicalCodeBuddyTarget(path: string, cwd: string, create: boolean): boolean {
  if (path.split(/[\\/]/).includes('..')) return false
  try {
    const workspace = realpathSync.native(cwd)
    const parent = realpathSync.native(dirname(path))
    if (!isWithinWorkspace(parent, workspace)) return false
    const target = lstatSync(path, { throwIfNoEntry: false })
    // lstat sees dangling links as links. Only Write may create a new leaf.
    if (!target) return create
    return (
      target.isFile() &&
      target.nlink === 1 &&
      isWithinWorkspace(realpathSync.native(path), workspace)
    )
  } catch {
    return false
  }
}

// CodeBuddy omits ACP kind and locations for native writes. Use its exact adapter identity
// and a single unambiguous destination only for Auto.
const isCodeBuddyWorkspaceEdit = (
  call: RequestPermissionRequest['toolCall'],
  name: 'Write' | 'Edit',
  cwd: string
): boolean => {
  if (call.kind != null && call.kind !== 'edit') return false
  if (
    call._meta?.claudeCode != null ||
    [call._meta?.toolName, call._meta?.tool_name, 'name' in call ? call.name : undefined].some(
      (alias) => alias != null && alias !== name
    )
  )
    return false
  const raw = call.rawInput
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const input = raw as Record<string, unknown>
  const path = input.file_path
  if (
    typeof path !== 'string' ||
    !isAbsolute(path) ||
    path.includes('\0') ||
    !isWithinWorkspace(path, cwd) ||
    resolve(path) === resolve(cwd) ||
    call.locations?.some((location) => resolve(cwd, location.path) !== resolve(path))
  )
    return false
  if (name === 'Write')
    return (
      typeof input.content === 'string' &&
      Object.keys(input).length === 2 &&
      isPhysicalCodeBuddyTarget(path, cwd, true)
    )
  return (
    typeof input.old_string === 'string' &&
    typeof input.new_string === 'string' &&
    (input.replace_all === undefined || typeof input.replace_all === 'boolean') &&
    Object.keys(input).every((key) =>
      ['file_path', 'old_string', 'new_string', 'replace_all'].includes(key)
    ) &&
    isPhysicalCodeBuddyTarget(path, cwd, false)
  )
}

// Conservative cross-model fallback used when the host owns Auto review.
// It never interprets model prose or shell source. Only explicitly located, workspace-contained
// read/search/edit operations and side-effect-free thinking can pass without user review.
const canConservativelyAutoApprove = (
  params: RequestPermissionRequest,
  cwd: string | undefined,
  mcpServerNames: readonly string[] = [],
  frameworkId?: AgentFrameworkId
): boolean => {
  const { kind, locations } = params.toolCall

  if (isMcpTool(params, mcpServerNames)) return false
  if (frameworkId === 'codebuddy') {
    const tool = params.toolCall._meta?.['codebuddy.ai/toolName']
    if (tool === 'Write' || tool === 'Edit')
      return !!cwd && isCodeBuddyWorkspaceEdit(params.toolCall, tool, cwd)
  }
  if (kind === 'think') return true
  if (!cwd || !locations || locations.length === 0) return false
  if (kind !== 'read' && kind !== 'search' && kind !== 'edit') return false

  return locations.every((location) => isWithinWorkspace(location.path, cwd))
}

// The fallback grants a single-use approval only. It never selects allow_always, so an automatic
// decision can never silently escalate a category to session-persistent access inside the Agent.
const resolveAllowOptionId = (params: RequestPermissionRequest): string | undefined =>
  params.options.find((option) => option.kind.toLowerCase() === 'allow_once')?.optionId

// OpenCode's ACP codec maps only native webfetch to kind=fetch and omits tool-name metadata
// (opencode/src/acp/{permission,tool}.ts). MCP tools map to other. Claude supplies WebFetch in
// provider metadata. Do not infer native authority from a URL/title or from another framework's
// generic fetch kind; Codex Responses/Bridge do not expose this native permission contract.
const isNativeWebFetchCandidate = (
  params: RequestPermissionRequest,
  context: PermissionPolicyContext | undefined
): boolean => {
  if (trustedMcpToolIdentity(params) || isMcpTool(params, context?.mcpServerNames ?? []))
    return false
  const name = extractProviderToolName(params.toolCall)
  return (
    (context?.frameworkId === 'opencode' &&
      params.toolCall.kind === 'fetch' &&
      (name === undefined || name === 'webfetch')) ||
    (context?.frameworkId === 'claude-code' && name === 'WebFetch')
  )
}

const isNativeWebFetchPermission = (
  params: RequestPermissionRequest,
  context: PermissionPolicyContext | undefined
): boolean => {
  if (
    trustedNativeToolIdentity(params) !== `${context?.frameworkId}/webfetch` ||
    !isNativeWebFetchCandidate(params, context)
  )
    return false
  const input = params.toolCall.rawInput
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const url = (input as Record<string, unknown>).url
  if (typeof url !== 'string') return false
  try {
    const parsed = new URL(url)
    return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password
  } catch {
    return false
  }
}

// Claude ACP supplies WebSearch in the preceding tool_call metadata, but can omit it on
// the root request_permission. OpenCode currently maps websearch to other without native
// metadata; Codex Responses/Bridge expose no corresponding native approval contract.
const isNativeWebSearchCandidate = (
  params: RequestPermissionRequest,
  context: PermissionPolicyContext | undefined
): boolean =>
  context?.frameworkId === 'claude-code' &&
  !trustedMcpToolIdentity(params) &&
  !isMcpTool(params, context.mcpServerNames ?? []) &&
  extractProviderToolName(params.toolCall) === 'WebSearch'

const isNativeWebSearchPermission = (
  params: RequestPermissionRequest,
  context: PermissionPolicyContext | undefined
): boolean => {
  if (
    trustedNativeToolIdentity(params) !== 'claude-code/websearch' ||
    !isNativeWebSearchCandidate(params, context)
  )
    return false
  const input = params.toolCall.rawInput
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const values = input as Record<string, unknown>
  return (
    typeof values.query === 'string' &&
    values.query.trim().length > 0 &&
    Object.keys(values).every((key) =>
      ['query', 'allowed_domains', 'blocked_domains'].includes(key)
    ) &&
    ['allowed_domains', 'blocked_domains'].every(
      (key) =>
        values[key] === undefined ||
        (Array.isArray(values[key]) && values[key].every((domain) => typeof domain === 'string'))
    )
  )
}

// Bind the provisioned Skill loader to its observed native call before consulting app grants.
// Presentation text alone is never sufficient to claim the shared Skill capability.
const isOpenCodeNativeSkillPermission = (
  params: RequestPermissionRequest,
  context: PermissionPolicyContext | undefined
): boolean => {
  if (context?.frameworkId !== 'opencode' || params.toolCall.kind !== 'other') return false
  if (trustedNativeToolIdentity(params) !== 'opencode/skill') return false

  const title = params.toolCall.title?.trim().toLowerCase()
  const providerToolName = extractProviderToolName(params.toolCall)?.trim().toLowerCase()

  return title === 'skill' && (providerToolName == null || providerToolName === 'skill')
}

const isArtifactSaveTool = (
  params: RequestPermissionRequest,
  mcpServerNames: readonly string[]
): boolean => {
  if (!mcpServerNames.map(canonicalAppMcpServerName).includes('open-science-artifacts'))
    return false

  // title is presentation text controlled by the Agent and cannot prove which provider capability
  // ACP is asking to execute. Only framework metadata supplied with the tool call may claim the
  // no-prompt Artifact save exception.
  const providerToolName = extractProviderToolName(params.toolCall)
  if (!providerToolName) return false

  const trustedMcpIdentity = trustedMcpToolIdentity(params)

  return (
    trustedMcpIdentity === 'open-science-artifacts/write_artifact_file' ||
    resolveCanonicalMcpToolIdentity(providerToolName, mcpServerNames) ===
      'open-science-artifacts/write_artifact_file' ||
    resolveMcpProviderLeafIdentity(providerToolName, mcpServerNames) ===
      'open-science-artifacts/write_artifact_file'
  )
}

// Deliberately bounded: new tools do not inherit Auto approval from server membership.
const LIBRARY_AUTO_TOOL_IDENTITIES: ReadonlySet<string> = new Set([
  'open-science-library/search_library',
  'open-science-library/read_library_abstract',
  'open-science-library/read_library_pdf',
  'open-science-library/format_references',
  'open-science-library/format_citation_document',
  'open-science-library/prepare_latex_bundle',
  'open-science-library/save_to_inbox',
  'open-science-library/acquire_pdf',
  'open-science-literature/read_document',
  'open-science-literature/list_pdf_elements',
  'open-science-literature/read_pdf_element',
  'open-science-literature/list_pdf_annotations',
  'open-science-literature/locate_pdf_annotation_target',
  'open-science-literature/create_pdf_annotation',
  'open-science-pptx/read_pptx_outline',
  'open-science-pptx/propose_pptx_operations'
])

export const isSchedulePermissionTool = (identity: string | undefined): boolean =>
  identity === 'open-science-schedule/list_schedules' ||
  identity === 'open-science-schedule/create_schedule' ||
  identity === 'open-science-schedule/manage_current_schedule' ||
  identity === 'open-science-schedule/update_schedule' ||
  identity === 'open-science-schedule/close_schedule'

const LIBRARY_READ_TOOL_IDENTITIES: ReadonlySet<string> = new Set([
  'open-science-literature/list_pdf_annotations',
  'open-science-literature/locate_pdf_annotation_target',
  'open-science-pptx/read_pptx_outline'
])

const APP_INTERACTION_TOOLS = new Set([
  'open-science-artifacts/list_session_attachments',
  'open-science-artifacts/add_session_attachment',
  'open-science-notebook/ask_user_question',
  'open-science-notebook/request_network_access'
])

const isAppInteractionTool = (
  params: RequestPermissionRequest,
  context: PermissionPolicyContext | undefined
): boolean => {
  const mcpServerNames = context?.mcpServerNames
  if (!mcpServerNames) return false
  // Admission only. Attachment mutations always require a separate app-owned decision.
  const providerToolName = extractProviderToolName(params.toolCall)
  const identity =
    trustedMcpToolIdentity(params) ??
    (context.frameworkId !== 'codex' && providerToolName
      ? resolveCanonicalMcpToolIdentity(providerToolName, mcpServerNames)
      : undefined)
  return (
    !!identity &&
    APP_INTERACTION_TOOLS.has(identity) &&
    mcpServerNames.map(canonicalAppMcpServerName).includes(identity.split('/')[0])
  )
}

// Returns an option only when the application can make a provider-neutral decision. Full access is the
// user's explicit, dialog-confirmed choice, so it auto-approves everything (for frameworks that delegate
// permissions rather than bypassing natively — a native-bypass agent sends no requests here at all).
// Otherwise, only native-less 'auto' conservatively approves workspace-contained low-risk operations.
const resolveLegacyAutomaticPermissionReason = (
  params: RequestPermissionRequest,
  context: PermissionPolicyContext | undefined
): string | undefined => {
  if (context?.profile === 'full') {
    return 'full_access'
  }

  if (context?.frameworkId === 'opencode' && context.openCodeLocalRead !== undefined)
    return context.openCodeLocalRead ? 'opencode_workspace_read' : undefined

  if (context?.profile === 'auto' && context.hostWebOperation) return 'host_web_auto'

  const libraryIdentity = trustedMcpToolIdentity(params)
  if (
    isSchedulePermissionTool(libraryIdentity) &&
    context?.mcpServerNames?.map(canonicalAppMcpServerName).includes('open-science-schedule')
  ) {
    if (
      libraryIdentity === 'open-science-schedule/list_schedules' ||
      libraryIdentity === 'open-science-schedule/manage_current_schedule'
    )
      return 'schedule_scoped'
    if (context.permissionPrompts === 'none') return undefined
    if (context.profile === 'auto' || libraryIdentity === 'open-science-schedule/update_schedule')
      return 'schedule_scoped'
  }
  if (
    libraryIdentity &&
    LIBRARY_READ_TOOL_IDENTITIES.has(libraryIdentity) &&
    context?.mcpServerNames?.map(canonicalAppMcpServerName).includes('open-science-literature')
  ) {
    return 'library_read'
  }

  if (
    context?.profile === 'auto' &&
    libraryIdentity &&
    LIBRARY_AUTO_TOOL_IDENTITIES.has(libraryIdentity) &&
    context.mcpServerNames?.map(canonicalAppMcpServerName).includes(libraryIdentity.split('/')[0])
  ) {
    // Single-use provider decision only; no durable grant or resource-policy changes.
    return 'library_auto'
  }

  // Asking the user is itself the authorization boundary: the call cannot execute code or mutate
  // external state, and it remains blocked until the renderer answers or cancels it. Do not insert a
  // redundant permission card before the actual choice card.
  if (isAppInteractionTool(params, context)) {
    return 'app_interaction'
  }

  // Saving an already-existing/inline result into the exact app-owned Artifact capability is part
  // of normal turn finalization. It cannot execute code or choose Project/Session ownership, so it
  // receives one call-scoped allow decision under every profile without showing an approval card.
  if (context?.mcpServerNames && isArtifactSaveTool(params, context.mcpServerNames)) {
    return 'artifact_save'
  }

  // The declaration exception must be bound to a server-qualified tool identity. rawInput is
  // agent-controlled arguments and cannot prove which tool the permission request will execute.
  if (
    context?.mcpServerNames?.includes(ACTIVITY_GROUP_MCP_SERVER_NAME) &&
    isActivityGroupToolEvent({
      title: params.toolCall.title ?? undefined,
      providerToolName: extractProviderToolName(params.toolCall)
    })
  ) {
    return 'activity_declaration'
  }

  if (
    context?.profile !== 'auto' ||
    context.autoReviewStrategy !== 'conservative' ||
    !canConservativelyAutoApprove(params, context.cwd, context.mcpServerNames, context.frameworkId)
  ) {
    return undefined
  }

  return 'conservative_auto'
}

// All automatic classifications share this entry. Existing cross-profile exceptions retain their
// original precedence and semantics; operation rules require verified Auto capability identities.
const resolveAutoOperation = (
  params: RequestPermissionRequest,
  context: PermissionPolicyContext | undefined
): AutoOperationDecision => {
  const autoEvidence = (params as TrustedAutoOperationRequest)[TRUSTED_AUTO_OPERATION]
  if (context?.profile === 'auto') {
    const mountedServers = context.mcpServerNames ?? []
    let identity = trustedMcpToolIdentity(params) ?? autoEvidence?.identity
    if (!identity) {
      const reportedIdentity = resolveCanonicalMcpToolIdentity(
        extractProviderToolName(params.toolCall),
        mountedServers
      )
      if (reportedIdentity && IMAGE_MCP_TOOL_IDENTITIES.has(reportedIdentity))
        identity = reportedIdentity
    }
    if (identity && APP_AUTO_OPERATION_IDENTITIES.has(identity)) {
      if (!mountedServers.map(canonicalAppMcpServerName).includes(identity.split('/')[0])) {
        return { kind: 'legacy' }
      }
      return classifyAppAutoOperation(identity, params.toolCall.rawInput ?? autoEvidence?.rawInput)
    }
  }
  const reason = resolveLegacyAutomaticPermissionReason(params, context)
  if (!reason) return { kind: 'legacy' }
  return { kind: reason === 'app_interaction' ? 'inner_authorization' : 'allow_once', reason }
}

const resolveAutomaticPermissionReason = (
  params: RequestPermissionRequest,
  context: PermissionPolicyContext | undefined
): string | undefined => {
  const operation = resolveAutoOperation(params, context)
  return operation.kind === 'legacy' ? undefined : operation.reason
}

const resolveAutomaticPermission = (
  params: RequestPermissionRequest,
  context: PermissionPolicyContext | undefined
): string | undefined =>
  resolveAutomaticPermissionReason(params, context) ? resolveAllowOptionId(params) : undefined

const isManagedSkillPermission = (
  params: RequestPermissionRequest,
  context: PermissionPolicyContext | undefined
): boolean =>
  isOpenCodeNativeSkillPermission(params, context) ||
  ((context?.frameworkId === 'claude-code' ||
    context?.frameworkId === 'codex' ||
    context?.frameworkId === 'open-science-agent' ||
    String(context?.frameworkId) === 'pi') &&
    context?.mcpServerNames?.includes('skills') === true &&
    trustedMcpToolIdentity(params) === 'skills/load_skill')

export {
  isManagedSkillPermission,
  resolveAutomaticPermissionReason,
  resolveAutoOperation,
  LIBRARY_AUTO_TOOL_IDENTITIES,
  isNativeWebSearchCandidate,
  isNativeWebSearchPermission,
  isNativeWebFetchCandidate,
  isNativeWebFetchPermission,
  canConservativelyAutoApprove,
  isMcpToolName,
  isArtifactSaveTool,
  isWithinWorkspace,
  resolveMcpProviderLeafIdentity,
  resolveAutomaticPermission,
  resolveAllowOptionId,
  trustedMcpToolIdentity,
  withTrustedNativeToolIdentity,
  withTrustedMcpToolIdentity,
  withTrustedAutoOperation
}
export type { PermissionPolicyContext }
