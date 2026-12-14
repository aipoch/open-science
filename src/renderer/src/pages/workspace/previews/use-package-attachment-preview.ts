import { useEffect, useState } from 'react'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import {
  parsePackageAttachmentPreviewPath,
  type PackageAttachmentPreview,
  type PackageResourceKind
} from '../../../../../shared/package-attachment'
import { getFileExtension } from '../preview-support'

export type PackageAttachmentPreviewState =
  PackageAttachmentPreview | { status: 'loading' | 'error'; kind?: PackageResourceKind }

export function usePackageAttachmentPreview(
  item: PreviewFileItem,
  enabled: boolean
): { preview?: PackageAttachmentPreviewState; retry: () => void } {
  const { projectId, sessionId, path, source, name } = item
  const packageAttachmentKind = item.attachmentResource?.kind
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ key: string; preview: PackageAttachmentPreviewState }>()
  const preparePreview = window.api?.packageAttachments?.preparePreview
  const key =
    enabled && source === 'packageAttachment' && projectId && typeof preparePreview === 'function'
      ? JSON.stringify([projectId, sessionId, path, attempt])
      : undefined

  useEffect(() => {
    if (!key || !projectId) return
    let active = true
    const prepare = async (): Promise<PackageAttachmentPreview> =>
      preparePreview({ projectId, sessionId, ...parsePackageAttachmentPreviewPath(path) })
    void prepare().then(
      (preview) => {
        if (active) setResult({ key, preview })
      },
      () => {
        if (active) setResult({ key, preview: { status: 'error', kind: packageAttachmentKind } })
      }
    )
    return () => {
      active = false
    }
  }, [key, packageAttachmentKind, path, preparePreview, projectId, sessionId])

  let preview: PackageAttachmentPreviewState | undefined
  if (key) {
    preview =
      result?.key === key
        ? result.preview
        : {
            status: getFileExtension(name) === 'zip' ? 'loading' : 'file',
            kind: packageAttachmentKind
          }
  }
  return { preview, retry: () => setAttempt((value) => value + 1) }
}
