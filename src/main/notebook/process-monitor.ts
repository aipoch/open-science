import { execFile } from 'node:child_process'
import { readDurableJsonFile, writeDurableJsonFile } from '@aipoch/durable-files'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { cpus, freemem, hostname, platform, totalmem, uptime } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import type { NotebookResourceRelease } from '../../shared/notebook-resources'
import type { NotebookOwnedResource } from './owned-resources'
import type { WindowsResourceSample } from '@aipoch/process-tree-native'
import type {
  NotebookProcessMonitorSnapshot,
  NotebookProcessObservation,
  NotebookProcessStatus,
  ManualKernelTermination,
  TerminateNotebookProcessRequest
} from '../../shared/notebook-process-monitor'

export type MonitoredKernelProcess = {
  identity: object
  processKey: string
  kernelEpochId?: string
  lastCell?: NotebookProcessObservation['lastCell']
  pid?: number
  startedAt: number
  status: NotebookProcessStatus
  stopFailure?: NotebookProcessObservation['stopFailure']
  hasLiveProcess?: () => boolean
  terminate: (force?: boolean) => Promise<void>
}

export type MonitoredInterpreter = MonitoredKernelProcess & {
  projectId: string
  sessionId: string
  lane: string
  kind: NotebookProcessObservation['kind']
  environment?: string
}

type ProcessSample = NotebookProcessObservation['processes'][number] & { cpuSeconds?: number }
type ProcessSamples = {
  processes: ProcessSample[]
  windowsSystem?: WindowsResourceSample['system']
}

type StopScope = { projectId: string; sessionId: string }
const PROCESS_MONITOR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

const stopConfirmationPath = (configRoot: string | undefined, id: string): string | undefined =>
  configRoot && PROCESS_MONITOR_ID.test(id)
    ? join(configRoot, 'notebook-file-cleanup', `stopped-${id}.json`)
    : undefined

export async function confirmNotebookProcessStopped(
  configRoot: string | undefined,
  id: string,
  { projectId, sessionId }: StopScope
): Promise<void> {
  const path = stopConfirmationPath(configRoot, id)
  if (path) await writeDurableJsonFile(path, JSON.stringify({ projectId, sessionId }))
}

const run = promisify(execFile)
const nativeRequire = createRequire(import.meta.url)
const validBytes = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

type HostMemory = {
  totalBytes: number
  usedBytes: number
  committedBytes?: number
  commitLimitBytes?: number
}

async function hostMemory(windowsSystem?: WindowsResourceSample['system']): Promise<HostMemory> {
  const fallbackTotalBytes = totalmem()
  if (
    process.platform === 'win32' &&
    windowsSystem &&
    validBytes(windowsSystem.totalPhysicalBytes) &&
    validBytes(windowsSystem.availableBytes) &&
    windowsSystem.availableBytes <= windowsSystem.totalPhysicalBytes &&
    validBytes(windowsSystem.committedBytes) &&
    validBytes(windowsSystem.commitLimitBytes) &&
    windowsSystem.committedBytes <= windowsSystem.commitLimitBytes
  ) {
    return {
      totalBytes: windowsSystem.totalPhysicalBytes,
      usedBytes: windowsSystem.totalPhysicalBytes - windowsSystem.availableBytes,
      committedBytes: windowsSystem.committedBytes,
      commitLimitBytes: windowsSystem.commitLimitBytes
    }
  }
  if (process.platform === 'darwin') {
    try {
      const native = nativeRequire(
        '@aipoch/process-tree-native'
      ) as typeof import('@aipoch/process-tree-native')
      const sample = native.sampleDarwinMemoryUsage()
      if (
        sample.supported &&
        sample.complete &&
        validBytes(sample.totalBytes) &&
        sample.totalBytes > 0 &&
        validBytes(sample.usedBytes) &&
        sample.usedBytes <= sample.totalBytes
      ) {
        return { totalBytes: sample.totalBytes, usedBytes: sample.usedBytes }
      }
    } catch {
      // Fall back to the portable Node.js counters when the native sampler is unavailable.
    }
  }
  return { totalBytes: fallbackTotalBytes, usedBytes: fallbackTotalBytes - freemem() }
}

const cpuTimes = (): { idle: number; total: number } =>
  cpus().reduce(
    (sum, cpu) => ({
      idle: sum.idle + cpu.times.idle,
      total: sum.total + Object.values(cpu.times).reduce((a, b) => a + b, 0)
    }),
    { idle: 0, total: 0 }
  )

async function processSamples(): Promise<ProcessSamples> {
  if (process.platform === 'win32') {
    const native = nativeRequire(
      '@aipoch/process-tree-native'
    ) as typeof import('@aipoch/process-tree-native')
    const result = await native.sampleWindowsResources(true, [])
    if (!result.supported || !result.complete) throw new Error('Process sample is incomplete.')
    return {
      processes: result.processes.map((item) => ({
        pid: item.pid,
        parentPid: item.parentPid,
        command: '',
        memoryBytes: item.workingSetBytes
      })),
      windowsSystem: result.system
    }
  }
  const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,rss=,time=,comm='], {
    timeout: 2500,
    maxBuffer: 4 * 1024 * 1024
  })
  return {
    processes: stdout.split('\n').flatMap((line) => {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d:.-]+)\s+(.+)$/)
      return match
        ? [
            {
              pid: Number(match[1]),
              parentPid: Number(match[2]),
              memoryBytes: Number(match[3]) * 1024,
              command: basename(match[5]),
              cpuSeconds: parseProcessCpuTime(match[4])
            }
          ]
        : []
    })
  }
}

export function parseProcessCpuTime(value: string): number {
  const [days, clock] = value.includes('-') ? value.split('-') : ['0', value]
  return (
    Number(days) * 86400 + clock.split(':').reduce((total, part) => total * 60 + Number(part), 0)
  )
}

/** Samples live owners and delegates cleanup to them; PID observations are display-only. */
export class NotebookProcessMonitor {
  private readonly ids = new WeakMap<object, string>()
  private readonly stopping = new Map<string, Promise<void>>()
  private previousCpu = cpuTimes()
  private previousProcesses = new Map<string, { at: number; seconds: number }>()
  private readonly failedStops = new WeakMap<object, ManualKernelTermination>()
  private readonly terminationEvents: ManualKernelTermination[] = []

  manualTerminations(projectId: string, sessionId: string): ManualKernelTermination[] {
    return this.terminationEvents
      .filter((event) => event.projectId === projectId && event.sessionId === sessionId)
      .map((event) => ({ ...event }))
  }

  stoppedSourceIds(sourceIds: ReadonlySet<string>): string[] {
    return [
      ...new Set(
        this.terminationEvents.flatMap((event) =>
          event.status === 'stopped' && sourceIds.has(event.instanceId) ? [event.instanceId] : []
        )
      )
    ]
  }

  confirmStopped(id: string, scope: StopScope): Promise<void> {
    return confirmNotebookProcessStopped(this.configRoot, id, scope)
  }

  async wasConfirmedStopped(id: string, scope: StopScope): Promise<boolean> {
    const path = stopConfirmationPath(this.configRoot, id)
    if (!path) return false
    const record = await readDurableJsonFile(
      path,
      (contents) => {
        const value = JSON.parse(contents)
        if (typeof value?.projectId !== 'string' || typeof value.sessionId !== 'string')
          throw new Error('Invalid Notebook stop confirmation.')
        return value as StopScope
      },
      {},
      { maxBytes: 8192 }
    ).catch(() => undefined)
    return (
      record?.status === 'found' &&
      record.value.projectId === scope.projectId &&
      record.value.sessionId === scope.sessionId
    )
  }

  private addStop(
    event: Omit<ManualKernelTermination, 'id' | 'requestedAt' | 'status'>
  ): ManualKernelTermination {
    const record = {
      ...event,
      id: randomUUID(),
      requestedAt: Date.now(),
      status: 'requested' as const
    }
    this.terminationEvents.push(record)
    if (this.terminationEvents.length > 200) this.terminationEvents.shift()
    return record
  }

  recordSessionStop(
    resources: readonly NotebookOwnedResource[],
    view: NotebookResourceRelease,
    comment: string
  ): (result: NotebookResourceRelease) => void {
    const monitored = new Map(this.resources().map((resource) => [resource.identity, resource]))
    const events = resources.map((resource, index) => {
      const process = monitored.get(resource.processIdentity ?? resource.identity)
      const entry = view.resources[index]
      return {
        resourceId: entry.id,
        event: this.addStop({
          instanceId: process ? this.id(process) : entry.id,
          projectId: view.projectId,
          sessionId: view.sessionId,
          operationId: view.operationId,
          kind:
            process?.kind ??
            (entry.group === 'kernel' && ['python', 'r', 'repl'].includes(entry.kind ?? '')
              ? (entry.kind as 'python' | 'r' | 'repl')
              : entry.group),
          pid: process?.pid,
          comment
        })
      }
    })
    return (result) => {
      for (const { resourceId, event } of events)
        event.status =
          result.resources.find(({ id }) => id === resourceId)?.status === 'released'
            ? 'stopped'
            : 'cleanup-failed'
    }
  }

  private canForceClose(resource: MonitoredInterpreter): boolean {
    return this.failedStops.has(resource.identity) && resource.hasLiveProcess?.() === true
  }

  async terminateRequest(request: TerminateNotebookProcessRequest): Promise<void> {
    if (
      !request ||
      (request.comment !== undefined &&
        (typeof request.comment !== 'string' || request.comment.length > 2000))
    )
      throw new Error('Invalid termination comment.')
    const ids = 'id' in request ? [request.id] : request.ids
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > 100 ||
      ids.some((id) => typeof id !== 'string') ||
      new Set(ids).size !== ids.length ||
      (request.force !== undefined && (typeof request.force !== 'boolean' || ids.length !== 1))
    )
      throw new Error('Invalid kernel selection.')
    const resources = this.resources()
    const selected: { id: string; resource: MonitoredInterpreter }[] = []
    for (const id of ids) {
      const resource = resources.find((item) => this.id(item) === id)
      if (
        !resource &&
        !request.force &&
        (this.terminationEvents.some(
          (event) =>
            event.instanceId === id &&
            event.projectId === request.projectId &&
            event.sessionId === request.sessionId &&
            event.status === 'stopped'
        ) ||
          (await this.wasConfirmedStopped(id, request)))
      )
        continue
      if (!resource) throw new Error('Notebook process no longer exists. Refresh the list.')
      if (resource.projectId !== request.projectId || resource.sessionId !== request.sessionId)
        throw new Error('Kernel does not belong to this session.')
      selected.push({ id, resource })
    }
    const results = await Promise.allSettled(
      selected.map(async ({ id, resource }) => {
        if (request.force && !this.canForceClose(resource))
          throw new Error('The original Notebook process is no longer confirmed live.')
        const event =
          (request.force ? this.failedStops.get(resource.identity) : undefined) ??
          this.addStop({
            instanceId: id,
            projectId: resource.projectId,
            sessionId: resource.sessionId,
            kind: resource.kind,
            pid: resource.pid,
            comment: request.comment?.trim() ?? ''
          })
        event.status = 'requested'
        try {
          await this.terminate(id, request.force)
          if (resource.kind === 'shell' && resource.stopFailure)
            await this.confirmStopped(id, resource)
          this.failedStops.delete(resource.identity)
          event.status = 'stopped'
        } catch (error) {
          this.failedStops.set(resource.identity, event)
          event.status = 'cleanup-failed'
          throw error
        }
      })
    )
    if (results.some((result) => result.status === 'rejected'))
      throw new Error('Some kernel cleanup could not be confirmed. Refresh and retry.')
  }

  hasResource(id: string): boolean {
    return this.resources().some((item) => this.id(item) === id)
  }
  private sampleInFlight?: Promise<NotebookProcessMonitorSnapshot>
  private latest?: NotebookProcessMonitorSnapshot

  constructor(
    private readonly resources: () => MonitoredInterpreter[],
    private readonly configRoot?: string
  ) {}

  private id(resource: MonitoredInterpreter): string {
    return this.idForIdentity(resource.identity)
  }

  idForIdentity(identity: object): string {
    let id = this.ids.get(identity)
    if (!id) {
      id = randomUUID()
      this.ids.set(identity, id)
    }
    return id
  }

  snapshot(): Promise<NotebookProcessMonitorSnapshot> {
    if (this.sampleInFlight) return this.sampleInFlight
    if (this.latest && Date.now() - this.latest.sampledAt < 1000)
      return Promise.resolve(this.latest)
    const sampling = this.sample().then((value) => (this.latest = value))
    this.sampleInFlight = sampling
    void sampling
      .finally(() => {
        if (this.sampleInFlight === sampling) this.sampleInFlight = undefined
      })
      .catch(() => undefined)
    return sampling
  }

  private async sample(): Promise<NotebookProcessMonitorSnapshot> {
    let available = true
    let sampled: ProcessSamples
    try {
      sampled = await processSamples()
    } catch {
      available = false
      sampled = { processes: [] }
    }
    const samples = sampled.processes
    const currentCpu = cpuTimes()
    const elapsed = currentCpu.total - this.previousCpu.total
    const cpuPercent =
      elapsed > 0
        ? Math.max(
            0,
            Math.min(100, 100 * (1 - (currentCpu.idle - this.previousCpu.idle) / elapsed))
          )
        : undefined
    this.previousCpu = currentCpu
    const sampledAt = Date.now()
    const nextProcesses = new Map<string, { at: number; seconds: number }>()
    // Sampling yields to process exits/replacements. Project the owners that are live now.
    const instances = this.resources().map((resource): NotebookProcessObservation => {
      const pids = new Set<number>(resource.pid ? [resource.pid] : [])
      // Parent-first order is not guaranteed by ps/Toolhelp.
      let changed = true
      while (changed) {
        changed = false
        for (const sample of samples) {
          if (pids.has(sample.parentPid) && !pids.has(sample.pid)) {
            pids.add(sample.pid)
            changed = true
          }
        }
      }
      const id = this.id(resource)
      const processes = samples
        .filter((sample) => pids.has(sample.pid))
        .map((sample) => {
          const key = `${id}:${sample.pid}`
          const previous = this.previousProcesses.get(key)
          const cpuCores =
            sample.cpuSeconds !== undefined &&
            previous &&
            sampledAt > previous.at &&
            sample.cpuSeconds >= previous.seconds
              ? (sample.cpuSeconds - previous.seconds) / ((sampledAt - previous.at) / 1000)
              : undefined
          if (sample.cpuSeconds !== undefined)
            nextProcesses.set(key, { at: sampledAt, seconds: sample.cpuSeconds })
          return { ...sample, cpuCores }
        })
      const memoryKnown =
        processes.length > 0 && processes.every((item) => item.memoryBytes !== undefined)
      return {
        id,
        projectId: resource.projectId,
        sessionId: resource.sessionId,
        lane: resource.lane,
        kind: resource.kind,
        environment: resource.environment,
        pid: resource.pid,
        startedAt: resource.startedAt,
        ...(this.canForceClose(resource) && !this.stopping.has(id) ? { canForceClose: true } : {}),
        hasLastCell: resource.lastCell !== undefined,
        lastCell: resource.lastCell,
        status: this.stopping.has(id) ? 'cleaning' : resource.status,
        ...(resource.stopFailure ? { stopFailure: resource.stopFailure } : {}),
        processes,
        cpuCores:
          processes.length && processes.every((item) => item.cpuCores !== undefined)
            ? processes.reduce((sum, item) => sum + item.cpuCores!, 0)
            : undefined,
        memoryBytes: memoryKnown
          ? processes.reduce((sum, item) => sum + item.memoryBytes!, 0)
          : undefined
      }
    })
    this.previousProcesses = nextProcesses
    const memory = await hostMemory(sampled.windowsSystem)
    return {
      sampledAt: Date.now(),
      host: {
        hostname: hostname(),
        platform: platform(),
        cpuCount: cpus().length,
        cpuPercent,
        memoryTotalBytes: memory.totalBytes,
        memoryUsedBytes: memory.usedBytes,
        ...(memory.committedBytes !== undefined && memory.commitLimitBytes !== undefined
          ? {
              memoryCommittedBytes: memory.committedBytes,
              memoryCommitLimitBytes: memory.commitLimitBytes
            }
          : {}),
        uptimeSeconds: uptime()
      },
      processMetricsAvailable: available,
      instances
    }
  }

  terminate(id: string, force?: boolean): Promise<void> {
    const pending = this.stopping.get(id)
    if (pending) return pending
    const resource = this.resources().find((item) => this.id(item) === id)
    if (!resource)
      return Promise.reject(new Error('Notebook process no longer exists. Refresh the list.'))
    // The owning adapter checks the captured object again and performs complete native cleanup.
    const stopping = (force ? resource.terminate(true) : resource.terminate()).finally(() => {
      this.stopping.delete(id)
      this.latest = undefined
    })
    this.stopping.set(id, stopping)
    this.latest = undefined
    return stopping
  }
}
