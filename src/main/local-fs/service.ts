import { desktopShellInteraction } from '../desktop-interaction'
import { runtimeMetadata } from '../runtime-metadata'
import { hostname, userInfo } from 'node:os'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { ArtifactPreviewResult, ReadArtifactPreviewRequest } from '../../shared/artifacts'
import type {
  GrantLocalRootRequest,
  GrantedLocalRoot,
  GrantedLocalRootAccess,
  LocalDirEntry,
  LocalDirListing,
  LocalDrive,
  LocalRoots,
  RemoveGrantedLocalRootRequest,
  SetGrantedLocalRootAccessRequest
} from '../../shared/local-fs'
import {
  LOCAL_DIR_ENTRY_CAP,
  sortLocalEntries,
  validateGrantCandidate,
  validateLocalPath
} from '../../shared/local-fs'
import { readBoundedManagedFilePreview } from '../managed-file-preview'
import { isWindowsPlatform, listWindowsDrives } from './windows-drive-listing'

const LOCAL_DIR_STAT_CONCURRENCY = 16

// The slice of the granted-roots repository the feature persists through. Structural so tests can
// inject an in-memory store; production wires the SQLite-backed GrantedLocalRootsRepository.
export type GrantedLocalRootsStore = {
  list: () => Promise<GrantedLocalRoot[]>
  // Insert-or-update-by-path: re-granting an already granted path updates its access while keeping
  // the existing id. Returns the stored row.
  upsertByPath: (root: GrantedLocalRoot) => Promise<GrantedLocalRoot>
  setAccess: (id: string, access: GrantedLocalRootAccess) => Promise<void>
  remove: (id: string) => Promise<void>
}

export type PreflightGrantedLocalRoot = (
  path: string,
  access: GrantedLocalRootAccess,
  requestedPath?: string
) => Promise<void>

type PolicyChangeShutdownResult = { reaped: boolean }

// Builds a user-facing machine name from the OS hostname (stripping a trailing ".local" that macOS
// appends) with a possessive owner prefix when the login name is available — e.g. "roxi's MacBook".
const buildMachineName = (): string => {
  const raw = hostname().replace(/\.local$/i, '')
  let owner = ''
  try {
    owner = userInfo().username
  } catch {
    // userInfo() throws when there is no OS user record (e.g. some CI); fall back to the bare host.
  }
  return owner ? `${owner}'s ${raw}` : raw
}

// Throws a tagged error when the path fails the shared validation (non-absolute / control chars).
const assertValidLocalPath = (path: string): void => {
  const problem = validateLocalPath(path, process.platform)
  if (problem === 'not_absolute') throw new Error('Local path must be absolute.')
  if (problem === 'control_chars') throw new Error('Local path contains invalid characters.')
}

// Guard against crafted renderer payloads: only the two declared access levels are persisted.
const assertValidAccess = (access: GrantedLocalRootAccess): void => {
  if (access !== 'ro' && access !== 'rw') throw new Error('Grant access must be "ro" or "rw".')
}

// Use the same canonical target for review and persistence. A missing drive or
// unavailable share may return ENOENT even for its root, which has no parent.
export async function resolveGrantDirectory(
  path: string,
  signal?: AbortSignal
): Promise<{ path: string; createDirectory: boolean }> {
  assertValidLocalPath(path)
  const missing: string[] = []
  let ancestor = resolve(path)
  while (true) {
    signal?.throwIfAborted()
    try {
      const canonical = await realpath(ancestor)
      return { path: join(canonical, ...missing), createDirectory: missing.length > 0 }
    } catch (error) {
      const parent = dirname(ancestor)
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === ancestor) throw error
      missing.unshift(basename(ancestor))
      ancestor = parent
    }
  }
}

// Service for browsing and previewing arbitrary local files. Unlike the artifact/upload readers,
// this deliberately does NOT confine paths to a storage root: the feature's contract is
// "Home start, full-disk navigable". Path validation rejects only malformed input; sensitive-file
// warnings are surfaced in the renderer (see isSensitiveLocalPath).
export class LocalFsService {
  private grantedRootsMutation: Promise<void> = Promise.resolve()

  // The granted-roots store is optional so existing call sites/tests that only browse keep working;
  // granted-root operations fail loudly when persistence is not wired.
  constructor(
    private readonly grantedRootsStore?: GrantedLocalRootsStore,
    private readonly beforeGrantedRootsChange: () => Promise<PolicyChangeShutdownResult | void> = async () =>
      undefined,
    private readonly preflightGrantedRoot: PreflightGrantedLocalRoot = async () => undefined
  ) {}

  // Keep the existence check and write atomic with respect to other service mutations.
  // A concurrent re-grant must not turn the add-only path into an unchecked downgrade.
  private changeGrantedRoots(
    operation: () => Promise<GrantedLocalRoot[]>
  ): Promise<GrantedLocalRoot[]> {
    const result = this.grantedRootsMutation.then(operation)
    this.grantedRootsMutation = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  private async ensureGrantedRootsChangeAllowed(): Promise<void> {
    const result = await this.beforeGrantedRootsChange()
    if (result && !result.reaped) {
      throw new Error(
        'Notebook cleanup is incomplete; folder access changes are unavailable until cleanup is verified.'
      )
    }
  }

  // Absolute paths for the browser's initial location and "Go to → Home".
  getRoots(): LocalRoots {
    return { home: runtimeMetadata().homePath, machineName: buildMachineName() }
  }

  // Mounted drives/volumes for the browsers' drive switchers. Windows probes mounted drive letters;
  // darwin lists /Volumes; other POSIX checks conventional mount parents.
  async listDrives(): Promise<LocalDrive[]> {
    if (isWindowsPlatform(process.platform)) return listWindowsDrives()
    if (process.platform === 'darwin') {
      const volumes = await this.listMountEntries('/Volumes')
      // The boot volume appears in /Volumes as a symlink to /. Label the root entry with the
      // boot volume's name ("/" alone tells the user nothing) and drop the duplicate, so the
      // switcher shows one entry per volume.
      let bootLabel = '/'
      const rest: LocalDrive[] = []
      for (const volume of volumes) {
        try {
          if ((await realpath(volume.path)) === '/') {
            bootLabel = volume.label
            continue
          }
        } catch {
          // Unresolvable symlink: keep it as its own entry rather than dropping a volume.
        }
        rest.push(volume)
      }
      return [{ path: '/', label: bootLabel }, ...rest]
    }
    let username = ''
    try {
      username = userInfo().username
    } catch {
      // No OS user record (some CI): skip the per-user mount parents, keep /mnt.
    }
    const parents = [...(username ? [`/media/${username}`, `/run/media/${username}`] : []), '/mnt']
    const mounted = await Promise.all(parents.map((parent) => this.listMountEntries(parent)))
    return [{ path: '/', label: '/' }, ...mounted.flat()]
  }

  // Directory entries of a mount-point parent as drives; an unreadable or missing parent (the
  // common case — most machines have no /mnt mounts) simply contributes nothing. Symlinks count:
  // macOS represents the boot volume in /Volumes as a symlink.
  private async listMountEntries(parent: string): Promise<LocalDrive[]> {
    try {
      const dirents = await readdir(parent, { withFileTypes: true })
      return dirents
        .filter((dirent) => dirent.isDirectory() || dirent.isSymbolicLink())
        .map((dirent) => ({ path: posix.join(parent, dirent.name), label: dirent.name }))
    } catch {
      return []
    }
  }

  private requireGrantedRootsStore(): GrantedLocalRootsStore {
    if (!this.grantedRootsStore) throw new Error('Granted local roots store is not configured.')
    return this.grantedRootsStore
  }

  // Returns the folders the user has granted the app access to.
  async listGrantedRoots(): Promise<GrantedLocalRoot[]> {
    return this.requireGrantedRootsStore().list()
  }

  // Grants a folder (or updates its access when already granted) and returns the updated list.
  // The candidate is canonicalized with realpath before validation and storage, so the recorded
  // path is the same form the linked-folder resolver later confines against.
  async grantRoot(
    request: GrantLocalRootRequest,
    recovery?: { additiveOnly: true; expectedPath: string; signal: AbortSignal }
  ): Promise<GrantedLocalRoot[]> {
    const store = this.requireGrantedRootsStore()
    recovery?.signal.throwIfAborted()
    if (recovery && request.access !== 'rw')
      throw new Error('Recovery may only add read/write access.')
    assertValidAccess(request.access)
    assertValidLocalPath(request.path)
    if (request.createDirectory !== undefined && typeof request.createDirectory !== 'boolean')
      throw new Error('createDirectory must be a boolean.')
    if (request.createDirectory) {
      if (request.access !== 'rw') throw new Error('Creating a folder requires read/write access.')
      const { path: candidate } = await resolveGrantDirectory(request.path, recovery?.signal)
      if (recovery && candidate !== recovery.expectedPath)
        throw new Error('Folder path changed. Review a new authorization request.')
      const home = await realpath(this.getRoots().home)
      if (!validateGrantCandidate(candidate, home, process.platform).ok)
        throw new Error('A home folder or filesystem root cannot be created and granted.')
      await this.preflightGrantedRoot(candidate, request.access, request.path)
      // User-created folders and CLI credentials belong to the user, including after revocation.
      recovery?.signal.throwIfAborted()
      // Preflight may wait on OS policy. Recheck the ancestor before creating
      // anything in case the path was redirected while approval was pending.
      if ((await resolveGrantDirectory(request.path, recovery?.signal)).path !== candidate)
        throw new Error('Folder path changed. Review a new authorization request.')
      recovery?.signal.throwIfAborted()
      await mkdir(candidate, { recursive: true, mode: 0o700 })
      if ((await realpath(request.path)) !== candidate)
        throw new Error('Folder path changed during creation. Review the path and retry.')
    }
    const resolvedPath = await realpath(request.path)
    if (recovery && resolvedPath !== recovery.expectedPath)
      throw new Error('Folder path changed. Review a new authorization request.')
    // Home must be canonicalized too: runtimeMetadata().homePath may sit behind a symlink (/var on
    // macOS, /home mounts on some Linux setups), and comparing the realpath'd candidate against
    // the verbatim string would fail the is-home check.
    const resolvedHome = await realpath(this.getRoots().home)
    const verdict = validateGrantCandidate(resolvedPath, resolvedHome, process.platform)
    if (!verdict.ok) {
      if (verdict.reason === 'is-home')
        throw new Error('The home folder is already browsable; it cannot be granted.')
      if (verdict.reason === 'is-root')
        throw new Error('A filesystem root cannot be granted as a folder.')
      throw new Error('Local path must be absolute.')
    }
    if (!(await stat(resolvedPath)).isDirectory()) throw new Error('Grant path is not a directory.')
    await this.preflightGrantedRoot(resolvedPath, request.access, request.path)
    return this.changeGrantedRoots(async () => {
      const roots = await store.list()
      recovery?.signal.throwIfAborted()
      if (recovery && (await realpath(request.path)) !== recovery.expectedPath)
        throw new Error('Folder path changed. Review a new authorization request.')
      recovery?.signal.throwIfAborted()
      // A shell retry rebuilds its sandbox from the new snapshot. Additive grants must not
      // cancel the very execution waiting for permission; reductions retain verified shutdown.
      if (!recovery && roots.some((root) => root.path === resolvedPath))
        await this.ensureGrantedRootsChangeAllowed()
      recovery?.signal.throwIfAborted()
      // Recovery only adds authority; ordinary existing-path changes retain verified cleanup.
      await store.upsertByPath({
        id: randomUUID(),
        path: resolvedPath,
        name: basename(resolvedPath),
        access: request.access
      })
      return store.list()
    })
  }

  // Changes the access level of one granted root and returns the updated list.
  async setGrantedRootAccess(
    request: SetGrantedLocalRootAccessRequest
  ): Promise<GrantedLocalRoot[]> {
    const store = this.requireGrantedRootsStore()
    assertValidAccess(request.access)
    return this.changeGrantedRoots(async () => {
      const roots = await store.list()
      const root = roots.find((entry) => entry.id === request.id)
      if (!root) throw new Error(`Unknown granted root: ${request.id}`)
      await this.preflightGrantedRoot(root.path, request.access)
      await this.ensureGrantedRootsChangeAllowed()
      await store.setAccess(request.id, request.access)
      return store.list()
    })
  }

  // Revokes one granted root and returns the updated list.
  async removeGrantedRoot(request: RemoveGrantedLocalRootRequest): Promise<GrantedLocalRoot[]> {
    const store = this.requireGrantedRootsStore()
    return this.changeGrantedRoots(async () => {
      await this.ensureGrantedRootsChangeAllowed()
      await store.remove(request.id)
      return store.list()
    })
  }

  // Lists one directory. Resolves symlinks/.. via realpath, sorts dirs-first, caps entry count.
  async listDir(path: string): Promise<LocalDirListing> {
    assertValidLocalPath(path)
    const resolvedPath = await realpath(path)
    const dirents = await readdir(resolvedPath, { withFileTypes: true })
    const truncated = dirents.length > LOCAL_DIR_ENTRY_CAP
    // readdir order is filesystem-dependent. Sort the inexpensive Dirent metadata before applying
    // the cap so repeated listings select the same visible subset. Keep symlinks ahead of ordinary
    // files so directory targets remain eligible, then resolve only the selected entries below.
    dirents.sort((a, b) => {
      const aRank = a.isDirectory() ? 0 : a.isSymbolicLink() ? 1 : 2
      const bRank = b.isDirectory() ? 0 : b.isSymbolicLink() ? 1 : 2
      if (aRank !== bRank) return aRank - bRank
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    })
    const capped = truncated ? dirents.slice(0, LOCAL_DIR_ENTRY_CAP) : dirents

    const entries: LocalDirEntry[] = []
    for (let offset = 0; offset < capped.length; offset += LOCAL_DIR_STAT_CONCURRENCY) {
      const batch = await Promise.all(
        capped.slice(offset, offset + LOCAL_DIR_STAT_CONCURRENCY).map(async (dirent) => {
          const isDirectory = dirent.isDirectory()
          // Stat each entry for size/mtime; skip entries that vanish or deny access mid-listing so
          // one unreadable file never fails the whole directory.
          try {
            const entryStat = await stat(join(resolvedPath, dirent.name))
            return {
              name: dirent.name,
              isDirectory: isDirectory || entryStat.isDirectory(),
              size: entryStat.isDirectory() ? 0 : entryStat.size,
              mtimeMs: Math.round(entryStat.mtimeMs)
            }
          } catch {
            return { name: dirent.name, isDirectory, size: 0, mtimeMs: 0 }
          }
        })
      )
      entries.push(...batch)
    }

    return { entries: sortLocalEntries(entries), truncated, resolvedPath }
  }

  // Validates + canonicalizes an absolute file path, asserting it is a regular file. Shared by the
  // bounded preview reader and the streaming managed-preview resolver (binary renderers).
  async resolveFilePath(request: { path: string }): Promise<string> {
    assertValidLocalPath(request.path)
    const resolvedPath = await realpath(request.path)
    const fileStat = await stat(resolvedPath)
    if (!fileStat.isFile()) throw new Error('Local preview path is not a file.')
    return resolvedPath
  }

  // Reads a bounded preview of one local file, reusing the shared bounded reader.
  async readPreview(request: ReadArtifactPreviewRequest): Promise<ArtifactPreviewResult> {
    const resolvedPath = await this.resolveFilePath(request)
    return readBoundedManagedFilePreview(resolvedPath, request, 'Invalid local preview encoding.')
  }

  // Reveals a file in the OS file manager (Finder / Explorer).
  async revealInFolder(path: string): Promise<void> {
    assertValidLocalPath(path)
    await desktopShellInteraction().revealPath(path)
  }

  // Opens a file with the OS default application. Returns the shell error string, or '' on success.
  async openPath(path: string): Promise<string> {
    assertValidLocalPath(path)
    return desktopShellInteraction().openPath(path)
  }

  // Opens a local file URL through the system's default browser.
  async openInBrowser(path: string): Promise<void> {
    assertValidLocalPath(path)
    await desktopShellInteraction().openExternal(pathToFileURL(path).href)
  }
}
