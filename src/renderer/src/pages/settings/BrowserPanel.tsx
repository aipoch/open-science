import { useState, useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Globe2,
  History,
  SlidersHorizontal,
  Star,
  HardDrive,
  RotateCcw,
  Download,
  Upload,
  Trash2
} from 'lucide-react'
import { Button } from '@/components/ui/button'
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
import {
  browserBackup,
  backupBytes,
  type BrowserBackup,
  type BrowserDataResult,
  type BrowserDataRequest
} from '../../../../shared/browser-data'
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
  kind: 'clear' | 'restore' | 'cache' | 'cookies' | 'history'
  targets: Target[]
  backup?: BrowserBackup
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
    <SettingsRow label={label}>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger aria-label={label} className="max-w-60">
          <SelectValue />
        </SelectTrigger>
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
async function download(copy: BrowserBackup): Promise<void> {
  const data = new TextEncoder().encode(JSON.stringify(copy)).buffer
  await window.api.saveBlobFile({
    data,
    mimeType: 'application/json',
    suggestedName: 'browser-' + copy.app.slice(0, 12) + '.json'
  })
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
  const [undo, setUndo] = useState<BrowserBackup>()
  const [status, setStatus] = useState<Record<string, BrowserDataResult>>({})
  const [revision, refresh] = useState(0)
  const [unlinked, setUnlinked] = useState<string[]>([])
  const projects = useProjectStore((s) => s.projects)
  const picker = useRef<HTMLInputElement>(null)
  const destination = useRef<Target | null>(null)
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
  const backup = async (item: Target): Promise<void> => {
    const result = await browserData({ type: 'data', action: 'backup', app: item.id })
    if (!result.backup) throw Error()
    if (result.backup.excluded.length)
      setError(t('Unsupported records: {{items}}', { items: result.backup.excluded.join(', ') }))
    await download(result.backup)
  }
  const load = async (file: File, item: Target): Promise<void> => {
    const data =
      file.size <= backupBytes ? browserBackup.safeParse(JSON.parse(await file.text())) : undefined
    if (!data?.success || data.data.app !== item.id || data.data.excluded.length) {
      setError(t('Invalid, incomplete or incompatible backup.'))
      return
    }
    ask({ kind: 'restore', targets: [item], backup: data.data })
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
            a.kind === 'restore'
              ? { type: 'data', action: 'restore', app: item.id, backup: a.backup! }
              : a.kind === 'cookies'
                ? { type: 'data', action: 'cookies', site: item.id }
                : { type: 'data', action: 'clear', ...targetInput(item) }
          const result = await browserData(input)
          if (result?.backup) setUndo(result.backup)
          if (!result || result.error) throw Error()
          setStatus((old) => ({ ...old, [item.id]: result }))
          select((old) => old.filter((id) => id !== item.id))
          if (a.kind === 'clear' && unlinked.includes(item.id))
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
  const clear = t('Clear')
  const title =
    action?.kind === 'restore'
      ? t('Restore backup')
      : action?.kind === 'cache'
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
              'Affected pages will stop. Local storage and IndexedDB notes will be replaced or deleted. Original files and downloads are kept.'
            )
  const detail = (p: BrowserPlace): React.JSX.Element => (
    <div className="break-all text-xs text-muted-foreground">
      {[
        project(p),
        p.url ?? p.pagePath ?? (p.file?.source === 'local' ? p.file.path : undefined),
        p.file?.versionNumber ? 'v' + p.file.versionNumber : undefined,
        new Date(p.time).toLocaleString()
      ]
        .filter(Boolean)
        .join(' · ')}
    </div>
  )
  return (
    <div
      data-settings-anchor="browser.preferences"
      className="flex min-w-0 flex-col gap-5 p-5"
      aria-busy={busy}
    >
      <div className="flex flex-wrap gap-1">
        {tabs.map(([id, label, Icon]) => (
          <Button
            key={id}
            size="sm"
            variant={id === tab ? 'secondary' : 'ghost'}
            aria-pressed={id === tab}
            onClick={() => {
              setTab(id)
              search('')
              select([])
              setError('')
              setNotice('')
            }}
          >
            <Icon />
            {label}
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
        <SettingsSection title={t('Preferences')}>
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
            options={[80, 90, 100, 110, 125, 150].map((value) => [String(value), value + '%'])}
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
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => ask({ kind: 'cache', targets: [] })}
          >
            {t('Clear cache')}
          </Button>
        </SettingsSection>
      ) : (
        <>
          <Input
            type="search"
            placeholder={t('Search')}
            aria-label={t('Search')}
            value={query}
            onChange={(e) => search(e.target.value)}
          />
          {!targets ? (
            (tab === 'history' ? (['closed', 'history'] as const) : (['bookmarks'] as const)).map(
              (group) => {
                const list = lib[group].filter(matches)
                return (
                  <SettingsSection
                    key={group}
                    title={
                      group === 'closed'
                        ? t('Recently closed')
                        : group === 'history'
                          ? t('Browsing history')
                          : t('Bookmarks')
                    }
                    action={
                      group === 'history' ? (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => ask({ kind: 'history', targets: [] })}
                        >
                          {t('Clear browsing history')}
                        </Button>
                      ) : undefined
                    }
                  >
                    {!list.length && (
                      <div className="text-sm text-muted-foreground">{t('No results')}</div>
                    )}
                    {list.map((p) => (
                      <div key={p.key} className="flex min-w-0 items-center gap-2 border-b py-2">
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm">{p.title}</div>
                          {detail(p)}
                        </div>
                        <Button size="xs" variant="outline" onClick={() => reopen(p)}>
                          {t('Open')}
                        </Button>
                        <Button
                          size="xs"
                          aria-label={t('Remove')}
                          variant="ghost"
                          onClick={() => remove(group, p)}
                        >
                          <Trash2 />
                        </Button>
                      </div>
                    ))}
                  </SettingsSection>
                )
              }
            )
          ) : (
            <SettingsSection
              title={tab === 'sites' ? t('Website data') : t('HTML app data')}
              description={
                hosted
                  ? t(
                      'Page data is stored on the host. History, bookmarks and downloaded files stay on this device.'
                    )
                  : t('On this device')
              }
            >
              <div className="flex flex-wrap gap-2">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => refresh((v) => v + 1)}
                >
                  <RotateCcw />
                  {t('Refresh')}
                </Button>
                {tab === 'sites' ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => ask({ kind: 'cache', targets: [] })}
                  >
                    {t('Clear cache')}
                  </Button>
                ) : (
                  <>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void run(verifyLinks)}
                    >
                      {t('Find unavailable files')}
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy || !selected.length}
                      onClick={() =>
                        ask({ kind: 'clear', targets: apps.filter((x) => selected.includes(x.id)) })
                      }
                    >
                      {t('Clear selected')}
                    </Button>
                  </>
                )}
              </div>
              {tab === 'applications' && (
                <p className="text-xs text-muted-foreground">
                  {t(
                    'Backups include local storage and portable IndexedDB records. Cookies are excluded. Keep backups private.'
                  )}
                </p>
              )}
              <input
                type="file"
                accept=".json"
                hidden
                ref={picker}
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  e.target.value = ''
                  if (file && destination.current) void run(() => load(file, destination.current!))
                }}
              />
              {!targets.some((x) => x.pages.some(matches)) && (
                <p className="text-sm text-muted-foreground">{t('No results')}</p>
              )}
              {[...targets]
                .sort((a, b) => Number(b.id === target) - Number(a.id === target))
                .filter((x) => x.pages.some(matches))
                .map((item) => {
                  const info = status[item.id]
                  const active = selected.includes(item.id)
                  return (
                    <div
                      key={item.id}
                      data-current-browser-page={target === item.id}
                      className="min-w-0 space-y-2 rounded-lg border p-3 data-[current-browser-page=true]:border-primary"
                    >
                      {item.pages.map((p) => (
                        <div key={p.key} className="min-w-0">
                          <div className="break-all text-sm font-medium">{p.title}</div>
                          {detail(p)}
                        </div>
                      ))}
                      <p className="break-words text-xs text-muted-foreground">
                        {[
                          info?.bytes === undefined
                            ? t('Unknown')
                            : '≈ ' + info.bytes.toLocaleString() + ' B',
                          info?.cookies === undefined
                            ? ''
                            : t('Cookies: {{total}}', { total: info.cookies }),
                          info?.tabs.length ? t('Open') + ' · ' + info.tabs.join(', ') : '',
                          unlinked.includes(item.id) ? t('File unavailable') : '',
                          info?.error ? failed : ''
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </p>
                      <div className="flex flex-wrap items-center gap-1">
                        {item.app ? (
                          <>
                            <Button
                              size="xs"
                              variant={active ? 'secondary' : 'ghost'}
                              aria-pressed={active}
                              onClick={() =>
                                select((old) =>
                                  active ? old.filter((k) => k !== item.id) : [...old, item.id]
                                )
                              }
                            >
                              {active ? t('Selected') : t('Select')}
                            </Button>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busy}
                              onClick={() => void run(() => backup(item))}
                            >
                              <Download />
                              {t('Back up')}
                            </Button>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busy}
                              onClick={() => {
                                destination.current = item
                                picker.current?.click()
                              }}
                            >
                              <Upload />
                              {t('Restore backup')}
                            </Button>
                            {undo?.app === item.id && (
                              <>
                                <Button
                                  size="xs"
                                  variant="outline"
                                  disabled={busy}
                                  onClick={() =>
                                    ask({ kind: 'restore', targets: [item], backup: undo })
                                  }
                                >
                                  {t('Undo')}
                                </Button>
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  onClick={() => void run(() => download(undo))}
                                >
                                  {t('Save previous copy')}
                                </Button>
                              </>
                            )}
                          </>
                        ) : (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onClick={() => ask({ kind: 'cookies', targets: [item] })}
                          >
                            {t('Clear cookies')}
                          </Button>
                        )}
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={() => ask({ kind: 'clear', targets: [item] })}
                        >
                          <Trash2 />
                          {clear}
                        </Button>
                      </div>
                    </div>
                  )
                })}
            </SettingsSection>
          )}
        </>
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
                {item.pages.map((p) => (
                  <div key={p.key}>
                    {p.title}
                    {detail(p)}
                  </div>
                ))}
                {status[item.id]?.tabs.join(', ')}
              </div>
            ))}
            {action.backup && (
              <p>
                {t('Replace existing data? You can undo this while settings stay open.')}{' '}
                {action.backup.local
                  .map(([key]) => key)
                  .concat(action.backup.databases.map((db) => db.name))
                  .join(', ')}
              </p>
            )}
          </div>
        </ConfirmActionDialog>
      )}
    </div>
  )
}
