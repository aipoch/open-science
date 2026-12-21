import { copyText } from '@/lib/clipboard'
import { useEffect, useRef, useState, type ReactNode } from 'react'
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
import { Input } from '@/components/ui/input'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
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
  const [list, setList] = useState<Step[]>()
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
    setDraft(undefined)
    setInvalid(false)
  }
  const navigate = (url: string): void => {
    reset()
    addressRef.current?.blur()
    props.navigate(url)
  }
  const matches =
    draft === undefined
      ? []
      : [...library.bookmarks, ...library.history]
          .filter(
            (p, i, all) =>
              (!p.projectId || p.projectId === props.projectId) &&
              p.url &&
              all.findIndex((q) => q.key === p.key) === i &&
              (p.title + ' ' + p.url)
                .toLowerCase()
                .includes((draft === props.address ? '' : draft).toLowerCase())
          )
          .slice(0, 6)
  const icon = 'size-7 shrink-0 text-text-100'
  const direction = (steps: Step[], label: string, arrow: ReactNode): React.JSX.Element => (
    <Button
      size="icon"
      variant="ghost"
      className={icon}
      disabled={!steps.length}
      aria-label={label}
      title={label}
      onPointerDown={(e) => {
        held.current = false
        if (!e.button)
          hold.current = window.setTimeout(() => {
            held.current = true
            setList(steps)
          }, 500)
      }}
      onPointerUp={() => window.clearTimeout(hold.current)}
      onPointerLeave={() => window.clearTimeout(hold.current)}
      onPointerCancel={() => window.clearTimeout(hold.current)}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        setList(steps)
      }}
      onClick={() => {
        if (!held.current && steps[0]) props.travel(steps[0])
        held.current = false
      }}
    >
      {arrow}
    </Button>
  )
  return (
    <>
      <div
        role="group"
        aria-label={t('Navigation')}
        data-browser-navigation=""
        className="relative flex h-10 min-w-0 shrink-0 items-center gap-0.5 border-b border-border-300 bg-bg-000 px-1.5 @container"
        onKeyDown={(e) => {
          if (e.key === 'Escape' && list) {
            e.stopPropagation()
            setList(undefined)
          }
        }}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) setList(undefined)
        }}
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
              setDraft(e.target.value)
              setInvalid(false)
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                reset()
                e.currentTarget.blur()
              }
              if (e.key === 'Enter') {
                e.preventDefault()
                const next = browserLocation(e.currentTarget.value)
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
            <DropdownMenuItem
              onSelect={() => setList([...props.back, ...props.forward])}
              disabled={!props.back.length && !props.forward.length}
            >
              <History />
              {t('History')}
            </DropdownMenuItem>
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
        {list && (
          <div
            className="absolute left-2 top-full z-20 flex max-h-64 max-w-[90%] flex-col overflow-auto rounded-lg border bg-popover p-1 shadow-menu"
            data-preview-escape-boundary
          >
            {list.map((step, i) => (
              <Button
                variant="ghost"
                size="sm"
                className="shrink-0 justify-start"
                key={i}
                onClick={() => {
                  props.travel(step)
                  reset()
                }}
              >
                <span className="truncate">{step.label}</span>
              </Button>
            ))}
          </div>
        )}
        {matches.length > 0 && (
          <div className="absolute inset-x-3 top-full z-20 flex flex-col rounded-lg border bg-popover p-1 shadow-menu">
            {matches.map((match) => (
              <Button
                variant="ghost"
                size="sm"
                className="justify-start"
                onMouseDown={(e) => e.preventDefault()}
                key={match.key}
                onClick={() => navigate(match.url!)}
              >
                <span className="truncate">
                  {match.title} · {match.url}
                </span>
              </Button>
            ))}
          </div>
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
