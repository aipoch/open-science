import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'

import type { CodeBuddySite } from '../../shared/codebuddy-subscription'
import { candidateDirs, type OpencodeDetectDeps } from './opencode-detect'
import { CODEBUDDY_VERSION } from './codebuddy-install'

export type CodeBuddyDetectDeps = OpencodeDetectDeps & {
  probe: (
    candidate: string,
    site: CodeBuddySite | undefined,
    signal?: AbortSignal
  ) => Promise<boolean>
  managedRoot?: string
}
export type CodeBuddyDetectResult = { resolvedPath: string; version?: string }

// A saved path, PATH alias or symlink into the managed tree must never get
// a second chance under the external CLI contract.
async function managedCandidate(candidate: string, root: string): Promise<boolean> {
  const inside = (parent: string, file: string): boolean => {
    const relative = path.relative(parent, file)
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
  }
  if (inside(root, candidate)) return true
  const resolvedRoot = await realpath(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (!resolvedRoot) return false
  if (inside(resolvedRoot, await realpath(candidate))) return true
  const file = await stat(candidate, { bigint: true })
  if (file.nlink < 2n) return false
  const shim = await stat(
    path.join(root, 'bin', process.platform === 'win32' ? 'codebuddy.cmd' : 'codebuddy'),
    { bigint: true }
  )
  return file.ino === shim.ino && file.dev === shim.dev
}

export async function checkCodeBuddyCandidate(
  deps: CodeBuddyDetectDeps,
  candidate: string,
  site: CodeBuddySite | undefined,
  signal?: AbortSignal,
  includeVersion = false
): Promise<CodeBuddyDetectResult | undefined> {
  signal?.throwIfAborted()
  try {
    if (!(await deps.isExecutable(candidate))) return
    const managed = deps.managedRoot && (await managedCandidate(candidate, deps.managedRoot))
    signal?.throwIfAborted()
    if (!managed && !(await deps.probe(candidate, site, signal))) return
    signal?.throwIfAborted()
    const version =
      managed || includeVersion
        ? await deps.getVersion(candidate, signal).catch(() => undefined)
        : undefined
    if (managed && version !== CODEBUDDY_VERSION) return
    return { resolvedPath: candidate, version }
  } catch {
    // An unusable executable must not hide a later candidate.
    return undefined
  } finally {
    signal?.throwIfAborted()
  }
}

const binaryNames = (platform: NodeJS.Platform): string[] => {
  const commands = ['codebuddy', 'codebuddy-code', 'cbc']
  return platform === 'win32'
    ? commands.flatMap((command) => [`${command}.cmd`, `${command}.exe`, `${command}.bat`, command])
    : commands
}

export const detectCodeBuddy = async (
  deps: CodeBuddyDetectDeps,
  signal?: AbortSignal,
  options: { storedPath?: string; site?: CodeBuddySite; includeVersion?: boolean } = {}
): Promise<CodeBuddyDetectResult | undefined> => {
  signal?.throwIfAborted()
  const pathApi = deps.platform === 'win32' ? path.win32 : path.posix
  const check = (candidate: string): Promise<CodeBuddyDetectResult | undefined> =>
    checkCodeBuddyCandidate(deps, candidate, options.site, signal, options.includeVersion ?? true)
  if (options.storedPath) {
    const saved = await check(options.storedPath)
    if (saved) return saved
  }
  for await (const dir of candidateDirs(deps, signal)) {
    for (const name of binaryNames(deps.platform)) {
      const candidate = pathApi.join(dir, name)
      if (candidate === options.storedPath) continue
      const detected = await check(candidate)
      if (detected) return detected
    }
  }
  return undefined
}
