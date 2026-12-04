import {
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps
} from 'react'
import { useTranslation } from 'react-i18next'
import { formatPackageNoteLink } from '../../../shared/package-attachment'
import { Textarea } from './ui/textarea'

type Candidate = { name: string; detail: string; destination: string; group: string }
type Mention = { start: number; end: number; query: string; value: string }

const PICKER_GAP = 4
const PICKER_WIDTH = 288
const PICKER_MAX_HEIGHT = 160

const candidateLabel = ({ name, group }: Candidate): string =>
  JSON.stringify([group, name.normalize('NFC')])

function revealOption(popup: HTMLDivElement, option: HTMLDivElement): boolean {
  const top = option.offsetTop
  const height = popup.clientHeight
  const bottom = top + Math.min(option.offsetHeight, height)
  // Electron zoom can round scrollTop to a fractional CSS pixel.
  if (top < popup.scrollTop - 1) popup.scrollTop = top
  else if (bottom > popup.scrollTop + height + 1) popup.scrollTop = bottom - height
  else return true
  return false
}

function isEscaped(value: string, index: number): boolean {
  let start = index
  while (value[start - 1] === '\\') start--
  return (index - start) % 2 === 1
}

function mentionAtCaret(editor: HTMLTextAreaElement): Mention | undefined {
  const { value, selectionStart, selectionEnd } = editor
  if (selectionStart !== selectionEnd) return undefined
  const line = value.slice(value.lastIndexOf('\n', selectionStart - 1) + 1, selectionStart)
  const match =
    /(?:^|[\s\p{P}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])@([^\r\n@]*)$/u.exec(
      line
    )
  if (!match) return undefined
  const start = selectionStart - match[1].length - 1
  if (isEscaped(value, start)) return undefined
  return {
    start,
    end: selectionStart,
    query: match[1].trim().normalize('NFC').toLowerCase(),
    value
  }
}

function positionPicker(
  field: HTMLTextAreaElement,
  mirror: HTMLDivElement,
  popup: HTMLDivElement,
  start: number,
  scrollBody: HTMLElement | null
): boolean {
  const style = getComputedStyle(field)
  const fieldBounds = field.getBoundingClientRect()
  const bodyBounds = scrollBody?.getBoundingClientRect()
  const width = parseFloat(style.width)
  const scaleX = fieldBounds.width / width
  const scaleY = fieldBounds.height / parseFloat(style.height)
  const text = mirror.lastElementChild?.firstChild
  if (!text || !scaleX || !scaleY) return false

  // Apply the editor offsets directly because the mirror ends at the anchor's paragraph.
  const scrollX = field.scrollLeft * scaleX
  const scrollY = field.scrollTop * scaleY
  Object.assign(mirror.style, {
    left: `${field.clientLeft}px`,
    top: `${field.clientTop}px`,
    width: `${width + field.clientWidth - field.offsetWidth}px`,
    height: `${field.clientHeight}px`,
    padding: style.padding,
    font: style.font,
    lineHeight: style.lineHeight,
    letterSpacing: style.letterSpacing,
    wordSpacing: style.wordSpacing,
    textAlign: style.textAlign,
    textIndent: style.textIndent,
    direction: style.direction,
    unicodeBidi: style.unicodeBidi,
    tabSize: style.tabSize,
    whiteSpace: style.whiteSpace,
    wordBreak: style.wordBreak,
    overflowWrap: style.overflowWrap
  })
  const range = document.createRange()
  range.setStart(text, start)
  range.setEnd(text, start + 1)
  const anchor = range.getBoundingClientRect()
  const anchorLeft = anchor.left - scrollX
  const lineHeight = parseFloat(style.lineHeight) * scaleY
  const lineTop = anchor.top - scrollY - (lineHeight - anchor.height) / 2
  const lineBottom = lineTop + lineHeight

  // The list stays inside the visible editor area, including when the dialog body scrolls.
  const top = Math.max(fieldBounds.top, bodyBounds?.top ?? 0, 0)
  const bottom = Math.min(fieldBounds.bottom, bodyBounds?.bottom ?? Infinity, window.innerHeight)
  const left = Math.max(fieldBounds.left, bodyBounds?.left ?? 0, 0)
  const right = Math.min(fieldBounds.right, bodyBounds?.right ?? Infinity, window.innerWidth)
  if (
    lineBottom <= top ||
    lineTop >= bottom ||
    anchor.right - scrollX <= left ||
    anchorLeft >= right ||
    right <= left
  )
    return false

  const popupWidth = Math.min(PICKER_WIDTH, (right - left) / scaleX)
  const popupLeft = Math.max(left, Math.min(anchorLeft, right - popupWidth * scaleX))
  popup.style.width = `${popupWidth}px`

  const below = (bottom - lineBottom) / scaleY - PICKER_GAP
  const above = (lineTop - top) / scaleY - PICKER_GAP
  const desired = Math.min(PICKER_MAX_HEIGHT, popup.scrollHeight + 2)
  const opensBelow = below >= desired || below >= above
  const available = opensBelow ? below : above
  if (available < 12) return false
  popup.style.left = `${(popupLeft - fieldBounds.left) / scaleX}px`
  popup.style.maxHeight = `${Math.min(PICKER_MAX_HEIGHT, available)}px`
  popup.style.top = `${
    opensBelow
      ? (lineBottom - fieldBounds.top) / scaleY + PICKER_GAP
      : (lineTop - fieldBounds.top) / scaleY - PICKER_GAP
  }px`
  popup.style.translate = opensBelow ? '' : '0 -100%'
  return true
}

export function PackageNoteEditor({
  value,
  readOnly,
  candidates,
  onEdit,
  ...props
}: Pick<ComponentProps<'textarea'>, 'aria-labelledby' | 'aria-describedby' | 'aria-invalid'> & {
  value: string
  readOnly: boolean
  candidates: Candidate[]
  onEdit: (value: string) => boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const editor = useRef<HTMLTextAreaElement>(null)
  const composing = useRef(false)
  const caret = useRef<{ value: string; position: number }>(null)
  const mirror = useRef<HTMLDivElement>(null)
  const picker = useRef<HTMLDivElement>(null)
  const activeOption = useRef<HTMLDivElement>(null)
  const listId = useId()
  const [mention, setMention] = useState<Mention>()
  const [activeDestination, setActiveDestination] = useState<string>()
  const [anchorVisible, setAnchorVisible] = useState(false)
  const options =
    !readOnly && mention?.value === value
      ? candidates.filter(({ name }) => name.normalize('NFC').toLowerCase().includes(mention.query))
      : []
  const activeIndex = Math.max(
    0,
    options.findIndex(({ destination }) => destination === activeDestination)
  )
  const active = options[activeIndex]
  const hasOptions = options.length > 0
  const pickerOpen = Boolean(active && anchorVisible)
  const lineStart = active && mention ? value.lastIndexOf('\n', mention.start - 1) + 1 : 0
  const lineEnd = active && mention ? value.indexOf('\n', mention.start) : -1
  const labelCounts = new Map<string, number>()
  for (const option of options) {
    const label = candidateLabel(option)
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1)
  }

  useLayoutEffect(() => {
    if (caret.current?.value === value) {
      editor.current?.focus({ preventScroll: true })
      editor.current?.setSelectionRange(caret.current.position, caret.current.position)
      caret.current = null
    }
  }, [value])

  const measure = useEffectEvent(() => {
    const field = editor.current
    const replica = mirror.current
    const popup = picker.current
    if (!field || !replica || !popup || !mention) return
    const scrollBody = field.closest<HTMLElement>('[data-workflow-body]')
    const visible = positionPicker(field, replica, popup, mention.start - lineStart, scrollBody)
    if (visible && activeOption.current) revealOption(popup, activeOption.current)
    setAnchorVisible(visible)
  })

  useLayoutEffect(() => {
    measure()
  }, [mention, options.length])

  useLayoutEffect(() => {
    const field = editor.current
    const popup = picker.current
    if (!field || !popup || !hasOptions) return
    let frame: number | undefined
    const scheduleMeasure = (): void => {
      if (frame !== undefined) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        measure()
      })
    }
    const onScroll = (event: Event): void => {
      if (event.target !== popup) scheduleMeasure()
    }
    const scrollBody = field.closest<HTMLElement>('[data-workflow-body]')
    const resize = new ResizeObserver(scheduleMeasure)
    resize.observe(field)
    resize.observe(popup)
    if (scrollBody) resize.observe(scrollBody)
    window.addEventListener('resize', scheduleMeasure)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      resize.disconnect()
      if (frame !== undefined) cancelAnimationFrame(frame)
      window.removeEventListener('resize', scheduleMeasure)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [hasOptions])

  useLayoutEffect(() => {
    const popup = picker.current
    const option = activeOption.current
    if (pickerOpen && popup && option) revealOption(popup, option)
  }, [active?.destination, activeIndex, pickerOpen])

  const insert = (candidate: Candidate): void => {
    const field = editor.current
    if (
      !mention ||
      !field ||
      readOnly ||
      composing.current ||
      field.value !== mention.value ||
      field.selectionStart !== mention.end ||
      field.selectionEnd !== mention.end
    )
      return
    let prefix = value.slice(0, mention.start)
    // An unescaped ! before the link would turn it into a Markdown image.
    if (prefix.endsWith('!') && !isEscaped(prefix, prefix.length - 1)) {
      prefix = prefix.slice(0, -1) + '\\!'
    }
    const link = formatPackageNoteLink(candidate.name, candidate.destination)
    const next = prefix + link + value.slice(mention.end)
    const position = prefix.length + link.length
    let start = 0
    while (start < mention.start && value[start] === next[start]) start++

    // Include any changed prefix in the same native undo step as the mention.
    field.focus({ preventScroll: true })
    field.setSelectionRange(start, mention.end)
    const inserted = field.ownerDocument.execCommand?.(
      'insertText',
      false,
      next.slice(start, position)
    )
    setMention(undefined)
    if (inserted) return

    field.setSelectionRange(mention.end, mention.end)
    if (onEdit(next)) caret.current = { value: next, position }
  }

  return (
    <div className="relative min-h-0 flex-1">
      <Textarea
        {...props}
        ref={editor}
        aria-autocomplete="list"
        aria-controls={pickerOpen ? listId : undefined}
        aria-activedescendant={pickerOpen ? listId + '-' + activeIndex : undefined}
        data-attachment-note-picker-open={active ? '' : undefined}
        className="size-full resize-none border-0 bg-muted/30 font-mono leading-relaxed dark:bg-muted/30"
        value={value}
        readOnly={readOnly}
        onChange={(event) => {
          if (!onEdit(event.currentTarget.value)) return
          if (composing.current || (event.nativeEvent as InputEvent).isComposing) return
          const next = mentionAtCaret(event.currentTarget)
          if (next?.start !== mention?.start) setActiveDestination(undefined)
          setMention(next)
        }}
        onCompositionStart={() => {
          composing.current = true
          setMention(undefined)
          setActiveDestination(undefined)
        }}
        onCompositionEnd={(event) => {
          composing.current = false
          setMention(mentionAtCaret(event.currentTarget))
        }}
        onBlur={() => setMention(undefined)}
        onClick={() => setMention(undefined)}
        onSelect={(event) => {
          if (
            mention &&
            (event.currentTarget.selectionStart !== mention.end ||
              event.currentTarget.selectionEnd !== mention.end)
          )
            setMention(undefined)
        }}
        onKeyDown={(event) => {
          if (
            !active ||
            (!pickerOpen && event.key !== 'Escape') ||
            composing.current ||
            event.nativeEvent.isComposing ||
            event.keyCode === 229
          )
            return
          switch (event.key) {
            case 'ArrowDown':
            case 'ArrowUp': {
              event.preventDefault()
              const step = event.key === 'ArrowDown' ? 1 : -1
              const next = (activeIndex + step + options.length) % options.length
              setActiveDestination(options[next].destination)
              break
            }
            case 'Enter':
              event.preventDefault()
              if (
                picker.current &&
                activeOption.current &&
                revealOption(picker.current, activeOption.current)
              ) {
                insert(active)
              }
              break
            case 'Escape':
              event.preventDefault()
              event.stopPropagation()
              setMention(undefined)
              break
          }
        }}
      />
      {active && (
        <div
          ref={mirror}
          aria-hidden="true"
          className="pointer-events-none invisible absolute overflow-clip"
        >
          {/* Keep the whole anchor paragraph for wrapping and bidi, in a block separate from the prefix. */}
          <div>{value.slice(0, lineStart)}</div>
          <div>{value.slice(lineStart, lineEnd < 0 ? undefined : lineEnd + 1)}</div>
        </div>
      )}
      {active && (
        <div
          ref={picker}
          role="listbox"
          id={listId}
          aria-label={t('Insert attachment link')}
          style={{ visibility: pickerOpen ? undefined : 'hidden' }}
          className="absolute top-0 left-0 z-10 max-h-40 overflow-auto overscroll-contain rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-menu"
        >
          {options.map((candidate, index) => (
            <div
              key={candidate.destination}
              id={listId + '-' + index}
              ref={index === activeIndex ? activeOption : undefined}
              role="option"
              aria-selected={index === activeIndex}
              className="flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-xs aria-selected:bg-muted"
              onPointerDown={(event) => {
                if (event.button === 0) event.preventDefault()
              }}
              onPointerMove={(event) => {
                if (event.pointerType === 'mouse') setActiveDestination(candidate.destination)
              }}
              onClick={() => insert(candidate)}
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate">{candidate.name}</span>
                {(labelCounts.get(candidateLabel(candidate)) ?? 0) > 1 && (
                  <span className="block break-all text-muted-foreground">{candidate.detail}</span>
                )}
              </span>
              <span className="max-w-[45%] shrink-0 truncate text-muted-foreground">
                {candidate.group}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
