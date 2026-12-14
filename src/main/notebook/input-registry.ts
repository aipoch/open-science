import { lstat, realpath } from 'node:fs/promises'
import { join, posix, win32 } from 'node:path'
import { ManagedFileVersionError } from '../managed-file-versions/error'
import type {
  ArtifactPreviewResult,
  FileReference,
  ReadArtifactPreviewRequest
} from '../../shared/artifacts'
import {
  parseNotebookInputPreviewKey,
  type NotebookPromptInput,
  type NotebookRunInputFile
} from '../../shared/notebook'
import type { UploadedAttachment } from '../../shared/uploads'
import type {
  ImmutableInputAuthority,
  ImmutableInputContentLease
} from '../immutable-input-authority'
import { readBoundedManagedFilePreviewLease } from '../managed-file-preview'
import type { ArtifactProducerInputScope } from '../managed-file-versions/read-port'
import { createLogger } from '@aipoch/diagnostics/node'

import {
  materializeNotebookPromptInputFile,
  notebookPromptInputPath,
  removeNotebookPromptInput,
  type MaterializedNotebookPromptInput
} from './prompt-input-materialization'

const log = createLogger('notebook:inputs')

type RegisterNotebookTurnInputsRequest = {
  projectId: string
  appSessionId: string
  promptMessageId: string
  uploads: UploadedAttachment[]
  references: FileReference[]
  optionalHistoricalUploadVersionIds?: string[]
  versionDistinctUploadPaths?: boolean
  materializeOnly?: boolean
  appendToTurn?: boolean
}

// commit and discard are mutually exclusive and idempotent. discard is best-effort and never
// rejects; it removes only working copies this preparation created and nothing else still uses.
type PreparedNotebookTurnInputs = {
  inputs: readonly NotebookPromptInput[]
  commit: () => void
  retain?: () => void
  discard: () => Promise<void>
}

type GetNotebookTurnInputsRequest = Pick<
  RegisterNotebookTurnInputsRequest,
  'projectId' | 'appSessionId' | 'promptMessageId'
>

type ResolveNotebookInputPreviewRequest = {
  projectId: string
  sourceKind: NotebookRunInputFile['sourceKind']
  sourceFileId: string
  inputFileVersionId: string
}

type OpenNotebookInputRunRequest = GetNotebookTurnInputsRequest & {
  artifactVersionInputs?: readonly string[]
  producerScope?: ArtifactProducerInputScope
}

type ResolveNotebookInputRunRequest = Pick<
  NotebookRunInputFile,
  'sourceKind' | 'inputFileVersionId'
>

type NotebookInputPreviewTarget = {
  sourceKind: NotebookRunInputFile['sourceKind']
  inputFileVersionId: string
  filename: string
  contentType?: string
  sizeBytes: number
  checksum: string
}

type NotebookInputRegistryOptions = {
  storageRoot: string
  inputAuthority: Pick<
    ImmutableInputAuthority,
    'openContent' | 'resolveVersion' | 'stageContent' | 'validateVersion'
  >
  resolveVersionIdentity?: (
    projectId: string,
    versionId: string
  ) => Promise<{ sourceFileId: string; sourceKind: NotebookRunInputFile['sourceKind'] } | undefined>
}

type RegisteredTurn = {
  rootFingerprint?: string
  inputs: NotebookRunInputFile[]
  historicalCandidates?: NotebookRunInputFile[]
}

const turnKey = (request: GetNotebookTurnInputsRequest): string =>
  JSON.stringify([request.projectId, request.appSessionId, request.promptMessageId])

const promptPathKey = (projectId: string, appSessionId: string, notebookPath: string): string =>
  JSON.stringify([projectId, appSessionId, notebookPath])

const sessionGateKey = (projectId: string, appSessionId: string): string =>
  JSON.stringify([projectId, appSessionId])

type HeldPromptInput = MaterializedNotebookPromptInput & {
  pathKey: string
  input: NotebookRunInputFile
  fingerprint: string
}

const pathFingerprint = async (
  entry: Pick<HeldPromptInput, 'inputsRoot' | 'promptInput'>
): Promise<string | undefined> => {
  try {
    if ((await realpath(entry.inputsRoot)) !== entry.inputsRoot) return undefined
    const state = await lstat(
      join(entry.inputsRoot, posix.basename(entry.promptInput.notebookPath))
    )
    if (!state.isFile() || state.isSymbolicLink()) return undefined
    return [state.dev, state.ino, state.size, state.mtimeMs, state.ctimeMs].join(':')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

// Materialization reuses any matching working copy, so a discard must not delete a file between
// another preparation's reuse check and its reference registration. Materializations in one
// Session run concurrently; a discard waits for them and blocks new ones while it deletes.
type SessionInputGate = {
  materializing: Set<Promise<unknown>>
  discarding?: Promise<void>
}

const isMissingHistoricalContent = (error: unknown): boolean => {
  if (
    !(error instanceof ManagedFileVersionError) ||
    (error.code !== 'STORAGE_UNAVAILABLE' && error.code !== 'INTEGRITY_FAILED')
  )
    return false
  let cause: unknown = error.cause
  const seen = new Set<unknown>()
  while (cause && typeof cause === 'object' && !seen.has(cause)) {
    seen.add(cause)
    if ('code' in cause && cause.code === 'ENOENT') return true
    cause = 'cause' in cause ? cause.cause : undefined
  }
  return false
}

const versionKey = (input: NotebookRunInputFile): string =>
  `${input.sourceKind}\0${input.inputFileVersionId}`

// One execution-scoped capability. It never resolves arbitrary paths: callers must name an exact
// registered Version key. Resolver use upgrades the live record immediately; source/file evidence
// is recorded separately when a completed Run confirms an exact staged-path read.
class NotebookInputRunLease {
  private readonly inputsByVersion = new Map<string, NotebookRunInputFile>()
  private closed = false

  constructor(
    private readonly inputFiles: NotebookRunInputFile[],
    private readonly historicalCandidates: NotebookRunInputFile[],
    private readonly resolveContent: (input: NotebookRunInputFile) => Promise<string>
  ) {
    for (const input of [...historicalCandidates, ...inputFiles])
      this.inputsByVersion.set(versionKey(input), input)
  }

  // The main-process runtime bridge owns this live array for the duration of the run. Association
  // mutations made by resolve() are therefore present when the completed run replaces its initial row.
  getRunInputFiles(): NotebookRunInputFile[] {
    if (this.closed) throw new Error('Notebook input run lease is closed.')
    return this.inputFiles
  }

  getHistoricalCandidates(): NotebookRunInputFile[] {
    return this.historicalCandidates
  }

  async resolve(request: ResolveNotebookInputRunRequest): Promise<string> {
    if (this.closed) throw new Error('Notebook input run lease is closed.')
    const input = this.inputsByVersion.get(`${request.sourceKind}\0${request.inputFileVersionId}`)
    if (!input) {
      throw new Error(
        `Notebook input is not registered for this run: ${request.inputFileVersionId}`
      )
    }
    const path = await this.resolveContent(input)
    input.association = 'resolver-accessed'
    input.accessEvidence = 'resolver'
    return path
  }

  async close(): Promise<NotebookRunInputFile[]> {
    if (!this.closed) this.closed = true
    return this.inputFiles.map((input) => ({ ...input }))
  }
}

class NotebookInputRegistry {
  private readonly turns = new Map<string, RegisteredTurn>()
  private readonly sessionGenerations = new Map<string, symbol>()
  // Working-copy paths published to a committed turn or a materialize-only caller. Never discarded.
  private readonly retainedInputs = new Map<string, HeldPromptInput>()
  private readonly legacyUploadPaths = new Map<string, NotebookRunInputFile | null>()
  // Reference counts of working-copy paths held by preparations not yet committed or discarded.
  private readonly pendingPromptPaths = new Map<string, number>()
  private readonly sessionGates = new Map<string, SessionInputGate>()

  constructor(private readonly options: NotebookInputRegistryOptions) {}

  async registerTurn(request: RegisterNotebookTurnInputsRequest): Promise<NotebookPromptInput[]> {
    const prepared = await this.prepareTurn(request)
    if (request.materializeOnly) prepared.retain?.()
    else prepared.commit()
    return [...prepared.inputs]
  }

  // Finish storage work before provider submission; acceptance only publishes the prepared record.
  async prepareTurn(
    request: RegisterNotebookTurnInputsRequest
  ): Promise<PreparedNotebookTurnInputs> {
    const sessionId = request.appSessionId
    const generation = this.sessionGenerations.get(sessionId) ?? Symbol(sessionId)
    this.sessionGenerations.set(sessionId, generation)
    const inputs: NotebookRunInputFile[] = []
    const reusable = new Map<string, HeldPromptInput>()
    for (const upload of request.uploads) {
      if (!upload.versionId) {
        throw new Error(`Upload input has no immutable Version identity: ${upload.originalName}`)
      }
      if (request.optionalHistoricalUploadVersionIds?.includes(upload.versionId)) {
        const retained = [...this.retainedInputs.values()].find((entry) => {
          const [projectId, appSessionId] = JSON.parse(entry.pathKey) as [string, string, string]
          return (
            projectId === request.projectId &&
            appSessionId === request.appSessionId &&
            entry.input.sourceKind === 'upload-version' &&
            entry.input.sourceFileId === upload.id &&
            entry.input.inputFileVersionId === upload.versionId
          )
        })
        if (retained && (await pathFingerprint(retained)) === retained.fingerprint) {
          inputs.push(retained.input)
          reusable.set(versionKey(retained.input), retained)
          continue
        }
      }
      const versionRequest = {
        projectId: request.projectId,
        sourceKind: 'upload-version' as const,
        inputFileVersionId: upload.versionId,
        expectedSourceFileId: upload.id
      }
      if (request.optionalHistoricalUploadVersionIds?.includes(upload.versionId)) {
        try {
          const input = await this.options.inputAuthority.resolveVersion(versionRequest)
          if (input) inputs.push(input)
        } catch (error) {
          if (!isMissingHistoricalContent(error)) throw error
        }
      } else {
        inputs.push(await this.resolveVersion(versionRequest))
      }
    }

    for (const reference of request.references) {
      if (reference.source === 'linked-folder') continue
      if (!reference.versionId) {
        // Legacy Project Files remain valid prompt attachments, but they cannot establish an
        // immutable Notebook input edge until their storage identity is upgraded to a Version.
        continue
      }
      if (!reference.sourceFileId) {
        throw new Error(`Managed input has no logical file identity: ${reference.name}`)
      }
      inputs.push(
        await this.resolveVersion({
          projectId: request.projectId,
          sourceKind: reference.source === 'upload' ? 'upload-version' : 'artifact-version',
          inputFileVersionId: reference.versionId,
          expectedSourceFileId: reference.sourceFileId
        })
      )
    }

    const deduplicated = [...new Map(inputs.map((input) => [versionKey(input), input])).values()]
    const fingerprint = JSON.stringify(
      deduplicated.map((input) => [input.sourceKind, input.sourceFileId, input.inputFileVersionId])
    )
    const key = turnKey(request)
    const existing = this.turns.get(key)
    if (
      !request.appendToTurn &&
      existing?.rootFingerprint !== undefined &&
      existing.rootFingerprint !== fingerprint
    ) {
      throw new Error('Notebook turn inputs conflict with an existing immutable registration.')
    }
    const held = await this.materializeHeld(request, deduplicated, reusable)
    const heldPathKeys = held.map((entry) => entry.pathKey)
    let state: 'pending' | 'committed' | 'discarded' = 'pending'
    let discarded: Promise<void> | undefined
    return {
      inputs: held.map((entry) => entry.promptInput),
      retain: () => {
        if (state !== 'pending' || this.sessionGenerations.get(sessionId) !== generation)
          throw new Error('Notebook input preparation is no longer active.')
        for (const entry of held) {
          this.retainedInputs.set(entry.pathKey, entry)
          this.retainLegacyUploadPaths(request, entry.input)
        }
        const current = this.turns.get(key)
        this.turns.set(key, {
          ...current,
          inputs: current?.inputs ?? [],
          historicalCandidates: deduplicated
        })
        this.releasePendingPaths(heldPathKeys)
        state = 'committed'
      },
      commit: () => {
        if (state === 'committed') return
        if (state === 'discarded') {
          throw new Error('Notebook turn inputs were discarded before registration committed.')
        }
        if (this.sessionGenerations.get(sessionId) !== generation) {
          throw new Error('Notebook input Session was cleared before registration committed.')
        }
        const current = this.turns.get(key)
        if (
          !request.appendToTurn &&
          current?.rootFingerprint !== undefined &&
          current.rootFingerprint !== fingerprint
        ) {
          throw new Error('Notebook turn inputs conflict with an existing immutable registration.')
        }
        const committedInputs = request.appendToTurn
          ? [
              ...new Map(
                [...(current?.inputs ?? []), ...deduplicated].map((input) => [
                  versionKey(input),
                  input
                ])
              ).values()
            ]
          : [
              ...new Map(
                [...deduplicated, ...(current?.inputs ?? [])].map((input) => [
                  versionKey(input),
                  input
                ])
              ).values()
            ]
        this.turns.set(key, {
          rootFingerprint: request.appendToTurn ? current?.rootFingerprint : fingerprint,
          inputs: committedInputs,
          historicalCandidates: current?.historicalCandidates
        })
        for (const entry of held) {
          this.retainedInputs.set(entry.pathKey, entry)
        }
        this.releasePendingPaths(heldPathKeys)
        state = 'committed'
      },
      discard: () => {
        if (state === 'committed') return Promise.resolve()
        if (discarded) return discarded
        state = 'discarded'
        this.releasePendingPaths(heldPathKeys)
        discarded = this.removeUnreferencedPaths(request, held)
        return discarded
      }
    }
  }

  getTurnInputs(request: GetNotebookTurnInputsRequest): NotebookRunInputFile[] {
    return (this.turns.get(turnKey(request))?.inputs ?? []).map((input) => ({ ...input }))
  }

  async openRetainedInput(
    projectId: string,
    appSessionId: string,
    notebookPath: string
  ): Promise<ImmutableInputContentLease & { input: NotebookRunInputFile }> {
    const lease = await this.findRetainedInput(projectId, appSessionId, notebookPath)
    if (!lease) throw new Error('Notebook input path is not registered in this Session.')
    return lease
  }

  async findRetainedInput(
    projectId: string,
    appSessionId: string,
    notebookPath: string
  ): Promise<(ImmutableInputContentLease & { input: NotebookRunInputFile }) | undefined> {
    const path = notebookPath.replaceAll('\\', '/')
    if (
      path.includes('\0') ||
      posix.isAbsolute(path) ||
      win32.isAbsolute(notebookPath) ||
      path.split('/').includes('..') ||
      /^[a-z][a-z\d+.-]*:/iu.test(path)
    )
      return undefined
    const key = promptPathKey(projectId, appSessionId, posix.normalize(path))
    const input = this.retainedInputs.get(key)?.input ?? this.legacyUploadPaths.get(key)
    if (!input) return undefined
    const lease = await this.options.inputAuthority.openContent(input)
    return Object.assign(lease, { input: { ...input } })
  }

  async openTurnContent(
    request: ResolveNotebookInputPreviewRequest & {
      scope: ArtifactProducerInputScope
    }
  ): Promise<{ input: NotebookRunInputFile; lease: ImmutableInputContentLease } | undefined> {
    const { scope } = request
    scope.assertActive()
    const registered = this.getTurnInputs({
      projectId: request.projectId,
      appSessionId: scope.appSessionId,
      promptMessageId: scope.promptMessageId
    }).find(
      (input) =>
        input.sourceKind === request.sourceKind &&
        input.sourceFileId === request.sourceFileId &&
        input.inputFileVersionId === request.inputFileVersionId
    )
    // Without a registered attachment, resolve only this producer's own output. Supplying a
    // file ID here would take the general preview path and bypass the producer scope check.
    const input =
      registered ??
      (request.sourceKind === 'artifact-version'
        ? await this.options.inputAuthority.resolveVersion({
            projectId: request.projectId,
            sourceKind: request.sourceKind,
            inputFileVersionId: request.inputFileVersionId,
            producerScope: scope
          })
        : undefined)
    if (
      !input ||
      input.sourceFileId !== request.sourceFileId ||
      input.sourceProjectId !== request.projectId ||
      input.sourceSessionId !== scope.appSessionId
    )
      return undefined
    const lease = await this.options.inputAuthority.openContent(
      input,
      registered ? undefined : scope
    )
    try {
      scope.assertActive()
      return {
        input: { ...input, association: 'resolver-accessed', accessEvidence: 'resolver' },
        lease
      }
    } catch (error) {
      await lease.close()
      throw error
    }
  }

  async openRun(request: OpenNotebookInputRunRequest): Promise<NotebookInputRunLease> {
    if (request.producerScope && request.producerScope.appSessionId !== request.appSessionId)
      throw new Error('Notebook producer input is unavailable in this Session.')
    const registered = this.turns.get(turnKey(request))?.inputs ?? []
    const producerInputs = new Set<string>()
    const workflowArtifacts = await Promise.all(
      [...new Set(request.artifactVersionInputs ?? [])].map(async (inputFileVersionId) => {
        const identity = await this.options.resolveVersionIdentity?.(
          request.projectId,
          inputFileVersionId
        )
        if (!identity && request.producerScope) producerInputs.add(inputFileVersionId)
        return this.resolveVersion({
          projectId: request.projectId,
          sourceKind: identity?.sourceKind ?? 'artifact-version',
          inputFileVersionId,
          expectedSourceFileId: identity?.sourceFileId,
          producerScope: !identity ? request.producerScope : undefined
        })
      })
    )
    const requested = [
      ...new Map(
        [...registered, ...workflowArtifacts].map((input) => [versionKey(input), input])
      ).values()
    ]
    const inputs = await Promise.all(
      requested.map(async (input) => {
        const validation = await this.options.inputAuthority.validateVersion(
          request.projectId,
          input,
          producerInputs.has(input.inputFileVersionId) ? request.producerScope : undefined
        )
        if (validation.state !== 'available') {
          throw new Error(
            `Notebook input registration no longer matches its immutable Version: ${input.inputFileVersionId}`
          )
        }
        return { ...validation.input, association: 'turn-attached' as const }
      })
    )
    const historicalCandidates = (this.turns.get(turnKey(request))?.historicalCandidates ?? []).map(
      (input) => ({ ...input })
    )
    return new NotebookInputRunLease(inputs, historicalCandidates, (input) =>
      this.options.inputAuthority.stageContent(
        input,
        request.appSessionId,
        input.sourceKind === 'artifact-version' && producerInputs.has(input.inputFileVersionId)
          ? request.producerScope
          : undefined
      )
    )
  }

  clearSession(appSessionId: string): void {
    this.sessionGenerations.delete(appSessionId)
    for (const key of this.turns.keys()) {
      const parsed = JSON.parse(key) as [string, string, string]
      if (parsed[1] === appSessionId) this.turns.delete(key)
    }
    for (const key of this.retainedInputs.keys()) {
      const parsed = JSON.parse(key) as [string, string, string]
      if (parsed[1] === appSessionId) {
        this.retainedInputs.delete(key)
      }
    }
    for (const key of this.legacyUploadPaths.keys()) {
      const [, sessionId] = JSON.parse(key) as [string, string, string]
      if (sessionId === appSessionId) this.legacyUploadPaths.delete(key)
    }
  }

  private retainLegacyUploadPaths(
    request: Pick<RegisterNotebookTurnInputsRequest, 'projectId' | 'appSessionId'>,
    input: NotebookRunInputFile
  ): void {
    if (input.sourceKind !== 'upload-version') return
    // Older prompts used the content checksum in the path. Identical bytes can belong to
    // different Versions, so only restore aliases with a unique Version identity.
    for (const fullChecksum of [false, true]) {
      const path = notebookPromptInputPath(input.filename, input.checksum, fullChecksum)
      const key = promptPathKey(request.projectId, request.appSessionId, path)
      const previous = this.legacyUploadPaths.get(key)
      if (previous === undefined) this.legacyUploadPaths.set(key, input)
      else if (previous && previous.inputFileVersionId !== input.inputFileVersionId)
        this.legacyUploadPaths.set(key, null)
    }
  }

  // Materializes and holds every working-copy path before the Session gate releases, so a
  // concurrent discard always observes this preparation's references.
  private async materializeHeld(
    request: RegisterNotebookTurnInputsRequest,
    inputs: readonly NotebookRunInputFile[],
    reusable: ReadonlyMap<string, HeldPromptInput>
  ): Promise<HeldPromptInput[]> {
    const gateKey = sessionGateKey(request.projectId, request.appSessionId)
    const gate = this.sessionGate(gateKey)
    while (gate.discarding) await gate.discarding
    const task = (async () => {
      const settled = await Promise.allSettled(
        inputs.map(async (input): Promise<HeldPromptInput> => {
          const prior = reusable.get(versionKey(input))
          if (prior && (await pathFingerprint(prior)) === prior.fingerprint)
            return { ...prior, created: false }
          const materialized = await materializeNotebookPromptInputFile({
            storageRoot: this.options.storageRoot,
            projectId: request.projectId,
            appSessionId: request.appSessionId,
            input,
            versionDistinctUploadPaths: request.versionDistinctUploadPaths,
            copyContent: async (destination) => {
              const lease = await this.options.inputAuthority.openContent(input)
              try {
                await lease.copyTo(destination, { exclusive: true })
                await lease.verifyUnchanged()
              } finally {
                await lease.close()
              }
            }
          })
          const fingerprint = await pathFingerprint(materialized)
          if (!fingerprint)
            throw new Error('Notebook input path became unavailable after materialization.')
          return {
            ...materialized,
            fingerprint,
            input,
            pathKey: promptPathKey(
              request.projectId,
              request.appSessionId,
              materialized.promptInput.notebookPath
            )
          }
        })
      )
      const held = settled.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : []
      )
      for (const entry of held) {
        this.pendingPromptPaths.set(
          entry.pathKey,
          (this.pendingPromptPaths.get(entry.pathKey) ?? 0) + 1
        )
      }
      const failure = settled.find((result) => result.status === 'rejected')
      if (!failure) return held
      // A failed preparation is never returned to a caller, so release its own new copies here.
      this.releasePendingPaths(held.map((entry) => entry.pathKey))
      void this.removeUnreferencedPaths(request, held)
      throw failure.reason
    })()
    gate.materializing.add(task)
    try {
      return await task
    } finally {
      gate.materializing.delete(task)
      this.dropIdleGate(gateKey, gate)
    }
  }

  private releasePendingPaths(pathKeys: readonly string[]): void {
    for (const pathKey of pathKeys) {
      const count = (this.pendingPromptPaths.get(pathKey) ?? 0) - 1
      if (count > 0) this.pendingPromptPaths.set(pathKey, count)
      else this.pendingPromptPaths.delete(pathKey)
    }
  }

  private sessionGate(gateKey: string): SessionInputGate {
    const existing = this.sessionGates.get(gateKey)
    if (existing) return existing
    const gate: SessionInputGate = { materializing: new Set() }
    this.sessionGates.set(gateKey, gate)
    return gate
  }

  private dropIdleGate(gateKey: string, gate: SessionInputGate): void {
    if (
      gate.materializing.size === 0 &&
      !gate.discarding &&
      this.sessionGates.get(gateKey) === gate
    )
      this.sessionGates.delete(gateKey)
  }

  // Best-effort removal of copies a discarded preparation created. Never rejects.
  private removeUnreferencedPaths(
    request: Pick<RegisterNotebookTurnInputsRequest, 'projectId' | 'appSessionId'>,
    held: readonly HeldPromptInput[]
  ): Promise<void> {
    const created = held.filter((entry) => entry.created)
    if (created.length === 0) return Promise.resolve()
    const gateKey = sessionGateKey(request.projectId, request.appSessionId)
    const gate = this.sessionGate(gateKey)
    const previous = gate.discarding ?? Promise.resolve()
    const run = async (): Promise<void> => {
      await previous
      while (gate.materializing.size > 0) await Promise.allSettled([...gate.materializing])
      for (const entry of created) {
        if (this.retainedInputs.has(entry.pathKey) || this.pendingPromptPaths.has(entry.pathKey))
          continue
        try {
          const removed = await removeNotebookPromptInput({
            storageRoot: this.options.storageRoot,
            projectId: request.projectId,
            appSessionId: request.appSessionId,
            notebookPath: entry.promptInput.notebookPath,
            expectedInputsRoot: entry.inputsRoot,
            input: entry.input
          })
          if (!removed) {
            log.info('notebook prompt input discard skipped changed file', {
              appSessionId: request.appSessionId,
              notebookPath: entry.promptInput.notebookPath
            })
          }
        } catch (error) {
          log.info('notebook prompt input discard failed', {
            appSessionId: request.appSessionId,
            notebookPath: entry.promptInput.notebookPath,
            reason: error instanceof Error ? error.message : String(error)
          })
        }
      }
    }
    const discarding = run().catch(() => undefined)
    gate.discarding = discarding
    void discarding.then(() => {
      if (gate.discarding === discarding) gate.discarding = undefined
      this.dropIdleGate(gateKey, gate)
    })
    return discarding
  }

  async resolvePreview(
    request: ResolveNotebookInputPreviewRequest
  ): Promise<NotebookInputPreviewTarget> {
    const input = await this.resolveVersion({
      projectId: request.projectId,
      sourceKind: request.sourceKind,
      inputFileVersionId: request.inputFileVersionId,
      expectedSourceFileId: request.sourceFileId
    })
    return {
      sourceKind: input.sourceKind,
      inputFileVersionId: input.inputFileVersionId,
      filename: input.filename,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      checksum: input.checksum
    }
  }

  async resolvePreviewKey(key: string): Promise<NotebookInputPreviewTarget> {
    return this.resolvePreview(parseNotebookInputPreviewKey(key))
  }

  async openPreviewKey(key: string): Promise<ImmutableInputContentLease> {
    const request = parseNotebookInputPreviewKey(key)
    const input = await this.resolveVersion({
      projectId: request.projectId,
      sourceKind: request.sourceKind,
      inputFileVersionId: request.inputFileVersionId,
      expectedSourceFileId: request.sourceFileId
    })
    return this.options.inputAuthority.openContent(input)
  }

  async readPreview(request: ReadArtifactPreviewRequest): Promise<ArtifactPreviewResult> {
    const lease = await this.openPreviewKey(request.path)
    try {
      return await readBoundedManagedFilePreviewLease(
        lease,
        request,
        'Invalid Notebook input preview encoding.'
      )
    } finally {
      await lease.close()
    }
  }

  private async resolveVersion(
    request: Parameters<ImmutableInputAuthority['resolveVersion']>[0]
  ): Promise<NotebookRunInputFile> {
    const input = await this.options.inputAuthority.resolveVersion(request)
    if (input) return input
    const label = request.sourceKind === 'upload-version' ? 'Upload' : 'Artifact'
    throw new Error(
      `${label} Version is unavailable in this Project: ${request.inputFileVersionId}`
    )
  }
}

export { NotebookInputRegistry }
export type {
  GetNotebookTurnInputsRequest,
  NotebookInputPreviewTarget,
  NotebookInputRegistryOptions,
  NotebookInputRunLease,
  OpenNotebookInputRunRequest,
  PreparedNotebookTurnInputs,
  RegisterNotebookTurnInputsRequest,
  ResolveNotebookInputPreviewRequest,
  ResolveNotebookInputRunRequest
}
