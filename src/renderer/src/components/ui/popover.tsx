import * as React from 'react'
import { Popover as PopoverPrimitive } from 'radix-ui'
import { cn } from '@/lib/utils'
import { useOverlayLayer } from './overlay-layer'
import { useChildLayerDismissalGuard } from './use-child-layer-dismissal-guard'

const Popover = PopoverPrimitive.Root
const PopoverAnchor = PopoverPrimitive.Anchor
const PopoverClose = PopoverPrimitive.Close
const PopoverTrigger = PopoverPrimitive.Trigger
const panelArrowHeight = 6
export const popoverPanelSurfaceClassName =
  'rounded-xl border-0 bg-(--popover-panel-surface) [--popover-panel-surface:var(--popover)] dark:[--popover-panel-surface:var(--bg-400)] ' +
  '[--popover-panel-actions:color-mix(in_srgb,var(--muted)_32%,var(--popover-panel-surface))] dark:[--popover-panel-actions:color-mix(in_srgb,var(--popover-panel-surface)_95%,var(--popover-foreground))] ' +
  'shadow-[0_2px_5px_rgb(27_30_26/0.08),0_8px_24px_-5px_rgb(27_30_26/0.18)] dark:shadow-[0_3px_7px_rgb(0_0_0/0.42),0_12px_26px_-6px_rgb(0_0_0/0.55)]'

function PopoverPanelFooter({
  children,
  className
}: Pick<React.ComponentProps<'div'>, 'children' | 'className'>): React.JSX.Element {
  return (
    <div
      data-slot="popover-panel-footer"
      className={cn(
        'flex shrink-0 flex-wrap justify-end gap-1 rounded-b-xl bg-(--popover-panel-actions) px-2.5 py-1.5 dark:[&_[data-variant=destructive]]:text-rose-100',
        className
      )}
    >
      {children}
    </div>
  )
}

export type PopoverSurfaceProps = Omit<
  React.ComponentProps<typeof PopoverPrimitive.Content>,
  'asChild'
> &
  Pick<React.ComponentProps<typeof PopoverPrimitive.Portal>, 'container'>

type PopoverPanelProps = PopoverSurfaceProps &
  ({ 'aria-label': string } | { 'aria-labelledby': string }) &
  (
    | {
        layout?: 'standard'
        arrow?: boolean
        bodyClassName?: string
        footer?: React.ReactNode
        footerClassName?: string
      }
    | {
        layout: 'custom'
        arrow?: never
        bodyClassName?: never
        footer?: never
        footerClassName?: never
      }
  )

function PopoverPanel({
  layout = 'standard',
  arrow = layout === 'standard',
  children,
  footer,
  footerClassName,
  bodyClassName,
  className,
  style,
  side = 'bottom',
  align = !arrow || side === 'left' || side === 'right' ? 'center' : 'end',
  sideOffset = arrow ? 8 : 4,
  collisionPadding = 8,
  ref,
  onInteractOutside,
  container,
  ...props
}: PopoverPanelProps): React.JSX.Element {
  const layer = useOverlayLayer()
  const { setContentRef, onInteractOutside: guardChildDismissal } = useChildLayerDismissalGuard(ref)
  const hasFooter = footer != null && typeof footer !== 'boolean'

  return (
    <PopoverPrimitive.Portal container={container}>
      <PopoverPrimitive.Content
        data-popover-panel=""
        ref={setContentRef}
        side={side}
        align={align}
        // Keep the requested surface-to-anchor gap when Radix adds the arrow height.
        sideOffset={arrow ? sideOffset - panelArrowHeight : sideOffset}
        collisionPadding={collisionPadding}
        arrowPadding={8}
        {...props}
        style={layer > 40 ? { ...style, zIndex: layer + 10 } : style}
        onInteractOutside={(event) => {
          guardChildDismissal(event)
          onInteractOutside?.(event)
        }}
        className={cn(
          'z-50 max-w-[min(calc(100vw-1rem),var(--radix-popover-content-available-width,100vw))] text-xs text-popover-foreground outline-none dark:[--ring:var(--color-status-info-dark-foreground)]',
          popoverPanelSurfaceClassName,
          layout === 'custom'
            ? 'p-2'
            : 'flex w-[328px] max-h-(--radix-popover-content-available-height) flex-col',
          '[--popover-panel-arrow:var(--popover-panel-surface)]',
          hasFooter && 'data-[side=top]:[--popover-panel-arrow:var(--popover-panel-actions)]',
          className
        )}
      >
        {layout === 'custom' ? (
          children
        ) : (
          <>
            <div
              data-slot="popover-panel-body"
              className={cn('min-h-0 overflow-y-auto p-4', bodyClassName)}
            >
              {children}
            </div>
            {hasFooter && (
              <PopoverPanelFooter className={footerClassName}>{footer}</PopoverPanelFooter>
            )}
            {arrow && (
              <PopoverPrimitive.Arrow
                aria-hidden="true"
                width={12}
                height={panelArrowHeight}
                className="fill-(--popover-panel-arrow)"
              />
            )}
          </>
        )}
      </PopoverPrimitive.Content>
    </PopoverPrimitive.Portal>
  )
}

export { Popover, PopoverPanel, PopoverPanelFooter, PopoverAnchor, PopoverClose, PopoverTrigger }
