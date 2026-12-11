import { i18next } from '@/i18n'
import {
  FILE_MISSING_MESSAGE_KEY,
  FILE_OUTSIDE_STORAGE_MESSAGE_KEY,
  isMissingFileError,
  isOutsideStorageError
} from './previews/preview-errors'
import {
  parsePackageAttachmentPreviewPath,
  type PackageResourceKind
} from '../../../../shared/package-attachment'
import { packageResourceInputLimit } from '../../../../shared/package-resource-input'
import { CONNECTOR_TEMPLATE_MAX_BYTES } from '../../../../shared/settings-runtime'
import { importAttachedConnectors } from './import-attached-connectors'
import { importAttachedSkills } from './import-attached-skills'
import { importAttachedSpecialist } from './import-attached-specialist'

type Attachment = {
  projectId: string
  sessionId: string
  path: string
  fileName: string
  kind: PackageResourceKind
}

async function readAttachment(
  { projectId, sessionId, path, fileName, kind }: Attachment,
  signal: AbortSignal
): Promise<File> {
  const limit = packageResourceInputLimit(kind, fileName)
  if (!limit) throw new Error('Unsupported package resource.')
  const lease = await window.api.previewResources.acquire({
    source: 'packageAttachment',
    projectId,
    sessionId,
    path,
    maxBytes: limit
  })
  try {
    if (lease.size > limit) throw new Error('Resource exceeds the import limit.')
    const chunks: Uint8Array<ArrayBuffer>[] = []
    for (let begin = 0; begin < lease.size; begin += 1024 * 1024) {
      signal.throwIfAborted()
      const end = Math.min(begin + 1024 * 1024, lease.size)
      const { data } = await window.api.previewResources.readRange({
        resourceId: lease.id,
        begin,
        end
      })
      if (data.byteLength !== end - begin) throw new Error('Incomplete attachment.')
      chunks.push(new Uint8Array(data))
    }
    const blob = new Blob(chunks)
    if (kind === 'skill' && /\.m(?:d|arkdown)$/i.test(fileName)) {
      const { zipSync } = await import('fflate')
      const content = zipSync(
        { 'SKILL.md': new Uint8Array(await blob.arrayBuffer()) },
        { level: 0 }
      )
      return new File([new Uint8Array(content)], fileName + '.zip')
    }
    if (kind === 'connector' && /\.zip$/i.test(fileName)) {
      const { unzipSync } = await import('fflate')
      const files = Object.entries(
        unzipSync(new Uint8Array(await blob.arrayBuffer()), {
          filter: (entry) =>
            /^[^/\\:]+\.json$/i.test(entry.name) &&
            entry.originalSize <= CONNECTOR_TEMPLATE_MAX_BYTES
        })
      )
      if (files.length !== 1) throw new Error('Invalid Connector archive.')
      const [name, bytes] = files[0]
      return new File([new Uint8Array(bytes)], name)
    }
    return new File([blob], fileName)
  } finally {
    await window.api.previewResources.release({ resourceId: lease.id })
  }
}

function reportReadFailure(error: unknown): never {
  if (isMissingFileError(error)) throw new Error(i18next.t(FILE_MISSING_MESSAGE_KEY))
  if (isOutsideStorageError(error)) throw new Error(i18next.t(FILE_OUTSIDE_STORAGE_MESSAGE_KEY))
  throw new Error(i18next.t('Unable to read the selected content file.'))
}

// Recheck provenance and current matches at click time, including retries after a partial import.
export async function importPackageAttachment(
  attachment: Attachment,
  signal: AbortSignal
): Promise<void> {
  const { projectId, sessionId, path, kind } = attachment
  signal.throwIfAborted()
  const status = await window.api.packageAttachments
    .resourceStatus?.({
      projectId,
      sessionId,
      ...parsePackageAttachmentPreviewPath(path)
    })
    .catch(reportReadFailure)
  if (!status || status.kind !== kind)
    throw new Error(i18next.t('Unable to read the selected content file.'))
  signal.throwIfAborted()
  if (status.items.every((item) => item.status === 'imported')) return
  const file = await readAttachment(attachment, signal).catch(reportReadFailure)
  signal.throwIfAborted()
  switch (kind) {
    case 'skill':
      return importAttachedSkills(file, signal, status.items)
    case 'connector':
      return importAttachedConnectors(file, signal, status.items)
    case 'specialist':
      return importAttachedSpecialist(file, signal)
  }
}
