import type { NotebookNetworkAuditData } from '../../shared/notebook-network-audit'
import { type NotebookNetworkAudit, notebookNetworkAudit } from '../notebook/network-audit'
import { getProjectDbClient } from '../projects/prisma-client'

export function notebookNetworkAuditWriter(
  root: string
): Pick<NotebookNetworkAudit, 'record' | 'flush'> {
  const journal = notebookNetworkAudit(root)
  return {
    record: (data: NotebookNetworkAuditData) =>
      journal.record(data, async () => {
        const db = await getProjectDbClient(root)
        const project = await db.project.findUnique({
          where: { id: data.projectId },
          select: {
            name: true,
            sessions: { where: { id: data.sessionId }, select: { title: true } }
          }
        })
        return { projectName: project?.name, sessionName: project?.sessions[0]?.title }
      }),
    flush: () => journal.flush()
  }
}
