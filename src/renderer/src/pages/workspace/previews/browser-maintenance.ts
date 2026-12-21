import type { BrowserDataRequest, BrowserDataResult } from '../../../../../shared/browser-data'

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
        resolve(JSON.parse(data))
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
export function notifyMaintenance(target: string): void {
  window.dispatchEvent(new CustomEvent(maintenanceEvent, { detail: target }))
  if (typeof BroadcastChannel !== 'undefined') {
    const channel = new BroadcastChannel(maintenanceEvent)
    channel.postMessage(target)
    channel.close()
  }
}
export function subscribeMaintenance(handler: (target: string) => void): () => void {
  const local = (event: Event): void => handler((event as CustomEvent<string>).detail)
  window.addEventListener(maintenanceEvent, local)
  const channel =
    typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(maintenanceEvent) : undefined
  if (channel) channel.onmessage = (e) => handler(e.data)
  return () => {
    channel?.close()
    window.removeEventListener(maintenanceEvent, local)
  }
}
