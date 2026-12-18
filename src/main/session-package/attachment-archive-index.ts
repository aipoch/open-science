import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  getPackageIntroduction,
  getPackageIntroductionFormat,
  isPackageIntroductionFilename,
  packageAttachmentIndexSchema,
  packageAttachmentKey,
  packageIntroductionFilename,
  packageIntroductionFormatSchema,
  PACKAGE_ATTACHMENT_FILE_LIMIT,
  PACKAGE_INTRODUCTION_HTML_MAX_BYTES,
  type PackageAttachmentIndex
} from '../../shared/package-attachment'
import { INTRODUCTION_ASSET_LIMIT } from '../../shared/introduction-assets'

type AttachmentFile = PackageAttachmentIndex['files'][number]
const local = packageAttachmentIndexSchema.shape
const introductionFile = z.strictObject({
  path: z.string(),
  size: local.files.element.shape.size,
  sha256: local.files.element.shape.sha256,
  mimeType: z.string()
})
const directoryIndex = z.strictObject({
  schemaVersion: z.literal(2),
  projectId: local.projectId,
  sessionId: local.sessionId,
  revision: local.revision,
  categories: local.categories,
  files: local.files,
  resourceReferences: local.resourceReferences,
  introduction: z.strictObject({
    format: packageIntroductionFormatSchema,
    entry: z.string(),
    files: z
      .array(introductionFile)
      .min(1)
      .max(INTRODUCTION_ASSET_LIMIT + 1)
  })
})

const entryMime = (format: 'md' | 'html'): string =>
  format === 'html' ? 'text/html' : 'text/markdown'

export function decodeAttachmentIndex(value: unknown): PackageAttachmentIndex {
  if (
    !value ||
    typeof value !== 'object' ||
    !('schemaVersion' in value) ||
    value.schemaVersion !== 2
  ) {
    // The local schema also represents upgraded snapshots. A v1 archive must never opt
    // into those semantics via local-only fields or gain the extra slot for an entry.
    if (
      value &&
      typeof value === 'object' &&
      ('introductionAssets' in value || 'introduction' in value)
    )
      throw new Error('Invalid legacy attachment index.')
    const index = packageAttachmentIndexSchema.parse(value)
    if (index.files.filter((file) => !file.resource).length > PACKAGE_ATTACHMENT_FILE_LIMIT)
      throw new Error('Legacy attachment file limit exceeded.')
    return index
  }

  const { introduction, ...index } = directoryIndex.parse(value)
  const { format, entry, files } = introduction
  const selected = files.find((file) => file.path === entry)
  const assets = files.filter((file) => file.path !== entry)
  if (
    entry !== packageIntroductionFilename(format) ||
    !selected ||
    !selected.size ||
    selected.mimeType !== entryMime(format) ||
    (format === 'html' && selected.size > PACKAGE_INTRODUCTION_HTML_MAX_BYTES) ||
    assets.length + 1 !== files.length ||
    index.files.some(
      (file) =>
        isPackageIntroductionFilename(file.name) ||
        packageAttachmentKey(file.name) === 'introduction'
    )
  )
    throw new Error('Invalid session package introduction directory.')

  // Portable entries have no store IDs or timestamps. Make repeated reads deterministic
  // while reserving the entire set of business IDs (including case-insensitive aliases).
  const used = new Set(index.files.map((file) => file.id.toLowerCase()))
  const idFor = (path: string): string => {
    const base =
      'att_' +
      createHash('sha256')
        .update('introduction/' + path)
        .digest('hex')
    let id = base
    for (let suffix = 1; used.has(id); suffix++) id = base + '-' + suffix
    used.add(id)
    return id
  }
  return packageAttachmentIndexSchema.parse({
    ...index,
    schemaVersion: 1,
    introductionFormat: format,
    files: [
      ...index.files,
      {
        id: idFor(entry),
        name: entry,
        originalName: entry,
        categoryId: null,
        size: selected.size,
        sha256: selected.sha256,
        mimeType: selected.mimeType,
        addedAt: new Date(0).toISOString()
      }
    ],
    introductionAssets: assets.map((file) => ({ ...file, id: idFor(file.path) }))
  })
}

export function archivedAttachmentIndex(index: PackageAttachmentIndex): unknown {
  const { introductionAssets, introductionFormat, ...base } = index
  if (!introductionAssets) return index
  const entry = getPackageIntroduction(index)
  if (!entry) throw new Error('Missing session package introduction entry.')
  const format = introductionFormat ?? 'md'
  return {
    ...base,
    schemaVersion: 2,
    files: index.files.filter((file) => file !== entry),
    introduction: {
      format,
      entry: entry.name,
      files: [
        { path: entry.name, size: entry.size, sha256: entry.sha256, mimeType: entryMime(format) },
        ...introductionAssets.map(({ path, size, sha256, mimeType }) => ({
          path,
          size,
          sha256,
          mimeType
        }))
      ]
    }
  }
}

export const archivedAttachmentPath = (
  index: PackageAttachmentIndex,
  file: AttachmentFile
): string =>
  index.introductionAssets &&
  file.name === packageIntroductionFilename(getPackageIntroductionFormat(index))
    ? 'introduction/' + file.name
    : file.name

// Private, opaque store names cannot alias an author-controlled business filename.
export const assetStorageName = (id: string): string => '.intro-' + id

export function attachmentMembers(index: PackageAttachmentIndex): Array<{
  id: string
  local: string
  archive: string
  size: number
  sha256: string
  mimeType: string
}> {
  return [
    ...index.files.map((file) => ({
      ...file,
      local: file.name,
      archive: archivedAttachmentPath(index, file)
    })),
    ...(index.introductionAssets ?? []).map((asset) => ({
      ...asset,
      local: assetStorageName(asset.id),
      archive: 'introduction/' + asset.path
    }))
  ]
}
