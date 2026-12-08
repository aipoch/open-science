import type { AcpPermissionOption } from './acp-permission-contract'
import {
  isLocalPathRoot,
  isSensitiveLocalPath,
  splitLocalPathPrefixes,
  validateLocalPath,
  type GrantedLocalRootAccess
} from './local-fs'

export type NotebookFolderAccessApproval = Readonly<{
  requestedPath: string
  targetFolder: string
  missingFolder: boolean
  existingAccess?: GrantedLocalRootAccess
  recommendedAccess: GrantedLocalRootAccess
  sensitive: boolean
  runtime: 'bash'
  runId?: string
}>

export const notebookFolderAccessApprovalOptions = (
  approval: NotebookFolderAccessApproval
): AcpPermissionOption[] => [
  { optionId: 'allow-rw', name: 'Allow read & write', kind: 'allow_always' },
  ...(approval.existingAccess === 'ro'
    ? []
    : [{ optionId: 'allow-ro', name: 'Allow read-only', kind: 'allow_once' }]),
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
]

export const parseNotebookFolderAccessApproval = (
  rawInput: unknown
): NotebookFolderAccessApproval | undefined => {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return undefined
  const value = (rawInput as Record<string, unknown>).notebookFolderAccess
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (
    typeof record.requestedPath !== 'string' ||
    !record.requestedPath.trim() ||
    typeof record.targetFolder !== 'string' ||
    !record.targetFolder.trim() ||
    typeof record.missingFolder !== 'boolean' ||
    (record.recommendedAccess !== 'ro' && record.recommendedAccess !== 'rw') ||
    typeof record.sensitive !== 'boolean' ||
    record.runtime !== 'bash'
  ) {
    return undefined
  }
  const existingAccess =
    record.existingAccess === 'ro' || record.existingAccess === 'rw'
      ? record.existingAccess
      : undefined
  return {
    requestedPath: record.requestedPath,
    targetFolder: record.targetFolder,
    missingFolder: record.missingFolder,
    ...(existingAccess ? { existingAccess } : {}),
    recommendedAccess: record.recommendedAccess,
    sensitive: record.sensitive,
    runtime: 'bash',
    ...(typeof record.runId === 'string' && record.runId.trim() ? { runId: record.runId } : {})
  }
}

const permissionFailure = String.raw`(?:permission denied|operation not permitted|access is denied|read-only file system)`

const diagnosticLines = (text: string): string[] => {
  const lines: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const decodedLines: string[] = []
    let index = 0
    while (index < line.length) {
      if (line[index] !== '"') {
        index += 1
        continue
      }
      const start = index++
      while (index < line.length) {
        if (line[index] === '\\') {
          index += 2
          continue
        }
        if (line[index] === '"') {
          index += 1
          try {
            const decoded = JSON.parse(line.slice(start, index))
            if (typeof decoded === 'string') decodedLines.push(decoded)
          } catch {
            // Quoted shell output is not necessarily a JSON string.
          }
          break
        }
        index += 1
      }
    }
    lines.push(...decodedLines, line)
  }
  return lines
}

type DiagnosticPathMatch = { path: string; index: number; end: number }

const diagnosticPathMatches = (text: string, quotedOnly = false): DiagnosticPathMatch[] => {
  const tokens = /"[^"\r\n]*"|'[^'\r\n]*'|`[^`\r\n]*`|(?:[A-Za-z]:[\\/]|\\\\|\/)[^\s'"`:]+/g
  const paths: DiagnosticPathMatch[] = []
  for (const match of text.matchAll(tokens)) {
    const quoted = /^["'`]/.test(match[0])
    if (quotedOnly && !quoted) continue
    const candidate = quoted ? match[0].slice(1, -1) : match[0]
    if (!/^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+|\/)/.test(candidate)) continue
    if (!quoted) {
      if (match.index > 0 && !/[\s:]/.test(text[match.index - 1])) continue
      if (!/^\s*(?::|$)/.test(text.slice(match.index + match[0].length))) continue
    }
    // eslint-disable-next-line no-control-regex
    if (candidate.length > 1000 || /[\u0000-\u001f\u007f]/.test(candidate)) continue
    paths.push({ path: candidate, index: match.index, end: match.index + match[0].length })
  }
  return paths
}

const rawPermissionPaths = (text: string): string[] => {
  const failurePattern = new RegExp(permissionFailure, 'gi')
  const paths: string[] = []
  for (const line of diagnosticLines(text)) {
    const candidates = diagnosticPathMatches(line, true)
    const failures = [...line.matchAll(failurePattern)]
    failures.forEach((_, index) => {
      const segmentStart =
        index === 0 ? 0 : (failures[index - 1].index ?? 0) + failures[index - 1][0].length
      const segmentEnd =
        index + 1 < failures.length ? (failures[index + 1].index ?? line.length) : line.length
      for (const candidate of candidates) {
        if (candidate.index >= segmentStart && candidate.end <= segmentEnd)
          paths.push(candidate.path)
      }
    })
  }
  return paths
}

const parseSanitizedViolationBlockPaths = (
  text: string,
  platform: string,
  paths: Set<string>
): boolean => {
  for (const block of text.matchAll(
    /<sandbox_violations>\r?\n([\s\S]*?)\r?\n<\/sandbox_violations>/g
  )) {
    for (const line of block[1].split(/\r?\n/)) {
      const match =
        /^OPEN_SCIENCE_FILESYSTEM_ACCESS_BLOCKED: (.+) Filesystem access failed; native permissions, read-only mounts, or the sandbox may be responsible\./.exec(
          line
        )
      if (!match) continue
      const path = match[1]
      if (validateLocalPath(path, platform) !== undefined || isLocalPathRoot(path, platform)) {
        return false
      }
      paths.add(path)
    }
  }
  return true
}

// Extracts a single offending local path strictly from the out-of-band sandbox wrapper annotation.
// Unlike extractNotebookFolderAccessPath, never falls back to raw command stderr/stdout.
export const extractAuthenticatedSandboxViolationPath = (
  annotation: string | undefined,
  platform: string
): string | undefined => {
  if (!annotation) return undefined
  const paths = new Set<string>()
  if (!parseSanitizedViolationBlockPaths(annotation, platform, paths)) return undefined
  return paths.size === 1 ? [...paths][0] : undefined
}

// Extracts a single offending local path from stderr/traceback diagnostics.
// Prefers the trusted <sandbox_violations> annotation, falling back to quoted absolute paths
// in raw permission-error lines when a launcher could not attach the structured block.
export const extractNotebookFolderAccessPath = (
  diagnostics: readonly string[],
  platform: string
): string | undefined => {
  const paths = new Set<string>()
  for (const text of diagnostics) {
    if (!parseSanitizedViolationBlockPaths(text, platform, paths)) return undefined
  }
  if (paths.size > 0) return paths.size === 1 ? [...paths][0] : undefined

  const rawPaths = new Set(diagnostics.flatMap(rawPermissionPaths))
  for (const path of rawPaths) {
    if (validateLocalPath(path, platform) !== undefined || isLocalPathRoot(path, platform)) {
      return undefined
    }
  }
  return rawPaths.size === 1 ? [...rawPaths][0] : undefined
}

const WRITE_INTENT_PATTERN =
  /\b(?:mkdir|touch|tee|rm|cp|mv|install|erofs|read-only file system|write|unlink|rename|rmdir|truncate|chmod|chown|mkdtemp|create|append|open[^\r\n]*(?:for writing|w\+?['"]?))\b/i

const SHELL_REDIRECTION_DIAGNOSTIC =
  /(?:^|\n)(?:[^\r\n]*\/)?(?:sh|bash|zsh|dash|ksh|ash|fish)(?:\.exe)?:\s*(?:line\s+\d+:\s*)?(?:(?:permission denied|operation not permitted|read-only file system|cannot create):\s*)?(?:['"`])?(?:\/|[A-Za-z]:[\\/]|\\\\)[^\r\n]*/i

export const hasWriteIntentDiagnostic = (diagnostics: readonly string[]): boolean =>
  diagnostics.some(
    (text) => WRITE_INTENT_PATTERN.test(text) || SHELL_REDIRECTION_DIAGNOSTIC.test(text)
  )

export const isSensitiveFolderPath = (path: string, platform: string): boolean =>
  splitLocalPathPrefixes(path, platform).some((prefix) => isSensitiveLocalPath(prefix, platform))
