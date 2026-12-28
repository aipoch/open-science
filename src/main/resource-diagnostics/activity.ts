export type DesktopActivityState = Readonly<{ foreground: boolean; suspended: boolean }>

// Event-driven activity only: observing this state must never poll the OS or start a timer.
export class ResourceActivity {
  private foreground = false
  private suspended = false
  private work = 0
  private readonly listeners = new Set<() => void>()
  private readonly desktopListeners = new Set<
    (state: DesktopActivityState, previous: DesktopActivityState) => void
  >()

  get state(): Readonly<{ sampling: boolean; suspended: boolean }> {
    return {
      sampling: !this.suspended && (this.foreground || this.work > 0),
      suspended: this.suspended
    }
  }

  get desktopState(): DesktopActivityState {
    return {
      foreground: this.foreground,
      suspended: this.suspended
    }
  }

  setDesktop(state: { foreground: boolean; suspended: boolean }): void {
    const previous = this.desktopState
    this.change(() => {
      this.foreground = state.foreground
      this.suspended = state.suspended
    })
    const next = this.desktopState
    if (previous.foreground !== next.foreground || previous.suspended !== next.suspended) {
      for (const listener of this.desktopListeners) {
        try {
          listener(next, previous)
        } catch {
          // Desktop lifecycle observers must not affect each other.
        }
      }
    }
  }

  subscribeDesktop(
    listener: (state: DesktopActivityState, previous: DesktopActivityState) => void
  ): () => void {
    this.desktopListeners.add(listener)
    return () => this.desktopListeners.delete(listener)
  }

  begin(): () => void {
    this.change(() => this.work++)
    let ended = false
    return () => {
      if (ended) return
      ended = true
      this.change(() => this.work--)
    }
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    const end = this.begin()
    try {
      return await work()
    } finally {
      end()
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private change(update: () => void): void {
    const before = this.state
    update()
    const after = this.state
    if (before.sampling === after.sampling && before.suspended === after.suspended) return
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // Diagnostic observers must not affect task admission or completion.
      }
    }
  }
}

export const resourceActivity = new ResourceActivity()
