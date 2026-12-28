import { Component, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { AgentMarkdown } from '../streamdown/AgentMarkdown'
import { Button } from '../ui/button'
import { cn } from '@/lib/utils'
import { SourceSurface } from './SourceSurface'
import type { SourceEditorProps } from './SourceEditor'

class PreviewBoundary extends Component<
  { children: ReactNode; onFailure: () => void },
  { failed: boolean }
> {
  state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }
  componentDidCatch(): void {
    this.props.onFailure()
  }
  render(): ReactNode {
    return this.state.failed ? null : this.props.children
  }
}

export function MarkdownSwitch({
  preview,
  onChange
}: {
  preview: boolean
  onChange: (preview: boolean) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div className="flex shrink-0 gap-1">
      {[false, true].map((rendered) => {
        const label = rendered ? t('Preview') : t('Source')
        return (
          <Button
            key={String(rendered)}
            type="button"
            aria-label={label}
            aria-pressed={preview === rendered}
            variant={preview === rendered ? 'secondary' : 'ghost'}
            size="xs"
            onClick={() => onChange(rendered)}
          >
            {label}
          </Button>
        )
      })}
    </div>
  )
}

export function MarkdownDraft({
  previewBody,
  metadata,
  allowMedia = false,
  className,
  ...props
}: SourceEditorProps & {
  previewBody?: string
  metadata?: ReactNode
  allowMedia?: boolean
}): React.JSX.Element {
  const [preview, setPreview] = useState(false)
  const markdown = props.language === 'markdown' || props.language === 'skill'
  const showing = preview && markdown
  return (
    <div data-source-draft="" className={cn('flex min-h-0 flex-1 flex-col', className)}>
      {markdown && (
        <div className="flex shrink-0 border-b border-border p-1">
          <MarkdownSwitch preview={preview} onChange={setPreview} />
        </div>
      )}
      <div className="min-h-0 flex-1" hidden={showing}>
        <SourceSurface {...props} hidden={showing} navigation="document" />
      </div>
      {showing && (
        <PreviewBoundary onFailure={() => setPreview(false)}>
          <div className="min-h-0 flex-1 overflow-auto p-4">
            {metadata}
            <AgentMarkdown content={previewBody ?? props.value} allowMedia={allowMedia} />
          </div>
        </PreviewBoundary>
      )}
    </div>
  )
}
