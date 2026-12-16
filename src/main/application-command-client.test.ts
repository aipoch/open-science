import { describe, expect, it, vi } from 'vitest'

import type { ApplicationCommandByNameDispatcher } from './application-command-composition'
import type { ApplicationCallerLease, ApplicationInvocation } from './application-command-router'
import { createCallerContext, createWebCallerContext } from './caller-context'
import { createApplicationCommandClient } from './application-command-client'
import { callerLeaseOwnershipKey } from './caller-lifecycle'

describe('Application command client', () => {
  it('reuses a caller lease until release, then replaces and aborts it', async () => {
    const invocations: ApplicationInvocation<readonly unknown[]>[] = []
    const dispatcher: ApplicationCommandByNameDispatcher = {
      commandNames: () => ['projects:list'],
      invoke: vi.fn(async (_commandName, invocation) => {
        invocations.push(invocation)
        return invocation.args
      })
    }
    const client = createApplicationCommandClient()
    const callerContext = createWebCallerContext('browser-1')

    await client.invoke(dispatcher, 'projects:list', callerContext, ['first'])
    await client.invoke(dispatcher, 'projects:list', callerContext, ['second'])

    expect(invocations[1]?.callerLease).toBe(invocations[0]?.callerLease)
    expect(invocations[0]?.callerLease.isCurrent()).toBe(true)

    client.releaseClient('web', 'browser-1')
    expect(invocations[0]?.callerLease.signal.aborted).toBe(true)
    expect(invocations[0]?.callerLease.isCurrent()).toBe(false)

    await client.invoke(dispatcher, 'projects:list', callerContext, ['third'])
    expect(invocations[2]?.callerLease).not.toBe(invocations[0]?.callerLease)
    expect(invocations[2]?.callerLease.generation).toBeGreaterThan(
      invocations[0]?.callerLease.generation ?? 0
    )
  })

  it('aborts every caller on disposal and rejects later invocations as a promise', async () => {
    let invocation: ApplicationInvocation<readonly unknown[]> | undefined
    const dispatcher: ApplicationCommandByNameDispatcher = {
      commandNames: () => ['projects:list'],
      invoke: vi.fn(async (_commandName, current) => {
        invocation = current
        return undefined
      })
    }
    const client = createApplicationCommandClient()
    const callerContext = createWebCallerContext('browser-disposed')

    await client.invoke(dispatcher, 'projects:list', callerContext, [])
    client.dispose()

    expect(invocation?.callerLease.signal.aborted).toBe(true)
    await expect(client.invoke(dispatcher, 'projects:list', callerContext, [])).rejects.toThrow(
      'Application command client is disposed.'
    )
    expect(dispatcher.invoke).toHaveBeenCalledOnce()
  })

  it('keeps caller leases isolated by surface when client ids match', async () => {
    const invocations: ApplicationInvocation<readonly unknown[]>[] = []
    const dispatcher: ApplicationCommandByNameDispatcher = {
      commandNames: () => ['projects:list'],
      invoke: vi.fn(async (_commandName, invocation) => {
        invocations.push(invocation)
        return undefined
      })
    }
    const client = createApplicationCommandClient()
    const web = createWebCallerContext('shared-client')
    const task = createCallerContext({
      clientId: 'shared-client',
      lifecycleClientId: 'web:shared-client',
      leaseId: 'shared-client',
      surface: 'task',
      location: 'local',
      principalKind: 'automation',
      actionOrigin: 'automation'
    })

    await client.invoke(dispatcher, 'projects:list', web, [])
    await client.invoke(dispatcher, 'projects:list', task, [])
    client.releaseClient('web', 'shared-client')

    expect(invocations[0]?.callerLease.signal.aborted).toBe(true)
    expect(invocations[1]?.callerLease.signal.aborted).toBe(false)
    expect(invocations[1]?.callerLease.isCurrent()).toBe(true)
  })

  it.each(['deadline', 'invocation'] as const)(
    'cancels only the executing PDF lease on %s abort',
    async (reason) => {
      vi.useFakeTimers()
      const client = createApplicationCommandClient()
      const context = createWebCallerContext('pdf-caller')
      const parent = client.leaseFor(context)
      const invocation = new AbortController()
      const entered = Promise.withResolvers<ApplicationCallerLease>()
      const stopped = vi.fn()
      const channel = 'pdf-translation:generate-pdf'
      const dispatcher: ApplicationCommandByNameDispatcher = {
        commandNames: () => [channel],
        invoke: vi.fn(async (_name, { callerLease, args }) => {
          if (!args.length) return { available: true }
          return new Promise((_, reject) => {
            callerLease.signal.addEventListener(
              'abort',
              () => {
                stopped()
                reject(callerLease.signal.reason)
              },
              { once: true }
            )
            entered.resolve(callerLease)
          })
        })
      }
      try {
        const pending = client.invoke(
          dispatcher,
          channel,
          context,
          ['PDF'],
          { acceptPayload: 1 },
          invocation.signal
        )
        const settled = Promise.allSettled([pending])
        const scoped = await entered.promise
        expect(scoped).not.toBe(parent)
        expect(scoped.owner).toBe(parent)
        expect(callerLeaseOwnershipKey(scoped)).toBe(callerLeaseOwnershipKey(parent))
        expect(scoped.isCurrent()).toBe(true)
        if (reason === 'deadline') {
          await vi.advanceTimersByTimeAsync(3 * 60_000)
          expect(await settled).toMatchObject([
            { status: 'rejected', reason: { code: 'payload-write-unconfirmed' } }
          ])
          expect(invocation.signal.aborted).toBe(false)
        } else {
          invocation.abort()
          expect(await settled).toEqual([{ status: 'rejected', reason: invocation.signal.reason }])
        }
        expect(stopped).toHaveBeenCalledOnce()
        expect(scoped.isCurrent()).toBe(false)
        expect(parent.signal.aborted).toBe(false)
        expect(client.leaseFor(context)).toBe(parent)
        await expect(
          client.invoke(dispatcher, channel, context, [], { acceptPayload: 1 })
        ).resolves.toEqual({ available: true })
      } finally {
        client.dispose()
        vi.useRealTimers()
      }
    }
  )

  it('cancels a queued save without cancelling its active document transfer', async () => {
    const client = createApplicationCommandClient()
    const context = createWebCallerContext('waiting-save')
    const channel = 'sessions:save-session'
    const dispatcher: ApplicationCommandByNameDispatcher = {
      commandNames: () => [channel],
      invoke: vi.fn(async () => 'saved')
    }
    const options = { acceptPayload: 1 as const }
    const descriptor = (await client.invoke(dispatcher, channel, context, [], {
      ...options,
      transfer: { kind: 'upload', byteLength: 10 }
    })) as { $payload: { snapshotId: string } }
    const cancellation = new AbortController()
    const pending = client.invoke(dispatcher, channel, context, [], options, cancellation.signal)
    const reason = new Error('cancelled wait')
    const cancelled = expect(pending).rejects.toBe(reason)
    cancellation.abort(reason)
    try {
      await cancelled
      expect(dispatcher.invoke).not.toHaveBeenCalled()
    } finally {
      await client.invoke(dispatcher, channel, context, [], {
        ...options,
        transfer: { kind: 'release', snapshotId: descriptor.$payload.snapshotId }
      })
      client.dispose()
    }
  })

  it('keeps payload transfer identity stable when an invocation has cancellation', async () => {
    const dispatcher: ApplicationCommandByNameDispatcher = {
      commandNames: () => ['sessions:load-one'],
      invoke: vi.fn(async () => ({ text: 'x'.repeat(10 * 1024 * 1024) }))
    }
    const client = createApplicationCommandClient()
    const context = createWebCallerContext('payload-transfer')
    const cancellation = new AbortController()

    const descriptor = (await client.invoke(
      dispatcher,
      'sessions:load-one',
      context,
      [],
      { acceptPayload: 1 },
      cancellation.signal
    )) as { $payload: { snapshotId: string; byteLength: number } }
    expect(descriptor.$payload.byteLength).toBeGreaterThan(0)

    const page = await client.invoke(
      dispatcher,
      'sessions:load-one',
      context,
      [],
      {
        acceptPayload: 1,
        transfer: {
          kind: 'read',
          snapshotId: descriptor.$payload.snapshotId,
          offset: 0
        }
      },
      cancellation.signal
    )
    expect(page).toMatchObject({ offset: 0 })

    await client.invoke(
      dispatcher,
      'sessions:load-one',
      context,
      [],
      {
        acceptPayload: 1,
        transfer: { kind: 'release', snapshotId: descriptor.$payload.snapshotId }
      },
      cancellation.signal
    )
    client.dispose()
  })
})

it.each(['projects:list', 'sessions:load-one'])(
  'preserves dispatcher authorization errors for %s without payload negotiation',
  async (channel) => {
    const original = new Error('Original command authorization failure.')
    const dispatcher: ApplicationCommandByNameDispatcher = {
      commandNames: () => [channel],
      invoke: vi.fn(async () => {
        throw original
      })
    }
    const client = createApplicationCommandClient()
    const context = createWebCallerContext('expired', { isAuthorizationCurrent: () => false })
    try {
      await expect(client.invoke(dispatcher, channel, context, [])).rejects.toBe(original)
      expect(dispatcher.invoke).toHaveBeenCalledOnce()
    } finally {
      client.dispose()
    }
  }
)
