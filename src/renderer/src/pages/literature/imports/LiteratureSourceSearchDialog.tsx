import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  LoaderCircle,
  Search,
  SearchX
} from 'lucide-react'
import type { LiteratureItemInput } from '@aipoch/literature-library/item'
import {
  LITERATURE_IMPORT_TRASHED_MATCH,
  withinRecordImportByteLimit,
  type LiteratureRecordImportEntry,
  type LiteratureRecordImportReceipt
} from '@aipoch/literature-library/contracts'
import { LITERATURE_RECORD_IMPORT_MAX_RECORDS } from '@aipoch/literature-citations/contracts'
import {
  LITERATURE_SEARCH_SOURCES,
  LITERATURE_SOURCE_QUERY_MAX_LENGTH,
  type LiteratureSourceSearchResult
} from '../../../../../shared/literature-source-search'
import { parseApplicationCommandError } from '../../../../../shared/application-command-contract'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { dialogFooterClassName } from '@/components/ui/dialog-chrome'
import { LiteratureAlert } from '../LiteratureAlert'
import {
  fullCreatorLabel,
  recordImportWarningLabel,
  typeFieldText
} from '../literature-item-display'
import { useLiteratureHost } from '../renderer-host'
import { LiteratureImportDialogFrame } from './LiteratureImportDialogFrame'
import { linkImportedProjectItems } from './link-imported-project-items'
import {
  canToggleSourceRow,
  getPageSelection,
  updateSourceSelection
} from './literature-source-selection'

type Source = (typeof LITERATURE_SEARCH_SOURCES)[number]
const sourceLabels: Record<Source, string> = { pubmed: 'PubMed' }
type SearchRow = {
  key: string
  item: LiteratureItemInput
  status: LiteratureRecordImportEntry['status'] | 'trash'
  warnings: LiteratureRecordImportEntry['warnings']
  existingItemId?: string
}
type SearchPage = LiteratureSourceSearchResult & { rows: SearchRow[]; previousOffsets: number[] }
type DialogError = {
  message: string
  additionalRemoved?: { title: string; reason: string }[]
}
type SearchFailure = {
  message: string
  query: string
  offset: number
  pageSize: number
  location: 'form' | 'pagination'
  retryable: boolean
}
type SearchFocusOrigin = { element: Element | null; dialog: Element | null }
const ownsSearchFocus = ({ element, dialog }: SearchFocusOrigin): boolean => {
  if (!element) return false
  const focus = document.activeElement
  return (
    focus === element ||
    ((element.matches('button,select') || !element.isConnected) &&
      (focus === document.body || focus === dialog))
  )
}
type CollectionMembership = {
  page: SearchPage
  collectionIds: Map<string, string[]>
  failed?: boolean
  failures: Set<string>
}
export type SourceSearchDestination = { name: string; projectId?: string; collectionId?: string }
const destinationKey = (destination: SourceSearchDestination): string =>
  destination.collectionId
    ? `collection:${destination.collectionId}`
    : destination.projectId
      ? `project:${destination.projectId}`
      : 'library'

const itemKey = (item: LiteratureItemInput): string =>
  item.identifiers.find(({ scheme }) => scheme === 'pmid')?.value || item.url || item.title
const previewStatus = (entry?: LiteratureRecordImportEntry): SearchRow['status'] =>
  entry?.status === 'existing' && entry.existingItemInTrash ? 'trash' : (entry?.status ?? 'invalid')
const selectable = (row: SearchRow): boolean => row.status === 'ready' || row.status === 'warning'

const pageSizes = [20, 50] as const

function SearchResultAbstract({
  id,
  item,
  children,
  error
}: {
  id: string
  item: LiteratureItemInput
  children?: React.ReactNode
  error?: React.ReactNode
}): React.JSX.Element {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const identifiers = item.identifiers
    .map(({ scheme, value }) => `${scheme.toUpperCase()}: ${value}`)
    .join(' · ')
  const abstract = item.abstract?.trim()
  const canExpand = Boolean(
    abstract ||
    item.creators.length ||
    (item.containerTitle && typeFieldText(item, 'journalAbbreviation'))
  )
  const contentId = `${id}-content`
  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
        {canExpand ? (
          <Button
            id={id}
            type="button"
            size="sm"
            variant="ghost"
            className="h-8 gap-1 px-1 text-xs font-normal text-muted-foreground hover:text-foreground"
            aria-expanded={expanded}
            aria-controls={contentId}
            onClick={() => setExpanded((current) => !current)}
          >
            <ChevronDown
              className={`size-3.5 ${expanded ? '' : '-rotate-90'}`}
              aria-hidden="true"
            />
            {abstract ? t('Abstract') : t('Details')}
          </Button>
        ) : (
          <span
            id={id}
            tabIndex={-1}
            className="min-w-0 break-words rounded-sm py-1 text-xs leading-5 text-muted-foreground focus-visible:keyboard-focus"
          >
            {[t('No abstract available.'), identifiers].filter(Boolean).join(' · ')}
          </span>
        )}
        {children}
      </div>
      {error}
      {canExpand && (
        <div id={contentId} hidden={!expanded} className="space-y-2 pb-2 pt-1">
          <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">
            {abstract || t('No abstract available.')}
          </p>
          <div className="space-y-1 border-t border-border pt-2">
            {item.containerTitle && (
              <p className="break-words text-xs">
                <span className="text-muted-foreground">{t('Journal')}</span> ·{' '}
                {item.containerTitle}
              </p>
            )}
            {item.creators.length > 0 && (
              <p className="break-words text-xs">
                <span className="text-muted-foreground">{t('Authors')}</span> ·{' '}
                {fullCreatorLabel(item)}
              </p>
            )}
            <p className="break-words text-xs leading-5 text-muted-foreground">{identifiers}</p>
          </div>
        </div>
      )}
    </div>
  )
}

export function LiteratureSourceSearchDialog({
  destination,
  destinations,
  onDestinationChange,
  onClose,
  onCloseAutoFocus,
  importMessage,
  onImported
}: {
  destination: SourceSearchDestination
  destinations: SourceSearchDestination[]
  onDestinationChange: (destination: SourceSearchDestination) => void
  onClose: (libraryChanged: boolean) => void
  onCloseAutoFocus?: (event: Event) => void
  importMessage?: string
  onImported: (receipt: LiteratureRecordImportReceipt) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const { api } = useLiteratureHost()
  const [menuTopPadding, setMenuTopPadding] = useState(8)
  useLayoutEffect(() => {
    const root = document.documentElement
    const updatePadding = (): void => {
      const titlebarHeight =
        parseFloat(getComputedStyle(root).getPropertyValue('--windows-titlebar-height')) || 0
      setMenuTopPadding(Math.max(0, titlebarHeight) + 8)
    }
    updatePadding()
    const observer = new MutationObserver(updatePadding)
    observer.observe(root, { attributes: true, attributeFilter: ['data-windows-titlebar'] })
    return () => observer.disconnect()
  }, [])
  const id = useId()
  const [source, setSource] = useState<Source>('pubmed')
  const [query, setQuery] = useState('')
  const queryLength = query.trim().length
  const queryTooLong = queryLength > LITERATURE_SOURCE_QUERY_MAX_LENGTH
  const [limit, setLimit] = useState<number>(pageSizes[0])
  const [page, setPage] = useState<SearchPage>()
  const [selected, setSelected] = useState(new Map<string, LiteratureItemInput>())
  const [searching, setSearching] = useState(false)
  const [importing, setImporting] = useState(false)
  const [error, setError] = useState<DialogError>()
  const [searchFailure, setSearchFailure] = useState<SearchFailure>()
  const [saved, setSaved] = useState<LiteratureRecordImportReceipt>()
  const [membership, setMembership] = useState<CollectionMembership>()
  const [membershipRetry, setMembershipRetry] = useState(0)
  const [libraryChanged, setLibraryChanged] = useState(false)
  const [linkingKey, setLinkingKey] = useState<string>()
  const linkingBusy = Boolean(linkingKey)
  const linking = useRef(false)
  const requestId = useRef<string | undefined>(undefined)
  const closed = useRef(false)
  const importingRef = useRef(false)
  const queryRef = useRef<HTMLInputElement>(null)
  const errorRef = useRef<HTMLDivElement>(null)
  const resultsRef = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    closed.current = false
    return () => {
      closed.current = true
      const cancelledRequestId = requestId.current
      requestId.current = undefined
      if (cancelledRequestId)
        void api.literature.cancelRelated({ requestId: cancelledRequestId }).catch(() => undefined)
    }
  }, [api])
  useEffect(() => {
    if (error) errorRef.current?.focus()
  }, [error])
  const searchFailureFocusOrigin = useRef<SearchFocusOrigin | null>(null)
  useLayoutEffect(() => {
    const origin = searchFailureFocusOrigin.current
    searchFailureFocusOrigin.current = null
    if (searchFailure && origin && ownsSearchFocus(origin)) errorRef.current?.focus()
  }, [searchFailure])
  const resultFocusOrigin = useRef<
    (SearchFocusOrigin & { location: SearchFailure['location'] }) | null
  >(null)
  useLayoutEffect(() => {
    const origin = resultFocusOrigin.current
    resultFocusOrigin.current = null
    if (!origin || !page || !ownsSearchFocus(origin)) return
    if (origin.location === 'form') queryRef.current?.focus({ preventScroll: true })
    else resultsRef.current?.focus()
  }, [page])
  const collectionTarget = Boolean(destination.collectionId)
  if (!collectionTarget && membership) setMembership(undefined)
  useEffect(() => {
    if (!page || !collectionTarget) return
    const itemIds = [
      ...new Set(
        page.rows.flatMap((row) =>
          row.status === 'existing' && row.existingItemId ? [row.existingItemId] : []
        )
      )
    ]
    if (!itemIds.length) return
    let active = true
    const check = async (): Promise<void> => {
      const collectionIds = new Map<string, string[]>()
      try {
        // The response byte limit can split even this small, selected-ID query into pages.
        let offset = 0
        for (;;) {
          const result = await api.literature.search({
            scope: 'library',
            itemIds,
            limit: itemIds.length,
            ...(offset ? { offset } : {})
          })
          if (!active) return
          for (const entry of result.entries) {
            if ('collectionIds' in entry && !entry.deletedAt && !entry.mergedIntoItemId)
              collectionIds.set(entry.id, entry.collectionIds)
          }
          if (result.nextOffset === undefined) break
          if (result.nextOffset <= offset) throw new Error('Collection membership did not advance.')
          offset = result.nextOffset
        }
        if (active) setMembership({ page, collectionIds, failures: new Set() })
      } catch {
        if (active)
          setMembership({
            page,
            collectionIds: new Map(),
            failed: true,
            failures: new Set()
          })
      }
    }
    void check()
    return () => {
      active = false
    }
  }, [api, page, membershipRetry, collectionTarget])
  const cancelSearch = (): void => {
    resultFocusOrigin.current = null
    searchFailureFocusOrigin.current = null
    setSearchFailure(undefined)
    const cancelledRequestId = requestId.current
    requestId.current = undefined
    if (cancelledRequestId)
      void api.literature.cancelRelated({ requestId: cancelledRequestId }).catch(() => undefined)
    setSearching(false)
    setError(undefined)
  }
  const close = (): void => {
    if (importingRef.current || linking.current || closed.current) return
    closed.current = true
    cancelSearch()
    onClose(libraryChanged || Boolean(saved))
  }
  const search = async (
    searchQuery: string,
    offset = 0,
    pageSize = limit,
    location: SearchFailure['location'] = 'form'
  ): Promise<void> => {
    if (closed.current || importingRef.current || linking.current || requestId.current) return
    if (!searchQuery || searchQuery.length > LITERATURE_SOURCE_QUERY_MAX_LENGTH) {
      queryRef.current?.focus()
      return
    }
    if (page && page.query !== searchQuery) {
      setPage(undefined)
      setSelected(new Map())
    }
    const focusOrigin: SearchFocusOrigin = {
      element: document.activeElement,
      dialog: document.activeElement?.closest('[role="dialog"]') ?? null
    }
    const nextRequestId = crypto.randomUUID()
    requestId.current = nextRequestId
    const active = (): boolean => !closed.current && requestId.current === nextRequestId
    setSearching(true)
    setError(undefined)
    setSearchFailure(undefined)
    const fail = (message: string, retryable = true): void => {
      if (!active()) return
      searchFailureFocusOrigin.current = focusOrigin
      setSearchFailure({ message, query: searchQuery, offset, pageSize, location, retryable })
    }
    try {
      const result = await api.literature.searchSource({
        source,
        query: searchQuery,
        offset,
        limit: pageSize,
        requestId: nextRequestId
      })
      if (!active()) return
      let entries: LiteratureRecordImportEntry[] = []
      if (result.items.length) {
        try {
          entries = (await api.literature.importRecords({ mode: 'preview', items: result.items }))
            .entries
        } catch {
          fail(t('Search results could not be checked against your library. Please try again.'))
          return
        }
      }
      if (!active()) return
      const rows = result.items.map((item, index) => {
        const entry = entries.find((entry) => entry.index === index)
        return {
          key: itemKey(item),
          item,
          status: previewStatus(entry),
          warnings: entry?.warnings ?? [],
          existingItemId: entry?.existingItemId
        }
      })
      setLimit(pageSize)
      resultFocusOrigin.current = { ...focusOrigin, location }
      let previousOffsets: number[] = []
      if (page && offset > 0) {
        previousOffsets =
          offset > page.offset
            ? [...page.previousOffsets, page.offset]
            : page.previousOffsets.slice(0, -1)
      }
      setPage({ ...result, rows, previousOffsets })
      setSelected((current) => {
        const next = new Map(current)
        for (const row of rows) {
          if (!current.has(row.key)) continue
          if (selectable(row)) next.set(row.key, row.item)
          else next.delete(row.key)
        }
        return next
      })
    } catch (cause) {
      if (active()) {
        const failure = parseApplicationCommandError(cause)
        const marker = failure?.code === 'command-failed' ? failure.message : undefined
        fail(
          marker === '[literature-source-search:disabled]'
            ? t('Enable the PubMed Connector in Settings → Connectors, then search again.')
            : marker === '[literature-source-search:denied]'
              ? t('This PubMed search was not authorized.')
              : marker === '[literature-source-search:rate-limited]'
                ? t('{{source}} is limiting requests. Try again later.', {
                    source: sourceLabels[source]
                  })
                : t('Database search failed. Please try again.'),
          marker !== '[literature-source-search:disabled]' &&
            marker !== '[literature-source-search:denied]'
        )
      }
    } finally {
      if (active()) {
        requestId.current = undefined
        setSearching(false)
      }
    }
  }
  const statusLabel = (status: SearchRow['status']): string =>
    status === 'existing'
      ? t('Already in library')
      : status === 'trash'
        ? t('In Trash')
        : status === 'conflict'
          ? t('Conflicting identifiers')
          : status === 'warning'
            ? t('Warning')
            : t('Invalid')
  const refreshSelectedStatuses = async (items: LiteratureItemInput[]): Promise<boolean> => {
    const preview = await api.literature.importRecords({ mode: 'preview', items })
    const blocked = preview.entries.filter(
      (entry) => entry.status !== 'ready' && entry.status !== 'warning'
    )
    if (blocked.length) {
      const blockedKeys = new Map(blocked.map((entry) => [itemKey(items[entry.index]), entry]))
      setSelected((current) => new Map([...current].filter(([key]) => !blockedKeys.has(key))))
      setPage((current) =>
        current
          ? {
              ...current,
              rows: current.rows.map((row) => ({
                ...row,
                status: blockedKeys.has(row.key)
                  ? previewStatus(blockedKeys.get(row.key))
                  : row.status,
                existingItemId: blockedKeys.get(row.key)?.existingItemId ?? row.existingItemId
              }))
            }
          : current
      )
      const first = blocked[0]
      const message = t('Removed from selection: {{title}} ({{reason}}).', {
        title: first.title,
        reason: statusLabel(previewStatus(first))
      })
      setError({
        message,
        additionalRemoved: blocked.slice(1).map((entry) => ({
          title: entry.title,
          reason: statusLabel(previewStatus(entry))
        }))
      })
      return false
    }
    return true
  }
  const addToCollection = async (row: SearchRow, trigger: HTMLButtonElement): Promise<void> => {
    const collectionId = destination.collectionId
    const itemId = row.existingItemId
    const collectionIds =
      itemId && membership && membership.page === page
        ? membership.collectionIds.get(itemId)
        : undefined
    if (
      closed.current ||
      importingRef.current ||
      searching ||
      saved ||
      !page ||
      !collectionId ||
      !itemId ||
      row.status !== 'existing' ||
      !collectionIds ||
      collectionIds.includes(collectionId)
    )
      return
    const key = `${collectionId}:${itemId}`
    if (linking.current) return
    linking.current = true
    setLinkingKey(key)
    const update = (change: (current: CollectionMembership) => CollectionMembership): void => {
      if (!closed.current)
        setMembership((current) => (current?.page === page ? change(current) : current))
    }
    update((current) => ({
      ...current,
      failures: new Set([...current.failures].filter((failure) => failure !== key))
    }))
    try {
      await api.literature.transact({
        kind: 'set-collection-item',
        collectionId,
        itemId,
        included: true
      })
      // Move focus before the successful action disappears, only while it still owns focus.
      if (document.activeElement === trigger)
        document.getElementById(`${id}-abstract-${row.key}`)?.focus()
      setLibraryChanged(true)
      update((current) => ({
        ...current,
        collectionIds: new Map(current.collectionIds).set(itemId, [
          ...(current.collectionIds.get(itemId) ?? []),
          collectionId
        ])
      }))
    } catch {
      update((current) => ({ ...current, failures: new Set(current.failures).add(key) }))
    } finally {
      linking.current = false
      if (!closed.current) setLinkingKey(undefined)
    }
  }
  const commit = async (): Promise<void> => {
    if (
      closed.current ||
      importingRef.current ||
      linking.current ||
      searching ||
      (!selected.size && !saved)
    )
      return
    importingRef.current = true
    setImporting(true)
    setError(undefined)
    setSearchFailure(undefined)
    searchFailureFocusOrigin.current = null
    let receipt = saved
    try {
      if (!receipt) {
        const items = [...selected.values()]
        if (!withinRecordImportByteLimit(items)) {
          setError({
            message: t(
              'The selected references are too large to import together. Select fewer references and import them in batches.'
            )
          })
          return
        }
        if (!(await refreshSelectedStatuses(items))) return
        try {
          const result = await api.literature.importRecords({
            mode: 'commit',
            items,
            onTrashedMatch: 'reject',
            ...(destination.collectionId ? { collectionId: destination.collectionId } : {})
          })
          if (!result.imported) throw new Error('Import did not return a receipt.')
          receipt = result.imported
        } catch (cause) {
          if (!(cause instanceof Error && cause.message.includes(LITERATURE_IMPORT_TRASHED_MATCH)))
            throw cause
          if (await refreshSelectedStatuses(items))
            setError({
              message: t(
                'A selected reference was moved to Trash. Review your selection and try again.'
              )
            })
          return
        }
        setSaved(receipt)
      }
      if (destination.projectId) {
        await linkImportedProjectItems(api.literature, destination.projectId, receipt.itemIds)
      }
      // The receipt contains unique IDs in input order. Concurrent deduplication can
      // collapse several inputs into one ID; resolve ambiguous rows locally in that case.
      const keys = [...selected.keys()]
      const ids = new Map<string, string>()
      if (keys.length === receipt.itemIds.length || receipt.itemIds.length === 1) {
        for (const [index, key] of keys.entries()) {
          ids.set(key, receipt.itemIds[index] ?? receipt.itemIds[0])
        }
      } else {
        const visible = page?.rows.filter((row) => selected.has(row.key)) ?? []
        if (visible.length) {
          try {
            const preview = await api.literature.importRecords({
              mode: 'preview',
              items: visible.map((row) => row.item)
            })
            for (const entry of preview.entries) {
              if (entry.existingItemId) ids.set(visible[entry.index].key, entry.existingItemId)
            }
          } catch {
            // The write succeeded. Keep the rows unavailable until the next search.
          }
        }
      }
      setPage(
        (current) =>
          current && {
            ...current,
            rows: current.rows.map((row) =>
              selected.has(row.key)
                ? { ...row, status: 'existing', existingItemId: ids.get(row.key) }
                : row
            )
          }
      )
      setSelected(new Map())
      setSaved(undefined)
      setLibraryChanged(true)
      onImported(receipt)
    } catch {
      setError({
        message: receipt
          ? t(
              'References were saved, but the destination could not be updated. You can find them in All references.'
            )
          : t('Reference import failed. Please try again.')
      })
    } finally {
      importingRef.current = false
      if (!closed.current) setImporting(false)
    }
  }
  const resultCount = page
    ? t('{{count}} matching references', {
        count: page.total,
        defaultValue_one: '{{count}} matching reference'
      })
    : ''
  const hasPageNavigation = Boolean(page && (page.nextOffset !== null || page.offset > 0))
  const available = page?.rows.filter(selectable) ?? []
  const { selectedOnPage, additionsOnPage, pageFullySelected, deselectPage, pageSelectionChanges } =
    getPageSelection(available, selected)
  const searchFailureNotice =
    searchFailure && !error ? (
      <div
        ref={errorRef}
        tabIndex={-1}
        className="rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <LiteratureAlert
          title={searchFailure.message}
          actions={{
            primary: searchFailure.retryable
              ? {
                  label: t('Retry'),
                  disabled: linkingBusy,
                  onClick: () =>
                    void search(
                      searchFailure.query,
                      searchFailure.offset,
                      searchFailure.pageSize,
                      searchFailure.location
                    )
                }
              : undefined
          }}
        />
      </div>
    ) : null
  const targetName = (target: SourceSearchDestination): string =>
    target.projectId || target.collectionId ? target.name : t('Library')
  const pagination = page && (hasPageNavigation || page.searchableTotal > pageSizes[0]) && (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        {hasPageNavigation && page.offset < page.searchableTotal && (
          <span className="tabular-nums text-muted-foreground">
            {t('Showing {{from}}–{{to}} of {{total}}', {
              from: page.offset + 1,
              to: page.nextOffset ?? page.searchableTotal,
              total: page.searchableTotal
            })}
          </span>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2 text-muted-foreground">
            <label className="max-sm:sr-only" htmlFor={`${id}-page-size`}>
              {t('Results per page')}
            </label>
            <Select
              value={String(limit)}
              disabled={searching || importing || linkingBusy || Boolean(saved)}
              onValueChange={(value) => void search(page.query, 0, Number(value), 'pagination')}
            >
              <SelectTrigger id={`${id}-page-size`} className="w-auto">
                <SelectValue>
                  <span className="hidden sm:inline">{limit}</span>
                  <span className="sm:hidden">{t('{{size}} per page', { size: limit })}</span>
                </SelectValue>
              </SelectTrigger>
              <SelectContent className="min-w-[var(--radix-select-trigger-width)]">
                {pageSizes.map((size) => (
                  <SelectItem key={size} value={String(size)}>
                    {size}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {hasPageNavigation && (
            <>
              <Button
                variant="outline"
                size="icon-sm"
                aria-label={t('Previous page')}
                title={t('Previous page')}
                disabled={
                  searching || importing || linkingBusy || Boolean(saved) || page.offset === 0
                }
                onClick={() =>
                  void search(page.query, page.previousOffsets.at(-1) ?? 0, limit, 'pagination')
                }
              >
                <ChevronLeft className="size-4" aria-hidden="true" />
              </Button>
              <Button
                variant="outline"
                size="icon-sm"
                aria-label={t('Next page')}
                title={t('Next page')}
                disabled={
                  searching ||
                  importing ||
                  linkingBusy ||
                  Boolean(saved) ||
                  page.nextOffset === null
                }
                onClick={() => {
                  if (page.nextOffset !== null)
                    void search(page.query, page.nextOffset, limit, 'pagination')
                }}
              >
                <ChevronRight className="size-4" aria-hidden="true" />
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  )
  return (
    <LiteratureImportDialogFrame
      title={t('Search databases and import')}
      className="h-[90dvh]"
      busy={importing || linkingBusy}
      onClose={close}
      onCloseAutoFocus={onCloseAutoFocus}
      footer={
        <div className={`${dialogFooterClassName} items-center gap-x-2 gap-y-1.5`}>
          {importMessage && !importing && !error && (
            <span
              role="status"
              className="w-full min-w-0 self-center text-xs text-muted-foreground [overflow-wrap:anywhere]"
            >
              {importMessage}
            </span>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                className="mr-auto min-w-0 max-w-64 gap-2 px-3 max-sm:max-w-[48%]"
                disabled={importing || linkingBusy || Boolean(saved) || destinations.length <= 1}
                aria-label={`${t('Import to')}: ${targetName(destination)}`}
                title={targetName(destination)}
              >
                <span className="shrink-0 text-muted-foreground">{t('Import to')}</span>
                <span className="truncate">{targetName(destination)}</span>
                {destinations.length > 1 ? (
                  <ChevronDown className="size-4 shrink-0" aria-hidden="true" />
                ) : null}
              </Button>
            </DropdownMenuTrigger>

            {destinations.length > 1 ? (
              <DropdownMenuContent
                side="top"
                align="start"
                collisionPadding={{
                  top: menuTopPadding,
                  right: 8,
                  bottom: 8,
                  left: 8
                }}
                className="w-72"
                aria-label={t('Import to')}
              >
                {[
                  {
                    label: undefined,
                    options: destinations.filter(
                      (target) => !target.projectId && !target.collectionId
                    )
                  },
                  {
                    label: t('Projects'),
                    options: destinations.filter(
                      (target) => target.projectId && !target.collectionId
                    )
                  },
                  {
                    label: t('Collections'),
                    options: destinations.filter((target) => target.collectionId)
                  }
                ]
                  .filter(({ options }) => options.length)
                  .map(({ label, options }, index) => (
                    <div key={label ?? 'library'} role="group" aria-label={label}>
                      {index > 0 ? <DropdownMenuSeparator /> : null}
                      {label ? <DropdownMenuLabel>{label}</DropdownMenuLabel> : null}
                      {options.map((target) => (
                        <DropdownMenuItem
                          key={destinationKey(target)}
                          role="menuitemradio"
                          aria-checked={destinationKey(destination) === destinationKey(target)}
                          className="gap-2"
                          onSelect={() => onDestinationChange(target)}
                        >
                          <span className="min-w-0 flex-1 break-words">{targetName(target)}</span>
                          <span className="flex size-4 shrink-0 items-center justify-center">
                            {destinationKey(destination) === destinationKey(target) ? (
                              <Check className="size-4" aria-hidden="true" />
                            ) : null}
                          </span>
                        </DropdownMenuItem>
                      ))}
                    </div>
                  ))}
              </DropdownMenuContent>
            ) : null}
          </DropdownMenu>
          <div className="ml-auto flex min-w-0 flex-wrap justify-end gap-2">
            <Button
              className="hidden sm:inline-flex"
              variant="outline"
              disabled={importing || linkingBusy}
              onClick={close}
            >
              {t('Close')}
            </Button>
            <Button
              className="shrink-0"
              disabled={importing || linkingBusy || searching || (!selected.size && !saved)}
              aria-busy={importing}
              onClick={() => void commit()}
            >
              {importing ? (
                <LoaderCircle
                  className="size-4 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : null}
              <span aria-live="polite" aria-atomic="true">
                {importing
                  ? t('Importing…')
                  : saved
                    ? t('Retry')
                    : !selected.size
                      ? t('Import references')
                      : t('Import {{count}} references', {
                          count: selected.size,
                          defaultValue_one: 'Import {{count}} reference'
                        })}
              </span>
            </Button>
          </div>
        </div>
      }
    >
      <div className="@container/source-search shrink-0 p-5">
        <fieldset
          disabled={importing || linkingBusy || Boolean(saved)}
          className="min-w-0 space-y-4"
        >
          <form
            onSubmit={(event) => {
              event.preventDefault()
              void search(query.trim())
            }}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-3 @min-[32rem]/source-search:grid-cols-[8.5rem_minmax(0,1fr)_auto]"
          >
            <div className="col-span-2 min-w-0 @min-[32rem]/source-search:col-span-1">
              <label id={`${id}-source`} className="sr-only">
                {t('Database')}
              </label>
              <Select
                value={source}
                onValueChange={(value: Source) => {
                  cancelSearch()
                  setPage(undefined)
                  setSelected(new Map())
                  setSource(value)
                }}
              >
                <SelectTrigger aria-labelledby={`${id}-source`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {LITERATURE_SEARCH_SOURCES.map((source) => (
                    <SelectItem key={source} value={source}>
                      {sourceLabels[source]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="min-w-0">
              <label htmlFor={`${id}-query`} className="sr-only">
                {t('Search query')}
              </label>
              <Input
                ref={queryRef}
                id={`${id}-query`}
                autoFocus
                aria-invalid={queryTooLong || undefined}
                aria-describedby={queryTooLong ? `${id}-query-length` : undefined}
                value={query}
                placeholder={t('e.g., sleep AND cognition')}
                onChange={(event) => {
                  if (event.currentTarget.value.trim() !== query.trim()) cancelSearch()
                  setQuery(event.currentTarget.value)
                }}
              />
            </div>
            <Button
              type="submit"
              variant="outline"
              className="min-w-20"
              disabled={searching || !queryLength || queryTooLong}
              aria-busy={searching}
            >
              {searching ? (
                <LoaderCircle
                  className="size-4 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : (
                <Search className="size-4" aria-hidden="true" />
              )}
              {searching ? t('Searching…') : t('Search')}
            </Button>
            {queryTooLong && (
              <p
                id={`${id}-query-length`}
                role="status"
                className="col-span-full text-xs text-destructive"
              >
                {t('Query too long ({{length}}/{{limit}}).', {
                  length: queryLength,
                  limit: LITERATURE_SOURCE_QUERY_MAX_LENGTH
                })}
              </p>
            )}
          </form>
        </fieldset>
      </div>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-5 pb-5">
        {!page && !error && !searchFailure ? (
          <div
            role="status"
            className="flex h-full flex-col items-center justify-center gap-3 text-center text-sm text-muted-foreground"
          >
            {searching ? (
              <LoaderCircle
                aria-hidden="true"
                className="size-8 animate-spin motion-reduce:animate-none"
              />
            ) : (
              <BookOpen aria-hidden="true" className="size-10 opacity-60" />
            )}
            <p>
              {searching
                ? t('Searching…')
                : t('Enter keywords or a PubMed query to find references.')}
            </p>
          </div>
        ) : null}
        {error ? (
          <div
            ref={errorRef}
            tabIndex={-1}
            className="rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <LiteratureAlert title={error.message}>
              {error.additionalRemoved?.length ? (
                <details className="group/removed min-w-0">
                  <summary
                    id={`${id}-removed-summary`}
                    className="flex min-h-8 w-fit cursor-pointer list-none items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground focus-visible:keyboard-focus [&::-webkit-details-marker]:hidden"
                  >
                    <ChevronDown
                      className="size-3.5 shrink-0 -rotate-90 group-open/removed:rotate-0"
                      aria-hidden="true"
                    />
                    {t('Also removed: {{total}}.', { total: error.additionalRemoved.length })}
                  </summary>
                  <div
                    role="region"
                    aria-labelledby={`${id}-removed-summary`}
                    tabIndex={0}
                    className="max-h-48 overflow-y-auto overscroll-contain rounded-sm py-1 pr-2 focus-visible:keyboard-focus focus-visible:-outline-offset-2"
                  >
                    <ul className="list-disc space-y-2 pl-4 text-xs leading-5 text-muted-foreground">
                      {error.additionalRemoved.map(({ title, reason }, index) => (
                        <li key={index} className="break-words">
                          {t('Removed from selection: {{title}} ({{reason}}).', { title, reason })}
                        </li>
                      ))}
                    </ul>
                  </div>
                </details>
              ) : null}
            </LiteratureAlert>
          </div>
        ) : searchFailure?.location !== 'pagination' ? (
          searchFailureNotice
        ) : null}
        {page ? (
          <section
            aria-busy={searching || importing}
            className={page.total === 0 ? 'flex min-h-full flex-col gap-3' : 'space-y-3'}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3
                ref={resultsRef}
                tabIndex={-1}
                className="min-w-0 [overflow-wrap:anywhere] rounded-sm text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {query.trim() === page.query
                  ? resultCount
                  : t('{{results}} for “{{query}}”', { results: resultCount, query: page.query })}
              </h3>
              {available.length > 1 ? (
                <label className="flex min-h-8 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    className="size-4 accent-primary focus-visible:keyboard-focus"
                    disabled={
                      searching || importing || Boolean(saved) || !pageSelectionChanges.length
                    }
                    aria-describedby={
                      selected.size >= LITERATURE_RECORD_IMPORT_MAX_RECORDS
                        ? `${id}-selection-limit`
                        : undefined
                    }
                    checked={pageFullySelected}
                    ref={(node) => {
                      if (node) node.indeterminate = selectedOnPage.length > 0 && !pageFullySelected
                    }}
                    onChange={() => {
                      setSelected((current) =>
                        updateSourceSelection(current, pageSelectionChanges, !deselectPage)
                      )
                    }}
                  />
                  {deselectPage && !pageFullySelected
                    ? t('Clear selection on this page')
                    : additionsOnPage.length > 0 &&
                        selectedOnPage.length + additionsOnPage.length < available.length
                      ? t('Select {{number}} on this page', { number: additionsOnPage.length })
                      : t('Select all available references on this page')}
                </label>
              ) : null}
            </div>
            {selected.size >= LITERATURE_RECORD_IMPORT_MAX_RECORDS ? (
              <p
                id={`${id}-selection-limit`}
                role="status"
                className="text-xs text-muted-foreground"
              >
                {t('Select up to {{limit}} references.', {
                  limit: LITERATURE_RECORD_IMPORT_MAX_RECORDS
                })}
              </p>
            ) : null}
            {page.unmatchedTerms?.length ? (
              <LiteratureAlert
                level="warning"
                role="status"
                title={t('PubMed did not apply these terms as entered: {{terms}}', {
                  terms: page.unmatchedTerms.join(', ')
                })}
              />
            ) : null}
            {page.unsupportedBookPmids?.length ? (
              <p role="status" className="text-sm text-muted-foreground">
                {t('Books and book chapters in these results cannot be imported yet.')}
              </p>
            ) : null}
            {page.omittedPmids.some((pmid) => !page.unsupportedBookPmids?.includes(pmid)) ? (
              <LiteratureAlert
                level="warning"
                role="status"
                title={t(
                  'Some records lack the information needed for import or are temporarily unavailable.'
                )}
              />
            ) : null}
            {page.total > page.searchableTotal ? (
              <p role="status" className="text-xs text-muted-foreground">
                {t(
                  'PubMed exposes only the first {{limit}} matches. Narrow your query to find more specific references.',
                  { limit: page.searchableTotal }
                )}
              </p>
            ) : null}
            {collectionTarget && membership?.page === page && membership.failed ? (
              <LiteratureAlert
                variant="inline"
                title={t('Collection membership could not be checked. Please try again.')}
                actions={{
                  primary: {
                    label: t('Retry'),
                    onClick: () => {
                      setMembership(undefined)
                      setMembershipRetry((current) => current + 1)
                    }
                  }
                }}
              />
            ) : null}
            {page.rows.length ? (
              <fieldset
                disabled={searching || importing || Boolean(saved)}
                className="min-w-0 space-y-2"
              >
                <legend className="sr-only">{t('Select references')}</legend>

                <div className="divide-y divide-border/70 border-t border-border">
                  {page.rows.map((row) => {
                    const checked = selected.has(row.key)
                    const collections =
                      row.status === 'existing' && row.existingItemId && membership?.page === page
                        ? membership.collectionIds.get(row.existingItemId)
                        : undefined
                    const inCollection = Boolean(
                      destination.collectionId && collections?.includes(destination.collectionId)
                    )
                    const relationKey = `${destination.collectionId}:${row.existingItemId}`
                    const adding = linkingKey === relationKey
                    const addFailed = Boolean(
                      membership?.page === page && membership.failures.has(relationKey)
                    )
                    const first = row.item.creators[0]
                    const author =
                      first?.nameMode === 'organization'
                        ? first.literalName
                        : first?.familyName || first?.givenName
                    const summary = [
                      typeFieldText(row.item, 'journalAbbreviation') || row.item.containerTitle,
                      row.item.issuedYear,
                      author && row.item.creators.length > 1
                        ? t('{{author}} et al.', { author })
                        : author
                    ]
                      .filter(Boolean)
                      .join(' · ')
                    const disabled =
                      searching ||
                      importing ||
                      Boolean(saved) ||
                      !selectable(row) ||
                      !canToggleSourceRow(selected, row.key)
                    return (
                      <div key={row.key} className="space-y-1 px-2 py-3">
                        <label
                          htmlFor={`${id}-reference-${row.key}`}
                          className={`flex items-start gap-3 py-0.5 ${disabled ? 'cursor-default' : 'cursor-pointer'}`}
                        >
                          <input
                            id={`${id}-reference-${row.key}`}
                            type="checkbox"
                            className="mt-0.5 size-4 shrink-0 accent-primary focus-visible:keyboard-focus"
                            aria-describedby={
                              row.status !== 'ready' ? `${id}-status-${row.key}` : undefined
                            }
                            checked={checked}
                            disabled={disabled}
                            onChange={(event) => {
                              const checked = event.target.checked
                              setSelected((current) =>
                                updateSourceSelection(current, [row], checked)
                              )
                            }}
                          />
                          <span className="min-w-0 flex-1 break-words text-sm font-medium leading-5">
                            {row.item.title}
                          </span>
                        </label>
                        <div className="min-w-0 space-y-1 pl-7">
                          {summary && (
                            <p className="min-w-0 break-words text-xs leading-5 text-muted-foreground">
                              {summary}
                            </p>
                          )}
                          {row.status === 'trash' ? (
                            <p className="text-xs leading-5 text-muted-foreground">
                              {t('Restore this reference from Trash to use it again.')}
                            </p>
                          ) : null}
                          {row.warnings.length ? (
                            <p className="text-xs leading-5 text-status-warning-foreground dark:text-status-warning-dark-foreground">
                              {row.warnings
                                .map((warning) => recordImportWarningLabel(warning, t))
                                .join(' · ')}
                            </p>
                          ) : null}
                          <SearchResultAbstract
                            id={`${id}-abstract-${row.key}`}
                            item={row.item}
                            error={
                              addFailed ? (
                                <LiteratureAlert
                                  variant="inline"
                                  title={t('Collection link could not be updated.')}
                                />
                              ) : undefined
                            }
                          >
                            {row.status !== 'ready' ||
                            (destination.collectionId && collections && !inCollection) ? (
                              <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1">
                                {row.status !== 'ready' ? (
                                  <span
                                    id={`${id}-status-${row.key}`}
                                    className={
                                      row.status === 'warning' || row.status === 'conflict'
                                        ? 'text-xs leading-5 text-status-warning-foreground dark:text-status-warning-dark-foreground'
                                        : 'text-xs leading-5 text-muted-foreground'
                                    }
                                  >
                                    <span aria-live="polite">
                                      {inCollection
                                        ? t('Already in this collection')
                                        : statusLabel(row.status)}
                                    </span>
                                  </span>
                                ) : null}
                                {destination.collectionId && collections && !inCollection ? (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="h-8 text-primary aria-disabled:opacity-50"
                                    disabled={linkingBusy && !adding}
                                    aria-disabled={adding || undefined}
                                    aria-busy={adding}
                                    onClick={(event) =>
                                      void addToCollection(row, event.currentTarget)
                                    }
                                  >
                                    {adding ? (
                                      <LoaderCircle
                                        className="size-4 animate-spin motion-reduce:animate-none"
                                        aria-hidden="true"
                                      />
                                    ) : null}
                                    {addFailed ? t('Retry') : t('Add to this collection')}
                                  </Button>
                                ) : null}
                              </div>
                            ) : null}
                          </SearchResultAbstract>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </fieldset>
            ) : page.offset >= page.searchableTotal ? (
              <p
                role="status"
                className="flex flex-1 flex-col items-center justify-center gap-3 py-6 text-center text-sm text-muted-foreground"
              >
                <SearchX aria-hidden="true" className="size-10 opacity-60" />
                {page.total === 0
                  ? t('No references matched this query.')
                  : t('No references on this page')}
              </p>
            ) : null}
            {searchFailure?.location === 'pagination' ? searchFailureNotice : null}
            {!hasPageNavigation && pagination}
          </section>
        ) : null}
      </div>
      {hasPageNavigation && (
        <div className="shrink-0 border-t border-border px-5 py-1.5">{pagination}</div>
      )}
    </LiteratureImportDialogFrame>
  )
}
