import { describe, expect, it, vi } from 'vitest'

import { createSettingsWriteCoordinator } from './settings-write-coordinator'

const deferred = <T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
} => {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

describe('settings write coordinator', () => {
  it('waits for the last queued folder selection before acknowledging quit', async () => {
    const writes = createSettingsWriteCoordinator(vi.fn())
    const gate = deferred<void>()
    const saved = vi.fn()
    const first = writes.beginOptimistic('projectFilesFilter', undefined).run(() => gate.promise)
    const second = writes.beginOptimistic('projectFilesFilter', undefined).run(async () => saved())
    const flushed = writes.flushProjectFilesFilter()
    expect(saved).not.toHaveBeenCalled()
    gate.resolve()
    await flushed
    expect(saved).toHaveBeenCalledOnce()
    await Promise.all([first, second])
  })

  it('fences stale same-key writes and preserves later cross-key failures', () => {
    const errors: Array<string | undefined> = []
    const writes = createSettingsWriteCoordinator((error) => errors.push(error))

    const stale = writes.begin('reasoningEffort')
    const current = writes.begin('reasoningEffort')
    stale.fail('reasoning-effort')
    current.fail('reasoning-effort')

    const clearsExisting = writes.begin('notifications')
    writes.begin('appIcon').fail('app-icon')
    clearsExisting.succeed()

    expect(errors).toEqual(['reasoning-effort', 'reasoning-effort app-icon', 'app-icon'])
  })

  it('serializes one preference while unrelated preferences remain independent', async () => {
    const writes = createSettingsWriteCoordinator(vi.fn())
    const firstGate = deferred<string>()
    const order: string[] = []
    const first = writes.beginOptimistic<string>('reasoningEffort', 'default')
    const second = writes.beginOptimistic<string>('reasoningEffort', 'default')

    const firstPending = first.run(() => {
      order.push('reasoning:first')
      return firstGate.promise
    })
    const secondPending = second.run(async () => {
      order.push('reasoning:second')
      return 'max'
    })
    const unrelatedPending = writes
      .beginOptimistic<boolean>('notifications', true)
      .run(async () => {
        order.push('notifications')
        return false
      })

    await unrelatedPending
    expect(order).toEqual(['reasoning:first', 'notifications'])

    firstGate.resolve('high')
    await Promise.all([firstPending, secondPending])
    expect(order).toEqual(['reasoning:first', 'notifications', 'reasoning:second'])
  })

  it('rolls back to the last confirmed value after a queued write fails', async () => {
    const writes = createSettingsWriteCoordinator(vi.fn())
    const first = writes.beginOptimistic<string>('reasoningEffort', 'default')
    const second = writes.beginOptimistic<string>('reasoningEffort', 'default')

    const confirmed = await first.run(async () => 'high')
    first.complete({ value: confirmed })
    await expect(
      second.run(async () => {
        throw new Error('write failed')
      })
    ).rejects.toThrow('write failed')

    expect(second.complete()).toBe('high')
  })

  it('keeps coordinator instances isolated', () => {
    const firstError = vi.fn()
    const secondError = vi.fn()
    const first = createSettingsWriteCoordinator(firstError)
    const second = createSettingsWriteCoordinator(secondError)

    first.begin('notifications').fail('notifications')
    second.begin('notifications').succeed()

    expect(firstError).toHaveBeenLastCalledWith('notifications')
    expect(secondError).toHaveBeenLastCalledWith(undefined)
  })

  it('clears visible failures without cancelling an in-flight write', () => {
    const onError = vi.fn()
    const writes = createSettingsWriteCoordinator(onError)
    const pending = writes.begin('notifications')

    writes.begin('appIcon').fail('app-icon')
    writes.clearFailures()
    pending.fail('notification-content')

    expect(onError.mock.calls.map(([error]) => error)).toEqual([
      'app-icon',
      undefined,
      'notification-content'
    ])
  })
})
