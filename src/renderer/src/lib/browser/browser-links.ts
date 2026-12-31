import { createManagedPreviewRequest } from '@/lib/preview-file-reader'
import type { BrowserPlace } from './browser-places'

export async function checkApplicationLinks(
  groups: { id: string; pages: BrowserPlace[] }[]
): Promise<{ missing: string[]; incomplete: boolean }> {
  const missing: string[] = []
  let incomplete = false
  for (const group of groups) {
    let linked = false
    let unknown = false
    const files = group.pages.flatMap((p) => (p.file ? [p.file] : []))
    for (const file of files) {
      const request = { ...file, mimeType: 'text/html' }
      let resource
      try {
        resource = await window.api.previewResources.acquire(createManagedPreviewRequest(request))
      } catch (error) {
        // IPC can preserve the Node error code only in the serialized message.
        if (
          !(error instanceof Error && /\bENOENT\b/.test(error.message)) &&
          (error as { code?: string } | null)?.code !== 'ENOENT'
        )
          unknown = true
        continue
      }
      if (!resource.application) unknown = true
      linked = resource.application?.id === group.id
      try {
        await window.api.previewResources.release({ resourceId: resource.id })
      } catch {
        // The resource may already have been released by a concurrent tab close.
      }
      if (linked) break
    }
    if (files.length && !linked) {
      if (unknown) incomplete = true
      else missing.push(group.id)
    }
  }
  return { missing, incomplete }
}
