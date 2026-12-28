import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ChevronDown,
  CircleCheck,
  Download,
  FileText,
  LoaderCircle,
  ScrollText,
  X
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import * as Dialog from '@/components/ui/dialog'
import { dialogOverlayClassName } from '@/components/ui/dialog-chrome'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select'
import { AgentMarkdown } from '@/components/streamdown/AgentMarkdown'
import { useSettingsStore } from '@/stores/settings-store'
import {
  teamSkillCategoryLabel,
  type TeamSkill,
  type TeamSkillCategory,
  type TeamSkillsResponse,
  type TeamSkillsResult
} from '../../../../../shared/team-skills'
import { formatPackageBytes } from '../../../../../shared/session-package'
import {
  ResourceCatalogActions,
  ResourceCatalogFilter,
  ResourceCatalogHeader,
  ResourceCenterModeTabs
} from '../../marketplace/ResourceCenterModeTabs'
import { ResourceDetailActions, ResourceDetailHeader } from '../../marketplace/ResourceDetailLayout'
import {
  ResourceCardBody,
  ResourceCardFooter,
  ResourceMarketplaceIdentity
} from '../../marketplace/ResourceMarketplaceIdentity'
import { ResourceTagBadges, ResourceTagMenu, ResourceTagSummary } from '../ResourceTagControls'
import { SettingsSearchForm } from '../SettingsSearchInput'
import { SkillMarketplaceSourceIcon } from '../SkillMarketplaceSourceBar'
import { SkillMarketplaceUpdateDialog } from '../SkillMarketplaceUpdateDialog'
import { useTeamSkillApi, useTeamSkillContext } from './team-skill-api'
import {
  TeamSkillCopyCode,
  TeamSkillErrorNotice,
  TeamSkillScriptNotice,
  TeamSkillStatusText
} from './TeamSkillProvider'

type Failure = Extract<TeamSkillsResult<unknown>, { ok: false }>
type BatchItemStatus = 'queued' | 'installing' | 'succeeded' | 'failed' | 'stopped'
type BatchRun = {
  status: 'running' | 'stopping' | 'completed' | 'stopped'
  items: Array<{ id: string; name: string; status: BatchItemStatus }>
}
const unknownFailure: Failure = { ok: false, error: 'unknown' }
const ALL_CATEGORY = '\0all'

export function TeamSkillMarket({
  sourceSwitch,
  addAction,
  onImportFromGitHub,
  onInstalled,
  onManageLocal,
  onInstalledTab,
  localRevisionKey,
  onBatchActiveChange
}: {
  sourceSwitch: React.ReactNode
  addAction?: React.ReactNode
  onImportFromGitHub?: () => void
  onInstalled?: () => void
  onManageLocal?: (id?: string) => void
  onInstalledTab: () => void
  localRevisionKey?: number
  onBatchActiveChange?: (active: boolean) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const skills = useSettingsStore((state) => state.skills)
  const accountId = useSettingsStore((state) =>
    state.team?.state === 'authenticated' ? state.team.accountId : undefined
  )
  const installedCount = skills.filter((skill) => skill.available !== false).length
  const localSkillsKey = skills
    .map(
      (skill) =>
        `${skill.id}:${skill.source}:${skill.available === false ? 0 : 1}:${skill.enabled ? 1 : 0}:${skill.updatedAt ?? ''}`
    )
    .join('|')
  const {
    refresh: refreshLocal,
    revision: publishedRevision,
    marketIntent,
    clearMarketIntent
  } = useTeamSkillContext()
  const submitPendingSearch = useRef<(() => void) | null>(null)
  const resultsRef = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')
  const [categories, setCategories] = useState<TeamSkillCategory[]>([])
  const [categoryError, setCategoryError] = useState<Failure>()
  const [pagination, setPagination] = useState({ key: '', page: 1, attempt: 0 })
  const [refresh, setRefresh] = useState(0)
  const filterKey = JSON.stringify([
    query,
    category,
    refresh,
    localRevisionKey,
    publishedRevision,
    localSkillsKey
  ])
  const page = pagination.key === filterKey ? pagination.page : 1
  const pageAttempt = pagination.key === filterKey ? pagination.attempt : 0
  const requestKey = `${filterKey}:${page}:${pageAttempt}`
  const [result, setResult] = useState<{ key: string; data: TeamSkillsResponse['list'] }>()
  const [error, setError] = useState<{ key: string; failure: Failure }>()
  const [installError, setInstallError] = useState<Failure>()
  const [installingId, setInstallingId] = useState<string>()
  const [refreshWarning, setRefreshWarning] = useState(false)
  const [selected, setSelected] = useState<string>()
  const [handledIntentKey, setHandledIntentKey] = useState(0)
  if (marketIntent && marketIntent.key !== handledIntentKey) {
    setHandledIntentKey(marketIntent.key)
    if (marketIntent.skillId) setSelected(marketIntent.skillId)
  }
  const [batchMode, setBatchMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [batchRun, setBatchRun] = useState<BatchRun>()
  const batchStopRef = useRef(false)
  const mountedRef = useRef(true)
  const selectAllRef = useRef<HTMLInputElement>(null)
  const api = useTeamSkillApi()
  useEffect(() => {
    if (marketIntent) clearMarketIntent?.()
  }, [marketIntent, clearMarketIntent])
  const batchActive = batchRun?.status === 'running' || batchRun?.status === 'stopping'
  useEffect(() => {
    onBatchActiveChange?.(batchActive)
    return () => onBatchActiveChange?.(false)
  }, [batchActive, onBatchActiveChange])
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      batchStopRef.current = true
    }
  }, [])
  useEffect(() => {
    let current = true
    void api({ action: 'categories' })
      .then((response) => {
        if (!current) return
        if (response.ok) {
          setCategories(response.value)
          setCategoryError(undefined)
        } else setCategoryError(response)
      })
      .catch(() => {
        if (current) setCategoryError(unknownFailure)
      })
    return () => {
      current = false
    }
  }, [api, refresh])
  useEffect(() => {
    let current = true
    const runSearch = (): void => {
      submitPendingSearch.current = null
      void api({ action: 'list', q: query, category, page })
        .then((response) => {
          if (!current) return
          if (!response.ok) return setError({ key: requestKey, failure: response })
          setError(undefined)
          setResult((previous) => {
            const data = response.value
            if (page === 1 || previous?.key !== filterKey || previous.data.page >= page)
              return { key: filterKey, data }
            const items = new Map(previous.data.items.map((item) => [item.id, item]))
            for (const item of data.items) items.set(item.id, item)
            return {
              key: filterKey,
              data: {
                ...data,
                items: [...items.values()],
                statuses: { ...previous.data.statuses, ...data.statuses }
              }
            }
          })
        })
        .catch(() => {
          if (current) setError({ key: requestKey, failure: unknownFailure })
        })
    }
    const timer = setTimeout(runSearch, page === 1 && query ? 200 : 0)
    submitPendingSearch.current = () => {
      clearTimeout(timer)
      runSearch()
    }
    return () => {
      current = false
      submitPendingSearch.current = null
      clearTimeout(timer)
    }
  }, [api, category, filterKey, page, pageAttempt, query, requestKey])

  const data = result?.key === filterKey ? result.data : undefined
  const failure = error?.key === requestKey ? error.failure : undefined
  const pending = !failure && (!data || data.page !== page)
  const refreshMarket = (): void => {
    setRefresh((value) => value + 1)
    refreshLocal?.()
  }
  const changed = (): void => {
    void useSettingsStore
      .getState()
      .loadSkills()
      .catch(() => undefined)
    refreshMarket()
    onInstalled?.()
  }
  const quickInstall = async (item: TeamSkill): Promise<void> => {
    if (installingId) return
    setInstallError(undefined)
    setInstallingId(item.id)
    try {
      const response = await api({
        action: 'install',
        id: item.id,
        descriptor: item.descriptor_sha256
      })
      if (response.ok) {
        setRefreshWarning(Boolean(response.value.refreshFailed))
        changed()
      } else if (response.error === 'review-required') {
        setSelected(item.id)
      } else {
        setInstallError(response)
      }
    } catch {
      setInstallError(unknownFailure)
    } finally {
      setInstallingId(undefined)
    }
  }
  const categoryLabel = (item: TeamSkill): string => {
    const entry = categories.find(
      ({ value }) => value.toLowerCase() === item.category.toLowerCase()
    )
    return entry ? teamSkillCategoryLabel(entry, i18n.language) : item.category
  }

  const selectedCategoryLabel =
    category === ''
      ? t('All')
      : (() => {
          const entry = categories.find(
            ({ value }) => value.toLowerCase() === category.toLowerCase()
          )
          return entry ? teamSkillCategoryLabel(entry, i18n.language) : category
        })()

  const selectableItems = (data?.items ?? []).filter(
    (item) => data?.statuses[item.id]?.kind === 'available'
  )
  const selectableIds = new Set(selectableItems.map((item) => item.id))
  const selectedItems = selectableItems.filter((item) => selectedIds.has(item.id))
  const selectedCount = selectedItems.length
  useLayoutEffect(() => {
    if (selectAllRef.current)
      selectAllRef.current.indeterminate =
        selectedCount > 0 && selectedCount < selectableItems.length
  }, [selectedCount, selectableItems.length, batchMode])

  const exitBatchMode = (): void => {
    if (batchActive) return
    setBatchMode(false)
    setSelectedIds(new Set())
    setBatchRun(undefined)
  }
  const runBatchInstall = async (): Promise<void> => {
    if (batchActive || !selectedItems.length) return
    const queue = [...selectedItems]
    batchStopRef.current = false
    setInstallError(undefined)
    setBatchRun({
      status: 'running',
      items: queue.map((item) => ({
        id: item.id,
        name: item.display_name,
        status: 'queued'
      }))
    })
    let anyInstalled = false
    let anyRefreshFailed = false
    for (let index = 0; index < queue.length; index++) {
      if (!mountedRef.current) return
      if (batchStopRef.current) {
        setBatchRun((current) =>
          current
            ? {
                status: 'stopped',
                items: current.items.map((entry, entryIndex) =>
                  entryIndex >= index ? { ...entry, status: 'stopped' } : entry
                )
              }
            : undefined
        )
        break
      }
      const item = queue[index]
      setBatchRun((current) =>
        current
          ? {
              ...current,
              items: current.items.map((entry, entryIndex) =>
                entryIndex === index ? { ...entry, status: 'installing' } : entry
              )
            }
          : undefined
      )
      let outcome: BatchItemStatus = 'failed'
      try {
        const response = await api({
          action: 'install',
          id: item.id,
          descriptor: item.descriptor_sha256
        })
        if (response.ok) {
          outcome = 'succeeded'
          anyInstalled = true
          if (response.value.refreshFailed) anyRefreshFailed = true
        }
      } catch {
        outcome = 'failed'
      }
      if (!mountedRef.current) return
      setBatchRun((current) =>
        current
          ? {
              ...current,
              items: current.items.map((entry, entryIndex) =>
                entryIndex === index ? { ...entry, status: outcome } : entry
              )
            }
          : undefined
      )
    }
    if (!mountedRef.current) return
    setBatchRun((current) =>
      current && (current.status === 'running' || current.status === 'stopping')
        ? { ...current, status: batchStopRef.current ? 'stopped' : 'completed' }
        : current
    )
    setSelectedIds(new Set())
    if (anyRefreshFailed) setRefreshWarning(true)
    if (anyInstalled) changed()
  }

  const batchFinished =
    batchRun?.items.filter(({ status }) => status !== 'queued' && status !== 'installing').length ??
    0
  const batchFailed = batchRun?.items.filter(({ status }) => status === 'failed').length ?? 0
  const batchStatusLabels: Record<BatchItemStatus, string> = {
    queued: t('Queued'),
    installing: t('Installing…'),
    succeeded: t('Installed'),
    failed: t('Failed'),
    stopped: t('Stopped')
  }
  const selectionBar = batchMode ? (
    <section
      aria-label={t('Selected resources')}
      data-slot="skill-marketplace-selection"
      className="-mx-5 -mb-3 mt-3 max-h-[40vh] overflow-y-auto border-t border-primary/20 bg-primary/5 px-5 py-3"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <label className="flex min-h-9 min-w-0 items-center gap-2 text-xs">
          <input
            ref={selectAllRef}
            type="checkbox"
            className="size-4 shrink-0 accent-primary"
            aria-label={t('Select all filtered results ({{total}})', {
              total: selectableItems.length
            })}
            checked={selectableItems.length > 0 && selectedCount === selectableItems.length}
            disabled={batchActive || !selectableItems.length}
            onChange={(event) =>
              setSelectedIds(event.target.checked ? new Set(selectableIds) : new Set())
            }
          />
          <span>{t('Select all')}</span>
        </label>
        {selectedCount > 0 ? (
          <Button
            variant="ghost"
            size="icon-sm"
            disabled={batchActive}
            aria-label={t('Clear selection')}
            onClick={() => setSelectedIds(new Set())}
          >
            <X aria-hidden="true" />
          </Button>
        ) : null}
        <span role="status" className="text-sm font-medium tabular-nums">
          {t('{{selectedCount}} selected', { selectedCount })}
        </span>
        <div className="ml-auto flex items-center gap-2">
          {!batchActive ? (
            <Button size="sm" disabled={!selectedCount} onClick={() => void runBatchInstall()}>
              <Download data-icon="inline-start" aria-hidden="true" />
              {t('Install selected')}
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" disabled={batchActive} onClick={exitBatchMode}>
            <X data-icon="inline-start" aria-hidden="true" />
            {t('Exit selection')}
          </Button>
        </div>
      </div>
      {batchRun ? (
        <div className="mt-3 space-y-2 border-t border-primary/20 pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-sm font-medium">
              {batchActive
                ? t('Batch installation')
                : batchRun.status === 'stopped'
                  ? t('Batch stopped')
                  : t('Batch complete')}
            </h4>
            <div className="ml-auto flex items-center gap-3">
              <span role="status" className="text-xs tabular-nums">
                {batchFinished}/{batchRun.items.length}
              </span>
              {batchActive ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={batchRun.status === 'stopping'}
                  onClick={() => {
                    batchStopRef.current = true
                    setBatchRun((current) =>
                      current ? { ...current, status: 'stopping' } : undefined
                    )
                  }}
                >
                  {batchRun.status === 'stopping' ? t('Stopping…') : t('Stop after current item')}
                </Button>
              ) : (
                <Button size="sm" variant="outline" onClick={() => setBatchRun(undefined)}>
                  {t('Done')}
                </Button>
              )}
            </div>
          </div>
          <progress
            className="h-1.5 w-full accent-primary"
            value={batchFinished}
            max={batchRun.items.length}
            aria-label={t('Batch installation')}
          />
          {batchFailed ? (
            <p className="text-xs text-status-warning">
              {t('Failed: {{total}}', { total: batchFailed })}
            </p>
          ) : null}
          <ul className="max-h-32 space-y-1 overflow-auto text-xs">
            {batchRun.items.map((entry) => (
              <li key={entry.id} className="flex items-center justify-between gap-2">
                <span className="truncate">{entry.name}</span>
                <span className="shrink-0 text-muted-foreground">
                  {batchStatusLabels[entry.status]}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  ) : null

  return (
    <div
      className="space-y-4 p-5"
      data-slot="team-skill-market"
      data-batch={batchMode || undefined}
    >
      <ResourceCatalogHeader
        icon={ScrollText}
        title={t('Skills')}
        actions={
          addAction ??
          (onImportFromGitHub ? (
            <Button variant="outline" size="sm" onClick={onImportFromGitHub}>
              {t('Import from GitHub')}
            </Button>
          ) : undefined)
        }
        sourceBar={sourceSwitch}
        selectionBar={selectionBar}
      >
        <ResourceCenterModeTabs
          count={installedCount}
          value="marketplace"
          onChange={(value) => {
            if (value === 'installed') onInstalledTab()
          }}
        />
      </ResourceCatalogHeader>
      <div data-slot="team-skill-market-controls" className="@container space-y-3">
        <div
          data-slot="team-skill-market-search-row"
          className="grid min-w-0 grid-cols-1 items-start gap-3 @min-[54rem]:grid-cols-2"
        >
          <SettingsSearchForm
            onSearch={() => {
              submitPendingSearch.current?.()
              resultsRef.current?.focus()
            }}
            value={query}
            disabled={batchActive}
            onChange={(event) => {
              setQuery(Array.from(event.target.value.replaceAll('\0', '')).slice(0, 200).join(''))
            }}
            aria-label={t('Search skills')}
            placeholder={t('Search skills…')}
          />
          <div className="flex min-w-0 flex-wrap items-center gap-2 @min-[54rem]:justify-end [&_[data-slot=resource-catalog-filter]]:gap-2">
            <ResourceCatalogFilter label={t('Category')}>
              <Select
                value={category || ALL_CATEGORY}
                disabled={batchActive}
                onValueChange={(value) => setCategory(value === ALL_CATEGORY ? '' : value)}
              >
                <SelectTrigger aria-label={t('Category')} className="w-auto min-w-36 text-xs">
                  <span className="truncate">{selectedCategoryLabel}</span>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_CATEGORY}>{t('All')}</SelectItem>
                  {categories.map((entry) => (
                    <SelectItem key={entry.value} value={entry.value}>
                      {teamSkillCategoryLabel(entry, i18n.language)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </ResourceCatalogFilter>
            {category ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={batchActive}
                className="h-8 px-2 text-xs"
                onClick={() => setCategory('')}
              >
                {t('Reset filters')}
              </Button>
            ) : null}
            <div className="flex shrink-0 items-center gap-2 [&_button]:h-8">
              <ResourceCatalogActions
                onRefresh={refreshMarket}
                refreshing={pending}
                refreshDisabled={batchActive}
                onSelectMultiple={batchMode ? undefined : () => setBatchMode(true)}
              />
            </div>
          </div>
        </div>
        <div
          ref={resultsRef}
          tabIndex={-1}
          data-slot="team-skill-market-meta-bar"
          className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pt-0.5"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            {data ? (
              <>
                <p role="status" className="font-medium tabular-nums text-foreground">
                  {t('Results: {{results}} / {{total}}', {
                    results: data.items.length,
                    total: data.total
                  })}
                </p>
                <span aria-hidden="true" className="text-border">
                  ·
                </span>
              </>
            ) : null}
            <span className="inline-flex min-w-0 max-w-60 items-center gap-1 text-xs text-muted-foreground">
              <SkillMarketplaceSourceIcon kind="team" className="size-3" />
              <span className="truncate">{t('Team')}</span>
            </span>
          </div>
        </div>
      </div>
      {categoryError ? <TeamSkillErrorNotice error={categoryError} /> : null}
      {failure ? <TeamSkillErrorNotice error={failure} /> : null}
      {installError ? <TeamSkillErrorNotice error={installError} /> : null}
      {refreshWarning ? (
        <Alert
          level="warning"
          role="status"
          title={t(
            'Skills were installed, but runtime refresh failed. Restart the app to reload them.'
          )}
        />
      ) : null}
      {pending && !data ? (
        <div role="status" aria-busy="true" className="space-y-4">
          <span className="sr-only">{t('Loading…')}</span>
          <div
            aria-hidden="true"
            className="resource-marketplace-grid grid grid-cols-[repeat(auto-fill,minmax(min(100%,19rem),1fr))] gap-3"
          >
            {Array.from({ length: 6 }, (_, index) => (
              <div
                key={index}
                className="space-y-4 rounded-xl border border-border bg-card p-4 animate-pulse motion-reduce:animate-none"
              >
                <div className="flex items-center gap-3">
                  <div className="size-10 shrink-0 rounded-lg bg-muted" />
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="h-4 w-3/5 rounded bg-muted" />
                    <div className="h-3 w-2/5 rounded bg-muted" />
                  </div>
                </div>
                <div className="space-y-2">
                  <div className="h-3.5 rounded bg-muted" />
                  <div className="h-3.5 w-4/5 rounded bg-muted" />
                </div>
                <div className="h-7 w-2/5 rounded bg-muted" />
              </div>
            ))}
          </div>
        </div>
      ) : null}
      {data?.items.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border/80 bg-card/50 px-6 py-12 text-center">
          <div className="grid size-11 place-items-center rounded-full bg-muted text-muted-foreground">
            <ScrollText className="size-5" aria-hidden="true" />
          </div>
          <p className="max-w-md text-sm text-muted-foreground">
            {query || category
              ? t('No matching skills')
              : t('No Skills have been shared with this team yet.')}
          </p>
          {query || category ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setQuery('')
                setCategory('')
              }}
            >
              {t('Clear filters')}
            </Button>
          ) : (
            <Button variant="outline" size="sm" onClick={onInstalledTab}>
              {t('Share from installed Skills')}
            </Button>
          )}
        </div>
      ) : null}
      {data?.items.length ? (
        <div className="resource-marketplace-grid grid grid-cols-[repeat(auto-fill,minmax(min(100%,19rem),1fr))] gap-3">
          {data.items.map((item) => {
            const status = data.statuses[item.id]
            const canSelect = status?.kind === 'available'
            const isSelected = batchMode && canSelect && selectedIds.has(item.id)
            const tagLocalId =
              status?.localId && status.kind !== 'builtin' ? status.localId : undefined
            const installing = installingId === item.id
            const categoryText = categoryLabel(item)
            const attribution = [item.owner.display_name, `v${item.version}`, categoryText]
              .filter(Boolean)
              .join(' · ')
            const localSkill = status?.localId
              ? skills.find((entry) => entry.id === status.localId)
              : undefined
            const isLocalPersonalCopy =
              status?.kind === 'personal' ||
              status?.localSource === 'personal' ||
              localSkill?.source === 'personal'
            const isPersonalInstalled =
              status?.kind === 'personal' ||
              (status?.kind === 'installed' &&
                (isLocalPersonalCopy || Boolean(accountId && item.owner.id === accountId)))
            const primaryAction = batchMode ? null : status?.kind === 'available' ? (
              <Button
                size="sm"
                variant="outline"
                className="skill-marketplace-install-action shrink-0"
                disabled={Boolean(installingId)}
                onClick={() => void quickInstall(item)}
              >
                {installing ? (
                  <LoaderCircle
                    className="size-4 animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                ) : (
                  <Download className="size-4" aria-hidden="true" />
                )}
                {installing ? t('Installing…') : t('Install')}
              </Button>
            ) : status?.kind === 'installed' || status?.kind === 'personal' ? (
              <Button
                size="sm"
                variant="outline"
                data-installed="true"
                title={
                  isLocalPersonalCopy
                    ? t('You shared this Skill from your local personal copy.')
                    : undefined
                }
                className="skill-marketplace-install-action shrink-0"
                onClick={() => setSelected(item.id)}
              >
                <CircleCheck data-icon="inline-start" className="size-4" aria-hidden="true" />
                {isPersonalInstalled ? `${t('Installed')} / ${t('Personal')}` : t('Installed')}
              </Button>
            ) : status?.kind === 'update' ? (
              <Button
                size="sm"
                variant="outline"
                className="skill-marketplace-install-action shrink-0"
                onClick={() => setSelected(item.id)}
              >
                <Download className="size-4" aria-hidden="true" />
                {t('Update')}
              </Button>
            ) : null
            return (
              <article
                key={item.id}
                data-selected={isSelected || undefined}
                className="resource-marketplace-card relative flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-4 text-card-foreground transition-[border-color,box-shadow] hover:border-foreground/20 hover:shadow-sm motion-reduce:transition-none"
              >
                {batchMode ? (
                  <label className="resource-card-selection">
                    <input
                      type="checkbox"
                      className="absolute right-4 top-4 size-4 accent-primary"
                      aria-label={t('Select {{name}}', { name: item.display_name })}
                      checked={isSelected}
                      disabled={batchActive || !canSelect}
                      onChange={(event) =>
                        setSelectedIds((current) => {
                          const next = new Set(current)
                          if (event.target.checked) next.add(item.id)
                          else next.delete(item.id)
                          return next
                        })
                      }
                    />
                  </label>
                ) : null}
                <div inert={batchMode || undefined} className="flex min-w-0 flex-1 flex-col gap-3">
                  <div className={batchMode ? 'pr-6' : undefined}>
                    <ResourceCardBody
                      identity={
                        <ResourceMarketplaceIdentity
                          id={item.skill_name}
                          displayName={item.display_name}
                        />
                      }
                      name={item.display_name}
                      attribution={attribution}
                      summary={item.description}
                      onOpen={() => setSelected(item.id)}
                    />
                    <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2 empty:hidden">
                      <TeamSkillCopyCode code={item.code} />
                      {tagLocalId ? (
                        <ResourceTagBadges
                          reference={{ resourceType: 'catalog.skill', resourceId: tagLocalId }}
                        />
                      ) : null}
                    </div>
                  </div>
                  <ResourceCardFooter
                    selectionMode={batchMode}
                    leading={
                      status &&
                      status.kind !== 'available' &&
                      (batchMode ||
                        (status.kind !== 'installed' &&
                          status.kind !== 'personal' &&
                          status.kind !== 'update')) ? (
                        <span className="min-w-0 text-xs">
                          <TeamSkillStatusText status={status} />
                        </span>
                      ) : undefined
                    }
                    onOpen={() => setSelected(item.id)}
                    primaryAction={primaryAction}
                  >
                    {tagLocalId ? (
                      <ResourceTagMenu
                        reference={{ resourceType: 'catalog.skill', resourceId: tagLocalId }}
                      />
                    ) : null}
                  </ResourceCardFooter>
                </div>
              </article>
            )
          })}
        </div>
      ) : null}
      {data && data.total > data.page * data.page_size ? (
        <div className="flex items-center gap-4 py-2">
          <span aria-hidden="true" className="h-px min-w-0 flex-1 bg-border" />
          <Button
            variant="secondary"
            className="h-10 gap-2 rounded-full px-5"
            disabled={pending}
            onClick={() =>
              setPagination((previous) => ({
                key: filterKey,
                page: data.page + 1,
                attempt: previous.key === filterKey ? previous.attempt + 1 : 1
              }))
            }
          >
            {pending ? (
              <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <ChevronDown className="size-4" aria-hidden="true" />
            )}
            {pending ? t('Loading…') : t('Load more')}
          </Button>
          <span aria-hidden="true" className="h-px min-w-0 flex-1 bg-border" />
        </div>
      ) : null}
      {selected ? (
        <TeamSkillMarketDetail
          key={selected}
          id={selected}
          revision={refresh}
          onClose={() => setSelected(undefined)}
          onChanged={changed}
          onManageLocal={onManageLocal}
          categoryLabel={categoryLabel}
        />
      ) : null}
    </div>
  )
}

function TeamSkillMarketDetail({
  id,
  revision,
  onClose,
  onChanged,
  onManageLocal,
  categoryLabel
}: {
  id: string
  revision: number
  onClose: () => void
  onChanged: () => void
  onManageLocal?: (id?: string) => void
  categoryLabel: (item: TeamSkill) => string
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const accountId = useSettingsStore((state) =>
    state.team?.state === 'authenticated' ? state.team.accountId : undefined
  )
  const { openShare, local } = useTeamSkillContext()
  const [data, setData] = useState<TeamSkillsResponse['detail']>()
  const [error, setError] = useState<Failure>()
  const [refresh, setRefresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const [review, setReview] = useState<TeamSkillsResponse['preview']>()
  const [reviewError, setReviewError] = useState(false)
  const [refreshWarning, setRefreshWarning] = useState(false)
  const [remove, setRemove] = useState(false)
  const api = useTeamSkillApi()
  useEffect(() => {
    let current = true
    const showFailure = (failure: Failure): void => {
      if (!current) return
      setData(undefined)
      setError(failure)
    }
    void api({ action: 'detail', id })
      .then((response) => {
        if (!current) return
        if (!response.ok) return showFailure(response)
        setData(response.value)
        setError(undefined)
      })
      .catch(() => showFailure(unknownFailure))
    return () => {
      current = false
    }
  }, [api, id, refresh, revision])

  const skill = data?.skill
  const status = data?.status
  const localId = status?.localId
  const disabled = status?.kind === 'builtin' || status?.kind === 'source-conflict'
  const install = async (token?: string): Promise<void> => {
    if (!skill || !status || busy) return
    setBusy(true)
    setError(undefined)
    try {
      const descriptor = skill.descriptor_sha256
      if (!token && status.kind !== 'available') {
        const response = await api({ action: 'preview', id, descriptor })
        if (response.ok) setReview(response.value)
        else setError(response)
      } else {
        const response = await api({ action: 'install', id, descriptor, token })
        if (response.ok) {
          setReview(undefined)
          setRefreshWarning(Boolean(response.value.refreshFailed))
          onChanged()
        } else if (token && response.error === 'version-changed') {
          setReviewError(true)
        } else {
          setReview(undefined)
          setError(response)
        }
      }
    } catch {
      setReview(undefined)
      setError(unknownFailure)
    } finally {
      setBusy(false)
    }
  }
  const refreshReview = async (): Promise<void> => {
    setReview(undefined)
    setReviewError(false)
    setError(undefined)
    setBusy(true)
    try {
      const latest = await api({ action: 'detail', id })
      if (!latest.ok) return setError(latest)
      setData(latest.value)
      if (!['update', 'modified', 'local-conflict', 'personal'].includes(latest.value.status.kind))
        return
      const response = await api({
        action: 'preview',
        id,
        descriptor: latest.value.skill.descriptor_sha256
      })
      if (response.ok) setReview(response.value)
      else setError(response)
    } catch {
      setError(unknownFailure)
    } finally {
      setBusy(false)
    }
  }
  const toggle = async (): Promise<void> => {
    if (!localId || busy) return
    setBusy(true)
    try {
      await useSettingsStore.getState().setSkillEnabled(localId, !status?.enabled)
      onChanged()
    } catch {
      setError(unknownFailure)
    } finally {
      setBusy(false)
    }
  }
  const uninstall = async (): Promise<void> => {
    if (!localId || busy) return
    setBusy(true)
    try {
      await useSettingsStore.getState().deleteSkill(localId)
      setRemove(false)
      onChanged()
    } catch {
      setRemove(false)
      setError({ ok: false, error: 'source-conflict' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Dialog.Root
        open
        onOpenChange={(open) => {
          if (!open && !busy) onClose()
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className={dialogOverlayClassName} />
          <Dialog.Content className="fixed inset-y-0 right-0 flex w-full flex-col border-l border-border/80 bg-card shadow-dialog outline-none sm:w-[min(46rem,calc(100vw-4rem))]">
            <header className="flex shrink-0 items-center justify-between border-b border-border/70 px-6 py-3.5">
              <Dialog.Title className="text-sm font-semibold text-foreground">
                {skill?.display_name ?? t('Skill details')}
              </Dialog.Title>
              <Dialog.Close asChild>
                <Button variant="ghost" size="icon-sm" disabled={busy} aria-label={t('Close')}>
                  <X className="size-4" aria-hidden="true" />
                </Button>
              </Dialog.Close>
            </header>
            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5">
              <Dialog.Description className="sr-only">
                {skill?.description ?? t('Skill details')}
              </Dialog.Description>
              {error ? (
                <div className="space-y-2.5">
                  <TeamSkillErrorNotice error={error} />
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setRefresh((value) => value + 1)}
                  >
                    {t('Refresh')}
                  </Button>
                </div>
              ) : null}
              {refreshWarning ? (
                <Alert
                  level="warning"
                  role="status"
                  title={t(
                    'Skills were installed, but runtime refresh failed. Restart the app to reload them.'
                  )}
                />
              ) : null}
              {!skill && !error ? (
                <div
                  role="status"
                  className="flex min-h-40 items-center justify-center gap-2 text-sm text-muted-foreground"
                >
                  <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                  <span>{t('Loading…')}</span>
                </div>
              ) : null}
              {skill ? (
                <>
                  <ResourceDetailHeader
                    identity={
                      <ResourceMarketplaceIdentity
                        id={skill.skill_name}
                        displayName={skill.display_name}
                      />
                    }
                    name={skill.display_name}
                    description={skill.description || undefined}
                  >
                    <TeamSkillCopyCode code={skill.code} />
                    <span className="rounded-md bg-muted/70 px-2 py-0.5 font-mono text-xs text-foreground">
                      {skill.skill_name}
                    </span>
                    <span className="tabular-nums">v{skill.version}</span>
                    <span>{categoryLabel(skill)}</span>
                    {skill.owner.display_name ? <span>{skill.owner.display_name}</span> : null}
                    <span className="tabular-nums">{formatPackageBytes(skill.size_bytes)}</span>
                    {skill.summary.license ? <span>{skill.summary.license}</span> : null}
                    <span className="tabular-nums">
                      {new Date(skill.updated_at).toLocaleString(i18n.language)}
                    </span>
                  </ResourceDetailHeader>

                  {localId && status?.kind !== 'builtin' ? (
                    <ResourceTagSummary
                      reference={{ resourceType: 'catalog.skill', resourceId: localId }}
                    />
                  ) : null}

                  {status && status.kind !== 'available' ? (
                    <div className="rounded-lg border border-border/80 bg-muted/35 px-3.5 py-2.5 text-sm">
                      <TeamSkillStatusText
                        status={status}
                        detail
                        own={Boolean(accountId && skill.owner.id === accountId)}
                      />
                    </div>
                  ) : null}

                  {skill.summary.has_scripts ? <TeamSkillScriptNotice /> : null}

                  {skill.changelog ? (
                    <section className="space-y-1.5 rounded-lg border border-border/70 bg-muted/25 p-4">
                      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        {t('Changelog')}
                      </h3>
                      <p className="whitespace-pre-wrap text-sm leading-6 text-foreground">
                        {skill.changelog}
                      </p>
                    </section>
                  ) : null}

                  {skill.summary.skill_md_preview ? (
                    <section className="overflow-hidden rounded-xl border border-border/70 bg-background/60">
                      <div className="flex items-center justify-between border-b border-border/60 bg-muted/30 px-4 py-2">
                        <h3 className="font-mono text-xs font-medium text-muted-foreground">
                          SKILL.md
                        </h3>
                        {skill.summary.preview_truncated ? (
                          <span className="text-xs text-muted-foreground">
                            {t('Preview truncated')}
                          </span>
                        ) : null}
                      </div>
                      <div className="px-4 py-3.5">
                        <AgentMarkdown
                          content={skill.summary.skill_md_preview}
                          allowMedia={false}
                        />
                      </div>
                    </section>
                  ) : null}

                  <section className="overflow-hidden rounded-xl border border-border/70 bg-background/60">
                    <div className="flex items-center justify-between border-b border-border/60 bg-muted/30 px-4 py-2">
                      <h3 className="text-xs font-medium text-muted-foreground">
                        {t('{{count}} files', {
                          count: skill.summary.file_count,
                          defaultValue_one: '{{count}} file'
                        })}
                      </h3>
                      {skill.summary.files_truncated ? (
                        <span className="text-xs text-muted-foreground">
                          {t('File list truncated')}
                        </span>
                      ) : null}
                    </div>
                    <ul className="divide-y divide-border/50 text-xs">
                      {skill.summary.files.map((file) => (
                        <li
                          key={file.path}
                          className="flex items-center justify-between gap-3 px-4 py-2 transition-colors hover:bg-muted/30"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <FileText
                              className="size-3.5 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                            <code className="break-all font-mono text-foreground">{file.path}</code>
                          </span>
                          <span className="shrink-0 tabular-nums text-muted-foreground">
                            {formatPackageBytes(file.size_bytes)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </section>
                </>
              ) : null}
            </div>
            {status ? (
              <div className="shrink-0 border-t border-border/70 bg-card px-6 py-3.5">
                <ResourceDetailActions inline>
                  <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
                    {t('Close')}
                  </Button>
                  {localId ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        onClose()
                        onManageLocal?.(localId)
                      }}
                      disabled={busy}
                    >
                      {t('View local Skill')}
                    </Button>
                  ) : null}
                  {status.kind === 'personal' && localId && local?.[localId]?.share ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        onClose()
                        openShare?.(localId)
                      }}
                    >
                      {t('Update for team')}
                    </Button>
                  ) : null}
                  {localId && ['installed', 'modified', 'update'].includes(status.kind) ? (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => void toggle()}
                      >
                        {status.enabled ? t('Disable') : t('Enable')}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => setRemove(true)}
                      >
                        {t('Uninstall')}
                      </Button>
                    </>
                  ) : null}
                  {!disabled && status.kind !== 'installed' ? (
                    <Button
                      size="sm"
                      disabled={busy || error?.error === 'version-changed'}
                      onClick={() => void install()}
                    >
                      {busy ? (
                        <LoaderCircle
                          className="size-4 animate-spin motion-reduce:animate-none"
                          aria-hidden="true"
                        />
                      ) : (
                        <Download className="size-4" aria-hidden="true" />
                      )}
                      {busy
                        ? t('Loading…')
                        : status.kind === 'available'
                          ? t('Install')
                          : status.kind === 'update'
                            ? t('Update')
                            : status.kind === 'modified'
                              ? t('Compare and update')
                              : t('Compare and replace')}
                    </Button>
                  ) : null}
                </ResourceDetailActions>
              </div>
            ) : null}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <SkillMarketplaceUpdateDialog
        preview={review}
        version={skill?.version ?? ''}
        changelog={skill?.changelog}
        pending={busy}
        error={
          reviewError
            ? t(
                'The Skill or its Specialist dependencies changed. Refresh and review the changes again.'
              )
            : undefined
        }
        onRefresh={() => void refreshReview()}
        onCancel={() => {
          setReview(undefined)
          if (reviewError) {
            setReviewError(false)
            setRefresh((value) => value + 1)
          }
        }}
        onConfirm={() => {
          if (review) void install(review.token)
        }}
      />
      <ConfirmActionDialog
        open={remove}
        title={t('Uninstall Skill?')}
        description={skill?.display_name ?? ''}
        confirmLabel={t('Uninstall')}
        cancelLabel={t('Cancel', { ns: 'common' })}
        loading={busy}
        onCancel={() => setRemove(false)}
        onConfirm={() => void uninstall()}
      />
    </>
  )
}
