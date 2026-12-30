// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
  type RenderResult
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  toPersistedPreviewState,
  toRestoredSlice
} from '@/lib/preview-persistence/preview-persistence'
import { useDesktopRuntimeRecoveryStore } from '@/stores/desktop-runtime-recovery-store'
import { usePreviewWorkbenchStore, type PreviewFileItem } from '@/stores/preview-workbench-store'
import {
  formatPackageNoteLink,
  packageAttachmentPreviewPath,
  packageNoteFileDestination,
  packageNoteResourceDestination,
  type PackageAttachmentApi,
  type PackageAttachmentGroup
} from '../../../../../../shared/package-attachment'
import { normalizePersistedPreviewState } from '../../../../../../shared/preview-state'
import { useWorkspaceTabs, previewTab } from '@/stores/workspace-tabs-store'
import { openPackageAttachment } from '@/lib/package-attachments/package-attachment-actions'
import { resolveIntroductionImage } from '@/lib/package-attachments/use-package-introduction'
import { PREVIEW_TEXT_MAX_BYTES } from '../usePreviewFileContent'
import { PackageNoteMarkdown } from '../PackageNoteMarkdown'
import { MarkdownPreviewRenderer } from './MarkdownPreview'

const richRenderer = vi.hoisted(() => ({ fail: false }))
vi.mock('streamdown', async (importOriginal) => {
  const original = await importOriginal<typeof import('streamdown')>()
  return {
    ...original,
    Streamdown: (props: import('streamdown').StreamdownProps) => {
      if (richRenderer.fail) throw new Error('Rich Markdown failed')
      return <original.Streamdown {...props} />
    }
  }
})

const note = {
  id: 'att_note',
  name: 'introduction.md',
  originalName: 'introduction.md',
  sha256: 'a'.repeat(64),
  mimeType: 'text/markdown',
  categoryId: null,
  addedAt: '2026-12-02T08:09:00Z',
  size: 256
}
const ordinary = {
  ...note,
  id: 'att_ordinary',
  name: 'att_ordinary-introduction.md',
  sha256: 'b'.repeat(64),
  size: PREVIEW_TEXT_MAX_BYTES + 1,
  resource: { kind: 'skill' as const, id: 'local-skill', name: 'Skill' }
}
const file = { ...note, id: 'att_data', name: 'Data [1]#.csv', originalName: 'Data.csv' }
const plot = { ...note, id: 'att_plot', name: 'Data [1].png', mimeType: 'image/png', size: 4 }
const connector = { kind: 'connector' as const, id: 'tools/catalog#1', name: 'Tools' }
const group: PackageAttachmentGroup = {
  title: 'Package',
  readOnly: true,
  index: {
    schemaVersion: 1,
    projectId: 'project-1',
    sessionId: 'session-1',
    revision: 1,
    categories: [],
    files: [note, ordinary, file, plot],
    resourceReferences: [connector]
  }
}
const attachmentPathPrefixes = ['', './', 'attachment/', './attachment/']
const content = [
  formatPackageNoteLink('Data', './attachment/' + packageNoteFileDestination(file.name).slice(2)),
  formatPackageNoteLink('Tools', packageNoteResourceDestination(connector)),
  '[External](https://example.test)',
  '[Script](javascript:alert%281%29)',
  '![Remote image](https://example.test/image.png)'
].join('\n\n')

function failRichMarkdown(): void {
  richRenderer.fail = true
  vi.spyOn(console, 'error').mockImplementation(() => {})
}

describe('Package note preview', () => {
  const read = vi.fn<PackageAttachmentApi['read']>()
  const acquire = vi.fn()
  const readRange = vi.fn()
  const release = vi.fn()
  const plotPath = packageAttachmentPreviewPath(plot.id, plot.sha256)
  const readMarkdown = (markdown: string): void => {
    read.mockResolvedValue({
      content: markdown,
      encoding: 'utf8',
      size: markdown.length,
      truncated: false
    })
  }

  beforeEach(() => {
    useDesktopRuntimeRecoveryStore.setState({ phase: 'connected', epoch: 0, closing: false })
    usePreviewWorkbenchStore.setState({ items: [], activeItemId: undefined })
    richRenderer.fail = false
    vi.resetAllMocks()
    readMarkdown(content)
    acquire.mockImplementation(async ({ path }) => ({
      id: path,
      mimeType: plot.mimeType,
      size: plot.size
    }))
    readRange.mockResolvedValue({
      begin: 0,
      end: plot.size,
      total: plot.size,
      data: new Uint8Array(plot.size)
    })
    release.mockResolvedValue(undefined)
    vi.stubGlobal('api', {
      packageAttachments: { list: vi.fn().mockResolvedValue([group]), read },
      previewResources: { acquire, readRange, release }
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const open = (attachment: typeof note): PreviewFileItem => {
    openPackageAttachment(group, attachment)
    const item = usePreviewWorkbenchStore.getState().items.at(-1)
    if (item?.type !== 'file') throw new Error('Expected a file preview')
    return item
  }

  const renderFile = (item: PreviewFileItem): RenderResult =>
    render(<MarkdownPreviewRenderer item={item} />)

  it('routes a Markdown link through the imported attachment reader', async () => {
    const project = group.index.projectId
    useWorkspaceTabs.setState({ projects: {} })
    usePreviewWorkbenchStore.getState().activateProject(project)
    renderFile(open(note))
    fireEvent.click(await screen.findByRole('link', { name: 'Data' }))
    const fileId = usePreviewWorkbenchStore.getState().activeItemId!
    expect(useWorkspaceTabs.getState().projects[project].conversation.active).toBe(
      previewTab(fileId)
    )
  })

  it.each(['new', 'restored', 'legacy'])(
    'uses ordinary Markdown for a %s resource named introduction.md',
    async (kind) => {
      let item = open(ordinary)
      expect(item.name).toBe('introduction.md')
      if (kind === 'restored') {
        const saved = normalizePersistedPreviewState(
          toPersistedPreviewState(usePreviewWorkbenchStore.getState())
        )
        const restored = toRestoredSlice(saved).items?.[0]
        if (restored?.type !== 'file') throw new Error('Expected a restored file preview')
        expect(restored.isPackageNote).toBe(false)
        expect(restored.attachmentResource).toEqual({ kind: 'skill', importedSession: true })
        item = { ...restored, projectId: group.index.projectId }
      }

      const { container } = renderFile(
        kind === 'legacy' ? { ...item, isPackageNote: undefined } : item
      )
      await screen.findByText('External')

      expect(read).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ attachmentId: ordinary.id, encoding: 'utf8' })
      )
      expect(container.querySelector('button[role="link"]')).toBeNull()
    }
  )

  it('opens indexed file and resource links when rich Markdown fails', async () => {
    failRichMarkdown()
    const { container } = renderFile(open(note))
    await screen.findByRole('link', { name: 'Data' })
    const fallback = container.querySelector<HTMLElement>('[data-agent-markdown-fallback]')!
    expect(fallback.textContent).toContain('External')
    expect(fallback.textContent).toContain('Script')
    expect(fallback.querySelector('a, img')).toBeNull()
    const links = within(fallback)
    expect(links.getAllByRole('link').map((link) => link.textContent)).toEqual(['Data', 'Tools'])
    fireEvent.click(links.getByRole('link', { name: 'Data' }))
    fireEvent.click(links.getByRole('link', { name: 'Tools' }))
    expect(usePreviewWorkbenchStore.getState().items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: packageAttachmentPreviewPath(file.id, file.sha256) }),
        expect.objectContaining({ toolKind: 'package-resource', packageResource: connector })
      ])
    )
  })

  it.each(['rich', 'fallback'])(
    'resolves all four resource path forms in %s Markdown',
    async (mode) => {
      if (mode === 'fallback') failRichMarkdown()
      const path = packageNoteResourceDestination(connector).slice(2)
      const markdown = attachmentPathPrefixes
        .map((prefix, i) => formatPackageNoteLink(`Resource ${i}`, prefix + path))
        .join('\n\n')
      readMarkdown(markdown)
      renderFile(open(note))
      await screen.findByRole('link', { name: 'Resource 0' })
      for (let i = 0; i < attachmentPathPrefixes.length; i++) {
        fireEvent.click(screen.getByRole('link', { name: `Resource ${i}` }))
        const { items, activeItemId } = usePreviewWorkbenchStore.getState()
        expect(items.find(({ id }) => id === activeItemId)).toEqual(
          expect.objectContaining({
            toolKind: 'package-resource',
            packageResource: connector
          })
        )
      }
    }
  )

  it.each(['rich', 'fallback'])(
    'reads repeated aliases once per attachment digest in %s Markdown',
    async (mode) => {
      if (mode === 'fallback') failRichMarkdown()
      const createUrl = vi
        .spyOn(URL, 'createObjectURL')
        .mockReturnValueOnce('blob:original')
        .mockReturnValue('blob:replacement')
      const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
      const markdown = attachmentPathPrefixes
        .map((prefix, i) => `![Figure ${i}](${prefix}${encodeURIComponent(plot.name)})`)
        .join('\n\n')
      const preview = (sha256: string): React.JSX.Element => (
        <PackageNoteMarkdown
          content={markdown}
          onOpenLink={() => true}
          resolveImage={resolveIntroductionImage({ ...group.index, files: [{ ...plot, sha256 }] })}
        />
      )
      const { rerender, unmount } = render(preview(plot.sha256))
      await screen.findByRole('img', { name: 'Figure 3' })
      expect(acquire).toHaveBeenCalledOnce()
      expect(readRange).toHaveBeenCalledOnce()
      expect(screen.getAllByRole('img').map((image) => image.getAttribute('src'))).toEqual(
        attachmentPathPrefixes.map(() => 'blob:original')
      )
      rerender(preview(plot.sha256))
      expect(acquire).toHaveBeenCalledOnce()

      await act(async () => rerender(preview('b'.repeat(64))))
      expect(acquire).toHaveBeenCalledTimes(2)
      expect(readRange).toHaveBeenCalledTimes(2)
      expect(createUrl).toHaveBeenCalledTimes(2)
      expect(revokeUrl.mock.calls).toEqual([['blob:original']])
      expect(screen.getByRole('img', { name: 'Figure 3' }).getAttribute('src')).toBe(
        'blob:replacement'
      )
      unmount()
      expect(revokeUrl.mock.calls).toEqual([['blob:original'], ['blob:replacement']])
      expect(release.mock.calls).toEqual(
        ['a', 'b'].map((digest) => [
          { resourceId: packageAttachmentPreviewPath(plot.id, digest.repeat(64)) }
        ])
      )
    }
  )

  it.each(['rich', 'fallback'])(
    'renders presentation images without a business action in %s Markdown',
    async (mode) => {
      if (mode === 'fallback') failRichMarkdown()
      const url = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:decorative')
      const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
      const open = vi.fn(() => true)
      const asset = {
        path: 'assets/logo.png',
        size: 3,
        mimeType: 'image/png',
        file: new File(['png'], 'logo.png')
      }
      const { unmount } = render(
        <PackageNoteMarkdown
          content={'![Logo](./assets/logo.png)\n\n[![Icon](assets/logo.png)](./report.csv)'}
          assets={[asset]}
          onOpenLink={open}
        />
      )
      expect((await screen.findByRole('img', { name: 'Logo' })).closest('button')).toBeNull()
      fireEvent.click(screen.getByRole('img', { name: 'Icon' }))
      expect(open).toHaveBeenCalledExactlyOnceWith('./report.csv')
      expect(url).toHaveBeenCalledOnce()
      unmount()
      expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:decorative')
    }
  )

  it.each(['before leaving', 'while leaving'])(
    'does not remount a revoked URL when the read finishes %s the viewport',
    async (timing) => {
      let intersect!: (visible: boolean) => void
      vi.stubGlobal(
        'IntersectionObserver',
        class {
          constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
            intersect = (visible) => callback([{ isIntersecting: visible }])
          }
          observe = vi.fn()
          disconnect = vi.fn()
        }
      )
      const created = Promise.withResolvers<void>()
      vi.spyOn(URL, 'createObjectURL')
        .mockImplementationOnce(() => {
          created.resolve()
          return 'blob:first'
        })
        .mockReturnValue('blob:next')
      const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
      const first = Promise.withResolvers<typeof plot>()
      acquire.mockReturnValueOnce(first.promise)
      render(
        <PackageNoteMarkdown
          content={`![Chart](${packageNoteFileDestination(plot.name)})`}
          onOpenLink={() => false}
          resolveImage={resolveIntroductionImage(group.index)}
        />
      )
      await waitFor(() => expect(intersect).toBeDefined())
      await act(async () => intersect(true))
      if (timing === 'before leaving') {
        await act(async () => first.resolve(plot))
        expect(screen.getByRole('img').getAttribute('src')).toBe('blob:first')
        await act(async () => intersect(false))
      } else {
        await act(async () => {
          intersect(false)
          first.resolve(plot)
          // Let the pending read finish before React commits the visibility change.
          await created.promise
        })
      }
      expect(revoke).toHaveBeenCalledWith('blob:first')
      const pending = Promise.withResolvers<typeof plot>()
      acquire.mockReturnValueOnce(pending.promise)
      await act(async () => intersect(true))
      expect(screen.queryByRole('img')).toBeNull()
      await act(async () => pending.resolve(plot))
      expect(screen.getByRole('img').getAttribute('src')).toBe('blob:next')
    }
  )

  it('releases a pending image acquisition after the introduction closes', async () => {
    const pending = Promise.withResolvers<{ id: string; size: number; mimeType: string }>()
    acquire.mockReturnValue(pending.promise)
    const objectUrl = vi.spyOn(URL, 'createObjectURL')
    const { unmount } = render(
      <PackageNoteMarkdown
        content={`![Pending](${packageNoteFileDestination(plot.name)})`}
        onOpenLink={() => false}
        resolveImage={resolveIntroductionImage({ ...group.index, files: [plot] })}
      />
    )
    await waitFor(() => expect(acquire).toHaveBeenCalledOnce())
    unmount()
    await act(async () =>
      pending.resolve({ id: 'pending', size: plot.size, mimeType: plot.mimeType })
    )
    expect(release).toHaveBeenCalledExactlyOnceWith({ resourceId: 'pending' })
    expect(readRange).not.toHaveBeenCalled()
    expect(objectUrl).not.toHaveBeenCalled()
  })

  it('pins an inline Markdown image to the indexed attachment and releases it', async () => {
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fixture/plot')
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    readMarkdown(
      [
        '# Station summary',
        '![Verified chart](./attachment/Data%20%5B1%5D.png)',
        '![Outside chart](https://example.test/external.png)',
        '[Go to station summary](#station-summary)'
      ].join('\n\n')
    )
    const { container, unmount } = renderFile(open(note))
    const chart = await screen.findByRole('img', { name: 'Verified chart' })
    expect(chart.getAttribute('src')).toBe('blob:fixture/plot')
    expect(createObjectURL).toHaveBeenCalledOnce()
    expect(readRange).toHaveBeenCalledExactlyOnceWith({
      resourceId: plotPath,
      begin: 0,
      end: plot.size
    })
    expect(acquire).toHaveBeenCalledExactlyOnceWith({
      source: 'packageAttachment',
      projectId: group.index.projectId,
      sessionId: group.index.sessionId,
      path: plotPath,
      imagePreview: true,
      mimeType: plot.mimeType
    })
    const imageLink = screen.getByRole('link', { name: 'Verified chart' })
    imageLink.focus()
    expect(document.activeElement).toBe(imageLink)
    fireEvent.click(imageLink)
    const { items, activeItemId } = usePreviewWorkbenchStore.getState()
    expect(items.find(({ id }) => id === activeItemId)).toMatchObject({
      type: 'file',
      path: plotPath
    })
    expect(container.querySelector('img[src="https://example.test/external.png"]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Load media from example\.test/ }))
    expect(screen.getByRole('img', { name: 'Outside chart' }).getAttribute('src')).toBe(
      'https://example.test/external.png'
    )
    fireEvent.click(screen.getByRole('link', { name: 'Go to station summary' }))
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Station summary' }))
    unmount()
    expect(release).toHaveBeenCalledExactlyOnceWith({ resourceId: plotPath })
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:fixture/plot')
  })

  it.each(['rich', 'fallback'])(
    'keeps the authored link around an image in %s Markdown',
    async (mode) => {
      if (mode === 'fallback') failRichMarkdown()
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:plot')
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
      const plot = new File(['plot'], 'plot.png', { type: 'image/png' })
      const open = vi.fn<(destination: string) => boolean>(() => true)
      const markdown = [
        '![Bare plot](plot.png)',
        '[**![Data plot](plot.png)**](data.csv)',
        '[![External plot](plot.png)](https://example.test)',
        '[![Blocked plot](plot.png)](javascript:blocked)',
        '![Missing plot](missing.png)'
      ].join('\n\n')
      render(
        <PackageNoteMarkdown
          content={markdown}
          onOpenLink={open}
          resolveImage={(source) =>
            source === 'plot.png' ? { file: plot, mimeType: plot.type } : undefined
          }
        />
      )

      await screen.findByRole('link', { name: 'Bare plot' })
      expect(screen.queryByRole('link', { name: 'Missing plot' })).toBeNull()
      for (const name of ['Bare plot', 'Data plot', 'External plot', 'Blocked plot']) {
        const image = screen.getByRole('img', { name })
        expect(
          image.closest('[role="link"]')?.parentElement?.closest('a,[role="link"]')
        ).toBeFalsy()
        fireEvent.click(image)
      }
      expect(open.mock.calls).toEqual([['plot.png'], ['data.csv']])
    }
  )

  it('resets Markdown source mode across file switches and routes reveals only to the active view', async () => {
    const { preloadSourceEditor } = await import('@/components/source-editor/source-loader')
    const { noteView } = await import('@/components/source-editor/test-helpers')
    const { requestAnnotationReveal } = await import('../../annotations/annotation-reveal')
    await preloadSourceEditor()
    const encoder = new TextEncoder()
    const files: Record<string, Uint8Array> = {
      '/project/first.md': encoder.encode('# First heading\n\n**raw token**'),
      '/project/second.md': encoder.encode('# Second file')
    }
    vi.stubGlobal('api', {
      previewResources: {
        acquire: vi.fn(async ({ path }: { path: string }) => ({
          id: path,
          url: `https://preview.test${path}`,
          size: files[path].length,
          mimeType: 'text/markdown',
          version: 1
        })),
        release: vi.fn().mockResolvedValue(undefined)
      }
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const path = new URL(input).pathname
        const bytes = files[path]
        return new Response(new Uint8Array(bytes), {
          status: 206,
          headers: { 'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}` }
        })
      })
    )
    const first: PreviewFileItem = {
      id: 'md-1',
      type: 'file',
      title: 'first.md',
      name: 'first.md',
      path: '/project/first.md',
      format: 'markdown',
      source: 'local',
      projectId: 'project-1',
      sessionId: 'session-1'
    }
    const second: PreviewFileItem = {
      ...first,
      id: 'md-2',
      title: 'second.md',
      name: 'second.md',
      path: '/project/second.md'
    }
    const annotation = {
      id: 'ann-source',
      kind: 'text' as const,
      target: 'agent' as const,
      quote: '**raw token**',
      source: {
        kind: 'project-file' as const,
        projectId: 'project-1',
        path: '/project/first.md',
        name: 'first.md'
      }
    }
    const ui = render(<MarkdownPreviewRenderer item={first} activeAnnotations={[annotation]} />)
    await screen.findByRole('heading', { name: 'First heading' })
    fireEvent.click(screen.getByRole('button', { name: 'Source' }))
    const sourceBox = await screen.findByRole('textbox', { name: 'first.md' })
    expect(sourceBox).toBeTruthy()
    // Source view is active and owns reveal; the hidden Preview surface must not intercept it.
    const dispatch = vi.spyOn(noteView(sourceBox), 'dispatch')
    await act(async () => requestAnnotationReveal(annotation))
    await waitFor(() => expect(dispatch).toHaveBeenCalled())
    expect(screen.queryByText('The exact annotation location could not be found.')).toBeNull()

    // Switching to another file resets back to Preview mode (no stale Source view).
    ui.rerender(<MarkdownPreviewRenderer item={second} />)
    await screen.findByRole('heading', { name: 'Second file' })
    expect(screen.getByRole('button', { name: 'Preview' }).getAttribute('aria-pressed')).toBe(
      'true'
    )
    expect(screen.queryByRole('textbox', { name: 'second.md' })).toBeNull()
    ui.rerender(<MarkdownPreviewRenderer item={first} />)
    await screen.findByRole('heading', { name: 'First heading' })
    expect(screen.queryByRole('textbox', { name: 'first.md' })).toBeNull()
  })
})
