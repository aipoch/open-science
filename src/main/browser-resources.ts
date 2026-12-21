import { isSensitiveLocalPath } from '../shared/local-fs'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, stat, readFile, rename, writeFile, mkdir } from 'node:fs/promises'
import { join, basename, relative, resolve, sep, extname } from 'node:path'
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
export type ApplicationFiles = {
  application: Application
  check?: () => Promise<void>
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
const member = (value: string): string => {
  if (
    !value ||
    value.length > 4096 ||
    value.split('/').some((part) => !part || part === '.' || part === '..' || /[\\:\0]/u.test(part))
  )
    invalid()
  return value
}
export function applicationPath(pathname: string): string {
  return member(
    pathname
      .slice(1)
      .split('/')
      .map((part) => {
        const text = decodeURIComponent(part)
        if (text.includes('/')) invalid()
        return text
      })
      .join('/')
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

async function openMember(
  root: string,
  path: string,
  check: () => Promise<void>
): Promise<Resource> {
  // Only a user-selected, still granted root can supply adjacent files. Resolve every
  // component again after open and match the directory entry against the pinned handle.
  const mimeType = contentTypes[extname(path).toLowerCase()]
  if (
    !mimeType ||
    path.split('/').some((p) => p.startsWith('.') || isSensitiveLocalPath(p, process.platform))
  )
    invalid()
  const target = resolve(root, path)
  if (relative(root, target).split(sep).join('/') !== path || (await realpath(target)) !== target)
    invalid()
  const handle = await open(
    target,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  )
  try {
    const before = await handle.stat({ bigint: true })
    const verifyUnchanged = async (): Promise<void> => {
      await check()
      const current = await stat(target, { bigint: true })
      if (
        (await realpath(target)) !== target ||
        !current.isFile() ||
        current.dev !== before.dev ||
        current.ino !== before.ino ||
        current.size !== before.size ||
        current.mtimeNs !== before.mtimeNs ||
        current.ctimeNs !== before.ctimeNs
      )
        invalid()
    }
    await verifyUnchanged()
    return {
      size: Number(before.size),
      fileHandle: handle,
      mimeType,
      verifyUnchanged,
      sandboxedAttachment: true
    }
  } catch (error) {
    await handle.close()
    throw error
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
      rows = JSON.parse(await readFile(index, 'utf8'))
      if (
        !Array.isArray(rows) ||
        !rows.every(
          (r) =>
            r &&
            [r.path, r.file, r.id].every((k) => typeof k === 'string' && /^[a-f0-9]{64}$/.test(k))
        )
      )
        invalid()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const previous = rows.find((r) => r.file === file) ?? rows.find((r) => r.path === path)
    if (previous?.path === path && previous.file === file) return previous.id
    const id = previous?.id ?? file
    rows = rows.filter((r) => r.file !== file && r.path !== path)
    rows.push({ path, file, id })
    await mkdir(root, { recursive: true })
    const pending = index + '.' + process.pid + '.tmp'
    await writeFile(pending, JSON.stringify(rows), { mode: 0o600 })
    await rename(pending, index)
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
  const application = (identity: unknown, path: string): Application => ({
    id: createHash('sha256')
      .update(JSON.stringify([scope, identity]))
      .digest('hex'),
    path: member(path)
  })
  const name = lease?.version?.filename ?? basename(filePath)
  if (request.source === 'local') {
    // The active conversation is not part of a local file's identity.
    scope[2] = undefined
    const rootId = request.browserRootId
    if (!rootId)
      return {
        application: application(await localIdentity(filePath, options.browserIdentityRoot), name)
      }
    const root = await options.resolveGrantedRoot?.(rootId)
    if (!root || (await realpath(root)) !== root) return invalid()
    if ((await realpath(filePath)) !== filePath) return invalid()
    const entry = member(relative(root, filePath).split(sep).join('/'))
    const check = async (): Promise<void> => {
      if ((await options.resolveGrantedRoot?.(rootId)) !== root || (await realpath(root)) !== root)
        invalid()
    }
    return {
      application: application(['root', rootId], entry),
      check,
      open: (path) => openMember(root, path, check)
    }
  }
  if (request.source === 'artifact' || request.source === 'upload') {
    scope[2] = undefined
    const version = lease?.version?.id ?? request.versionId
    const historical =
      version && version !== lease?.logicalFile?.currentVersionId ? version : undefined
    const generated =
      !request.browserFiles && request.source === 'artifact' && version
        ? await options.generatedFiles?.(request.projectId, request.fileId, version)
        : undefined
    const bundle =
      request.browserFiles ??
      (generated?.length ? { entry: name, versionId: version, files: generated } : undefined)
    if (!bundle) return { application: application([request.fileId, historical], name) }
    if (
      !version ||
      bundle.versionId !== version ||
      !Array.isArray(bundle.files) ||
      bundle.files.length > 2048
    )
      invalid()
    const members = new Map(
      bundle.files.map((file) => [
        member(file.path),
        { fileId: file.fileId, versionId: file.versionId }
      ])
    )
    if (members.size !== bundle.files.length || members.has(bundle.entry)) invalid()
    return {
      application: application([request.fileId, historical], bundle.entry),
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
    return { application: application(request.path.slice(request.path.indexOf('/') + 1), name) }
  return { application: application(request.path, name) }
}
