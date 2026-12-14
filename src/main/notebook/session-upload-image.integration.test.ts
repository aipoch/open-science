import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { expect, it, vi } from 'vitest'
import type { HostArtifactCatalogItem } from '../../shared/project-files'
import { HostViewImageService, type HostViewImageServiceOptions } from './host-view-image-service'

it.each([
  ['opencode', 'opencode-openai', true],
  ['open-science-agent', 'open-science-agent', true],
  ['opencode', 'opencode-openai', false],
  ['open-science-agent', 'open-science-agent', false]
] as const)(
  'reads only the selected upload for %s / %s (native: %s)',
  async (frameworkId, modelRoute, native) => {
    const root = await mkdtemp(join(tmpdir(), 'session-image-select-'))
    try {
      const paths = [join(root, 'a.png'), join(root, 'b.png')]
      await Promise.all(
        paths.map((path, index) =>
          sharp({
            create: { width: 4, height: 3, channels: 3, background: index ? '#0000ff' : '#ff0000' }
          })
            .png()
            .toFile(path)
        )
      )
      const items = paths.map(
        (_, index) =>
          ({
            source: 'upload',
            sourceFileId: `file-${index}`,
            versionId: `version-${index}`,
            checksum: 'a'.repeat(64),
            projectId: 'project',
            sessionId: 'session',
            filename: `${index}.png`,
            contentType: 'image/png',
            sizeBytes: 42,
            sortAtMs: index,
            createdAt: '2026-01-01T00:00:00.000Z',
            sourceCreatedAt: '2026-01-01T00:00:00.000Z',
            rootFrameId: null,
            agentFrameId: null
          }) satisfies HostArtifactCatalogItem
      )
      const openVersion = vi.fn(async (_request, versionId: string) => ({
        path: paths[versionId === 'version-1' ? 1 : 0],
        close: async () => {}
      }))
      const relay = vi
        .fn<NonNullable<HostViewImageServiceOptions['prepareVisionEvidence']>>()
        .mockResolvedValue('blue image evidence')
      const service = new HostViewImageService({
        catalog: {
          readHostArtifactCatalog: async ({ versionId }) =>
            items.filter((item) => item.versionId === versionId)
        },
        managedFileVersions: { openVersion },
        captureBackend: () => ({
          frameworkId,
          modelRoute,
          backendId: 'fixture',
          model: 'fixture',
          supportsImageInput: native
        }),
        captureVisionRelay: () => true,
        prepareVisionEvidence: relay
      })
      const context = {
        projectId: 'project',
        sessionId: 'session',
        executionCwd: root,
        controlInvocationId: 'run',
        signal: new AbortController().signal
      }
      expect(await service.stage({ versionId: 'version-1' }, {}, context)).toMatchObject({
        originalSize: { width: 4, height: 3 },
        sourceKind: 'uploadVersion'
      })
      const result = await service.complete('run')
      expect(openVersion).toHaveBeenCalledTimes(1)
      expect(openVersion).toHaveBeenCalledWith(
        { source: 'upload', projectId: 'project', fileId: 'file-1' },
        'version-1'
      )
      const image = native ? result[0] : relay.mock.calls[0]?.[0].images[0]
      expect(image).toHaveProperty('data')
      const pixel = await sharp(Buffer.from((image as { data: string }).data, 'base64'))
        .raw()
        .toBuffer()
      expect(pixel[0]).toBeLessThan(10)
      expect(pixel[1]).toBeLessThan(10)
      expect(pixel[2]).toBeGreaterThan(245)
      if (!native) expect(result).toEqual([{ evidence: 'blue image evidence' }])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
)
