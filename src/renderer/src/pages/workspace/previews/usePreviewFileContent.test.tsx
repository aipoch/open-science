// @vitest-environment jsdom
import { useDesktopRuntimeRecoveryStore } from '../../../stores/desktop-runtime-recovery-store'
import { act, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PREVIEW_TEXT_MAX_BYTES, usePreviewFileContent } from './usePreviewFileContent'
import { PreviewInitialPosition } from './PreviewInitialPosition'
import {
  formatPackageNoteLink,
  packageAttachmentPreviewPath,
  pendingAttachmentPreviewId,
  packageNoteFileDestination
} from '../../../../../shared/package-attachment'
import { readBoundedManagedFilePreview } from '../../../../../main/managed-file-preview'
import type { PackageAttachmentApi } from '../../../../../shared/package-attachment'
import {
  caseAttachmentPreviewPath,
  type CaseAttachmentApi
} from '../../../../../shared/case-attachments'
import { createManagedPreviewRequest } from '@/lib/preview-file-reader'

const caseRequestId = '859298a3-8b29-4686-8c4b-a65140b4985d'

const Probe = (): React.JSX.Element => {
  const state = usePreviewFileContent({
    projectId: 'project-1',
    sessionId: 'active-session',
    source: 'upload',
    managedFileId: 'upload-file-1',
    selectedVersionId: 'upload-version-1',
    path: 'upload-version:project-1/source-session/upload-version-1'
  })

  return <div>{state.status === 'ready' ? state.preview.content : state.status}</div>
}

const SwitchingProbe = ({ fileId }: { fileId: string }): React.JSX.Element => {
  const state = usePreviewFileContent({
    projectId: 'project-1',
    sessionId: 'session-1',
    source: 'upload',
    managedFileId: fileId,
    path: `/managed/${fileId}.txt`
  })

  return <div>{state.status}</div>
}

const PackagePageProbe = ({
  name = 'introduction.md',
  source = 'packageAttachment',
  maxBytes
}: {
  name?: string
  source?: 'caseAttachment' | 'packageAttachment' | 'local'
  maxBytes?: number
}): React.JSX.Element => {
  const state = usePreviewFileContent({
    projectId: 'project-1',
    sessionId: 'session-1',
    source,
    path:
      source === 'caseAttachment'
        ? caseAttachmentPreviewPath(caseRequestId, 'att_1', 'a'.repeat(64))
        : packageAttachmentPreviewPath('att_1', 'a'.repeat(64)),
    name,
    maxBytes
  })
  if (state.status !== 'ready') return <div>{state.status}</div>
  const { pagination } = state
  return (
    <>
      <pre data-start={pagination.byteStart} data-end={pagination.byteEnd}>
        {state.preview.content}
      </pre>
      <button disabled={!pagination.hasPrevious} onClick={pagination.previousPage}>
        Previous
      </button>
      <button disabled={!pagination.hasNext} onClick={pagination.nextPage}>
        Next
      </button>
    </>
  )
}

describe('usePreviewFileContent', () => {
  let container: HTMLDivElement
  let root: Root
  let attachmentDirectory: string | undefined

  const openAttachmentFixture = async (bytes: Buffer): Promise<void> => {
    attachmentDirectory = await mkdtemp(join(tmpdir(), 'package-note-preview-'))
    const path = join(attachmentDirectory, 'note.md')
    await writeFile(path, bytes)
    const read = vi.fn<PackageAttachmentApi['read']>(({ maxBytes, offset, encoding }) =>
      readBoundedManagedFilePreview(path, { path, maxBytes, offset, encoding }, 'Invalid encoding.')
    )
    window.api = { ...window.api, packageAttachments: { read } } as unknown as Window['api']
    root = createRoot(container)
  }

  const changeAttachmentPage = async (action: () => void): Promise<void> => {
    await act(async () => action())
    await act(async () => {
      await vi.mocked(window.api.packageAttachments.read).mock.results.at(-1)?.value
    })
  }

  beforeEach(() => {
    useDesktopRuntimeRecoveryStore.setState({ phase: 'connected', epoch: 0, closing: false })
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div')
    document.body.appendChild(container)
    window.api = {
      previewResources: {
        acquire: vi.fn(async (request) => {
          const identity = request.source === 'local' ? request.path : request.fileId
          return {
            id: `resource:${identity}`,
            url: `https://preview.test/${encodeURIComponent(identity)}`,
            size: 15,
            mimeType: 'text/plain',
            version: 1
          }
        }),
        readRange: vi.fn(),
        release: vi.fn().mockResolvedValue(undefined)
      },
      uploads: {
        readPreview: vi.fn().mockResolvedValue({
          content: 'group,count\nA,2',
          encoding: 'utf8',
          size: 15,
          truncated: false
        })
      }
    } as unknown as Window['api']
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('group,count\nA,2', { status: 206 }))
    )
  })

  afterEach(async () => {
    await act(async () => root?.unmount())
    container.remove()
    useDesktopRuntimeRecoveryStore.setState({ phase: 'connected', epoch: 0, closing: false })
    vi.unstubAllGlobals()
    if (attachmentDirectory) {
      await rm(attachmentDirectory, { recursive: true, force: true })
      attachmentDirectory = undefined
    }
  })

  it('passes the opened package attachment digest on subsequent pages', async () => {
    const expectedSha256 = 'a'.repeat(64)
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        content: 'first',
        encoding: 'utf8',
        size: 10,
        truncated: true,
        nextOffset: 5
      })
      .mockRejectedValueOnce(new Error('Package attachment changed. Reopen the attachment.'))
    window.api = { ...window.api, packageAttachments: { read } } as unknown as Window['api']
    const AttachmentProbe = (): React.JSX.Element => {
      const result = usePreviewFileContent({
        source: 'packageAttachment',
        projectId: 'project-1',
        sessionId: 'session-1',
        path: packageAttachmentPreviewPath('att_1', expectedSha256)
      })
      return result.status === 'ready' ? (
        <button onClick={result.pagination.nextPage}>{result.preview.content}</button>
      ) : (
        <div>{result.status}</div>
      )
    }
    root = createRoot(container)
    await act(async () => root.render(<AttachmentProbe />))
    expect(container.textContent).toBe('first')
    await act(async () => container.querySelector('button')?.click())
    expect(container.textContent).toBe('error')
    expect(read.mock.calls.map(([request]) => [request.expectedSha256, request.offset])).toEqual([
      [expectedSha256, 0],
      [expectedSha256, 5]
    ])
  })

  it.each([
    { newline: '\n', label: 'report', target: 'report.txt', edge: 4 },
    { newline: '', label: '报告[结果]\\', target: '报告.txt', edge: Buffer.byteLength('[报告\\') },
    {
      newline: '',
      label: 'Résumé',
      target: '报告.txt',
      edge: Buffer.byteLength('[Résumé](./%E'),
      malformed: true
    }
  ])('pages a package note without splitting the $label link', async (fixture) => {
    const invalidPrefix = fixture.malformed ? Buffer.from([0xff]) : Buffer.alloc(0)
    const introduction = fixture.newline ? 'See ' : ''
    const prefix = Buffer.concat([
      invalidPrefix,
      Buffer.from('引'),
      Buffer.from(
        'a'.repeat(
          PREVIEW_TEXT_MAX_BYTES -
            fixture.edge -
            introduction.length -
            fixture.newline.length -
            invalidPrefix.length -
            Buffer.byteLength('引')
        )
      ),
      Buffer.from(fixture.newline)
    ])
    const link = formatPackageNoteLink(fixture.label, packageNoteFileDestination(fixture.target))
    const tail = introduction + link
    await openAttachmentFixture(Buffer.concat([prefix, Buffer.from(tail)]))
    await changeAttachmentPage(() => root.render(<PackagePageProbe name="INTRODUCTION.MD " />))
    const page = (): HTMLPreElement => container.querySelector('pre')!
    const previous = (): HTMLButtonElement => container.querySelectorAll('button')[0]
    const next = (): HTMLButtonElement => container.querySelectorAll('button')[1]

    expect(page()?.dataset.end).toBe(String(prefix.length))
    expect(page().textContent).toBe(prefix.toString('utf8'))
    await changeAttachmentPage(() => next().click())
    expect(page().dataset.start).toBe(String(prefix.length))
    expect(page().textContent).toBe(tail)
    expect(next().disabled).toBe(true)
    await changeAttachmentPage(() => previous().click())
    expect(page().textContent).toBe(prefix.toString('utf8'))
    await changeAttachmentPage(() => next().click())
    expect(page().textContent).toBe(tail)
    expect(
      vi
        .mocked(window.api.packageAttachments.read)
        .mock.calls.map(([request]) => [request.expectedSha256, request.offset])
    ).toEqual([0, prefix.length, 0, prefix.length].map((offset) => ['a'.repeat(64), offset]))
  })

  it('advances when a link at the start of the page exceeds its budget', async () => {
    const link = formatPackageNoteLink('long label', './report.txt')
    await openAttachmentFixture(Buffer.from(link))
    await changeAttachmentPage(() => root.render(<PackagePageProbe maxBytes={8} />))
    const [, next] = container.querySelectorAll('button')
    expect(container.querySelector('pre')?.dataset.end).toBe('8')
    await changeAttachmentPage(() => next.click())
    expect(container.querySelector('pre')?.dataset.start).toBe('8')
    expect(container.querySelector('pre')?.textContent).toBe(link.slice(8, 16))
  })

  it('pages a case note at intact link boundaries using its request ID and digest', async () => {
    const prefix = '引😀\n'
    const link = '[report](./report.txt)'
    const bytes = Buffer.from(prefix + link)
    const read = vi.fn<CaseAttachmentApi['read']>(async ({ offset = 0, maxBytes, encoding }) => ({
      content: bytes.subarray(offset, offset + (maxBytes ?? bytes.length)).toString(encoding),
      size: bytes.length,
      encoding: 'base64',
      truncated: false
    }))
    window.api = { ...window.api, caseAttachments: { read } } as unknown as Window['api']
    root = createRoot(container)
    await act(async () => root.render(<PackagePageProbe source="caseAttachment" maxBytes={24} />))
    expect(container.querySelector('pre')?.textContent).toBe(prefix)
    const [, next] = container.querySelectorAll('button')
    await act(async () => next.click())
    expect(container.querySelector('pre')?.textContent).toBe(link)
    expect(container.querySelectorAll('button')[1].disabled).toBe(true)
    expect(read.mock.calls).toEqual(
      [0, Buffer.byteLength(prefix)].map((offset) => [
        {
          requestId: caseRequestId,
          attachmentId: 'att_1',
          expectedSha256: 'a'.repeat(64),
          encoding: 'base64',
          maxBytes: 24 + 8192,
          offset
        }
      ])
    )
    expect(window.api.previewResources.acquire).not.toHaveBeenCalled()
  })

  it('acquires case attachment capabilities without forwarding a project or session', () => {
    const path = caseAttachmentPreviewPath(caseRequestId, 'att_1', 'a'.repeat(64))
    expect(
      createManagedPreviewRequest({
        source: 'caseAttachment',
        projectId: 'archive-project',
        sessionId: 'archive-session',
        path,
        mimeType: 'application/pdf',
        maxBytes: 10
      })
    ).toEqual({ source: 'caseAttachment', path, mimeType: 'application/pdf', maxBytes: 10 })
  })

  it.each([
    ['packageAttachment', 'report.md', 'aaaa[label](./report.txt)'],
    ['local', 'introduction.md', 'aaaa[label](./report.txt)'],
    ['packageAttachment', 'introduction.md', 'aaa\\[label](./report.txt)']
  ] as const)('keeps the regular cutoff for %s %s with %s', async (source, name, content) => {
    const bytes = Buffer.from(content)
    await openAttachmentFixture(bytes)
    vi.mocked(window.api.previewResources.acquire).mockResolvedValue({
      id: 'local',
      url: 'https://preview.test/local',
      size: bytes.length,
      mimeType: 'text/plain',
      version: 1
    })
    vi.mocked(fetch).mockResolvedValue(
      new Response(Uint8Array.from(bytes.subarray(0, 11)), { status: 206 })
    )
    await changeAttachmentPage(() =>
      root.render(<PackagePageProbe source={source} name={name} maxBytes={8} />)
    )
    expect(container.querySelector('pre')?.dataset.end).toBe('8')
    expect(container.querySelector('pre')?.textContent).toBe(content.slice(0, 8))
  })

  it('releases the old resource while disconnected and reacquires only after recovery', async () => {
    root = createRoot(container)
    await act(async () => root.render(<Probe />))
    expect(container.textContent).toBe('group,count\nA,2')
    expect(window.api.previewResources.acquire).toHaveBeenCalledTimes(1)

    await act(async () => {
      useDesktopRuntimeRecoveryStore.setState({ phase: 'disconnected', epoch: 1 })
    })
    expect(container.textContent).toBe('loading')
    expect(window.api.previewResources.release).toHaveBeenCalledTimes(1)
    expect(window.api.previewResources.acquire).toHaveBeenCalledTimes(1)

    await act(async () => {
      useDesktopRuntimeRecoveryStore.setState({ phase: 'reconnecting', epoch: 2 })
    })
    expect(window.api.previewResources.acquire).toHaveBeenCalledTimes(1)
    await act(async () => {
      useDesktopRuntimeRecoveryStore.setState({ phase: 'connected' })
    })
    expect(window.api.previewResources.acquire).toHaveBeenCalledTimes(2)
    expect(container.textContent).toBe('group,count\nA,2')
  })

  it('opens a search match at its byte position and leaves ordinary previews at the beginning', async () => {
    const bytes = new TextEncoder().encode('group,count\nA,2')
    vi.mocked(fetch).mockImplementation(async (_url, options) => {
      const range = new Headers(options?.headers).get('Range')!
      const start = Number(range.match(/bytes=(\d+)/)![1])
      return new Response(bytes.slice(start), { status: 206 })
    })
    root = createRoot(container)
    await act(async () =>
      root.render(
        <PreviewInitialPosition value={{ offset: 6, startingLineNumber: 1 }}>
          <Probe />
        </PreviewInitialPosition>
      )
    )
    expect(container.textContent).toBe('count\nA,2')
    await act(async () => root.render(<Probe />))
    expect(container.textContent).toBe('group,count\nA,2')
  })

  it.each([
    ['artifact', '11112222', undefined],
    ['upload', '11112222', undefined],
    ['compute-output', '11112222', undefined],
    ['packageAttachment', '11112222', undefined],
    ['artifact', '11', undefined],
    ['upload', '11', undefined],
    ['artifact', '11112222', 'old'],
    ['upload', '11112222', 'old']
  ] as const)(
    'keeps %s pages on one version when the new head is %s (selection: %s)',
    async (source, newHead, selectedVersionId) => {
      const versions: Record<string, string> = { old: 'AAAABBBB', new: newHead }
      let head = 'old'
      let nextId = 0
      const resources = new Map<string, string>()
      vi.mocked(window.api.previewResources.acquire).mockImplementation(async (request) => {
        if (
          request.source !== 'artifact' &&
          request.source !== 'upload' &&
          request.source !== 'packageAttachment' &&
          request.source !== 'compute-output'
        ) {
          throw new Error('Expected a managed version request.')
        }
        // A capability pins the version resolved at acquisition, until release.
        const content = versions[('versionId' in request ? request.versionId : undefined) ?? head]
        const id = String(++nextId)
        const url = `https://preview.test/${id}`
        resources.set(url, content)
        return { id, url, size: content.length, mimeType: 'text/plain', version: nextId }
      })
      vi.mocked(window.api.previewResources.release).mockImplementation(async ({ resourceId }) => {
        resources.delete(`https://preview.test/${resourceId}`)
      })
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        const content = resources.get(String(input))
        if (content === undefined) throw new Error('Preview resource has been released.')
        const range = new Headers(init?.headers).get('range')?.match(/^bytes=(\d+)-(\d+)$/u)
        if (!range) throw new Error('Expected a byte range.')
        const begin = Number(range[1])
        const end = Math.min(Number(range[2]) + 1, content.length)
        return new Response(content.slice(begin, end), {
          status: 206,
          headers: { 'Content-Range': `bytes ${begin}-${end - 1}/${content.length}` }
        })
      })

      const PaginatedProbe = ({ fileId = 'file-1' }: { fileId?: string }): React.JSX.Element => {
        const state = usePreviewFileContent({
          projectId: 'project-1',
          ...(source === 'packageAttachment'
            ? { sessionId: 'session-1' }
            : source === 'compute-output'
              ? {}
              : { managedFileId: fileId, selectedVersionId }),
          source,
          path:
            source === 'packageAttachment'
              ? packageAttachmentPreviewPath(
                  pendingAttachmentPreviewId(caseRequestId, caseRequestId),
                  fileId.slice(-1).repeat(64)
                )
              : source === 'compute-output'
                ? 'compute-output:v1:project-1/session-1/hpc/job-1/featured/' + fileId + '.txt'
                : '/managed/file.txt',
          maxBytes: 4
        })
        return state.status === 'ready' ? (
          <>
            <button type="button" aria-label="Next page" onClick={state.pagination.nextPage}>
              {state.preview.content}
            </button>
            <button
              type="button"
              aria-label="Previous page"
              onClick={state.pagination.previousPage}
            />
          </>
        ) : (
          <div>{state.status === 'error' ? String(state.error) : state.status}</div>
        )
      }

      root = createRoot(container)
      await act(async () => root.render(<PaginatedProbe />))
      expect(container.textContent).toBe('AAAA')

      // Publish between completed page reads, before any refresh notification.
      head = 'new'
      await act(async () => container.querySelector('button')?.click())
      expect(container.textContent).toBe('BBBB')
      expect(window.api.previewResources.acquire).toHaveBeenCalledTimes(1)
      expect(window.api.previewResources.release).not.toHaveBeenCalled()

      await act(async () =>
        container.querySelector<HTMLButtonElement>('[aria-label="Previous page"]')?.click()
      )
      expect(container.textContent).toBe('AAAA')
      await act(async () => container.querySelector('button')?.click())
      expect(container.textContent).toBe('BBBB')

      // Identity switches start at zero, including returning to a previously paged file.
      await act(async () => root.render(<PaginatedProbe fileId="file-2" />))
      expect(container.textContent).toBe(selectedVersionId ? 'AAAA' : newHead.slice(0, 4))
      await act(async () => root.render(<PaginatedProbe />))
      expect(container.textContent).toBe(selectedVersionId ? 'AAAA' : newHead.slice(0, 4))
      expect(resources.size).toBe(1)

      head = 'old'
      await act(async () => root.render(<PaginatedProbe fileId="file-3" />))
      await act(async () => container.querySelector('button')?.click())
      expect(container.textContent).toBe('BBBB')
      head = 'new'
      // Refresh/retry uses the existing renderer-remount boundary.
      await act(async () => root.render(<PaginatedProbe key="refresh" fileId="file-3" />))
      expect(container.textContent).toBe(selectedVersionId ? 'AAAA' : newHead.slice(0, 4))
      expect(window.api.previewResources.acquire).toHaveBeenCalledTimes(5)
      expect(window.api.previewResources.release).toHaveBeenCalledTimes(4)
      await act(async () => root.render(null))
      expect(resources.size).toBe(0)
      expect(window.api.previewResources.release).toHaveBeenCalledTimes(5)
    }
  )

  it('does not describe an expired protocol capability as a missing file', async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 404 }))
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const FailureProbe = (): React.JSX.Element => {
      const state = usePreviewFileContent({ source: 'local', path: '/available.txt' })
      return <div>{state.status === 'error' ? String(state.error) : state.status}</div>
    }
    root = createRoot(container)
    await act(async () => root.render(<FailureProbe />))
    expect(container.textContent).not.toMatch(/ENOENT|no longer available/)
    expect(window.api.previewResources.release).toHaveBeenCalledOnce()
    log.mockRestore()
  })

  it('keeps project and session scope when acquiring a version-backed upload', async () => {
    root = createRoot(container)
    await act(async () => root.render(<Probe />))

    expect(window.api.previewResources.acquire).toHaveBeenCalledWith({
      projectId: 'project-1',
      source: 'upload',
      fileId: 'upload-file-1',
      versionId: 'upload-version-1'
    })
    expect(fetch).toHaveBeenCalledWith('https://preview.test/upload-file-1', {
      cache: 'no-store',
      headers: { Range: 'bytes=0-14' },
      signal: expect.any(AbortSignal)
    })
    expect(container.textContent).toBe('group,count\nA,2')
    expect(window.api.previewResources.release).not.toHaveBeenCalled()
    await act(async () => root.render(null))
    expect(window.api.previewResources.release).toHaveBeenCalledWith({
      resourceId: 'resource:upload-file-1'
    })
  })

  it.each(['unmount', 'switch', 'strict-mode'] as const)(
    'releases an acquisition completed after %s without reading it',
    async (action) => {
      const stale = {
        id: 'stale',
        url: 'https://preview.test/stale',
        size: 8,
        mimeType: 'text/plain',
        version: 1
      }
      let finishAcquire!: (resource: typeof stale) => void
      vi.mocked(window.api.previewResources.acquire).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishAcquire = resolve
          })
      )
      root = createRoot(container)
      await act(async () =>
        root.render(
          action === 'strict-mode' ? (
            <StrictMode>
              <Probe />
            </StrictMode>
          ) : (
            <Probe />
          )
        )
      )
      if (action !== 'strict-mode') {
        await act(async () =>
          root.render(action === 'unmount' ? null : <SwitchingProbe fileId="second" />)
        )
      }
      await act(async () => finishAcquire(stale))

      expect(window.api.previewResources.release).toHaveBeenCalledWith({ resourceId: 'stale' })
      expect(vi.mocked(fetch).mock.calls.some(([url]) => url === stale.url)).toBe(false)
      expect(
        vi
          .mocked(window.api.previewResources.release)
          .mock.calls.filter(([request]) => request.resourceId === 'stale')
      ).toHaveLength(1)
    }
  )

  it.each(['local', 'notebook-input'] as const)(
    'continues releasing %s resources after each read',
    async (source) => {
      const PathProbe = (): React.JSX.Element => {
        const state = usePreviewFileContent({
          source,
          path: '/input.txt',
          projectId: 'project-1',
          sessionId: 'session-1'
        })
        return <div>{state.status}</div>
      }
      vi.mocked(window.api.previewResources.acquire).mockResolvedValue({
        id: 'path',
        url: 'https://preview.test/path',
        size: 15,
        mimeType: 'text/plain',
        version: 1
      })
      root = createRoot(container)
      await act(async () => root.render(<PathProbe />))
      expect(container.textContent).toBe('ready')
      expect(window.api.previewResources.release).toHaveBeenCalledExactlyOnceWith({
        resourceId: 'path'
      })
    }
  )

  it('does not leave concurrent direct preview reads when switching files', async () => {
    let activeDirectReads = 0
    vi.mocked(window.api.uploads.readPreview).mockImplementation(
      () =>
        new Promise(() => {
          activeDirectReads += 1
        })
    )
    const signals: AbortSignal[] = []
    vi.mocked(fetch).mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal
          if (!(signal instanceof AbortSignal)) throw new Error('Preview fetch signal is missing.')
          signals.push(signal)
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )
    root = createRoot(container)

    await act(async () => root.render(<SwitchingProbe fileId="first" />))
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    await act(async () => root.render(<SwitchingProbe fileId="second" />))
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))

    expect(activeDirectReads).toBeLessThanOrEqual(1)
    expect(signals[0]?.aborted).toBe(true)
    expect(window.api.previewResources.release).toHaveBeenCalledWith({
      resourceId: 'resource:first'
    })
  })

  it('does not expose old page offsets when returning while another file is still loading', async () => {
    root = createRoot(container)
    await act(async () => root.render(<SwitchingProbe fileId="first" />))
    expect(container.textContent).toBe('ready')
    vi.mocked(fetch).mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        })
    )
    await act(async () => root.render(<SwitchingProbe fileId="second" />))
    expect(container.textContent).toBe('loading')
    await act(async () => root.render(<SwitchingProbe fileId="first" />))
    expect(container.textContent).toBe('loading')
  })

  it('requests the next UTF-8 page from the previous byte boundary', async () => {
    vi.mocked(window.api.previewResources.acquire).mockResolvedValue({
      id: 'resource:utf8',
      url: 'https://preview.test/utf8',
      size: 8,
      mimeType: 'text/plain',
      version: 1
    })
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(new TextEncoder().encode('abcé'), { status: 206 }))
      .mockResolvedValueOnce(new Response(new TextEncoder().encode('xyz'), { status: 206 }))

    const PaginatedProbe = (): React.JSX.Element => {
      const state = usePreviewFileContent({
        projectId: 'project-1',
        sessionId: 'session-1',
        source: 'upload',
        managedFileId: 'utf8-file',
        path: '/managed/utf8.txt',
        maxBytes: 4
      })
      return state.status === 'ready' ? (
        <button type="button" onClick={state.pagination.nextPage}>
          {state.preview.content}
        </button>
      ) : (
        <div>{state.status}</div>
      )
    }

    root = createRoot(container)
    await act(async () => root.render(<PaginatedProbe />))
    expect(container.textContent).toBe('abcé')

    await act(async () => container.querySelector('button')?.click())

    expect(fetch).toHaveBeenLastCalledWith(
      'https://preview.test/utf8',
      expect.objectContaining({ headers: { Range: 'bytes=5-7' } })
    )
    expect(container.textContent).toBe('xyz')
  })
})
