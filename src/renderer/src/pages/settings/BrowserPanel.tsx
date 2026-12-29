import { useShallow } from 'zustand/react/shallow'
import { checkApplicationLinks } from '../workspace/previews/browser-links'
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
import { ScrollArea } from '@/components/ui/scroll-area'
import { Separator } from '@/components/ui/separator'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { Alert } from '@/components/ui/alert'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { Popover, PopoverPanel, PopoverTrigger } from '@/components/ui/popover'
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
import { useDateTimeFormat } from '@/hooks/useDateTimeFormat'
import { SettingsRow, SettingsSection, SettingsToggle } from './SettingsLayout'
import type { BrowserDataResult, BrowserDataRequest } from '../../../../shared/browser-data'
import { openPlace, type BrowserPlace } from '../workspace/previews/browser-places'
import {
  useDownloadSyncFailed,
  useBrowserLibrary,
  readBrowserLibrary,
  updateBrowserLibrary,
  type BrowserLibrary,
  removeBrowserPlace
} from '../workspace/previews/browser-library'
import {
  browserData,
  clearBrowserCache,
  notifyMaintenance,
  subscribeMaintenance
} from '../workspace/previews/browser-maintenance'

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

function SectionMenu({
  action: { label, icon: Icon, run, destructive },
  disabled
}: {
  action: MenuAction
  disabled: boolean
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
        <DropdownMenuItem
          className={cn(
            'gap-2',
            destructive &&
              'text-danger-000 data-[highlighted]:bg-danger-000/10 data-[highlighted]:text-danger-000'
          )}
          onSelect={run}
        >
          <Icon className="size-4 shrink-0" aria-hidden="true" />
          {label}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const rowClass =
  'group/entry relative flex min-w-0 items-center gap-2 px-2 py-1.5 first:rounded-t-md last:rounded-b-md bg-[color:light-dark(color-mix(in_srgb,var(--muted)_15%,transparent),transparent)] even:bg-muted/45 data-[selected=true]:bg-primary/10 hover:bg-primary/10 has-[:focus-visible]:bg-primary/10'

function Choice({
  label,
  value,
  options,
  onChange
}: {
  label: string
  value: string
  options: string[][]
  onChange: (value: string) => void
}): React.JSX.Element {
  return (
    <SettingsRow label={label} className="first:pt-0">
      <Select value={value} onValueChange={onChange}>
        <Hint label={label}>
          <span className="min-w-0 w-full">
            <SelectTrigger aria-label={label}>
              <SelectValue />
            </SelectTrigger>
          </span>
        </Hint>
        <SelectContent>
          {options.map(([v, title]) => (
            <SelectItem value={v} key={v}>
              {title}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingsRow>
  )
}

function RowActions({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div
      data-browser-row-actions=""
      className="flex shrink-0 items-center gap-0.5 rounded-lg bg-card p-0.5 shadow-sm [@media(hover:hover)]:absolute end-2 [@media(hover:hover)]:pointer-events-none [@media(hover:hover)]:opacity-0 group-hover/entry:pointer-events-auto group-hover/entry:opacity-100 group-data-[selected=true]/entry:pointer-events-auto group-data-[selected=true]/entry:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100 has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100"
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
  pressed,
  tooltip = label
}: {
  label: string
  icon: LucideIcon
  onClick?: () => void
  disabled?: boolean
  destructive?: boolean
  pressed?: boolean
  tooltip?: string | false
}): React.JSX.Element {
  const button = (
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
  )
  return tooltip ? <Hint label={tooltip}>{button}</Hint> : button
}

export function ConfirmPopover({
  title,
  description,
  cancelLabel,
  confirmLabel,
  disabled,
  children,
  details,
  onOpen,
  onConfirm
}: {
  title: string
  description: string
  cancelLabel: string
  confirmLabel: string
  disabled?: boolean
  children: React.ReactElement
  details?: React.ReactNode
  onOpen?: () => void
  onConfirm: () => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen && disabled) return
        if (nextOpen) onOpen?.()
        setOpen(nextOpen)
      }}
    >
      <Tooltip>
        <TooltipTrigger
          asChild
          onFocus={(event) => {
            if (!event.target.matches(':focus-visible')) event.preventDefault()
          }}
        >
          <PopoverTrigger asChild>{children}</PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>{title}</TooltipContent>
      </Tooltip>
      <PopoverPanel
        side="left"
        align="end"
        aria-label={title}
        bodyClassName="space-y-2.5"
        footer={
          <>
            <Button type="button" size="xs" variant="ghost" onClick={() => setOpen(false)}>
              {cancelLabel}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="destructive"
              onClick={() => {
                setOpen(false)
                onConfirm()
              }}
            >
              {confirmLabel}
            </Button>
          </>
        }
      >
        <div className="text-sm font-medium">{title}</div>
        <p className="text-sm leading-5 text-muted-foreground">{description}</p>
        {details}
      </PopoverPanel>
    </Popover>
  )
}

export default function BrowserPanel(): React.JSX.Element {
  const { t } = useTranslation()
  const formatDate = useDateTimeFormat()
  const hosted = !!document.documentElement.dataset.browserClient
  const [target] = useState(() => sessionStorage.getItem('browser-settings-target'))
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
  const apps = useMemo(() => groups(lib.applications), [lib.applications])
  const sites = useMemo(() => groups(lib.sites), [lib.sites])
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
    sessionStorage.removeItem('browser-settings-target')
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
        } catch {
          if (!stopped) setStatus((old) => ({ ...old, [item.id]: { tabs: [], error: 'failed' } }))
        }
      }
    })
    return () => {
      stopped = true
    }
  }, [visibleTargets, revision, busy, action])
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
      if (info.error) throw Error()
      tabs.push(info.tabs.map((title) => title.trim() || t('Open')).sort())
    }
    return tabs
  }
  const inspectionKey = (kind: 'clear' | 'cookies', targets: Target[]): string =>
    kind + ':' + targets.map((item) => (item.app ? 'app:' : 'site:') + item.id).join('|')
  const popoverInspections = useRef(new Map<string, Promise<string[][]>>())
  const capturePopoverInspection = (kind: 'clear' | 'cookies', targets: Target[]): void => {
    const key = inspectionKey(kind, targets)
    const pending = inspectTabs(targets).catch(() => {
      popoverInspections.current.delete(key)
      throw Error()
    })
    popoverInspections.current.set(key, pending)
  }
  const clearFromPopover = (kind: 'clear' | 'cookies', targets: Target[]): void => {
    void run(async () => {
      const key = inspectionKey(kind, targets)
      const tabs = await (popoverInspections.current.get(key) ?? inspectTabs(targets))
      popoverInspections.current.delete(key)
      await confirm({ kind, targets, tabs })
    })
  }
  const confirm = async (a: Action): Promise<void> => {
    if (a.kind === 'history') {
      if (!change({ history: [], closed: [] })) return
    } else if (a.kind === 'cache') {
      await inspection.current
      await clearBrowserCache(groups(readBrowserLibrary().applications).map((x) => x.id))
      notifyMaintenance('refresh')
    } else {
      const tabs = await inspectTabs(a.targets)
      if (JSON.stringify(tabs) !== JSON.stringify(a.tabs)) {
        ask({ ...a, tabs })
        return
      }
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
          if (a.kind === 'clear' && item.app)
            if (
              !updateBrowserLibrary((l) => ({
                ...l,
                applications: l.applications.filter((p) => p.applicationId !== item.id)
              }))
            )
              throw Error()
          select((old) => old.filter((id) => id !== item.id))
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
  const sectionAction: MenuAction | undefined =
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
        : tab === 'bookmarks'
          ? undefined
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
  const actions = sectionAction && (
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
          onOpen={() => capturePopoverInspection('clear', selectedApps)}
          onConfirm={() => clearFromPopover('clear', selectedApps)}
        >
          <Button
            variant="ghost"
            size="icon"
            disabled={busy}
            aria-label={t('Clear selected')}
            className="text-danger-000 hover:bg-danger-000/10 hover:text-danger-000"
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
    <div className="relative shrink-0">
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
        onChange={(e) => {
          search(e.target.value)
          setPage(0)
        }}
      />
    </div>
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
        className="@container flex h-full min-w-0 flex-col gap-5 p-4 sm:p-6"
        aria-busy={busy}
      >
        <div className="flex min-w-0 shrink-0 items-stretch gap-0.5 rounded-xl bg-muted/65 p-1">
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
                  ? 'flex-auto bg-background text-foreground shadow-sm hover:bg-background'
                  : 'flex-1 hover:bg-muted'
              )}
              disabled={busy}
              aria-pressed={id === tab}
              onClick={() => {
                setTab(id)
                setPage(0)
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
                    {/* Give the tooltip its own data-state so the switch retains its checked style. */}
                    <Hint label={t('Restore tabs on startup')}>
                      <span className="inline-flex">
                        <SettingsToggle
                          aria-label={t('Restore tabs on startup')}
                          enabled={lib.restore}
                          onToggle={() => change({ restore: !lib.restore })}
                        />
                      </span>
                    </Hint>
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
                          : '≈ ' + info.bytes.toLocaleString() + ' B',
                        info?.cookies !== undefined
                          ? t('Cookies: {{total}}', { total: info.cookies })
                          : undefined,
                        info?.tabs.length ? t('Open') : undefined,
                        info?.tabs.join(', '),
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
                              <ConfirmPopover
                                title={t('Clear cookies')}
                                description={t('This may sign you out.')}
                                cancelLabel={t('Cancel')}
                                confirmLabel={t('Clear cookies')}
                                disabled={busy}
                                details={placeSummary(item.pages[0], undefined, item.id)}
                                onOpen={() => capturePopoverInspection('cookies', [item])}
                                onConfirm={() => clearFromPopover('cookies', [item])}
                              >
                                <RowAction
                                  label={t('Clear cookies')}
                                  icon={Cookie}
                                  destructive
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
                              onOpen={() => capturePopoverInspection('clear', [item])}
                              onConfirm={() => clearFromPopover('clear', [item])}
                            >
                              <RowAction
                                destructive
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
            onCancel={() => ask(undefined)}
            onConfirm={() => {
              ask(undefined)
              void run(() => confirm(action))
            }}
          >
            <div className="max-h-56 overflow-auto [overflow-wrap:anywhere] text-sm">
              {action.targets.map((item, index) => (
                <div key={item.id}>
                  {item.pages.map((p) =>
                    placeSummary(p, undefined, item.app ? undefined : item.id)
                  )}
                  {action.tabs?.[index].join(', ')}
                </div>
              ))}
            </div>
          </ConfirmActionDialog>
        )}
      </div>
    </TooltipProvider>
  )
}
