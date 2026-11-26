import { useEffect, useRef, useState, type RefObject } from 'react'
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  Clipboard,
  Copy,
  GripVertical,
  IndentDecrease,
  IndentIncrease,
  Plus,
  Quote,
  Scissors,
  Trash2,
  Type
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { blockMoveHistory, focusBlock } from './block-move-history'
import './ManuscriptBlockControls.css'

type Props = {
  editor: RefObject<HTMLDivElement | null>
  viewport: RefObject<HTMLDivElement | null>
  onChange: () => void
}

const blockTags = 'p,div,h1,h2,h3,h4,h5,h6,pre,blockquote,ul,ol,table,hr'
const styleTags = 'p,h1,h2,h3,h4,h5,h6,pre,blockquote'

function rootBlock(host: HTMLElement, node: EventTarget | null): HTMLElement | null {
  if (!(node instanceof Node) || !host.contains(node)) return null
  let el = node instanceof Element ? node : node.parentElement
  while (el && el !== host && el.parentElement !== host) el = el.parentElement
  return el instanceof HTMLElement && el.parentElement === host && el.matches(blockTags) ? el : null
}

// Used for the gaps between blocks, the gutter, and captured drag pointers. Root blocks follow
// vertical document flow; don't read layout for every block in a long manuscript on pointermove.
function blockAtY(host: HTMLElement, y: number): HTMLElement | null {
  const children = host.children
  let low = 0,
    high = children.length - 1
  while (low < high) {
    const mid = (low + high) >>> 1
    if (children[mid].getBoundingClientRect().bottom < y) low = mid + 1
    else high = mid
  }
  return rootBlock(host, children[low] ?? null)
}

type Gesture = { id: number; source: HTMLElement; x: number; y: number; dragging: boolean }

export default function ManuscriptBlockControls({
  editor,
  viewport,
  onChange
}: Props): React.JSX.Element {
  const { t } = useTranslation()
  const handle = useRef<HTMLButtonElement>(null)
  const line = useRef<HTMLDivElement>(null)
  const marker = useRef<HTMLDivElement>(null)
  const history = useRef<ReturnType<typeof blockMoveHistory> | null>(null)
  const target = useRef<HTMLElement | null>(null)
  const menuOwner = useRef<HTMLElement | null>(null)
  const returnOwner = useRef<HTMLElement | null>(null)
  const [menu, setMenu] = useState<HTMLElement | null>(null)
  const composing = useRef(false)
  const suppressClick = useRef(false)
  const edited = useRef(false)
  const changed = useRef(onChange)
  useEffect(() => {
    changed.current = onChange
  }, [onChange])

  function openMenu(open: boolean): void {
    const block = target.current
    menuOwner.current =
      open &&
      block?.parentNode === editor.current &&
      !composing.current &&
      !editor.current?.hasAttribute('aria-activedescendant')
        ? block
        : null
    if (open) edited.current = false
    setMenu(menuOwner.current)
  }

  useEffect(() => {
    const host = editor.current!,
      port = viewport.current!,
      button = handle.current!,
      indicator = line.current!
    const frame = port.parentElement!,
      doc = host.ownerDocument
    const moves = blockMoveHistory(host, marker.current!)
    history.current = moves
    let gesture: Gesture | null = null
    let pending = 0
    let point: { x: number; y: number } | null = null
    let caretBlock: HTMLElement | null = null
    let offered: HTMLElement | null = null

    function syncAvailability(): void {
      button.tabIndex = composing.current || host.hasAttribute('aria-activedescendant') ? -1 : 0
      if (button.tabIndex < 0) reset()
    }
    const attributes = new MutationObserver(syncAvailability)
    attributes.observe(host, { attributes: true, attributeFilter: ['aria-activedescendant'] })

    function position(block: HTMLElement | null): void {
      if (!block || block.parentNode !== host) {
        delete button.dataset.visible
        target.current = null
        return
      }
      const bounds = port.getBoundingClientRect()
      const rect = block.getBoundingClientRect()
      if (
        rect.bottom <= bounds.top ||
        rect.top >= bounds.bottom ||
        composing.current ||
        host.hasAttribute('aria-activedescendant')
      ) {
        delete button.dataset.visible
        target.current = null
        return
      }
      const base = frame.getBoundingClientRect()
      target.current = block
      button.dataset.visible = ''
      // Keep the gutter control visually separate from the manuscript text instead of
      // pinning it directly to the padded content edge.
      button.style.left = `${Math.max(0, rect.left - base.left - button.offsetWidth - 8)}px`
      button.style.top = `${Math.max(bounds.top, Math.min(rect.top, bounds.bottom - button.offsetHeight)) - base.top}px`
    }
    function destination(
      x: number,
      y: number
    ): { before: ChildNode | null; rect: DOMRect; after: boolean } | null {
      const bounds = port.getBoundingClientRect()
      if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return null
      const block = blockAtY(host, y)
      if (!block) return null
      const rect = block.getBoundingClientRect(),
        after = y >= (rect.top + rect.bottom) / 2
      return { before: after ? block.nextSibling : block, rect, after }
    }
    function refresh(): void {
      pending = 0
      if (gesture?.dragging && point) {
        const drop = destination(point.x, point.y)
        indicator.hidden =
          !drop || drop.before === gesture.source || drop.before === gesture.source.nextSibling
        if (drop) {
          const base = frame.getBoundingClientRect()
          indicator.style.left = `${drop.rect.left - base.left}px`
          indicator.style.width = `${drop.rect.width}px`
          indicator.style.top = `${(drop.after ? drop.rect.bottom : drop.rect.top) - base.top}px`
          const bounds = port.getBoundingClientRect()
          const delta = point.y < bounds.top + 28 ? -10 : point.y > bounds.bottom - 28 ? 10 : 0
          if (
            delta &&
            (delta < 0
              ? port.scrollTop > 0
              : port.scrollTop + port.clientHeight < port.scrollHeight)
          ) {
            port.scrollTop += delta
            schedule()
          }
        }
      } else if (!gesture) position(menuOwner.current ?? offered)
    }
    function schedule(): void {
      if (!pending) pending = requestAnimationFrame(refresh)
    }
    function hover(event: PointerEvent): void {
      if (gesture || menuOwner.current) return
      if (event.buttons || composing.current) {
        offered = null
        schedule()
        return
      }
      offered = rootBlock(host, event.target)
      if (!offered && event.target === host) offered = blockAtY(host, event.clientY)
      schedule()
    }
    function leave(event: PointerEvent): void {
      if (
        button.contains(event.relatedTarget as Node | null) ||
        gesture ||
        menuOwner.current ||
        doc.activeElement === button
      )
        return
      offered = null
      schedule()
    }
    function rememberCaret(): void {
      caretBlock = rootBlock(host, doc.getSelection()?.focusNode ?? null)
    }
    function focus(): void {
      if (menuOwner.current || gesture) return
      offered =
        (returnOwner.current?.parentNode === host ? returnOwner.current : null) ??
        (caretBlock?.parentNode === host ? caretBlock : null) ??
        target.current ??
        rootBlock(host, host.firstElementChild)
      offered?.scrollIntoView?.({ block: 'nearest' })
      position(offered)
    }
    function down(event: PointerEvent): void {
      const source = target.current
      if (
        event.button !== 0 ||
        event.ctrlKey ||
        !source ||
        menuOwner.current ||
        gesture ||
        composing.current ||
        host.hasAttribute('aria-activedescendant')
      )
        return
      event.preventDefault() // Radix normally opens on pointerdown; wait to distinguish a drag.
      suppressClick.current = false
      gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, source, dragging: false }
      button.setPointerCapture(event.pointerId)
    }
    function move(event: PointerEvent): void {
      if (gesture?.id !== event.pointerId || !gesture) return
      if (!gesture.dragging && Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < 5)
        return
      gesture.dragging = suppressClick.current = true
      button.dataset.dragging = ''
      point = { x: event.clientX, y: event.clientY }
      schedule()
    }
    function cancel(): void {
      const active = gesture
      gesture = point = null
      indicator.hidden = true
      delete button.dataset.dragging
      if (active && button.hasPointerCapture(active.id)) button.releasePointerCapture(active.id)
    }
    function up(event: PointerEvent): void {
      if (!gesture || gesture.id !== event.pointerId) return
      const { source, dragging } = gesture
      cancel()
      const drop = dragging && destination(event.clientX, event.clientY)
      if (drop && moves.move(source, drop.before)) changed.current()
      position((offered = source))
    }
    function escape(event: KeyboardEvent): void {
      if (gesture && event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        suppressClick.current = true
        cancel()
      }
    }
    function reset(): void {
      offered = null
      position(null)
    }
    function composingStart(): void {
      composing.current = true
      cancel()
      syncAvailability()
    }
    function composingEnd(): void {
      composing.current = false
      syncAvailability()
    }
    const resize = new ResizeObserver(schedule)
    resize.observe(port)
    resize.observe(host)
    const listeners = new AbortController(),
      { signal } = listeners
    port.addEventListener('pointermove', hover, { signal })
    port.addEventListener('pointerleave', leave, { signal })
    port.addEventListener('scroll', schedule, { signal, passive: true })
    button.addEventListener('pointerleave', leave, { signal })
    button.addEventListener('focus', focus, { signal })
    button.addEventListener('pointerdown', down, { signal })
    button.addEventListener('pointermove', move, { signal })
    button.addEventListener('pointerup', up, { signal })
    button.addEventListener('pointercancel', cancel, { signal })
    button.addEventListener('lostpointercapture', cancel, { signal })
    host.addEventListener('blur', rememberCaret, { signal })
    host.addEventListener('input', reset, { signal })
    host.addEventListener('pointerdown', reset, { signal })
    host.addEventListener('compositionstart', composingStart, { signal })
    host.addEventListener('compositionend', composingEnd, { signal })
    doc.addEventListener('keydown', escape, { signal, capture: true })
    return () => {
      listeners.abort()
      resize.disconnect()
      attributes.disconnect()
      cancel()
      cancelAnimationFrame(pending)
      moves.dispose()
      history.current = null
    }
  }, [editor, viewport])

  useEffect(() => {
    if (!menu || !editor.current) return
    const observer = new MutationObserver(() => {
      if (menu.parentNode !== editor.current) {
        menuOwner.current = null
        setMenu(null)
      }
    })
    observer.observe(editor.current, { childList: true })
    return () => observer.disconnect()
  }, [editor, menu])

  function apply(action: 'style' | 'command', value?: string): void {
    const host = editor.current
    if (!host || menu?.parentNode !== host || composing.current) return
    if (action === 'style') {
      if (!menu.matches(styleTags)) return
      focusBlock(host, menu)
      edited.current = host.ownerDocument.execCommand('formatBlock', false, value)
      return
    }
    if (value === 'copy' || value === 'cut') {
      host.focus({ preventScroll: true })
      const range = host.ownerDocument.createRange()
      range.selectNodeContents(menu)
      const selection = host.ownerDocument.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
    } else focusBlock(host, menu)
    edited.current = host.ownerDocument.execCommand(value ?? '', false)
    if (value === 'cut') changed.current()
  }

  function addBelow(): void {
    const host = editor.current
    if (!host || menu?.parentNode !== host || composing.current) return
    const paragraph = host.ownerDocument.createElement('p')
    paragraph.append(host.ownerDocument.createElement('br'))
    menu.after(paragraph)
    focusBlock(host, paragraph)
    edited.current = true
    changed.current()
  }

  return (
    <>
      <DropdownMenu open={!!menu} onOpenChange={openMenu} modal={false}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            ref={handle}
            className="ms-block-handle"
            aria-label={t('Block actions')}
            onClick={(event) => {
              if (!menu && (!suppressClick.current || event.detail === 0)) openMenu(true)
            }}
          >
            <GripVertical size={16} aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          className="ms-block-menu"
          aria-label={t('Block actions')}
          side="right"
          align="start"
          onEscapeKeyDown={() => {
            returnOwner.current = menuOwner.current
          }}
          onCloseAutoFocus={(event) => {
            if (edited.current) event.preventDefault()
            // Radix restores trigger focus synchronously after this callback on Escape.
            queueMicrotask(() => {
              returnOwner.current = null
            })
          }}
        >
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Type size={15} />
              {t('Block style')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem
                disabled={!menu?.matches(styleTags) || menu.localName === 'p'}
                onSelect={() => apply('style', 'p')}
              >
                <Type size={15} />
                {t('Paragraph')}
              </DropdownMenuItem>
              {[1, 2, 3, 4, 5, 6].map((level) => (
                <DropdownMenuItem
                  key={level}
                  disabled={!menu?.matches(styleTags) || menu.localName === `h${level}`}
                  onSelect={() => apply('style', `h${level}`)}
                >
                  {t('Heading {{level}}', { level })}
                </DropdownMenuItem>
              ))}
              <DropdownMenuItem
                disabled={!menu?.matches(styleTags)}
                onSelect={() => apply('style', 'blockquote')}
              >
                <Quote size={15} />
                {t('Block quote')}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!menu?.matches(styleTags)}
                onSelect={() => apply('style', 'pre')}
              >
                {t('Code block')}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <AlignLeft size={15} />
              {t('Alignment and indentation')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {(
                [
                  ['justifyLeft', AlignLeft, 'Align left'],
                  ['justifyCenter', AlignCenter, 'Align center'],
                  ['justifyRight', AlignRight, 'Align right'],
                  ['justifyFull', AlignJustify, 'Justify']
                ] as const
              ).map(([command, Icon, label]) => (
                <DropdownMenuItem key={command} onSelect={() => apply('command', command)}>
                  <Icon size={15} />
                  {t(label)}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => apply('command', 'indent')}>
                <IndentIncrease size={15} />
                {t('Increase indent')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => apply('command', 'outdent')}>
                <IndentDecrease size={15} />
                {t('Decrease indent')}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={addBelow}>
            <Plus size={15} />
            {t('Add below')}
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => {
              if (!menu || !editor.current) return
              const copy = menu.cloneNode(true)
              menu.after(copy)
              focusBlock(editor.current, copy as HTMLElement)
              edited.current = true
              changed.current()
            }}
          >
            <Copy size={15} />
            {t('Duplicate')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => apply('command', 'copy')}>
            <Clipboard size={15} />
            {t('Copy')}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => apply('command', 'cut')}>
            <Scissors size={15} />
            {t('Cut')}
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => {
              if (!menu || !editor.current) return
              const next = menu.nextElementSibling ?? menu.previousElementSibling
              menu.remove()
              editor.current.focus({ preventScroll: true })
              if (next instanceof HTMLElement) focusBlock(editor.current, next)
              edited.current = true
              changed.current()
            }}
          >
            <Trash2 size={15} />
            {t('Delete')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <div hidden ref={line} className="ms-block-drop-indicator" aria-hidden="true" />
      <div
        ref={marker}
        className="ms-block-history"
        tabIndex={-1}
        contentEditable
        suppressContentEditableWarning
        aria-hidden="true"
      />
    </>
  )
}
