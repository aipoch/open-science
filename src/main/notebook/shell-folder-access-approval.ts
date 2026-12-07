import { lstat, realpath, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'

import {
  isLocalPathCoveredByRoot,
  localPathLookupKey,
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

const EXTENSIONLESS_FILENAMES = new Set([
  'credentials',
  'config',
  'token',
  '.netrc',
  '.npmrc',
  '.pgpass',
  '.htpasswd',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519'
])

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

const isMkdirDiagnosticForPath = (diagnostics: readonly string[], targetPath: string): boolean => {
  const base = basename(targetPath)
  for (const text of diagnostics) {
    for (const line of text.split(/\r?\n/)) {
      if (!/\bmkdir\b/i.test(line)) continue
      if (line.includes(targetPath) || (base && line.includes(base))) return true
      // Also match JSON-escaped Windows backslashes inside diagnostic lines.
      if (line.includes(targetPath.replaceAll('\\', '\\\\'))) return true
    }
  }
  return false
}

const looksLikeFilePath = (targetPath: string, diagnostics: readonly string[]): boolean => {
  if (isMkdirDiagnosticForPath(diagnostics, targetPath)) return false
  const base = basename(targetPath)
  const lower = base.toLowerCase()
  if (EXTENSIONLESS_FILENAMES.has(lower)) return true
  if (lower.startsWith('.env') && lower.length > 4) return true
  const ext = extname(base)
  if (!ext) return false
  // A leading-dot folder name such as ".config" or ".helixlife" has extname === '' in Node,
  // and ".foo.bar" with extname still treats multiple-dot names as files.
  return !(base.startsWith('.') && base.indexOf('.', 1) === -1)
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
  { targetFolder: string; missingFolder: boolean; requestedPathMissing: boolean } | undefined
> => {
  let entryStats: Awaited<ReturnType<typeof lstat>> | undefined
  try {
    entryStats = await lstat(requestedPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
  }

  if (entryStats) {
    if (entryStats.isSymbolicLink()) {
      try {
        await realpath(requestedPath)
      } catch {
        return undefined
      }
    }
    try {
      const stats = await stat(requestedPath)
      if (stats.isDirectory()) {
        return {
          targetFolder: await realpath(requestedPath),
          missingFolder: false,
          requestedPathMissing: false
        }
      }
      if (stats.isFile()) {
        return {
          targetFolder: await realpath(dirname(requestedPath)),
          missingFolder: false,
          requestedPathMissing: false
        }
      }
      return undefined
    } catch {
      return undefined
    }
  }

  const candidateFolder = looksLikeFilePath(requestedPath, diagnostics)
    ? dirname(requestedPath)
    : requestedPath
  const resolved = await resolveMissingFolderTarget(candidateFolder)
  if (!resolved) return undefined
  return { ...resolved, requestedPathMissing: true }
}

export class ShellFolderAccessApprovalOwner {
  private readonly deniedByTurn = new Map<string, Set<string>>()

  constructor(private readonly options: ShellFolderAccessApprovalOwnerOptions) {}

  private get platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform
  }

  private turnKey(sessionId: string, promptMessageId?: string): string {
    return `${sessionId}\0${promptMessageId ?? 'default'}`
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
    return this.deniedByTurn.get(key)?.has(this.normalizePathKey(folder)) ?? false
  }

  private recordDeniedInTurn(
    sessionId: string,
    promptMessageId: string | undefined,
    folder: string
  ): void {
    const key = this.turnKey(sessionId, promptMessageId)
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

    const diagnostics = [input.result.stderr, input.result.stdout]
    const requestedPath = extractNotebookFolderAccessPath(diagnostics, this.platform)
    if (!requestedPath) return { status: 'skipped' }

    const resolvedTarget = await resolveTargetFolder(requestedPath, diagnostics)
    if (!resolvedTarget) return { status: 'skipped' }
    const { targetFolder, missingFolder, requestedPathMissing } = resolvedTarget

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
      hasWriteIntentDiagnostic(diagnostics)
        ? 'rw'
        : 'ro'
    const sensitive =
      isSensitiveFolderPath(targetFolder, this.platform) ||
      isSensitiveFolderPath(requestedPath, this.platform)

    const runId = input.runId ?? input.result.runId
    const approval: NotebookFolderAccessApproval = {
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
