import { mkdtemp, readFile, rename, rm, stat, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { randomBytes } from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'

import {
  MANAGED_PREVIEW_SCHEME,
  ManagedPreviewResources,
  readExactRange
} from './managed-preview-resources'
import { observeFile, type FileObservation } from './bounded-file-io'
import { readRasterImageDimensions } from './raster-image-safety'

describe('ManagedPreviewResources', () => {
  let temporaryDirectory: string | undefined

  afterEach(async () => {
    if (temporaryDirectory) {
      await rm(temporaryDirectory, { recursive: true, force: true })
      temporaryDirectory = undefined
    }
  })

  const createFile = async (content: Uint8Array, name = 'report.pdf'): Promise<string> => {
    temporaryDirectory = await mkdtemp(join(tmpdir(), 'open-science-preview-resource-'))
    const filePath = join(temporaryDirectory, name)

    await writeFile(filePath, content)
    return filePath
  }

  const observe = async (path: string): Promise<FileObservation> =>
    observeFile(await stat(path, { bigint: true }))

  const crc32 = (bytes: Buffer): number => {
    let crc = 0xffffffff
    for (const byte of bytes) {
      crc ^= byte
      for (let bit = 0; bit < 8; bit += 1) {
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
      }
    }
    return (crc ^ 0xffffffff) >>> 0
  }

  const pngChunk = (type: string, data: Buffer): Buffer => {
    const typeBytes = Buffer.from(type, 'ascii')
    const chunk = Buffer.alloc(12 + data.byteLength)
    chunk.writeUInt32BE(data.byteLength, 0)
    typeBytes.copy(chunk, 4)
    data.copy(chunk, 8)
    chunk.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 8 + data.byteLength)
    return chunk
  }

  const createCompressedPng = (width: number, height: number): Buffer => {
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(width, 0)
    ihdr.writeUInt32BE(height, 4)
    ihdr.set([1, 0, 0, 0, 0], 8)
    const rowBytes = 1 + Math.ceil(width / 8)
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', deflateSync(Buffer.alloc(rowBytes * height))),
      pngChunk('IEND', Buffer.alloc(0))
    ])
  }

  it('protects open previews and admitted readers, and reserves files during retention', async () => {
    const path = await createFile(Buffer.from('film'), 'player.html')
    const owner = new ManagedPreviewResources({ resolvePath: async () => path })
    const request = { source: 'local' as const, path }
    const resource = await owner.acquire(1, request)
    const remove = vi.fn(async () => undefined)
    expect(await owner.withUnusedFiles([path], remove)).toBe(false)
    const reader = await owner.resolveProtocolResource(resource.id)
    if (!('fileHandle' in reader)) throw new Error('Expected pinned file reader')
    owner.release(1, { resourceId: resource.id })
    expect(await owner.withUnusedFiles([path], remove)).toBe(false)
    await reader.fileHandle.close()
    expect(
      await owner.withUnusedFiles([path], async () => {
        await expect(owner.acquire(2, request)).rejects.toThrow('being removed')
        await remove()
      })
    ).toBe(true)
    expect(remove).toHaveBeenCalledOnce()
    await expect(
      owner.withUnusedFiles([path], async () => {
        throw new Error('disk failure')
      })
    ).rejects.toThrow('disk failure')
    const next = await owner.acquire(2, request)
    owner.release(2, { resourceId: next.id })
  })

  const htmlNames = [['report #50%.html', 'report%20%2350%25.html']]
  // Windows reserves colon and treats backslash as a directory separator.
  if (process.platform !== 'win32') {
    htmlNames.push(['report:chapter\\preview.html', 'report%3Achapter%5Cpreview.html'])
  }
  it.each(htmlNames)('preserves HTML basename %s', async (name, encoded) => {
    const filePath = await createFile(Buffer.from('<h1>notes</h1>'), name)
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => 'encoded-html-resource'
    })

    const resource = await resources.acquire(17, {
      source: 'local',
      path: filePath,
      mimeType: 'text/html'
    })

    const { pathname } = new URL(resource.url)
    expect(pathname).toBe('/' + encoded)
    const protocolResource = await resources.resolveProtocolResource(resource.id, false, pathname)
    expect('fileHandle' in protocolResource).toBe(true)
    if (!('fileHandle' in protocolResource)) throw new Error('Expected a verified handle')
    await protocolResource.fileHandle.close()
  })

  it('registers the preview scheme for streaming and cross-scheme capability fetches', () => {
    expect(MANAGED_PREVIEW_SCHEME).toEqual({
      scheme: 'open-science-preview',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true
      }
    })
  })

  it('reads only the requested byte range from an owner-scoped resource', async () => {
    const filePath = await createFile(Buffer.from('0123456789'))
    const resolvePath = vi.fn().mockResolvedValue(filePath)
    const resources = new ManagedPreviewResources({
      resolvePath,
      createId: () => 'resource-1'
    })

    const resource = await resources.acquire(17, {
      source: 'local',
      path: filePath,
      mimeType: 'application/pdf'
    })

    expect(resource).toEqual({
      id: 'resource-1',
      url: 'open-science-preview://resource-1/report.pdf',
      size: 10,
      mimeType: 'application/pdf',
      version: expect.any(Number)
    })
    expect(resolvePath).toHaveBeenCalledWith('local', {
      source: 'local',
      path: filePath,
      mimeType: 'application/pdf'
    })
    await expect(
      resources.readRange(17, { resourceId: resource.id, begin: 2, end: 6 })
    ).resolves.toEqual({
      begin: 2,
      end: 6,
      total: 10,
      data: new Uint8Array(Buffer.from('2345'))
    })
  })

  it('streams unchanged high-resolution download bytes without admitting an inline raster', async () => {
    const png = createCompressedPng(5472, 3072)
    const filePath = await createFile(png, 'large.png')
    const resources = new ManagedPreviewResources({ resolvePath: async () => filePath })
    const source = { source: 'local' as const, path: filePath, mimeType: 'image/png' }
    await expect(resources.acquire(17, source)).rejects.toThrow(/16,000,000.*pixel/i)
    const download = await resources.acquire(17, { ...source, purpose: 'download' })
    expect(download).toMatchObject({ size: png.length, mimeType: 'application/octet-stream' })
    expect(download.width).toBeUndefined()
    const range = await resources.readRange(17, {
      resourceId: download.id,
      begin: 0,
      end: png.length
    })
    expect(range.data).toEqual(new Uint8Array(png))
    resources.release(17, { resourceId: download.id })
  })

  it.each([
    [9_456, 2_800],
    [9_496, 2_028],
    [4_000, 4_000],
    [8_000, 8_000]
  ])('previews a %i × %i scientific figure within the pixel budget', async (width, height) => {
    const png = createCompressedPng(width, height)
    const filePath = await createFile(png, 'figure.png')
    const resources = new ManagedPreviewResources({ resolvePath: async () => filePath })

    const resource = await resources.acquire(17, {
      source: 'local',
      path: filePath,
      mimeType: 'image/png',
      imagePreview: true
    })

    expect(resource).toMatchObject({ width, height, mimeType: 'image/png' })
    const preview = await resources.readRange(17, {
      resourceId: resource.id,
      begin: 0,
      end: resource.size
    })
    const metadata = await sharp(preview.data).metadata()
    expect(metadata.width * metadata.height).toBeLessThanOrEqual(16_000_000)
    expect(metadata.width / metadata.height).toBeCloseTo(width / height, 2)
    if (width * height <= 16_000_000) expect(preview.data).toEqual(new Uint8Array(png))
    expect(await readFile(filePath)).toEqual(png)
    const stream = await resources.resolveProtocolResource(resource.id)
    resources.release(17, { resourceId: resource.id })
    await expect(resources.resolveProtocolResource(resource.id)).rejects.toThrow(/not available/)
    if (!('fileHandle' in stream)) throw new Error('Expected pinned image bytes')
    const streamed = Buffer.alloc(resource.size)
    await readExactRange(stream.fileHandle, streamed, 0)
    expect(streamed).toEqual(Buffer.from(preview.data))
    await stream.fileHandle.close()
  })

  it('rejects an ordinary image preview above the decoded pixel budget before minting a URL', async () => {
    const filePath = await createFile(createCompressedPng(8_001, 8_000), 'large.png')
    const createId = vi.fn(() => 'unsafe-image-resource')
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId
    })

    await expect(
      resources.acquire(17, {
        source: 'local',
        path: filePath,
        mimeType: 'image/png',
        imagePreview: true
      })
    ).rejects.toThrow(/64,000,000.*pixel/i)
    expect(createId).not.toHaveBeenCalled()
  })

  it.each([
    [9_456, 2_800, true],
    [8_000, 8_000, true],
    [8_001, 8_000, false]
  ])(
    'applies the preview budget to a managed %i × %i artifact',
    async (width, height, admitted) => {
      const png = createCompressedPng(width, height)
      const close = vi.fn().mockResolvedValue(undefined)
      const createId = vi.fn(() => 'figure-resource')
      const lease = {
        path: '/managed/figure.png',
        size: png.length,
        versionToken: 1,
        snapshot: { dev: 1n, ino: 2n, size: BigInt(png.length), mtimeNs: 3n },
        readRange: vi.fn(async (begin: number, end: number) => png.subarray(begin, end)),
        verifyUnchanged: vi.fn().mockResolvedValue(undefined),
        close
      }
      const resources = new ManagedPreviewResources({
        resolvePath: vi.fn(),
        openLatestManagedFile: vi.fn().mockResolvedValue(lease),
        createId
      })
      const pending = resources.acquire(17, {
        source: 'artifact',
        projectId: 'project-1',
        fileId: 'figure-1',
        imagePreview: true
      })

      if (admitted) {
        const resource = await pending
        expect(resource).toMatchObject({ width, height, mimeType: 'image/png' })
        const response = await resources.resolveProtocolResource(resource.id)
        resources.release(17, { resourceId: resource.id })
        expect(close).not.toHaveBeenCalled()
        if (!('fileHandle' in response)) throw new Error('Expected pinned preview')
        const bytes = Buffer.alloc(resource.size)
        await readExactRange(response.fileHandle, bytes, 0)
        const metadata = await sharp(bytes).metadata()
        expect(metadata.width * metadata.height).toBeLessThanOrEqual(16_000_000)
        await response.fileHandle.close()
        await expect(response.fileHandle.read(Buffer.alloc(1), 0, 1, 0)).rejects.toThrow(/closed/)
      } else {
        await expect(pending).rejects.toThrow(/64,000,000.*pixel/i)
        expect(createId).not.toHaveBeenCalled()
      }
      expect(close).toHaveBeenCalledOnce()
    }
  )

  it('keeps raw acquisition at 16 MP', async () => {
    const filePath = await createFile(createCompressedPng(9_456, 2_800), 'figure.png')
    const resources = new ManagedPreviewResources({ resolvePath: async () => filePath })
    await expect(resources.acquire(17, { source: 'local', path: filePath })).rejects.toThrow(
      /16,000,000/
    )
  })

  it('orients a large JPEG while retaining original geometry for image annotations', async () => {
    const jpeg = await sharp({
      create: { width: 4000, height: 5000, channels: 3, background: '#ff0000' }
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer()
    const path = await createFile(jpeg, 'portrait.jpg')
    const resources = new ManagedPreviewResources({ resolvePath: async () => path })
    const resource = await resources.acquire(17, { source: 'local', path, imagePreview: true })
    try {
      expect(resource).toMatchObject({ width: 5000, height: 4000, mimeType: 'image/png' })
      const preview = await resources.readRange(17, {
        resourceId: resource.id,
        begin: 0,
        end: resource.size
      })
      const result = await sharp(preview.data).metadata()
      expect(result.width * result.height).toBeLessThanOrEqual(16_000_000)
      expect(result.width / result.height).toBeCloseTo(1.25, 2)
      expect(result.orientation).toBeUndefined()
      expect(await readFile(path)).toEqual(jpeg)
    } finally {
      resources.releaseOwner(17)
    }
  })

  it.each(['png', 'webp'] as const)(
    'orients the %s preview and preserves the original file',
    async (format) => {
      const width = 880
      const height = 640
      const source = await sharp(randomBytes(width * height * 3), {
        raw: { width, height, channels: 3 }
      })
        .withMetadata({ orientation: 6 })
        .toFormat(format, { lossless: true })
        .toBuffer()
      // For WebP this places the EXIF chunk after the first 1 MiB.
      expect(source.length).toBeGreaterThan(1024 * 1024)
      const path = await createFile(source, `portrait.${format}`)
      const resources = new ManagedPreviewResources({ resolvePath: async () => path })
      try {
        const resource = await resources.acquire(17, { source: 'local', path, imagePreview: true })
        expect(resource).toMatchObject({
          width: height,
          height: width,
          mimeType: 'image/png'
        })
        const preview = await resources.readRange(17, {
          resourceId: resource.id,
          begin: 0,
          end: 33
        })
        expect(readRasterImageDimensions(Buffer.from(preview.data), 'image/png')).toEqual({
          width: height,
          height: width
        })
        expect(await readFile(path)).toEqual(source)
      } finally {
        resources.releaseOwner(17)
      }
    }
  )

  it('previews a source above 50 MiB within the image generation byte budget', async () => {
    const filePath = await createFile(createCompressedPng(6_000, 3_000), 'figure.png')
    await truncate(filePath, 55 * 1024 * 1024)
    const resources = new ManagedPreviewResources({ resolvePath: async () => filePath })
    try {
      const resource = await resources.acquire(17, {
        source: 'local',
        path: filePath,
        imagePreview: true
      })
      expect(resource).toMatchObject({ width: 6_000, height: 3_000, mimeType: 'image/png' })
      const preview = await resources.readRange(17, {
        resourceId: resource.id,
        begin: 0,
        end: 33
      })
      const dimensions = readRasterImageDimensions(Buffer.from(preview.data), 'image/png')!
      expect(dimensions.width * dimensions.height).toBeLessThanOrEqual(16_000_000)
    } finally {
      resources.releaseOwner(17)
    }
  })

  it('rejects a large compressed source before reading its full body', async () => {
    const filePath = await createFile(createCompressedPng(9_456, 2_800), 'figure.png')
    await truncate(filePath, 64 * 1024 * 1024 + 1)
    const resources = new ManagedPreviewResources({ resolvePath: async () => filePath })
    await expect(
      resources.acquire(17, { source: 'local', path: filePath, imagePreview: true })
    ).rejects.toThrow(/64 MiB/)
  })

  it('closes a managed source lease when decoding a large malformed image fails', async () => {
    const png = createCompressedPng(9_456, 2_800).subarray(0, 33)
    const close = vi.fn().mockResolvedValue(undefined)
    const resources = new ManagedPreviewResources({
      resolvePath: vi.fn(),
      openLatestManagedFile: vi.fn().mockResolvedValue({
        path: '/managed/broken.png',
        size: png.length,
        versionToken: 1,
        snapshot: { dev: 1n, ino: 2n, size: BigInt(png.length), mtimeNs: 3n },
        readRange: async (begin: number, end: number) => png.subarray(begin, end),
        verifyUnchanged: vi.fn(),
        close
      })
    })
    await expect(
      resources.acquire(17, {
        source: 'artifact',
        projectId: 'project-1',
        fileId: 'figure-1',
        imagePreview: true
      })
    ).rejects.toThrow(/could not be decoded or resized/)
    expect(close).toHaveBeenCalledOnce()
  })

  it.each([undefined, '', 'fingerprint', 'A'.repeat(64), 123, 'a'.repeat(64)])(
    'returns only a valid trusted Literature checksum (%s), without reading content',
    async (checksum) => {
      const lease = {
        path: '/managed/paper.pdf',
        size: 100,
        versionToken: 1,
        checksum,
        snapshot: { dev: 1n, ino: 2n, size: 100n, mtimeNs: 3n },
        read: vi.fn(),
        readRange: vi.fn(),
        verifyUnchanged: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined)
      }
      const resources = new ManagedPreviewResources({
        resolvePath: vi.fn(),
        openLiterature: async () => lease
      } as never)
      const resource = await resources.acquire(17, {
        source: 'literature',
        path: 'literature-attachment-version:one',
        sourceChecksum: 'f'.repeat(64)
      } as never)
      expect(resource.sourceChecksum).toBe(checksum === 'a'.repeat(64) ? checksum : undefined)
      expect(resource.size).toBe(100)
      expect(lease.read).not.toHaveBeenCalled()
      expect(lease.readRange).not.toHaveBeenCalled()
      await expect(
        resources.readRange(18, { resourceId: resource.id, begin: 0, end: 1 })
      ).rejects.toThrow()
      await resources.release(17, { resourceId: resource.id })
      expect(lease.close).toHaveBeenCalledOnce()
    }
  )

  it('opens a staged edit through its in-memory lease and rejects it when unconfigured', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    const lease = {
      path: '/staged/deck.pptx',
      size: 64,
      versionToken: 1,
      snapshot: { dev: 1n, ino: 2n, size: 64n, mtimeNs: 3n },
      read: vi.fn(),
      readRange: vi.fn(),
      verifyUnchanged: vi.fn(),
      close
    }
    const openStagedEdit = vi.fn().mockResolvedValue(lease)
    const resources = new ManagedPreviewResources({
      resolvePath: vi.fn(),
      openStagedEdit,
      createId: () => 'staged-resource'
    } as never)
    const resource = await resources.acquire(17, {
      source: 'staged-edit',
      path: 'session-1:3'
    } as never)

    expect(openStagedEdit).toHaveBeenCalledWith('session-1:3')
    expect(resource.size).toBe(64)
    await resources.release(17, { resourceId: resource.id })
    expect(close).toHaveBeenCalledOnce()

    await expect(
      new ManagedPreviewResources({ resolvePath: vi.fn() } as never).acquire(17, {
        source: 'staged-edit',
        path: 'session-1:3'
      } as never)
    ).rejects.toThrow(/not configured/)
  })

  it.each([
    ['upload', 'upload-v2'],
    ['upload', undefined],
    ['artifact', 'artifact-v2'],
    ['artifact', undefined]
  ] as const)(
    'reads a logical %s version %s through its trusted lease and closes it on release',
    async (source, versionId) => {
      const filePath = await createFile(Buffer.from('path replacement'))
      const trustedBytes = Buffer.from('verified inode')
      const close = vi.fn().mockResolvedValue(undefined)
      const openManagedFileVersion = vi.fn().mockResolvedValue({
        path: '/managed/verified.pdf',
        version: { checksum: 'a'.repeat(64) },
        size: trustedBytes.byteLength,
        versionToken: 42,
        snapshot: { dev: 1n, ino: 2n, size: BigInt(trustedBytes.byteLength), mtimeNs: 3n },
        read: vi.fn(),
        readRange: vi.fn(async (begin: number, end: number) => trustedBytes.subarray(begin, end)),
        copyTo: vi.fn(),
        verifyUnchanged: vi.fn().mockResolvedValue(undefined),
        close
      })
      const resolvePath = vi.fn().mockResolvedValue(filePath)
      const openLatestManagedFile = openManagedFileVersion
      const resources = new ManagedPreviewResources({
        resolvePath,
        openManagedFileVersion,
        openLatestManagedFile,
        createId: () => 'trusted-resource'
      } as never)

      const resource = await resources.acquire(17, {
        source,
        projectId: 'project-1',
        fileId: 'upload-1',
        imagePreview: true,
        imageGenerationSessionId: 'session-1',
        ...(versionId ? { versionId } : {})
      })
      expect(resource.sourceChecksum).toBe('a'.repeat(64))

      await expect(
        resources.readRange(17, { resourceId: resource.id, begin: 0, end: trustedBytes.byteLength })
      ).resolves.toEqual({
        begin: 0,
        end: trustedBytes.byteLength,
        total: trustedBytes.byteLength,
        data: new Uint8Array(trustedBytes)
      })
      expect(openManagedFileVersion).toHaveBeenCalledWith(source, {
        projectId: 'project-1',
        fileId: 'upload-1',
        ...(versionId ? { versionId } : {}),
        ...(source === 'artifact' && versionId ? { imageGenerationSessionId: 'session-1' } : {})
      })
      expect(resolvePath).not.toHaveBeenCalled()

      resources.release(17, { resourceId: resource.id })
      expect(close).toHaveBeenCalledOnce()
    }
  )

  it('keeps trusted text/html MIME metadata for extension-mismatched managed versions', async () => {
    const trustedBytes = Buffer.from('<!doctype html><p>report</p>')
    const resources = new ManagedPreviewResources({
      resolvePath: vi.fn(),
      openManagedFileVersion: vi.fn().mockResolvedValue({
        path: '/managed/report.pdf',
        size: trustedBytes.byteLength,
        versionToken: 1,
        snapshot: { dev: 1n, ino: 2n, size: BigInt(trustedBytes.byteLength), mtimeNs: 3n },
        read: vi.fn(),
        readRange: vi.fn(async (begin: number, end: number) => trustedBytes.subarray(begin, end)),
        verifyUnchanged: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined)
      })
    })

    const resource = await resources.acquire(17, {
      source: 'artifact',
      projectId: 'project-1',
      fileId: 'artifact-1',
      versionId: 'version-1',
      mimeType: 'text/html; charset=UTF-8'
    })

    expect(resource.mimeType).toBe('text/html; charset=utf-8')
  })

  it('keeps extension precedence for untrusted path-backed MIME metadata', async () => {
    const filePath = await createFile(Buffer.from('not html'), 'report.pdf')
    const resources = new ManagedPreviewResources({ resolvePath: async () => filePath })

    const resource = await resources.acquire(17, {
      source: 'local',
      path: filePath,
      mimeType: 'text/html'
    })

    expect(resource.mimeType).toBe('application/pdf')
  })

  it.each(['release', 'owner teardown', 'read failure'])(
    'keeps admitted protocol and IPC reads alive through %s, while rejecting new reads',
    async (reason) => {
      let finishRead!: () => void
      const pending = new Promise<void>((resolve) => {
        finishRead = resolve
      })
      let closed = false
      const close = vi.fn(async () => {
        closed = true
      })
      const resources = new ManagedPreviewResources({
        resolvePath: vi.fn(),
        openLatestManagedFile: vi.fn().mockResolvedValue({
          path: '/managed/pinned.txt',
          size: 1,
          versionToken: 1,
          snapshot: { dev: 1n, ino: 2n, size: 1n, mtimeNs: 1n },
          read: vi.fn(),
          readRange: async () => {
            await pending
            if (closed) throw new Error('Version file read lease is closed.')
            if (reason === 'read failure') throw new Error('read failed')
            return new Uint8Array([65])
          },
          verifyUnchanged: vi.fn(),
          close
        })
      })
      const resource = await resources.acquire(17, {
        source: 'upload',
        projectId: 'project-1',
        fileId: 'file-1'
      })
      const protocol = await resources.resolveProtocolResource(resource.id)
      if (!('fileHandle' in protocol)) throw new Error('Expected a pinned protocol lease')
      const range = { resourceId: resource.id, begin: 0, end: 1 }
      const reading = resources.readRange(17, range)
      const result =
        reason === 'read failure'
          ? expect(reading).rejects.toThrow('read failed')
          : expect(reading).resolves.toMatchObject({ data: new Uint8Array([65]) })

      if (reason === 'owner teardown') resources.releaseOwner(17)
      else resources.release(17, { resourceId: resource.id })
      await expect(resources.resolveProtocolResource(resource.id)).rejects.toThrow('not available')
      await expect(resources.readRange(17, range)).rejects.toThrow('not available')
      expect(close).not.toHaveBeenCalled()
      finishRead()
      await result
      expect(close).not.toHaveBeenCalled()
      await protocol.fileHandle.close()
      await protocol.fileHandle.close()
      expect(close).toHaveBeenCalledOnce()
    }
  )

  it('waits for a logical managed version that is still being published', async () => {
    const trustedBytes = Buffer.from('published after preview request')
    const publicationPending = Object.assign(new Error('Managed file has no published version.'), {
      code: 'VERSION_NOT_FOUND'
    })
    const openManagedFileVersion = vi
      .fn()
      .mockRejectedValueOnce(publicationPending)
      .mockResolvedValue({
        path: '/managed/published.pdf',
        size: trustedBytes.byteLength,
        versionToken: 42,
        snapshot: { dev: 1n, ino: 2n, size: BigInt(trustedBytes.byteLength), mtimeNs: 3n },
        read: vi.fn(),
        readRange: vi.fn(async (begin: number, end: number) => trustedBytes.subarray(begin, end)),
        copyTo: vi.fn(),
        verifyUnchanged: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined)
      })
    const resources = new ManagedPreviewResources({
      resolvePath: vi.fn(),
      openManagedFileVersion,
      createId: () => 'published-resource'
    } as never)

    await expect(
      resources.acquire(17, {
        source: 'artifact',
        projectId: 'project-1',
        fileId: 'artifact-1',
        versionId: 'artifact-v1'
      })
    ).resolves.toMatchObject({ id: 'published-resource' })
    expect(openManagedFileVersion).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['notebook-input', 'notebook-input-preview:%5B%22project-1%22%5D', 'openNotebookInput'],
    [
      'compute-output',
      'compute-output:v1:project/session/hpc/job/featured/output.txt',
      'openComputeOutput'
    ]
  ] as const)('keeps the %s lease open for capability reads', async (source, path, acquire) => {
    const trustedBytes = Buffer.from('staged through a live lease')
    const close = vi.fn().mockResolvedValue(undefined)
    const openLease = vi.fn().mockResolvedValue({
      path: '/managed/source-must-not-escape.txt',
      size: trustedBytes.byteLength,
      versionToken: 84,
      snapshot: { dev: 4n, ino: 5n, size: BigInt(trustedBytes.byteLength), mtimeNs: 6n },
      read: vi.fn(),
      readRange: vi.fn(async (begin: number, end: number) => trustedBytes.subarray(begin, end)),
      verifyUnchanged: vi.fn().mockResolvedValue(undefined),
      close
    })
    const resolvePath = vi.fn().mockRejectedValue(new Error('path resolver must not run'))
    const resources = new ManagedPreviewResources({
      resolvePath,
      [acquire]: openLease,
      createId: () => 'scoped-resource'
    } as never)

    const resource = await resources.acquire(17, { source, path })
    await expect(
      resources.readRange(17, { resourceId: resource.id, begin: 0, end: trustedBytes.byteLength })
    ).resolves.toEqual({
      begin: 0,
      end: trustedBytes.byteLength,
      total: trustedBytes.byteLength,
      data: new Uint8Array(trustedBytes)
    })
    expect(openLease).toHaveBeenCalledWith({ source, path })
    expect(resolvePath).not.toHaveBeenCalled()
    await resources.release(17, { resourceId: resource.id })
    expect(close).toHaveBeenCalledOnce()
  })

  it.each(['artifact', 'upload'] as const)(
    'rejects a path-only %s preview instead of resolving its original path',
    async (source) => {
      const resolvePath = vi.fn()
      const resources = new ManagedPreviewResources({ resolvePath })

      await expect(
        resources.acquire(17, { source, path: '/managed/stale.pdf' } as never)
      ).rejects.toThrow(/logical identity/i)
      expect(resolvePath).not.toHaveBeenCalled()
    }
  )

  it('closes the temporary trusted lease used for Office admission inspection', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    const openLatestManagedFile = vi.fn().mockResolvedValue({
      path: '/managed/report.xlsx',
      size: 6,
      versionToken: 42,
      snapshot: { dev: 1n, ino: 2n, size: 6n, mtimeNs: 3n },
      read: vi.fn(),
      readRange: vi.fn(),
      copyTo: vi.fn(),
      verifyUnchanged: vi.fn(),
      close
    })
    const resources = new ManagedPreviewResources({
      resolvePath: vi.fn(),
      openLatestManagedFile
    } as never)

    await expect(
      resources.inspect({
        source: 'artifact',
        projectId: 'project-1',
        fileId: 'artifact-1'
      })
    ).resolves.toEqual({ size: 6, version: 42, dev: 1n, ino: 2n, mtimeNs: 3n })
    expect(openLatestManagedFile).toHaveBeenCalledWith('artifact', {
      projectId: 'project-1',
      fileId: 'artifact-1'
    })
    expect(close).toHaveBeenCalledOnce()
  })

  it('attaches header-probed pixel dimensions when acquiring an image', async () => {
    // Minimal PNG: signature + IHDR length/type + 640x400 dimensions.
    const png = Buffer.alloc(33)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0)
    png.writeUInt32BE(13, 8)
    png.write('IHDR', 12, 'ascii')
    png.writeUInt32BE(640, 16)
    png.writeUInt32BE(400, 20)
    const filePath = await createFile(png, 'plot.png')
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => 'resource-1'
    })

    const resource = await resources.acquire(17, { source: 'local', path: filePath })

    expect(resource).toMatchObject({
      mimeType: 'image/png',
      width: 640,
      height: 400
    })
  })

  it('rejects forged image content whose header cannot be parsed', async () => {
    const filePath = await createFile(Buffer.from('definitely not an image'), 'forged.png')
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => 'resource-1'
    })

    // The shared raster safety path fails closed for pixel-limited types: an unparseable header
    // rejects the acquire rather than minting a dimension-less resource.
    await expect(resources.acquire(17, { source: 'local', path: filePath })).rejects.toThrow(
      /dimensions/i
    )
  })

  it('skips the header probe for image formats the parser does not support', async () => {
    // PNG magic behind an .svg name: SVG/TIFF/AVIF acquires must not pay for a probe that the
    // parser cannot serve anyway.
    const png = Buffer.alloc(33)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0)
    png.writeUInt32BE(13, 8)
    png.write('IHDR', 12, 'ascii')
    png.writeUInt32BE(640, 16)
    png.writeUInt32BE(400, 20)
    const filePath = await createFile(png, 'vector.svg')
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => 'resource-1'
    })

    const resource = await resources.acquire(17, { source: 'local', path: filePath })

    expect(resource.mimeType).toBe('image/svg+xml')
    expect(resource.width).toBeUndefined()
    expect(resource.height).toBeUndefined()
  })

  it('inspects authoritative metadata without minting a resource capability', async () => {
    const filePath = await createFile(Buffer.from('office'))
    const createId = vi.fn(() => 'resource-1')
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId
    })

    const snapshot = await resources.inspect({ source: 'local', path: filePath })

    expect(snapshot).toMatchObject({
      size: 6,
      version: expect.any(Number)
    })
    expect(typeof snapshot.dev).toBe('bigint')
    expect(typeof snapshot.ino).toBe('bigint')
    expect(typeof snapshot.mtimeNs).toBe('bigint')
    expect(createId).not.toHaveBeenCalled()
  })

  it('enforces a caller-owned limit again before minting a capability', async () => {
    const filePath = await createFile(Buffer.from('01234567890'))
    const createId = vi.fn(() => 'resource-1')
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId
    })
    const request = { source: 'local' as const, path: filePath }
    const snapshot = await resources.inspect(request)

    await expect(resources.acquire(17, request, { snapshot, maxBytes: 10 })).rejects.toMatchObject({
      code: 'FILE_TOO_LARGE',
      size: 11,
      limit: 10
    })
    expect(createId).not.toHaveBeenCalled()
  })

  it('rejects a file that changed after its admission snapshot', async () => {
    const filePath = await createFile(Buffer.from('before'))
    const createId = vi.fn(() => 'resource-1')
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId
    })
    const request = { source: 'local' as const, path: filePath }
    const snapshot = await resources.inspect(request)
    await writeFile(filePath, Buffer.from('changed-size'))

    await expect(
      resources.acquire(17, request, { snapshot, maxBytes: 40 * 1024 * 1024 })
    ).rejects.toThrow(/changed/i)
    expect(createId).not.toHaveBeenCalled()
  })

  it('rejects a different inode with the same admitted size and timestamp', async () => {
    const filePath = await createFile(Buffer.from('before'))
    const replacementPath = join(temporaryDirectory!, 'replacement.pdf')
    await writeFile(replacementPath, Buffer.from('after!'))
    const fixedTimestamp = new Date('2024-01-01T00:00:00.000Z')
    await Promise.all([
      utimes(filePath, fixedTimestamp, fixedTimestamp),
      utimes(replacementPath, fixedTimestamp, fixedTimestamp)
    ])
    const resolvePath = vi
      .fn()
      .mockResolvedValueOnce(filePath)
      .mockResolvedValueOnce(replacementPath)
    const createId = vi.fn(() => 'resource-1')
    const resources = new ManagedPreviewResources({ resolvePath, createId })
    const request = { source: 'local' as const, path: filePath }
    const snapshot = await resources.inspect(request)

    await expect(
      resources.acquire(17, request, { snapshot, maxBytes: 40 * 1024 * 1024 })
    ).rejects.toThrow(/changed/i)
    expect(createId).not.toHaveBeenCalled()
  })

  it('revokes a capability when the file changes before protocol streaming', async () => {
    const filePath = await createFile(Buffer.from('before'))
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => 'resource-1'
    })
    const request = { source: 'local' as const, path: filePath }
    const snapshot = await resources.inspect(request)
    const resource = await resources.acquire(17, request, {
      snapshot,
      maxBytes: 40 * 1024 * 1024
    })
    await writeFile(filePath, Buffer.from('changed-size'))

    await expect(resources.resolveProtocolResource(resource.id)).rejects.toThrow(/changed/i)
    expect(() => resources.release(17, { resourceId: resource.id })).not.toThrow()
  })

  it('opens strict Office resources by stable file handle instead of returning a mutable path', async () => {
    const filePath = await createFile(Buffer.from('office'))
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => 'resource-1'
    })
    const request = { source: 'local' as const, path: filePath }
    const snapshot = await resources.inspect(request)
    const resource = await resources.acquire(17, request, { snapshot, maxBytes: 6 })

    const protocolResource = await resources.resolveProtocolResource(resource.id)

    expect(protocolResource).toMatchObject({
      size: 6,
      mimeType: 'application/pdf',
      verifyUnchanged: expect.any(Function)
    })
    expect('fileHandle' in protocolResource).toBe(true)
    expect('filePath' in protocolResource).toBe(false)
    if ('fileHandle' in protocolResource) await protocolResource.fileHandle.close()
  })

  it.each([
    ['report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['slides.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation']
  ])('mints a strict capability for trusted resolved Office path %s', async (name, mimeType) => {
    const filePath = await createFile(Buffer.from('native-office'), name)
    const resolvePath = vi.fn().mockRejectedValue(new Error('must not resolve twice'))
    const resources = new ManagedPreviewResources({
      resolvePath,
      createId: () => 'reviewer-resource'
    })

    const resource = await resources.acquireResolvedFile(
      17,
      {
        path: filePath,
        mimeType,
        verifiedObservation: await observe(filePath),
        verifiedChecksum: 'verified-checksum'
      },
      100
    )
    const protocolResource = await resources.resolveProtocolResource(resource.id)

    expect(resolvePath).not.toHaveBeenCalled()
    expect(resource).toMatchObject({ mimeType, size: 13 })
    expect(protocolResource).toMatchObject({ mimeType, size: 13 })
    expect('fileHandle' in protocolResource).toBe(true)
    if ('fileHandle' in protocolResource) await protocolResource.fileHandle.close()
  })

  it('rejects a resolved file swapped after verification before capability acquisition', async () => {
    const filePath = await createFile(Buffer.from('trusted-native'), 'report.docx')
    const verifiedObservation = await observe(filePath)
    const replacementPath = join(temporaryDirectory!, 'replacement.docx')
    await writeFile(replacementPath, Buffer.from('hostile-bytes!'))
    await rename(replacementPath, filePath)
    const createId = vi.fn(() => 'must-not-mint')
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId
    })

    await expect(
      resources.acquireResolvedFile(
        17,
        {
          path: filePath,
          verifiedObservation,
          verifiedChecksum: 'trusted-checksum'
        },
        100
      )
    ).rejects.toMatchObject({ name: 'FileObservationMismatchError' })
    expect(createId).not.toHaveBeenCalled()
  })

  it.each(['protocol', 'IPC'])(
    'never serves replacement bytes swapped after Reviewer capability admission through %s',
    async (transport) => {
      const filePath = await createFile(Buffer.from('trusted-office'), 'report.docx')
      const verifiedObservation = await observe(filePath)
      const resources = new ManagedPreviewResources({
        resolvePath: async () => filePath,
        createId: () => 'verified-capability'
      })
      const resource = await resources.acquireResolvedFile(
        17,
        {
          path: filePath,
          verifiedObservation,
          verifiedChecksum: 'trusted-checksum'
        },
        100
      )
      const replacementPath = join(temporaryDirectory!, 'replacement-after-admission.docx')
      await writeFile(replacementPath, Buffer.from('hostile-office'))
      await rename(replacementPath, filePath)

      await expect(
        transport === 'protocol'
          ? resources.resolveProtocolResource(resource.id)
          : resources.readRange(17, { resourceId: resource.id, begin: 0, end: 4 })
      ).rejects.toMatchObject({
        name: 'FileObservationMismatchError'
      })
      await expect(resources.resolveProtocolResource(resource.id)).rejects.toThrow(/not available/i)
    }
  )

  it('rejects oversized ranges and access from another owner', async () => {
    const filePath = await createFile(new Uint8Array(2 * 1024 * 1024))
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => 'resource-1'
    })
    const resource = await resources.acquire(17, { source: 'local', path: filePath })

    expect(resource.mimeType).toBe('application/pdf')

    await expect(
      resources.readRange(17, {
        resourceId: resource.id,
        begin: 0,
        end: 1024 * 1024 + 1
      })
    ).rejects.toThrow(/range exceeds/i)
    await expect(
      resources.readRange(18, { resourceId: resource.id, begin: 0, end: 1 })
    ).rejects.toThrow(/not available/i)
  })

  it('invalidates released resources and all resources owned by a closed window', async () => {
    const filePath = await createFile(Buffer.from('preview'))
    let nextId = 0
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => `resource-${++nextId}`
    })
    const first = await resources.acquire(17, { source: 'local', path: filePath })
    const second = await resources.acquire(17, { source: 'local', path: filePath })

    resources.release(17, { resourceId: first.id })
    await expect(
      resources.readRange(17, { resourceId: first.id, begin: 0, end: 1 })
    ).rejects.toThrow(/not available/i)

    resources.releaseOwner(17)
    await expect(
      resources.readRange(17, { resourceId: second.id, begin: 0, end: 1 })
    ).rejects.toThrow(/not available/i)
  })

  it('acquires files larger than the former whole-file preview limits', async () => {
    const filePath = await createFile(new Uint8Array())
    const fileSize = 128 * 1024 * 1024
    await truncate(filePath, fileSize)
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => 'large-resource'
    })

    const resource = await resources.acquire(17, { source: 'local', path: filePath })
    const tail = await resources.readRange(17, {
      resourceId: resource.id,
      begin: fileSize - 1,
      end: fileSize
    })

    expect(resource.size).toBe(fileSize)
    expect(tail.data).toHaveLength(1)
  })

  it('uses stored package attachment MIME metadata even when the renderer suggests a different type', async () => {
    const content = Buffer.from('Plain attachment data')
    const resolvePath = vi.fn().mockRejectedValue(new Error('The package lease must be used.'))
    const close = vi.fn().mockResolvedValue(undefined)
    const resources = new ManagedPreviewResources({
      resolvePath,
      openPackageAttachment: vi.fn().mockResolvedValue({
        path: '/managed/extensionless',
        size: content.length,
        versionToken: 1,
        snapshot: { dev: 1n, ino: 2n, size: BigInt(content.length), mtimeNs: 3n },
        mimeType: 'text/plain',
        read: vi.fn(),
        readRange: async (start: number, end: number) => content.subarray(start, end),
        verifyUnchanged: async () => {},
        close
      })
    })
    const resource = await resources.acquire(17, {
      source: 'packageAttachment',
      projectId: 'project',
      sessionId: 'session',
      path: `att_note:${'a'.repeat(64)}`,
      mimeType: 'text/html'
    })
    expect(resource.mimeType).toBe('text/plain')
    expect(resolvePath).not.toHaveBeenCalled()
    resources.release(17, { resourceId: resource.id })
    expect(close).toHaveBeenCalledOnce()
  })

  it('normalizes trusted MIME metadata for files without an extension', async () => {
    const filePath = await createFile(Buffer.from('<script></script>'), 'generated-report')
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => 'html-resource'
    })

    const resource = await resources.acquire(17, {
      source: 'local',
      path: filePath,
      mimeType: ' Text/HTML; Charset=UTF-8 '
    })

    expect(resource.mimeType).toBe('text/html; charset=utf-8')
  })

  it.each(['chart.tif', 'chart.tiff'])(
    'infers image/tiff for %s preview resources',
    async (name) => {
      const filePath = await createFile(Buffer.from('tiff-bytes'), name)
      const resources = new ManagedPreviewResources({
        resolvePath: async () => filePath,
        createId: () => 'tiff-resource'
      })

      const resource = await resources.acquire(17, { source: 'local', path: filePath })

      expect(resource.mimeType).toBe('image/tiff')
    }
  )

  it('treats a second release for the same owner as a silent no-op', async () => {
    const filePath = await createFile(Buffer.from('silent-release'))
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => 'resource-1'
    })
    const resource = await resources.acquire(17, { source: 'local', path: filePath })

    resources.release(17, { resourceId: resource.id })
    expect(() => resources.release(17, { resourceId: resource.id })).not.toThrow()

    // Releasing from another owner for a tombstoned id must still throw — only the same
    // owner that produced the tombstone gets the silent idempotence.
    expect(() => resources.release(99, { resourceId: resource.id })).toThrow(/not available/i)
  })

  it('rejects a release attempt against a live resource owned by a different renderer', async () => {
    const filePath = await createFile(Buffer.from('owner-mismatch'))
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => 'resource-1'
    })
    const resource = await resources.acquire(17, { source: 'local', path: filePath })

    expect(() => resources.release(99, { resourceId: resource.id })).toThrow(/not available/i)
  })

  it('rejects a release of an unknown resource id from a never-seen owner', async () => {
    const filePath = await createFile(Buffer.from('unknown-id'))
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => 'resource-1'
    })

    expect(() => resources.release(42, { resourceId: 'never-minted' })).toThrow(/not available/i)
  })

  it('releaseOwner handles owners with no resources or tombstones as a no-op', async () => {
    const filePath = await createFile(Buffer.from('noop-owner'))
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => 'resource-1'
    })

    expect(() => resources.releaseOwner(555)).not.toThrow()
  })

  it('releaseOwner also clears tombstone entries for the matching owner', async () => {
    const filePath = await createFile(Buffer.from('tombstone-cleanup'))
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => 'resource-1'
    })

    const resource = await resources.acquire(17, { source: 'local', path: filePath })
    resources.release(17, { resourceId: resource.id })
    resources.releaseOwner(17)

    // After releaseOwner, even the same owner must observe the resource as gone, not tombstoned.
    expect(() => resources.release(17, { resourceId: resource.id })).toThrow(/not available/i)
  })

  it('mints concurrent acquisitions of the same path with distinct ids', async () => {
    const filePath = await createFile(Buffer.from('concurrent-acquire'))
    let nextId = 0
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => `resource-${++nextId}`
    })

    const [first, second, third] = await Promise.all([
      resources.acquire(17, { source: 'local', path: filePath }),
      resources.acquire(18, { source: 'local', path: filePath }),
      resources.acquire(17, { source: 'local', path: filePath })
    ])

    expect(new Set([first.id, second.id, third.id]).size).toBe(3)
    // Each id remains independently readable by its respective owner.
    await expect(
      resources.readRange(18, { resourceId: second.id, begin: 0, end: 1 })
    ).resolves.toMatchObject({ data: expect.any(Uint8Array) })
  })

  it('rejects readRange requests where the end is not strictly greater than the begin', async () => {
    const filePath = await createFile(Buffer.from('range-validation'))
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => 'resource-1'
    })
    const resource = await resources.acquire(17, { source: 'local', path: filePath })

    await expect(
      resources.readRange(17, { resourceId: resource.id, begin: 4, end: 4 })
    ).rejects.toThrow(/Invalid managed preview range/i)
    await expect(
      resources.readRange(17, { resourceId: resource.id, begin: 5, end: 3 })
    ).rejects.toThrow(/Invalid managed preview range/i)
  })

  it('rejects acquisitions against a resolved directory path', async () => {
    temporaryDirectory = await mkdtemp(join(tmpdir(), 'open-science-preview-dir-'))
    const resolvePath = vi.fn(async () => temporaryDirectory!)
    const resources = new ManagedPreviewResources({
      resolvePath,
      createId: () => 'resource-1'
    })

    await expect(resources.inspect({ source: 'local', path: temporaryDirectory! })).rejects.toThrow(
      /not a file/i
    )
    await expect(
      resources.acquire(17, { source: 'local', path: temporaryDirectory! })
    ).rejects.toThrow(/not a file/i)
    expect(resolvePath).toHaveBeenCalled()
  })

  it('propagates a resolvePath failure from acquire without minting a capability', async () => {
    const resolvePath = vi.fn().mockRejectedValue(new Error('permission denied'))
    const createId = vi.fn(() => 'resource-1')
    const resources = new ManagedPreviewResources({ resolvePath, createId })

    await expect(
      resources.acquire(17, { source: 'local', path: '/inaccessible.pdf' })
    ).rejects.toThrow(/permission denied/i)
    expect(createId).not.toHaveBeenCalled()
  })

  it('returns a verified handle for protocol streaming without a whole-file limit', async () => {
    const content = Buffer.from('verified-protocol')
    const filePath = await createFile(content)
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => 'uncapped-resource'
    })
    const resource = await resources.acquire(17, { source: 'local', path: filePath })

    const protocolResource = await resources.resolveProtocolResource(resource.id)

    expect('fileHandle' in protocolResource).toBe(true)
    if (!('fileHandle' in protocolResource)) throw new Error('Expected a verified handle')
    try {
      expect('filePath' in protocolResource).toBe(false)
      expect(protocolResource.mimeType).toBe('application/pdf')
      const bytes = Buffer.alloc(content.length)
      await readExactRange(protocolResource.fileHandle, bytes, 0)
      await protocolResource.verifyUnchanged()
      expect(bytes).toEqual(content)
    } finally {
      await protocolResource.fileHandle.close()
    }
  })

  it('rejects resolveProtocolResource for an unknown resource id', async () => {
    const filePath = await createFile(Buffer.from('protocol-missing'))
    const resources = new ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => 'resource-1'
    })

    await expect(resources.resolveProtocolResource('not-a-real-id')).rejects.toThrow(
      /not available/i
    )
  })

  it('fills a requested range across short filesystem reads', async () => {
    const source = Buffer.from('abcd')
    const read = vi.fn(
      async (buffer: Uint8Array, offset: number, length: number, position: number) => {
        const bytesRead = Math.min(2, length)
        buffer.set(source.subarray(position - 10, position - 10 + bytesRead), offset)
        return { bytesRead }
      }
    )
    const buffer = Buffer.alloc(4)

    await readExactRange({ read }, buffer, 10)

    expect(read).toHaveBeenCalledTimes(2)
    expect(buffer.toString()).toBe('abcd')
  })
})
