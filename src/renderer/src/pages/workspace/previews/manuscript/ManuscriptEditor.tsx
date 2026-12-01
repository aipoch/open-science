import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState
} from 'react'
import type { KeyboardEvent } from 'react'
import { ManuscriptLinkHover } from './ManuscriptLinkHover'
import ManuscriptToolbar, { type StyleChoice, type ToolbarPanel } from './ManuscriptToolbar'
import { alignCommands, markCommands } from './toolbar-commands'
import {
  applyBlockStyle,
  getBlockStyle,
  handleTaskCheckboxClick,
  applyManuscriptIndent,
  getManuscriptIndentState
} from './block-format'
import { editManuscriptLink, linkAt, manuscriptLinkRange } from './manuscript-link'
import { useTranslation } from 'react-i18next'
import ManuscriptBlockControls from './ManuscriptBlockControls'
import {
  handleLiveMarkdownInput,
  handleLiveMarkdownKeyDown,
  handleLiveMarkdownPaste,
  handleManuscriptTableTab,
  insertManuscriptTable
} from './live-markdown'
import './manuscript-tables.css'
import { editorDomToMarkdown, markdownToEditorDom } from './markdown-codec'
import { blockIcons } from './block-icons'
import { slashRange, slashGroups, positionSlashMenu } from './slash-commands'
import { editorRange, positionPlaceholder, positionToolbar } from './selection-overlays'
import './ManuscriptEditor.css'

export type ManuscriptEditorHandle = {
  getMarkdown: () => string
  reset: (markdown: string) => void
  hasUnsupportedFormatting: () => boolean
}

type Props = {
  initialMarkdown: string
  documentName: string
  onAskAI?: (quote: string) => void
  onDirtyChange?: (dirty: boolean) => void
  onSave?: () => void | Promise<void>
  saving?: boolean
  saveError?: string
  onViewLatest?: () => void
  hasConflict?: boolean
}

const headings = [1, 2, 3, 4, 5, 6] as const
const stateCommands = [...markCommands, ...alignCommands]
// Markdown can only round-trip a subset of the browser's rich-text DOM. These inline
// styles are deliberately editor-only, so a save-capable manuscript must not contain
// them; otherwise Save would silently discard what the author just applied.
const unsupportedFormatting =
  'u, font, [data-manuscript-indent], [style*="text-align"], [style*="text-decoration"], [style*="margin-left"], [style*="color"], [style*="background"]'
const containsUnsupportedFormatting = (host: HTMLElement | null): boolean =>
  Boolean(host?.querySelector(unsupportedFormatting))

function placeSelection(host: HTMLElement, range: Range): void {
  host.focus({ preventScroll: true })
  const selection = host.ownerDocument.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

const ManuscriptEditor = forwardRef<ManuscriptEditorHandle, Props>(function ManuscriptEditor(
  {
    initialMarkdown,
    documentName,
    onAskAI,
    onDirtyChange,
    onSave,
    saving = false,
    saveError,
    onViewLatest,
    hasConflict = false
  },
  ref
): React.JSX.Element {
  const { t } = useTranslation()
  const id = useId()
  const markdownOnly = Boolean(onSave)
  const editor = useRef<HTMLDivElement>(null)
  const sheet = useRef<HTMLDivElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const toolbar = useRef<HTMLDivElement>(null)
  const placeholder = useRef<HTMLSpanElement>(null)
  const frame = useRef(0)
  const selecting = useRef(false)
  const linkHovering = useRef(false)
  const initial = useRef(initialMarkdown)
  const baseline = useRef('')
  const savedRange = useRef<Range | null>(null)
  const dirtyRef = useRef(false)
  const composing = useRef(false)
  const [block, setBlock] = useState<ReturnType<typeof getBlockStyle>>('p')
  const [link, setLink] = useState<string | null>(null)
  const [panel, setPanel] = useState<ToolbarPanel>(null)
  const [indentState, setIndentState] = useState({ indent: true, outdent: false })
  const [colors, setColors] = useState({ ink: '', fill: '', dark: false })
  const [marks, setMarks] = useState('')
  const [menu, setMenu] = useState<
    (ReturnType<typeof positionSlashMenu> & { query: string; index: number }) | null
  >(null)

  useLayoutEffect(() => {
    const host = editor.current!
    host.replaceChildren(markdownToEditorDom(initial.current, host.dataset.taskLabel))
    baseline.current = host.innerHTML
  }, [])

  // Focusing the URL field stops Chromium painting the native editor selection. Paint
  // the retained range without adding markup to the manuscript or stealing input focus.
  useLayoutEffect(() => {
    const range = savedRange.current
    if (panel !== 'link' || !range || !globalThis.CSS?.highlights) return
    const name = 'manuscript-link-selection'
    const highlight = CSS.highlights.get(name) ?? new Highlight()
    highlight.add(range)
    CSS.highlights.set(name, highlight)
    return () => {
      highlight.delete(range)
      if (!highlight.size) CSS.highlights.delete(name)
    }
  }, [panel])

  const captureSelection = useCallback(() => {
    const host = editor.current
    const tools = toolbar.current
    const hint = placeholder.current
    if (!host || !tools || !hint || !viewport.current) return
    if (linkHovering.current) {
      tools.hidden = hint.hidden = true
      return
    }
    const doc = host.ownerDocument
    const inTools = tools.contains(doc.activeElement)
    const range = inTools ? (savedRange.current ?? editorRange(host)) : editorRange(host)
    if (
      !range ||
      (!inTools && doc.activeElement !== host) ||
      composing.current ||
      selecting.current
    ) {
      tools.hidden = hint.hidden = true
      setPanel(null)
      if (!inTools) savedRange.current = null
      return
    }
    if (range.collapsed) {
      tools.hidden = true
      setPanel(null)
      savedRange.current = null
      positionPlaceholder(host, range, hint, viewport.current)
    } else {
      hint.hidden = true
      savedRange.current = range.cloneRange()
      positionToolbar(range, tools, viewport.current.getBoundingClientRect())
      if (tools.hidden) setPanel(null)
      else if (!inTools) {
        const start =
          range.startContainer instanceof Element
            ? range.startContainer
            : range.startContainer.parentElement
        setIndentState(
          getManuscriptIndentState(host, range) ?? {
            indent: true,
            outdent: Boolean(start?.closest('li,blockquote'))
          }
        )
        const computed = getComputedStyle(host)
        const ink = doc.queryCommandValue?.('foreColor') ?? ''
        let fill = ''
        for (let el = start; el && el !== host; el = el.parentElement) {
          if (
            el instanceof HTMLElement &&
            el.style.backgroundColor &&
            !['transparent', 'rgba(0, 0, 0, 0)'].includes(el.style.backgroundColor)
          ) {
            fill = el.style.backgroundColor
            break
          }
        }
        setColors({
          ink: ink === computed.color ? '' : ink,
          fill,
          dark: computed.colorScheme === 'dark'
        })
        setBlock(getBlockStyle(host, range))
        const linkElement = linkAt(range)
        setLink(linkElement?.dataset.markdownLink ?? null)
        // Links are rendered with an underline by the link style, but that is not the
        // user's explicit underline mark. Keep the underline control clear after inserting
        // or selecting a link so the toolbar reflects the editable formatting state.
        setMarks(
          stateCommands
            .filter((cmd) => cmd !== 'underline' || !linkElement)
            .filter((cmd) => doc.queryCommandState?.(cmd))
            .join(' ')
        )
      }
    }
    setMenu((current) => (current && !slashRange(host) ? null : current))
  }, [setPanel, setLink])

  const scheduleSelection = useCallback(() => {
    if (frame.current) return
    frame.current = requestAnimationFrame(() => {
      frame.current = 0
      captureSelection()
    })
  }, [captureSelection])

  const updateDirty = useCallback(
    (next: boolean): void => {
      if (dirtyRef.current === next) return
      dirtyRef.current = next
      onDirtyChange?.(next)
    },
    [onDirtyChange]
  )

  const reportLinkHover = useCallback(
    (visible: boolean) => {
      linkHovering.current = visible
      if (visible) {
        if (toolbar.current) toolbar.current.hidden = true
        if (placeholder.current) placeholder.current.hidden = true
        setPanel(null)
        return
      }
      scheduleSelection()
    },
    [scheduleSelection]
  )

  useImperativeHandle(
    ref,
    () => ({
      getMarkdown: () => (editor.current ? editorDomToMarkdown(editor.current) : initial.current),
      reset: (markdown: string) => {
        const host = editor.current
        if (!host) return
        initial.current = markdown
        host.replaceChildren(markdownToEditorDom(markdown, host.dataset.taskLabel))
        baseline.current = host.innerHTML
        savedRange.current = null
        updateDirty(false)
        scheduleSelection()
      },
      hasUnsupportedFormatting: () => containsUnsupportedFormatting(editor.current)
    }),
    [updateDirty, scheduleSelection]
  )

  useEffect(() => {
    const host = editor.current!
    const port = viewport.current!
    const doc = host.ownerDocument
    const finishSelection = (): void => {
      if (!selecting.current) return
      selecting.current = false
      scheduleSelection()
    }
    const resize = new ResizeObserver(scheduleSelection)
    resize.observe(port)
    resize.observe(toolbar.current!)
    const handleScroll = (): void => {
      if (doc.activeElement === host || toolbar.current?.contains(doc.activeElement))
        scheduleSelection()
    }
    doc.addEventListener('selectionchange', scheduleSelection)
    doc.addEventListener('pointerup', finishSelection, true)
    doc.addEventListener('pointercancel', finishSelection, true)
    port.addEventListener('scroll', handleScroll, { passive: true })
    return () => {
      resize.disconnect()
      cancelAnimationFrame(frame.current)
      frame.current = 0
      doc.removeEventListener('selectionchange', scheduleSelection)
      doc.removeEventListener('pointerup', finishSelection, true)
      doc.removeEventListener('pointercancel', finishSelection, true)
      port.removeEventListener('scroll', handleScroll)
    }
  }, [scheduleSelection])

  // Chromium's editing commands, unlike Range DOM surgery, participate in the native undo stack.
  function command(name: string, value?: string): void {
    const host = editor.current
    if (!host || composing.current) return
    const range = toolbar.current?.contains(host.ownerDocument.activeElement)
      ? (savedRange.current ?? editorRange(host))
      : (editorRange(host) ?? savedRange.current)
    if (range && host.contains(range.commonAncestorContainer)) placeSelection(host, range)
    else host.focus()
    if (
      (name === 'indent' || name === 'outdent') &&
      range &&
      getManuscriptIndentState(host, range)
    ) {
      applyManuscriptIndent(host, range, name)
      scheduleSelection()
      return
    }
    const doc = host.ownerDocument
    // Chromium's legacy <font color> turns `inherit` into transparent black. Use CSS
    // for color commands only; restore the prior mode for the next native edit.
    const useCss =
      (name === 'foreColor' || name === 'hiliteColor' || name === 'resetColors') &&
      !doc.queryCommandState?.('styleWithCSS')
    if (useCss) doc.execCommand('styleWithCSS', false, 'true')
    try {
      if (name === 'resetColors') {
        doc.execCommand('foreColor', false, 'inherit')
        doc.execCommand('hiliteColor', false, 'transparent')
      } else doc.execCommand(name, false, value)
    } finally {
      if (useCss) doc.execCommand('styleWithCSS', false, 'false')
    }
    scheduleSelection()
    setMenu(null)
  }

  function retainedRange(): Range | null {
    const host = editor.current
    const range = savedRange.current
    return host &&
      range &&
      !range.collapsed &&
      host.contains(range.commonAncestorContainer) &&
      !composing.current
      ? range
      : null
  }

  const styles: StyleChoice[] = [
    { label: t('Paragraph'), value: 'p' },
    ...headings.map((level) => ({
      label: t('Heading {{level}}', { level }),
      value: `h${level}` as const
    })),
    { label: t('Bulleted list'), value: 'ul' },
    { label: t('Numbered list'), value: 'ol' },
    { label: t('Task list'), value: 'task' },
    { label: t('Block quote'), value: 'blockquote' },
    { label: t('Code block'), value: 'pre' }
  ]
  const query = menu?.query.trim().toLocaleLowerCase() ?? ''
  const groups = slashGroups.map((values) =>
    values.flatMap((value) => {
      const label =
        value === 'p'
          ? t('Text')
          : value === 'table'
            ? t('Table')
            : styles.find((s) => s.value === value)!.label
      return !query || label.toLocaleLowerCase().includes(query) || value.includes(query)
        ? [{ value, label }]
        : []
    })
  )
  const choices = groups.flat()
  function choose(index: number): void {
    const host = editor.current
    const range = host && slashRange(host)
    setMenu(null)
    if (
      !host ||
      !range ||
      composing.current ||
      !choices[index] ||
      range.toString().slice(1) !== menu?.query
    )
      return
    const style = choices[index].value
    if (
      style === 'table'
        ? insertManuscriptTable(host, range)
        : applyBlockStyle(host, range, style, { removeTrigger: true })
    ) {
      updateDirty(true)
      scheduleSelection()
    }
  }

  function keyDown(event: KeyboardEvent<HTMLElement>): void {
    if (event.target instanceof HTMLInputElement) return
    if (
      event.key === 'Escape' &&
      !menu &&
      !composing.current &&
      toolbar.current &&
      !toolbar.current.hidden &&
      editor.current
    ) {
      const range = savedRange.current
      if (range && editor.current.contains(range.commonAncestorContainer)) {
        event.preventDefault()
        event.stopPropagation()
        range.collapse(false)
        placeSelection(editor.current, range)
        scheduleSelection()
      }
      return
    }
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
      return
    if (
      !menu &&
      event.key === 'Tab' &&
      !event.metaKey &&
      !event.altKey &&
      !event.ctrlKey &&
      event.target === editor.current &&
      editor.current
    ) {
      const result = handleManuscriptTableTab(editor.current, event.shiftKey)
      if (result) {
        event.preventDefault()
        if (result === 'added') updateDirty(true)
        scheduleSelection()
        return
      }
    }
    if (!menu) {
      if (
        event.target === editor.current &&
        editor.current &&
        handleLiveMarkdownKeyDown(editor.current, event, { markdownOnly })
      ) {
        updateDirty(true)
        scheduleSelection()
      } else if (
        event.key === 'Tab' &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.ctrlKey &&
        event.target === editor.current &&
        retainedRange() &&
        toolbar.current &&
        !toolbar.current.hidden
      ) {
        // Nested task checkboxes come before the floating controls in DOM order. For
        // a text selection, Tab should reach its toolbar, not an unrelated task.
        event.preventDefault()
        toolbar.current.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
      }
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!choices.length) return
      const index =
        (menu.index + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length
      setMenu({ ...menu, index })
      document.getElementById(`${id}-cmd-${index}`)?.scrollIntoView?.({ block: 'nearest' })
    } else if (event.key === 'Enter' && !event.shiftKey && choices.length) {
      event.preventDefault()
      choose(menu.index)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setMenu(null)
    } else if (event.key === 'Tab' || event.key === 'Enter') setMenu(null)
  }

  function showSlashMenu(host: HTMLElement): void {
    const slash = slashRange(host)
    if (!slash || !sheet.current || !viewport.current) {
      setMenu(null)
      return
    }
    setMenu({
      ...positionSlashMenu(slash, sheet.current, viewport.current),
      query: slash.toString().slice(1),
      index: 0
    })
  }

  return (
    <section className="manuscript-editor" onKeyDown={keyDown}>
      {onSave && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-300/50 px-3 py-2">
          <button
            type="button"
            className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
            disabled={saving}
            onClick={() => void onSave()}
          >
            {saving ? t('Saving…') : t('Save changes')}
          </button>
          {saveError ? (
            <span role="alert" className="text-xs text-destructive">
              {saveError}
            </span>
          ) : null}
          {hasConflict && onViewLatest ? (
            <button type="button" className="text-xs underline" onClick={onViewLatest}>
              {t('View latest version')}
            </button>
          ) : null}
        </div>
      )}
      <div className="ms-editor-viewport" onFocus={scheduleSelection} onBlur={scheduleSelection}>
        <div className="ms-editor-scroll" ref={viewport}>
          <div className="ms-editor-sheet" ref={sheet}>
            <div
              className="ms-editor-body"
              ref={editor}
              data-task-label={t('Task list')}
              onClick={(event) => handleTaskCheckboxClick(event.currentTarget, event.nativeEvent)}
              contentEditable
              suppressContentEditableWarning
              role="textbox"
              aria-multiline="true"
              aria-label={documentName}
              aria-describedby={`${id}-hint`}
              aria-controls={menu ? `${id}-commands` : undefined}
              aria-activedescendant={menu && choices.length ? `${id}-cmd-${menu.index}` : undefined}
              onPointerDown={() => {
                setPanel(null)
                selecting.current = true
                if (toolbar.current) toolbar.current.hidden = true
              }}
              onBlur={() => setMenu(null)}
              onCompositionStart={() => {
                composing.current = true
                scheduleSelection()
              }}
              onCompositionEnd={(event) => {
                composing.current = false
                if (menu) showSlashMenu(event.currentTarget)
                scheduleSelection()
              }}
              onInput={(event) => {
                scheduleSelection()
                const input = event.nativeEvent as InputEvent
                const host = event.currentTarget
                if (!composing.current && !input.isComposing) handleLiveMarkdownInput(host, input)
                updateDirty(
                  input.inputType === 'historyUndo' || input.inputType === 'historyRedo'
                    ? host.innerHTML !== baseline.current
                    : true
                )
                if (composing.current || input.isComposing) return
                if (menu || (input.inputType === 'insertText' && input.data === '/'))
                  showSlashMenu(host)
                else setMenu(null)
              }}
              onPaste={(event) => {
                if (!composing.current && handleLiveMarkdownPaste(event.currentTarget, event)) {
                  updateDirty(true)
                  scheduleSelection()
                  return
                }
                event.preventDefault()
                const text = event.clipboardData.getData('text/plain')
                if (text && !composing.current) command('insertText', text)
              }}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault()
                const text = event.dataTransfer.getData('text/plain')
                const host = event.currentTarget
                const range = host.ownerDocument.caretRangeFromPoint?.(event.clientX, event.clientY)
                if (
                  !text ||
                  !range ||
                  !host.contains(range.commonAncestorContainer) ||
                  composing.current
                )
                  return
                placeSelection(host, range)
                command('insertText', text)
              }}
            />
            {menu && (
              <>
                {!menu.query && (
                  <span
                    aria-hidden="true"
                    className="ms-slash-hint"
                    style={{ top: menu.hintTop, left: menu.hintLeft }}
                  >
                    {t('Type a keyword')}
                  </span>
                )}
                <div
                  className="ms-editor-commands"
                  role="listbox"
                  aria-label={t('Block commands')}
                  id={`${id}-commands`}
                  style={{
                    top: menu.top,
                    left: menu.left,
                    maxHeight: `min(26rem, ${menu.maxHeight}px)`,
                    transform: menu.flip ? 'translateY(-100%)' : undefined
                  }}
                  onMouseDown={(event) => event.preventDefault()}
                >
                  {groups.map(
                    (items, group) =>
                      items.length > 0 && (
                        <div role="group" aria-labelledby={`${id}-group-${group}`} key={group}>
                          <div className="ms-command-label" id={`${id}-group-${group}`}>
                            {group === 0 ? t('Basic blocks') : t('More blocks')}
                          </div>
                          {items.map((item) => {
                            const index = choices.indexOf(item)
                            const Icon = blockIcons[item.value]
                            return (
                              <div
                                role="option"
                                aria-selected={index === menu.index}
                                id={`${id}-cmd-${index}`}
                                key={item.value}
                                data-command={item.value}
                                onClick={() => choose(index)}
                              >
                                <Icon aria-hidden="true" />
                                {item.label}
                              </div>
                            )
                          })}
                        </div>
                      )
                  )}
                  {!choices.length && (
                    <div className="ms-command-label" role="status">
                      {t('No matching commands')}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
        <ManuscriptToolbar
          toolbarRef={toolbar}
          block={block}
          choices={styles}
          marks={marks.split(' ')}
          panel={panel}
          setPanel={setPanel}
          link={link}
          {...colors}
          indentState={indentState}
          markdownOnly={markdownOnly}
          restore={() => {
            const range = retainedRange()
            if (range) placeSelection(editor.current!, range)
          }}
          command={(name, value) => {
            if (!retainedRange()) return
            setPanel(null)
            command(name, value)
          }}
          changeStyle={(style) => {
            const range = retainedRange()
            setPanel(null)
            if (range) applyBlockStyle(editor.current!, range, style)
            scheduleSelection()
          }}
          editLink={(url) => {
            const range = retainedRange()
            if (range && editManuscriptLink(editor.current!, range, url)) {
              setPanel(null)
              scheduleSelection()
            }
          }}
          askAI={
            onAskAI
              ? () => {
                  const range = retainedRange()
                  if (!range) return
                  // Selection.toString includes rendered paragraph breaks; Range.toString concatenates them.
                  placeSelection(editor.current!, range)
                  const quote = editor.current!.ownerDocument.getSelection()?.toString()
                  if (quote?.trim()) {
                    range.collapse(false)
                    placeSelection(editor.current!, range)
                    onAskAI(quote)
                    scheduleSelection()
                  }
                }
              : undefined
          }
        />
        {panel === null && (
          <ManuscriptLinkHover
            editor={editor}
            viewport={viewport}
            onVisibilityChange={reportLinkHover}
            onAction={(target, action) => {
              const host = editor.current!
              const range = manuscriptLinkRange(host, target)
              if (!range || composing.current) return
              if (action === 'remove') {
                editManuscriptLink(host, range, null)
                scheduleSelection()
                return
              }
              placeSelection(host, range)
              savedRange.current = range.cloneRange()
              setLink(target.dataset.markdownLink!)
              positionToolbar(range, toolbar.current!, viewport.current!.getBoundingClientRect())
              setPanel('link')
            }}
          />
        )}
        <ManuscriptBlockControls
          editor={editor}
          viewport={viewport}
          onAskAI={onAskAI}
          markdownOnly={markdownOnly}
          onChange={() => {
            updateDirty(true)
            scheduleSelection()
          }}
        />
        <span ref={placeholder} hidden className="ms-editor-placeholder" id={`${id}-hint`}>
          {t('Type / to insert a block')}
        </span>
      </div>
    </section>
  )
})

export default ManuscriptEditor
