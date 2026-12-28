import type { HighlightResult } from '@streamdown/code'
import { vi } from 'vitest'

import type { CodeHighlightRequest, CodeHighlightResponse } from './code-highlight.worker'

export const highlightResult = (text: string): HighlightResult =>
  ({ tokens: [[{ content: text, offset: 0, color: '#f00' }]] }) as unknown as HighlightResult

class FakeHighlightWorker {
  static created: FakeHighlightWorker[] = []
  onmessage: ((event: MessageEvent<CodeHighlightResponse>) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null
  onmessageerror: ((event: MessageEvent) => void) | null = null
  requests: CodeHighlightRequest[] = []
  postMessage = vi.fn((request: CodeHighlightRequest) => this.requests.push(request))
  terminate = vi.fn()

  constructor() {
    FakeHighlightWorker.created.push(this)
  }

  reply(response: CodeHighlightResponse): void {
    this.onmessage?.({ data: response } as MessageEvent<CodeHighlightResponse>)
  }

  // Answers the request currently in the worker with a single token holding its source.
  replyLatest(): void {
    const request = this.requests.at(-1)!
    this.reply({ id: request.id, result: highlightResult(request.code) })
  }

  crash(): void {
    this.onerror?.(new ErrorEvent('error'))
  }
}

// The worker client keeps its queue, cache and "broken" flag in module state. Stubbing the global
// Worker and resetting the module registry gives every test a fresh client without a test-only
// export in production code; import the client (and anything using it) after calling this.
export const installFakeHighlightWorker = (): { worker: () => FakeHighlightWorker } => {
  FakeHighlightWorker.created = []
  vi.stubGlobal('Worker', FakeHighlightWorker)
  vi.resetModules()
  return { worker: () => FakeHighlightWorker.created.at(-1)! }
}
