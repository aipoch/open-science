import { desktopShellInteraction } from '../desktop-interaction'
import { runtimeMetadata } from '../runtime-metadata'
import { hostname, userInfo } from 'node:os'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { ArtifactPreviewResult, ReadArtifactPreviewRequest } from '../../shared/artifacts'
import type {
  FolderGrantSnapshot,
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
  FOLDER_ACCESS_CHANGED,
  isSameOrInsideLocalDirectory,
  LOCAL_DIR_ENTRY_CAP,
  localDirectoryContains,
  sameLocalDirectory,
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
  upsertByPath: (root: GrantedLocalRoot, signal?: AbortSignal) => Promise<GrantedLocalRoot>
  setAccess: (id: string, access: GrantedLocalRootAccess, signal?: AbortSignal) => Promise<void>
  remove: (id: string) => Promise<void>
}

export type PreflightGrantedLocalRootOptions = {
  signal?: AbortSignal
  scope?: 'target' | 'tree'
}

export type PreflightGrantedLocalRoot = (
  path: string,
  access: GrantedLocalRootAccess,
  requestedPath?: string,
  options?: PreflightGrantedLocalRootOptions
) => Promise<void>

export type ProtectedAppRoots = {
  configRoot?: string
  dataRoot?: string
}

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

const checkFolderGrant = (
  current: GrantedLocalRoot | undefined,
  expected: FolderGrantSnapshot | null | undefined,
  target?: GrantedLocalRootAccess
): void => {
  if (expected === undefined) return
  if (expected === null) {
    if (current && current.access !== target) throw new Error(FOLDER_ACCESS_CHANGED)
    return
  }
  if (
    !current ||
    current.id !== expected.id ||
    !sameLocalDirectory(current.path, expected.path, process.platform) ||
    (current.access !== expected.access && current.access !== target)
  ) {
    throw new Error(FOLDER_ACCESS_CHANGED)
  }
}

// Use the same canonical target for review and persistence. A missing drive or
// unavailable share may return ENOENT even for its root, which has no parent.
export async function resolveGrantDirectory(
  path: string,
  signal?: AbortSignal
): Promise<{
  path: string
  createDirectory: boolean
  existingAncestor: string
  missingSegments: string[]
}> {
  assertValidLocalPath(path)
  signal?.throwIfAborted()
  if (path.split(/[\\/]/).includes('..')) {
    try {
      const canonical = await realpath(path)
      signal?.throwIfAborted()
      if (!(await lstat(canonical)).isDirectory()) {
        throw new Error('Grant path is not a directory.')
      }
      return {
        path: canonical,
        createDirectory: false,
        existingAncestor: canonical,
        missingSegments: []
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('Folder path cannot contain parent traversal segments.')
      }
      throw error
    }
  }
  const missing: string[] = []
  let ancestor = resolve(path)
  while (true) {
    signal?.throwIfAborted()
    try {
      const canonical = await realpath(ancestor)
      signal?.throwIfAborted()
      if (!(await lstat(canonical)).isDirectory()) {
        throw new Error(
          missing.length > 0
            ? 'Folder path parent is not a directory.'
            : 'Grant path is not a directory.'
        )
      }
      return {
        path: join(canonical, ...missing),
        createDirectory: missing.length > 0,
        existingAncestor: canonical,
        missingSegments: missing
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      try {
        if ((await lstat(ancestor)).isSymbolicLink()) {
          throw new Error('Folder path cannot follow a broken symbolic link.')
        }
      } catch (lstatError) {
        if ((lstatError as NodeJS.ErrnoException).code !== 'ENOENT') throw lstatError
      }
      const parent = dirname(ancestor)
      if (parent === ancestor) throw error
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
  private readonly restrictions = new Set<{ path: string }>()

  // The granted-roots store is optional so existing call sites/tests that only browse keep working;
  // granted-root operations fail loudly when persistence is not wired.
  constructor(
    private readonly grantedRootsStore?: GrantedLocalRootsStore,
    private readonly restrictFolderWrites: (path: string) => Promise<void> = async () => undefined,
    private readonly preflightGrantedRoot: PreflightGrantedLocalRoot = async () => undefined,
    private readonly writeRestriction?: (path: string) => GrantedLocalRoot['writeRestriction'],
    private readonly describeAccess?: (roots: GrantedLocalRoot[]) => Promise<GrantedLocalRoot[]>,
    private readonly getProtectedAppRoots: () => ProtectedAppRoots = () => ({})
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
    return result.then((roots) => this.describeAccess?.(roots) ?? roots)
  }

  // Absolute paths for the browser's initial location and "Go to → Home".
  getRoots(): LocalRoots {
    return { home: runtimeMetadata().homePath, machineName: buildMachineName() }
  }

  // Mounted drives/volumes for the browsers' drive switchers. Windows lists assigned drive letters;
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
    const roots = await this.grantSnapshot()
    return this.describeAccess?.(roots) ?? roots
  }

  private async grantSnapshot(): Promise<GrantedLocalRoot[]> {
    const roots = await this.requireGrantedRootsStore().list()
    return roots.map((root) => {
      if (root.access !== 'ro' && !this.restrictions.size) return root
      const writeRestriction = this.writeRestriction?.(root.path)
      // A parent downgrade can trigger another attempt to restrict its read-only children.
      if (
        writeRestriction?.unverifiedSessionIds.length &&
        [...this.restrictions.values()].some((pending) =>
          localDirectoryContains(pending.path, root.path, process.platform)
        )
      ) {
        return { ...root, writeRestriction: { ...writeRestriction, pending: true } }
      }
      return root.access === 'ro' && writeRestriction ? { ...root, writeRestriction } : root
    })
  }

  private async assertProtectedAppRootsAllowed(
    candidate: string,
    access: GrantedLocalRootAccess,
    recovery?: boolean
  ): Promise<void> {
    const { configRoot, dataRoot } = this.getProtectedAppRoots()
    const canonicalize = async (raw: string): Promise<string> => {
      try {
        return await realpath(raw)
      } catch {
        return resolve(raw)
      }
    }
    if (configRoot) {
      const canonicalConfig = await canonicalize(configRoot)
      if (isSameOrInsideLocalDirectory(candidate, canonicalConfig, process.platform)) {
        throw new Error('Application configuration folders cannot be granted.')
      }
      if (
        access === 'rw' &&
        isSameOrInsideLocalDirectory(canonicalConfig, candidate, process.platform)
      ) {
        throw new Error(
          'A folder containing application configuration cannot be granted read/write access.'
        )
      }
    }
    if (dataRoot) {
      const canonicalData = await canonicalize(dataRoot)
      if (
        isSameOrInsideLocalDirectory(candidate, canonicalData, process.platform) &&
        isSameOrInsideLocalDirectory(canonicalData, candidate, process.platform)
      ) {
        throw new Error('Application data folders cannot be granted.')
      }
      if (
        (access === 'rw' || recovery) &&
        (isSameOrInsideLocalDirectory(candidate, canonicalData, process.platform) ||
          isSameOrInsideLocalDirectory(canonicalData, candidate, process.platform))
      ) {
        throw new Error('Application data folders cannot be granted read/write access.')
      }
    }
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
    if (request.createDirectory && request.access !== 'rw') {
      throw new Error('Creating a folder requires read/write access.')
    }

    const runPreflight = (
      targetPath: string,
      access: GrantedLocalRootAccess,
      requestedPath: string,
      scope?: 'target' | 'tree'
    ): Promise<void> => {
      const options: PreflightGrantedLocalRootOptions = {
        ...(recovery?.signal ? { signal: recovery.signal } : {}),
        ...(scope ? { scope } : {})
      }
      return recovery?.signal || scope
        ? this.preflightGrantedRoot(targetPath, access, requestedPath, options)
        : this.preflightGrantedRoot(targetPath, access, requestedPath)
    }

    const target = request.createDirectory
      ? await resolveGrantDirectory(request.path, recovery?.signal)
      : (() => undefined)()

    const resolvedCandidate = target ? target.path : await realpath(request.path)
    if (recovery && resolvedCandidate !== recovery.expectedPath)
      throw new Error('Folder path changed. Review a new authorization request.')

    // Home must be canonicalized too: runtimeMetadata().homePath may sit behind a symlink (/var on
    // macOS, /home mounts on some Linux setups), and comparing the realpath'd candidate against
    // the verbatim string would fail the is-home check.
    const resolvedHome = await realpath(this.getRoots().home)
    const verdict = validateGrantCandidate(resolvedCandidate, resolvedHome, process.platform)
    if (!verdict.ok) {
      if (request.createDirectory)
        throw new Error('A home folder or filesystem root cannot be created and granted.')
      if (verdict.reason === 'is-home')
        throw new Error('The home folder is already browsable; it cannot be granted.')
      if (verdict.reason === 'is-root')
        throw new Error('A filesystem root cannot be granted as a folder.')
      throw new Error('Local path must be absolute.')
    }
    await this.assertProtectedAppRootsAllowed(resolvedCandidate, request.access, Boolean(recovery))

    const findExisting = async (): Promise<GrantedLocalRoot | undefined> => {
      const roots = await store.list()
      const existing = roots.find((root) =>
        sameLocalDirectory(root.path, resolvedCandidate, process.platform)
      )
      checkFolderGrant(existing, request.expected, request.access)
      return existing
    }

    if (target?.createDirectory) {
      await findExisting()
      // Preflight only the existing ancestor target before creating directories so Windows ACL
      // inspection never walks an entire parent tree (e.g., home), then validate target.path below.
      await runPreflight(target.existingAncestor, request.access, target.existingAncestor, 'target')
      recovery?.signal.throwIfAborted()
      // Preflight may wait on OS policy. Recheck the ancestor before acquiring the mutation lock
      // in case the path was redirected while approval was pending.
      if ((await resolveGrantDirectory(request.path, recovery?.signal)).path !== target.path)
        throw new Error('Folder path changed. Review a new authorization request.')
    } else {
      const candidateStat = await lstat(resolvedCandidate)
      if (candidateStat.isSymbolicLink() || !candidateStat.isDirectory())
        throw new Error('Grant path is not a directory.')
      if ((await findExisting())?.access === request.access) return this.listGrantedRoots()
      await runPreflight(resolvedCandidate, request.access, request.path)
    }

    return this.changeGrantedRoots(async () => {
      recovery?.signal.throwIfAborted()
      if (target?.createDirectory) {
        const rechecked = await resolveGrantDirectory(request.path, recovery?.signal)
        if (rechecked.path !== target.path)
          throw new Error('Folder path changed. Review a new authorization request.')
        await findExisting()
        recovery?.signal.throwIfAborted()
        let current = rechecked.existingAncestor
        for (const segment of rechecked.missingSegments) {
          recovery?.signal.throwIfAborted()
          current = join(current, segment)
          try {
            await mkdir(current, { mode: 0o700 })
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          }
          const segmentStat = await lstat(current)
          if (segmentStat.isSymbolicLink() || !segmentStat.isDirectory()) {
            throw new Error('Folder path changed during creation. Review the path and retry.')
          }
        }
        if ((await realpath(request.path)) !== target.path) {
          throw new Error('Folder path changed during creation. Review the path and retry.')
        }
        const createdStat = await lstat(target.path)
        if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
          throw new Error('Grant path is not a directory.')
        }
        await runPreflight(target.path, request.access, request.path)
      } else {
        const latestPath = await realpath(request.path)
        if (latestPath !== resolvedCandidate)
          throw new Error('Folder path changed. Review a new authorization request.')
        const latestStat = await lstat(latestPath)
        if (latestStat.isSymbolicLink() || !latestStat.isDirectory())
          throw new Error('Grant path is not a directory.')
        recovery?.signal.throwIfAborted()
      }
      // Protected storage may have moved while native preflight was pending.
      await this.assertProtectedAppRootsAllowed(
        resolvedCandidate,
        request.access,
        Boolean(recovery)
      )
      const existing = await findExisting()
      recovery?.signal.throwIfAborted()
      if (existing?.access === request.access) return this.grantSnapshot()
      if (existing) {
        await store.setAccess(existing.id, request.access, recovery?.signal)
      } else {
        // User-created folders and their contents belong to the user, including after revocation.
        await store.upsertByPath(
          {
            id: randomUUID(),
            path: resolvedCandidate,
            name: basename(resolvedCandidate),
            access: request.access
          },
          recovery?.signal
        )
      }
      if (request.access === 'ro') this.startRestriction(resolvedCandidate)
      return this.grantSnapshot()
    })
  }

  // Changes the access level of one granted root and returns the updated list.
  async setGrantedRootAccess(
    request: SetGrantedLocalRootAccessRequest
  ): Promise<GrantedLocalRoot[]> {
    const store = this.requireGrantedRootsStore()
    assertValidAccess(request.access)
    const findRoot = async (): Promise<GrantedLocalRoot> => {
      const roots = await store.list()
      const root = roots.find((entry) => entry.id === request.id)
      checkFolderGrant(root, request.expected, request.access)
      if (!root) throw new Error(`Unknown granted root: ${request.id}`)
      return root
    }
    const validateUpgrade = async (path: string): Promise<void> => {
      // Downgrades must remain possible even if the root has moved or disappeared.
      if (request.access !== 'rw') return
      // Stored grants are canonical. Avoid probing guest paths from a host
      // without configured application roots (notably WSL-only grants).
      const { configRoot, dataRoot } = this.getProtectedAppRoots()
      if (!configRoot && !dataRoot) return
      if ((await realpath(path)) !== path) throw new Error(FOLDER_ACCESS_CHANGED)
      await this.assertProtectedAppRootsAllowed(path, request.access)
    }
    const candidate = await findRoot()
    if (candidate.access === request.access) return this.listGrantedRoots()
    await validateUpgrade(candidate.path)
    await this.preflightGrantedRoot(candidate.path, request.access)
    return this.changeGrantedRoots(async () => {
      const root = await findRoot()
      if (root.path !== candidate.path) throw new Error(FOLDER_ACCESS_CHANGED)
      if (root.access === request.access) return this.grantSnapshot()
      await validateUpgrade(root.path)
      await store.setAccess(request.id, request.access)
      if (request.access === 'ro') this.startRestriction(root.path)
      return this.grantSnapshot()
    })
  }

  // Persisting the grant is serialized. Native ACL work can wait on an old Notebook, so it must
  // not hold the queue that protects unrelated folder mutations.
  private startRestriction(path: string): void {
    // An upgrade or regrant cannot cancel ACL work already sent to an older instance.
    // Keep refreshing its actual access until each independent operation settles.
    const pending = { path }
    this.restrictions.add(pending)
    const settled = (): void => {
      this.restrictions.delete(pending)
    }
    void this.restrictFolderWrites(path).then(settled, settled)
  }

  // Revokes one granted root and returns the updated list.
  async removeGrantedRoot(request: RemoveGrantedLocalRootRequest): Promise<GrantedLocalRoot[]> {
    const store = this.requireGrantedRootsStore()
    return this.changeGrantedRoots(async () => {
      const expected = request.expected
      if (expected) {
        const roots = await store.list()
        const root = roots.find(
          (entry) =>
            entry.id === request.id ||
            sameLocalDirectory(entry.path, expected.path, process.platform)
        )
        if (!root) return this.grantSnapshot()
        if (expected.id !== request.id) throw new Error(FOLDER_ACCESS_CHANGED)
        checkFolderGrant(root, expected)
      }
      await store.remove(request.id)
      return this.grantSnapshot()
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
