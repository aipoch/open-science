/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { isAbsolute, normalize } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { z } from 'zod'
import { verifyLocalFile } from './local-file-delivery.mjs'
import { verifyServiceConfigRoot } from './runtime-control.mjs'

const defaultWaitMs = 30_000
const pollIntervalMs = 250
const serviceCapability = 'agent-package-operations'
const importCapability = 'agent-package-import'
const importReadinessCapability = 'agent-package-import-readiness'
const forkCapability = 'agent-package-fork'
const exportReviewCapability = 'agent-sensitive-export-review'
const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
}
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/)
const referenceId = z.uuid()
const pathInput = z.string().min(1).max(32768)
const absolutePath = (path) => !path.includes('\0') && isAbsolute(path)
const absolutePathSchema = pathInput.refine(absolutePath)
const pathSchema = pathInput.regex(/\.science$/i).refine(absolutePath)
const projectName = z.string().trim().min(1).max(200)
const waitMsSchema = z.number().int().min(1).max(300_000).default(defaultWaitMs)
const references = {
  operationId: referenceId.optional(),
  correlationId: referenceId.optional(),
  kind: z.enum(['export', 'import', 'fork']).optional(),
  projectId: id.optional(),
  sessionId: id.optional(),
  destinationPath: pathSchema.optional(),
  sourcePath: pathSchema.optional(),
  targetProjectId: id.optional(),
  newProjectName: projectName.optional()
}

const lookup = (expected) => ({ action: 'get_package_operation', ...expected })
const unconfirmed = (expected, sensitiveExportDecision) => ({
  ...expected,
  completionStatus: 'unconfirmed',
  ...(expected.kind === 'export' || expected.destinationPath
    ? { delivery: { status: 'unconfirmed' } }
    : {}),
  ...(sensitiveExportDecision ? { sensitiveExportDecision } : {}),
  retryable: false,
  next: [
    lookup(expected),
    {
      action: 'inspect_package_state',
      message:
        'Check the original operation and destination. Do not repeat the write automatically.'
    }
  ]
})

export const matchesPackageOperation = (snapshot, expected) => {
  if (!referenceId.safeParse(snapshot?.id).success) return false
  return (
    (!expected.operationId || snapshot.id === expected.operationId) &&
    (!expected.correlationId || snapshot.agent?.correlationId === expected.correlationId) &&
    (!expected.kind || snapshot.kind === expected.kind) &&
    (!expected.projectId || snapshot.session?.projectId === expected.projectId) &&
    (!expected.sessionId || snapshot.session?.sessionId === expected.sessionId) &&
    (!expected.destinationPath || snapshot.agent?.destinationPath === expected.destinationPath) &&
    (!expected.sourcePath || snapshot.agent?.sourcePath === expected.sourcePath) &&
    (!expected.targetProjectId || snapshot.importTarget?.projectId === expected.targetProjectId) &&
    (!expected.newProjectName || snapshot.importTarget?.projectName === expected.newProjectName) &&
    (Boolean(snapshot.agent) || Boolean(expected.operationId))
  )
}

const busy = (snapshot) => ['running', 'awaiting-selection', 'cancelling'].includes(snapshot.state)

const packageValidationFailures = {
  'invalid-member-name': {
    code: 'package_invalid_member_name',
    message: 'Archive members must not start with "./". Re-export the Session with Open-Science.'
  },
  'ro-crate-mismatch': {
    code: 'package_ro_crate_mismatch',
    message:
      'RO-Crate metadata does not match the Session package. Re-export the Session with Open-Science to regenerate the manifest and RO-Crate metadata together.'
  }
}
const packageValidationFailureCodes = new Set(
  Object.values(packageValidationFailures).map(({ code }) => code)
)

const archiveMember = (value) => {
  const match = / Member: (\.\/[A-Za-z0-9][A-Za-z0-9._/-]{0,255})/.exec(value)
  return match && !match[1].split('/').includes('..') ? match[1] : undefined
}

const roCrateDifference = (value) => {
  const match =
    / File: ([A-Za-z0-9][A-Za-z0-9._/-]{0,255}); field: (contentSize|sha256|@id); expected: ([^;]*); actual: (.*?)\.(?:\s|$)/.exec(
      value
    )
  if (!match || match[1].split('/').includes('..')) return undefined
  const expected =
    match[2] === 'sha256'
      ? /^[a-f0-9]{64}$/.exec(match[3])?.[0]
      : match[2] === 'contentSize'
        ? /^\d+$/.exec(match[3])?.[0]
        : match[3] === match[1]
          ? match[3]
          : undefined
  if (expected === undefined) return undefined
  const actual =
    match[2] === 'sha256'
      ? /^[a-f0-9]{64}$/.exec(match[4])?.[0]
      : match[2] === 'contentSize'
        ? /^\d+$/.exec(match[4])?.[0]
        : match[4] === '<missing>'
          ? match[4]
          : undefined
  if (actual === undefined && match[4] !== '<redacted or missing>') return undefined
  return {
    file: match[1],
    field: match[2],
    expected,
    actual: actual ?? '<redacted or missing>'
  }
}

const validationDetails = (snapshot) => {
  if (snapshot.agent?.failure === 'invalid-member-name') {
    const member = archiveMember(snapshot.error ?? '')
    return member ? { member } : undefined
  }
  if (snapshot.agent?.failure === 'ro-crate-mismatch')
    return roCrateDifference(snapshot.error ?? '')
}

const packageFailureCode = {
  'invalid-archive': 'package_invalid_archive',
  'source-unavailable': 'package_source_unavailable',
  'requires-update': 'package_requires_update',
  'import-unconfirmed': 'package_import_unconfirmed',
  'export-receipt-unconfirmed': 'package_export_receipt_unconfirmed'
}

const operationDiagnostic = (snapshot, retryable = false) => ({
  stage: snapshot.progress?.importStage ?? snapshot.progress?.phase ?? 'unknown',
  code:
    packageValidationFailures[snapshot.agent?.failure]?.code ??
    packageFailureCode[snapshot.agent?.failure] ??
    (snapshot.kind === 'import' ? 'package_import_failed' : 'package_operation_failed'),
  ...(packageValidationFailures[snapshot.agent?.failure]
    ? {
        causeSummary: packageValidationFailures[snapshot.agent.failure].message,
        ...(validationDetails(snapshot) ? { details: validationDetails(snapshot) } : {})
      }
    : {}),
  retryable: retryable || Boolean(snapshot.cleanupPending || snapshot.result?.recovery),
  published: Boolean(snapshot.result?.imported)
})

async function verifyLocalPackage(path, digest, signal) {
  if (!digest) return undefined
  const { sizeBytes, checksum: sha256 } = digest
  if (await verifyLocalFile(path, { bytes: sizeBytes, sha256 }, signal))
    return { path, sizeBytes, sha256 }
}

async function packageStatus(snapshot, expected, signal) {
  if (!matchesPackageOperation(snapshot, expected)) {
    const observed =
      snapshot?.kind === 'export'
        ? {
            ...expected,
            kind: 'export',
            ...(snapshot.agent?.destinationPath
              ? { destinationPath: snapshot.agent.destinationPath }
              : {})
          }
        : expected
    return unconfirmed(observed)
  }
  const reference = {
    ...expected,
    kind: snapshot.kind,
    operationId: snapshot.id,
    ...(snapshot.agent?.correlationId ? { correlationId: snapshot.agent.correlationId } : {}),
    ...snapshot.session,
    ...(snapshot.agent?.destinationPath ? { destinationPath: snapshot.agent.destinationPath } : {}),
    ...(snapshot.agent?.sourcePath ? { sourcePath: snapshot.agent.sourcePath } : {}),
    ...(snapshot.importTarget?.projectId
      ? { targetProjectId: snapshot.importTarget.projectId }
      : {}),
    ...(snapshot.importTarget?.projectName
      ? { newProjectName: snapshot.importTarget.projectName }
      : {})
  }
  const { sensitiveExportReview: review, sensitiveExportDecision: decision } = snapshot
  const status = {
    ...reference,
    ...(snapshot.state !== 'succeeded' || snapshot.cleanupPending
      ? { diagnostic: operationDiagnostic(snapshot) }
      : {}),
    ...(Object.hasOwn(snapshot, 'cleanupPending')
      ? { cleanupPending: Boolean(snapshot.cleanupPending) }
      : {}),
    ...(snapshot.cleanupPending
      ? {
          cleanupPending: true,
          retryable: true,
          next: [
            {
              action: 'retry_package_cleanup',
              operationId: snapshot.id,
              ...(snapshot.agent?.correlationId
                ? { correlationId: snapshot.agent.correlationId }
                : {}),
              message:
                'Retry the cleanup for this import operation. Open-Science will inspect the original operation before removing its owned staging resources.'
            }
          ]
        }
      : {}),
    ...(decision
      ? { sensitiveExportDecision: { source: decision.source, decision: decision.decision } }
      : {})
  }
  if (review && snapshot.state === 'awaiting-selection') {
    const externalReview = review.agentDetails && review.destination === reference.destinationPath
    const { expiresAt, fileDigest } = review
    return {
      ...reference,
      completionStatus: 'pending',
      code: 'package_sensitive_content',
      message: 'The Session package contains sensitive content and is waiting for review.',
      owner: 'user',
      requiresUser: true,
      retryable: false,
      ...(externalReview
        ? {
            sensitiveExportReview: {
              destinationPath: reference.destinationPath,
              expiresAt,
              fileDigest,
              ...review.agentDetails,
              actions: ['approved', 'rejected'],
              responseCapability: 'respond_export_review'
            }
          }
        : {}),
      next: externalReview
        ? [
            {
              action: 'respond_export_review',
              operationId: snapshot.id,
              destinationPath: reference.destinationPath,
              expiresAt,
              sizeBytes: fileDigest.sizeBytes,
              sha256: fileDigest.checksum,
              source: 'user_relay',
              message:
                'Present the redacted findings, file scope and destination in this conversation. Explain that approval includes flagged content. Send approved or rejected only after the user decides on this candidate.'
            }
          ]
        : [
            {
              action: 'review_sensitive_export_in_open_science',
              ...reference,
              expiresAt,
              message:
                'Review the pending package in Open-Science Desktop on the same profile, then query this operation.'
            }
          ]
    }
  }
  if (busy(snapshot)) {
    return { ...status, completionStatus: 'pending', next: [lookup(reference)] }
  }
  if (
    snapshot.result?.recovery ||
    snapshot.agent?.failure === 'import-unconfirmed' ||
    snapshot.agent?.failure === 'export-receipt-unconfirmed'
  )
    return { ...unconfirmed(reference), diagnostic: operationDiagnostic(snapshot, true) }
  if (snapshot.state === 'succeeded') {
    if (snapshot.kind === 'export') {
      const file =
        reference.destinationPath &&
        snapshot.result?.filePath === reference.destinationPath &&
        (await verifyLocalPackage(reference.destinationPath, snapshot.result.fileDigest, signal))
      if (!file) return unconfirmed(reference, status.sensitiveExportDecision)
      return {
        ...status,
        completionStatus: 'completed',
        delivery: { status: 'verified', file }
      }
    }
    if (snapshot.kind === 'import') {
      const imported = snapshot.result?.imported
      if (
        !imported ||
        (reference.targetProjectId && imported.projectId !== reference.targetProjectId)
      )
        return unconfirmed(reference)
      return {
        ...status,
        completionStatus: 'completed',
        session: { ...imported, readOnly: true },
        ...(snapshot.result.packageSummary
          ? { packageSummary: snapshot.result.packageSummary }
          : {}),
        next: [
          ...(snapshot.cleanupPending ? (status.next ?? []) : []),
          { action: 'get_session', ...imported },
          { action: 'list_artifacts', sessionId: imported.sessionId }
        ]
      }
    }
    if (snapshot.kind === 'fork') {
      const fork = snapshot.result?.imported
      if (
        !fork ||
        !snapshot.session ||
        fork.projectId !== snapshot.session.projectId ||
        fork.sessionId === snapshot.session.sessionId
      )
        return unconfirmed(reference)
      return {
        ...reference,
        completionStatus: 'completed',
        session: { ...fork, readOnly: false },
        next: [{ action: 'get_session', ...fork }]
      }
    }
  }
  if (snapshot.state === 'cancelled')
    return {
      ...status,
      completionStatus: 'cancelled',
      retryable: false,
      ...(snapshot.agent?.failure === 'export-review-expired'
        ? {
            code: 'package_export_review_expired',
            message: 'The sensitive export review expired. No file was published.'
          }
        : {})
    }
  if (snapshot.state !== 'failed') return unconfirmed(reference)
  if (snapshot.kind === 'import') {
    const failure = importFailureDetails(snapshot.agent?.failure, snapshot)
    return {
      ...status,
      ...failure,
      completionStatus: 'failed',
      retryable: Boolean(snapshot.cleanupPending),
      ...(snapshot.cleanupPending ? { next: status.next } : {})
    }
  }
  if (snapshot.kind === 'fork') {
    const notebook = snapshot.agent?.failure === 'fork-notebook-refused'
    const pendingApproval = snapshot.agent?.failure === 'fork-waiting-approval'
    return {
      ...reference,
      completionStatus: 'failed',
      code: notebook
        ? 'NOTEBOOK_EXECUTION_REQUIRES_USER_ACTION'
        : pendingApproval
          ? 'session_busy'
          : 'package_fork_failed',
      message: notebook
        ? 'Notebook execution in the source Session was stopped. Have the user resolve the cause and send a new message in the original Session and branch in Open-Science before considering a Fork.'
        : pendingApproval
          ? 'The source Session still has an approval decision. Have the user review it in Open-Science.'
          : 'Open-Science could not create the Fork. Check that the source Session exists and is idle.',
      owner: notebook || pendingApproval ? 'user' : 'service',
      requiresUser: notebook || pendingApproval,
      retryable: false,
      next: [{ action: notebook ? 'continue_notebook_in_app' : 'get_session', ...snapshot.session }]
    }
  }
  if (snapshot.agent?.failure === 'requires-user')
    return {
      ...reference,
      completionStatus: 'failed',
      code: 'package_sensitive_content',
      message: 'Open-Science detected sensitive content and did not publish this package.',
      owner: 'user',
      requiresUser: true,
      retryable: false,
      next: [{ action: 'review_sensitive_export_in_open_science', ...reference }]
    }
  if (snapshot.agent?.failure === 'content-changed')
    return {
      ...status,
      completionStatus: 'failed',
      code: 'package_sensitive_export_changed',
      message: 'The staged package changed after review. No file was published.',
      owner: 'user',
      requiresUser: true,
      retryable: false,
      next: [lookup(reference)]
    }
  if (snapshot.agent?.failure === 'destination-conflict')
    return {
      ...status,
      completionStatus: 'failed',
      code: 'package_destination_conflict',
      message: 'The export destination already exists. Choose a new .science path.',
      owner: 'agent',
      requiresUser: false,
      retryable: false,
      next: [{ action: 'choose_new_destination' }]
    }
  return {
    ...status,
    completionStatus: 'failed',
    code: 'package_export_failed',
    message:
      'Open-Science could not save the Session package. Check the source Session and the destination directory.',
    owner: 'service',
    requiresUser: false,
    retryable: false,
    next: [lookup(reference)]
  }
}

function importFailureDetails(failure, snapshot) {
  const diagnostic = operationDiagnostic(snapshot, Boolean(snapshot.cleanupPending))
  if (packageValidationFailures[failure])
    return {
      ...packageValidationFailures[failure],
      diagnostic,
      owner: 'agent',
      requiresUser: false,
      next: [{ action: 'check_package_input' }]
    }
  if (failure === 'invalid-archive')
    return {
      code: 'package_invalid_archive',
      diagnostic,
      message:
        'The selected file is not a valid .science archive. Check or replace the source file.',
      owner: 'agent',
      requiresUser: false,
      next: [{ action: 'check_package_input' }]
    }
  if (failure === 'source-unavailable')
    return {
      code: 'package_source_unavailable',
      diagnostic,
      message:
        'The package is missing or unreadable. Check the absolute source path in this profile.',
      owner: 'agent',
      requiresUser: false,
      next: [{ action: 'check_package_input' }]
    }
  if (failure === 'requires-update')
    return {
      code: 'package_requires_update',
      diagnostic,
      message: 'The source package requires a newer version of Open-Science.',
      owner: 'deployment',
      requiresUser: true,
      next: [{ action: 'update_service' }]
    }
  return {
    code: 'package_import_failed',
    diagnostic,
    message:
      'Open-Science could not import this package. Check its contents and the selected Project.',
    owner: 'service',
    requiresUser: false,
    next: [{ action: 'inspect_package_state' }]
  }
}

async function waitForPackageOperation(client, snapshot, expected, signal) {
  while (
    matchesPackageOperation(snapshot, expected) &&
    busy(snapshot) &&
    !snapshot.sensitiveExportReview
  ) {
    await setTimeout(pollIntervalMs, undefined, { signal })
    snapshot = await client.getPackageOperation({
      operationId: expected.operationId,
      correlationId: expected.correlationId,
      signal
    })
  }
  return packageStatus(snapshot, expected, signal)
}

async function requirePackageOperations(
  client,
  signal,
  AgentError,
  capability = serviceCapability
) {
  const { taskCapabilities } = await client.health({ signal })
  if (!Array.isArray(taskCapabilities) || !taskCapabilities.includes(capability))
    throw new AgentError('unsupported_capability', { requiresUser: true })
}

export async function checkAutomaticImport({ sourcePath, expectedProfile }, context) {
  const { getClient, hasCapability, signal } = context
  const blocked = (reason, message, action) => ({
    automaticImportReady: false,
    reason,
    message,
    next: [{ action }, { action: 'manual_desktop_import' }]
  })
  if (!hasCapability('import_session')) {
    return blocked(
      'import_not_exposed',
      'This entry point does not expose import_session.',
      'list_capabilities'
    )
  }

  const timeout = AbortSignal.timeout(5_000)
  const probeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  let client
  let health
  try {
    client = await getClient(probeSignal)
    health = await client.health({ signal: probeSignal })
  } catch {
    signal?.throwIfAborted()
    return blocked(
      'backend_unavailable',
      'The selected Profile service is not reachable.',
      'check_profile'
    )
  }
  try {
    await verifyServiceConfigRoot(client.configRoot, health?.configRoot)
    if (expectedProfile) await verifyServiceConfigRoot(expectedProfile, health.configRoot)
  } catch {
    return blocked(
      'profile_mismatch',
      'The service could not verify the selected Profile.',
      'check_profile'
    )
  }
  if (
    !Array.isArray(health.taskCapabilities) ||
    !health.taskCapabilities.includes(importCapability)
  ) {
    return blocked(
      'backend_unsupported',
      'The selected service does not support local package import.',
      'update_service'
    )
  }

  const path = normalize(sourcePath)
  try {
    if (!(await stat(path)).isFile()) {
      return blocked(
        'source_unavailable',
        'Choose a local .science file.',
        'choose_local_package_path'
      )
    }
    await access(path, constants.R_OK)
  } catch {
    return blocked(
      'source_unavailable',
      'The CLI or MCP process cannot read the package file.',
      'choose_local_package_path'
    )
  }

  let source
  try {
    source = await client.checkAgentPackageSource(path, { signal: probeSignal })
  } catch (error) {
    signal?.throwIfAborted()
    if (error?.status === 404)
      return blocked(
        'backend_unsupported',
        'The selected service does not verify local package paths for automatic import.',
        'update_service'
      )
  }
  if (!source)
    return blocked(
      'backend_unavailable',
      'The service did not confirm access to the local package.',
      'check_profile'
    )
  try {
    await verifyServiceConfigRoot(client.configRoot, source.profile)
  } catch {
    return blocked(
      'profile_mismatch',
      'The service Profile changed while checking the package.',
      'check_profile'
    )
  }
  if (source.sourceReadable !== true)
    return blocked(
      'source_unavailable',
      'The backend cannot read the local package or it exceeds the archive size limit.',
      'choose_local_package_path'
    )

  return { automaticImportReady: true, profile: source.profile }
}

async function startPackageOperation(client, expected, waitMs, signal, start, AgentError) {
  const limit = AbortSignal.timeout(waitMs)
  const observation = signal ? AbortSignal.any([signal, limit]) : limit
  let snapshot
  try {
    snapshot = await start(observation)
  } catch (error) {
    if (error?.status === 404 || error?.code === 'invalid-command-arguments')
      throw new AgentError('unsupported_capability', { requiresUser: true })
    if ([400, 401, 403, 409].includes(error?.status)) throw error
    return { ...unconfirmed(expected), waitMs }
  }
  if (matchesPackageOperation(snapshot, expected))
    expected = { ...expected, operationId: snapshot.id }
  const result = await waitForPackageOperation(client, snapshot, expected, observation).catch(() =>
    unconfirmed(expected)
  )
  if (result.completionStatus === 'failed' || result.requiresUser)
    throw new AgentError(result.code, { ...result, waitMs })
  return { ...result, waitMs }
}

export const getAgentPackageCapabilities = (AgentError) => [
  {
    name: 'check_session_import',
    group: 'discovery',
    description:
      'Check automatic .science import readiness for the selected local Profile and path without starting an import. Make sure the returned Profile matches the intended destination.',
    inputSchema: z.strictObject({
      sourcePath: pathSchema.describe('Absolute path to the local .science package.'),
      expectedProfile: absolutePathSchema
        .describe('Absolute path to the intended Profile.')
        .optional()
    }),
    annotations: readOnly,
    exposure: { cli: true, mcp: true },
    probeOnly: true,
    serviceCapability: importReadinessCapability,
    handler: checkAutomaticImport
  },
  {
    name: 'export_session',
    group: 'delivery',
    description:
      'Export an existing Session to a new local .science file. Never overwrites a path or approves sensitive content. Observe the original operation after a timeout.',
    inputSchema: z.strictObject({
      projectId: id.describe('Source Project ID.'),
      sessionId: id.describe('Source Session ID.'),
      destinationPath: pathSchema.describe(
        'Absolute path for a new .science file on the shared local filesystem. Parent directory must exist.'
      ),
      waitMs: waitMsSchema.describe(
        'Maximum time to wait for the operation and verify delivery. The operation continues after this wait.'
      )
    }),
    annotations: { ...readOnly, readOnlyHint: false, idempotentHint: false },
    exposure: { cli: true, mcp: true },
    serviceCapability,
    async handler({ projectId, sessionId, destinationPath, waitMs }, { getClient, signal }) {
      const client = await getClient()
      await requirePackageOperations(client, signal, AgentError)
      const expected = {
        kind: 'export',
        projectId,
        sessionId,
        destinationPath: normalize(destinationPath),
        correlationId: randomUUID()
      }
      return startPackageOperation(
        client,
        expected,
        waitMs,
        signal,
        (observation) =>
          client.startAgentPackageExport(
            projectId,
            sessionId,
            expected.destinationPath,
            expected.correlationId,
            { signal: observation }
          ),
        AgentError
      )
    }
  },
  {
    name: 'import_session',
    group: 'delivery',
    description:
      'Import a local .science package as read-only research history when the user requests import. For automatic import, use check_session_import first and copy the intended Profile into automatic.profile. An attachment alone does not request import. Never executes its Notebook or creates a Fork. Use get_package_operation after an interrupted wait.',
    inputSchema: z
      .strictObject({
        sourcePath: pathSchema.describe('Absolute path to the local .science package.'),
        targetProjectId: id
          .describe('Existing Project ID. Do not combine with newProjectName.')
          .optional(),
        newProjectName: projectName
          .describe(
            'Name of a new Project. Omit both destinations to use the package Project name in a new Project.'
          )
          .optional(),
        waitMs: waitMsSchema.describe(
          'Maximum time to observe the import. The import may finish afterward.'
        ),
        automatic: z
          .strictObject({ profile: absolutePathSchema })
          .describe(
            'For automatic import, use the intended Profile returned by check_session_import. Omit for the original explicit import workflow.'
          )
          .optional()
      })
      .refine(({ targetProjectId, newProjectName }) => !(targetProjectId && newProjectName)),
    annotations: { ...readOnly, readOnlyHint: false, idempotentHint: false },
    exposure: { cli: true, mcp: true },
    serviceCapability: importCapability,
    async handler({ sourcePath, targetProjectId, newProjectName, waitMs, automatic }, context) {
      const { getClient, signal } = context
      if (automatic) {
        const readiness = await checkAutomaticImport(
          { sourcePath, expectedProfile: automatic.profile },
          context
        )
        if (!readiness.automaticImportReady)
          throw new AgentError('automatic_import_unavailable', { ...readiness, requiresUser: true })
      }
      const client = await getClient()
      if (!automatic) await requirePackageOperations(client, signal, AgentError, importCapability)
      const expected = {
        kind: 'import',
        sourcePath: normalize(sourcePath),
        correlationId: randomUUID(),
        ...(targetProjectId ? { targetProjectId } : {}),
        ...(newProjectName ? { newProjectName } : {})
      }
      const target = { projectId: targetProjectId, projectName: newProjectName }
      return startPackageOperation(
        client,
        expected,
        waitMs,
        signal,
        (observation) =>
          client.startAgentPackageImport(expected.sourcePath, target, expected.correlationId, {
            signal: observation
          }),
        AgentError
      )
    }
  },
  {
    name: 'fork_session',
    group: 'delivery',
    description:
      'Create a writable Fork of the specified Session only after the user explicitly agrees to create a copy. A request to run an imported Session is not by itself consent to Fork. Does not run research or continue a stopped Notebook.',
    inputSchema: z.strictObject({
      projectId: id.describe('Source Project ID.'),
      sessionId: id.describe('Source Session ID.'),
      waitMs: waitMsSchema.describe(
        'Maximum time to observe the Fork. The operation may finish afterward.'
      )
    }),
    annotations: { ...readOnly, readOnlyHint: false, idempotentHint: false },
    exposure: { cli: true, mcp: true },
    serviceCapability: forkCapability,
    async handler({ projectId, sessionId, waitMs }, { getClient, signal }) {
      const client = await getClient()
      await requirePackageOperations(client, signal, AgentError, forkCapability)
      const correlationId = randomUUID()
      return startPackageOperation(
        client,
        { kind: 'fork', projectId, sessionId, correlationId },
        waitMs,
        signal,
        (observation) =>
          client.startAgentPackageFork(projectId, sessionId, correlationId, {
            signal: observation
          }),
        AgentError
      )
    }
  },
  {
    name: 'respond_export_review',
    group: 'delivery',
    description:
      'Relay the user’s approval or rejection of one staged sensitive .science export. Use the original operationId, destination, size, SHA-256 and deadline returned by get_package_operation. Ask the user about this candidate; task delegation cannot approve it. Query the original operation to verify delivery.',
    inputSchema: z.strictObject({
      operationId: referenceId,
      destinationPath: pathSchema,
      expiresAt: z.number().int().positive(),
      sizeBytes: z.number().int().nonnegative(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      source: z.literal('user_relay'),
      decision: z.enum(['approved', 'rejected'])
    }),
    annotations: { ...readOnly, readOnlyHint: false },
    exposure: { cli: true, mcp: true },
    serviceCapability: exportReviewCapability,
    probeOnly: true,
    async handler(request, { getClient, signal }) {
      const { operationId, destinationPath } = request
      const expected = { kind: 'export', operationId, destinationPath }
      const timeout = AbortSignal.timeout(defaultWaitMs)
      const observation = signal ? AbortSignal.any([signal, timeout]) : timeout
      const client = await getClient(observation)
      await requirePackageOperations(client, observation, AgentError, exportReviewCapability)
      try {
        const snapshot = await client.respondExportReview(request, { signal: observation })
        return await packageStatus(snapshot, expected, observation)
      } catch (error) {
        if (error?.code === 'session-package-review-unavailable')
          throw new AgentError('package_export_review_unavailable', {
            ...expected,
            owner: 'user',
            message:
              'This review expired, no longer matches the candidate, or is unavailable. Check the original operation before asking the user for another decision.',
            next: [lookup(expected)]
          })
        if (error?.code === 'session-package-operation-conflict')
          throw new AgentError('package_export_review_conflict', {
            ...expected,
            owner: 'user',
            message:
              'The original operation already has a different decision or a native confirmation in progress. Query it before continuing.',
            next: [lookup(expected)]
          })
        if (error?.status === 404)
          throw new AgentError('unsupported_capability', { ...expected, requiresUser: true })
        if ([400, 401, 403].includes(error?.status)) throw error
        return unconfirmed(expected)
      }
    }
  },
  {
    name: 'get_package_operation',
    group: 'delivery',
    description:
      'Query a package operation by its original operationId or correlationId. Saved import and completed export receipts survive a backend restart. The export destination file is rechecked and additional identity fields must match. Missing evidence yields unconfirmed and does not repeat a write.',
    inputSchema: z
      .strictObject(references)
      .refine(({ operationId, correlationId }) => Boolean(operationId || correlationId)),
    annotations: readOnly,
    exposure: { cli: true, mcp: true },
    serviceCapability,
    probeOnly: true,
    async handler(expected, { getClient, signal }) {
      if (expected.destinationPath) expected.destinationPath = normalize(expected.destinationPath)
      if (expected.sourcePath) expected.sourcePath = normalize(expected.sourcePath)
      const timeout = AbortSignal.timeout(defaultWaitMs)
      const observation = signal ? AbortSignal.any([signal, timeout]) : timeout
      try {
        const client = await getClient()
        await requirePackageOperations(client, observation, AgentError)
        return await packageStatus(
          await client.getPackageOperation({
            operationId: expected.operationId,
            correlationId: expected.correlationId,
            signal: observation
          }),
          expected,
          observation
        )
      } catch (error) {
        if (error instanceof AgentError && packageValidationFailureCodes.has(error.details.code))
          throw error
        const reference = { ...expected, completionStatus: 'unconfirmed' }
        if (error instanceof AgentError || error?.status === 404)
          throw new AgentError('unsupported_capability', { ...reference, requiresUser: true })
        if ([401, 403].includes(error?.status))
          throw new AgentError('access_denied', { ...reference, requiresUser: true })
        if (error?.status === 400) throw error
        return unconfirmed(expected)
      }
    }
  },
  {
    name: 'retry_package_cleanup',
    group: 'delivery',
    description:
      'Retry cleanup for a completed or failed Session package import by its original operationId or correlationId. The operation is checked first, its existing Project and Session are preserved, and cleanup never repeats the import.',
    inputSchema: z
      .strictObject({
        operationId: referenceId.optional(),
        correlationId: referenceId.optional()
      })
      .refine(({ operationId, correlationId }) => Boolean(operationId || correlationId)),
    annotations: { ...readOnly, readOnlyHint: false, destructiveHint: true },
    exposure: { cli: true, mcp: true },
    serviceCapability,
    async handler(expected, { getClient, signal }) {
      const timeout = AbortSignal.timeout(defaultWaitMs)
      const observation = signal ? AbortSignal.any([signal, timeout]) : timeout
      let pendingStatus
      try {
        const client = await getClient(observation)
        await requirePackageOperations(client, observation, AgentError)
        const current = await client.getPackageOperation({
          operationId: expected.operationId,
          correlationId: expected.correlationId,
          signal: observation
        })
        if (!matchesPackageOperation(current, expected)) return unconfirmed(expected)
        if (!current.cleanupPending) return await packageStatus(current, expected, observation)
        pendingStatus = await packageStatus(current, expected, observation)
        return await packageStatus(
          await client.retryPackageCleanup(current.id, { signal: observation }),
          expected,
          observation
        )
      } catch (error) {
        const reference = { ...expected, completionStatus: 'unconfirmed' }
        if (error instanceof AgentError || error?.status === 404)
          throw new AgentError('unsupported_capability', { ...reference, requiresUser: true })
        if ([401, 403].includes(error?.status))
          throw new AgentError('access_denied', { ...reference, requiresUser: true })
        if (error?.status === 400) throw error
        if (pendingStatus)
          return {
            ...pendingStatus,
            cleanupPending: true,
            diagnostic: { ...pendingStatus.diagnostic, cleanup: 'retry_unconfirmed' }
          }
        return unconfirmed(expected)
      }
    }
  }
]
