// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { highlightResult, installFakeHighlightWorker } from './code-highlight-worker.test-utils'

let fake: ReturnType<typeof installFakeHighlightWorker>
let client: typeof import('./code-highlight-worker-client')

beforeEach(async () => {
  fake = installFakeHighlightWorker()
  client = await import('./code-highlight-worker-client')
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('highlightOffThread', () => {
  it('runs one request at a time, newest first, and caches results', async () => {
    const first = client.highlightOffThread('a', 'a', 'python')!
    const second = client.highlightOffThread('b', 'b', 'python')!
    const third = client.highlightOffThread('c', 'c', 'python')!
    const worker = fake.worker()
    expect(worker.requests.map((request) => request.code)).toEqual(['a'])

    worker.replyLatest()
    await expect(first.promise).resolves.toEqual(highlightResult('a'))
    expect(worker.requests.map((request) => request.code)).toEqual(['a', 'c'])

    worker.replyLatest()
    await expect(third.promise).resolves.toEqual(highlightResult('c'))
    worker.replyLatest()
    await expect(second.promise).resolves.toEqual(highlightResult('b'))
    expect(client.cachedOffThreadHighlight('c')).toEqual(highlightResult('c'))
  })

  it('drops cancelled queued rows and rejects pending work when the worker fails', async () => {
    const running = client.highlightOffThread('a', 'a', 'python')!
    client.highlightOffThread('b', 'b', 'python')!.cancel()
    const worker = fake.worker()
    worker.crash()

    await expect(running.promise).rejects.toThrow('worker failed')
    expect(worker.requests.map((request) => request.code)).toEqual(['a'])
    expect(worker.terminate).toHaveBeenCalled()
    expect(client.highlightOffThread('c', 'c', 'python')).toBeUndefined()
  })
})
