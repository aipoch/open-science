import type { ProjectFileItem } from '../../../../shared/project-files'
import { WEB_MANAGED_FILE_SIZE_LIMIT_ERROR_NAME } from '../../../../shared/file-save'
import {
  chooseDownloadStream,
  downloadBlob,
  WEB_BLOB_DOWNLOAD_MAX_BYTES,
  webManagedFileSizeLimitError
} from '../../../web/download-destination'

// A batch limit is not a per-file failure: reporting it as one would replace the real reason with
// "N files failed" and still produce a misleading partial archive.
export const PROJECT_EXPORT_LIMIT_ERROR_NAME = 'ProjectExportLimitError'
const projectExportLimitError = (): Error =>
  Object.assign(new Error('Project export limit exceeded.'), {
    name: PROJECT_EXPORT_LIMIT_ERROR_NAME
  })
const isBatchLimitError = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === PROJECT_EXPORT_LIMIT_ERROR_NAME ||
    error.name === WEB_MANAGED_FILE_SIZE_LIMIT_ERROR_NAME)

// Match the generated/ and uploads/ directory layout of the desktop export.
const claimEntry = (file: ProjectFileItem, names: Set<string>): string => {
  const directory = file.source === 'upload' ? 'uploads' : 'generated'
  const leaf = sanitize(file.name.trim().split(/[/\\]/).filter(Boolean).at(-1) ?? '')
  const name = !leaf || ['.', '..', '__proto__'].includes(leaf) ? 'file' : leaf
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const extension = name.slice(stem.length)
  for (let suffix = 1; ; suffix++) {
    const path = directory + '/' + (suffix === 1 ? name : stem + ' (' + suffix + ')' + extension)
    const key = path.normalize('NFC').toLowerCase()
    if (names.has(key)) continue
    names.add(key)
    return path
  }
}

// eslint-disable-next-line no-control-regex
const sanitize = (value: string): string => value.replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')

export const downloadProjectArchive = async (
  projectName: string,
  files: readonly ProjectFileItem[],
  signal: AbortSignal,
  report: (processed: number) => void
): Promise<{ cancelled: boolean; failed: number }> => {
  const base = sanitize(projectName.trim())
  const name = (!base || base === '.' || base === '..' ? 'project' : base) + '-artifacts.zip'
  const stream = await chooseDownloadStream(name)
  if (stream === null) return { cancelled: true, failed: 0 }
  const writer = stream?.getWriter()
  const parts: Blob[] = []
  let outputBytes = 0
  let failed = 0
  try {
    const { Zip, ZipDeflate } = await import('fflate')
    let pending = Promise.resolve()
    const archive = new Zip((error, chunk) => {
      if (error) throw error
      if (writer) pending = pending.then(() => writer.write(chunk))
      else {
        outputBytes += chunk.byteLength
        if (outputBytes > WEB_BLOB_DOWNLOAD_MAX_BYTES) throw webManagedFileSizeLimitError()
        parts.push(new Blob([new Uint8Array(chunk)]))
      }
    })
    const names = new Set<string>()
    let totalBytes = 0
    report(0)
    for (const [index, file] of files.entries()) {
      signal.throwIfAborted()
      let resourceId: string | undefined
      let started = false
      try {
        const resource = await window.api.previewResources.acquire({
          source: file.source,
          projectId: file.projectId,
          fileId: file.sourceFileId,
          versionId: file.sourceVersionId,
          purpose: 'download'
        })
        resourceId = resource.id
        if (
          !Number.isSafeInteger(resource.size) ||
          resource.size < 0 ||
          resource.size > 1024 ** 3 ||
          totalBytes + resource.size > 2 * 1024 ** 3 ||
          names.size >= 5000
        )
          throw projectExportLimitError()
        if (!writer && outputBytes + resource.size > WEB_BLOB_DOWNLOAD_MAX_BYTES)
          throw webManagedFileSizeLimitError()
        const readSignal = AbortSignal.any([signal, AbortSignal.timeout(300_000)])
        const response = await fetch(resource.url, { signal: readSignal })
        if (!response.ok || !response.body) throw new Error('File unavailable.')
        const entry = new ZipDeflate(claimEntry(file, names), { level: 6 })
        started = true
        archive.add(entry)
        let bytes = 0
        await response.body.pipeTo(
          new WritableStream({
            async write(chunk: Uint8Array) {
              bytes += chunk.length
              if (bytes > resource.size) throw new Error('File size changed during download.')
              entry.push(chunk)
              await pending
            }
          }),
          { signal: readSignal }
        )
        if (bytes !== resource.size) throw new Error('Incomplete file download.')
        entry.push(new Uint8Array(), true)
        await pending
        totalBytes += bytes
      } catch (error) {
        // After a ZIP header is written a partial entry cannot be removed safely. Batch limits stop
        // the transfer for the same reason: they apply to the whole archive, not to one file.
        if (started || signal.aborted || isBatchLimitError(error)) throw error
        failed++
      } finally {
        if (resourceId)
          await window.api.previewResources.release({ resourceId }).catch(console.error)
      }
      report(index + 1)
    }
    signal.throwIfAborted()
    if (failed === files.length) {
      await writer?.abort()
    } else {
      archive.end()
      await pending
      signal.throwIfAborted()
      if (writer) await writer.close()
      else downloadBlob(new Blob(parts, { type: 'application/zip' }), name)
    }
    return { cancelled: false, failed }
  } catch (error) {
    await writer?.abort(error).catch(() => undefined)
    if (signal.aborted) return { cancelled: true, failed: 0 }
    throw error
  } finally {
    writer?.releaseLock()
  }
}
