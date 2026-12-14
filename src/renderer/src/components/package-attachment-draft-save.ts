export function createPackageAttachmentDraftSave<T>(
  write: (draft: T) => Promise<void>,
  onStateChange: (error?: { cause: unknown }) => void
): {
  enqueue: (draft: T, delayMs?: number) => void
  flush: () => Promise<boolean>
  discardPending: () => void
  isSaving: () => boolean
  hasUnsavedChanges: () => boolean
} {
  let pending: { draft: T } | undefined
  let running: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let failure: { cause: unknown } | undefined

  const start = (): void => {
    if (running || !pending || timer !== undefined) return
    running = Promise.resolve().then(async () => {
      while (pending && timer === undefined) {
        const next = pending
        pending = undefined
        try {
          await write(next.draft)
          failure = undefined
        } catch (cause) {
          failure = { cause }
        }
      }
      running = undefined
      onStateChange(failure)
    })
    onStateChange()
  }
  const clearTimer = (): void => {
    clearTimeout(timer)
    timer = undefined
  }

  return {
    enqueue(draft, delayMs = 0) {
      pending = { draft }
      const wasDelayed = timer !== undefined
      clearTimer()
      if (delayMs > 0) {
        timer = setTimeout(() => {
          timer = undefined
          start()
        }, delayMs)
        if (!running && !wasDelayed) onStateChange(failure)
      } else start()
    },
    async flush() {
      while (pending || running) {
        clearTimer()
        start()
        await running
      }
      return !failure
    },
    discardPending() {
      clearTimer()
      pending = undefined
    },
    isSaving: () => Boolean(running),
    hasUnsavedChanges: () => Boolean(pending || running || failure)
  }
}
