import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Check, ChevronDown, SlidersHorizontal } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import {
  SplitButton,
  SplitButtonGroup,
  SplitButtonPrimary,
  SplitButtonTrigger
} from '@/components/ui/split-button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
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
import { ErrorNotice } from '@/components/error-notice'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { readWithDeadline } from '@/lib/read-with-deadline'
import { formatGatewayAuditAddress } from '../../../../shared/notebook-network-audit'
import type {
  NotebookNetworkAuditPage,
  NotebookNetworkAuditQuery,
  NotebookNetworkAuditRecord
} from '../../../../shared/notebook-network-audit'

const fieldClass = 'w-44 max-w-full'
const retentionPresets = [7, 15, 30, 90, 180, 365]

function localMinute(date: Date): string {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

function lastSevenDays(): { from: string; to: string } {
  const end = new Date()
  const start = new Date(end)
  start.setDate(start.getDate() - 6)
  start.setHours(0, 0, 0, 0)
  end.setHours(23, 59, 0, 0)
  return { from: localMinute(start), to: localMinute(end) }
}

function queryRange({ from, to }: { from: string; to: string }): NotebookNetworkAuditQuery {
  return {
    ...(from && { from: new Date(from).getTime() }),
    ...(to && { to: new Date(to).getTime() + 59_999 })
  }
}

type FilterKey = 'source' | 'mode' | 'decision' | 'outcome'
type FilterMenuProps = {
  label: string
  choices: Record<string, string>
  value: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onSelect: (value: string) => void
}

function FilterMenu({
  label,
  choices,
  value,
  open,
  onOpenChange,
  onSelect
}: FilterMenuProps): React.JSX.Element {
  const trigger = useRef<HTMLButtonElement>(null)
  const valueId = useId()
  return (
    <DropdownMenu modal={false} open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button
          ref={trigger}
          variant="outline"
          className="w-full justify-between font-normal"
          aria-label={label}
          aria-describedby={valueId}
        >
          <span id={valueId} className="truncate">
            {choices[value]}
          </span>
          <ChevronDown aria-hidden="true" className="opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="w-[var(--radix-dropdown-menu-trigger-width)]"
        onFocusOutside={(event) => {
          if (event.target === trigger.current) event.preventDefault()
        }}
        onKeyDownCapture={(event) => {
          // Resume normal form tab order from the trigger instead of trapping Tab inside the menu.
          if (event.key !== 'Tab') return
          event.stopPropagation()
          trigger.current?.focus()
          onOpenChange(false)
        }}
        onCloseAutoFocus={(event) => {
          // A newly focused sibling owns focus after a switch or Tab.
          const focused = document.activeElement
          if (focused && focused !== document.body && focused !== trigger.current)
            event.preventDefault()
        }}
      >
        {Object.entries(choices).map(([key, text]) => (
          <DropdownMenuItem
            key={key}
            role="menuitemradio"
            aria-checked={key === value}
            onSelect={() => onSelect(key)}
          >
            <span className="flex-1">{text}</span>
            {key === value && <Check aria-hidden="true" className="size-4" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function NetworkLogContent(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const [page, setPage] = useState<NotebookNetworkAuditPage>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState<string>()
  const [filters, setFilters] = useState<NotebookNetworkAuditQuery>({})
  const [openFilter, setOpenFilter] = useState<FilterKey | null>(null)
  const [range, setRange] = useState(lastSevenDays)
  const [advanced, setAdvanced] = useState(false)
  const [days, setDays] = useState('90'),
    [saving, setSaving] = useState(false)
  const mounted = useRef(true),
    sequence = useRef(0),
    applied = useRef<NotebookNetworkAuditQuery>(queryRange(range)),
    form = useRef<HTMLFormElement>(null)
  const load = useCallback(
    async (query: NotebookNetworkAuditQuery, append = false) => {
      const id = ++sequence.current
      setBusy(true)
      setError(undefined)
      try {
        const result = await readWithDeadline(
          () => window.api.network.queryNotebookLogs(query),
          30_000
        )
        if (!mounted.current || sequence.current !== id) return
        setPage((previous) => ({
          ...result,
          records: append ? [...(previous?.records ?? []), ...result.records] : result.records
        }))
        if (!append) {
          applied.current = query
          setDays(String(result.retentionDays))
        }
      } catch {
        if (mounted.current && sequence.current === id) setError(t('Could not load network logs.'))
      } finally {
        if (mounted.current && sequence.current === id) setBusy(false)
      }
    },
    [t]
  )
  useEffect(() => {
    mounted.current = true
    void load(applied.current)
    return () => {
      mounted.current = false
    }
  }, [load])
  const updateRetention = async (value: string): Promise<void> => {
    if (!page || saving) return
    const next = Number(value)
    const previous = page.retentionDays
    setDays(value)
    if (!Number.isInteger(next) || next < 1 || next > 3650 || next === previous) return
    setSaving(true)
    setError(undefined)
    try {
      const retained = await window.api.network.setNotebookLogRetention(next)
      if (mounted.current) {
        setPage((current) => (current ? { ...current, retentionDays: retained } : current))
        setDays(String(retained))
      }
    } catch {
      if (mounted.current) {
        setDays(String(previous))
        setError(t('Could not save network log retention.'))
      }
    } finally {
      if (mounted.current) setSaving(false)
    }
  }
  const sources = { gateway: t('Sandbox gateway'), connector: t('Connector') }
  const outcomes = {
    connected: t('Connected'),
    completed: t('Completed'),
    failed: t('Failed'),
    cancelled: t('Cancelled'),
    timeout: t('Timed out')
  }
  const labels = { allowed: t('Allowed'), blocked: t('Blocked'), ...outcomes }
  const filterProps = (key: FilterKey): Omit<FilterMenuProps, 'label' | 'choices'> => ({
    open: openFilter === key,
    value: filters[key] ?? 'all',
    onOpenChange: (open) =>
      setOpenFilter((current) => (open ? key : current === key ? null : current)),
    onSelect: (value) =>
      setFilters((current) => ({ ...current, [key]: value === 'all' ? undefined : value }))
  })
  const resultText = (record: NotebookNetworkAuditRecord): string => {
    const value =
      record.data.source === 'connector'
        ? record.data.outcome
        : (record.data.outcome ?? record.data.decision)
    return value ? labels[value] : t('Unknown')
  }
  const field = (
    key: 'address' | 'projectId' | 'sessionId' | 'notebookRunId',
    label: string
  ): React.JSX.Element => (
    <Input
      className={fieldClass}
      aria-label={label}
      placeholder={label}
      value={filters[key] ?? ''}
      onChange={(e) => setFilters({ ...filters, [key]: e.target.value })}
    />
  )
  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col gap-4">
        <form
          ref={form}
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault()
            void load({ ...filters, ...queryRange(range) })
          }}
        >
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
            <FilterMenu
              {...filterProps('source')}
              label={t('Log source')}
              choices={{ all: t('All sources'), ...sources }}
            />
            <FilterMenu
              {...filterProps('mode')}
              label={t('Network mode')}
              choices={{ all: t('All modes'), relaxed: t('Relaxed'), strict: t('Strict') }}
            />
            <FilterMenu
              {...filterProps('decision')}
              label={t('Decision')}
              choices={{
                all: t('All decisions'),
                allowed: labels.allowed,
                blocked: labels.blocked
              }}
            />
            <FilterMenu
              {...filterProps('outcome')}
              label={t('Result')}
              choices={{ all: t('All results'), ...outcomes }}
            />
          </div>
          {advanced ? (
            <div id="network-log-advanced" className="space-y-3">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                {field('address', t('Address'))}
                {field('sessionId', t('Session ID'))}
                {field('projectId', t('Project ID'))}
                {field('notebookRunId', t('Notebook run ID'))}
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="min-w-0 space-y-1">
                  <label htmlFor="network-log-from" className="text-xs">
                    {t('From')}
                  </label>
                  <Input
                    id="network-log-from"
                    className="h-8 w-full"
                    type="datetime-local"
                    value={range.from}
                    onChange={(e) => setRange({ ...range, from: e.target.value })}
                  />
                </div>
                <div className="min-w-0 space-y-1">
                  <label htmlFor="network-log-to" className="text-xs">
                    {t('To')}
                  </label>
                  <Input
                    id="network-log-to"
                    className="h-8 w-full"
                    type="datetime-local"
                    min={range.from || undefined}
                    value={range.to}
                    onChange={(e) => setRange({ ...range, to: e.target.value })}
                  />
                </div>
              </div>
            </div>
          ) : null}
          {/* Keep search and advanced controls connected on one right-aligned action row. */}
          <div className="flex justify-end">
            <SplitButton
              kind="popover"
              open={advanced}
              onOpenChange={(next) => {
                if (!next && form.current && !form.current.reportValidity()) return
                setAdvanced(next)
              }}
              busy={busy}
            >
              <SplitButtonGroup>
                <SplitButtonPrimary type="submit" size="sm" className="h-8 w-24">
                  {busy ? t('Loading…') : t('Search')}
                </SplitButtonPrimary>
                <SplitButtonTrigger
                  size="icon-sm"
                  variant="default"
                  className="h-8 w-9 aria-pressed:bg-emerald-950 aria-pressed:text-white aria-pressed:hover:bg-emerald-950"
                  aria-label={t('Advanced options')}
                  aria-controls="network-log-advanced"
                  aria-pressed={advanced}
                  title={t('Advanced options')}
                >
                  <SlidersHorizontal
                    aria-hidden="true"
                    style={{ transform: 'none', transition: 'none' }}
                  />
                </SplitButtonTrigger>
              </SplitButtonGroup>
            </SplitButton>
          </div>
        </form>
        {error ? <ErrorNotice inline title={error} /> : null}
        {page?.warnings.length ? (
          <ErrorNotice
            inline
            title={t('Network logs may be incomplete.')}
            description={t(
              'Some records could not be written or read, or expired files could not be cleaned up.'
            )}
          />
        ) : null}
        <div aria-busy={busy} className="min-h-24 min-w-0 flex-1 overflow-auto rounded-lg">
          <TooltipProvider delayDuration={300}>
            <table className="min-w-[60rem] w-full border-collapse text-left text-xs">
              <thead className="sticky top-0 z-10 bg-muted">
                <tr>
                  {[
                    t('Time'),
                    t('Log source'),
                    t('Network mode'),
                    t('Target'),
                    t('Project ID'),
                    t('Session ID'),
                    t('Notebook run ID'),
                    t('Result')
                  ].map((label) => (
                    <th key={label} className="p-2 font-medium">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {page?.records.map((record) => (
                  <tr
                    key={record.data.eventId}
                    className="align-top odd:bg-muted/35 even:bg-muted/65"
                  >
                    <td className="whitespace-nowrap p-2">
                      {new Date(record.t).toLocaleString(i18n.language)}
                    </td>
                    <td className="p-2">
                      <span
                        className={`inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-[0.7rem] font-medium ${
                          record.data.source === 'connector'
                            ? 'bg-status-success-surface text-status-success-foreground'
                            : 'bg-status-info-surface text-status-info-foreground'
                        }`}
                      >
                        {sources[record.data.source ?? 'gateway']}
                      </span>
                    </td>
                    <td className="p-2">
                      {record.data.mode ? (
                        <span
                          className={`inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-[0.7rem] font-medium ${
                            record.data.mode === 'strict'
                              ? 'notebook-network-strict'
                              : 'notebook-network-relaxed'
                          }`}
                        >
                          {record.data.mode === 'strict' ? t('Strict') : t('Relaxed')}
                        </span>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="max-w-64 p-2">
                      {record.data.source === 'connector' && (
                        <>
                          <div className="break-all">{record.data.connector}</div>
                          <div className="break-all text-muted-foreground">{record.data.tool}</div>
                        </>
                      )}
                      {(record.data.source === 'connector'
                        ? (record.data.httpAddresses ?? [])
                        : [formatGatewayAuditAddress(record.data)]
                      ).map((address, i) => (
                        <Tooltip key={i}>
                          <TooltipTrigger asChild>
                            <span className="block max-w-64 cursor-help truncate" tabIndex={0}>
                              {address}
                            </span>
                          </TooltipTrigger>
                          <TooltipContent className="max-w-96 break-all">{address}</TooltipContent>
                        </Tooltip>
                      ))}
                      {record.data.source === 'connector' && record.data.httpAddressesOmitted ? (
                        <div className="text-muted-foreground">
                          {t('{{count}} HTTP addresses omitted', {
                            count: record.data.httpAddressesOmitted,
                            defaultValue_one: '{{count}} HTTP address omitted'
                          })}
                        </div>
                      ) : null}
                    </td>
                    <td className="max-w-40 p-2">
                      <div className="break-all">{record.data.projectId}</div>
                      <div className="mt-0.5 break-words text-muted-foreground">
                        {record.data.projectName || '—'}
                      </div>
                    </td>
                    <td className="max-w-40 p-2">
                      <div className="break-all">{record.data.sessionId}</div>
                      <div className="mt-0.5 break-words text-muted-foreground">
                        {record.data.sessionName || '—'}
                      </div>
                    </td>
                    <td className="max-w-32 break-all p-2">{record.data.notebookRunId ?? '—'}</td>
                    <td className="p-2">{resultText(record)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TooltipProvider>
          {!busy && page && !page.cursor && !page.records.length ? (
            <p className="p-4 text-sm text-muted-foreground">{t('No matching network records.')}</p>
          ) : null}
        </div>
        <div className="sticky bottom-0 z-20 flex shrink-0 items-center justify-end gap-3">
          <div className="ms-auto flex items-center gap-3">
            <label htmlFor="network-log-days" className="text-xs text-muted-foreground">
              {t('Retention days')}
            </label>
            <Select
              value={days}
              onValueChange={(value) => void updateRetention(value)}
              disabled={!page || saving}
            >
              <SelectTrigger
                id="network-log-days"
                className={fieldClass}
                aria-label={t('Retention days')}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Array.from(new Set([...retentionPresets, page?.retentionDays ?? 90]))
                  .sort((a, b) => a - b)
                  .map((value) => (
                    <SelectItem key={value} value={String(value)}>
                      {value}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
          </div>
          {page?.cursor ? (
            <Button
              className="ms-auto"
              variant="outline"
              disabled={busy}
              onClick={() => void load({ ...applied.current, cursor: page.cursor }, true)}
            >
              {t('Load more')}
            </Button>
          ) : null}
        </div>
      </div>
    </>
  )
}

export function NotebookNetworkLogs(): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div className="flex h-full flex-col gap-4 p-5">
      <div>
        <h1 className="text-lg font-medium">{t('Notebook network logs')}</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('Notebook gateway connections and connector calls, with their source and result.')}
        </p>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('Every 3 days, logs older than the configured retention period are deleted.')}
        </p>
      </div>
      <NetworkLogContent />
    </div>
  )
}
