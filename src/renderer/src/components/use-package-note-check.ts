import { useEffect, useMemo, useRef, useState } from 'react'
import type { PackageIntroductionFormat, PackageNotePage } from '../../../shared/package-attachment'
import {
  matchReferences,
  pageDocument,
  type NoteIssue,
  type NotePageRange
} from './package-note-check'
import type { Reference } from './package-note-references'

type Input = {
  documentId: string
  format: PackageIntroductionFormat
  enabled: boolean
  composing: boolean
  text: string
  operationId: string
  size: number
  sourceId?: string
  pendingId?: string
  sha256?: string
  edits?: PackageNotePage[]
}
type Result = {
  input: Input
  documentId: string
  pages: NotePageRange[]
  source: PackageNotePage[]
  refs: Reference[]
  failed?: boolean
}

const maxSize = 8 * 1024 * 1024
async function readPages(input: Input, signal: AbortSignal): Promise<PackageNotePage[]> {
  const { operationId, size, pendingId, sourceId, sha256 } = input
  if (size > maxSize) throw new Error('Introduction too large')
  const pages: PackageNotePage[] = []
  let offset = 0
  while (offset < size) {
    const result = await window.api.sessions.packageOperation({
      action: 'read-attachment-note-page',
      operationId,
      pendingId,
      introductionFormat: 'md',
      offset
    })
    signal.throwIfAborted()
    const page = result?.packageNotePage
    if (
      !page ||
      page.offset !== offset ||
      page.end <= offset ||
      page.end > size ||
      page.source?.id !== sourceId ||
      page.source?.sha256 !== (pendingId ? (pages[0] ?? page).source?.sha256 : sha256)
    )
      throw new Error('Introduction source changed')
    pages.push(page)
    offset = page.end
  }
  return pages
}

export function usePackageNoteCheck({
  documentId,
  format,
  enabled,
  composing,
  text,
  names,
  operationId,
  size,
  sourceId,
  pendingId,
  sha256,
  edits
}: Input & { names: string[] }): {
  issues: NoteIssue[]
  checking: boolean
  failed: boolean
  retry: () => void
  pages?: NotePageRange[]
  source?: PackageNotePage[]
} {
  const [attempt, retry] = useState(0)
  const [result, setResult] = useState<Result>()
  const cache = useRef<{ id: string; pages: PackageNotePage[] }>(null)
  const input = useMemo(
    () => ({
      documentId,
      format,
      enabled,
      composing,
      text,
      operationId,
      size,
      sourceId,
      pendingId,
      sha256,
      edits
    }),
    [
      documentId,
      format,
      enabled,
      composing,
      text,
      operationId,
      size,
      sourceId,
      pendingId,
      sha256,
      edits
    ]
  )
  const active = enabled && !!(size || text)
  if (result && (!active || result.documentId !== documentId)) setResult(undefined)
  const previous = active && result?.documentId === documentId ? result : undefined
  const lastId = useRef<string>(undefined)
  useEffect(() => {
    if (!active) {
      cache.current = null
      return
    }
    if (input.composing) return
    const controller = new AbortController()
    const { signal } = controller
    let worker: Worker | undefined
    let timeout: number | undefined
    const finish = (
      refs: Reference[] | null,
      source: PackageNotePage[] = [],
      pages: Result['pages'] = []
    ): void => {
      if (signal.aborted) return
      controller.abort()
      worker?.terminate()
      window.clearTimeout(timeout)
      setResult({
        documentId: input.documentId,
        input,
        pages,
        source,
        refs: refs ?? [],
        failed: !refs
      })
    }
    const run = async (): Promise<void> => {
      timeout = window.setTimeout(() => finish(null), 15000)
      const source = input.size
        ? cache.current?.id === input.documentId
          ? cache.current.pages
          : await readPages(input, signal)
        : []
      signal.throwIfAborted()
      cache.current = { id: input.documentId, pages: source }
      const doc = input.size
        ? pageDocument(source, input.edits)
        : { text: input.text.replace(/\r\n?/g, '\n'), pages: [] }
      if (doc.text.length > maxSize) throw new Error('Introduction too large')
      worker = new Worker(new URL('./package-note-references.worker.ts', import.meta.url), {
        type: 'module'
      })
      worker.onmessage = ({ data }: MessageEvent<Reference[] | null>) =>
        finish(data, source, doc.pages)
      worker.onerror = () => finish(null)
      worker.postMessage([input.format, doc.text])
    }
    const recheck = lastId.current === input.documentId
    lastId.current = input.documentId
    const timer = window.setTimeout(() => void run().catch(() => finish(null)), recheck ? 300 : 0)
    return () => {
      controller.abort()
      worker?.terminate()
      window.clearTimeout(timer)
      window.clearTimeout(timeout)
    }
  }, [input, active, attempt])

  const files = JSON.stringify(names)
  const issues = useMemo(
    () => (previous ? matchReferences(previous.refs, JSON.parse(files)) : []),
    [previous, files]
  )
  return {
    issues,
    checking: active && input !== previous?.input,
    failed: !!previous?.failed && input === previous.input,
    retry: () => {
      setResult(undefined)
      retry((n) => n + 1)
    },
    pages: previous?.pages,
    source: previous?.source
  }
}
