import { createDesktopRecoveryEventBuffer } from './desktop-recovery-event-buffer'
import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import { afterEach, expect, it, vi } from 'vitest'
import { ApplicationEventHub } from './application-events'
import { connectDesktopRuntime, type DesktopRuntimeClient } from './desktop-runtime-client'
import { startDesktopRuntimeTransport } from './desktop-runtime-transport'
import { stringifyRpcJson } from './rpc-json'
import { MAX_RUNTIME_PAYLOAD_BYTES } from '../shared/runtime-payload-transfer'
import {
  createSessionFile,
  decodeSessionFile,
  MAX_PERSISTED_SESSION_BYTES,
  sessionApplicationCommandContracts,
  type PersistedChatSession
} from '../shared/session-persistence'

const diagnostics = vi.hoisted(() => ({ warn: vi.fn() }))
vi.mock('@aipoch/diagnostics/node', () => ({
  createLogger: () => ({ warn: diagnostics.warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() })
}))
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.clearAllMocks()
})

it('rejects a released document’s pending results and reads the committed Session after reattaching', async () => {
  const document = randomUUID()
  const readStarted = Promise.withResolvers<void>()
  const writeStarted = Promise.withResolvers<AbortSignal>()
  const resume = Promise.withResolvers<void>()
  let revision = 1
  let reads = 0
  let writes = 0
  const server = await startDesktopRuntimeTransport({
    version: 'test',
    events: new ApplicationEventHub(),
    commands: {
      commandNames: () => ['sessions:load-one', 'sessions:save-session'],
      invoke: async (name, { callerLease }) => {
        if (name === 'sessions:save-session') {
          writes += 1
          revision += 1
          writeStarted.resolve(callerLease.signal)
          await resume.promise
        } else if (++reads === 1) {
          readStarted.resolve()
          await resume.promise
        }
        return { revision }
      }
    }
  })
  cleanups.push(server.close)
  const attach = (): Promise<DesktopRuntimeClient> =>
    connectDesktopRuntime({
      endpoint: server.endpoint,
      onEvent: () => {},
      onDisconnect: () => {}
    })
  const client = await attach()
  cleanups.push(client.close)
  const read = client.invoke(document, 'sessions:load-one', [])
  const write = client.invoke(document, 'sessions:save-session', [])
  const outcomes = Promise.allSettled([read, write])
  try {
    const [, signal] = await Promise.all([readStarted.promise, writeStarted.promise])
    const released = Promise.withResolvers<void>()
    signal.addEventListener('abort', () => released.resolve(), { once: true })
    client.release(document)
    await released.promise
    await expect(write).rejects.toMatchObject({ code: 'payload-write-unconfirmed' })
  } finally {
    resume.resolve()
  }
  expect(await outcomes).toMatchObject([
    { status: 'rejected', reason: { code: 'payload-caller-released' } },
    { status: 'rejected', reason: { code: 'payload-write-unconfirmed' } }
  ])
  const reattached = await attach()
  cleanups.push(reattached.close)
  await expect(reattached.invoke(randomUUID(), 'sessions:load-one', [])).resolves.toEqual({
    revision: 2
  })
  expect(writes).toBe(1)
})

it('preserves the typed disconnect between write result pages and never repeats the mutation', async () => {
  let revision = 1
  const write = vi.fn(async () => ({ revision: ++revision, text: 'x'.repeat(9 * 1024 * 1024) }))
  const server = await startDesktopRuntimeTransport({
    version: 'test',
    events: new ApplicationEventHub(),
    commands: {
      commandNames: () => ['sessions:save-session', 'sessions:load-one'],
      invoke: (name) => (name === 'sessions:save-session' ? write() : Promise.resolve({ revision }))
    }
  })
  cleanups.push(server.close)
  const attach = (): Promise<DesktopRuntimeClient> =>
    connectDesktopRuntime({ endpoint: server.endpoint, onEvent: vi.fn(), onDisconnect: vi.fn() })
  const client = await attach()
  cleanups.push(client.close)
  const originalEmit = WebSocket.prototype.emit
  let firstPageReceived = false
  const frames = vi.spyOn(WebSocket.prototype, 'emit').mockImplementation(function (
    this: WebSocket,
    event,
    ...args
  ) {
    const emitted = originalEmit.call(this, event, ...args)
    const frame = args[0]
    if (
      !firstPageReceived &&
      event === 'message' &&
      Buffer.isBuffer(frame) &&
      frame.toString('utf8', 0, 256).includes('"nextOffset":1048576')
    ) {
      firstPageReceived = true
      // The first response has been delivered and the next request has yet to be sent.
      queueMicrotask(client.close)
    }
    return emitted
  })
  try {
    await expect(client.invoke(randomUUID(), 'sessions:save-session', [])).rejects.toMatchObject({
      code: 'desktop-runtime-disconnected'
    })
    expect(firstPageReceived).toBe(true)
  } finally {
    frames.mockRestore()
  }
  const reattached = await attach()
  cleanups.push(reattached.close)
  await expect(reattached.invoke(randomUUID(), 'sessions:load-one', [])).resolves.toEqual({
    revision: 2
  })
  expect(write).toHaveBeenCalledOnce()
})

function largeReadableSession(): PersistedChatSession {
  // Several ordinary messages; use the production file codec and its canonical graph projection.
  const file = createSessionFile({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Long research session',
    cwd: process.cwd(),
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    messages: Array.from({ length: 20 }, (_, i) => ({
      id: `message-${i}`,
      role: 'user' as const,
      createdAt: 1,
      updatedAt: 2,
      status: 'complete' as const,
      content: 'x'.repeat(512 * 1024),
      eventIds: []
    }))
  })
  const graph = file.session.conversationGraph!
  const rootFrame = graph.frames.find((frame) => frame.id === graph.rootFrameId)!
  graph.branches.push({
    id: 'selected-fork',
    agentFrameId: graph.rootFrameId,
    parentBranchId: rootFrame.activeBranchId,
    forkMessageId: 'message-19',
    headMessageId: 'message-19',
    createdAt: 2,
    updatedAt: 2
  })
  rootFrame.activeBranchId = 'selected-fork'
  expect(Buffer.byteLength(JSON.stringify(file))).toBeLessThan(MAX_PERSISTED_SESSION_BYTES)
  const decoded = decodeSessionFile(file)
  expect(decoded.status).toBe('ok')
  if (decoded.status !== 'ok') throw new Error('Fixture must be a readable persisted Session.')
  expect(decoded.session.messages).toHaveLength(20)
  expect(Buffer.byteLength(stringifyRpcJson(decoded.session))).toBeGreaterThan(16 * 1024 * 1024)
  return decoded.session
}

it('retains capacity for a persisted Session and its active-message projection', () => {
  expect(MAX_RUNTIME_PAYLOAD_BYTES).toBeGreaterThanOrEqual(2 * MAX_PERSISTED_SESSION_BYTES)
})

it('keeps unrelated desktop commands usable after a valid large session update', async () => {
  const session = largeReadableSession()
  const events = new ApplicationEventHub()
  const server = await startDesktopRuntimeTransport({
    version: 'test',
    events,
    commands: {
      commandNames: () => ['projects:list', 'sessions:load-one'],
      invoke: async (name) => (name === 'sessions:load-one' ? session : [])
    }
  })
  cleanups.push(server.close)
  const disconnected = vi.fn()
  const received = vi.fn()
  const client = await connectDesktopRuntime({
    endpoint: server.endpoint,
    onEvent: received,
    onDisconnect: disconnected
  })
  cleanups.push(client.close)
  const document = randomUUID()
  await expect(client.invoke(document, 'projects:list', [])).resolves.toEqual([])
  events.publish('session:updated', { session, originClientId: 'main:runtime-transcript' })
  const result = await client.invoke(document, 'projects:list', []).then(
    () => 'available',
    (error: Error) => error.message
  )
  expect(result, JSON.stringify(diagnostics.warn.mock.calls)).toBe('available')
  expect(disconnected).not.toHaveBeenCalled()
  await vi.waitFor(
    () => {
      expect(diagnostics.warn.mock.calls).toEqual([])
      expect(received).toHaveBeenCalledOnce()
    },
    { timeout: 5000 }
  )
  expect(
    JSON.stringify(received.mock.calls[0][0]) ===
      JSON.stringify({
        channel: 'session:updated',
        payload: { session, originClientId: 'main:runtime-transcript' }
      })
  ).toBe(true)
})

it('loads a session accepted by the persisted-session codec through the desktop boundary', async () => {
  const session = largeReadableSession()
  const server = await startDesktopRuntimeTransport({
    version: 'test',
    events: new ApplicationEventHub(),
    commands: { commandNames: () => ['sessions:load-one'], invoke: async () => session }
  })
  cleanups.push(server.close)
  const client = await connectDesktopRuntime({
    endpoint: server.endpoint,
    onEvent: vi.fn(),
    onDisconnect: vi.fn()
  })
  cleanups.push(client.close)
  const actual = await client.invoke(randomUUID(), 'sessions:load-one', [
    { projectId: session.projectId, sessionId: session.id }
  ])
  expect(JSON.stringify(actual) === JSON.stringify(session)).toBe(true)
})

it.each(['sessions:save-session', 'sessions:update-configuration'])(
  'uploads %s and dispatches the complete mutation exactly once',
  async (channel) => {
    const session = largeReadableSession()
    const invoke = vi.fn(async (_name: string, request: { args: readonly unknown[] }) => {
      const contract =
        channel === 'sessions:save-session'
          ? sessionApplicationCommandContracts.save
          : sessionApplicationCommandContracts.updateConfiguration
      const [saved] = contract.args.parse(request.args)
      expect(JSON.stringify(saved) === JSON.stringify(session)).toBe(true)
      return { ...saved, revision: 1 }
    })
    const server = await startDesktopRuntimeTransport({
      version: 'test',
      events: new ApplicationEventHub(),
      commands: { commandNames: () => [channel], invoke }
    })
    cleanups.push(server.close)
    const client = await connectDesktopRuntime({
      endpoint: server.endpoint,
      onEvent: vi.fn(),
      onDisconnect: vi.fn()
    })
    cleanups.push(client.close)
    const result = await client.invoke(
      randomUUID(),
      channel,
      channel === 'sessions:save-session' ? [session] : [session, 0]
    )
    expect(JSON.stringify(result) === JSON.stringify({ ...session, revision: 1 })).toBe(true)
    expect(invoke).toHaveBeenCalledOnce()
  }
)

// The exact queue extracted from native startup is the seam; the Session uses the persisted codec.
it('retains a valid large Session update received during manual desktop reconciliation', async () => {
  const buffer = createDesktopRecoveryEventBuffer()
  const session = largeReadableSession()
  expect(() =>
    buffer.push({ channel: 'session:updated', payload: { session, originClientId: 'other' } })
  ).not.toThrow()
  const received = vi.fn()
  const load = vi.fn(async () => session)
  await buffer.drain({ load, deliver: received, signal: new AbortController().signal })
  expect(load).toHaveBeenCalledWith({ projectId: session.projectId, sessionId: session.id })
  expect(received).toHaveBeenCalledWith({
    channel: 'session:updated',
    payload: { session, originClientId: 'other' }
  })
})

it('returns the complete large Session after editing its small details request', async () => {
  const session = largeReadableSession()
  const invoke = vi.fn(async (_name: string, request: { args: readonly unknown[] }) => {
    sessionApplicationCommandContracts.editDetails.args.parse(request.args)
    return { ...session, title: 'Renamed' }
  })
  const server = await startDesktopRuntimeTransport({
    version: 'test',
    events: new ApplicationEventHub(),
    commands: { commandNames: () => ['sessions:edit-details'], invoke }
  })
  cleanups.push(server.close)
  const client = await connectDesktopRuntime({
    endpoint: server.endpoint,
    onEvent: vi.fn(),
    onDisconnect: vi.fn()
  })
  cleanups.push(client.close)
  const result = await client.invoke(randomUUID(), 'sessions:edit-details', [
    {
      projectId: session.projectId,
      sessionId: session.id,
      title: 'Renamed',
      description: ''
    }
  ])
  expect(JSON.stringify(result) === JSON.stringify({ ...session, title: 'Renamed' })).toBe(true)
  expect(invoke).toHaveBeenCalledOnce()
})
