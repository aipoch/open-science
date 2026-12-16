import { imageTaskEvidenceMatches } from '../../shared/image-task'
import { createOwnedTemporaryDirectory, sweepOwnedTemporaryDirectories } from './cleanup'
import { validateResearchFilms } from './research-films'
import { copyFile, mkdir, rm } from 'node:fs/promises'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isMainThread } from 'node:worker_threads'
import type { PackageProgress, SessionPackageManifest } from '../../shared/session-package'
import { sha256 } from '../artifacts/provenance-canonical'
import { ArtifactProvenanceRepository } from '../artifacts/provenance-repository'
import { decodeReviewScopeSnapshot } from '../artifacts/provenance-snapshot-decoder'
import { createProjectDbClient, migrateApplicationDatabase } from '../projects/prisma-client'
import {
  environmentManifestChecksumForRun,
  environmentManifestStorageKey,
  isEnvironmentManifestStorageKey
} from '../notebook/repository'
import { createPackageMaterializer } from './materialize'
import { executionEvidenceKeys, hasComputeLogEvidence } from './execution-evidence'
import { validatePackageLiterature } from './literature'
import {
  immutableUploadKeys,
  nativeStorageKeys,
  prepareNativePublication,
  projectIncludedHeads,
  readPackageNotebooks
} from './native-snapshot'
import type { NativeRow, PackageRecords } from './records-contract'
import { installPackageReproducibility, validatePackageReproducibility } from './reproducibility'
import { validatePackageRoCrateMetadata } from './ro-crate'
import { assertNoExcludedContentCopies, validateExcludedFiles } from './selection'
import { validatePackageWebEvidence } from './web-evidence'

// A validation database contains only the current schema until package rows are published into it.
// Build that immutable seed once per process, then copy it into each isolated validation directory.
// This keeps every validation independent while avoiding a full migration walk for every import.
const validationDatabaseSeeds = new Map<string, Promise<string>>()
const validationDatabaseSeedRoots = new Set<string>()

// The inspector's parent owns the Worker's entire temporary root, including its seed.
if (isMainThread)
  process.once('exit', () => {
    for (const root of validationDatabaseSeedRoots) rmSync(root, { recursive: true, force: true })
  })

const getValidationDatabaseSeed = (temporaryRoot: string): Promise<string> => {
  const existing = validationDatabaseSeeds.get(temporaryRoot)
  if (existing) return existing
  // Seeds live for the host's lifetime, so a live owner's seed is never reaped by age.
  const prune = (): Promise<void> =>
    sweepOwnedTemporaryDirectories(temporaryRoot, ['open-science-package-validation-seed-'], {
      retain: (root) => validationDatabaseSeedRoots.has(root)
    })
  const pending = (async () => {
    await mkdir(temporaryRoot, { recursive: true, mode: 0o700 })
    await prune()
    const root = await createOwnedTemporaryDirectory(
      temporaryRoot,
      'open-science-package-validation-seed-'
    )
    validationDatabaseSeedRoots.add(root)
    const client = createProjectDbClient(root)
    try {
      await migrateApplicationDatabase(client)
      await client.$disconnect()
      return join(root, 'open-science.db')
    } catch (error) {
      await client.$disconnect().catch(() => undefined)
      validationDatabaseSeedRoots.delete(root)
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      throw error
    }
  })()
  validationDatabaseSeeds.set(temporaryRoot, pending)
  pending.catch(() => {
    if (validationDatabaseSeeds.get(temporaryRoot) === pending)
      validationDatabaseSeeds.delete(temporaryRoot)
  })
  return pending
}

// A long-lived process can outlive its on-disk seed when temporary storage is pruned.
const copyValidationDatabase = async (
  temporaryRoot: string,
  destination: string,
  signal?: AbortSignal
): Promise<void> => {
  const pending = getValidationDatabaseSeed(temporaryRoot)
  const source = await pending
  signal?.throwIfAborted()
  try {
    await copyFile(source, destination)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    if (validationDatabaseSeeds.get(temporaryRoot) === pending)
      validationDatabaseSeeds.delete(temporaryRoot)
    signal?.throwIfAborted()
    const replacement = await getValidationDatabaseSeed(temporaryRoot)
    signal?.throwIfAborted()
    await copyFile(replacement, destination)
  }
}

export const assertPortablePackageStorageKey = (key: string): void => {
  if (/^notebooks\/[^/]+\/[^/]+\/(?:frames\/[^/]+\/)?\.pending-runs(?:\/|$)/iu.test(key))
    throw new Error('Reserved Notebook pending Run path.')
  const segments = key.split('/')
  if (
    (!isEnvironmentManifestStorageKey(key) &&
      ![
        'artifacts',
        'uploads',
        'notebooks',
        'execution-file-evidence',
        'notebook-file-evidence',
        'file-evidence'
      ].includes(segments[0])) ||
    segments.length < 4 ||
    segments.some(
      (segment) =>
        !segment ||
        segment === '.' ||
        segment === '..' ||
        // eslint-disable-next-line no-control-regex -- portable file names must reject ASCII controls
        /[\\<>:"|?*\u0000-\u001f]/u.test(segment) ||
        /[. ]$/u.test(segment) ||
        // Windows also reserves the superscript digits ¹, ² and ³ in COM/LPT device names.
        /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(segment)
    )
  )
    throw new Error('Session package contains a non-portable storage path.')
}

// Validate in a disposable, current-schema database using the existing public provenance reader.
// This checks ownership, foreign keys, immutable evidence, execution and inputs before touching the
// application's authority DB. Archive checksums alone cannot establish these relationships.
export const validatePackageRecords = async (
  directory: string,
  manifest: SessionPackageManifest,
  records: PackageRecords,
  signal?: AbortSignal,
  sourceIdentity = manifest.source,
  temporaryRoot = tmpdir(),
  onProgress?: (progress: PackageProgress) => void,
  destination = false,
  verifiedUploadKeys: ReadonlySet<string> = new Set(),
  requestPrismaAccess?: () => Promise<void>
): Promise<void> => {
  signal?.throwIfAborted()
  if (records.webEvidence) validatePackageWebEvidence(records.webEvidence)
  if (
    Boolean(records.webEvidence?.requiredCapabilities?.includes('web-result-v2')) !==
    Boolean(manifest.requiredFeatures?.includes('web-evidence-v2'))
  )
    throw new Error('Web evidence reader capability declaration is invalid.')
  if (
    Boolean(records.webEvidence?.requiredCapabilities?.includes('web-restricted-result-v1')) !==
    Boolean(manifest.requiredFeatures?.includes('web-restricted-result-v1'))
  )
    throw new Error('Restricted Web reader capability declaration is invalid.')
  if (
    Boolean(records.webEvidence?.requiredCapabilities?.includes('web-search-operations-v1')) !==
    Boolean(manifest.requiredFeatures?.includes('web-search-operations-v1'))
  )
    throw new Error('Web operation protocol reader capability declaration is invalid.')
  if (Boolean(records.literature) !== Boolean(manifest.requiredFeatures?.includes('literature')))
    throw new Error('Literature package capability declaration is invalid.')
  if (
    hasComputeLogEvidence(records.logEvidence) !==
    Boolean(manifest.requiredFeatures?.includes('compute-log-evidence'))
  )
    throw new Error('Invalid Compute log feature declaration.')
  if (Boolean(records.logEvidence) !== Boolean(manifest.requiredFeatures?.includes('log-evidence')))
    throw new Error('Invalid execution log feature declaration.')
  validateResearchFilms(records, manifest)
  validatePackageLiterature(records)
  for (const file of manifest.excludedFiles) assertPortablePackageStorageKey(file.storageKey)
  const excluded = validateExcludedFiles(records, manifest.excludedFiles)
  assertNoExcludedContentCopies(records, manifest.excludedFiles, manifest.inventory)
  const files = new Map<string, SessionPackageManifest['inventory'][number]>()
  const portableKeys = new Set<string>()
  for (const entry of manifest.inventory) {
    if (!entry.storageKey) continue
    if (
      entry.storageKey.startsWith('execution-file-evidence/') &&
      entry.storageKey
        .split('/')
        .some((segment) => segment === '.shadow-evidence' || segment === '.shadow-evidence-v1')
    )
      throw new Error('Reserved local evidence metadata path.')
    if (excluded.has(entry.storageKey))
      throw new Error('Excluded package content must not be included.')
    assertPortablePackageStorageKey(entry.storageKey)
    const normalized = entry.storageKey.normalize('NFC').toLowerCase()
    if (portableKeys.has(normalized))
      throw new Error('Session package has colliding storage paths.')
    portableKeys.add(normalized)
    files.set(entry.storageKey, entry)
  }
  for (const lane of records.logEvidence ?? []) {
    const [, project, session] = lane.key.split('/')
    if (
      project !== manifest.source.projectId ||
      session === 'blobs' ||
      (session !== manifest.source.sessionId &&
        !records.tables.FileOriginSession.some(
          (row) => row.projectId === project && row.sessionId === session
        ))
    )
      throw new Error('Execution log is outside its Session scope.')
    for (const record of lane.records)
      if (files.has(lane.key + '/activity-' + record.activityId + '/evidence.json'))
        throw new Error('Duplicate native and log evidence owner.')
  }
  for (const key of nativeStorageKeys(records)) {
    if (!files.has(key) && !excluded.has(key))
      throw new Error('Session package omits required evidence or content.')
  }
  for (const table of ['ArtifactVersion', 'UploadVersion'] as const) {
    for (const row of records.tables[table]) {
      if (excluded.has(String(row.contentStorageKey))) continue
      const entry = files.get(String(row.contentStorageKey))
      if (entry?.checksum !== row.checksum || entry.sizeBytes !== Number(row.sizeBytes))
        throw new Error('Session package content metadata mismatch.')
    }
  }
  for (const snapshot of records.tables.ReviewScopeSnapshot) {
    const entry = files.get(String(snapshot.storageKey))
    if (
      snapshot.state !== 'ready' ||
      typeof snapshot.snapshotJson !== 'string' ||
      sha256(snapshot.snapshotJson) !== snapshot.checksum ||
      entry?.checksum !== snapshot.checksum
    )
      throw new Error('Session package Review snapshot checksum or state is invalid.')
    const decoded = decodeReviewScopeSnapshot(snapshot.snapshotJson)
    if (decoded.status !== 'valid' && decoded.status !== 'legacy')
      throw new Error('Session package Review snapshot is invalid or unsupported.')
    const value = JSON.parse(snapshot.snapshotJson)
    if (
      value.snapshotId !== snapshot.id ||
      value.projectId !== snapshot.projectId ||
      value.sessionId !== snapshot.sessionId ||
      value.reviewId !== snapshot.reviewId ||
      decoded.value.length !== Number(snapshot.blockCount)
    )
      throw new Error('Session package Review snapshot ownership is invalid.')
  }
  const materializeStage = destination ? 'prepare-validation' : 'prepare-preview'
  const validationStage = destination ? 'validate-import' : 'validate-preview'
  const reportValidation = (stageProgress: number): void =>
    onProgress?.({ phase: 'validating', importStage: validationStage, stageProgress })
  const materialized = [...files.values()].filter(
    (entry) => !verifiedUploadKeys.has(entry.storageKey!)
  )
  const totalBytes = materialized.reduce((sum, entry) => sum + entry.sizeBytes, 0)
  let completedBytes = 0
  onProgress?.({ phase: 'validating', importStage: materializeStage, completedBytes, totalBytes })
  signal?.throwIfAborted()
  const root = await createOwnedTemporaryDirectory(
    temporaryRoot,
    'open-science-package-validation-'
  )
  let client: ReturnType<typeof createProjectDbClient> | undefined
  try {
    const materialize = await createPackageMaterializer(
      directory,
      root,
      materialized,
      signal,
      nativeStorageKeys(records),
      immutableUploadKeys(records)
    )
    for (const entry of materialized) {
      signal?.throwIfAborted()
      const key = entry.storageKey!
      await materialize(entry, key, (bytes) =>
        onProgress?.({
          phase: 'validating',
          importStage: materializeStage,
          completedBytes: completedBytes + bytes,
          totalBytes
        })
      )
      completedBytes += entry.sizeBytes
    }
    reportValidation(0)
    signal?.throwIfAborted()
    await installPackageReproducibility(root, records, excluded)
    signal?.throwIfAborted()
    await validatePackageReproducibility(root, records, manifest, sourceIdentity)
    signal?.throwIfAborted()
    const notebooks = await readPackageNotebooks(root, [...files.keys()])
    signal?.throwIfAborted()
    const evidenceKeys = new Set(await executionEvidenceKeys(root, records, notebooks, signal))
    for (const key of files.keys()) {
      if (/^execution-file-evidence\/[^/]+\/blobs\//u.test(key) && !evidenceKeys.has(key))
        throw new Error('Unreferenced evidence pool object.')
    }
    await validatePackageRoCrateMetadata(directory, manifest, records, signal)
    reportValidation(0.35)
    signal?.throwIfAborted()
    // File and reproducibility checks still apply to conversation-only packages. With no
    // native rows, there are no database relationships or provenance records to validate.
    for (const document of notebooks) {
      for (const run of document.runs) {
        const checksum = environmentManifestChecksumForRun(run)
        if (!checksum || run.environmentManifest) continue
        const key = environmentManifestStorageKey(checksum)
        const entry = files.get(key)
        if (!entry || entry.checksum !== checksum)
          throw new Error('Session package omits required environment manifest evidence.')
      }
    }
    if (Object.values(records.tables).every((rows) => rows.length === 0)) {
      if (records.imageTasks?.length) throw new Error('Image task source Version is missing.')
      return
    }
    const projectIds = new Set([manifest.source.projectId])
    for (const rows of Object.values(records.tables))
      for (const row of rows) if (typeof row.projectId === 'string') projectIds.add(row.projectId)
    // Preparing SQL only reads the static Prisma schema metadata.
    const publishRecords = prepareNativePublication(projectIncludedHeads(records), signal)
    // The first native connection can be opened when creating the schema seed.
    if (requestPrismaAccess) await requestPrismaAccess()
    signal?.throwIfAborted()
    await copyValidationDatabase(temporaryRoot, join(root, 'open-science.db'), signal)
    signal?.throwIfAborted()
    client = createProjectDbClient(root)
    reportValidation(0.6)
    signal?.throwIfAborted()
    await client.$transaction(async (transaction) => {
      for (const id of projectIds) {
        signal?.throwIfAborted()
        await transaction.project.create({ data: { id, name: 'Package validation' } })
      }
      await publishRecords(transaction)
      // Throwing inside the transaction lets Prisma finish rolling back before disconnect.
      signal?.throwIfAborted()
    })
    signal?.throwIfAborted()
    const byId = (rows: NativeRow[]): Map<NativeRow['id'], NativeRow> =>
      new Map(rows.map((row) => [row.id, row]))
    const lineages = byId(records.tables.ArtifactLineage)
    const artifactVersions = byId(records.tables.ArtifactVersion)
    const uploadVersions = byId(records.tables.UploadVersion)
    const uploads = byId(records.tables.UploadFile)
    const tasksById = new Map(records.imageTasks?.map((task) => [task.id, task]))
    for (const task of records.imageTasks ?? []) {
      signal?.throwIfAborted()
      if (
        task.projectId !== manifest.source.projectId ||
        task.sessionId !== manifest.source.sessionId ||
        task.state === 'queued' ||
        task.state === 'running'
      )
        throw new Error('Invalid Session image task ownership or state.')
      const source = task.edit.source
      const artifactSource = source.sourceKind === 'artifact-version'
      const sourceVersion = (artifactSource ? artifactVersions : uploadVersions).get(
        source.sourceVersionId
      )
      const sourceFile = (artifactSource ? lineages : uploads).get(source.sourceFileId)
      if (
        !sourceVersion ||
        !sourceFile ||
        sourceVersion[artifactSource ? 'artifactId' : 'uploadFileId'] !== sourceFile.id ||
        sourceFile.projectId !== source.projectId ||
        sourceFile.sessionId !== source.sourceSessionId ||
        sourceVersion.state !== (artifactSource ? 'finalized' : 'ready')
      )
        throw new Error('Image task source Version ownership does not match.')
      if (task.result) {
        const result = task.result
        const output = artifactVersions.get(result.versionId)
        const lineage = lineages.get(result.artifactId)
        if (
          !output ||
          !lineage ||
          lineage.projectId !== task.projectId ||
          lineage.sessionId !== task.sessionId ||
          output.artifactId !== result.artifactId ||
          output.artifactRunId !== task.id ||
          output.state !== 'finalized' ||
          output.checksum !== result.checksum ||
          Number(output.sizeBytes) !== result.size ||
          output.versionNumber !== result.versionNumber ||
          output.filename !== result.name ||
          (output.contentType ?? undefined) !== result.mimeType
        )
          throw new Error('Image task output Version does not match.')
      }
    }
    reportValidation(0.7)
    let validatedVersions = 0
    const repository = new ArtifactProvenanceRepository({
      storageRoot: root,
      getClient: async () => client!
    })
    for (const version of records.tables.ArtifactVersion) {
      signal?.throwIfAborted()
      const lineage = lineages.get(version.artifactId)
      if (!lineage) throw new Error('Session package Artifact lineage is missing.')
      const identity = {
        projectId: String(lineage.projectId),
        appSessionId: String(lineage.sessionId),
        artifactId: String(lineage.id),
        versionId: String(version.id)
      }
      if (version.originKind === 'agent_generated') {
        const result = await repository.getVersionProvenance(identity)
        signal?.throwIfAborted()
        const task = tasksById.get(String(version.artifactRunId))
        if (
          task &&
          !imageTaskEvidenceMatches(result.evidence, task.id, task.edit.source.sourceVersionId)
        )
          throw new Error('Image task output does not match its source Version.')
        if (
          result.contentStatus.state !== 'available' &&
          !excluded.has(String(version.contentStorageKey))
        )
          throw new Error('Session package Artifact content is unavailable.')
        if (version.messageSnapshotId && result.messages.state === 'unavailable')
          throw new Error('Session package Message snapshot is invalid or unsupported.')
      }
      await repository.readDependencyRelations({
        projectId: identity.projectId,
        versionId: identity.versionId,
        direction: 'up'
      })
      signal?.throwIfAborted()
      reportValidation(0.7 + (0.3 * ++validatedVersions) / records.tables.ArtifactVersion.length)
    }
  } finally {
    try {
      await client?.$disconnect()
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  }
}
