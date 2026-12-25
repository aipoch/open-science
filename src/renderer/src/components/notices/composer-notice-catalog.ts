import { providerErrorExcerpt } from '@aipoch/providers/errors'
import type { AgentFrameworkId } from '../../../../shared/settings'
import { redactSensitiveText } from '@aipoch/diagnostics'
import {
  readProviderErrorCode,
  type ClassifiedFailure,
  type FailureCategory,
  type FailureReason
} from '../../../../shared/failure/contract'

export type NoticeActionId =
  | 'retry'
  | 'refresh'
  | 'review-storage'
  | 'check-send'
  | 'send-again'
  | 'resume'
  | 'restore-codex-transport'
  | 'continue-with-current-setup'
  | 'open-provider-settings'
  | 'open-agent-settings'
  | 'export-diagnostics'
  | 'open-environment'
  | 'compact'
  | 'remove-attachments'
  | 'new-session'
  | 'copy-error'
  | 'report'
  | 'choose-specialist'
  | 'use-main-agent'
export type NoticePresentation = Readonly<{
  level: 'warning' | 'error' | 'info'
  titleKey: string
  descriptionKey: string
  informationalOnly?: boolean
  diagnosticsInDetailsOnly?: boolean
  primaryAction?: NoticeActionId
  secondaryActions: readonly NoticeActionId[]
  feedback: 'link' | 'primary' | 'none'
}>

export const noticeCatalog = {
  configuration: {
    level: 'warning',
    titleKey: 'Model configuration needs attention',
    descriptionKey: 'Check your credentials, model and account settings, then retry.',
    primaryAction: 'open-provider-settings',
    secondaryActions: ['retry'],
    feedback: 'link'
  },
  service: {
    level: 'warning',
    titleKey: 'The model service is temporarily unavailable',
    descriptionKey: 'The request could not finish. Wait a moment, then retry.',
    primaryAction: 'retry',
    secondaryActions: [],
    feedback: 'link'
  },
  environment: {
    level: 'warning',
    titleKey: 'The local environment needs attention',
    descriptionKey: 'Check the required runtime, files and permissions, then retry.',
    primaryAction: 'open-environment',
    secondaryActions: ['retry'],
    feedback: 'link'
  },
  input: {
    level: 'info',
    titleKey: 'The message needs adjustment',
    descriptionKey:
      'Reduce the conversation context or remove unsupported attachments before trying again.',
    primaryAction: 'compact',
    secondaryActions: ['remove-attachments', 'new-session'],
    feedback: 'none'
  },
  session: {
    level: 'info',
    titleKey: 'The conversation was interrupted',
    descriptionKey: 'Resume the conversation to reconnect and continue.',
    primaryAction: 'resume',
    secondaryActions: [],
    feedback: 'none'
  },
  internal: {
    level: 'error',
    titleKey: 'An unexpected application error occurred',
    descriptionKey: 'Report this error with its diagnostics to help us investigate.',
    primaryAction: 'report',
    secondaryActions: ['retry', 'export-diagnostics'],
    feedback: 'primary'
  }
} as const satisfies Record<FailureCategory, NoticePresentation>

const sessionModelUnavailable: NoticePresentation = {
  level: 'warning',
  titleKey: 'Session model unavailable',
  descriptionKey: "Choose an available model in this conversation's model picker, then try again.",
  secondaryActions: [],
  feedback: 'none'
}

const agentRuntimeUnavailable: NoticePresentation = {
  level: 'warning',
  titleKey: 'Agent runtime unavailable',
  descriptionKey: 'Install, update or re-detect the selected agent in Agent settings.',
  primaryAction: 'open-agent-settings',
  secondaryActions: ['retry'],
  feedback: 'none'
}

const sessionInUse: NoticePresentation = {
  level: 'warning',
  titleKey: 'Could not resume the session.',
  descriptionKey: 'This session is in use. Try again in a moment.',
  informationalOnly: true,
  secondaryActions: [],
  feedback: 'none'
}

// Unknown reasons retain category copy.
export const reasonCatalog: Partial<Record<FailureReason, NoticePresentation>> = {
  'session/resume-in-use': sessionInUse,
  'session/send-in-use': { ...sessionInUse, titleKey: 'Message not sent' },
  'session/send-storage-timeout': {
    ...noticeCatalog.session,
    level: 'warning',
    titleKey: 'Message not sent',
    descriptionKey: 'Review your draft below, then select Send again.',
    primaryAction: 'send-again'
  },
  'configuration/model-http-destination-not-allowed': {
    level: 'warning',
    titleKey: 'Model request blocked',
    descriptionKey:
      'The HTTP address for this model is missing from the allowlist. If you trust the address, verify and save the provider in Model settings, then retry. Saving grants both the Agent and Notebook access to this address.',
    informationalOnly: true,
    secondaryActions: [],
    feedback: 'none'
  },
  'configuration/selected-provider-unavailable': sessionModelUnavailable,
  'configuration/selected-model-unavailable': sessionModelUnavailable,
  'configuration/agent-runtime-unavailable': agentRuntimeUnavailable,
  'configuration/resume-unsupported': {
    level: 'warning',
    titleKey: 'Could not resume the session.',
    descriptionKey: 'This version of the agent cannot resume sessions. Start a new conversation.',
    primaryAction: 'new-session',
    secondaryActions: [],
    feedback: 'none'
  },
  'environment/workspace-missing': {
    level: 'warning',
    titleKey: 'Could not resume the session.',
    descriptionKey: 'The session workspace is missing. Start a new conversation.',
    primaryAction: 'new-session',
    secondaryActions: [],
    feedback: 'none'
  },
  'configuration/model-unavailable': {
    level: 'warning',
    titleKey: 'Model configuration needs attention',
    descriptionKey: 'The selected model is unavailable. Select another model in Settings.',
    primaryAction: 'open-provider-settings',
    secondaryActions: ['retry'],
    feedback: 'link'
  },
  'environment/notebook-tools-unavailable': {
    level: 'warning',
    titleKey: 'Notebook tools are temporarily unavailable',
    descriptionKey: 'Retry to send this request with Notebook.',
    primaryAction: 'retry',
    secondaryActions: [],
    feedback: 'none'
  },
  'configuration/lab-no-compatible-model': {
    ...noticeCatalog.configuration,
    titleKey: 'No compatible model',
    descriptionKey: 'team has no models compatible with the current agent.'
  },
  'service/unavailable': noticeCatalog.service,
  'configuration/endpoint-invalid': {
    ...noticeCatalog.configuration,
    titleKey: 'The model service address is invalid',
    descriptionKey: 'Check the model provider base URL and endpoint path, then retry.',
    primaryAction: 'open-provider-settings',
    secondaryActions: ['retry']
  },
  'configuration/auth-failed': {
    ...noticeCatalog.configuration,
    titleKey: 'Model provider credentials need attention',
    descriptionKey: 'Check the model provider API key or credentials, then retry.',
    primaryAction: 'open-provider-settings',
    secondaryActions: ['retry']
  },
  'configuration/access-denied': {
    ...noticeCatalog.configuration,
    titleKey: 'Model access denied',
    descriptionKey: 'Check whether your account can use this model from your network or region.',
    primaryAction: 'open-provider-settings',
    secondaryActions: ['retry']
  },
  'service/timeout': {
    ...noticeCatalog.service,
    titleKey: 'Model response timed out',
    descriptionKey: 'Retry the request or choose another model in Settings.',
    primaryAction: 'retry',
    secondaryActions: ['open-provider-settings']
  },
  'input/content-filtered': {
    ...noticeCatalog.input,
    titleKey: 'Content blocked by the model provider',
    descriptionKey:
      'Revise your message to meet the provider’s content policy or choose another model.',
    primaryAction: 'open-provider-settings',
    secondaryActions: []
  },
  'configuration/billing': {
    ...noticeCatalog.configuration,
    titleKey: 'Model provider quota needs attention',
    descriptionKey: 'Check the model provider plan, quota or account balance, then retry.',
    primaryAction: 'open-provider-settings',
    secondaryActions: ['retry']
  },
  'configuration/codex-session-transport-mismatch': {
    ...noticeCatalog.configuration,
    titleKey: 'This conversation uses a different connection mode',
    descriptionKey:
      'Restore the original connection to continue. Your chat history and draft will be kept.',
    diagnosticsInDetailsOnly: true,
    primaryAction: 'restore-codex-transport',
    secondaryActions: ['new-session']
  },
  'configuration/codex-session-provider-mismatch': {
    ...noticeCatalog.configuration,
    titleKey: 'This conversation uses a different setup',
    descriptionKey:
      'Continuing will send your chat history to the model service in your current setup. You can also start a new conversation.',
    diagnosticsInDetailsOnly: true,
    primaryAction: 'continue-with-current-setup',
    secondaryActions: ['new-session', 'open-provider-settings']
  },
  'configuration/request-invalid': {
    ...noticeCatalog.configuration,
    titleKey: 'Request parameters need attention',
    descriptionKey:
      'The model provider rejected this request. Check the model and provider settings.',
    primaryAction: 'open-provider-settings',
    secondaryActions: ['retry']
  },
  'service/rate-limited': {
    ...noticeCatalog.service,
    titleKey: 'Request limited',
    descriptionKey: 'The model provider is limiting requests. Wait a moment, then retry.',
    primaryAction: 'retry',
    secondaryActions: []
  },
  'service/connection-failed': {
    ...noticeCatalog.service,
    titleKey: 'Unable to connect to the model service',
    descriptionKey: 'Check the network connection and model service address, then retry.',
    primaryAction: 'retry',
    secondaryActions: ['open-provider-settings']
  },
  'service/response-interrupted': {
    ...noticeCatalog.service,
    titleKey: 'The model response was interrupted',
    descriptionKey: 'The connection closed before the model finished replying. Retry the request.',
    primaryAction: 'retry',
    secondaryActions: []
  },
  'service/response-invalid': {
    ...noticeCatalog.service,
    titleKey: 'The model response could not be parsed',
    descriptionKey:
      'The model provider returned an invalid response. Check the protocol settings or retry.',
    primaryAction: 'retry',
    secondaryActions: ['open-provider-settings']
  },
  'service/provider-error': {
    ...noticeCatalog.service,
    titleKey: 'Model request failed',
    descriptionKey:
      'The model provider could not complete the request. Retry or check the model provider settings.',
    primaryAction: 'retry',
    secondaryActions: ['open-provider-settings']
  },
  'input/image-pixel-limit': {
    level: 'warning',
    titleKey: 'Image resolution is too high',
    descriptionKey: 'Resize the image to 64 megapixels or less and send it again.',
    secondaryActions: [],
    feedback: 'none'
  },
  'input/context-overflow': {
    ...noticeCatalog.input,
    titleKey: 'The input is too long',
    descriptionKey: 'Shorten the conversation or remove some attachments, then retry.',
    primaryAction: 'compact',
    secondaryActions: ['remove-attachments', 'open-provider-settings']
  },
  'configuration/vision-model': {
    level: 'warning',
    titleKey: 'Image support is not configured',
    descriptionKey:
      "The selected model doesn't support images. Configure a Vision model in Settings > Model to enable image support.",
    primaryAction: 'open-provider-settings',
    secondaryActions: [],
    feedback: 'none'
  },
  'service/image-observation': {
    ...noticeCatalog.service,
    primaryAction: 'refresh'
  },
  'service/prompt-optimization': {
    level: 'warning',
    titleKey: 'Optimize question',
    descriptionKey: 'Could not optimize your question. Your draft was kept. Please try again.',
    secondaryActions: [],
    feedback: 'none'
  },
  'input/prompt-optimization-too-long': {
    level: 'info',
    titleKey: 'Optimize question',
    descriptionKey: 'Shorten your question to optimize it (maximum 16,000 characters).',
    secondaryActions: [],
    feedback: 'none'
  },
  'input/prompt-optimization-changed': {
    level: 'info',
    titleKey: 'Optimize question',
    descriptionKey: 'Your input changed while optimizing. Please try again.',
    secondaryActions: [],
    feedback: 'none'
  },
  'session/tool-outcome-unknown': {
    level: 'warning',
    titleKey: 'Check the interrupted tool result',
    descriptionKey:
      'The tool may have changed files or an external service. Check its actual result before continuing. Export diagnostics to identify the call, then start a new conversation with the verified state. This conversation will not repeat the uncertain operation.',
    primaryAction: 'export-diagnostics',
    secondaryActions: ['new-session'],
    feedback: 'none'
  },
  'internal/payload-caller-released': {
    ...noticeCatalog.session,
    descriptionKey: 'The local service disconnected. Reconnect and try again.',
    primaryAction: undefined
  },
  'internal/payload-expired': {
    ...noticeCatalog.session,
    descriptionKey: 'The conversation transfer expired. Reload the conversation and try again.',
    primaryAction: undefined
  },
  'internal/payload-prompt-not-sent': {
    ...noticeCatalog.session,
    level: 'warning',
    titleKey: 'Message not sent',
    descriptionKey: 'You can send your draft again.',
    primaryAction: 'send-again'
  },
  'internal/payload-write-unconfirmed': {
    ...noticeCatalog.session,
    level: 'warning',
    titleKey: 'Message delivery unconfirmed',
    descriptionKey: 'Sending again could send the same message twice.',
    primaryAction: 'check-send',
    secondaryActions: ['review-storage']
  },
  'configuration/claude-cli': agentRuntimeUnavailable,
  'configuration/codex-cli': agentRuntimeUnavailable,
  'configuration/codex-adapter': agentRuntimeUnavailable,
  'internal/model-request-stack-overflow': {
    ...noticeCatalog.internal,
    titleKey: 'Call stack limit reached during a model request',
    descriptionKey:
      'This turn stopped. Export diagnostics to help identify where the call stack limit was reached.'
  },
  'internal/reconfigure': {
    ...noticeCatalog.internal,
    secondaryActions: ['retry', 'choose-specialist', 'use-main-agent']
  }
}
// This is the SDK's display prefix, outside the returned body. Its presence alone
// does not identify which service failed. Keep the body opaque, including JSON.
const rpcInternalPrefix = /^\s*(?:RequestError:\s*)?internal error(?:\s*:\s*|\.?\s*$)/i

const isUnattributedRequest = ({ category, reason, diagnostics }: ClassifiedFailure): boolean =>
  category === 'internal' &&
  !reason &&
  (diagnostics.status !== undefined ||
    diagnostics.code === '-32603' ||
    rpcInternalPrefix.test(diagnostics.raw ?? ''))

export const noticePresentation = (
  failure: ClassifiedFailure,
  operation?: string,
  agentFrameworkId?: AgentFrameworkId
): NoticePresentation => {
  // Attachment recovery belongs to the transfer row or the editable draft.
  if (operation === 'attachment' || operation === 'stop')
    return {
      ...noticeCatalog.internal,
      level: 'warning',
      primaryAction: undefined,
      secondaryActions: [],
      feedback: 'none'
    }
  if (isUnattributedRequest(failure))
    return {
      ...noticeCatalog.internal,
      titleKey: 'Request failed',
      descriptionKey: 'The action could not be completed. See details and try again.'
    }
  const presentation =
    (failure.reason && reasonCatalog[failure.reason]) || noticeCatalog[failure.category]
  if (
    agentFrameworkId &&
    agentFrameworkId !== 'codex' &&
    (failure.reason === 'configuration/codex-session-provider-mismatch' ||
      failure.reason === 'configuration/codex-session-transport-mismatch')
  ) {
    return {
      ...presentation,
      descriptionKey:
        'Switch to Codex in Agent settings to continue this conversation. Your chat history and draft will be kept.',
      primaryAction: 'open-agent-settings',
      secondaryActions: ['new-session']
    }
  }
  if (!failure.responseMessage) return presentation
  return {
    ...presentation,
    titleKey:
      failure.diagnostics.protocol ||
      (failure.reason === 'configuration/billing' && failure.diagnostics.status === 402) ||
      providerErrorExcerpt(failure.responseMessage)
        ? presentation.titleKey
        : 'Model provider error',
    feedback: 'none'
  }
}

export type ComposerNotice = Readonly<{
  id: string
  source: 'session' | 'turn' | 'environment' | 'operation' | 'input'
  failure: ClassifiedFailure
  occurredAt: number
  blocksSend?: boolean
  promptMessageId?: string
  recovery?: 'retry-artifact-publication'
  recoveryCause?: string
  operation?: string
  summary?: { title: string; description?: string }
}>
export type NoticeActionHandler = Readonly<{
  run: (notice: ComposerNotice) => void | Promise<void>
  busy?: boolean
  available?: (notice: ComposerNotice) => boolean
  disabled?: (notice: ComposerNotice) => boolean
}>
export type NoticeActionHandlers = Partial<Record<NoticeActionId, NoticeActionHandler>>

export const isSessionInUse = (failure: ClassifiedFailure): boolean =>
  failure.reason === 'session/send-in-use' || failure.reason === 'session/resume-in-use'

export const noticePriority = (notice: ComposerNotice): number =>
  notice.blocksSend || notice.failure.category === 'session'
    ? 0
    : notice.source === 'turn'
      ? 1
      : notice.failure.category === 'environment'
        ? 2
        : notice.failure.category === 'input'
          ? 4
          : 3

const legacyProviderReasons = new Set<FailureReason>([
  'configuration/billing',
  'configuration/endpoint-invalid',
  'configuration/request-invalid',
  'service/connection-failed',
  'service/provider-error',
  'service/rate-limited',
  'service/response-interrupted',
  'service/response-invalid',
  'service/unavailable'
])

const hasModelAttribution = ({
  category,
  contextOverflowSource,
  diagnostics,
  reason,
  responseMessage
}: ClassifiedFailure): boolean => {
  if (
    category === 'internal' ||
    category === 'session' ||
    category === 'environment' ||
    reason === 'configuration/model-http-destination-not-allowed' ||
    reason === 'configuration/selected-provider-unavailable' ||
    reason === 'configuration/selected-model-unavailable' ||
    reason === 'configuration/agent-runtime-unavailable'
  )
    return false

  if (reason === 'input/context-overflow') {
    if (contextOverflowSource) return contextOverflowSource === 'provider'
    // Saved host budget stops carried the protocol and code without adapter or response evidence.
    if (
      diagnostics.protocol &&
      diagnostics.code === 'context_length_exceeded' &&
      diagnostics.status === undefined &&
      !diagnostics.adapterCode &&
      !diagnostics.phase &&
      !diagnostics.requestId &&
      !diagnostics.providerExcerpt
    )
      return false
    if (diagnostics.status === 413 && diagnostics.provider) return true
    if (
      diagnostics.code === 'ContextOverflowError' ||
      diagnostics.code === 'context_length_exceeded'
    )
      return true
  }

  if (diagnostics.protocol || responseMessage || (reason && legacyProviderReasons.has(reason)))
    return true

  // Older records also use these reasons for local agent configuration failures.
  return (
    (reason === 'configuration/auth-failed' || reason === 'configuration/model-unavailable') &&
    (diagnostics.status !== undefined || readProviderErrorCode(diagnostics.code) !== undefined)
  )
}

export const noticeSummaryDiagnosticFields = (
  failure: ClassifiedFailure
): [string, string | number][] => {
  const showModel = hasModelAttribution(failure)
  const { diagnostics, responseMessage } = failure
  return Object.entries(diagnostics).filter(([key, value]) => {
    if (value === undefined) return false
    if (key === 'provider' || key === 'model') return showModel
    return diagnostics.protocol || responseMessage
      ? key === 'status'
      : key !== 'raw' && key !== 'adapterCode'
  })
}

export const formatNoticeDiagnostics = (
  notice: ComposerNotice,
  title: string,
  description: string
): { details: string; fullText: string } => {
  const { raw, providerExcerpt, ...fields } = notice.failure.diagnostics
  const reportedResponse = fields.protocol ? providerExcerpt : notice.failure.responseMessage
  const response = reportedResponse && redactSensitiveText(reportedResponse)
  const showResponseInfo = Boolean(
    response ||
    fields.protocol ||
    fields.status !== undefined ||
    notice.failure.category === 'service' ||
    (notice.failure.category !== 'internal' && rpcInternalPrefix.test(raw ?? '')) ||
    isUnattributedRequest(notice.failure)
  )
  const diagnostic =
    raw && redactSensitiveText(showResponseInfo ? raw.replace(rpcInternalPrefix, '') : raw)
  const detail = [
    diagnostic !== title && diagnostic !== description ? diagnostic : undefined,
    response !== title && response !== description && response && !diagnostic?.includes(response)
      ? response
      : undefined
  ]
    .filter(Boolean)
    .join('\n')
  const responseDetail = detail && showResponseInfo ? `Info: ${detail}` : undefined
  const metadata = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${value}`)
  const diagnosticText = [...metadata, responseDetail ?? detail].filter(Boolean).join('\n')
  const fullText = [title, description, diagnosticText].filter(Boolean).join('\n')
  // Local operations may use their recovery instructions as the entire diagnostic.
  const localInstructions =
    notice.source === 'operation' && !notice.summary && diagnostic === description
  return { details: localInstructions ? fullText : diagnosticText, fullText }
}
