import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../ui/button'
import { Textarea } from '../ui/textarea'
import type { SourceEditorProps } from './SourceEditor'

import { preloadSourceEditor, loaded } from './source-loader'
type Props = SourceEditorProps & { fallback?: ReactNode }

// Don't pull the editor into the preview registry or startup graph. Keep the host draft
// authoritative even when a chunk cannot be downloaded.
export function SourceSurface({ fallback, ...props }: Props): React.JSX.Element {
  const { t } = useTranslation()
  const [Editor, setEditor] = useState(() => loaded)
  const [attempt, retry] = useState(0)
  const [failed, setFailed] = useState(false)
  const acceptedSelection = useRef({ from: props.value.length, to: props.value.length })
  const rememberSelection = (input: HTMLTextAreaElement): void => {
    acceptedSelection.current = {
      from: input.selectionStart,
      to: input.selectionEnd
    }
  }
  useEffect(() => {
    if (Editor) return
    let active = true
    void preloadSourceEditor().then(
      (editor) => {
        if (active) setEditor(() => editor)
      },
      () => {
        if (active) setFailed(true)
      }
    )
    return () => {
      active = false
    }
  }, [Editor, attempt])
  if (Editor)
    return (
      <Editor
        {...props}
        findContent={props.comparison || props.warningLines ? fallback : undefined}
      />
    )
  const plainText = (
    <pre
      aria-label={props.contentAttributes?.['aria-label']}
      className={
        'overflow-auto whitespace-pre-wrap break-words font-mono ' +
        (props.warningLines ? 'size-full p-2 pe-10 text-xs' : (props.className ?? 'size-full'))
      }
    >
      {props.value}
    </pre>
  )
  const staticBody = fallback ?? plainText
  // Avoid building thousands of fallback DOM rows just to discard them when the
  // lazy reader resolves. Still show the full static comparison if loading fails.
  if (!failed) {
    // Approval actions are live immediately, so always expose their full source.
    if (props.warningLines) return plainText
    if (props.onChange || (props.comparison && props.comparison.rows.length > 500))
      return <div aria-busy="true" className={props.className} />
    return <>{staticBody}</>
  }
  return (
    <div className="flex size-full min-h-0 flex-col">
      <Button type="button" variant="ghost" size="sm" onClick={() => retry((n) => n + 1)}>
        {t('Retry')}
      </Button>
      {props.onChange ? (
        <Textarea
          {...props.contentAttributes}
          className="min-h-0 flex-1 font-mono"
          placeholder={props.placeholder}
          value={props.value}
          disabled={props.disabled}
          readOnly={props.readOnly}
          onFocus={(event) => {
            rememberSelection(event.currentTarget)
            props.onFocus?.()
          }}
          onBlur={(event) => props.onBlur?.(event.nativeEvent)}
          onKeyDown={(event) => {
            rememberSelection(event.currentTarget)
            props.onKeyDown?.(event.nativeEvent)
          }}
          onClick={(event) => {
            rememberSelection(event.currentTarget)
            props.onClick?.()
          }}
          onCompositionStart={() => props.onCompositionChange?.(true)}
          onCompositionEnd={() => props.onCompositionChange?.(false)}
          onSelect={({ currentTarget }) => {
            rememberSelection(currentTarget)
            const selection = acceptedSelection.current
            props.onSelectionChange?.(selection)
          }}
          onDrop={(event) => {
            const file = event.dataTransfer.files[0]
            if (!file) return
            rememberSelection(event.currentTarget)
            event.preventDefault()
            if (!props.disabled && !props.readOnly) props.onFileDrop?.(file)
          }}
          onPaste={(event) => {
            const { selectionStart: from, selectionEnd: to } = event.currentTarget
            acceptedSelection.current = { from, to }
            if (props.readOnly || from !== 0 || to !== props.value.length) return
            const text = event.clipboardData.getData('text/plain')
            const action = props.onPasteText?.(text, { from, to })
            if (action) {
              event.preventDefault()
              action.apply(text)
            }
          }}
          onChange={(event) => {
            const input = event.currentTarget
            const previousSelection = acceptedSelection.current
            const nextSelection = { from: input.selectionStart, to: input.selectionEnd }
            const accepted = props.onChange?.(input.value, nextSelection, previousSelection)
            if (accepted === false) {
              input.value = props.value
              input.setSelectionRange(
                Math.min(previousSelection.from, props.value.length),
                Math.min(previousSelection.to, props.value.length)
              )
            } else acceptedSelection.current = nextSelection
          }}
        />
      ) : (
        staticBody
      )}
    </div>
  )
}

export function SourceReader(
  props: Omit<Props, 'readOnly' | 'onChange' | 'diagnostics'>
): React.JSX.Element {
  return <SourceSurface {...props} readOnly />
}
