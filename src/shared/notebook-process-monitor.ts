import type { NotebookStopFailure } from './notebook-execution-error'

export type NotebookCellPreview = { code: string; truncated: boolean }

export function createNotebookCellPreview(code: string): NotebookCellPreview {
  const limit = 32_000
  return { code: code.slice(0, limit), truncated: code.length > limit }
}

// Observations of resources owned by this backend, never arbitrary OS PIDs.
export type NotebookProcessStatus = 'running' | 'idle' | 'cleaning' | 'cleanup-failed'

export type NotebookProcessObservation = {
  id: string
  projectId: string
  sessionId: string
  lane: string
  kind: 'python' | 'r' | 'repl' | 'shell'
  environment?: string
  status: NotebookProcessStatus
  stopFailure?: NotebookStopFailure
  startedAt: number
  pid?: number
  canForceClose?: boolean
  hasLastCell?: boolean
  lastCell?: NotebookCellPreview
  memoryBytes?: number
  cpuCores?: number
  processes: Array<{
    pid: number
    parentPid: number
    command: string
    memoryBytes?: number
    cpuCores?: number
  }>
}

export type NotebookProcessMonitorSnapshot = {
  sampledAt: number
  host: {
    hostname: string
    platform: string
    cpuCount: number
    cpuPercent?: number
    memoryTotalBytes: number
    memoryUsedBytes: number
    memoryCommittedBytes?: number
    memoryCommitLimitBytes?: number
    uptimeSeconds: number
  }
  processMetricsAvailable: boolean
  // Local discovery only. Project resource reads still enforce Session availability.
  resourceProjectIds?: string[]
  instances: NotebookProcessObservation[]
  stoppedSourceIds?: string[]
}

export type ManualKernelTermination = {
  id: string
  instanceId: string
  projectId: string
  sessionId: string
  kind:
    | NotebookProcessObservation['kind']
    | 'operation'
    | 'installer'
    | 'reproduction'
    | 'batch'
    | 'kernel'
  operationId?: string
  pid?: number
  requestedAt: number
  comment: string
  status: 'requested' | 'stopped' | 'cleanup-failed'
}

export type NotebookProcessMonitorRequest = {
  sourceIds?: string[]
  stopScope?: { projectId: string; sessionId: string }
}

export type TerminateNotebookProcessRequest = (
  { id: string; notebookCleanupId?: string } | { ids: string[] }
) & {
  projectId: string
  sessionId: string
  comment?: string
  force?: boolean
}
