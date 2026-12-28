import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { classifyOwnedTemporary } from '../session-package/cleanup'
import { createOwnedUpdateDirectory, sweepOwnedUpdateDirectories } from './update-temporary'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const DEAD_PID = 2147483646

it('tags a verification directory with the creating process id', async () => {
  const root = await mkdtemp(join(tmpdir(), 'update-temporary-'))
  roots.push(root)
  const directory = await createOwnedUpdateDirectory(root, 'open-science-update-')
  expect(basename(directory)).toMatch(new RegExp(`^open-science-update-${process.pid}-\\w{6}$`))
})

it('removes only PID-tagged directories whose owner is gone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'update-temporary-'))
  roots.push(root)
  const names = {
    dead: `open-science-update-${DEAD_PID}-abcDEF`,
    deadDeb: `open-science-deb-${DEAD_PID}-abc123`,
    alive: `open-science-appimage-${process.pid}-abc123`,
    legacy: 'open-science-update-abc123',
    foreign: 'unrelated-123-abc123',
    retained: `open-science-update-${DEAD_PID}-retain`
  }
  for (const name of Object.values(names)) await mkdir(join(root, name))
  await writeFile(join(root, names.dead, 'payload'), 'x')
  // A file and a symlink with an owned name are never followed or removed.
  await writeFile(join(root, `open-science-update-${DEAD_PID}-file00`), 'x')
  const outside = await mkdtemp(join(tmpdir(), 'update-temporary-outside-'))
  roots.push(outside)
  await writeFile(join(outside, 'keep'), 'x')
  await symlink(outside, join(root, `open-science-update-${DEAD_PID}-link00`), 'junction').catch(
    () => undefined
  )

  const removed = await sweepOwnedUpdateDirectories(
    root,
    ['open-science-update-', 'open-science-deb-', 'open-science-appimage-'],
    { retain: (path) => path.endsWith('-retain') }
  )

  expect(removed.map((path) => basename(path)).sort()).toEqual([names.dead, names.deadDeb].sort())
  const remaining = await readdir(root)
  for (const name of [names.alive, names.legacy, names.foreign, names.retained])
    expect(remaining).toContain(name)
  expect(await readdir(outside)).toEqual(['keep'])
})

it('treats an unknown owner state as alive and never throws on a missing root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'update-temporary-'))
  roots.push(root)
  await mkdir(join(root, `prepare-${DEAD_PID}-abc123`))
  const classify: typeof classifyOwnedTemporary = () => ({
    kind: 'owned',
    pid: DEAD_PID,
    alive: true
  })
  await expect(sweepOwnedUpdateDirectories(root, ['prepare-'], { classify })).resolves.toEqual([])
  await expect(sweepOwnedUpdateDirectories(join(root, 'missing'), ['prepare-'])).resolves.toEqual(
    []
  )
  expect(await readdir(root)).toHaveLength(1)
})
