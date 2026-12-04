import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  sessionPackageManifestSchema,
  sessionPackageReceiptSchema,
  sessionPackageRequestSchema,
  type SessionPackageManifest,
  type SessionPackageReceipt,
  type SessionPackageRequest
} from '../../shared/session-package'
import type {
  ResearchVideoPresentationRequest,
  ResearchVideoPresentation
} from '../../shared/research-video-presentation'
import type { SessionJobHistoryEntry } from '../compute/job-repository'
import { readResearchFilmCard } from '../research-video/stored-presentation'
import { SessionRepository, loadSessionMutationAuthority } from '../session-persistence/repository'
import { fileChecksum, readPackageJson, assertPackageSourcePath } from './archive'
import type { PackageHistory } from './history-schema'
import type { PackagePdfNotes } from './pdf-notes-contract'
import type { PackageRecords } from './records-contract'
import { mapPackageReferences, parseNativeRecords } from './native-snapshot'
import {
  packageFilms,
  type PackageModeFilms as PackageResearchFilms
} from './research-films-contract'

export async function readImportedFilm(
  storageRoot: string,
  configRoot: string,
  request: ResearchVideoPresentationRequest,
  options: { includeUnavailable?: boolean; filmId?: string } = {}
): Promise<ResearchVideoPresentation | undefined> {
  const loaded = await loadSessionMutationAuthority(
    new SessionRepository(configRoot),
    request.projectId,
    request.sessionId
  )
  if (loaded.status !== 'found' || (!loaded.session.packageOrigin && !loaded.session.forkOrigin))
    return undefined
  const graph = loaded.session.conversationGraph
  const branchId =
    request.branchId ??
    graph?.frames.find((frame) => frame.id === graph.rootFrameId)?.activeBranchId
  const origin = await readStoredOrigin(storageRoot, {
    projectId: request.projectId,
    sessionId: request.sessionId
  })
  const films = mapPackageReferences(
    origin.researchFilms ?? [],
    origin.identities
  ) as PackageResearchFilms
  const film = films.find(
    (film) =>
      (options.filmId ? film.id === options.filmId : film.branchId === branchId) &&
      (film.mode ?? 'research-explanation') === (request.mode ?? 'research-explanation')
  )
  if (!film) return undefined
  if (!options.includeUnavailable) {
    for (const key of [film.playerStorageKey, film.sourceStorageKey]) {
      const exists = await assertPackageSourcePath(storageRoot, key).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return false
          throw error
        }
      )
      if (!exists) return undefined
      if (!(await lstat(join(storageRoot, key))).isFile())
        throw new Error('Research presentation is unavailable.')
    }
  }
  const playerPath = join(storageRoot, film.playerStorageKey)
  return {
    ...(!options.includeUnavailable && (await readResearchFilmCard(playerPath))),
    id: film.id,
    title: film.title,
    duration: film.duration,
    playerPath,
    sourcePath: join(storageRoot, film.sourceStorageKey)
  }
}

export async function readImportedComputeJobs(
  storageRoot: string,
  owner: SessionPackageRequest
): Promise<SessionJobHistoryEntry[]> {
  const { history, identities } = await readStoredOrigin(storageRoot, owner)
  return (history?.computeJobs ?? []).map((job) => ({
    id: identities[job.id] ?? job.id,
    status: job.status,
    command: job.command,
    stdout: job.stdout,
    stderr: job.stderr,
    exitCode: job.exitCode,
    error: job.error,
    protectedContentUnavailable: job.protectedContentUnavailable,
    createdAt: job.createdAt,
    producerRunId: job.producerRunId && (identities[job.producerRunId] ?? job.producerRunId)
  }))
}

export async function readStoredOrigin(
  storageRoot: string,
  request: SessionPackageRequest
): Promise<{
  nativeLogOrigin?: true
  sourceManifest: SessionPackageManifest
  identities: Record<string, string>
  files: SessionPackageReceipt['files']
  history?: PackageHistory
  literature?: import('./literature').PackageLiterature
  pdfNotes?: PackagePdfNotes
  researchFilms?: PackageResearchFilms
  webEvidence?: PackageRecords['webEvidence']
  originSessionIds: string[]
  logSessionIds: string[]
}> {
  const safe = sessionPackageRequestSchema.parse(request)
  const root = join(storageRoot, 'artifacts', safe.projectId, safe.sessionId)
  const forkReceipt = await lstat(join(root, '.session-fork')).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    }
  )
  const directory = join(root, forkReceipt ? '.session-fork' : '.session-package')
  const receipt = sessionPackageReceiptSchema.parse(
    await readPackageJson(join(directory, 'receipt.json'))
  )
  const metadataDirectory = receipt.nativeLogOrigin ? 'origin-metadata' : 'source'
  if (
    receipt.projectId !== safe.projectId ||
    receipt.sessionId !== safe.sessionId ||
    receipt.manifestChecksum !==
      (await fileChecksum(join(directory, metadataDirectory, 'manifest.json')))
  )
    throw new Error('Session package receipt integrity mismatch.')
  const sourceManifest = sessionPackageManifestSchema.parse(
    await readPackageJson(join(directory, metadataDirectory, 'manifest.json'))
  )
  if (
    sourceManifest.source.projectId !== receipt.sourceProjectId ||
    sourceManifest.source.sessionId !== receipt.sourceSessionId
  )
    throw new Error('Session package receipt source identity mismatch.')
  const recordsEntry = sourceManifest.inventory.find((entry) => entry.path === 'records.json')
  if (
    recordsEntry?.checksum !==
    (await fileChecksum(join(directory, metadataDirectory, 'records.json')))
  )
    throw new Error('Session package source records checksum mismatch.')
  const records = parseNativeRecords(
    await readPackageJson(join(directory, metadataDirectory, 'records.json'))
  )
  return {
    nativeLogOrigin: receipt.nativeLogOrigin,
    sourceManifest,
    identities: receipt.identities,
    files: receipt.files,
    history: records.history,
    literature: records.literature,
    pdfNotes: records.pdfNotes,
    researchFilms: packageFilms(records),
    webEvidence: records.webEvidence,
    logSessionIds: [
      ...new Set(
        (records.logEvidence ?? []).map((lane) => receipt.identities[lane.key.split('/')[2]])
      )
    ],
    originSessionIds: records.tables.FileOriginSession.map(
      (row) => receipt.identities[String(row.sessionId)]
    )
  }
}
