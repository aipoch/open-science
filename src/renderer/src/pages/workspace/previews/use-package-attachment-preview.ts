import { useEffect, useState } from 'react'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import {
  parsePackageAttachmentPreviewPath,
  type PackageAttachmentPreview,
  type PackageResourceKind
} from '../../../../../shared/package-attachment'

export type PackageAttachmentPreviewState =
  | PackageAttachmentPreview
  | { status: 'loading'; kind?: PackageResourceKind }
  | { status: 'error'; kind?: PackageResourceKind; error: unknown }

export function usePackageAttachmentPreview(
  item: PreviewFileItem,
  enabled: boolean
): { preview?: PackageAttachmentPreviewState; retry: () => void } {
  const { projectId, sessionId, path, source, name } = item
  const kind = item.attachmentResource?.kind
  const attachment = enabled && source === 'packageAttachment'
  // Restored tabs may have only the display name. Let the host check their stored name
  // in the background without replacing a working ordinary preview on failure.
  const zip =
    item.attachmentIsZip ?? (/\.zip$/i.test(name) ? true : item.isPackageNote ? false : undefined)
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ key: string; preview: PackageAttachmentPreviewState }>()
  const preparePreview = window.api?.packageAttachments?.preparePreview
  const key =
    attachment && zip !== false && projectId && typeof preparePreview === 'function'
      ? JSON.stringify([projectId, sessionId, path, zip, kind, attempt])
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
      (error: unknown) => {
        if (active && zip) setResult({ key, preview: { status: 'error', kind, error } })
      }
    )
    return () => {
      active = false
    }
  }, [key, kind, path, preparePreview, projectId, sessionId, zip])

  const preview: PackageAttachmentPreviewState | undefined = !attachment
    ? undefined
    : key && result?.key === key
      ? result.preview
      : { status: key && zip ? 'loading' : 'file', kind }
  return { preview, retry: () => setAttempt((value) => value + 1) }
}
