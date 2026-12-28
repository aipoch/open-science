import { Check, ChevronDown, Plus, RefreshCw, X } from 'lucide-react'
import { RadioGroup } from 'radix-ui'
import { useId, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import * as Dialog from '@/components/ui/dialog'
import {
  dialogCloseButtonClassName,
  dialogFooterClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import { cn } from '@/lib/utils'
import { PROVIDER_MODEL_LIMIT } from '../../../../shared/configured-provider-model'
import { SettingsSearchInput } from './SettingsSearchInput'

type Props = {
  gatewayName: string
  baseUrl: string
  ids: readonly string[]
  configured: readonly string[]
  additions: readonly string[]
  disabled?: boolean
  refreshing: boolean
  error?: string
  triggerRef: RefObject<HTMLButtonElement | null>
  onRefresh?: () => void
  onChange: (ids: string[]) => void
  onClose: () => void
}

type Filter = 'all' | 'available' | 'added'

// Compute ranges on the full ID so a query can span the namespace separator.
function modelLabel(id: string, terms: string[], locked = false): React.JSX.Element {
  const split = id.lastIndexOf('/') + 1
  const text = id.toLowerCase()
  const matched = new Uint8Array(id.length)
  for (const term of terms) {
    for (let i = text.indexOf(term); i !== -1; i = text.indexOf(term, i + 1)) {
      matched.fill(1, i, i + term.length)
    }
  }
  const parts: React.ReactNode[] = []
  for (let start = 0; start < id.length;) {
    let end = start + 1
    while (end < id.length && end !== split && matched[end] === matched[start]) end++
    const part = id.slice(start, end)
    parts.push(
      matched[start] ? (
        <mark key={start} className="rounded-sm bg-primary/15 font-semibold text-primary">
          {part}
        </mark>
      ) : start < split || locked ? (
        <span key={start} className="font-normal text-muted-foreground">
          {part}
        </span>
      ) : (
        part
      )
    )
    start = end
  }
  return (
    <span className="min-w-0 flex-1 text-left font-mono text-[13px] font-medium text-foreground [overflow-wrap:anywhere]">
      {parts}
    </span>
  )
}

function ConfiguredModels({
  ids,
  terms,
  collapsible
}: {
  ids: string[]
  terms: string[]
  collapsible: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const listId = useId()
  const [expanded, setExpanded] = useState(terms.length > 0)
  return (
    <>
      {collapsible && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={expanded}
          aria-controls={listId}
          className="my-1 w-full justify-start gap-2 text-xs text-muted-foreground transition-none aria-expanded:bg-transparent hover:aria-expanded:bg-muted"
          onClick={() => setExpanded(!expanded)}
        >
          <ChevronDown aria-hidden="true" className={cn('size-3.5', !expanded && '-rotate-90')} />
          {t('Already in gateway')} · {ids.length}
          <span className="h-px flex-1 bg-border" />
        </Button>
      )}
      <div id={listId} hidden={collapsible && !expanded}>
        {(!collapsible || expanded) &&
          ids.map((id) => (
            <div key={id} className="flex min-h-11 items-center gap-3 px-3 py-2 text-sm">
              {modelLabel(id, terms, true)}
              <Badge variant="secondary" className="h-6 bg-muted/70 text-muted-foreground">
                {t('Configured')}
              </Badge>
            </div>
          ))}
      </div>
    </>
  )
}

function ModelAction({ selected }: { selected: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  if (!selected)
    return (
      <Badge
        variant="outline"
        className="h-6 gap-1 bg-card text-muted-foreground transition-none group-hover/button:border-primary/60 group-hover/button:text-primary group-focus-visible/button:border-primary/60 group-focus-visible/button:text-primary"
      >
        <Plus aria-hidden="true" />
        {t('Add')}
      </Badge>
    )
  return (
    <Badge className="grid h-6 bg-primary/10 text-primary transition-none group-hover/button:bg-destructive/10 group-hover/button:text-destructive">
      <span className="col-start-1 row-start-1 inline-flex items-center justify-center gap-1 group-hover/button:invisible">
        <Check aria-hidden="true" className="size-3" />
        {t('Selected', { context: 'inUse' })}
      </span>
      <span className="invisible col-start-1 row-start-1 inline-flex items-center justify-center gap-1 group-hover/button:visible">
        <X aria-hidden="true" className="size-3" />
        {t('Remove')}
      </span>
    </Badge>
  )
}

export function GatewayModelCandidates({
  gatewayName,
  baseUrl,
  ids,
  configured,
  additions,
  disabled,
  refreshing,
  error,
  triggerRef,
  onRefresh,
  onChange,
  onClose
}: Props): React.JSX.Element {
  const { t } = useTranslation()
  const searchId = useId()
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const url = new URL(baseUrl)
  const address = url.host + url.pathname.replace(/\/+$/, '')
  const subtitle = [gatewayName.trim(), address].filter(Boolean).join(' · ')
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  const existing = new Set(configured)
  const selected = new Set(additions)
  const full = configured.length + additions.length >= PROVIDER_MODEL_LIMIT
  // A refresh may drop a pending model. Keep it reachable until the user undoes the addition.
  const candidates = [...new Set([...ids, ...additions])]
  const matches = candidates.filter((id) => {
    const text = id.toLowerCase()
    return terms.every((term) => text.includes(term))
  })
  const locked = matches.filter((id) => existing.has(id))
  const available = matches.filter((id) => !existing.has(id))
  const addedCount = locked.length + available.filter((id) => selected.has(id)).length
  const filters = [
    ['all', t('All'), matches.length],
    ['available', t('Not added'), matches.length - addedCount],
    ['added', t('Already added'), addedCount]
  ] as const
  const visible = available.filter(
    (id) => filter === 'all' || selected.has(id) === (filter === 'added')
  )
  const showConfigured = filter !== 'available' && locked.length > 0
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={dialogOverlayClassName} />
        <Dialog.Content
          className={dialogPanelClassName(
            'flex w-[min(620px,calc(100vw-2rem))] flex-col overflow-hidden p-0'
          )}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            document.getElementById(searchId)?.focus({ preventScroll: true })
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            triggerRef.current?.focus({ preventScroll: true })
          }}
        >
          <header className={dialogHeaderClassName}>
            <div className="min-w-0">
              <Dialog.Title className={dialogTitleClassName}>
                {t('Select gateway models')}
              </Dialog.Title>
              <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                <span
                  aria-hidden="true"
                  className={cn(
                    'size-1.5 shrink-0 rounded-full',
                    refreshing ? 'bg-muted-foreground/50' : error ? 'bg-destructive' : 'bg-primary'
                  )}
                />
                <span className="truncate" title={subtitle}>
                  {subtitle}
                </span>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                disabled={disabled}
                aria-busy={refreshing}
                aria-label={t('Refresh model list')}
                title={t('Refresh model list')}
                onClick={onRefresh}
              >
                <RefreshCw
                  aria-hidden="true"
                  className={cn(refreshing && 'animate-spin motion-reduce:animate-none')}
                />
              </Button>
              <Dialog.Close asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className={dialogCloseButtonClassName}
                  aria-label={t('Close')}
                >
                  <X aria-hidden="true" />
                </Button>
              </Dialog.Close>
            </div>
          </header>
          <div className="shrink-0 space-y-3 px-5 pt-4 pb-2">
            {error && !refreshing && (
              <Alert
                level="warning"
                variant="inline"
                role="alert"
                title={t('Model refresh failed. The previous list is kept.')}
                description={error}
              />
            )}
            <SettingsSearchInput
              id={searchId}
              showLocalShortcut
              className="h-9"
              aria-label={t('Search models')}
              placeholder={t('Search models')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.preventDefault()
              }}
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <RadioGroup.Root
                aria-label={t('Models')}
                value={filter}
                onValueChange={(value) => setFilter(value as Filter)}
                orientation="horizontal"
                className="inline-flex flex-wrap gap-0.5 rounded-lg border border-border/60 bg-muted/70 p-0.5"
              >
                {filters.map(([key, label, count]) => (
                  <RadioGroup.Item
                    key={key}
                    value={key}
                    className="inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:keyboard-focus data-[state=checked]:bg-card data-[state=checked]:text-foreground data-[state=checked]:shadow-sm"
                  >
                    {label}
                    <span className="text-muted-foreground tabular-nums">{count}</span>
                  </RadioGroup.Item>
                ))}
              </RadioGroup.Root>
              <span role="status" className="text-xs text-muted-foreground tabular-nums">
                {refreshing
                  ? t('Refreshing…')
                  : terms.length
                    ? t('Matches {{matched}} / {{total}}', {
                        matched: matches.length,
                        total: candidates.length
                      })
                    : null}
              </span>
            </div>
          </div>
          <div
            key={JSON.stringify([filter, query])}
            aria-busy={refreshing}
            className="h-[416px] min-h-0 space-y-0.5 overflow-y-auto overscroll-contain px-3.5 pt-1 pb-3"
          >
            {visible.map((id) => {
              const checked = selected.has(id)
              return (
                <Button
                  key={id}
                  type="button"
                  variant="ghost"
                  aria-pressed={checked}
                  aria-label={`${checked ? t('Remove model') : t('Add model')} · ${id}`}
                  className={cn(
                    'h-auto min-h-11 w-full justify-between gap-3 px-3 py-2 whitespace-normal transition-none',
                    checked &&
                      'border-primary/20 bg-primary/[0.06] hover:bg-primary/[0.06] dark:hover:bg-primary/[0.06]'
                  )}
                  disabled={disabled || (!checked && full)}
                  onClick={() =>
                    onChange(checked ? additions.filter((item) => item !== id) : [...additions, id])
                  }
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'size-1.5 shrink-0 rounded-full',
                      checked ? 'bg-primary' : 'bg-muted-foreground/30'
                    )}
                  />
                  {modelLabel(id, terms)}
                  <ModelAction selected={checked} />
                </Button>
              )
            })}
            {showConfigured && (
              <ConfiguredModels ids={locked} terms={terms} collapsible={filter === 'all'} />
            )}
            {!visible.length && !showConfigured && !refreshing && !error && (
              <p className="py-10 text-center text-sm text-muted-foreground">
                {t('No results found')}
              </p>
            )}
          </div>
          <footer
            className={cn(
              dialogFooterClassName,
              'flex-nowrap items-center justify-between bg-muted/35'
            )}
          >
            <Dialog.Description asChild>
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                {additions.length > 0 && (
                  <Badge className="h-6 bg-primary/10 text-primary tabular-nums" role="status">
                    {t('+{{count}} models pending', {
                      count: additions.length,
                      defaultValue_one: '+{{count}} model pending'
                    })}
                  </Badge>
                )}
                {t('Save the form to apply changes.')}
              </div>
            </Dialog.Description>
            <Dialog.Close asChild>
              <Button type="button" className="min-w-20">
                {t('Finish')}
              </Button>
            </Dialog.Close>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
