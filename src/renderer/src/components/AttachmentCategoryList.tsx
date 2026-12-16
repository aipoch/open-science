import { Folder, FolderInput, ListCollapse, ArrowLeft, ArrowRight } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import {
  packageAttachmentCategoryPath,
  type PackageAttachmentDraft
} from '../../../shared/package-attachment'
import {
  categoryDrag,
  type CategoryDrag,
  type CategoryPlan,
  type Placement
} from './package-category-drag'
import { useOverlayLayer } from './ui/overlay-layer'
import { cn } from '@/lib/utils'

const edgeRadius = 14
const indent = 32
const pointerGap = 8

function scrollSpeed(list: HTMLElement, x: number, y: number): number {
  const box = list.getBoundingClientRect()
  const band = Math.min(80, box.height / 4)
  const distance = Math.min(y - box.top, box.bottom - y)
  if (!band || distance >= band || distance < -40 || x < box.left || x >= box.right) return 0
  // Tolerate vertical overshoot for scrolling only. Drops still require a hit inside the list.
  const hitY = Math.min(box.bottom - 1, Math.max(box.top + 1, y))
  if (!list.contains(list.ownerDocument.elementFromPoint(x, hitY))) return 0
  const proximity = 1 - Math.max(0, distance) / band
  const speed = 120 * proximity + 600 * proximity ** 2
  return y < box.top + band ? -speed : speed
}

interface Boundary {
  key: string
  depth: number
  x: number
}
interface Gesture {
  drag: CategoryDrag
  boundary?: Boundary
  zone?: HTMLElement
}
interface Destination {
  id: string
  name: string
  placement: Placement
  plan: CategoryPlan
}
interface Preview {
  x: number
  y: number
  drag: CategoryDrag
  destination?: Destination
  line?: { left: number; top: number }
  level?: { depth: number; less: boolean; more: boolean }
  zone?: {
    left: number
    top: number
    width: number
    height: number
    flatten: boolean
    inside: boolean
  }
}

function previewAt(
  list: HTMLFieldSetElement,
  draft: PackageAttachmentDraft,
  gesture: Gesture,
  x: number,
  y: number
): Preview {
  const { drag } = gesture
  const view: Preview = { x, y, drag }
  const bounds = list.getBoundingClientRect()
  const previous = gesture.zone
  gesture.zone = undefined
  if (!list.contains(list.ownerDocument.elementFromPoint(x, y))) {
    gesture.boundary = undefined
    return view
  }

  // A child edge can run right through the labels of an expanded drop zone.
  // Keep the visible center strip active, without covering the outer sort edges.
  const active = previous?.getBoundingClientRect()
  const overLabels =
    active &&
    x >= active.left &&
    x < active.right &&
    y > active.top + edgeRadius &&
    y < active.bottom - edgeRadius &&
    Math.abs(y - (Math.max(active.top, bounds.top) + Math.min(active.bottom, bounds.bottom)) / 2) <=
      edgeRadius
  const slots = new Map<number, Destination>()
  let target: HTMLElement | undefined
  let edge = 0
  const folders = list.querySelectorAll<HTMLElement>('[data-attachment-category-id]')
  for (const el of folders) {
    const box = el.getBoundingClientRect()
    if (!box.height) continue
    if (y >= box.top && y <= box.bottom && x >= box.left && x <= box.right) target = el
    const before = Math.abs(y - box.top) <= edgeRadius
    if (!before && Math.abs(y - box.bottom) > edgeRadius) continue
    edge = before ? box.top : box.bottom
    const id = el.dataset.attachmentCategoryId!
    const path = packageAttachmentCategoryPath(draft.categories, id)
    const name = path.at(-1)!.name
    const placement = before ? 'before' : 'after'
    slots.set(path.length, { id, name, placement, plan: drag.plan(id, placement) })
    if (!before && !slots.has(path.length + 1)) {
      const plan = drag.plan(id, 'inside')
      if (!plan.error) slots.set(path.length + 1, { id, name, placement: 'inside', plan })
    }
  }

  if (slots.size && !overLabels) {
    // A subtree's bottom and the next sibling's top share one edge. Pick a
    // level there, then step only on deliberate horizontal movement.
    gesture.zone = previous
    const depths = [...slots.keys()].sort((a, b) => a - b)
    const choices = depths.filter((d) => !slots.get(d)!.plan.error)
    const key = depths.map((d) => slots.get(d)!.id + slots.get(d)!.placement).join('/')
    if (gesture.boundary?.key !== key) {
      const level = packageAttachmentCategoryPath(draft.categories, drag.source.id).length
      gesture.boundary = {
        key,
        x,
        depth: depths.reduce((a, b) => (Math.abs(b - level) < Math.abs(a - level) ? b : a))
      }
    }
    const cursor = gesture.boundary
    const direction = Math.sign(x - cursor.x)
    while (direction && Math.abs(x - cursor.x) >= indent * 0.62) {
      const next =
        direction > 0
          ? choices.find((d) => d > cursor.depth)
          : choices.findLast((d) => d < cursor.depth)
      if (next === undefined) {
        cursor.x = x
        break
      }
      cursor.x += direction * indent
      cursor.depth = next
    }
    const depth = cursor.depth
    const destination = slots.get(depth)!
    const less = choices.some((d) => d < depth)
    const more = choices.some((d) => d > depth)
    if (!destination.plan.error || less || more) view.level = { depth, less, more }
    if (!destination.plan.error) {
      const rootIcon = list.querySelector('[data-category-icon]')!.getBoundingClientRect()
      view.line = {
        left: rootIcon.left - bounds.left + rootIcon.width / 2 + (depth - 1) * indent,
        top: edge - bounds.top + list.scrollTop
      }
    }
    return { ...view, destination }
  }

  gesture.boundary = undefined
  if (!target) return view
  // Keep the expanded target while crossing its contents. A nested title can
  // still be selected directly without collapsing the parent first.
  if (previous && previous !== target && previous.contains(target)) {
    const label = target.querySelector('[data-category-name]')?.getBoundingClientRect()
    if (!label || x < label.left - 24 || x > label.right + 8 || y < label.top || y > label.bottom)
      target = previous
  }
  const id = target.dataset.attachmentCategoryId!
  const name = draft.categories.find((c) => c.id === id)!.name
  const box = target.getBoundingClientRect()
  const flatten = drag.plan(id, 'flatten')
  const inside = drag.plan(id, 'inside')
  const left = x < box.left + box.width / 2
  view.destination = {
    id,
    name,
    placement: left ? 'flatten' : 'inside',
    plan: left ? flatten : inside
  }
  if (!flatten.error || !inside.error) {
    gesture.zone = target
    const top = Math.max(box.top, bounds.top)
    view.zone = {
      left: box.left - bounds.left,
      top: top - bounds.top + list.scrollTop,
      width: box.width,
      height: Math.min(box.bottom, bounds.bottom) - top,
      flatten: !flatten.error,
      inside: !inside.error
    }
  }
  return view
}

function DragPreview({ view }: { view: Preview }): React.JSX.Element {
  const { t } = useTranslation()
  const layer = useOverlayLayer()
  const { drag, destination, line, level, zone, x, y } = view
  const { source, count } = drag
  const name = destination?.name
  function hint(): string {
    if (!destination) return t('Drag between categories to reorder or onto a category to move')
    switch (destination.plan.error) {
      case 'cycle':
        return t('Cannot move a category into itself or its descendants')
      case 'duplicate':
        return t('A category with this name already exists here')
      case 'depth':
        return t('Categories can be up to four levels deep')
      case 'empty':
        return t('There are no files to flatten')
      case 'unchanged':
        return t('Already in this position')
    }
    switch (destination.placement) {
      case 'before':
        return t('Release to move before “{{name}}”', { name })
      case 'after':
        return t('Release to move after “{{name}}”', { name })
      case 'inside':
        return t('Release to add as a subcategory of “{{name}}”', { name })
      case 'flatten':
        return t('Release to move all files into “{{name}}” and remove all source categories', {
          name
        })
    }
  }
  const half = (side: 'flatten' | 'inside'): string =>
    cn(
      'flex min-w-0 items-center justify-center gap-1 rounded-lg px-1 text-center text-xs font-medium text-muted-foreground',
      !zone?.[side]
        ? 'opacity-50'
        : destination?.placement === side &&
            'bg-primary/15 text-primary ring-2 ring-primary ring-inset'
    )
  return (
    <>
      {line && (
        <div
          data-slot="category-sort-line"
          aria-hidden
          className="pointer-events-none absolute right-3 z-10 h-[4px] -translate-y-1/2 rounded-full bg-primary"
          style={{ left: line.left, top: line.top }}
        >
          <span className="absolute top-1/2 left-0 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary" />
        </div>
      )}
      {zone && (
        <div
          data-slot="category-drop-zones"
          aria-hidden
          className="pointer-events-none absolute z-10 grid grid-cols-2 rounded-lg bg-popover/80 shadow-xs ring-1 ring-border ring-inset backdrop-blur-[1px]"
          style={{ top: zone.top, left: zone.left, width: zone.width, height: zone.height }}
        >
          <div className={half('flatten')}>
            <ListCollapse className="size-4 shrink-0" />
            {t('Flatten all files')}
          </div>
          <div className={half('inside')}>
            <FolderInput className="size-4 shrink-0" />
            {t('Add as subcategory')}
          </div>
        </div>
      )}
      {createPortal(
        <div
          data-slot="category-drag-preview"
          aria-hidden
          className="pointer-events-none fixed flex max-w-[min(22rem,calc(100vw-1rem))] flex-col items-start gap-1 text-xs"
          style={{
            zIndex: layer + 10,
            left: Math.max(8, Math.min(x + pointerGap, window.innerWidth - 360)),
            ...(y > 150 ? { bottom: window.innerHeight - y + pointerGap } : { top: y + pointerGap })
          }}
        >
          <div className="flex max-w-full items-center gap-2 rounded-lg border bg-popover px-2.5 py-1.5 text-popover-foreground shadow-menu">
            <Folder className="size-4 shrink-0 text-primary" />
            <span className="truncate font-medium">{source.name}</span>
            <span className="shrink-0 text-muted-foreground">
              {t('{{count}} files', { count, defaultValue_one: '{{count}} file' })}
            </span>
            {level && (
              <span className="flex shrink-0 items-center gap-1 border-s ps-2 text-primary">
                {level.less && <ArrowLeft className="size-3" />}
                {t('Level {{level}}', { level: level.depth })}
                {level.more && <ArrowRight className="size-3" />}
              </span>
            )}
          </div>
          <div className="max-w-full rounded-md bg-text-000 px-2 py-1 wrap-anywhere text-bg-000 shadow-md">
            {hint()}
          </div>
        </div>,
        document.body
      )}
    </>
  )
}

export function AttachmentCategoryList({
  children,
  draft,
  disabled,
  canDrag,
  onMove
}: {
  children: ReactNode
  draft: PackageAttachmentDraft
  disabled: boolean
  canDrag: boolean
  onMove: (next: PackageAttachmentDraft, parentId?: string) => void
}): React.JSX.Element {
  const [preview, setPreview] = useState<Preview>()
  const displayed = useRef<Preview | undefined>(undefined)
  useLayoutEffect(() => {
    displayed.current = preview
  }, [preview])
  const cancel = useRef<() => void>(null)
  const suppressClick = useRef(false)
  useLayoutEffect(() => () => cancel.current?.(), [draft, disabled, canDrag])

  function start(event: PointerEvent<HTMLFieldSetElement>): void {
    if (!event.isPrimary || event.button !== 0 || cancel.current) return
    suppressClick.current = false
    if (disabled || !canDrag || !(event.target instanceof Element)) return
    const button = event.target.closest<HTMLButtonElement>('[data-category-trigger]')
    const source = button?.closest<HTMLElement>('[data-attachment-category-id]')
    const list = event.currentTarget
    if (!button || !source || !list.contains(source)) return
    const { pointerId, clientX, clientY } = event
    const gesture: Gesture = { drag: categoryDrag(draft, source.dataset.attachmentCategoryId!) }
    let x = clientX,
      y = clientY,
      frame = 0,
      lastTime = 0,
      remainder = 0
    const controller = new AbortController()
    const { signal } = controller
    function finish(): void {
      controller.abort()
      cancelAnimationFrame(frame)
      source?.removeAttribute('data-moving')
      cancel.current = null
      setPreview(undefined)
    }
    function scrollAtEdge(now: number): void {
      frame = 0
      const speed = scrollSpeed(list, x, y)
      if (!speed) return
      // Carry fractional pixels at low speeds and cap long frames to avoid jumps.
      const elapsed = Math.max(0, Math.min(32, now - lastTime))
      lastTime = now
      const delta = remainder + (speed * elapsed) / 1000
      const step = Math.trunc(delta)
      remainder = delta - step
      if (step) {
        const top = list.scrollTop
        list.scrollTop += step
        if (list.scrollTop === top) return
      }
      frame = requestAnimationFrame(scrollAtEdge)
    }
    cancel.current = finish
    button.setPointerCapture(pointerId)
    button.addEventListener(
      'pointermove',
      (e) => {
        if (e.pointerId !== pointerId) return
        x = e.clientX
        y = e.clientY
        if (!suppressClick.current && Math.hypot(x - clientX, y - clientY) < 5) return
        if (!suppressClick.current) source.dataset.moving = ''
        suppressClick.current = true
        setPreview(previewAt(list, draft, gesture, x, y))
        if (!frame && list.scrollHeight > list.clientHeight) {
          lastTime = performance.now()
          remainder = 0
          frame = requestAnimationFrame(scrollAtEdge)
        }
      },
      { signal }
    )
    button.addEventListener(
      'pointerup',
      (e) => {
        if (e.pointerId !== pointerId) return
        // Scrolling can move a different drop action under a stationary pointer
        // before React has shown its preview. Never commit an unseen action.
        const shown = displayed.current
        const destination = shown?.drag === gesture.drag ? shown.destination : undefined
        const hit = destination && previewAt(list, draft, gesture, e.clientX, e.clientY).destination
        finish()
        if (
          destination?.plan.apply &&
          hit?.id === destination.id &&
          hit.placement === destination.placement
        )
          onMove(destination.plan.apply(), destination.plan.parentId)
      },
      { signal }
    )
    list.addEventListener(
      'scroll',
      () => {
        if (suppressClick.current) setPreview(previewAt(list, draft, gesture, x, y))
      },
      { signal }
    )
    button.addEventListener('lostpointercapture', finish, { signal })
    button.addEventListener('pointercancel', finish, { signal })
    window.addEventListener('blur', finish, { signal })
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key !== 'Escape') return
        e.preventDefault()
        e.stopPropagation()
        finish()
      },
      { capture: true, signal }
    )
  }
  return (
    <fieldset
      disabled={disabled}
      className={cn(
        'relative min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-1',
        draft.categories.length > 0 && 'py-4',
        canDrag && !disabled && '[&_[data-category-trigger]]:cursor-grab',
        preview && [
          'cursor-grabbing select-none [&_[data-category-trigger]]:cursor-grabbing',
          '[&_[data-moving]]:opacity-35 [&_[data-moving]_[data-category-trigger]]:outline-none!',
          '[&_[data-slot=attachment-row-actions]]:opacity-0! [&_[data-category-row]]:bg-transparent! [&_[data-package-note-row]]:bg-transparent!'
        ]
      )}
      onPointerDown={start}
      onClickCapture={(e) => {
        if (suppressClick.current && e.detail > 0) {
          e.stopPropagation()
          e.preventDefault()
          suppressClick.current = false
        }
      }}
    >
      {children}
      {/* Keep the fieldset's direct children stable when switching drop indicators.
          Chromium can otherwise recreate its anonymous scroller and lose scrollTop. */}
      <div className="pointer-events-none absolute inset-0">
        {preview && <DragPreview view={preview} />}
      </div>
    </fieldset>
  )
}
