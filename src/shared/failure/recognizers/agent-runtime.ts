import { CODEX_SESSION_PROVIDER_MISMATCH } from '../../application-command-contract'
import { CLAUDE_CLI_INCOMPATIBLE_MESSAGE } from '../../claude-runtime'
import { CODEX_CLI_INCOMPATIBLE_MESSAGE, MINIMUM_CODEX_ACP_VERSION } from '../../codex-runtime'
import {
  CALL_STACK_LIMIT_MESSAGE,
  CLAUDE_ACP_MISSING_MESSAGE,
  EXPLICIT_MODEL_PROVIDER_UNAVAILABLE_MESSAGE,
  TEAM_NO_COMPATIBLE_MODEL_MESSAGE,
  NO_ACTIVE_PROVIDER_MESSAGE,
  NOTEBOOK_TOOLS_UNAVAILABLE_CODE,
  NOTEBOOK_TOOLS_UNAVAILABLE_MESSAGE,
  unwrapIpcErrorDetail
} from '../messages'
import type { Recognizer } from '../contract'

export const recognizeAgentRuntime: Recognizer = ({ text = '', code, origin }) => {
  if (
    origin === 'agent-runtime' &&
    (code === 'invalid_request_error' || code === 'upstream_error') &&
    text === CALL_STACK_LIMIT_MESSAGE
  )
    return {
      category: 'internal',
      reason: 'internal/model-request-stack-overflow',
      diagnostics: {}
    }
  if (text.includes('Built-in Agent tool outcome is unknown:'))
    return { category: 'session', reason: 'session/tool-outcome-unknown', diagnostics: {} }
  if (code === 'specialist-reconfigure-failed')
    return { category: 'internal', reason: 'internal/reconfigure', diagnostics: {} }
  if (origin === 'operation') {
    if (code === 'codex-session-transport-mismatch') {
      return {
        category: 'configuration',
        reason: 'configuration/codex-session-transport-mismatch',
        diagnostics: {}
      }
    }
    if (code === CODEX_SESSION_PROVIDER_MISMATCH) {
      return {
        category: 'configuration',
        reason: 'configuration/codex-session-provider-mismatch',
        diagnostics: {}
      }
    }
  }
  const message = text.trim()
  if (
    (origin === 'agent-runtime' && code === NOTEBOOK_TOOLS_UNAVAILABLE_CODE) ||
    unwrapIpcErrorDetail(message) === NOTEBOOK_TOOLS_UNAVAILABLE_MESSAGE
  )
    return {
      category: 'environment',
      reason: 'environment/notebook-tools-unavailable',
      diagnostics: {}
    }
  if (
    origin === 'operation' &&
    code === 'resume-operation' &&
    /does not support session resume/i.test(text)
  )
    return {
      category: 'configuration',
      reason: 'configuration/resume-unsupported',
      diagnostics: {}
    }
  if (
    origin === 'operation' &&
    code === 'resume-operation' &&
    /active model isn'?t compatible with/i.test(text)
  )
    return { category: 'configuration', reason: 'configuration/model-unavailable', diagnostics: {} }
  for (const [expected, reason] of [
    [CLAUDE_CLI_INCOMPATIBLE_MESSAGE, 'configuration/claude-cli'],
    [CODEX_CLI_INCOMPATIBLE_MESSAGE, 'configuration/codex-cli']
  ] as const) {
    if (
      message === expected ||
      message.endsWith(`Error: ${expected}`) ||
      message === `Agent session resume failed: ${expected}`
    )
      return { category: 'configuration', reason, diagnostics: {} }
  }
  const prefix = 'Codex ACP adapter '
  const suffix = ` is no longer supported. Update to ${MINIMUM_CODEX_ACP_VERSION} or later in settings.`
  const start = message.lastIndexOf(prefix)
  if (start >= 0 && message.endsWith(suffix)) {
    const version = message.slice(start + prefix.length, -suffix.length)
    const wrapper = message.slice(0, start)
    if (
      version &&
      !/\s/.test(version) &&
      (wrapper === '' ||
        wrapper.endsWith('Error: ') ||
        wrapper.endsWith('Agent session resume failed: '))
    )
      return { category: 'configuration', reason: 'configuration/codex-adapter', diagnostics: {} }
  }
  const detail = unwrapIpcErrorDetail(message)
  if (detail === EXPLICIT_MODEL_PROVIDER_UNAVAILABLE_MESSAGE) {
    return {
      category: 'configuration',
      reason: 'configuration/selected-provider-unavailable',
      diagnostics: {}
    }
  }
  if (
    detail === TEAM_NO_COMPATIBLE_MODEL_MESSAGE ||
    detail === `Agent session resume failed: ${TEAM_NO_COMPATIBLE_MODEL_MESSAGE}`
  ) {
    return {
      category: 'configuration',
      reason: 'configuration/lab-no-compatible-model',
      diagnostics: {}
    }
  }
  if (
    [
      NO_ACTIVE_PROVIDER_MESSAGE,
      CLAUDE_ACP_MISSING_MESSAGE,
      'Claude executable is not configured. Complete onboarding in settings.',
      'The active model is not supported over the Codex Chat Completions bridge. Pick another model in Settings → Model.',
      'This agent build cannot resume sessions; start a new conversation.'
    ].includes(message) ||
    message.startsWith("The active model isn't compatible with") ||
    message.startsWith('The configured model is no longer available from provider') ||
    message.startsWith('The model provider could not find the requested resource')
  )
    return { category: 'configuration', reason: 'configuration/model-unavailable', diagnostics: {} }
  if (message.includes('Configure a Vision model in Settings > Model'))
    return { category: 'configuration', reason: 'configuration/vision-model', diagnostics: {} }
  if (message === 'Session workspace is missing; start a new conversation.')
    return { category: 'environment', reason: 'environment/workspace-missing', diagnostics: {} }
  return undefined
}
