type Transfer = { name: string; parts: BlobPart[]; size: number }
export type PendingDownload = { id: string; name: string; blob: Blob }

// Completed files still occupy memory until the user accepts or cancels.
export class HostedDownloads {
  private active = new Map<string, Transfer>()
  private pending: PendingDownload[] = []
  private size = 0
  get empty(): boolean {
    return !this.active.size && !this.pending.length
  }
  get first(): PendingDownload | undefined {
    return this.pending[0]
  }
  start(id: string, name: string): boolean {
    if (this.active.size + this.pending.length >= 16 || this.active.has(id)) return false
    this.active.set(id, { name, parts: [], size: 0 })
    return true
  }
  append(id: string, chunk: Uint8Array<ArrayBuffer>): boolean {
    const file = this.active.get(id)
    if (!file) return false
    if (this.size + chunk.length > 512 * 1024 * 1024) {
      this.fail(id)
      return false
    }
    this.size += chunk.length
    file.size += chunk.length
    file.parts.push(chunk)
    return true
  }
  fail(id: string): void {
    this.size -= this.active.get(id)?.size ?? 0
    this.active.delete(id)
  }
  interrupt(): boolean {
    if (!this.active.size) return false
    for (const id of this.active.keys()) this.fail(id)
    return true
  }
  finish(id: string, ask: boolean): PendingDownload | undefined {
    const file = this.active.get(id)
    if (!file) return
    this.active.delete(id)
    const result = { id, name: file.name, blob: new Blob(file.parts) }
    if (ask) this.pending.push(result)
    else this.size -= file.size
    return result
  }
  dismiss(): void {
    this.size -= this.pending.shift()?.blob.size ?? 0
  }
}
