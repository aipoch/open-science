import { reportHandledRendererFailure } from '@/lib/handled-failure-diagnostics'
import { useShallow } from 'zustand/react/shallow'
import { checkApplicationLinks } from '@/lib/browser/browser-links'
import { useCallback, useState, useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Globe2,
  History,
  SlidersHorizontal,
  Star,
  HardDrive,
  RotateCcw,
  Trash2,
  Info,
  Search,
  FileSearch,
  Eraser,
  Cookie,
  Square,
  SquareCheck
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Separator } from '@/components/ui/separator'
import { TooltipProvider } from '@/components/ui/tooltip'
import {
  Choice,
  ConfirmPopover,
  Hint,
  RowActions,
  SectionMenu,
  type MenuAction
} from './BrowserPanelControls'
import { Alert } from '@/components/ui/alert'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { SettingsSearchInput } from './SettingsSearchInput'
import { SettingsSegmentedControl } from './SettingsSegmentedControl'
import { formatBytes } from '../../../../shared/update'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { useNavigationStore } from '@/stores/navigation-store'
import { useSettingsStore } from '@/stores/settings-store'
import { useProjectStore } from '@/stores/project-store'
import { useDateTimeFormat } from '@/hooks/useDateTimeFormat'
import { SettingsIconAction, SettingsRow, SettingsSection, SettingsToggle } from './SettingsLayout'
import type { BrowserDataResult, BrowserDataRequest } from '../../../../shared/browser-data'
import { openPlace, type BrowserPlace } from '@/lib/browser/browser-places'
import {
  useDownloadSyncFailed,
  dismissDownloadFailure,
  isHostedBrowserClient,
  useBrowserLibrary,
  readBrowserLibrary,
  updateBrowserLibrary,
  type BrowserLibrary,
  removeBrowserPlace
} from '@/lib/browser/browser-library'
import {
  browserData,
  clearBrowserCache,
  notifyMaintenance,
  subscribeMaintenance
} from '@/lib/browser/browser-maintenance'

const rowClass =
  'group/entry relative flex min-w-0 items-center gap-2 px-2 py-1.5 first:rounded-t-md last:rounded-b-md bg-muted/15 even:bg-muted/45 data-[selected=true]:bg-muted hover:bg-muted has-[:focus-visible]:bg-muted'

const PAGE_SIZE = 20
const noPlaces: BrowserPlace[] = []

type Tab = 'preferences' | 'history' | 'bookmarks' | 'sites' | 'applications'
type Target = { id: string; app: boolean; pages: BrowserPlace[] }
type Action = {
  kind: 'clear' | 'cache' | 'cookies' | 'history'
  targets: Target[]
  tabs?: string[][]
}
const targetInput = (target: Target): { app: string } | { site: string } =>
  target.app ? { app: target.id } : { site: target.id }
function applicationGroups(places: BrowserPlace[]): Target[] {
  const byId = new Map<string, Target>()
  for (const p of places) {
    const id = p.applicationId ?? p.key
    const group = byId.get(id) ?? { id, app: !!p.applicationId, pages: [] }
    if (
      !group.pages.some(
        (other) => other.file?.path === p.file?.path && other.pagePath === p.pagePath
      )
    )
      group.pages.push(p)
    byId.set(id, group)
  }
  return [...byId.values()]
}
export default function BrowserPanel({ target }: { target?: string }): React.JSX.Element {
  const { t } = useTranslation()
  const formatDate = useDateTimeFormat()
  const hosted = isHostedBrowserClient()
  const [tab, setTab] = useState<Tab>(() =>
    !target ? 'preferences' : target.startsWith('http') ? 'sites' : 'applications'
  )
  const downloadFailed = useDownloadSyncFailed()
  const lib = useBrowserLibrary(
    useShallow((state: BrowserLibrary) => ({
      linkTarget: state.linkTarget,
      zoom: state.zoom,
      download: state.download,
      restore: state.restore,
      history: tab === 'history' ? state.history : noPlaces,
      closed: tab === 'history' ? state.closed : noPlaces,
      bookmarks: tab === 'bookmarks' ? state.bookmarks : noPlaces,
      applications: tab === 'applications' ? state.applications : noPlaces,
      sites: tab === 'sites' ? state.sites : noPlaces
    }))
  )
  const [query, search] = useState('')
  const [page, setPage] = useState(0)
  const [selected, select] = useState<string[]>([])
  const [action, ask] = useState<Action>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [status, setStatus] = useState<Record<string, BrowserDataResult>>({})
  const [revision, refresh] = useState(0)
  const [unlinked, setUnlinked] = useState<string[]>([])
  const projects = useProjectStore((s) => s.projects)
  const apps = useMemo(() => applicationGroups(lib.applications), [lib.applications])
  const sites = useMemo(
    () => lib.sites.map((site) => ({ id: site.key, app: false, pages: [site] })),
    [lib.sites]
  )
  const targets = tab === 'applications' ? apps : tab === 'sites' ? sites : undefined
  const failed = t('Could not update browser data. Try again.')
  const reportSave = (saved: boolean): boolean => {
    if (!saved) {
      setNotice('')
      setError(failed)
    }
    return saved
  }
  const change = (patch: Partial<BrowserLibrary>): boolean =>
    reportSave(updateBrowserLibrary((l) => ({ ...l, ...patch })))
  const project = useCallback(
    (p: BrowserPlace): string =>
      projects.find((item) => item.id === p.projectId)?.name ?? p.projectId ?? '',
    [projects]
  )
  const matches = useMemo(() => {
    const term = query.trim().toLowerCase()
    return (p: BrowserPlace): boolean =>
      !term || [p.title, p.url, p.file?.path, project(p)].join(' ').toLowerCase().includes(term)
  }, [project, query])
  const entries = tab === 'history' || tab === 'bookmarks' ? lib[tab].filter(matches) : []
  const closed = tab === 'history' ? lib.closed.filter(matches) : []
  const filteredTargets = useMemo(
    () =>
      targets
        ?.filter((item) => item.pages.some(matches))
        .sort((a, b) => Number(b.id === target) - Number(a.id === target)),
    [matches, target, targets]
  )
  const total = filteredTargets?.length ?? entries.length + closed.length
  const lastPage = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1)
  const currentPage = Math.min(page, lastPage)
  const start = currentPage * PAGE_SIZE
  const end = start + PAGE_SIZE
  const visibleTargets = useMemo(
    () => filteredTargets?.slice(start, end),
    [filteredTargets, start, end]
  )
  // Recently closed continues the same page after the last history entry.
  const visibleClosed = closed.slice(
    Math.max(0, start - entries.length),
    Math.max(0, end - entries.length)
  )
  useEffect(() => {
    return subscribeMaintenance((id) => {
      if (id === 'refresh') refresh((v) => v + 1)
    })
  }, [])
  // A history write also recreates the site list. Only inspect new targets
  // until the user explicitly refreshes or a maintenance operation completes.
  const inspected = useRef(new Set<string>())
  // A hosted profile can service only one maintenance request at a time.
  const inspection = useRef(Promise.resolve())
  useEffect(() => {
    inspected.current.clear()
  }, [tab, revision])
  useEffect(() => {
    if (!visibleTargets || busy || action) return
    let stopped = false
    inspection.current = inspection.current.then(async () => {
      for (const item of visibleTargets) {
        if (stopped) return
        if (inspected.current.has(item.id)) continue
        try {
          const info = await browserData({ type: 'data', action: 'inspect', ...targetInput(item) })
          if (!stopped) {
            if (!info.error) inspected.current.add(item.id)
            setStatus((old) => ({ ...old, [item.id]: info }))
          }
        } catch (error) {
          reportHandledRendererFailure(
            'Browser inventory inspection failed',
            error,
            'settings-capability'
          )
          if (!stopped) setStatus((old) => ({ ...old, [item.id]: { tabs: [], error: 'failed' } }))
        }
      }
    })
    return () => {
      stopped = true
    }
  }, [visibleTargets, revision, busy, action])
  const running = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const run = async (work: () => Promise<void>): Promise<void> => {
    if (running.current || !mounted.current) return
    running.current = true
    setError('')
    setNotice('')
    setBusy(true)
    try {
      await work()
    } catch (error) {
      reportHandledRendererFailure(
        'Browser settings operation failed',
        error,
        'settings-capability'
      )
      setError(failed)
    } finally {
      running.current = false
      if (mounted.current) setBusy(false)
    }
  }
  const verifyLinks = async (): Promise<void> => {
    const { missing, incomplete } = await checkApplicationLinks(apps)
    setUnlinked(missing)
    select(missing)
    if (incomplete) setError(failed)
    else if (!missing.length) setNotice(t('No results'))
  }
  // Row metadata is cached and paginated. A destructive decision needs a
  // fresh list for every selected target, including pages in other windows.
  const inspectTabs = async (targets: Target[]): Promise<string[][]> => {
    await inspection.current
    const tabs: string[][] = []
    for (const item of targets) {
      const info = await browserData({ type: 'data', action: 'inspect', ...targetInput(item) })
      if (info.error || !mounted.current) throw Error('Browser inspection unavailable')
      tabs.push(info.tabs.map((title) => title.trim() || t('Currently open')).sort())
    }
    return tabs
  }
  const confirm = async (a: Action): Promise<void> => {
    if (!mounted.current) return
    if (a.kind === 'history') {
      if (!change({ history: [], closed: [] })) return
    } else if (a.kind === 'cache') {
      await inspection.current
      await clearBrowserCache(applicationGroups(readBrowserLibrary().applications).map((x) => x.id))
      notifyMaintenance('refresh')
    } else {
      const tabs = await inspectTabs(a.targets)
      if (JSON.stringify(tabs) !== JSON.stringify(a.tabs)) {
        ask({ ...a, tabs })
        return
      }
      if (!mounted.current) return
      const failures: string[] = []
      for (const item of a.targets) {
        if (!mounted.current) return
        try {
          notifyMaintenance(item.id)
          const input: BrowserDataRequest =
            a.kind === 'cookies'
              ? { type: 'data', action: 'cookies', site: item.id }
              : { type: 'data', action: 'clear', ...targetInput(item) }
          const result = await browserData(input)
          if (!result || result.error) throw Error('Browser data could not be cleared')
          setStatus((old) => ({ ...old, [item.id]: result }))
          if (a.kind === 'clear' && item.app)
            if (
              !updateBrowserLibrary((l) => ({
                ...l,
                applications: l.applications.filter((p) => p.applicationId !== item.id)
              }))
            )
              throw Error('Browser library update failed')
          select((old) => old.filter((id) => id !== item.id))
        } catch (error) {
          reportHandledRendererFailure(
            'Browser data maintenance failed',
            error,
            'settings-capability'
          )
          failures.push(item.pages[0].title)
        }
      }
      notifyMaintenance('refresh')
      if (failures.length) {
        setError(
          t('{{message}} ({{items}})', {
            message: failed,
            items: new Intl.ListFormat(document.documentElement.lang || undefined).format(failures)
          })
        )
        return
      }
    }
    setNotice(t('Done'))
  }
  const reopen = (p: BrowserPlace): void => {
    const item = openPlace(p, p.projectId)
    if (!item) {
      setError(failed)
      return
    }
    const open = (): void => usePreviewWorkbenchStore.getState().openNewBrowserTab(item)
    const nav = useNavigationStore.getState()
    if (p.projectId && nav.activeProjectId !== p.projectId) {
      if (!nav.openProject(p.projectId, 'user', open)) return
    } else open()
    useSettingsStore.getState().closeSettings()
  }
  const tabs = [
    ['preferences', t('Preferences'), SlidersHorizontal],
    ['history', t('Browsing history'), History],
    ['bookmarks', t('Bookmarks'), Star],
    ['sites', t('Website data'), Globe2],
    ['applications', t('HTML app data'), HardDrive]
  ] as const
  const remove = (group: 'history' | 'closed' | 'bookmarks', place: BrowserPlace): void => {
    reportSave(removeBrowserPlace(group, place.key))
  }
  const title =
    action?.kind === 'cache'
      ? t('Clear cache')
      : action?.kind === 'history'
        ? t('Clear browsing history')
        : action?.kind === 'cookies'
          ? t('Clear cookies')
          : action?.targets[0]?.app
            ? t('Clear HTML app data')
            : t('Clear site data')
  const description =
    action?.kind === 'history'
      ? t('Bookmarks and site data are kept.')
      : action?.kind === 'cache'
        ? t('Clear temporary browser files only. Notes and sign-ins are kept.')
        : action?.kind === 'cookies'
          ? t('This may sign you out.')
          : t(
              'Affected pages will stop. Local storage and IndexedDB notes will be deleted. Original files and downloads are kept.'
            )
  const placeSummary = (
    p: BrowserPlace,
    metadata: (string | undefined)[] = [],
    origin?: string
  ): React.JSX.Element => (
    <div key={p.key}>
      <div
        className="line-clamp-2 text-sm font-medium leading-5 [overflow-wrap:anywhere]"
        title={origin ?? p.title}
      >
        {origin ?? p.title}
      </div>
      <div className="flex flex-wrap gap-x-3 overflow-x-clip text-xs leading-4 text-muted-foreground [overflow-wrap:anywhere]">
        {[
          project(p),
          origin
            ? undefined
            : (p.url ?? p.pagePath ?? (p.file?.source === 'local' ? p.file.path : undefined)),
          p.file?.versionNumber ? 'v' + p.file.versionNumber : undefined,
          formatDate(p.time),
          ...metadata
        ]
          .filter(Boolean)
          .map((value, index) => (
            <div key={index} className="relative max-w-full">
              {/* Keep the separator in the gap so it clips away at the start of a wrapped line. */}
              {index > 0 && (
                <Separator
                  orientation="vertical"
                  className="absolute -start-1.5 top-0.5 h-3 w-px"
                />
              )}
              {value}
            </div>
          ))}
      </div>
    </div>
  )
  const sectionAction: MenuAction =
    tab === 'applications'
      ? {
          icon: FileSearch,
          label: t('Find unavailable files'),
          run: () => void run(verifyLinks)
        }
      : tab === 'history'
        ? {
            icon: Trash2,
            label: t('Clear browsing history'),
            destructive: true,
            run: () => ask({ kind: 'history', targets: [] })
          }
        : {
            icon: Eraser,
            label: t('Clear cache'),
            run: () => ask({ kind: 'cache', targets: [] })
          }
  const selectedApps =
    tab === 'applications' ? apps.filter((item) => selected.includes(item.id)) : []
  const targetDetails = (items: Target[]): React.JSX.Element => (
    <div className="max-h-40 space-y-2 overflow-y-auto [overflow-wrap:anywhere]">
      {items.flatMap((item) =>
        item.pages.map((p) => placeSummary(p, undefined, item.app ? undefined : item.id))
      )}
    </div>
  )
  const actions = tab !== 'bookmarks' && (
    <div data-browser-section-actions="" className="flex items-center gap-1">
      {selectedApps.length > 0 && (
        <ConfirmPopover
          title={t('Clear selected')}
          description={t(
            'Affected pages will stop. Local storage and IndexedDB notes will be deleted. Original files and downloads are kept.'
          )}
          cancelLabel={t('Cancel')}
          confirmLabel={t('Clear selected')}
          disabled={busy}
          details={targetDetails(selectedApps)}
          inspect={() => inspectTabs(selectedApps)}
          onConfirm={(tabs) =>
            void run(() => confirm({ kind: 'clear', targets: selectedApps, tabs }))
          }
        >
          <Button
            variant="ghost"
            size="icon"
            disabled={busy}
            aria-label={t('Clear selected')}
            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
          >
            <Trash2 />
          </Button>
        </ConfirmPopover>
      )}
      {targets && (
        <Hint label={t('Refresh')}>
          <Button
            variant="ghost"
            size="icon"
            disabled={busy}
            aria-label={t('Refresh')}
            className="text-muted-foreground"
            onClick={() => refresh((v) => v + 1)}
          >
            <RotateCcw />
          </Button>
        </Hint>
      )}
      <SectionMenu action={sectionAction} disabled={busy} />
    </div>
  )
  const filter = (
    <SettingsSearchInput
      containerClassName="shrink-0 flex-none"
      placeholder={t('Search')}
      aria-label={t('Search')}
      value={query}
      onChange={(e) => {
        search(e.target.value)
        setPage(0)
      }}
    />
  )
  const empty = (
    <div className="flex flex-col items-center gap-2 py-8 text-sm text-muted-foreground">
      <Search className="size-5 opacity-60" aria-hidden="true" />
      {t('No results')}
    </div>
  )
  const records = (
    group: 'history' | 'closed' | 'bookmarks',
    list: BrowserPlace[]
  ): React.JSX.Element => (
    <div>
      {list.map((p) => (
        <div key={p.key} className={rowClass}>
          <div className="min-w-0 flex-1">{placeSummary(p)}</div>
          <RowActions>
            <SettingsIconAction label={t('Open')} icon={ArrowUpRight} onClick={() => reopen(p)} />
            <SettingsIconAction
              label={t('Delete')}
              icon={Trash2}
              danger
              onClick={() => remove(group, p)}
            />
          </RowActions>
        </div>
      ))}
    </div>
  )
  return (
    <TooltipProvider>
      <div
        data-settings-anchor="browser.preferences"
        className="@container flex h-full min-w-0 flex-col gap-5 p-5"
        aria-busy={busy}
      >
        <SettingsSegmentedControl
          semantics="tab"
          ariaLabel={t('Built-in browser')}
          value={tab}
          disabled={busy}
          columnWidth="20%"
          className="w-full"
          segmentClassName="min-w-0 gap-1 [overflow-wrap:anywhere]"
          options={tabs.map(([value, label, Icon]) => ({
            value,
            label: (
              <>
                <Icon aria-hidden="true" className="hidden size-4 shrink-0 @min-[650px]:block" />
                <span>{label}</span>
              </>
            )
          }))}
          onValueChange={(id) => {
            setTab(id)
            setPage(0)
            search('')
            select([])
            setUnlinked([])
            setError('')
            setNotice('')
          }}
        />
        {(error || downloadFailed) && (
          <Alert
            level="warning"
            role="alert"
            variant="inline"
            description={error || failed}
            onDismiss={() => {
              setError('')
              dismissDownloadFailure()
            }}
          />
        )}
        {notice && (
          <div role="status" className="text-sm">
            {notice}
          </div>
        )}
        <SettingsSection
          className="flex min-h-0 flex-1 flex-col"
          title={tabs.find(([id]) => id === tab)?.[1]}
          action={actions}
          headerClassName="min-h-8 shrink-0 items-center"
          contentClassName="flex min-h-0 flex-1 flex-col gap-3"
          titleAccessory={
            targets && (
              <Hint
                label={
                  hosted
                    ? t(
                        'Page data is stored on the host. History, bookmarks and downloaded files stay on this device.'
                      )
                    : t('On this device')
                }
              >
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={t('Details')}
                  className="text-muted-foreground"
                >
                  <Info />
                </Button>
              </Hint>
            )
          }
        >
          {tab !== 'preferences' && filter}
          <ScrollArea key={tab + currentPage} className="-mx-3 min-h-0 flex-1">
            <div className="px-3">
              {tab === 'preferences' ? (
                <>
                  <Choice
                    label={t('Open chat and terminal links in')}
                    value={lib.linkTarget}
                    options={[
                      ['tab', t('Built-in browser')],
                      ['external', t('System browser')]
                    ]}
                    onChange={(v) => change({ linkTarget: v === 'external' ? 'external' : 'tab' })}
                  />
                  <Choice
                    label={t('Default zoom')}
                    value={String(lib.zoom)}
                    options={[80, 90, 100, 110, 125, 150].map((value) => [
                      String(value),
                      value + '%'
                    ])}
                    onChange={(v) => change({ zoom: Number(v) })}
                  />
                  <Choice
                    label={t('Downloads')}
                    value={lib.download}
                    options={[
                      ['ask', t('Always ask')],
                      ['save', hosted ? t('Use browser settings') : t('Downloads folder')]
                    ]}
                    onChange={(v) => change({ download: v === 'ask' ? 'ask' : 'save' })}
                  />
                  <SettingsRow label={t('Restore tabs on startup')}>
                    <SettingsToggle
                      aria-label={t('Restore tabs on startup')}
                      enabled={lib.restore}
                      onToggle={() => change({ restore: !lib.restore })}
                    />
                  </SettingsRow>
                </>
              ) : tab === 'history' || tab === 'bookmarks' ? (
                <div className="space-y-5">
                  {!total && empty}
                  {start < entries.length && records(tab, entries.slice(start, end))}
                  {visibleClosed.length > 0 && (
                    <SettingsSection title={t('Recently closed')}>
                      {records('closed', visibleClosed)}
                    </SettingsSection>
                  )}
                </div>
              ) : (
                <>
                  {!total && empty}
                  <div>
                    {visibleTargets?.map((item) => {
                      const info = status[item.id]
                      const active = selected.includes(item.id)
                      const metadata = [
                        info?.bytes === undefined
                          ? t('Unknown')
                          : t('≈ {{size}}', { size: formatBytes(info.bytes) }),
                        info?.cookies !== undefined
                          ? t('Cookies: {{total}}', { total: info.cookies })
                          : undefined,
                        info?.tabs.length ? t('Currently open') : undefined,
                        ...(info?.tabs ?? []),
                        unlinked.includes(item.id) ? t('File unavailable') : undefined
                      ]
                      return (
                        <div
                          key={item.id}
                          data-current-browser-page={target === item.id}
                          data-selected={active}
                          className={rowClass}
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            {item.pages.map((p, index) =>
                              placeSummary(
                                p,
                                index === item.pages.length - 1 ? metadata : undefined,
                                item.app ? undefined : item.id
                              )
                            )}
                            {info?.error && (
                              <div className="text-xs text-destructive">{failed}</div>
                            )}
                          </div>
                          <RowActions>
                            {item.app ? (
                              <SettingsIconAction
                                label={active ? t('Selected') : t('Select')}
                                icon={active ? SquareCheck : Square}
                                aria-pressed={active}
                                disabled={busy}
                                onClick={() =>
                                  select((old) =>
                                    active ? old.filter((k) => k !== item.id) : [...old, item.id]
                                  )
                                }
                              />
                            ) : (
                              <ConfirmPopover
                                title={t('Clear cookies')}
                                description={t('This may sign you out.')}
                                cancelLabel={t('Cancel')}
                                confirmLabel={t('Clear cookies')}
                                disabled={busy}
                                details={placeSummary(item.pages[0], undefined, item.id)}
                                inspect={() => inspectTabs([item])}
                                onConfirm={(tabs) =>
                                  void run(() =>
                                    confirm({ kind: 'cookies', targets: [item], tabs })
                                  )
                                }
                              >
                                <SettingsIconAction
                                  label={t('Clear cookies')}
                                  icon={Cookie}
                                  danger
                                  disabled={busy}
                                  tooltip={false}
                                />
                              </ConfirmPopover>
                            )}
                            <ConfirmPopover
                              title={item.app ? t('Delete') : t('Clear site data')}
                              description={t(
                                'Affected pages will stop. Local storage and IndexedDB notes will be deleted. Original files and downloads are kept.'
                              )}
                              cancelLabel={t('Cancel')}
                              confirmLabel={item.app ? t('Delete') : t('Clear site data')}
                              disabled={busy}
                              details={targetDetails([item])}
                              inspect={() => inspectTabs([item])}
                              onConfirm={(tabs) =>
                                void run(() => confirm({ kind: 'clear', targets: [item], tabs }))
                              }
                            >
                              <SettingsIconAction
                                danger
                                label={item.app ? t('Delete') : t('Clear site data')}
                                icon={Trash2}
                                disabled={busy}
                                tooltip={false}
                              />
                            </ConfirmPopover>
                          </RowActions>
                        </div>
                      )
                    })}
                  </div>
                </>
              )}
            </div>
          </ScrollArea>
          {lastPage > 0 && (
            <div className="flex shrink-0 items-center gap-1 self-end rounded-lg bg-muted/65 p-0.5 text-xs text-muted-foreground">
              <Hint label={t('Previous page')}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('Previous page')}
                  disabled={currentPage === 0}
                  onClick={() => setPage(currentPage - 1)}
                >
                  <ChevronLeft />
                </Button>
              </Hint>
              <span aria-live="polite" className="px-1 tabular-nums">
                {t('{{count}} pages left', {
                  count: lastPage - currentPage,
                  defaultValue_one: '{{count}} page left'
                })}
              </span>
              <Hint label={t('Next page')}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('Next page')}
                  disabled={currentPage === lastPage}
                  onClick={() => setPage(currentPage + 1)}
                >
                  <ChevronRight />
                </Button>
              </Hint>
            </div>
          )}
        </SettingsSection>
        {action && (
          <ConfirmActionDialog
            open
            destructive
            title={title}
            description={description}
            cancelLabel={t('Cancel')}
            confirmLabel={title}
            loading={busy}
            onCancel={() => ask(undefined)}
            onConfirm={() => {
              void run(() => confirm(action)).finally(() => {
                if (mounted.current) ask((old) => (old === action ? undefined : old))
              })
            }}
          >
            <div className="max-h-56 overflow-auto [overflow-wrap:anywhere] text-sm">
              {action.targets.map((item, index) => (
                <div key={item.id}>
                  {item.pages.map((p) =>
                    placeSummary(p, undefined, item.app ? undefined : item.id)
                  )}
                  {action.tabs?.[index].map((name, i) => (
                    <div key={i}>{name}</div>
                  ))}
                </div>
              ))}
            </div>
          </ConfirmActionDialog>
        )}
      </div>
    </TooltipProvider>
  )
}
