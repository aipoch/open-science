import { isSensitiveLocalPath } from '../shared/local-fs'
import { createHash, randomBytes } from 'node:crypto'
import { stat, readFile, rename, writeFile, mkdir, unlink } from 'node:fs/promises'
import { join, basename, extname } from 'node:path'
import { createLogger } from '@aipoch/diagnostics/node'
import type {
  AcquireManagedPreviewRequest,
  ManagedPreviewResource
} from '../shared/preview-resources'
import type {
  ManagedPreviewResourcesOptions,
  ManagedPreviewTrustedLease,
  PreviewProtocolResource
} from './managed-preview-ports'
import {
  parsePackageAttachmentContentPath,
  packageAttachmentMemberPreviewPath,
  packageAttachmentPreviewPath
} from '../shared/package-attachment'

type Application = NonNullable<ManagedPreviewResource['application']>
type Resource = Extract<PreviewProtocolResource, { fileHandle: unknown }>
const log = createLogger('browser-resources')
const identityLimit = 4096
export type ApplicationFiles = {
  application: Application
  portable: boolean
  open?: (path: string) => Promise<Resource>
}
const contentTypes: Record<string, string> = {
  '.htm': 'text/html; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.wasm': 'application/wasm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.vtt': 'text/vtt',
  '.pdf': 'application/pdf'
}
const invalid = (): never => {
  throw new Error('HTML application resource unavailable.')
}
const validateApplicationPath = (value: string, portable: boolean): string => {
  if (
    !value ||
    value.length > 4096 ||
    value
      .split('/')
      .some(
        (part) =>
          !part ||
          part === '.' ||
          part === '..' ||
          /\0/u.test(part) ||
          (portable && /[\\:]/u.test(part))
      )
  )
    invalid()
  return value
}
const member = (value: string): string => validateApplicationPath(value, true)
export function applicationPath(pathname: string, portable = false): string {
  return validateApplicationPath(
    pathname
      .slice(1)
      .split('/')
      .map((part) => {
        const text = decodeURIComponent(part)
        if (text.includes('/')) invalid()
        return text
      })
      .join('/'),
    portable
  )
}
export const encodedApplicationPath = (path: string): string =>
  path.split('/').map(encodeURIComponent).join('/')
function fromLease(lease: ManagedPreviewTrustedLease, path: string): Resource {
  return {
    size: lease.size,
    mimeType: contentTypes[extname(path).toLowerCase()] ?? 'application/octet-stream',
    fileHandle: { read: (...args) => lease.read(...args), close: () => lease.close() },
    signal: lease.signal,
    verifyUnchanged: () => lease.verifyUnchanged(),
    sandboxedAttachment: true
  }
}

// A local editor can rename a file or atomically replace its inode. Match the
// physical file first, then its last path. Keep only hashes in the device index.
// Neither lookup grants access to the old or the new path.
let savingIdentities = Promise.resolve()
async function localIdentity(filePath: string, root?: string): Promise<string> {
  if (!root) return filePath
  const digest = (text: string): string => createHash('sha256').update(text).digest('hex')
  const path = digest(filePath)
  const info = await stat(filePath, { bigint: true })
  const file = digest([info.dev, info.ino, info.birthtimeNs, ...(info.ino ? [] : [path])].join(':'))
  const operation = savingIdentities.then(async () => {
    const index = join(root, 'browser-file-identities.json')
    let rows: { path: string; file: string; id: string }[] = []
    try {
      const parsed: unknown = JSON.parse(await readFile(index, 'utf8'))
      if (
        !Array.isArray(parsed) ||
        !parsed.every(
          (r) =>
            r &&
            [r.path, r.file, r.id].every((k) => typeof k === 'string' && /^[a-f0-9]{64}$/.test(k))
        )
      )
        throw new SyntaxError('Invalid browser identity index')
      rows = parsed.slice(-identityLimit)
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw error
      if (error instanceof SyntaxError) {
        log.warn('Discarding invalid browser identity index', { error: String(error) })
      }
    }
    const previous = rows.find((r) => r.file === file) ?? rows.find((r) => r.path === path)
    // An atomic replacement may already have inherited this inode's old ID
    // by path. A later discovery of the moved inode must not alias that owner.
    const candidate = previous?.id ?? file
    const owner = rows.find((row) => row.id === candidate)
    const id = owner && owner !== previous ? randomBytes(32).toString('hex') : candidate
    if (
      previous === rows.at(-1) &&
      previous?.path === path &&
      previous.file === file &&
      previous.id === id
    )
      return id
    rows = rows.filter((r) => r.file !== file && r.path !== path)
    rows.push({ path, file, id })
    if (rows.length > identityLimit) rows = rows.slice(-identityLimit)
    await mkdir(root, { recursive: true })
    const pending = index + '.' + process.pid + '.tmp'
    try {
      await writeFile(pending, JSON.stringify(rows), { mode: 0o600 })
      await rename(pending, index)
    } catch (error) {
      await unlink(pending).catch(() => {})
      throw error
    }
    return id
  })
  savingIdentities = operation.then(
    () => {},
    () => {}
  )
  return operation
}

// The hash only names a storage origin. It never authorizes bytes and cannot be
// exchanged for a lease. The ephemeral owner capability is kept by the host.
// A supplement overlays only the current lease. It cannot replace the entry
// bytes, change the storage identity or grant access to the host filesystem.
export async function applicationFiles(
  request: AcquireManagedPreviewRequest,
  filePath: string,
  lease: ManagedPreviewTrustedLease | undefined,
  options: ManagedPreviewResourcesOptions
): Promise<ApplicationFiles> {
  const base = await resolveApplication(request, filePath, lease, options)
  if (request.browserZip === undefined) return base
  if (
    typeof request.browserZip !== 'string' ||
    request.browserZip.length > 56 * 1024 ** 2 ||
    !['local', 'artifact', 'upload'].includes(request.source)
  )
    return invalid()
  if (!options.extractBrowserZip) return invalid()
  const { files, skipped } = options.extractBrowserZip(Buffer.from(request.browserZip, 'base64'), {
    maxFiles: 2048,
    maxFileBytes: 64 * 1024 ** 2,
    maxTotalBytes: 128 * 1024 ** 2,
    maxDepth: 32
  })
  if (skipped.length) return invalid()
  const assets = new Map<string, Buffer>()
  for (const file of files) {
    const path = member(file.path)
    if (path.split('/').some((p) => p.startsWith('.') || isSensitiveLocalPath(p, process.platform)))
      continue
    if (!contentTypes[extname(path).toLowerCase()]) continue
    if (assets.has(path)) return invalid()
    assets.set(path, file.content)
  }
  const entry = base.application.path
  const matches = [...assets.keys()].filter((p) => p === entry || p.endsWith('/' + entry))
  if (matches.length > 1) return invalid()
  const path = matches[0] ?? entry
  assets.delete(path)
  if (!assets.size) return invalid()
  return {
    ...base,
    application: { ...base.application, path },
    open: async (name) => {
      const bytes = assets.get(name)
      if (!bytes) return base.open ? base.open(name) : invalid()
      return {
        size: bytes.length,
        mimeType: contentTypes[extname(name).toLowerCase()],
        fileHandle: {
          read: async (buffer, offset, length, position) => {
            const chunk = bytes.subarray(position, position + length)
            buffer.set(chunk, offset)
            return { bytesRead: chunk.length }
          },
          close: async () => {}
        },
        verifyUnchanged: async () => {},
        sandboxedAttachment: true
      }
    }
  }
}

async function resolveApplication(
  request: AcquireManagedPreviewRequest,
  filePath: string,
  lease: ManagedPreviewTrustedLease | undefined,
  options: ManagedPreviewResourcesOptions
): Promise<ApplicationFiles> {
  const scope = [
    request.source,
    request.projectId,
    'sessionId' in request ? request.sessionId : undefined
  ]
  const application = (identity: unknown, path: string, portable = true): Application => ({
    id: createHash('sha256')
      .update(JSON.stringify([scope, identity]))
      .digest('hex'),
    path: validateApplicationPath(path, portable)
  })
  const name = lease?.version?.filename ?? basename(filePath)
  if (request.source === 'local') {
    // The active conversation is not part of a local file's identity.
    scope[2] = undefined
    return {
      application: application(
        await localIdentity(filePath, options.browserIdentityRoot),
        name,
        false
      ),
      portable: false
    }
  }
  if (request.source === 'artifact' || request.source === 'upload') {
    scope[2] = undefined
    const version = lease?.version?.id ?? request.versionId
    const historical =
      version && version !== lease?.logicalFile?.currentVersionId ? version : undefined
    const generated =
      request.source === 'artifact' && version
        ? await options.generatedFiles?.(request.projectId, request.fileId, version)
        : undefined
    if (!generated?.length)
      return { application: application([request.fileId, historical], name), portable: true }
    if (generated.length > 2048) invalid()
    const members = new Map(
      generated.map((file) => [
        member(file.path),
        { fileId: file.fileId, versionId: file.versionId }
      ])
    )
    if (members.size !== generated.length || members.has(name)) invalid()
    return {
      application: application([request.fileId, historical], name),
      portable: true,
      open: async (path) => {
        const file = members.get(path)
        if (!file?.fileId || !file.versionId || !options.openManagedFileVersion) return invalid()
        return fromLease(
          await options.openManagedFileVersion(request.source, {
            projectId: request.projectId,
            ...file
          }),
          path
        )
      }
    }
  }
  if (request.source === 'packageAttachment' && request.path.includes('/')) {
    const { attachmentId, expectedSha256, memberPath } = parsePackageAttachmentContentPath(
      request.path
    )
    const archive = packageAttachmentPreviewPath(attachmentId, expectedSha256)
    return {
      application: application(archive, memberPath!),
      portable: true,
      open: async (path) => {
        if (!options.openPackageAttachment) return invalid()
        return fromLease(
          await options.openPackageAttachment({
            ...request,
            path: packageAttachmentMemberPreviewPath(archive, path)
          }),
          path
        )
      }
    }
  }
  if (request.source === 'caseAttachment')
    return {
      application: application(request.path.slice(request.path.indexOf('/') + 1), name),
      portable: true
    }
  return { application: application(request.path, name), portable: true }
}
