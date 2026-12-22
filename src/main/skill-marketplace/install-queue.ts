import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID,
  skillMarketplaceStableVersionPattern
} from '../../shared/skill-marketplace'
import type {
  SkillMarketplaceBatch,
  SkillMarketplaceBatchRequest,
  SkillMarketplaceBatchStartResult,
  SkillMarketplaceInstallRequest,
  SkillMarketplaceInstallResult
} from '../../shared/skill-marketplace'

const officialSlug = z
  .string()
  .max(128)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)

const batchRequest = z
  .strictObject({
    snapshotId: z.string().regex(/^[a-f0-9]{64}$/),
    sourceId: z.string().min(1).max(128).optional(),
    items: z
      .array(
        z.strictObject({
          id: z
            .string()
            .min(1)
            .max(256)
            .refine(
              (value) => !value.includes('\0') && !value.includes('\r') && !value.includes('\n')
            ),
          version: z.string().min(1).max(128),
          expectedVersion: z.string().min(1).max(128).nullable()
        })
      )
      .min(1)
      .max(1000)
  })
  .refine(({ items }) => new Set(items.map(({ id }) => id)).size === items.length)
  .refine(
    ({ sourceId, items }) =>
      (sourceId && sourceId !== OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID) ||
      items.every(
        ({ id, version }) =>
          officialSlug.safeParse(id).success && skillMarketplaceStableVersionPattern.test(version)
      )
  )

// One main-process owner. No timers, renderer leases, persistence or downloaded-package backlog.
export class SkillMarketplaceInstallQueue {
  private batch: SkillMarketplaceBatch | null = null
  private readonly shutdown = new AbortController()
  private running?: Promise<void>

  constructor(
    private readonly dependencies: {
      retainSnapshot: (request: SkillMarketplaceBatchRequest) => (() => void) | undefined
      install: (
        request: SkillMarketplaceInstallRequest,
        signal: AbortSignal
      ) => Promise<SkillMarketplaceInstallResult>
      refresh: () => Promise<void>
    }
  ) {}

  get(): SkillMarketplaceBatch | null {
    return structuredClone(this.batch)
  }

  start(
    request: SkillMarketplaceBatchRequest,
    notifyChanged: () => void
  ): SkillMarketplaceBatchStartResult {
    if (this.shutdown.signal.aborted) return { ok: false, error: 'busy' }
    const parsed = batchRequest.safeParse(request)
    if (!parsed.success) return { ok: false, error: 'invalid-request' }
    if (this.batch?.status === 'running' || this.batch?.status === 'stopping')
      return { ok: false, error: 'busy' }
    const release = this.dependencies.retainSnapshot(parsed.data)
    if (!release) return { ok: false, error: 'snapshot-unavailable' }
    const batch: SkillMarketplaceBatch = {
      id: randomUUID(),
      snapshotId: parsed.data.snapshotId,
      ...(parsed.data.sourceId ? { sourceId: parsed.data.sourceId } : {}),
      status: 'running',
      items: parsed.data.items.map((item) => ({ ...item, status: 'queued' }))
    }
    this.batch = batch
    this.running = this.run(batch, release, notifyChanged)
    return { ok: true, value: structuredClone(batch) }
  }

  stop(id: string): boolean {
    if (typeof id !== 'string' || this.batch?.id !== id) return false
    if (this.batch.status === 'running') this.batch.status = 'stopping'
    return true
  }

  async dispose(): Promise<void> {
    if (this.batch) this.stop(this.batch.id)
    this.shutdown.abort()
    // The application owner bounds disposal. Never interrupt a filesystem transaction.
    await this.running
  }

  private async run(
    batch: SkillMarketplaceBatch,
    release: () => void,
    notifyChanged: () => void
  ): Promise<void> {
    let changed = false
    try {
      for (const item of batch.items) {
        if (batch.status === 'stopping') {
          item.status = 'stopped'
          continue
        }
        item.status = 'installing'
        try {
          item.result = await this.dependencies.install(
            {
              snapshotId: batch.snapshotId,
              ...(batch.sourceId ? { sourceId: batch.sourceId } : {}),
              id: item.id,
              expectedVersion: item.expectedVersion
            },
            this.shutdown.signal
          )
        } catch {
          item.result = { ok: false, error: 'installation-failed' }
        }
        item.status =
          !item.result.ok && this.shutdown.signal.aborted
            ? 'stopped'
            : !item.result.ok
              ? 'failed'
              : item.result.value.status === 'unchanged'
                ? 'skipped'
                : 'succeeded'
        changed ||= item.status === 'succeeded'
      }
      if (changed && !this.shutdown.signal.aborted) {
        try {
          await this.dependencies.refresh()
        } catch {
          // Installed files remain successful even if runtime/catalog refresh needs retrying.
          batch.refreshFailed = true
        }
        try {
          if (!this.shutdown.signal.aborted) notifyChanged()
        } catch {
          batch.refreshFailed = true
        }
      }
    } finally {
      release()
      batch.status = batch.status === 'stopping' ? 'stopped' : 'completed'
    }
  }
}
