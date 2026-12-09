import { lstat, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

import {
  isLocalPathCoveredByRoot,
  localPathLookupKey,
  isLocalPathRoot,
  validateLocalPath,
  validateGrantCandidate,
  type GrantLocalRootRequest,
  type GrantedLocalRoot,
  type GrantedLocalRootAccess
} from '../../shared/local-fs'
import type { ShellRuntimeBinding } from '../../shared/notebook'
import {
  extractNotebookFolderAccessPath,
  hasWriteIntentDiagnostic,
  isSensitiveFolderPath,
  notebookFolderAccessApprovalOptions,
  type NotebookFolderAccessApproval
} from '../../shared/sandbox-folder-approval'
import type { AppPermissionRequest } from '../acp/permission-broker'
import type { NotebookShellResult } from './shell-process-contract'

const MAX_MISSING_FOLDER_DEPTH = 3
const MAX_DENIED_TURNS = 128
const MAX_DENIED_PATHS_PER_TURN = 64

export type ShellFolderAccessRequest = Readonly<{
  projectId: string
  sessionId: string
  runId?: string
  promptMessageId?: string
  cwd: string
  shellRuntimeKind?: ShellRuntimeBinding['kind']
  result: NotebookShellResult
  signal?: AbortSignal
}>

export type ShellFolderAccessOutcome =
  | Readonly<{ status: 'granted'; path: string; access: GrantedLocalRootAccess }>
  | Readonly<{ status: 'denied'; path: string }>
  | Readonly<{ status: 'skipped' }>

type ShellFolderAccessApprovalOwnerOptions = Readonly<{
  configRoot: string
  dataRoot: string
  homePath: () => string
  platform?: NodeJS.Platform
  // Only an independent sandbox policy event source may provide these records.
  getFilesystemViolation?: (input: {
    projectId: string
    sessionId: string
    runId?: string
  }) => Promise<{ path: string; access?: GrantedLocalRootAccess; directory?: boolean } | undefined>
  getGrantedLocalRoots: () => Promise<readonly GrantedLocalRoot[]>
  grantRoot: (
    request: GrantLocalRootRequest,
    options?: { createIfMissing?: boolean }
  ) => Promise<GrantedLocalRoot[]>
  requestPermission: (input: AppPermissionRequest) => Promise<string | undefined>
  getPermissionPrompts?: (sessionId: string) => string | undefined
  isInteractiveAvailable?: () => boolean
}>

const canonicalizeBestEffort = async (targetPath: string): Promise<string> => {
  try {
    return await realpath(targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return resolve(targetPath)
    const parent = dirname(targetPath)
    if (parent === targetPath) return resolve(targetPath)
    return join(await canonicalizeBestEffort(parent), basename(targetPath))
  }
}

const SANDBOX_VIOLATIONS_BLOCK = /<sandbox_violations>[\s\S]*?<\/sandbox_violations>/g
const DIRECTORY_OPERATION_DIAGNOSTIC =
  /\b(?:mkdir|makedirs|mkdirs|mkdtemp|opendir|scandir|readdir|rmdir|chdir)\b|:\s*cd:\s|\b(?:cannot create directory|failed to create directory|is a directory|not a directory)\b/i
const FILE_OPERATION_DIAGNOSTIC =
  /\b(?:open|fopen|creat|write|writefile|appendfile|truncate|unlink|touch|tee|cat|cp|mv|rm)\b|\b(?:cannot create regular file|cannot open|cannot touch|failed to open|failed to write|could not open|could not write)\b|(?:^|\/)(?:sh|bash|zsh|dash|ksh|ash|fish)(?:\.exe)?:\s*(?:line\s+\d+:\s*)?(?:(?:permission denied|operation not permitted|read-only file system|cannot create):\s*)?(?:['"`])?(?:\/|[A-Za-z]:[\\/]|\\\\)/i

const stripSandboxViolationBlocks = (text: string): string =>
  text.replace(SANDBOX_VIOLATIONS_BLOCK, '')

const lineMatchesPath = (line: string, targetPath: string): boolean =>
  line.includes(targetPath) || line.includes(targetPath.replaceAll('\\', '\\\\'))

const diagnosticLinesForPath = (diagnostics: readonly string[], targetPath: string): string[] => {
  const exact: string[] = []
  const byBasename: string[] = []
  const base = basename(targetPath)
  for (const text of diagnostics) {
    for (const rawLine of stripSandboxViolationBlocks(text).split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      if (lineMatchesPath(line, targetPath)) {
        exact.push(line)
      } else if (base && line.includes(base)) {
        byBasename.push(line)
      }
    }
  }
  return exact.length > 0 ? exact : byBasename
}

const isDirectoryDiagnosticForPath = (
  diagnostics: readonly string[],
  targetPath: string
): boolean =>
  targetPath.endsWith('/') ||
  targetPath.endsWith('\\') ||
  diagnosticLinesForPath(diagnostics, targetPath).some((line) =>
    DIRECTORY_OPERATION_DIAGNOSTIC.test(line)
  )

const isFileDiagnosticForPath = (diagnostics: readonly string[], targetPath: string): boolean =>
  diagnosticLinesForPath(diagnostics, targetPath).some((line) =>
    FILE_OPERATION_DIAGNOSTIC.test(line)
  )

const resolveExistingDirectoryTarget = async (
  candidateFolder: string
): Promise<{ targetFolder: string; missingFolder: false } | undefined> => {
  let entryStats: Awaited<ReturnType<typeof lstat>> | undefined
  try {
    entryStats = await lstat(candidateFolder)
  } catch {
    return undefined
  }
  if (entryStats.isSymbolicLink()) {
    try {
      await realpath(candidateFolder)
    } catch {
      return undefined
    }
  }
  try {
    const canonical = await realpath(candidateFolder)
    if (!(await stat(canonical)).isDirectory()) return undefined
    return { targetFolder: canonical, missingFolder: false }
  } catch {
    return undefined
  }
}

const resolveMissingFolderTarget = async (
  candidateFolder: string
): Promise<{ targetFolder: string; missingFolder: boolean } | undefined> => {
  let current = resolve(candidateFolder)
  const missingSegments: string[] = []
  while (true) {
    let entryStats: Awaited<ReturnType<typeof lstat>> | undefined
    try {
      entryStats = await lstat(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
    }

    if (entryStats) {
      if (entryStats.isSymbolicLink()) {
        try {
          await realpath(current)
        } catch {
          return undefined
        }
      }
      try {
        const canonicalAncestor = await realpath(current)
        if (!(await stat(canonicalAncestor)).isDirectory()) return undefined
        if (missingSegments.length === 0) {
          return { targetFolder: canonicalAncestor, missingFolder: false }
        }
        return {
          targetFolder: join(canonicalAncestor, ...missingSegments),
          missingFolder: true
        }
      } catch {
        return undefined
      }
    }

    if (missingSegments.length >= MAX_MISSING_FOLDER_DEPTH) return undefined
    const parent = dirname(current)
    if (parent === current) return undefined
    const segment = basename(current)
    if (!segment || segment === '.' || segment === '..') return undefined
    missingSegments.unshift(segment)
    current = parent
  }
}

const resolveTargetFolder = async (
  requestedPath: string,
  diagnostics: readonly string[]
): Promise<
  | {
      targetFolder: string
      canonicalPath: string
      missingFolder: boolean
      requestedPathMissing: boolean
    }
  | undefined
> => {
  let entryStats: Awaited<ReturnType<typeof lstat>> | undefined
  try {
    entryStats = await lstat(requestedPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
  }

  if (entryStats) {
    try {
      const canonicalPath = await realpath(requestedPath)
      const stats = await stat(canonicalPath)
      if (stats.isDirectory() || stats.isFile()) {
        return {
          targetFolder: stats.isDirectory() ? canonicalPath : dirname(canonicalPath),
          canonicalPath,
          missingFolder: false,
          requestedPathMissing: false
        }
      }
      return undefined
    } catch {
      return undefined
    }
  }

  const resolved = isDirectoryDiagnosticForPath(diagnostics, requestedPath)
    ? await resolveMissingFolderTarget(requestedPath)
    : isFileDiagnosticForPath(diagnostics, requestedPath)
      ? await resolveMissingFolderTarget(dirname(requestedPath))
      : await resolveExistingDirectoryTarget(dirname(requestedPath))
  if (!resolved) return undefined
  return { ...resolved, canonicalPath: requestedPath, requestedPathMissing: true }
}

export class ShellFolderAccessApprovalOwner {
  private readonly deniedByTurn = new Map<string, Set<string>>()

  constructor(private readonly options: ShellFolderAccessApprovalOwnerOptions) {}

  private get platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform
  }

  private turnKey(sessionId: string, promptMessageId?: string): string | undefined {
    const trimmed = promptMessageId?.trim()
    return trimmed ? `${sessionId}\0${trimmed}` : undefined
  }

  private normalizePathKey(targetPath: string): string {
    return localPathLookupKey(targetPath, this.platform)
  }

  private isDeniedInTurn(
    sessionId: string,
    promptMessageId: string | undefined,
    folder: string
  ): boolean {
    const key = this.turnKey(sessionId, promptMessageId)
    if (!key) return false
    return this.deniedByTurn.get(key)?.has(this.normalizePathKey(folder)) ?? false
  }

  private recordDeniedInTurn(
    sessionId: string,
    promptMessageId: string | undefined,
    folder: string
  ): void {
    const key = this.turnKey(sessionId, promptMessageId)
    if (!key) return
    let entries = this.deniedByTurn.get(key)
    if (!entries) {
      if (this.deniedByTurn.size >= MAX_DENIED_TURNS) {
        const oldest = this.deniedByTurn.keys().next().value
        if (oldest !== undefined) this.deniedByTurn.delete(oldest)
      }
      entries = new Set()
      this.deniedByTurn.set(key, entries)
    }
    const pathKey = this.normalizePathKey(folder)
    if (!entries.has(pathKey) && entries.size >= MAX_DENIED_PATHS_PER_TURN) {
      const oldestPath = entries.values().next().value
      if (oldestPath !== undefined) entries.delete(oldestPath)
    }
    entries.add(pathKey)
  }

  private clearDeniedInSession(sessionId: string, folder: string): void {
    const prefix = `${sessionId}\0`
    const pathKey = this.normalizePathKey(folder)
    for (const [key, entries] of this.deniedByTurn) {
      if (!key.startsWith(prefix)) continue
      entries.delete(pathKey)
      if (entries.size === 0) this.deniedByTurn.delete(key)
    }
  }

  async maybeRequestForShellResult(
    input: ShellFolderAccessRequest
  ): Promise<ShellFolderAccessOutcome> {
    if (input.signal?.aborted) return { status: 'skipped' }
    if (input.shellRuntimeKind === 'wsl2-bash') return { status: 'skipped' }
    if (input.result.cancelled || input.result.timedOut) return { status: 'skipped' }
    if (
      input.result.errorCode === 'shell-cleanup-incomplete' ||
      input.result.ownedTreeReaped === false ||
      input.result.recovery?.retryAfter === 'cleanup-verified' ||
      input.result.recovery?.kernel?.cleanup === 'unverified'
    ) {
      return { status: 'skipped' }
    }
    if (
      input.result.status !== 'failed' &&
      !(typeof input.result.exitCode === 'number' && input.result.exitCode !== 0)
    ) {
      return { status: 'skipped' }
    }
    if (this.options.isInteractiveAvailable && !this.options.isInteractiveAvailable()) {
      return { status: 'skipped' }
    }
    if (this.options.getPermissionPrompts?.(input.sessionId) === 'none') {
      return { status: 'skipped' }
    }

    const violation = await this.options.getFilesystemViolation?.({
      projectId: input.projectId,
      sessionId: input.sessionId,
      runId: input.runId ?? input.result.runId
    })
    const diagnostics = [input.result.stderr, input.result.stdout].map(stripSandboxViolationBlocks)
    const requestedPath =
      violation?.path ?? extractNotebookFolderAccessPath(diagnostics, this.platform)
    const fromDiagnostic = !violation
    if (
      !requestedPath ||
      validateLocalPath(requestedPath, this.platform) !== undefined ||
      isLocalPathRoot(requestedPath, this.platform)
    ) {
      return { status: 'skipped' }
    }

    const resolvedTarget = await resolveTargetFolder(
      requestedPath,
      violation?.directory !== undefined
        ? [`${violation.directory ? 'mkdir' : 'open'} ${requestedPath}`]
        : diagnostics
    )
    if (!resolvedTarget) return { status: 'skipped' }
    const { targetFolder, canonicalPath, missingFolder, requestedPathMissing } = resolvedTarget

    const [resolvedHome, resolvedConfigRoot, resolvedDataRoot, resolvedCwd] = await Promise.all([
      canonicalizeBestEffort(this.options.homePath()),
      canonicalizeBestEffort(this.options.configRoot),
      canonicalizeBestEffort(this.options.dataRoot),
      canonicalizeBestEffort(input.cwd)
    ])

    const candidateVerdict = validateGrantCandidate(targetFolder, resolvedHome, this.platform)
    if (!candidateVerdict.ok) return { status: 'skipped' }

    for (const forbidden of [resolvedConfigRoot, resolvedDataRoot]) {
      if (
        isLocalPathCoveredByRoot(targetFolder, forbidden, this.platform) ||
        isLocalPathCoveredByRoot(forbidden, targetFolder, this.platform)
      ) {
        return { status: 'skipped' }
      }
    }

    if (isLocalPathCoveredByRoot(targetFolder, resolvedCwd, this.platform)) {
      return { status: 'skipped' }
    }

    const grantedRoots = await this.options.getGrantedLocalRoots()
    const coveringRoots = grantedRoots.filter((root) =>
      isLocalPathCoveredByRoot(targetFolder, root.path, this.platform)
    )
    if (coveringRoots.some((root) => root.access === 'rw')) {
      return { status: 'skipped' }
    }
    const existingAccess: GrantedLocalRootAccess | undefined = coveringRoots.some(
      (root) => root.access === 'ro'
    )
      ? 'ro'
      : undefined

    if (this.isDeniedInTurn(input.sessionId, input.promptMessageId, targetFolder)) {
      return { status: 'skipped' }
    }

    const recommendedAccess: GrantedLocalRootAccess =
      existingAccess === 'ro' ||
      missingFolder ||
      requestedPathMissing ||
      (violation?.access
        ? violation.access === 'rw'
        : hasWriteIntentDiagnostic(
            diagnostics.map((text) => text.replaceAll(requestedPath, '/target'))
          ))
        ? 'rw'
        : 'ro'
    const sensitive =
      isSensitiveFolderPath(targetFolder, this.platform) ||
      isSensitiveFolderPath(canonicalPath, this.platform) ||
      isSensitiveFolderPath(requestedPath, this.platform)

    const runId = input.runId ?? input.result.runId
    const approval: NotebookFolderAccessApproval = {
      ...(fromDiagnostic ? { source: 'command-diagnostic' as const } : {}),
      requestedPath,
      targetFolder,
      missingFolder,
      ...(existingAccess ? { existingAccess } : {}),
      recommendedAccess,
      sensitive,
      runtime: 'bash',
      ...(runId ? { runId } : {})
    }

    const selected = await this.options
      .requestPermission({
        sessionId: input.sessionId,
        title: `Allow folder access to ${basename(targetFolder) || targetFolder}?`,
        rawInput: { notebookFolderAccess: approval },
        options: notebookFolderAccessApprovalOptions(approval),
        signal: input.signal,
        beforeRespond: async (optionId) => {
          if (optionId !== 'allow-rw' && optionId !== 'allow-ro') return
          // LocalFsService.grantRoot stops active notebooks when modifying an existing root
          // (e.g. ro -> rw). Newly added roots take effect on the next Shell retry because
          // executionOwner.executeShell reloads grantedRoots and ShellCellSession resets its
          // persistent sandboxed child whenever grantedRoots changes in launchContext.
          await this.options.grantRoot(
            {
              path: targetFolder,
              access: optionId === 'allow-rw' ? 'rw' : 'ro'
            },
            { createIfMissing: missingFolder }
          )
        }
      })
      .catch(() => undefined)

    if (selected === 'allow-rw' || selected === 'allow-ro') {
      this.clearDeniedInSession(input.sessionId, targetFolder)
      return {
        status: 'granted',
        path: targetFolder,
        access: selected === 'allow-rw' ? 'rw' : 'ro'
      }
    }
    if (selected === 'deny') {
      this.recordDeniedInTurn(input.sessionId, input.promptMessageId, targetFolder)
      return { status: 'denied', path: targetFolder }
    }
    return { status: 'skipped' }
  }
}
