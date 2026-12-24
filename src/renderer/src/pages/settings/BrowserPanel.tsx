import { Fragment, useState, useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ArrowUpRight,
  ChevronDown,
  Download,
  Link2,
  PanelsTopLeft,
  ZoomIn,
  Globe2,
  History,
  SlidersHorizontal,
  Star,
  HardDrive,
  RotateCcw,
  Trash2,
  Ellipsis,
  Info,
  Search,
  FileSearch,
  Eraser,
  Cookie,
  Square,
  SquareCheck,
  type LucideIcon
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { Alert } from '@/components/ui/alert'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import {
  Select,
  SelectTrigger,
  SelectContent,
  SelectValue,
  SelectItem
} from '@/components/ui/select'
import { Input } from '@/components/ui/input'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { useNavigationStore } from '@/stores/navigation-store'
import { useSettingsStore } from '@/stores/settings-store'
import { useProjectStore } from '@/stores/project-store'
import { SettingsRow, SettingsSection, SettingsToggle } from './SettingsLayout'
import type { BrowserDataResult, BrowserDataRequest } from '../../../../shared/browser-data'
import {
  useDownloadSyncFailed,
  subscribeBrowserLibrary,
  readBrowserLibrary,
  updateBrowserLibrary,
  openPlace,
  type BrowserPlace,
  type BrowserLibrary
} from '../workspace/previews/browser-library'
import {
  browserData,
  notifyMaintenance,
  subscribeMaintenance
} from '../workspace/previews/browser-maintenance'
import { createManagedPreviewRequest } from '../workspace/previews/preview-file-reader'

type Tab = 'preferences' | 'history' | 'bookmarks' | 'sites' | 'applications'
type Target = { id: string; app: boolean; pages: BrowserPlace[] }
type Action = {
  kind: 'clear' | 'cache' | 'cookies' | 'history'
  targets: Target[]
}
const targetInput = (target: Target): { app: string } | { site: string } =>
  target.app ? { app: target.id } : { site: target.id }
function groups(places: BrowserPlace[]): Target[] {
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
type MenuAction = {
  icon: LucideIcon
  label: string
  run: () => void
  destructive?: boolean
  disabled?: boolean
}

function Hint({
  label,
  children
}: {
  label: string
  children: React.ReactElement
}): React.JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger
        asChild
        onFocus={(event) => {
          if (!event.target.matches(':focus-visible')) event.preventDefault()
        }}
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

function Actions({
  items,
  disabled
}: {
  items: MenuAction[]
  disabled?: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <DropdownMenu>
      <Hint label={t('More actions')}>
        <span className="inline-flex">
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              disabled={disabled}
              aria-label={t('More actions')}
              className="text-muted-foreground"
            >
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
        </span>
      </Hint>
      <DropdownMenuContent align="end" className="min-w-44">
        {items.map(({ label, icon: Icon, run, destructive, disabled }, index) => (
          <Fragment key={label}>
            {destructive && index > 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem
              className={cn(
                'gap-2',
                destructive &&
                  'text-danger-000 data-[highlighted]:bg-danger-000/10 data-[highlighted]:text-danger-000'
              )}
              onSelect={run}
              disabled={disabled}
            >
              <Icon className="size-4 shrink-0" aria-hidden="true" />
              {label}
            </DropdownMenuItem>
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const rowClass =
  'group/entry relative flex min-w-0 items-center gap-2 px-2 py-1.5 first:rounded-t-md last:rounded-b-md even:bg-bg-200/65 hover:bg-primary/10 has-[:focus-visible]:bg-primary/10'

function PreferenceRow({
  icon: Icon,
  label,
  children
}: {
  icon: LucideIcon
  label: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <SettingsRow
      className={cn(rowClass, 'min-h-12 justify-between sm:gap-3')}
      controlClassName="max-w-[52%] shrink-0"
      label={
        <span className="flex items-center gap-2 [overflow-wrap:anywhere]">
          <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          {label}
        </span>
      }
    >
      {/* Radix tooltips and preference controls each own their data-state. */}
      <Hint label={label}>
        <span className="inline-flex min-w-0 max-w-full">{children}</span>
      </Hint>
    </SettingsRow>
  )
}

function Choice({
  label,
  icon,
  value,
  options,
  onChange
}: {
  label: string
  icon: LucideIcon
  value: string
  options: string[][]
  onChange: (value: string) => void
}): React.JSX.Element {
  return (
    <PreferenceRow label={label} icon={icon}>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger
          aria-label={label}
          className="h-auto min-h-8 w-fit min-w-0 max-w-full gap-2 border-0 bg-transparent px-2 text-xs text-muted-foreground group-hover/entry:bg-card group-hover/entry:text-foreground group-hover/entry:shadow-sm focus-visible:bg-card data-[state=open]:bg-card data-[state=open]:shadow-sm [&>span]:whitespace-normal [overflow-wrap:anywhere]"
          indicator={
            <span className="flex shrink-0 items-center gap-2" aria-hidden="true">
              <Separator orientation="vertical" className="h-3 w-px" asChild>
                <span />
              </Separator>
              <ChevronDown className="size-4" />
            </span>
          }
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="end">
          {options.map(([v, title]) => (
            <SelectItem value={v} key={v}>
              {title}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </PreferenceRow>
  )
}

function RowActions({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div
      data-browser-row-actions=""
      className="flex shrink-0 items-center gap-0.5 rounded-lg bg-card p-0.5 shadow-sm [@media(hover:hover)]:absolute end-2 [@media(hover:hover)]:pointer-events-none [@media(hover:hover)]:opacity-0 group-hover/entry:pointer-events-auto group-hover/entry:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100"
    >
      {children}
    </div>
  )
}

function RowAction({
  label,
  icon: Icon,
  onClick,
  disabled,
  destructive,
  pressed
}: {
  label: string
  icon: LucideIcon
  onClick: () => void
  disabled?: boolean
  destructive?: boolean
  pressed?: boolean
}): React.JSX.Element {
  return (
    <Hint label={label}>
      <Button
        size="icon-sm"
        variant="ghost"
        className={cn(
          'text-muted-foreground aria-pressed:bg-primary/10 aria-pressed:text-primary',
          destructive && 'hover:bg-danger-000/10 hover:text-danger-000'
        )}
        aria-label={label}
        aria-pressed={pressed}
        disabled={disabled}
        onClick={onClick}
      >
        <Icon />
      </Button>
    </Hint>
  )
}

export default function BrowserPanel(): React.JSX.Element {
  const { t } = useTranslation()
  const hosted = !!document.documentElement.dataset.browserClient
  const [target] = useState(() => sessionStorage.getItem('browser-settings-target'))
  const [tab, setTab] = useState<Tab>(() =>
    !target ? 'preferences' : target.startsWith('http') ? 'sites' : 'applications'
  )
  const downloadFailed = useDownloadSyncFailed()
  const [lib, setLib] = useState(readBrowserLibrary)
  const [query, search] = useState('')
  const [selected, select] = useState<string[]>([])
  const [action, ask] = useState<Action>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [status, setStatus] = useState<Record<string, BrowserDataResult>>({})
  const [revision, refresh] = useState(0)
  const [unlinked, setUnlinked] = useState<string[]>([])
  const projects = useProjectStore((s) => s.projects)
  const apps = useMemo(() => groups(lib.applications), [lib.applications])
  const sites = useMemo(() => groups(lib.sites), [lib.sites])
  const targets = tab === 'applications' ? apps : tab === 'sites' ? sites : undefined
  const failed = t('Could not update browser data. Try again.')
  const change = (patch: Partial<BrowserLibrary>): boolean => {
    const saved = updateBrowserLibrary((l) => ({ ...l, ...patch }))
    if (!saved) {
      setNotice('')
      setError(failed)
    }
    return saved
  }
  const project = (p: BrowserPlace): string =>
    projects.find((item) => item.id === p.projectId)?.name ?? p.projectId ?? ''
  const matches = (p: BrowserPlace): boolean =>
    [p.title, p.url, p.file?.path, project(p)]
      .join(' ')
      .toLowerCase()
      .includes(query.trim().toLowerCase())
  useEffect(() => {
    sessionStorage.removeItem('browser-settings-target')
    const stop = subscribeBrowserLibrary(setLib)
    const unsubscribe = subscribeMaintenance((id) => {
      if (id === 'refresh') refresh((v) => v + 1)
    })
    return () => {
      stop()
      unsubscribe()
    }
  }, [])
  // A history write also recreates the site list. Only inspect new targets
  // until the user explicitly refreshes or a maintenance operation completes.
  const inspected = useRef(new Set<string>())
  useEffect(() => {
    inspected.current.clear()
  }, [tab, revision])
  useEffect(() => {
    if (!targets || busy) return
    let stopped = false
    void (async () => {
      for (const item of targets) {
        if (stopped) return
        if (inspected.current.has(item.id)) continue
        try {
          const info = await browserData({ type: 'data', action: 'inspect', ...targetInput(item) })
          if (!stopped) {
            inspected.current.add(item.id)
            setStatus((old) => ({ ...old, [item.id]: info }))
          }
        } catch {
          if (!stopped) setStatus((old) => ({ ...old, [item.id]: { tabs: [], error: 'failed' } }))
        }
      }
    })()
    return () => {
      stopped = true
    }
  }, [targets, revision, busy])
  const run = async (work: () => Promise<void>): Promise<void> => {
    setError('')
    setNotice('')
    setBusy(true)
    try {
      await work()
    } catch {
      setError(failed)
    } finally {
      setBusy(false)
    }
  }
  const verifyLinks = async (): Promise<void> => {
    const missing = []
    for (const group of apps) {
      if (!group.pages.some((p) => p.file)) continue
      let linked = false
      for (const page of group.pages) {
        if (!page.file) continue
        try {
          const request = createManagedPreviewRequest({ ...page.file, mimeType: 'text/html' })
          const resource = await window.api.previewResources.acquire(request)
          linked = resource.application?.id === group.id
          await window.api.previewResources.release({ resourceId: resource.id })
          if (linked) break
        } catch {
          /* Unavailable or permission lost. Removal always requires explicit confirmation. */
        }
      }
      if (!linked) missing.push(group.id)
    }
    setUnlinked(missing)
    select(missing)
    if (!missing.length) setNotice(t('No results'))
  }
  const confirm = async (a: Action): Promise<void> => {
    if (a.kind === 'history') {
      if (!change({ history: [], closed: [] })) return
    } else if (a.kind === 'cache') {
      const result = await browserData({
        type: 'data',
        action: 'cache',
        apps: apps.map((x) => x.id)
      })
      if (result.error) throw Error()
    } else {
      const failures: string[] = []
      for (const item of a.targets) {
        try {
          notifyMaintenance(item.id)
          const input: BrowserDataRequest =
            a.kind === 'cookies'
              ? { type: 'data', action: 'cookies', site: item.id }
              : { type: 'data', action: 'clear', ...targetInput(item) }
          const result = await browserData(input)
          if (!result || result.error) throw Error()
          setStatus((old) => ({ ...old, [item.id]: result }))
          select((old) => old.filter((id) => id !== item.id))
          if (a.kind === 'clear' && item.app)
            if (
              !updateBrowserLibrary((l) => ({
                ...l,
                applications: l.applications.filter((p) => p.applicationId !== item.id)
              }))
            )
              throw Error()
        } catch {
          failures.push(item.pages[0].title)
        }
      }
      notifyMaintenance('refresh')
      if (failures.length) {
        setError(failed + ' ' + failures.join(', '))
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
    change({ [group]: lib[group].filter((p) => p !== place) })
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
          new Date(p.time).toLocaleString(),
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
  const clearCache: MenuAction = {
    icon: Eraser,
    label: t('Clear cache'),
    run: () => ask({ kind: 'cache', targets: [] })
  }
  const sectionActions =
    tab === 'applications'
      ? [
          {
            icon: FileSearch,
            label: t('Find unavailable files'),
            run: () => void run(verifyLinks)
          },
          {
            icon: Trash2,
            label: t('Clear selected'),
            disabled: !selected.length,
            destructive: true,
            run: () => ask({ kind: 'clear', targets: apps.filter((x) => selected.includes(x.id)) })
          }
        ]
      : tab === 'history'
        ? [
            {
              icon: Trash2,
              label: t('Clear browsing history'),
              destructive: true,
              run: () => ask({ kind: 'history', targets: [] })
            }
          ]
        : tab === 'bookmarks'
          ? []
          : [clearCache]
  const actions = sectionActions.length > 0 && (
    <div data-browser-section-actions="" className="flex items-center gap-1">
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
      <Actions items={sectionActions} disabled={busy} />
    </div>
  )
  const filter = (
    <div className="relative">
      <Search
        aria-hidden="true"
        className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        type="search"
        className="h-9 ps-9"
        placeholder={t('Search')}
        aria-label={t('Search')}
        value={query}
        onChange={(e) => search(e.target.value)}
      />
    </div>
  )
  const entries = tab === 'history' || tab === 'bookmarks' ? lib[tab].filter(matches) : []
  const closed = tab === 'history' ? lib.closed.filter(matches) : []
  const visibleTargets =
    targets
      ?.filter((item) => item.pages.some(matches))
      .sort((a, b) => Number(b.id === target) - Number(a.id === target)) ?? []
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
            <RowAction label={t('Open')} icon={ArrowUpRight} onClick={() => reopen(p)} />
            <RowAction
              label={t('Delete')}
              icon={Trash2}
              destructive
              onClick={() => remove(group, p)}
            />
          </RowActions>
        </div>
      ))}
    </div>
  )
  return (
    <TooltipProvider disableHoverableContent>
      <div
        data-settings-anchor="browser.preferences"
        className="@container flex min-w-0 flex-col gap-5 p-4 sm:p-6"
        aria-busy={busy}
      >
        <div className="flex min-w-0 items-stretch gap-0.5 rounded-xl bg-bg-200 p-1">
          {tabs.map(([id, label, Icon]) => (
            <Button
              key={id}
              size="sm"
              variant="ghost"
              aria-label={label}
              title={label}
              className={cn(
                'h-auto min-h-8 min-w-0 gap-1.5 whitespace-normal rounded-lg px-1.5 text-xs leading-4 text-muted-foreground @min-[650px]:flex-auto @min-[650px]:px-2',
                id === tab
                  ? 'flex-auto bg-bg-000 text-foreground shadow-sm hover:bg-bg-000'
                  : 'flex-1 hover:bg-bg-300'
              )}
              aria-pressed={id === tab}
              onClick={() => {
                setTab(id)
                search('')
                select([])
                setError('')
                setNotice('')
              }}
            >
              <Icon className="size-4 shrink-0" aria-hidden="true" />
              <span
                className={cn(
                  'min-w-0 [overflow-wrap:anywhere]',
                  id !== tab && 'hidden @min-[650px]:inline'
                )}
              >
                {label}
              </span>
            </Button>
          ))}
        </div>
        {(error || downloadFailed) && (
          <Alert
            level="warning"
            role="alert"
            variant="inline"
            description={error || failed}
            onDismiss={() => {
              setError('')
              useDownloadSyncFailed.setState(false)
            }}
          />
        )}
        {notice && (
          <div role="status" className="text-sm">
            {notice}
          </div>
        )}
        {tab === 'preferences' ? (
          <SettingsSection title={t('Preferences')} action={actions} headerClassName="items-center">
            <Choice
              icon={Link2}
              label={t('Open chat and terminal links in')}
              value={lib.linkTarget}
              options={[
                ['tab', t('Built-in browser')],
                ['external', t('System browser')]
              ]}
              onChange={(v) => change({ linkTarget: v === 'external' ? 'external' : 'tab' })}
            />
            <Choice
              icon={ZoomIn}
              label={t('Default zoom')}
              value={String(lib.zoom)}
              options={[80, 90, 100, 110, 125, 150].map((value) => [String(value), value + '%'])}
              onChange={(v) => change({ zoom: Number(v) })}
            />
            <Choice
              icon={Download}
              label={t('Downloads')}
              value={lib.download}
              options={[
                ['ask', t('Always ask')],
                ['save', hosted ? t('Use browser settings') : t('Downloads folder')]
              ]}
              onChange={(v) => change({ download: v === 'ask' ? 'ask' : 'save' })}
            />
            <PreferenceRow icon={PanelsTopLeft} label={t('Restore tabs on startup')}>
              <SettingsToggle
                aria-label={t('Restore tabs on startup')}
                enabled={lib.restore}
                onToggle={() => change({ restore: !lib.restore })}
              />
            </PreferenceRow>
          </SettingsSection>
        ) : tab === 'history' || tab === 'bookmarks' ? (
          <>
            <SettingsSection
              title={tab === 'history' ? t('Browsing history') : t('Bookmarks')}
              headerClassName="items-center"
              action={actions}
              contentClassName="space-y-3"
            >
              {filter}
              {entries.length ? records(tab, entries) : !closed.length && empty}
            </SettingsSection>
            {closed.length > 0 && (
              <SettingsSection title={t('Recently closed')}>
                {records('closed', closed)}
              </SettingsSection>
            )}
          </>
        ) : (
          <SettingsSection
            title={tab === 'sites' ? t('Website data') : t('HTML app data')}
            action={actions}
            headerClassName="items-center"
            contentClassName="space-y-3"
            titleAccessory={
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
            }
          >
            {filter}
            {!visibleTargets.length && empty}
            <div>
              {visibleTargets.map((item) => {
                const info = status[item.id]
                const active = selected.includes(item.id)
                const metadata = [
                  info?.bytes === undefined
                    ? t('Unknown')
                    : '≈ ' + info.bytes.toLocaleString() + ' B',
                  info?.cookies !== undefined
                    ? t('Cookies: {{total}}', { total: info.cookies })
                    : undefined,
                  info?.tabs.length ? t('Open') : undefined,
                  info?.tabs.join(', '),
                  unlinked.includes(item.id) ? t('File unavailable') : undefined,
                  active ? t('Selected') : undefined
                ]
                return (
                  <div
                    key={item.id}
                    data-current-browser-page={target === item.id}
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
                      {info?.error && <div className="text-xs text-danger-000">{failed}</div>}
                    </div>
                    <RowActions>
                      {item.app ? (
                        <RowAction
                          label={active ? t('Selected') : t('Select')}
                          icon={active ? SquareCheck : Square}
                          pressed={active}
                          disabled={busy}
                          onClick={() =>
                            select((old) =>
                              active ? old.filter((k) => k !== item.id) : [...old, item.id]
                            )
                          }
                        />
                      ) : (
                        <RowAction
                          label={t('Clear cookies')}
                          icon={Cookie}
                          destructive
                          disabled={busy}
                          onClick={() => ask({ kind: 'cookies', targets: [item] })}
                        />
                      )}
                      <RowAction
                        destructive
                        label={item.app ? t('Delete') : t('Clear site data')}
                        icon={Trash2}
                        disabled={busy}
                        onClick={() => ask({ kind: 'clear', targets: [item] })}
                      />
                    </RowActions>
                  </div>
                )
              })}
            </div>
          </SettingsSection>
        )}
        {action && (
          <ConfirmActionDialog
            open
            destructive
            title={title}
            description={description}
            cancelLabel={t('Cancel')}
            confirmLabel={title}
            onCancel={() => ask(undefined)}
            onConfirm={() => {
              ask(undefined)
              void run(() => confirm(action))
            }}
          >
            <div className="max-h-56 overflow-auto [overflow-wrap:anywhere] text-sm">
              {action.targets.map((item) => (
                <div key={item.id}>
                  {item.pages.map((p) =>
                    placeSummary(p, undefined, item.app ? undefined : item.id)
                  )}
                  {status[item.id]?.tabs.join(', ')}
                </div>
              ))}
            </div>
          </ConfirmActionDialog>
        )}
      </div>
    </TooltipProvider>
  )
}
