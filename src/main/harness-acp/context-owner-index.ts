import { createHash } from 'node:crypto'
import { mkdir, open, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentStore, PendingTool } from '@aipoch/agent-harness'
import { defaultFileDurability } from '@aipoch/durable-files'

type Owner = { projectId: string; sessionId: string }
const contextId = /^[a-f0-9-]{36}$/
const migrated = '.migrated'
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'

export function contextOwnerIndexPath(directory: string, owner: Owner): string {
  const key = createHash('sha256')
    .update(JSON.stringify([owner.projectId, owner.sessionId]))
    .digest('hex')
  return join(directory, 'owners', key)
}

async function writeMarker(path: string): Promise<void> {
  const file = await open(path, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') return undefined
    throw error
  })
  if (!file) return
  try {
    await file.sync()
  } finally {
    await file.close()
  }
}

export async function openContextOwnerIndex(
  directory: string,
  owner: Owner,
  store: AgentStore
): Promise<{
  deferredTools(sessionId: string): Promise<PendingTool[]>
  register(sessionId: string): Promise<void>
}> {
  const path = contextOwnerIndexPath(directory, owner)
  const register = (sessionId: string): Promise<void> => writeMarker(join(path, sessionId))
  const bindingsMatch = async (sessionId: string): Promise<boolean> => {
    const binding = JSON.parse(await readFile(join(directory, `${sessionId}.json`), 'utf8'))
    return (
      binding?.owner?.projectId === owner.projectId && binding?.owner?.sessionId === owner.sessionId
    )
  }

  await mkdir(path, { recursive: true, mode: 0o700 })
  if (!(await readdir(path)).includes(migrated)) {
    // Before the index existed only matching durable bindings could identify a predecessor.
    // Concurrent migrations can register the same IDs. Each membership file is immutable.
    for (const name of await readdir(directory)) {
      const id = name.slice(0, -5)
      if (!name.endsWith('.json') || !contextId.test(id)) continue
      const matches = await bindingsMatch(id).catch((error) => {
        if (missing(error) || error instanceof SyntaxError) return false
        throw error
      })
      if (matches && (await store.load(id))) await register(id)
    }
    await defaultFileDurability.syncDirectory(path)
    await writeMarker(join(path, migrated))
  }

  return {
    async deferredTools(sessionId) {
      const deferred = new Map<string, PendingTool>()
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (!entry.isFile() || (entry.name !== migrated && !contextId.test(entry.name)))
          throw new Error('Agent context ownership index is invalid.')
        if (entry.name === migrated || entry.name === sessionId) continue
        if (!(await bindingsMatch(entry.name)))
          throw new Error('Previous Agent context ownership is invalid.')
        const checkpoint = await store.load(entry.name)
        if (!checkpoint) throw new Error('Previous Agent context history is unavailable.')
        for (const tool of [...(checkpoint.deferred ?? []), ...checkpoint.pending])
          if (tool.status === 'unknown' || tool.status === 'started')
            deferred.set(tool.invocationId, { ...tool, status: 'unknown' })
      }
      return [...deferred.values()]
    },
    async register(sessionId) {
      // Publish each ready context independently so overlapping helpers cannot drop a predecessor.
      await register(sessionId)
      await defaultFileDurability.syncDirectory(path)
      await defaultFileDurability.syncDirectory(join(directory, 'owners'))
      await defaultFileDurability.syncDirectory(directory)
    }
  }
}
