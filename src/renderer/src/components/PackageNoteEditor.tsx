import {
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps
} from 'react'
import { useTranslation } from 'react-i18next'
import type { PackageIntroductionFormat } from '../../../shared/package-attachment'
import type { NoteLocation } from './package-note-check'
import { formatAttachmentInsertion } from '@/lib/package-attachments/package-introduction-content'
import {
  SourceEditor,
  type SourceEditorHandle,
  type SourceRange
} from './source-editor/SourceEditor'

type Candidate = {
  name: string
  detail: string
  destination: string
  group: string
  image?: boolean
}
type CandidateOption = Candidate & { kind: 'link' | 'image' }
type Replacement = Pick<NoteLocation, 'from' | 'image' | 'autolink'> & { end: number }
type Mention = {
  start: number
  end: number
  query: string
  value: string
  replacement?: Replacement
}

const PICKER_GAP = 4
const PICKER_WIDTH = 288
const PICKER_MAX_HEIGHT = 160

const candidateLabel = ({ name, group, kind }: CandidateOption): string =>
  JSON.stringify([group, name.normalize('NFC'), kind])
const candidateKey = ({ destination, kind }: CandidateOption): string =>
  JSON.stringify([destination, kind])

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

function mentionAtCaret(
  selection: SourceRange,
  value: string,
  replacement?: Replacement
): Mention | undefined {
  const { from: selectionStart, to: selectionEnd } = selection
  if (!selectionStart || selectionStart !== selectionEnd) return undefined
  const start = replacement?.from ?? value.lastIndexOf('@', selectionStart - 1)
  if (start < 0 || value.lastIndexOf('\n', selectionStart - 1) > start) return undefined
  if (
    !replacement &&
    start > 0 &&
    !/[\s\p{P}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u.test(
      value.slice(Math.max(0, start - 2), start)
    )
  )
    return undefined
  if (isEscaped(value, start)) return undefined
  return {
    start,
    replacement,
    end: selectionStart,
    query: value
      .slice(start + 1, selectionStart)
      .trim()
      .normalize('NFC')
      .toLowerCase(),
    value
  }
}

function positionPicker(
  field: HTMLDivElement,
  anchor: NonNullable<ReturnType<SourceEditorHandle['coordsAtPos']>>,
  popup: HTMLDivElement,
  scrollBody: HTMLElement | null
): boolean {
  const fieldBounds = field.getBoundingClientRect()
  const bodyBounds = scrollBody?.getBoundingClientRect()
  const scaleX = field.offsetWidth ? fieldBounds.width / field.offsetWidth : 1
  const scaleY = field.offsetHeight ? fieldBounds.height / field.offsetHeight : 1
  const { left: anchorLeft, top: lineTop, bottom: lineBottom } = anchor
  // The list stays inside the visible editor area, including when the dialog body scrolls.
  const top = Math.max(fieldBounds.top, bodyBounds?.top ?? 0, 0)
  const bottom = Math.min(fieldBounds.bottom, bodyBounds?.bottom ?? Infinity, window.innerHeight)
  const left = Math.max(fieldBounds.left, bodyBounds?.left ?? 0, 0)
  const right = Math.min(fieldBounds.right, bodyBounds?.right ?? Infinity, window.innerWidth)
  if (
    lineBottom <= top ||
    lineTop >= bottom ||
    anchor.right < left ||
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
  format = 'md',
  value,
  documentId = 'note',
  firstLine,
  warnings = [],
  jump,
  onJump,
  onCompositionChange,
  readOnly,
  candidates,
  onEdit,
  onBlur,
  ...props
}: Pick<ComponentProps<'div'>, 'aria-labelledby' | 'aria-describedby' | 'aria-invalid'> & {
  format?: PackageIntroductionFormat
  value: string
  readOnly: boolean
  candidates: Candidate[]
  onEdit: (value: string) => boolean
  onBlur?: (event: FocusEvent) => void
  documentId?: string
  firstLine?: number
  warnings?: NoteLocation[]
  jump?: SourceRange
  onJump?: () => void
  onCompositionChange?: (composing: boolean) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const editor = useRef<SourceEditorHandle>(null)
  const fieldRef = useRef<HTMLDivElement>(null)
  const composing = useRef(false)
  const replacement = useRef<Replacement | undefined>(undefined)
  const picker = useRef<HTMLDivElement>(null)
  const activeOption = useRef<HTMLDivElement>(null)
  const listId = useId()
  const [mention, setMention] = useState<Mention>()
  const [activeCandidate, setActiveCandidate] = useState<string>()
  const [anchorVisible, setAnchorVisible] = useState(false)
  const options: CandidateOption[] =
    !readOnly && mention?.value === value
      ? candidates.flatMap((candidate) => {
          if (!candidate.name.normalize('NFC').toLowerCase().includes(mention.query)) return []
          const link: CandidateOption = { ...candidate, kind: 'link' }
          if (mention.replacement?.image)
            return candidate.image ? [{ ...candidate, kind: 'image' as const }] : []
          return candidate.image && !mention.replacement
            ? [link, { ...candidate, kind: 'image' }]
            : [link]
        })
      : []
  const activeIndex = Math.max(
    0,
    options.findIndex((option) => candidateKey(option) === activeCandidate)
  )
  const active = options[activeIndex]
  const activeKey = active && candidateKey(active)
  const hasOptions = options.length > 0
  const pickerOpen = Boolean(active && anchorVisible)
  const labelCounts = new Map<string, number>()
  for (const option of options) {
    const label = candidateLabel(option)
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1)
  }

  useLayoutEffect(() => {
    if (jump && jump.to <= value.length) {
      editor.current?.selectRange(jump)
      onJump?.()
    }
  }, [jump, onJump, value])

  const measure = useEffectEvent(() => {
    const field = fieldRef.current
    const popup = picker.current
    if (!field || !popup || !mention) return
    const anchor = editor.current?.coordsAtPos(mention.start)
    const visible =
      !!anchor && positionPicker(field, anchor, popup, field.closest('[data-workflow-body]'))
    if (visible && activeOption.current) revealOption(popup, activeOption.current)
    setAnchorVisible(visible)
  })

  useLayoutEffect(() => {
    measure()
  }, [mention, options.length])

  useLayoutEffect(() => {
    const field = fieldRef.current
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
  }, [activeIndex, activeKey, pickerOpen])

  function dismiss(): void {
    replacement.current = undefined
    setMention(undefined)
  }
  const insert = (candidate: CandidateOption): void => {
    const field = editor.current
    if (
      !mention ||
      !field ||
      readOnly ||
      composing.current ||
      value !== mention.value ||
      field.getSelection().from !== mention.end ||
      field.getSelection().to !== mention.end
    )
      return
    let { start, end } = mention
    const target = mention.replacement
    if (target?.autolink) {
      // A relative URL cannot stand alone inside a Markdown autolink.
      start--
      end++
    }
    let insert =
      target && !target.autolink
        ? candidate.destination
        : formatAttachmentInsertion(format, candidate)
    if (!target && format === 'md' && value[start - 1] === '!' && !isEscaped(value, start - 1)) {
      insert = '\\!' + insert
      start--
    }
    field.focus()
    dismiss()
    field.replaceRange(start, end, insert)
  }

  return (
    <div
      ref={fieldRef}
      className="relative min-h-0 min-w-0 flex-1"
      onKeyDownCapture={(event) => {
        // The dialog capture handler can already have prevented Escape before CodeMirror sees it.
        if (event.key === 'Escape' && active && !event.nativeEvent.isComposing) {
          event.preventDefault()
          event.stopPropagation()
          dismiss()
        }
      }}
    >
      <SourceEditor
        ref={editor}
        contentAttributes={{
          ...Object.fromEntries(
            Object.entries(props)
              .filter(([, v]) => v !== undefined)
              .map(([k, v]) => [k, String(v)])
          ),
          'aria-autocomplete': 'list',
          ...(pickerOpen
            ? { 'aria-controls': listId, 'aria-activedescendant': listId + '-' + activeIndex }
            : {}),
          ...(active ? { 'data-attachment-note-picker-open': '' } : {})
        }}
        documentId={documentId}
        firstLine={firstLine}
        warnings={warnings}
        language={format === 'md' ? 'markdown' : 'html'}
        value={value}
        readOnly={readOnly}
        onChange={(text, selection, previous) => {
          if (!onEdit(text)) return false
          const selected =
            previous.from !== previous.to && text[previous.from] === '@'
              ? warnings.find((r) => r.from === previous.from && r.to === previous.to)
              : undefined
          const target = selected ?? replacement.current
          // The picker disappears during IME composition. Keep the destination
          // context only while the edit is still inside the same @ query.
          replacement.current =
            target &&
            text[target.from] === '@' &&
            selection.to > target.from &&
            selection.to === selection.from &&
            !text.slice(target.from + 1, selection.to).includes('\n') &&
            (!target.autolink || (text[target.from - 1] === '<' && text[selection.to] === '>'))
              ? {
                  from: target.from,
                  image: target.image,
                  autolink: target.autolink,
                  end: selection.to
                }
              : undefined
          if (composing.current) return true
          const next = mentionAtCaret(selection, text, replacement.current)
          if (next?.start !== mention?.start) setActiveCandidate(undefined)
          setMention(next)
          return true
        }}
        onCompositionChange={(active) => {
          composing.current = active
          onCompositionChange?.(active)
          setActiveCandidate(undefined)
          setMention(
            !active && editor.current
              ? mentionAtCaret(editor.current.getSelection(), value, replacement.current)
              : undefined
          )
        }}
        onBlur={(event) => {
          dismiss()
          onBlur?.(event)
        }}
        onClick={dismiss}
        onSelectionChange={({ from, to }) => {
          const end = replacement.current?.end ?? mention?.end
          if (end !== undefined && (from !== end || to !== end)) dismiss()
        }}
        onKeyDown={(event) => {
          if (
            !active ||
            (!pickerOpen && event.key !== 'Escape') ||
            composing.current ||
            event.isComposing ||
            event.keyCode === 229
          )
            return
          switch (event.key) {
            case 'ArrowDown':
            case 'ArrowUp': {
              event.preventDefault()
              const step = event.key === 'ArrowDown' ? 1 : -1
              const next = (activeIndex + step + options.length) % options.length
              setActiveCandidate(candidateKey(options[next]))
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
              dismiss()
              break
          }
        }}
      />
      {active && (
        <div
          ref={picker}
          role="listbox"
          id={listId}
          aria-label={t('Insert attachment link')}
          onPointerDown={(event) => {
            if (event.button === 0) event.preventDefault()
          }}
          style={{ visibility: pickerOpen ? undefined : 'hidden' }}
          className="absolute top-0 left-0 z-10 max-h-40 overflow-auto overscroll-contain rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-menu"
        >
          {options.map((candidate, index) => (
            <div
              key={candidateKey(candidate)}
              id={listId + '-' + index}
              ref={index === activeIndex ? activeOption : undefined}
              role="option"
              aria-selected={index === activeIndex}
              className="flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-xs aria-selected:bg-muted"
              onPointerMove={(event) => {
                if (event.pointerType === 'mouse') setActiveCandidate(candidateKey(candidate))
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
                {candidate.kind === 'image' ? t('Insert attachment image') : candidate.group}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
