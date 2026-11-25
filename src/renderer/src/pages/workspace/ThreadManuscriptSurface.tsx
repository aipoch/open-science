import { Component, lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { ErrorNotice } from '@/components/error-notice'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import { useManuscriptAskAI } from './previews/manuscript/ask-ai'
import { useManagedPreviewResource } from './previews/useManagedPreviewResource'

const ManuscriptEditor = lazy(() => import('./previews/manuscript/ManuscriptEditor'))

class ManuscriptErrorBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }
  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

const LoadManuscript = ({
  item,
  onLoaded
}: {
  item: PreviewFileItem
  onLoaded: (markdown: string) => void
}): React.JSX.Element => {
  const { t } = useTranslation()
  const docx = /\.docx$/iu.test(item.name)
  const maxBytes = (docx ? 8 : 1) * 1024 * 1024
  const { resource, error } = useManagedPreviewResource({ ...item, maxBytes })
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!resource) return
    const controller = new AbortController()
    const load = async (): Promise<void> => {
      if (resource.size > maxBytes) throw new Error('File exceeds editor limit')
      const response = await fetch(resource.url, { signal: controller.signal, cache: 'no-store' })
      if (!response.ok) throw new Error('File read failed')
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength !== resource.size || bytes.byteLength > maxBytes)
        throw new Error('Incomplete file')
      if (controller.signal.aborted) return
      const markdown = docx
        ? await (await import('./previews/manuscript/docx-import')).docxToMarkdown(bytes)
        : new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (markdown.includes('\0')) throw new Error('Not a text file')
      if (!controller.signal.aborted) onLoaded(markdown)
    }
    void load().catch(() => {
      if (!controller.signal.aborted) setFailed(true)
    })
    return () => controller.abort()
  }, [docx, maxBytes, onLoaded, resource])
  return failed || error ? (
    <ErrorNotice inline role="alert" title={t('Could not open this file.')} />
  ) : (
    <div role="status">{t('Loading…')}</div>
  )
}

export const ThreadManuscriptSurface = ({
  item,
  projectId,
  onDirtyChange
}: {
  item: PreviewFileItem
  projectId: string | undefined
  onDirtyChange: (dirty: boolean) => void
}): React.JSX.Element => {
  const { t } = useTranslation()
  // Keep the source snapshot for this editing session. A metadata refresh or newer head must
  // not overwrite an in-progress manuscript. A different selection/reload gets a fresh key.
  const [source] = useState(item)
  const onAskAI = useManuscriptAskAI(projectId, source)
  const [markdown, setMarkdown] = useState<string>()
  return (
    <ManuscriptErrorBoundary
      fallback={<ErrorNotice inline role="alert" title={t('Could not open this file.')} />}
    >
      {markdown === undefined ? (
        <LoadManuscript item={source} onLoaded={setMarkdown} />
      ) : (
        <Suspense fallback={<div role="status">{t('Loading…')}</div>}>
          <ManuscriptEditor
            initialMarkdown={markdown}
            documentName={source.name}
            onAskAI={onAskAI}
            onDirtyChange={onDirtyChange}
          />
        </Suspense>
      )}
    </ManuscriptErrorBoundary>
  )
}
