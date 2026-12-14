import {
  ApplicationCommandError,
  isSessionReadChannel
} from '../shared/application-command-contract'
import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, open, readdir, rm, rmdir, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogger } from '@aipoch/diagnostics/node'
import {
  MAX_RUNTIME_PAYLOAD_BYTES,
  MAX_RUNTIME_PAYLOAD_TRANSFERS,
  RUNTIME_PAYLOAD_CHANNELS,
  RUNTIME_PAYLOAD_CHANNEL_MAX_BYTES,
  RUNTIME_PAYLOAD_READ_CHANNELS,
  RUNTIME_PAYLOAD_UPLOAD_CHANNELS,
  RUNTIME_PAYLOAD_INLINE_BYTES,
  RUNTIME_PAYLOAD_PAGE_BYTES,
  isRuntimePayloadDescriptor,
  type RuntimePayloadDescriptor,
  type RuntimePayloadOptions
} from '../shared/runtime-payload-transfer'
import type { ApplicationCallerLease } from './application-command-router'
import type { CallerContext } from './caller-context'
import { parseRpcJson, stringifyRpcJson } from './rpc-json'

const logger = createLogger('runtime-payload-transfers')
const MAX_WAITING = 32
const ADMISSION_WAIT_MS = 10_000
const MAX_TEMP_BYTES = 1024 * 1024 * 1024
const IDLE_MS = 60_000
const LIFETIME_MS = 300_000
const LOCAL_EXECUTION_DEADLINE_MS = 60_000
// Allow two minutes for the writer and one more for cleanup and result publication.
const PDF_EXECUTION_DEADLINE_MS = 3 * 60_000
const SHUTDOWN_CLEANUP_MS = 1_000

type Dispatch = (args: readonly unknown[], executionSignal?: AbortSignal) => Promise<unknown>

type Transfer = {
  id: string
  channel: string
  lease: ApplicationCallerLease
  mode: 'queued' | 'upload' | 'executing' | 'publishing' | 'download'
  startedAt: number
  dispatched: boolean
  bytes: number
  reservedBytes: number
  offset: number
  file?: FileHandle
  path?: string
  busy: boolean
  closed: boolean
  pending: Promise<unknown>
  releasing?: Promise<void>
  cancelExecution?: () => void
  idleTimer?: ReturnType<typeof setTimeout>
  lifetimeTimer?: ReturnType<typeof setTimeout>
  abort: () => void
}

type TransferWaiter = {
  lease: ApplicationCallerLease
  bytes: number
  grant(): void
}

// One process owner, shared by Desktop and Web. Domain commands still own validation and commits.
export class RuntimePayloadTransfers {
  private readonly entries = new Map<string, Transfer>()
  private readonly documents = new Map<ApplicationCallerLease, Transfer>()
  private root: Promise<string> | undefined
  private reservedBytes = 0
  private pendingReads = 0
  private readonly readWaiters = new Set<() => void>()
  private readonly transferWaiters = new Set<TransferWaiter>()

  constructor(private readonly temporaryParent = tmpdir()) {}

  async invoke(
    channel: string,
    args: readonly unknown[],
    caller: CallerContext,
    lease: ApplicationCallerLease,
    options: RuntimePayloadOptions,
    dispatch: Dispatch,
    signal: AbortSignal = lease.signal
  ): Promise<unknown> {
    const read = !options.transfer && RUNTIME_PAYLOAD_READ_CHANNELS.has(channel)
    this.authorize(caller, lease)
    if (read) await this.acquireRead(lease, signal)
    try {
      return await this.invokeAdmitted(channel, args, caller, lease, options, dispatch, signal)
    } finally {
      if (read) {
        this.pendingReads -= 1
        this.readWaiters.values().next().value?.()
      }
    }
  }

  private async acquireRead(lease: ApplicationCallerLease, signal: AbortSignal): Promise<void> {
    // Bound domain work before its size is known, separately from retained snapshot slots.
    if (this.pendingReads < MAX_RUNTIME_PAYLOAD_TRANSFERS) {
      this.pendingReads += 1
      return
    }
    if (this.readWaiters.size >= MAX_WAITING)
      throw new Error('Payload read capacity is temporarily unavailable.')
    await new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        this.readWaiters.delete(grant)
        signal.removeEventListener('abort', abort)
      }
      const grant = (): void => {
        cleanup()
        this.pendingReads += 1
        resolve()
      }
      const abort = (): void => {
        cleanup()
        reject(lease.signal.aborted ? this.callerReleased() : signal.reason)
      }
      this.readWaiters.add(grant)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
  }

  private async invokeAdmitted(
    channel: string,
    args: readonly unknown[],
    caller: CallerContext,
    lease: ApplicationCallerLease,
    options: RuntimePayloadOptions,
    dispatch: Dispatch,
    signal: AbortSignal
  ): Promise<unknown> {
    this.authorize(caller, lease)
    signal.throwIfAborted()
    if (options.acceptPayload !== 1) {
      if (options.transfer) throw new Error('Payload transfer capability is required.')
      return dispatch(args)
    }
    const request = options.transfer
    if (request && args.length !== 0)
      throw new Error('Transfer requests cannot contain command arguments.')
    // Ordinary commands keep their own execution, concurrency and cancellation semantics.
    // Only their completed response can be transferred. Never replay the command to page it.
    if (!request && !RUNTIME_PAYLOAD_CHANNELS.has(channel)) {
      const result = await dispatch(args)
      try {
        const encoded = stringifyRpcJson(result ?? null)
        const bytes = Buffer.byteLength(encoded)
        // Escape an inline business value that happens to look exactly like a descriptor.
        if (bytes <= RUNTIME_PAYLOAD_INLINE_BYTES && !isRuntimePayloadDescriptor(result))
          return result
        this.authorize(caller, lease)
        // Do not queue an unbounded number of already materialized results.
        if (
          bytes > MAX_RUNTIME_PAYLOAD_BYTES ||
          !this.canAdmit(lease, bytes) ||
          [...this.transferWaiters].some((waiter) => waiter.lease === lease)
        )
          throw new Error('Payload response exceeds available transfer capacity.')
        const entry = this.admit(channel, lease, bytes)
        try {
          entry.dispatched = true
          return await this.use(entry, () => this.publish(entry, result, caller, encoded))
        } catch (error) {
          await this.release(entry)
          throw error
        }
      } catch (error) {
        // The command may already have committed before serialization or publication failed.
        throw this.writeUnconfirmed(error)
      }
    }
    if (request && request.kind !== 'upload') {
      const entry = this.entries.get(request.snapshotId)
      if (!entry || entry.lease !== lease || entry.channel !== channel || entry.closed) {
        if (request.kind === 'read' && !RUNTIME_PAYLOAD_READ_CHANNELS.has(channel))
          throw this.writeUnconfirmed()
        throw new ApplicationCommandError(
          'payload-expired',
          'Payload transfer is no longer available.'
        )
      }
      if (request.kind === 'release') {
        await this.release(entry, entry.mode === 'download' ? undefined : 'client-release')
        return null
      }
      try {
        return await this.use(entry, async () => {
          if (request.kind === 'read') {
            if (
              entry.mode !== 'download' ||
              request.offset !== entry.offset ||
              entry.offset >= entry.bytes
            )
              throw new Error('Invalid payload read offset.')
            const bytes = Buffer.alloc(
              Math.min(RUNTIME_PAYLOAD_PAGE_BYTES, entry.bytes - entry.offset)
            )
            await this.readExactly(entry.file!, bytes, entry.offset)
            this.authorize(caller, lease, entry)
            const offset = entry.offset
            entry.offset += bytes.length
            return {
              snapshotId: entry.id,
              offset,
              nextOffset: entry.offset,
              data: bytes.toString('base64')
            }
          }
          if (entry.mode !== 'upload')
            throw new Error('Payload upload has already been dispatched.')
          if (request.kind === 'append') {
            const bytes = Buffer.from(request.data, 'base64')
            if (
              bytes.length === 0 ||
              bytes.length > RUNTIME_PAYLOAD_PAGE_BYTES ||
              bytes.toString('base64') !== request.data ||
              request.offset !== entry.offset ||
              entry.offset + bytes.length > entry.bytes
            )
              throw new Error('Invalid payload upload page.')
            await this.writeExactly(entry.file!, bytes, entry.offset)
            this.authorize(caller, lease, entry)
            entry.offset += bytes.length
            return { nextOffset: entry.offset }
          }
          if (entry.offset !== entry.bytes) throw new Error('Payload upload is incomplete.')
          const byteLength = entry.bytes
          const uploaded = await this.readUploadedArguments(entry, caller, byteLength)
          if (!Array.isArray(uploaded)) throw new Error('Invalid uploaded command arguments.')
          await this.removeFile(entry)
          return this.execute(entry, caller, uploaded, dispatch)
        })
      } catch (error) {
        await this.release(entry)
        throw error
      } finally {
        // A completed download stays immutable until the client acknowledges the final page.
        if (request.kind === 'commit' && entry.mode !== 'download') await this.release(entry)
      }
    }
    if (request?.kind === 'upload' && !RUNTIME_PAYLOAD_UPLOAD_CHANNELS.has(channel))
      throw new Error('Payload uploads are unavailable for this command.')
    if (
      request?.kind === 'upload' &&
      request.byteLength >
        (RUNTIME_PAYLOAD_CHANNEL_MAX_BYTES.get(channel) ?? MAX_RUNTIME_PAYLOAD_BYTES)
    ) {
      throw new Error('Payload upload exceeds the byte budget.')
    }
    let readResult: unknown
    let readBytes: string | undefined
    if (!request && RUNTIME_PAYLOAD_READ_CHANNELS.has(channel)) {
      readResult = await dispatch(args)
      this.authorize(caller, lease)
      readBytes = stringifyRpcJson(readResult ?? null)
      if (Buffer.byteLength(readBytes) <= RUNTIME_PAYLOAD_INLINE_BYTES) return readResult
    }
    // A write holds enough for its result from admission onward. Upload commit never needs
    // a second admission while holding the slot and input file needed to finish the first.
    const reservation =
      readBytes === undefined ? MAX_RUNTIME_PAYLOAD_BYTES : Buffer.byteLength(readBytes)
    const entry = await this.admitTransfer(channel, caller, lease, reservation, signal)
    try {
      return await this.use(entry, async () => {
        this.authorize(caller, lease, entry)
        signal.throwIfAborted()
        if (request?.kind === 'upload') {
          entry.bytes = request.byteLength
          await this.createFile(entry)
          this.authorize(caller, lease, entry)
          entry.mode = 'upload'
          return this.descriptor(entry)
        }
        if (readBytes === undefined) return this.execute(entry, caller, args, dispatch)
        return this.publish(entry, readResult, caller, readBytes)
      })
    } catch (error) {
      await this.release(entry)
      throw error
    } finally {
      if (entry.mode !== 'upload' && entry.mode !== 'download') await this.release(entry)
    }
  }

  async settleReleased(): Promise<void> {
    const releases = [...this.entries.values()]
      .filter((entry) => entry.closed)
      .map((entry) => this.release(entry))
    if (releases.length === 0) return
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.all(releases),
        new Promise<void>((resolve) => {
          timeout = setTimeout(() => {
            logger.warn('temporary payload cleanup remains pending after shutdown deadline')
            resolve()
          }, SHUTDOWN_CLEANUP_MS)
          timeout.unref()
        })
      ])
    } finally {
      clearTimeout(timeout)
    }
    // Late cleanup retains its reservation; abandoned files are reclaimed after process exit.
  }

  private authorize(caller: CallerContext, lease: ApplicationCallerLease, entry?: Transfer): void {
    if (!lease.isCurrent() || !caller.isAuthorizationCurrent())
      throw entry?.dispatched ? this.writeUnconfirmed() : this.callerReleased()
    if (entry?.closed)
      throw entry.dispatched
        ? this.writeUnconfirmed()
        : new ApplicationCommandError('payload-expired', 'Payload transfer is no longer available.')
  }

  private callerReleased(): ApplicationCommandError {
    return new ApplicationCommandError(
      'payload-caller-released',
      'Payload transfer caller is no longer authorized.'
    )
  }

  private writeUnconfirmed(cause?: unknown): ApplicationCommandError {
    return new ApplicationCommandError(
      'payload-write-unconfirmed',
      'The result of the submitted operation could not be confirmed.',
      undefined,
      { cause }
    )
  }

  private admitTransfer(
    channel: string,
    caller: CallerContext,
    lease: ApplicationCallerLease,
    bytes: number,
    signal: AbortSignal
  ): Promise<Transfer> {
    if (bytes > MAX_RUNTIME_PAYLOAD_BYTES)
      return Promise.reject(
        new ApplicationCommandError(
          isSessionReadChannel(channel) ? 'response-too-large' : 'command-failed',
          'Payload transfer exceeds the temporary byte budget.'
        )
      )
    const busy = (): ApplicationCommandError =>
      new ApplicationCommandError(
        'payload-capacity-busy',
        'Payload transfer capacity is temporarily unavailable.'
      )
    if (
      this.canAdmit(lease, bytes) &&
      ![...this.transferWaiters].some((waiter) => waiter.lease === lease)
    ) {
      this.authorize(caller, lease)
      signal.throwIfAborted()
      return Promise.resolve(this.admit(channel, lease, bytes))
    }
    if (this.transferWaiters.size >= MAX_WAITING) return Promise.reject(busy())
    return new Promise<Transfer>((resolve, reject) => {
      const cleanup = (): void => {
        this.transferWaiters.delete(waiter)
        clearTimeout(timeout)
        signal.removeEventListener('abort', abort)
      }
      const abort = (): void => {
        cleanup()
        reject(lease.signal.aborted ? this.callerReleased() : signal.reason)
        this.drainTransfers()
      }
      const timeout = setTimeout(() => {
        cleanup()
        reject(busy())
        this.drainTransfers()
      }, ADMISSION_WAIT_MS)
      timeout.unref()
      const waiter: TransferWaiter = {
        lease,
        bytes,
        grant: () => {
          cleanup()
          try {
            this.authorize(caller, lease)
            signal.throwIfAborted()
            resolve(this.admit(channel, lease, bytes))
          } catch (error) {
            reject(error)
          }
        }
      }
      this.transferWaiters.add(waiter)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
      else this.drainTransfers()
    })
  }

  private canAdmit(lease: ApplicationCallerLease, bytes: number): boolean {
    return (
      !this.documents.has(lease) &&
      this.entries.size < MAX_RUNTIME_PAYLOAD_TRANSFERS &&
      this.reservedBytes + bytes <= MAX_TEMP_BYTES
    )
  }

  private drainTransfers(): void {
    // Ignore leases with a running operation; they cannot use a slot. Within an eligible
    // lease the oldest request has priority even when a smaller one would fit first.
    const waitingLeases = new Set<ApplicationCallerLease>()
    for (const waiter of this.transferWaiters) {
      if (this.entries.size >= MAX_RUNTIME_PAYLOAD_TRANSFERS) break
      if (waitingLeases.has(waiter.lease)) continue
      waitingLeases.add(waiter.lease)
      if (this.canAdmit(waiter.lease, waiter.bytes)) waiter.grant()
    }
  }

  private admit(channel: string, lease: ApplicationCallerLease, reservation: number): Transfer {
    const close = (reason: 'expired' | 'caller-release'): void => {
      void this.release(entry, reason).catch(() => logger.warn('temporary payload cleanup failed'))
    }
    const entry: Transfer = {
      id: randomUUID(),
      channel,
      lease,
      mode: 'queued',
      startedAt: Date.now(),
      dispatched: false,
      bytes: 0,
      reservedBytes: reservation,
      offset: 0,
      busy: false,
      closed: false,
      pending: Promise.resolve(),
      abort: () => close('caller-release')
    }
    this.startLifetime(entry)
    this.entries.set(entry.id, entry)
    this.documents.set(lease, entry)
    this.reservedBytes += reservation
    lease.signal.addEventListener('abort', entry.abort, { once: true })
    return entry
  }

  private async use<T>(entry: Transfer, operation: () => Promise<T>): Promise<T> {
    if (entry.busy) throw new Error('A payload operation is already in progress.')
    entry.busy = true
    clearTimeout(entry.idleTimer)
    const pending = operation()
    entry.pending = pending
    try {
      return await pending
    } finally {
      entry.busy = false
      if (!entry.closed && (entry.mode === 'upload' || entry.mode === 'download')) {
        entry.idleTimer = setTimeout(() => this.expire(entry), IDLE_MS)
        entry.idleTimer.unref()
      }
    }
  }

  private expire(entry: Transfer): void {
    void this.release(entry, 'expired').catch(() => logger.warn('temporary payload cleanup failed'))
  }

  private startLifetime(entry: Transfer): void {
    clearTimeout(entry.lifetimeTimer)
    entry.lifetimeTimer = setTimeout(() => this.expire(entry), LIFETIME_MS)
    entry.lifetimeTimer.unref()
  }

  private async execute(
    entry: Transfer,
    caller: CallerContext,
    args: readonly unknown[],
    dispatch: Dispatch
  ): Promise<unknown> {
    this.authorize(caller, entry.lease, entry)
    clearTimeout(entry.lifetimeTimer)
    entry.mode = 'executing'
    entry.dispatched = true
    const execution = new AbortController()
    const cancellation = Promise.withResolvers<never>()
    const cancelled = this.writeUnconfirmed()
    entry.cancelExecution = () => cancellation.reject(cancelled)
    const deadlineMs =
      entry.channel === 'pdf-translation:generate-pdf'
        ? PDF_EXECUTION_DEADLINE_MS
        : LOCAL_EXECUTION_DEADLINE_MS
    const deadline = setTimeout(() => {
      void this.release(entry, 'execution-deadline').catch(() =>
        logger.warn('temporary payload cleanup failed')
      )
      execution.abort()
    }, deadlineMs)
    deadline.unref()

    let result: unknown
    try {
      // The domain command owns its commit and locks. Once arguments are materialized it no
      // longer needs the transfer file, so cancellation can free capacity without awaiting it.
      const operation = (async () => {
        try {
          return await dispatch(args, execution.signal)
        } catch (error) {
          if (!entry.closed && entry.lease.isCurrent() && caller.isAuthorizationCurrent())
            throw error
          cancelled.cause = error
          logger.warn('runtime payload command failed after losing transfer authority', {
            channel: entry.channel,
            code: error instanceof ApplicationCommandError ? error.code : 'command-failed'
          })
          throw cancelled
        }
      })()
      result = await Promise.race([operation, cancellation.promise])
    } finally {
      clearTimeout(deadline)
      entry.cancelExecution = undefined
    }
    try {
      return await this.publish(entry, result, caller)
    } catch (error) {
      throw error instanceof ApplicationCommandError && error.code === 'payload-write-unconfirmed'
        ? error
        : this.writeUnconfirmed(error)
    }
  }

  private descriptor(entry: Transfer): RuntimePayloadDescriptor {
    return { $payload: { snapshotId: entry.id, byteLength: entry.bytes } }
  }

  private async publish(
    entry: Transfer,
    result: unknown,
    caller: CallerContext,
    encoded?: string
  ): Promise<unknown> {
    this.authorize(caller, entry.lease, entry)
    const serialized = encoded ?? stringifyRpcJson(result ?? null)
    const bytes = Buffer.byteLength(serialized)
    if (encoded === undefined && bytes <= RUNTIME_PAYLOAD_INLINE_BYTES) return result
    entry.mode = 'publishing'
    this.startLifetime(entry)
    if (bytes > entry.reservedBytes)
      throw new Error('Payload transfer exceeds the temporary byte budget.')
    if (!entry.file) await this.createFile(entry)
    // The JSON string captures one immutable revision before asynchronous file writes begin.
    await entry.file!.truncate(0)
    this.reservedBytes -= entry.reservedBytes - bytes
    entry.bytes = bytes
    entry.reservedBytes = bytes
    this.drainTransfers()
    for (let position = 0, offset = 0; position < serialized.length;) {
      let end = Math.min(position + RUNTIME_PAYLOAD_PAGE_BYTES / 4, serialized.length)
      const last = serialized.charCodeAt(end - 1)
      if (end < serialized.length && last >= 0xd800 && last <= 0xdbff) end--
      const chunk = Buffer.from(serialized.slice(position, end))
      this.authorize(caller, entry.lease, entry)
      await this.writeExactly(entry.file!, chunk, offset)
      position = end
      offset += chunk.length
    }
    this.authorize(caller, entry.lease, entry)
    entry.offset = 0
    entry.mode = 'download'
    return this.descriptor(entry)
  }

  private async createFile(entry: Transfer): Promise<void> {
    const root = await (this.root ??= this.createRoot())
    entry.path = join(root, entry.id)
    entry.file = await open(entry.path, 'wx+', 0o600)
  }

  private async removeFile(entry: Transfer): Promise<void> {
    await entry.file?.close()
    entry.file = undefined
    if (!entry.path) return
    await rm(entry.path, { force: true })
    entry.path = undefined
  }

  private async createRoot(): Promise<string> {
    const uid = process.getuid?.() ?? 0
    const prefix = `open-science-payload-${uid}-`
    for (const name of await readdir(this.temporaryParent)) {
      if (!name.startsWith(prefix)) continue
      const match = /^(\d+)-[0-9a-f-]{36}-[A-Za-z0-9]{6}$/.exec(name.slice(prefix.length))
      if (!match) continue
      const path = join(this.temporaryParent, name)
      const info = await lstat(path).catch(() => undefined)
      if (!info?.isDirectory() || info.isSymbolicLink() || (process.getuid && info.uid !== uid))
        continue
      try {
        process.kill(Number(match[1]), 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH')
          await rm(path, { recursive: true, force: true })
      }
    }
    // mkdtemp uses 0700, and the unpredictable suffix prevents claiming another process's root.
    return mkdtemp(join(this.temporaryParent, `${prefix}${process.pid}-${randomUUID()}-`))
  }

  private async readUploadedArguments(
    entry: Transfer,
    caller: CallerContext,
    byteLength: number
  ): Promise<unknown> {
    const bytes = Buffer.alloc(Math.min(RUNTIME_PAYLOAD_PAGE_BYTES, byteLength))
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const chunks: string[] = []
    for (let offset = 0; offset < byteLength; offset += bytes.length) {
      this.authorize(caller, entry.lease, entry)
      const page = bytes.subarray(0, Math.min(bytes.length, byteLength - offset))
      await this.readExactly(entry.file!, page, offset)
      this.authorize(caller, entry.lease, entry)
      chunks.push(decoder.decode(page, { stream: true }))
    }
    chunks.push(decoder.decode())
    return parseRpcJson(chunks.join(''))
  }

  private async readExactly(file: FileHandle, bytes: Buffer, offset: number): Promise<void> {
    let read = 0
    while (read < bytes.length) {
      const { bytesRead } = await file.read(bytes, read, bytes.length - read, offset + read)
      if (bytesRead === 0) throw new Error('Payload snapshot ended unexpectedly.')
      read += bytesRead
    }
  }

  private async writeExactly(file: FileHandle, bytes: Buffer, offset: number): Promise<void> {
    let written = 0
    while (written < bytes.length) {
      const { bytesWritten } = await file.write(
        bytes,
        written,
        bytes.length - written,
        offset + written
      )
      if (bytesWritten === 0) throw new Error('Payload snapshot write did not progress.')
      written += bytesWritten
    }
  }

  private release(
    entry: Transfer,
    reason?: 'expired' | 'caller-release' | 'client-release' | 'execution-deadline'
  ): Promise<void> {
    if (entry.releasing) return entry.releasing
    if (!entry.closed && reason) {
      const context = {
        channel: entry.channel,
        phase: entry.mode,
        reason,
        elapsedMs: Date.now() - entry.startedAt,
        dispatched: entry.dispatched
      }
      if (reason === 'execution-deadline') logger.warn('runtime payload transfer closed', context)
      else logger.info('runtime payload transfer closed', context)
    }
    entry.closed = true
    entry.cancelExecution?.()
    clearTimeout(entry.idleTimer)
    clearTimeout(entry.lifetimeTimer)
    entry.lease.signal.removeEventListener('abort', entry.abort)
    entry.releasing = (async () => {
      await entry.pending.catch(() => undefined)
      await this.removeFile(entry)
      this.reservedBytes -= entry.reservedBytes
      this.entries.delete(entry.id)
      if (this.documents.get(entry.lease) === entry) this.documents.delete(entry.lease)
      this.drainTransfers()
      if (this.entries.size === 0 && this.root) {
        const root = this.root
        this.root = undefined
        await root
          .then((path) => rmdir(path))
          .catch(() => logger.warn('temporary payload directory cleanup failed'))
      }
    })().catch((error) => {
      entry.releasing = undefined
      throw error
    })
    return entry.releasing
  }
}

export const runtimePayloadTransfers = new RuntimePayloadTransfers()
