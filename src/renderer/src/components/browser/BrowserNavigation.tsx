import { Tooltip, TooltipContent, TooltipTrigger, TooltipProvider } from '@/components/ui/tooltip'
import { findLimit } from '../../../../shared/browser-command'
import { ActionMenuItems, useActionMenuTarget } from '@/components/action-menu'
import type { PreviewCapabilityId } from '@/pages/workspace/preview-actions/preview-action-model'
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
  FileCode2
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Popover, PopoverAnchor, PopoverPanel } from '@/components/ui/popover'
import { Input } from '@/components/ui/input'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem
} from '@/components/ui/dropdown-menu'
import { Alert } from '@/components/ui/alert'
import { browserLocation, type BrowserPlace } from '@/lib/browser/browser-places'
import {
  browserSuggestions,
  useBrowserLibrary,
  updateBrowserLibrary
} from '@/lib/browser/browser-library'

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
  place?: BrowserPlace
  navigate: (url: string) => void
  home: () => void
  refresh: () => void
  close?: () => void
  title: string
  children?: ReactNode
}

export function BrowserFind({
  overlay,
  missing,
  onChange,
  onFind,
  onClose
}: {
  overlay?: boolean
  missing?: boolean
  onChange?: () => void
  onFind: (text: string, backwards: boolean) => void
  onClose: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <TooltipProvider>
      <div
        data-preview-escape-boundary
        className={
          overlay
            ? 'pointer-events-auto flex w-full max-w-64 items-center gap-1 rounded-lg bg-popover p-1 shadow-menu'
            : 'flex items-center gap-1 border-b px-2 py-1'
        }
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Escape') {
            event.stopPropagation()
            onClose()
          }
        }}
      >
        <Input
          autoFocus
          aria-label={t('Find')}
          maxLength={findLimit}
          aria-invalid={missing}
          onChange={onChange}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
            const text = event.currentTarget.value.slice(0, findLimit)
            if (text.trim()) onFind(text, event.shiftKey)
          }}
        />
        <Tooltip>
          <TooltipTrigger
            asChild
            onFocus={(e) => {
              if (!e.target.matches(':focus-visible')) e.preventDefault()
            }}
          >
            <Button size="icon-xs" variant="ghost" aria-label={t('Close')} onClick={onClose}>
              <X />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{t('Close')}</TooltipContent>
        </Tooltip>
      </div>
    </TooltipProvider>
  )
}

export function BrowserNavigation(props: Props): React.JSX.Element {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<string>()
  const [invalid, setInvalid] = useState(false)
  const [message, setMessage] = useState<string>()
  const bookmarks = useBrowserLibrary((state) => state.bookmarks)
  const history = useBrowserLibrary((state) => (draft === undefined ? undefined : state.history))
  const [list, setList] = useState<string>()
  const [selected, select] = useState(-1)
  const optionsId = useId()
  const hold = useRef<number | undefined>(undefined)
  const held = useRef(false)
  const addressRef = useRef<HTMLInputElement>(null)
  const actions = useActionMenuTarget<PreviewCapabilityId>()
  const place = props.place
  const bookmarked = place && bookmarks.some((p) => p.key === place.key)
  useEffect(() => () => window.clearTimeout(hold.current), [])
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
  const matches = history
    ? browserSuggestions(
        bookmarks,
        history,
        props.projectId,
        (draft === props.address ? '' : (draft ?? '')).toLowerCase()
      )
    : []
  const icon = 'size-7 shrink-0 text-text-100'
  const historyItems = (steps: Step[]): ReactNode =>
    steps.map((step) => (
      <DropdownMenuItem key={step.engine + step.index} onSelect={() => props.travel(step)}>
        <span className="truncate">{step.label}</span>
      </DropdownMenuItem>
    ))
  const direction = (steps: Step[], label: string, arrow: ReactNode): React.JSX.Element => (
    <DropdownMenu open={list === label} onOpenChange={(open) => setList(open ? label : undefined)}>
      <Tooltip>
        <TooltipTrigger
          asChild
          onFocus={(e) => {
            if (!e.target.matches(':focus-visible')) e.preventDefault()
          }}
        >
          <DropdownMenuTrigger asChild>
            <Button
              size="icon"
              variant="ghost"
              className={icon}
              disabled={!steps.length}
              aria-label={label}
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
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="start" data-preview-escape-boundary className="max-h-64 max-w-sm">
        {historyItems(steps)}
      </DropdownMenuContent>
    </DropdownMenu>
  )
  return (
    <TooltipProvider>
      <div
        role="group"
        aria-label={t('Navigation')}
        data-browser-navigation=""
        className="relative flex h-10 min-w-0 shrink-0 items-center gap-0.5 border-b border-border-300 bg-bg-000 px-1.5 @container"
      >
        {direction(props.back, t('Back'), <ArrowLeft />)}
        {direction(props.forward, t('Forward'), <ArrowRight />)}
        <Tooltip>
          <TooltipTrigger
            asChild
            onFocus={(e) => {
              if (!e.target.matches(':focus-visible')) e.preventDefault()
            }}
          >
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
          </TooltipTrigger>
          <TooltipContent>{props.loading ? t('Stop') : t('Reload')}</TooltipContent>
        </Tooltip>
        <Popover
          open={!!matches.length}
          onOpenChange={(open) => {
            if (!open) reset()
          }}
        >
          <PopoverAnchor asChild>
            <div className="mx-1 flex h-7 min-w-0 flex-1 items-center gap-1 rounded-lg bg-bg-200 px-1 transition-colors duration-150 hover:bg-bg-300 has-[input:focus]:bg-bg-400 has-[input:focus]:ring-1 has-[input:focus]:ring-primary motion-reduce:transition-none">
              {props.url || props.blank ? (
                <Globe2 className="ml-1 hidden size-3.5 shrink-0 text-text-300 @[370px]:block" />
              ) : (
                <FileCode2 className="ml-1 hidden size-3.5 shrink-0 text-text-300 @[370px]:block" />
              )}
              <Input
                ref={addressRef}
                className="h-6 min-w-0 flex-1 truncate border-0 bg-transparent px-1 text-xs shadow-none focus-visible:ring-0 dark:bg-transparent"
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
              <Tooltip>
                <TooltipTrigger
                  asChild
                  onFocus={(e) => {
                    if (!e.target.matches(':focus-visible')) e.preventDefault()
                  }}
                >
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-pressed={Boolean(bookmarked)}
                    disabled={!place}
                    aria-label={t('Bookmark')}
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
                </TooltipTrigger>
                <TooltipContent>{t('Bookmark')}</TooltipContent>
              </Tooltip>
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
                  className="flex w-full justify-start aria-selected:bg-muted aria-selected:text-foreground"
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
          <Tooltip>
            <TooltipTrigger
              asChild
              onFocus={(e) => {
                if (!e.target.matches(':focus-visible')) e.preventDefault()
              }}
            >
              <Button
                size="icon"
                variant="ghost"
                className={icon}
                aria-label={t('Back to {{panel}}', { panel: props.original })}
                onClick={props.home}
              >
                <CornerUpLeft />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t('Back to original file')}</TooltipContent>
          </Tooltip>
        )}
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger
              asChild
              onFocus={(e) => {
                if (!e.target.matches(':focus-visible')) e.preventDefault()
              }}
            >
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
            </TooltipTrigger>
            <TooltipContent>{t('More browser actions')}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent align="end" className="z-modal min-w-48">
            <ActionMenuItems
              entries={actions.entries}
              onSelect={actions.execute}
              renderLabel={actions.renderLabel}
              compact={false}
            />
          </DropdownMenuContent>
        </DropdownMenu>
        {props.close && (
          <Tooltip>
            <TooltipTrigger
              asChild
              onFocus={(e) => {
                if (!e.target.matches(':focus-visible')) e.preventDefault()
              }}
            >
              <Button
                variant="ghost"
                size="icon"
                className={icon}
                aria-label={t('Close preview of {{title}}', { title: props.title })}
                onClick={props.close}
              >
                <X />
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              {t('Close preview of {{title}}', { title: props.title })}
            </TooltipContent>
          </Tooltip>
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
    </TooltipProvider>
  )
}
