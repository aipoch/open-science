import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

import type { Prisma } from '@prisma/client'

import type {
  AppGeneratedArtifactProducer,
  ArtifactConnectorArgumentValue,
  ArtifactComputeExecutionEvidence,
  ArtifactProducerUnavailableReason,
  ArtifactVersionEvidence,
  CreateArtifactVersionRequest
} from '../../shared/artifact-provenance'
import type { NotebookEnvironmentManifest } from '../../shared/notebook'
import type { NotebookRunEnvironmentCapture } from '@aipoch/environment/contracts'
import type { NotebookRunInputFile, NotebookRunRecord } from '../../shared/notebook'
import { hasImmutableExecutionFileEvidenceReference } from '../../shared/execution-file-evidence'
import type { ExecutionFileEvidenceSummary } from '../../shared/execution-file-evidence'
import type { ImmutableInputAuthority } from '../immutable-input-authority'
import type { ArtifactProducerInputScope } from '../managed-file-versions/read-port'
import { getNotebookSessionRoot, NotebookRunRepository } from '../notebook/repository'
import {
  unavailableNotebookDependencyProjection,
  type NotebookDependencyAnalyzer
} from '@aipoch/notebook-analysis'
import {
  sealArtifactProvenanceGraph,
  type ArtifactProvenanceComputeActivityInput,
  type ArtifactProvenanceNotebookActivityInput
} from './artifact-provenance-graph'
import {
  canonicalJson,
  isCanonicalJsonValue,
  sha256,
  type CanonicalJson
} from './provenance-canonical'
import {
  buildBoundedExecutionSnapshot,
  environmentEvidence,
  inputEvidence,
  resolveRunEnvironmentCapture
} from './provenance-execution-evidence'
import { sealArtifactAnalysisRevision } from './provenance-analysis-revision'
import { digestFileWithinBudget } from '../bounded-file-io'
import { verifyImportedSource } from './pending-file-transaction'
import type { PreparedMirror } from './provenance-storage'
import {
  createCaptureEvidenceReaderFactory,
  type GraphEvidenceReader
} from './execution-evidence-log'

// Hash the exact buffer that will be written once the allocation succeeds.
const prepareMirror = (json: string): PreparedMirror => {
  const bytes = Buffer.from(json, 'utf8')
  return { json, bytes, checksum: sha256(bytes) }
}

const CONNECTOR_ARGUMENTS_MAX_BYTES = 64 * 1024
// Image prompts allow 32,000 characters; JSON escaping can require six bytes per character.
const connectorArgumentsLimit = (connectorId: string): number =>
  connectorId === 'image-model' ? 256 * 1024 : CONNECTOR_ARGUMENTS_MAX_BYTES
const CONNECTOR_IDENTITY_MAX_LENGTH = 256
const MAX_GRAPH_ACTIVITY_COUNT = 256
const MAX_GRAPH_SOURCE_BYTES = 16 * 1024 * 1024

const isConnectorProducerEvidence = (
  producer: ArtifactVersionEvidence['producer']
): producer is Extract<ArtifactVersionEvidence['producer'], { kind: 'connector' }> =>
  producer.state === 'available' && 'kind' in producer && producer.kind === 'connector'

const prepareConnectorExecution = (
  producer: AppGeneratedArtifactProducer
): {
  normalizedArguments: { [key: string]: ArtifactConnectorArgumentValue }
  argumentsChecksum: string
} => {
  const identities = [
    ['id', producer.connectorId],
    ['tool id', producer.toolId],
    ['invocation id', producer.invocationId],
    ['implementation version', producer.implementationVersion]
  ] as const
  for (const [label, value] of identities) {
    if (
      value.length === 0 ||
      value.length > CONNECTOR_IDENTITY_MAX_LENGTH ||
      Array.from(value).some((character) => {
        const codePoint = character.codePointAt(0) ?? 0
        return codePoint <= 0x1f || codePoint === 0x7f
      })
    ) {
      throw new Error(`Invalid Connector ${label}.`)
    }
  }
  if (!isCanonicalJsonValue(producer.normalizedArguments)) {
    throw new Error('Connector normalized arguments must be finite canonical JSON values.')
  }
  const serialized = canonicalJson(producer.normalizedArguments as CanonicalJson)
  if (Buffer.byteLength(serialized, 'utf8') > connectorArgumentsLimit(producer.connectorId)) {
    throw new Error('Connector normalized arguments exceed the provenance evidence limit.')
  }
  return {
    normalizedArguments: JSON.parse(serialized) as {
      [key: string]: ArtifactConnectorArgumentValue
    },
    argumentsChecksum: sha256(serialized)
  }
}

const connectorEvidenceIsValid = (evidence: ArtifactVersionEvidence): boolean => {
  const producer = evidence.producer
  const execution = evidence.connector_execution
  if (
    !isConnectorProducerEvidence(producer) ||
    !execution ||
    execution.schema_version !== 1 ||
    !isCanonicalJsonValue(execution.normalized_arguments)
  ) {
    return false
  }
  const serialized = canonicalJson(execution.normalized_arguments as CanonicalJson)
  return (
    Buffer.byteLength(serialized, 'utf8') <= connectorArgumentsLimit(producer.connector_id) &&
    sha256(serialized) === execution.arguments_checksum &&
    execution.arguments_checksum === producer.arguments_checksum
  )
}

export type AppGeneratedArtifactWriteProducer = AppGeneratedArtifactProducer & {
  inputScope?: ArtifactProducerInputScope
}

type ArtifactVersionProducerCapture =
  | {
      state: 'unavailable'
      reason: ArtifactProducerUnavailableReason
    }
  | {
      state: 'available'
      kind: 'notebook'
      notebookSessionId: string
      producerRunId: string
      producerRunIndex: number
      associationMethod: 'agent-declared-and-session-validated' | 'server-inferred-file-observation'
      kernelKind: NotebookRunRecord['kernelKind']
      environmentName?: string
      reproductionCode: string
      execution: PreparedMirror
      inputFiles: NotebookRunInputFile[]
      environmentCapture: NotebookRunEnvironmentCapture
      environmentManifest?: NotebookEnvironmentManifest
      environmentManifestChecksum?: string
      computeExecutions: ArtifactComputeExecutionEvidence[]
    }
  | {
      state: 'available'
      kind: 'connector'
      connectorId: string
      toolId: string
      invocationId: string
      implementationVersion: string
      normalizedArguments: AppGeneratedArtifactProducer['normalizedArguments']
      argumentsChecksum: string
      inputFiles: NotebookRunInputFile[]
    }
type PreparedArtifactVersionPersistence = {
  notebookSessionId?: string
  producerRunId?: string
  producerRunIndex?: number
  evidence: PreparedMirror
  execution?: PreparedMirror
  inputs?: Prisma.ArtifactVersionUncheckedCreateInput['inputs']
}
type ArtifactProvenanceProducerCaptureOptions = {
  inputAuthority: Pick<ImmutableInputAuthority, 'validateVersion'>
  notebookRepository: Pick<NotebookRunRepository, 'readSessionDocuments'> &
    Partial<Pick<NotebookRunRepository, 'readSessionRun' | 'hydrateRunEnvironment'>>
  storageRoot: string
  createId: () => string
  dependencyAnalyzer?: Pick<NotebookDependencyAnalyzer, 'project'>
  computeJobReader?: {
    findByProducer(
      projectId: string,
      sessionId: string,
      producerRunId: string,
      source?: {
        observation: SourceFileObservation
        checksum: string
        findMatches: GraphEvidenceReader['findMatches']
      }
    ): Promise<{
      ownerCount: number
      activities: Array<{
        evidence: ArtifactComputeExecutionEvidence
        fileEvidence?: ExecutionFileEvidenceSummary
      }>
      omittedActivityCount: number
    }>
  }
}
type ArtifactVersionTargetCapture = {
  versionId: string
  filename: string
  checksum: string
  sizeBytes: number
}
type PrepareVersionPersistenceInput = {
  request: CreateArtifactVersionRequest
  producer: ArtifactVersionProducerCapture
  artifactId: string
  versionId: string
  versionNumber: number
  checksum: string
  sizeBytes: number
  createdAt: Date
}
type ProducerScope = {
  rootFrameId: string
  agentFrameId: string
  activeRuntimeSegmentId: string
  activePromptMessageId: string
  eligibleBranchIds: ReadonlySet<string>
  eligibleMessageIds: ReadonlySet<string>
}

type SourceFileObservation = NonNullable<CreateArtifactVersionRequest['sourceFileObservation']>
type SourceFileObservationAssessment = {
  notebookSessionOwned: boolean
  verified?: SourceFileObservation
}

const isStrictDescendant = (root: string, candidate: string): boolean => {
  const nested = relative(root, candidate)
  return nested !== '' && nested !== '..' && !nested.startsWith(`..${sep}`) && !isAbsolute(nested)
}

const canonicalPath = async (path: string): Promise<string> =>
  realpath(resolve(path)).catch(() => resolve(path))

// Resolve repeated working paths once per comparison, not across ownership
// checks or across the intervening evidence reads.
const createPathResolver = (): ((path: string) => Promise<string>) => {
  const paths = new Map<string, Promise<string>>()
  return (path) => {
    let pending = paths.get(path)
    if (!pending) {
      pending = canonicalPath(path)
      paths.set(path, pending)
    }
    return pending
  }
}

const producerScopeMismatch = (
  run: NotebookRunRecord,
  scope: ProducerScope
): keyof NotebookRunRecord | null => {
  if (run.rootFrameId !== scope.rootFrameId) return 'rootFrameId'
  if (run.agentFrameId !== scope.agentFrameId) return 'agentFrameId'
  if (!run.messageBranchId || !scope.eligibleBranchIds.has(run.messageBranchId))
    return 'messageBranchId'
  if (!run.promptMessageId || !scope.eligibleMessageIds.has(run.promptMessageId))
    return 'promptMessageId'
  return run.promptMessageId === scope.activePromptMessageId &&
    run.runtimeSegmentId !== scope.activeRuntimeSegmentId
    ? 'runtimeSegmentId'
    : null
}

class ArtifactProvenanceProducerCapture {
  private readonly createEvidenceReader: () => GraphEvidenceReader

  constructor(private readonly options: ArtifactProvenanceProducerCaptureOptions) {
    this.createEvidenceReader = createCaptureEvidenceReaderFactory(
      options.storageRoot,
      MAX_GRAPH_SOURCE_BYTES
    )
  }

  async captureProducer(
    request: CreateArtifactVersionRequest,
    createdAt: Date,
    target: ArtifactVersionTargetCapture,
    appGeneratedProducer?: AppGeneratedArtifactWriteProducer
  ): Promise<ArtifactVersionProducerCapture> {
    if (
      request.imageTaskId &&
      (request.imageTaskId !== request.artifactRunId ||
        request.promptMessageId !== null ||
        request.runtimeSegmentId !== null ||
        appGeneratedProducer?.connectorId !== 'image-model')
    )
      throw new Error('Invalid image task provenance context.')
    if (appGeneratedProducer) {
      const execution = prepareConnectorExecution(appGeneratedProducer)
      const inputFiles = appGeneratedProducer.inputFiles ?? []
      await this.validateInputReferences(
        request.projectId,
        inputFiles,
        'Connector',
        appGeneratedProducer.inputScope
      )
      return {
        state: 'available',
        kind: 'connector',
        connectorId: appGeneratedProducer.connectorId,
        toolId: appGeneratedProducer.toolId,
        invocationId: appGeneratedProducer.invocationId,
        implementationVersion: appGeneratedProducer.implementationVersion,
        normalizedArguments: execution.normalizedArguments,
        argumentsChecksum: execution.argumentsChecksum,
        inputFiles
      }
    }
    if (!request.promptMessageId || !request.runtimeSegmentId)
      throw new Error('Conversation provenance requires a prompt and runtime segment.')
    if (request.producerRunId && !request.notebookSessionId) {
      throw new Error('producerRunId requires notebookSessionId in the active Artifact run.')
    }
    // Agent-declared local files require an app observation; inline bytes use the durable checks below.
    if (
      request.producerRunId &&
      !request.sourceFileObservation &&
      request.sourceKind !== 'inline'
    ) {
      throw new Error(`Notebook producer source observation is required: ${request.producerRunId}`)
    }
    if (!request.notebookSessionId) {
      return { state: 'unavailable', reason: 'producer-not-supplied' }
    }
    if (!request.producerRunId && !request.sourceFileObservation) {
      return { state: 'unavailable', reason: 'producer-not-supplied' }
    }

    const documents = await this.options.notebookRepository.readSessionDocuments(
      request.projectId,
      request.notebookSessionId
    )
    let document =
      (request.producerRunId
        ? documents.find((candidate) =>
            candidate.runs.some((run) => run.runId === request.producerRunId)
          )
        : documents.find((candidate) =>
            candidate.runs.some((run) => run.agentFrameId === request.agentFrameId)
          )) ??
      documents[0] ??
      null
    const sourceFileAssessment = request.sourceFileObservation
      ? await this.assessSourceFileObservation(
          document,
          request.sourceFileObservation,
          target.checksum,
          getNotebookSessionRoot(
            this.options.storageRoot,
            request.projectId,
            request.notebookSessionId
          )
        )
      : undefined
    const sourceFileObservation = sourceFileAssessment?.verified
    if (request.sourceFileObservation && !sourceFileObservation) {
      if (request.producerRunId) {
        throw new Error(`Notebook producer source could not be verified: ${request.producerRunId}`)
      }
      if (sourceFileAssessment?.notebookSessionOwned) {
        throw new Error('Notebook source observation could not be verified.')
      }
      return { state: 'unavailable', reason: 'producer-source-unverifiable' }
    }
    const eligibleBranchIds = new Set(
      request.messageBranchAncestry?.length
        ? request.messageBranchAncestry
        : [request.messageBranchId]
    )
    if (!eligibleBranchIds.has(request.messageBranchId)) {
      throw new Error('Artifact Branch ancestry does not contain the active Branch.')
    }
    const eligibleMessageIds = new Set(
      request.messageAncestry?.length ? request.messageAncestry : [request.promptMessageId]
    )
    if (!eligibleMessageIds.has(request.promptMessageId)) {
      throw new Error('Artifact Message ancestry does not contain the producer prompt.')
    }
    const scope: ProducerScope = {
      rootFrameId: request.rootFrameId,
      agentFrameId: request.agentFrameId,
      activeRuntimeSegmentId: request.runtimeSegmentId,
      activePromptMessageId: request.promptMessageId,
      eligibleBranchIds,
      eligibleMessageIds
    }
    const inferredProducerRunId = request.producerRunId
      ? undefined
      : await this.inferProducerRunId(document, sourceFileObservation, scope)
    const producerRunId = request.producerRunId ?? inferredProducerRunId
    if (!producerRunId) {
      if (sourceFileAssessment?.notebookSessionOwned) {
        throw new Error(
          'Notebook source must have exactly one eligible Run owner. For a harvested Compute output, pass producerRunId from attachJob(jobId).result().producer_run_id.'
        )
      }
      return {
        state: 'unavailable',
        reason: request.sourceFileObservation
          ? 'producer-source-unverifiable'
          : 'producer-not-supplied'
      }
    }
    const producerRunIndex = document?.runs.findIndex((run) => run.runId === producerRunId) ?? -1
    const producerRun = producerRunIndex >= 0 ? document?.runs[producerRunIndex] : undefined

    if (!document || !producerRun || producerRunIndex < 0) {
      throw new Error(`Notebook producer run not found: ${producerRunId}`)
    }
    const { notebookRepository } = this.options
    // Re-read in-flight producers and let the repository resolve duplicate IDs
    // in older histories using its usual lane and index order.
    const reuseProducer =
      producerRun.status === 'completed' &&
      !documents.some((candidate) =>
        candidate.runs.some((run) => run !== producerRun && run.runId === producerRunId)
      )
    const hydratedProducerRun =
      reuseProducer && notebookRepository.hydrateRunEnvironment
        ? await notebookRepository.hydrateRunEnvironment(producerRun)
        : await notebookRepository.readSessionRun?.(
            request.projectId,
            request.notebookSessionId,
            producerRunId
          )
    if (hydratedProducerRun && hydratedProducerRun !== producerRun) {
      document = {
        ...document,
        runs: document.runs.map((run) => (run.runId === producerRunId ? hydratedProducerRun : run))
      }
    }
    const selectedProducerRun = hydratedProducerRun ?? producerRun
    const scopeMismatch = producerScopeMismatch(selectedProducerRun, scope)
    if (scopeMismatch) {
      if (scopeMismatch === 'agentFrameId') {
        throw new Error(
          'Notebook producer run belongs to a different agent frame. Have the producing agent publish it directly, or reference an already completed Artifact Version.'
        )
      }
      throw new Error(
        `Notebook producer run does not belong to the active Artifact ${scopeMismatch}: ${producerRunId}`
      )
    }
    const graphReader = this.createEvidenceReader()
    const source =
      request.producerRunId && sourceFileObservation
        ? {
            observation: sourceFileObservation,
            checksum: target.checksum,
            findMatches: graphReader.findMatches
          }
        : undefined
    const observedOwners = source
      ? await this.findObservedWorkingFileRunIds(document, source.observation, scope)
      : undefined
    const computeResult = (await this.options.computeJobReader?.findByProducer(
      request.projectId,
      request.notebookSessionId,
      producerRunId,
      source
    )) ?? { ownerCount: 0, activities: [], omittedActivityCount: 0 }
    if (observedOwners && request.producerRunId) {
      if (observedOwners.length > 0 && !observedOwners.includes(request.producerRunId)) {
        throw new Error(
          `Declared producer source belongs to another Notebook run: ${observedOwners.join(', ')}`
        )
      }
      if (observedOwners.length + computeResult.ownerCount !== 1) {
        throw new Error(
          `Producer source must have exactly one Run owner: ${request.producerRunId}. ` +
            'For a harvested Compute output, pass producerRunId from attachJob(jobId).result().producer_run_id.'
        )
      }
    }

    const eligibleRuns = document.runs
      .slice(0, producerRunIndex + 1)
      .map((run, runIndex) => ({ run, runIndex }))
      .filter(({ run }) => producerScopeMismatch(run, scope) === null)
    const graphRuns = eligibleRuns.slice(-MAX_GRAPH_ACTIVITY_COUNT)
    // Spend the graph byte budget on the producer, then Compute jobs, then
    // earlier Notebook activities in reverse order, once per run ID.
    const sources: Array<ExecutionFileEvidenceSummary | undefined> = []
    const runSlots = new Map<string, number>()
    const includeRun = (run: NotebookRunRecord): void => {
      if (runSlots.has(run.runId)) return
      runSlots.set(run.runId, sources.length)
      sources.push(run.fileEvidence)
    }
    const producerGraphRun = graphRuns.find((eligible) => eligible.run.runId === producerRunId)
    if (producerGraphRun) includeRun(producerGraphRun.run)
    const computeStart = sources.length
    for (const compute of computeResult.activities) sources.push(compute.fileEvidence)
    for (const { run } of [...graphRuns].reverse()) includeRun(run)
    const evidence = await graphReader.readBatch(
      sources.map((source) =>
        hasImmutableExecutionFileEvidenceReference(source) ? source : undefined
      )
    )
    const computeGraphActivities: ArtifactProvenanceComputeActivityInput[] =
      computeResult.activities.map((compute, ordinal) => ({
        activityId: compute.evidence.activity_id,
        parentActivityId: producerRunId,
        ordinal,
        fileEvidence: compute.fileEvidence,
        evidenceJson: evidence[computeStart + ordinal]
      }))
    const notebookGraphActivities: ArtifactProvenanceNotebookActivityInput[] = graphRuns.map(
      (eligible) => ({
        ...eligible,
        evidenceJson: evidence[runSlots.get(eligible.run.runId)!]
      })
    )
    const sourceGenerationId = sourceFileObservation
      ? await this.findSourceGenerationId(
          selectedProducerRun,
          sourceFileObservation,
          target.checksum
        )
      : undefined
    const notebookDependencies = await this.options.dependencyAnalyzer
      ?.project({
        projectId: request.projectId,
        sessionId: request.notebookSessionId,
        throughRunId: producerRunId
      })
      .catch(() => undefined)
    const provenanceGraph = sealArtifactProvenanceGraph({
      target: {
        ...target,
        producerRunId,
        ...(sourceGenerationId ? { sourceGenerationId } : {})
      },
      notebookActivities: notebookGraphActivities,
      computeActivities: computeGraphActivities,
      notebookDependencies:
        notebookDependencies ??
        unavailableNotebookDependencyProjection(graphRuns.map(({ run }) => run)),
      omittedLeadingActivityCount:
        eligibleRuns.length - graphRuns.length + computeResult.omittedActivityCount
    })
    const executionSnapshot = buildBoundedExecutionSnapshot(
      {
        schemaVersion: 2,
        rootFrameId: request.rootFrameId,
        agentFrameId: request.agentFrameId,
        messageBranchId: request.messageBranchId,
        terminalPromptMessageId: request.promptMessageId,
        producerRunId,
        producerRunIndex,
        createdAt: createdAt.toISOString(),
        provenanceGraph,
        analysisRevision: sealArtifactAnalysisRevision(
          provenanceGraph,
          notebookDependencies !== undefined
        )
      },
      eligibleRuns
    )
    const inputFiles = executionSnapshot.inputFiles
    await this.validateInputReferences(request.projectId, inputFiles)
    const executionJson = canonicalJson(executionSnapshot as unknown as CanonicalJson)
    const environment = resolveRunEnvironmentCapture(selectedProducerRun)
    const computeExecutions = computeResult.activities.map((compute) => compute.evidence)

    return {
      state: 'available',
      kind: 'notebook',
      notebookSessionId: request.notebookSessionId,
      producerRunId,
      producerRunIndex,
      associationMethod: request.producerRunId
        ? 'agent-declared-and-session-validated'
        : 'server-inferred-file-observation',
      kernelKind: selectedProducerRun.kernelKind,
      environmentName: executionSnapshot.runs.find((run) => run.runId === producerRunId)
        ?.environmentName,
      reproductionCode: selectedProducerRun.script,
      execution: prepareMirror(executionJson),
      inputFiles,
      environmentCapture: environment.capture,
      computeExecutions: computeExecutions.slice(0, 100),
      ...(environment.manifest && environment.checksum
        ? {
            environmentManifest: environment.manifest,
            environmentManifestChecksum: environment.checksum
          }
        : {})
    }
  }

  prepareVersionPersistence({
    request,
    producer,
    artifactId,
    versionId,
    versionNumber,
    checksum,
    sizeBytes,
    createdAt
  }: PrepareVersionPersistenceInput): PreparedArtifactVersionPersistence {
    const notebookProducer = producer.state === 'available' && producer.kind === 'notebook'
    const connectorProducer = producer.state === 'available' && producer.kind === 'connector'
    const producerInputs = producer.state === 'available' ? producer.inputFiles : []
    const evidence: ArtifactVersionEvidence = {
      app_session_id: request.appSessionId,
      artifact_id: artifactId,
      checksum,
      ...(request.contentType ? { content_type: request.contentType } : {}),
      conversation: {
        agent_frame_id: request.agentFrameId,
        message_branch_id: request.messageBranchId,
        prompt_message_id: request.promptMessageId ?? undefined,
        root_frame_id: request.rootFrameId,
        runtime_segment_id: request.runtimeSegmentId ?? undefined
      },
      ...(request.imageTaskId ? { image_task_id: request.imageTaskId } : {}),
      created_at: createdAt.toISOString(),
      environment_status:
        producer.state !== 'available'
          ? { reason: producer.reason, state: 'unavailable' }
          : connectorProducer
            ? { reason: 'environment-not-supported', state: 'unavailable' }
            : producer.environmentCapture.state === 'unavailable'
              ? { reason: producer.environmentCapture.reason, state: 'unavailable' }
              : { state: producer.environmentCapture.state },
      ...(notebookProducer && producer.environmentManifest && producer.environmentManifestChecksum
        ? {
            environment: environmentEvidence(
              producer.environmentManifest,
              producer.environmentManifestChecksum
            )
          }
        : {}),
      execution_status:
        producer.state !== 'available'
          ? { reason: producer.reason, state: 'unavailable' }
          : connectorProducer
            ? { state: 'partial' }
            : { state: 'available' },
      ...(producer.state === 'available'
        ? notebookProducer
          ? {
              execution_snapshot_checksum: producer.execution.checksum,
              reproduction_code: producer.reproductionCode
            }
          : {
              connector_execution: {
                schema_version: 1,
                normalized_arguments: producer.normalizedArguments,
                arguments_checksum: producer.argumentsChecksum
              }
            }
        : {}),
      ...(notebookProducer && producer.computeExecutions.length > 0
        ? { compute_executions: producer.computeExecutions }
        : {}),
      filename: request.filename,
      inputs: producerInputs.map((input, ordinal) => inputEvidence(input, ordinal)),
      is_user_upload: false,
      ...(request.agentName ? { agent_name: request.agentName } : {}),
      producer:
        producer.state === 'unavailable'
          ? { reason: producer.reason, state: 'unavailable' }
          : producer.kind === 'notebook'
            ? {
                association_method: producer.associationMethod,
                kernel_kind: producer.kernelKind,
                notebook_session_id: producer.notebookSessionId,
                producer_run_id: producer.producerRunId,
                run_index: producer.producerRunIndex,
                ...(producer.environmentCapture.state !== 'unavailable'
                  ? {
                      environment_manifest_checksum: producer.environmentCapture.manifestChecksum
                    }
                  : {}),
                state: 'available'
              }
            : {
                state: 'available',
                kind: 'connector',
                connector_id: producer.connectorId,
                tool_id: producer.toolId,
                invocation_id: producer.invocationId,
                implementation_version: producer.implementationVersion,
                arguments_checksum: producer.argumentsChecksum,
                association_method: 'app-owned-handler'
              },
      project_id: request.projectId,
      schema_version: 1,
      size_bytes: sizeBytes,
      version_id: versionId,
      version_number: versionNumber
    }
    const evidenceJson = canonicalJson(evidence as unknown as CanonicalJson)
    return {
      notebookSessionId: notebookProducer ? producer.notebookSessionId : undefined,
      producerRunId: notebookProducer ? producer.producerRunId : undefined,
      producerRunIndex: notebookProducer ? producer.producerRunIndex : undefined,
      evidence: prepareMirror(evidenceJson),
      execution: notebookProducer ? producer.execution : undefined,
      ...(producerInputs.length > 0
        ? {
            inputs: {
              create: producerInputs.map((input, ordinal) => ({
                id: this.options.createId(),
                ordinal,
                inputFileVersionId: input.inputFileVersionId,
                sourceKind: input.sourceKind,
                sourceFileId: input.sourceFileId,
                ...(input.sourceKind === 'artifact-version'
                  ? { sourceArtifactVersionId: input.inputFileVersionId }
                  : { sourceUploadVersionId: input.inputFileVersionId }),
                sourceVersionNumber: input.sourceVersionNumber,
                sourceCreatedAt: input.sourceCreatedAt
                  ? new Date(input.sourceCreatedAt)
                  : undefined,
                sourceProjectId: input.sourceProjectId,
                sourceSessionId: input.sourceSessionId,
                filename: input.filename,
                contentType: input.contentType,
                sizeBytes: BigInt(input.sizeBytes),
                checksum: input.checksum,
                storageKey: input.storageKey,
                strongestAssociation: input.association
              }))
            }
          }
        : {})
    }
  }

  private async inferProducerRunId(
    document: Awaited<ReturnType<NotebookRunRepository['findExisting']>>,
    observation: CreateArtifactVersionRequest['sourceFileObservation'],
    scope: ProducerScope
  ): Promise<string | undefined> {
    if (!document || !observation) return undefined
    const matches = await this.findObservedWorkingFileRunIds(document, observation, scope)
    return matches.length === 1 ? matches[0] : undefined
  }

  private async findSourceGenerationId(
    run: NotebookRunRecord,
    observation: SourceFileObservation,
    artifactChecksum: string
  ): Promise<string | undefined> {
    const candidates = run.workingFiles.filter(
      (file) =>
        file.createdByRunId === run.runId &&
        file.generationId &&
        file.checksum === artifactChecksum &&
        file.size === observation.sizeBytes
    )
    if (!candidates.length) return undefined
    // Another path may alias the same file with a conflicting generation.
    if (candidates.length === 1 && candidates[0].path === observation.path)
      return candidates[0].generationId

    const resolvePath = createPathResolver()
    const matches = (
      await Promise.all(
        candidates.map(async (file) =>
          (await resolvePath(file.path)) === (await resolvePath(observation.path))
            ? file.generationId
            : undefined
        )
      )
    ).filter((generationId): generationId is string => generationId !== undefined)
    return new Set(matches).size === 1 ? matches[0] : undefined
  }

  // Main re-observes the untrusted RPC path under durable roots and proves its bytes match the
  // immutable Artifact content before the hint participates in producer attribution.
  private async assessSourceFileObservation(
    document: Awaited<ReturnType<NotebookRunRepository['findExisting']>>,
    observation: SourceFileObservation,
    artifactChecksum: string,
    notebookSessionRoot: string
  ): Promise<SourceFileObservationAssessment> {
    const observedPath = await canonicalPath(observation.path)
    const assessment = {
      notebookSessionOwned: isStrictDescendant(
        await canonicalPath(notebookSessionRoot),
        observedPath
      )
    }
    if (
      !Number.isFinite(observation.sizeBytes) ||
      observation.sizeBytes < 0 ||
      !Number.isFinite(observation.mtimeMs) ||
      observation.mtimeMs < 0
    ) {
      return assessment
    }
    if (
      !assessment.notebookSessionOwned &&
      (!document || !isStrictDescendant(await canonicalPath(document.workspaceCwd), observedPath))
    ) {
      return assessment
    }
    // A matching import already checked the current file identity, size and
    // nanosecond timestamps. Only unproven sources need a separate stat.
    const verified = await verifyImportedSource(observation, observedPath, artifactChecksum)
    if (verified) return { ...assessment, verified }
    const before = await stat(observedPath).catch(() => undefined)
    if (
      !before?.isFile() ||
      before.size !== observation.sizeBytes ||
      before.mtimeMs !== observation.mtimeMs
    ) {
      return assessment
    }
    const digest = await digestFileWithinBudget(
      observedPath,
      observation.sizeBytes,
      undefined,
      before.size
    ).catch(() => undefined)
    const after = await stat(observedPath).catch(() => undefined)
    if (
      digest?.checksum !== artifactChecksum ||
      !after?.isFile() ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      digest.sizeBytes !== before.size
    ) {
      return assessment
    }
    return {
      ...assessment,
      verified: { path: observedPath, sizeBytes: after.size, mtimeMs: after.mtimeMs }
    }
  }

  private async findObservedWorkingFileRunIds(
    document: NonNullable<Awaited<ReturnType<NotebookRunRepository['findExisting']>>>,
    observation: SourceFileObservation,
    scope: ProducerScope
  ): Promise<string[]> {
    if (
      !Number.isFinite(observation.sizeBytes) ||
      observation.sizeBytes < 0 ||
      !Number.isFinite(observation.mtimeMs) ||
      observation.mtimeMs < 0
    ) {
      return []
    }

    const resolvePath = createPathResolver()
    let observedPath: string | undefined
    const matchAlias = async (
      runId: string,
      sourcePath: string,
      files: NotebookRunRecord['workingFiles']
    ): Promise<string | undefined> => {
      for (const file of files) {
        if ((await resolvePath(file.path)) === sourcePath) return runId
      }
      return undefined
    }
    const matches: (string | Promise<string | undefined>)[] = []
    for (const run of document.runs) {
      if (producerScopeMismatch(run, scope) !== null) continue
      const candidates = run.workingFiles.filter(
        (file) =>
          file.createdByRunId === run.runId &&
          file.size === observation.sizeBytes &&
          file.mtimeMs === observation.mtimeMs
      )
      if (!candidates.length) continue
      // A harvested output may have no Notebook working-file candidates.
      if (!observedPath) {
        observedPath = await resolvePath(observation.path)
        if (
          !isStrictDescendant(await resolvePath(document.notebookSessionRoot), observedPath) &&
          !isStrictDescendant(await resolvePath(document.workspaceCwd), observedPath)
        )
          return []
      }
      matches.push(
        candidates.some((file) => file.path === observation.path)
          ? run.runId
          : matchAlias(run.runId, observedPath, candidates)
      )
    }

    // mtime is diagnostic context, not a causal execution receipt. Only a WorkingFile observation
    // attributed to one run may promote an omitted declaration to available producer evidence.
    const owners = (await Promise.all(matches)).filter((id): id is string => id !== undefined)
    return [...new Set(owners)]
  }

  private async validateInputReferences(
    projectId: string,
    inputs: NotebookRunInputFile[],
    producerLabel = 'Notebook',
    inputScope?: ArtifactProducerInputScope
  ): Promise<void> {
    for (const input of inputs) {
      const validation = await this.options.inputAuthority.validateVersion(
        projectId,
        input,
        inputScope
      )
      if (validation.state === 'project-mismatch') {
        throw new Error(
          `${producerLabel} input belongs to another Project: ${input.inputFileVersionId}`
        )
      }
      if (validation.state !== 'available') {
        const label = input.sourceKind === 'upload-version' ? 'Upload' : 'Artifact'
        throw new Error(
          `${producerLabel} ${label} input identity is corrupt: ${input.inputFileVersionId}`
        )
      }
    }
  }
}

export { ArtifactProvenanceProducerCapture, connectorEvidenceIsValid, isConnectorProducerEvidence }
export type { ArtifactVersionProducerCapture, PreparedArtifactVersionPersistence }
