import { isSendDiagnosticId, readSendAttemptEvent } from '../../shared/send-attempt-diagnostics'
import { isProviderRequestId, providerErrorExcerpt } from '@aipoch/providers/errors'
import { safeNetworkErrorCode } from '../settings/provider-failure-observation'
import { readHarnessErrorDiagnostics, readProviderErrorCode } from '../../shared/failure/contract'
import { diagnosticText, projectDiagnosticError, type DiagnosticTextOptions } from './detail'
import { AGENT_FRAMEWORK_ID_VALUES, isAgentFrameworkId } from '../../shared/agent-framework-id'
import { backendStartupStatusSchema } from '../diagnostics/backend-startup-status'
import { credentialFailureClassificationSchema } from '../credential-identity/diagnostic'
import {
  isProviderPromptFailureCategory,
  providerPromptFailureIdPattern
} from '../../shared/provider-prompt-failure'
import {
  OPENCODE_CLASSIFICATION_FAILURE_EVENT,
  openCodeClassificationDiagnosticSchema
} from '../diagnostics/opencode-classification'
import { FILM_FAILURE_CODES, FILM_PROVIDER_READINESS_REASONS } from '../research-video/diagnostics'
import { researchVideoResolutionSchema } from '@aipoch/research-film/contracts'
import { FILM_REVIEW_PHASES } from '../research-video/review-timing'

/** Diagnostic projections keep only known evidence fields and bounded redacted error text. */
type ObjectValue = Record<string, unknown>
const object = (value: unknown): ObjectValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as ObjectValue) : {}
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/.test(value)
const toolIdentity = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,199}$/.test(value)
const numbers =
  'settledAt endedAt acceptedAt uncertainAt dispatchStartedAt sequence laneSequence queuedAt callIndex version schemaVersion number revision createdAt updatedAt completedAt failedAt startedAt archivedAt sortIndex index inputTokens cacheTokens cachedReadTokens cachedWriteTokens outputTokens turnCount contextUsedTokens contextWindowSize terminalExitCode computeConcurrencyLimit round maxRounds respondedAt'.split(
    ' '
  )
const identities =
  'initiatingTurnMessageId terminalMessageId profileId targetFrameId targetAttemptId rootPromptMessageId rootOriginMessageId callerRootMessageId rootBranchId replyToMessageId retryOfMessageId dispatchEpoch executionId promptRuntimeSegmentId sourceMessageId requestId callId backendId agentBackendId providerId providerSessionId id projectId agentFrameId parentFrameId originMessageId activeBranchId linkedReviewId parentBranchId forkMessageId forkActivityId supersededMessageId headMessageId introducedOnBranchId parentMessageId revisionRootMessageId supersedesMessageId runtimeSegmentId activityGroupId promptMessageId executionInvocationId messageBranchId streamId responseToMessageId sourceInvocationId rootFrameId activeFrameId taskRunCommitId causeReviewId deliveryKey sessionId messageId toolInvocationId rootMessageId originSessionId originFrameId sourceFrameId sourceAttemptId sourceRuntimeSegmentId sourceMessageBranchId continuationAttemptId specialistId'.split(
    ' '
  )
const states: Record<string, readonly string[]> = {
  status: [
    'waiting-for-user',
    'waiting-permission',
    'waiting-plan-approval',
    'complete',
    'streaming',
    'idle',
    'running',
    'completed',
    'cancelled',
    'error',
    'pending',
    'in_progress',
    'failed',
    'interrupted',
    'waiting',
    'stopped',
    'queued',
    'succeeded',
    'disabled',
    'superseded',
    'accepted',
    'uncertain',
    'confirmed'
  ],
  role: ['user', 'agent', 'assistant', 'system', 'tool'],
  kind: [
    'main',
    'specialist',
    'info',
    'question',
    'tool',
    'root',
    'reviewer',
    'delegate',
    'compatibility',
    'resume-required',
    'all',
    'before-message',
    'application',
    'side-chat',
    'compute-job-completion',
    'agent-user-choice'
  ],
  cause: ['app-restart', 'cancelled', 'connection-lost'],
  originBindingState: ['root', 'validated', 'legacy-unavailable'],
  toolDisposition: ['declined', 'permission-closed', 'cancelled'],
  agentFrameworkId: AGENT_FRAMEWORK_ID_VALUES,
  frameworkId: AGENT_FRAMEWORK_ID_VALUES,
  previousFrameworkId: AGENT_FRAMEWORK_ID_VALUES,
  reasoningEffort: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  runtimeTranscriptOwner: ['main'],
  delegationPolicy: ['allow', 'deny'],
  turnIntent: ['plan-first', 'save-as-skill'],
  feature: ['reviewer', 'compute', 'background-results'],
  purpose: ['correction', 'job-completion-analysis', 'agent-result-delivery'],
  direction: ['to-main', 'to_child', 'to_parent'],
  disposition: ['message', 'continued'],
  cancellationReason: ['main_agent_stop', 'session_stop', 'runtime_interrupted'],
  evidence: ['provider_prompt_accepted', 'provider_prompt_completed'],
  resolution: ['pending', 'acknowledged'],
  state: ['pending', 'answered', 'declined', 'cancelled'],
  sessionDetailsSource: ['fallback', 'generated', 'manual'],
  permissionProfile: ['ask', 'auto', 'full'],
  owner: ['task', 'renderer']
}
function fields(value: unknown, options: DiagnosticTextOptions): ObjectValue {
  const source = object(value)
  const result: ObjectValue = {}
  for (const key of numbers)
    if (typeof source[key] === 'number' && Number.isFinite(source[key])) result[key] = source[key]
  for (const key of identities)
    if (identifier(source[key])) result[key] = diagnosticText(source[key], options, 200)
  for (const [key, allowed] of Object.entries(states))
    if (allowed.includes(source[key] as string)) result[key] = source[key]
  for (const key of [
    'interrupted',
    'turnUsageUnavailable',
    'structuredOutputEvidenceInvalid',
    'usageUnavailable',
    'autoReviewEnabled',
    'memoryEnabled',
    'specialistBindingPending',
    'branchContextResetRequired',
    'continuationPending',
    'retryable'
  ])
    if (typeof source[key] === 'boolean') result[key] = source[key]
  for (const key of [
    'runtimeSegmentIds',
    'eventIds',
    'artifactIds',
    'activityIds',
    'findingIds',
    'jobIds',
    'deliveryIds',
    'runtimeConversationCommandIds',
    'artifactErrorEventIds',
    'messageBranchAncestry',
    'messageAncestry'
  ])
    if (Array.isArray(source[key]))
      result[key] = source[key]
        .filter(identifier)
        .slice(-1000)
        .map((value) => diagnosticText(value, options, 200))
  for (const key of ['providerToolName', 'toolKind'])
    if (identifier(source[key])) result[key] = diagnosticText(source[key], options, 200)
  for (const key of ['error', 'failure']) {
    if (source[key] !== undefined) {
      const error = projectDiagnosticError(source[key], options)
      if (error) result[key] = error
    }
  }
  const failure = object(source.failure)
  if (
    ['configuration', 'service', 'environment', 'input', 'session', 'internal'].includes(
      String(failure.category)
    )
  ) {
    const evidence = object(failure.diagnostics)
    const diagnostics: ObjectValue = {}
    if (
      typeof evidence.status === 'number' &&
      Number.isInteger(evidence.status) &&
      evidence.status >= 100 &&
      evidence.status <= 599
    )
      diagnostics.status = evidence.status
    for (const key of ['code', 'provider', 'model', 'requestId'])
      if (typeof evidence[key] === 'string')
        diagnostics[key] = diagnosticText(evidence[key], options, 200)
    const excerpt = readHarnessErrorDiagnostics(evidence).providerExcerpt
    if (excerpt) diagnostics.providerExcerpt = excerpt
    const raw =
      typeof failure.responseMessage === 'string' &&
      (failure.category === 'service' || failure.category === 'configuration')
        ? providerErrorExcerpt(failure.responseMessage)
        : evidence.raw
    if (typeof raw === 'string') diagnostics.raw = diagnosticText(raw, options, 4000)
    result.failure = {
      category: failure.category,
      ...(typeof failure.reason === 'string'
        ? { reason: diagnosticText(failure.reason, options, 200) }
        : {}),
      diagnostics
    }
  }
  // Model routing identifiers are protocol metadata, never arbitrary configuration objects.
  for (const key of ['model', 'agentModel'])
    if (
      typeof source[key] === 'string' &&
      /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,199}$/.test(source[key]) &&
      !source[key].includes('://') &&
      !source[key].includes('..')
    )
      result[key] = diagnosticText(source[key] as string, options, 200)
  return result
}
export function projectDiagnosticSession(
  value: unknown,
  options: DiagnosticTextOptions = {}
): ObjectValue {
  const envelope = object(value)
  const session = object(envelope.session ?? value)
  const arrayCounts: Record<string, { source: number; retained: number; omitted: number }> = {}
  const count = (path: string, source: number, retained: number): void => {
    const previous = arrayCounts[path] ?? { source: 0, retained: 0, omitted: 0 }
    arrayCounts[path] = {
      source: previous.source + source,
      retained: previous.retained + retained,
      omitted: previous.omitted + source - retained
    }
  }
  const projectFields = (value: unknown, depth = 0): ObjectValue => {
    const projected = fields(value, options)
    const source = object(value)
    for (const key of [
      'runtimeSegmentIds',
      'eventIds',
      'artifactIds',
      'activityIds',
      'findingIds',
      'jobIds',
      'deliveryIds',
      'runtimeConversationCommandIds',
      'artifactErrorEventIds',
      'messageBranchAncestry',
      'messageAncestry'
    ]) {
      if (Array.isArray(source[key]))
        count(`identifierArrays.${key}`, source[key].length, (projected[key] as unknown[]).length)
    }
    if (depth < 4)
      for (const key of [
        'turnOutcome',
        'receipt',
        'resolvedAgent',
        'executionModel',
        'attribution',
        'continuation',
        'agentTarget',
        'usageOrigin',
        'presentation',
        'relayedFrom',
        'delegatedCallerSource',
        'elicitation',
        'continuationRecovery',
        'durable',
        'provenanceContext',
        'runtimeTranscriptReviewOwner'
      ]) {
        if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
          const nested = projectFields(source[key], depth + 1)
          if (Object.keys(nested).length) projected[key] = nested
        }
      }
    return projected
  }
  const list = (value: unknown, path: string, messages = false): ObjectValue[] => {
    if (!Array.isArray(value)) return []
    const retained = value.slice(-1000)
    count(path, value.length, retained.length)
    return retained.map((entry) => {
      const source = object(entry)
      const projected = projectFields(source)
      if (path === 'runtimeContext.delegatedWork.records' && Array.isArray(source.attempts))
        projected.attempts = list(source.attempts, `${path}.attempts`)
      if (messages) {
        if (source.turnUsage) projected.turnUsage = projectFields(source.turnUsage)
        if (Array.isArray(source.modelCallUsage))
          projected.modelCallUsage = list(source.modelCallUsage, `${path}.modelCallUsage`)
      }
      return projected
    })
  }
  const result = projectFields(session)
  for (const key of [
    'activeRun',
    'runtimeTranscriptLastRun',
    'resumeRecovery',
    'pendingHistoryReplay',
    'branchSource',
    'sessionDetailsGeneration',
    'agentConfiguration',
    'runtimeTranscriptReviewOwner',
    'contextUsage'
  ])
    if (session[key]) result[key] = projectFields(session[key])
  for (const key of ['messages', 'activities', 'activityGroups', 'runtimeSessionAdmissions'])
    if (Array.isArray(session[key])) result[key] = list(session[key], key, key === 'messages')
  if (session.sessionDetailsGeneration && object(session.sessionDetailsGeneration).usage)
    object(result.sessionDetailsGeneration).usage = projectFields(
      object(session.sessionDetailsGeneration).usage
    )
  if (session.conversationGraph) {
    const graph = object(session.conversationGraph)
    const projected = projectFields(graph)
    for (const key of [
      'frames',
      'branches',
      'messages',
      'activities',
      'activityGroups',
      'runtimeSegments'
    ])
      if (Array.isArray(graph[key]))
        projected[key] = list(graph[key], `conversationGraph.${key}`, key === 'messages')
    result.conversationGraph = projected
  }
  const runtimeContext = object(session.runtimeContext)
  if (runtimeContext.delegatedWork) {
    const delegated = object(runtimeContext.delegatedWork)
    const projected: ObjectValue = {}
    for (const key of ['records', 'messageCommands', 'questionRequests'])
      if (Array.isArray(delegated[key]))
        projected[key] = list(delegated[key], `runtimeContext.delegatedWork.${key}`)
    result.runtimeContext = {
      ...projectFields(runtimeContext),
      delegatedWork: projected
    }
  }
  return {
    format: 'diagnostic-session-projection',
    ...(typeof envelope.version === 'number' ? { version: envelope.version } : {}),
    session: result,
    arrayCounts,
    truncated: Object.values(arrayCounts).some((count) => count.omitted > 0),
    omissionPolicy:
      'Conversation content, titles, tool inputs/outputs, paths, credentials and unknown fields omitted. Known error text is bounded and redacted; arrays retain at most the latest 1000 entries.'
  }
}
const diagnosticStringFields = [
  'operation',
  'phase',
  'cpuIntervalPhase',
  'outcome',
  'mode',
  'status',
  'delayKind',
  'operationDelayKind',
  'errorCategory',
  'reason',
  'launch',
  'control',
  'generation',
  'failureGeneration',
  'startupStage',
  'step',
  'result'
] as const

const notebookLogStates: Record<string, readonly string[]> = {
  runtime: ['python', 'r', 'repl', 'bash', 'powershell', 'native-posix', 'wsl2-bash'],
  stage: ['sandbox-prepare', 'execution'],
  terminationReason: ['cleanup-incomplete', 'cancel', 'timeout', 'exit'],
  cleanupState: ['complete', 'incomplete'],
  processState: ['never-started', 'started-and-reaped', 'termination-unknown']
}

// Permission traces carry fixed product classifications and hashed correlation identities only.
const permissionLogStates: Record<string, readonly string[]> = {
  stage: ['request', 'decision', 'settlement', 'context', 'profile'],
  modelRoute: [
    'claude-anthropic',
    'opencode-anthropic',
    'opencode-openai',
    'codebuddy-openai',
    'codebuddy-subscription',
    'pi',
    'codex-responses',
    'codex-responses-compatibility',
    'codex-bridge'
  ],
  profile: ['ask', 'auto', 'full'],
  authority: [
    'registry_grant',
    'automatic_policy',
    'legacy_session',
    'human',
    'system',
    'restored_once',
    'provider_native',
    'connector_policy'
  ],
  identitySource: ['verified_context', 'provider_metadata', 'tool_kind', 'unavailable'],
  toolKind: [
    'read',
    'edit',
    'delete',
    'move',
    'search',
    'execute',
    'think',
    'fetch',
    'switch_mode',
    'other'
  ],
  matchedScope: ['global', 'project', 'session'],
  capabilityKind: [
    'customize_mutation',
    'execution',
    'mcp_tool',
    'file_operation',
    'skill_operation',
    'builtin_tool'
  ]
}

export function projectDiagnosticLog(
  value: unknown,
  options: DiagnosticTextOptions = {}
): ObjectValue {
  const source = object(value)
  const result: ObjectValue = {}
  if (typeof source.t === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(source.t))
    result.t = source.t
  if (['debug', 'info', 'warn', 'error'].includes(source.level as string))
    result.level = source.level
  if (typeof source.scope === 'string') result.scope = diagnosticText(source.scope, options, 160)
  for (const key of ['runId', 'correlationId'])
    if (identifier(source[key])) result[key] = diagnosticText(source[key], options, 200)
  if (typeof source.msg === 'string') result.event = diagnosticText(source.msg, options, 2_000)
  const data = object(source.data)
  if (source.scope === 'xai-oauth-bridge' && source.msg === 'loopback request failed') {
    const diagnostics: ObjectValue = {}
    if (identifier(data.operationId)) diagnostics.operationId = data.operationId
    if (isProviderRequestId(data.requestId)) diagnostics.requestId = data.requestId
    if (['credential', 'refresh', 'request', 'response', 'stream'].includes(data.phase as string))
      diagnostics.phase = data.phase
    for (const key of ['status', 'upstreamStatus']) {
      const status = data[key]
      if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599)
        diagnostics[key] = status
    }
    if (typeof data.connectionFailure === 'boolean')
      diagnostics.connectionFailure = data.connectionFailure
    const errorCode =
      typeof data.errorCode === 'string' &&
      ['response_failed', 'missing_terminal', 'invalid_response'].includes(data.errorCode)
        ? data.errorCode
        : (readProviderErrorCode(data.errorCode) ?? safeNetworkErrorCode({ code: data.errorCode }))
    if (errorCode) diagnostics.errorCode = errorCode
    const reason = readProviderErrorCode(data.reason)
    if (reason) diagnostics.reason = reason
    return { ...result, diagnostics }
  }
  if (
    source.msg === 'conversation send phase' &&
    (source.scope === 'renderer' || source.scope === 'send-attempt')
  ) {
    const event = readSendAttemptEvent(data)
    if (event) result.diagnostics = event
    return result
  }
  if (source.scope === 'acp-connection' && source.msg === OPENCODE_CLASSIFICATION_FAILURE_EVENT) {
    const event = openCodeClassificationDiagnosticSchema.safeParse(data)
    if (event.success) result.diagnostics = event.data
    return result
  }
  if (source.scope === 'node-runtime' && source.msg === 'credential recovery required') {
    const failure = credentialFailureClassificationSchema.safeParse(data)
    if (failure.success) {
      result.diagnostics = {
        credentialReason: failure.data.reason,
        ...(failure.data.diagnostic ? { credentialDiagnostic: failure.data.diagnostic } : {})
      }
    }
    return result
  }
  if (source.scope === 'desktop-bootstrap' && source.msg === 'backend startup status') {
    const { elapsedMs, ...record } = data
    const parsed = backendStartupStatusSchema.safeParse(record)
    if (!parsed.success) return result
    const status = parsed.data
    result.diagnostics = {
      requestId: status.attemptId,
      startupStage: status.stage,
      status: status.kind,
      ...(status.code ? { errorCategory: status.code } : {}),
      ...(status.reason ? { reason: status.reason, credentialReason: status.reason } : {}),
      ...(status.diagnostic ? { credentialDiagnostic: status.diagnostic } : {}),
      ...(typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) ? { elapsedMs } : {})
    }
    return result
  }
  const diagnostic = fields(data, options)
  if (source.scope === 'codex' && source.msg === 'MCP proxy environment') {
    if (data.proxyEnvironmentMode === 'inherit' || data.proxyEnvironmentMode === 'replace')
      diagnostic.proxyEnvironmentMode = data.proxyEnvironmentMode
    for (const key of ['hasProxyEnvironment', 'loopbackBypassEnabled'])
      if (typeof data[key] === 'boolean') diagnostic[key] = data[key]
  }
  if (
    source.scope === 'mcp-http-host' &&
    source.msg === 'MCP HTTP initialize' &&
    data.initializeReceived === true
  )
    diagnostic.initializeReceived = true
  if (source.scope === 'session-persistence' && source.msg === 'projection transaction failed') {
    const { prismaCode, transactionStarted, admissionMs } = data
    if (typeof prismaCode === 'string' && /^P[0-9]{4}$/.test(prismaCode))
      diagnostic.prismaCode = prismaCode
    if (typeof transactionStarted === 'boolean') diagnostic.transactionStarted = transactionStarted
    if (typeof admissionMs === 'number' && Number.isFinite(admissionMs) && admissionMs >= 0)
      diagnostic.admissionMs = admissionMs
  }
  if (source.msg === 'tool call failed') {
    // Tool failure diagnostics retain allowlisted identifiers and presence flags.
    diagnostic.toolCallObserved = true
    if (typeof data.tool === 'string') {
      diagnostic.hasReportedToolName = true
      if (toolIdentity(data.tool)) diagnostic.tool = diagnosticText(data.tool, options, 200)
    }
    if (identifier(data.toolCallId))
      diagnostic.toolCallId = diagnosticText(data.toolCallId, options, 200)
  }
  if (
    source.scope === 'acp:harness' &&
    source.msg === 'Built-in Agent tool execution failed with an unknown outcome' &&
    Array.isArray(data.tools)
  ) {
    const tools = data.tools.slice(0, 50).flatMap((entry) => {
      const tool = object(entry)
      return toolIdentity(tool.name) && toolIdentity(tool.invocationId)
        ? [
            {
              name: diagnosticText(tool.name, options, 200),
              invocationId: diagnosticText(tool.invocationId, options, 200)
            }
          ]
        : []
    })
    if (tools.length) diagnostic.tools = tools
  }
  if (source.msg === 'prompt start' || String(source.msg).startsWith('acp:resume-session ')) {
    for (const key of ['sendAttemptId', 'promptMessageId', 'promptAttemptId'])
      if (isSendDiagnosticId(data[key])) diagnostic[key] = data[key]
  }
  if (
    source.scope === 'acp-bridge' &&
    source.msg === 'bridge upstream error' &&
    typeof data.status === 'number' &&
    Number.isInteger(data.status) &&
    data.status >= 200 &&
    data.status <= 599
  )
    diagnostic.status = data.status
  if (
    source.scope === 'acp' &&
    source.msg === 'model request failed' &&
    ['chat-completions', 'responses', 'messages'].includes(data.protocol as string)
  ) {
    Object.assign(diagnostic, readHarnessErrorDiagnostics(data), { protocol: data.protocol })
    if (
      typeof data.status === 'number' &&
      Number.isInteger(data.status) &&
      data.status >= 100 &&
      data.status <= 599
    )
      diagnostic.status = data.status
  }
  if (source.scope === 'research-video') {
    if (FILM_FAILURE_CODES.some((code) => code === data.failureCode))
      diagnostic.failureCode = data.failureCode
    if (FILM_PROVIDER_READINESS_REASONS.some((reason) => reason === data.providerReadinessReason))
      diagnostic.providerReadinessReason = data.providerReadinessReason
    if (data.runtimeStatus === 'not_ready' || data.runtimeStatus === 'missing')
      diagnostic.runtimeStatus = data.runtimeStatus
    if (data.surface === 'electron' || data.surface === 'web') diagnostic.surface = data.surface
    if (data.format === 'mp4') diagnostic.format = data.format
    if (researchVideoResolutionSchema.options.some((resolution) => resolution === data.resolution))
      diagnostic.resolution = data.resolution
    if (
      ['screenplay', 'script-review', 'animation', 'replay', 'scene-video'].some(
        (phase) => phase === data.modelPhase
      )
    )
      diagnostic.modelPhase = data.modelPhase
    for (const key of ['resumeRequested', 'installNarration', 'modelUnavailable']) {
      if (typeof data[key] === 'boolean') diagnostic[key] = data[key]
    }
    for (const key of ['filmStep', 'visualIssueCount', 'repairRound', 'maxRepairRounds']) {
      if (Number.isSafeInteger(data[key]) && Number(data[key]) >= 0) diagnostic[key] = data[key]
    }
    if (
      typeof data.filmDurationSeconds === 'number' &&
      Number.isFinite(data.filmDurationSeconds) &&
      data.filmDurationSeconds > 0
    )
      diagnostic.filmDurationSeconds = data.filmDurationSeconds
    if (identifier(data.invocationId))
      diagnostic.invocationId = diagnosticText(data.invocationId, options, 200)
    if (isAgentFrameworkId(data.frameworkId)) diagnostic.frameworkId = data.frameworkId
    if (identifier(data.providerId))
      diagnostic.providerId = diagnosticText(data.providerId, options, 200)
    if (['initial', 'correction', 'visual-repair'].includes(data.purpose as string))
      diagnostic.purpose = data.purpose
    if (
      typeof data.providerFailureId === 'string' &&
      providerPromptFailureIdPattern.test(data.providerFailureId)
    )
      diagnostic.providerFailureId = diagnosticText(data.providerFailureId, options, 160)
    if (isProviderPromptFailureCategory(data.providerFailureCategory))
      diagnostic.providerFailureCategory = data.providerFailureCategory
    if (
      typeof data.providerHttpStatus === 'number' &&
      Number.isInteger(data.providerHttpStatus) &&
      data.providerHttpStatus >= 400 &&
      data.providerHttpStatus <= 599
    )
      diagnostic.providerHttpStatus = data.providerHttpStatus
    if (
      typeof data.animationFile === 'string' &&
      /^anims\/[a-zA-Z0-9][\w-]{0,100}\.js$/.test(data.animationFile)
    )
      diagnostic.animationFile = data.animationFile
    if (
      source.msg === 'film animation syntax rejected' &&
      typeof data.syntaxContext === 'string' &&
      /^[()[\]{}<>.,:=;+*/?!&|'"` …-]{1,120}$/u.test(data.syntaxContext)
    )
      diagnostic.syntaxContext = data.syntaxContext
    for (const key of ['maxOutputTokens', 'firstTextTimeoutMs']) {
      if (Number.isSafeInteger(data[key]) && Number(data[key]) > 0) diagnostic[key] = data[key]
    }
    if (data.animationRole === 'shared' || data.animationRole === 'scene')
      diagnostic.animationRole = data.animationRole
    if (['draft', 'correction', 'checkpoint'].includes(data.validationAttempt as string))
      diagnostic.validationAttempt = data.validationAttempt
    if (['generation', 'speech'].includes(data.workerRole as string))
      diagnostic.workerRole = data.workerRole
    if (data.lane === 0 || data.lane === 1) diagnostic.lane = data.lane
    if (typeof data.totalMs === 'number' && Number.isFinite(data.totalMs) && data.totalMs >= 0)
      diagnostic.totalMs = data.totalMs
    if (
      ['film review timing', 'film review load retry', 'film export load retry'].includes(
        source.msg as string
      ) &&
      (data.aspect === '16x9' || data.aspect === '9x16')
    )
      diagnostic.aspect = data.aspect
    const stages = object(data.stagesMs)
    const stagesMs: ObjectValue = {}
    for (const phase of [
      'preparing',
      'images',
      'readiness',
      'narration-install',
      'narration-acquire',
      'writing',
      'animations',
      'loading',
      'voice',
      'alignment',
      'mixing',
      'build',
      'verifying',
      'repairing',
      'publishing',
      ...(source.msg === 'film review timing' ? FILM_REVIEW_PHASES : [])
    ]) {
      const ms = stages[phase]
      if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) stagesMs[phase] = ms
    }
    if (Object.keys(stagesMs).length) diagnostic.stagesMs = stagesMs
    if (
      typeof data.totalUnits === 'number' &&
      Number.isInteger(data.totalUnits) &&
      data.totalUnits >= 0 &&
      data.totalUnits <= 16
    )
      diagnostic.totalUnits = data.totalUnits
    if (identifier(data.model)) diagnostic.model = diagnosticText(data.model, options, 200)
    if (
      typeof data.outputBytes === 'number' &&
      Number.isSafeInteger(data.outputBytes) &&
      data.outputBytes >= 0
    )
      diagnostic.outputBytes = data.outputBytes
  }
  if (source.scope === 'notebook:runtime' || source.scope === 'notebook:network-sandbox') {
    for (const [key, allowed] of Object.entries(notebookLogStates))
      if (allowed.includes(data[key] as string)) diagnostic[key] = data[key]
    for (const key of ['executionReference', 'parentOperationId'])
      if (identifier(data[key])) diagnostic[key] = diagnosticText(data[key], options, 200)
    for (const key of ['processesTerminated', 'networkClosed', 'temporaryResourcesRemoved'])
      if (typeof data[key] === 'boolean') diagnostic[key] = data[key]
    if (
      Number.isInteger(data.incompleteStageCount) &&
      Number(data.incompleteStageCount) >= 0 &&
      Number(data.incompleteStageCount) <= 3
    )
      diagnostic.incompleteStageCount = data.incompleteStageCount
    if (
      typeof data.temporaryCleanupErrorCode === 'string' &&
      /^(?:E[A-Z0-9_]{1,40}|unknown)$/.test(data.temporaryCleanupErrorCode)
    )
      diagnostic.temporaryCleanupErrorCode = data.temporaryCleanupErrorCode
    // No ordinary exit is different from a zero exit or an older log with no exit evidence.
    if (data.exitCode === null) diagnostic.exitCode = null
  }
  const isDesktopRecoveryFailure =
    source.scope === 'desktop-runtime-recovery' && source.msg === 'desktop runtime recovery failed'
  if (
    isDesktopRecoveryFailure ||
    (source.scope === 'desktop-bootstrap' &&
      (source.msg === 'desktop startup failed' ||
        source.msg === 'backend recovery startup status')) ||
    (source.scope === 'node-runtime' && source.msg === 'startup failed')
  ) {
    const credential = credentialFailureClassificationSchema.safeParse(
      data.startupFailure ??
        (isDesktopRecoveryFailure
          ? { reason: data.credentialReason, diagnostic: data.credentialDiagnostic }
          : undefined)
    )
    if (credential.success) {
      diagnostic.credentialReason = credential.data.reason
      if (credential.data.diagnostic) diagnostic.credentialDiagnostic = credential.data.diagnostic
    }
  }
  if (source.scope === 'permission' && source.msg === 'permission decision trace') {
    for (const [key, allowed] of Object.entries(permissionLogStates)) {
      delete diagnostic[key]
      if (allowed.includes(data[key] as string)) diagnostic[key] = data[key]
    }
    for (const key of [
      'sessionRef',
      'toolCallRef',
      'requestRef',
      'reportedToolRef',
      'capabilityRef'
    ]) {
      if (typeof data[key] === 'string' && /^[a-f0-9]{16}$/.test(data[key]))
        diagnostic[key] = data[key]
    }
    for (const key of ['fallback', 'hasReportedToolName', 'hasRawInput', 'hasLocations'])
      if (typeof data[key] === 'boolean') diagnostic[key] = data[key]
    // These closed built-in keys are useful in exports; custom/MCP names remain fingerprinted.
    if (
      typeof data.capabilityKey === 'string' &&
      /^(?:skill:invoke|builtin:web_(?:fetch|search)|file:(?:read|write|edit|notebook_edit|delete|move))$/.test(
        data.capabilityKey
      )
    )
      diagnostic.capabilityKey = data.capabilityKey
  }
  for (const key of diagnosticStringFields)
    if (typeof data[key] === 'string') diagnostic[key] = diagnosticText(data[key], options, 1_000)
  if (
    data.operation === 'specialist-resolution' ||
    data.operation === 'acp-provider-session-adoption'
  ) {
    for (const key of ['specialistId', 'backendId'])
      if (identifier(data[key])) diagnostic[key] = diagnosticText(data[key], options, 200)
    if (isAgentFrameworkId(data.frameworkId)) diagnostic.frameworkId = data.frameworkId
    if (permissionLogStates.modelRoute.includes(data.modelRoute as string))
      diagnostic.modelRoute = data.modelRoute
    if (['identity', 'skills'].includes(data.resolver as string))
      diagnostic.resolver = data.resolver
    if (['request', 'registry'].includes(data.bindingSource as string))
      diagnostic.bindingSource = data.bindingSource
    if (Number.isSafeInteger(data.bindingRevision) && Number(data.bindingRevision) >= 0)
      diagnostic.bindingRevision = data.bindingRevision
  }
  if (data.authorityStatus === 'missing' || data.authorityStatus === 'unreadable')
    diagnostic.authorityStatus = data.authorityStatus
  for (const key of [
    'hydrationAvailable',
    'startupCleanupEligible',
    'metadataComplete',
    'timedOut'
  ])
    if (typeof data[key] === 'boolean') diagnostic[key] = data[key]
  for (const key of ['sessionId', 'messageId', 'operationId', 'requestId', 'cachedProjectId'])
    if (identifier(data[key])) diagnostic[key] = diagnosticText(data[key], options, 200)
  for (const key of [
    'unresponsiveDurationMs',
    'durationMs',
    'elapsedMs',
    'attempt',
    'attemptCount',
    'exitCode',
    'httpStatus',
    'retryCount',
    'phaseDurationMs',
    'cpuUserMs',
    'cpuSystemMs',
    'cpuTotalMs',
    'phaseCpuUserMs',
    'phaseCpuSystemMs',
    'phaseCpuTotalMs',
    'phaseWaitMs',
    'waitMs',
    'sessionCount',
    'warningCount',
    'droppedRecords',
    'repairedTailBytes',
    'projectDirectoryCount',
    'sessionFileCount',
    'sessionBytes',
    'queuedBytes',
    'queuedFrames',
    'frameBytes',
    'bufferedBytes',
    'byteBudget',
    'frameBudget',
    'runtimePid',
    'pid',
    'failurePid',
    'crashesInWindow'
  ])
    if (typeof data[key] === 'number' && Number.isFinite(data[key])) diagnostic[key] = data[key]
  if (typeof data.wasUnresponsive === 'boolean') diagnostic.wasUnresponsive = data.wasUnresponsive
  const error = object(data.error)
  for (const [key, candidate] of [
    ['code', data.code ?? error.code],
    ['errorCode', data.errorCode]
  ] as const)
    if (typeof candidate === 'number' && Number.isFinite(candidate)) diagnostic[key] = candidate
    else if (
      typeof candidate === 'string' &&
      /^(?:E[A-Z0-9_]{1,40}|SQLITE_[A-Z_]+|[A-Z][A-Z0-9_]{1,60})$/.test(candidate)
    )
      diagnostic[key] = diagnosticText(candidate, options, 64)
  // Existing operation owners use `details: errorLogFields(error)` rather than
  // `error`. This is a known container, not a recursive search through payloads.
  if (data.details !== undefined) {
    const details = projectDiagnosticError(data.details, options)
    if (details) diagnostic.details = details
  }
  if (
    data.error !== undefined ||
    data.message !== undefined ||
    data.stack !== undefined ||
    data.cause !== undefined ||
    data.errno !== undefined ||
    data.code !== undefined
  ) {
    const projectedError = projectDiagnosticError(
      data.error && typeof data.error === 'object' ? data.error : data,
      options
    )
    if (projectedError) diagnostic.error = projectedError
  }
  if (Object.keys(diagnostic).length) result.diagnostics = diagnostic
  return result
}
