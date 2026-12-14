import { mkdtempSync } from 'node:fs'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

// Scratch directories embed the creating process's PID: `<prefix><pid>-XXXXXX`. A later process
// can then reap a crashed owner's scratch at startup and never reaps scratch whose owner (or the
// current process) is still running. Names created before PIDs were embedded end in mkdtemp's six
// random characters only; they are swept only when the caller opts into an age rule.
const ownedSuffix = /^([1-9]\d{0,9})-[A-Za-z0-9]{6}$/
const legacySuffix = /^[A-Za-z0-9]{6}$/

export const LEGACY_TEMPORARY_MAX_AGE_MS = 24 * 60 * 60 * 1000

export const createOwnedTemporaryDirectory = (parent: string, prefix: string): Promise<string> =>
  mkdtemp(join(parent, `${prefix}${process.pid}-`))

export const createOwnedTemporaryDirectorySync = (parent: string, prefix: string): string =>
  mkdtempSync(join(parent, `${prefix}${process.pid}-`))

// ESRCH is the only conclusive "dead" answer. EPERM and any other failure mean the PID exists or
// cannot be checked, so the scratch is preserved.
export const isOwnerProcessAlive = (pid: number): boolean => {
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export type OwnedTemporaryState =
  { kind: 'owned'; pid: number; alive: boolean } | { kind: 'legacy' } | { kind: 'foreign' }

// Longest prefix wins so `research-video-export-` is never parsed as a `research-video-` suffix.
export const classifyOwnedTemporary = (
  name: string,
  prefixes: readonly string[],
  isAlive: (pid: number) => boolean = isOwnerProcessAlive
): OwnedTemporaryState => {
  const prefix = [...prefixes]
    .sort((left, right) => right.length - left.length)
    .find((candidate) => name.startsWith(candidate))
  if (!prefix) return { kind: 'foreign' }
  const suffix = name.slice(prefix.length)
  const owned = ownedSuffix.exec(suffix)
  if (owned) {
    const pid = Number(owned[1])
    if (pid > 0x7fff_ffff) return { kind: 'foreign' }
    return { kind: 'owned', pid, alive: isAlive(pid) }
  }
  return legacySuffix.test(suffix) ? { kind: 'legacy' } : { kind: 'foreign' }
}

export type OwnedTemporarySweepOptions = {
  now?: number
  // Untagged names are left alone unless the caller can prove they are its own (for example an
  // `open-science-` prefix) and accepts this age rule.
  legacyMaxAgeMs?: number
  // Dead-owner scratch whose own mtime is newer than this is kept. Use it when a detached child of
  // the dead owner may briefly outlive it.
  ownedMinimumAgeMs?: number
  retain?: (path: string) => boolean
  isAlive?: (pid: number) => boolean
}

// Removes scratch whose owner PID is dead; returns the removed paths. Failures are ignored: a
// racing operation or an unreadable entry must not block the caller.
export async function sweepOwnedTemporaryDirectories(
  root: string,
  prefixes: readonly string[],
  options: OwnedTemporarySweepOptions = {}
): Promise<string[]> {
  const now = options.now ?? Date.now()
  const removed: string[] = []
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const state = classifyOwnedTemporary(entry.name, prefixes, options.isAlive)
    if (state.kind === 'foreign' || (state.kind === 'owned' && state.alive)) continue
    const minimumAge =
      state.kind === 'legacy' ? options.legacyMaxAgeMs : (options.ownedMinimumAgeMs ?? 0)
    if (minimumAge === undefined) continue
    const path = join(root, entry.name)
    if (options.retain?.(path)) continue
    try {
      if (minimumAge > 0 && (await stat(path)).mtimeMs > now - minimumAge) continue
      await rm(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 })
      removed.push(path)
    } catch {
      // Retried at the next sweep.
    }
  }
  return removed
}

// Scratch created directly under os.tmpdir(). Creators import their prefix from here so the
// startup sweep and the creator cannot drift apart. `research-video-` is created by
// @aipoch/research-film's generator, which embeds the PID the same way.
export const OS_TEMPORARY_PREFIXES = {
  projectExport: 'open-science-project-export-',
  linkedReadOnly: 'open-science-linked-ro-',
  acpTurn: 'open-science-acp-turn-',
  kernelFigures: 'open-science-kernel-figs-',
  researchVideoExport: 'research-video-export-',
  filmEncode: 'film-encode-',
  researchVideoGeneration: 'research-video-',
  computeImport: 'cs-import-',
  teamCase: 'open-science-team-case-'
} as const

const osTemporaryPrefixes = Object.values(OS_TEMPORARY_PREFIXES)

// Every host shares os.tmpdir(), so only PID liveness decides. Untagged names are aged out only
// for the `open-science-` prefixes; generic names such as `film-encode-` may belong to anyone.
export async function sweepOsTemporaryScratch(
  root: string,
  options: Omit<OwnedTemporarySweepOptions, 'legacyMaxAgeMs'> = {}
): Promise<string[]> {
  const removed = await sweepOwnedTemporaryDirectories(root, osTemporaryPrefixes, options)
  const legacy = await sweepOwnedTemporaryDirectories(
    root,
    osTemporaryPrefixes.filter((prefix) => prefix.startsWith('open-science-')),
    { ...options, legacyMaxAgeMs: LEGACY_TEMPORARY_MAX_AGE_MS, isAlive: () => true }
  )
  return [...removed, ...legacy]
}
