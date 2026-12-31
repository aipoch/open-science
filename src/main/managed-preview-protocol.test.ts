import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import {
  scenePlayerPolicy,
  scenePreviewHeader,
  serveBrowserApplication
} from './managed-preview-policy'
import type { LocalPreviewFile, ManagedPreviewResources } from './managed-preview-resources'
import {
  createManagedPreviewProtocolBridge,
  createManagedPreviewProtocolHandler,
  registerManagedPreviewProtocol
} from './managed-preview-protocol'

describe('managed preview protocol', () => {
  it('serves a prepared draft in the ordinary HTML sandbox until its owner releases it', async () => {
    const resolvePath = vi.fn()
    const resources = new (await import('./managed-preview-resources')).ManagedPreviewResources({
      resolvePath
    })
    const handle = createManagedPreviewProtocolHandler(resources, undefined, {
      isolatedDesktopOrigin: true
    })
    const frame = await resources.acquire(3, {
      source: 'html-draft-frame',
      path: 'draft.html',
      browserDocument: { html: '<h1>Course</h1>' }
    })
    const response = await handle(new Request(frame.url))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-security-policy')).toContain("connect-src 'none'")
    expect(response.headers.get('content-security-policy')).toContain("frame-src 'none'")
    expect(response.headers.get('content-security-policy')).toContain('sandbox allow-scripts')
    expect(response.headers.get('content-security-policy')).not.toContain('allow-same-origin')
    expect(response.headers.get('content-security-policy')).toContain(
      "style-src 'unsafe-inline' blob:"
    )
    expect(response.headers.get('content-security-policy')).toContain('font-src data: blob:')
    expect(response.headers.get('content-security-policy')).toContain("worker-src 'none'")
    expect(await response.text()).toContain('<h1>Course</h1>')
    expect(resolvePath).not.toHaveBeenCalled()
    expect((await handle(new Request(frame.url), true)).status).toBe(404)
    resources.releaseOwner(3)
    expect((await handle(new Request(frame.url))).status).toBe(404)
  })

  it('only serves a remote introduction frame for a verified session attachment', async () => {
    const close = vi.fn(async () => {})
    const verified = {
      path: '/managed/introduction.html',
      size: 120,
      close,
      checksum: 'a'.repeat(64)
    }
    const openPackageAttachment = vi
      .fn()
      .mockRejectedValueOnce(new Error('Session unavailable.'))
      .mockResolvedValueOnce({ ...verified, path: '/managed/report.html' })
      .mockResolvedValue(verified)
    const resources = new (await import('./managed-preview-resources')).ManagedPreviewResources({
      resolvePath: vi.fn(),
      openPackageAttachment
    })
    const request = {
      source: 'packageAttachment',
      projectId: 'p',
      sessionId: 's',
      path: `att_html:${verified.checksum}`,
      browserDocument: { html: '<p>Intro</p>' },
      introductionFrame: true
    } as const
    await expect(resources.acquire(3, request)).rejects.toThrow('Session unavailable.')
    await expect(resources.acquire(3, request)).rejects.toThrow()
    const frame = await resources.acquire(3, request)
    const draft = await resources.acquire(3, {
      source: 'html-draft-frame',
      projectId: 'p',
      sessionId: 's',
      path: 'draft.html',
      browserDocument: { html: '<p>Draft</p>' }
    })
    expect(frame.application?.id).toMatch(/^[a-f0-9]{64}$/)
    expect(draft.application?.id).toBeTruthy()
    expect(draft.application?.id).not.toBe(frame.application?.id)
    expect(openPackageAttachment).toHaveBeenLastCalledWith(request)
    expect(close).toHaveBeenCalledTimes(2)
    const handle = createManagedPreviewProtocolHandler(resources)
    const response = await handle(new Request(frame.url), true)
    expect(response.headers.get('content-security-policy')).toContain("frame-src 'none'")
    expect(response.headers.get('content-security-policy')).toContain('sandbox allow-scripts')
    expect(await response.text()).toContain('<p>Intro</p>')
    for (const [resource, origin] of [
      [frame, 'https://app.example.test'],
      [draft, 'open-science-preview://app-' + draft.application!.id]
    ] as const) {
      const result = await serveBrowserApplication(
        new Request(origin + '/introduction.html'),
        {
          origin,
          applicationId: resource.application!.id,
          resourceId: resource.id,
          introduction: Boolean(resource.application?.introduction)
        },
        (request) => handle(request, resource === frame)
      )
      expect(result.status).toBe(200)
      expect(result.headers.get('content-security-policy')).toBe(
        response.headers.get('content-security-policy')
      )
      expect(result.headers.get('connection-allowlist')).toBe('()')
      expect(result.headers.get('x-dns-prefetch-control')).toBe('off')
      expect(await result.text()).toContain(resource === frame ? '<p>Intro</p>' : '<p>Draft</p>')
    }
    resources.releaseOwner(3)
    expect((await handle(new Request(frame.url), true)).status).toBe(404)
  })

  it('streams oversized introductions as downloads without granting remote case access', async () => {
    const size = 8 * 1024 * 1024 + 1
    const close = vi.fn(async () => {})
    const verified = {
      path: '/managed/introduction.html',
      size,
      versionToken: 1,
      snapshot: { dev: 1n, ino: 2n, size: BigInt(size), mtimeNs: 3n },
      read: async (buffer: Uint8Array) => {
        buffer.set(Buffer.from('end'))
        return { bytesRead: 3 }
      },
      verifyUnchanged: async () => {},
      close
    }
    const resources = new (await import('./managed-preview-resources')).ManagedPreviewResources({
      resolvePath: vi.fn(),
      openPackageAttachment: vi
        .fn()
        .mockResolvedValueOnce({ ...verified, path: '/managed/private.txt' })
        .mockResolvedValue(verified),
      openCaseAttachment: vi.fn().mockResolvedValue(verified)
    })
    const request = {
      source: 'packageAttachment',
      projectId: 'p',
      sessionId: 's',
      path: 'att_note',
      purpose: 'download'
    } as const
    await expect(resources.acquire(3, request)).rejects.toThrow()
    const handle = createManagedPreviewProtocolHandler(resources)
    for (const source of [
      request,
      { source: 'caseAttachment', path: 'case', purpose: 'download' } as const
    ]) {
      const file = await resources.acquire(3, source)
      const remote = source.source === 'packageAttachment'
      if (!remote) expect((await handle(new Request(file.url), true)).status).toBe(404)
      const response = await handle(
        new Request(file.url, { headers: { Range: 'bytes=-3' } }),
        remote
      )
      expect(response.status).toBe(206)
      expect(response.headers.get('content-type')).toBe('application/octet-stream')
      expect(response.headers.get('content-disposition')).toBe(
        'attachment; filename="introduction.html"'
      )
      expect(await response.text()).toBe('end')
    }
    resources.releaseOwner(3)
    expect(close).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['text/html; charset=utf-8', 'sandbox allow-scripts'],
    ['image/svg+xml', "default-src 'none'; sandbox"]
  ])('isolates direct HTTP previews served as %s', async (mimeType, policy) => {
    const resources = {
      resolveProtocolResource: vi.fn().mockResolvedValue({ filePath: '/preview', mimeType })
    } as unknown as ManagedPreviewResources
    const handle = createManagedPreviewProtocolHandler(
      resources,
      async () => new Response('preview')
    )
    const response = await handle(new Request('open-science-preview://resource/file'))
    expect(response.headers.get('content-security-policy')).toContain(policy)
    expect(response.headers.get('content-security-policy')).not.toContain('allow-same-origin')
  })
  it.each([
    ['bytes=-4', 'GHIJ', 'bytes 6-9/10'],
    ['bytes=-99', 'ABCDEFGHIJ', 'bytes 0-9/10']
  ])(
    'serves the suffix range %s for an uncapped local capability',
    async (range, text, contentRange) => {
      const directory = await mkdtemp(join(tmpdir(), 'local-preview-suffix-'))
      const filePath = join(directory, 'report.txt')
      await writeFile(filePath, 'ABCDEFGHIJ')
      const resources = new (await import('./managed-preview-resources')).ManagedPreviewResources({
        resolvePath: async () => filePath
      })
      try {
        const resource = await resources.acquire(17, { source: 'local', path: filePath })
        const response = await createManagedPreviewProtocolHandler(resources)(
          new Request(resource.url, { headers: { Range: range } })
        )
        const body = await response.text()
        expect(response.status).toBe(206)
        expect(body).toBe(text)
        expect(response.headers.get('content-range')).toBe(contentRange)
      } finally {
        resources.releaseOwner(17)
        await rm(directory, { recursive: true, force: true })
      }
    }
  )

  it.each([
    ['protocol', 'inode replacement'],
    ['protocol', 'directory junction'],
    ['IPC', 'inode replacement'],
    ['IPC', 'directory junction'],
    ['capped IPC', 'inode replacement'],
    ['capped IPC', 'directory junction']
  ])('rejects %s reads after %s between local preview pages', async (transport, replacement) => {
    const directory = await mkdtemp(join(tmpdir(), 'local-preview-capability-'))
    const granted = join(directory, 'granted')
    const current = join(granted, 'current')
    const outside = join(directory, 'outside')
    const filePath = join(current, 'report.txt')
    await mkdir(current, { recursive: true })
    await mkdir(outside)
    await writeFile(filePath, Buffer.alloc(2 * 1024 * 1024, 65))
    await writeFile(join(outside, 'report.txt'), Buffer.alloc(2 * 1024 * 1024, 83))
    const resources = new (await import('./managed-preview-resources')).ManagedPreviewResources({
      resolvePath: async () => filePath
    })
    const request = { source: 'local' as const, path: filePath }
    const options =
      transport === 'capped IPC'
        ? { snapshot: await resources.inspect(request), maxBytes: 2 * 1024 * 1024 }
        : undefined
    const resource = await resources.acquire(17, request, options)
    const handle = createManagedPreviewProtocolHandler(resources, async (path, request) => {
      // Electron's path transport is the only substitute; both branches read real files.
      const range = request.headers.get('range')!.match(/^bytes=(\d+)-(\d+)$/)!
      const bytes = await readFile(path)
      return new Response(bytes.subarray(Number(range[1]), Number(range[2]) + 1), {
        status: 206
      })
    })
    const readPage = async (begin: number): Promise<string> => {
      if (transport !== 'protocol') {
        const result = await resources.readRange(17, {
          resourceId: resource.id,
          begin,
          end: begin + 4
        })
        return new TextDecoder().decode(result.data)
      }
      const response = await handle(
        new Request(resource.url, { headers: { Range: `bytes=${begin}-${begin + 3}` } })
      )
      if (!response.ok) {
        expect(response.status).toBe(404)
        throw new Error('Preview capability is unavailable')
      }
      expect(response.status).toBe(206)
      return response.text()
    }
    try {
      expect(await readPage(0)).toBe('AAAA')
      if (replacement === 'inode replacement') {
        await rename(filePath, join(current, 'original.txt'))
        await writeFile(filePath, Buffer.alloc(2 * 1024 * 1024, 83))
      } else {
        await rename(current, join(granted, 'original'))
        // A directory junction also runs on Windows without file-symlink privileges.
        await symlink(outside, current, 'junction')
      }
      await expect(readPage(4096)).rejects.toThrow()
    } finally {
      resources.releaseOwner(17)
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('can register the capability handler on an isolated Electron session', () => {
    const resources = {} as ManagedPreviewResources
    const targetProtocol = { handle: vi.fn(), unhandle: vi.fn() }

    const unregister = registerManagedPreviewProtocol(resources, targetProtocol)

    expect(targetProtocol.handle).toHaveBeenCalledWith('open-science-preview', expect.any(Function))
    unregister()
    expect(targetProtocol.unhandle).toHaveBeenCalledWith('open-science-preview')
  })

  it('installs a stable session route before the resource handler is available', async () => {
    let sessionHandler: ((request: Request) => Promise<Response> | Response) | undefined
    const targetProtocol = {
      handle: vi.fn((_scheme: string, handler: typeof sessionHandler) => {
        sessionHandler = handler
      }),
      unhandle: vi.fn()
    }
    const bridge = createManagedPreviewProtocolBridge(targetProtocol)
    const resources = {
      resolveProtocolResource: vi.fn().mockResolvedValue({
        filePath: '/managed/plot.png',
        mimeType: 'image/png'
      })
    } as unknown as ManagedPreviewResources
    const fetchFile = vi.fn().mockResolvedValue(new Response('image', { status: 200 }))

    expect(targetProtocol.handle).toHaveBeenCalledWith('open-science-preview', expect.any(Function))
    expect(
      (await sessionHandler!(new Request('open-science-preview://resource-1/plot.png'))).status
    ).toBe(404)

    bridge.registrar.handle(
      'open-science-preview',
      createManagedPreviewProtocolHandler(resources, fetchFile)
    )
    expect(
      (await sessionHandler!(new Request('open-science-preview://resource-1/plot.png'))).status
    ).toBe(200)

    bridge.registrar.unhandle('open-science-preview')
    expect(
      (await sessionHandler!(new Request('open-science-preview://resource-1/plot.png'))).status
    ).toBe(404)
    bridge.dispose()
    expect(targetProtocol.unhandle).toHaveBeenCalledWith('open-science-preview')
  })

  it('rejects a capability that is not assigned to the isolated child session', async () => {
    const resources = { resolveProtocolResource: vi.fn() } as unknown as ManagedPreviewResources
    const handle = createManagedPreviewProtocolHandler(resources, undefined, {
      isResourceAllowed: (resourceId) => resourceId === 'assigned-resource'
    })

    const response = await handle(
      new Request('open-science-preview://different-resource/report.xlsx')
    )

    expect(response.status).toBe(404)
    expect(resources.resolveProtocolResource).not.toHaveBeenCalled()
  })

  it('grants offline scene frames only to the verified film on its desktop origin', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'scene-preview-'))
    const path = join(directory, 'player.html')
    const { ManagedPreviewResources } = await import('./managed-preview-resources')
    const verify = vi.fn(
      async (file: LocalPreviewFile) => file.sessionId === 'published-session' && file.path === path
    )
    const resources = new ManagedPreviewResources({
      resolvePath: async () => path,
      isSceneVideoFile: verify
    })
    try {
      await writeFile(path, '<title>Scene film</title>')
      for (const sessionId of ['published-session', 'ordinary-session']) {
        const resource = await resources.acquire(1, {
          source: 'local',
          projectId: 'project',
          sessionId,
          path
        })
        const published = sessionId === 'published-session'
        expect(!!resource.sceneFilmPlayer).toBe(published)
        expect(resource.application?.path).toBe('player.html')
        for (const isolatedDesktopOrigin of [true, false]) {
          const handle = createManagedPreviewProtocolHandler(resources, undefined, {
            isolatedDesktopOrigin
          })
          const response = await handle(new Request(resource.url))
          expect(await response.text()).toBe('<title>Scene film</title>')
          expect(response.headers.get(scenePreviewHeader)).toBe(
            published && !isolatedDesktopOrigin ? '1' : null
          )
          const policy = response.headers.get('content-security-policy')
          if (published)
            expect(policy).toBe(
              isolatedDesktopOrigin
                ? scenePlayerPolicy
                : scenePlayerPolicy + '; sandbox allow-scripts'
            )
          else expect(policy).toContain("connect-src 'none'")
        }
      }
    } finally {
      resources.releaseOwner(1)
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('streams the capability URL with constrained HTML response headers', async () => {
    const resources = {
      resolveProtocolResource: vi.fn().mockResolvedValue({
        filePath: '/managed/plot.html',
        mimeType: 'Text/HTML; Charset=UTF-8'
      })
    } as unknown as ManagedPreviewResources
    const fetchFile = vi.fn().mockResolvedValue(
      new Response('<script>Plotly.newPlot()</script>', {
        status: 200,
        headers: { 'content-length': '34' }
      })
    )
    const handle = createManagedPreviewProtocolHandler(resources, fetchFile)
    const request = new Request('open-science-preview://resource-1/plot.html', {
      headers: { Range: 'bytes=0-1023' }
    })

    const response = await handle(request)

    expect(resources.resolveProtocolResource).toHaveBeenCalledWith(
      'resource-1',
      false,
      '/plot.html'
    )
    expect(fetchFile).toHaveBeenCalledWith('/managed/plot.html', request)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('Text/HTML; Charset=UTF-8')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
    const csp = response.headers.get('content-security-policy')
    expect(csp).toContain("connect-src 'none'")
    expect(csp).not.toContain("'unsafe-eval'")
    expect(csp).not.toContain("frame-ancestors 'none'")
    expect(await response.text()).toContain('Plotly.newPlot')
  })

  it('caps strict Office streams to the admitted size even when the open inode grows', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'office-preview-protocol-'))
    const filePath = join(directory, 'report.xlsx')
    await writeFile(filePath, 'approved-extra-bytes')
    const fileHandle = await open(filePath, 'r')
    const resources = {
      resolveProtocolResource: vi.fn().mockResolvedValue({
        fileHandle,
        mimeType: 'application/octet-stream',
        size: 8,
        verifyUnchanged: vi.fn().mockResolvedValue(undefined)
      })
    } as unknown as ManagedPreviewResources

    try {
      const response = await createManagedPreviewProtocolHandler(resources)(
        new Request('open-science-preview://resource-1/report.xlsx')
      )

      expect(response.status).toBe(200)
      expect(response.headers.get('content-length')).toBe('8')
      expect(await response.text()).toBe('approved')
    } finally {
      await fileHandle.close().catch(() => undefined)
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('fills a strict stream chunk across valid short FileHandle reads', async () => {
    const source = new TextEncoder().encode('short reads are valid')
    let closed = false
    const fileHandle = {
      read: vi.fn(async (buffer: Uint8Array, offset: number, length: number, position: number) => {
        const bytesRead = Math.min(3, length, source.length - position)
        buffer.set(source.subarray(position, position + bytesRead), offset)
        return { bytesRead, buffer }
      }),
      close: vi.fn(async () => {
        closed = true
      })
    }
    const resources = {
      resolveProtocolResource: vi.fn().mockResolvedValue({
        fileHandle,
        mimeType: 'application/octet-stream',
        size: source.length,
        verifyUnchanged: vi.fn().mockResolvedValue(undefined)
      })
    } as unknown as ManagedPreviewResources

    const response = await createManagedPreviewProtocolHandler(resources)(
      new Request('open-science-preview://resource-1/report.xlsx')
    )

    expect(await response.text()).toBe('short reads are valid')
    expect(fileHandle.read.mock.calls.length).toBeGreaterThan(1)
    expect(closed).toBe(true)
  })

  it('fails a strict stream when the admitted inode changes during the read', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'office-preview-stream-mutation-'))
    const filePath = join(directory, 'report.xlsx')
    await writeFile(filePath, new Uint8Array(192 * 1024))
    const resources = new (await import('./managed-preview-resources')).ManagedPreviewResources({
      resolvePath: async () => filePath,
      createId: () => 'resource-1'
    })
    const request = { source: 'local' as const, path: filePath }
    const snapshot = await resources.inspect(request)
    await resources.acquire(17, request, { snapshot, maxBytes: 192 * 1024 })

    try {
      const response = await createManagedPreviewProtocolHandler(resources)(
        new Request('open-science-preview://resource-1/report.xlsx')
      )
      const reader = response.body!.getReader()
      await reader.read()
      // Overwriting in place on Windows often keeps the same file ID and timestamp
      // quantum; a size change is visible to the open-handle fstat on every platform.
      const changed = new Uint8Array(64 * 1024)
      changed[0] = 1
      await writeFile(filePath, changed)

      const drain = async (): Promise<void> => {
        while (!(await reader.read()).done) {
          // Continue until the end-of-stream identity check rejects the mutated file.
        }
      }
      await expect(drain()).rejects.toThrow(/changed during (protocol )?streaming/i)
      expect(() => resources.release(17, { resourceId: 'resource-1' })).not.toThrow()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('streams a logical managed resource from its verified lease after the path is replaced', async () => {
    const verified = Buffer.from('verified managed version')
    const close = vi.fn().mockResolvedValue(undefined)
    const lease = {
      path: '/managed/report.xlsx',
      size: verified.byteLength,
      versionToken: 42,
      snapshot: { dev: 1n, ino: 2n, size: BigInt(verified.byteLength), mtimeNs: 3n },
      read: vi.fn(async (buffer: Uint8Array, offset: number, length: number, position: number) => {
        buffer.set(verified.subarray(position, position + length), offset)
        return { bytesRead: length }
      }),
      readRange: vi.fn(),
      copyTo: vi.fn(),
      verifyUnchanged: vi.fn().mockResolvedValue(undefined),
      close
    }
    const openLatestManagedFile = vi.fn().mockResolvedValue(lease)
    const openManagedFileVersion = vi.fn()
    const resources = new (await import('./managed-preview-resources')).ManagedPreviewResources({
      resolvePath: vi.fn(),
      openLatestManagedFile,
      openManagedFileVersion,
      createId: () => 'trusted-resource'
    } as never)
    await resources.acquire(17, {
      source: 'artifact',
      projectId: 'project-1',
      fileId: 'artifact-1'
    })

    const response = await createManagedPreviewProtocolHandler(resources)(
      new Request('open-science-preview://trusted-resource/report.xlsx')
    )

    await expect(response.text()).resolves.toBe('verified managed version')
    expect(lease.read).toHaveBeenCalled()
    expect(openLatestManagedFile).toHaveBeenCalledWith('artifact', {
      projectId: 'project-1',
      fileId: 'artifact-1'
    })
    expect(openManagedFileVersion).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
    resources.release(17, { resourceId: 'trusted-resource' })
    expect(close).toHaveBeenCalledOnce()
  })

  it('rejects URLs that are not an acquired resource capability', async () => {
    const resources = {
      resolveProtocolResource: vi
        .fn()
        .mockRejectedValue(new Error('Managed preview resource is not available.'))
    } as unknown as ManagedPreviewResources
    const fetchFile = vi.fn()
    const handle = createManagedPreviewProtocolHandler(resources, fetchFile)

    const response = await handle(
      new Request('open-science-preview://missing-resource/report.html')
    )

    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toContain('text/html')
    const body = await response.text()
    expect(body).toContain('open-science-preview-load-error')
    expect(body).toContain('parent.postMessage')
    expect(fetchFile).not.toHaveBeenCalled()
  })

  it('errors the strict stream when the request signal is already aborted with a custom reason', async () => {
    const source = new Uint8Array(128 * 1024)
    source.fill(7)
    let closed = false
    const fileHandle = {
      read: vi.fn(async (buffer: Uint8Array, offset: number, length: number, position: number) => {
        buffer.fill(7, offset, offset + length)
        // Echo a value derived from the requested position so the read observable matches it.
        buffer[buffer.length - 1] = position & 0xff
        return { bytesRead: length, buffer }
      }),
      close: vi.fn(async () => {
        closed = true
      })
    }
    const resources = {
      resolveProtocolResource: vi.fn().mockResolvedValue({
        fileHandle,
        mimeType: 'application/octet-stream',
        size: source.length,
        verifyUnchanged: vi.fn().mockResolvedValue(undefined)
      })
    } as unknown as ManagedPreviewResources
    const controller = new AbortController()
    controller.abort(new DOMException('Renderer stepped away', 'AbortError'))
    const handle = createManagedPreviewProtocolHandler(resources)

    const response = await handle(
      new Request('open-science-preview://resource-1/report.xlsx', {
        signal: controller.signal
      })
    )
    const reader = response.body!.getReader()

    await expect(reader.read()).rejects.toThrow(/Renderer stepped away/i)
    expect(closed).toBe(true)
  })

  it('closes the underlying file handle when the consumer cancels a strict stream mid-read', async () => {
    const source = new TextEncoder().encode('cancel-strict-stream-payload')
    const fileHandle = {
      read: vi.fn(async (buffer: Uint8Array, offset: number, length: number, position: number) => {
        buffer.set(source.subarray(position, position + length), offset)
        return { bytesRead: length, buffer }
      }),
      close: vi.fn()
    }
    const resources = {
      resolveProtocolResource: vi.fn().mockResolvedValue({
        fileHandle,
        mimeType: 'application/octet-stream',
        size: source.length,
        verifyUnchanged: vi.fn().mockResolvedValue(undefined)
      })
    } as unknown as ManagedPreviewResources
    const handle = createManagedPreviewProtocolHandler(resources)

    const response = await handle(
      new Request('open-science-preview://resource-1/report.xlsx', {
        headers: { Range: `bytes=0-${source.length - 1}` }
      })
    )
    const reader = response.body!.getReader()
    await reader.read()

    await reader.cancel()

    expect(fileHandle.close).toHaveBeenCalled()
  })

  it.each(['complete', 'cancel', 'read failure'])(
    'settles an in-flight read before closing its revoked lease (%s)',
    async (outcome) => {
      let beginRead!: () => void
      let finishRead!: () => void
      const started = new Promise<void>((resolve) => {
        beginRead = resolve
      })
      const pending = new Promise<void>((resolve) => {
        finishRead = resolve
      })
      let closed = false
      const close = vi.fn(async () => {
        closed = true
      })
      const verifyUnchanged = vi.fn(async () => {
        if (closed) throw new Error('Version file read lease is closed.')
      })
      const resources = new (await import('./managed-preview-resources')).ManagedPreviewResources({
        resolvePath: vi.fn(),
        openLatestManagedFile: vi.fn().mockResolvedValue({
          path: '/managed/pinned.md',
          size: 1,
          versionToken: 1,
          snapshot: { dev: 1n, ino: 2n, size: 1n, mtimeNs: 1n },
          read: async (buffer: Uint8Array) => {
            beginRead()
            await pending
            if (closed) throw new Error('Version file read lease is closed.')
            if (outcome === 'read failure') throw new Error('read failed')
            buffer[0] = 65
            return { bytesRead: 1 }
          },
          verifyUnchanged,
          close
        })
      })
      const resource = await resources.acquire(17, {
        source: 'upload',
        projectId: 'project-1',
        fileId: 'file-1'
      })
      const response = await createManagedPreviewProtocolHandler(resources)(
        new Request(resource.url)
      )
      await started
      resources.release(17, { resourceId: resource.id })
      const completed =
        outcome === 'cancel'
          ? response.body!.cancel()
          : outcome === 'read failure'
            ? expect(response.text()).rejects.toThrow('read failed')
            : expect(response.text()).resolves.toBe('A')
      expect(close).not.toHaveBeenCalled()
      finishRead()
      await completed
      expect(close).toHaveBeenCalledOnce()
      if (outcome === 'cancel') expect(verifyUnchanged).not.toHaveBeenCalled()
      else if (outcome === 'complete') expect(verifyUnchanged).toHaveBeenCalledOnce()
    }
  )

  it.each([false, true])(
    'releases an unconsumed response on request abort (buffered: %s)',
    async (buffered) => {
      let finishRead!: () => void
      let beginRead!: () => void
      const started = new Promise<void>((resolve) => {
        beginRead = resolve
      })
      const pending = new Promise<void>((resolve) => {
        finishRead = resolve
      })
      const close = vi.fn()
      const resources = new (await import('./managed-preview-resources')).ManagedPreviewResources({
        resolvePath: vi.fn(),
        openLatestManagedFile: vi.fn().mockResolvedValue({
          path: '/managed/large.txt',
          size: 128 * 1024,
          versionToken: 1,
          snapshot: { dev: 1n, ino: 2n, size: 131072n, mtimeNs: 1n },
          read: async (_buffer: Uint8Array, _offset: number, length: number) => {
            beginRead()
            await pending
            return { bytesRead: length }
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
      const abort = new AbortController()
      const response = await createManagedPreviewProtocolHandler(resources)(
        new Request(resource.url, { signal: abort.signal })
      )
      await started
      if (buffered) {
        finishRead()
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      resources.releaseOwner(17)
      abort.abort(new Error('preview abandoned'))
      expect(close).not.toHaveBeenCalled()
      finishRead()
      // No response reader/cancel callback is involved in releasing the lease.
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
      await expect(response.text()).rejects.toThrow('preview abandoned')
    }
  )

  it('cancels an opened stream when response header construction fails', async () => {
    let finishRead!: () => void
    let beginRead!: () => void
    const started = new Promise<void>((resolve) => {
      beginRead = resolve
    })
    const pending = new Promise<void>((resolve) => {
      finishRead = resolve
    })
    const close = vi.fn()
    const resources = {
      resolveProtocolResource: vi.fn().mockResolvedValue({
        fileHandle: {
          read: async (_buffer: Uint8Array, _offset: number, length: number) => {
            beginRead()
            await pending
            return { bytesRead: length }
          },
          close
        },
        size: 128 * 1024,
        mimeType: 'text/plain\ninvalid-header',
        verifyUnchanged: vi.fn()
      })
    } as unknown as ManagedPreviewResources
    const response = createManagedPreviewProtocolHandler(resources)(
      new Request('open-science-preview://resource-1/report.txt')
    )
    await started
    expect(close).not.toHaveBeenCalled()
    finishRead()
    expect((await response).status).toBe(404)
    expect(close).toHaveBeenCalledOnce()
  })

  it('returns the load-error page when an invalid Range header rejects the strict response setup', async () => {
    const source = Buffer.from('strict-range-error-path')
    const fileHandle = {
      read: vi.fn(async (buffer: Uint8Array, offset: number, length: number, position: number) => {
        buffer.set(source.subarray(position, position + length), offset)
        return { bytesRead: length, buffer }
      }),
      close: vi.fn()
    }
    const resources = {
      resolveProtocolResource: vi.fn().mockResolvedValue({
        fileHandle,
        mimeType: 'application/octet-stream',
        size: source.length,
        verifyUnchanged: vi.fn().mockResolvedValue(undefined)
      })
    } as unknown as ManagedPreviewResources
    const handle = createManagedPreviewProtocolHandler(resources)

    const response = await handle(
      new Request('open-science-preview://resource-1/report.xlsx', {
        headers: { Range: 'bytes=abc-def' }
      })
    )

    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toContain('text/html')
    // The inner throw forces the file handle to close before the outer catch falls back.
    expect(fileHandle.close).toHaveBeenCalled()
  })

  it('returns the load-error page when the strict stream rejects synchronously before any body is created', async () => {
    const fileHandle = {
      read: vi.fn(),
      close: vi.fn()
    }
    const resources = {
      resolveProtocolResource: vi.fn().mockResolvedValue({
        fileHandle,
        mimeType: 'application/octet-stream',
        size: 4,
        verifyUnchanged: vi.fn().mockRejectedValue(new Error('inode vanished'))
      })
    } as unknown as ManagedPreviewResources
    const handle = createManagedPreviewProtocolHandler(resources)

    const response = await handle(
      new Request('open-science-preview://resource-1/report.xlsx', {
        method: 'HEAD'
      })
    )

    expect(response.status).toBe(404)
    expect(fileHandle.close).toHaveBeenCalled()
  })

  it('handles a HEAD request for a strict resource without invoking FileHandle.read', async () => {
    const verifyUnchanged = vi.fn().mockResolvedValue(undefined)
    const fileHandle = {
      read: vi.fn(),
      close: vi.fn()
    }
    const resources = {
      resolveProtocolResource: vi.fn().mockResolvedValue({
        fileHandle,
        mimeType: 'application/octet-stream',
        size: 256,
        verifyUnchanged
      })
    } as unknown as ManagedPreviewResources
    const handle = createManagedPreviewProtocolHandler(resources)

    const response = await handle(
      new Request('open-science-preview://resource-1/report.xlsx', {
        method: 'HEAD'
      })
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe('256')
    expect(response.headers.get('accept-ranges')).toBe('bytes')
    expect(response.body).toBeNull()
    expect(fileHandle.read).not.toHaveBeenCalled()
    expect(verifyUnchanged).toHaveBeenCalled()
    expect(fileHandle.close).toHaveBeenCalled()
  })

  it('serves an entire strict file via a Range header when the end is omitted and content-length reflects the full file', async () => {
    const source = Buffer.alloc(512)
    source.fill(0xab)
    let closed = false
    const fileHandle = {
      read: vi.fn(async (buffer: Uint8Array, offset: number, length: number, position: number) => {
        buffer.set(source.subarray(position, position + length), offset)
        return { bytesRead: length, buffer }
      }),
      close: vi.fn(async () => {
        closed = true
      })
    }
    const resources = {
      resolveProtocolResource: vi.fn().mockResolvedValue({
        fileHandle,
        mimeType: 'application/octet-stream',
        size: source.length,
        verifyUnchanged: vi.fn().mockResolvedValue(undefined)
      })
    } as unknown as ManagedPreviewResources
    const handle = createManagedPreviewProtocolHandler(resources)

    const response = await handle(
      new Request('open-science-preview://resource-1/report.xlsx', {
        headers: { Range: 'bytes=0-' }
      })
    )

    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe(
      `bytes 0-${source.length - 1}/${source.length}`
    )
    expect(response.headers.get('content-length')).toBe(String(source.length))
    const collected = await response.text()
    expect(collected.length).toBe(source.length)
    expect(closed).toBe(true)
  })

  it('errors the stream when verifyUnchanged rejects the final identity check mid-pull', async () => {
    const source = Buffer.alloc(64 * 1024)
    const fileHandle = {
      read: vi.fn(async (buffer: Uint8Array, offset: number, length: number, position: number) => {
        buffer.set(source.subarray(position, position + length), offset)
        return { bytesRead: length, buffer }
      }),
      close: vi.fn()
    }
    const verifyUnchanged = vi.fn().mockRejectedValue(new Error('inode changed mid-stream'))
    const resources = {
      resolveProtocolResource: vi.fn().mockResolvedValue({
        fileHandle,
        mimeType: 'application/octet-stream',
        size: source.length,
        verifyUnchanged
      })
    } as unknown as ManagedPreviewResources
    const handle = createManagedPreviewProtocolHandler(resources)

    const response = await handle(new Request('open-science-preview://resource-1/report.xlsx'))
    const reader = response.body!.getReader()
    const drain = async (): Promise<void> => {
      while (!(await reader.read()).done) {
        // Drain until the final pull observes the inode mutation.
      }
    }

    await expect(drain()).rejects.toThrow(/inode changed mid-stream/i)
    expect(fileHandle.close).toHaveBeenCalled()
  })
})

describe('HTML application resource boundaries', () => {
  it('isolates the selected ZIP from adjacent files and revokes it with its lease', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'html-course-')))
    const { zipSync } = await import('fflate')
    const browserZip = Buffer.from(
      zipSync({
        'pages/首页.html': Buffer.from('ignored'),
        'pages/chapter.htm': Buffer.from('<b>next</b>'),
        '素材/data 1.json': Buffer.from('0123456789'),
        'theme.css': Buffer.from('body {color:green}'),
        'chart.mjs': Buffer.from('export default 42')
      })
    ).toString('base64')
    const resources = new (await import('./managed-preview-resources')).ManagedPreviewResources({
      resolvePath: async (_, req) => req.path,
      extractBrowserZip: (await import('@aipoch/skills/sources')).extractZipLenient
    })
    try {
      const path = join(dir, '首页.html')
      await writeFile(path, '<a href="chapter.htm">chapter</a>')
      await writeFile(join(dir, 'private.json'), 'outside')
      await writeFile(join(dir, 'chapter.htm'), 'sibling')
      const openPage = (projectId = 'p'): ReturnType<typeof resources.acquire> =>
        resources.acquire(9, { source: 'local', projectId, path, browserZip })
      const a = await openPage(),
        again = await openPage()
      expect(a.application?.id).toMatch(/^[a-f0-9]{64}$/)
      expect(a.application).toEqual(again.application)
      expect(a.id).not.toBe(again.id)
      expect(a.application?.path).toBe('pages/首页.html')
      expect((await openPage('other')).application?.id).not.toBe(a.application?.id)
      const handle = createManagedPreviewProtocolHandler(resources)
      const read = (path: string, headers?: HeadersInit): Promise<Response> =>
        handle(new Request(new URL(path, a.url), { headers }))
      const chapter = await read('chapter.htm#anchor')
      expect(chapter.headers.get('x-open-science-application')).toBe(a.application?.id)
      expect(chapter.headers.get('content-security-policy')).toContain('sandbox')
      expect((await read(a.url)).headers.get('x-open-science-application')).toBe(a.application?.id)
      expect(await chapter.text()).toBe('<b>next</b>')
      expect((await read('../chart.mjs?cache=1')).headers.get('content-type')).toMatch(/javascript/)
      expect(await (await read('../theme.css')).text()).toBe('body {color:green}')
      const range = await read('../素材/data 1.json?x=1', { range: 'bytes=2-4' })
      expect(range.status).toBe(206)
      expect(await range.text()).toBe('234')
      for (const path of [
        '../escape.json',
        '../../private.json',
        '../%2e%2e%2fprivate.json',
        'missing.js',
        '../.env',
        '../%5cprivate.json'
      ])
        expect((await read(path)).status).toBe(404)
      const independent = await resources.acquire(9, {
        source: 'local',
        projectId: 'p',
        path
      })
      expect(independent.application?.id).toBe(a.application?.id)
      expect((await handle(new Request(new URL('chapter.htm', independent.url)))).status).toBe(404)
      resources.release(9, { resourceId: a.id })
      expect((await read('chapter.htm')).status).toBe(404)
      expect((await read(a.url)).status).toBe(404)
    } finally {
      resources.releaseOwner(9)
      await rm(dir, { force: true, recursive: true })
    }
  })
  it('resolves ZIP neighbours from the same indexed archive and rejects expired members', async () => {
    const prefix = 'att_course:' + 'c'.repeat(64)
    const readMember = vi.fn(async ({ path }: { path: string }) => {
      if (!path.startsWith(prefix + '/') || path.endsWith('missing.css')) throw new Error()
      const bytes = Buffer.from(path)
      return {
        path,
        size: bytes.length,
        versionToken: 1,
        snapshot: { dev: 1n, ino: 2n, mtimeNs: 1n },
        verifyUnchanged: async () => {},
        close: async () => {},
        read: async (b: Buffer, o: number, l: number, p: number) => ({
          bytesRead: bytes.copy(b, o, p, p + l)
        })
      }
    })
    const resources = new (await import('./managed-preview-resources')).ManagedPreviewResources({
      resolvePath: vi.fn(),
      openPackageAttachment: readMember as never
    })
    const input = {
      source: 'packageAttachment',
      projectId: 'course',
      sessionId: 's',
      path: prefix + '/目录/one.html'
    } as const
    const a = await resources.acquire(1, input)
    const b = await resources.acquire(1, { ...input, path: prefix + '/目录/two.html' })
    expect(a.application?.id).toBeTruthy()
    expect(a.application).toMatchObject({ id: b.application?.id, path: '目录/one.html' })
    const handle = createManagedPreviewProtocolHandler(resources)
    const read = (path: string): Promise<Response> =>
      handle(new Request(new URL(path, a.url)), true)
    expect(await (await read('../图片 1.png')).text()).toBe(prefix + '/图片 1.png')
    expect((await read('../missing.css')).status).toBe(404)
    resources.releaseOwner(1)
    expect((await read('../图片 1.png')).status).toBe(404)
  })
  it('keeps the current logical file stable, isolates old versions and pins supplementary files to their versions', async () => {
    const latest = vi.fn()
    const version = vi.fn(
      async (_source: string, { fileId, versionId }: { fileId: string; versionId: string }) => {
        const data = Buffer.from(versionId)
        return {
          path: '/private/bytes',
          size: data.length,
          versionToken: 1,
          snapshot: { ino: 1n, dev: 1n, mtimeNs: 1n },
          logicalFile: { currentVersionId: 'now' },
          version: { id: versionId, filename: fileId + '.html' },
          verifyUnchanged: async () => {},
          close: async () => {},
          read: async (b: Buffer, o: number, l: number, p: number) => ({
            bytesRead: data.copy(b, o, p, p + l)
          })
        }
      }
    )
    const resources = new (await import('./managed-preview-resources')).ManagedPreviewResources({
      resolvePath: vi.fn(),
      openLatestManagedFile: latest,
      extractBrowserZip: (await import('@aipoch/skills/sources')).extractZipLenient,
      openManagedFileVersion: version as never
    })
    const input = {
      source: 'upload',
      fileId: 'lesson',
      projectId: 'p',
      mimeType: 'text/html',
      versionId: 'now'
    } as const
    const current = await resources.acquire(2, input)
    const old = await resources.acquire(2, { ...input, versionId: 'old' })
    expect(old.application?.id).toBeTruthy()
    expect(old.application?.id).not.toBe(current.application?.id)
    expect(
      (await resources.acquire(2, { ...input, purpose: 'download' })).application
    ).toBeUndefined()
    const handle = createManagedPreviewProtocolHandler(resources)
    expect((await handle(new Request(new URL('data.json', old.url)))).status).toBe(404)
    const { zipSync } = await import('fflate')
    const browserZip = Buffer.from(
      zipSync({
        'site/lesson.html': Buffer.from('must not replace original'),
        'site/lesson 2.html': Buffer.from('next'),
        'style.css': Buffer.from('body{}')
      })
    ).toString('base64')
    const mounted = await resources.acquire(2, { ...input, browserZip })
    expect(mounted.application).toMatchObject({
      id: current.application?.id,
      path: 'site/lesson.html'
    })
    expect(await (await handle(new Request(mounted.url))).text()).toBe('now')
    expect(await (await handle(new Request(new URL('../style.css', mounted.url)))).text()).toBe(
      'body{}'
    )
    expect(await (await handle(new Request(new URL('lesson 2.html', mounted.url)))).text()).toBe(
      'next'
    )
    expect((await handle(new Request(new URL('lesson 2.html', old.url)))).status).toBe(404)
    await expect(resources.acquire(2, { ...input, browserZip: 'bad' })).rejects.toThrow()
    const generated = new (await import('./managed-preview-resources')).ManagedPreviewResources({
      resolvePath: vi.fn(),
      openManagedFileVersion: version as never,
      generatedFiles: async () => [
        { path: 'chart.js', fileId: 'sibling', versionId: 'as-published' }
      ]
    })
    const report = await generated.acquire(2, { ...input, source: 'artifact' })
    const published = createManagedPreviewProtocolHandler(generated)
    expect(await (await published(new Request(new URL('chart.js', report.url)))).text()).toBe(
      'as-published'
    )
    expect(latest).not.toHaveBeenCalled()
    const conflict = new (await import('./managed-preview-resources')).ManagedPreviewResources({
      resolvePath: vi.fn(),
      openManagedFileVersion: version as never,
      generatedFiles: async () => [{ path: 'lesson.html', fileId: 'other', versionId: 'v1' }]
    })
    await expect(conflict.acquire(2, { ...input, source: 'artifact' })).rejects.toThrow()
    generated.releaseOwner(2)
    resources.releaseOwner(2)
  })
})

it('opens interactive responses only for the verified application in a dedicated guest', async () => {
  const id = 'a'.repeat(64)
  const origin = 'open-science-preview://app-' + id
  const read = vi.fn(
    async () =>
      new Response('page', {
        headers: {
          'x-open-science-application': id,
          'content-security-policy': 'sandbox',
          'access-control-allow-origin': '*',
          'set-cookie': 'secret=never'
        }
      })
  )
  const req = new Request(origin + '/index.html?key=2')
  const serve = (request: Request, applicationId = id): Promise<Response> =>
    serveBrowserApplication(
      request,
      { origin, applicationId, resourceId: 'resource-id', introduction: false },
      read
    )
  const result = await serve(req)
  expect(result.status).toBe(200)
  expect(await result.text()).toBe('page')
  expect(read).toHaveBeenCalledWith(
    expect.objectContaining({ url: 'open-science-preview://resource-id/index.html?key=2' })
  )
  for (const name of [
    'content-security-policy',
    'access-control-allow-origin',
    'set-cookie',
    'x-open-science-application'
  ])
    expect(result.headers.has(name)).toBe(false)
  expect((await serve(new Request('open-science-preview://other/index.html'))).status).toBe(404)
  expect((await serve(new Request(req, { method: 'POST' }))).status).toBe(404)
  expect(read).toHaveBeenCalledTimes(1)
  expect((await serve(req, 'b'.repeat(64))).status).toBe(404)
  const missingPolicy = await serveBrowserApplication(
    req,
    { origin, applicationId: id, resourceId: 'resource-id', introduction: true },
    async () => new Response('page', { headers: { 'x-open-science-application': id } })
  )
  expect(missingPolicy.status).toBe(404)
})

it('keeps local app storage across rename and atomic saves without merging copies or projects', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'app-identity-')))
  const { ManagedPreviewResources } = await import('./managed-preview-resources')
  const identity = async (name: string, projectId = 'p'): Promise<string | undefined> => {
    const resources = new ManagedPreviewResources({
      resolvePath: async (_, req) => req.path,
      browserIdentityRoot: dir
    })
    const result = await resources.acquire(9, { source: 'local', projectId, path: join(dir, name) })
    return result.application?.id
  }
  try {
    await writeFile(join(dir, 'a.html'), 'hi')
    const first = await identity('a.html')
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    await rename(join(dir, 'a.html'), join(dir, 'b.html'))
    expect(await identity('b.html')).toBe(first)
    await writeFile(join(dir, 'tmp'), 'changed')
    await rename(join(dir, 'tmp'), join(dir, 'b.html'))
    expect(await identity('b.html')).toBe(first)
    await writeFile(join(dir, 'a.html'), 'changed')
    expect(await identity('a.html')).not.toBe(first)
    expect(await identity('b.html', 'other')).not.toBe(first)
    await writeFile(join(dir, 'original.html'), 'one')
    const original = await identity('original.html')
    await rename(join(dir, 'original.html'), join(dir, 'moved.html'))
    await writeFile(join(dir, 'original.html'), 'two')
    const replacement = await identity('original.html')
    const moved = await identity('moved.html')
    expect(moved).not.toBe(replacement)
    expect([moved, replacement]).toContain(original)
    expect(await identity('original.html')).toBe(replacement)
    expect(await identity('moved.html')).toBe(moved)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('requires a prepared document and scopes its bytes to one owner', async () => {
  const resources = new (await import('./managed-preview-resources')).ManagedPreviewResources({
    resolvePath: vi.fn()
  })
  const source = {
    source: 'html-draft-frame' as const,
    path: 'draft.html' as const,
    projectId: 'p',
    sessionId: 's'
  }
  await expect(resources.acquire(1, source)).rejects.toThrow('Invalid introduction document')
  const browserDocument = { html: '<img src="figure.png">' }
  const frame = await resources.acquire(1, { ...source, browserDocument })
  const other = await resources.acquire(1, { ...source, sessionId: 'other', browserDocument })
  expect(frame.application?.id).not.toBe(other.application?.id)
  expect(frame.application?.path).toBe('introduction.html')
  const handle = createManagedPreviewProtocolHandler(resources)
  expect(await (await handle(new Request(frame.url))).text()).toContain(browserDocument.html)
  expect((await handle(new Request(new URL('figure.png', frame.url)))).status).toBe(404)
  expect((await handle(new Request(new URL('other.png', frame.url)))).status).toBe(404)
  resources.releaseOwner(1)
  expect((await handle(new Request(frame.url))).status).toBe(404)
})
