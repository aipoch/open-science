import { expect, it, vi } from 'vitest'
import type { NotebookNetworkAuditRecord } from '../../shared/notebook-network-audit'
import { fillNetworkAuditNames } from './notebook-network-audit-writer'

vi.mock('../projects/prisma-client', () => ({
  getProjectDbClient: async () => ({
    project: {
      findMany: async () => [
        {
          id: 'p',
          name: 'https://project.test/?key=demo-project',
          sessions: [{ id: 's', title: 'https://session.test/?token=demo-session' }]
        }
      ]
    }
  })
}))

it('redacts lookup names without replacing either captured name', async () => {
  const data = {
    source: 'web',
    runtime: 'web',
    requestId: 'r',
    projectId: 'p',
    sessionId: 's',
    outcome: 'completed',
    host: 'example.test',
    port: 443,
    protocol: 'https'
  } as const
  const records: NotebookNetworkAuditRecord[] = [
    { projectName: 'Original project' },
    { sessionName: 'Original session' },
    {}
  ].map((names) => ({
    t: '2026-12-15T00:00:00Z',
    level: 'info',
    scope: 'notebook:network',
    msg: 'network access',
    data: { ...data, ...names }
  }))
  const page = await fillNetworkAuditNames('mock', { records, retentionDays: 7, warnings: [] })
  const project = 'https://project.test/?key=[redacted]'
  const session = 'https://session.test/?token=[redacted]'
  expect(page.records.map(({ data }) => [data.projectName, data.sessionName])).toEqual([
    ['Original project', session],
    [project, 'Original session'],
    [project, session]
  ])
})
