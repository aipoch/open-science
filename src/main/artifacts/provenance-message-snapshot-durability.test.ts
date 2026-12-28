import { mkdir, mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createFileDurability } from '@aipoch/durable-files'
import type { PrismaClient } from '@prisma/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createLinearConversationGraph,
  projectConversationMessage
} from '../../shared/conversation-graph'
import type { PersistedChatSession } from '../../shared/session-persistence'

const durabilityEvents = vi.hoisted(() => [] as string[])
const snapshotReadEvents = vi.hoisted(() => [] as string[])

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      snapshotReadEvents.push(String(args[0]))
      return actual.readFile(...args)
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args)
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'sync') {
            return async () => {
              durabilityEvents.push(`sync:${String(args[0])}`)
              return target.sync()
            }
          }
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        }
      })
    }
  }
})

let storageRoot: string | undefined

afterEach(async () => {
  durabilityEvents.length = 0
  snapshotReadEvents.length = 0
  if (storageRoot) await rm(storageRoot, { recursive: true, force: true })
  storageRoot = undefined
})

describe('Provenance Message snapshot durability', () => {
  it('flushes the staged file and published directory before marking the snapshot ready', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-message-snapshot-durability-'))
    const graph = createLinearConversationGraph({
      sessionId: 'session-1',
      messages: ['message-1', 'message-2'].map((id) => ({
        id,
        role: 'agent',
        content: 'saved artifact',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      })),
      frameworkId: 'codex',
      createdAt: 1,
      updatedAt: 1
    })
    const session: PersistedChatSession = {
      id: 'session-1',
      projectId: 'project-1',
      title: 'Durability',
      cwd: '/workspace',
      status: 'idle',
      messages: graph.messages.map(projectConversationMessage),
      conversationGraph: graph,
      createdAt: 1,
      updatedAt: 1
    }
    const version = {
      originKind: 'agent_generated',
      rootFrameId: graph.rootFrameId,
      agentFrameId: graph.activeFrameId,
      messageBranchId: graph.branches[0]!.id,
      messageId: 'message-1'
    }
    const client = {
      artifactVersion: {
        findMany: async () => [version],
        updateMany: async () => ({ count: 1 })
      },
      artifactMessageSnapshot: {
        findUnique: async () => null,
        create: async () => {
          durabilityEvents.push('database:staging')
        }
      },
      $transaction: async (operation: (transaction: unknown) => Promise<unknown>) =>
        operation({
          artifactMessageSnapshot: {
            update: async () => {
              durabilityEvents.push('database:ready')
            }
          },
          artifactVersion: { updateMany: async () => ({ count: 1 }) }
        })
    } as unknown as PrismaClient
    const { ProvenanceMessageSnapshotRepository } = await import('./provenance-message-snapshot')
    const durability = createFileDurability({ openHandle: open })
    let sequence = 0
    const snapshots = new ProvenanceMessageSnapshotRepository({
      storageRoot,
      durability,
      getClient: () => Promise.resolve(client),
      createId: () => 'snapshot-' + ++sequence,
      now: () => new Date('2026-09-04T00:00:00.000Z')
    })

    await snapshots.captureFinalizedMessages(session)

    expect(snapshotReadEvents).toEqual([])
    expect(durabilityEvents).toEqual([
      'database:staging',
      `sync:${join(storageRoot, 'artifacts/project-1/session-1/.provenance/.staging/messages/snapshot-1.json')}`,
      `sync:${join(storageRoot, 'artifacts/project-1/session-1/.provenance/message-snapshots')}`,
      `sync:${join(storageRoot, 'artifacts/project-1/session-1/.provenance/.staging/messages')}`,
      `sync:${join(storageRoot, 'artifacts/project-1/session-1/.provenance/.staging')}`,
      `sync:${join(storageRoot, 'artifacts/project-1/session-1/.provenance')}`,
      `sync:${join(storageRoot, 'artifacts/project-1/session-1')}`,
      `sync:${join(storageRoot, 'artifacts/project-1')}`,
      `sync:${join(storageRoot, 'artifacts')}`,
      `sync:${storageRoot}`,
      'database:ready'
    ])

    // A new entry invalidates the ancestor barrier even though the two
    // publication directories themselves have not moved.
    const ancestor = join(storageRoot, 'artifacts/project-1/session-1/.provenance')
    await mkdir(join(ancestor, 'other'))
    version.messageId = 'message-2'
    const sync = durability.syncDirectory
    durability.syncDirectory = async (path) => {
      if (path === ancestor) throw new Error('ancestor sync failed')
      await sync(path)
    }
    durabilityEvents.length = 0
    await expect(snapshots.captureFinalizedMessages(session)).rejects.toThrow(
      'ancestor sync failed'
    )
    expect(durabilityEvents).not.toContain('database:ready')
  })
})
