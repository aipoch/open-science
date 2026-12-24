import type { NotebookRunRecord } from './notebook'
import {
  decodeWindowsPythonDiagnosticPath,
  escapedWindowsPythonDiagnosticPath,
  isLocalPathRoot,
  parentLocalPath,
  resolveLocalPath,
  sameLocalDirectory,
  validateLocalPath,
  windowsShellPathTargetKind
} from './local-fs'

const permissionFailure = String.raw`(?:permission denied|operation not permitted|access is denied|access to the path (?=['"][^\r\n]{1,1000}['"] is denied)|read-only file system)`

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
            if (typeof decoded === 'string') decodedLines.push(...decoded.split(/\r?\n/))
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
  const tokens =
    /"[^"\r\n]*"|(?<![A-Za-z0-9])'[^'\r\n]*'|`[^`\r\n]*`|(?:[A-Za-z]:[\\/]|\\\\|\/)[^\s'"`:]+/g
  const paths: DiagnosticPathMatch[] = []
  for (const match of text.matchAll(tokens)) {
    const quoted = /^["'`]/.test(match[0])
    if (quotedOnly && !quoted) continue
    const candidate = quoted ? match[0].slice(1, -1) : match[0]
    if (!/^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+|\\{4}[^\\]+\\{2}[^\\]+|\/)/.test(candidate))
      continue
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

// Scope a structured denial to one bounded JSON object. Other fields such as
// cwd are not evidence of a blocked path.
const structuredDenial = (text: string): { path: string; messages: string[] } | undefined => {
  if (text.length > 64 * 1024 || !text.trimStart().startsWith('{')) return undefined
  try {
    const record = JSON.parse(text) as Record<string, unknown>
    if (typeof record.path !== 'string' || record.path.length > 1000) return undefined
    const denial = new RegExp(permissionFailure, 'i')
    const messages = [record.error, record.message].filter(
      (value): value is string => typeof value === 'string' && denial.test(value)
    )
    if (messages.length) return { path: record.path, messages }
  } catch {
    // Preserve plain-text and partial diagnostics.
  }
  return undefined
}

const rawPermissionPaths = (text: string): string[] => {
  const failurePattern = new RegExp(permissionFailure, 'gi')
  const structured = structuredDenial(text)
  const paths: string[] = structured ? [structured.path] : []
  for (const line of diagnosticLines(structured ? structured.messages.join('\n') : text)) {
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

const sandboxViolationBlocks = (text: string): string[] => {
  const openTag = '<sandbox_violations>'
  const closeTag = '</sandbox_violations>'
  const blocks: string[] = []
  let cursor = 0
  while (cursor < text.length) {
    const start = text.indexOf(openTag, cursor)
    if (start === -1) break
    let bodyStart = start + openTag.length
    if (text[bodyStart] === '\r' && text[bodyStart + 1] === '\n') bodyStart += 2
    else if (text[bodyStart] === '\n') bodyStart += 1
    else {
      cursor = bodyStart
      continue
    }
    const end = text.indexOf(closeTag, bodyStart)
    if (end === -1) break
    let bodyEnd = end
    if (bodyEnd > bodyStart && text[bodyEnd - 1] === '\n') bodyEnd -= 1
    if (bodyEnd > bodyStart && text[bodyEnd - 1] === '\r') bodyEnd -= 1
    blocks.push(text.slice(bodyStart, bodyEnd))
    cursor = end + closeTag.length
  }
  return blocks
}

const currentAttemptStderr = (stderr: string): string => {
  const marker = 'FOLDER_ACCESS_APPROVED:'
  const idx = stderr.lastIndexOf(marker)
  if (idx === -1) return stderr
  const newline = stderr.indexOf('\n', idx)
  return newline === -1 ? '' : stderr.slice(newline + 1)
}

const trustedResolution = (run: NotebookRunRecord): NotebookRunRecord['folderAccessResolution'] => {
  if (run.folderAccessResolution) return run.folderAccessResolution
  if (run.executionInvocationId) return undefined
  const marker = /FOLDER_ACCESS_(APPROVED|DENIED|REVIEW_REQUIRED):/.exec(run.text.stderr)?.[1]
  return marker === 'APPROVED'
    ? 'approved'
    : marker === 'DENIED'
      ? 'denied'
      : marker === 'REVIEW_REQUIRED'
        ? 'review-required'
        : undefined
}

// A diagnostic is a navigation suggestion, never proof of a sandbox denial or authority to grant.
// Prefer the runtime annotation, but recover a quoted absolute path from a raw permission error
// when a platform launcher could not attach the structured annotation.
export const notebookFolderAccessPath = (
  run: NotebookRunRecord,
  platform: string
): string | undefined => {
  if (run.managedFolderAccess) return undefined
  const stderr =
    trustedResolution(run) === 'approved' ? currentAttemptStderr(run.text.stderr) : run.text.stderr
  // A pipeline or a later command can mask an earlier denial. Only consider a zero exit
  // when the gateway annotation and the command's own diagnostic agree on the path.
  const masked = run.status === 'completed' && run.exitCode === 0
  if (masked && !stderr.includes('OPEN_SCIENCE_FILESYSTEM_ACCESS_BLOCKED:')) return undefined
  if (run.status !== 'failed' && !(run.status === 'completed' && typeof run.exitCode === 'number'))
    return undefined
  if (run.shellRuntime?.kind === 'wsl2-bash') return undefined
  // Python's OSError renders the filename with repr(), including in copied sandbox diagnostics.
  // Recognize escaped drive and UNC prefixes before decoding, preserving ordinary UNC paths.
  const diagnosticPath = (path: string): string =>
    run.kernelKind === 'python' ? decodeWindowsPythonDiagnosticPath(path, platform) : path
  const diagnostics = [
    stderr,
    run.text.traceback,
    ...run.outputs.flatMap((output) =>
      output.type === 'stream' && output.name === 'stderr'
        ? [output.text]
        : output.type === 'error'
          ? [output.message ?? '', output.traceback ?? '']
          : []
    )
  ]
  const paths = new Set<string>()
  for (const text of diagnostics) {
    for (const block of sandboxViolationBlocks(text)) {
      for (const line of block.split(/\r?\n/)) {
        const match =
          /^OPEN_SCIENCE_FILESYSTEM_ACCESS_BLOCKED: (.+) Filesystem access failed; native permissions, read-only mounts, or the sandbox may be responsible\./.exec(
            line
          )
        if (!match) continue
        const path = diagnosticPath(match[1])
        if (validateLocalPath(path, platform) !== undefined || isLocalPathRoot(path, platform)) {
          return undefined
        }
        paths.add(path)
      }
    }
  }
  if (paths.size > 1) return undefined
  if (masked) {
    const [path] = paths
    if (!path) return undefined
    const denial = new RegExp(permissionFailure, 'i')
    const matches = [run.text.stdout, stderr.split('<sandbox_violations>', 1)[0]].some((text) => {
      const structured = structuredDenial(text)
      if (structured) return diagnosticPath(structured.path) === path
      return diagnosticLines(text).some(
        (line) =>
          denial.test(line) &&
          diagnosticPathMatches(line).some((candidate) => diagnosticPath(candidate.path) === path)
      )
    })
    return matches ? path : undefined
  }
  if (paths.size === 1) return [...paths][0]

  const rawPaths = new Set(diagnostics.flatMap(rawPermissionPaths).map(diagnosticPath))
  for (const path of rawPaths) {
    if (validateLocalPath(path, platform) !== undefined || isLocalPathRoot(path, platform)) {
      return undefined
    }
  }
  return rawPaths.size === 1 ? [...rawPaths][0] : undefined
}

const stripBoundedPathOccurrences = (line: string, path: string): string | undefined => {
  let cursor = 0
  let matched = false
  let out = ''
  while (cursor < line.length) {
    const idx = line.indexOf(path, cursor)
    if (idx === -1) {
      out += line.slice(cursor)
      break
    }
    const afterIdx = idx + path.length
    const beforeOk = idx === 0 || /[\s'"`:=(,[]/.test(line[idx - 1])
    const afterOk = afterIdx === line.length || /[\s'"`:),\]|]/.test(line[afterIdx])
    if (beforeOk && afterOk) {
      matched = true
      out += line.slice(cursor, idx) + ' '
      cursor = afterIdx
    } else {
      out += line.slice(cursor, idx + 1)
      cursor = idx + 1
    }
  }
  return matched ? out : undefined
}

// Used only to choose which path to show for explicit consent, never to authorize access.
export const notebookFolderAccessTargetKind = (
  path: string,
  diagnostics: string,
  command = '',
  options: { escapedPath?: string; language?: string; cwd?: string; platform?: string } = {}
): 'file' | 'directory' | undefined => {
  const kinds = new Set<'file' | 'directory'>()
  const { escapedPath, language } = options
  const shellTarget = windowsShellPathTargetKind(path, command, language)
  if (shellTarget) kinds.add(shellTarget)
  // Shell redirection can fail before the process starts, with no open/mkdir syscall
  // name in the diagnostic. Match the exact target, never infer from a file extension.
  for (const match of command.matchAll(
    /(?<![=-])(?:>>?|>\||<)\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;|&<>]+))/g
  )) {
    const target = match[1] ?? match[2] ?? match[3]
    if (
      target === path ||
      sameLocalDirectory(target, path, options.platform ?? 'linux') ||
      (options.cwd &&
        sameLocalDirectory(
          resolveLocalPath(options.cwd, target, options.platform ?? 'linux'),
          path,
          options.platform ?? 'linux'
        ))
    ) {
      kinds.add('file')
    }
  }
  // Match Python's repr spelling as well as the decoded path. Do not unescape
  // the whole line, which could alter UNC prefixes or unrelated diagnostics.
  for (const line of diagnosticLines(diagnostics)) {
    const context =
      stripBoundedPathOccurrences(line, path) ??
      (escapedPath ? stripBoundedPathOccurrences(line, escapedPath) : undefined)
    if (context === undefined) continue
    if (/\bopen\s+directory\b/i.test(context)) {
      kinds.add('directory')
      continue
    }
    if (/(?<![\w-])mkdir(?![\w-])/.test(context)) kinds.add('directory')
    if (/(?<![\w-])(?:open|readFile|writeFile|unlink|rename)(?![\w-])/.test(context))
      kinds.add('file')
  }
  return kinds.size === 1 ? [...kinds][0] : undefined
}

const notebookFolderAccessDiagnostics = (run: NotebookRunRecord): string =>
  [
    currentAttemptStderr(run.text.stderr),
    run.text.stdout,
    run.text.traceback,
    ...run.outputs.flatMap((output) =>
      output.type === 'stream'
        ? [output.text]
        : output.type === 'error'
          ? [output.message ?? '', output.traceback ?? '']
          : []
    )
  ].join('\n')

// Normalize confirmed file targets (such as shell redirections or open/writeFile diagnostics)
// to their parent folder so the picker never creates or grants a file path as a directory.
export const notebookFolderAccessDirectoryPath = (
  run: NotebookRunRecord,
  platform: string
): string | undefined => {
  const path = notebookFolderAccessPath(run, platform)
  if (!path) return undefined
  const kind = notebookFolderAccessTargetKind(
    path,
    notebookFolderAccessDiagnostics(run),
    run.script,
    {
      language: run.shellRuntime?.kind,
      escapedPath:
        run.kernelKind === 'python'
          ? escapedWindowsPythonDiagnosticPath(path, platform)
          : undefined,
      cwd: run.frozenShellContext?.cwd ?? run.cwdBefore,
      platform
    }
  )
  if (kind !== 'file') return path
  const parent = parentLocalPath(path, platform)
  if (validateLocalPath(parent, platform) !== undefined || isLocalPathRoot(parent, platform)) {
    return undefined
  }
  return parent
}
