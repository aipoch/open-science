import { useOverlayLayer } from './overlay-layer'
import * as React from 'react'
import { Popover as PopoverPrimitive } from 'radix-ui'

import { cn } from '@/lib/utils'
import { useChildLayerDismissalGuard } from './use-child-layer-dismissal-guard'

const Popover = PopoverPrimitive.Root
const PopoverAnchor = PopoverPrimitive.Anchor
const PopoverClose = PopoverPrimitive.Close
const PopoverTrigger = PopoverPrimitive.Trigger

function PopoverContent({
  className,
  style,
  sideOffset = 4,
  collisionPadding = 8,
  ref,
  onInteractOutside,
  container,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Content> &
  Pick<React.ComponentProps<typeof PopoverPrimitive.Portal>, 'container'>): React.JSX.Element {
  const layer = useOverlayLayer()
  const { setContentRef, onInteractOutside: guardChildDismissal } = useChildLayerDismissalGuard(ref)

  return (
    <PopoverPrimitive.Portal container={container}>
      <PopoverPrimitive.Content
        ref={setContentRef}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          'z-50 max-w-[calc(100vw-1rem)] rounded-md border border-border bg-popover p-2 text-xs text-popover-foreground shadow-menu outline-none',
          className
        )}
        {...props}
        style={layer > 40 ? { ...style, zIndex: layer + 10 } : style}
        onInteractOutside={(event) => {
          guardChildDismissal(event)
          onInteractOutside?.(event)
        }}
      />
    </PopoverPrimitive.Portal>
  )
}

const panelArrowHeight = 6

type PopoverPanelProps = Omit<React.ComponentProps<typeof PopoverContent>, 'asChild'> &
  ({ 'aria-label': string } | { 'aria-labelledby': string }) & { footer?: React.ReactNode }

function PopoverPanel({
  children,
  footer,
  side = 'bottom',
  align = side === 'left' || side === 'right' ? 'center' : 'end',
  className,
  ...props
}: PopoverPanelProps): React.JSX.Element {
  const hasFooter = footer != null && typeof footer !== 'boolean'

  return (
    <PopoverContent
      side={side}
      align={align}
      // Radix includes the arrow height in the distance from the trigger.
      sideOffset={8 - panelArrowHeight}
      arrowPadding={8}
      {...props}
      className={cn(
        'flex w-[328px] max-w-[min(calc(100vw-1rem),var(--radix-popover-content-available-width,100vw))] max-h-(--radix-popover-content-available-height) flex-col rounded-xl border-0 p-0',
        'bg-(--popover-panel-surface) [--popover-panel-surface:var(--popover)] dark:[--popover-panel-surface:var(--bg-400)]',
        '[--popover-panel-actions:color-mix(in_srgb,var(--muted)_32%,var(--popover-panel-surface))] dark:[--popover-panel-actions:color-mix(in_srgb,var(--popover-panel-surface)_95%,var(--popover-foreground))]',
        'shadow-[0_2px_5px_rgb(27_30_26/0.08),0_8px_24px_-5px_rgb(27_30_26/0.18)] dark:shadow-[0_3px_7px_rgb(0_0_0/0.42),0_12px_26px_-6px_rgb(0_0_0/0.55)] dark:[--ring:var(--color-status-info-dark-foreground)]',
        '[--popover-panel-arrow:var(--popover-panel-surface)]',
        hasFooter && 'data-[side=top]:[--popover-panel-arrow:var(--popover-panel-actions)]',
        className
      )}
    >
      <div data-slot="popover-panel-body" className="min-h-0 overflow-y-auto p-4">
        {children}
      </div>
      {hasFooter && (
        <div
          data-slot="popover-panel-footer"
          className="flex shrink-0 flex-wrap justify-end gap-1 rounded-b-xl bg-(--popover-panel-actions) px-2.5 py-1.5 dark:[&_[data-variant=destructive]]:text-rose-100"
        >
          {footer}
        </div>
      )}
      <PopoverPrimitive.Arrow
        aria-hidden="true"
        width={12}
        height={panelArrowHeight}
        className="fill-(--popover-panel-arrow)"
      />
    </PopoverContent>
  )
}

export { Popover, PopoverPanel, PopoverAnchor, PopoverClose, PopoverContent, PopoverTrigger }
