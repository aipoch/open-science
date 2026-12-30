import type { Route } from 'playwright-core'

// Playwright requires a complete body. Account for concurrent requests until
// fulfill finishes, including the time Playwright spends serializing the bytes.
export class HostedApplicationResponses {
  private pending = 0
  constructor(private readonly limit = 64 * 1024 * 1024) {}
  async fulfill(route: Pick<Route, 'fulfill'>, result: Response): Promise<boolean> {
    const options = { status: result.status, headers: Object.fromEntries(result.headers) }
    if (!result.body) {
      await route.fulfill(options)
      return true
    }
    const length = result.headers.get('content-length')
    const size = Number(length)
    if (
      !length ||
      !/^\d+$/.test(length) ||
      size > this.limit ||
      this.pending + size > 2 * this.limit
    ) {
      await result.body.cancel()
      await route.fulfill({ status: 413, body: '' })
      return false
    }
    this.pending += size
    try {
      const body = Buffer.alloc(size)
      let offset = 0
      for await (const chunk of result.body) {
        if (chunk.byteLength > size - offset) {
          await route.fulfill({ status: 413, body: '' })
          return false
        }
        body.set(chunk, offset)
        offset += chunk.byteLength
      }
      if (offset !== size) throw new Error('Incomplete application response')
      await route.fulfill({ ...options, body })
      return true
    } finally {
      this.pending -= size
    }
  }
}
