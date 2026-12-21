import { readBrowserLibrary } from '@/pages/workspace/previews/browser-library'
import { createSourcePreviewItem } from '@/lib/source-preview'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { useTranslation } from 'react-i18next'

// Dark terminal output box for job stdout/stderr (design.md §6 JobTerminalOutput).
// Background #0d1117 and color #c9d1d9 are component-local — not in global CSS tokens.
type JobTerminalOutputProps = {
  content: string | undefined
  emptyMessage?: string
}

// Renders the tail of stdout or stderr in a dark terminal-style box.
// Shows a dim empty-state prompt when no content is available. The empty message defaults inside the
// body rather than in the parameter list — a default value can't call a hook.
export function JobTerminalOutput({
  content,
  emptyMessage
}: JobTerminalOutputProps): React.JSX.Element {
  const { t } = useTranslation()
  const emptyText = emptyMessage ?? t('No output yet.')

  if (!content || content.trim().length === 0) {
    return (
      <div
        data-testid="job-terminal-empty"
        style={{
          background: '#0d1117',
          borderRadius: '8px',
          padding: '28px 16px',
          minHeight: '120px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: '12px',
          color: '#8b949e',
          textAlign: 'center'
        }}
      >
        {emptyText}
      </div>
    )
  }

  return (
    <pre
      data-testid="job-terminal-output"
      style={{
        background: '#0d1117',
        color: '#c9d1d9',
        borderRadius: '8px',
        padding: '12px 16px',
        fontFamily: "'SF Mono', 'Menlo', monospace",
        fontSize: '11.5px',
        lineHeight: 1.7,
        whiteSpace: 'pre',
        overflowX: 'auto',
        minHeight: '80px'
      }}
    >
      {content.split(/(https?:\/\/[^\s<>"'`]+)/gi).map((text, index) => {
        if (index % 2 === 0) return text
        const item = createSourcePreviewItem({ href: text })
        if (!item) return text
        return (
          <a
            key={index}
            className="underline"
            href={item.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => {
              event.preventDefault()
              if (event.ctrlKey || event.metaKey)
                usePreviewWorkbenchStore
                  .getState()
                  .openLinkedBrowserTab(item, undefined, !event.shiftKey)
              else if (readBrowserLibrary().linkTarget === 'external')
                window.open(item.url, '_blank', 'noopener,noreferrer')
              else usePreviewWorkbenchStore.getState().upsertAndActivateItem(item)
            }}
          >
            {text}
          </a>
        )
      })}
    </pre>
  )
}
