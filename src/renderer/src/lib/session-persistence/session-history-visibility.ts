// Multiple mounted panes can display the same Session during a layout transition.
const readers = new Map<string, number>()
const listeners = new Set<() => void>()
export const isSessionHistoryVisible = (id: string): boolean => readers.has(id)
export function registerSessionHistoryReader(id: string): () => void {
  readers.set(id, (readers.get(id) ?? 0) + 1)
  if (readers.get(id) === 1) listeners.forEach((listener) => listener())
  return () => {
    const remaining = (readers.get(id) ?? 1) - 1
    if (remaining) readers.set(id, remaining)
    else readers.delete(id)
  }
}
export function subscribeSessionHistoryReaders(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
