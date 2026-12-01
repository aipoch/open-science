import { useEffect, useRef, useState, type RefObject } from 'react'
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  Clipboard,
  ChevronRight,
  GripVertical,
  IndentDecrease,
  IndentIncrease,
  Palette,
  Plus,
  Scissors,
  Send,
  Trash2,
  Type
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { blockMoveHistory, focusBlock, recordManuscriptEdit } from './block-move-history'
import { applyBlockStyle, applyManuscriptIndent, getManuscriptIndentState } from './block-format'
import { blockIcons } from './block-icons'
import {
  addManuscriptTableColumn,
  insertManuscriptTable,
  manuscriptTableCellAtSelection,
  removeManuscriptTableColumn
} from './live-markdown'
import { ManuscriptColors } from './ManuscriptColors'
import './ManuscriptBlockControls.css'

type Props = {
  editor: RefObject<HTMLDivElement | null>
  viewport: RefObject<HTMLDivElement | null>
  onChange: () => void
  onAskAI?: (quote: string) => void
  markdownOnly?: boolean
}

const blockTags = 'p,div,h1,h2,h3,h4,h5,h6,pre,blockquote,ul,ol,table,hr'
const styleTags = 'p,h1,h2,h3,h4,h5,h6,pre,blockquote,ul,ol'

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
  onChange,
  onAskAI,
  markdownOnly = false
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
  const [currentStyle, setCurrentStyle] = useState<string | null>(null)
  const [colors, setColors] = useState({ ink: '', fill: '', dark: false })
  const composing = useRef(false)
  const suppressClick = useRef(false)
  const edited = useRef(false)
  const changed = useRef(onChange)
  useEffect(() => {
    changed.current = onChange
  }, [onChange])

  function syncColors(block: HTMLElement | null): void {
    if (!block) return
    const computed = getComputedStyle(block)
    setColors({
      ink: block.style.color || '',
      fill: block.style.backgroundColor || '',
      dark: computed.colorScheme === 'dark'
    })
  }

  function openMenu(open: boolean): void {
    const block = target.current
    if (open) {
      syncColors(block)
      setCurrentStyle(
        block?.matches('ul') && block.querySelector(':scope > li > input[data-task-checkbox]')
          ? 'task'
          : (block?.localName ?? null)
      )
    }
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
    function enterHandle(): void {
      if (!gesture && !composing.current && target.current) openMenu(true)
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
    function keyboardMove(event: KeyboardEvent): void {
      if (
        event.defaultPrevented ||
        !event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        gesture ||
        menuOwner.current ||
        composing.current ||
        host.hasAttribute('aria-activedescendant') ||
        (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')
      )
        return
      const source = target.current
      if (!source || source.parentNode !== host) return
      event.preventDefault()
      event.stopPropagation()
      if (
        (event.key === 'ArrowUp' && !source.previousSibling) ||
        (event.key === 'ArrowDown' && !source.nextSibling)
      )
        return
      const to =
        event.key === 'ArrowUp' ? source.previousSibling : (source.nextSibling?.nextSibling ?? null)
      if (!history.current?.move(source, to)) return
      offered = source
      position(source)
      button.focus({ preventScroll: true })
      changed.current()
    }
    function down(event: PointerEvent): void {
      const source = target.current
      if (
        event.button !== 0 ||
        event.ctrlKey ||
        !source ||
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
      // Keep a menu opened by hover when the author simply clicks the handle. A deliberate drag
      // still closes it before moving the block.
      if (!gesture.dragging && menuOwner.current) openMenu(false)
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
    button.addEventListener('pointerenter', enterHandle, { signal })
    button.addEventListener('focus', focus, { signal })
    button.addEventListener('pointerdown', down, { signal })
    button.addEventListener('pointermove', move, { signal })
    button.addEventListener('pointerup', up, { signal })
    button.addEventListener('pointercancel', cancel, { signal })
    button.addEventListener('lostpointercapture', cancel, { signal })
    button.addEventListener('keydown', keyboardMove, { signal })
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

  function blockRange(host: HTMLElement, block: HTMLElement): Range {
    const range = host.ownerDocument.createRange()
    range.selectNodeContents(block)
    return range
  }

  function sendBlockToChat(): void {
    const host = editor.current
    if (!host || !menu || !onAskAI || menu.parentNode !== host || composing.current) return
    const range = blockRange(host, menu)
    host.focus({ preventScroll: true })
    const selection = host.ownerDocument.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    const quote = selection?.toString()
    if (quote?.trim()) {
      range.collapse(false)
      selection?.removeAllRanges()
      selection?.addRange(range)
      onAskAI(quote)
    }
    menuOwner.current = null
    setMenu(null)
  }

  function applyStyle(style: Parameters<typeof applyBlockStyle>[2]): void {
    const host = editor.current
    if (!host || !menu || menu.parentNode !== host || !menu.matches(styleTags) || composing.current)
      return
    const applied = applyBlockStyle(host, blockRange(host, menu), style)
    if (applied) {
      edited.current = true
      changed.current()
    }
    menuOwner.current = null
    setMenu(null)
  }

  function applyBlockCommand(command: string): void {
    const host = editor.current
    if (!host || !menu || menu.parentNode !== host || composing.current) return
    const range = blockRange(host, menu)
    if (command === 'indent' || command === 'outdent') {
      const state = getManuscriptIndentState(host, range)
      if (!state?.[command === 'indent' ? 'indent' : 'outdent']) return
      if (applyManuscriptIndent(host, range, command)) {
        edited.current = true
        changed.current()
      }
      menuOwner.current = null
      setMenu(null)
      return
    }
    if (command === 'copy' || command === 'cut') {
      host.focus({ preventScroll: true })
      const selection = host.ownerDocument.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
    } else focusBlock(host, menu)
    edited.current = host.ownerDocument.execCommand(command, false)
    if (command === 'cut' && edited.current) changed.current()
    menuOwner.current = null
    setMenu(null)
  }

  function canIndent(direction: 'indent' | 'outdent'): boolean {
    const host = editor.current
    return (
      !!host &&
      !!menu &&
      menu.parentNode === host &&
      !!getManuscriptIndentState(host, blockRange(host, menu))?.[direction]
    )
  }

  function applyColor(command: string, value: string): void {
    const host = editor.current
    if (!host || !menu || menu.parentNode !== host || composing.current) return
    host.focus({ preventScroll: true })
    const selection = host.ownerDocument.getSelection()
    const range = blockRange(host, menu)
    selection?.removeAllRanges()
    selection?.addRange(range)
    const doc = host.ownerDocument
    const useCss = !doc.queryCommandState?.('styleWithCSS')
    if (useCss) doc.execCommand('styleWithCSS', false, 'true')
    try {
      if (command === 'resetColors') {
        doc.execCommand('foreColor', false, 'inherit')
        doc.execCommand('hiliteColor', false, 'transparent')
      } else doc.execCommand(command, false, value)
    } finally {
      if (useCss) doc.execCommand('styleWithCSS', false, 'false')
    }
    edited.current = true
    changed.current()
    menuOwner.current = null
    setMenu(null)
  }

  function addBlock(
    kind:
      | 'paragraph'
      | 'heading1'
      | 'heading2'
      | 'heading3'
      | 'bulleted'
      | 'numbered'
      | 'task'
      | 'quote'
      | 'code'
      | 'table'
  ): void {
    const host = editor.current
    if (!host || !menu || menu.parentNode !== host || composing.current) return
    if (kind === 'table') {
      const range = host.ownerDocument.createRange()
      range.setStartAfter(menu)
      range.collapse(true)
      host.focus({ preventScroll: true })
      const selection = host.ownerDocument.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      if (!insertManuscriptTable(host, range)) return
    } else {
      const tags = {
        paragraph: 'p',
        heading1: 'h1',
        heading2: 'h2',
        heading3: 'h3',
        bulleted: 'ul',
        numbered: 'ol',
        task: 'ul',
        quote: 'blockquote',
        code: 'pre'
      } as const
      const parent = menu.parentNode
      if (!parent) return
      const anchor = menu.nextSibling
      const next = host.ownerDocument.createElement(tags[kind])
      if (kind === 'bulleted' || kind === 'numbered' || kind === 'task') {
        const item = host.ownerDocument.createElement('li')
        const body = host.ownerDocument.createElement('p')
        body.append(host.ownerDocument.createElement('br'))
        item.append(body)
        if (kind === 'task') {
          const checkbox = host.ownerDocument.createElement('input')
          checkbox.type = 'checkbox'
          checkbox.setAttribute('data-task-checkbox', '')
          checkbox.setAttribute('aria-label', t('Task list'))
          item.prepend(checkbox)
        }
        next.append(item)
      } else {
        next.append(host.ownerDocument.createElement('br'))
      }
      const place = (): void => {
        parent.insertBefore(next, anchor?.parentNode === parent ? anchor : null)
        focusBlock(host, next)
      }
      const undo = (): void => {
        next.remove()
        focusBlock(host, menu)
      }
      if (!recordManuscriptEdit(host, { redo: place, undo })) place()
    }
    edited.current = true
    changed.current()
    menuOwner.current = null
    setMenu(null)
  }

  const tableCell =
    menu?.matches('table') && editor.current ? manuscriptTableCellAtSelection(editor.current) : null
  const table = tableCell?.closest<HTMLTableElement>('table') ?? null
  const canDeleteColumn = Boolean(table && (table.rows[0]?.cells.length ?? 0) > 1)

  function addTableColumn(): void {
    const host = editor.current
    if (
      !host ||
      !menu ||
      menu.parentNode !== host ||
      !tableCell ||
      tableCell.closest('table') !== menu
    )
      return
    if (!addManuscriptTableColumn(host, tableCell)) return
    edited.current = true
    changed.current()
    menuOwner.current = null
    setMenu(null)
  }

  function deleteTableColumn(): void {
    const host = editor.current
    if (
      !host ||
      !menu ||
      menu.parentNode !== host ||
      !tableCell ||
      tableCell.closest('table') !== menu
    )
      return
    if (!removeManuscriptTableColumn(host, tableCell)) return
    edited.current = true
    changed.current()
    menuOwner.current = null
    setMenu(null)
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
            aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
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
            queueMicrotask(() => {
              returnOwner.current = null
            })
          }}
        >
          {onAskAI && (
            <>
              <DropdownMenuGroup>
                <DropdownMenuItem onSelect={sendBlockToChat}>
                  <Send size={15} />
                  {t('Send to chat')}
                </DropdownMenuItem>
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
            </>
          )}
          {menu?.matches('table') && (
            <>
              <DropdownMenuGroup>
                <DropdownMenuItem disabled={!tableCell} onSelect={addTableColumn}>
                  <Plus size={15} />
                  {t('Add column right')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!tableCell || !canDeleteColumn}
                  onSelect={deleteTableColumn}
                >
                  <Trash2 size={15} />
                  {t('Delete column')}
                </DropdownMenuItem>
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
            </>
          )}
          {menu?.matches(styleTags) && (
            <div className="ms-block-convert-grid" role="group" aria-label={t('Convert to')}>
              {(
                [
                  ['p', Type, 'Paragraph'],
                  ['h1', blockIcons.h1, 'Heading 1'],
                  ['h2', blockIcons.h2, 'Heading 2'],
                  ['h3', blockIcons.h3, 'Heading 3'],
                  ['ol', blockIcons.ol, 'Numbered list'],
                  ['ul', blockIcons.ul, 'Bulleted list'],
                  ['task', blockIcons.task, 'Task list'],
                  ['pre', blockIcons.pre, 'Code block'],
                  ['blockquote', blockIcons.blockquote, 'Block quote']
                ] as const
              ).map(([style, Icon, label]) => (
                <DropdownMenuItem
                  key={style}
                  className="ms-block-convert-item"
                  disabled={menu.localName === style}
                  data-active={currentStyle === style ? '' : undefined}
                  aria-pressed={currentStyle === style}
                  aria-label={t(label)}
                  title={t(label)}
                  onSelect={() => applyStyle(style)}
                >
                  <Icon size={16} aria-hidden="true" />
                </DropdownMenuItem>
              ))}
            </div>
          )}
          {!markdownOnly && (
            <>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <AlignLeft size={15} />
                  <span>{t('Alignment and indentation')}</span>
                  <ChevronRight size={15} aria-hidden="true" />
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="ms-block-align-menu">
                  {(
                    [
                      ['justifyLeft', AlignLeft, 'Align left'],
                      ['justifyCenter', AlignCenter, 'Align center'],
                      ['justifyRight', AlignRight, 'Align right'],
                      ['justifyFull', AlignJustify, 'Justify']
                    ] as const
                  ).map(([command, Icon, label]) => (
                    <DropdownMenuItem key={command} onSelect={() => applyBlockCommand(command)}>
                      <Icon size={16} aria-hidden="true" />
                      <span>{t(label)}</span>
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={!canIndent('indent')}
                    onSelect={() => applyBlockCommand('indent')}
                  >
                    <IndentIncrease size={16} aria-hidden="true" />
                    <span>{t('Increase indent')}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={!canIndent('outdent')}
                    onSelect={() => applyBlockCommand('outdent')}
                  >
                    <IndentDecrease size={16} aria-hidden="true" />
                    <span>{t('Decrease indent')}</span>
                  </DropdownMenuItem>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <Palette size={15} />
                  <span>{t('Color')}</span>
                  <ChevronRight size={15} aria-hidden="true" />
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent
                  className="ms-block-color-menu"
                  onPointerDown={(event) => event.stopPropagation()}
                >
                  <ManuscriptColors
                    ink={colors.ink}
                    fill={colors.fill}
                    dark={colors.dark}
                    apply={applyColor}
                    reset={() => applyColor('resetColors', '')}
                  />
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            </>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => applyBlockCommand('cut')}>
            <Scissors size={15} />
            {t('Cut')}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => applyBlockCommand('copy')}>
            <Clipboard size={15} />
            {t('Copy')}
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => {
              if (!menu || !editor.current) return
              const host = editor.current
              const parent = menu.parentNode
              if (!parent) return
              const anchor = menu.nextSibling
              const neighbor = menu.nextElementSibling ?? menu.previousElementSibling
              const remove = (): void => {
                menu.remove()
                host.focus({ preventScroll: true })
                if (neighbor instanceof HTMLElement && neighbor.parentNode === parent)
                  focusBlock(host, neighbor)
              }
              const restore = (): void => {
                parent.insertBefore(menu, anchor?.parentNode === parent ? anchor : null)
                focusBlock(host, menu)
              }
              if (!recordManuscriptEdit(host, { redo: remove, undo: restore })) remove()
              edited.current = true
              changed.current()
              menuOwner.current = null
              setMenu(null)
            }}
          >
            <Trash2 size={15} />
            {t('Delete')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Plus size={15} />
              <span>{t('Add below')}</span>
              <ChevronRight size={15} aria-hidden="true" />
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="ms-block-insert-menu">
              <div className="ms-block-insert-list">
                {(
                  [
                    ['paragraph', Type, 'Paragraph'],
                    ['heading1', blockIcons.h1, 'Heading 1'],
                    ['heading2', blockIcons.h2, 'Heading 2'],
                    ['heading3', blockIcons.h3, 'Heading 3'],
                    ['bulleted', blockIcons.ul, 'Bulleted list'],
                    ['numbered', blockIcons.ol, 'Numbered list'],
                    ['task', blockIcons.task, 'Task list'],
                    ['quote', blockIcons.blockquote, 'Block quote'],
                    ['code', blockIcons.pre, 'Code block'],
                    ['table', blockIcons.table, 'Table']
                  ] as const
                ).map(([kind, Icon, label]) => (
                  <DropdownMenuItem
                    key={kind}
                    className="ms-block-insert-item"
                    onSelect={() => addBlock(kind)}
                  >
                    <Icon size={16} aria-hidden="true" />
                    <span>{t(label)}</span>
                  </DropdownMenuItem>
                ))}
              </div>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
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
