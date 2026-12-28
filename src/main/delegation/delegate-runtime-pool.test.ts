import { describe, expect, it, vi, type Mock } from 'vitest'

import { DelegateIdleBudget, DelegateRuntimePool } from './delegate-runtime-pool'

type Runtime = { readonly key: string }

type Harness = Readonly<{
  pool: DelegateRuntimePool<Runtime>
  create: Mock<(key: string) => Promise<{ value: Runtime; dispose(): Promise<void> }>>
  disposed: string[]
  timers: Array<{ callback: () => void; ms: number }>
  now: { value: number }
  fire(): Promise<void>
}>

const createHarness = (idleMs = 1000, idleBudget?: DelegateIdleBudget): Harness => {
  const timers: Array<{ callback: () => void; ms: number }> = []
  const disposed: string[] = []
  const now = { value: 0 }
  const create = vi.fn(async (key: string) => ({
    value: { key },
    async dispose() {
      disposed.push(key)
    }
  }))
  const pool = new DelegateRuntimePool<Runtime>({
    idleMs,
    idleBudget,
    create: (key) => create(key),
    now: () => now.value,
    setTimer: (callback, ms) => {
      const handle = { callback, ms } as unknown as ReturnType<typeof setTimeout>
      timers.push({ callback, ms })
      return handle
    },
    clearTimer: () => undefined
  })
  const fire = async (): Promise<void> => {
    const timer = timers.shift()
    timer?.callback()
    await new Promise((resolve) => setImmediate(resolve))
  }
  return { pool, create, disposed, timers, now, fire }
}

describe('DelegateRuntimePool', () => {
  it('retains the two most recently released runtimes across pools, excluding active leases', async () => {
    const budget = new DelegateIdleBudget()
    const a = createHarness(1000, budget)
    const b = createHarness(1000, budget)
    const busy = await a.pool.acquire('busy', undefined)
    a.pool.release('busy')
    await b.pool.acquire('old', undefined)
    b.pool.release('old')
    expect(await a.pool.acquire('busy', undefined)).toBe(busy)
    for (const key of ['next', 'last']) {
      await a.pool.acquire(key, undefined)
      a.pool.release(key)
    }
    await new Promise((resolve) => setImmediate(resolve))
    expect(a.disposed).toEqual([])
    expect(b.disposed).toEqual(['old'])
    a.pool.release('busy')
    await new Promise((resolve) => setImmediate(resolve))
    expect(a.disposed).toEqual(['next'])
    await Promise.all([a.pool.dispose(), b.pool.dispose()])
    expect(a.disposed.sort()).toEqual(['busy', 'last', 'next'])
  })

  it('shares one runtime between concurrent Attempts with the same key', async () => {
    const { pool, create } = createHarness()
    const first = await pool.acquire('a')
    const second = await pool.acquire('a')
    expect(second).toBe(first)
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('creates a separate runtime per key', async () => {
    const { pool, create } = createHarness()
    expect(await pool.acquire('a')).not.toBe(await pool.acquire('b'))
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('deduplicates concurrent creation of the same key without disposing the winner', async () => {
    const { pool, create, disposed } = createHarness()
    const [first, second] = await Promise.all([pool.acquire('a'), pool.acquire('a')])
    expect(first).toBe(second)
    expect(create).toHaveBeenCalledTimes(1)
    expect(disposed).toEqual([])
  })

  it('keeps an active entry after its idle timer fires', async () => {
    const { pool, disposed, fire } = createHarness(1000)
    await pool.acquire('a')
    await fire()
    expect(disposed).toEqual([])
  })

  it('disposes an entry once every Attempt released it and the idle time passed', async () => {
    const { pool, disposed, now, fire } = createHarness(1000)
    await pool.acquire('a')
    pool.release('a')
    now.value = 500
    await fire()
    expect(disposed).toEqual([])
    now.value = 1001
    await fire()
    expect(disposed).toEqual(['a'])
  })

  it('recreates a runtime after the idle entry was closed', async () => {
    const { pool, create, now, fire } = createHarness(1000)
    await pool.acquire('a')
    pool.release('a')
    now.value = 5000
    await fire()
    await pool.acquire('a')
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('retires an idle key immediately', async () => {
    const { pool, disposed } = createHarness()
    await pool.acquire('a')
    pool.release('a')
    await pool.retire('a')
    expect(disposed).toEqual(['a'])
  })

  it('waits for siblings and confirmed disposal before admitting same-key waiters', async () => {
    const { pool, create } = createHarness()
    const reaped = Promise.withResolvers<void>()
    const dispose = vi.fn(() => reaped.promise)
    const old = { key: 'a' }
    create.mockResolvedValueOnce({ value: old, dispose })
    await pool.acquire('a')
    await pool.acquire('a')
    const retirement = pool.retire('a', old)
    pool.release('a', old)
    const next = Promise.all([pool.acquire('a'), pool.acquire('a')])
    await pool.acquire('other')
    expect(dispose).not.toHaveBeenCalled()
    pool.release('a', old)
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce())
    expect(create.mock.calls).toEqual([['a'], ['other']])
    reaped.resolve()
    await retirement
    const [first, second] = await next
    expect(first).toBe(second)
    expect(first).not.toBe(old)
    await pool.evict('a', old)
    expect(await pool.acquire('a')).toBe(first)
    expect(create.mock.calls).toEqual([['a'], ['other'], ['a']])
  })

  it('retains failed cleanup for retry and never starts a replacement without proof', async () => {
    const { pool, create } = createHarness()
    const old = { key: 'a' }
    const error = new Error('process still running')
    const dispose = vi.fn<() => Promise<void>>().mockRejectedValue(error)
    create.mockResolvedValueOnce({ value: old, dispose })
    await pool.acquire('a')
    pool.release('a', old)
    await expect(pool.retire('a', old)).rejects.toBe(error)
    await expect(pool.acquire('a')).rejects.toBe(error)
    expect(create).toHaveBeenCalledOnce()
    dispose.mockResolvedValue(undefined)
    await pool.retire('a', old)
    expect(await pool.acquire('a')).not.toBe(old)
    expect(dispose).toHaveBeenCalledTimes(3)
  })

  it('closes every entry on dispose and rejects later acquisition', async () => {
    const { pool, disposed } = createHarness()
    await pool.acquire('a')
    await pool.acquire('b')
    await pool.dispose()
    expect(disposed.sort()).toEqual(['a', 'b'])
    await expect(pool.acquire('a')).rejects.toThrow(/closed/)
  })

  it('notifies its owner when an unused pool closes', async () => {
    const onEmpty = vi.fn()
    const pool = new DelegateRuntimePool({ idleMs: 1000, create: vi.fn(), onEmpty })
    await pool.dispose()
    expect(onEmpty).toHaveBeenCalledOnce()
  })

  it('uses the acquiring Attempt configuration when recreating an idle key', async () => {
    const create = vi.fn(async (_key: string, config: string) => ({
      value: config,
      dispose: async () => undefined
    }))
    const pool = new DelegateRuntimePool<string, string>({ idleMs: 1000, create })
    expect(await pool.acquire('a', 'first')).toBe('first')
    pool.release('a')
    await pool.retire('a')
    expect(await pool.acquire('a', 'second')).toBe('second')
    await pool.dispose()
  })

  it('rejects disposal until every retained runtime confirms cleanup', async () => {
    const { pool, create, disposed } = createHarness()
    const dispose = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('tree still alive'))
    create.mockResolvedValueOnce({ value: { key: 'a' }, dispose })
    await pool.acquire('a')
    await pool.acquire('b')
    await expect(pool.dispose()).rejects.toThrow(/disposal is unconfirmed/)
    expect(disposed).toEqual(['b'])
    await pool.dispose()
    expect(dispose).toHaveBeenCalledTimes(2)
  })

  it('disposes a runtime that finished starting after the pool closed', async () => {
    const { pool, disposed, timers } = createHarness()
    const acquisition = pool.acquire('a')
    await pool.dispose()
    await expect(acquisition).rejects.toThrow(/closed/)
    // The idle timer is armed only for entries that survive; a closed pool must not keep it.
    expect(disposed).toEqual(['a'])
    expect(timers).toHaveLength(0)
  })

  it.each(['starting', 'evicting'] as const)(
    'joins cleanup exactly once while %s',
    async (phase) => {
      const { pool, create } = createHarness()
      const started = Promise.withResolvers<void>()
      const reaped = Promise.withResolvers<void>()
      const dispose = vi.fn(() => reaped.promise)
      create.mockImplementation(async (key) => {
        await started.promise
        return { value: { key }, dispose }
      })
      const acquisitions = Promise.allSettled([pool.acquire('a'), pool.acquire('a')])
      if (phase === 'evicting') {
        started.resolve()
        await acquisitions
        void pool.evict('a')
      }
      const finished = vi.fn()
      const shutdown = pool.dispose().then(finished)
      started.resolve()
      await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce())
      expect(finished).not.toHaveBeenCalled()
      reaped.resolve()
      await shutdown
      const outcomes = await acquisitions
      expect(outcomes.map((item) => item.status)).toEqual(
        phase === 'starting' ? ['rejected', 'rejected'] : ['fulfilled', 'fulfilled']
      )
      expect(dispose).toHaveBeenCalledOnce()
    }
  )
})
