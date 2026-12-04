import { createSessionEventHydrator } from '../shared/session-event-hydrator'
import { isWebRpcEventChannel } from '../shared/web-rpc-contract'
import { projectSessionEventPayload } from './session-event-payload'
import { stringifyRpcJson } from './rpc-json'

type Event = { channel: string; payload: unknown }

const MAX_EVENTS = 2048
const MAX_BYTES = 16 * 1024 * 1024

// Only catalogued channel names may enter the exported diagnostics.
const diagnosticChannel = (channel: string): string =>
  isWebRpcEventChannel(channel) ? channel : 'other'

// Reconciliation retains small invalidations; complete Session objects are loaded only for replay.
export function createDesktopRecoveryEventBuffer(): {
  push(event: Event): void
  drain(options: {
    load(request: { projectId: string; sessionId: string }): Promise<unknown>
    deliver(event: Event): void
    signal: AbortSignal
  }): Promise<void>
  clear(): void
} {
  let events: { event: Event; bytes: number }[] = []
  let resetAt = performance.now()
  let bytes = 0
  let failure: Error | undefined
  let hydrator: ReturnType<typeof createSessionEventHydrator> | undefined
  let cancelDrain: (() => void) | undefined
  return {
    push(event) {
      if (failure) throw failure
      const projected = { ...event, payload: projectSessionEventPayload(event) }
      const size = Buffer.byteLength(stringifyRpcJson(projected))
      if (hydrator) {
        hydrator.receive(projected, size)
        return
      }
      const countExceeded = events.length >= MAX_EVENTS
      const bytesExceeded = bytes + size > MAX_BYTES
      if (countExceeded || bytesExceeded) {
        const channels = new Map<string, { count: number; bytes: number }>()
        for (const entry of events) {
          const channel = diagnosticChannel(entry.event.channel)
          const totals = channels.get(channel) ?? { count: 0, bytes: 0 }
          totals.count++
          totals.bytes += entry.bytes
          channels.set(channel, totals)
        }
        const metric = bytesExceeded ? 'bytes' : 'count'
        const topChannels = [...channels].sort((a, b) => b[1][metric] - a[1][metric]).slice(0, 5)
        failure = Object.assign(new Error('Desktop recovery event budget exceeded.'), {
          details: JSON.stringify({
            countExceeded,
            bytesExceeded,
            queuedEvents: events.length,
            queuedBytes: bytes,
            incomingChannel: diagnosticChannel(event.channel),
            incomingBytes: size,
            elapsedSinceResetMs: Math.round(performance.now() - resetAt),
            topQueuedChannels: Object.fromEntries(topChannels)
          })
        })
        throw failure
      }
      bytes += size
      events.push({ event: projected, bytes: size })
    },
    async drain(options) {
      if (failure) throw failure
      options.signal.throwIfAborted()
      let current: typeof hydrator
      const aborted = (): void => cancelDrain?.()
      try {
        await new Promise<void>((resolve, reject) => {
          cancelDrain = () => {
            current?.dispose()
            reject(new Error('Desktop recovery canceled.'))
          }
          options.signal.addEventListener('abort', aborted, { once: true })
          current = createSessionEventHydrator({
            load: options.load,
            deliver: (event) => {
              options.signal.throwIfAborted()
              options.deliver(event)
            },
            onFailure: () => {
              failure = new Error('Desktop recovery event replay failed.')
              reject(failure)
            }
          })
          hydrator = current
          const pending = events
          events = []
          bytes = 0
          for (const entry of pending) current.receive(entry.event, entry.bytes)
          current.whenIdle(resolve)
        })
      } finally {
        options.signal.removeEventListener('abort', aborted)
        current?.dispose()
        if (hydrator === current) {
          hydrator = undefined
          cancelDrain = undefined
        }
      }
    },
    clear() {
      resetAt = performance.now()
      cancelDrain?.()
      hydrator = undefined
      cancelDrain = undefined
      events = []
      bytes = 0
      failure = undefined
    }
  }
}
