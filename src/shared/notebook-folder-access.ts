import type { NotebookRunRecord } from './notebook'
import { isLocalPathRoot, parentLocalPath, validateLocalPath } from './local-fs'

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

// A diagnostic is a navigation suggestion, never proof of a sandbox denial or authority to grant.
// Prefer the runtime annotation, but recover a quoted absolute path from a raw permission error
// when a platform launcher could not attach the structured annotation.
export const notebookFolderAccessPath = (
  run: NotebookRunRecord,
  platform: string
): string | undefined => {
  // A pipeline or a later command can mask an earlier denial. Only consider a zero exit
  // when the gateway annotation and the command's own diagnostic agree on the path.
  const masked = run.status === 'completed' && run.exitCode === 0
  if (masked && !run.text.stderr.includes('OPEN_SCIENCE_FILESYSTEM_ACCESS_BLOCKED:'))
    return undefined
  if (run.status !== 'failed' && !(run.status === 'completed' && typeof run.exitCode === 'number'))
    return undefined
  if (run.shellRuntime?.kind === 'wsl2-bash') return undefined
  const diagnostics = [
    run.text.stderr,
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
          return undefined
        }
        paths.add(path)
      }
    }
  }
  if (paths.size > 1) return undefined
  if (masked) {
    const [path] = paths
    if (!path || run.text.stderr.includes('FOLDER_ACCESS_APPROVED:')) return undefined
    const denial = new RegExp(permissionFailure, 'i')
    const matches = [run.text.stdout, run.text.stderr].some((text) =>
      diagnosticLines(text).some(
        (line) =>
          denial.test(line) &&
          diagnosticPathMatches(line).some((candidate) => candidate.path === path)
      )
    )
    return matches ? path : undefined
  }
  if (paths.size === 1) return [...paths][0]

  const rawPaths = new Set(diagnostics.flatMap(rawPermissionPaths))
  for (const path of rawPaths) {
    if (validateLocalPath(path, platform) !== undefined || isLocalPathRoot(path, platform)) {
      return undefined
    }
  }
  return rawPaths.size === 1 ? [...rawPaths][0] : undefined
}

// Used only to choose which path to show for explicit consent, never to authorize access.
export const notebookFolderAccessTargetKind = (
  path: string,
  diagnostics: string,
  command = ''
): 'file' | 'directory' | undefined => {
  const kinds = new Set<'file' | 'directory'>()
  // Shell redirection can fail before the process starts, with no open/mkdir syscall
  // name in the diagnostic. Match the exact target, never infer from a file extension.
  for (const match of command.matchAll(
    /(?:>>?|>\||<)\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;|&<>]+))/g
  )) {
    if ((match[1] ?? match[2] ?? match[3]) === path) kinds.add('file')
  }
  for (const line of diagnosticLines(diagnostics)) {
    if (!line.includes(path)) continue
    const context = line.replaceAll(path, ' ')
    if (/\bmkdir\b/.test(context)) kinds.add('directory')
    if (/\b(?:open|readFile|writeFile|unlink|rename)\b/.test(context)) kinds.add('file')
  }
  return kinds.size === 1 ? [...kinds][0] : undefined
}

const notebookFolderAccessDiagnostics = (run: NotebookRunRecord): string =>
  [
    run.text.stderr,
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
    run.script
  )
  if (kind !== 'file') return path
  const parent = parentLocalPath(path, platform)
  if (validateLocalPath(parent, platform) !== undefined || isLocalPathRoot(parent, platform)) {
    return undefined
  }
  return parent
}
