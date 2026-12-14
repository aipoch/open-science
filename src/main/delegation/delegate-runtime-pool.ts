type PoolEntry<Value> = Readonly<{ value: Value; dispose(): Promise<void> }>

type PoolEntryState<Value> = {
  entry: PoolEntry<Value>
  active: number
  lastUsedAt: number
  idleTimer?: ReturnType<typeof setTimeout>
  drained?: PromiseWithResolvers<void>
  closing?: Promise<void>
  forgetIdle?: () => void
}

/** One release-ordered budget across the Session pools owned by a desktop runtime. */
export class DelegateIdleBudget {
  private readonly idle = new Set<() => void>()

  track(close: () => void): () => void {
    this.idle.add(close)
    if (this.idle.size > 2) this.idle.values().next().value!()
    return () => this.idle.delete(close)
  }
}

type DelegateRuntimePoolOptions<Value, Config> = Readonly<{
  /** How long an unused runtime keeps its process before it is closed. */
  idleMs: number
  idleBudget?: DelegateIdleBudget
  create(key: string, config: Config): Promise<PoolEntry<Value>>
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
export class DelegateRuntimePool<Value, Config = void> {
  private readonly entries = new Map<string, PoolEntryState<Value>>()
  private readonly creating = new Map<string, Promise<PoolEntryState<Value>>>()
  private readonly now: () => number
  private readonly setTimer: NonNullable<DelegateRuntimePoolOptions<Value, Config>['setTimer']>
  private readonly clearTimer: NonNullable<DelegateRuntimePoolOptions<Value, Config>['clearTimer']>
  private closed = false

  constructor(private readonly options: DelegateRuntimePoolOptions<Value, Config>) {
    if (!Number.isFinite(options.idleMs) || options.idleMs < 0) {
      throw new Error('Delegate runtime pool idle time must be a non-negative number.')
    }
    this.now = options.now ?? (() => Date.now())
    this.setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms))
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle))
  }

  async acquire(key: string, config: Config): Promise<Value> {
    if (this.closed) throw new Error('Delegate runtime pool is closed.')
    let state = this.entries.get(key)
    if (!state || state.drained) {
      let creating = this.creating.get(key)
      if (!creating) {
        creating = this.createEntry(key, config).finally(() => {
          this.creating.delete(key)
          this.notifyIfEmpty()
        })
        this.creating.set(key, creating)
      }
      state = await creating
      if (this.closed) throw new Error('Delegate runtime pool is closed.')
      if (state.drained) return this.acquire(key, config)
    }
    state.active += 1
    state.forgetIdle?.()
    state.forgetIdle = undefined
    state.lastUsedAt = this.now()
    if (state.idleTimer) {
      this.clearTimer(state.idleTimer)
      state.idleTimer = undefined
    }
    return state.entry.value
  }

  private async createEntry(key: string, config: Config): Promise<PoolEntryState<Value>> {
    const previous = this.entries.get(key)
    if (previous) {
      await this.closeEntry(key, previous)
      if (this.closed) throw new Error('Delegate runtime pool is closed.')
    }
    const entry = await this.options.create(key, config)
    const state = { entry, active: 0, lastUsedAt: this.now() }
    this.entries.set(key, state)
    if (this.closed) {
      await this.closeEntry(key, state)
      throw new Error('Delegate runtime pool is closed.')
    }
    return state
  }

  /** Called once per successful `acquire`, after the Attempt's provider Session is gone. */
  release(key: string, value?: Value): void {
    const state = this.entries.get(key)
    if (!state || (value !== undefined && state.entry.value !== value)) return
    state.active = Math.max(0, state.active - 1)
    state.lastUsedAt = this.now()
    if (state.active === 0) {
      if (state.drained) state.drained.resolve()
      else this.armIdleTimer(key, state)
    }
  }

  /** Stop admission immediately, then wait for the last lease and confirmed disposal. */
  async retire(key: string, value?: Value): Promise<void> {
    const state = this.entries.get(key)
    if (!state || (value !== undefined && state.entry.value !== value)) return
    await this.closeEntry(key, state)
  }

  /**
   * Drops a key after its process proved unusable (crash or lost connection). In-flight Attempts
   * fail on their own; later Attempts must never attach to the dead runtime.
   */
  async evict(key: string, value?: Value): Promise<void> {
    const state = this.entries.get(key)
    if (!state || (value !== undefined && state.entry.value !== value)) return
    await this.closeEntry(key, state, true).catch(() => undefined)
  }

  /** The owner stops scoped work before shutdown. Disposal may force-close outstanding leases. */
  async dispose(): Promise<void> {
    this.closed = true
    if (!this.entries.size && !this.creating.size) {
      this.notifyIfEmpty()
      return
    }
    const results = await Promise.allSettled([
      ...this.creating.values(),
      ...Array.from(this.entries, ([key, state]) => this.closeEntry(key, state, true))
    ])
    // Late acquisitions reject when the pool closes. Only a retained entry lacks cleanup proof.
    if (this.entries.size > 0) {
      throw new AggregateError(
        results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : [])),
        'Shared delegate runtime disposal is unconfirmed.'
      )
    }
  }

  private notifyIfEmpty(): void {
    if (!this.entries.size && !this.creating.size) this.options.onEmpty?.()
  }

  private armIdleTimer(key: string, state: PoolEntryState<Value>): void {
    if (state.idleTimer) return
    if (this.options.idleMs > 0 && !state.forgetIdle) {
      state.forgetIdle = this.options.idleBudget?.track(() => {
        void this.closeEntry(key, state).catch(() => undefined)
      })
    }
    state.idleTimer = this.setTimer(() => {
      state.idleTimer = undefined
      if (this.entries.get(key) !== state || state.active > 0) return
      const idleFor = this.now() - state.lastUsedAt
      if (idleFor < this.options.idleMs) {
        this.armIdleTimer(key, state)
        return
      }
      void this.closeEntry(key, state).catch(() => undefined)
    }, this.options.idleMs)
    // Do not keep the app alive only to close an idle runtime.
    state.idleTimer.unref?.()
  }

  private closeEntry(key: string, state: PoolEntryState<Value>, force = false): Promise<void> {
    state.forgetIdle?.()
    state.forgetIdle = undefined
    if (state.idleTimer) {
      this.clearTimer(state.idleTimer)
      state.idleTimer = undefined
    }
    state.drained ??= Promise.withResolvers<void>()
    if (force || state.active === 0) state.drained.resolve()
    state.closing ??= state.drained.promise
      .then(() => state.entry.dispose())
      .then(() => {
        this.entries.delete(key)
        this.notifyIfEmpty()
      })
      .catch((error: unknown) => {
        // Keep the retired generation in the pool. Reusing the key requires a successful retry.
        state.closing = undefined
        this.options.onDisposeError?.(key, error)
        throw error
      })
    return state.closing
  }
}
