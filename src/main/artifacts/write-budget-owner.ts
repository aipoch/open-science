import { randomUUID } from 'node:crypto'

import { Prisma, type PrismaClient } from '@prisma/client'

import type {
  ArtifactWriteReservation,
  ReleaseArtifactWriteReservationRequest,
  ReserveArtifactWriteRequest
} from '../../shared/artifact-provenance'
import { availableBytes } from '../storage/usage'
import {
  LOCAL_RESOURCE_BUDGETS,
  assertWithinResourceBudget,
  type LocalResourceBudgetOverrides
} from '../resource-budget'
import { assertDiskReserve } from '../bounded-file-io'
import type { ArtifactRepository } from './repository'

const RESERVATION_METADATA_BYTES = 64 * 1024
const DEFAULT_RESERVATION_TTL_MS = 2 * 60 * 60 * 1_000
const COUNTED_VERSION_STATES = ['staging', 'pending', 'finalized']

const usageBytes = (value: bigint | null | undefined): number =>
  value !== undefined && value !== null && value > BigInt(Number.MAX_SAFE_INTEGER)
    ? Number.MAX_SAFE_INTEGER
    : Number(value ?? 0n)

type ArtifactBudgetUsage = {
  turnBytes: bigint | null
  sessionBytes: bigint | null
}

type ReservationUsage = ArtifactBudgetUsage & {
  operationBytes: bigint | null
  persistedIds?: string
}

type ReservationRecord = ArtifactWriteReservation &
  ReserveArtifactWriteRequest & {
    physicalBytes: number
  }

type ArtifactWriteBudgetOwnerOptions = {
  storageRoot: string
  getClient: () => Promise<PrismaClient>
  compatibilityRepository: Pick<
    ArtifactRepository,
    'listPendingRunBudgetFiles' | 'listPendingRunPublications'
  >
  resourceBudgets?: LocalResourceBudgetOverrides
  getAvailableBytes?: (path: string) => Promise<number>
  now?: () => number
  reservationTtlMs?: number
}

class ArtifactWriteBudgetOwner {
  private readonly reservations = new Map<string, ReservationRecord>()
  private tail = Promise.resolve()

  constructor(private readonly options: ArtifactWriteBudgetOwnerOptions) {}

  // Share the query, never its result. The allocation transaction must see
  // writes made since reservation, including writes in other storage sessions.
  usageQuery({
    projectId,
    appSessionId,
    artifactRunId
  }: Pick<
    ReserveArtifactWriteRequest,
    'projectId' | 'appSessionId' | 'artifactRunId'
  >): Prisma.Sql {
    const states = Prisma.join(COUNTED_VERSION_STATES)
    return Prisma.sql`
      SELECT
        (SELECT SUM(sizeBytes) FROM ArtifactVersion
         WHERE artifactRunId = ${artifactRunId} AND state IN (${states})) AS turnBytes,
        (SELECT SUM(v.sizeBytes) FROM ArtifactLineage AS a
         JOIN ArtifactVersion AS v ON v.artifactId = a.id
         WHERE a.projectId = ${projectId} AND a.sessionId = ${appSessionId}
           AND v.state IN (${states})) AS sessionBytes
    `
  }

  reserve(request: ReserveArtifactWriteRequest): Promise<ArtifactWriteReservation> {
    return this.serialized(async () => {
      this.pruneExpired()
      const budgets = { ...LOCAL_RESOURCE_BUDGETS, ...this.options.resourceBudgets }
      assertWithinResourceBudget('file', request.fileBytes, budgets.artifactFileBytes)

      const duplicate = [...this.reservations.values()].find(
        (reservation) =>
          reservation.projectId === request.projectId &&
          reservation.appSessionId === request.appSessionId &&
          reservation.writeOperationId === request.writeOperationId
      )
      if (duplicate) {
        if (
          duplicate.fileBytes !== request.fileBytes ||
          duplicate.filename !== request.filename ||
          duplicate.artifactRunId !== request.artifactRunId
        ) {
          throw new Error(
            `Artifact write operation was reused for a different reservation: ${request.writeOperationId}`
          )
        }
        return this.publicReservation(duplicate)
      }

      const client = await this.options.getClient()
      const outstanding = [...this.reservations.values()].filter(
        (reservation) =>
          reservation.projectId === request.projectId &&
          reservation.appSessionId === request.appSessionId
      )
      // Read ownership and totals from one SQLite snapshot so a version
      // published during reservation cannot be counted twice. One JSON
      // parameter keeps large batches below SQLite's bind variable limit.
      const operationIds = outstanding.map(({ writeOperationId }) => writeOperationId)
      const persisted = operationIds.length
        ? Prisma.sql`, (SELECT json_group_array(writeOperationId) FROM ArtifactVersion
            WHERE writeOperationId IN (
              SELECT value FROM json_each(${JSON.stringify(operationIds)})
            ) AND state IN (${Prisma.join(COUNTED_VERSION_STATES)})) AS persistedIds`
        : Prisma.empty
      const [usage] = await client.$queryRaw<ReservationUsage[]>`
        SELECT (SELECT sizeBytes FROM ArtifactVersion
                WHERE writeOperationId = ${request.writeOperationId}) AS operationBytes,
               usage.turnBytes, usage.sessionBytes ${persisted}
        FROM (${this.usageQuery(request)}) AS usage
      `
      const existing = usage.operationBytes !== null
      if (existing && Number(usage.operationBytes) !== request.fileBytes) {
        throw new Error(
          `Artifact write operation was reused with a different size: ${request.writeOperationId}`
        )
      }
      const persistedOperationIds = new Set<string>(
        usage.persistedIds ? JSON.parse(usage.persistedIds) : []
      )
      const logicalOutstanding = outstanding.filter(
        (reservation) => !persistedOperationIds.has(reservation.writeOperationId)
      )
      const incomingLogicalBytes = existing ? 0 : request.fileBytes
      const outstandingSessionBytes = logicalOutstanding.reduce(
        (total, reservation) => total + reservation.fileBytes,
        0
      )
      const outstandingTurnBytes = logicalOutstanding
        .filter((reservation) => reservation.artifactRunId === request.artifactRunId)
        .reduce((total, reservation) => total + reservation.fileBytes, 0)
      await this.compatibilityUsage(
        request,
        usageBytes(usage.turnBytes) + outstandingTurnBytes + incomingLogicalBytes,
        usageBytes(usage.sessionBytes) + outstandingSessionBytes + incomingLogicalBytes,
        budgets
      )

      const physicalBytes = request.fileBytes * (existing ? 1 : 2) + RESERVATION_METADATA_BYTES
      const outstandingPhysicalBytes = [...this.reservations.values()].reduce(
        (total, reservation) => total + reservation.physicalBytes,
        0
      )
      const diskAvailable = await (this.options.getAvailableBytes ?? availableBytes)(
        this.options.storageRoot
      )
      assertDiskReserve(
        diskAvailable - outstandingPhysicalBytes,
        physicalBytes,
        budgets.diskReserveBytes
      )

      const record: ReservationRecord = {
        ...request,
        id: randomUUID(),
        expiresAt:
          (this.options.now ?? Date.now)() +
          (this.options.reservationTtlMs ?? DEFAULT_RESERVATION_TTL_MS),
        physicalBytes
      }
      this.reservations.set(record.id, record)
      return this.publicReservation(record)
    })
  }

  assertAllocation(usage: ArtifactBudgetUsage, sizeBytes: number): void {
    assertWithinResourceBudget(
      'turn',
      Number(usage.turnBytes ?? 0n) + sizeBytes,
      this.options.resourceBudgets?.artifactTurnBytes ?? LOCAL_RESOURCE_BUDGETS.artifactTurnBytes
    )
    assertWithinResourceBudget(
      'session',
      Number(usage.sessionBytes ?? 0n) + sizeBytes,
      this.options.resourceBudgets?.artifactSessionBytes ??
        LOCAL_RESOURCE_BUDGETS.artifactSessionBytes
    )
  }

  assertReserved(request: {
    reservationId: string
    projectId: string
    appSessionId: string
    artifactStorageSessionId: string
    artifactRunId: string
    writeOperationId: string
    filename: string
    actualBytes: number
  }): Promise<void> {
    return this.serialized(async () => {
      this.pruneExpired()
      const reservation = this.reservations.get(request.reservationId)
      if (!reservation) throw new Error('Artifact write reservation is missing or expired.')
      for (const field of [
        'projectId',
        'appSessionId',
        'artifactStorageSessionId',
        'artifactRunId',
        'writeOperationId',
        'filename'
      ] as const) {
        if (reservation[field] !== request[field]) {
          throw new Error(`Artifact write reservation does not match ${field}.`)
        }
      }
      if (reservation.fileBytes !== request.actualBytes) {
        throw new Error('Artifact write reservation does not match the streamed byte count.')
      }
    })
  }

  release(request: ReleaseArtifactWriteReservationRequest): Promise<void> {
    return this.serialized(async () => {
      const reservation = this.reservations.get(request.reservationId)
      if (!reservation) return
      if (
        reservation.projectId !== request.projectId ||
        reservation.appSessionId !== request.appSessionId ||
        reservation.artifactStorageSessionId !== request.artifactStorageSessionId ||
        reservation.artifactRunId !== request.artifactRunId
      ) {
        throw new Error('Artifact write reservation release scope does not match.')
      }
      this.reservations.delete(request.reservationId)
    })
  }

  releaseRun(request: {
    projectId: string
    appSessionId: string
    artifactStorageSessionId: string
    artifactRunId: string
  }): Promise<void> {
    return this.serialized(async () => {
      for (const [id, reservation] of this.reservations) {
        if (
          reservation.projectId === request.projectId &&
          reservation.appSessionId === request.appSessionId &&
          reservation.artifactStorageSessionId === request.artifactStorageSessionId &&
          reservation.artifactRunId === request.artifactRunId
        ) {
          this.reservations.delete(id)
        }
      }
    })
  }

  releaseAll(): Promise<void> {
    return this.serialized(async () => {
      this.reservations.clear()
    })
  }

  private async compatibilityUsage(
    request: ReserveArtifactWriteRequest,
    turnBytes: number,
    sessionBytes: number,
    budgets: Pick<typeof LOCAL_RESOURCE_BUDGETS, 'artifactTurnBytes' | 'artifactSessionBytes'>
  ): Promise<void> {
    const outstandingKeys = new Set(
      [...this.reservations.values()].map(
        (reservation) =>
          `${reservation.artifactStorageSessionId}\0${reservation.artifactRunId}\0${reservation.filename}`
      )
    )
    const publications = await this.options.compatibilityRepository.listPendingRunPublications(
      request.projectId
    )
    const entries: Array<{
      turn: boolean
      size: number
      isVersioned: () => Promise<boolean>
    }> = []
    for (const publication of publications) {
      // Marked handoffs carry their logical app Session and may live under a delegated storage
      // Session. Markerless legacy layouts have no stronger ownership signal, so preserve their
      // historical current-storage fallback instead of charging an unrelated Session.
      const belongsToSession = publication.marker
        ? publication.marker.sessionId === request.appSessionId
        : publication.sourceSessionId === request.artifactStorageSessionId
      if (!belongsToSession) continue
      const files = await this.options.compatibilityRepository.listPendingRunBudgetFiles({
        projectId: request.projectId,
        sessionId: publication.sourceSessionId,
        runId: publication.runId
      })
      for (const file of files) {
        const key = `${publication.sourceSessionId}\0${publication.runId}\0${file.name}`
        if (outstandingKeys.has(key)) continue
        const size = await file.size()
        if (size)
          entries.push({
            turn: publication.runId === request.artifactRunId,
            size,
            isVersioned: file.isVersioned
          })
      }
    }
    const versioned = new Map<(typeof entries)[number], boolean>()
    const isVersioned = async (entry: (typeof entries)[number]): Promise<boolean> => {
      let known = versioned.get(entry)
      if (known === undefined) {
        known = await entry.isVersioned()
        versioned.set(entry, known)
      }
      return known
    }
    // Only check a route when the unchecked bytes could still exceed the limit.
    const unversionedBytes = async (
      candidates: typeof entries,
      knownBytes: number,
      limit: number
    ): Promise<number> => {
      let remaining = candidates.reduce((total, entry) => total + entry.size, 0)
      let confirmed = 0
      if (!candidates.length || knownBytes + remaining <= limit) return 0
      for (const entry of candidates) {
        remaining -= entry.size
        if (!(await isVersioned(entry))) confirmed += entry.size
        if (knownBytes + confirmed + remaining <= limit) break
      }
      return confirmed
    }
    const turnEntries = entries.filter((entry) => entry.turn)
    const confirmedTurn = await unversionedBytes(turnEntries, turnBytes, budgets.artifactTurnBytes)
    assertWithinResourceBudget('turn', turnBytes + confirmedTurn, budgets.artifactTurnBytes)
    const knownSession = sessionBytes + confirmedTurn
    const confirmedSession = await unversionedBytes(
      entries.filter((entry) => !entry.turn),
      knownSession,
      budgets.artifactSessionBytes
    )
    assertWithinResourceBudget(
      'session',
      knownSession + confirmedSession,
      budgets.artifactSessionBytes
    )
  }

  private pruneExpired(): void {
    const now = (this.options.now ?? Date.now)()
    for (const [id, reservation] of this.reservations) {
      if (reservation.expiresAt <= now) this.reservations.delete(id)
    }
  }

  private publicReservation(record: ReservationRecord): ArtifactWriteReservation {
    return { id: record.id, fileBytes: record.fileBytes, expiresAt: record.expiresAt }
  }

  private async serialized<Result>(operation: () => Promise<Result>): Promise<Result> {
    const previous = this.tail
    let release = (): void => undefined
    this.tail = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }
}

export { ArtifactWriteBudgetOwner }
export type { ArtifactBudgetUsage, ArtifactWriteBudgetOwnerOptions }
