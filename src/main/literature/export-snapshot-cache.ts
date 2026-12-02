export type LiteratureExportSnapshot = Readonly<{
  content: string
  digest: string
  version: string
}>

type Entry = LiteratureExportSnapshot & {
  retainedBytes: number
  timer: NodeJS.Timeout
}

const DEFAULT_IDLE_MS = 60_000
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_ENTRIES = 4

// Keeps a complete record JSON body for the life of one chunked export. Later requests read the
// matching chunk instead of serializing and hashing the record again. Entries are capped by an
// approximate retained size, expire when a client stops requesting chunks, and are evicted LRU.
export class LiteratureExportSnapshotCache {
  private readonly entries = new Map<string, Entry>()
  private retainedBytes = 0

  constructor(
    private readonly options: {
      idleMs?: number
      maxBytes?: number
      maxEntries?: number
    } = {}
  ) {}

  get size(): number {
    return this.entries.size
  }

  get(key: string): LiteratureExportSnapshot | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    // Keep the active transfer at the LRU tail and extend its idle lifetime.
    this.entries.delete(key)
    this.entries.set(key, entry)
    clearTimeout(entry.timer)
    entry.timer = this.schedule(key, entry.digest)
    return entry
  }

  set(key: string, snapshot: LiteratureExportSnapshot): boolean {
    // JavaScript strings retain at most two bytes per UTF-16 code unit; this is an upper bound.
    const retainedBytes = snapshot.content.length * 2
    const maxBytes = this.options.maxBytes ?? DEFAULT_MAX_BYTES
    // A record larger than the whole cache cannot be retained without breaking the bound; rebuild
    // that exceptional export chunk by chunk instead of letting it exceed the cap.
    if (retainedBytes > maxBytes) return false
    this.delete(key)
    while (
      this.entries.size >= (this.options.maxEntries ?? DEFAULT_MAX_ENTRIES) ||
      this.retainedBytes + retainedBytes > maxBytes
    ) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.delete(oldest)
    }
    const entry: Entry = {
      ...snapshot,
      retainedBytes,
      timer: this.schedule(key, snapshot.digest)
    }
    this.entries.set(key, entry)
    this.retainedBytes += retainedBytes
    return true
  }

  delete(key: string): void {
    const entry = this.entries.get(key)
    if (!entry) return
    clearTimeout(entry.timer)
    this.entries.delete(key)
    this.retainedBytes -= entry.retainedBytes
  }

  clear(): void {
    for (const entry of this.entries.values()) clearTimeout(entry.timer)
    this.entries.clear()
    this.retainedBytes = 0
  }

  private schedule(key: string, digest: string): NodeJS.Timeout {
    const timer = setTimeout(() => {
      if (this.entries.get(key)?.digest === digest) this.delete(key)
    }, this.options.idleMs ?? DEFAULT_IDLE_MS)
    timer.unref?.()
    return timer
  }
}
