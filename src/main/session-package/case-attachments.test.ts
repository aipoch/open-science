import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { c } from 'tar'
import { afterEach, expect, it, vi, type Mock } from 'vitest'
import { caseAttachmentPreviewPath } from '../../shared/case-attachments'
import { getPackageIntroduction } from '../../shared/package-attachment'
import { writePackageArchive } from './archive'
import { CaseAttachmentPreviews } from './case-attachments'
import { ManagedPreviewResources } from '../managed-preview-resources'

const dirs: string[] = []
const previews: CaseAttachmentPreviews[] = []
afterEach(async () => {
  await Promise.all(previews.splice(0).map((preview) => preview.dispose()))
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const checksum = (content: string | Buffer): string =>
  createHash('sha256').update(content).digest('hex')
const file = {
  id: 'att_note',
  name: 'introduction.md',
  originalName: 'introduction.md',
  categoryId: null,
  size: Buffer.byteLength('a猫b'),
  sha256: checksum('a猫b'),
  mimeType: 'text/markdown',
  addedAt: new Date(0).toISOString()
}
const source = { kind: 'official', slug: 'research' } as const
const lease = (): {
  signal: AbortSignal
  isCurrent: () => boolean
  controller: AbortController
} => {
  const controller = new AbortController()
  return { signal: controller.signal, isCurrent: () => !controller.signal.aborted, controller }
}
async function fixture(
  hasAttachments: boolean | 'legacy-html' = true,
  content: string | Buffer = 'a猫b',
  name = file.name,
  mimeType = file.mimeType
): Promise<{
  preview: CaseAttachmentPreviews
  tempRoot: string
  release: Mock<() => Promise<void>>
  archive: string
}> {
  const root = await mkdtemp(join(tmpdir(), 'case-attachments-test-'))
  dirs.push(root)
  const directory = join(root, 'fixture')
  const tempRoot = join(root, 'preview')
  await mkdir(directory)
  const inventory = []
  for (const [path, kind] of [
    ['README.md', 'readme'],
    ['session.json', 'session'],
    ['records.json', 'records']
  ]) {
    await writeFile(join(directory, path), '{}')
    inventory.push({ path, kind, sizeBytes: 2, checksum: checksum('{}') })
  }
  const identity = { projectId: 'project', sessionId: 'session' }
  const htmlIntroduction = name === 'introduction.html' && hasAttachments !== 'legacy-html'
  await writeFile(
    join(directory, 'manifest.json'),
    JSON.stringify({
      format: 'open-science-session',
      schemaVersion: 1,
      ...(hasAttachments && {
        requiredFeatures: htmlIntroduction
          ? ['attachment', 'attachment-introduction-html-v1']
          : ['attachment']
      }),
      createdAt: 1,
      source: { ...identity, projectName: 'Research', title: 'Example' },
      inventory,
      excludedFiles: [],
      omissions: []
    })
  )
  if (hasAttachments) {
    await mkdir(join(directory, 'attachment'))
    await writeFile(join(directory, 'attachment', name), content)
    await writeFile(
      join(directory, 'attachment', 'attachment.json'),
      JSON.stringify({
        schemaVersion: 1,
        ...identity,
        revision: 1,
        ...(htmlIntroduction ? { introductionFormat: 'html' } : {}),
        categories: [],
        files: [
          {
            ...file,
            name,
            originalName: name,
            mimeType,
            size: Buffer.byteLength(content),
            sha256: checksum(content)
          }
        ]
      })
    )
  }
  const archive = join(root, 'example.science')
  if (hasAttachments === 'legacy-html') {
    // Older writers could include HTML without selecting the HTML introduction format.
    await c({ file: archive, gzip: true, cwd: directory }, [
      'manifest.json',
      ...inventory.map(({ path }) => path),
      'attachment/attachment.json',
      'attachment/introduction.html'
    ])
  } else await writePackageArchive(directory, archive)
  const release = vi.fn(async () => {})
  const preview = new CaseAttachmentPreviews({
    tempRoot,
    downloadOfficial: async (_slug, _signal, progress) => {
      progress(20, 40)
      return { path: archive, release }
    }
  })
  previews.push(preview)
  return { preview, tempRoot, release, archive }
}

it('serves verified UTF-8 pages and managed preview bytes only to the current owner', async () => {
  const { preview, tempRoot, release } = await fixture()
  const requestId = randomUUID()
  const authority = lease()
  await expect(preview.open(1, authority, { requestId, source })).resolves.toMatchObject({
    index: { files: [file] }
  })
  expect(release).toHaveBeenCalledOnce()
  const request = { requestId, attachmentId: file.id, expectedSha256: file.sha256 }
  await expect(preview.read(1, { ...request, offset: 0, maxBytes: 2 })).resolves.toMatchObject({
    content: 'a猫',
    offset: 0,
    nextOffset: 4,
    truncated: true
  })
  await expect(preview.read(1, { ...request, offset: 4 })).resolves.toMatchObject({
    content: 'b',
    offset: 4,
    truncated: false
  })
  await expect(preview.read(2, request)).rejects.toThrow('unavailable')
  await expect(preview.read(1, { ...request, expectedSha256: 'a'.repeat(64) })).rejects.toThrow(
    'unavailable'
  )
  const resources = new ManagedPreviewResources({
    resolvePath: async () => {
      throw new Error('unexpected path resolver')
    },
    openCaseAttachment: (ownerId, path) => preview.openFile(ownerId, path)
  })
  const acquire = {
    source: 'caseAttachment' as const,
    path: caseAttachmentPreviewPath(requestId, file.id, file.sha256)
  }
  await expect(resources.acquire(2, acquire)).rejects.toThrow('unavailable')
  await expect(resources.inspect(acquire, 1)).resolves.toMatchObject({ size: 5 })
  const resource = await resources.acquire(1, acquire)
  await expect(resources.resolveProtocolResource(resource.id, true)).rejects.toThrow(
    'not available'
  )
  const range = await resources.readRange(1, { resourceId: resource.id, begin: 1, end: 4 })
  expect(Buffer.from(range.data).toString()).toBe('猫')
  await preview.close(2, { requestId })
  expect(preview.progress(1, { requestId })).toEqual({ completedBytes: 20, totalBytes: 40 })
  authority.controller.abort()
  await expect(resources.resolveProtocolResource(resource.id)).rejects.toThrow('not available')
  await vi.waitFor(async () => expect(await readdir(tempRoot)).toEqual([]))
})

it('returns the selected HTML introduction and serves its verified bytes for official and team cases', async () => {
  const html = '<p>研究结果</p>'
  const { archive, preview, tempRoot } = await fixture(true, html, 'introduction.html', 'text/html')
  const team = new CaseAttachmentPreviews({
    tempRoot,
    team: {
      previewConnection: lease,
      downloadPreview: async () => ({ path: archive, release: async () => {} })
    }
  })
  previews.push(team)
  for (const [owner, caseSource] of [
    [preview, source],
    [team, { kind: 'team', caseId: 'case-1' }]
  ] as const) {
    const requestId = randomUUID()
    const { index } = await owner.open(1, lease(), { requestId, source: caseSource })
    const note = getPackageIntroduction(index)
    expect(index?.introductionFormat).toBe('html')
    expect(note).toMatchObject({ name: 'introduction.html', sha256: checksum(html) })
    await expect(
      owner.read(1, {
        requestId,
        attachmentId: note!.id,
        expectedSha256: note!.sha256
      })
    ).resolves.toMatchObject({ content: html, truncated: false })
  }
})

it('returns no index for legacy archives and releases temporary contents', async () => {
  const { preview, tempRoot } = await fixture(false)
  const requestId = randomUUID()
  await expect(preview.open(1, lease(), { requestId, source })).resolves.toEqual({ index: null })
  expect(await readdir(tempRoot)).toEqual([])
})

it('releases a legacy package when its only file is an inactive HTML introduction', async () => {
  const { preview, tempRoot, release } = await fixture(
    'legacy-html',
    '<p>Legacy</p>',
    'introduction.html',
    'text/html'
  )
  const requestId = randomUUID()
  await expect(preview.open(1, lease(), { requestId, source })).resolves.toEqual({ index: null })
  expect(release).toHaveBeenCalledOnce()
  expect(await readdir(tempRoot)).toEqual([])
})

it('rejects an aborted download that completes late and records an early close', async () => {
  const { archive } = await fixture()
  const started = Promise.withResolvers<void>()
  const downloaded = Promise.withResolvers<{ path: string; release(): Promise<void> }>()
  const release = vi.fn(async () => {})
  const downloadOfficial = vi.fn((_slug: string, signal: AbortSignal) => {
    started.resolve()
    expect(signal.aborted).toBe(false)
    return downloaded.promise
  })
  const preview = new CaseAttachmentPreviews({ downloadOfficial })
  previews.push(preview)
  const requestId = randomUUID()
  const owner = lease()
  const opened = preview.open(1, owner, { requestId, source })
  await started.promise
  await preview.close(1, { requestId })
  downloaded.resolve({ path: archive, release })
  await expect(opened).rejects.toThrow()
  expect(release).toHaveBeenCalledOnce()
  const earlyId = randomUUID()
  await preview.close(1, { requestId: earlyId })
  await expect(preview.open(1, owner, { requestId: earlyId, source })).rejects.toThrow()
  expect(downloadOfficial).toHaveBeenCalledOnce()
})

it('cleans up a team preview when the connection epoch is invalidated', async () => {
  const { archive } = await fixture()
  const epoch = lease()
  const preview = new CaseAttachmentPreviews({
    team: {
      previewConnection: () => epoch,
      downloadPreview: async () => ({ path: archive, release: async () => {} })
    }
  })
  previews.push(preview)
  const requestId = randomUUID()
  await preview.open(1, lease(), { requestId, source: { kind: 'team', caseId: 'case-1' } })
  epoch.controller.abort()
  await expect(
    preview.read(1, {
      requestId,
      attachmentId: file.id,
      expectedSha256: file.sha256
    })
  ).rejects.toThrow('unavailable')
  expect(await readFile(archive)).toBeInstanceOf(Buffer)
})

it('revokes an unconsumed media stream and removes its pinned bytes on close', async () => {
  const { preview, tempRoot } = await fixture(true, 'a'.repeat(256 * 1024), 'clip.webm')
  const requestId = randomUUID()
  const opened = await preview.open(1, lease(), { requestId, source })
  const attachment = opened.index!.files[0]
  const queuedChunk = Promise.withResolvers<void>()
  const resources = new ManagedPreviewResources({
    resolvePath: async () => {
      throw new Error('unexpected path resolver')
    },
    openCaseAttachment: async (ownerId, path) => {
      const lease = await preview.openFile(ownerId, path)
      const read: typeof lease.read = async (...args) => {
        const result = await lease.read(...args)
        if (args[3] >= 64 * 1024) setImmediate(queuedChunk.resolve)
        return result
      }
      return { ...lease, read }
    }
  })
  const resource = await resources.acquire(1, {
    source: 'caseAttachment',
    path: caseAttachmentPreviewPath(requestId, attachment.id, attachment.sha256)
  })
  const { createManagedPreviewProtocolHandler } = await import('../managed-preview-handler')
  const fetch = createManagedPreviewProtocolHandler(resources)
  expect((await fetch(new Request(resource.url), true)).status).toBe(404)
  const response = await fetch(new Request(resource.url, { headers: { range: 'bytes=0-200000' } }))
  expect(response.status).toBe(206)
  expect(response.headers.get('content-type')).toBe('video/webm')
  const reader = response.body!.getReader()
  await reader.read()
  await queuedChunk.promise
  await preview.close(1, { requestId })
  try {
    await vi.waitFor(async () => expect(await readdir(tempRoot)).toEqual([]))
    await expect(reader.read()).rejects.toThrow()
  } finally {
    await reader.cancel().catch(() => undefined)
  }
})

it('uses the verified index MIME for extensionless HTML and enforces its sandbox', async () => {
  const { preview } = await fixture(
    true,
    '<h1>Case note</h1>',
    'note',
    ' Text/HTML; charset=utf-8 '
  )
  const requestId = randomUUID()
  const { index } = await preview.open(1, lease(), { requestId, source })
  const resources = new ManagedPreviewResources({
    resolvePath: async () => {
      throw new Error('unexpected path resolver')
    },
    openCaseAttachment: (ownerId, path) => preview.openFile(ownerId, path)
  })
  const resource = await resources.acquire(1, {
    source: 'caseAttachment',
    path: caseAttachmentPreviewPath(requestId, file.id, index!.files[0].sha256),
    mimeType: 'image/png'
  })
  expect(resource.mimeType).toBe('text/html; charset=utf-8')
  const { createManagedPreviewProtocolHandler } = await import('../managed-preview-handler')
  const result = await createManagedPreviewProtocolHandler(resources)(new Request(resource.url))
  expect(result.headers.get('content-security-policy')).toContain('sandbox allow-scripts')
  expect(await result.text()).toBe('<h1>Case note</h1>')
})

it('checks pixel limits when PNG has no extension and the renderer declares plain text', async () => {
  const png = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0)
  png.writeUInt32BE(13, 8)
  png.write('IHDR', 12, 'ascii')
  png.writeUInt32BE(100_000, 16)
  png.writeUInt32BE(100_000, 20)
  const { preview } = await fixture(true, png, 'plot', 'image/png')
  const requestId = randomUUID()
  const { index } = await preview.open(1, lease(), { requestId, source })
  const resources = new ManagedPreviewResources({
    resolvePath: async () => {
      throw new Error('unexpected path resolver')
    },
    openCaseAttachment: (ownerId, path) => preview.openFile(ownerId, path)
  })
  await expect(
    resources.acquire(1, {
      source: 'caseAttachment',
      path: caseAttachmentPreviewPath(requestId, file.id, index!.files[0].sha256),
      mimeType: 'text/plain'
    })
  ).rejects.toThrow(/pixel/i)
})
