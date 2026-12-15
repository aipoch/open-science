import { expect, it, vi } from 'vitest'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PersistedChatSession } from '../../shared/session-persistence'
import type { PackageAttachmentIndex } from '../../shared/package-attachment'
import type { ConnectorsSnapshot, ConnectorView } from '../../shared/settings'
import { SessionPackageResources } from './package-resources'
import {
  beginPackageAttachmentTransfers,
  discardPackageAttachmentTransfers,
  recordPackageAttachmentTransfer
} from '../uploads/package-attachment-pending'

it('marks reference-only session resources without writing selection metadata into the package', async () => {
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
    listSkills: vi.fn().mockResolvedValue([
      { id: 'featured-notes', name: 'featured-notes', source: 'featured' },
      { id: 'personal-notes', name: 'personal-notes', source: 'personal' }
    ]),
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
    vi.fn().mockResolvedValue([{ id: 'reviewer', kind: 'reviewer' }]),
    () => ({
      previewExport: vi.fn(),
      export: vi.fn(),
      attachmentImportStatus: vi.fn(),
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
    messages: [
      {
        id: 'reviewer-prompt',
        role: 'user',
        content: 'Review the result.',
        status: 'complete',
        createdAt: 1,
        updatedAt: 2,
        eventIds: [],
        attribution: {
          kind: 'application',
          feature: 'reviewer',
          purpose: 'correction',
          causeReviewId: 'review'
        }
      }
    ],
    activities: [
      { title: 'Loaded skill: featured-notes' },
      { title: 'Loaded skill: personal-notes' },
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
  expect(selected.map(({ id }) => id).sort()).toEqual([
    'chemistry',
    'featured-notes',
    'open-alex',
    'personal-notes',
    'pubmed',
    'reviewer'
  ])
  for (const item of selected) {
    if (item.id === 'personal-notes') {
      expect(item).toMatchObject({ archiveFormat: 'ZIP' })
      expect(item).not.toHaveProperty('referenceOnly')
    } else {
      expect(item).toHaveProperty('referenceOnly', true)
      expect(item).not.toHaveProperty('archiveFormat')
    }
  }
  const items = []
  for await (const item of resources.prepare(
    'export',
    selected,
    null,
    {
      baseRevision: 0,
      categories: [],
      files: [],
      excludedResourceKeys: ['connector:chemistry', 'skill:personal-notes']
    },
    new AbortController().signal
  ))
    items.push(item)
  expect(items).toEqual([
    { kind: 'skill', id: 'featured-notes', name: 'featured-notes' },
    { kind: 'connector', id: 'open-alex', name: 'open-alex' },
    { kind: 'connector', id: 'pubmed', name: 'pubmed' },
    { kind: 'specialist', id: 'reviewer', name: 'Reviewer' }
  ])
  expect(settings.buildCustomServerTemplateExport).not.toHaveBeenCalled()
})

it('exports all selectable Specialist skills independently and replaces legacy cached packages', async () => {
  const specialist = { kind: 'specialist' as const, id: 'analyst', name: 'Analyst' }
  const exportPackage = vi.fn().mockResolvedValue({
    fileName: 'analyst.zip',
    archiveBytes: Buffer.from('complete specialist archive')
  })
  const resources = new SessionPackageResources(
    {
      listSkills: vi.fn().mockResolvedValue([
        { id: 'owned', source: 'user', name: 'owned' },
        { id: 'referenced', source: 'user', name: 'referenced' }
      ]),
      listConnectors: vi.fn().mockResolvedValue({ connectors: [], customServers: [] }),
      buildSkillExport: vi.fn(),
      buildCustomServerTemplateExport: vi.fn(),
      previewSkillArchive: vi.fn()
    },
    vi.fn().mockResolvedValue([{ ...specialist, kind: 'custom' }]),
    () => ({
      previewExport: vi.fn().mockResolvedValue({
        canExport: true,
        expectedRevision: 1,
        skills: [
          { id: 'owned', selectable: true, selected: true },
          { id: 'referenced', selectable: true, selected: false },
          { id: 'unavailable', selectable: true, selected: false },
          { id: 'builtin', selectable: false, selected: false }
        ]
      }),
      export: exportPackage,
      attachmentImportStatus: vi.fn(),
      validateAttachment: vi.fn()
    })
  )
  const legacy: PackageAttachmentIndex = {
    schemaVersion: 1,
    projectId: 'project',
    sessionId: 'session',
    revision: 1,
    categories: [],
    files: [
      {
        id: 'att_legacy',
        name: 'analyst.zip',
        originalName: 'analyst.zip',
        categoryId: null,
        size: 10,
        sha256: 'a'.repeat(64),
        mimeType: 'application/zip',
        addedAt: '2026-01-01T00:00:00Z',
        resource: specialist
      }
    ]
  }
  for (const index of [null, legacy]) {
    const prepared = []
    for await (const resource of resources.prepare(
      'export',
      index ? [] : [specialist],
      index,
      {
        baseRevision: index?.revision ?? 0,
        categories: [],
        files: index?.files ?? [],
        excludedResourceKeys: ['skill:owned']
      },
      new AbortController().signal
    ))
      prepared.push(resource)
    expect(prepared).toHaveLength(1)
    expect(prepared[0]).toMatchObject({ ...specialist, archive: { fileName: 'analyst.zip' } })
  }
  expect(exportPackage.mock.calls).toEqual([
    [{ specialistId: 'analyst', expectedRevision: 1, includedSkillIds: ['owned', 'referenced'] }],
    [{ specialistId: 'analyst', expectedRevision: 1, includedSkillIds: ['owned', 'referenced'] }]
  ])
})

it('uses the validated Specialist digest and rechecks pending bytes at export', async () => {
  const root = await mkdtemp(join(tmpdir(), 'package-specialist-validation-'))
  const operationId = randomUUID()
  const id = randomUUID()
  const name = 'analyst.zip'
  const path = join(root, name)
  const bytes = Buffer.from('original staged bytes')
  const contentSha256 = 'c'.repeat(64)
  const validateAttachment = vi.fn(async () => ({
    installable: true,
    diagnostics: [],
    summary: {
      name: 'Analyst',
      id: 'analyst',
      description: 'Reviews results.',
      version: '1.0.0',
      source: 'zip' as const,
      bundledSkillIds: [],
      requiredSkillIds: [],
      builtinSkillIds: [],
      connectorIds: [],
      skills: []
    },
    contentSha256
  }))
  const resources = new SessionPackageResources(
    {
      listSkills: vi.fn(),
      listConnectors: vi.fn(),
      buildSkillExport: vi.fn(),
      buildCustomServerTemplateExport: vi.fn(),
      previewSkillArchive: vi.fn()
    },
    vi.fn(),
    () => ({
      attachmentImportStatus: vi.fn(),
      validateAttachment,
      previewExport: vi.fn(),
      export: vi.fn()
    })
  )
  beginPackageAttachmentTransfers(operationId)
  try {
    await writeFile(path, bytes)
    await recordPackageAttachmentTransfer(`pkg-${operationId}-${randomUUID()}`, {
      id,
      path,
      name,
      originalName: name,
      size: bytes.byteLength,
      sessionId: '.pending'
    })
    const upload = await resources.inspect(operationId, 'specialist', id)
    expect(upload).toMatchObject({ contentSha256, pendingId: id })
    if (!('pendingId' in upload)) throw Error('Specialist validation did not produce an upload')
    expect(validateAttachment).toHaveBeenCalledOnce()
    const draft = { baseRevision: 0, categories: [], files: [], resourceUploads: [upload] }
    const signal = new AbortController().signal
    await expect(
      resources.prepare(operationId, [], null, draft, signal).next()
    ).resolves.toMatchObject({
      value: { archive: { bytes, contentSha256 } }
    })
    expect(validateAttachment).toHaveBeenCalledTimes(2)
    await writeFile(path, Buffer.alloc(bytes.byteLength))
    await expect(resources.prepare(operationId, [], null, draft, signal).next()).rejects.toThrow(
      'Pending package attachment changed.'
    )
    expect(validateAttachment).toHaveBeenCalledTimes(2)
  } finally {
    await discardPackageAttachmentTransfers(operationId)
    await rm(root, { recursive: true, force: true })
  }
})

it('stages a connector folder, exports only its sanitized template and preserves JSON compatibility', async () => {
  const { zipSync } = await import('fflate')
  const { readPackageConnectorTemplate } = await import('./package-connector-template')
  const contents = JSON.stringify({
    mcpServers: {
      demo: { command: 'demo-mcp', env: { DEMO_KEY: 'private-test-value' } },
      other: { command: 'other' }
    }
  })
  const root = await mkdtemp(join(tmpdir(), 'connector-folder-'))
  const op = randomUUID()
  const resources = new SessionPackageResources(
    {
      listSkills: vi.fn(),
      listConnectors: vi.fn(),
      buildSkillExport: vi.fn(),
      buildCustomServerTemplateExport: vi.fn(),
      previewSkillArchive: vi.fn()
    },
    vi.fn(),
    vi.fn()
  )
  beginPackageAttachmentTransfers(op)
  try {
    for (const name of ['demo.json', 'demo.zip']) {
      const id = randomUUID()
      const path = join(root, name)
      const bytes = name.endsWith('.zip')
        ? zipSync({ 'custom.json': Buffer.from(contents) })
        : Buffer.from(contents)
      await writeFile(path, bytes)
      await recordPackageAttachmentTransfer(`pkg-${op}-${randomUUID()}`, {
        id,
        path,
        name,
        originalName: name,
        size: bytes.byteLength,
        sessionId: '.pending'
      })
      const item = await resources.inspect(op, 'connector', id)
      expect(item).toMatchObject({ kind: 'connector', pendingId: id, fileName: name })
      if (!('pendingId' in item)) throw Error('Expected a valid connector')
      const draft = { baseRevision: 0, categories: [], files: [], resourceUploads: [item] }
      const result = await resources
        .prepare(op, [], null, draft, new AbortController().signal)
        .next()
      if (result.done || !result.value.archive) throw Error('Missing connector archive')
      const archive = result.value.archive
      expect(archive.fileName).toBe(name)
      const { fileName, contents: json } = readPackageConnectorTemplate(
        name,
        Buffer.from(archive.bytes)
      )
      expect(fileName).toBe(name.endsWith('.zip') ? 'custom.json' : name)
      expect(json).not.toContain('private-test-value')
      expect(JSON.parse(json).mcpServers).toEqual({
        demo: { command: 'demo-mcp', env: { DEMO_KEY: '${DEMO_KEY}' } },
        other: { command: 'other' }
      })
      expect(createHash('sha256').update(archive.bytes).digest('hex')).toBe(item.sha256)
    }
    expect(() =>
      readPackageConnectorTemplate(
        'bad.zip',
        Buffer.from(
          zipSync({
            'a.json': Buffer.from(contents),
            'b.json': Buffer.from(contents)
          })
        )
      )
    ).toThrow()
    expect(() =>
      readPackageConnectorTemplate(
        'bad.zip',
        Buffer.from(
          zipSync({
            'child/config.json': Buffer.from(contents)
          })
        )
      )
    ).toThrow()
  } finally {
    await discardPackageAttachmentTransfers(op)
    await rm(root, { recursive: true, force: true })
  }
})
