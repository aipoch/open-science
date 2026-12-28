import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { SourceReader } from './SourceSurface'
import { readerLanguage } from './source-language'

// Window find expands virtual history. All loaded code must remain discoverable without
// mounting an editor for every run. The list owns vertical scrolling and row measurement.
import { StaticSourceContext } from './source-document'
export function VisibleSource({
  value,
  language,
  label,
  errorLine,
  children,
  maxHeight,
  documentId
}: {
  value: string
  language?: string
  label: string
  errorLine?: number
  children: ReactNode
  maxHeight?: number
  documentId: string
}): React.JSX.Element {
  const host = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const finding = useContext(StaticSourceContext)
  useEffect(() => {
    if (finding || typeof IntersectionObserver === 'undefined') return
    const element = host.current!
    let intersecting = false
    const sync = (): void => {
      const selection = document.getSelection()
      const pinned = !!selection && !selection.isCollapsed && selection.containsNode(element, true)
      setVisible(intersecting || pinned)
      if (!pinned) document.removeEventListener('selectionchange', sync)
      else document.addEventListener('selectionchange', sync)
    }
    const observer = new IntersectionObserver((entries) => {
      const entry = entries.at(-1)
      if (!entry) return
      // Keep the document alive while a native selection spans its row.
      intersecting = entry.isIntersecting
      sync()
    })
    observer.observe(element)
    return () => {
      observer.disconnect()
      document.removeEventListener('selectionchange', sync)
    }
  }, [finding])
  const count = value.split(/\r\n?|\n/).length
  return (
    <div ref={host} className="min-w-0" style={{ height: count * 19.5 + 32, maxHeight }}>
      {visible && !finding ? (
        <SourceReader
          passive={!maxHeight}
          documentId={documentId}
          value={value}
          errorLine={errorLine}
          fixedColumns
          language={readerLanguage(language ?? '', value)}
          contentAttributes={{ 'aria-label': label }}
          className="rounded-none bg-transparent"
          fallback={children}
        />
      ) : (
        children
      )}
    </div>
  )
}
