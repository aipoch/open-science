import type {
  NotebookNetworkAuditData,
  NotebookNetworkAuditPage
} from '../../shared/notebook-network-audit'
import {
  type NotebookNetworkAudit,
  notebookNetworkAudit,
  redactNetworkAuditText
} from '../notebook/network-audit'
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

export async function fillNetworkAuditNames(
  root: string,
  page: NotebookNetworkAuditPage
): Promise<NotebookNetworkAuditPage> {
  const missing = page.records.filter(({ data }) => !data.projectName || !data.sessionName)
  if (!missing.length) return page
  try {
    const db = await getProjectDbClient(root)
    const projects = await db.project.findMany({
      where: { id: { in: [...new Set(missing.map(({ data }) => data.projectId))] } },
      select: {
        id: true,
        name: true,
        sessions: {
          where: {
            id: {
              in: missing.filter(({ data }) => !data.sessionName).map(({ data }) => data.sessionId)
            }
          },
          select: { id: true, title: true }
        }
      }
    })
    const byId = new Map(projects.map((project) => [project.id, project]))
    return {
      ...page,
      records: page.records.map((record) => {
        const { data } = record
        const project = byId.get(data.projectId)
        if (!project || (data.projectName && data.sessionName)) return record
        return {
          ...record,
          data: {
            ...data,
            projectName: data.projectName || redactNetworkAuditText(project.name),
            sessionName:
              data.sessionName ||
              redactNetworkAuditText(
                project.sessions.find(({ id }) => id === data.sessionId)?.title
              )
          }
        }
      })
    }
  } catch {
    return page
  }
}
