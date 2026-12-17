import { createHash, randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdir, readdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  DurableJsonReadLimitError,
  readFileWithinLimit,
  writeDurableJsonFile
} from '@aipoch/durable-files'
import { z } from 'zod'
import { filmLanguagePlanSchema, filmLanguageSchema } from '@aipoch/research-film/contracts'
import {
  parseResearchVideoScreenplay,
  type FilmAuthoringCheckpoint,
  type ResearchFilmRepairDraft,
  type ResearchVideoSessionSource
} from '@aipoch/research-film'
import {
  filmVisualIssueSchema,
  MAX_VISUAL_REPAIR_ROUNDS,
  RESEARCH_VIDEO_SOURCE_FILE_LIMIT_BYTES
} from '@aipoch/research-film/contracts'
import {
  researchFilmAnimationFailureSchema,
  researchFilmModeSchema,
  researchFilmProviderFailureSchema,
  type ResearchFilmMode
} from '../../shared/research-video-presentation'
import { digestFileWithinBudget } from '../bounded-file-io'
import { hasResearchFilmOutputs, researchFilmReceiptSchema } from './stored-presentation'

const pendingFilmFields = {
  id: z.string().uuid(),
  conversation: z.string().regex(/^[a-f0-9]{64}$/),
  source: z.string().regex(/^[a-f0-9]{64}$/),
  step: z.number().int().min(1).max(5),
  startedAt: z.number().nonnegative(),
  updatedAt: z.number().nonnegative(),
  attempt: z.number().int().positive(),
  completed: z.number().int().nonnegative().optional(),
  total: z.number().int().positive().optional(),
  built: researchFilmReceiptSchema.optional(),
  visualChecked: z.literal(true).optional(),
  outputFingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
}
export const pendingFilmSchema = z.discriminatedUnion('version', [
  z.object({ ...pendingFilmFields, version: z.literal(1), mode: z.undefined().optional() }),
  z
    .object({
      ...pendingFilmFields,
      version: z.literal(2),
      mode: researchFilmModeSchema,
      narrationIdentity: z.string().max(128).optional(),
      languagePlan: filmLanguagePlanSchema.optional(),
      subtitleLocale: filmLanguageSchema.optional(),
      terminalPhase: z.literal('cancelled').optional(),
      outputLimit: z.literal(true).optional(),
      providerFailure: researchFilmProviderFailureSchema.optional(),
      animationFailure: researchFilmAnimationFailureSchema.optional()
    })
    .strict()
])
export type PendingFilm = z.infer<typeof pendingFilmSchema>
export const PENDING_FILM_OWNER = 'pending-owner.json'
const identity = z.string().min(1).max(512)
const ownerFields = {
  id: z.string().uuid(),
  projectId: identity,
  sessionId: identity,
  branchId: identity.optional()
}
export const pendingFilmOwnerSchema = z.discriminatedUnion('version', [
  z.object({ ...ownerFields, version: z.literal(1), mode: z.undefined().optional() }).strict(),
  z.object({ ...ownerFields, version: z.literal(2), mode: researchFilmModeSchema }).strict()
])

export function savePendingFilmOwner(
  directory: string,
  owner: {
    id: string
    projectId: string
    sessionId: string
    branchId?: string
    mode?: ResearchFilmMode
  }
): Promise<void> {
  return writeDurableJsonFile(
    join(directory, PENDING_FILM_OWNER),
    JSON.stringify({ ...owner, version: 2, mode: owner.mode ?? 'research-explanation' })
  )
}

export const digestFilmInput = (value: string): string =>
  createHash('sha256').update(value).digest('hex')

export const FILM_OUTPUT_VERSION = 'film-output-review-v4'

/** Changing the review rules invalidates unpublished builds without changing published receipts. */
export async function filmOutputFingerprint(
  directory: string,
  signal: AbortSignal
): Promise<string | undefined> {
  if (!(await hasResearchFilmOutputs(directory))) return undefined
  const files = []
  for (const name of ['player.html', 'sources.zip']) {
    const path = join(directory, 'output', name)
    const stat = await lstat(path)
    files.push(await digestFileWithinBudget(path, stat.size, signal))
  }
  return digestFilmInput(JSON.stringify([FILM_OUTPUT_VERSION, ...files]))
}

export const filmConversationDigest = (source: ResearchVideoSessionSource): string =>
  digestFilmInput(
    JSON.stringify({ ...source, provenance: { ...source.provenance, sourceRevision: undefined } })
  )

export async function readPendingFilm(base: string): Promise<PendingFilm | undefined> {
  const path = join(base, 'pending.json')
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!info?.isFile() || info.size > 4096) return undefined
  let parsed
  try {
    parsed = pendingFilmSchema.safeParse(JSON.parse(await readFileWithinLimit(path, 4096)))
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
  if (!parsed.success || (parsed.data.built && parsed.data.id !== parsed.data.built.id))
    return undefined
  const job = await lstat(join(base, 'pending')).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  return job?.isDirectory() || (!job && parsed.data.built) ? parsed.data : undefined
}

export function savePendingFilm(base: string, value: PendingFilm): Promise<void> {
  return writeDurableJsonFile(join(base, 'pending.json'), JSON.stringify(value))
}

export const REPAIR_CANDIDATE_DIRECTORY = 'repair-candidate'
const repairManifestName = 'manifest.json'
const repairScreenplayName = 'screenplay.json'
const repairFiles = ['output/player.html', 'output/sources.zip', 'video.json'] as const
const repairScriptName = /^[a-zA-Z0-9][\w-]{0,100}\.js$/
const maxRepairFileBytes = 256 * 1024 * 1024
const maxRepairMetadataBytes = 1024 * 1024
const repairFingerprint = z.string().regex(/^[a-f0-9]{64}$/)
const repairManifestSchema = z.strictObject({
  version: z.literal(1),
  operationId: z.string().uuid(),
  source: repairFingerprint,
  draftId: z.string().uuid(),
  visualIssues: z
    .array(filmVisualIssueSchema)
    .min(1)
    .max(128)
    .refine((issues) =>
      issues.every((issue) => issue.textLayout === true && !issue.renderFailure && !issue.app)
    ),
  visualRepairs: z.number().int().min(1).max(MAX_VISUAL_REPAIR_ROUNDS),
  requestedSubtitleLanguage: filmLanguageSchema.optional(),
  result: researchFilmReceiptSchema.omit({ id: true, sessionAppMode: true }).extend({
    preparationMs: z.number().finite().nonnegative(),
    usedSessionApp: z.boolean().optional()
  }),
  fingerprints: z
    .array(z.tuple([z.string().max(120), repairFingerprint]))
    .min(4)
    .max(20)
})
type RepairCandidateIdentity = { operationId: string; source: string }
const absent = (error: NodeJS.ErrnoException): undefined => {
  if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
}

async function repairAnimationFiles(directory: string): Promise<string[] | undefined> {
  const animations = join(directory, 'anims')
  const info = await lstat(animations).catch(absent)
  if (!info) return []
  if (!info.isDirectory()) return undefined
  const entries = await readdir(animations, { withFileTypes: true })
  if (
    entries.length > 16 ||
    entries.some((entry) => !entry.isFile() || !repairScriptName.test(entry.name))
  )
    return undefined
  return entries.map((entry) => 'anims/' + entry.name).sort()
}

async function repairDraftFingerprints(
  directory: string,
  signal: AbortSignal
): Promise<[string, string][] | undefined> {
  if (
    !(await lstat(directory).catch(absent))?.isDirectory() ||
    !(await lstat(join(directory, 'output')).catch(absent))?.isDirectory()
  )
    return undefined
  const output = await readdir(join(directory, 'output'))
  if (output.length !== 2 || !output.includes('player.html') || !output.includes('sources.zip'))
    return undefined
  const animations = await repairAnimationFiles(directory)
  if (!animations) return undefined
  const fingerprints: [string, string][] = []
  for (const name of [...repairFiles, repairScreenplayName, ...animations]) {
    signal.throwIfAborted()
    const path = join(directory, name)
    const file = await lstat(path).catch(absent)
    const max = name.startsWith('output/')
      ? maxRepairFileBytes
      : name.startsWith('anims/')
        ? RESEARCH_VIDEO_SOURCE_FILE_LIMIT_BYTES
        : maxRepairMetadataBytes
    if (!file?.isFile() || file.size === 0 || file.size > max) return undefined
    const digest = await digestFileWithinBudget(path, max, signal)
    fingerprints.push([name, digest.checksum])
  }
  return fingerprints
}

export async function saveFilmRepairCandidate(
  job: string,
  identity: RepairCandidateIdentity,
  directory: string,
  draft: ResearchFilmRepairDraft,
  signal: AbortSignal
): Promise<void> {
  const root = join(job, REPAIR_CANDIDATE_DIRECTORY)
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (!(await lstat(root)).isDirectory()) throw new Error('Unsafe research film repair directory.')
  const draftId = randomUUID()
  const version = join(root, draftId)
  await mkdir(version, { mode: 0o700 })
  let writingManifest = false
  try {
    const animations = await repairAnimationFiles(directory)
    if (!animations || !(await lstat(join(directory, 'output'))).isDirectory())
      throw new Error('Invalid research film repair files.')
    if (Buffer.byteLength(draft.screenplay) > maxRepairMetadataBytes)
      throw new Error('Research film repair screenplay exceeds the checkpoint limit.')
    for (const name of [...repairFiles, ...animations]) {
      signal.throwIfAborted()
      const source = join(directory, name)
      const info = await lstat(source)
      if (!info.isFile() || info.size > maxRepairFileBytes)
        throw new Error('Invalid research film repair file.')
      const destination = join(version, name)
      await mkdir(dirname(destination), { recursive: true })
      await copyFile(source, destination)
    }
    await writeDurableJsonFile(join(version, repairScreenplayName), draft.screenplay)
    const fingerprints = await repairDraftFingerprints(version, signal)
    const manifest = repairManifestSchema.parse({
      version: 1,
      ...identity,
      draftId,
      requestedSubtitleLanguage: draft.requestedSubtitleLanguage,
      visualIssues: draft.visualIssues,
      visualRepairs: draft.visualRepairs,
      fingerprints,
      result: draft.result
    })
    signal.throwIfAborted()
    // The manifest is the commit point. A previous snapshot remains readable until this write.
    writingManifest = true
    await writeDurableJsonFile(join(root, repairManifestName), JSON.stringify(manifest))
  } catch (error) {
    // A directory sync can fail after the manifest was replaced. Keep its files in that case.
    if (!writingManifest) await rm(version, { recursive: true, force: true }).catch(() => {})
    throw error
  }
  for (const name of await readdir(root).catch(() => [])) {
    if (name !== draftId && z.uuid().safeParse(name).success)
      await rm(join(root, name), { recursive: true, force: true }).catch(() => {})
  }
}

export async function readFilmRepairCandidate(
  job: string,
  identity: RepairCandidateIdentity,
  messageCount: number,
  signal: AbortSignal
): Promise<(ResearchFilmRepairDraft & { directory: string }) | undefined> {
  const root = join(job, REPAIR_CANDIDATE_DIRECTORY)
  const manifestPath = join(root, repairManifestName)
  if (
    !(await lstat(root).catch(absent))?.isDirectory() ||
    !(await lstat(manifestPath).catch(absent))?.isFile()
  )
    return undefined
  try {
    const parsed = repairManifestSchema.safeParse(
      JSON.parse(await readFileWithinLimit(manifestPath, maxRepairMetadataBytes))
    )
    if (!parsed.success) return undefined
    const manifest = parsed.data
    if (manifest.operationId !== identity.operationId || manifest.source !== identity.source)
      return undefined
    const directory = join(root, manifest.draftId)
    const fingerprints = await repairDraftFingerprints(directory, signal)
    if (!fingerprints || JSON.stringify(fingerprints) !== JSON.stringify(manifest.fingerprints))
      return undefined
    const screenplay = await readFileWithinLimit(
      join(directory, repairScreenplayName),
      maxRepairMetadataBytes
    )
    try {
      if (parseResearchVideoScreenplay(screenplay, messageCount).title !== manifest.result.title)
        return undefined
    } catch {
      return undefined
    }
    return {
      directory,
      screenplay,
      requestedSubtitleLanguage: manifest.requestedSubtitleLanguage,
      result: manifest.result,
      visualIssues: manifest.visualIssues,
      visualRepairs: manifest.visualRepairs
    }
  } catch (error) {
    if (signal.aborted) throw signal.reason
    if (
      error instanceof SyntaxError ||
      error instanceof z.ZodError ||
      error instanceof DurableJsonReadLimitError ||
      ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
    )
      return undefined
    throw error
  }
}

// Budget for the serialized recovery file, independent of the model response size.
const MAX_AUTHORING_CHECKPOINT_BYTES = 8 * 1024 * 1024

/** Each validated unit has its own atomic file, including independent concurrent scenes. */
export function filmAuthoringCheckpoint(
  directory: string,
  event: (outcome: string, unit?: string, reviewStatus?: string) => void
): FilmAuthoringCheckpoint {
  const file = (key: string): string => join(directory, 'unit-' + digestFilmInput(key) + '.json')
  const observe = (key: string, outcome: string, value?: string): void => {
    if (key.startsWith('script-rubric-v2:')) {
      const status =
        value === undefined ? undefined : value.startsWith('unscored:') ? value : 'scored'
      event(outcome, 'script-review', status)
    } else if (outcome !== 'missing') event(outcome)
  }
  return {
    async read(key) {
      const path = file(key)
      const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
      if (!info?.isFile() || info.size > MAX_AUTHORING_CHECKPOINT_BYTES) {
        observe(key, 'missing')
        return undefined
      }
      try {
        const entry = JSON.parse(await readFileWithinLimit(path, MAX_AUTHORING_CHECKPOINT_BYTES))
        if (typeof entry?.value === 'string' && digestFilmInput(entry.value) === entry.digest) {
          observe(key, 'reused', entry.value)
          return entry.value
        }
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
      }
      return undefined
    },
    async save(key, value) {
      if (Buffer.byteLength(value) > MAX_AUTHORING_CHECKPOINT_BYTES) return
      const entry = JSON.stringify({ digest: digestFilmInput(value), value })
      if (Buffer.byteLength(entry) > MAX_AUTHORING_CHECKPOINT_BYTES) return
      await writeDurableJsonFile(file(key), entry)
      observe(key, 'saved', value)
    }
  }
}
export async function removePendingPointer(base: string): Promise<void> {
  await rm(join(base, 'pending.json'), { force: true })
}
