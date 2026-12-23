import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { zipSync } from 'fflate'
import { expect, it, vi } from 'vitest'
import { marketplaceContentDigest } from '../skill-marketplace/package'
import { sha256 } from '../skill-marketplace/source-package'
import type { PackageOperationSnapshot } from '../../shared/session-package'
import type { PersistedChatSession } from '../../shared/session-persistence'
import type { RestrictedInferenceClient } from '../acp/restricted-inference-contract'
import { createTemplateCatalog } from './template-catalog'
import { createTemplateGeneration } from './template-generation'

const lease = {
  leaseId: 'window',
  generation: 1,
  isCurrent: () => true,
  signal: new AbortController().signal
}
const request = {
  action: 'generate',
  operationId: 'export',
  id: randomUUID(),
  template: 'research-overview',
  version: '1.0.0',
  source: '',
  instruction: 'Summarize',
  resources: []
} as const
const operation = {
  id: 'export',
  kind: 'export',
  session: { projectId: 'p', sessionId: 's' },
  state: 'awaiting-selection',
  summary: { packageAttachments: { readOnly: false } }
} as PackageOperationSnapshot
const html = '<html><body>Done</body></html>'
function setup(catalog = createTemplateCatalog('')): {
  command: ReturnType<typeof createTemplateGeneration>
  run: ReturnType<typeof vi.fn<RestrictedInferenceClient['run']>>
} {
  const run = vi.fn<RestrictedInferenceClient['run']>(async (input) => ({
    text: html,
    stopReason: 'end_turn' as const,
    frameworkId: input.target.frameworkId,
    model: 'test'
  }))
  const snapshot = vi.fn(() => operation)
  const command = createTemplateGeneration({
    snapshot,
    catalog,
    loadSession: async () =>
      ({
        id: 's',
        projectId: 'p',
        title: 'Research',
        cwd: 'PRIVATE_DIRECTORY',
        messages: [{ text: 'PRIVATE_MESSAGE' }]
      }) as unknown as PersistedChatSession,
    resolveTarget: async () => ({
      frameworkId: 'opencode',
      providerId: 'provider',
      model: 'test',
      reasoningEffort: 'medium'
    }),
    runner: { run }
  })
  return { command, run }
}
it('uses the selected Session target and a limited context for the active export only', async () => {
  const { command, run } = setup()
  await expect(
    command(lease, { ...request, operationId: 'other', resources: [] })
  ).resolves.toMatchObject({ reason: 'cancelled' })
  expect(run).not.toHaveBeenCalled()
  expect(await command(lease, { ...request, resources: [] })).toEqual({ kind: 'generated', html })
  const input = run.mock.calls[0][0]
  expect(input.prompt).toContain('Research')
  expect(input.prompt).not.toContain('PRIVATE')
  expect(input.target.model).toEqual({ kind: 'required', id: 'test' })
})
it.each([
  '<html><body>unfinished',
  '<html><body><script>alert(1)</script></body></html>',
  '<html><body><img src="https://example.org/a"></body></html>'
])('rejects invalid generated HTML %s', async (text) => {
  const { command, run } = setup()
  run.mockResolvedValue({ text, frameworkId: 'opencode', model: 'test', stopReason: 'end_turn' })
  expect(await command(lease, { ...request, resources: [] })).toEqual({
    kind: 'error',
    reason: 'invalid'
  })
})
it('cancels only the caller’s own round and ignores late output', async () => {
  const { command, run } = setup()
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<AbortSignal>()
  run.mockImplementation(async (input) => {
    started.resolve(input.signal!)
    await gate.promise
    return {
      text: html,
      stopReason: 'end_turn',
      frameworkId: input.target.frameworkId,
      model: 'test'
    }
  })
  const work = command(lease, { ...request, resources: [] })
  const signal = await started.promise
  const cancel = { action: 'cancel' as const, id: request.id }
  await command({ ...lease, generation: 2 }, cancel)
  expect(signal.aborted).toBe(false)
  await command(lease, cancel)
  expect(signal.aborted).toBe(true)
  gate.resolve()
  expect(await work).toMatchObject({ reason: 'cancelled' })
})
it('checks catalog paths, archive integrity and the skill document before using an external template', async () => {
  const root = await mkdtemp(join(tmpdir(), 'introduction-catalog-'))
  try {
    const content = Buffer.from('---\nname: lab\ndescription: Teach a lab.\n---\nLab template')
    const bytes = Buffer.from(zipSync({ 'lab/SKILL.md': content }))
    const key = 'templates/lab/1.0.0/template.zip'
    const archive = {
      key,
      sha256: sha256(bytes),
      bytes: bytes.length,
      fileCount: 1,
      uncompressedBytes: content.length,
      contentSha256: marketplaceContentDigest([{ relativePath: 'SKILL.md', content }])
    }
    const entry = {
      id: 'lab',
      version: '1.0.0',
      type: 'introduction-html',
      title: 'Lab',
      description: 'Design a lab',
      archiveRoot: 'lab',
      archive,
      output: { entry: 'introduction.html', assetMode: 'package-relative' }
    }
    await mkdir(join(root, 'templates/lab/1.0.0'), { recursive: true })
    const publish = (): Promise<void> =>
      writeFile(
        join(root, 'templates/catalog.json'),
        JSON.stringify({ schemaVersion: 1, templates: [entry] })
      )
    await publish()
    const { command } = setup(createTemplateCatalog(root))
    const cover = { action: 'cover', template: 'lab', version: '1.0.0' } as const
    const coverPath = join(root, 'templates/lab/1.0.0/cover.png')
    await expect(command(lease, { action: 'list' })).resolves.toMatchObject({ kind: 'catalog' })
    await expect(command(lease, cover)).resolves.toMatchObject({ kind: 'error' })
    await writeFile(coverPath, 'not a png')
    await expect(command(lease, cover)).resolves.toMatchObject({ kind: 'error' })
    await sharp({ create: { width: 1200, height: 600, channels: 3, background: 'red' } })
      .png()
      .toFile(coverPath)
    await expect(command(lease, { ...cover, template: '../lab' })).resolves.toMatchObject({
      kind: 'error'
    })
    const result = await command(lease, cover)
    if (result.kind !== 'cover') throw new Error('Missing thumbnail')
    expect(result.dataUrl).toMatch(/^data:image\/webp;base64,/)
    await expect(
      sharp(Buffer.from(result.dataUrl.split(',')[1], 'base64')).metadata()
    ).resolves.toMatchObject({ width: 640, height: 320 })
    await writeFile(join(root, key), bytes)
    const [loaded] = await createTemplateCatalog(root)(lease.signal)
    await expect(loaded.instructions(lease.signal)).resolves.toContain('Lab template')
    await writeFile(join(root, key), 'bad')
    const [corrupt] = await createTemplateCatalog(root)(lease.signal)
    await expect(corrupt.instructions(lease.signal)).rejects.toThrow()
    archive.key = '../template.zip'
    await publish()
    await expect(createTemplateCatalog(root)(lease.signal)).rejects.toThrow()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
