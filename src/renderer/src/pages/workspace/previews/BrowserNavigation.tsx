import { copyText } from '@/lib/clipboard'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  RotateCw,
  X,
  Globe2,
  CornerUpLeft,
  Ellipsis,
  Star,
  Search,
  ZoomIn,
  ZoomOut,
  Maximize,
  ExternalLink,
  Copy,
  FileCode2,
  History,
  SquareArrowOutUpRight,
  Database,
  Settings2
} from 'lucide-react'
import { useSettingsStore } from '@/stores/settings-store'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Popover, PopoverAnchor, PopoverPanel } from '@/components/ui/popover'
import { Input } from '@/components/ui/input'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
  DropdownMenuSeparator
} from '@/components/ui/dropdown-menu'
import { Alert } from '@/components/ui/alert'
import {
  browserLocation,
  subscribeBrowserLibrary,
  readBrowserLibrary,
  openPlace,
  updateBrowserLibrary,
  type BrowserPlace
} from './browser-library'

export type BrowserStep = { label: string; engine: 'web' | 'file'; index: number }
type Step = BrowserStep
type Props = {
  address: string
  url?: string
  original?: string
  travel: (step: Step) => void
  back: Step[]
  forward: Step[]
  loading: boolean
  blank: boolean
  projectId?: string
  reopen: (item: NonNullable<ReturnType<typeof openPlace>>) => void
  applicationId?: string
  place?: BrowserPlace
  navigate: (url: string) => void
  home: () => void
  refresh: () => void
  find: () => void
  duplicate: () => void
  clear?: () => void
  zoom: number
  scale: (zoom: number) => void
  addResources?: (folder: boolean) => void
  fullscreen: () => void
  close?: () => void
  title: string
  children?: ReactNode
}

export function BrowserNavigation(props: Props): React.JSX.Element {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<string>()
  const [invalid, setInvalid] = useState(false)
  const [message, setMessage] = useState<string>()
  const [library, setLibrary] = useState(readBrowserLibrary)
  const [list, setList] = useState<string>()
  const [selected, select] = useState(-1)
  const optionsId = useId()
  const hold = useRef<number | undefined>(undefined)
  const held = useRef(false)
  const addressRef = useRef<HTMLInputElement>(null)
  const place = props.place
  const recent = library.closed.find((p) => p.projectId === props.projectId && (p.url || p.file))
  const bookmarked = place && library.bookmarks.some((p) => p.key === place.key)
  useEffect(() => {
    const stop = subscribeBrowserLibrary(setLibrary)
    return () => {
      window.clearTimeout(hold.current)
      stop()
    }
  }, [])
  useEffect(() => {
    if (props.blank) addressRef.current?.focus()
  }, [props.blank])
  const reset = (): void => {
    setList(undefined)
    select(-1)
    setDraft(undefined)
    setInvalid(false)
  }
  const navigate = (url: string): void => {
    reset()
    addressRef.current?.blur()
    props.navigate(url)
  }
  const matches: BrowserPlace[] = []
  if (draft !== undefined) {
    const seen = new Set<string>()
    const query = (draft === props.address ? '' : draft).toLowerCase()
    for (const group of [library.bookmarks, library.history]) {
      for (const place of group) {
        if (
          !place.url ||
          (place.projectId && place.projectId !== props.projectId) ||
          seen.has(place.key)
        )
          continue
        seen.add(place.key)
        if ((place.title + ' ' + place.url).toLowerCase().includes(query)) matches.push(place)
        if (matches.length === 6) break
      }
      if (matches.length === 6) break
    }
  }
  const icon = 'size-7 shrink-0 text-text-100'
  const historyItems = (steps: Step[]): ReactNode =>
    steps.map((step) => (
      <DropdownMenuItem key={step.engine + step.index} onSelect={() => props.travel(step)}>
        <span className="truncate">{step.label}</span>
      </DropdownMenuItem>
    ))
  const direction = (steps: Step[], label: string, arrow: ReactNode): React.JSX.Element => (
    <DropdownMenu open={list === label} onOpenChange={(open) => setList(open ? label : undefined)}>
      <DropdownMenuTrigger asChild>
        <Button
          size="icon"
          variant="ghost"
          className={icon}
          disabled={!steps.length}
          aria-label={label}
          title={label}
          onPointerDown={(e) => {
            e.preventDefault()
            held.current = false
            if (!e.button)
              hold.current = window.setTimeout(() => {
                held.current = true
                setList(label)
              }, 500)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              if (steps[0]) props.travel(steps[0])
            }
          }}
          onPointerUp={() => window.clearTimeout(hold.current)}
          onPointerLeave={() => window.clearTimeout(hold.current)}
          onPointerCancel={() => window.clearTimeout(hold.current)}
          onContextMenu={(e) => {
            e.preventDefault()
            e.stopPropagation()
            setList(label)
          }}
          onClick={() => {
            if (!held.current && steps[0]) props.travel(steps[0])
            held.current = false
          }}
        >
          {arrow}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" data-preview-escape-boundary className="max-h-64 max-w-sm">
        {historyItems(steps)}
      </DropdownMenuContent>
    </DropdownMenu>
  )
  return (
    <>
      <div
        role="group"
        aria-label={t('Navigation')}
        data-browser-navigation=""
        className="relative flex h-10 min-w-0 shrink-0 items-center gap-0.5 border-b border-border-300 bg-bg-000 px-1.5 @container"
      >
        {direction(props.back, t('Back'), <ArrowLeft />)}
        {direction(props.forward, t('Forward'), <ArrowRight />)}
        <Button
          variant="ghost"
          size="icon"
          className={icon}
          disabled={props.blank}
          aria-label={props.loading ? t('Stop') : t('Reload')}
          onClick={props.refresh}
        >
          {props.loading ? <X /> : <RotateCw />}
        </Button>
        <Popover
          open={!!matches.length}
          onOpenChange={(open) => {
            if (!open) reset()
          }}
        >
          <PopoverAnchor asChild>
            <div className="mx-1 flex h-7 min-w-0 flex-1 items-center gap-1 rounded-lg bg-bg-100 px-1 focus-within:ring-1 focus-within:ring-primary">
              {props.url || props.blank ? (
                <Globe2 className="ml-1 hidden size-3.5 shrink-0 text-text-300 @[370px]:block" />
              ) : (
                <FileCode2 className="ml-1 hidden size-3.5 shrink-0 text-text-300 @[370px]:block" />
              )}
              <Input
                ref={addressRef}
                className="h-6 min-w-0 flex-1 truncate border-0 bg-transparent px-1 text-xs shadow-none focus-visible:ring-0"
                aria-label={t('URL')}
                autoComplete="off"
                aria-autocomplete="list"
                aria-controls={matches.length ? optionsId : undefined}
                aria-activedescendant={matches[selected] ? optionsId + '-' + selected : undefined}
                placeholder={t('Enter a web address')}
                value={draft ?? props.address}
                aria-invalid={invalid}
                data-preview-escape-boundary
                onFocus={(e) => {
                  setDraft(props.address)
                  e.currentTarget.select()
                }}
                onBlur={reset}
                onChange={(e) => {
                  select(-1)
                  setDraft(e.target.value)
                  setInvalid(false)
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return
                  if (matches.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                    e.preventDefault()
                    e.stopPropagation()
                    select(
                      e.key === 'ArrowDown'
                        ? (selected + 1) % matches.length
                        : (selected <= 0 ? matches.length : selected) - 1
                    )
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    reset()
                    e.currentTarget.blur()
                  }
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    const next = matches[selected]?.url ?? browserLocation(e.currentTarget.value)
                    if (next) navigate(next)
                    else setInvalid(true)
                  }
                }}
              />
              <Button
                size="icon-xs"
                variant="ghost"
                aria-pressed={Boolean(bookmarked)}
                disabled={!place}
                aria-label={t('Bookmark')}
                title={t('Bookmark')}
                onClick={() => {
                  if (
                    place &&
                    !updateBrowserLibrary((s) => ({
                      ...s,
                      bookmarks: bookmarked
                        ? s.bookmarks.filter((p) => p.key !== place.key)
                        : [{ ...place, time: Date.now() }, ...s.bookmarks]
                    }))
                  )
                    setMessage(t('Bookmark could not be saved. Try again.'))
                }}
              >
                <Star className={bookmarked ? 'fill-primary text-primary' : ''} />
              </Button>
            </div>
          </PopoverAnchor>
          <PopoverPanel
            aria-label={t('URL')}
            layout="custom"
            className="flex w-[var(--radix-popover-trigger-width)] flex-col p-1"
            onOpenAutoFocus={(e) => e.preventDefault()}
            onCloseAutoFocus={(e) => e.preventDefault()}
            onInteractOutside={(e) => {
              if (e.target === addressRef.current) e.preventDefault()
            }}
          >
            <div role="listbox" id={optionsId} aria-label={t('URL')}>
              {matches.map((match, i) => (
                <Button
                  key={match.key}
                  id={optionsId + '-' + i}
                  role="option"
                  aria-selected={selected === i}
                  tabIndex={-1}
                  variant="ghost"
                  size="sm"
                  className="flex w-full justify-start aria-selected:bg-bg-100"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => navigate(match.url!)}
                >
                  <span className="truncate">
                    {match.title} · {match.url}
                  </span>
                </Button>
              ))}
            </div>
          </PopoverPanel>
        </Popover>
        {props.original && (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 shrink-0 gap-1 px-1.5 text-xs"
            aria-label={t('Back to {{panel}}', { panel: props.original })}
            title={t('Back to original file')}
            onClick={props.home}
          >
            <CornerUpLeft />
            <span className="hidden @[560px]:inline">{t('Back to original file')}</span>
          </Button>
        )}
        <DropdownMenu key={props.address}>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className={icon}
              aria-label={t('More browser actions')}
            >
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="z-[90] min-w-48">
            <DropdownMenuItem onSelect={props.duplicate} disabled={props.blank}>
              <SquareArrowOutUpRight />
              {t('Open in new tab')}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!recent}
              onSelect={() => {
                const item = recent && openPlace(recent, props.projectId)
                if (!item) return
                props.reopen(item)
                updateBrowserLibrary((s) => ({
                  ...s,
                  closed: s.closed.filter((p) => p.key !== recent.key)
                }))
              }}
            >
              {t('Reopen closed tab')}
            </DropdownMenuItem>
            {props.url && (
              <>
                <DropdownMenuItem
                  onSelect={() =>
                    void copyText(props.url!).catch(() =>
                      setMessage(
                        t('Could not copy the browser link. Select it and copy it manually.')
                      )
                    )
                  }
                >
                  <Copy />
                  {t('Copy link')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => {
                    window.open(props.url, '_blank', 'noopener,noreferrer')
                  }}
                >
                  <ExternalLink />
                  {t('Open in browser')}
                </DropdownMenuItem>
              </>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={props.blank}
              onSelect={() => requestAnimationFrame(props.find)}
            >
              <Search />
              {t('Find')}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => props.scale(props.zoom + 10)}
              disabled={props.zoom >= 200}
            >
              <ZoomIn />
              {t('Zoom in')}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => props.scale(props.zoom - 10)}
              disabled={props.zoom <= 50}
            >
              <ZoomOut />
              {t('Zoom out')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => props.scale(100)}>
              {t('Reset zoom')} · {props.zoom}%
            </DropdownMenuItem>
            {props.addResources && (
              <>
                <DropdownMenuItem onSelect={() => props.addResources?.(true)}>
                  {t('Add resource folder…')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => props.addResources?.(false)}>
                  {t('Add resource ZIP…')}
                </DropdownMenuItem>
              </>
            )}
            <DropdownMenuItem
              onSelect={() => {
                const target = props.applicationId ?? (props.url ? new URL(props.url).origin : '')
                if (target) sessionStorage.setItem('browser-settings-target', target)
                else sessionStorage.removeItem('browser-settings-target')
                useSettingsStore.getState().openSettingsToPanel('browser')
              }}
            >
              <Settings2 />
              {t('Built-in browser')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={props.fullscreen}>
              <Maximize />
              {document.fullscreenElement ? t('Exit full screen') : t('Full screen')}
            </DropdownMenuItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger disabled={!props.back.length && !props.forward.length}>
                <History />
                {t('History')}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-64 max-w-sm overflow-auto">
                {historyItems([...props.back, ...props.forward])}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            {props.clear && (
              <DropdownMenuItem onSelect={props.clear}>
                <Database />
                {t('Clear site data')}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        {props.close && (
          <Button
            variant="ghost"
            size="icon"
            className={icon}
            aria-label={t('Close preview of {{title}}', { title: props.title })}
            onClick={props.close}
          >
            <X />
          </Button>
        )}
      </div>
      {props.children}
      {(message || invalid) && (
        <Alert
          role="alert"
          variant="inline"
          level="warning"
          title={message ?? t('Enter a valid HTTP or HTTPS address.')}
          onDismiss={() => {
            setMessage(undefined)
            setInvalid(false)
          }}
        />
      )}
    </>
  )
}
