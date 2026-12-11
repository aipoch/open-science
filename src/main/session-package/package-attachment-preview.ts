import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { parseSkillDocument } from '@aipoch/skills/document'
import {
  normalizeSpecialistArchiveFiles,
  scanSpecialistArchive,
  validateSpecialistPackage
} from '@aipoch/specialists/node'
import {
  packageAttachmentKey,
  safePackageAttachmentName,
  type PackageAttachmentIndex,
  type PackageAttachmentPreview,
  type PackageResourceKind
} from '../../shared/package-attachment'
import { assertRegularStoragePath } from '../artifacts/provenance-storage'
import { readExactRange } from '../managed-preview-resources'
import { parseConnectorTemplate } from '../settings/connector-template'
import { fileChecksum } from './archive'

type Attachment = PackageAttachmentIndex['files'][number]
type Archive = Extract<PackageAttachmentPreview, { status: 'archive' }>
type Member = Archive['members'][number] & { sha256: string }
type Prepared = { preview: Archive; members: Map<string, Member> }

const PREVIEW_ZIP_BYTES = 50 * 1024 * 1024
const METADATA_BYTES = 1024 * 1024
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === 'ENOENT'
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const directoryName = ({ id, sha256 }: Attachment): string =>
  packageAttachmentKey(`.attachment-preview-${id}-${sha256}`)

function portableArchiveSegment(segment: string): boolean {
  if (!segment || segment === '.' || segment === '..') return false
  const normalized = segment.normalize('NFC').replace(/^\./, '_')
  return normalized === safePackageAttachmentName(normalized)
}

function classifyArchive(
  files: Record<string, Uint8Array>,
  expected: PackageResourceKind | undefined
): Pick<Archive, 'kind' | 'entry'> | undefined {
  const specialist = normalizeSpecialistArchiveFiles(files)
  if (specialist && (!expected || expected === 'specialist')) {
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

  const decoder = new TextDecoder('utf-8', { fatal: true })
  const skills: string[] = []
  const connectors: string[] = []
  for (const [path, bytes] of Object.entries(files)) {
    if (bytes.length > METADATA_BYTES) continue
    try {
      if ((!expected || expected === 'skill') && basename(path) === 'SKILL.md') {
        if (parseSkillDocument(decoder.decode(bytes)).name?.trim()) skills.push(path)
      }
      if ((!expected || expected === 'connector') && /^[^/]+(?:\/[^/]+)?\.json$/i.test(path)) {
        const template = parseConnectorTemplate(decoder.decode(bytes))
        if (template.ready && template.definition) connectors.push(path)
      }
    } catch {
      // A binary or malformed member cannot establish the archive type.
    }
  }
  if (skills.length && !connectors.length) return { kind: 'skill', entry: skills.sort()[0] }
  if (!skills.length && connectors.length === 1) return { kind: 'connector', entry: connectors[0] }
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

export class PackageAttachmentPreviewCache {
  private readonly directories = new Map<string, Prepared>()

  // The attachment store serializes this with replacement, deletion and reads for the same Session.
  async prepare(file: Attachment, path: string): Promise<PackageAttachmentPreview> {
    const kind = file.resource?.kind
    const ordinary = { status: 'file', ...(kind ? { kind } : {}) } as const
    const invalid = kind ? ({ status: 'invalid', kind } as const) : ordinary
    if (!/\.zip$/i.test(file.originalName) && !/\.zip$/i.test(file.name)) return ordinary
    if (file.size > PREVIEW_ZIP_BYTES) return invalid

    const directory = join(dirname(path), directoryName(file))
    const previous = this.directories.get(directory)
    if (previous) {
      if ((await fileChecksum(path)) !== file.sha256)
        throw new Error(
          'Package attachment changed. Reopen the attachment to preview the latest version.'
        )

      let intact = true
      for (const member of previous.members.values()) {
        try {
          const memberPath = await readMember(directory, member)
          if ((await fileChecksum(memberPath)) !== member.sha256) {
            intact = false
            break
          }
        } catch {
          intact = false
          break
        }
      }
      if (intact) return { ...previous.preview, reused: true }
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
    const { files } = scanSpecialistArchive(bytes)
    if (
      !files ||
      !Object.keys(files).every(
        (key) => key.length <= 8192 && key.split('/').every(portableArchiveSegment)
      )
    )
      return invalid
    const resource = classifyArchive(files, kind)
    if (!resource) return invalid

    const occupied = await lstat(directory).catch((error: unknown) => {
      if (!missing(error)) throw error
      return undefined
    })
    if (occupied) return { status: 'invalid', kind: resource.kind }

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
    } catch {
      return { status: 'invalid', kind: resource.kind }
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
  }

  async member(
    file: Attachment,
    dir: string,
    name: string
  ): Promise<Member & { diskPath: string }> {
    const directory = join(dir, directoryName(file))
    const member = this.directories.get(directory)?.members.get(name)
    if (!member) throw new Error('Archive preview member unavailable.')
    return { ...member, diskPath: await readMember(directory, member) }
  }

  keep(dir: string, files: readonly Attachment[]): string[] {
    return files.map(directoryName).filter((name) => this.directories.has(join(dir, name)))
  }

  forgetPruned(dir: string, keep: ReadonlySet<string>): void {
    for (const directory of this.directories.keys())
      if (dirname(directory) === dir && !keep.has(basename(directory)))
        this.directories.delete(directory)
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
