import { comparisonExtensions, type Comparison } from './comparison'
import {
  invertedEffects,
  history,
  historyKeymap,
  isolateHistory,
  standardKeymap
} from '@codemirror/commands'
import {
  HighlightStyle,
  syntaxHighlighting,
  bracketMatching,
  indentUnit
} from '@codemirror/language'
import { Compartment, EditorState, RangeSet, StateEffect, type Extension } from '@codemirror/state'
import {
  Decoration,
  EditorView,
  GutterMarker,
  gutterLineClass,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder
} from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { flushSync } from 'react-dom'
import {
  useContext,
  useSyncExternalStore,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref
} from 'react'
import { useTranslation } from 'react-i18next'
import { search } from '@codemirror/search'
import { SourceDocument, StaticSourceContext } from './source-document'
import { SourceNavigation } from './SourceNavigation'
import { loadLanguage } from './languages'
import { supportsDiagnostics, type SourceLanguage } from './source-language'
import { cn } from '@/lib/utils'

// Whole-document imports may also update form fields. Carry their inverse on the
// same history event, so undo and redo restore one coherent revision.
export type SourceImport = { apply: (text: string) => void; revert: (text: string) => void }
const importEffect = StateEffect.define<SourceImport>()
const invertImport = invertedEffects.of((tr) =>
  tr.effects.flatMap((effect) =>
    effect.is(importEffect)
      ? [importEffect.of({ apply: effect.value.revert, revert: effect.value.apply })]
      : []
  )
)

export type SourceToken = SourceRange & { color: string; darkColor?: string; fontStyle?: number }
export type SourceRange = { from: number; to: number }
export type SourceEditorHandle = {
  focus: () => void
  getSelection: () => SourceRange
  selectRange: (range: SourceRange) => void
  replaceRange: (from: number, to: number, text: string) => void
  coordsAtPos: (position: number) => Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'> | null
}

type ChangeHandler = (text: string, selection: SourceRange, previous: SourceRange) => boolean | void
export type SourceEditorProps = (
  | {
      readOnly: true
      onChange?: never
    }
  | {
      readOnly?: boolean
      /** Return false to reject the transaction, including its history and selection. */
      onChange: ChangeHandler
    }
) & {
  ref?: Ref<SourceEditorHandle>
  documentId: string
  value: string
  language?: SourceLanguage
  className?: string
  placeholder?: string
  autoFocus?: boolean
  disabled?: boolean
  diagnostics?: boolean
  hidden?: boolean
  navigation?: 'page' | 'document'
  passive?: boolean
  fixedColumns?: boolean
  errorLine?: number
  comparison?: Comparison
  findContent?: React.ReactNode
  focusLine?: { line: number }
  warningLines?: readonly number[]
  tokens?: readonly SourceToken[]
  sourceDocument?: boolean
  sourcePageByteStart?: number
  matches?: readonly SourceRange[]
  onFocus?: () => void
  onFileDrop?: (file: File) => void
  onImportChange?: (getText: () => string, changedFrom: number) => SourceImport | undefined
  onPasteText?: (text: string, selection: SourceRange) => SourceImport | undefined

  firstLine?: number
  warnings?: readonly SourceRange[]
  contentAttributes?: Record<string, string>
  onSelectionChange?: (selection: SourceRange) => void
  onKeyDown?: (event: KeyboardEvent) => void
  onBlur?: (event: FocusEvent) => void
  onCompositionChange?: (composing: boolean) => void
  onClick?: () => void
}
// Native find only sees DOM text. Share a single IPC subscription across mounted
// readers and keep their virtualized views mounted to preserve scroll and selection.
const findListeners = new Set<() => void>()
let finding = false
let stopFind: (() => void) | undefined
function setFinding(active: boolean): void {
  finding = active
  flushSync(() => findListeners.forEach((notify) => notify()))
}
function subscribeFind(notify: () => void): () => void {
  if (!findListeners.size) {
    const show = window.api?.window?.onShowWindowFind?.(() => setFinding(true))
    const hide = window.api?.window?.onHideWindowFind?.(() => setFinding(false))
    stopFind = () => {
      show?.()
      hide?.()
    }
  }
  findListeners.add(notify)
  return () => {
    findListeners.delete(notify)
    if (!findListeners.size) {
      stopFind?.()
      stopFind = undefined
      finding = false
    }
  }
}
const noFind = (): (() => void) => () => {}
const inactive = (): boolean => false
const findActive = (): boolean => finding
const highlighting = syntaxHighlighting(
  HighlightStyle.define([
    { tag: [tags.heading, tags.strong], fontWeight: '600' },
    { tag: [tags.heading, tags.tagName, tags.keyword], color: 'var(--syntax-keyword)' },
    { tag: [tags.string, tags.url, tags.monospace], color: 'var(--syntax-string)' },
    { tag: [tags.attributeName, tags.number], color: 'var(--syntax-number)' },
    {
      tag: [tags.comment, tags.meta, tags.processingInstruction],
      color: 'var(--muted-foreground)'
    },
    {
      tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
      color: 'var(--syntax-keyword)'
    },
    { tag: [tags.operator, tags.bool, tags.null], color: 'var(--syntax-number)' },
    { tag: tags.emphasis, fontStyle: 'italic' },
    { tag: tags.link, textDecoration: 'underline' }
  ])
)
const warningMark = Decoration.mark({
  class:
    'cm-source-warning rounded-[3px] bg-status-warning-foreground/17 dark:bg-status-warning-dark-foreground/17'
})
const marker = new (class extends GutterMarker {
  elementClass = cn(
    'relative before:absolute before:start-1 before:top-[calc(50%-2px)] before:size-[5px] before:rounded-full',
    'before:bg-status-warning-foreground dark:before:bg-status-warning-dark-foreground'
  )
})()

function decorations(
  state: EditorState,
  {
    warnings: ranges = [],
    warningLines = [],
    errorLine,
    firstLine = 1,
    tokens = [],
    matches = []
  }: SourceEditorProps
): Extension {
  const lines = new Set<number>()
  const marks = ranges.flatMap(({ from, to }) => {
    if (from < 0 || to > state.doc.length || from >= to) return []
    lines.add(state.doc.lineAt(from).from)
    return [warningMark.range(from, to)]
  })
  for (const absolute of [...warningLines, ...(errorLine === undefined ? [] : [errorLine])]) {
    const n = absolute - firstLine + 1
    if (!Number.isInteger(n) || n < 1 || n > state.doc.lines) continue
    const error = absolute === errorLine
    const pos = state.doc.line(n).from
    if (!error) lines.add(pos)
    marks.push(
      Decoration.line({
        attributes: {
          'data-code-line': String(absolute),
          'data-highlighted': 'true',
          tabindex: '-1'
        },
        class: error
          ? 'cm-source-error bg-destructive/10'
          : 'cm-source-warning bg-status-warning-foreground/15 focus-visible:keyboard-focus'
      }).range(pos)
    )
  }
  for (const { from, to, color, darkColor, fontStyle = 0 } of tokens) {
    if (
      from >= 0 &&
      from < to &&
      to <= state.doc.length &&
      /^#[a-f0-9]{6}(?:[a-f0-9]{2})?$/i.test(color)
    ) {
      const themed = darkColor && /^#[a-f0-9]{6}(?:[a-f0-9]{2})?$/i.test(darkColor)
      marks.push(
        Decoration.mark({
          class: cn('cm-source-token', fontStyle & 1 && 'italic', fontStyle & 2 && 'font-semibold'),
          attributes: {
            style: themed
              ? '--shiki-dark:' + darkColor + ';color:light-dark(' + color + ',var(--shiki-dark))'
              : 'color:' + color
          }
        }).range(from, to)
      )
    }
  }
  for (const { from, to } of matches) {
    if (from >= 0 && to <= state.doc.length && to > from)
      marks.push(Decoration.mark({ class: 'cm-source-match bg-primary/20' }).range(from, to))
  }
  return [
    EditorView.decorations.of(Decoration.set(marks, true)),
    gutterLineClass.of(
      RangeSet.of(
        [...lines].map((pos) => marker.range(pos)),
        true
      )
    )
  ]
}

function options({
  readOnly,
  disabled,
  passive,
  comparison,
  placeholder: hint,
  firstLine = 1,
  contentAttributes,
  fixedColumns
}: SourceEditorProps): Extension {
  const locked = !!(disabled || readOnly)
  return [
    EditorState.readOnly.of(locked),
    EditorView.editable.of(!locked),
    EditorView.contentAttributes.of({
      role: 'textbox',
      'aria-multiline': 'true',
      tabindex: disabled || passive ? '-1' : '0',
      ...contentAttributes,
      'aria-readonly': String(locked),
      'aria-disabled': String(!!disabled)
    }),
    comparison
      ? comparisonExtensions(comparison)
      : lineNumbers({ formatNumber: (n) => String(n + firstLine - 1) }),
    locked ? [] : [highlightActiveLineGutter(), highlightActiveLine()],
    hint ? placeholder(hint) : [],
    fixedColumns ? [] : EditorView.lineWrapping
  ]
}
function indentation(doc: string, language: SourceLanguage): Extension {
  const sample = doc.slice(0, 8192)
  const existing = sample.match(/^( {2,8}|\t)(?=\S)/m)?.[1]
  const unit = existing ?? (language === 'python' ? '    ' : '  ')
  return [
    indentUnit.of(unit),
    EditorState.tabSize.of(unit === '\t' ? 4 : unit.length),
    bracketMatching()
  ]
}
export function SourceEditor(props: SourceEditorProps): React.JSX.Element {
  const { t } = useTranslation()
  const { ref, documentId, value, language = 'text' } = props
  const reader = !props.onChange
  const staticFind = useContext(StaticSourceContext)
  const managedFind = staticFind !== null
  const subscribedFind = useSyncExternalStore(
    reader && !managedFind ? subscribeFind : noFind,
    reader && !managedFind ? findActive : inactive,
    inactive
  )
  const windowFind = managedFind ? staticFind : subscribedFind
  const translate = useRef(t)
  const diagnose =
    !!props.diagnostics &&
    !props.readOnly &&
    !props.disabled &&
    !props.hidden &&
    supportsDiagnostics(language)
  const message = diagnose ? t('Syntax error') : ''
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView>(null)
  const latest = useRef(props)
  const accepted = useRef(value)
  const reset = useRef<(doc: string) => void>(null)
  const [{ settings, syntax, marks }] = useState(() => ({
    settings: new Compartment(),
    syntax: new Compartment(),
    marks: new Compartment()
  }))
  useLayoutEffect(() => {
    latest.current = props
    translate.current = t
  })

  useLayoutEffect(() => {
    const extensions = [
      reader
        ? []
        : [
            history(),
            invertImport,
            EditorState.transactionExtender.of((tr) => {
              const transition = latest.current.onImportChange
              if (
                !transition ||
                !tr.docChanged ||
                tr.isUserEvent('undo') ||
                tr.isUserEvent('redo') ||
                tr.effects.some((effect) => effect.is(importEffect))
              )
                return null
              let changedFrom = Infinity
              tr.changes.iterChangedRanges((fromA) => {
                if (fromA < changedFrom) changedFrom = fromA
              })
              const action = transition(() => tr.newDoc.toString(), changedFrom)
              return action
                ? { effects: importEffect.of(action), annotations: isolateHistory.of('full') }
                : null
            })
          ],
      highlighting,
      // The React toolbar owns the controls. Opening the CM panel enables its viewport decorations.
      search({
        createPanel: () => {
          const dom = document.createElement('div')
          dom.hidden = true
          return { dom }
        }
      }),
      EditorState.transactionFilter.of((tr) => {
        const event = tr.isUserEvent('select.search')
          ? 'select.search'
          : tr.isUserEvent('input.replace')
            ? 'input.replace'
            : undefined
        if (!event || !tr.effects.some((effect) => effect.is(EditorView.announce))) return tr
        const { from, to } = tr.newSelection.main
        const line = (latest.current.firstLine ?? 1) - 1 + tr.newDoc.lineAt(from).number
        const label = translate.current('Line {{line}}', { line })
        return {
          changes: tr.changes,
          selection: tr.selection,
          userEvent: event,
          effects: [
            ...tr.effects.filter((effect) => !effect.is(EditorView.announce)),
            EditorView.announce.of(
              label + ' ' + tr.newDoc.sliceString(from, Math.min(from + 100, to))
            )
          ]
        }
      }),
      settings.of(options(latest.current)),
      syntax.of([]),
      marks.of([]),
      EditorView.domEventHandlers({
        keydown(event) {
          if (event.isComposing || event.keyCode === 229) return event.key === 'Enter'
          latest.current.onKeyDown?.(event)
          return event.defaultPrevented
        },
        focus() {
          latest.current.onFocus?.()
        },
        drop(event, current) {
          const file = event.dataTransfer?.files?.[0]
          if (!file) return false
          // File imports belong to the host. CodeMirror otherwise reads all files directly.
          if (!current.state.readOnly) latest.current.onFileDrop?.(file)
          return true
        },
        paste(event, current) {
          if (current.state.readOnly) return false
          const selection = current.state.selection.main
          if (
            selection.from !== 0 ||
            selection.to !== current.state.doc.length ||
            !latest.current.onPasteText
          )
            return false
          const text = event.clipboardData?.getData('text/plain')
          if (!text) return false
          const insert = current.state.toText(text)
          const action = latest.current.onPasteText(insert.toString(), selection)
          if (!action) return false
          current.dispatch({
            changes: { from: 0, to: selection.to, insert },
            selection: { anchor: insert.length },
            annotations: isolateHistory.of('full'),
            effects: importEffect.of(action),
            userEvent: 'input.paste',
            scrollIntoView: true
          })
          return true
        },
        blur(event) {
          latest.current.onBlur?.(event)
        },
        click() {
          latest.current.onClick?.()
        },
        compositionstart() {
          latest.current.onCompositionChange?.(true)
        },
        compositionend() {
          latest.current.onCompositionChange?.(false)
        }
      }),
      keymap.of(reader ? standardKeymap : [...historyKeymap, ...standardKeymap])
    ]
    accepted.current = latest.current.value
    const editor = new EditorView({
      parent: host.current!,
      doc: latest.current.value,
      extensions,
      dispatchTransactions(transactions, current) {
        const last = transactions.at(-1)
        if (!last) return
        const previous = current.state.selection.main
        const next = last.state.selection.main
        if (transactions.some((tr) => tr.docChanged)) {
          if (current.state.readOnly) return
          const text = last.state.doc.toString()
          const imported = last.effects.find((effect) => effect.is(importEffect))
          if (imported) imported.value.apply(text)
          else if (latest.current.onChange?.(text, next, previous) === false) {
            // The browser may have already changed contenteditable during input.
            current.update([])
            return
          }
          accepted.current = text
        } else if (!next.eq(previous)) latest.current.onSelectionChange?.(next)
        current.update(transactions)
      }
    })
    editor.scrollDOM.classList.add('scrollbar-auto-hide')
    view.current = editor
    if (latest.current.autoFocus && !editor.state.readOnly) editor.focus()
    reset.current = (doc: string) => {
      const languageExtension = syntax.get(editor.state) ?? []
      editor.setState(EditorState.create({ doc, extensions }))
      editor.dispatch({
        effects: [
          settings.reconfigure(options(latest.current)),
          syntax.reconfigure(languageExtension),
          marks.reconfigure(decorations(editor.state, latest.current))
        ]
      })
    }
    return () => {
      editor.destroy()
      view.current = null
    }
  }, [documentId, settings, syntax, marks, reader])

  useLayoutEffect(() => {
    // External replacements (including an asynchronous initial read) start a fresh history.
    if (accepted.current !== value) {
      accepted.current = value
      reset.current!(value)
    }
  }, [value, documentId])

  const attributes = JSON.stringify(props.contentAttributes)
  useLayoutEffect(() => {
    view.current!.dispatch({ effects: settings.reconfigure(options(latest.current)) })
  }, [
    settings,
    documentId,
    props.readOnly,
    props.firstLine,
    attributes,
    props.disabled,
    props.passive,
    props.placeholder,
    props.comparison,
    props.fixedColumns
  ])
  useLayoutEffect(() => {
    const editor = view.current!
    editor.dispatch({ effects: marks.reconfigure(decorations(editor.state, latest.current)) })
  }, [
    marks,
    documentId,
    reader,
    props.warnings,
    props.firstLine,
    props.warningLines,
    props.tokens,
    props.matches,
    props.errorLine
  ])
  useLayoutEffect(() => {
    const editor = view.current!
    let active = true
    editor.dispatch({ effects: syntax.reconfigure([]) })
    // Load the grammar first. A missing diagnostic chunk must not remove highlighting.
    void loadLanguage(language)
      .then(async (grammar) => {
        if (!active) return
        const extensions = [grammar, reader ? [] : indentation(latest.current.value, language)]
        editor.dispatch({ effects: syntax.reconfigure(extensions) })
        if (!diagnose) return
        const { inlineDiagnostics } = await import('./diagnostics')
        if (active)
          editor.dispatch({
            effects: syntax.reconfigure([...extensions, inlineDiagnostics(message)])
          })
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [syntax, documentId, language, reader, diagnose, message])

  useLayoutEffect(() => {
    const editor = view.current!
    if (!props.sourceDocument) return
    const document = new SourceDocument(
      editor,
      props.firstLine ?? 1,
      (position) =>
        editor.dispatch({ effects: EditorView.scrollIntoView(position, { y: 'center' }) }),
      props.comparison?.rows,
      props.sourcePageByteStart
    )
    document.mount()
    return () => document.unmount()
  }, [
    documentId,
    props.firstLine,
    props.sourceDocument,
    props.sourcePageByteStart,
    props.comparison,
    reader
  ])
  useLayoutEffect(() => {
    const first = props.matches?.[0]
    if (first)
      view.current!.dispatch({ effects: EditorView.scrollIntoView(first.from, { y: 'center' }) })
  }, [documentId, props.matches])
  useLayoutEffect(() => {
    const editor = view.current!
    const absolute = props.focusLine?.line
    if (windowFind || !absolute || !Number.isInteger(absolute)) return
    const line = absolute - (props.firstLine ?? 1) + 1
    if (line < 1 || line > editor.state.doc.lines) return
    // Risk links move only the code viewport. The target may not be in the DOM yet.
    const scroller = editor.scrollDOM
    const offset = editor.state.doc.line(line).from
    const focus = (): boolean => {
      const el = editor.contentDOM.querySelector<HTMLElement>('[data-code-line="' + absolute + '"]')
      if (!el) return false
      el.focus({ preventScroll: true })
      return true
    }
    const block = editor.lineBlockAt(offset)
    scroller.scrollTop = Math.max(0, block.top - scroller.clientHeight / 2 + block.height / 2)
    scroller.scrollLeft = 0
    if (focus()) return
    const observer = new MutationObserver(() => {
      if (focus()) observer.disconnect()
    })
    observer.observe(editor.contentDOM, { subtree: true, childList: true })
    return () => observer.disconnect()
  }, [documentId, props.focusLine, props.firstLine, windowFind])
  useImperativeHandle(
    ref,
    () => ({
      focus: () => view.current?.focus(),
      getSelection: () => view.current?.state.selection.main ?? { from: 0, to: 0 },
      selectRange({ from, to }: SourceRange) {
        const editor = view.current
        if (!editor) return
        editor.dispatch({
          selection: { anchor: from, head: to },
          effects: EditorView.scrollIntoView(from, { y: 'center' })
        })
        editor.focus()
      },
      replaceRange(from, to, insert) {
        const editor = view.current
        if (!editor || editor.state.readOnly) return
        const text = editor.state.toText(insert)
        editor.dispatch({
          changes: { from, to, insert: text },
          selection: { anchor: from + text.length },
          annotations: isolateHistory.of('full'),
          scrollIntoView: true
        })
      },
      coordsAtPos: (pos) => view.current?.coordsAtPos(pos) ?? null
    }),
    []
  )
  return (
    <div
      className={cn(
        'source-editor relative flex size-full min-h-0 flex-col overflow-hidden rounded-lg bg-muted/30 text-[13px] text-foreground',
        props.className
      )}
      data-source-matches={props.matches?.length}
      inert={props.disabled}
    >
      {props.navigation && !props.disabled && (
        <SourceNavigation
          key={documentId}
          view={view}
          scope={props.navigation}
          firstLine={props.firstLine ?? 1}
          readOnly={!!props.readOnly}
        />
      )}
      <div
        className={cn(
          'min-h-0 flex-1 overflow-hidden',
          windowFind && 'invisible',
          '[&_.cm-searchMatch]:bg-primary/20! [&_.cm-searchMatch-selected]:bg-primary/40! [&_.cm-searchMatch-selected]:outline [&_.cm-searchMatch-selected]:outline-primary',
          // CodeMirror injects its base styles outside Tailwind's cascade layers.
          '[&_.cm-editor]:h-full [&_.cm-focused]:keyboard-focus! [&_.cm-focused]:-outline-offset-2! forced-colors:[&_.cm-focused]:outline-[Highlight]!',
          '[&_.cm-scroller]:font-mono!',
          props.passive
            ? '[&_.cm-scroller]:overflow-y-hidden! [&_.cm-scroller]:leading-[1.5]!'
            : '[&_.cm-scroller]:overscroll-contain [&_.cm-scroller]:leading-[1.7]!',
          props.passive ? '[&_.cm-content]:py-4!' : '[&_.cm-content]:py-2!',
          '[&_.cm-content]:caret-foreground! [&_.cm-line]:px-2!',
          '[&_.cm-gutters]:border-0! [&_.cm-gutters]:bg-transparent! [&_.cm-gutters]:text-[12px] [&_.cm-gutters]:text-muted-foreground!',
          '[&_.cm-lineNumbers_.cm-gutterElement]:min-w-9! [&_.cm-lineNumbers_.cm-gutterElement]:ps-3! [&_.cm-lineNumbers_.cm-gutterElement]:pe-[5px]!',
          '[&_.cm-activeLine]:bg-foreground/4! [&_.cm-activeLineGutter]:bg-foreground/4!'
        )}
        ref={host}
      />
      {windowFind && (
        <div className="absolute inset-0 flex min-h-0 flex-col overflow-auto">
          {props.findContent ?? (
            <pre className="m-0 whitespace-pre-wrap break-words p-2 font-mono">{value}</pre>
          )}
        </div>
      )}
    </div>
  )
}
