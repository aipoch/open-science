import { PENDING_RUN_DIRECTORY } from '../notebook/pending-run-files'
import {
  packageResearchFilmsSchema,
  researchFilmStorageKeys,
  packageOperationReplayFilmsSchema,
  packageSceneVideoFilmsSchema,
  packageFilms
} from './research-films-contract'
import { imageTaskSchema } from '../../shared/image-task'
import { writeStoredImageTask } from '../image-model/stored-tasks'
import { Prisma, type PrismaClient } from '@prisma/client'
import {
  indexPortableEvidence,
  installLaneLogs,
  portableEvidenceSchema,
  remapLogEvidence
} from '../artifacts/execution-evidence-log'
import { writeDurableJsonFile } from '@aipoch/durable-files'
import { sessionPackageReceiptSchema } from '../../shared/session-package'
import { allocateWebEvidenceIdentities, parsePackageWebEvidence } from './web-evidence'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveManagedProjectFileAnnotationIdentity } from '../../shared/annotations'
import { type PersistedArtifactExecutionSnapshot } from '../../shared/artifact-provenance'
import {
  createArtifactVersionLocator,
  parseArtifactVersionLocator
} from '../../shared/artifact-version-locator'
import { parseOwnedExecutionFileEvidenceSummary } from '../../shared/execution-file-evidence'
import {
  createLiteratureAttachmentVersionReference,
  parseLiteratureAttachmentVersionReference
} from '../../shared/literature-attachment-reference'
import type { SessionPackageManifest, SessionPackageRequest } from '../../shared/session-package'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { createUploadVersionReference, parseUploadVersionReference } from '../../shared/uploads'
import { canonicalJson, sha256, type CanonicalJson } from '../artifacts/provenance-canonical'
import { matchingReproductionRecipes } from '../artifacts/reproducibility-host'
import { validatePackageLiterature } from './literature'
import { packageLiteratureSchema } from './literature-contract'
import { validatePackagePdfNotes } from './pdf-notes'
import type { NativeRow, NativeTable, PackageRecords } from './records-contract'
import { COLUMNS } from './records-contract'
import { packageReproducibilitySchema } from './reproducibility-contract'
export { type NativeRow, type NativeTable, type PackageRecords } from './records-contract'

import type { NotebookRunDocument } from '../../shared/notebook'
import { resolveStorageKey } from '../artifacts/provenance-storage'
import type { FileDigest } from '../bounded-file-io'
import type { VerifiedArchive } from './archive'
import { createPackageMaterializer } from './materialize'
import { createFrameNotebookLane } from '../notebook/lane-identity'
import { NotebookRunRepository } from '../notebook/repository'
import { assertPackageSourcePath, readPackageJson, fileChecksum } from './archive'
import { readExecutionEvidence } from './execution-evidence'
import { packageHistorySchema } from './history-schema'
const tableNames = Object.keys(COLUMNS) as NativeTable[]
export const packageNativeTables: readonly NativeTable[] = tableNames
const encodeRow = (table: NativeTable, row: object): NativeRow => {
  const source = row as Record<string, unknown>
  return Object.fromEntries(
    COLUMNS[table].split(' ').map((key) => {
      const value = source[key]
      return [
        key,
        value instanceof Date
          ? value.toISOString()
          : typeof value === 'bigint'
            ? value.toString()
            : (value ?? null)
      ]
    })
  ) as NativeRow
}

export const captureNativeRecords = async (
  client: PrismaClient,
  request: SessionPackageRequest,
  additionalVersionIds: readonly string[] = []
): Promise<PackageRecords> => {
  const scope = { projectId: request.projectId, sessionId: request.sessionId }
  const artifactIds = new Set(
    (
      await client.artifactVersion.findMany({ where: { artifact: scope }, select: { id: true } })
    ).map((row) => row.id)
  )
  const uploadIds = new Set(
    (
      await client.uploadVersion.findMany({ where: { uploadFile: scope }, select: { id: true } })
    ).map((row) => row.id)
  )
  const reviewIds = new Set(
    (await client.review.findMany({ where: scope, select: { id: true } })).map((row) => row.id)
  )
  for (const row of await client.artifactVersion.findMany({
    where: { id: { in: [...additionalVersionIds] } },
    select: { id: true }
  }))
    artifactIds.add(row.id)
  for (const row of await client.uploadVersion.findMany({
    where: { id: { in: [...additionalVersionIds] } },
    select: { id: true }
  }))
    uploadIds.add(row.id)
  if (additionalVersionIds.some((id) => !artifactIds.has(id) && !uploadIds.has(id)))
    throw new Error('Session or Notebook references missing file evidence.')
  // Visit each dependency once per capture. Do not cache across captures: export's final
  // consistency check must observe fresh source authority, including linked foreign Sessions.
  const visitedArtifacts = new Set<string>()
  const visitedUploads = new Set<string>()
  const visitedReviews = new Set<string>()
  const visitedFindings = new Set<string>()
  const resolvedSources = new Set(additionalVersionIds)
  const unvisited = (ids: Set<string>, visited: Set<string>): string[] => {
    const next = [...ids].filter((id) => !visited.has(id))
    for (const id of next) visited.add(id)
    return next
  }
  // Traverse exact upstream versions and derivations, never an entire foreign conversation or its
  // unrelated outputs. Review dispositions and their cause Reviews belong to the same closure.
  for (;;) {
    const count = artifactIds.size + uploadIds.size + reviewIds.size
    if (count > 10000)
      throw new Error('Session package dependency closure exceeds the record limit.')
    const nextArtifacts = unvisited(artifactIds, visitedArtifacts)
    const nextUploads = unvisited(uploadIds, visitedUploads)
    const nextReviews = unvisited(reviewIds, visitedReviews)
    const versions = nextArtifacts.length
      ? await client.artifactVersion.findMany({
          where: { id: { in: nextArtifacts } },
          select: { basedOnVersionId: true }
        })
      : []
    const uploads = nextUploads.length
      ? await client.uploadVersion.findMany({
          where: { id: { in: nextUploads } },
          select: { basedOnVersionId: true }
        })
      : []
    const inputs = nextArtifacts.length
      ? await client.artifactVersionInput.findMany({
          where: { artifactVersionId: { in: nextArtifacts } },
          select: { sourceArtifactVersionId: true, sourceUploadVersionId: true }
        })
      : []
    const findings =
      nextArtifacts.length || nextReviews.length
        ? await client.finding.findMany({
            where: {
              OR: [{ reviewId: { in: nextReviews } }, { artifactVersionId: { in: nextArtifacts } }]
            },
            select: { id: true, reviewId: true, artifactVersionId: true }
          })
        : []
    const nextFindings = unvisited(new Set(findings.map((row) => row.id)), visitedFindings)
    const dispositions = nextFindings.length
      ? await client.reviewFindingDisposition.findMany({
          where: { sourceFindingId: { in: nextFindings } },
          select: { causeReviewId: true, assessedArtifactVersionId: true }
        })
      : []
    const reviews = nextReviews.length
      ? await client.review.findMany({
          where: { id: { in: nextReviews } },
          select: { scope: true }
        })
      : []
    const reviewSources = new Set<string>()
    for (const review of reviews) {
      const scope = JSON.parse(review.scope)
      for (const id of scope.artifactVersionIds ?? []) {
        if (typeof id !== 'string') throw new Error('Invalid Review Artifact reference.')
        artifactIds.add(id)
      }
      const sourceIds: string[] = scope.sourceDocumentVersionIds ?? []
      if (!Array.isArray(sourceIds) || sourceIds.some((id) => typeof id !== 'string'))
        throw new Error('Invalid Review source reference.')
      for (const id of sourceIds) if (!resolvedSources.has(id)) reviewSources.add(id)
    }
    if (reviewSources.size) {
      const sourceIds = [...reviewSources]
      for (const row of await client.artifactVersion.findMany({
        where: { id: { in: sourceIds } },
        select: { id: true }
      }))
        artifactIds.add(row.id)
      for (const row of await client.uploadVersion.findMany({
        where: { id: { in: sourceIds } },
        select: { id: true }
      }))
        uploadIds.add(row.id)
      if (sourceIds.some((id) => !artifactIds.has(id) && !uploadIds.has(id)))
        throw new Error('Review references missing source evidence.')
      for (const id of sourceIds) resolvedSources.add(id)
    }
    for (const row of versions) if (row.basedOnVersionId) artifactIds.add(row.basedOnVersionId)
    for (const row of uploads) if (row.basedOnVersionId) uploadIds.add(row.basedOnVersionId)
    for (const row of inputs) {
      if (row.sourceArtifactVersionId) artifactIds.add(row.sourceArtifactVersionId)
      if (row.sourceUploadVersionId) uploadIds.add(row.sourceUploadVersionId)
    }
    for (const row of findings) {
      reviewIds.add(row.reviewId)
      if (row.artifactVersionId) artifactIds.add(row.artifactVersionId)
    }
    for (const row of dispositions) {
      if (row.causeReviewId) reviewIds.add(row.causeReviewId)
      if (row.assessedArtifactVersionId) artifactIds.add(row.assessedArtifactVersionId)
    }
    if (count === artifactIds.size + uploadIds.size + reviewIds.size) break
  }
  const versions = await client.artifactVersion.findMany({
    where: { id: { in: [...artifactIds] } },
    orderBy: { id: 'asc' }
  })
  const uploadVersions = await client.uploadVersion.findMany({
    where: { id: { in: [...uploadIds] } },
    orderBy: { id: 'asc' }
  })
  if (versions.length !== artifactIds.size || uploadVersions.length !== uploadIds.size)
    throw new Error('Session package references a missing immutable Version.')
  if (
    versions.some((row) => row.state === 'staging') ||
    uploadVersions.some((row) => row.state !== 'ready')
  )
    throw new Error('Wait for file writes to finish before exporting.')
  const lineages = await client.artifactLineage.findMany({
    where: { id: { in: versions.map((row) => row.artifactId) } },
    orderBy: { id: 'asc' }
  })
  const uploads = await client.uploadFile.findMany({
    where: { id: { in: uploadVersions.map((row) => row.uploadFileId) } },
    orderBy: { id: 'asc' }
  })
  const inputs = await client.artifactVersionInput.findMany({
    where: { artifactVersionId: { in: [...artifactIds] } },
    orderBy: { id: 'asc' }
  })
  const messageSnapshots = await client.artifactMessageSnapshot.findMany({
    where: {
      id: { in: versions.flatMap((row) => (row.messageSnapshotId ? [row.messageSnapshotId] : [])) }
    },
    orderBy: { id: 'asc' }
  })
  const origins = await client.fileOriginSession.findMany({
    where: {
      OR: [...lineages, ...uploads, ...messageSnapshots].map((row) => ({
        projectId: row.projectId,
        sessionId: row.sessionId
      }))
    },
    orderBy: [{ projectId: 'asc' }, { sessionId: 'asc' }]
  })
  const reviews = await client.review.findMany({
    where: { id: { in: [...reviewIds] } },
    orderBy: { id: 'asc' }
  })
  if (reviews.some((row) => row.lifecycle === 'running'))
    throw new Error('Wait for Reviews to finish before exporting.')
  const findings = await client.finding.findMany({
    where: { reviewId: { in: reviews.map((row) => row.id) } },
    orderBy: { id: 'asc' }
  })
  const dispositions = await client.reviewFindingDisposition.findMany({
    where: { sourceFindingId: { in: findings.map((row) => row.id) } },
    orderBy: { id: 'asc' }
  })
  const reviewSnapshots = await client.reviewScopeSnapshot.findMany({
    where: { reviewId: { in: reviews.map((row) => row.id) } },
    orderBy: { id: 'asc' }
  })
  return {
    schemaVersion: 1,
    tables: {
      UploadFile: uploads.map((row) => encodeRow('UploadFile', row)),
      UploadVersion: uploadVersions.map((row) => encodeRow('UploadVersion', row)),
      ArtifactVersionInput: inputs.map((row) => encodeRow('ArtifactVersionInput', row)),
      ArtifactMessageSnapshot: messageSnapshots.map((row) =>
        encodeRow('ArtifactMessageSnapshot', row)
      ),
      Review: reviews.map((row) => encodeRow('Review', row)),
      Finding: findings.map((row) => encodeRow('Finding', row)),
      ReviewFindingDisposition: dispositions.map((row) =>
        encodeRow('ReviewFindingDisposition', row)
      ),
      ReviewScopeSnapshot: reviewSnapshots.map((row) => encodeRow('ReviewScopeSnapshot', row)),
      FileOriginSession: origins.map((row) => encodeRow('FileOriginSession', row)),
      ArtifactLineage: lineages.map((row) => encodeRow('ArtifactLineage', row)),
      ArtifactVersion: versions.map((row) => encodeRow('ArtifactVersion', row))
    }
  }
}

export const parseNativeRecords = (value: unknown): PackageRecords => {
  if (
    !value ||
    typeof value !== 'object' ||
    !('schemaVersion' in value) ||
    value.schemaVersion !== 1 ||
    !('tables' in value) ||
    !value.tables ||
    typeof value.tables !== 'object'
  )
    throw new Error('Unsupported package records.')
  if ('imageTasks' in value && value.imageTasks !== undefined)
    z.array(imageTaskSchema).parse(value.imageTasks)
  if ('logEvidence' in value) portableEvidenceSchema.parse(value.logEvidence)
  if ('researchFilms' in value && value.researchFilms !== undefined)
    packageResearchFilmsSchema.parse(value.researchFilms)
  if ('operationReplayFilms' in value && value.operationReplayFilms !== undefined)
    packageOperationReplayFilmsSchema.parse(value.operationReplayFilms)
  if ('sceneVideoFilms' in value && value.sceneVideoFilms !== undefined)
    packageSceneVideoFilmsSchema.parse(value.sceneVideoFilms)
  if ('literature' in value && value.literature !== undefined)
    packageLiteratureSchema.parse(value.literature)
  const tables = value.tables as Record<string, unknown>
  if ('reproducibility' in value && value.reproducibility !== undefined)
    packageReproducibilitySchema.parse(value.reproducibility)
  if ('history' in value && value.history !== undefined) packageHistorySchema.parse(value.history)
  const webEvidence =
    'webEvidence' in value && value.webEvidence !== undefined
      ? parsePackageWebEvidence(value.webEvidence)
      : undefined
  if (Object.keys(tables).length !== tableNames.length)
    throw new Error('Unsupported package record tables.')
  let count = 0
  for (const table of tableNames) {
    const rows = tables[table]
    if (!Array.isArray(rows)) throw new Error('Missing package record table.')
    count += rows.length
    if (count > 10000) throw new Error('Session package contains too many records.')
    const columns = COLUMNS[table].split(' ')
    for (const row of rows) {
      if (
        !row ||
        typeof row !== 'object' ||
        Object.keys(row).length !== columns.length ||
        columns.some((key) => !Object.hasOwn(row, key))
      )
        throw new Error('Unsupported package record columns.')
      if (
        Object.values(row).some(
          (item) => item !== null && !['string', 'number', 'boolean'].includes(typeof item)
        )
      )
        throw new Error('Invalid package record value.')
    }
  }
  validatePackageLiterature(value as PackageRecords)
  validatePackagePdfNotes(value as PackageRecords)
  return { ...value, webEvidence } as PackageRecords
}

export const nativeStorageKeys = (records: PackageRecords): string[] => [
  ...researchFilmStorageKeys(packageFilms(records)),
  ...new Set(
    Object.values(records.tables).flatMap((rows) =>
      rows.flatMap((row) =>
        Object.entries(row).flatMap(([key, value]) =>
          /(?:StorageKey|storageKey)$/.test(key) && typeof value === 'string' ? [value] : []
        )
      )
    )
  )
]

// Only canonical, published UploadVersion bodies whose path has no other record role.
export const immutableUploadKeys = (records: PackageRecords): Set<string> => {
  const owners = new Map(records.tables.UploadFile.map((row) => [row.id, row]))
  const keys = new Set<string>()
  for (const version of records.tables.UploadVersion) {
    const owner = owners.get(version.uploadFileId)
    const key = version.contentStorageKey
    if (
      owner &&
      version.state === 'ready' &&
      typeof key === 'string' &&
      /^uploads\/[^/]+\/[^/]+\/[^/]+\/versions\/[^/]+\/content$/.test(key) &&
      key ===
        `uploads/${owner.projectId}/${owner.sessionId}/${owner.id}/versions/${version.id}/content`
    )
      keys.add(key)
  }
  const otherKeys = nativeStorageKeys({
    ...records,
    tables: { ...records.tables, UploadVersion: [] }
  })
  const reserved = new Set(otherKeys.map((key) => key.normalize('NFC').toLowerCase()))
  for (const key of keys) if (reserved.has(key.normalize('NFC').toLowerCase())) keys.delete(key)
  return keys
}

export const notebookStorageKeys = async (
  storageRoot: string,
  request: SessionPackageRequest
): Promise<string[]> => {
  const keys: string[] = []
  let visited = 0
  const visit = async (key: string, depth = 0): Promise<void> => {
    if (++visited > 10000 || depth > 64)
      throw new Error('Session package directory traversal exceeds its limit.')
    const entries = await assertPackageSourcePath(storageRoot, key)
      .then(() =>
        readdir(resolveStorageKey(storageRoot, key), {
          withFileTypes: true
        })
      )
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return []
        throw error
      })
    for (const entry of entries) {
      // The package carries hydrated v1 documents, not local immutable record storage.
      if (
        (entry.name === '.run-records' || entry.name === PENDING_RUN_DIRECTORY) &&
        notebookDocumentIdentity(`${key}/run.json`)
      )
        continue
      const child = `${key}/${entry.name}`
      if (entry.isDirectory()) await visit(child, depth + 1)
      else if (entry.isFile()) keys.push(child)
      else throw new Error('Session package source contains a link or special file.')
      if (keys.length > 10000) throw new Error('Session package contains too many files.')
    }
  }
  await visit(`notebooks/${request.projectId}/${request.sessionId}`)
  return keys.sort()
}

export const notebookDocumentIdentity = (
  key: string
): { projectId: string; sessionId: string; frameId?: string } | undefined => {
  const match = /^notebooks\/([^/]+)\/([^/]+)\/(?:frames\/([^/]+)\/)?run\.json$/.exec(key)
  return match ? { projectId: match[1], sessionId: match[2], frameId: match[3] } : undefined
}

export const readPackageNotebooks = async (
  storageRoot: string,
  keys: readonly string[]
): Promise<NotebookRunDocument[]> => {
  const repository = new NotebookRunRepository(storageRoot)
  const documents: NotebookRunDocument[] = []
  for (const key of keys) {
    const identity = notebookDocumentIdentity(key)
    if (!identity) continue
    // Bound JSON before calling the existing strict ownership/shape reader, which also validates
    // working-file paths. A user's data/run.json is ordinary evidence, not a Notebook document.
    await readPackageJson(resolveStorageKey(storageRoot, key))
    const document = await repository.findExisting(
      identity.projectId,
      identity.sessionId,
      identity.frameId
        ? createFrameNotebookLane(identity.projectId, identity.sessionId, identity.frameId)
        : undefined
    )
    if (!document) throw new Error('Notebook history is missing.')
    if (document.runs.length > 10000) throw new Error('Notebook history exceeds the package limit.')
    if (document.runs.some((run) => run.status === 'running' || run.status === 'queued'))
      throw new Error('Wait for Notebook runs to finish before exporting.')
    documents.push(document)
  }
  return documents
}

export const sessionFileVersionIds = (session: PersistedChatSession): string[] => {
  const ids = new Set<string>()
  if (session.runtimeContext?.plan) ids.add(session.runtimeContext.plan.artifactVersionId)
  for (const plan of session.planHistoryProjections ?? []) ids.add(plan.artifactVersionId)
  for (const binding of session.runtimeContext?.pdfContext?.bindings ?? [])
    ids.add(binding.sourceVersionId)
  for (const message of session.conversationGraph?.messages ?? session.messages) {
    for (const binding of message.pdfContext?.bindings ?? []) ids.add(binding.sourceVersionId)
    for (const annotation of message.annotations ?? []) {
      if (
        annotation.kind === 'pdf' ||
        annotation.kind === 'image-point' ||
        annotation.kind === 'pptx-slide'
      )
        ids.add(annotation.source.versionId)
      else if (annotation.source.kind === 'project-file') {
        const identity = resolveManagedProjectFileAnnotationIdentity(annotation.source)
        if (!identity)
          throw new Error('Legacy file references must have immutable Versions before packaging.')
        ids.add(identity.versionId)
      }
    }
    for (const upload of message.uploads ?? []) {
      if (!upload.versionId)
        throw new Error('Legacy attachments must have immutable Versions before packaging.')
      ids.add(upload.versionId)
    }
    for (const part of message.parts ?? []) {
      if (part.type === 'artifact' && part.source !== 'linked-folder') {
        if (!part.versionId)
          throw new Error('Legacy file references must have immutable Versions before packaging.')
        ids.add(part.versionId)
      }
    }
    for (const id of message.delegatedInputVersionIds ?? []) ids.add(id)
  }
  return [...ids]
}

export const remapStorageKey = (key: string, identities: Record<string, string>): string => {
  const segments = key.split('/')
  const map = (index: number): void => {
    segments[index] = identities[segments[index]] ?? segments[index]
  }
  map(1)
  if (!(segments[0] === 'execution-file-evidence' && segments[2] === 'blobs')) map(2)
  if (['notebook-file-evidence', 'file-evidence'].includes(segments[0])) {
    const run = segments[3] === 'frames' ? 5 : 3
    if (segments[run]?.startsWith('run-')) {
      const id = segments[run].slice(4)
      if (identities[id]) segments[run] = `run-${identities[id]}`
    }
  }
  if (segments[0] === 'execution-file-evidence') {
    const activity = segments.findIndex((segment) => segment.startsWith('activity-'))
    if (activity >= 0) {
      const id = segments[activity].slice('activity-'.length)
      if (identities[id]) segments[activity] = `activity-${identities[id]}`
    }
  }
  if (segments[0] === 'artifacts' && segments[3] === '.provenance') {
    if (['message-snapshots', 'review-scope-snapshots'].includes(segments[4])) {
      const id = segments[5]?.replace(/\.json$/, '')
      if (id && identities[id]) segments[5] = `${identities[id]}.json`
    } else {
      map(4)
      if (segments[5] === 'versions') map(6)
    }
  } else if (segments[0] === 'uploads' && segments[4] === 'versions') {
    map(3)
    map(5)
  } else if (
    ['notebooks', 'execution-file-evidence', 'notebook-file-evidence', 'file-evidence'].includes(
      segments[0]
    ) &&
    segments[3] === 'frames'
  ) {
    map(4)
  }
  // Data filenames are not identities, even when a researcher named a file after a Session id.
  return segments.join('/')
}

// A dependency package may include an older pinned Version without the source file's newer head.
// The original head remains in records.json; native navigation uses the newest included completed
// Version. An absent source head is intentional: copying pending evidence must not publish it.
export const projectIncludedHeads = (source: PackageRecords): PackageRecords => {
  const records = structuredClone(source)
  for (const [files, versions, ownerKey, completeState] of [
    [records.tables.ArtifactLineage, records.tables.ArtifactVersion, 'artifactId', 'finalized'],
    [records.tables.UploadFile, records.tables.UploadVersion, 'uploadFileId', 'ready']
  ] as const) {
    for (const file of files) {
      if (file.currentVersionId == null) continue
      const included = versions.filter(
        (version) => version[ownerKey] === file.id && version.state === completeState
      )
      if (!included.some((version) => version.id === file.currentVersionId)) {
        file.currentVersionId =
          included.sort((a, b) => Number(b.versionNumber) - Number(a.versionNumber))[0]?.id ?? null
      }
    }
  }
  return records
}

export const mapPackageReferences = (
  value: unknown,
  identities: Record<string, string>,
  key = '',
  checksums: Record<string, string> = {},
  pooledKeys?: ReadonlySet<string>
): unknown => {
  if (key === 'imageTasks' && Array.isArray(value))
    return value.map((task) => {
      const { edit, error, ...rest } = task
      return {
        ...(mapPackageReferences(rest, identities, '', checksums, pooledKeys) as object),
        ...(error ? { error } : {}),
        edit: mapPackageReferences(edit, identities, 'imageTaskEdit', checksums, pooledKeys)
      }
    })
  if (key === 'imageTaskEdit' && value && typeof value === 'object' && !Array.isArray(value)) {
    const edit = value as Record<string, unknown>
    // Model IDs, options and instructions are not package identities, even on exact collisions.
    return {
      ...edit,
      source: mapPackageReferences(edit.source, identities, '', checksums, pooledKeys)
    }
  }
  if (key === 'sourceScope' || key === 'sourceSessionCheck' || key === 'normalized_arguments')
    return value
  if (['content', 'text', 'script', 'code', 'outputs', 'structuredOutputEvidence'].includes(key))
    return value
  if (typeof value === 'string') {
    if (/(?:Checksum|checksum)$/.test(key)) return checksums[value] ?? value
    if (key === 'path') {
      const literature = parseLiteratureAttachmentVersionReference(value)
      if (literature)
        return createLiteratureAttachmentVersionReference(identities[literature] ?? literature)
      const artifact = parseArtifactVersionLocator(value)
      if (artifact)
        return createArtifactVersionLocator(
          mapPackageReferences(artifact, identities) as typeof artifact
        )
      const upload = parseUploadVersionReference(value)
      if (upload) {
        const mapped = mapPackageReferences(upload, identities) as typeof upload
        return createUploadVersionReference(
          mapped.versionId,
          mapped.projectId && mapped.sessionId
            ? { projectId: mapped.projectId, sessionId: mapped.sessionId, fileId: mapped.fileId }
            : undefined
        )
      }
    }
    if (key === 'id' || /(?:Ids?|_ids?)$/.test(key)) {
      if (identities[value]) return identities[value]
      const tagged =
        /^(artifact-version:|artifact-publication:|file-generation:|registered-input:(?:artifact-version|upload-version):)(.+)$/.exec(
          value
        )
      return tagged && identities[tagged[2]] ? `${tagged[1]}${identities[tagged[2]]}` : value
    }
    if (/(?:StorageKey|storageKey|storage_key)$/.test(key)) {
      const mapped = remapStorageKey(value, identities)
      if (pooledKeys?.has(value))
        return mapped.split('/').slice(0, 2).join('/') + '/blobs/' + mapped.split('/').at(-1)
      return mapped
    }
    if (
      [
        'path',
        'cwd',
        'cwdBefore',
        'cwdAfter',
        'notebookSessionRoot',
        'dataRoot',
        'workspaceCwd'
      ].includes(key) &&
      value.startsWith('$DATA/')
    )
      return `$DATA/${remapStorageKey(value.slice(6), identities)}`
    return value
  }
  if (Array.isArray(value))
    return value.map((item) => mapPackageReferences(item, identities, key, checksums, pooledKeys))
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [
        name,
        mapPackageReferences(item, identities, name, checksums, pooledKeys)
      ])
    )
  return value
}

export const logIdentityPlanSchema = z
  .object({
    operationId: z.uuid(),
    manifestChecksum: z.string().regex(/^[a-f0-9]{64}$/u),
    projectId: sessionPackageReceiptSchema.shape.projectId,
    sessionId: sessionPackageReceiptSchema.shape.sessionId,
    identities: sessionPackageReceiptSchema.shape.identities
  })
  .strict()
export type LogIdentityPlan = z.infer<typeof logIdentityPlanSchema>
export const prepareNativeImport = async (
  sourceDirectory: string,
  destinationRoot: string,
  manifest: SessionPackageManifest,
  records: PackageRecords,
  projectId: string,
  sessionId: string,
  session?: PersistedChatSession,
  signal?: AbortSignal,
  onProgress?: (progress: import('../../shared/session-package').PackageProgress) => void,
  retryPlan?: { path: string; operationId: string; previous?: LogIdentityPlan },
  verifiedFiles?: VerifiedArchive['files']
): Promise<{
  records: PackageRecords
  identities: Record<string, string>
  checksums: Record<string, string>
  localDigests: Map<string, FileDigest>
}> => {
  const identities: Record<string, string> = Object.create(null)
  const checksums: Record<string, string> = Object.create(null)
  const pooledKeys = new Set<string>()
  const mapReferences = (value: unknown, ids = identities): unknown =>
    mapPackageReferences(value, ids, '', checksums, pooledKeys)
  identities[manifest.source.projectId] = projectId
  identities[manifest.source.sessionId] = sessionId
  allocateWebEvidenceIdentities(records.webEvidence, identities)
  for (const item of records.literature?.items ?? []) identities[item.itemId] ??= randomUUID()
  const context = session?.runtimeContext
  const contextIds = [
    ...(records.imageTasks?.map((task) => task.id) ?? []),
    context?.sideChat?.id,
    ...(context?.sideChat?.entries.map((entry) => entry.id) ?? []),
    ...(context?.pdfContext?.bindings.map((binding) => binding.bindingId) ?? []),
    ...(session?.conversationGraph?.messages ?? session?.messages ?? []).flatMap((message) => [
      ...(message.pdfContext?.bindings.map((binding) => binding.bindingId) ?? []),
      ...(message.annotations?.map((annotation) => annotation.id) ?? [])
    ]),
    ...(context?.delegatedWork?.records.flatMap((record) =>
      record.attempts.map((attempt) => attempt.id)
    ) ?? [])
  ]
  for (const id of contextIds) if (id) identities[id] ??= randomUUID()
  const graph = session?.conversationGraph
  if (graph)
    for (const entities of [
      graph.frames,
      graph.branches,
      graph.messages,
      graph.runtimeSegments,
      graph.activities,
      graph.activityGroups
    ]) {
      for (const entity of entities) identities[entity.id] ??= randomUUID()
    }
  for (const rows of Object.values(records.tables)) {
    for (const row of rows) {
      if (typeof row.projectId === 'string') identities[row.projectId] ??= projectId
      if (typeof row.sessionId === 'string') identities[row.sessionId] ??= randomUUID()
      if (typeof row.id === 'string') identities[row.id] ??= randomUUID()
      if (typeof row.writeOperationId === 'string')
        identities[row.writeOperationId] ??= randomUUID()
      for (const key of ['artifactRunId', 'producerRunId'])
        if (typeof row[key] === 'string') identities[row[key]] ??= randomUUID()
    }
  }
  for (const entry of manifest.inventory) {
    if (!entry.storageKey || !notebookDocumentIdentity(entry.storageKey)) continue
    const document = (await readPackageJson(join(sourceDirectory, entry.path))) as {
      runs?: { runId?: string; cellId?: string }[]
    }
    for (const run of document.runs ?? []) {
      if (typeof run.runId === 'string') identities[run.runId] ??= randomUUID()
      if (typeof run.cellId === 'string') identities[run.cellId] ??= randomUUID()
    }
  }
  const sidecars = new Map<string, ReturnType<typeof readExecutionEvidence>>()
  for (const entry of manifest.inventory) {
    if (
      !entry.storageKey ||
      !/^(?:execution-file-evidence|notebook-file-evidence|file-evidence)\//.test(
        entry.storageKey
      ) ||
      !entry.storageKey.endsWith('/evidence.json')
    )
      continue
    const value = readExecutionEvidence(await readPackageJson(join(sourceDirectory, entry.path)))
    for (const id of [
      value.activityId,
      value.evidenceId,
      ...value.relations.flatMap((relation) =>
        relation.generation ? [relation.generation.generationId] : []
      )
    ])
      identities[id] ??= randomUUID()
    sidecars.set(entry.storageKey, value)
  }
  const projected = indexPortableEvidence(records.logEvidence ?? [])
  for (const { bytes } of projected.values()) {
    const sidecar = readExecutionEvidence(JSON.parse(bytes.toString()))
    for (const g of [
      ...sidecar.relations.flatMap((r) => (r.generation ? [r.generation] : [])),
      ...(sidecar.predecessorGenerations ?? [])
    ])
      pooledKeys.add(g.contentStorageKey)
    for (const id of [
      sidecar.activityId,
      sidecar.evidenceId,
      ...sidecar.relations.flatMap((r) => (r.generation ? [r.generation.generationId] : [])),
      ...(sidecar.predecessorGenerations ?? []).map((g) => g.generationId)
    ])
      identities[id] ??= randomUUID()
  }
  let targetLogs: PackageRecords['logEvidence']
  if (records.logEvidence) {
    const manifestChecksum = await fileChecksum(join(sourceDirectory, 'manifest.json'))
    if (!retryPlan) throw new Error('Missing durable identity allocation for log import.')
    const allocated = retryPlan.previous
    if (allocated) {
      if (
        allocated.manifestChecksum !== manifestChecksum ||
        allocated.projectId !== projectId ||
        allocated.sessionId !== sessionId ||
        Object.keys(allocated.identities).length !== Object.keys(identities).length ||
        Object.keys(identities).some((k) => !Object.hasOwn(allocated.identities, k)) ||
        allocated.identities[manifest.source.projectId] !== projectId ||
        allocated.identities[manifest.source.sessionId] !== sessionId
      )
        throw new Error('Invalid persisted import identity allocation.')
      Object.assign(identities, allocated.identities)
    } else
      await writeDurableJsonFile(
        retryPlan.path,
        JSON.stringify(
          logIdentityPlanSchema.parse({
            operationId: retryPlan.operationId,
            manifestChecksum,
            projectId,
            sessionId,
            identities
          })
        )
      )
    const remapped = remapLogEvidence(
      records.logEvidence,
      identities,
      manifestChecksum,
      (value) => mapPackageReferences(value, identities),
      (key) => remapStorageKey(key, identities)
    )
    Object.assign(checksums, remapped.checksums)
    targetLogs = remapped.lanes
    await installLaneLogs(destinationRoot, targetLogs)
  }
  const transformedSidecars = new Map<string, string>()
  for (const entry of manifest.inventory) {
    const value = entry.storageKey ? sidecars.get(entry.storageKey) : undefined
    if (!value) continue
    const json = canonicalJson(mapReferences(value) as CanonicalJson)
    checksums[entry.checksum] = sha256(json)
    transformedSidecars.set(entry.storageKey!, json)
  }
  const contentEntries = manifest.inventory.filter((entry) => entry.storageKey)
  const totalBytes = contentEntries.reduce((sum, entry) => sum + entry.sizeBytes, 0)
  const materialize = await createPackageMaterializer(
    sourceDirectory,
    destinationRoot,
    contentEntries,
    signal,
    nativeStorageKeys(records),
    immutableUploadKeys(records),
    verifiedFiles
  )
  const localDigests = new Map<string, FileDigest>()
  const writeRemapped = async (
    key: string,
    contents: string,
    checksum = sha256(contents)
  ): Promise<void> => {
    await writeFile(resolveStorageKey(destinationRoot, key), contents)
    localDigests.set(key, { sizeBytes: Buffer.byteLength(contents), checksum })
  }
  let completedBytes = 0
  let completedFiles = 0
  for (const entry of contentEntries) {
    if (!entry.storageKey) continue
    const key = remapStorageKey(entry.storageKey, identities)
    const digest = await materialize(entry, key, (bytes) =>
      onProgress?.({
        phase: 'importing',
        importStage: 'import-files',
        completedBytes: completedBytes + bytes,
        totalBytes,
        completedFiles,
        totalFiles: contentEntries.length,
        currentFile: entry.storageKey
      })
    )
    localDigests.set(key, digest)
    completedBytes += entry.sizeBytes
    completedFiles += 1
    const sidecar = transformedSidecars.get(entry.storageKey)
    if (sidecar) await writeRemapped(key, sidecar, checksums[entry.checksum])
    if (notebookDocumentIdentity(entry.storageKey)) {
      const original = (await readPackageJson(
        resolveStorageKey(destinationRoot, key)
      )) as NotebookRunDocument
      for (const run of original.runs) {
        if (!run.fileEvidence) continue
        const summary = parseOwnedExecutionFileEvidenceSummary(run.fileEvidence, {
          activityId: run.runId,
          activityKind: 'notebook-run'
        })
        if (!summary) throw new Error('Invalid Notebook file evidence ownership.')
        run.fileEvidence = summary
      }
      const document = mapReferences(original, identities) as Record<string, unknown>
      const rootKey = remapStorageKey(entry.storageKey, identities).slice(0, -'/run.json'.length)
      document.notebookSessionRoot = `$DATA/${rootKey}`
      document.workspaceCwd = `$DATA/${rootKey}`
      document.dataRoot = `$DATA/${rootKey}/data`
      document.kernel = { runtimeRoot: '$DATA/runtime' }
      // Explicit interpreter selections belong to the source installation, not portable history.
      delete document.runtimeBindings
      if (!Array.isArray(document.runs)) throw new Error('Invalid Notebook run history.')
      for (const run of document.runs) {
        if (run.status === 'running' || run.status === 'queued')
          throw new Error('Wait for Notebook runs to finish before exporting.')
        for (const file of run.workingFiles ?? []) {
          if (typeof file.relativePath !== 'string')
            throw new Error('Notebook file has no portable relative path.')
          const key = `${rootKey}/${file.relativePath.replaceAll('\\', '/')}`
          resolveStorageKey(destinationRoot, key)
          file.path = `$DATA/${key}`
        }
      }
      await writeRemapped(key, JSON.stringify(document))
    }
  }
  // Byte totals describe copying only. Derived evidence still needs validation after the last
  // file, so discard counters before the unmeasurable work rather than leaving the UI at 100%.
  onProgress?.({ phase: 'validating', importStage: 'import-files', stageProgress: 1 })
  const mapped = projectIncludedHeads(
    mapReferences({ ...records, logEvidence: undefined }, identities) as PackageRecords
  )
  if (targetLogs) mapped.logEvidence = targetLogs
  for (const row of mapped.tables.ArtifactMessageSnapshot) {
    if (typeof row.storageKey !== 'string') throw new Error('Invalid Message snapshot storage key.')
    const file = resolveStorageKey(destinationRoot, row.storageKey)
    const json = canonicalJson(
      mapReferences(JSON.parse(await readFile(file, 'utf8')), identities) as CanonicalJson
    )
    row.checksum = sha256(json)
    await writeRemapped(row.storageKey, json, row.checksum)
  }
  for (const rows of Object.values(mapped.tables)) {
    for (const row of rows) {
      for (const jsonKey of [
        'scope',
        'locator',
        'reviewerLog',
        'assessmentSnapshot',
        'retainedReviewIdsJson'
      ]) {
        if (typeof row[jsonKey] === 'string')
          row[jsonKey] = JSON.stringify(mapReferences(JSON.parse(row[jsonKey]), identities))
      }
    }
  }
  for (const row of mapped.tables.ReviewScopeSnapshot) {
    if (typeof row.snapshotJson !== 'string' || typeof row.storageKey !== 'string')
      throw new Error('Invalid Review snapshot.')
    row.snapshotJson = canonicalJson(
      mapReferences(JSON.parse(row.snapshotJson), identities) as CanonicalJson
    )
    row.checksum = sha256(row.snapshotJson)
    await writeRemapped(row.storageKey, row.snapshotJson, row.checksum)
  }
  for (const row of mapped.tables.ArtifactVersion) {
    for (const [jsonKey, hashKey, storageKey] of [
      ['executionSnapshotJson', 'executionSnapshotChecksum', 'executionSnapshotStorageKey'],
      ['evidenceJson', 'evidenceChecksum', 'evidenceStorageKey']
    ]) {
      if (typeof row[jsonKey] !== 'string') continue
      const original = JSON.parse(row[jsonKey])
      const value = mapReferences(original, identities) as Record<string, CanonicalJson>
      if (jsonKey === 'evidenceJson') {
        const evidence =
          value as unknown as import('../../shared/artifact-provenance').ArtifactVersionEvidence
        if (
          'kind' in evidence.producer &&
          evidence.producer.kind === 'connector' &&
          evidence.producer.connector_id === 'image-model' &&
          evidence.connector_execution
        ) {
          // Image request references relocate; model IDs, parameters and arbitrary provider data do not.
          const args = evidence.connector_execution.normalized_arguments
          for (const key of ['imageTaskId', 'sourceVersionId']) {
            if (typeof args[key] === 'string') args[key] = identities[args[key]] ?? args[key]
          }
          const checksum = sha256(canonicalJson(args as CanonicalJson))
          evidence.connector_execution.arguments_checksum = checksum
          evidence.producer.arguments_checksum = checksum
        }
      }
      if (jsonKey === 'executionSnapshotJson') {
        // The source snapshot was validated before remapping. Its derived local graph now has
        // different identities, so seal the recipe again before computing the outer checksum.
        const snapshot = value as unknown as PersistedArtifactExecutionSnapshot
        if (snapshot.analysisRevision && snapshot.provenanceGraph) {
          // Preserve the source analyzer revisions; remapping does not rerun analysis.
          const fields = {
            schemaVersion: snapshot.analysisRevision.schemaVersion,
            ...(snapshot.analysisRevision.dependencyAnalyzer
              ? { dependencyAnalyzer: snapshot.analysisRevision.dependencyAnalyzer }
              : {}),
            lineageBuilder: snapshot.analysisRevision.lineageBuilder,
            graphChecksum: sha256(canonicalJson(value.provenanceGraph))
          }
          snapshot.analysisRevision = { ...fields, revisionId: sha256(canonicalJson(fields)) }
        }
        if (snapshot.reproducibilityRecipe && snapshot.provenanceGraph) {
          // Remap identities, but keep the path convention used by the recorded script.
          const recipes = matchingReproductionRecipes(original.reproducibilityRecipe, original)
          if (!recipes) throw new Error('Invalid source reproduction recipe.')
          snapshot.reproducibilityRecipe = recipes.sealArtifactReproducibilityRecipe({
            ...snapshot,
            provenanceGraph: snapshot.provenanceGraph
          })
        }
      }
      if (
        jsonKey === 'evidenceJson' &&
        row.executionSnapshotChecksum &&
        value.execution_snapshot_checksum
      )
        value.execution_snapshot_checksum = row.executionSnapshotChecksum
      const json = canonicalJson(value)
      row[jsonKey] = json
      row[hashKey] = sha256(json)
      if (typeof row[storageKey] === 'string')
        await writeRemapped(row[storageKey], json, row[hashKey])
    }
  }
  for (const version of mapped.reproducibility?.versions ?? []) {
    version.entityIds = Object.fromEntries(
      Object.entries(version.entityIds).map(([sourceId, localId]) => [
        sourceId,
        mapPackageReferences(localId, identities, 'entityId') as string
      ])
    )
    version.metadataKeys = version.metadataKeys.map((key) => remapStorageKey(key, identities))
    for (const output of version.outputs)
      output.storageKey = remapStorageKey(output.storageKey, identities)
  }
  for (const task of mapped.imageTasks ?? []) await writeStoredImageTask(destinationRoot, task)
  return { records: mapped, identities, checksums, localDigests }
}

export const prepareNativePublication = (
  records: PackageRecords,
  signal?: AbortSignal
): ((client: Prisma.TransactionClient) => Promise<void>) => {
  const statements: { sql: string; values: NativeRow[string][] }[] = []
  for (const table of tableNames) {
    const columns = COLUMNS[table].split(' ')
    const model = Prisma.dmmf.datamodel.models.find((candidate) => candidate.name === table)!
    const fields = columns.map((column) => model.fields.find((field) => field.name === column)!)
    const prefix = `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(',')}) VALUES `
    const tuple = `(${columns.map(() => '?').join(',')})`
    let batch: NativeRow[string][] = []
    let batchBytes = 0
    const flush = (): void => {
      if (!batch.length) return
      statements.push({
        sql:
          prefix +
          Array(batch.length / columns.length)
            .fill(tuple)
            .join(','),
        values: batch
      })
      batch = []
      batchBytes = 0
    }
    for (const row of records.tables[table]) {
      const values = columns.map((column, index) => {
        const value = row[column]
        if (value === null) return null
        const field = fields[index]
        if (field.type === 'DateTime') {
          if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))
            throw new Error('Invalid package timestamp.')
          return Date.parse(value)
        }
        if (field.type === 'BigInt') {
          if (
            typeof value !== 'string' ||
            !/^\d+$/.test(value) ||
            !Number.isSafeInteger(Number(value))
          )
            throw new Error('Invalid package byte count.')
          return Number(value)
        }
        return value
      })
      const bytes = values.reduce<number>(
        (sum, value) => sum + (typeof value === 'string' ? Buffer.byteLength(value) : 8),
        0
      )
      // Stay below SQLite's conservative 999-variable ceiling and bound ordinary batches. An
      // individually large, already-validated metadata row remains a single statement.
      if (batch.length + values.length > 900 || batchBytes + bytes > 256 * 1024) flush()
      batch.push(...values)
      batchBytes += bytes
    }
    flush()
  }
  // Conversion and allocation finish before the sole application connection is acquired. No file
  // work, pacing or yields inside this atomic publication; the existing witness owns recovery.
  return async (client) => {
    signal?.throwIfAborted()
    await client.$executeRawUnsafe('PRAGMA defer_foreign_keys = ON')
    for (const statement of statements) {
      signal?.throwIfAborted()
      await client.$executeRawUnsafe(statement.sql, ...statement.values)
    }
  }
}
