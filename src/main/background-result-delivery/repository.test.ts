import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { PrismaClient } from '@prisma/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BackgroundResultDeliveryOwner, type BackgroundResultDeliveryOwnerOptions } from './owner'
import { readSavedAgentResultContinuation } from './continuation'

import type {
  BackgroundResultDelivery,
  BackgroundResultSourceRef
} from '../../shared/background-result-delivery'
import { createProjectDbClient, migrateApplicationDatabase } from '../projects/prisma-client'
import { BackgroundResultDeliveryRepository } from './repository'

const localRun = (sourceId: string): BackgroundResultSourceRef => ({
  sourceKind: 'local-run',
  sourceId,
  projectId: 'project-1',
  sessionId: 'session-1',
  agentFrameId: 'frame-1'
})

describe('BackgroundResultDeliveryRepository', () => {
  let root: string
  let client: PrismaClient
  let repository: BackgroundResultDeliveryRepository

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'background-result-delivery-'))
    client = createProjectDbClient(root)
    await migrateApplicationDatabase(client)
    repository = new BackgroundResultDeliveryRepository(() => Promise.resolve(client))
  })

  afterEach(async () => {
    await client.$disconnect()
    await rm(root, { recursive: true, force: true })
  })

  it('keeps an unreadable cancellation event from blocking another pending result', async () => {
    await client.backgroundResultDelivery.create({
      data: {
        id: 'compute-cancellation:broken:4',
        sourceKind: 'compute-cancellation',
        sourceId: 'broken:4',
        projectId: 'project-1',
        sessionId: 'session-1',
        state: 'pending',
        sourceSnapshot: 'corrupt'
      }
    })
    await repository.enqueue(localRun('healthy'))
    const claimed = await repository.claimPending('session-1', {
      token: 'claim',
      expiresAt: Date.now() + 30_000,
      limit: 8
    })
    expect(claimed).toHaveLength(2)
    expect(claimed.find((item) => item.sourceId === 'broken:4')?.sourceSnapshot).toBeUndefined()
    expect(claimed.find((item) => item.sourceId === 'healthy')).toMatchObject({ state: 'claimed' })
    expect(await repository.listProjectVisible('project-1')).toHaveLength(2)
  })

  it('preserves an unsent continuation for a new owner after disposal during dispatch preparation', async () => {
    const source = localRun('run-dispose')
    await repository.enqueue(source)
    let entered!: () => void
    let resume!: () => void
    const preparing = new Promise<void>((resolve) => {
      entered = resolve
    })
    const resumed = new Promise<void>((resolve) => {
      resume = resolve
    })
    const beginDispatch = repository.beginDispatch.bind(repository)
    vi.spyOn(repository, 'beginDispatch').mockImplementationOnce(async (...args) => {
      const count = await beginDispatch(...args)
      entered()
      await resumed
      return count
    })
    const sendContinuation = vi.fn<BackgroundResultDeliveryOwnerOptions['sendContinuation']>(
      (request) => ({
        admitted: Promise.resolve(),
        result: Promise.resolve({
          stopReason: 'end_turn',
          continuationMessageId: request.continuationMessageId
        })
      })
    )
    const options = {
      repository,
      resolveSources: async (rows: readonly BackgroundResultDelivery[]) =>
        rows.map((row) => ({
          delivery: row,
          availability: 'terminal' as const,
          activity: { ...row, active: false, needsAttention: false },
          outcome: { sourceKind: 'local-run' as const, runId: row.sourceId, resultSummary: '42' }
        })),
      waitForAuthoritiesReady: async (): Promise<void> => undefined,
      sendContinuation,
      loadContinuation: async () => {
        const request = sendContinuation.mock.calls[0]?.[0]
        return request && { text: request.text, deliveryIds: request.deliveryIds, complete: true }
      },
      canStartSessionTurn: (): boolean => true,
      createId: (): string => 'continuation-dispose'
    }
    const owner = new BackgroundResultDeliveryOwner(options)
    let replacement: BackgroundResultDeliveryOwner | undefined
    try {
      const draining = owner.drainSession(source.sessionId)
      await preparing
      owner.dispose()
      resume()
      await draining
      expect(sendContinuation).not.toHaveBeenCalled()
      expect(await repository.findBySource(source)).toMatchObject({
        state: 'pending',
        attemptCount: 0,
        continuationMessageId: 'continuation-dispose'
      })
      replacement = new BackgroundResultDeliveryOwner(options)
      await expect(replacement.drainSession(source.sessionId)).resolves.toBe('consumed')
      expect(sendContinuation).toHaveBeenCalledOnce()
      expect(await repository.findBySource(source)).toMatchObject({
        state: 'consumed',
        attemptCount: 0,
        continuationMessageId: 'continuation-dispose'
      })
    } finally {
      resume()
      owner.dispose()
      replacement?.dispose()
      vi.restoreAllMocks()
    }
  })

  it.each([
    { sameOrigin: false, promptWritten: false },
    { sameOrigin: true, promptWritten: false },
    { sameOrigin: false, promptWritten: true },
    { sameOrigin: true, promptWritten: true, legacy: true },
    { sameOrigin: false, promptWritten: true, sameBatchPath: 'current' },
    { sameOrigin: false, promptWritten: true, sameBatchPath: 'previous' }
  ])(
    'recovers interrupted delivery with the correct prompt and source (%j)',
    async ({ sameOrigin, promptWritten, legacy, sameBatchPath }) => {
      const remaining = localRun('run-remaining')
      const observed = localRun('run-observed')
      await repository.enqueue(remaining)
      await repository.enqueue(observed)
      const origin = {
        projectId: remaining.projectId,
        sessionId: remaining.sessionId,
        agentFrameId: 'frame-1',
        messageBranchId: 'branch-1',
        promptMessageId: 'user-prompt'
      }
      let writtenMessageId: string | undefined
      const sendContinuation = vi.fn<BackgroundResultDeliveryOwnerOptions['sendContinuation']>(
        (request) => ({
          admitted: Promise.resolve(),
          // The runtime also rejects an unchanged prompt from a previous path or segment.
          result:
            request.continuationMessageId === writtenMessageId && sameBatchPath !== 'current'
              ? Promise.reject(new Error('Application prompt conflicts with its durable message'))
              : Promise.resolve({
                  stopReason: 'end_turn',
                  continuationMessageId: request.continuationMessageId
                })
        })
      )
      sendContinuation.mockImplementationOnce((request) => {
        if (promptWritten) writtenMessageId = request.continuationMessageId
        return {
          admitted: Promise.resolve(),
          result: Promise.reject(
            new Error(
              promptWritten ? 'Provider stopped before replying' : 'Could not save the message'
            )
          )
        }
      })
      const options: BackgroundResultDeliveryOwnerOptions = {
        repository,
        resolveSources: async (rows: readonly BackgroundResultDelivery[]) =>
          rows.map((row) => ({
            delivery: row,
            availability: 'terminal' as const,
            activity: { ...row, active: false, needsAttention: false },
            outcome: { runId: row.sourceId },
            ...(row.sourceId === remaining.sourceId || sameOrigin ? { origin } : {})
          })),
        waitForAuthoritiesReady: async () => undefined,
        sendContinuation,
        loadContinuation: async (_, continuationMessageId) => {
          const retry = sendContinuation.mock.calls[1]?.[0]
          if (retry?.continuationMessageId === continuationMessageId)
            return { text: retry.text, deliveryIds: retry.deliveryIds, complete: true }
          if (writtenMessageId !== continuationMessageId) return undefined
          const original = sendContinuation.mock.calls[0][0]
          return {
            text: original.text,
            deliveryIds: original.deliveryIds,
            complete: false,
            reusable: sameBatchPath !== 'previous'
          }
        },
        canStartSessionTurn: () => true
      }
      let owner = new BackgroundResultDeliveryOwner(options)
      try {
        await expect(owner.drainSession(remaining.sessionId)).resolves.toBe('queued')
        expect(sendContinuation.mock.calls[0][0].origin).toEqual(sameOrigin ? origin : undefined)
        if (legacy) {
          owner.dispose()
          owner = new BackgroundResultDeliveryOwner(options)
        }
        if (!sameBatchPath) {
          await expect(owner.acknowledgeObserved(observed)).resolves.toBe('suppressed')
          await expect(owner.acknowledgeObserved(observed)).resolves.toBe('suppressed')
        }
        await expect(owner.drainSession(remaining.sessionId)).resolves.toBe('consumed')
        const retry = sendContinuation.mock.calls[1][0]
        expect(retry.deliveryIds).toEqual(
          sameBatchPath
            ? sendContinuation.mock.calls[0][0].deliveryIds
            : ['local-run:run-remaining']
        )
        expect(retry.origin).toEqual(sameOrigin && !legacy ? origin : undefined)
        if (promptWritten && sameBatchPath !== 'current')
          expect(retry.continuationMessageId).not.toBe(writtenMessageId)
        if (sameBatchPath === 'current') expect(retry.continuationMessageId).toBe(writtenMessageId)
      } finally {
        owner.dispose()
      }
    }
  )

  it.each([
    'before recovery',
    'during source resolution',
    'after the first recovery scan'
  ] as const)(
    'settles the surviving batch member when the original reply was saved %s',
    async (savedAt) => {
      const observed = localRun('observed')
      const remaining = localRun('remaining')
      await repository.enqueue(observed)
      await repository.enqueue(remaining)
      let now = Date.now()
      let replySaved = false
      let finishFirst!: () => void
      const firstResult = new Promise<void>((resolve) => {
        finishFirst = resolve
      })
      const sendContinuation = vi.fn<BackgroundResultDeliveryOwnerOptions['sendContinuation']>(
        ({ continuationMessageId }) => ({
          admitted: Promise.resolve(),
          result: Promise.resolve({ continuationMessageId, stopReason: 'end_turn' })
        })
      )
      sendContinuation.mockImplementationOnce(({ continuationMessageId }) => ({
        admitted: Promise.resolve(),
        result: firstResult.then(() => ({ continuationMessageId, stopReason: 'end_turn' }))
      }))
      const owner = new BackgroundResultDeliveryOwner({
        repository,
        now: () => now,
        claimLeaseMs: 1000,
        resolveSources: async (rows) => {
          if (rows.length === 1 && savedAt === 'during source resolution') replySaved = true
          return rows.map((row) => ({
            delivery: row,
            availability: 'terminal',
            activity: { ...row, active: false, needsAttention: false },
            outcome: { runId: row.sourceId }
          }))
        },
        sendContinuation,
        waitForAuthoritiesReady: async () => undefined,
        canStartSessionTurn: () => true,
        loadContinuation: async (_, continuationMessageId) => {
          if (!replySaved) return undefined
          const original = sendContinuation.mock.calls[0][0]
          return readSavedAgentResultContinuation(
            [
              {
                id: original.continuationMessageId,
                role: 'user',
                status: 'complete',
                content: original.text,
                attribution: {
                  kind: 'application',
                  feature: 'background-results',
                  purpose: 'agent-result-delivery',
                  deliveryKey: `agent-result-delivery:${original.continuationMessageId}`,
                  deliveryIds: original.deliveryIds
                }
              },
              {
                id: 'reply',
                role: 'agent',
                status: 'complete',
                content: 'Result explained.',
                responseToMessageId: original.continuationMessageId
              }
            ],
            continuationMessageId
          )
        }
      })
      const first = owner.drainSession(observed.sessionId)
      try {
        await vi.waitFor(() => expect(sendContinuation).toHaveBeenCalledTimes(1))
        now += 1001
        await expect(repository.recoverExpiredClaims(now)).resolves.toBe(2)
        await expect(owner.acknowledgeObserved(observed)).resolves.toBe('suppressed')
        if (savedAt === 'before recovery') replySaved = true
        if (savedAt === 'after the first recovery scan') {
          await expect(owner.drainSession(remaining.sessionId)).resolves.toBe('queued')
          expect(sendContinuation).toHaveBeenCalledTimes(1)
          replySaved = true
          finishFirst()
          await first
        }
        await expect(owner.drainSession(remaining.sessionId)).resolves.toBe('consumed')
        expect(sendContinuation).toHaveBeenCalledTimes(1)
      } finally {
        finishFirst()
        await first
        owner.dispose()
      }
    }
  )

  it('settles a local admission and terminal enqueue race as one pending fact', async () => {
    const source = localRun('run-race')

    await Promise.all([repository.register(source), repository.enqueue(source)])

    await expect(repository.find('local-run:run-race')).resolves.toMatchObject({
      ...source,
      state: 'pending'
    })
    await expect(repository.listWaiting('local-run')).resolves.toEqual([])
  })

  it('does not invent a Compute Job delivery without prior admission', async () => {
    const source: BackgroundResultSourceRef = {
      sourceKind: 'compute-job',
      sourceId: 'job-missing',
      projectId: 'project-1',
      sessionId: 'session-1'
    }

    await expect(repository.enqueue(source)).resolves.toBeUndefined()
    await expect(repository.find('compute-job:job-missing')).resolves.toBeUndefined()
  })

  it('allows only one concurrent claimer to own a pending Session batch', async () => {
    await repository.enqueue(localRun('run-claim'))

    const [left, right] = await Promise.all([
      repository.claimPending('session-1', {
        token: 'claim-left',
        expiresAt: 2_000,
        limit: 8,
        now: 1_000
      }),
      repository.claimPending('session-1', {
        token: 'claim-right',
        expiresAt: 2_000,
        limit: 8,
        now: 1_000
      })
    ])

    expect([left.length, right.length].sort()).toEqual([0, 1])
    const winner = [...left, ...right][0]
    expect(winner).toMatchObject({ state: 'claimed' })
  })

  it('recovers an expired dispatch lease without losing its continuation identity', async () => {
    const pending = await repository.enqueue(localRun('run-recover'))
    const [claimed] = await repository.claimPending('session-1', {
      token: 'claim-1',
      expiresAt: 2_000,
      limit: 1,
      now: 1_000
    })
    await repository.prepareContinuation([claimed.id], 'claim-1', 'continuation-1')
    await repository.beginDispatch([claimed.id], 'claim-1', 'continuation-1')

    await expect(repository.recoverExpiredClaims(2_001)).resolves.toBe(1)
    await expect(repository.find(pending!.id)).resolves.toMatchObject({
      state: 'pending',
      continuationMessageId: 'continuation-1'
    })
  })

  it('rejects stale worker completion after a new claim takes over the same result', async () => {
    const pending = await repository.enqueue(localRun('run-stale-worker'))
    await repository.claimPending('session-1', {
      token: 'old',
      expiresAt: 2000,
      limit: 1,
      now: 1000
    })
    await repository.prepareContinuation([pending!.id], 'old', 'continuation')
    await repository.beginDispatch([pending!.id], 'old', 'continuation')
    await repository.claimPending('session-1', {
      token: 'new',
      expiresAt: 4000,
      limit: 1,
      now: 2001
    })
    expect(await repository.markConsumed([pending!.id], 'old', 'continuation')).toBe(0)
    expect(await repository.releaseClaim([pending!.id], 'old')).toBe(0)
    expect(await repository.find(pending!.id)).toMatchObject({
      state: 'claimed',
      claimToken: 'new'
    })
    expect(await repository.markConsumed([pending!.id], 'new', 'continuation')).toBe(1)
  })

  it('claims every member of a recovered continuation even when a newer item is interleaved', async () => {
    await repository.enqueue(localRun('run-batch-1'))
    const interleaved = localRun('run-interleaved')
    await repository.register(interleaved)
    for (let index = 2; index <= 16; index += 1) {
      await repository.enqueue(localRun(`run-batch-${index}`))
    }
    const original = await repository.claimPending('session-1', {
      token: 'claim-original',
      expiresAt: 2_000,
      limit: 16,
      now: 1_000
    })
    await repository.prepareContinuation(
      original.map(({ id }) => id),
      'claim-original',
      'continuation-16'
    )
    await repository.beginDispatch(
      original.map(({ id }) => id),
      'claim-original',
      'continuation-16'
    )
    await repository.recoverExpiredClaims(2_001)
    await repository.enqueue(interleaved)

    const recovered = await repository.claimPending('session-1', {
      token: 'claim-recovered',
      expiresAt: 4_000,
      limit: 16,
      now: 2_001
    })

    expect(recovered).toHaveLength(16)
    expect(
      recovered.every(({ continuationMessageId }) => continuationMessageId === 'continuation-16')
    ).toBe(true)
  })

  it('keeps recovered timestamps comparable with ordinary Prisma writes', async () => {
    const recovered = await repository.enqueue(localRun('run-expired'))
    await repository.claimPending('session-1', {
      token: 'claim-expired',
      expiresAt: 2_000,
      limit: 1,
      now: 1_000
    })
    await repository.recoverExpiredClaims(3_000)
    const newer = await repository.enqueue(localRun('run-newer'))

    await expect(repository.listProjectVisible('project-1')).resolves.toEqual([
      expect.objectContaining({ id: newer!.id }),
      expect.objectContaining({ id: recovered!.id })
    ])
  })

  it('settles a saved continuation as one batch and keeps it out of Project activity', async () => {
    const first = await repository.enqueue(localRun('run-batch-1'))
    const second = await repository.enqueue(localRun('run-batch-2'))
    const claimed = await repository.claimPending('session-1', {
      token: 'claim-1',
      expiresAt: 5_000,
      limit: 8,
      now: 1_000
    })
    await repository.prepareContinuation(
      claimed.map(({ id }) => id),
      'claim-1',
      'continuation-1'
    )

    await expect(repository.listContinuation('session-1', 'continuation-1')).resolves.toHaveLength(
      2
    )
    await expect(repository.consumeContinuation('session-1', 'continuation-1')).resolves.toBe(2)
    await expect(repository.listProjectVisible('project-1')).resolves.toEqual([])
    await expect(repository.areConsumed([first!.id, second!.id], 'session-1')).resolves.toBe(true)
  })

  it('reports whether direct observation won the delivery transition', async () => {
    const source = localRun('run-observed')
    await repository.enqueue(source)

    await expect(repository.acknowledgeObserved(source)).resolves.toMatchObject({
      transitioned: true,
      delivery: { state: 'consumed' }
    })
    await expect(repository.acknowledgeObserved(source)).resolves.toMatchObject({
      transitioned: false,
      delivery: { state: 'consumed' }
    })
  })
})
