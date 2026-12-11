import { zipSync } from 'fflate'
import { expect, it, vi, type Mock } from 'vitest'
import { skillArchiveFingerprints } from '@aipoch/skills/sources'
import { matchPackageResource } from './package-resource-status'

function settings(): Record<keyof Parameters<typeof matchPackageResource>[3], Mock> {
  return {
    listSkills: vi.fn(),
    buildSkillExport: vi.fn(),
    previewSkillArchive: vi.fn(),
    listConnectors: vi.fn(),
    buildCustomServerTemplateExport: vi.fn()
  }
}

it('checks each Skill independently, including personal Skills whose matching bytes were repacked', async () => {
  const s = settings()
  const document = Buffer.from('---\nname: methods\ndescription: Example\n---\nBody')
  const other = Buffer.from('---\nname: tables\n---\nBody')
  const bundle = Buffer.from(zipSync({ 'a/SKILL.md': document, 'b/SKILL.md': other }))
  const local = zipSync({ 'SKILL.md': document }, { level: 0 })
  expect(skillArchiveFingerprints(bundle)[0].sha256).toBe(
    skillArchiveFingerprints(Buffer.from(local))[0].sha256
  )
  s.listSkills.mockResolvedValue([{ name: 'methods', source: 'personal', id: 'personal-methods' }])
  s.buildSkillExport.mockResolvedValue({ archiveBytes: local })
  s.previewSkillArchive.mockResolvedValue({
    previews: [
      { name: 'methods', alreadyImported: false },
      { name: 'tables', alreadyImported: false }
    ],
    skipped: []
  })
  await expect(matchPackageResource('skill', 'bundle.zip', bundle, s, vi.fn())).resolves.toEqual([
    { name: 'methods', status: 'imported' },
    { name: 'tables', status: 'missing' }
  ])
  s.previewSkillArchive.mockResolvedValue({
    previews: [{ name: 'methods', alreadyImported: false }],
    skipped: []
  })
  await expect(
    matchPackageResource(
      'skill',
      'SKILL.md',
      Buffer.concat([document, Buffer.from('changed')]),
      s,
      vi.fn()
    )
  ).resolves.toEqual([{ name: 'methods', status: 'different' }])
  s.previewSkillArchive.mockResolvedValue({ previews: [], skipped: [{ reason: 'invalid' }] })
  await expect(matchPackageResource('skill', 'bad.zip', bundle, s, vi.fn())).rejects.toThrow()
})

it('reads ZIP and JSON Connector templates and compares each definition to the redacted local export', async () => {
  const s = settings()
  const json = JSON.stringify({
    mcpServers: {
      alpha: { command: 'alpha' },
      beta: { command: 'new-beta' },
      gamma: { command: 'gamma' }
    }
  })
  s.listConnectors.mockResolvedValue({
    connectors: [],
    customServers: [
      { id: '1', name: 'alpha' },
      { id: '2', name: 'beta' }
    ]
  })
  s.buildCustomServerTemplateExport.mockImplementation(async (id: string) => ({
    mcpClientContents: JSON.stringify({
      mcpServers: id === '1' ? { alpha: { command: 'alpha' } } : { beta: { command: 'old-beta' } }
    })
  }))
  for (const [file, bytes] of [
    ['library.zip', Buffer.from(zipSync({ 'library.json': Buffer.from(json) }))],
    ['library.json', Buffer.from(json)]
  ] as const) {
    await expect(matchPackageResource('connector', file, bytes, s, vi.fn())).resolves.toEqual([
      { name: 'alpha', status: 'imported' },
      { name: 'beta', status: 'different' },
      { name: 'gamma', status: 'missing' }
    ])
  }
  const partial = Buffer.from(
    JSON.stringify({
      mcpServers: {
        alpha: { command: 'alpha' },
        invalid: { type: 'stdio', url: 'https://example.org' }
      }
    })
  )
  await expect(
    matchPackageResource('connector', 'partial.json', partial, s, vi.fn())
  ).rejects.toThrow('Invalid Connector template.')
})
