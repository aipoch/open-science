import type { HighlightResult } from '@streamdown/code'

import type { CodeHighlightRequest, CodeHighlightResponse } from './code-highlight.worker'

type HighlightWorker = Pick<
  Worker,
  'postMessage' | 'terminate' | 'onmessage' | 'onerror' | 'onmessageerror'
>

type Job = {
  key: string
  code: string
  language: string
  listeners: Set<Listener>
}

type Listener = { resolve: (result: HighlightResult) => void; reject: (error: Error) => void }

export type OffThreadHighlight = { promise: Promise<HighlightResult>; cancel: () => void }

const CACHE_LIMIT = 200
const TIMEOUT_MS = 10_000

const createWorker = (): HighlightWorker =>
  new Worker(new URL('./code-highlight.worker.ts', import.meta.url), { type: 'module' })

let worker: HighlightWorker | undefined
let broken = false
let nextId = 0
let running: (Job & { id: number }) | undefined
let timer: ReturnType<typeof setTimeout> | undefined
const pending = new Map<string, Job>()
const cache = new Map<string, HighlightResult>()

const remember = (key: string, result: HighlightResult): void => {
  cache.delete(key)
  cache.set(key, result)
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!)
}

const fail = (): void => {
  broken = true
  clearTimeout(timer)
  worker?.terminate()
  worker = undefined
  const error = new Error('Code highlighting worker failed')
  for (const job of [...(running ? [running] : []), ...pending.values()]) {
    for (const listener of job.listeners) listener.reject(error)
  }
  running = undefined
  pending.clear()
}

const dispatch = (): void => {
  if (running || broken) return
  // Newest first: rows that just scrolled into view are the ones the reader sees.
  const job = [...pending.values()].at(-1)
  if (!job) return
  pending.delete(job.key)
  running = { ...job, id: ++nextId }
  try {
    worker ??= createWorker()
    worker.onmessage = ({ data }: MessageEvent<CodeHighlightResponse>): void => {
      const done = running
      if (!done || data.id !== done.id) return
      clearTimeout(timer)
      running = undefined
      if ('result' in data) {
        remember(done.key, data.result)
        for (const listener of done.listeners) listener.resolve(data.result)
      } else {
        for (const listener of done.listeners) listener.reject(new Error(data.error))
      }
      dispatch()
    }
    worker.onerror = fail
    worker.onmessageerror = fail
    timer = setTimeout(fail, TIMEOUT_MS)
    const request: CodeHighlightRequest = {
      id: running.id,
      code: job.code,
      language: job.language
    }
    worker.postMessage(request)
  } catch {
    fail()
  }
}

export const cachedOffThreadHighlight = (key: string): HighlightResult | undefined => {
  const result = cache.get(key)
  if (result) remember(key, result)
  return result
}

// Returns undefined when no worker is available so callers can highlight on the main thread.
// Cancelling a queued request drops it; a request already in the worker still fills the cache.
export const highlightOffThread = (
  key: string,
  code: string,
  language: string
): OffThreadHighlight | undefined => {
  if (broken || typeof Worker === 'undefined') return undefined
  let listener!: Listener
  const promise = new Promise<HighlightResult>((resolve, reject) => {
    listener = { resolve, reject }
  })
  const job = running?.key === key ? running : pending.get(key)
  if (job) {
    job.listeners.add(listener)
    if (job !== running) {
      pending.delete(key)
      pending.set(key, job)
    }
  } else {
    pending.set(key, { key, code, language, listeners: new Set([listener]) })
  }
  dispatch()
  return {
    promise,
    cancel: () => {
      const queued = pending.get(key)
      if (!queued) return
      queued.listeners.delete(listener)
      if (queued.listeners.size === 0) pending.delete(key)
    }
  }
}
