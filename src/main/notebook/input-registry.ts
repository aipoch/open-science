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
import { materializeNotebookPromptInput } from './prompt-input-materialization'

type RegisterNotebookTurnInputsRequest = {
  projectId: string
  appSessionId: string
  promptMessageId: string
  uploads: UploadedAttachment[]
  references: FileReference[]
  materializeOnly?: boolean
}

type PreparedNotebookTurnInputs = {
  inputs: readonly NotebookPromptInput[]
  commit: () => void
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

  constructor(private readonly options: NotebookInputRegistryOptions) {}

  async registerTurn(request: RegisterNotebookTurnInputsRequest): Promise<NotebookPromptInput[]> {
    const prepared = await this.prepareTurn(request)
    if (!request.materializeOnly) prepared.commit()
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
    const promptInputs = await Promise.all(
      deduplicated.map(async (input) =>
        materializeNotebookPromptInput({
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
      )
    )
    let committed = false
    return {
      inputs: promptInputs,
      commit: () => {
        if (committed) return
        if (this.sessionGenerations.get(sessionId) !== generation) {
          throw new Error('Notebook input Session was cleared before registration committed.')
        }
        const current = this.turns.get(key)
        if (current && current.fingerprint !== fingerprint) {
          throw new Error('Notebook turn inputs conflict with an existing immutable registration.')
        }
        this.turns.set(key, { fingerprint, inputs: deduplicated })
        committed = true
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
