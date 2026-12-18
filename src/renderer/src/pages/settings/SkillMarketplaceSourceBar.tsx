import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  GitBranch,
  Globe,
  Layers,
  LayoutGrid,
  Plus,
  Settings2,
  Users
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import type { SkillMarketplaceSourceKind } from '../../../../shared/skill-marketplace'

export type SourceIconKind = SkillMarketplaceSourceKind | 'team'

export function SkillMarketplaceSourceIcon({
  kind,
  className
}: {
  kind: SourceIconKind
  className?: string
}): React.JSX.Element {
  const iconClass = cn('size-3.5 shrink-0', className)
  switch (kind) {
    case 'official':
      return <LayoutGrid className={iconClass} aria-hidden="true" />
    case 'github':
      return <GitBranch className={iconClass} aria-hidden="true" />
    case 'openscience-skill-json':
    case 'openscience-specialist-json':
      return <Layers className={iconClass} aria-hidden="true" />
    case 'team':
      return <Users className={iconClass} aria-hidden="true" />
    case 'skillhub':
    case 'skills-sh':
    default:
      return <Globe className={iconClass} aria-hidden="true" />
  }
}

export type SourceBarItem = {
  id: string
  kind: SourceIconKind
  label: string
  badge?: ReactNode
  disabled?: boolean
}

export type CategoryChipItem = {
  id: string
  label: string
  count?: number
}

const EDGE_THRESHOLD_PX = 1

function HorizontalScrollRail({
  activeKey,
  itemCount,
  onOverflowChange,
  children,
  className
}: {
  activeKey?: string
  itemCount: number
  onOverflowChange?: (overflowing: boolean) => void
  children: ReactNode
  className?: string
}): React.JSX.Element {
  const { t } = useTranslation()
  const railRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const [edges, setEdges] = useState({ start: true, end: true })

  const syncRailState = useCallback(() => {
    const rail = railRef.current
    if (!rail) return
    const maxScroll = Math.max(0, rail.scrollWidth - rail.clientWidth)
    const start = rail.scrollLeft <= EDGE_THRESHOLD_PX
    const end = maxScroll <= EDGE_THRESHOLD_PX || rail.scrollLeft >= maxScroll - EDGE_THRESHOLD_PX
    const fade = maxScroll <= EDGE_THRESHOLD_PX ? 'none' : start ? 'right' : end ? 'left' : 'both'
    if (rail.dataset.scrollFade !== fade) rail.dataset.scrollFade = fade
    onOverflowChange?.(maxScroll > EDGE_THRESHOLD_PX)
    setEdges((current) =>
      current.start === start && current.end === end ? current : { start, end }
    )
  }, [onOverflowChange])

  useEffect(() => {
    const rail = railRef.current
    if (!rail) return

    const onWheel = (event: WheelEvent): void => {
      if (
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.deltaX ||
        !event.deltaY ||
        event.defaultPrevented
      ) {
        return
      }
      const before = rail.scrollLeft
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rail.clientWidth : 1
      rail.scrollLeft += event.deltaY * unit
      if (rail.scrollLeft !== before) event.preventDefault()
    }

    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(syncRailState)
    observer?.observe(rail)
    if (contentRef.current) observer?.observe(contentRef.current)
    const rafId = requestAnimationFrame(syncRailState)
    rail.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      cancelAnimationFrame(rafId)
      rail.removeEventListener('wheel', onWheel)
      observer?.disconnect()
    }
  }, [syncRailState, itemCount])

  useEffect(() => {
    const rail = railRef.current
    if (!rail || !activeKey) return
    const activeEl = rail.querySelector<HTMLElement>('[data-active="true"]')
    activeEl?.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
  }, [activeKey])

  const scrollByStep = (direction: -1 | 1): void => {
    const rail = railRef.current
    if (!rail) return
    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    rail.scrollBy?.({
      left: direction * Math.max(160, rail.clientWidth * 0.65),
      behavior: reduced ? 'instant' : 'smooth'
    })
  }

  return (
    <div className={cn('relative min-w-0 flex-1', className)}>
      <div
        ref={railRef}
        onScroll={syncRailState}
        onFocus={(event) => {
          if (event.target instanceof HTMLElement && event.target.matches(':focus-visible')) {
            event.target.scrollIntoView?.({
              block: 'nearest',
              inline: 'nearest',
              behavior: 'instant'
            })
          }
        }}
        className="scroll-fade-x flex min-w-0 scroll-px-9 items-center overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <div ref={contentRef} className="w-max">
          {children}
        </div>
      </div>

      <div
        className={cn(
          'pointer-events-none absolute inset-y-0 left-0 flex w-9 items-center justify-start bg-gradient-to-r from-card via-card/90 to-card/0',
          edges.start && 'invisible has-[:focus-visible]:visible'
        )}
      >
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t('Scroll left')}
          aria-disabled={edges.start}
          tabIndex={edges.start ? -1 : 0}
          onClick={() => {
            if (!edges.start) scrollByStep(-1)
          }}
          className="pointer-events-auto size-6 rounded-full border border-border/70 bg-card/95 text-muted-foreground shadow-xs hover:bg-muted hover:text-foreground focus-visible:outline-offset-[-2px] aria-disabled:opacity-40"
        >
          <ChevronLeft className="size-3.5" aria-hidden="true" />
        </Button>
      </div>

      <div
        className={cn(
          'pointer-events-none absolute inset-y-0 right-0 flex w-9 items-center justify-end bg-gradient-to-l from-card via-card/90 to-card/0',
          edges.end && 'invisible has-[:focus-visible]:visible'
        )}
      >
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t('Scroll right')}
          aria-disabled={edges.end}
          tabIndex={edges.end ? -1 : 0}
          onClick={() => {
            if (!edges.end) scrollByStep(1)
          }}
          className="pointer-events-auto size-6 rounded-full border border-border/70 bg-card/95 text-muted-foreground shadow-xs hover:bg-muted hover:text-foreground focus-visible:outline-offset-[-2px] aria-disabled:opacity-40"
        >
          <ChevronRight className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>
  )
}

export function SkillMarketplaceSourceBar({
  items,
  activeId,
  onSelect,
  onManageSources,
  sourcesTriggerRef,
  showSourceGroup,
  disabled = false
}: {
  items: readonly SourceBarItem[]
  activeId: string
  onSelect: (id: string) => void
  onManageSources?: () => void
  sourcesTriggerRef?: React.RefObject<HTMLButtonElement | null>
  showSourceGroup: boolean
  disabled?: boolean
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const [overflowing, setOverflowing] = useState(false)

  if (!showSourceGroup && !onManageSources) return null

  const showAllSourcesMenu = showSourceGroup && overflowing

  return (
    <div data-slot="skill-marketplace-source-bar" className="flex min-w-0 items-center gap-2">
      {showSourceGroup ? (
        <HorizontalScrollRail
          activeKey={activeId}
          itemCount={items.length}
          onOverflowChange={setOverflowing}
        >
          <div
            role="group"
            aria-label={t('Marketplace source')}
            className="inline-flex items-center gap-0.5 rounded-lg border border-border/70 bg-muted/60 p-0.5"
          >
            {items.map((item) => {
              const selected = item.id === activeId
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={selected}
                  data-active={selected || undefined}
                  disabled={disabled || item.disabled}
                  title={item.label}
                  onClick={() => onSelect(item.id)}
                  className={cn(
                    'inline-flex h-7 max-w-44 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:-outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50',
                    selected
                      ? 'bg-card text-foreground shadow-xs ring-1 ring-border/50'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  <SkillMarketplaceSourceIcon kind={item.kind} />
                  <span className="truncate">{item.label}</span>
                  {item.badge}
                </button>
              )
            })}
          </div>
        </HorizontalScrollRail>
      ) : (
        <div className="min-w-0 flex-1" />
      )}
      <div className="flex shrink-0 items-center gap-1.5">
        {showAllSourcesMenu ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled}
                data-slot="skill-marketplace-all-sources"
                title={t('All sources')}
                className="h-8 gap-1 px-2.5 text-xs"
              >
                <span className="tabular-nums">
                  {t('All ({{total}})', { total: items.length })}
                </span>
                <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              {items.map((item) => {
                const selected = item.id === activeId
                return (
                  <DropdownMenuItem
                    key={item.id}
                    disabled={item.disabled}
                    onSelect={() => onSelect(item.id)}
                    className="gap-2"
                  >
                    <SkillMarketplaceSourceIcon
                      kind={item.kind}
                      className="text-muted-foreground"
                    />
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    {item.badge}
                    {selected ? (
                      <Check className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                    ) : null}
                  </DropdownMenuItem>
                )
              })}
              {onManageSources ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={onManageSources} className="gap-2">
                    <Settings2
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span>{t('Manage Marketplace sources')}</span>
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        {onManageSources ? (
          <Button
            ref={sourcesTriggerRef}
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={onManageSources}
            className="h-8"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            {t('Manage sources')}
          </Button>
        ) : null}
      </div>
    </div>
  )
}

export function SkillMarketplaceCategoryBar({
  categories,
  value,
  onChange,
  totalCount,
  disabled = false
}: {
  categories: readonly CategoryChipItem[]
  value: string
  onChange: (value: string) => void
  totalCount?: number
  disabled?: boolean
}): React.JSX.Element | null {
  const { t } = useTranslation()

  if (categories.length === 0) return null

  return (
    <div data-slot="skill-marketplace-category-bar" className="flex min-w-0 items-center">
      <HorizontalScrollRail activeKey={value} itemCount={categories.length + 1}>
        <div
          role="group"
          aria-label={t('Category')}
          className="inline-flex items-center gap-1.5 py-0.5"
        >
          <button
            type="button"
            aria-pressed={value === 'all'}
            data-active={value === 'all' || undefined}
            disabled={disabled}
            onClick={() => onChange('all')}
            className={cn(
              'inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:-outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50',
              value === 'all'
                ? 'border-foreground/20 bg-muted font-medium text-foreground shadow-2xs'
                : 'border-border/70 bg-card text-muted-foreground hover:border-border hover:bg-muted/40 hover:text-foreground'
            )}
          >
            <span>{t('All')}</span>
            {totalCount !== undefined ? (
              <span className="text-[11px] tabular-nums text-muted-foreground">{totalCount}</span>
            ) : null}
          </button>
          {categories.map((cat) => {
            const selected = cat.id === value
            return (
              <button
                key={cat.id}
                type="button"
                aria-pressed={selected}
                data-active={selected || undefined}
                disabled={disabled}
                onClick={() => onChange(cat.id)}
                className={cn(
                  'inline-flex h-7 max-w-44 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:-outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50',
                  selected
                    ? 'border-foreground/20 bg-muted font-medium text-foreground shadow-2xs'
                    : 'border-border/70 bg-card text-muted-foreground hover:border-border hover:bg-muted/40 hover:text-foreground'
                )}
                title={cat.label}
              >
                <span className="truncate">{cat.label}</span>
                {cat.count !== undefined ? (
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    {cat.count}
                  </span>
                ) : null}
              </button>
            )
          })}
        </div>
      </HorizontalScrollRail>
    </div>
  )
}
