import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  parseSkillDocument,
  selectSkillManifests,
  SKILL_IMPORT_LIMITS
} from '@aipoch/skills/document'
import { SPECIALIST_PACKAGE_ARCHIVE_LIMITS } from '@aipoch/specialists'
import {
  normalizeSpecialistArchiveFiles,
  scanSpecialistArchive,
  validateSpecialistPackage
} from '@aipoch/specialists/node'
import {
  isPackageAttachmentZip,
  packageAttachmentKey,
  safePackageAttachmentName,
  type PackageAttachmentIndex,
  type PackageAttachmentPreview,
  type PackageResourceKind
} from '../../shared/package-attachment'
import { CONNECTOR_TEMPLATE_MAX_BYTES } from '../../shared/settings-runtime'
import { assertRegularStoragePath } from '../artifacts/provenance-storage'
import { readExactRange } from '../managed-preview-resources'
import { parseConnectorTemplate } from '../settings/connector-template'
import { fileChecksum } from './archive'
import { CONNECTOR_ARCHIVE_LIMITS, connectorArchiveEntry } from './package-connector-template'

export type AttachmentPreviewFile = Pick<
  PackageAttachmentIndex['files'][number],
  'id' | 'sha256' | 'size' | 'name' | 'originalName' | 'resource' | 'mimeType'
>
type Archive = Extract<PackageAttachmentPreview, { status: 'archive' }>
type Member = Archive['members'][number] & { sha256: string }
type Prepared = { preview: Archive; members: Map<string, Member> }

const SKILL_PREVIEW_LIMITS = {
  compressedBytes: SKILL_IMPORT_LIMITS.maxBundleBytes,
  uncompressedBytes: SKILL_IMPORT_LIMITS.maxBundleBytes,
  fileCount: SKILL_IMPORT_LIMITS.maxBundleEntries,
  fileBytes: SKILL_IMPORT_LIMITS.maxFileBytes,
  pathDepth: SKILL_IMPORT_LIMITS.maxDepth + 1,
  compressionRatio: SPECIALIST_PACKAGE_ARCHIVE_LIMITS.compressionRatio
}
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === 'ENOENT'
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const directoryName = ({ id, sha256 }: AttachmentPreviewFile): string =>
  packageAttachmentKey(`.attachment-preview-${id}-${sha256}`)

function portableArchiveSegment(segment: string): boolean {
  if (!segment || segment === '.' || segment === '..') return false
  const normalized = segment.normalize('NFC').replace(/^\./, '_')
  return normalized === safePackageAttachmentName(normalized)
}

// The ZIP reader bounds the entire bundle. Each shallowest manifest owns its subtree,
// including nested SKILL.md examples, and has a separate import budget.
function withinSkillLimits(files: Record<string, Uint8Array>, roots: Iterable<string>): boolean {
  const budgets = new Map(Array.from(roots, (root) => [root, { count: 0, bytes: 0 }]))
  for (const [path, bytes] of Object.entries(files)) {
    const parts = path.split('/')
    if (parts.length > SKILL_PREVIEW_LIMITS.pathDepth) return false
    parts.pop()
    while (parts.length && !budgets.has(parts.join('/'))) parts.pop()
    const budget = budgets.get(parts.join('/'))
    if (!budget) continue
    budget.count++
    budget.bytes += bytes.length
    if (
      budget.count > SKILL_IMPORT_LIMITS.maxFiles ||
      budget.bytes > SKILL_IMPORT_LIMITS.maxTotalBytes
    )
      return false
  }
  return true
}

function classifyArchive(
  files: Record<string, Uint8Array>,
  expected: PackageResourceKind | undefined
): Pick<Archive, 'kind' | 'entry'> | undefined {
  const specialist =
    !expected || expected === 'specialist' ? normalizeSpecialistArchiveFiles(files) : undefined
  if (specialist) {
    const { preview } = validateSpecialistPackage(
      specialist,
      {
        appVersion: '',
        skills: [],
        builtinSkills: [],
        connectorIds: [],
        protectedSpecialistIds: []
      },
      'zip',
      parseSkillDocument
    )
    const manifest = Object.hasOwn(files, 'manifest.json')
      ? 'manifest.json'
      : Object.keys(files).find((path) => /^[^/]+\/manifest\.json$/.test(path))
    const entry = manifest?.replace(/manifest\.json$/, 'specialist.json')
    if (
      entry &&
      preview.summary &&
      !preview.diagnostics.some(({ severity }) => severity === 'error')
    )
      return { kind: 'specialist', entry }
    // A specialist-shaped archive may contain embedded skills. Preserve its package boundary.
    if (specialist.some(({ path }) => path === 'specialist.json')) return undefined
  }

  if (expected === 'specialist') return undefined
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const manifests =
    expected === 'connector' ? new Map<string, string>() : selectSkillManifests(Object.keys(files))
  if (manifests.size > SKILL_IMPORT_LIMITS.maxSkillsPerBundle) return undefined
  const skill = Array.from(manifests.values()).find((path) => {
    try {
      return parseSkillDocument(decoder.decode(files[path])).name?.trim()
    } catch {
      return false
    }
  })
  // Indexed Connectors follow import rules. Older untyped ZIPs may have one wrapper directory.
  const candidates =
    expected === 'skill'
      ? []
      : expected === 'connector'
        ? [connectorArchiveEntry(files)]
        : Object.keys(files).filter((path) => /^[^/]+(?:\/[^/]+)?\.json$/i.test(path))
  const connectors = candidates.filter((path): path is string => {
    if (!path || files[path].length > CONNECTOR_TEMPLATE_MAX_BYTES) return false
    try {
      const template = parseConnectorTemplate(decoder.decode(files[path]))
      return (
        template.ready &&
        !!template.definition &&
        !template.diagnostics.some(({ severity }) => severity === 'error')
      )
    } catch {
      // An unrelated binary JSON file must not invalidate a legacy Skill.
      return false
    }
  })
  if (skill && !connectors.length && withinSkillLimits(files, manifests.keys()))
    return { kind: 'skill', entry: skill }
  if (!skill && connectors.length === 1) return { kind: 'connector', entry: connectors[0] }
  // An ordinary attachment can itself be a website. Do not reclassify
  // malformed indexed resources or ambiguous tool bundles as HTML.
  if (!expected && !manifests.size && !connectors.length) {
    const pages = Object.keys(files)
      .filter((path) => /\.html?$/i.test(path))
      .sort()
    const entry =
      pages.find((path) => /^index\.html?$/i.test(path)) ??
      pages.find((path) => /\/index\.html?$/i.test(path)) ??
      pages[0]
    if (entry) return { kind: 'html', entry }
  }
  return undefined
}

async function readMember(directory: string, member: Member): Promise<string> {
  await assertRegularStoragePath(dirname(directory), basename(directory) + '/' + member.path)
  const path = join(directory, member.path)
  const stat = await lstat(path)
  if (!stat.isFile() || stat.size !== member.size)
    throw new Error('Archive preview member changed.')
  return path
}

// Finish all in-flight reads before replacing the directory. Filesystem metadata
// alone cannot prove that an extracted file still has its original bytes.
async function membersIntact(directory: string, members: Map<string, Member>): Promise<boolean> {
  const verify = async (member: Member): Promise<boolean> => {
    try {
      return (await fileChecksum(await readMember(directory, member))) === member.sha256
    } catch {
      return false
    }
  }
  const batchSize = 4
  const entries = Array.from(members.values())
  for (let i = 0; i < entries.length; i += batchSize) {
    const valid = await Promise.all(entries.slice(i, i + batchSize).map(verify))
    if (valid.includes(false)) return false
  }
  return true
}

export class PackageAttachmentPreviewCache {
  private readonly directories = new Map<string, Prepared>()

  // The attachment store serializes this with replacement, deletion and reads for the same Session.
  async prepare(
    file: AttachmentPreviewFile,
    path: string,
    inspectOnly = false
  ): Promise<PackageAttachmentPreview> {
    const kind = file.resource?.kind
    const ordinary = { status: 'file', ...(kind ? { kind } : {}) } as const
    const invalid = kind ? ({ status: 'invalid', kind } as const) : ordinary
    if (!isPackageAttachmentZip(file)) return ordinary
    const limits =
      kind === 'skill'
        ? SKILL_PREVIEW_LIMITS
        : kind === 'connector'
          ? CONNECTOR_ARCHIVE_LIMITS
          : SPECIALIST_PACKAGE_ARCHIVE_LIMITS
    if (file.size > (kind ? limits.compressedBytes : SKILL_PREVIEW_LIMITS.compressedBytes))
      return invalid

    const directory = join(dirname(path), directoryName(file))
    const previous = this.directories.get(directory)
    if (previous) {
      if (inspectOnly) return { status: 'file', archiveSupported: true }
      if ((await fileChecksum(path)) !== file.sha256)
        throw new Error(
          'Package attachment changed. Reopen the attachment to preview the latest version.'
        )

      if (await membersIntact(directory, previous.members))
        return { ...previous.preview, reused: true }
      await this.remove(directory)
    }

    const input = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    )
    let bytes: Buffer
    try {
      const stat = await input.stat()
      if (!stat.isFile() || stat.size !== file.size)
        throw new Error(
          'Package attachment changed. Reopen the attachment to preview the latest version.'
        )
      bytes = Buffer.alloc(file.size)
      await readExactRange(input, bytes, 0)
    } finally {
      await input.close()
    }
    if (sha256(bytes) !== file.sha256)
      throw new Error(
        'Package attachment changed. Reopen the attachment to preview the latest version.'
      )
    const scanned = scanSpecialistArchive(bytes, limits)
    // Legacy indexes have no resource hint. Retry only size/count rejections and
    // never grant the larger Skill budget to a Connector or Specialist.
    const retrySkill =
      !kind &&
      !scanned.files &&
      scanned.diagnostics.every(
        ({ severity, code }) =>
          severity !== 'error' ||
          code === 'package.archive-compressed-size-exceeded' ||
          code === 'package.archive-file-size-exceeded' ||
          code === 'package.archive-file-count-exceeded' ||
          code === 'package.archive-uncompressed-size-exceeded'
      )
    const files = retrySkill
      ? scanSpecialistArchive(bytes, SKILL_PREVIEW_LIMITS).files
      : scanned.files
    if (
      !files ||
      !Object.keys(files).every(
        (key) => key.length <= 8192 && key.split('/').every(portableArchiveSegment)
      )
    )
      return invalid
    const resource = classifyArchive(files, kind)
    if (!resource || (retrySkill && resource.kind !== 'skill')) return invalid

    if (inspectOnly) return { status: 'file', archiveSupported: true }

    const occupied = await lstat(directory).catch((error: unknown) => {
      if (!missing(error)) throw error
      return undefined
    })
    if (occupied)
      return resource.kind === 'html' ? ordinary : { status: 'invalid', kind: resource.kind }

    const staging = await mkdtemp(join(dirname(path), '.attachment-preview-tmp-'))
    try {
      const members = new Map<string, Member>()
      for (const [name, contents] of Object.entries(files)) {
        const destination = join(staging, name)
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
        await writeFile(destination, contents, { flag: 'wx', mode: 0o600 })
        members.set(name, { path: name, size: contents.length, sha256: sha256(contents) })
      }
      await rename(staging, directory)
      const preview: Archive = {
        status: 'archive',
        ...resource,
        reused: false,
        members: [...members.values()].map(({ path, size }) => ({ path, size }))
      }
      this.directories.set(directory, { preview, members })
      return preview
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
  }

  async member(
    file: AttachmentPreviewFile,
    dir: string,
    name: string
  ): Promise<Member & { diskPath: string }> {
    const directory = join(dir, directoryName(file))
    const member = this.directories.get(directory)?.members.get(name)
    if (!member) throw new Error('Archive preview member unavailable.')
    return { ...member, diskPath: await readMember(directory, member) }
  }

  keep(dir: string, files: readonly AttachmentPreviewFile[]): string[] {
    return files.map(directoryName).filter((name) => this.directories.has(join(dir, name)))
  }

  forgetPruned(dir: string, keep: ReadonlySet<string>): void {
    for (const directory of this.directories.keys())
      if (dirname(directory) === dir && !keep.has(basename(directory)))
        this.directories.delete(directory)
  }

  removePreview(file: AttachmentPreviewFile, path: string): Promise<void> {
    return this.remove(join(dirname(path), directoryName(file)))
  }

  async remove(directory: string): Promise<void> {
    if (!this.directories.has(directory)) return
    await rm(directory, { recursive: true, force: true })
    this.directories.delete(directory)
  }

  async close(): Promise<void> {
    await Promise.all([...this.directories.keys()].map((directory) => this.remove(directory)))
  }
}
