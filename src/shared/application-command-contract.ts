import type { CodexSubscriptionTransport } from './settings-types'

export const MODEL_HTTP_DESTINATION_NOT_ALLOWED = 'MODEL_HTTP_DESTINATION_NOT_ALLOWED'

export const CODEX_SESSION_PROVIDER_MISMATCH = 'CODEX_SESSION_PROVIDER_MISMATCH'
export const CODEX_HISTORY_REPLAY_DESTINATION_CHANGED = 'CODEX_HISTORY_REPLAY_DESTINATION_CHANGED'
export type CodexSessionProviderMismatchParameters = Readonly<{
  savedProvider: string
  currentProvider: string
  recoverableTransport?: CodexSubscriptionTransport
}>

export const isCodexModelProviderId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(value)

export type LiteratureMetadataLookupFailure = Readonly<{
  source: 'crossref' | 'datacite' | 'pubmed' | 'europe-pmc' | 'arxiv' | 'provider'
  reason:
    | 'not-found'
    | 'rate-limit'
    | 'timeout'
    | 'network'
    | 'service-unavailable'
    | 'authentication'
    | 'invalid-response'
    | 'no-title'
    | 'unknown'
}>
export type LiteratureMetadataLookupParameters = Readonly<{
  failures: readonly LiteratureMetadataLookupFailure[]
}>

type CommandErrorParameters =
  | Readonly<{ macro: string }>
  | CodexSessionProviderMismatchParameters
  | LiteratureMetadataLookupParameters

export const APPLICATION_COMMAND_ERROR_CODES = [
  MODEL_HTTP_DESTINATION_NOT_ALLOWED,
  CODEX_SESSION_PROVIDER_MISMATCH,
  CODEX_HISTORY_REPLAY_DESTINATION_CHANGED,
  'invalid-command-arguments',
  'invalid-command-result',
  'command-unavailable',
  'command-failed',
  'schedule-conflict',
  'schedule-pending',
  'schedule-running',
  'schedule-limit-reached',
  'schedule-no-future-run',
  'schedule-outside-window',
  'schedule-invalid-change',
  'schedule-target-unavailable',
  'schedule-request-conflict',
  'SESSION_HISTORY_CURSOR_STALE',
  'session-file-missing',
  'session-file-unreadable',
  'session-file-corrupt',
  'session-file-unsupported-version',
  'session-file-too-large',
  'response-too-large',
  'payload-caller-released',
  'payload-expired',
  'payload-write-unconfirmed',
  'payload-capacity-busy',
  'payload-prompt-not-sent',
  'desktop-runtime-disconnected',
  'desktop-runtime-not-submitted',
  'literature-metadata-temporarily-unavailable',
  'literature-metadata-lookup-failed',
  'settings-storage-unavailable',
  'settings-invalid',
  'settings-credential-unavailable',
  'edit-conflict',
  'bookmark-not-found',
  'session-details-conflict',
  'session-size-limit',
  'session-package-busy',
  'session-package-source-unavailable',
  'session-package-invalid-archive',
  'session-package-operation-conflict',
  'session-package-review-unavailable',
  'session-in-use',
  'session-revision-conflict',
  'SESSION_RUNTIME_WRITER_LOST',
  'csl-file-too-large',
  'csl-invalid-xml',
  'csl-unsupported-doctype',
  'csl-unsupported-style',
  'csl-missing-metadata',
  'csl-dependent-style',
  'csl-undefined-macro',
  'csl-missing-sections'
] as const

export const isAcpSessionAdmissionChannel = (channel: string): boolean =>
  channel === 'acp:create-session' ||
  channel === 'acp:resume-session' ||
  channel === 'acp:continue-interrupted-turn' ||
  channel === 'acp:send-prompt'

export const isSessionReadChannel = (channel: string): boolean =>
  channel === 'sessions:load-one' || channel === 'sessions:load-history-page'

export type ApplicationCommandErrorCode = (typeof APPLICATION_COMMAND_ERROR_CODES)[number]

export type RuntimeCodec<Value> = Readonly<{
  parse: (value: unknown) => Value
}>

export const validationCodec = <Value>(codec: RuntimeCodec<Value>): RuntimeCodec<Value> =>
  Object.freeze({
    parse: (value): Value => {
      codec.parse(value)
      return value as Value
    }
  })

export type ApplicationCommandContract<Args extends readonly unknown[], Result> = Readonly<{
  args: RuntimeCodec<Args>
  result: RuntimeCodec<Result>
}>

// Domain modules compose runtime-validated command contracts with this helper so arg/result codecs
// stay colocated with the shared domain types they parse.
export const defineApplicationCommandContract = <Args extends readonly unknown[], Result>(
  args: ApplicationCommandContract<Args, Result>['args'],
  result: ApplicationCommandContract<Args, Result>['result']
): ApplicationCommandContract<Args, Result> => Object.freeze({ args, result })

export type ApplicationCommandErrorEnvelope = Readonly<{
  code: ApplicationCommandErrorCode
  message: string
  parameters?: CommandErrorParameters
}>

export type ApplicationCommandOutcome<Result> =
  | Readonly<{ ok: true; result: Result }>
  | Readonly<{ ok: false; error: ApplicationCommandErrorEnvelope }>

const errorCodes = new Set<string>(APPLICATION_COMMAND_ERROR_CODES)

export const isApplicationCommandErrorCode = (
  value: unknown
): value is ApplicationCommandErrorCode => typeof value === 'string' && errorCodes.has(value)

export class ApplicationCommandError extends Error {
  constructor(
    readonly code: ApplicationCommandErrorCode,
    message: string,
    readonly parameters?: CommandErrorParameters,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'ApplicationCommandError'
  }
}

export const toApplicationCommandErrorEnvelope = (
  error: unknown
): ApplicationCommandErrorEnvelope =>
  Object.freeze(
    error instanceof ApplicationCommandError
      ? {
          code: error.code,
          message: error.message,
          ...(error.code === 'csl-undefined-macro' &&
          error.parameters &&
          'macro' in error.parameters
            ? { parameters: { macro: error.parameters.macro } }
            : isLiteratureMetadataLookupErrorCode(error.code)
              ? { parameters: parseLiteratureMetadataLookupParameters(error.parameters) }
              : error.code === CODEX_SESSION_PROVIDER_MISMATCH
                ? { parameters: parseCodexSessionProviderMismatchParameters(error.parameters) }
                : {})
        }
      : error instanceof Error &&
          'code' in error &&
          (error.code === 'desktop-runtime-disconnected' ||
            error.code === 'desktop-runtime-not-submitted')
        ? { code: error.code, message: error.message }
        : {
            code: 'command-failed' as const,
            message: error instanceof Error ? error.message : String(error)
          }
  )

// Legacy ACP callers receive raw success values. Preserve a typed policy denial across Electron
// IPC without changing the existing rejection behavior of unrelated admission failures.
export const acpSessionAdmissionIpcResult = async <T>(
  invoke: () => Promise<T>
): Promise<T | { ok: false; error: ApplicationCommandErrorEnvelope }> => {
  try {
    return await invoke()
  } catch (error) {
    if (
      error instanceof ApplicationCommandError &&
      (error.code === MODEL_HTTP_DESTINATION_NOT_ALLOWED ||
        error.code === CODEX_SESSION_PROVIDER_MISMATCH ||
        error.code === CODEX_HISTORY_REPLAY_DESTINATION_CHANGED ||
        error.code === 'session-in-use' ||
        error.code === 'session-revision-conflict')
    )
      return { ok: false, error: toApplicationCommandErrorEnvelope(error) }
    throw error
  }
}

const invalidOutcome = (): ApplicationCommandError =>
  new ApplicationCommandError(
    'invalid-command-result',
    'Application command returned an invalid response.'
  )

export const parseCodexSessionProviderMismatchParameters = (
  value: unknown
): CodexSessionProviderMismatchParameters | undefined => {
  if (
    !value ||
    typeof value !== 'object' ||
    !('savedProvider' in value) ||
    !isCodexModelProviderId(value.savedProvider) ||
    !('currentProvider' in value) ||
    !isCodexModelProviderId(value.currentProvider) ||
    value.savedProvider === value.currentProvider ||
    Object.keys(value).some(
      (key) =>
        key !== 'savedProvider' && key !== 'currentProvider' && key !== 'recoverableTransport'
    )
  ) {
    return undefined
  }
  const transport = 'recoverableTransport' in value ? value.recoverableTransport : undefined
  const recoverableTransport =
    transport === 'auto' || transport === 'https' || transport === 'websocket'
      ? transport
      : undefined
  if ('recoverableTransport' in value && !recoverableTransport) return undefined
  return {
    savedProvider: value.savedProvider,
    currentProvider: value.currentProvider,
    ...(recoverableTransport ? { recoverableTransport } : {})
  }
}

export const isLiteratureMetadataLookupErrorCode = (code: unknown): boolean =>
  code === 'literature-metadata-temporarily-unavailable' ||
  code === 'literature-metadata-lookup-failed'

export const parseLiteratureMetadataLookupParameters = (
  value: unknown
): LiteratureMetadataLookupParameters | undefined => {
  if (
    !value ||
    typeof value !== 'object' ||
    Object.keys(value).length !== 1 ||
    !('failures' in value) ||
    !Array.isArray(value.failures) ||
    value.failures.length < 1 ||
    value.failures.length > 3
  )
    return undefined
  const failures: LiteratureMetadataLookupFailure[] = []
  for (const entry of value.failures) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      Object.keys(entry).length !== 2 ||
      !['crossref', 'datacite', 'pubmed', 'europe-pmc', 'arxiv', 'provider'].includes(
        entry.source
      ) ||
      ![
        'not-found',
        'rate-limit',
        'timeout',
        'network',
        'service-unavailable',
        'authentication',
        'invalid-response',
        'no-title',
        'unknown'
      ].includes(entry.reason)
    )
      return undefined
    failures.push({ source: entry.source, reason: entry.reason })
  }
  return { failures }
}

export const parseApplicationCommandError = (
  error: unknown
): ApplicationCommandError | undefined => {
  if (
    error != null &&
    typeof error === 'object' &&
    'code' in error &&
    isApplicationCommandErrorCode(error.code) &&
    'message' in error &&
    typeof error.message === 'string'
  ) {
    const parameters = 'parameters' in error ? error.parameters : undefined
    if (error.code === 'csl-undefined-macro') {
      if (
        !parameters ||
        typeof parameters !== 'object' ||
        !('macro' in parameters) ||
        typeof parameters.macro !== 'string' ||
        Object.keys(parameters).length !== 1
      )
        return undefined
      return new ApplicationCommandError(error.code, error.message, {
        macro: parameters.macro
      })
    }
    if (error.code === CODEX_SESSION_PROVIDER_MISMATCH) {
      const mismatch = parseCodexSessionProviderMismatchParameters(parameters)
      return mismatch ? new ApplicationCommandError(error.code, error.message, mismatch) : undefined
    }
    if (isLiteratureMetadataLookupErrorCode(error.code) && parameters !== undefined) {
      const lookup = parseLiteratureMetadataLookupParameters(parameters)
      return lookup ? new ApplicationCommandError(error.code, error.message, lookup) : undefined
    }
    if (parameters !== undefined) return undefined
    return new ApplicationCommandError(error.code, error.message)
  }
  return undefined
}

export const unwrapApplicationCommandOutcome = <Result>(value: unknown): Result => {
  if (!value || typeof value !== 'object' || !('ok' in value)) throw invalidOutcome()
  if (value.ok === true && 'result' in value) return value.result as Result
  if (value.ok === false && 'error' in value) {
    throw parseApplicationCommandError(value.error) ?? invalidOutcome()
  }
  throw invalidOutcome()
}
