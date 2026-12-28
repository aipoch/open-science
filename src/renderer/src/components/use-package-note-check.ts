import { useEffect, useMemo, useState } from 'react'
import type { PackageIntroductionFormat, PackageNotePage } from '../../../shared/package-attachment'
import {
  matchReferences,
  pageDiagnostics,
  pageDocument,
  type NoteFile,
  type NoteIssue
} from './package-note-check'
import type { Reference } from './package-note-references'

const maxSize = 8 * 1024 * 1024
type ReadPage = (offset: number) => Promise<PackageNotePage>

// One reader per immutable source. Cancelling a consumer must not abort another
// consumer's in-flight read (the editor and the checker can request the same page).
type Source = {
  operationId: string
  size: number
  sourceId?: string
  pendingId?: string
  sha256?: string
}
export function useNotePageReader({
  operationId,
  size,
  sourceId,
  pendingId,
  sha256
}: Source): ReadPage {
  return useMemo(
    () => createNotePageReader({ operationId, size, sourceId, pendingId, sha256 }),
    [operationId, size, sourceId, pendingId, sha256]
  )
}

function createNotePageReader({
  operationId,
  size,
  sourceId,
  pendingId,
  sha256
}: Source): ReadPage {
  const cache = new Map<number, Promise<PackageNotePage>>()
  let expected = pendingId ? undefined : sha256
  async function read(offset: number): Promise<PackageNotePage> {
    const request = window.api.sessions.packageOperation({
      action: 'read-attachment-note-page',
      operationId,
      pendingId,
      introductionFormat: 'md',
      offset
    })
    // Expire the shared request itself so a retry cannot reuse a stalled IPC.
    let timer: number | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => reject(new Error('Introduction read timed out')), 15000)
    })
    const result = await Promise.race([request, timeout]).finally(() => window.clearTimeout(timer))
    const page = result?.packageNotePage
    if (
      !page ||
      page.offset !== offset ||
      page.end <= offset ||
      page.end > size ||
      !page.source ||
      page.source.id !== sourceId ||
      (expected && page.source.sha256 !== expected)
    )
      throw new Error('Introduction source changed')
    expected = page.source.sha256
    return page
  }
  return (offset) => {
    const cached = cache.get(offset)
    if (cached) return cached
    const request = read(offset)
    // Huge documents are editor-only. Do not retain every page while browsing.
    if (size <= maxSize) {
      cache.set(offset, request)
      void request.catch(() => cache.delete(offset))
    }
    return request
  }
}

type Input = {
  documentId: string
  format: PackageIntroductionFormat
  enabled: boolean
  composing: boolean
  text: string
  size: number
  edits?: PackageNotePage[]
  offset: number
  readPage: ReadPage
  paths?: string[]
  files: NoteFile[]
}
type Result = Pick<Input, 'documentId' | 'text' | 'edits'> & {
  pages: ReturnType<typeof pageDocument>['pages']
  refs: Reference[]
  failure?: 'limit' | 'transient'
}

export function usePackageNoteCheck({
  documentId,
  format,
  enabled,
  composing,
  text,
  size,
  edits,
  offset,
  readPage,
  paths,
  files
}: Input): ReturnType<typeof pageDiagnostics> & {
  issues: NoteIssue[]
  checking: boolean
  failed: boolean
  splitLink: boolean
  dismissSplitLink: () => void
  retry?: () => void
} {
  const [attempt, retry] = useState(0)
  const [result, setResult] = useState<Result>()
  const [source, setSource] = useState<{ reader: ReadPage; pages: PackageNotePage[] | null }>()
  const [checking, setChecking] = useState(false)
  const active = enabled && !!(size || text)
  const oversized = size > maxSize || text.length > maxSize
  const load = active && !oversized && size > 0
  useEffect(() => {
    if (!load) return
    const controller = new AbortController()
    const { signal } = controller
    async function run(): Promise<void> {
      const pages: PackageNotePage[] = []
      let offset = 0
      while (offset < size) {
        const page = await readPage(offset)
        signal.throwIfAborted()
        pages.push(page)
        offset = page.end
      }
      setSource({ reader: readPage, pages })
    }
    void run().catch(() => {
      if (!signal.aborted) setSource({ reader: readPage, pages: null })
    })
    return () => controller.abort()
  }, [load, readPage, size, attempt])

  const pages = load && source?.reader === readPage ? source.pages : undefined
  const previous = active && result?.documentId === documentId ? result : undefined
  useEffect(() => {
    if (!active || oversized || composing || (size && !pages)) return
    let worker: Worker | undefined
    let timeout: number | undefined
    let done = false
    const stop = (): void => {
      done = true
      worker?.terminate()
      window.clearTimeout(timeout)
    }
    const finish = (data: Reference[] | 'limit' | null, ranges: Result['pages'] = []): void => {
      if (done) return
      stop()
      setChecking(false)
      setResult({
        documentId,
        text,
        edits,
        refs: Array.isArray(data) ? data : [],
        pages: ranges,
        failure: data === null ? 'transient' : data === 'limit' ? 'limit' : undefined
      })
    }
    const run = (): void => {
      setChecking(true)
      try {
        const doc = pages ? pageDocument(pages, edits) : { text, pages: [] }
        if (doc.text.length > maxSize) return finish('limit')
        worker = new Worker(new URL('./package-note-references.worker.ts', import.meta.url), {
          type: 'module'
        })
        timeout = window.setTimeout(() => finish(null), 15000)
        worker.onmessage = ({ data }) => finish(data, doc.pages)
        worker.onerror = () => finish(null)
        worker.postMessage([format, doc.text])
      } catch {
        finish(null)
      }
    }
    // Keep the editor quiet while the user is typing. The loading indicator is
    // enabled only when this timer expires and the actual check starts.
    const timer = window.setTimeout(run, 300)
    return () => {
      stop()
      setChecking(false)
      window.clearTimeout(timer)
    }
  }, [active, oversized, composing, size, pages, documentId, text, edits, format, attempt])

  const current = previous && previous.text === text && previous.edits === edits && !composing
  const failure =
    active && (oversized ? 'limit' : pages === null ? 'transient' : current && previous.failure)
  const isChecking = active && !failure && !current && checking
  const issues = useMemo(
    () => (previous && current && !failure ? matchReferences(previous.refs, files, paths) : []),
    [previous, current, files, failure, paths]
  )
  const diagnostics = useMemo(
    () => pageDiagnostics(isChecking ? [] : issues, previous?.pages ?? [], offset),
    [isChecking, issues, previous, offset]
  )
  const [split, setSplit] = useState<{ offset: number; issues: NoteIssue[] }>()
  if (split && (isChecking || offset !== split.offset || issues !== split.issues))
    setSplit(undefined)
  return {
    ...diagnostics,
    locate(location) {
      const target = diagnostics.locate(location)
      setSplit(target?.split ? { offset: target.page.offset, issues } : undefined)
      return target
    },
    splitLink: !!split,
    dismissSplitLink: () => setSplit(undefined),
    issues,
    checking: isChecking,
    failed: !!failure,
    retry:
      failure === 'transient'
        ? () => {
            if (pages === null) setSource(undefined)
            setResult(undefined)
            retry((n) => n + 1)
          }
        : undefined
  }
}
