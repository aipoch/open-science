import { isSkillPackageIgnoredPath, SKILL_IMPORT_LIMITS } from '@aipoch/skills/document'
import { SPECIALIST_PACKAGE_ARCHIVE_LIMITS } from '@aipoch/specialists'
import { safePackageAttachmentName, type PackageResourceKind } from './package-attachment'
import { CONNECTOR_TEMPLATE_MAX_BYTES } from './settings-runtime'
import { packageResourceInputLimit } from './package-resource-input'

export class PackageResourceFolderError extends Error {
  constructor(
    readonly code: 'RESOURCE_FORMAT_INVALID' | 'RESOURCE_TOO_LARGE',
    message: string
  ) {
    super(message)
  }
}

const limits = {
  skill: {
    fileCount: SKILL_IMPORT_LIMITS.maxBundleEntries,
    fileBytes: SKILL_IMPORT_LIMITS.maxSkillArchiveBytes,
    uncompressedBytes: SKILL_IMPORT_LIMITS.maxBundleBytes,
    pathDepth: SKILL_IMPORT_LIMITS.maxDepth + 1
  },
  specialist: SPECIALIST_PACKAGE_ARCHIVE_LIMITS,
  connector: {
    fileCount: 1,
    fileBytes: CONNECTOR_TEMPLATE_MAX_BYTES,
    uncompressedBytes: CONNECTOR_TEMPLATE_MAX_BYTES,
    pathDepth: 1
  }
}
const invalid = (message: string): never => {
  throw new PackageResourceFolderError('RESOURCE_FORMAT_INVALID', message)
}
const tooLarge = (message: string): never => {
  throw new PackageResourceFolderError('RESOURCE_TOO_LARGE', message)
}

// The picker supplies File objects scoped to a user selection. Never re-open their names as host paths.
export async function packPackageResourceFolder(
  kind: PackageResourceKind,
  files: readonly File[],
  signal: AbortSignal
): Promise<File> {
  signal.throwIfAborted()
  const root = files[0]?.webkitRelativePath.split('/')[0]
  if (!root) throw new PackageResourceFolderError('RESOURCE_FORMAT_INVALID', 'The folder is empty.')
  const entries = new Map<string, File>()
  const names = new Set<string>()
  const budget = limits[kind]
  let total = 0
  for (const file of files) {
    const [folder, ...parts] = file.webkitRelativePath.split('/')
    const path = parts.join('/')
    if (
      folder !== root ||
      parts.at(-1) !== file.name ||
      [folder, ...parts].some(
        (part) => !part || part === '.' || part === '..' || /[\\:\0]/.test(part)
      )
    )
      invalid('The folder contains an invalid relative path.')
    if (parts.some((part) => /^(?:\.DS_Store|Thumbs\.db|__MACOSX)$/i.test(part))) continue
    if (kind === 'skill' && isSkillPackageIgnoredPath(path))
      invalid(`The folder contains a path excluded from Skill packages: ${path}`)
    if (kind === 'connector' && (parts.length !== 1 || !/\.json$/i.test(path) || entries.size))
      invalid(`A Connector folder requires one root-level JSON template. Unexpected file: ${path}`)
    if (parts.length > budget.pathDepth) invalid(`File path is too deep: ${path}`)
    const key = path.normalize('NFC').toLowerCase()
    if (names.has(key)) invalid(`The folder contains duplicate file paths: ${path}`)
    names.add(key)
    total += file.size
    if (
      file.size > budget.fileBytes ||
      total > budget.uncompressedBytes ||
      entries.size >= budget.fileCount
    )
      tooLarge(`The folder exceeds the ${kind} package limits at ${path}.`)
    entries.set(path, file)
  }
  if (!entries.size) invalid('The folder does not contain resource files.')

  // Preflight the whole selection before reading bytes; compress bounded chunks into one upload.
  const name = safePackageAttachmentName(`${root}.zip`)
  const archiveLimit = packageResourceInputLimit(kind, name)!
  const chunks: BlobPart[] = []
  let compressedBytes = 0
  const { Zip, ZipDeflate } = await import('fflate')
  signal.throwIfAborted()
  const zip = new Zip((error, chunk) => {
    if (error) throw error
    compressedBytes += chunk.length
    if (compressedBytes > archiveLimit)
      tooLarge('The compressed resource exceeds the upload size limit.')
    chunks.push(new Uint8Array(chunk))
  })
  try {
    for (const [path, file] of entries) {
      signal.throwIfAborted()
      const entry = new ZipDeflate(path, { level: 1 })
      entry.mtime = new Date(2000, 0, 1)
      zip.add(entry)
      for (let offset = 0; offset < file.size; offset += 256 * 1024) {
        const end = Math.min(file.size, offset + 256 * 1024)
        const chunk = await file.slice(offset, end).arrayBuffer()
        if (chunk.byteLength !== end - offset) invalid(`File changed while packing: ${path}`)
        signal.throwIfAborted()
        entry.push(new Uint8Array(chunk))
      }
      entry.push(new Uint8Array(), true)
    }
    zip.end()
    return new File(chunks, name, { type: 'application/zip' })
  } finally {
    zip.terminate()
  }
}
