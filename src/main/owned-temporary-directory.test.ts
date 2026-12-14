import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  OS_TEMPORARY_PREFIXES,
  classifyOwnedTemporary,
  createOwnedTemporaryDirectory,
  createOwnedTemporaryDirectorySync,
  sweepOsTemporaryScratch,
  sweepOwnedTemporaryDirectories
} from './owned-temporary-directory'

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const fixtureRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'owned-temporary-fixture-'))
  roots.push(root)
  return root
}

// A process that has already exited yields a PID with no live owner.
const deadPid = (): number => {
  const child = spawnSync(process.execPath, ['-e', ''])
  expect(child.pid).toBeGreaterThan(0)
  return child.pid!
}

const old = new Date(Date.now() - 25 * 60 * 60 * 1000)

const createFolders = async (
  root: string,
  folders: Record<string, string>,
  aged: readonly string[] = []
): Promise<void> => {
  for (const [key, name] of Object.entries(folders)) {
    await mkdir(join(root, name))
    await writeFile(join(root, name, 'payload'), 'scratch')
    if (aged.includes(key)) await utimes(join(root, name), old, old)
  }
}

it('embeds the creating PID in owned scratch names', async () => {
  const root = await fixtureRoot()
  const pattern = new RegExp(`^scratch-${process.pid}-[A-Za-z0-9]{6}$`)
  const created = await createOwnedTemporaryDirectory(root, 'scratch-')
  const createdSync = createOwnedTemporaryDirectorySync(root, 'scratch-')
  expect(dirname(created)).toBe(root)
  expect(basename(created)).toMatch(pattern)
  expect(basename(createdSync)).toMatch(pattern)
  expect(classifyOwnedTemporary(basename(created), ['scratch-'])).toEqual({
    kind: 'owned',
    pid: process.pid,
    alive: true
  })
})

it('classifies by the longest matching prefix', () => {
  const prefixes = ['research-video-', 'research-video-export-']
  expect(classifyOwnedTemporary('research-video-export-123-abcDEF', prefixes)).toMatchObject({
    kind: 'owned',
    pid: 123
  })
  expect(classifyOwnedTemporary('research-video-export-abcDEF', prefixes)).toEqual({
    kind: 'legacy'
  })
  expect(classifyOwnedTemporary('research-video-presentations', prefixes)).toEqual({
    kind: 'foreign'
  })
  expect(classifyOwnedTemporary('research-video-99999999999-abcDEF', prefixes)).toEqual({
    kind: 'foreign'
  })
})

it('removes dead-owner scratch and keeps live, unknown, unrelated and legacy scratch', async () => {
  const root = await fixtureRoot()
  const dead = deadPid()
  const deniedPid = 0x7fff_fff0
  const kill = process.kill.bind(process)
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid === deniedPid) throw Object.assign(new Error('denied'), { code: 'EPERM' })
    return kill(pid, signal)
  })
  const folders = {
    dead: `scratch-${dead}-abc123`,
    own: `scratch-${process.pid}-abc123`,
    parent: `scratch-${process.ppid}-abc123`,
    denied: `scratch-${deniedPid}-abc123`,
    legacy: 'scratch-AbC123',
    foreign: 'scratch-notes',
    unrelated: 'unrelated-folder'
  }
  await createFolders(root, folders, Object.keys(folders))
  await writeFile(join(root, `scratch-${dead}-file00`), 'not a directory')
  const removed = await sweepOwnedTemporaryDirectories(root, ['scratch-'])
  expect(removed).toEqual([join(root, folders.dead)])
  expect((await readdir(root)).sort()).toEqual(
    [
      folders.own,
      folders.parent,
      folders.denied,
      folders.legacy,
      folders.foreign,
      folders.unrelated,
      `scratch-${dead}-file00`
    ].sort()
  )
})

it('applies the optional legacy age, owner quiet period and retain rules', async () => {
  const root = await fixtureRoot()
  const dead = deadPid()
  const folders = {
    deadOld: `scratch-${dead}-old001`,
    deadFresh: `scratch-${dead}-new001`,
    deadRetainedOld: `scratch-${dead}-ret001`,
    legacyOld: 'scratch-Old001',
    legacyFresh: 'scratch-New001'
  }
  await createFolders(root, folders, ['deadOld', 'deadRetainedOld', 'legacyOld'])
  const retained = join(root, folders.deadRetainedOld)
  await sweepOwnedTemporaryDirectories(root, ['scratch-'], {
    legacyMaxAgeMs: 24 * 60 * 60 * 1000,
    ownedMinimumAgeMs: 60 * 60 * 1000,
    retain: (path) => path === retained
  })
  expect((await readdir(root)).sort()).toEqual(
    [folders.deadFresh, folders.deadRetainedOld, folders.legacyFresh].sort()
  )
})

it('sweeps OS scratch by owner and ages out only legacy open-science names', async () => {
  const root = await fixtureRoot()
  const dead = deadPid()
  const folders: Record<string, string> = {}
  for (const [key, prefix] of Object.entries(OS_TEMPORARY_PREFIXES)) {
    folders[`${key}Dead`] = `${prefix}${dead}-abc123`
    folders[`${key}Own`] = `${prefix}${process.pid}-abc123`
    folders[`${key}LegacyOld`] = `${prefix}Leg001`
  }
  folders.freshOpenScienceLegacy = `${OS_TEMPORARY_PREFIXES.kernelFigures}New001`
  folders.unrelated = 'research-video-electron-abc123'
  await createFolders(
    root,
    folders,
    Object.keys(folders).filter((key) => key.endsWith('LegacyOld'))
  )
  await sweepOsTemporaryScratch(root)
  const expected = Object.entries(folders)
    .filter(([key, name]) => {
      if (key.endsWith('Dead')) return false
      if (key.endsWith('LegacyOld')) return !name.startsWith('open-science-')
      return true
    })
    .map(([, name]) => name)
  expect((await readdir(root)).sort()).toEqual(expected.sort())
})
