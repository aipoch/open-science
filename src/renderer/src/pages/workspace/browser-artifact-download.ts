import type { ProjectFileItem } from '../../../../shared/project-files'
import { isLocalWebSurface } from '@/lib/session-package-capabilities'
import type {
  BrowserDownloadDirectory,
  BrowserSaveManagedFileRequest
} from '../../../web/download-destination'

export { isLocalWebSurface as isLocalWebArtifactDownload }

export const canDownloadArtifacts = (scope: 'project' | 'session'): boolean =>
  isLocalWebSurface()
    ? scope === 'project'
      ? typeof window.api?.previewResources?.acquire === 'function' &&
        typeof window.api?.previewResources?.release === 'function'
      : typeof window.api?.saveManagedFile === 'function'
    : typeof window.api?.[scope === 'project' ? 'saveProjectArtifacts' : 'saveSessionArtifacts'] ===
      'function'

export const downloadArtifactsIndividually = async (
  files: readonly ProjectFileItem[],
  signal?: AbortSignal,
  report?: (processed: number) => void,
  directory?: BrowserDownloadDirectory
): Promise<{ completedIds: string[]; failedIds: string[]; cancelled: boolean }> => {
  const completedIds: string[] = []
  const failedIds: string[] = []
  let cancelled = false
  report?.(0)
  for (let index = 0; index < files.length; index += 1) {
    if (signal?.aborted) {
      failedIds.push(...files.slice(index).map((remaining) => remaining.id))
      cancelled = true
      break
    }
    const file = files[index]
    try {
      const request: BrowserSaveManagedFileRequest = {
        source: file.source,
        projectId: file.projectId,
        fileId: file.sourceFileId,
        versionId: file.sourceVersionId,
        suggestedName: file.name,
        signal,
        ...(directory ? { directory } : { browserDownload: true })
      }
      const result = await window.api.saveManagedFile(request)
      if (result.saved) completedIds.push(file.id)
      else {
        failedIds.push(...files.slice(index).map((remaining) => remaining.id))
        cancelled = true
        break
      }
    } catch {
      failedIds.push(file.id)
    }
    report?.(index + 1)
  }
  return { completedIds, failedIds, cancelled }
}

export const fileToBase64 = async (file: File, maxBytes: number): Promise<string> => {
  if (file.size > maxBytes)
    throw new Error('Environment lock bundle exceeds the safe import limit.')
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
  }
  return btoa(binary)
}
