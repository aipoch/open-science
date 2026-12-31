import {
  createContext,
  useContext,
  useState,
  useId,
  useRef,
  useCallback,
  useLayoutEffect,
  type ComponentProps,
  type ReactNode,
  type Ref,
  type RefCallback
} from 'react'
import { Button } from './button'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent } from './dropdown-menu'
import {
  Popover,
  PopoverAnchor,
  PopoverTrigger,
  PopoverPanel,
  type PopoverSurfaceProps
} from './popover'
import { cn } from '@/lib/utils'
import './split-button.css'

type Kind = 'menu' | 'popover'
type SplitContext = {
  kind: Kind
  open: boolean
  disabled: boolean
  busy: boolean
  hideMenu: boolean
  triggerId: string
  group: HTMLDivElement | null
  setGroup: (node: HTMLDivElement | null) => void
  trigger: HTMLButtonElement | null
  setTrigger: (node: HTMLButtonElement | null) => void
}
const Context = createContext<SplitContext | null>(null)
const useSplit = (): SplitContext => {
  const context = useContext(Context)
  if (!context) throw new Error('SplitButton parts require SplitButton')
  return context
}

export const SplitButton = ({
  kind = 'menu',
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  disabled = false,
  busy = false,
  hideMenu = false,
  modal = false,
  children
}: {
  kind?: Kind
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  disabled?: boolean
  busy?: boolean
  hideMenu?: boolean
  modal?: boolean
  children: ReactNode
}): React.JSX.Element => {
  const triggerId = useId()
  const [localOpen, setLocalOpen] = useState(defaultOpen)
  const [group, setGroup] = useState<HTMLDivElement | null>(null)
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null)
  const unavailable = disabled || busy || hideMenu
  const open = !unavailable && (controlledOpen ?? localOpen)
  const change = (next: boolean): void => {
    const value = next && !unavailable
    setLocalOpen(value)
    onOpenChange?.(value)
  }
  const Root = kind === 'menu' ? DropdownMenu : Popover
  return (
    <Context.Provider
      value={{
        kind,
        open,
        disabled,
        busy,
        hideMenu,
        triggerId,
        group,
        setGroup,
        trigger,
        setTrigger
      }}
    >
      <Root open={open} onOpenChange={change} modal={modal}>
        {children}
      </Root>
    </Context.Provider>
  )
}

// React 19 callback refs may return cleanup; preserve it through both Radix and asChild composition.
const assignRef = <T,>(ref: Ref<T> | undefined, node: T | null): void | (() => void) => {
  if (typeof ref === 'function') return ref(node)
  if (ref) ref.current = node
}

const useBoundRef = <T,>(
  ref: Ref<T> | undefined,
  attach: (node: T | null) => void
): RefCallback<T> =>
  useCallback(
    (node: T | null) => {
      attach(node)
      const cleanup = assignRef(ref, node)
      return () => {
        attach(null)
        if (typeof cleanup === 'function') cleanup()
        else assignRef(ref, null)
      }
    },
    [ref, attach]
  )

const splitShape = 'data-[connected=true]:rounded-(--split-corners)'
const segment =
  'rounded-[inherit] border-0 transition-transform pointer-coarse:min-h-11 pointer-coarse:min-w-11'

export const SplitButtonGroup = ({
  ref,
  className,
  ...props
}: ComponentProps<'div'>): React.JSX.Element => {
  const { kind, open, busy, hideMenu, setGroup } = useSplit()
  const bind = useBoundRef(ref, setGroup)
  const group = (
    <div
      {...props}
      ref={bind}
      role={props.role ?? 'group'}
      aria-busy={busy || undefined}
      data-split-group=""
      data-open={open}
      data-single={hideMenu}
      className={cn(
        'group/split relative inline-flex max-w-full shrink-0 items-stretch rounded-lg border-0 pointer-coarse:min-w-fit [&>span]:rounded-[inherit]',
        className,
        splitShape,
        open &&
          'shadow-[0_1px_4px_rgb(24_36_32/9%),0_5px_16px_rgb(24_36_32/8.5%)] dark:shadow-[0_1px_4px_rgb(0_0_0/27%),0_5px_16px_rgb(0_0_0/25%)]'
      )}
    />
  )
  return kind === 'popover' ? <PopoverAnchor asChild>{group}</PopoverAnchor> : group
}

export const SplitButtonPrimary = ({
  className,
  disabled,
  ...props
}: ComponentProps<typeof Button>): React.JSX.Element => {
  const context = useSplit()
  return (
    <Button
      type="button"
      {...props}
      data-split-primary=""
      className={cn('min-w-0', className, segment, !context.hideMenu && 'rounded-r-none')}
      disabled={disabled || context.disabled || context.busy}
    />
  )
}

const neutralTrigger = [
  'aria-expanded:bg-bg-400 aria-expanded:text-foreground',
  'aria-expanded:hover:not-active:bg-[color-mix(in_srgb,var(--bg-400),var(--foreground)_6%)]',
  'aria-expanded:active:bg-[color-mix(in_srgb,var(--bg-400),var(--foreground)_12%)]',
  // A ghost trigger can sit on a filled group, as in the composer.
  'group-[.bg-primary]/split:aria-expanded:bg-black/15 group-[.bg-primary]/split:aria-expanded:text-primary-foreground',
  'group-[.bg-primary]/split:aria-expanded:hover:bg-black/20 group-[.bg-primary]/split:aria-expanded:active:bg-black/30'
]

export const SplitButtonTrigger = ({
  ref,
  className,
  disabled,
  ...props
}: ComponentProps<typeof Button>): React.JSX.Element | null => {
  const { kind, open, hideMenu, disabled: groupDisabled, busy, setTrigger, triggerId } = useSplit()
  const bind = useBoundRef(ref, setTrigger)
  if (hideMenu) return null
  const Trigger = kind === 'menu' ? DropdownMenuTrigger : PopoverTrigger
  return (
    <Trigger asChild>
      <Button
        type="button"
        {...(kind === 'popover' && { id: triggerId })}
        {...props}
        ref={bind}
        data-split-trigger=""
        className={cn(
          props.variant === 'ghost' || props.variant === 'secondary'
            ? neutralTrigger
            : 'aria-expanded:brightness-85 aria-expanded:hover:brightness-80 aria-expanded:active:brightness-75',
          className,
          segment,
          'relative rounded-l-none',
          'after:pointer-events-none after:absolute after:inset-y-[28%] after:left-0 after:w-px after:bg-current after:opacity-16 group-hover/split:after:opacity-0 aria-expanded:after:opacity-0',
          '[&>svg]:transition-transform [&>svg]:duration-160 [&>svg]:ease-in motion-reduce:[&>svg]:transition-none',
          'aria-expanded:[&>svg]:rotate-180 aria-expanded:[&>svg]:duration-240 aria-expanded:[&>svg]:ease-[cubic-bezier(.16,1,.3,1)]'
        )}
        data-state={open ? 'open' : 'closed'}
        disabled={disabled || groupDisabled || busy}
      />
    </Trigger>
  )
}

type ContentProps = PopoverSurfaceProps & {
  matchWidth?: boolean
}

// Read the final floating geometry, including collision shifts, instead of assuming the preferred side.
const connectEdges = (group: HTMLElement, panel: HTMLElement, groupRadius: string): void => {
  const anchor = group.getBoundingClientRect()
  const floating = panel.getBoundingClientRect()
  const side = panel.dataset.side
  if (side !== 'top' && side !== 'bottom') return
  const start = Math.max(anchor.left, floating.left)
  const end = Math.min(anchor.right, floating.right)
  const touches =
    end > start &&
    Math.abs(side === 'top' ? floating.bottom - anchor.top : floating.top - anchor.bottom) <= 2
  group.dataset.side = side
  group.dataset.connected = String(touches)
  panel.dataset.connected = String(touches)
  const corners = (rect: DOMRect, joinTop: boolean, radius: string): string => {
    const left = start <= rect.left + 1 ? '0px' : radius
    const right = end >= rect.right - 1 ? '0px' : radius
    return joinTop ? `${left} ${right} ${radius} ${radius}` : `${radius} ${radius} ${right} ${left}`
  }
  group.style.setProperty('--split-corners', corners(anchor, side === 'top', groupRadius))
  panel.style.setProperty(
    '--split-corners',
    corners(floating, side === 'bottom', 'calc(var(--radius-lg) + 2px)')
  )
  // The panel's reveal clips its own shadow. Cast from the Radix positioner and
  // exclude only the contact span so a wider panel still shades its exposed edge.
  const positioner = panel.parentElement
  if (!positioner?.hasAttribute('data-radix-popper-content-wrapper')) return
  // Changes to this style also notify the positioning observer.
  const setContact = (property: string, value: number): void => {
    const offset = `${value}px`
    if (positioner.style.getPropertyValue(property) !== offset)
      positioner.style.setProperty(property, offset)
  }
  setContact('--split-contact-left', start - floating.left)
  setContact('--split-contact-right', end - floating.left)
}

// The attached panel takes its name from the trigger unless the caller names it.
function SplitPopoverPanel(props: PopoverSurfaceProps): React.JSX.Element {
  const { trigger, triggerId } = useSplit()
  const name = props['aria-label']
    ? { 'aria-label': props['aria-label'] }
    : { 'aria-labelledby': props['aria-labelledby'] ?? trigger?.id ?? triggerId }
  return <PopoverPanel {...props} {...name} layout="custom" />
}

export const SplitButtonContent = ({
  ref,
  className,
  style,
  align = 'end',
  alignOffset = 0,
  side = 'bottom',
  matchWidth = false,
  onCloseAutoFocus,
  onOpenAutoFocus,
  onInteractOutside,
  onEscapeKeyDown,
  onKeyDownCapture,
  onClickCapture,
  ...props
}: ContentProps): React.JSX.Element | null => {
  const { kind, open, group, trigger, hideMenu } = useSplit()
  const [panel, setPanel] = useState<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(0)
  const [menuOffset, setMenuOffset] = useState(0)
  const [resolvedSide, setResolvedSide] = useState<string>()
  const motion = useRef<Animation | null>(null)
  const bind = useBoundRef(ref, setPanel)
  const previousPresence = useRef({ panel, open })
  const closeReason = useRef<'escape' | 'outside' | null>(null)

  const restoreCloseFocus = (event: Event): void => {
    onCloseAutoFocus?.(event)
    if (event.defaultPrevented) return
    // Radix retains outside-interaction flags until unmount. Use this opening's reason instead.
    event.preventDefault()
    if (closeReason.current === 'outside') return
    const doc = trigger?.ownerDocument
    const active = doc?.activeElement
    if (
      active &&
      active !== doc?.body &&
      active !== doc?.documentElement &&
      active !== trigger &&
      !panel?.contains(active)
    )
      return
    trigger?.focus({ preventScroll: true })
  }

  useLayoutEffect(() => {
    const previous = previousPresence.current
    previousPresence.current = { panel, open }
    if (open && !previous.open) closeReason.current = null
    if (!open && previous.open && closeReason.current === 'escape') {
      // Return focus before the next keystroke, once Radix has released its focus trap.
      restoreCloseFocus(new Event('splitButton.closeAutoFocus', { cancelable: true }))
    }
    // Radix only autofocuses on mount; interrupted exits retain the panel and its focus scope.
    if (!panel || panel !== previous.panel || !open || previous.open) return
    const event = new Event('splitButton.openAutoFocus', { cancelable: true })
    onOpenAutoFocus?.(event)
    if (event.defaultPrevented) return
    if (kind === 'popover') {
      const candidates = panel.querySelectorAll<HTMLElement>(
        'button, input, select, textarea, a[href], [tabindex]'
      )
      for (const candidate of candidates) {
        if (
          candidate.tabIndex < 0 ||
          candidate.matches(':disabled') ||
          !candidate.getClientRects().length ||
          getComputedStyle(candidate).visibility === 'hidden'
        )
          continue
        candidate.focus({ preventScroll: true })
        if (panel.ownerDocument.activeElement === candidate) return
      }
    }
    // Menu's roving-focus group applies its keyboard entry policy when the panel receives focus.
    panel.focus({ preventScroll: true })
  })

  useLayoutEffect(() => {
    if (!group) return
    const update = (): void => {
      const anchor = group.getBoundingClientRect()
      setWidth(anchor.width)
      // Radix menus anchor to the arrow. Include any group border in the alignment.
      if (kind !== 'menu' || !trigger) return
      const arrow = trigger.getBoundingClientRect()
      const left = anchor.left - arrow.left
      const right = arrow.right - anchor.right
      const rtl = getComputedStyle(group).direction === 'rtl'
      const start = rtl ? right : left
      const end = rtl ? left : right
      setMenuOffset(align === 'start' ? start : align === 'end' ? end : (start + end) / 2)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(group)
    if (trigger && kind === 'menu') observer.observe(trigger)
    return () => observer.disconnect()
  }, [group, trigger, kind, align])

  useLayoutEffect(() => {
    if (!panel || !group) return
    const groupRadius = getComputedStyle(group).borderTopLeftRadius
    const update = (): void => {
      connectEdges(group, panel, groupRadius)
      setResolvedSide(panel.dataset.side)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(panel)
    observer.observe(group)
    const position = new MutationObserver(update)
    position.observe(panel, { attributes: true, attributeFilter: ['data-side'] })
    if (panel.parentElement)
      position.observe(panel.parentElement, { attributes: true, attributeFilter: ['style'] })
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      observer.disconnect()
      position.disconnect()
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
      group.dataset.connected = 'false'
      group.style.removeProperty('--split-corners')
    }
  }, [group, panel])

  // CSS presence retains the same DOM during exit; WAAPI reverses from the current clipped extent.
  // Only the reveal is animated, so glyphs and the floating anchor never scale or move.
  useLayoutEffect(() => {
    if (!panel) return
    // Floating UI may flip after mounting. Wait for its positioned frame before choosing the reveal edge.
    if (!motion.current) panel.style.setProperty('clip-path', 'inset(0px 0px 100% 0px)')
    const frame = requestAnimationFrame(() => {
      const collapsed =
        panel.dataset.side === 'top' ? 'inset(100% 0px 0px 0px)' : 'inset(0px 0px 100% 0px)'
      const expanded = 'inset(0px 0px 0px 0px)'
      const previous = motion.current
        ? getComputedStyle(panel).clipPath
        : open
          ? collapsed
          : expanded
      motion.current?.cancel()
      const target = open ? expanded : collapsed
      panel.style.setProperty('clip-path', target)
      if (!panel.animate || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
      motion.current = panel.animate([{ clipPath: previous }, { clipPath: target }], {
        duration: open ? 240 : 160,
        easing: open ? 'cubic-bezier(.16,1,.3,1)' : 'cubic-bezier(.4,0,1,1)',
        fill: 'both'
      })
    })
    // Preserve the running animation for the next effect to sample on reversal.
    return () => cancelAnimationFrame(frame)
  }, [panel, open, resolvedSide])

  useLayoutEffect(
    () => () => {
      motion.current?.cancel()
      motion.current = null
    },
    [panel]
  )

  if (hideMenu) return null
  const Content = kind === 'menu' ? DropdownMenuContent : SplitPopoverPanel
  return (
    <Content
      {...props}
      ref={bind}
      side={side}
      align={align}
      alignOffset={alignOffset + (kind === 'menu' ? menuOffset : 0)}
      sideOffset={0}
      onInteractOutside={(event) => {
        onInteractOutside?.(event)
        // The retained closing layer must not dismiss a reopen from its own trigger.
        if (event.target instanceof Node && trigger?.contains(event.target)) event.preventDefault()
        if (open && !event.defaultPrevented) closeReason.current = 'outside'
      }}
      onEscapeKeyDown={(event) => {
        if (!open) return
        onEscapeKeyDown?.(event)
        if (!event.defaultPrevented) closeReason.current = 'escape'
      }}
      onCloseAutoFocus={(event) => {
        // Escape already ran the owner's focus policy; do not steal a subsequent Tab destination.
        if (closeReason.current === 'escape') event.preventDefault()
        else restoreCloseFocus(event)
      }}
      onKeyDownCapture={(event) => {
        // A focused descendant can receive input before the browser applies inert's focus update.
        if (!open) {
          event.preventDefault()
          event.stopPropagation()
        } else onKeyDownCapture?.(event)
      }}
      onClickCapture={(event) => {
        if (!open) {
          event.preventDefault()
          event.stopPropagation()
        } else onClickCapture?.(event)
      }}
      onOpenAutoFocus={onOpenAutoFocus}
      inert={!open || undefined}
      data-split-panel=""
      aria-hidden={!open || undefined}
      className={cn(
        'max-h-(--radix-popper-available-height) max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain',
        className,
        splitShape,
        'rounded-[calc(var(--radius-lg)+2px)] border-0 shadow-none dark:shadow-none',
        kind === 'menu' &&
          'dark:bg-[color-mix(in_srgb,var(--popover)_92%,var(--popover-foreground))] dark:[&>[data-slot=dropdown-menu-item][data-highlighted]]:bg-bg-400',
        'data-[state=closed]:pointer-events-none motion-safe:animate-[split-button-present_240ms] motion-safe:data-[state=closed]:animate-[split-button-dismiss_160ms]'
      )}
      style={{ ...style, ...(matchWidth && width ? { width, minWidth: width } : {}) }}
    />
  )
}
