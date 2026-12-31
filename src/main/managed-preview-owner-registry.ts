import type { ApplicationCallerLease } from './application-command-router'
import { callerLeaseOwnershipKey } from './caller-lifecycle'
import type {
  AcquireManagedPreviewRequest,
  ManagedPreviewRangeResult,
  ManagedPreviewResource,
  ReadManagedPreviewRangeRequest,
  ReleaseManagedPreviewRequest
} from '../shared/preview-resources'
import type { AcquireManagedPreviewOptions, LocalPreviewFile } from './managed-preview-resources'
type ManagedPreviewHandlers = {
  getLocalFile?: (ownerId: number, resourceId: string) => LocalPreviewFile | undefined
  inspect: (
    request: AcquireManagedPreviewRequest,
    ownerId?: number
  ) => Promise<AcquireManagedPreviewOptions['snapshot']>
  acquire: (
    ownerId: number,
    request: AcquireManagedPreviewRequest,
    options?: AcquireManagedPreviewOptions
  ) => Promise<ManagedPreviewResource>
  readRange: (
    ownerId: number,
    request: ReadManagedPreviewRangeRequest
  ) => Promise<ManagedPreviewRangeResult>
  release: (ownerId: number, request: ReleaseManagedPreviewRequest) => void
  releaseOwner: (ownerId: number) => void
}

type OwnerTicket = { ownerId: number; ownershipKey: string; generation: number }
type ManagedPreviewOwnerRegistry = {
  getLocalFile?: (lease: ApplicationCallerLease, resourceId: string) => LocalPreviewFile | undefined
  acquire: (
    lease: ApplicationCallerLease,
    request: AcquireManagedPreviewRequest,
    authority?: { publishedFilm: true }
  ) => Promise<ManagedPreviewResource>
  readRange: (
    lease: ApplicationCallerLease,
    request: ReadManagedPreviewRangeRequest
  ) => Promise<ManagedPreviewRangeResult>
  release: (lease: ApplicationCallerLease, request: ReleaseManagedPreviewRequest) => void
  register: (lease: ApplicationCallerLease) => OwnerTicket
}

// All adapters for one resource authority must share owner ids and lease teardown state.
export const ownerRegistries = new WeakMap<ManagedPreviewHandlers, ManagedPreviewOwnerRegistry>()

// Couples every capability to the current surface-owned caller lease.
export const buildManagedPreviewOwnerRegistry = (
  handlers: ManagedPreviewHandlers
): ManagedPreviewOwnerRegistry => {
  const active = new Map<string, OwnerTicket>()
  let nextOwnerId = 0

  // Preview resources use opaque negative handles; renderer ids remain transport details.
  const register = (lease: ApplicationCallerLease): OwnerTicket => {
    if (lease.signal.aborted || !lease.isCurrent()) {
      throw new Error('Managed preview owner is no longer available.')
    }
    const ownershipKey = callerLeaseOwnershipKey(lease)
    const current = active.get(ownershipKey)
    if (current?.generation === lease.generation) return current
    if (current) {
      active.delete(ownershipKey)
      handlers.releaseOwner(current.ownerId)
    }
    const ticket = {
      ownerId: --nextOwnerId,
      ownershipKey,
      generation: lease.generation
    }
    active.set(ownershipKey, ticket)
    const releaseOwner = (): void => {
      if (active.get(ownershipKey) !== ticket) return
      active.delete(ownershipKey)
      handlers.releaseOwner(ticket.ownerId)
    }
    lease.signal.addEventListener('abort', releaseOwner, { once: true })
    if (lease.signal.aborted || !lease.isCurrent()) {
      releaseOwner()
      throw new Error('Managed preview owner is no longer available.')
    }
    return ticket
  }

  const isActive = (ticket: OwnerTicket, lease: ApplicationCallerLease): boolean =>
    active.get(ticket.ownershipKey) === ticket && !lease.signal.aborted && lease.isCurrent()

  const acquire = async (
    lease: ApplicationCallerLease,
    request: AcquireManagedPreviewRequest,
    authority?: { publishedFilm: true }
  ): Promise<ManagedPreviewResource> => {
    const { maxBytes, ...resourceRequest } = request
    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)) {
      throw new Error('Invalid managed preview byte limit.')
    }

    const ticket = register(lease)
    let resource: ManagedPreviewResource
    if (maxBytes !== undefined) {
      const snapshot =
        resourceRequest.source === 'caseAttachment'
          ? await handlers.inspect(resourceRequest, ticket.ownerId)
          : await handlers.inspect(resourceRequest)
      if (!isActive(ticket, lease)) {
        throw new Error('Managed preview owner is no longer available.')
      }
      resource = await handlers.acquire(ticket.ownerId, resourceRequest, {
        snapshot,
        maxBytes,
        ...authority
      })
    } else {
      resource = await handlers.acquire(ticket.ownerId, resourceRequest)
    }

    // Acquisition may finish after renderer teardown; immediately revoke that late capability.
    if (!isActive(ticket, lease)) {
      handlers.release(ticket.ownerId, { resourceId: resource.id })
      throw new Error('Managed preview owner is no longer available.')
    }

    return resource
  }

  const readRange = (
    lease: ApplicationCallerLease,
    request: ReadManagedPreviewRangeRequest
  ): Promise<ManagedPreviewRangeResult> => handlers.readRange(register(lease).ownerId, request)

  const release = (lease: ApplicationCallerLease, request: ReleaseManagedPreviewRequest): void =>
    handlers.release(register(lease).ownerId, request)

  return {
    acquire,
    readRange,
    register,
    release,
    getLocalFile: (lease, id) => handlers.getLocalFile?.(register(lease).ownerId, id)
  }
}

const createManagedPreviewOwnerRegistry = (
  handlers: ManagedPreviewHandlers
): ManagedPreviewOwnerRegistry => {
  const existing = ownerRegistries.get(handlers)
  if (existing) return existing

  const registry = buildManagedPreviewOwnerRegistry(handlers)
  ownerRegistries.set(handlers, registry)
  return registry
}

export { createManagedPreviewOwnerRegistry }
export type { ManagedPreviewHandlers, ManagedPreviewOwnerRegistry }
