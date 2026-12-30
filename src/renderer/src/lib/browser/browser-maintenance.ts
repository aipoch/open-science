import { isHostedBrowserClient } from './browser-library'
import {
  cacheBatchSize,
  dataResult,
  type BrowserDataRequest,
  type BrowserDataResult
} from '../../../../shared/browser-data'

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
    let settled = false
    const finish = (error?: unknown, result?: BrowserDataResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null
      socket.close()
      if (result) resolve(result)
      else reject(error)
    }
    const timer = setTimeout(() => finish(Error('Browser maintenance timed out')), 60000)
    socket.onopen = () => {
      try {
        socket.send(JSON.stringify(input))
      } catch (error) {
        finish(error)
      }
    }
    socket.onmessage = ({ data }) => {
      try {
        finish(undefined, dataResult.parse(JSON.parse(data)))
      } catch (error) {
        finish(error)
      }
    }
    socket.onerror = () => finish(Error('Browser maintenance connection failed'))
    socket.onclose = () => finish(Error('Browser maintenance closed without a result'))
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
    channel.onmessage = (e) => {
      if (typeof e.data === 'string') deliver(e.data)
    }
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
  const apps = isHostedBrowserClient() ? [] : ids
  let start = 0
  do {
    const result = await browserData({
      type: 'data',
      action: 'cache',
      apps: apps.slice(start, start + cacheBatchSize)
    })
    if (result.error) throw Error('Browser cache cleanup failed')
    start += cacheBatchSize
  } while (start < apps.length)
}
