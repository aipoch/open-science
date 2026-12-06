import { mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionPackageService } from './service'
import { createPackageTemporaryDirectory } from './cleanup'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

it('recovers through an explicitly configured data-root alias', async () => {
  const root = await mkdtemp(join(tmpdir(), 'package-recovery-alias-'))
  roots.push(root)
  const data = join(root, 'data')
  const alias = join(root, 'configured-root')
  const id = randomUUID()
  const stage = join(data, 'session-package-imports', id)
  await mkdir(stage, { recursive: true })
  await writeFile(join(stage, '.session-package-owner'), id)
  await symlink(data, alias, 'junction')
  const service = new SessionPackageService({
    storageRoot: alias,
    getClient: async () => {
      throw new Error('No transaction started')
    }
  })
  await expect(service.recover()).resolves.toBeUndefined()
  await expect(stat(stage)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['database', 'data-root'] as const)(
  'keeps the recovery gate closed when the %s is unavailable',
  async (fault) => {
    const root = await mkdtemp(join(tmpdir(), 'package-recovery-gate-'))
    roots.push(root)
    const operation = randomUUID()
    const stage = join(root, 'session-package-imports', operation)
    await mkdir(stage, { recursive: true })
    await writeFile(
      join(stage, 'journal.json'),
      JSON.stringify({
        schemaVersion: 1,
        projectId: 'target',
        sessionId: `import-${randomUUID()}`,
        directories: []
      })
    )
    const service = new SessionPackageService({
      configRoot: root,
      storageRoot: fault === 'data-root' ? join(root, 'disconnected') : root,
      getClient: async () => {
        throw new Error('Database unavailable')
      }
    })
    await expect(service.recover()).rejects.toThrow()
    expect((await stat(join(stage, 'journal.json'))).isFile()).toBe(true)
  }
)

it.each(['invalid-name', 'invalid-journal'] as const)(
  'retains %s while recovering a healthy private import',
  async (fault) => {
    const root = await mkdtemp(join(tmpdir(), 'package-recovery-'))
    roots.push(root)
    const imports = join(root, 'session-package-imports')
    const bad = join(imports, fault === 'invalid-name' ? 'unexpected' : randomUUID())
    await mkdir(bad, { recursive: true })
    await writeFile(join(bad, 'journal.json'), '{invalid')
    const id = randomUUID()
    const healthy = join(imports, id)
    await mkdir(healthy)
    await writeFile(join(healthy, '.session-package-owner'), id)
    const getClient = vi.fn(async (): Promise<never> => {
      throw new Error('No native transaction has started')
    })
    const service = new SessionPackageService({ storageRoot: root, getClient })
    await expect(service.recover()).resolves.toBeUndefined()
    await expect(service.recover()).resolves.toBeUndefined()
    expect(await readFile(join(bad, 'journal.json'), 'utf8')).toBe('{invalid')
    await expect(stat(healthy)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(getClient).not.toHaveBeenCalled()
  }
)

it('reaps stale case staging only under the private package root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'case-staging-recovery-'))
  roots.push(root)
  const service = new SessionPackageService({ storageRoot: root, getClient: vi.fn() })
  const stale = [
    'open-science-case-preview-crash1',
    'open-science-team-case-crash2',
    'open-science-use-case-crash3'
  ].map((name) => join(service.packageTemporaryRoot, name))
  const unrelated = [
    join(service.packageTemporaryRoot, 'some-other-owner'),
    join(root, 'open-science-team-case-outside')
  ]
  const cutoff = new Date(0)
  for (const path of [...stale, ...unrelated]) {
    await mkdir(path, { recursive: true })
    await utimes(path, cutoff, cutoff)
  }
  const active = await Promise.all(
    ['open-science-use-case-', 'open-science-team-case-', 'open-science-case-preview-'].map(
      (prefix) => createPackageTemporaryDirectory(service.packageTemporaryRoot, prefix)
    )
  )
  try {
    for (const { directory } of active) await utimes(directory, cutoff, cutoff)
    await service.preparePackageTemporaryRoot()
    for (const path of stale) await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
    for (const path of [...unrelated, ...active.map(({ directory }) => directory)])
      expect((await stat(path)).isDirectory()).toBe(true)
  } finally {
    await Promise.all(active.map(({ release }) => release()))
  }
})
