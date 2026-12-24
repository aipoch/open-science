import { NETWORK_APPROVAL_REQUIRED, NETWORK_POLICY_BLOCKED } from './recovery-context.js'

const MAX_EVENTS_PER_COMMAND = 32

const clean = (value: string): string =>
  value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1000)

const validDiagnosticPath = (candidate: string): boolean =>
  /^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+|\/)/.test(candidate) &&
  candidate.length <= 1000 &&
  !/[\u0000-\u001f\u007f]/.test(candidate)

// Keep pretty-printed fields together, but never join separate output streams
// or try to parse an unbounded command transcript as one object.
const structuredPath = (text: string, failure: RegExp): string | undefined => {
  if (text.length > 64 * 1024 || !text.trimStart().startsWith('{')) return undefined
  try {
    const record = JSON.parse(text) as Record<string, unknown>
    if (
      typeof record.path === 'string' &&
      validDiagnosticPath(record.path) &&
      [record.error, record.message].some(
        (value) => typeof value === 'string' && failure.test(value)
      )
    ) {
      const diagnosticText = [record.error, record.message]
        .filter((value): value is string => typeof value === 'string')
        .join('\n')
      // A structured envelope may contain a stale or unrelated record.path.
      // Only trust it when every absolute path in the matching diagnostic agrees.
      if (diagnosticPaths(diagnosticText).some((path) => path !== record.path)) return undefined
      return record.path
    }
  } catch {
    // Fall through to line-based diagnostics for incomplete or mixed output.
  }
  return undefined
}

const diagnosticLines = function* (
  output: string,
  failure: RegExp
): Generator<string | { path: string }> {
  if (output.length <= 64 * 1024 && output.trimStart().startsWith('{')) {
    const path = structuredPath(output, failure)
    if (path) {
      yield { path }
      return
    }
    // A matching structured envelope with conflicting paths is deliberately
    // ambiguous. Do not let line parsing select one of those paths.
    try {
      const record = JSON.parse(output) as Record<string, unknown>
      const diagnosticText = [record.error, record.message]
        .filter((value): value is string => typeof value === 'string')
        .join('\n')
      if (
        typeof record.path === 'string' &&
        validDiagnosticPath(record.path) &&
        diagnosticPaths(diagnosticText).some((path) => path !== record.path)
      ) {
        return
      }
    } catch {
      // Fall through to line-based diagnostics for incomplete output.
    }
  }
  for (const line of output.split(/\r?\n/)) {
    // Unicode escapes can also encode the error phrase itself in a JSON message.
    if (!failure.test(line) && !line.includes('\\u')) continue
    // A CLI can report the failure and its path in separate fields. Decode the
    // path as data, without treating other fields (such as cwd) as grant targets.
    const path = structuredPath(line, failure)
    if (path) yield { path }
    // CLI JSON envelopes escape Windows separators. Decode complete JSON strings only;
    // replacing backslashes in ordinary output would corrupt UNC paths and escape sequences.
    // Advance monotonically: an unterminated string must not retry at every escaped quote.
    let index = 0
    let yieldedMatchingDecoded = false
    while (index < line.length) {
      if (line[index] !== '"') {
        index += 1
        continue
      }
      const start = index++
      while (index < line.length && line[index] !== '"') {
        index += line[index] === '\\' ? 2 : 1
      }
      if (index >= line.length) break
      const literal = line.slice(start, ++index)
      try {
        const decoded = JSON.parse(literal)
        if (typeof decoded === 'string') {
          for (const segment of decoded.split(/\r?\n/)) {
            if (failure.test(segment)) yieldedMatchingDecoded = true
            yield segment
          }
        }
      } catch {
        // Quoted prose is not necessarily JSON; retain the original line below.
      }
    }
    if (!yieldedMatchingDecoded) yield line
  }
}

const hasStructuredPathConflict = (text: string): boolean => {
  if (text.length > 64 * 1024 || !text.trimStart().startsWith('{')) return false
  try {
    const record = JSON.parse(text) as Record<string, unknown>
    const diagnosticText = [record.error, record.message]
      .filter((value): value is string => typeof value === 'string')
      .join('\n')
    return (
      typeof record.path === 'string' &&
      validDiagnosticPath(record.path) &&
      [record.error, record.message].some(
        (value) =>
          typeof value === 'string' &&
          /permission denied|operation not permitted|access is denied|read-only file system/i.test(
            value
          )
      ) &&
      diagnosticPaths(diagnosticText).some((path) => path !== record.path)
    )
  } catch {
    return false
  }
}

const diagnosticPaths = (text: string): string[] => {
  // Consume whole quoted tokens, including non-path tokens, before looking for bare paths.
  // Spaces are filename bytes: never normalize or truncate a path used for folder recovery.
  const tokens =
    /"[^"\r\n]*"|(?<![A-Za-z0-9])'[^'\r\n]*'|`[^`\r\n]*`|(?:[A-Za-z]:[\\/]|\\\\|\/)[^\s'"`:]+/g
  const paths: string[] = []
  for (const match of text.matchAll(tokens)) {
    const quoted = /^["'`]/.test(match[0])
    const candidate = quoted ? match[0].slice(1, -1) : match[0]
    if (!validDiagnosticPath(candidate)) continue
    if (!quoted) {
      // Do not recover a suffix inside another token, or a prefix of an unquoted spaced path.
      if (match.index > 0 && !/[\s:]/.test(text[match.index - 1])) continue
      if (!/^\s*(?::|$)/.test(text.slice(match.index + match[0].length))) continue
    }
    paths.push(candidate)
  }
  return paths
}

const pathsNear = (output: string, failure: string): string[] => {
  const failurePattern = new RegExp(failure, 'i')
  const candidates = new Set<string>()
  for (const line of diagnosticLines(output, failurePattern)) {
    if (typeof line !== 'string') {
      candidates.add(line.path)
      continue
    }
    const failureMatch = failurePattern.exec(line)
    if (!failureMatch) continue
    const before = diagnosticPaths(line.slice(0, failureMatch.index))
    const after = diagnosticPaths(line.slice(failureMatch.index + failureMatch[0].length))
    if (before.length > 0) candidates.add(before.at(-1)!)
    if (before.length === 0 || after.length > 0) {
      for (const candidate of after) candidates.add(candidate)
    }
  }
  return [...candidates]
}

const pathNear = (output: string, failure: string): string | undefined =>
  pathsNear(output, failure)[0]

const permissionFailure = String.raw`(?:permission denied|operation not permitted|access is denied|access to the path (?=['"][^\r\n]{1,1000}['"] is denied)|read-only file system)`
const deniedPaths = (stderr: string): string[] => pathsNear(stderr, permissionFailure)
const missingPath = (stderr: string): string | undefined =>
  pathNear(stderr, String.raw`no such file or directory`)

class ViolationLog {
  readonly #events = new Map<string, string[]>()

  record(commandId: string, description: string): void {
    const events = this.#events.get(commandId) ?? []
    if (events.length < MAX_EVENTS_PER_COMMAND) events.push(clean(description))
    this.#events.set(commandId, events)
  }

  attach(
    commandId: string,
    stderr: string,
    hiddenBySandbox: (path: string) => boolean = () => false,
    stdout = ''
  ): string {
    const events = this.#events.get(commandId)
    this.#events.delete(commandId)
    const matchedDenied = [...new Set([...deniedPaths(stderr), ...deniedPaths(stdout)])]
    const ambiguousStructured =
      hasStructuredPathConflict(stderr) || hasStructuredPathConflict(stdout)
    const missing = missingPath(stderr) ?? missingPath(stdout)
    const hiddenMissingPath = missing && hiddenBySandbox(missing) ? missing : undefined
    const lines = [...(events ?? [])]
    if (
      lines.some(
        (line) => line.startsWith('deny network-outbound ') && line.endsWith('(not approved)')
      )
    ) {
      lines.unshift(NETWORK_APPROVAL_REQUIRED)
    }
    if (
      lines.some(
        (line) => line.startsWith('deny network-outbound ') && !line.endsWith('(not approved)')
      )
    ) {
      lines.unshift(NETWORK_POLICY_BLOCKED)
    }
    const singleDenied = matchedDenied.length === 1 ? matchedDenied[0] : undefined
    const path = matchedDenied.length > 1 ? undefined : (singleDenied ?? hiddenMissingPath)
    const hasBlocked = Boolean(path) || matchedDenied.length > 1 || ambiguousStructured
    if (hasBlocked) {
      lines.push(
        `OPEN_SCIENCE_FILESYSTEM_ACCESS_BLOCKED${path ? `: ${path}` : ''} ` +
          'Filesystem access failed; native permissions, read-only mounts, or the sandbox may be responsible. ' +
          'Check the path and required read/write access. Use a writable project path for ordinary output. ' +
          'Keep default tool configuration and credential locations. Do not redirect HOME or store credentials in the workspace to work around a denial. ' +
          'Folder access is handled by the app. Do not direct the user to Files or retry without a grant. If access is still blocked, report the blocked path and stop. ' +
          'request_network_access cannot grant filesystem access. Do not use sudo or disable the sandbox.'
      )
    }
    if (lines.length === 0) return stderr
    const separator = stderr && !stderr.endsWith('\n') ? '\n' : ''
    return `${stderr}${separator}<sandbox_violations>\n${lines.join('\n')}\n</sandbox_violations>\n`
  }

  forget(commandId: string): void {
    this.#events.delete(commandId)
  }

  clear(): void {
    this.#events.clear()
  }
}

export { ViolationLog }
