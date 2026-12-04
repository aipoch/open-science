import { createHash } from 'node:crypto'
import type { AuthorizedDirectoriesSnapshot } from './authorized-directories'
import type { GrantedLocalRoot as PrismaGrantedLocalRoot, PrismaClient } from '@prisma/client'

import type { GrantedLocalRoot, GrantedLocalRootAccess } from '../../shared/local-fs'

type GrantedLocalRootClient = Pick<PrismaClient, 'grantedLocalRoot'>

// Resolves the Prisma client on demand so a failed schema-ensure initialization is not held
// forever (see projects/repository.ts).
type GrantedLocalRootClientProvider = () => Promise<GrantedLocalRootClient>

// Narrows the free-text access column back to the domain union, defaulting unknown values to 'ro'
// so a corrupt row degrades to the least-privileged level rather than crashing.
const asAccess = (value: string): GrantedLocalRootAccess => (value === 'rw' ? 'rw' : 'ro')

const toRoot = (row: PrismaGrantedLocalRoot): GrantedLocalRoot => ({
  id: row.id,
  path: row.path,
  name: row.name,
  access: asAccess(row.access)
})

class GrantedLocalRootsRepository {
  constructor(private readonly getClient: GrantedLocalRootClientProvider) {}

  private clientForProject(projectId: string): Promise<GrantedLocalRootClient> {
    if (typeof projectId !== 'string' || !projectId.trim())
      throw new Error('Project ID is required.')
    return this.getClient()
  }

  // Lists granted roots in grant order (oldest first), matching the settings-list ordering the
  // renderer was built against.
  async list(projectId: string): Promise<GrantedLocalRoot[]> {
    const client = await this.clientForProject(projectId)
    const rows = await client.grantedLocalRoot.findMany({
      where: { projectId },
      orderBy: { createdAt: 'asc' }
    })

    return rows.map(toRoot)
  }

  // One table snapshot supplies both the revision and creation times; never inspect granted paths.
  async authorizedSnapshot(projectId: string): Promise<AuthorizedDirectoriesSnapshot> {
    const client = await this.clientForProject(projectId)
    const rows = await client.grantedLocalRoot.findMany({
      where: { projectId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
    })
    return {
      revision: createHash('sha256')
        .update(
          JSON.stringify(
            rows.map(({ id, path, name, access, createdAt }) => ({
              id,
              path,
              name,
              access,
              createdAt
            }))
          )
        )
        .digest('hex'),
      directories: rows.map((row) => ({
        path: row.path,
        name: row.name,
        access: asAccess(row.access),
        grantedAt: row.createdAt.toISOString()
      }))
    }
  }

  // Inserts a new grant, or updates the access of the existing row with the same resolved path
  // (grant de-dupe: re-granting keeps the original id). Returns the stored row.
  async upsertByPath(root: GrantedLocalRoot, projectId: string): Promise<GrantedLocalRoot> {
    const client = await this.clientForProject(projectId)
    const row = await client.grantedLocalRoot.upsert({
      where: { projectId_path: { projectId, path: root.path } },
      create: {
        project: { connect: { id: projectId, deletedAt: null } },
        id: root.id,
        path: root.path,
        name: root.name,
        access: root.access
      },
      update: { access: root.access, name: root.name }
    })

    return toRoot(row)
  }

  // Changes the access level of one granted root. Callers verify the id exists first (the service
  // throws a readable error for unknown ids).
  async setAccess(id: string, access: GrantedLocalRootAccess, projectId: string): Promise<void> {
    const client = await this.clientForProject(projectId)

    await client.grantedLocalRoot.update({ where: { projectId, id }, data: { access } })
  }

  // Revokes one granted root. deleteMany keeps a repeated remove of the same id a no-op.
  async remove(id: string, projectId: string): Promise<void> {
    const client = await this.clientForProject(projectId)

    await client.grantedLocalRoot.deleteMany({ where: { projectId, id } })
  }
}

export { GrantedLocalRootsRepository, toRoot }
export type { GrantedLocalRootClient, GrantedLocalRootClientProvider }
