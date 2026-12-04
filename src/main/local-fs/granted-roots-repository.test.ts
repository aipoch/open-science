import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { PrismaClient } from '@prisma/client'
import { afterEach, describe, expect, it } from 'vitest'

import type { GrantedLocalRoot } from '../../shared/local-fs'
import { createProjectDbClient, migrateApplicationDatabase } from '../projects/prisma-client'
import { ProjectRepository } from '../projects/repository'
import { GrantedLocalRootsRepository } from './granted-roots-repository'

// Integration tests against a real (temp) SQLite database, mirroring the projects/prisma-client
// harness. Requires the query engine, which is present in dev installs.

let storageRoot: string | undefined
let client: PrismaClient | undefined

afterEach(async () => {
  await client?.$disconnect()
  client = undefined

  if (storageRoot) {
    await rm(storageRoot, { recursive: true, force: true })
    storageRoot = undefined
  }
})

const createRepository = async (): Promise<GrantedLocalRootsRepository> => {
  storageRoot = await mkdtemp(join(tmpdir(), 'open-science-granted-roots-'))
  client = createProjectDbClient(storageRoot)
  await migrateApplicationDatabase(client)

  await client.project.createMany({
    data: [
      { id: 'a', name: 'A' },
      { id: 'b', name: 'B' }
    ]
  })
  return new GrantedLocalRootsRepository(() => Promise.resolve(client!))
}

const root = (id: string, path: string, access: 'ro' | 'rw' = 'ro'): GrantedLocalRoot => ({
  id,
  path,
  name: path.split('/').pop() ?? path,
  access
})

describe('granted local roots repository', () => {
  it('returns record creation times and stable revisions without touching granted paths', async () => {
    const repository = await createRepository()
    const empty = await repository.authorizedSnapshot('a')
    expect(empty.directories).toEqual([])
    const before = Date.now()
    await repository.upsertByPath(root('id-1', '/nonexistent/authorized', 'rw'), 'a')
    const first = await repository.authorizedSnapshot('a')
    expect(first.revision).not.toBe(empty.revision)
    expect(first.directories).toEqual([
      {
        path: '/nonexistent/authorized',
        name: 'authorized',
        access: 'rw',
        grantedAt: expect.any(String)
      }
    ])
    const grantedAt = first.directories[0].grantedAt
    expect(new Date(grantedAt).toISOString()).toBe(grantedAt)
    expect(Date.parse(grantedAt)).toBeGreaterThanOrEqual(before)
    expect(await repository.authorizedSnapshot('a')).toEqual(first)
    await repository.setAccess('id-1', 'ro', 'a')
    const changed = await repository.authorizedSnapshot('a')
    expect(changed.revision).not.toBe(first.revision)
    expect(changed.directories[0]).toMatchObject({ access: 'ro', grantedAt })
    await repository.remove('id-1', 'a')
    expect((await repository.authorizedSnapshot('a')).directories).toEqual([])
  })

  it('keeps an unchanged grant revision stable across repeated saves', async () => {
    const repository = await createRepository()
    await repository.upsertByPath(root('id-1', '/data/one', 'rw'), 'a')
    const before = await repository.authorizedSnapshot('a')
    await repository.setAccess('id-1', 'rw', 'a')
    await repository.upsertByPath(root('ignored-new-id', '/data/one', 'rw'), 'a')
    expect(await repository.authorizedSnapshot('a')).toEqual(before)
  })

  it('starts empty on a fresh database', async () => {
    const repository = await createRepository()

    await expect(repository.list('a')).resolves.toEqual([])
  })

  it('inserts a grant and lists it back', async () => {
    const repository = await createRepository()

    await repository.upsertByPath(root('id-1', '/data/one', 'rw'), 'a')

    await expect(repository.list('a')).resolves.toEqual([
      { id: 'id-1', path: '/data/one', name: 'one', access: 'rw' }
    ])
  })

  it('de-dupes by path: a re-grant updates access and keeps the existing id', async () => {
    const repository = await createRepository()

    await repository.upsertByPath(root('id-1', '/data/one'), 'a')
    // A different id must not create a second row for the same path.
    const stored = await repository.upsertByPath(root('id-2', '/data/one', 'rw'), 'a')

    expect(stored.id).toBe('id-1')
    const roots = await repository.list('a')
    expect(roots).toHaveLength(1)
    expect(roots[0]).toMatchObject({ id: 'id-1', path: '/data/one', access: 'rw' })
  })

  it('updates the access level of one root by id', async () => {
    const repository = await createRepository()

    await repository.upsertByPath(root('id-1', '/data/one'), 'a')
    await repository.setAccess('id-1', 'rw', 'a')

    const roots = await repository.list('a')
    expect(roots[0]).toMatchObject({ id: 'id-1', access: 'rw' })
  })

  it('removes a root by id; removing an unknown id is a no-op', async () => {
    const repository = await createRepository()

    await repository.upsertByPath(root('id-1', '/data/one'), 'a')
    await repository.remove('id-1', 'a')
    await repository.remove('id-missing', 'a')

    await expect(repository.list('a')).resolves.toEqual([])
  })

  it('isolates grants, snapshots, access changes and revocation by project', async () => {
    const repository = await createRepository()
    await repository.upsertByPath(root('one', '/data/shared', 'rw'), 'a')
    expect(await repository.list('b')).toEqual([])
    expect((await repository.authorizedSnapshot('b')).directories).toEqual([])
    await repository.upsertByPath(root('two', '/data/shared', 'ro'), 'b')
    await expect(repository.setAccess('one', 'ro', 'b')).rejects.toThrow()
    await repository.remove('one', 'b')
    expect((await repository.list('a'))[0]).toMatchObject({ id: 'one', access: 'rw' })
    expect((await repository.list('b'))[0]).toMatchObject({ id: 'two', access: 'ro' })
    await new ProjectRepository(() => Promise.resolve(client!)).delete('a')
    expect(await repository.list('a')).toEqual([])
    await expect(repository.upsertByPath(root('late', '/data/shared'), 'a')).rejects.toThrow()
    expect(await repository.list('b')).toEqual([root('two', '/data/shared', 'ro')])
  })

  it('enforces path uniqueness at the database level', async () => {
    await createRepository()

    await client!.grantedLocalRoot.create({
      data: { projectId: 'a', id: 'id-1', path: '/data/one', name: 'one', access: 'ro' }
    })
    await expect(
      client!.grantedLocalRoot.create({
        data: { projectId: 'a', id: 'id-2', path: '/data/one', name: 'one', access: 'rw' }
      })
    ).rejects.toThrow()
  })
})
