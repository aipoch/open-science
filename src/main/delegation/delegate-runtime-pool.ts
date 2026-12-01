type PoolEntry<Value> = Readonly<{ value: Value; dispose(): Promise<void> }>

type PoolEntryState<Value> = {
  entry: PoolEntry<Value>
  active: number
  lastUsedAt: number
  idleTimer?: ReturnType<typeof setTimeout>
}

type DelegateRuntimePoolOptions<Value> = Readonly<{
  /** How long an unused runtime keeps its process before it is closed. */
  idleMs: number
  create(key: string): Promise<PoolEntry<Value>>
  now?: () => number
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void
  onDisposeError?: (key: string, error: unknown) => void
  onEmpty?: () => void
}>

/**
 * Shares one framework runtime between the delegated Attempts that resolve the same process
 * configuration. Each Attempt still opens its own provider Session; only the process, its
 * connection, and its configuration are shared.
 *
 * Entries with no active Attempt are closed after `idleMs`, and an expired key never serves a new
 * Attempt: callers drop the key when the configuration it was built from changes.
 */
export class DelegateRuntimePool<Value> {
  private readonly entries = new Map<string, PoolEntryState<Value>>()
  private readonly creating = new Map<string, Promise<PoolEntryState<Value>>>()
  private readonly closing = new Map<string, Promise<void>>()
  private readonly now: () => number
  private readonly setTimer: NonNullable<DelegateRuntimePoolOptions<Value>['setTimer']>
  private readonly clearTimer: NonNullable<DelegateRuntimePoolOptions<Value>['clearTimer']>
  private closed = false

  constructor(private readonly options: DelegateRuntimePoolOptions<Value>) {
    if (!Number.isFinite(options.idleMs) || options.idleMs < 0) {
      throw new Error('Delegate runtime pool idle time must be a non-negative number.')
    }
    this.now = options.now ?? (() => Date.now())
    this.setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms))
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle))
  }

  async acquire(key: string): Promise<Value> {
    if (this.closed) throw new Error('Delegate runtime pool is closed.')
    let state = this.entries.get(key)
    if (!state) {
      let creating = this.creating.get(key)
      if (!creating) {
        creating = this.createEntry(key).finally(() => {
          this.creating.delete(key)
          this.notifyIfEmpty()
        })
        this.creating.set(key, creating)
      }
      state = await creating
      if (this.closed) throw new Error('Delegate runtime pool is closed.')
    }
    state.active += 1
    state.lastUsedAt = this.now()
    if (state.idleTimer) {
      this.clearTimer(state.idleTimer)
      state.idleTimer = undefined
    }
    return state.entry.value
  }

  private async createEntry(key: string): Promise<PoolEntryState<Value>> {
    const previous = this.closing.get(key)
    if (previous) {
      await previous
      if (this.closed) throw new Error('Delegate runtime pool is closed.')
    }
    const entry = await this.options.create(key)
    if (this.closed) {
      await this.disposeEntry(key, entry)
      throw new Error('Delegate runtime pool is closed.')
    }
    const state = { entry, active: 0, lastUsedAt: this.now() }
    this.entries.set(key, state)
    return state
  }

  /** Called once per successful `acquire`, after the Attempt's provider Session is gone. */
  release(key: string): void {
    const state = this.entries.get(key)
    if (!state) return
    state.active = Math.max(0, state.active - 1)
    state.lastUsedAt = this.now()
    if (state.active === 0) this.armIdleTimer(key, state)
  }

  /** Drops a key so the next Attempt with that configuration starts a fresh process. */
  async retire(key: string): Promise<void> {
    const state = this.entries.get(key)
    if (!state) return
    if (state.active > 0) {
      // In-flight Attempts keep their process; close it once they release it.
      state.lastUsedAt = 0
      return
    }
    await this.closeEntry(key, state)
  }

  /**
   * Drops a key after its process proved unusable (crash or lost connection). In-flight Attempts
   * fail on their own; later Attempts must never attach to the dead runtime.
   */
  async evict(key: string): Promise<void> {
    const state = this.entries.get(key)
    if (!state) return
    await this.closeEntry(key, state)
  }

  async dispose(): Promise<void> {
    this.closed = true
    for (const [key, state] of this.entries) void this.closeEntry(key, state)
    await Promise.allSettled([...this.creating.values(), ...this.closing.values()])
  }

  private notifyIfEmpty(): void {
    if (!this.entries.size && !this.creating.size && !this.closing.size) this.options.onEmpty?.()
  }

  private armIdleTimer(key: string, state: PoolEntryState<Value>): void {
    if (state.idleTimer) return
    state.idleTimer = this.setTimer(() => {
      state.idleTimer = undefined
      if (this.entries.get(key) !== state || state.active > 0) return
      const idleFor = this.now() - state.lastUsedAt
      if (idleFor < this.options.idleMs) {
        this.armIdleTimer(key, state)
        return
      }
      void this.closeEntry(key, state)
    }, this.options.idleMs)
    // Do not keep the app alive only to close an idle runtime.
    state.idleTimer.unref?.()
  }

  private async closeEntry(key: string, state: PoolEntryState<Value>): Promise<void> {
    if (this.entries.get(key) !== state) return
    if (state.idleTimer) {
      this.clearTimer(state.idleTimer)
      state.idleTimer = undefined
    }
    this.entries.delete(key)
    const closing = Promise.resolve()
      .then(() => this.disposeEntry(key, state.entry))
      .finally(() => {
        this.closing.delete(key)
        this.notifyIfEmpty()
      })
    this.closing.set(key, closing)
    await closing
  }

  private async disposeEntry(key: string, entry: PoolEntry<Value>): Promise<void> {
    try {
      await entry.dispose()
    } catch (error) {
      this.options.onDisposeError?.(key, error)
    }
  }
}
