import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { crc32, inflateRawSync } from 'node:zlib'
import { writeDurableJsonFile } from '@aipoch/durable-files'
import { isReservedSkillName, type BundledSkill } from '@aipoch/skills'
import { parseSkillDocumentWithStatus } from '@aipoch/skills/document'
import {
  inspectSkillPackage,
  isAppOwnedSkillRootFile,
  isSkillPackageIgnoredPath,
  SKILL_IMPORT_LIMITS as limits,
  SkillPackagePolicyError,
  type FetchedSkillFile,
  type SkillExportArchive,
  type SkillReleasePolicy
} from '@aipoch/skills/sources'
import { normalizeTeamServerUrl } from '../../shared/team'
import {
  isNewerTeamSkillVersion,
  teamSkillName,
  teamSkillReceiptSchema,
  type TeamSkill,
  type TeamSkillError,
  type TeamSkillReceipt,
  type TeamSkillStatus,
  type TeamSkillTicket
} from '../../shared/team-skills'
import { marketplaceContentDigest } from '../skill-marketplace/package'
import { marketplacePath, sha256 } from '../skill-marketplace/protocol'
import { buildSkillExportArchive } from '../skills/export'
import { validateSkillHelper } from '../skills/helper-validation'

export class TeamSkillFailure extends Error {
  constructor(
    readonly code: TeamSkillError,
    readonly details?: { owner: string; code: string }
  ) {
    super(code)
  }
}

export function teamSkillContentDigest(files: readonly FetchedSkillFile[]): string {
  return marketplaceContentDigest(
    files.map((file) => ({ ...file, relativePath: file.relativePath.normalize('NFC') }))
  )
}

export function teamSkillDescriptorDigest(fields: readonly string[]): string {
  // Match the server's descriptor digest domain.
  const hash = createHash('sha256').update('OpenScience OrgSkill descriptor v1\0')
  const length = Buffer.alloc(8)
  for (const field of fields) {
    const bytes = Buffer.from(field, 'utf8')
    length.writeBigUInt64BE(BigInt(bytes.length))
    hash.update(length).update(bytes)
  }
  return hash.digest('hex')
}

type Source = Pick<TeamSkillReceipt, 'serverUrl' | 'orgId' | 'skillId'>
export function sameTeamSkillSource(local: Source, remote: Source): boolean {
  return (
    normalizeTeamServerUrl(local.serverUrl) === normalizeTeamServerUrl(remote.serverUrl) &&
    local.orgId === remote.orgId &&
    local.skillId === remote.skillId
  )
}

export function teamSkillReceipt(
  source: Source,
  skill: Pick<
    TeamSkill,
    'skill_name' | 'version' | 'code' | 'sha256' | 'content_sha256' | 'descriptor_sha256'
  >
): Omit<TeamSkillReceipt, 'installedContentSha256'> {
  return {
    ...source,
    id: skill.skill_name,
    version: skill.version,
    code: skill.code,
    artifactSha256: skill.sha256,
    contentSha256: skill.content_sha256,
    descriptorSha256: skill.descriptor_sha256
  }
}

export function teamSkillReleasePolicy(source: Source, signal?: AbortSignal): SkillReleasePolicy {
  return {
    // The installed Skill provenance format uses this key.
    metadataKey: 'lab',
    parseRelease: (value) => {
      signal?.throwIfAborted()
      const receipt = teamSkillReceiptSchema.omit({ installedContentSha256: true }).parse(value)
      if (!sameTeamSkillSource(receipt, source)) throw new TeamSkillFailure('source-conflict')
      return receipt
    },
    parseReceipt: (value) => {
      const receipt = teamSkillReceiptSchema.parse(value)
      if (!sameTeamSkillSource(receipt, source)) throw new TeamSkillFailure('source-conflict')
      return receipt
    },
    contentDigest: (files) => {
      signal?.throwIfAborted()
      return teamSkillContentDigest(files)
    },
    isNewerVersion: isNewerTeamSkillVersion,
    diffLabel: 'Team'
  }
}

// Team servers publish a normalized root ZIP. Central-directory sizes work for both ordinary local
// records and streaming writers that store sizes and CRC in a data descriptor after the payload.
export function extractZip(zip: Buffer): FetchedSkillFile[] {
  const invalid = (): never => {
    throw new TeamSkillFailure('package-invalid')
  }
  const limited = (): never => {
    throw new TeamSkillFailure('package-limit')
  }
  if (zip.length > limits.maxSkillArchiveBytes) limited()
  let end = zip.length - 22
  const minimum = Math.max(0, end - 65_535)
  while (end >= minimum) {
    if (
      zip.readUInt32LE(end) === 0x06054b50 &&
      end + 22 + zip.readUInt16LE(end + 20) === zip.length
    )
      break
    end--
  }
  if (end < minimum) invalid()
  const count = zip.readUInt16LE(end + 10)
  const central = zip.readUInt32LE(end + 16)
  if (count > limits.maxFiles) limited()
  if (
    !count ||
    zip.readUInt32LE(end + 4) ||
    zip.readUInt16LE(end + 8) !== count ||
    central + zip.readUInt32LE(end + 12) !== end
  )
    invalid()

  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const files: FetchedSkillFile[] = []
  const paths = new Map<string, { name: string; file: boolean }>()
  let total = 0
  let cursor = central
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > end || zip.readUInt32LE(cursor) !== 0x02014b50) invalid()
    const flags = zip.readUInt16LE(cursor + 8)
    const method = zip.readUInt16LE(cursor + 10)
    const checksum = zip.readUInt32LE(cursor + 16)
    const compressed = zip.readUInt32LE(cursor + 20)
    const size = zip.readUInt32LE(cursor + 24)
    const nameLength = zip.readUInt16LE(cursor + 28)
    const next =
      cursor + 46 + nameLength + zip.readUInt16LE(cursor + 30) + zip.readUInt16LE(cursor + 32)
    const local = zip.readUInt32LE(cursor + 42)
    const mode =
      zip.readUInt16LE(cursor + 4) >>> 8 === 3
        ? (zip.readUInt32LE(cursor + 38) >>> 16) & 0o170000
        : 0
    if (
      next > end ||
      flags & ~0x80e ||
      ![0, 8].includes(method) ||
      (mode !== 0 && mode !== 0o100000) ||
      zip.readUInt16LE(cursor + 34) !== 0
    )
      invalid()
    const raw = zip.subarray(cursor + 46, cursor + 46 + nameLength)
    cursor = next
    const path = decoder.decode(raw).normalize('NFC')
    const parts = path.split('/')
    if (
      parts.length - 1 > limits.maxDepth ||
      size > limits.maxFileBytes ||
      total + size > limits.maxTotalBytes
    )
      limited()
    if (
      isAppOwnedSkillRootFile(path) ||
      isSkillPackageIgnoredPath(path) ||
      parts[0] === '__MACOSX' ||
      parts.some((part) => !marketplacePath.safeParse(part).success) ||
      (parts.at(-1)?.toLowerCase() === 'skill.md' && path !== 'SKILL.md')
    )
      invalid()
    let prefix = ''
    for (const [partIndex, part] of parts.entries()) {
      prefix = prefix ? `${prefix}/${part}` : part
      const file = partIndex === parts.length - 1
      const key = prefix.toLowerCase()
      const existing = paths.get(key)
      if (existing && (existing.name !== prefix || existing.file || file)) invalid()
      paths.set(key, { name: prefix, file })
    }
    if (
      local + 30 > central ||
      zip.readUInt32LE(local) !== 0x04034b50 ||
      zip.readUInt16LE(local + 6) !== flags ||
      zip.readUInt16LE(local + 8) !== method ||
      zip.readUInt16LE(local + 26) !== nameLength ||
      !zip.subarray(local + 30, local + 30 + nameLength).equals(raw)
    )
      invalid()
    const start = local + 30 + nameLength + zip.readUInt16LE(local + 28)
    if (start + compressed > central || (method === 0 && compressed !== size)) invalid()
    const input = zip.subarray(start, start + compressed)
    const content =
      method === 0
        ? Buffer.from(input)
        : inflateRawSync(input, { maxOutputLength: Math.max(1, size) })
    if (content.length !== size || crc32(content) !== checksum) invalid()
    total += content.length
    files.push({ relativePath: path, content })
  }
  if (cursor !== end) invalid()
  return files
}

export function verifyTeamSkillPackage(
  zip: Buffer,
  ticket: TeamSkillTicket,
  skill: TeamSkill
): FetchedSkillFile[] {
  if (zip.length !== ticket.size_bytes || sha256(zip) !== ticket.sha256)
    throw new TeamSkillFailure('integrity')
  try {
    const files = extractZip(zip)
    const manifest = files.find((file) => file.relativePath === 'SKILL.md')
    if (teamSkillContentDigest(files) !== ticket.content_sha256 || !manifest)
      throw new Error('Invalid package content')
    const parsed = parseSkillDocumentWithStatus(
      new TextDecoder('utf-8', { fatal: true }).decode(manifest.content)
    )
    if (
      !parsed.frontmatterValid ||
      parsed.name !== ticket.skill_name ||
      teamSkillDescriptorDigest([
        skill.id,
        skill.skill_name,
        skill.version,
        skill.sha256,
        skill.content_sha256,
        skill.display_name,
        skill.description,
        skill.category
      ]) !== ticket.descriptor_sha256
    )
      throw new Error('Invalid release descriptor')
    return files
  } catch {
    throw new TeamSkillFailure('integrity')
  }
}

export type LocalTeamSkill = {
  skill: BundledSkill
  available: boolean
  enabled: boolean
  marker: SkillSourceMarker
}
type SkillSourceMarker = {
  lab?: unknown
  marketplace?: unknown
  url?: unknown
  [key: string]: unknown
}

export async function readSkillSource(skill: BundledSkill): Promise<SkillSourceMarker> {
  if (skill.source === 'featured') return {}
  const path = join(skill.sourceDir, '.source.json')
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.nlink > 1 || stat.size > 65_536) return { lab: null }
    const marker: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return { lab: null }
    return marker as SkillSourceMarker
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : { lab: null }
  }
}

export function canShareLocalSkill(
  local: LocalTeamSkill,
  scope: Pick<TeamSkillReceipt, 'serverUrl' | 'orgId'>
): boolean {
  const { skill, available, marker } = local
  if (
    !available ||
    skill.source === 'featured' ||
    isReservedSkillName(skill.name) ||
    !teamSkillName.safeParse(skill.name).success ||
    marker.marketplace !== undefined
  )
    return false
  if (marker.lab === undefined) return true
  const receipt = teamSkillReceiptSchema.safeParse(marker.lab)
  return (
    receipt.success &&
    receipt.data.id === skill.name &&
    sameTeamSkillSource(receipt.data, { ...scope, skillId: receipt.data.skillId })
  )
}

export function localTeamSkillStatus(
  local: LocalTeamSkill | undefined,
  remote: {
    name: string
    source: Pick<TeamSkillReceipt, 'serverUrl' | 'orgId' | 'skillId'>
    ownerId: string
    version: string
  },
  accountId: string,
  contentChanged = false,
  personalUpdate = false
): TeamSkillStatus {
  if (local?.skill.source === 'featured' || isReservedSkillName(remote.name))
    return { kind: 'builtin', localId: local?.skill.id }
  if (!local) return { kind: 'available' }
  const { skill, marker, enabled } = local
  const installed = { localId: skill.id, enabled }
  if (marker.lab !== undefined) {
    const receipt = teamSkillReceiptSchema.safeParse(marker.lab)
    if (
      !receipt.success ||
      receipt.data.id !== remote.name ||
      !sameTeamSkillSource(receipt.data, remote.source)
    )
      return { kind: 'source-conflict', ...installed }
    return {
      kind:
        contentChanged || !local.available
          ? 'modified'
          : isNewerTeamSkillVersion(remote.version, receipt.data.version)
            ? 'update'
            : 'installed',
      ...installed,
      localSource: skill.source === 'personal' ? 'personal' : 'imported',
      installedVersion: receipt.data.version,
      offeredVersion: remote.version
    }
  }
  if (skill.source === 'personal' && remote.ownerId === accountId && local.available) {
    if (personalUpdate)
      return {
        kind: 'update',
        ...installed,
        localSource: 'personal',
        offeredVersion: remote.version
      }
    return { kind: 'personal', ...installed }
  }
  const localSource =
    marker.marketplace !== undefined
      ? 'official'
      : typeof marker.url === 'string' && marker.url
        ? 'github'
        : skill.source === 'personal'
          ? 'personal'
          : 'imported'
  return { kind: 'local-conflict', ...installed, localSource }
}

export async function readInstalledTeamSkillSnapshot(
  skill: BundledSkill,
  storageRoot: string,
  signal?: AbortSignal
): Promise<{ digest: string; latestMtimeMs: number }> {
  const [inventory, rootInfo] = await Promise.all([
    inspectSkillPackage(skill.sourceDir, {
      storageRoot,
      validateHelper: validateSkillHelper
    }),
    lstat(skill.sourceDir)
  ])
  let latestMtimeMs = rootInfo.mtimeMs
  const files = await Promise.all(
    inventory.map(async (file) => {
      const [content, info] = await Promise.all([
        readFile(file.absolutePath, { signal }),
        lstat(file.absolutePath)
      ])
      if (info.mtimeMs > latestMtimeMs) latestMtimeMs = info.mtimeMs
      return { relativePath: file.relativePath, content }
    })
  )
  return { digest: teamSkillContentDigest(files), latestMtimeMs }
}

export async function readInstalledTeamSkillDigest(
  skill: BundledSkill,
  storageRoot: string,
  signal?: AbortSignal
): Promise<string> {
  return (await readInstalledTeamSkillSnapshot(skill, storageRoot, signal)).digest
}

async function archiveForTeam(
  skill: BundledSkill,
  storageRoot: string,
  signal: AbortSignal
): Promise<SkillExportArchive> {
  try {
    return await buildSkillExportArchive(skill, storageRoot)
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'Skill path cannot be imported safely.')
      throw error
  }
  // Ordinary export rejects hidden files. Its filtered retry stages just the publishable files.
  const inventory = await inspectSkillPackage(skill.sourceDir, {
    storageRoot,
    validateHelper: validateSkillHelper
  })
  const staging = await mkdtemp(join(tmpdir(), 'open-science-team-skill-'))
  try {
    for (const file of inventory) {
      signal.throwIfAborted()
      const target = join(staging, file.relativePath)
      await mkdir(dirname(target), { recursive: true })
      await copyFile(file.absolutePath, target)
    }
    return await buildSkillExportArchive({ ...skill, sourceDir: staging }, storageRoot)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export async function buildTeamSkillUpload(
  skill: BundledSkill,
  storageRoot: string,
  signal: AbortSignal
): Promise<{
  archive: SkillExportArchive
  contentSha256: string
  fileCount: number
  unpackedBytes: number
  hasScripts: boolean
}> {
  try {
    const archive = await archiveForTeam(skill, storageRoot, signal)
    signal.throwIfAborted()
    const files = extractZip(Buffer.from(archive.archiveBytes))
    return {
      archive,
      contentSha256: teamSkillContentDigest(files),
      fileCount: files.length,
      unpackedBytes: files.reduce((size, file) => size + file.content.length, 0),
      hasScripts: files.some(
        ({ relativePath }) =>
          relativePath.startsWith('scripts/') || /\.(?:sh|py|js|ts|rb|ps1|bat)$/i.test(relativePath)
      )
    }
  } catch (error) {
    signal.throwIfAborted()
    if (
      (error instanceof SkillPackagePolicyError && error.reason.endsWith('Limit')) ||
      (error instanceof Error && /export .*limit/.test(error.message))
    )
      throw new TeamSkillFailure('package-limit')
    if (error instanceof TeamSkillFailure) throw error
    throw new TeamSkillFailure('package-invalid')
  }
}

export async function refreshTeamSkillReceipt(
  skill: BundledSkill,
  previous: TeamSkillReceipt,
  release: Omit<TeamSkillReceipt, 'installedContentSha256'>,
  publishedDiskDigest: string,
  signal: AbortSignal
): Promise<void> {
  const marker = await readSkillSource(skill)
  const current = teamSkillReceiptSchema.safeParse(marker.lab)
  if (
    !current.success ||
    !sameTeamSkillSource(current.data, previous) ||
    current.data.descriptorSha256 !== previous.descriptorSha256
  )
    throw new TeamSkillFailure('version-changed')
  signal.throwIfAborted()
  // Edits made during upload are still local changes against the published snapshot.
  await writeDurableJsonFile(
    join(skill.sourceDir, '.source.json'),
    JSON.stringify({
      ...marker,
      lab: { ...release, installedContentSha256: publishedDiskDigest }
    })
  )
}

export async function bindImportedTeamSkillReceipt(
  skill: BundledSkill,
  release: Omit<TeamSkillReceipt, 'installedContentSha256'>,
  publishedDiskDigest: string,
  signal: AbortSignal
): Promise<void> {
  if (skill.source !== 'imported') throw new TeamSkillFailure('source-conflict')
  const marker = await readSkillSource(skill)
  if (marker.lab !== undefined) throw new TeamSkillFailure('version-changed')
  signal.throwIfAborted()
  await writeDurableJsonFile(
    join(skill.sourceDir, '.source.json'),
    JSON.stringify({
      ...marker,
      lab: { ...release, installedContentSha256: publishedDiskDigest }
    })
  )
}
