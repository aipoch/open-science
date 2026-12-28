import type { ManagedFileVersionErrorCode } from '../../shared/managed-file-versions'

export class ManagedFileVersionError extends Error {
  readonly name = 'ManagedFileVersionError'

  constructor(
    readonly code: ManagedFileVersionErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options)
  }
}

export class UnsupportedLegacyArtifactIdError extends ManagedFileVersionError {
  constructor() {
    super('INVALID_REQUEST', 'Invalid legacy artifact id.')
  }
}

// A missing blob can be reported as an integrity failure for an already registered Version.
export const isMissingManagedFileVersionContent = (error: unknown): boolean => {
  if (
    !(error instanceof ManagedFileVersionError) ||
    (error.code !== 'STORAGE_UNAVAILABLE' && error.code !== 'INTEGRITY_FAILED')
  )
    return false
  let cause: unknown = error.cause
  const seen = new Set<unknown>()
  while (cause && typeof cause === 'object' && !seen.has(cause)) {
    seen.add(cause)
    if ('code' in cause && cause.code === 'ENOENT') return true
    cause = 'cause' in cause ? cause.cause : undefined
  }
  return false
}
