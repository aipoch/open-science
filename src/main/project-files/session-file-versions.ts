import type { PrismaClient } from '@prisma/client'
import { queryAuthoritativeFiles } from './query-support'

export type SessionFileVersion = {
  id: string
  versionId: string
  versionNumber?: number
  name: string
  storageKey: string
  checksum?: string
  messageId?: string | null
  source: 'artifact' | 'upload'
  size: number
}

export type SessionFileRef = Pick<SessionFileVersion, 'source' | 'id'> & { versionId?: string }

export async function readSessionFileVersions(
  client: PrismaClient,
  session: { id: string; projectId: string },
  refs: SessionFileRef[]
): Promise<SessionFileVersion[]> {
  if (!refs.length) return []
  const rows = await queryAuthoritativeFiles(client, {
    projectIds: [session.projectId],
    sessionId: session.id
  })
  // The catalog controls visibility of the logical file. A message may pin an older version.
  const visible = new Map(rows.map((row) => [row.source + ':' + row.sourceFileId, row]))
  const versions = { artifact: new Map<string, string>(), upload: new Map<string, string>() }
  for (const ref of refs) {
    const row = visible.get(ref.source + ':' + ref.id)
    if (!row) continue
    const version = ref.versionId ?? row.sourceVersionId
    if (version) versions[ref.source].set(version, ref.id)
  }
  const select = {
    id: true,
    versionNumber: true,
    filename: true,
    contentStorageKey: true,
    checksum: true,
    sizeBytes: true
  } as const
  const [artifacts, uploads] = await Promise.all([
    client.artifactVersion.findMany({
      where: {
        id: { in: [...versions.artifact.keys()] },
        state: 'finalized',
        OR: [{ originKind: { not: 'agent_generated' } }, { managedVisibleAt: { not: null } }]
      },
      select: { ...select, artifactId: true, messageId: true }
    }),
    client.uploadVersion.findMany({
      where: { id: { in: [...versions.upload.keys()] }, state: 'ready' },
      select: { ...select, uploadFileId: true, originalFilename: true }
    })
  ])
  return [
    ...artifacts
      .filter((v) => versions.artifact.get(v.id) === v.artifactId)
      .map((v) => ({
        ...v,
        source: 'artifact' as const,
        fileId: v.artifactId,
        name: v.filename
      })),
    ...uploads
      .filter((v) => versions.upload.get(v.id) === v.uploadFileId)
      .map((v) => ({
        ...v,
        source: 'upload' as const,
        fileId: v.uploadFileId,
        name: v.originalFilename || v.filename
      }))
  ].map((v) => ({
    source: v.source,
    id: v.fileId,
    versionId: v.id,
    versionNumber: v.versionNumber,
    name: v.name,
    storageKey: v.contentStorageKey,
    checksum: v.checksum,
    messageId: v.source === 'artifact' ? v.messageId : undefined,
    size: Number(v.sizeBytes)
  }))
}
