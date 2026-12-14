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

  const queue = {
    enqueue(draft: T, delayMs = 0): void {
      pending = { draft }
      const delayed = timer !== undefined
      clearTimeout(timer)
      timer = undefined
      if (delayMs > 0) {
        timer = setTimeout(() => queue.enqueue(draft), delayMs)
        if (!running && !delayed) onStateChange(failure)
        return
      }
      if (running) return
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
    },
    async flush(): Promise<boolean> {
      while (pending || running) {
        if (pending) queue.enqueue(pending.draft)
        await running
      }
      return !failure
    },
    discardPending(): void {
      clearTimeout(timer)
      timer = undefined
      pending = undefined
    },
    isSaving: (): boolean => Boolean(running),
    hasUnsavedChanges: (): boolean => Boolean(pending || running || failure)
  }
  return queue
}
