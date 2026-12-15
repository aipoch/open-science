import { useLiteratureHost } from '../renderer-host'
import { useLiteratureClient } from '../literature-read-pages'
import type { LiteratureCitationStyle } from '@aipoch/literature-citations/contracts'
import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'

import {
  createLiteratureClient,
  createReferenceExporter,
  type ReferenceExportRequest
} from '@aipoch/literature-library/client'
import type { LiteratureItemView } from '@aipoch/literature-library/contracts'

type ReferenceExportFormat = ReferenceExportRequest['format']

async function readReferenceItems(
  client: Pick<ReturnType<typeof useLiteratureClient>, 'readLiteratureSelectionPage'>,
  itemIds: readonly string[]
): Promise<LiteratureItemView[]> {
  const page = await client.readLiteratureSelectionPage({
    scope: 'library',
    lifecycle: 'active',
    itemIds: [...itemIds],
    limit: itemIds.length,
    offset: 0
  })
  if (page.entries.length !== itemIds.length || page.nextOffset !== undefined)
    throw new Error('Literature metadata is incomplete.')
  return page.entries.map((entry) => {
    if (!('item' in entry)) throw new Error('Literature metadata is unavailable.')
    return entry
  })
}

type CopyTarget = { singleId?: string; allMatching: boolean }
type CopyKind = 'title' | 'doi' | 'reference'

export type LiteratureCopyOptions = {
  scope: string
  style: RefObject<LiteratureCitationStyle>
  locale: 'en-US' | 'zh-CN'
  resolveSelectedItemIds: () => Promise<string[]>
  setError: (message?: string) => void
}

export function useLiteratureCopy(
  { scope, style, locale, resolveSelectedItemIds, setError }: LiteratureCopyOptions,
  items: readonly LiteratureItemView[]
): { copying: boolean; copy: (target: CopyTarget, kind: CopyKind) => Promise<void> } {
  const { api } = useLiteratureHost()
  const client = useLiteratureClient()
  const { t } = useTranslation()
  const [copying, setCopying] = useState(false)
  const pending = useRef<AbortController | null>(null)
  useLayoutEffect(() => {
    return () => {
      if (!pending.current) return
      pending.current.abort()
      pending.current = null
      setCopying(false)
    }
  }, [scope])

  const copy = async ({ singleId, allMatching }: CopyTarget, kind: CopyKind): Promise<void> => {
    if (pending.current) return
    pending.current = new AbortController()
    const { signal } = pending.current
    setCopying(true)
    setError(undefined)
    try {
      const styleId = style.current
      const ids = singleId ? [singleId] : await resolveSelectedItemIds()
      const visible = new Map(items.map((entry) => [entry.id, entry]))
      const selected = new Set(ids)
      const ordered = allMatching
        ? ids
        : [
            ...items.filter((entry) => selected.has(entry.id)).map((entry) => entry.id),
            ...ids.filter((id) => !visible.has(id))
          ]
      const lines: string[] = []
      for (let offset = 0; offset < ordered.length; offset += 100) {
        if (signal.aborted) return
        const itemIds = ordered.slice(offset, offset + 100)
        if (kind === 'reference') {
          const result = await api.literature.formatReferences({ itemIds, styleId, locale })
          const text = new Map(result.references.map((ref) => [ref.itemId, ref.reference]))
          for (const id of itemIds) {
            const line = text.get(id)
            if (!line) throw new Error('Incomplete citation result')
            lines.push(line)
          }
          continue
        }
        const missing = itemIds.filter((id) => !visible.has(id))
        const loaded = missing.length ? await readReferenceItems(client, missing) : []
        const batch = new Map(loaded.map((entry) => [entry.id, entry]))
        for (const id of itemIds) {
          const entry = visible.get(id) ?? batch.get(id)
          if (!entry) throw new Error('Incomplete reference selection')
          const text =
            kind === 'title'
              ? entry.item.title
              : entry.item.identifiers.find((identifier) => identifier.scheme === 'doi')?.value
          if (text) lines.push(text)
        }
      }
      if (signal.aborted) return
      if (!lines.length) {
        setError(
          kind === 'doi' ? t('No DOI available.') : t('Selected references could not be loaded.')
        )
        return
      }
      await navigator.clipboard.writeText(
        lines.map((line) => line.replace(/[\r\n]+/g, ' ')).join('\n')
      )
    } catch {
      if (!signal.aborted) setError(t('References could not be copied.'))
    } finally {
      if (!signal.aborted) {
        pending.current = null
        setCopying(false)
      }
    }
  }
  return { copying, copy }
}

export function useLiteratureExport({
  citationStyle: citationStyleRef,
  locale: citationLocale,
  selectedProject,
  selectedCollection,
  resolveSelectedItemIds,
  onError: setError
}: {
  citationStyle: RefObject<LiteratureCitationStyle>
  locale: 'en-US' | 'zh-CN'
  selectedProject?: { id: string; name: string }
  selectedCollection?: { id: string; name: string }
  resolveSelectedItemIds: () => Promise<string[]>
  onError: (message: string | undefined) => void
}): {
  exportSelectedItems: (format: ReferenceExportFormat, singleId?: string) => Promise<boolean>
  exportCurrentScope: (format: ReferenceExportFormat) => Promise<boolean>
} {
  const { api: hostApi } = useLiteratureHost()

  const { t } = useTranslation()
  const [exportReferences] = useState(() => {
    const client = createLiteratureClient(hostApi.literature)
    return createReferenceExporter({
      format: (request) => hostApi.literature.formatReferences(request),
      readItems: (itemIds) => readReferenceItems(client, itemIds),
      save: (file) => hostApi.saveBlobFile(file)
    })
  })

  const exportReferenceIds = async (
    resolveItemIds: () => Promise<readonly string[]>,
    format: ReferenceExportFormat,
    filenameStem: string
  ): Promise<boolean> => {
    setError(undefined)
    try {
      const itemIds = await resolveItemIds()
      return await exportReferences({
        itemIds,
        format,
        filenameStem,
        styleId: citationStyleRef.current,
        locale: citationLocale
      })
    } catch (error) {
      setError(t('References could not be exported.'))
      throw error
    }
  }

  const exportSelectedItems = async (
    format: ReferenceExportFormat,
    singleId?: string
  ): Promise<boolean> =>
    exportReferenceIds(
      singleId ? async () => [singleId] : resolveSelectedItemIds,
      format,
      'selected-references'
    )

  const exportCurrentScope = async (format: ReferenceExportFormat): Promise<boolean> => {
    if (!selectedProject && !selectedCollection) return false
    return exportReferenceIds(
      async () => {
        const page = await hostApi.literature.search({
          scope: 'library',
          ...(selectedProject ? { projectId: selectedProject.id } : {}),
          ...(selectedCollection ? { collectionId: selectedCollection.id } : {}),
          lifecycle: 'active',
          sortBy: 'title',
          sortDirection: 'asc',
          allItemIds: true
        })
        if (!page.itemIds) throw new Error('Literature membership is unavailable.')
        return page.itemIds
      },
      format,
      `${selectedProject?.name ?? selectedCollection?.name ?? 'references'}-references`
    )
  }

  return { exportSelectedItems, exportCurrentScope }
}
