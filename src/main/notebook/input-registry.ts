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
  materializeOnly?: boolean
}

// commit and discard are mutually exclusive and idempotent. discard is best-effort and never
// rejects; it removes only working copies this preparation created and nothing else still uses.
type PreparedNotebookTurnInputs = {
  inputs: readonly NotebookPromptInput[]
  commit: () => void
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
  fingerprint: string
  inputs: NotebookRunInputFile[]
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
}

// Materialization reuses any matching working copy, so a discard must not delete a file between
// another preparation's reuse check and its reference registration. Materializations in one
// Session run concurrently; a discard waits for them and blocks new ones while it deletes.
type SessionInputGate = {
  materializing: Set<Promise<unknown>>
  discarding?: Promise<void>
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
    private readonly resolveContent: (input: NotebookRunInputFile) => Promise<string>
  ) {
    for (const input of inputFiles) this.inputsByVersion.set(versionKey(input), input)
  }

  // The main-process runtime bridge owns this live array for the duration of the run. Association
  // mutations made by resolve() are therefore present when the completed run replaces its initial row.
  getRunInputFiles(): NotebookRunInputFile[] {
    if (this.closed) throw new Error('Notebook input run lease is closed.')
    return this.inputFiles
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
  private readonly retainedPromptPaths = new Set<string>()
  // Reference counts of working-copy paths held by preparations not yet committed or discarded.
  private readonly pendingPromptPaths = new Map<string, number>()
  private readonly sessionGates = new Map<string, SessionInputGate>()

  constructor(private readonly options: NotebookInputRegistryOptions) {}

  async registerTurn(request: RegisterNotebookTurnInputsRequest): Promise<NotebookPromptInput[]> {
    const prepared = await this.prepareTurn(request)
    if (request.materializeOnly) this.retainPreparedPaths(request, prepared.inputs)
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
    for (const upload of request.uploads) {
      if (!upload.versionId) {
        throw new Error(`Upload input has no immutable Version identity: ${upload.originalName}`)
      }
      inputs.push(
        await this.resolveVersion({
          projectId: request.projectId,
          sourceKind: 'upload-version',
          inputFileVersionId: upload.versionId,
          expectedSourceFileId: upload.id
        })
      )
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
    if (existing && existing.fingerprint !== fingerprint) {
      throw new Error('Notebook turn inputs conflict with an existing immutable registration.')
    }
    const held = await this.materializeHeld(request, deduplicated)
    const heldPathKeys = held.map((entry) => entry.pathKey)
    let state: 'pending' | 'committed' | 'discarded' = 'pending'
    let discarded: Promise<void> | undefined
    return {
      inputs: held.map((entry) => entry.promptInput),
      commit: () => {
        if (state === 'committed') return
        if (state === 'discarded') {
          throw new Error('Notebook turn inputs were discarded before registration committed.')
        }
        if (this.sessionGenerations.get(sessionId) !== generation) {
          throw new Error('Notebook input Session was cleared before registration committed.')
        }
        const current = this.turns.get(key)
        if (current && current.fingerprint !== fingerprint) {
          throw new Error('Notebook turn inputs conflict with an existing immutable registration.')
        }
        this.turns.set(key, { fingerprint, inputs: deduplicated })
        for (const pathKey of heldPathKeys) this.retainedPromptPaths.add(pathKey)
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
    return new NotebookInputRunLease(inputs, (input) =>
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
    for (const key of this.retainedPromptPaths) {
      const parsed = JSON.parse(key) as [string, string, string]
      if (parsed[1] === appSessionId) this.retainedPromptPaths.delete(key)
    }
  }

  // Materializes and holds every working-copy path before the Session gate releases, so a
  // concurrent discard always observes this preparation's references.
  private async materializeHeld(
    request: RegisterNotebookTurnInputsRequest,
    inputs: readonly NotebookRunInputFile[]
  ): Promise<HeldPromptInput[]> {
    const gateKey = sessionGateKey(request.projectId, request.appSessionId)
    const gate = this.sessionGate(gateKey)
    while (gate.discarding) await gate.discarding
    const task = (async () => {
      const settled = await Promise.allSettled(
        inputs.map(async (input): Promise<HeldPromptInput> => {
          const materialized = await materializeNotebookPromptInputFile({
            storageRoot: this.options.storageRoot,
            projectId: request.projectId,
            appSessionId: request.appSessionId,
            input,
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
          return {
            ...materialized,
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

  private retainPreparedPaths(
    request: RegisterNotebookTurnInputsRequest,
    inputs: readonly NotebookPromptInput[]
  ): void {
    const keys = inputs.map((input) =>
      promptPathKey(request.projectId, request.appSessionId, input.notebookPath)
    )
    for (const pathKey of keys) this.retainedPromptPaths.add(pathKey)
    this.releasePendingPaths(keys)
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
        if (
          this.retainedPromptPaths.has(entry.pathKey) ||
          this.pendingPromptPaths.has(entry.pathKey)
        )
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
