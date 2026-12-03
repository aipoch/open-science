// Closing a Side chat tab deletes its saved conversation; switching or collapsing does not.
type PreviewCloseGuardEntry = {
  confirm: (approve: () => void) => void
  shouldConfirm?: () => boolean
}

class PreviewCloseGuards {
  private guards = new Map<string, PreviewCloseGuardEntry>()
  private approved = new Set<string>()

  register(
    id: string,
    confirm: (approve: () => void) => void,
    shouldConfirm?: () => boolean
  ): () => void {
    const entry: PreviewCloseGuardEntry = { confirm, shouldConfirm }
    this.guards.set(id, entry)
    return () => {
      if (this.guards.get(id) === entry) this.guards.delete(id)
    }
  }

  runApproved(ids: string[], action: () => unknown): void {
    const previous = this.approved
    this.approved = new Set([...previous, ...ids])
    try {
      action()
    } finally {
      this.approved = previous
    }
  }

  request(ids: string[], retry: () => unknown): boolean {
    const pending = ids.filter((id) => {
      const entry = this.guards.get(id)
      return Boolean(entry) && !this.approved.has(id) && (entry?.shouldConfirm?.() ?? true)
    })
    if (!pending.length) return true
    const confirm = (index: number): void => {
      if (index === pending.length) {
        this.runApproved(pending, retry)
        return
      }
      const entry = this.guards.get(pending[index])
      if (entry && (entry.shouldConfirm?.() ?? true)) entry.confirm(() => confirm(index + 1))
      else confirm(index + 1)
    }
    confirm(0)
    return false
  }
}
export const previewCloseGuards = new PreviewCloseGuards()
