export function createPackageAttachmentDraftSave<T>(
  write: (draft: T) => Promise<void>,
  onStateChange: (error?: { cause: unknown }) => void
): {
  enqueue: (draft: T) => void
  flush: () => Promise<boolean>
  isSaving: () => boolean
  hasUnsavedChanges: () => boolean
} {
  let pending: { draft: T } | undefined
  let running: Promise<void> | undefined
  let failure: { cause: unknown } | undefined

  return {
    enqueue(draft) {
      pending = { draft }
      if (running) return
      running = Promise.resolve().then(async () => {
        while (pending) {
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
    async flush() {
      while (running) await running
      return !failure
    },
    isSaving: () => Boolean(running),
    hasUnsavedChanges: () => Boolean(running || failure)
  }
}
