import type { PrismaClient } from '@prisma/client'

// Materialize only the newest published name per artifact as of this document.
export async function generatedBrowserFiles(
  client: Pick<PrismaClient, 'artifactVersion'>,
  projectId: string,
  fileId: string,
  versionId: string
): Promise<{ path: string; fileId: string; versionId: string }[]> {
  const entry = await client.artifactVersion.findFirst({
    where: { id: versionId, artifactId: fileId, artifact: { projectId } },
    select: {
      artifactRunId: true,
      createdAt: true,
      agentFrameId: true,
      filename: true,
      artifact: { select: { sessionId: true } }
    }
  })
  if (!entry?.artifactRunId || !entry.agentFrameId) return []
  const rows = await client.artifactVersion.findMany({
    where: {
      artifactRunId: entry.artifactRunId,
      agentFrameId: entry.agentFrameId,
      artifact: { projectId, sessionId: entry.artifact.sessionId },
      originKind: 'agent_generated',
      state: { in: ['pending', 'finalized'] },
      createdAt: { lte: entry.createdAt },
      artifactId: { not: fileId }
    },
    select: { id: true, artifactId: true, filename: true },
    orderBy: [{ createdAt: 'desc' }, { versionNumber: 'desc' }],
    distinct: ['artifactId'],
    take: 2049
  })
  if (rows.length > 2048) throw new Error('Too many generated browser resources')
  const members = new Map<string, (typeof rows)[number]>()
  const conflicts = new Set<string>()
  for (const row of rows) {
    const name = row.filename
    if (
      name === entry.filename ||
      !name ||
      name.length > 4096 ||
      /[\\/:\0]/u.test(name) ||
      name.startsWith('.')
    )
      continue
    const previous = members.get(name)
    if (!previous) members.set(name, row)
    else if (previous.artifactId !== row.artifactId) conflicts.add(name)
  }
  return [...members].flatMap(([path, row]) =>
    conflicts.has(path) ? [] : [{ path, fileId: row.artifactId, versionId: row.id }]
  )
}
