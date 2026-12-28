import { SessionHistoryProjectionRepository } from './history-projection'
import type { RuntimeSessionChanges } from '../../shared/runtime-session-projection'
import { hasPendingSandboxNetworkApproval } from '../../shared/sandbox-network-approval'
import { Prisma, type PrismaClient } from '@prisma/client'
import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'

import { sessionUsageMessages, sessionUsageRuns } from '../../shared/session-usage'

import {
  earliestCurrentDelegatedAttemptStartedAt,
  hasAnswerableDelegatedQuestion,
  hasCurrentRunningDelegatedAttempt
} from '../../shared/delegated-work-projection'
import {
  type PersistedChatSession,
  type PersistedSessionStatus,
  type SessionSummary,
  type SessionUsageProjection
} from '../../shared/session-persistence'
import { deriveSessionAttention } from '../../shared/session-persistence'
import { hasLegacySessionUpload } from './legacy-upload'

// Session projection writes contend with upload publication and other metadata writes on the
// shared single-connection SQLite client. Keep transaction admission bounded, but allow the
// Windows disk contention seen during large upload batches to drain before failing the save.
// Large projections can also exceed Prisma's default five-second execution budget under load.
// Bound execution separately from admission; failed transactions still roll back atomically.
const runProjectionTransaction = async <Result>(
  client: Pick<PrismaClient, '$transaction'>,
  operation: (transaction: Prisma.TransactionClient) => Promise<Result>
): Promise<Result> => {
  const startedAt = performance.now()
  let admittedAt: number | undefined
  try {
    return await client.$transaction(
      (transaction) => {
        admittedAt = performance.now()
        return operation(transaction)
      },
      { maxWait: 30_000, timeout: 10_000 }
    )
  } catch (error) {
    const failedAt = performance.now()
    // Messages, query metadata and stacks can contain Session content or filesystem paths.
    createLogger('session-persistence').error('projection transaction failed', {
      ...diagnosticErrorFields(error),
      transactionStarted: admittedAt !== undefined,
      admissionMs: Math.round((admittedAt ?? failedAt) - startedAt),
      elapsedMs: Math.round(failedAt - startedAt),
      ...(error instanceof Prisma.PrismaClientKnownRequestError && /^P\d{4}$/.test(error.code)
        ? { prismaCode: error.code }
        : {})
    })
    throw error
  }
}

// Prisma emits this code for other reasons too. An expired commit following a successful
// callback is SQLite's explicit rejection of commit, rather than an ambiguous write error.
export const isExpiredProjectionCommit = (error: unknown): error is Error =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  error.code === 'P2028' &&
  /\bA commit cannot be executed on an expired transaction\b/i.test(error.message)

const PROJECTION_STATE_ID = 'session-projection'
// Rebuild the derived catalog once so older rows discover all pending recovery work.
const PROJECTION_VERSION = 8
const SESSION_NUMBER_SEQUENCE_ID = 'global'
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)
const MAX_SQLITE_INT = 2_147_483_647

// An in-process allocation receipt, never part of Session JSON or the database schema. Repository
// publication may pass this token back to commitSave once to reuse the validated projection.
export type PreparedSessionSave = {
  session: PersistedChatSession
  created: boolean
}
const PERSISTED_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'idle',
  'running',
  'waiting-for-user',
  'waiting-permission',
  'waiting-plan-approval',
  'error'
] satisfies readonly PersistedSessionStatus[])

type ProjectionClient = () => Promise<PrismaClient>

type SessionProjection = Readonly<{
  summary: Omit<SessionSummary, 'number'>
  turnUsage: Array<{
    messageId: string
    frameworkId: string | null
    providerId: string | null
    model: string | null
    completedAtMs: bigint
    inputTokens: bigint
    cacheTokens: bigint
    cachedReadTokens: bigint | null
    cachedWriteTokens: bigint | null
    outputTokens: bigint
    modelCallCount: number | null
    isRootFrame: boolean
  }>
  modelCalls: Array<{
    messageId: string
    callId: string
    callIndex: number
    sourceInvocationId: string | null
    frameworkId: string | null
    providerId: string | null
    backendId: string | null
    model: string | null
    inputTokens: bigint
    cacheTokens: bigint
    cachedReadTokens: bigint | null
    cachedWriteTokens: bigint | null
    outputTokens: bigint
    contextUsedTokens: bigint | null
    contextWindowSize: bigint | null
  }>
  sessionDetailsUsage: Array<{
    eventId: string
    source: 'session-details'
    frameworkId: string
    providerId: string | null
    model: string | null
    completedAtMs: bigint
    inputTokens: bigint
    cacheTokens: bigint
    cachedReadTokens: bigint | null
    cachedWriteTokens: bigint | null
    outputTokens: bigint
    modelCallCount: number | null
  }>
  runs: Array<{ messageId: string; createdAtMs: bigint }>
  artifactRefs: Array<{ artifactId: string; artifactCreatedAtMs: bigint | null }>
}>

const assertProjectionStorageShape = (projection: SessionProjection): void => {
  const assertText = (value: unknown, field: string): void => {
    if (typeof value !== 'string') {
      throw new Error(`Session projection ${field} must be a string.`)
    }
  }
  const assertNonEmptyText = (value: unknown, field: string): void => {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(`Session projection ${field} must be a non-empty string.`)
    }
  }
  const assertStatus = (value: unknown, field: string): void => {
    if (typeof value !== 'string' || !PERSISTED_SESSION_STATUSES.has(value)) {
      throw new Error(`Session projection ${field} must be a persisted Session status.`)
    }
  }
  const assertInt = (value: number, field: string): void => {
    if (!Number.isSafeInteger(value) || value < 0 || value > MAX_SQLITE_INT) {
      throw new Error(`Session projection ${field} must fit a non-negative SQLite Int.`)
    }
  }
  const assertSafeNumber = (value: number, field: string): void => {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Session projection ${field} must be a non-negative safe integer.`)
    }
  }
  const assertBigInt = (value: bigint, field: string): void => {
    if (value < 0n || value > MAX_SAFE_INTEGER_BIGINT) {
      throw new Error(`Session projection ${field} must be a non-negative safe integer.`)
    }
  }
  const assertNullableNonEmptyText = (value: string | null, field: string): void => {
    if (value !== null) assertNonEmptyText(value, field)
  }
  const assertNullableBigInt = (value: bigint | null, field: string): void => {
    if (value !== null) assertBigInt(value, field)
  }
  const assertNullablePositiveBigInt = (value: bigint | null, field: string): void => {
    if (value !== null && (value <= 0n || value > MAX_SAFE_INTEGER_BIGINT)) {
      throw new Error(`Session projection ${field} must be a positive safe integer.`)
    }
  }
  const assertUnique = (values: string[], field: string): void => {
    if (new Set(values).size !== values.length) {
      throw new Error(`Session projection ${field} must be unique.`)
    }
  }

  for (const field of ['id', 'projectId'] as const) {
    assertNonEmptyText(projection.summary[field], field)
  }
  assertText(projection.summary.title, 'title')
  assertStatus(projection.summary.status, 'status')
  assertStatus(projection.summary.presentedStatus, 'presentedStatus')
  for (const field of ['activeMessageCount', 'artifactCount', 'filesRevision'] as const) {
    assertInt(projection.summary[field], field)
  }
  for (const field of ['revision', 'createdAt', 'updatedAt'] as const) {
    assertSafeNumber(projection.summary[field], field)
  }
  if (projection.summary.archivedAt !== undefined) {
    assertSafeNumber(projection.summary.archivedAt, 'archivedAt')
  }
  if (projection.summary.presentedActivityAt !== undefined) {
    assertSafeNumber(projection.summary.presentedActivityAt, 'presentedActivityAt')
  }

  for (const usage of projection.turnUsage) {
    assertNonEmptyText(usage.messageId, 'turnUsage.messageId')
    assertNullableNonEmptyText(usage.frameworkId, 'turnUsage.frameworkId')
    assertNullableNonEmptyText(usage.providerId, 'turnUsage.providerId')
    assertNullableNonEmptyText(usage.model, 'turnUsage.model')
    assertBigInt(usage.completedAtMs, 'turnUsage.completedAtMs')
    assertBigInt(usage.inputTokens, 'turnUsage.inputTokens')
    assertBigInt(usage.cacheTokens, 'turnUsage.cacheTokens')
    assertNullableBigInt(usage.cachedReadTokens, 'turnUsage.cachedReadTokens')
    assertNullableBigInt(usage.cachedWriteTokens, 'turnUsage.cachedWriteTokens')
    assertBigInt(usage.outputTokens, 'turnUsage.outputTokens')
    if (usage.modelCallCount !== null) assertInt(usage.modelCallCount, 'turnUsage.modelCallCount')
  }
  for (const usage of projection.sessionDetailsUsage) {
    assertNonEmptyText(usage.eventId, 'sessionDetailsUsage.eventId')
    assertNonEmptyText(usage.frameworkId, 'sessionDetailsUsage.frameworkId')
    assertNullableNonEmptyText(usage.providerId, 'sessionDetailsUsage.providerId')
    assertNullableNonEmptyText(usage.model, 'sessionDetailsUsage.model')
    assertBigInt(usage.completedAtMs, 'sessionDetailsUsage.completedAtMs')
    assertBigInt(usage.inputTokens, 'sessionDetailsUsage.inputTokens')
    assertBigInt(usage.cacheTokens, 'sessionDetailsUsage.cacheTokens')
    assertNullableBigInt(usage.cachedReadTokens, 'sessionDetailsUsage.cachedReadTokens')
    assertNullableBigInt(usage.cachedWriteTokens, 'sessionDetailsUsage.cachedWriteTokens')
    assertBigInt(usage.outputTokens, 'sessionDetailsUsage.outputTokens')
    if (usage.modelCallCount !== null) {
      assertInt(usage.modelCallCount, 'sessionDetailsUsage.modelCallCount')
      if (usage.modelCallCount === 0) {
        throw new Error('Session projection sessionDetailsUsage.modelCallCount must be positive.')
      }
    }
  }
  assertUnique(
    projection.turnUsage.map(({ messageId }) => messageId),
    'turnUsage.messageId'
  )
  for (const call of projection.modelCalls) {
    assertNonEmptyText(call.messageId, 'modelCall.messageId')
    assertNonEmptyText(call.callId, 'modelCall.callId')
    assertInt(call.callIndex, 'modelCall.callIndex')
    assertNullableNonEmptyText(call.sourceInvocationId, 'modelCall.sourceInvocationId')
    assertNullableNonEmptyText(call.frameworkId, 'modelCall.frameworkId')
    assertNullableNonEmptyText(call.providerId, 'modelCall.providerId')
    assertNullableNonEmptyText(call.backendId, 'modelCall.backendId')
    assertNullableNonEmptyText(call.model, 'modelCall.model')
    assertBigInt(call.inputTokens, 'modelCall.inputTokens')
    assertBigInt(call.cacheTokens, 'modelCall.cacheTokens')
    assertNullableBigInt(call.cachedReadTokens, 'modelCall.cachedReadTokens')
    assertNullableBigInt(call.cachedWriteTokens, 'modelCall.cachedWriteTokens')
    assertBigInt(call.outputTokens, 'modelCall.outputTokens')
    assertNullableBigInt(call.contextUsedTokens, 'modelCall.contextUsedTokens')
    assertNullablePositiveBigInt(call.contextWindowSize, 'modelCall.contextWindowSize')
  }
  assertUnique(
    projection.modelCalls.map(({ callId }) => callId),
    'modelCall.callId'
  )
  assertUnique(
    projection.modelCalls.map(({ messageId, callIndex }) => `${messageId}\0${callIndex}`),
    'modelCall.messageId/callIndex'
  )
  for (const run of projection.runs) {
    assertNonEmptyText(run.messageId, 'run.messageId')
    assertBigInt(run.createdAtMs, 'run.createdAtMs')
  }
  assertUnique(
    projection.runs.map(({ messageId }) => messageId),
    'run.messageId'
  )
  for (const artifact of projection.artifactRefs) {
    assertNonEmptyText(artifact.artifactId, 'artifactRef.artifactId')
    if (artifact.artifactCreatedAtMs !== null) {
      assertBigInt(artifact.artifactCreatedAtMs, 'artifactRef.artifactCreatedAtMs')
    }
  }
}

const finiteNonNegativeInteger = (value: number | undefined): number =>
  value !== undefined && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0

const toBigInt = (value: number | undefined): bigint => BigInt(finiteNonNegativeInteger(value))

const toOptionalBigInt = (value: number | undefined): bigint | null =>
  value === undefined ? null : toBigInt(value)

const chunksOf = <Value>(values: readonly Value[], size: number): Value[][] => {
  const chunks: Value[][] = []
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size))
  }
  return chunks
}

const presentedStatus = (session: PersistedChatSession): PersistedSessionStatus => {
  if (session.packageOrigin) return deriveSessionAttention(session) ? 'error' : 'idle'
  if (
    session.runtimeContext?.permission?.state === 'pending' ||
    hasPendingSandboxNetworkApproval(session) ||
    session.status === 'waiting-permission'
  ) {
    return 'waiting-permission'
  }
  if (session.status === 'waiting-for-user') return 'waiting-for-user'
  if (
    session.status === 'waiting-plan-approval' ||
    session.runtimeContext?.plan?.approval === 'pending'
  ) {
    return 'waiting-plan-approval'
  }
  if (hasAnswerableDelegatedQuestion(session)) return 'waiting-for-user'
  if (
    session.activeRun !== undefined ||
    session.status === 'running' ||
    hasCurrentRunningDelegatedAttempt(session)
  ) {
    return 'running'
  }
  if (deriveSessionAttention(session)) return 'error'
  return 'idle'
}

const projectionMessages = sessionUsageMessages

const hasPendingArtifact = (session: PersistedChatSession): boolean => {
  const pendingArtifactIds = new Set(
    (session.artifacts ?? [])
      .filter(
        (artifact) =>
          typeof artifact.path === 'string' && artifact.path.split(/[\\/]+/).includes('.pending')
      )
      .map(({ id }) => id)
  )
  return projectionMessages(session).some(({ message }) =>
    message.artifactIds?.some((artifactId) => pendingArtifactIds.has(artifactId))
  )
}

export const buildSessionProjection = (session: PersistedChatSession): SessionProjection => {
  const turnUsage: SessionProjection['turnUsage'][number][] = []
  const modelCalls: SessionProjection['modelCalls'][number][] = []
  const sessionDetailsUsage: SessionProjection['sessionDetailsUsage'][number][] = []
  const messages = projectionMessages(session)
  const runs = sessionUsageRuns(session, messages).map((run) => ({
    messageId: run.messageId,
    createdAtMs: toBigInt(run.createdAt)
  }))
  const associatedArtifactCreatedAt = new Map<string, number>()
  const runtimeSegments = new Map(
    (session.conversationGraph?.runtimeSegments ?? []).map((segment) => [segment.id, segment])
  )
  const details = session.sessionDetailsGeneration
  if (
    !session.packageOrigin &&
    details &&
    'completedAt' in details &&
    'frameworkId' in details &&
    details.frameworkId &&
    'usage' in details &&
    details.usage
  ) {
    sessionDetailsUsage.push({
      eventId: details.requestId,
      source: 'session-details',
      frameworkId: details.frameworkId,
      providerId: details.providerId || null,
      model: details.model || null,
      completedAtMs: toBigInt(details.completedAt),
      inputTokens: toBigInt(details.usage.inputTokens),
      cacheTokens: toBigInt(details.usage.cacheTokens),
      cachedReadTokens: toOptionalBigInt(details.usage.cachedReadTokens),
      cachedWriteTokens: toOptionalBigInt(details.usage.cachedWriteTokens),
      outputTokens: toBigInt(details.usage.outputTokens),
      modelCallCount:
        details.usage.turnCount === undefined || details.usage.turnCount <= 0
          ? null
          : finiteNonNegativeInteger(details.usage.turnCount)
    })
  }

  for (const { message, isRootFrame, runtimeSegmentId, inherited } of messages) {
    const associationTimestamp = message.completedAt ?? message.createdAt
    for (const artifactId of message.artifactIds ?? []) {
      const current = associatedArtifactCreatedAt.get(artifactId)
      if (
        Number.isFinite(associationTimestamp) &&
        associationTimestamp >= 0 &&
        (current === undefined || associationTimestamp < current)
      ) {
        associatedArtifactCreatedAt.set(artifactId, associationTimestamp)
      }
    }

    if (inherited) continue

    if (message.role !== 'agent' || !message.turnUsage) continue
    const runtimeSegment = runtimeSegmentId ? runtimeSegments.get(runtimeSegmentId) : undefined
    turnUsage.push({
      messageId: message.id,
      frameworkId: runtimeSegment?.frameworkId ?? session.agentFrameworkId ?? null,
      providerId: runtimeSegment?.providerId ?? null,
      model: runtimeSegment?.model ?? session.agentModel ?? null,
      completedAtMs: toBigInt(message.completedAt ?? message.updatedAt ?? message.createdAt),
      inputTokens: toBigInt(message.turnUsage.inputTokens),
      cacheTokens: toBigInt(message.turnUsage.cacheTokens),
      cachedReadTokens: toOptionalBigInt(message.turnUsage.cachedReadTokens),
      cachedWriteTokens: toOptionalBigInt(message.turnUsage.cachedWriteTokens),
      outputTokens: toBigInt(message.turnUsage.outputTokens),
      modelCallCount:
        message.turnUsage.turnCount === undefined
          ? null
          : finiteNonNegativeInteger(message.turnUsage.turnCount),
      isRootFrame
    })
    for (const call of message.modelCallUsage ?? []) {
      modelCalls.push({
        messageId: message.id,
        callId: call.id,
        callIndex: call.index,
        sourceInvocationId: call.sourceInvocationId ?? null,
        frameworkId: runtimeSegment?.frameworkId ?? session.agentFrameworkId ?? null,
        providerId: runtimeSegment?.providerId ?? null,
        backendId: runtimeSegment?.backendId ?? session.agentBackendId ?? null,
        model: runtimeSegment?.model ?? session.agentModel ?? null,
        inputTokens: toBigInt(call.inputTokens),
        cacheTokens: toBigInt(call.cacheTokens),
        cachedReadTokens: toOptionalBigInt(call.cachedReadTokens),
        cachedWriteTokens: toOptionalBigInt(call.cachedWriteTokens),
        outputTokens: toBigInt(call.outputTokens),
        contextUsedTokens: toOptionalBigInt(call.contextUsedTokens),
        contextWindowSize: toOptionalBigInt(call.contextWindowSize)
      })
    }
  }

  const artifactCreatedAt = new Map<string, bigint | null>()
  for (const artifact of session.artifacts ?? []) {
    const timestamp =
      artifact.createdAt !== undefined &&
      Number.isFinite(artifact.createdAt) &&
      artifact.createdAt >= 0
        ? toBigInt(artifact.createdAt)
        : associatedArtifactCreatedAt.has(artifact.id)
          ? toBigInt(associatedArtifactCreatedAt.get(artifact.id))
          : null
    if (!artifactCreatedAt.has(artifact.id) || timestamp !== null) {
      artifactCreatedAt.set(artifact.id, timestamp)
    }
  }
  const artifactRefs = [...artifactCreatedAt].map(([artifactId, artifactCreatedAtMs]) => ({
    artifactId,
    artifactCreatedAtMs
  }))
  const status = presentedStatus(session)
  const runningActivityAt = [
    session.status === 'running' ? session.activeRun?.startedAt : undefined,
    earliestCurrentDelegatedAttemptStartedAt(session)
  ].filter((value): value is number => value !== undefined)
  const presentedActivityAt =
    status === 'running' && runningActivityAt.length > 0
      ? Math.min(...runningActivityAt)
      : session.updatedAt

  return {
    summary: {
      ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
      id: session.id,
      projectId: session.projectId,
      title: session.title,
      status: session.status,
      presentedStatus: status,
      pinned: session.pinned === true,
      ...(session.archivedAt !== undefined ? { archivedAt: session.archivedAt } : {}),
      revision: finiteNonNegativeInteger(session.revision),
      activeMessageCount: session.messages.length,
      artifactCount: artifactRefs.length,
      filesRevision: finiteNonNegativeInteger(session.filesRevision),
      createdAt: finiteNonNegativeInteger(session.createdAt),
      updatedAt: finiteNonNegativeInteger(session.updatedAt),
      presentedActivityAt: finiteNonNegativeInteger(presentedActivityAt),
      needsStartupRecovery:
        !session.packageOrigin &&
        (session.activeRun !== undefined ||
          session.status === 'running' ||
          session.status === 'waiting-permission' ||
          session.runtimeContext?.permission?.state === 'pending' ||
          session.runtimeContext?.networkApprovals?.some(
            (approval) => approval.state === 'pending' || approval.state === 'continuing'
          ) ||
          session.promptPreparation !== undefined ||
          (session.sessionDetailsGenerationEligible === true &&
            !session.sessionDetailsGeneration &&
            session.sessionDetailsSource !== 'manual') ||
          session.sessionDetailsGeneration?.status === 'queued' ||
          session.sessionDetailsGeneration?.status === 'running' ||
          (session.sessionDetailsGeneration?.status === 'failed' &&
            session.sessionDetailsGeneration.startedAt === undefined &&
            session.sessionDetailsSource === 'fallback') ||
          hasLegacySessionUpload(session) ||
          hasCurrentRunningDelegatedAttempt(session) ||
          hasPendingArtifact(session))
    },
    turnUsage,
    modelCalls,
    sessionDetailsUsage,
    runs,
    artifactRefs
  }
}

export const assertSessionProjectionStorageShape = (session: PersistedChatSession): void => {
  assertProjectionStorageShape(buildSessionProjection(session))
}

const sessionData = (
  projection: SessionProjection,
  number: number
): Prisma.SessionUncheckedCreateInput => ({
  number,
  id: projection.summary.id,
  projectId: projection.summary.projectId,
  parentSessionId: projection.summary.parentSessionId ?? null,
  title: projection.summary.title,
  status: projection.summary.status,
  presentedStatus: projection.summary.presentedStatus,
  pinned: projection.summary.pinned,
  archivedAtMs:
    projection.summary.archivedAt === undefined ? null : toBigInt(projection.summary.archivedAt),
  revision: BigInt(projection.summary.revision),
  activeMessageCount: projection.summary.activeMessageCount,
  artifactCount: projection.summary.artifactCount,
  filesRevision: projection.summary.filesRevision,
  createdAtMs: BigInt(projection.summary.createdAt),
  updatedAtMs: BigInt(projection.summary.updatedAt),
  presentedActivityAtMs:
    projection.summary.presentedActivityAt === undefined
      ? null
      : BigInt(projection.summary.presentedActivityAt),
  needsStartupRecovery: projection.summary.needsStartupRecovery,
  sourceByteLength: null,
  sourceMtimeMs: null,
  deletedAtMs: null
})

// Compare only the projected scalar fields: database rows also include their Session foreign key.
// This deliberately keeps full projection construction/readback for compatibility with legacy
// snapshots and reconciliation, while avoiding writes to unchanged historical rows.
const sameProjectedFields = (existing: object, next: object): boolean =>
  Object.entries(next).every(([field, value]) => Reflect.get(existing, field) === value)

const diffProjectionRows = <Row extends object>(
  existing: readonly Row[],
  next: readonly Row[],
  identity: (row: Row) => string
): {
  added: Row[]
  changed: Array<{ before: Row; after: Row }>
  removed: string[]
} => {
  const remaining = new Map(existing.map((row) => [identity(row), row]))
  const added: Row[] = []
  const changed: Array<{ before: Row; after: Row }> = []
  for (const row of next) {
    const id = identity(row)
    const before = remaining.get(id)
    remaining.delete(id)
    if (!before) added.push(row)
    else if (!sameProjectedFields(before, row)) changed.push({ before, after: row })
  }
  return { added, changed, removed: [...remaining.keys()] }
}

const reconcileChildren = async (
  tx: Prisma.TransactionClient,
  sessionId: string,
  projection: SessionProjection
): Promise<void> => {
  const [existingTurns, existingCalls, existingRuns, existingArtifacts] = await Promise.all([
    tx.sessionTurnUsage.findMany({ where: { sessionId } }),
    tx.sessionModelCallUsage.findMany({ where: { sessionId } }),
    tx.sessionRun.findMany({ where: { sessionId } }),
    tx.sessionArtifactRef.findMany({ where: { sessionId } })
  ])
  const turns = diffProjectionRows<SessionProjection['turnUsage'][number]>(
    existingTurns,
    projection.turnUsage,
    ({ messageId }) => messageId
  )
  const calls = diffProjectionRows<SessionProjection['modelCalls'][number]>(
    existingCalls,
    projection.modelCalls,
    ({ callId }) => callId
  )
  const runs = diffProjectionRows<SessionProjection['runs'][number]>(
    existingRuns,
    projection.runs,
    ({ messageId }) => messageId
  )
  const artifacts = diffProjectionRows<SessionProjection['artifactRefs'][number]>(
    existingArtifacts,
    projection.artifactRefs,
    ({ artifactId }) => artifactId
  )

  // A call has both a stable ID and a unique (message, index) position. Vacate only changed
  // positions before inserting their replacements, so swaps and moves cannot violate that index.
  // This also detaches a moved call before its former turn is removed by the cascading FK.
  const movedCalls = calls.changed.filter(
    ({ before, after }) =>
      before.messageId !== after.messageId || before.callIndex !== after.callIndex
  )
  const movedCallIds = new Set(movedCalls.map(({ after }) => after.callId))
  for (const callIds of chunksOf([...calls.removed, ...movedCallIds], 500)) {
    await tx.sessionModelCallUsage.deleteMany({ where: { sessionId, callId: { in: callIds } } })
  }
  for (const messageIds of chunksOf(turns.removed, 500)) {
    await tx.sessionTurnUsage.deleteMany({ where: { sessionId, messageId: { in: messageIds } } })
  }
  if (turns.added.length > 0) {
    await tx.sessionTurnUsage.createMany({
      data: turns.added.map((usage) => ({ sessionId, ...usage }))
    })
  }
  for (const { after } of turns.changed) {
    await tx.sessionTurnUsage.update({
      where: { sessionId_messageId: { sessionId, messageId: after.messageId } },
      data: after
    })
  }
  const addedCalls = [...calls.added, ...movedCalls.map(({ after }) => after)]
  if (addedCalls.length > 0) {
    await tx.sessionModelCallUsage.createMany({
      data: addedCalls.map((usage) => ({ sessionId, ...usage }))
    })
  }
  for (const { after } of calls.changed) {
    if (movedCallIds.has(after.callId)) continue
    await tx.sessionModelCallUsage.update({
      where: { sessionId_callId: { sessionId, callId: after.callId } },
      data: after
    })
  }
  // Completed auxiliary consumption is a durable fact, independent of the active title task.
  // Keep first-write-wins semantics and leave other sources and older generation facts untouched.
  if (projection.sessionDetailsUsage.length > 0) {
    const existing = new Set(
      (
        await tx.sessionAuxiliaryTurnUsage.findMany({
          where: {
            sessionId,
            eventId: { in: projection.sessionDetailsUsage.map(({ eventId }) => eventId) }
          },
          select: { eventId: true }
        })
      ).map(({ eventId }) => eventId)
    )
    const added = projection.sessionDetailsUsage.filter(({ eventId }) => !existing.has(eventId))
    if (added.length > 0) {
      await tx.sessionAuxiliaryTurnUsage.createMany({
        data: added.map((usage) => ({ sessionId, ...usage }))
      })
    }
  }
  for (const messageIds of chunksOf(runs.removed, 500)) {
    await tx.sessionRun.deleteMany({ where: { sessionId, messageId: { in: messageIds } } })
  }
  if (runs.added.length > 0) {
    await tx.sessionRun.createMany({ data: runs.added.map((run) => ({ sessionId, ...run })) })
  }
  for (const { after } of runs.changed) {
    await tx.sessionRun.update({
      where: { sessionId_messageId: { sessionId, messageId: after.messageId } },
      data: after
    })
  }
  for (const artifactIds of chunksOf(artifacts.removed, 500)) {
    await tx.sessionArtifactRef.deleteMany({
      where: { sessionId, artifactId: { in: artifactIds } }
    })
  }
  if (artifacts.added.length > 0) {
    await tx.sessionArtifactRef.createMany({
      data: artifacts.added.map((artifact) => ({ sessionId, ...artifact }))
    })
  }
  for (const { after } of artifacts.changed) {
    await tx.sessionArtifactRef.update({
      where: { sessionId_artifactId: { sessionId, artifactId: after.artifactId } },
      data: after
    })
  }
}

const toSummary = (row: {
  parentSessionId: string | null
  number: number
  id: string
  projectId: string
  title: string
  status: string
  presentedStatus: string
  pinned: boolean
  archivedAtMs: bigint | null
  revision: bigint
  activeMessageCount: number
  artifactCount: number
  filesRevision: number
  createdAtMs: bigint
  updatedAtMs: bigint
  presentedActivityAtMs: bigint | null
  needsStartupRecovery: boolean
}): SessionSummary => ({
  number: row.number,
  id: row.id,
  projectId: row.projectId,
  ...(row.parentSessionId ? { parentSessionId: row.parentSessionId } : {}),
  title: row.title,
  status: row.status as PersistedSessionStatus,
  presentedStatus: row.presentedStatus as PersistedSessionStatus,
  pinned: row.pinned,
  ...(row.archivedAtMs !== null ? { archivedAt: Number(row.archivedAtMs) } : {}),
  revision: Number(row.revision),
  activeMessageCount: row.activeMessageCount,
  artifactCount: row.artifactCount,
  filesRevision: row.filesRevision,
  createdAt: Number(row.createdAtMs),
  updatedAt: Number(row.updatedAtMs),
  ...(row.presentedActivityAtMs !== null
    ? { presentedActivityAt: Number(row.presentedActivityAtMs) }
    : {}),
  needsStartupRecovery: row.needsStartupRecovery
})

export class SessionProjectionRepository {
  private readonly preparedProjections = new WeakMap<
    PreparedSessionSave,
    { session: PersistedChatSession; projection: SessionProjection }
  >()

  readonly history: SessionHistoryProjectionRepository

  constructor(private readonly client: ProjectionClient) {
    this.history = new SessionHistoryProjectionRepository(client)
  }

  async isReady(): Promise<boolean> {
    const client = await this.client()
    const [state, pendingCount] = await Promise.all([
      client.sessionProjectionState.findUnique({ where: { id: PROJECTION_STATE_ID } }),
      client.pendingSessionReconciliation.count()
    ])
    return state?.projectionVersion === PROJECTION_VERSION && pendingCount === 0
  }

  async isInitialized(): Promise<boolean> {
    const client = await this.client()
    const state = await client.sessionProjectionState.findUnique({
      where: { id: PROJECTION_STATE_ID }
    })
    return state?.projectionVersion === PROJECTION_VERSION
  }

  async pending(): Promise<
    Array<{ sessionId: string; projectId: string; operation: 'save' | 'delete' }>
  > {
    const client = await this.client()
    const pending = await client.pendingSessionReconciliation.findMany({
      select: { sessionId: true, projectId: true, operation: true },
      orderBy: { markedAt: 'asc' }
    })
    return pending.map((entry) => {
      if (entry.operation !== 'save' && entry.operation !== 'delete') {
        throw new Error('Pending Session reconciliation operation is invalid.')
      }
      return { ...entry, operation: entry.operation }
    })
  }

  async clearForRebuild(): Promise<void> {
    const client = await this.client()
    await client.$transaction([
      client.sessionProjectionState.deleteMany(),
      client.session.deleteMany({
        where: { deletedAtMs: null, project: { deletedAt: null } }
      }),
      client.pendingSessionReconciliation.deleteMany()
    ])
  }

  async numberAssignments(): Promise<Array<{ id: string; number: number }>> {
    const client = await this.client()
    return client.session.findMany({ select: { id: true, number: true } })
  }

  async discussionChildCandidates(
    projectId: string,
    parentSessionId: string
  ): Promise<Array<{ id: string; indexedChild: boolean }>> {
    const client = await this.client()
    // An interrupted child save can leave its parent only in JSON until reconciliation.
    const [children, pending] = await Promise.all([
      client.session.findMany({
        where: { projectId, parentSessionId, deletedAtMs: null },
        select: { id: true }
      }),
      client.pendingSessionReconciliation.findMany({
        where: { projectId, operation: 'save' },
        select: { sessionId: true }
      })
    ])
    const indexed = new Set(children.map(({ id }) => id))
    return [
      ...children.map(({ id }) => ({ id, indexedChild: true })),
      ...pending
        .filter(({ sessionId }) => !indexed.has(sessionId))
        .map(({ sessionId }) => ({ id: sessionId, indexedChild: false }))
    ]
  }

  async deletedSessionScopes(): Promise<Map<string, boolean>> {
    const client = await this.client()
    const rows = await client.session.findMany({
      where: { deletedAtMs: { not: null } },
      select: { projectId: true, id: true }
    })
    const scopes = new Map(rows.map((row) => [row.projectId + ':' + row.id, false]))
    if (scopes.size) {
      const origins = await client.fileOriginSession.findMany({
        where: { state: { in: ['deleting', 'deleted'] } },
        select: { projectId: true, sessionId: true }
      })
      for (const origin of origins) {
        const scope = origin.projectId + ':' + origin.sessionId
        if (scopes.has(scope)) scopes.set(scope, true)
      }
    }
    return scopes
  }

  async isDeleted(projectId: string, id: string): Promise<boolean> {
    const client = await this.client()
    return !!(await client.session.findFirst({
      where: { projectId, id, deletedAtMs: { not: null } },
      select: { id: true }
    }))
  }

  async pendingSaveMarker(sessionId: string): Promise<string | undefined> {
    const client = await this.client()
    const marker = await client.pendingSessionReconciliation.findUnique({ where: { sessionId } })
    if (!marker) return undefined
    if (marker.operation === 'delete') throw new Error('Cannot save a Session being deleted.')
    return JSON.stringify([marker.projectId, marker.operation, marker.markedAt])
  }

  async prepareSave(
    session: PersistedChatSession,
    onPrepared?: () => void
  ): Promise<PreparedSessionSave> {
    const client = await this.client()
    const projection = buildSessionProjection(session)
    assertProjectionStorageShape(projection)
    const allocate = async (
      tx: Prisma.TransactionClient
    ): Promise<{ number: number; created: boolean }> => {
      const project = await tx.project.findFirst({
        where: { id: session.projectId, deletedAt: null },
        select: { id: true }
      })
      if (!project) throw new Error('Cannot save a Session for a deleted Project.')
      const existing = await tx.session.findUnique({ where: { id: session.id } })
      if (session.parentSessionId && existing?.parentSessionId !== session.parentSessionId) {
        const parentId = session.parentSessionId
        if (
          await tx.session.findFirst({
            where: { id: parentId, projectId: session.projectId, deletedAtMs: { not: null } },
            select: { id: true }
          })
        )
          throw new Error('The discussion source was permanently deleted.')
        if (
          await tx.pendingSessionReconciliation.findFirst({
            where: { sessionId: parentId, projectId: session.projectId, operation: 'delete' },
            select: { sessionId: true }
          })
        )
          throw new Error('The discussion source is being deleted.')
      }
      if (existing && existing.deletedAtMs !== null)
        throw new Error('Cannot save a deleted Session.')
      if (existing && existing.projectId !== session.projectId) {
        throw new Error('Cannot move a Session to another Project.')
      }
      await tx.pendingSessionReconciliation.upsert({
        where: { sessionId: session.id },
        create: { sessionId: session.id, projectId: session.projectId, operation: 'save' },
        update: { projectId: session.projectId, operation: 'save', markedAt: new Date() }
      })
      if (existing) return { number: existing.number, created: false }
      const preferredNumber = session.number
      let number: number
      if (preferredNumber !== undefined) {
        const sequence = await tx.sessionNumberSequence.findUnique({
          where: { id: SESSION_NUMBER_SEQUENCE_ID }
        })
        const nextNumber = preferredNumber + 1
        if (!sequence) {
          await tx.sessionNumberSequence.create({
            data: { id: SESSION_NUMBER_SEQUENCE_ID, nextNumber }
          })
        } else if (sequence.nextNumber < nextNumber) {
          await tx.sessionNumberSequence.update({
            where: { id: SESSION_NUMBER_SEQUENCE_ID },
            data: { nextNumber }
          })
        }
        number = preferredNumber
      } else {
        const sequence = await tx.sessionNumberSequence.upsert({
          where: { id: SESSION_NUMBER_SEQUENCE_ID },
          create: { id: SESSION_NUMBER_SEQUENCE_ID, nextNumber: 2 },
          update: { nextNumber: { increment: 1 } }
        })
        number = sequence.nextNumber - 1
      }
      const created = await tx.session.create({ data: sessionData(projection, number) })
      return { number: created.number, created: true }
    }
    const allocation = await runProjectionTransaction(client, async (tx) => {
      const result = await allocate(tx)
      onPrepared?.()
      return result
    })
    const prepared: PreparedSessionSave = {
      session:
        session.number === allocation.number ? session : { ...session, number: allocation.number },
      created: allocation.created
    }
    this.preparedProjections.set(prepared, {
      session: { ...prepared.session },
      projection
    })
    return prepared
  }

  // The Repository must first prove that this failed first publication left no JSON authority,
  // including recoverable temporary files. Never reuse its number or remove an existing tombstone.
  async abortUnpublishedSave({ session, created }: PreparedSessionSave): Promise<void> {
    if (!created) return
    const client = await this.client()
    await runProjectionTransaction(client, async (tx) => {
      const pending = await tx.pendingSessionReconciliation.findUnique({
        where: { sessionId: session.id }
      })
      if (pending?.projectId !== session.projectId || pending.operation !== 'save') {
        throw new Error('Cannot discard a Session allocation whose pending operation has changed.')
      }
      // Auxiliary usage has no Session foreign key; preserve its owner in the same transaction.
      const auxiliaryUsage = await tx.sessionAuxiliaryTurnUsage.findFirst({
        where: { sessionId: session.id },
        select: { eventId: true }
      })
      if (auxiliaryUsage) {
        throw new Error('Cannot discard a Session allocation that has changed.')
      }
      const removed = await tx.session.deleteMany({
        where: {
          id: session.id,
          projectId: session.projectId,
          number: session.number,
          revision: BigInt(session.revision ?? 0),
          deletedAtMs: null,
          turnUsage: { none: {} },
          runs: { none: {} },
          artifactRefs: { none: {} }
        }
      })
      if (removed.count !== 1) {
        throw new Error('Cannot discard a Session allocation that has changed.')
      }
      await tx.pendingSessionReconciliation.deleteMany({ where: { sessionId: session.id } })
    })
  }

  async commitSave(
    session: PersistedChatSession,
    prepared?: PreparedSessionSave,
    history?: {
      sourceFingerprint: string
      changes?: RuntimeSessionChanges
      previousSourceFingerprint?: string
    }
  ): Promise<void> {
    const number = session.number
    if (number === undefined) throw new Error('Session projection requires a number.')
    const receipt = prepared && this.preparedProjections.get(prepared)
    if (prepared) this.preparedProjections.delete(prepared)
    // Only the Repository's short prepare -> publish -> commit window opts into reuse. It treats
    // nested payloads as immutable and only changes the top-level revision after number allocation.
    // In-place nested mutation during that window is unsupported; all other callers build afresh.
    // Keep an independent shallow snapshot so replacing a field on prepared.session cannot hide a
    // candidate change. Foreign, consumed, or changed receipts always take the validated full path.
    const sameCandidate =
      receipt &&
      Object.keys(session).filter((field) => field !== 'revision').length ===
        Object.keys(receipt.session).filter((field) => field !== 'revision').length &&
      Object.entries(receipt.session).every(
        ([field, value]) => field === 'revision' || Reflect.get(session, field) === value
      )
    const projection = sameCandidate
      ? {
          ...receipt.projection,
          summary: {
            ...receipt.projection.summary,
            revision: finiteNonNegativeInteger(session.revision)
          }
        }
      : buildSessionProjection(session)
    assertProjectionStorageShape(projection)
    const client = await this.client()
    await runProjectionTransaction(client, async (tx) => {
      const project = await tx.project.findFirst({
        where: { id: session.projectId, deletedAt: null },
        select: { id: true }
      })
      if (!project) throw new Error('Cannot save a Session for a deleted Project.')
      const existing = await tx.session.findUnique({ where: { id: session.id } })
      if (!existing || existing.deletedAtMs !== null) {
        throw new Error('Cannot save a deleted Session.')
      }
      if (existing.projectId !== session.projectId) {
        throw new Error('Cannot move a Session to another Project.')
      }
      const summary = sessionData(projection, number)
      if (!sameProjectedFields(existing, summary)) {
        await tx.session.update({ where: { id: session.id }, data: summary })
      }
      await reconcileChildren(tx, session.id, projection)
      if (history)
        await this.history.sync(
          session,
          history.sourceFingerprint,
          history.changes && history.previousSourceFingerprint
            ? { changes: history.changes, sourceFingerprint: history.previousSourceFingerprint }
            : undefined,
          tx
        )
      await tx.pendingSessionReconciliation.deleteMany({ where: { sessionId: session.id } })
    })
  }

  // Replays a pending JSON write even after its Project has become an invisible tombstone. The
  // Session row and number were allocated when the pending marker was created, so reconciliation
  // updates only that existing identity and cannot create new authority for a deleted Project.
  async commitReconciliation(session: PersistedChatSession): Promise<void> {
    const projection = buildSessionProjection(session)
    assertProjectionStorageShape(projection)
    const client = await this.client()
    await runProjectionTransaction(client, async (tx) => {
      const existing = await tx.session.findUnique({ where: { id: session.id } })
      if (!existing) throw new Error('Pending Session projection identity is missing.')
      if (existing.deletedAtMs !== null) {
        await tx.pendingSessionReconciliation.deleteMany({ where: { sessionId: session.id } })
        return
      }
      const summary = sessionData(projection, session.number ?? existing.number)
      if (!sameProjectedFields(existing, summary)) {
        await tx.session.update({ where: { id: session.id }, data: summary })
      }
      await reconcileChildren(tx, session.id, projection)
      await tx.pendingSessionReconciliation.deleteMany({ where: { sessionId: session.id } })
    })
  }

  async markPending(
    projectId: string,
    sessionId: string,
    operation: 'save' | 'delete' = 'save'
  ): Promise<void> {
    const client = await this.client()
    await runProjectionTransaction(client, async (tx) => {
      if (operation === 'delete') {
        const existing = await tx.session.findUnique({
          where: { id: sessionId },
          select: { projectId: true }
        })
        if (existing && existing.projectId !== projectId) {
          throw new Error('Cannot delete a Session owned by another Project.')
        }
      }
      await tx.pendingSessionReconciliation.upsert({
        where: { sessionId },
        create: { sessionId, projectId, operation },
        update: { projectId, operation, markedAt: new Date() }
      })
    })
  }

  async clearPendingDelete(projectId: string, sessionId: string): Promise<void> {
    const client = await this.client()
    await client.pendingSessionReconciliation.deleteMany({
      where: { projectId, sessionId, operation: 'delete' }
    })
  }

  async commitDelete(
    projectId: string,
    sessionId: string,
    options: { retainDeleteIntent?: boolean } = {}
  ): Promise<void> {
    const client = await this.client()
    await runProjectionTransaction(client, async (tx) => {
      const existing = await tx.session.findUnique({
        where: { id: sessionId },
        select: { projectId: true }
      })
      if (existing && existing.projectId !== projectId) {
        throw new Error('Cannot delete a Session owned by another Project.')
      }
      // Only a durable explicit delete intent authorizes private-data cleanup. Projection
      // repair can also call commitDelete for absent JSON after a pending save.
      const pending = await tx.pendingSessionReconciliation.findUnique({ where: { sessionId } })
      if (pending?.projectId === projectId && pending.operation === 'delete') {
        await tx.bookmark.deleteMany({ where: { projectId, sessionId } })
      }
      await this.history.delete(sessionId, tx)
      // Unreadable unindexed saves cannot block the tombstone. Keep the explicit intent
      // for replay so a repaired child can be detached without inferring deletion from absence.
      if (!options.retainDeleteIntent || pending?.operation !== 'delete') {
        await tx.pendingSessionReconciliation.deleteMany({ where: { projectId, sessionId } })
      }
      if (!existing) return
      await tx.sessionTurnUsage.deleteMany({ where: { sessionId } })
      await tx.sessionAuxiliaryTurnUsage.deleteMany({ where: { sessionId } })
      await tx.sessionRun.deleteMany({ where: { sessionId } })
      await tx.sessionArtifactRef.deleteMany({ where: { sessionId } })
      await tx.session.updateMany({
        where: { id: sessionId, projectId, deletedAtMs: null },
        data: { deletedAtMs: BigInt(Date.now()) }
      })
    })
  }

  async deleteProjectHistory(projectId: string): Promise<void> {
    await (await this.client()).sessionHistoryIndex.deleteMany({ where: { projectId } })
  }

  async replaceAll(sessions: readonly PersistedChatSession[]): Promise<void> {
    const client = await this.client()
    const liveProjectIds = new Set(
      (
        await client.project.findMany({
          where: { deletedAt: null },
          select: { id: true }
        })
      ).map(({ id }) => id)
    )
    const existingLiveIds = new Set(
      (
        await client.session.findMany({
          where: { deletedAtMs: null },
          select: { id: true }
        })
      ).map(({ id }) => id)
    )
    const deletedIds = new Set(
      (
        await client.session.findMany({
          where: { deletedAtMs: { not: null } },
          select: { id: true }
        })
      ).map(({ id }) => id)
    )
    const preservedInvalidIds = new Set<string>()
    const projected = sessions
      .filter(({ id, projectId }) => !deletedIds.has(id) && liveProjectIds.has(projectId))
      .flatMap((session) => {
        const number = session.number
        if (number === undefined) throw new Error('Backfilled Session is missing its number.')
        try {
          const projection = buildSessionProjection(session)
          assertProjectionStorageShape(projection)
          return [{ session: { ...session, number }, projection }]
        } catch (error) {
          if (existingLiveIds.has(session.id)) preservedInvalidIds.add(session.id)
          createLogger('session-persistence').warn('Skipping invalid Session projection row', {
            ...diagnosticErrorFields(error),
            sessionId: session.id,
            projectId: session.projectId
          })
          return []
        }
      })
    const turnUsage = projected.flatMap(({ session, projection }) =>
      projection.turnUsage.map((usage) => ({ sessionId: session.id, ...usage }))
    )
    const modelCalls = projected.flatMap(({ session, projection }) =>
      projection.modelCalls.map((usage) => ({ sessionId: session.id, ...usage }))
    )
    const sessionDetailsUsage = projected.flatMap(({ session, projection }) =>
      projection.sessionDetailsUsage.map((usage) => ({ sessionId: session.id, ...usage }))
    )
    const runs = projected.flatMap(({ session, projection }) =>
      projection.runs.map((run) => ({ sessionId: session.id, ...run }))
    )
    const artifactRefs = projected.flatMap(({ session, projection }) =>
      projection.artifactRefs.map((artifact) => ({ sessionId: session.id, ...artifact }))
    )
    const nextNumber =
      projected.reduce((maximum, { session }) => Math.max(maximum, session.number), 0) + 1
    const currentSequence = await client.sessionNumberSequence.findUnique({
      where: { id: SESSION_NUMBER_SEQUENCE_ID }
    })
    const liveSessionIds = projected.map(({ session }) => session.id)
    const writes: Prisma.PrismaPromise<unknown>[] = [
      client.session.deleteMany({
        where: {
          deletedAtMs: null,
          id: { notIn: [...preservedInvalidIds] },
          OR: [
            { project: { deletedAt: null } },
            ...(liveSessionIds.length > 0 ? [{ id: { in: liveSessionIds } }] : [])
          ]
        }
      })
    ]
    // Source-side title generation is historical evidence, never local model usage.
    for (const chunk of chunksOf(
      projected.filter(({ session }) => session.packageOrigin),
      200
    )) {
      writes.push(
        client.sessionAuxiliaryTurnUsage.deleteMany({
          where: { sessionId: { in: chunk.map(({ session }) => session.id) } }
        })
      )
    }
    for (const chunk of chunksOf(projected, 40)) {
      writes.push(
        client.session.createMany({
          data: chunk.map(({ session, projection }) => sessionData(projection, session.number))
        })
      )
    }
    for (const chunk of chunksOf(turnUsage, 100)) {
      writes.push(client.sessionTurnUsage.createMany({ data: chunk }))
    }
    for (const chunk of chunksOf(modelCalls, 100)) {
      writes.push(client.sessionModelCallUsage.createMany({ data: chunk }))
    }
    for (const usage of sessionDetailsUsage) {
      writes.push(
        client.sessionAuxiliaryTurnUsage.upsert({
          where: { sessionId_eventId: { sessionId: usage.sessionId, eventId: usage.eventId } },
          create: usage,
          update: {}
        })
      )
    }
    for (const chunk of chunksOf(runs, 200)) {
      writes.push(client.sessionRun.createMany({ data: chunk }))
    }
    for (const chunk of chunksOf(artifactRefs, 200)) {
      writes.push(client.sessionArtifactRef.createMany({ data: chunk }))
    }
    writes.push(
      client.sessionNumberSequence.upsert({
        where: { id: SESSION_NUMBER_SEQUENCE_ID },
        create: { id: SESSION_NUMBER_SEQUENCE_ID, nextNumber },
        update: { nextNumber: Math.max(currentSequence?.nextNumber ?? 1, nextNumber) }
      }),
      client.pendingSessionReconciliation.deleteMany(),
      client.sessionProjectionState.upsert({
        where: { id: PROJECTION_STATE_ID },
        create: {
          id: PROJECTION_STATE_ID,
          projectionVersion: PROJECTION_VERSION,
          completedAt: new Date()
        },
        update: { projectionVersion: PROJECTION_VERSION, completedAt: new Date() }
      })
    )
    await client.$transaction(writes)
  }

  async findArtifactSessions(
    artifactId: string
  ): Promise<Array<{ projectId: string; sessionId: string }>> {
    const client = await this.client()
    const refs = await client.sessionArtifactRef.findMany({
      where: {
        artifactId,
        session: { deletedAtMs: null, project: { deletedAt: null } }
      },
      orderBy: [{ session: { updatedAtMs: 'desc' } }, { sessionId: 'asc' }],
      select: { sessionId: true, session: { select: { projectId: true } } }
    })
    return refs.map(({ sessionId, session }) => ({ sessionId, projectId: session.projectId }))
  }

  async list(): Promise<SessionSummary[]> {
    const client = await this.client()
    return (
      await client.session.findMany({
        where: { deletedAtMs: null, project: { deletedAt: null } },
        orderBy: [{ updatedAtMs: 'desc' }, { id: 'asc' }]
      })
    ).map(toSummary)
  }

  async usage(): Promise<SessionUsageProjection> {
    const client = await this.client()
    const [
      projects,
      sessions,
      usage,
      auxiliaryUsage,
      runs,
      artifacts,
      classificationUsage,
      translationUsage
    ] = await client.$transaction([
      client.project.findMany({ select: { createdAt: true } }),
      client.session.findMany({
        where: { deletedAtMs: null },
        select: { id: true, createdAtMs: true }
      }),
      client.sessionTurnUsage.findMany({ where: { session: { deletedAtMs: null } } }),
      client.sessionAuxiliaryTurnUsage.findMany(),
      client.sessionRun.findMany({
        where: { session: { deletedAtMs: null } },
        select: { createdAtMs: true }
      }),
      client.sessionArtifactRef.findMany({
        where: { session: { deletedAtMs: null } },
        select: { artifactId: true, artifactCreatedAtMs: true }
      }),
      client.classificationUsage.findMany({
        select: {
          scenario: true,
          occurredAt: true,
          inputTokens: true,
          outputTokens: true,
          usageIncomplete: true
        }
      }),
      client.pdfTranslationUsage.findMany({
        select: {
          occurredAt: true,
          inputTokens: true,
          cacheTokens: true,
          outputTokens: true,
          usageIncomplete: true
        }
      })
    ])
    const liveSessionIds = new Set(sessions.map(({ id }) => id))
    const artifactCreatedAt = new Map<string, number | undefined>()
    for (const artifact of artifacts) {
      const timestamp =
        artifact.artifactCreatedAtMs === null ? undefined : Number(artifact.artifactCreatedAtMs)
      const current = artifactCreatedAt.get(artifact.artifactId)
      if (current === undefined || (timestamp !== undefined && timestamp < current)) {
        artifactCreatedAt.set(artifact.artifactId, timestamp)
      }
    }
    return {
      projectCreatedAt: projects.map(({ createdAt }) => createdAt.getTime()),
      sessionCreatedAt: sessions.map(({ createdAtMs }) => Number(createdAtMs)),
      artifactCreatedAt: [...artifactCreatedAt.values()].filter(
        (timestamp): timestamp is number => timestamp !== undefined
      ),
      runsAt: runs.map(({ createdAtMs }) => Number(createdAtMs)),
      usageEvents: [
        ...usage.map((event) => ({
          timestamp: Number(event.completedAtMs),
          inputTokens: Number(event.inputTokens),
          cacheTokens: Number(event.cacheTokens),
          outputTokens: Number(event.outputTokens)
        })),
        ...auxiliaryUsage.flatMap((event) =>
          liveSessionIds.has(event.sessionId)
            ? [
                {
                  ...(event.source === 'classification'
                    ? { source: 'classification' as const }
                    : {}),
                  timestamp: Number(event.completedAtMs),
                  inputTokens: Number(event.inputTokens),
                  cacheTokens: Number(event.cacheTokens),
                  outputTokens: Number(event.outputTokens)
                }
              ]
            : []
        ),
        ...translationUsage.map((event) => ({
          source: 'literature-translation' as const,
          timestamp: event.occurredAt.getTime(),
          inputTokens: Number(event.inputTokens ?? 0n),
          cacheTokens: Number(event.cacheTokens ?? 0n),
          outputTokens: Number(event.outputTokens ?? 0n),
          usageIncomplete: event.usageIncomplete
        })),
        ...classificationUsage.map((event) => ({
          source: event.scenario.startsWith('literature-')
            ? ('literature-classification' as const)
            : ('classification' as const),
          scenario: event.scenario,
          timestamp: event.occurredAt.getTime(),
          inputTokens: Number(event.inputTokens ?? 0n),
          cacheTokens: 0,
          outputTokens: Number(event.outputTokens ?? 0n),
          usageIncomplete: event.usageIncomplete
        }))
      ],
      totalArtifacts: artifactCreatedAt.size
    }
  }
}
