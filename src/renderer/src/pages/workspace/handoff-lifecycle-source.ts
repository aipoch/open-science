import {
  compareHandoffEventOrder,
  type HandoffLifecycleEvent,
  type HandoffLifecycleEventSource,
  type HandoffTarget
} from '../../../../shared/handoff-lifecycle'
import type { CompletionHandoffLifecycleEvent } from '../../../../shared/specialist'

type HandoffLifecycleApi = {
  getHandoffEvents(sessionId: string): Promise<readonly CompletionHandoffLifecycleEvent[]>
  onHandoffLifecycleEvent(listener: (event: CompletionHandoffLifecycleEvent) => void): () => void
}

// `useSyncExternalStore` requires an unchanged snapshot to keep the same reference. Sessions with
// no handoffs are common, so they must share this empty snapshot instead of allocating `[]` per read.
const EMPTY_EVENTS: readonly HandoffLifecycleEvent[] = []

const targetFromReadback = (readback: unknown, fallback: string | null): HandoffTarget => {
  if (readback && typeof readback === 'object' && 'binding' in readback) {
    const binding = readback.binding
    if (binding && typeof binding === 'object' && 'targetName' in binding) {
      const targetName = binding.targetName
      if (targetName === null) return { kind: 'main' }
      if (typeof targetName === 'string') return { kind: 'specialist', name: targetName }
    }
  }
  return fallback === null ? { kind: 'main' } : { kind: 'specialist', name: fallback }
}

const toHandoffEvent = (event: CompletionHandoffLifecycleEvent): HandoffLifecycleEvent => ({
  id: event.id,
  sessionId: event.sessionId,
  sequence: event.sequence,
  ...(event.commitOrder !== undefined ? { commitOrder: event.commitOrder } : {}),
  observedAt: event.observedAt,
  phase: event.phase,
  ...(event.cancelled ? { cancelled: true } : {}),
  target: event.target === null ? { kind: 'main' } : { kind: 'specialist', name: event.target },
  provenance: {
    originatingTurnId: event.provenance.originatingTurnId,
    originatingUserMessageId:
      event.provenance.originatingUserMessageId ?? event.provenance.originatingTurnId,
    attachmentIds: event.provenance.attachmentIds,
    artifactIds: event.provenance.artifactIds
  },
  ...(event.continuation?.outcome === 'returned' || event.continuation?.outcome === 'threw'
    ? {
        continuation: {
          outcome: event.continuation.outcome,
          switchReadback: {
            target: targetFromReadback(event.continuation.switchReadback, event.target)
          }
        }
      }
    : {}),
  ...(event.failure ? { failure: event.failure } : {})
})

const sameEvents = (
  left: readonly HandoffLifecycleEvent[],
  right: readonly HandoffLifecycleEvent[]
): boolean =>
  left.length === right.length &&
  left.every(
    (event, index) =>
      event.id === right[index]?.id &&
      event.sequence === right[index]?.sequence &&
      event.commitOrder === right[index]?.commitOrder &&
      event.phase === right[index]?.phase
  )

// Retained IPC snapshots close the gap before subscription; changed events keep the transcript live.
class IpcHandoffLifecycleClient implements HandoffLifecycleEventSource {
  private readonly eventsBySession = new Map<string, readonly HandoffLifecycleEvent[]>()
  private readonly loading = new Map<string, Map<string, CompletionHandoffLifecycleEvent>>()
  private readonly listeners = new Set<() => void>()
  private stopChangedListener: (() => void) | undefined

  constructor(private readonly getApi: () => HandoffLifecycleApi | undefined) {}

  getEvents(sessionId: string): readonly HandoffLifecycleEvent[] {
    return this.eventsBySession.get(sessionId) ?? EMPTY_EVENTS
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    this.ensureChangedListener()

    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) {
        this.stopChangedListener?.()
        this.stopChangedListener = undefined
      }
    }
  }

  async load(sessionId: string): Promise<void> {
    const api = this.getApi()
    if (!api || typeof api.getHandoffEvents !== 'function') return

    const duringLoad = new Map<string, CompletionHandoffLifecycleEvent>()
    this.loading.set(sessionId, duringLoad)
    try {
      const retained = await api.getHandoffEvents(sessionId)
      if (this.loading.get(sessionId) !== duringLoad) return
      const snapshot = new Map(retained.map((event) => [event.id, toHandoffEvent(event)]))
      for (const event of duringLoad.values()) {
        if (event.removed) snapshot.delete(event.id)
        else if ((snapshot.get(event.id)?.sequence ?? -1) <= event.sequence)
          snapshot.set(event.id, toHandoffEvent(event))
      }
      this.publish(sessionId, snapshot)
    } finally {
      if (this.loading.get(sessionId) === duringLoad) this.loading.delete(sessionId)
    }
  }

  private ensureChangedListener(): void {
    if (this.stopChangedListener) return
    const api = this.getApi()
    if (!api || typeof api.onHandoffLifecycleEvent !== 'function') return
    this.stopChangedListener = api.onHandoffLifecycleEvent((event) => {
      const byId = new Map(this.getEvents(event.sessionId).map((entry) => [entry.id, entry]))
      if ((byId.get(event.id)?.sequence ?? -1) > event.sequence) return
      this.loading.get(event.sessionId)?.set(event.id, event)
      if (event.removed) byId.delete(event.id)
      else byId.set(event.id, toHandoffEvent(event))
      this.publish(event.sessionId, byId)
    })
  }

  private publish(sessionId: string, byId: Map<string, HandoffLifecycleEvent>): void {
    const current = this.getEvents(sessionId)
    const next = Array.from(byId.values()).sort(compareHandoffEventOrder)
    if (sameEvents(current, next)) return

    this.eventsBySession.set(sessionId, next)
    for (const listener of this.listeners) listener()
  }
}

const workspaceHandoffLifecycleClient = new IpcHandoffLifecycleClient(() => window.api?.specialist)

export { IpcHandoffLifecycleClient, workspaceHandoffLifecycleClient }
