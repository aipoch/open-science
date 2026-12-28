import { useEffect, useState, type ReactNode } from 'react'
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
  if (Editor) return <Editor {...props} />
  const staticBody = fallback ?? (
    <pre
      aria-label={props.contentAttributes?.['aria-label']}
      className={
        'overflow-auto whitespace-pre-wrap break-words font-mono ' +
        (props.className ?? 'size-full')
      }
    >
      {props.value}
    </pre>
  )
  // Avoid building thousands of fallback DOM rows just to discard them when the
  // lazy reader resolves. Still show the full static comparison if loading fails.
  if (!failed) {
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
          onPaste={(event) => {
            const { selectionStart: from, selectionEnd: to } = event.currentTarget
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
            props.onChange?.(
              input.value,
              { from: input.selectionStart, to: input.selectionEnd },
              { from: 0, to: 0 }
            )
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
