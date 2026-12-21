import { desktopRuntimeWritable } from '../../../stores/desktop-runtime-recovery-store'
import { useEffect, useState } from 'react'

import type { ManagedPreviewResource } from '../../../../../shared/preview-resources'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'

import { usePreviewResourceKey } from './usePreviewResourceGeneration'
import { createManagedPreviewRequest } from './preview-file-reader'

type ManagedPreviewResourceState =
  | { status: 'idle'; resource?: undefined; error?: undefined }
  | { status: 'loading'; resource?: undefined; error?: undefined }
  | { status: 'ready'; resource: ManagedPreviewResource; error?: undefined }
  | { status: 'error'; resource?: undefined; error: Error }

const idleState: ManagedPreviewResourceState = { status: 'idle' }

type ManagedPreviewResourceResult =
  | { requestKey: string; status: 'ready'; resource: ManagedPreviewResource }
  | { requestKey: string; status: 'error'; error: Error }

// Encoding may still be staging the original bytes when the preview unmounts.
// Pin the exact capability until the independent job has settled.
const readers = new WeakMap<ManagedPreviewResource, Promise<void>>()
export function pinPreviewResource(resource: ManagedPreviewResource): () => void {
  const { promise, resolve } = Promise.withResolvers<void>()
  const pending = readers.get(resource)
  readers.set(resource, pending ? Promise.all([pending, promise]).then(() => {}) : promise)
  return resolve
}

// Acquires and releases one managed-file capability with the component lifecycle.
const useManagedPreviewResource = (
  item: Pick<PreviewFileItem, 'path' | 'source' | 'mimeType' | 'size' | 'mtimeMs'> &
    Partial<
      Pick<
        PreviewFileItem,
        | 'projectId'
        | 'sessionId'
        | 'managedFileId'
        | 'selectedVersionId'
        | 'browserRootId'
        | 'browserFiles'
      >
    > & { maxBytes?: number },
  enabled = true,
  browserZip?: string
): ManagedPreviewResourceState => {
  const [result, setResult] = useState<ManagedPreviewResourceResult | null>(null)
  // File metadata invalidates a capability when the same path is replaced in place.
  const requestKey = usePreviewResourceKey(item)
  const {
    source,
    path,
    projectId,
    sessionId,
    browserRootId,
    browserFiles,
    managedFileId,
    selectedVersionId,
    mimeType,
    maxBytes,
    size,
    mtimeMs
  } = item

  useEffect(() => {
    if (!enabled || !desktopRuntimeWritable()) return

    let disposed = false
    let acquiredResource: ManagedPreviewResource | undefined

    const acquireResource = async (): Promise<ManagedPreviewResource> =>
      window.api.previewResources.acquire(
        createManagedPreviewRequest({
          source,
          path,
          projectId,
          sessionId,
          browserRootId,
          browserFiles,
          browserZip,
          managedFileId,
          selectedVersionId,
          mimeType,
          maxBytes
        })
      )

    void acquireResource()
      .then((resource) => {
        // Release acquisitions that complete after the consumer was unmounted or disabled.
        if (disposed) {
          void window.api.previewResources
            .release({ resourceId: resource.id })
            .catch(() => undefined)
          return
        }

        acquiredResource = resource
        setResult({ requestKey, status: 'ready', resource })
      })
      .catch((error: unknown) => {
        if (!disposed) {
          setResult({
            requestKey,
            status: 'error',
            error: error instanceof Error ? error : new Error(String(error))
          })
        }
      })

    return () => {
      disposed = true
      // Releasing the capability lets the main process forget the path and future protocol access.
      if (acquiredResource) {
        const resource = acquiredResource
        const pending = readers.get(resource)
        const release = (): void => {
          void window.api.previewResources
            .release({ resourceId: resource.id })
            .catch(() => undefined)
        }
        if (pending) void pending.then(release)
        else release()
      }
      queueMicrotask(() => {
        setResult((currentResult) =>
          currentResult?.requestKey === requestKey ? null : currentResult
        )
      })
    }
  }, [
    enabled,
    browserZip,
    mimeType,
    maxBytes,
    mtimeMs,
    browserRootId,
    browserFiles,
    managedFileId,
    path,
    projectId,
    sessionId,
    selectedVersionId,
    size,
    source,
    requestKey
  ])

  if (!enabled) return idleState
  if (result?.requestKey !== requestKey) return { status: 'loading' }
  return result
}

export { useManagedPreviewResource }
export type { ManagedPreviewResourceState }
