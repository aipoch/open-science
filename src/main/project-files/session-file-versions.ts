import type { PrismaClient } from '@prisma/client'
import { queryAuthoritativeFiles } from './query-support'

export type SessionFileVersion = {
  id: string
  versionId: string
  editedFromVersionId?: string
  versionNumber?: number
  name: string
  storageKey: string
  checksum?: string
  messageId?: string | null
  source: 'artifact' | 'upload'
  size: number
}

export type SessionFileRef = Pick<SessionFileVersion, 'source' | 'id'> & {
  versionId?: string
  followSceneEdits?: boolean
}

type SceneEdit = { pin: string; head: string; messageId: string | null }

// A manual save has a parent version but no chat message. Follow only a single,
// uninterrupted chain of finalized user edits from the visible pin to the catalog head.
async function resolveSceneEdits(
  client: PrismaClient,
  session: { id: string; projectId: string },
  candidates: Map<string, { pin: string; head: string }>
): Promise<Map<string, SceneEdit>> {
  const resolved = new Map<string, SceneEdit>()
  if (!candidates.size) return resolved
  const history = await client.artifactVersion.findMany({
    where: {
      artifactId: { in: [...candidates.keys()] },
      artifact: { sessionId: session.id, projectId: session.projectId },
      state: 'finalized'
    },
    select: {
      id: true,
      artifactId: true,
      basedOnVersionId: true,
      originKind: true,
      messageId: true,
      messageBranchId: true,
      managedVisibleAt: true,
      versionNumber: true
    }
  })
  const versions = new Map(history.map((v) => [v.id, v]))
  const children = new Map<string, number>()
  for (const { basedOnVersionId } of history) {
    if (basedOnVersionId) children.set(basedOnVersionId, (children.get(basedOnVersionId) ?? 0) + 1)
  }
  for (const [id, { pin, head }] of candidates) {
    let version = versions.get(head)
    while (
      version?.originKind === 'user_edit' &&
      version.id !== pin &&
      !version.messageId &&
      !version.messageBranchId
    ) {
      const parent = version.basedOnVersionId && versions.get(version.basedOnVersionId)
      if (
        !parent ||
        parent.artifactId !== id ||
        parent.versionNumber >= version.versionNumber ||
        children.get(parent.id) !== 1
      )
        break
      version = parent
    }
    if (
      version?.id === pin &&
      version.artifactId === id &&
      (version.originKind !== 'agent_generated' || version.managedVisibleAt)
    )
      resolved.set(id, { pin, head, messageId: version.messageId })
  }
  return resolved
}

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
  const candidates = new Map<string, { pin: string; head: string }>()
  for (const ref of refs) {
    const row = visible.get('artifact:' + ref.id)
    if (
      ref.followSceneEdits &&
      ref.source === 'artifact' &&
      ref.versionId &&
      row?.sourceVersionId &&
      ref.versionId !== row.sourceVersionId &&
      /\.html?$/iu.test(row.displayName)
    )
      candidates.set(ref.id, { pin: ref.versionId, head: row.sourceVersionId })
  }
  const edits = await resolveSceneEdits(client, session, candidates)
  const versions = { artifact: new Map<string, string>(), upload: new Map<string, string>() }
  for (const ref of refs) {
    const row = visible.get(ref.source + ':' + ref.id)
    if (!row) continue
    const edit = ref.source === 'artifact' && ref.followSceneEdits ? edits.get(ref.id) : undefined
    const version =
      (edit && edit.pin === ref.versionId ? edit.head : ref.versionId) ?? row.sourceVersionId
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
  ].map((v) => {
    const edit = v.source === 'artifact' ? edits.get(v.fileId) : undefined
    const inherited = edit?.head === v.id ? edit : undefined
    return {
      source: v.source,
      id: v.fileId,
      versionId: v.id,
      ...(inherited && { editedFromVersionId: inherited.pin }),
      versionNumber: v.versionNumber,
      name: v.name,
      storageKey: v.contentStorageKey,
      checksum: v.checksum,
      messageId: inherited?.messageId ?? (v.source === 'artifact' ? v.messageId : undefined),
      size: Number(v.sizeBytes)
    }
  })
}
