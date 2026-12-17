import { useId, useRef, type ReactNode } from 'react'
import { ChevronDown, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { type AlertLevel, noticeIconClassNames } from '../notice-chrome'
import { alertIcons } from './alert-icons'
import {
  Popover,
  PopoverAnchor,
  PopoverPanel,
  PopoverTrigger,
  type PopoverSurfaceProps
} from '../popover'
import { useHorizontalScrollFade } from '../use-horizontal-scroll-fade'

export type BannerAlertProps = {
  variant: 'banner'
  title: string
  detailsLabel: string
  summary?: string
  level?: AlertLevel
  icon?: LucideIcon
  action?: ReactNode
  feedback?: ReactNode
  children: ReactNode
  bodyLayout?: 'padded' | 'custom'
  announce?: 'off' | 'polite'
  onCloseAutoFocus?: PopoverSurfaceProps['onCloseAutoFocus']
} & (
  | { open: boolean; onOpenChange: (open: boolean) => void; defaultOpen?: never }
  | { open?: never; defaultOpen?: boolean; onOpenChange?: (open: boolean) => void }
)

export function AlertBanner({
  title,
  detailsLabel,
  summary,
  level = 'info',
  icon: Icon = alertIcons[level],
  action,
  feedback,
  children,
  bodyLayout = 'padded',
  announce = 'off',
  open,
  defaultOpen,
  onOpenChange,
  onCloseAutoFocus
}: BannerAlertProps): React.JSX.Element {
  const labelId = useId()
  const detailsId = useId()
  const anchor = useRef<HTMLDivElement>(null)
  const scrollRef = useHorizontalScrollFade<HTMLDivElement>({ wheel: true, observeContent: true })

  return (
    <Popover open={open} defaultOpen={defaultOpen} onOpenChange={onOpenChange}>
      <PopoverAnchor asChild>
        <div
          ref={anchor}
          data-alert-variant="banner"
          data-alert-level={level}
          className="alert-card w-full min-w-0 rounded-md text-xs text-foreground transition-[border-radius] duration-100 ease-out has-[[data-slot=banner-trigger][aria-expanded=true]]:rounded-b-none motion-reduce:transition-none"
        >
          <div
            ref={scrollRef}
            className="scroll-fade-x overflow-x-auto overscroll-x-contain rounded-[inherit] [scrollbar-width:none]"
          >
            <div className="grid h-10 w-max min-w-full grid-cols-[max-content_auto_minmax(1.75rem,1fr)] rounded-[inherit]">
              <PopoverTrigger asChild>
                <button
                  data-slot="banner-trigger"
                  type="button"
                  aria-labelledby={labelId + ' ' + detailsId}
                  className="group/banner col-span-full row-start-1 grid cursor-pointer grid-cols-subgrid items-center rounded-[inherit] text-start focus-visible:keyboard-focus focus-visible:-outline-offset-2"
                >
                  <span className="flex items-center gap-2 ps-3">
                    <Icon
                      className={cn('size-4 shrink-0', noticeIconClassNames[level])}
                      aria-hidden="true"
                    />
                    <span
                      id={labelId}
                      role={announce === 'polite' ? 'status' : undefined}
                      className="flex items-center gap-3 whitespace-nowrap"
                    >
                      <span className="font-semibold">{title}</span>{' '}
                      {summary && <span className="text-muted-foreground">{summary}</span>}
                    </span>
                  </span>
                  <span id={detailsId} className="sr-only">
                    {detailsLabel}
                  </span>
                  <ChevronDown
                    className="col-start-3 me-3 size-3.5 justify-self-end transition-transform duration-100 group-aria-expanded/banner:rotate-180 motion-reduce:transition-none"
                    aria-hidden="true"
                  />
                </button>
              </PopoverTrigger>
              {action && (
                <div className="pointer-events-none relative col-start-2 row-start-1 ms-3 flex items-center gap-2 self-center *:pointer-events-auto [&>button:disabled]:pointer-events-auto">
                  {action}
                </div>
              )}
            </div>
          </div>
          {feedback}
        </div>
      </PopoverAnchor>
      <PopoverPanel
        layout="custom"
        aria-label={detailsLabel}
        data-alert-level={level}
        align="start"
        sideOffset={0}
        collisionPadding={0}
        avoidCollisions={false}
        onCloseAutoFocus={onCloseAutoFocus}
        onInteractOutside={(event) => {
          // The action and feedback are siblings of the trigger, outside the portal.
          if (event.target instanceof Node && anchor.current?.contains(event.target))
            event.preventDefault()
        }}
        className={cn(
          'relative grid w-(--radix-popover-trigger-width) max-w-none rounded-t-none rounded-b-md border-0 p-0 text-foreground shadow-none dark:shadow-none',
          '[--detail-lightness:98%] dark:[--detail-lightness:35%] bg-[oklch(from_oklch(var(--alert-fill-lightness)_var(--alert-tint))_var(--detail-lightness)_calc(c*0.45)_h)]',
          // Radix waits for an exit animation before unmounting the collapsing grid.
          'grid-rows-[1fr] starting:grid-rows-[0fr] data-[state=closed]:grid-rows-[0fr] data-[state=closed]:pointer-events-none',
          'transition-[grid-template-rows] duration-[120ms] ease-out data-[state=closed]:duration-100 data-[state=closed]:ease-in motion-safe:data-[state=closed]:animate-out motion-reduce:transition-none',
          // Extend the portaled panel's shadow over its anchor.
          'before:pointer-events-none before:absolute before:inset-x-0 before:-top-(--radix-popover-trigger-height) before:bottom-0 before:rounded-md before:shadow-menu',
          'before:transition-opacity before:duration-[inherit] before:ease-out starting:before:opacity-0 data-[state=closed]:before:opacity-0 motion-reduce:before:transition-none'
        )}
      >
        <div className="min-h-0 overflow-hidden rounded-b-[inherit]">
          <div
            className={cn(
              'max-h-[min(16rem,var(--radix-popover-content-available-height))] min-h-0',
              bodyLayout === 'custom' ? 'flex flex-col' : 'overflow-y-auto overscroll-contain p-3'
            )}
          >
            {children}
          </div>
        </div>
      </PopoverPanel>
    </Popover>
  )
}
