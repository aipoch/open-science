import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { zipSync } from 'fflate'
import { expect, it, vi } from 'vitest'
import { marketplaceContentDigest } from '../skill-marketplace/package'
import { sha256 } from '../skill-marketplace/source-package'
import { APP } from '../../shared/app-config'
import type { PackageOperationSnapshot } from '../../shared/session-package'
import type { PersistedChatSession } from '../../shared/session-persistence'
import type { RestrictedInferenceClient } from '../acp/restricted-inference-contract'
import { createTemplateCatalog } from './template-catalog'
import { templatePreview } from './template-preview'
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
it('loads the official static catalog by default', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(
      JSON.stringify({
        schemaVersion: 1,
        templates: [
          {
            type: 'introduction-html',
            id: 'lab',
            version: '1.0.0',
            title: 'Lab',
            description: 'Design a lab',
            archiveRoot: 'lab',
            archive: {
              key: 'templates/lab/1.0.0/template.zip',
              bytes: 1,
              sha256: 'a'.repeat(64),
              contentSha256: 'b'.repeat(64),
              fileCount: 1,
              uncompressedBytes: 1
            },
            output: { entry: 'introduction.html', assetMode: 'package-relative' }
          }
        ]
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  )
  try {
    await expect(createTemplateCatalog()(lease.signal)).resolves.toHaveLength(1)
    expect(String(fetch.mock.calls[0][0])).toBe(
      `${APP.cdnBaseUrl}/template-marketplace/v1/templates/catalog.json`
    )
    expect(fetch.mock.calls[0][1]?.redirect).toBe('error')
  } finally {
    fetch.mockRestore()
  }
})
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
it('allows longer page generation and reports the deadline separately from cancellation', async () => {
  const { command, run } = setup()
  const deadline = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
  try {
    run.mockImplementationOnce(async ({ signal }) => {
      deadline.abort()
      signal!.throwIfAborted()
      throw new Error('The generation deadline was ignored')
    })
    await expect(command(lease, { ...request, resources: [] })).resolves.toEqual({
      kind: 'error',
      reason: 'timeout'
    })
    expect(timeout).toHaveBeenCalledWith(300_000)
    expect(run.mock.calls[0][0].firstTextTimeoutMs).toBe(120_000)
  } finally {
    timeout.mockRestore()
  }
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
    const preview = Buffer.from('<!doctype html><html><body><h1>Sample lab</h1></body></html>')
    const bytes = Buffer.from(zipSync({ 'lab/SKILL.md': content, 'lab/preview.html': preview }))
    const key = 'templates/lab/1.0.0/template.zip'
    const archive = {
      key,
      sha256: sha256(bytes),
      bytes: bytes.length,
      fileCount: 2,
      uncompressedBytes: content.length + preview.length,
      contentSha256: marketplaceContentDigest([
        { relativePath: 'SKILL.md', content },
        { relativePath: 'preview.html', content: preview }
      ])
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
    const { command, run } = setup(createTemplateCatalog(root))
    const cover = { action: 'cover', template: 'lab', version: '1.0.0' } as const
    const view = { ...cover, action: 'preview' } as const
    await expect(command(lease, view)).resolves.toMatchObject({ kind: 'error' })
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
    await expect(command(lease, { ...view, version: '2.0.0' })).resolves.toMatchObject({
      kind: 'error'
    })
    await expect(command(lease, view)).resolves.toEqual({
      kind: 'preview',
      html: preview.toString()
    })
    expect(run).not.toHaveBeenCalled()
    const [loaded] = await createTemplateCatalog(root)(lease.signal)
    await expect(loaded.instructions(lease.signal)).resolves.toContain('Lab template')
    await writeFile(join(root, key), 'bad')
    await expect(command(lease, view)).resolves.toMatchObject({ kind: 'error' })
    const [corrupt] = await createTemplateCatalog(root)(lease.signal)
    await expect(corrupt.instructions(lease.signal)).rejects.toThrow()
    archive.key = '../template.zip'
    await publish()
    await expect(createTemplateCatalog(root)(lease.signal)).rejects.toThrow()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('assembles the offline course player without running build scripts or interpreting nested slots', () => {
  const page =
    '<title>%%TITLE%%</title><style>%%STYLE%%</style><img src="%%FRAME%%"><script>%%COURSES%%</script><script>%%NOTICES%%</script><script>%%PLAYER%%</script>'
  const files = Object.entries({
    'assets/course/page.in': page,
    'assets/course/style.css': 'canvas{display:block}',
    'assets/course/frame.png': 'frame',
    'assets/vendor/LICENSE.txt': 'Example credit',
    'assets/player.js': 'const tag = "</script>"'
  }).map(([relativePath, value]) => ({ relativePath, content: Buffer.from(value) }))
  const result = templatePreview(files, 'A & B', '</script>%%TITLE%%')
  expect(result).toContain('<title>A &amp; B</title>')
  expect(result).toContain('canvas{display:block}')
  expect(result).toContain('data:image/png;base64,ZnJhbWU=')
  expect(result).toContain('Example credit')
  expect(result).toContain('\\u003c/script>%%TITLE%%')
  expect(result).toContain('const tag = "<\\/script>"')
  expect(() => templatePreview(files.slice(0, -1), 'A', 'B')).toThrow()
  files[0].content = Buffer.from(page + '%%PLAYER%%')
  expect(() => templatePreview(files, 'A', 'B')).toThrow()
})
