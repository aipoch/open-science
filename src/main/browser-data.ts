import {
  dataRequest,
  type BrowserDataRequest,
  type BrowserDataResult
} from '../shared/browser-data'

// Quota-managed bytes exclude localStorage. Do not display zero for a closed
// origin whose key/value sizes are unavailable. Keep all values in the host.
export async function siteBytes(
  usage: number | undefined,
  local: () => Promise<string[][]>
): Promise<number | undefined> {
  if (usage === undefined) return
  try {
    return usage + (await local()).reduce((sum, [k, v]) => sum + (k.length + v.length) * 2, 0)
  } catch {
    return
  }
}

export const parseDataRequest = (value: unknown): BrowserDataRequest => dataRequest.parse(value)

// Run only in the host's script-free document for this application origin.
export async function applicationData(
  input: Extract<BrowserDataRequest, { app: string }>,
  evaluate: (code: string) => Promise<unknown>
): Promise<BrowserDataResult> {
  if (input.action === 'clear') {
    await evaluate(`(async () => {
      for (const { name } of await indexedDB.databases()) {
        if (!name) continue
        await new Promise((resolve, reject) => {
          const request = indexedDB.deleteDatabase(name)
          request.onsuccess = () => resolve()
          request.onerror = () => reject(request.error)
          request.onblocked = () => reject(Error('Database in use'))
        })
      }
      localStorage.clear()
      if (localStorage.length || (await indexedDB.databases()).length) {
        throw Error('Application data still present')
      }
    })()`)
  }
  return (await evaluate(`(async () => {
    const { usage } = await navigator.storage.estimate().catch(() => ({}))
    const local = Object.keys(localStorage).reduce(
      (sum, key) => sum + (key.length + (localStorage.getItem(key) ?? '').length) * 2,
      0
    )
    return {
      tabs: [],
      bytes: typeof usage === 'number' && Number.isFinite(usage) ? usage + local : undefined
    }
  })()`)) as BrowserDataResult
}
