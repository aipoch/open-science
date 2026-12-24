import {
  cacheBatchSize,
  dataResult,
  type BrowserDataRequest,
  type BrowserDataResult
} from '../../../../../shared/browser-data'

export async function browserData(input: BrowserDataRequest): Promise<BrowserDataResult> {
  const client = document.documentElement.dataset.browserClient
  if (!client) {
    if (!window.api.sourcePreview?.data) throw Error('Unavailable')
    return window.api.sourcePreview.data(input)
  }
  return new Promise((resolve, reject) => {
    const url = new URL('/browser', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    url.searchParams.set('client', client)
    const socket = new WebSocket(url)
    const timer = setTimeout(() => {
      reject(Error())
      socket.close()
    }, 60000)
    socket.onopen = () => socket.send(JSON.stringify(input))
    socket.onmessage = ({ data }) => {
      try {
        resolve(dataResult.parse(JSON.parse(data)))
      } catch {
        reject(Error())
      } finally {
        socket.close()
      }
    }
    socket.onclose = () => {
      clearTimeout(timer)
      reject(Error())
    }
  })
}
export const maintenanceEvent = 'open-science-browser-maintenance'
let channel: BroadcastChannel | undefined
const listeners = new Set<(target: string) => void>()
function deliver(target: string): void {
  for (const listener of listeners) listener(target)
}
export function notifyMaintenance(target: string): void {
  deliver(target)
  if (typeof BroadcastChannel === 'undefined') return
  const sender = channel ?? new BroadcastChannel(maintenanceEvent)
  sender.postMessage(target)
  if (sender !== channel) sender.close()
}
export function subscribeMaintenance(handler: (target: string) => void): () => void {
  if (!channel && typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel(maintenanceEvent)
    channel.onmessage = (e) => deliver(e.data)
  }
  listeners.add(handler)
  return () => {
    listeners.delete(handler)
    if (!listeners.size) {
      channel?.close()
      channel = undefined
    }
  }
}

export async function clearBrowserCache(ids: string[]): Promise<void> {
  // Hosted Chromium clears its two profiles directly. Desktop also has a
  // persistent partition for each application, even when no tabs are open.
  const apps = document.documentElement.dataset.browserClient ? [] : ids
  let start = 0
  do {
    const result = await browserData({
      type: 'data',
      action: 'cache',
      apps: apps.slice(start, start + cacheBatchSize)
    })
    if (result.error) throw Error()
    start += cacheBatchSize
  } while (start < apps.length)
}
