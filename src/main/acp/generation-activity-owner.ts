export type AcpGenerationActivityBlockers = Readonly<{
  reconnect: boolean
  retirement: boolean
}>
export type AcpGenerationStartupToken = symbol

type AcpGenerationActivityOwnerOptions = Readonly<{
  activityChanged: () => void
  hasActivePrompts: () => boolean
  hasActiveReviewerSessions: () => boolean
  observeWork?: () => () => void
}>

// Owns the balanced leases and startup membership for one backend generation. Transition intent stays
// in AcpConnectionTransitionOwner, which observes only this immutable blocker projection.
export class AcpGenerationActivityOwner {
  private activityLeaseCount = 0
  private operationLeaseCount = 0
  private reviewerStartupCount = 0
  private readonly startupTokens = new Set<AcpGenerationStartupToken>()
  private readonly promptReloadWaiters = new Set<() => void>()
  private additionalActivity: (() => boolean) | undefined

  constructor(private readonly options: AcpGenerationActivityOwnerOptions) {}

  diagnosticSnapshot(): Record<string, number | boolean> {
    return {
      ...this.blockers(),
      activePrompts: this.options.hasActivePrompts(),
      activeReviewers: this.options.hasActiveReviewerSessions(),
      activityLeases: this.activityLeaseCount,
      operationLeases: this.operationLeaseCount,
      startups: this.startupTokens.size,
      additionalActivity: this.additionalActivity?.() === true
    }
  }

  blockers(): AcpGenerationActivityBlockers {
    const reconnect = this.blocksLiveEffortChange() || this.startupTokens.size > 0
    return Object.freeze({
      reconnect,
      retirement: reconnect || this.operationLeaseCount > 0
    })
  }

  blocksLiveEffortChange(): boolean {
    return (
      this.options.hasActivePrompts() ||
      this.options.hasActiveReviewerSessions() ||
      this.additionalActivity?.() === true ||
      this.activityLeaseCount > 0
    )
  }

  bindAdditionalActivity(probe: () => boolean): void {
    if (this.additionalActivity) {
      throw new Error('ACP generation additional activity is already bound.')
    }
    this.additionalActivity = probe
  }

  activityChanged(): void {
    this.options.activityChanged()
    if (this.promptReloadWaiters.size === 0 || this.promptReloadBlocked()) return
    for (const resolve of this.promptReloadWaiters) resolve()
  }

  async withReviewerStartup<T>(work: () => Promise<T>): Promise<T> {
    this.reviewerStartupCount += 1
    try {
      return await work()
    } finally {
      this.reviewerStartupCount -= 1
      this.activityChanged()
    }
  }

  async runPromptReload<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    while (this.promptReloadBlocked()) {
      signal.throwIfAborted()
      const ready = Promise.withResolvers<void>()
      const wakeOnAbort = (): void => ready.resolve()
      this.promptReloadWaiters.add(ready.resolve)
      signal.addEventListener('abort', wakeOnAbort, { once: true })
      try {
        await ready.promise
      } finally {
        this.promptReloadWaiters.delete(ready.resolve)
        signal.removeEventListener('abort', wakeOnAbort)
      }
    }
    signal.throwIfAborted()
    // Start teardown in the same turn as the final activity check.
    return work()
  }

  private promptReloadBlocked(): boolean {
    // Reload waits for Reviewer startup, live Reviewer sessions, and active primary interactions.
    // Reviewer correction can itself send a primary turn while holding the workflow lease.
    return (
      this.reviewerStartupCount > 0 ||
      this.options.hasActiveReviewerSessions() ||
      this.options.hasActivePrompts()
    )
  }

  async withOperation<T>(work: () => Promise<T>): Promise<T> {
    const endObservation = this.options.observeWork?.()
    this.operationLeaseCount += 1
    try {
      this.activityChanged()
      return await work()
    } finally {
      this.operationLeaseCount -= 1
      endObservation?.()
      this.activityChanged()
    }
  }

  async withActivity<T>(work: () => Promise<T>): Promise<T> {
    const endObservation = this.options.observeWork?.()
    this.activityLeaseCount += 1
    try {
      this.activityChanged()
      return await work()
    } finally {
      this.activityLeaseCount -= 1
      endObservation?.()
      this.activityChanged()
    }
  }

  acquireStartup(token: AcpGenerationStartupToken): void {
    this.changeStartupFacts(() => this.startupTokens.add(token))
  }

  releaseStartup(token: AcpGenerationStartupToken): void {
    this.changeStartupFacts(() => this.startupTokens.delete(token))
  }

  invalidateStartups(): void {
    this.changeStartupFacts(() => this.startupTokens.clear())
  }

  private changeStartupFacts(change: () => void): void {
    // Session and Reviewer startups run inside an operation. Coalesce their synchronous
    // startup-token-to-active-owner handoff so transition arbitration never observes a false idle gap.
    if (this.operationLeaseCount > 0) {
      change()
      return
    }
    this.changeFacts(change)
  }

  private changeFacts(change: () => void): void {
    const before = this.blockers()
    change()
    const after = this.blockers()
    if (before.reconnect !== after.reconnect || before.retirement !== after.retirement) {
      this.activityChanged()
    }
  }
}
