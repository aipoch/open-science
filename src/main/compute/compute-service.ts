import {
  externalComputeMode,
  type ExternalComputeMode,
  type KubernetesTarget,
  type HostedTarget,
  type RayTarget,
  type ModalTarget,
  type ExternalComputeTarget
} from '../../shared/compute'
import type {
  ComputeExecutionMode,
  ComputeHost,
  ComputeHostDetails,
  DetailsAuthor,
  ProbeResult,
  RetryComputeJobHarvestRequest,
  SubmitJobResult
} from '@aipoch/compute'
import { createJobCancellation } from '@aipoch/compute/node'
import type { ComputeJob, ExecResult, JobResult } from '../../shared/compute'
import type { SaveComputeHostRequest } from '../../shared/compute'

import type { ConcurrencyManager, ScpRunner, SessionStatus, SshRunner } from '@aipoch/compute/node'
import {
  ComputeJobCancellationOwner,
  createComputeExecution,
  type ComputeExecution
} from '@aipoch/compute/node'
import { createLogger, errorLogFields } from '@aipoch/diagnostics/node'
import type { DirListing, DownloadDest, LocalFile } from '../../shared/remote-fs'
import { cleanupComputeJobFileEvidence } from '../notebook/working-file-observer'
import {
  createSshConfigCompatibilityBroker,
  projectComputeCredentialStatus
} from './authentication-runtime'
import type { ComputeApprovalBroker } from './compute-approval-broker'
import { ComputeHostProfileOwner } from './compute-host-profile-owner'
import type { ComputeJobOperationRepository } from './compute-job-operation-repository'
import {
  ComputeJobWorkflowOwner,
  type ArtifactResolver,
  type ComputeJobReadScope,
  type RawInputSpec
} from './compute-job-workflow-owner'
import { ComputeRemoteOperationOwner } from './compute-remote-operation-owner'
import type { ComputeConnectionBroker } from './connection-broker'
import type { CredentialVault } from './credential-vault'
import type { ComputeJobRepository } from './job-repository'
import type { ComputeHostRepository } from './repository'
import { SessionCacheOwner } from './session-cache-owner'

const log = createLogger('compute')

export type ComputeServiceDependencies = Readonly<{
  execution?: ComputeExecution
  admitSessionWork?: (projectId: string, sessionId: string) => () => void
  runner: SshRunner
  repository: ComputeHostRepository
  approvalBroker?: ComputeApprovalBroker
  scpRunner?: ScpRunner
  overrideDownloadsDir?: string
  jobRepository?: ComputeJobRepository
  operationRepository?: ComputeJobOperationRepository
  onJobUpdated?: (job: ComputeJob) => void
  artifactResolver?: ArtifactResolver
  storageRoot?: string
  sessionCacheOwner?: SessionCacheOwner
  concurrencyManager?: ConcurrencyManager
  connectionBroker?: ComputeConnectionBroker
  credentialVault?: Pick<CredentialVault, 'credentialStatus'>
}>

// Stable facade composed from private host-profile, remote-operation and job workflows.
export class ComputeService {
  readonly execution: ComputeExecution
  private readonly hostProfiles: ComputeHostProfileOwner
  private readonly remoteOperations: ComputeRemoteOperationOwner
  private readonly jobWorkflow: ComputeJobWorkflowOwner
  private readonly jobCancellation?: ComputeJobCancellationOwner
  private readonly repository: ComputeHostRepository
  private readonly concurrencyManager?: ConcurrencyManager
  private readonly credentialVault?: Pick<CredentialVault, 'credentialStatus'>
  private readonly storageRoot?: string
  private cancellationWake?: () => void
  private jobPollerWake?: () => void

  constructor(private readonly dependencies: ComputeServiceDependencies) {
    const {
      runner,
      repository,
      approvalBroker,
      scpRunner,
      overrideDownloadsDir,
      jobRepository,
      operationRepository,
      onJobUpdated,
      artifactResolver,
      storageRoot,
      sessionCacheOwner,
      concurrencyManager,
      connectionBroker,
      credentialVault
    } = dependencies
    this.execution = dependencies.execution ?? createComputeExecution()
    this.repository = repository
    this.concurrencyManager = concurrencyManager
    this.credentialVault = credentialVault
    this.storageRoot = storageRoot
    const effectiveConnectionBroker =
      connectionBroker ?? createSshConfigCompatibilityBroker(repository, runner, scpRunner)
    this.hostProfiles = new ComputeHostProfileOwner(effectiveConnectionBroker, repository)
    this.remoteOperations = new ComputeRemoteOperationOwner(
      effectiveConnectionBroker,
      repository,
      approvalBroker,
      overrideDownloadsDir,
      sessionCacheOwner ?? (storageRoot ? new SessionCacheOwner(storageRoot) : undefined)
    )
    this.jobWorkflow = new ComputeJobWorkflowOwner(
      effectiveConnectionBroker,
      repository,
      approvalBroker,
      jobRepository,
      onJobUpdated,
      artifactResolver,
      storageRoot,
      concurrencyManager,
      undefined,
      this.execution,
      (mode) => this.wakeExternalJobs(mode)
    )
    this.jobCancellation =
      operationRepository && jobRepository
        ? createJobCancellation(operationRepository, jobRepository)
        : undefined
  }

  bindCancellationReaper(wake: () => void): () => void {
    this.cancellationWake = wake
    return () => {
      if (this.cancellationWake === wake) this.cancellationWake = undefined
    }
  }

  bindJobPoller(wake: () => void): () => void {
    this.jobPollerWake = wake
    return () => {
      if (this.jobPollerWake === wake) this.jobPollerWake = undefined
    }
  }

  wakeJobPoller(): void {
    this.jobPollerWake?.()
  }

  private readonly externalRuntimes = new Map<
    ExternalComputeMode,
    { wake: () => Promise<void>; manualCleanup?: (job: ComputeJob) => Promise<void> }
  >()
  bindExternalJobRuntime(
    mode: ExternalComputeMode,
    wake: () => Promise<void>,
    manualCleanup?: (job: ComputeJob) => Promise<void>
  ): () => void {
    const runtime = { wake, manualCleanup }
    this.externalRuntimes.set(mode, runtime)
    return () => {
      if (this.externalRuntimes.get(mode) === runtime) this.externalRuntimes.delete(mode)
    }
  }
  async cleanStagedJob(mode: ExternalComputeMode, job: ComputeJob): Promise<void> {
    const clean = this.externalRuntimes.get(mode)?.manualCleanup
    if (!clean) throw new Error('Staged resource cleanup is unavailable.')
    await clean(job)
  }
  wakeExternalJobs(mode: ExternalComputeMode): void {
    void this.externalRuntimes
      .get(mode)
      ?.wake()
      .catch((error) =>
        log.warn('Compute reconciliation deferred to the next poll.', errorLogFields(error))
      )
  }
  async reconcileExternalJobs(mode: ExternalComputeMode): Promise<void> {
    const wake = this.externalRuntimes.get(mode)?.wake
    if (!wake) throw new Error('Compute recovery is unavailable.')
    await wake()
  }

  private harvestRetry?: (request: RetryComputeJobHarvestRequest) => Promise<void>

  bindJobHarvestRetry(
    retry: (request: RetryComputeJobHarvestRequest) => Promise<void>
  ): () => void {
    this.harvestRetry = retry
    return () => {
      if (this.harvestRetry === retry) this.harvestRetry = undefined
    }
  }

  async retryJobHarvest(request: RetryComputeJobHarvestRequest): Promise<void> {
    if (!this.harvestRetry) throw new Error('Compute recovery is unavailable.')
    await this.harvestRetry(request)
  }

  async probe(providerId: string, signal?: AbortSignal): Promise<ProbeResult> {
    return this.hostProfiles.probe(providerId, signal)
  }

  listKubernetesTargets(): Promise<KubernetesTarget[]> {
    return this.repository.listKubernetesTargets()
  }
  listHostedTargets(): Promise<HostedTarget[]> {
    return this.repository.listHostedTargets()
  }
  listRayTargets(): Promise<RayTarget[]> {
    return this.repository.listRayTargets()
  }
  listModalTargets(): Promise<ModalTarget[]> {
    return this.repository.listModalTargets()
  }
  listExternalTargets(mode: ExternalComputeMode): Promise<ExternalComputeTarget[]> {
    return this.repository.listExternalTargets(mode)
  }

  async list(): Promise<ComputeHost[]> {
    const hosts = await this.repository.list()
    const credentialVault = this.credentialVault
    if (!credentialVault) return hosts
    return Promise.all(hosts.map((host) => projectComputeCredentialStatus(host, credentialVault)))
  }

  async save(request: SaveComputeHostRequest): Promise<ComputeHost> {
    if (request.providerId) {
      const host = await this.repository.updateProfile(request.providerId, request)
      return this.credentialVault
        ? projectComputeCredentialStatus(host, this.credentialVault)
        : host
    }
    if (!request.sshAlias) throw new Error('SSH alias is required when creating a Compute Host.')
    const host = await this.repository.create({
      sshAlias: request.sshAlias,
      displayName: request.displayName,
      executionMode: request.executionMode,
      sshOverrides: {
        ...(request.user === undefined ? {} : { user: request.user }),
        ...(request.port === undefined ? {} : { port: request.port }),
        ...(request.identityFile === undefined ? {} : { identityFile: request.identityFile })
      }
    })
    return this.credentialVault ? projectComputeCredentialStatus(host, this.credentialVault) : host
  }

  async getDetails(providerId: string): Promise<ComputeHostDetails> {
    return this.hostProfiles.getDetails(providerId)
  }

  async replaceDetails(
    providerId: string,
    request: { text: string; oldText: string; author: DetailsAuthor }
  ): Promise<void> {
    return this.hostProfiles.replaceDetails(providerId, request)
  }

  async appendDetails(
    providerId: string,
    request: { text: string; author: DetailsAuthor }
  ): Promise<void> {
    return this.hostProfiles.appendDetails(providerId, request)
  }

  async setScratchRoot(providerId: string, path: string): Promise<void> {
    return this.hostProfiles.setScratchRoot(providerId, path)
  }

  async clearScratchRoot(providerId: string): Promise<void> {
    return this.hostProfiles.clearScratchRoot(providerId)
  }

  async setExecutionMode(providerId: string, executionMode: ComputeExecutionMode): Promise<void> {
    return this.repository.updateExecutionMode(providerId, executionMode)
  }

  async setConcurrencyLimit(providerId: string, limit: number): Promise<void> {
    if (this.concurrencyManager) {
      return this.concurrencyManager.setProviderLimit(providerId, limit)
    }
    return this.hostProfiles.setConcurrencyLimit(providerId, limit)
  }

  async listDir(providerId: string, path: string): Promise<DirListing> {
    return this.remoteOperations.listDir(providerId, path)
  }

  async callCommand(
    providerId: string,
    cmd: string,
    intent: string,
    loginShell = true,
    timeoutSeconds?: number,
    context?: { sessionId: string; projectId: string },
    signal?: AbortSignal
  ): Promise<ExecResult> {
    return this.remoteOperations.callCommand(
      providerId,
      cmd,
      intent,
      loginShell,
      timeoutSeconds,
      context,
      signal
    )
  }

  async download(
    providerId: string,
    remotePath: string,
    dest: DownloadDest,
    context?: { sessionId: string; projectId: string },
    signal?: AbortSignal
  ): Promise<LocalFile> {
    return this.remoteOperations.download(providerId, remotePath, dest, context, signal)
  }

  async submitJob(
    providerId: string,
    intent: string,
    command: string,
    options: {
      environment?: string
      resourceRequest?: string
      inputs?: RawInputSpec[]
      outputManifest?: string
      harvestConfig?: string
      timeoutSeconds?: number
      workspaceCwd?: string
    },
    context: { sessionId: string; projectId: string; producerRunId?: string },
    signal?: AbortSignal,
    assertTargetEnabled?: () => Promise<void>
  ): Promise<SubmitJobResult> {
    const release = this.dependencies.admitSessionWork?.(context.projectId, context.sessionId)
    try {
      const result = await this.jobWorkflow.submitJob(
        providerId,
        intent,
        command,
        options,
        context,
        signal,
        assertTargetEnabled
      )
      this.jobPollerWake?.()
      return result
    } finally {
      release?.()
    }
  }

  async getJobStatus(
    jobId: string,
    scope?: ComputeJobReadScope
  ): Promise<import('@aipoch/compute').JobStatusResult> {
    return this.jobWorkflow.getJobStatus(jobId, scope)
  }

  async getJobResult(jobId: string, scope?: ComputeJobReadScope): Promise<JobResult> {
    return this.jobWorkflow.getJobResult(jobId, scope)
  }

  async cancelJob(
    jobId: string,
    scope: ComputeJobReadScope
  ): Promise<import('@aipoch/compute').JobStatusResult> {
    if (!this.jobCancellation) {
      throw new Error('ComputeJobOperationRepository is required to call cancelJob.')
    }
    const result = await this.jobCancellation.request(jobId, scope)
    this.cancellationWake?.()
    const job = await this.jobWorkflow.getJob(jobId, scope)
    if (result.status === 'cancelled' && job.submitted_at === undefined && this.storageRoot) {
      await cleanupComputeJobFileEvidence({
        storageRoot: this.storageRoot,
        projectId: job.project_id,
        sessionId: job.session_id,
        jobId
      }).catch((error) =>
        log.warn('Queued Compute Job file-evidence cleanup deferred to startup recovery.', {
          jobId,
          ...errorLogFields(error)
        })
      )
    }
    this.handleJobUpdated(job)
    const mode = externalComputeMode(job.provider_id)
    if (mode && mode === job.execution_mode) this.wakeExternalJobs(mode)
    if (result.status === 'cancelled') {
      await this.concurrencyManager?.onJobCompleted()
    }
    return result
  }

  handleJobCancellationConfirmed = async (job: ComputeJob): Promise<void> => {
    this.handleJobUpdated(job)
    await this.concurrencyManager?.onJobCompleted()
  }

  async setSessionConcurrencyLimit(sessionId: string, limit: number): Promise<void> {
    return this.jobWorkflow.setSessionConcurrencyLimit(sessionId, limit)
  }

  async getSessionConcurrencyStatus(sessionId: string): Promise<SessionStatus> {
    return this.jobWorkflow.getSessionConcurrencyStatus(sessionId)
  }

  handleJobUpdated = (job: ComputeJob): void => {
    this.jobWorkflow.handleJobUpdated(job)
  }

  startQueueReconciliation = async (options?: { retryFailedOnly?: boolean }): Promise<void> => {
    await this.concurrencyManager?.startQueueReconciliation(options)
  }

  stopQueueReconciliation = async (): Promise<void> => {
    await this.concurrencyManager?.stopQueueReconciliation()
  }
}
