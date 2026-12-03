import { expect, it, vi } from 'vitest'
import type { PersistedChatSession } from '../../shared/session-persistence'
import type { ConnectorsSnapshot, ConnectorView } from '../../shared/settings'
import { SessionPackageResources } from './package-resources'

it('matches Core Connector usage from provider names and Notebook Skill records', async () => {
  const connector = (name: string): ConnectorView => ({
    id: name,
    name,
    displayName: name,
    description: '',
    sources: [],
    requiresNcbi: false,
    enabled: true,
    autoAllow: false,
    group: 'directory'
  })
  const settings = {
    listSkills: vi.fn().mockResolvedValue([]),
    listConnectors: vi.fn().mockResolvedValue({
      connectors: ['pubmed', 'open-alex', 'chemistry', 'unused'].map(connector),
      customServers: [],
      ncbi: { hasApiKey: false }
    } satisfies ConnectorsSnapshot),
    buildSkillExport: vi.fn(),
    buildCustomServerTemplateExport: vi.fn(),
    previewSkillArchive: vi.fn()
  }
  const resources = new SessionPackageResources(
    settings,
    async () => [],
    () => ({
      previewExport: vi.fn(),
      export: vi.fn(),
      validateAttachment: vi.fn()
    })
  )
  const session: PersistedChatSession = {
    id: 'session',
    projectId: 'project',
    title: 'Notebook',
    cwd: '',
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    messages: [],
    activities: [
      { title: 'Loaded skill: mcp-pubmed' },
      { title: 'Tool', providerToolName: 'mcp.open_alex.search' },
      { title: 'chemistry_search' },
      { title: 'mcp__unused__search', toolDisposition: 'declined' as const }
    ].map((activity, sortIndex) => ({
      id: String(sortIndex),
      sortIndex,
      kind: 'tool',
      status: 'completed',
      eventIds: [],
      createdAt: 1,
      updatedAt: 2,
      ...activity
    }))
  }

  const selected = await resources.list(session)
  expect(selected.map(({ id }) => id).sort()).toEqual(['chemistry', 'open-alex', 'pubmed'])
  const items = []
  for await (const item of resources.prepare(
    'export',
    selected,
    null,
    { baseRevision: 0, categories: [], files: [], excludedResourceKeys: ['connector:chemistry'] },
    new AbortController().signal
  ))
    items.push(item)
  expect(items).toEqual(selected.filter(({ id }) => id !== 'chemistry'))
  expect(settings.buildCustomServerTemplateExport).not.toHaveBeenCalled()
})
