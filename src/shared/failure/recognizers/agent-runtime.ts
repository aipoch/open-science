import { CODEX_SESSION_PROVIDER_MISMATCH } from '../../application-command-contract'
import { CLAUDE_CLI_INCOMPATIBLE_MESSAGE } from '../../claude-runtime'
import { CODEX_CLI_INCOMPATIBLE_MESSAGE, MINIMUM_CODEX_ACP_VERSION } from '../../codex-runtime'
import {
  CALL_STACK_LIMIT_MESSAGE,
  ACTIVE_MODEL_INCOMPATIBLE_PREFIX,
  CLAUDE_ACP_MISSING_MESSAGE,
  CLAUDE_EXECUTABLE_MISSING_MESSAGE,
  CODEX_BRIDGE_UNSUPPORTED_MESSAGE,
  CONFIGURED_MODEL_UNAVAILABLE_PREFIX,
  EXPLICIT_MODEL_PROVIDER_UNAVAILABLE_MESSAGE,
  PROVIDER_RESOURCE_NOT_FOUND_PREFIX,
  RESUME_UNSUPPORTED_MESSAGE,
  RESUME_WORKSPACE_MISSING_MESSAGE,
  TEAM_NO_COMPATIBLE_MODEL_MESSAGE,
  NO_ACTIVE_PROVIDER_MESSAGE,
  NOTEBOOK_TOOLS_UNAVAILABLE_CODE,
  NOTEBOOK_TOOLS_UNAVAILABLE_MESSAGE
} from '../messages'
import type { Recognizer } from '../contract'

const unavailableAgentMessages = new Set([
  CLAUDE_ACP_MISSING_MESSAGE,
  CLAUDE_EXECUTABLE_MISSING_MESSAGE,
  'Claude executable path is not configured. Complete Claude detection in settings first.',
  'The selected agent executable is unavailable.',
  'opencode executable not found. Install opencode or set its path in settings.',
  'Could not identify a supported OpenCode CLI version. Re-detect OpenCode in Settings.',
  'OpenCode CLI version check failed.',
  'CodeBuddy executable not found. Install CodeBuddy or re-detect it in settings.',
  'Codex native executable not found. Re-detect or install Codex in settings.',
  'Open-Science Codex ACP adapter not found. Install Codex in settings.',
  'Open-Science could not determine the Codex ACP adapter version.'
])

const invalidEndpointMessages = new Set([
  'Base URL must be a valid HTTP or HTTPS URL.',
  'Remove credentials from the Base URL and use the API key field.',
  'Base URL must not include query parameters or fragments.',
  'The team provider has no server address.'
])

const providerSetupMessages = new Set([
  NO_ACTIVE_PROVIDER_MESSAGE,
  'API key is required for an official provider.',
  'CodeBuddy requires an OpenAI-compatible base URL, API key, and model.',
  'Connect your CodeBuddy CLI account in Settings.',
  'Sign in to the selected site in CodeBuddy CLI.',
  'Claude is disconnected from Open-Science. Sign in again to use your shared Claude profile.',
  'The Codex subscription sign-in is unavailable. Reconnect Codex in Settings.',
  'The Codex subscription connection is no longer available.',
  'The Codex subscription connection changed. Reconnect the session.',
  'Sign in to xAI (Grok) OAuth to continue.',
  'Your xAI sign-in expired. Sign in again.',
  'Sign in to team to continue.',
  'The team connection changed. Sign in again.',
  'Sign in to team again.'
])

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
    message === NOTEBOOK_TOOLS_UNAVAILABLE_MESSAGE
  )
    return {
      category: 'environment',
      reason: 'environment/notebook-tools-unavailable',
      diagnostics: {}
    }
  if (
    message === RESUME_UNSUPPORTED_MESSAGE ||
    (origin === 'operation' &&
      code === 'resume-operation' &&
      /does not support session resume/i.test(text))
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
    if (message === expected || message.endsWith(`Error: ${expected}`))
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
  if (message === EXPLICIT_MODEL_PROVIDER_UNAVAILABLE_MESSAGE) {
    return {
      category: 'configuration',
      reason: 'configuration/selected-provider-unavailable',
      diagnostics: {}
    }
  }
  if (message === TEAM_NO_COMPATIBLE_MODEL_MESSAGE) {
    return {
      category: 'configuration',
      reason: 'configuration/lab-no-compatible-model',
      diagnostics: {}
    }
  }
  if (origin === 'operation' || origin === 'agent-runtime') {
    // Only the host's explicit selection failures warrant changing the conversation model.
    if (
      /^The selected model "[^"\r\n]+" is not available for this account\.$/.test(message) ||
      /^The requested model "[^"\r\n]+" is not available for provider "[^"\r\n]+"\.$/.test(
        message
      ) ||
      /^The model "[^"\r\n]+" does not support streaming\.$/.test(message)
    )
      return {
        category: 'configuration',
        reason: 'configuration/selected-model-unavailable',
        diagnostics: {}
      }
    if (unavailableAgentMessages.has(message))
      return {
        category: 'configuration',
        reason: 'configuration/agent-runtime-unavailable',
        diagnostics: {}
      }
    if (invalidEndpointMessages.has(message))
      return {
        category: 'configuration',
        reason: 'configuration/endpoint-invalid',
        diagnostics: {}
      }
    // Local setup guidance must not trigger the failed-credential send gate.
    if (providerSetupMessages.has(message)) return { category: 'configuration', diagnostics: {} }
  }
  if (
    message === CODEX_BRIDGE_UNSUPPORTED_MESSAGE ||
    message.startsWith(ACTIVE_MODEL_INCOMPATIBLE_PREFIX) ||
    message.startsWith(CONFIGURED_MODEL_UNAVAILABLE_PREFIX) ||
    message.startsWith(PROVIDER_RESOURCE_NOT_FOUND_PREFIX)
  )
    return { category: 'configuration', reason: 'configuration/model-unavailable', diagnostics: {} }
  if (message.includes('Configure a Vision model in Settings > Model'))
    return { category: 'configuration', reason: 'configuration/vision-model', diagnostics: {} }
  if (message === RESUME_WORKSPACE_MISSING_MESSAGE)
    return { category: 'environment', reason: 'environment/workspace-missing', diagnostics: {} }
  return undefined
}
