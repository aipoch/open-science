import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { basename, extname, join, relative, sep } from 'node:path'
import type { PersistedArtifact, PersistedChatSession } from '../../shared/session-persistence'
import { SAFE_SEGMENT_PATTERN } from '../artifacts/storage-layout'
import { readVideoSourceFile } from '@aipoch/research-film'
import { RESEARCH_VIDEO_SOURCE_FILE_LIMIT_BYTES } from '@aipoch/research-film/contracts'
import type { ManagedFileVersionReadPort } from '../managed-file-versions/read-port'
import { FilmDiagnosticError } from './diagnostics'
import type { ResearchVideoSessionSource } from './session-source'

/** Validate branch-owned sources; a destination also stages their referenced Versions. */
export async function stageResearchVideoSessionImages(
  source: ResearchVideoSessionSource,
  session: PersistedChatSession,
  dataRoot: string,
  destination: string | undefined,
  signal: AbortSignal,
  checksums?: string[],
  uploadVersions?: Pick<ManagedFileVersionReadPort, 'openVersion'>
): Promise<ResearchVideoSessionSource> {
  if (!SAFE_SEGMENT_PATTERN.test(session.projectId)) throw new Error('Invalid research Project')
  const root = join(dataRoot, 'artifacts', session.projectId)
  const artifacts = new Map((session.artifacts ?? []).map((artifact) => [artifact.id, artifact]))
  const visible = new Map<string, PersistedArtifact>()
  const copied = new Map<string, string>()
  const result = structuredClone(source)
  let total = 0
  if (result.replay) {
    for (const event of result.replay.events) {
      const artifact = event.artifactId ? artifacts.get(event.artifactId) : undefined
      if (
        !artifact ||
        !artifact.name ||
        artifact.kind !== 'managed-file' ||
        !/\.(png|jpe?g|webp|svg|csv|tsv|md|txt|json|py|r|js|ts|log)$/i.test(artifact.name)
      )
        continue
      if (!/\.(png|jpe?g|webp|svg)$/i.test(artifact.name)) {
        signal.throwIfAborted()
        const bytes = await readVideoSourceFile(
          root,
          relative(root, artifact.path).split(sep).join('/')
        ).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
          return undefined
        })
        if (!bytes) {
          result.replay.omissions.push(`File unavailable: ${artifact.name}`)
          continue
        }
        const checksum = createHash('sha256').update(bytes).digest('hex')
        if (artifact.sha256 && artifact.sha256 !== checksum)
          throw new FilmDiagnosticError('asset-changed', 'Research file content changed.')
        checksums?.push(checksum)
        total += bytes.length
        if (total > 100 * 1024 * 1024)
          throw new FilmDiagnosticError('asset-size-limit', 'Research files exceed 100 MiB')
        event.previewText = bytes.toString('utf8', 0, Math.min(bytes.length, 48000)).slice(0, 12000)
        if (Buffer.byteLength(event.previewText) < bytes.length)
          result.replay.omissions.push(`File preview excerpt: ${artifact.name}`)
        continue
      }
      let staged = copied.get(artifact.id)
      if (!staged) {
        signal.throwIfAborted()
        const bytes = await readVideoSourceFile(
          root,
          relative(root, artifact.path).split(sep).join('/')
        ).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
          return undefined
        })
        if (!bytes) {
          result.replay.omissions.push(`Image unavailable: ${artifact.name}`)
          continue
        }
        const checksum = createHash('sha256').update(bytes).digest('hex')
        if (artifact.sha256 && artifact.sha256 !== checksum)
          throw new FilmDiagnosticError('asset-changed', 'Research image content changed.')
        checksums?.push(checksum)
        total += bytes.length
        if (total > 100 * 1024 * 1024)
          throw new FilmDiagnosticError('asset-size-limit', 'Research images exceed 100 MiB')
        staged = `${createHash('sha256').update(artifact.id).digest('hex')}${extname(artifact.name).toLowerCase()}`
        if (destination) {
          await mkdir(destination, { recursive: true })
          await writeFile(join(destination, staged), bytes, { flag: 'wx', signal })
        }
        copied.set(artifact.id, staged)
      }
      event.image = staged
    }
    return result
  }
  const sourceMessages = new Map(session.messages.map((message) => [message.id, message]))
  for (const branchMessage of session.conversationGraph?.messages ?? [])
    sourceMessages.set(branchMessage.id, branchMessage)
  for (const message of result.messages) {
    const uploads = sourceMessages
      .get(message.id)
      ?.uploads?.filter((upload) => /\.csv$/iu.test(upload.name))
    if (uploads?.length) {
      message.csvAttachments = []
      for (const upload of uploads) {
        const attachment: NonNullable<typeof message.csvAttachments>[number] = { name: upload.name }
        message.csvAttachments.push(attachment)
        if (!uploadVersions || !upload.versionId) continue
        signal.throwIfAborted()
        const key = `upload:${upload.id}:${upload.versionId}`
        const existing = copied.get(key)
        if (existing) {
          attachment.file = existing
          continue
        }
        const lease = await uploadVersions.openVersion(
          { source: 'upload', projectId: session.projectId, fileId: upload.id },
          upload.versionId
        )
        try {
          if (lease.logicalFile.sessionId !== upload.sessionId)
            throw new FilmDiagnosticError(
              'asset-ownership-changed',
              'Research CSV attachment ownership changed.'
            )
          if (lease.size === 0) continue
          if (lease.size > RESEARCH_VIDEO_SOURCE_FILE_LIMIT_BYTES - total)
            throw new FilmDiagnosticError('asset-size-limit', 'Research files exceed 100 MiB')
          const bytes = await lease.readRange(0, lease.size)
          await lease.verifyUnchanged()
          signal.throwIfAborted()
          const checksum = createHash('sha256').update(bytes).digest('hex')
          if (checksum !== lease.version.checksum || (upload.sha256 && checksum !== upload.sha256))
            throw new FilmDiagnosticError(
              'asset-changed',
              'Research CSV attachment content changed.'
            )
          total += bytes.length
          checksums?.push(checksum)
          const staged = `${createHash('sha256').update(key).digest('hex')}.csv`
          if (destination) {
            await mkdir(destination, { recursive: true })
            await writeFile(join(destination, staged), bytes, { flag: 'wx', signal })
          }
          copied.set(key, staged)
          attachment.file = staged
        } finally {
          await lease.close()
        }
      }
    }
    for (const id of message.artifactIds) {
      const artifact = artifacts.get(id)
      if (artifact?.name) visible.set(artifact.name, artifact)
    }
    let rewritten = ''
    let offset = 0
    for (const match of message.md.matchAll(/!\[([^\]]*)\]\(([^)\s]+)\)/g)) {
      signal.throwIfAborted()
      const name = match[2].replace(/^files\//, '')
      rewritten += message.md.slice(offset, match.index)
      offset = match.index + match[0].length
      if (!/\.(png|jpe?g|webp|svg)$/i.test(name)) {
        rewritten += match[1]
        continue
      }
      const artifact = visible.get(name)
      if (name !== basename(name) || !artifact || artifact.kind !== 'managed-file')
        throw new FilmDiagnosticError(
          'asset-unavailable',
          `Research image is not an available managed Artifact: ${name}`
        )
      let staged = copied.get(artifact.id)
      if (!staged) {
        const bytes = await readVideoSourceFile(
          root,
          relative(root, artifact.path).split(sep).join('/')
        )
        const checksum = createHash('sha256').update(bytes).digest('hex')
        checksums?.push(checksum)
        if (artifact.sha256 && artifact.sha256 !== checksum)
          throw new FilmDiagnosticError('asset-changed', `Research image content changed: ${name}`)
        total += bytes.length
        if (total > 100 * 1024 * 1024)
          throw new FilmDiagnosticError('asset-size-limit', 'Research images exceed 100 MiB')
        staged = `${createHash('sha256').update(artifact.id).digest('hex')}${extname(name).toLowerCase()}`
        if (destination) {
          await mkdir(destination, { recursive: true })
          await writeFile(join(destination, staged), bytes, { flag: 'wx', signal })
        }
        copied.set(artifact.id, staged)
      }
      rewritten += `![${match[1]}](files/${staged})`
    }
    message.md = rewritten + message.md.slice(offset)
  }
  return result
}
