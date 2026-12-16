import { ActionToast } from '@/components/ActionToast'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Checkbox } from 'radix-ui'
import { Badge } from '@/components/ui/badge'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import {
  ArrowLeft,
  Check,
  Cloud,
  HardDriveDownload,
  Link2,
  LoaderCircle,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Save,
  Sparkles,
  Trash2
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { LiteraturePreviewItem } from '../renderer-host'
import { useLiteratureHost } from '../renderer-host'
import { formatBytes } from '../../../../../shared/update'
import type {
  TeamLiteratureErrorCode,
  TeamLiteratureResponse
} from '../../../../../shared/team-literature'
import type { LiteratureReadingDocument } from '../renderer-host'
import { literatureReadingDocument } from '../workflows/literature-reading'
import { LiteraturePagination } from '../list/LiteraturePagination'
import { LiteratureReadingStatusLabel } from '../LiteratureReadingStatusLabel'
import {
  LiteratureTable,
  LiteratureTableScrollArea,
  LiteratureTextTooltip
} from '../LiteratureTable'
import { TeamLiteratureCreateDialog } from './TeamLiteratureCreateDialog'
import { TeamLiteratureDetailDialog } from './TeamLiteratureDetailDialog'
import { TeamProjectDialog } from './TeamProjectDialog'
import type { TeamLiteratureTarget } from './TeamSidebarSection'
import type { TeamLiteratureController } from './useTeamLiterature'

type TeamRow = TeamLiteratureResponse['list']['items'][number]
type ReadingStatus = 'unread' | 'reading' | 'read' | 'all'
type TeamSort = 'updated' | 'created' | 'title' | 'year' | 'rating'
type TeamPageSize = 25 | 50 | 100
type PendingProjectAction = Readonly<{ action: 'link' | 'read'; itemIds: readonly string[] }>

const sortOrder = (sort: TeamSort): 'asc' | 'desc' =>
  sort === 'title' || sort === 'year' ? 'asc' : 'desc'

/** Browse, filter and manage team references and view storage usage. */
export function TeamLiteratureView({
  controller,
  target,
  onSelectTarget,
  onBack,
  onPreview
}: Readonly<{
  controller: TeamLiteratureController
  target: TeamLiteratureTarget
  onSelectTarget: (target: TeamLiteratureTarget) => void
  onBack: () => void
  onPreview: (item: LiteraturePreviewItem) => void
}>): React.JSX.Element {
  const { t } = useTranslation()
  const { useProjectStore, useNavigationStore } = useLiteratureHost()
  const { api: hostApi } = useLiteratureHost()
  const projects = useProjectStore((state) => state.projects)
  const activeProjects = useMemo(
    () => projects.filter((project) => project.archivedAt === undefined),
    [projects]
  )
  const startPdfReadingConversation = useNavigationStore(
    (state) => state.startPdfReadingConversation
  )
  const startPdfReadingConversations = useNavigationStore(
    (state) => state.startPdfReadingConversations
  )
  const [query, setQuery] = useState('')
  const [appliedQuery, setAppliedQuery] = useState('')
  const [readingStatus, setReadingStatus] = useState<ReadingStatus>('all')
  const [sort, setSort] = useState<TeamSort>('updated')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<TeamPageSize>(25)
  const [rows, setRows] = useState<TeamRow[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [listError, setListError] = useState<TeamLiteratureErrorCode>()
  const [revision, setRevision] = useState(0)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [detailId, setDetailId] = useState<string>()
  const [createOpen, setCreateOpen] = useState(false)
  const [pendingProject, setPendingProject] = useState<PendingProjectAction>()
  const [projectBusy, setProjectBusy] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<readonly string[]>()
  const [deleting, setDeleting] = useState(false)
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set())
  const [toast, setToast] = useState<{ title: string; detail?: string }>()
  const refreshGeneration = useRef(0)
  const previousConnectionKey = useRef(controller.connectionKey)
  const trash = target.kind === 'trash'
  const collectionId = target.kind === 'collection' ? target.collectionId : undefined

  useEffect(() => {
    const timer = setTimeout(() => setAppliedQuery(query.trim()), 250)
    return () => clearTimeout(timer)
  }, [query])

  useEffect(() => {
    if (previousConnectionKey.current === controller.connectionKey) return
    previousConnectionKey.current = controller.connectionKey
    refreshGeneration.current += 1
    // Discard the previous team's rows and pending actions on account or organization changes.
    setRows([])
    setTotal(0)
    setListError(undefined)
    setSelected(new Set())
    setDetailId(undefined)
    setCreateOpen(false)
    setPendingProject(undefined)
    setProjectBusy(false)
    setPendingDelete(undefined)
    setDeleting(false)
    setBusyIds(new Set())
    setToast(undefined)
    setPage(1)
  }, [controller.connectionKey])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Reset pagination and selection when filters or scope change.
    setPage(1)
    setSelected(new Set())
  }, [appliedQuery, collectionId, readingStatus, sort, target.kind])

  useEffect(() => {
    if (!controller.isAuthenticated) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- Clear the list on sign-out.
      setRows([])
      setTotal(0)
      setLoading(false)
      return
    }
    const generation = ++refreshGeneration.current
    setLoading(true)
    setListError(undefined)
    void controller
      .execute({
        action: 'list',
        query: {
          ...(appliedQuery ? { q: appliedQuery } : {}),
          ...(collectionId ? { collectionId } : {}),
          ...(readingStatus === 'all' ? {} : { readingStatus }),
          status: trash ? 'deleted' : 'active',
          sort,
          order: sortOrder(sort),
          page,
          pageSize
        }
      })
      .then((result) => {
        if (generation !== refreshGeneration.current) return
        setLoading(false)
        if (!result.ok) {
          setListError(result.error)
          return
        }
        setRows(result.data.items)
        setTotal(result.data.total)
      })
    // Depend on stable controller members to avoid refetching on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    appliedQuery,
    collectionId,
    controller.isAuthenticated,
    controller.execute,
    controller.connectionKey,
    page,
    pageSize,
    readingStatus,
    revision,
    sort,
    trash
  ])

  useEffect(() => {
    if (controller.isAuthenticated) return
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Close team details and dialogs on sign-out.
    setDetailId(undefined)
    setCreateOpen(false)
    setPendingProject(undefined)
    setPendingDelete(undefined)
    setSelected(new Set())
  }, [controller.isAuthenticated])

  const allSelected = rows.length > 0 && rows.every((row) => selected.has(row.item.id))
  const summary = controller.summary
  const selectedIds = [...selected]
  const errorMessage = (code: TeamLiteratureErrorCode): string => controller.errorMessage(code)
  const replaceRow = (next: TeamRow): void => {
    setRows((current) => current.map((row) => (row.item.id === next.item.id ? next : row)))
  }
  const markBusy = (ids: readonly string[], busy: boolean): void => {
    setBusyIds((current) => {
      const next = new Set(current)
      for (const id of ids) {
        if (busy) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }
  const refresh = (): void => setRevision((value) => value + 1)
  const notify = (title: string, detail?: string): void => setToast({ title, detail })

  const setRowReadingStatus = async (
    row: TeamRow,
    status: Exclude<ReadingStatus, 'all'>
  ): Promise<void> => {
    markBusy([row.item.id], true)
    const result = await controller.execute({
      action: 'patch',
      itemId: row.item.id,
      userState: { readingStatus: status }
    })
    markBusy([row.item.id], false)
    if (!result.ok) {
      notify(t('Reading status could not be updated.'), controller.errorMessage(result.error))
      return
    }
    replaceRow(result.data)
  }

  const materialize = async (
    itemId: string,
    options: { projectId?: string; includeAttachments?: boolean }
  ): Promise<string | undefined> => {
    const result = await controller.execute({
      action: 'materializeToLocal',
      itemId,
      ...(options.projectId ? { projectId: options.projectId } : {}),
      ...(options.includeAttachments ? { includeAttachments: true } : {})
    })
    if (!result.ok) return undefined
    return result.data.localItemId
  }

  const saveToPersonal = async (itemIds: readonly string[]): Promise<void> => {
    markBusy(itemIds, true)
    let saved = 0
    for (const itemId of itemIds) {
      if (await materialize(itemId, { includeAttachments: true })) saved += 1
    }
    markBusy(itemIds, false)
    if (saved > 0) refresh()
    if (saved === itemIds.length) {
      notify(
        itemIds.length === 1
          ? t('Saved to your personal library.')
          : t('{{count}} references saved to your personal library.', {
              count: saved,
              defaultValue_one: '{{count}} reference saved to your personal library.'
            })
      )
    } else if (saved > 0) {
      notify(
        t('{{count}} references saved to your personal library.', {
          count: saved,
          defaultValue_one: '{{count}} reference saved to your personal library.'
        }),
        t('Some team references could not be saved.')
      )
    } else {
      notify(t('The team references could not be saved.'))
    }
  }

  const runProjectAction = async (projectId: string): Promise<void> => {
    if (!pendingProject || projectBusy) return
    setProjectBusy(true)
    const ids = pendingProject.itemIds
    markBusy(ids, true)
    const reading: LiteratureReadingDocument[] = []
    let completed = 0
    for (const itemId of ids) {
      const localItemId = await materialize(itemId, {
        projectId,
        includeAttachments: pendingProject.action === 'read'
      })
      if (!localItemId) continue
      completed += 1
      if (pendingProject.action !== 'read') continue
      try {
        const local = await hostApi.literature.get(localItemId)
        const document = local ? literatureReadingDocument(local) : undefined
        if (document) reading.push(document)
      } catch {
        /* Continue with the remaining references if one local read fails. */
      }
    }
    markBusy(ids, false)
    setProjectBusy(false)
    if (completed > 0) refresh()
    if (pendingProject.action === 'link') {
      if (completed === ids.length) {
        notify(
          ids.length === 1
            ? t('Linked to project.')
            : t('{{count}} references linked to project.', {
                count: completed,
                defaultValue_one: '{{count}} reference linked to project.'
              })
        )
      } else if (completed > 0) {
        notify(
          t('{{count}} references linked to project.', {
            count: completed,
            defaultValue_one: '{{count}} reference linked to project.'
          }),
          t('Some team references could not be linked.')
        )
      } else {
        notify(t('The team references could not be linked to the project.'))
      }
      setPendingProject(undefined)
      return
    }
    setPendingProject(undefined)
    if (reading.length === 0) {
      notify(t('No multi-page PDFs available'))
      return
    }
    const opened =
      reading.length === 1
        ? startPdfReadingConversation(projectId, reading[0]!.item, reading[0]!.source)
        : startPdfReadingConversations(projectId, reading)
    if (!opened) notify(t('No multi-page PDFs available'))
  }

  const changeLifecycle = async (
    itemIds: readonly string[],
    action: 'trash' | 'restore'
  ): Promise<void> => {
    markBusy(itemIds, true)
    let changed = 0
    for (const itemId of itemIds) {
      const result =
        action === 'trash'
          ? await controller.execute({ action: 'delete', itemId })
          : await controller.execute({ action: 'patch', itemId, status: 'active' })
      if (result.ok) changed += 1
    }
    markBusy(itemIds, false)
    setSelected(new Set())
    if (changed > 0) {
      refresh()
      void controller.refreshSummary()
      notify(
        action === 'trash'
          ? t('Moved to team trash.')
          : itemIds.length === 1
            ? t('Restored to team library.')
            : t('{{count}} references restored to team library.', {
                count: changed,
                defaultValue_one: '{{count}} reference restored to team library.'
              })
      )
    } else {
      notify(
        action === 'trash'
          ? t('The team references could not be moved to trash.')
          : t('The team references could not be restored.')
      )
    }
  }

  const deletePermanently = async (): Promise<void> => {
    if (!pendingDelete || deleting) return
    setDeleting(true)
    markBusy(pendingDelete, true)
    let deleted = 0
    for (const itemId of pendingDelete) {
      const result = await controller.execute({ action: 'delete', itemId, permanent: true })
      if (result.ok) deleted += 1
    }
    markBusy(pendingDelete, false)
    setDeleting(false)
    setSelected(new Set())
    if (deleted > 0) {
      refresh()
      void controller.refreshSummary()
      notify(
        deleted === 1
          ? t('Deleted permanently from team library.')
          : t('{{count}} references deleted permanently from team library.', {
              count: deleted,
              defaultValue_one: '{{count}} reference deleted permanently from team library.'
            })
      )
    } else {
      notify(t('The team references could not be deleted.'))
    }
    setPendingDelete(undefined)
  }

  const readingStatusLabels = useMemo(
    () =>
      ({
        unread: t('Unread'),
        reading: t('Reading', { context: 'readingStatus' }),
        read: t('Read', { context: 'readingStatus' })
      }) as const,
    [t]
  )
  const retrySummary = (): void => {
    void controller.refreshSummary()
    refresh()
  }

  if (!controller.isAuthenticated) {
    return (
      <div className="flex h-full min-h-0 w-full flex-col px-4 py-6 lg:px-6 lg:py-8">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="-ml-2 mb-4 self-start"
          onClick={onBack}
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          {t('Back to references')}
        </Button>
        <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border-300/80 p-8 text-center">
          <Cloud className="size-7 text-muted-foreground" aria-hidden="true" />
          <h2 className="text-base font-medium">{t('Sign in to a team')}</h2>
          <p className="max-w-md text-sm text-muted-foreground">
            {t('Sign in to your team account to open the shared literature library.')}
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 w-full flex-col px-4 py-6 lg:px-6 lg:py-8">
      <div className="flex shrink-0 flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <Button type="button" variant="ghost" size="sm" className="-ml-2 mb-2" onClick={onBack}>
            <ArrowLeft className="size-4" aria-hidden="true" />
            {t('Back to references')}
          </Button>
          <h2 className="text-2xl font-semibold tracking-tight">
            {trash ? t('Team trash') : t('Team literature')}
          </h2>
          <p className="mt-1 max-w-2xl text-sm leading-6 text-muted-foreground">
            {t('References shared with everyone in {{name}}.', {
              name: controller.orgName || t('Team')
            })}
          </p>
        </div>
        {!trash ? (
          <Button type="button" onClick={() => setCreateOpen(true)}>
            <Plus className="size-4" aria-hidden="true" />
            {t('Add to team library')}
          </Button>
        ) : null}
      </div>

      <div className="mt-4 flex shrink-0 flex-wrap items-center gap-x-5 gap-y-1 text-sm text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <Cloud className="size-4" aria-hidden="true" />
          {t('{{used}} of {{quota}} used', {
            used: formatBytes(summary?.used_bytes ?? 0),
            quota: formatBytes(summary?.quota_bytes ?? 0)
          })}
        </span>
        <span>
          {t('{{count}} active references', {
            count: summary?.active_item_count ?? 0,
            defaultValue_one: '{{count}} active reference'
          })}
        </span>
        <span>
          {t('{{count}} in trash', {
            count: summary?.trash_item_count ?? 0,
            defaultValue_one: '{{count}} in trash'
          })}
        </span>
      </div>

      {controller.summaryError ? (
        <Alert
          variant="inline"
          role="alert"
          level={controller.summaryError === 'STORAGE_NOT_CONFIGURED' ? 'warning' : 'error'}
          className="mt-4"
          description={errorMessage(controller.summaryError)}
          actions={{ primary: { label: t('Retry'), onClick: retrySummary } }}
        />
      ) : null}
      {listError ? (
        <Alert
          variant="inline"
          role="alert"
          level="warning"
          className="mt-4"
          description={errorMessage(listError)}
          actions={{ primary: { label: t('Retry'), onClick: refresh } }}
        />
      ) : null}

      <div className="mt-4 flex shrink-0 flex-wrap items-center gap-2">
        <Input
          value={query}
          aria-label={t('Search team library')}
          placeholder={t('Search team library')}
          className="w-full sm:w-72"
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
        {!trash ? (
          <Select
            value={target.kind === 'collection' ? target.collectionId : 'all'}
            onValueChange={(value) =>
              onSelectTarget(
                value === 'all' ? { kind: 'all' } : { kind: 'collection', collectionId: value }
              )
            }
          >
            <SelectTrigger aria-label={t('Team collection')} className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('All team collections')}</SelectItem>
              {(summary?.collections ?? []).map((collection) => (
                <SelectItem key={collection.id} value={collection.id}>
                  {collection.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
        <Select
          value={readingStatus}
          onValueChange={(value) => setReadingStatus(value as ReadingStatus)}
        >
          <SelectTrigger aria-label={t('Reading status')} className="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t('All reading statuses')}</SelectItem>
            <SelectItem value="unread">{readingStatusLabels.unread}</SelectItem>
            <SelectItem value="reading">{readingStatusLabels.reading}</SelectItem>
            <SelectItem value="read">{readingStatusLabels.read}</SelectItem>
          </SelectContent>
        </Select>
        <Select value={sort} onValueChange={(value) => setSort(value as TeamSort)}>
          <SelectTrigger aria-label={t('Sort team references')} className="w-44">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="updated">{t('Recently updated')}</SelectItem>
            <SelectItem value="created">{t('Recently added')}</SelectItem>
            <SelectItem value="title">{t('Title')}</SelectItem>
            <SelectItem value="year">{t('Year')}</SelectItem>
            <SelectItem value="rating">{t('Rating')}</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {selected.size > 0 ? (
        <div
          role="toolbar"
          aria-label={t('Team reference actions')}
          className="mt-3 flex shrink-0 flex-wrap items-center gap-2 rounded-xl border border-border-300/80 bg-bg-200 px-3 py-2"
        >
          <span className="mr-auto text-sm font-medium">
            {t('{{count}} references selected', {
              count: selected.size,
              defaultValue_one: '{{count}} reference selected'
            })}
          </span>
          {!trash ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={showingBusy(selectedIds, busyIds)}
                onClick={() => setPendingProject({ action: 'read', itemIds: selectedIds })}
              >
                <Sparkles className="size-4" aria-hidden="true" />
                {t('Read with Agent')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={showingBusy(selectedIds, busyIds)}
                onClick={() => setPendingProject({ action: 'link', itemIds: selectedIds })}
              >
                <Link2 className="size-4" aria-hidden="true" />
                {t('Link to project')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={showingBusy(selectedIds, busyIds)}
                onClick={() => void saveToPersonal(selectedIds)}
              >
                <Save className="size-4" aria-hidden="true" />
                {t('Save to personal library')}
              </Button>
            </>
          ) : null}
          {trash ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={showingBusy(selectedIds, busyIds)}
                onClick={() => void changeLifecycle(selectedIds, 'restore')}
              >
                <RotateCcw className="size-4" aria-hidden="true" />
                {t('Restore')}
              </Button>
              {controller.isTeamAdmin ? (
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={showingBusy(selectedIds, busyIds)}
                  onClick={() => setPendingDelete(selectedIds)}
                >
                  <Trash2 className="size-4" aria-hidden="true" />
                  {t('Delete permanently')}
                </Button>
              ) : null}
            </>
          ) : (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={showingBusy(selectedIds, busyIds)}
              onClick={() => void changeLifecycle(selectedIds, 'trash')}
            >
              <Trash2 className="size-4" aria-hidden="true" />
              {t('Move to trash')}
            </Button>
          )}
          <Button type="button" variant="ghost" size="sm" onClick={() => setSelected(new Set())}>
            {t('Clear selection')}
          </Button>
        </div>
      ) : null}

      <div className="mt-4 flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border-300/80 bg-bg-000">
        <LiteratureTableScrollArea
          data-slot="team-literature-table-scroll"
          className="min-h-0 flex-1 overflow-auto pb-3 [scrollbar-gutter:stable]"
        >
          <LiteratureTable className="w-full table-fixed text-left text-sm">
            <thead className="sticky top-0 z-40 border-b border-border-300/80 bg-bg-200 text-xs font-medium text-muted-foreground">
              <tr>
                <th className="w-11 px-3 py-2.5">
                  <Checkbox.Root
                    checked={allSelected ? true : selected.size > 0 ? 'indeterminate' : false}
                    aria-label={t('Select all team references')}
                    className="size-4 rounded border border-input bg-background focus-visible:ring-2 focus-visible:ring-ring"
                    onCheckedChange={() =>
                      setSelected(allSelected ? new Set() : new Set(rows.map((row) => row.item.id)))
                    }
                  >
                    <Checkbox.Indicator>
                      <Check className="size-3.5" aria-hidden="true" />
                    </Checkbox.Indicator>
                  </Checkbox.Root>
                </th>
                <th scope="col" className="w-80 px-2 py-2.5">
                  {t('Title')}
                </th>
                <th scope="col" className="w-44 px-2 py-2.5">
                  {t('Added by')}
                </th>
                <th scope="col" className="w-28 px-2 py-2.5">
                  {t('Attachments')}
                </th>
                <th scope="col" className="w-40 px-2 py-2.5">
                  {t('Reading status')}
                </th>
                <th scope="col" className="w-16 px-2 py-2.5 text-right">
                  <span className="sr-only">{t('Actions')}</span>
                </th>
              </tr>
            </thead>
            <TooltipProvider disableHoverableContent delayDuration={150}>
              <tbody className="divide-y divide-border-300/70">
                {rows.map((row) => {
                  const item = row.item
                  const busy = busyIds.has(item.id)
                  return (
                    <tr key={item.id} className="group h-16 bg-bg-000 hover:bg-bg-200">
                      <td className="px-3 py-2 align-middle">
                        <Checkbox.Root
                          checked={selected.has(item.id)}
                          aria-label={t('Select {{title}}', { title: item.title })}
                          className="size-4 rounded border border-input bg-background focus-visible:ring-2 focus-visible:ring-ring"
                          onCheckedChange={(checked) =>
                            setSelected((current) => {
                              const next = new Set(current)
                              if (checked === true) next.add(item.id)
                              else next.delete(item.id)
                              return next
                            })
                          }
                        >
                          <Checkbox.Indicator>
                            <Check className="size-3.5" aria-hidden="true" />
                          </Checkbox.Indicator>
                        </Checkbox.Root>
                      </td>
                      <td className="p-0 align-middle">
                        <button
                          type="button"
                          className="flex min-h-16 w-full min-w-0 flex-col items-start gap-1 px-2 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          onClick={() => setDetailId(item.id)}
                        >
                          <LiteratureTextTooltip text={item.title}>
                            <span className="min-w-0 line-clamp-2 break-words font-medium text-foreground">
                              {item.title}
                            </span>
                          </LiteratureTextTooltip>
                          <span className="flex flex-wrap items-center gap-1">
                            {row.retracted ? (
                              <Badge variant="destructive">{t('Retracted')}</Badge>
                            ) : null}
                            {row.has_overview ? (
                              <Badge variant="outline">{t('Shared AI overview')}</Badge>
                            ) : null}
                            {row.localLink ? (
                              row.localLink.hasRemoteUpdate ? (
                                <Badge variant="secondary">{t('Team update available')}</Badge>
                              ) : (
                                <Badge variant="secondary">{t('Saved locally')}</Badge>
                              )
                            ) : null}
                          </span>
                        </button>
                      </td>
                      <td className="truncate px-2 py-2 align-middle text-xs text-muted-foreground">
                        {row.owner.display_name}
                      </td>
                      <td className="px-2 py-2 align-middle">
                        <AttachmentIndicators row={row} />
                      </td>
                      <td className="px-2 py-2 align-middle">
                        <Select
                          value={row.user_state.reading_status}
                          disabled={busy}
                          onValueChange={(value) =>
                            void setRowReadingStatus(row, value as Exclude<ReadingStatus, 'all'>)
                          }
                        >
                          <SelectTrigger
                            aria-label={`${t('Reading status')}: ${item.title}`}
                            className="h-7 w-full border-transparent bg-transparent px-1.5 text-xs hover:border-border hover:bg-muted"
                          >
                            <SelectValue>
                              <LiteratureReadingStatusLabel
                                status={row.user_state.reading_status}
                              />
                            </SelectValue>
                          </SelectTrigger>
                          <SelectContent>
                            {(['unread', 'reading', 'read'] as const).map((status) => (
                              <SelectItem key={status} value={status}>
                                <LiteratureReadingStatusLabel status={status} />
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </td>
                      <td className="px-2 py-2 text-right align-middle">
                        <DropdownMenu modal={false}>
                          <DropdownMenuTrigger asChild>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              disabled={busy}
                              aria-label={t('Actions for {{title}}', { title: item.title })}
                            >
                              {busy ? (
                                <LoaderCircle
                                  className="size-4 animate-spin motion-reduce:animate-none"
                                  aria-hidden="true"
                                />
                              ) : (
                                <MoreHorizontal className="size-4" aria-hidden="true" />
                              )}
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem onSelect={() => setDetailId(item.id)}>
                              {t('View')}
                            </DropdownMenuItem>
                            {!trash ? (
                              <>
                                <DropdownMenuItem
                                  onSelect={() =>
                                    setPendingProject({ action: 'link', itemIds: [item.id] })
                                  }
                                >
                                  {t('Link to project')}
                                </DropdownMenuItem>
                                <DropdownMenuItem onSelect={() => void saveToPersonal([item.id])}>
                                  {t('Save to personal library')}
                                </DropdownMenuItem>
                                {row.has_pdf ? (
                                  <DropdownMenuItem
                                    onSelect={() =>
                                      setPendingProject({ action: 'read', itemIds: [item.id] })
                                    }
                                  >
                                    {t('Read with Agent')}
                                  </DropdownMenuItem>
                                ) : null}
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  className="text-danger-000"
                                  disabled={!row.can_delete}
                                  onSelect={() => void changeLifecycle([item.id], 'trash')}
                                >
                                  {t('Move to trash')}
                                </DropdownMenuItem>
                              </>
                            ) : (
                              <>
                                <DropdownMenuItem
                                  disabled={!row.can_delete}
                                  onSelect={() => void changeLifecycle([item.id], 'restore')}
                                >
                                  {t('Restore')}
                                </DropdownMenuItem>
                                {controller.isTeamAdmin ? (
                                  <DropdownMenuItem
                                    className="text-danger-000"
                                    onSelect={() => setPendingDelete([item.id])}
                                  >
                                    {t('Delete permanently')}
                                  </DropdownMenuItem>
                                ) : null}
                              </>
                            )}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </TooltipProvider>
          </LiteratureTable>
        </LiteratureTableScrollArea>
        {loading ? (
          <div
            role="status"
            className="flex min-h-24 items-center justify-center gap-2 text-sm text-muted-foreground"
          >
            <LoaderCircle
              className="size-4 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
            {t('Loading team library…')}
          </div>
        ) : rows.length === 0 ? (
          <div className="flex min-h-32 flex-col items-center justify-center gap-1 px-6 py-8 text-center">
            <Cloud className="size-6 text-muted-foreground" aria-hidden="true" />
            <p className="text-sm font-medium">
              {trash ? t('Team trash is empty') : t('No team references yet')}
            </p>
            {!trash ? (
              <p className="text-sm text-muted-foreground">
                {t('Add a reference or share one from your personal library.')}
              </p>
            ) : null}
          </div>
        ) : null}
        <LiteraturePagination
          total={total}
          offset={(page - 1) * pageSize}
          pageSize={pageSize}
          displayedCount={rows.length}
          countLabel={t('{{count}} references', {
            count: total,
            defaultValue_one: '{{count}} reference'
          })}
          pageSizeLabel={t('References per page')}
          disabled={loading}
          loading={loading}
          onOffsetChange={(offset) => setPage(Math.floor(offset / pageSize) + 1)}
          onPageSizeChange={(size) => {
            setPageSize(size as TeamPageSize)
            setPage(1)
          }}
        />
      </div>

      <TeamLiteratureCreateDialog
        open={createOpen}
        controller={controller}
        collections={summary?.collections ?? []}
        onClose={() => setCreateOpen(false)}
        onCreated={() => {
          setCreateOpen(false)
          refresh()
          void controller.refreshSummary()
          notify(t('Added to team library.'))
        }}
      />
      <TeamLiteratureDetailDialog
        itemId={detailId}
        controller={controller}
        onClose={() => setDetailId(undefined)}
        onChanged={() => {
          refresh()
          void controller.refreshSummary()
        }}
        onPreview={onPreview}
        onLinkToProject={(itemId) => setPendingProject({ action: 'link', itemIds: [itemId] })}
        onSaveToPersonal={(itemId) => saveToPersonal([itemId])}
        onReadWithAgent={(itemId) => setPendingProject({ action: 'read', itemIds: [itemId] })}
      />
      <TeamProjectDialog
        open={pendingProject !== undefined}
        projects={activeProjects}
        busy={projectBusy}
        resetKey={
          pendingProject ? `${pendingProject.action}:${pendingProject.itemIds.join(',')}` : ''
        }
        title={pendingProject?.action === 'read' ? t('Read with Agent') : t('Link to project')}
        confirmLabel={pendingProject?.action === 'read' ? t('Start reading') : t('Link')}
        onClose={() => {
          if (!projectBusy) setPendingProject(undefined)
        }}
        onSubmit={(projectId) => void runProjectAction(projectId)}
      />
      <ConfirmActionDialog
        open={pendingDelete !== undefined}
        title={t('Delete permanently?')}
        description={t(
          'These references and their uploaded files are removed from the team library. This cannot be undone.'
        )}
        cancelLabel={t('Cancel')}
        confirmLabel={t('Delete permanently')}
        loadingLabel={t('Deleting…')}
        destructive
        loading={deleting}
        onCancel={() => {
          if (!deleting) setPendingDelete(undefined)
        }}
        onConfirm={() => void deletePermanently()}
      />
      {toast ? (
        <ActionToast
          title={toast.title}
          detail={toast.detail}
          dismissLabel={t('Dismiss')}
          onDismiss={() => setToast(undefined)}
          autoDismissMs={6000}
        />
      ) : null}
    </div>
  )
}

function showingBusy(ids: readonly string[], busyIds: ReadonlySet<string>): boolean {
  return ids.some((id) => busyIds.has(id))
}

function AttachmentIndicators({ row }: { row: TeamRow }): React.JSX.Element {
  const { t } = useTranslation()
  if (row.attachments.length === 0)
    return <span className="text-xs text-muted-foreground">{t('None')}</span>
  const cached = row.attachments.filter((attachment) =>
    row.cachedAttachmentIds.includes(attachment.id)
  ).length
  return (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            className="inline-flex items-center gap-1"
            aria-label={t('{{count}} attachments in team storage', {
              count: row.attachments.length
            })}
          >
            <Cloud className="size-3.5" aria-hidden="true" />
            {row.attachments.length}
          </span>
        </TooltipTrigger>
        <TooltipContent>
          {t('{{count}} attachments in team storage', {
            count: row.attachments.length,
            defaultValue_one: '{{count}} attachment in team storage'
          })}
        </TooltipContent>
      </Tooltip>
      {cached > 0 ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              className="inline-flex items-center gap-1"
              aria-label={t('{{count}} attachments cached locally', {
                count: cached,
                defaultValue_one: '{{count}} attachment cached locally'
              })}
            >
              <HardDriveDownload className="size-3.5" aria-hidden="true" />
              {cached}
            </span>
          </TooltipTrigger>
          <TooltipContent>
            {t('{{count}} attachments cached locally', {
              count: cached,
              defaultValue_one: '{{count}} attachment cached locally'
            })}
          </TooltipContent>
        </Tooltip>
      ) : null}
    </div>
  )
}
