import type { Dirent } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join, parse, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// electron's app/shell are unavailable in the test runner; stub the two calls the service makes.
vi.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'home' ? '/home/testuser' : '/tmp') },
  shell: {
    showItemInFolder: vi.fn(),
    openPath: vi.fn(async () => ''),
    openExternal: vi.fn(async () => undefined)
  }
}))

// access/readdir/realpath/stat start as delegating wrappers so tests can substitute
// per-platform fakes; every other export stays real for the listDir/preview tests above.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    access: vi.fn(actual.access),
    lstat: vi.fn(actual.lstat),
    readdir: vi.fn(actual.readdir),
    realpath: vi.fn(actual.realpath),
    stat: vi.fn(actual.stat)
  }
})

import { access, lstat, readdir, stat } from 'node:fs/promises'

import { app } from 'electron'
import { shell } from 'electron'

import { LOCAL_DIR_ENTRY_CAP, type GrantedLocalRoot } from '../../shared/local-fs'
import {
  LocalFsService,
  type GrantedLocalRootsStore,
  type PreflightGrantedLocalRoot
} from './service'
import { NotebookShellProcessAdapter } from '../notebook/shell-process'

// The unmocked fs/promises, for restoring the delegating wrappers after each listDrives test.
const realFsPromises = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

let root = ''
const service = new LocalFsService()

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'local-fs-test-'))
  await mkdir(join(root, 'sub'))
  await mkdir(join(root, 'Alpha'))
  await writeFile(join(root, 'notes.md'), '# Title\n\nHello world.\n', 'utf8')
  await writeFile(join(root, 'data.csv'), 'a,b\n1,2\n', 'utf8')
})

afterAll(() => {
  vi.restoreAllMocks()
})

describe('LocalFsService.listDir', () => {
  afterEach(() => {
    vi.mocked(readdir).mockImplementation(realFsPromises.readdir as never)
    vi.mocked(lstat).mockImplementation(realFsPromises.lstat)
    vi.mocked(stat).mockImplementation(realFsPromises.stat)
  })

  it('lists entries directories-first, alphabetical', async () => {
    const listing = await service.listDir(root)
    expect(listing.entries.map((e) => e.name)).toEqual(['Alpha', 'sub', 'data.csv', 'notes.md'])
    expect(listing.entries[0].isDirectory).toBe(true)
    expect(listing.entries.find((e) => e.name === 'notes.md')?.size).toBeGreaterThan(0)
  })

  it('sorts the complete readdir result before applying the entry cap', async () => {
    const fileDirents = Array.from({ length: LOCAL_DIR_ENTRY_CAP }, (_, index) => ({
      name: `file-${String(index).padStart(4, '0')}`,
      isDirectory: () => false,
      isSymbolicLink: () => false
    }))
    const directoryDirent = {
      name: 'zzz-directory',
      isDirectory: () => true,
      isSymbolicLink: () => false
    }
    vi.mocked(readdir).mockResolvedValueOnce([...fileDirents, directoryDirent] as never)
    vi.mocked(stat).mockResolvedValue({
      isDirectory: () => false,
      size: 1,
      mtimeMs: 1
    } as never)

    const listing = await service.listDir(root)

    expect(listing.truncated).toBe(true)
    expect(listing.entries).toHaveLength(LOCAL_DIR_ENTRY_CAP)
    expect(listing.entries[0]).toMatchObject({ name: 'zzz-directory', isDirectory: true })
    expect(listing.entries.at(-1)?.name).toBe('file-4998')
    expect(listing.entries.some((entry) => entry.name === 'file-4999')).toBe(false)
  })

  it('keeps directory symlink candidates eligible before applying the entry cap', async () => {
    const fileDirents = Array.from({ length: LOCAL_DIR_ENTRY_CAP }, (_, index) => ({
      name: `file-${String(index).padStart(4, '0')}`,
      isDirectory: () => false,
      isSymbolicLink: () => false
    }))
    const directoryLinkDirent = {
      name: 'zzz-directory-link',
      isDirectory: () => false,
      isSymbolicLink: () => true
    }
    vi.mocked(readdir).mockResolvedValueOnce([...fileDirents, directoryLinkDirent] as never)
    vi.mocked(stat).mockImplementation(
      async (path) =>
        ({
          isDirectory: () => String(path).endsWith(directoryLinkDirent.name),
          size: 1,
          mtimeMs: 1
        }) as never
    )

    const listing = await service.listDir(root)

    expect(listing.truncated).toBe(true)
    expect(listing.entries).toHaveLength(LOCAL_DIR_ENTRY_CAP)
    expect(listing.entries[0]).toMatchObject({ name: 'zzz-directory-link', isDirectory: true })
    expect(listing.entries.at(-1)?.name).toBe('file-4998')
    expect(listing.entries.some((entry) => entry.name === 'file-4999')).toBe(false)
  })

  it('stats directory entries with bounded concurrency while preserving result order', async () => {
    const dirents = Array.from({ length: 20 }, (_, index) => ({
      name: `file-${String(index).padStart(2, '0')}`,
      isDirectory: () => false,
      isSymbolicLink: () => false
    }))
    let releaseFirstBatch!: () => void
    const firstBatch = new Promise<void>((resolve) => {
      releaseFirstBatch = resolve
    })
    let inFlight = 0
    let maxInFlight = 0

    vi.mocked(readdir).mockResolvedValueOnce(dirents as never)
    vi.mocked(stat).mockImplementation(async (path) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await firstBatch
      inFlight -= 1
      return {
        isDirectory: () => false,
        size: Number(String(path).slice(-2)),
        mtimeMs: 1
      } as never
    })

    const pending = service.listDir(root)
    await vi.waitFor(() => expect(stat).toHaveBeenCalled())
    const startedBeforeRelease = vi.mocked(stat).mock.calls.length
    releaseFirstBatch()
    const listing = await pending

    expect(startedBeforeRelease).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(16)
    expect(listing.entries.map((entry) => entry.name)).toEqual(dirents.map((entry) => entry.name))
  })

  it('resolves symlinks and .. via realpath', async () => {
    const link = join(root, 'link-to-sub')
    await symlink(join(root, 'sub'), link, process.platform === 'win32' ? 'junction' : 'dir')
    const listing = await service.listDir(link)
    // realpath both sides: macOS resolves the tmp dir through a /private symlink prefix.
    expect(listing.resolvedPath).toBe(await realpath(join(root, 'sub')))
  })

  it('rejects relative paths', async () => {
    await expect(service.listDir('relative')).rejects.toThrow(/absolute/)
  })

  it('rejects paths with control characters', async () => {
    await expect(service.listDir('/tmp/\x00x')).rejects.toThrow(/invalid characters/)
  })
})

describe('LocalFsService.openInBrowser', () => {
  it('opens a validated local file URL through the default browser', async () => {
    const service = new LocalFsService()

    const file = join(tmpdir(), 'space report.html')
    await service.openInBrowser(file)

    expect(shell.openExternal).toHaveBeenCalledWith(pathToFileURL(file).href)
  })

  it('rejects malformed paths before invoking the browser', async () => {
    const service = new LocalFsService()
    vi.mocked(shell.openExternal).mockClear()

    await expect(service.openInBrowser('relative/report.html')).rejects.toThrow(/absolute/i)
    expect(shell.openExternal).not.toHaveBeenCalled()
  })
})

describe('LocalFsService.readPreview', () => {
  it('reads a bounded UTF-8 preview', async () => {
    const result = await service.readPreview({ path: join(root, 'notes.md') })
    expect(result.content).toContain('# Title')
    expect(result.encoding).toBe('utf8')
  })

  it('refuses to preview a directory', async () => {
    await expect(service.readPreview({ path: join(root, 'sub') })).rejects.toThrow(/not a file/)
  })

  it('rejects relative preview paths', async () => {
    await expect(service.readPreview({ path: 'notes.md' })).rejects.toThrow(/absolute/)
  })
})

describe('LocalFsService.getRoots', () => {
  it('returns home and a machine name', () => {
    const roots = service.getRoots()
    expect(roots.home).toBe('/home/testuser')
    expect(roots.machineName.length).toBeGreaterThan(0)
  })
})

describe('LocalFsService.listDrives', () => {
  const realPlatform = process.platform
  const setPlatform = (value: string): void => {
    Object.defineProperty(process, 'platform', { value, configurable: true })
  }

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true })
    // Hand the delegating wrappers back so later suites see the real filesystem again.
    vi.mocked(access).mockImplementation(realFsPromises.access)
    vi.mocked(readdir).mockImplementation(realFsPromises.readdir as never)
    vi.mocked(realpath).mockImplementation(realFsPromises.realpath as never)
  })

  // Minimal Dirent stand-in: listDrives only reads name/isDirectory/isSymbolicLink.
  const dirent = (name: string, kind: 'dir' | 'link' | 'file' = 'dir'): Dirent =>
    ({
      name,
      isDirectory: () => kind === 'dir',
      isSymbolicLink: () => kind === 'link'
    }) as Dirent

  it.runIf(realPlatform === 'win32')(
    'lists assigned drives without probing mapped paths',
    async () => {
      vi.mocked(access).mockClear()
      const requests = Array.from({ length: 4 }, () => service.listDrives())
      const started = performance.now()
      await realFsPromises.stat(root)
      const elapsed = performance.now() - started
      const drives = await Promise.all(requests)
      expect(drives[0]).toContainEqual({
        path: process.execPath.slice(0, 3),
        label: process.execPath.slice(0, 2)
      })
      for (const list of drives) expect(list).toBe(drives[0])
      expect(access).not.toHaveBeenCalled()
      expect(elapsed).toBeLessThan(2000)
    }
  )
  it('lists / plus the directory entries of /Volumes on darwin', async () => {
    setPlatform('darwin')
    vi.mocked(readdir).mockImplementation((async (path: string) => {
      // The boot volume appears in /Volumes as a symlink; plain files never do.
      if (path === '/Volumes')
        return [dirent('Macintosh HD', 'link'), dirent('External'), dirent('note.txt', 'file')]
      throw new Error('ENOENT')
    }) as never)
    // The boot-volume symlink resolves to /: the root entry takes its name and the duplicate
    // /Volumes entry is dropped.
    vi.mocked(realpath).mockImplementation((async (path: string) =>
      path === '/Volumes/Macintosh HD' ? '/' : path) as never)

    await expect(service.listDrives()).resolves.toEqual([
      { path: '/', label: 'Macintosh HD' },
      { path: '/Volumes/External', label: 'External' }
    ])
  })

  it('lists / plus existing entries under the linux mount parents', async () => {
    setPlatform('linux')
    const user = userInfo().username
    vi.mocked(readdir).mockImplementation((async (path: string) => {
      if (path === `/media/${user}`) return [dirent('usb')]
      if (path === '/mnt') return [dirent('data')]
      // /run/media/<user> not existing is the common case and must contribute nothing.
      throw new Error('ENOENT')
    }) as never)

    await expect(service.listDrives()).resolves.toEqual([
      { path: '/', label: '/' },
      { path: `/media/${user}/usb`, label: 'usb' },
      { path: '/mnt/data', label: 'data' }
    ])
  })
})

describe('LocalFsService granted roots', () => {
  // Home must be pre-realpath'd: the service compares realpath(candidate) against home verbatim,
  // and macOS resolves the tmp dir through a /private symlink prefix.
  let home = ''
  let outside = ''
  let store: GrantedLocalRoot[] = []
  let grantService: LocalFsService
  let restrictWrites: ReturnType<typeof vi.fn<(path: string) => Promise<void>>>
  let preflightGrantedRoot: ReturnType<typeof vi.fn<PreflightGrantedLocalRoot>>
  // In-memory row-level store matching the SQLite repository's contract. Plain closures, not
  // vi.fn: the afterEach restoreAllMocks (for the app.getPath spy) must not reset the stub's
  // implementations between tests.
  const storeStub: GrantedLocalRootsStore = {
    list: async () => store,
    upsertByPath: async (root: GrantedLocalRoot) => {
      const existing = store.find((entry) => entry.path === root.path)
      if (existing) {
        store = store.map((entry) =>
          entry.id === existing.id ? { ...entry, access: root.access, name: root.name } : entry
        )
        return { ...existing, access: root.access, name: root.name }
      }
      store = [...store, root]
      return root
    },
    setAccess: async (id: string, access: GrantedLocalRoot['access']) => {
      store = store.map((entry) => (entry.id === id ? { ...entry, access } : entry))
    },
    remove: async (id: string) => {
      store = store.filter((entry) => entry.id !== id)
    }
  }

  beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), 'local-fs-home-')))
    outside = await realpath(await mkdtemp(join(tmpdir(), 'local-fs-outside-')))
    await mkdir(join(home, 'Documents'))
    store = []
    restrictWrites = vi.fn(async () => undefined)
    preflightGrantedRoot = vi.fn(async () => undefined)
    vi.spyOn(app, 'getPath').mockImplementation((name: string) => (name === 'home' ? home : '/tmp'))
    grantService = new LocalFsService(storeStub, restrictWrites, preflightGrantedRoot)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(home, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })

  it('creates only an explicitly confirmed writable directory and persists a real token file', async () => {
    const folder = join(home, '.config', 'fixture-cli')
    await expect(grantService.grantRoot({ path: folder, access: 'rw' })).rejects.toThrow()
    await expect(
      grantService.grantRoot({ path: folder, access: 'ro', createDirectory: true })
    ).rejects.toThrow(/read\/write/)
    expect(store).toEqual([])
    const [granted] = await grantService.grantRoot({
      path: folder,
      access: 'rw',
      createDirectory: true
    })
    expect(granted.path).toBe(folder)
    expect(granted.access).toBe('rw')
    const token = join(folder, 'user-access-token.txt')
    await writeFile(token, 'fixture-token')
    await grantService.removeGrantedRoot({ id: granted.id })
    expect(await readFile(token, 'utf8')).toBe('fixture-token')
  })

  it('recreates a missing writable folder even when a stale rw grant record already exists', async () => {
    const folder = join(home, 'stale-grant-folder')
    await mkdir(folder, { recursive: true })
    const [initial] = await grantService.grantRoot({ path: folder, access: 'rw' })
    await rm(folder, { recursive: true, force: true })

    const [recreated] = await grantService.grantRoot({
      path: folder,
      access: 'rw',
      createDirectory: true
    })
    expect(recreated.id).toBe(initial.id)
    expect(recreated.access).toBe('rw')
    expect(await realpath(folder)).toBe(folder)
  })

  it('does not create a folder when preflight rejects it', async () => {
    const existingParent = join(home, 'existing-parent')
    await mkdir(existingParent)
    const folder = join(existingParent, '.config', 'fixture-cli')
    preflightGrantedRoot.mockRejectedValueOnce(new Error('blocked'))
    await expect(
      grantService.grantRoot({ path: folder, access: 'rw', createDirectory: true })
    ).rejects.toThrow('blocked')
    expect(preflightGrantedRoot).toHaveBeenCalledExactlyOnceWith(
      existingParent,
      'rw',
      existingParent,
      { scope: 'target' }
    )
    await expect(realpath(folder)).rejects.toThrow()
    expect(store).toEqual([])
  })

  it('rejects missing parent traversal segments and broken symlinks when creating a folder', async () => {
    const existingParent = join(home, 'existing-parent')
    await mkdir(existingParent)
    await expect(
      grantService.grantRoot({
        path: `${existingParent}${sep}missing${sep}..${sep}target`,
        access: 'rw',
        createDirectory: true
      })
    ).rejects.toThrow(/traversal/i)

    const brokenLink = join(home, 'broken-link')
    await symlink(join(outside, 'does-not-exist'), brokenLink)
    await expect(
      grantService.grantRoot({
        path: join(brokenLink, 'nested'),
        access: 'rw',
        createDirectory: true
      })
    ).rejects.toThrow(/broken symbolic link/i)
    expect(store).toEqual([])
  })

  it('enforces protected application configRoot and dataRoot boundaries', async () => {
    const configRoot = join(home, '.open-science-config')
    const dataRoot = join(home, 'OpenScienceData')
    const dataChild = join(dataRoot, 'session-work')
    await mkdir(configRoot, { recursive: true })
    await mkdir(dataChild, { recursive: true })
    const protectedService = new LocalFsService(
      storeStub,
      restrictWrites,
      preflightGrantedRoot,
      undefined,
      undefined,
      () => ({ configRoot, dataRoot })
    )

    await expect(protectedService.grantRoot({ path: configRoot, access: 'ro' })).rejects.toThrow(
      /configuration/i
    )
    await expect(
      protectedService.grantRoot({
        path: join(configRoot, 'nested'),
        access: 'rw',
        createDirectory: true
      })
    ).rejects.toThrow(/configuration/i)
    await expect(protectedService.grantRoot({ path: dataRoot, access: 'ro' })).rejects.toThrow(
      /application data/i
    )
    await expect(protectedService.grantRoot({ path: dataChild, access: 'rw' })).rejects.toThrow(
      /application data/i
    )
    const abort = new AbortController()
    await expect(
      protectedService.grantRoot(
        { path: dataChild, access: 'rw' },
        { additiveOnly: true, expectedPath: dataChild, signal: abort.signal }
      )
    ).rejects.toThrow(/application data/i)

    // Manual read-only grant inside dataRoot remains permitted for session diagnostics.
    const [manualRo] = await protectedService.grantRoot({ path: dataChild, access: 'ro' })
    expect(manualRo).toMatchObject({ path: dataChild, access: 'ro' })
    preflightGrantedRoot.mockClear()
    await expect(
      protectedService.setGrantedRootAccess({ id: manualRo.id, access: 'rw' })
    ).rejects.toThrow(/application data/i)
    expect(preflightGrantedRoot).not.toHaveBeenCalled()
    expect(store).toEqual([manualRo])
  })

  it.each(['configRoot', 'dataRoot'])(
    'rechecks a relocated %s inside the grant mutation',
    async (key) => {
      const path = join(home, 'Documents')
      const [granted] = await grantService.grantRoot({ path, access: 'ro' })
      let protectedRoots = {}
      const service = new LocalFsService(
        storeStub,
        restrictWrites,
        preflightGrantedRoot,
        undefined,
        undefined,
        () => protectedRoots
      )
      preflightGrantedRoot.mockImplementationOnce(async () => {
        protectedRoots = { [key]: join(path, 'relocated') }
      })
      await expect(service.setGrantedRootAccess({ id: granted.id, access: 'rw' })).rejects.toThrow(
        /application/i
      )
      expect(store).toEqual([granted])
    }
  )

  it('stops when the filesystem root itself is unavailable', async () => {
    const unavailable = parse(home).root
    vi.mocked(realpath).mockRejectedValueOnce(
      Object.assign(new Error('unavailable root'), { code: 'ENOENT' })
    )
    await expect(
      grantService.grantRoot({ path: unavailable, access: 'rw', createDirectory: true })
    ).rejects.toThrow('unavailable root')
    expect(preflightGrantedRoot).not.toHaveBeenCalled()
    expect(store).toEqual([])
  })

  it('refuses a parent redirected during preflight before creating any directory', async () => {
    const parent = join(home, 'pending')
    const path = join(parent, 'credentials')
    preflightGrantedRoot.mockImplementationOnce(async () => {
      await symlink(outside, parent, process.platform === 'win32' ? 'junction' : 'dir')
    })
    await expect(
      grantService.grantRoot({ path, access: 'rw', createDirectory: true })
    ).rejects.toThrow(/path changed/)
    await expect(realpath(join(outside, 'credentials'))).rejects.toThrow()
    expect(store).toEqual([])
  })

  it('cancels recovery during the final grant lookup before persistence', async () => {
    const path = join(home, 'Documents')
    const controller = new AbortController()
    const service = new LocalFsService({
      ...storeStub,
      list: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockImplementation(async () => {
          controller.abort(new Error('cancelled during lookup'))
          return []
        })
    })
    await expect(
      service.grantRoot(
        { path, access: 'rw' },
        {
          additiveOnly: true,
          expectedPath: path,
          signal: controller.signal
        }
      )
    ).rejects.toThrow('cancelled during lookup')
    expect(store).toEqual([])
  })

  it('keeps recovery grants additive, scoped and cancellable', async () => {
    const path = join(home, 'Documents')
    const abort = new AbortController()
    const recovery = { additiveOnly: true as const, expectedPath: path, signal: abort.signal }
    await expect(grantService.grantRoot({ path, access: 'ro' }, recovery)).rejects.toThrow(
      /only add/
    )
    await expect(
      grantService.grantRoot({ path, access: 'rw' }, { ...recovery, expectedPath: outside })
    ).rejects.toThrow(/path changed/)
    expect(store).toEqual([])
    abort.abort(new Error('stopped'))
    await expect(grantService.grantRoot({ path, access: 'rw' }, recovery)).rejects.toThrow(
      'stopped'
    )
    expect(store).toEqual([])
  })

  it('regression: rejects a regular file before stopping notebooks or persisting a grant', async () => {
    const file = join(outside, 'audit.txt')
    await writeFile(file, 'AUDIT OUTSIDE ROOT')
    const outcome = await grantService.grantRoot({ path: file, access: 'ro' }).then(
      () => 'accepted',
      () => 'rejected'
    )
    expect.soft(outcome).toBe('rejected')
    expect.soft(restrictWrites).not.toHaveBeenCalled()
    expect(store).toEqual([])
  })

  it('grants a folder inside home, canonicalized via realpath', async () => {
    const updated = await grantService.grantRoot({ path: join(home, 'Documents'), access: 'ro' })

    expect(updated).toHaveLength(1)
    expect(updated[0]).toMatchObject({
      path: join(home, 'Documents'),
      name: 'Documents',
      access: 'ro'
    })
    expect(updated[0].id).toMatch(/^[0-9a-f-]{36}$/)
    await expect(grantService.listGrantedRoots()).resolves.toEqual(updated)
    expect(restrictWrites).toHaveBeenCalledExactlyOnceWith(updated[0].path)
  })

  it('reuses an identical grant submitted through an alias while notebook cleanup is unresolved', async () => {
    const folder = join(home, 'Documents')
    const alias = join(outside, 'documents-link')
    await symlink(folder, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const initial = await grantService.grantRoot({ path: folder, access: 'rw' })
    const persist = vi.spyOn(storeStub, 'upsertByPath')

    await expect(grantService.grantRoot({ path: alias, access: 'rw' })).resolves.toEqual(initial)
    expect(persist).not.toHaveBeenCalled()
    expect(restrictWrites).not.toHaveBeenCalled()
  })

  it('preserves the requested path while preflighting the canonical grant before persistence', async () => {
    const folder = join(home, 'Documents')
    const alias = join(outside, 'documents-link')
    await symlink(folder, alias, process.platform === 'win32' ? 'junction' : 'dir')

    await grantService.grantRoot({ path: alias, access: 'rw' })

    expect(preflightGrantedRoot).toHaveBeenCalledExactlyOnceWith(folder, 'rw', alias)
    expect(store).toEqual([expect.objectContaining({ path: folder, access: 'rw' })])
  })

  it('returns preflight details without persisting or stopping notebooks', async () => {
    const failure = new Error(
      'Path: D:\\spss\nStage: inspect-selected-path\nWin32 error: 5 (ERROR_ACCESS_DENIED)\nRemediation: choose a local NTFS folder you own.'
    )
    const persist = vi.spyOn(storeStub, 'upsertByPath')
    preflightGrantedRoot.mockRejectedValueOnce(failure)

    await expect(
      grantService.grantRoot({ path: join(home, 'Documents'), access: 'ro' })
    ).rejects.toThrow(failure.message)

    expect(persist).not.toHaveBeenCalled()
    expect(restrictWrites).not.toHaveBeenCalled()
    expect(store).toEqual([])
  })

  it('rejects an access change when preflight fails without stopping notebooks', async () => {
    const [granted] = await grantService.grantRoot({ path: join(home, 'Documents'), access: 'ro' })
    preflightGrantedRoot.mockClear()
    preflightGrantedRoot.mockRejectedValueOnce(new Error('ACL preflight failed'))

    await expect(
      grantService.setGrantedRootAccess({ id: granted.id, access: 'rw' })
    ).rejects.toThrow('ACL preflight failed')

    expect(preflightGrantedRoot).toHaveBeenCalledExactlyOnceWith(granted.path, 'rw')
    expect(restrictWrites).toHaveBeenCalledTimes(1)
    expect(store).toEqual([granted])
  })

  it('checks for surviving writers when re-granting a previously revoked folder as read-only', async () => {
    const [granted] = await grantService.grantRoot({ path: join(home, 'Documents'), access: 'rw' })
    await grantService.removeGrantedRoot({ id: granted.id })
    const [newGrant] = await grantService.grantRoot({ path: granted.path, access: 'ro' })
    expect(newGrant.id).not.toBe(granted.id)
    expect(restrictWrites).toHaveBeenCalledExactlyOnceWith(granted.path)
  })

  it('revokes a new read-only folder immediately despite unverified Notebook exits', async () => {
    const path = join(home, '通路包-示例数据与图表')
    await mkdir(path)
    const [granted] = await grantService.grantRoot({ path, access: 'ro' })
    restrictWrites.mockClear()

    await expect(grantService.removeGrantedRoot({ id: granted.id })).resolves.toEqual([])
    await expect(grantService.listGrantedRoots()).resolves.toEqual([])
    expect(restrictWrites).not.toHaveBeenCalled()
  })

  it.each(['regrant', 'setAccess'] as const)(
    'saves %s before restricting writers and skips repeated changes',
    async (operation) => {
      const [granted] = await grantService.grantRoot({
        path: join(home, 'Documents'),
        access: 'rw'
      })
      const change = (): Promise<GrantedLocalRoot[]> => {
        if (operation === 'regrant')
          return grantService.grantRoot({ path: granted.path, access: 'ro' })
        return grantService.setGrantedRootAccess({ id: granted.id, access: 'ro' })
      }
      let saved: GrantedLocalRoot[] = []
      restrictWrites.mockImplementationOnce(async () => {
        saved = store
      })
      await expect(change()).resolves.toEqual([{ ...granted, access: 'ro' }])
      expect(saved).toEqual([{ ...granted, access: 'ro' }])
      await expect(change()).resolves.toEqual([{ ...granted, access: 'ro' }])
      expect(restrictWrites).toHaveBeenCalledExactlyOnceWith(granted.path)
      await grantService.setGrantedRootAccess({ id: granted.id, access: 'rw' })
      expect(restrictWrites).toHaveBeenCalledTimes(1)
    }
  )

  it('allows revocations during a slow preflight and rechecks the grant before saving', async () => {
    await grantService.grantRoot({ path: outside, access: 'rw' })
    const [x, y] = await grantService.grantRoot({ path: join(home, 'Documents'), access: 'rw' })
    const gate = Promise.withResolvers<void>()
    preflightGrantedRoot.mockClear().mockReturnValueOnce(gate.promise)
    const edit = grantService.setGrantedRootAccess({ id: x.id, access: 'ro', expected: x })
    await vi.waitFor(() => expect(preflightGrantedRoot).toHaveBeenCalledOnce())
    await grantService.removeGrantedRoot({ id: y.id })
    await grantService.removeGrantedRoot({ id: x.id })
    gate.resolve()
    await expect(edit).rejects.toThrow('FOLDER_ACCESS_CHANGED')
    expect(restrictWrites).not.toHaveBeenCalled()
    expect(store).toEqual([])
  })

  it.each(['regrant', 'setAccess'])(
    'returns %s and revokes another grant while old writers are pending',
    async (operation) => {
      const service = new LocalFsService(storeStub, restrictWrites, preflightGrantedRoot, () => ({
        unverifiedSessionIds: ['A']
      }))
      await service.grantRoot({ path: outside, access: 'rw' })
      const [x, y] = await service.grantRoot({ path: join(home, 'Documents'), access: 'rw' })
      const first = Promise.withResolvers<void>()
      const second = Promise.withResolvers<void>()
      restrictWrites.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      const change = (): Promise<GrantedLocalRoot[]> =>
        operation === 'regrant'
          ? service.grantRoot({ path: x.path, access: 'ro', expected: x })
          : service.setGrantedRootAccess({ id: x.id, access: 'ro', expected: x })
      const [pending] = await change()
      expect(pending).toMatchObject({
        access: 'ro',
        writeRestriction: { pending: true, unverifiedSessionIds: ['A'] }
      })
      await expect(service.removeGrantedRoot({ id: y.id })).resolves.toEqual([pending])
      await expect(service.setGrantedRootAccess({ id: x.id, access: 'rw' })).resolves.toEqual([
        { ...pending, access: 'rw' }
      ])
      await change()
      first.resolve()
      await expect(service.listGrantedRoots()).resolves.toEqual([pending])
      second.reject(new Error('unconfirmed'))
      await expect(service.listGrantedRoots()).resolves.toEqual([
        { ...pending, writeRestriction: { unverifiedSessionIds: ['A'] } }
      ])
    }
  )

  it.skipIf(process.platform === 'win32')(
    'adds B and revokes A after a real Bash execution without shutting down Bash',
    async () => {
      const adapter = new NotebookShellProcessAdapter(process.platform)
      const shutdown = vi.spyOn(adapter, 'shutdown')
      try {
        const [a] = await grantService.grantRoot({ path: join(home, 'Documents'), access: 'rw' })
        const run = await adapter.execute({
          command: 'printf grant-regression',
          cwd: outside,
          handoffDir: outside,
          runtimeRoot: join(outside, 'runtime'),
          sessionId: 'grant-regression',
          projectId: 'grant-regression',
          runtimeBinding: {
            kind: 'native-posix',
            shell: process.env.OPEN_SCIENCE_TEST_BASH ?? '/bin/bash'
          },
          grantedRoots: await grantService.listGrantedRoots()
        })
        expect(run).toMatchObject({ exitCode: 0, stdout: 'grant-regression' })
        const roots = await grantService.grantRoot({ path: outside, access: 'ro' })
        expect(roots).toHaveLength(2)
        await grantService.setGrantedRootAccess({ id: a.id, access: 'ro' })
        await grantService.removeGrantedRoot({ id: a.id })
        expect(await grantService.listGrantedRoots()).toEqual([roots[1]])
        expect(shutdown).not.toHaveBeenCalled()
      } finally {
        expect(await adapter.shutdown()).toEqual({ reaped: true })
      }
    }
  )

  it('rejects stale edits and removals across windows, including a same-path replacement', async () => {
    const path = join(home, 'Documents')
    const [first] = await grantService.grantRoot({ path, access: 'ro', expected: null })
    await expect(grantService.grantRoot({ path, access: 'rw', expected: null })).rejects.toThrow(
      'FOLDER_ACCESS_CHANGED'
    )
    await grantService.setGrantedRootAccess({ id: first.id, access: 'rw', expected: first })
    await expect(
      grantService.setGrantedRootAccess({ id: first.id, access: 'rw', expected: first })
    ).resolves.toEqual(store)
    await expect(grantService.removeGrantedRoot({ id: first.id, expected: first })).rejects.toThrow(
      'FOLDER_ACCESS_CHANGED'
    )
    const writable = store[0]!
    await grantService.removeGrantedRoot({ id: first.id, expected: writable })
    await expect(grantService.grantRoot({ path, access: 'rw', expected: first })).rejects.toThrow(
      'FOLDER_ACCESS_CHANGED'
    )
    const [replacement] = await grantService.grantRoot({ path, access: 'ro', expected: null })
    await expect(
      grantService.removeGrantedRoot({ id: first.id, expected: writable })
    ).rejects.toThrow('FOLDER_ACCESS_CHANGED')
    await expect(grantService.grantRoot({ path, access: 'rw', expected: first })).rejects.toThrow(
      'FOLDER_ACCESS_CHANGED'
    )
    expect(store).toEqual([replacement])
  })

  it('does not mistake a concurrent re-grant through a symlink for a new path', async () => {
    const folder = join(home, 'Documents')
    const alias = join(outside, 'alias')
    await symlink(folder, alias, process.platform === 'win32' ? 'junction' : 'dir')
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const upsert = storeStub.upsertByPath
    vi.spyOn(storeStub, 'upsertByPath').mockImplementationOnce(async (root) => {
      entered()
      await gate
      return upsert(root)
    })
    vi.mocked(lstat).mockClear()
    const first = grantService.grantRoot({ path: folder, access: 'rw' })
    await started
    const second = grantService.grantRoot({ path: alias, access: 'ro' }).then(
      () => 'accepted',
      (error: Error) => error.message
    )
    try {
      await vi.waitFor(() =>
        expect(vi.mocked(lstat).mock.calls.filter(([path]) => path === folder)).toHaveLength(2)
      )
    } finally {
      release()
    }
    const [granted] = await first
    expect(await second).toBe('accepted')
    expect(store).toEqual([{ ...granted, access: 'ro' }])
    expect(granted.access).toBe('rw')
  })

  it('grants a folder inside home even when home itself sits behind a symlink', async () => {
    // app.getPath('home') may return a path with symlinked segments (/var on macOS, /home mounts
    // on Linux): validation must compare against the canonical home, not the verbatim string.
    const symlinkedHome = join(outside, 'home-link')
    await symlink(home, symlinkedHome, process.platform === 'win32' ? 'junction' : 'dir')
    vi.mocked(app.getPath).mockImplementation((name: string) =>
      name === 'home' ? symlinkedHome : '/tmp'
    )

    const updated = await grantService.grantRoot({
      path: join(symlinkedHome, 'Documents'),
      access: 'ro'
    })

    expect(updated).toHaveLength(1)
    expect(updated[0]).toMatchObject({ path: join(home, 'Documents'), access: 'ro' })
  })

  it('rejects granting home itself', async () => {
    await expect(grantService.grantRoot({ path: home, access: 'ro' })).rejects.toThrow(/home/i)
    expect(store).toEqual([])
  })

  it('rejects a diagnostic path that canonicalizes to a filesystem root', async () => {
    const candidate =
      process.platform === 'win32' ? `${root.slice(0, 3)}fixture\\..` : '/fixture/..'
    vi.mocked(realpath).mockResolvedValueOnce(process.platform === 'win32' ? root.slice(0, 3) : '/')
    vi.mocked(realpath).mockResolvedValueOnce(home)

    await expect(grantService.grantRoot({ path: candidate, access: 'ro' })).rejects.toThrow(/root/i)
    expect(restrictWrites).not.toHaveBeenCalled()
    expect(store).toEqual([])
  })

  it('grants an absolute path outside home (cross-drive granting)', async () => {
    const updated = await grantService.grantRoot({ path: outside, access: 'ro' })

    expect(updated).toHaveLength(1)
    expect(updated[0]).toMatchObject({ path: outside, access: 'ro' })
  })

  it('re-granting an already granted path updates its access instead of duplicating', async () => {
    const [first] = await grantService.grantRoot({ path: join(home, 'Documents'), access: 'ro' })
    const updated = await grantService.grantRoot({ path: join(home, 'Documents'), access: 'rw' })

    expect(updated).toHaveLength(1)
    expect(updated[0]).toEqual({ ...first, access: 'rw' })
  })

  it('setGrantedRootAccess updates one root and rejects unknown ids', async () => {
    const [granted] = await grantService.grantRoot({ path: join(home, 'Documents'), access: 'ro' })

    const updated = await grantService.setGrantedRootAccess({ id: granted.id, access: 'rw' })
    expect(updated).toEqual([{ ...granted, access: 'rw' }])

    await expect(grantService.setGrantedRootAccess({ id: 'nope', access: 'rw' })).rejects.toThrow(
      /unknown granted root/i
    )
  })

  it('rejects invalid access levels from crafted payloads', async () => {
    await expect(
      grantService.grantRoot({ path: join(home, 'Documents'), access: 'admin' as never })
    ).rejects.toThrow(/access/i)
  })

  it('removeGrantedRoot drops the root and persists the shorter list', async () => {
    const [granted] = await grantService.grantRoot({ path: join(home, 'Documents'), access: 'ro' })

    await expect(grantService.removeGrantedRoot({ id: granted.id })).resolves.toEqual([])
    expect(store).toEqual([])
  })

  it('fails loudly when no granted-roots store is wired', async () => {
    await expect(new LocalFsService().listGrantedRoots()).rejects.toThrow(/not configured/i)
  })
})

await (
  await import('../../../test/runtime-host')
).configureTestElectronHost(await import('electron'))
