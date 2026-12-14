import { randomUUID } from 'node:crypto'
import { lstat, readFile, readdir, rm, rmdir } from 'node:fs/promises'
import { join } from 'node:path'

// Disposable reproduction attempts live under the OS temporary directory and can hold a complete
// restored Conda environment. A crash skips their normal removal, so the marker records which process
// instance owns the attempt and a later owner can reclaim attempts whose owner is provably gone.
export const REPRODUCTION_ATTEMPT_PREFIX = 'open-science-reproduction-'
export const REPRODUCTION_ATTEMPT_MARKER = '.open-science-reproduction-attempt'

// Distinguishes this process from an earlier one that had the same pid.
const OWNER_INSTANCE_ID = randomUUID()
const MAX_MARKER_BYTES = 1024
// Markers written before owner identity existed contain only a random UUID. They prove the directory
// is a reproduction attempt but not whether its owner is alive, so only a long-abandoned one is removed.
const LEGACY_MARKER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
export const LEGACY_REPRODUCTION_ATTEMPT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

type AttemptOwner = { pid: number; instanceId: string }

export const reproductionAttemptPrefix = (pid: number = process.pid): string =>
  `${REPRODUCTION_ATTEMPT_PREFIX}${pid}-`

export const createReproductionAttemptMarker = (): string =>
  JSON.stringify({
    version: 1,
    token: randomUUID(),
    pid: process.pid,
    instanceId: OWNER_INSTANCE_ID,
    createdAt: Date.now()
  })

const parseMarker = (content: string): AttemptOwner | 'legacy' | undefined => {
  if (LEGACY_MARKER.test(content)) return 'legacy'
  try {
    const parsed = JSON.parse(content) as Partial<AttemptOwner> & { version?: unknown }
    if (
      parsed.version === 1 &&
      Number.isSafeInteger(parsed.pid) &&
      (parsed.pid as number) > 0 &&
      typeof parsed.instanceId === 'string' &&
      parsed.instanceId.length > 0
    ) {
      return { pid: parsed.pid as number, instanceId: parsed.instanceId }
    }
  } catch {
    // Unknown marker content never authorizes removal.
  }
  return undefined
}

// Only ESRCH proves the owner is gone. EPERM means a process exists that we may not signal; any other
// failure is not proof either. A reused pid keeps the attempt until that process exits too.
const defaultIsProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export type ReproductionAttemptSweepOptions = {
  isProcessAlive?: (pid: number) => boolean
  now?: () => number
  pid?: number
  instanceId?: string
}

// Removes abandoned attempts directly under `parent`. Only real directories named like attempts whose
// regular-file marker proves both ownership and a dead owner are touched; markerless or unknown
// directories are always kept. Contents go first and the marker last, so an interrupted or partially
// failed removal (for example a Windows sharing violation) still carries its proof for the next sweep.
export const sweepAbandonedReproductionAttempts = async (
  parent: string,
  options: ReproductionAttemptSweepOptions = {}
): Promise<number> => {
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive
  const now = options.now ?? Date.now
  const currentPid = options.pid ?? process.pid
  const instanceId = options.instanceId ?? OWNER_INSTANCE_ID
  const entries = await readdir(parent, { withFileTypes: true }).catch(() => [])
  let removed = 0
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(REPRODUCTION_ATTEMPT_PREFIX)) continue
    const root = join(parent, entry.name)
    const markerPath = join(root, REPRODUCTION_ATTEMPT_MARKER)
    try {
      const marker = await lstat(markerPath)
      if (!marker.isFile() || marker.size > MAX_MARKER_BYTES) continue
      const content = await readFile(markerPath, 'utf8')
      const owner = parseMarker(content.trim())
      if (!owner) continue
      const abandoned =
        owner === 'legacy'
          ? now() - marker.mtimeMs > LEGACY_REPRODUCTION_ATTEMPT_MAX_AGE_MS
          : owner.pid === currentPid
            ? owner.instanceId !== instanceId
            : !isProcessAlive(owner.pid)
      if (!abandoned) continue
      for (const child of await readdir(root)) {
        if (child === REPRODUCTION_ATTEMPT_MARKER) continue
        await rm(join(root, child), {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 100
        })
      }
      if ((await readFile(markerPath, 'utf8')) !== content) continue
      await rm(markerPath, { force: true })
      await rmdir(root)
      removed += 1
    } catch {
      // Best-effort: keep whatever remains (with its marker when possible) for a later sweep.
    }
  }
  return removed
}
