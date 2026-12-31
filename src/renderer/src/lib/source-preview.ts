import { browserAddress } from '../../../shared/browser-navigation'
import type { PreviewSourceItem } from '../stores/preview-workbench-contract'

type SourcePreviewInput = {
  href: string
  title?: string
}

const createSourcePreviewItem = ({
  href,
  title
}: SourcePreviewInput): PreviewSourceItem | undefined => {
  const url = browserAddress(href)
  if (!url) return undefined

  const sourceTitle = title?.trim() || url.hostname
  return {
    id: `source:${crypto.randomUUID()}`,
    sessionId: '__sources__',
    title: sourceTitle,
    type: 'source',
    url: url.href
  }
}

export { createSourcePreviewItem }
