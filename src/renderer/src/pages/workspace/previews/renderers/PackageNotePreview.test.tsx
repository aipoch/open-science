// @vitest-environment jsdom
import { fireEvent, getAllByRole, getByRole, queryByRole } from '@testing-library/dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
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
    files: [note, ordinary, file],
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

describe('Package note preview', () => {
  let container: HTMLDivElement
  let root: Root
  const read = vi.fn<PackageAttachmentApi['read']>(async ({ encoding = 'utf8' }) => ({
    content: encoding === 'base64' ? btoa(content) : content,
    encoding,
    size: content.length,
    truncated: false
  }))

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    useDesktopRuntimeRecoveryStore.setState({ phase: 'connected', epoch: 0, closing: false })
    usePreviewWorkbenchStore.setState({ items: [], activeItemId: undefined })
    read.mockClear()
    richRenderer.fail = false
    window.api = {
      packageAttachments: { list: vi.fn().mockResolvedValue([group]), read }
    } as unknown as Window['api']
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const open = (attachment: typeof note): PreviewFileItem => {
    openPackageAttachment(group, attachment)
    const item = usePreviewWorkbenchStore.getState().items.at(-1)
    if (item?.type !== 'file') throw new Error('Expected a file preview')
    return item
  }

  const render = async (item: PreviewFileItem): Promise<void> => {
    await act(async () => root.render(<MarkdownPreviewRenderer item={item} />))
  }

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

      await render(kind === 'legacy' ? { ...item, isPackageNote: undefined } : item)

      expect(read).toHaveBeenCalledTimes(1)
      expect(read).toHaveBeenCalledWith(
        expect.objectContaining({ attachmentId: ordinary.id, encoding: 'utf8' })
      )
      expect(container.querySelector('button[role="link"]')).toBeNull()
    }
  )

  it('opens indexed file and resource links when rich Markdown fails', async () => {
    richRenderer.fail = true
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await render(open(note))

    const fallback = container.querySelector('[data-agent-markdown-fallback]') as HTMLElement
    expect(fallback.textContent).toContain('External')
    expect(fallback.textContent).toContain('Script')
    expect(fallback.querySelector('a, img')).toBeNull()
    expect(getAllByRole(fallback, 'link').map((link) => link.textContent)).toEqual([
      'Data',
      'Tools'
    ])
    await act(async () => getByRole(fallback, 'link', { name: 'Data' }).click())
    await act(async () => getByRole(fallback, 'link', { name: 'Tools' }).click())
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
      richRenderer.fail = mode === 'fallback'
      if (richRenderer.fail) vi.spyOn(console, 'error').mockImplementation(() => {})
      const path = packageNoteResourceDestination(connector).slice(2)
      const markdown = attachmentPathPrefixes
        .map((prefix, i) => formatPackageNoteLink(`Resource ${i}`, prefix + path))
        .join('\n\n')
      read.mockResolvedValueOnce({
        content: markdown,
        encoding: 'utf8',
        size: markdown.length,
        truncated: false
      })
      await render(open(note))
      for (let i = 0; i < attachmentPathPrefixes.length; i++) {
        await act(async () => getByRole(container, 'link', { name: `Resource ${i}` }).click())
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
      richRenderer.fail = mode === 'fallback'
      if (richRenderer.fail) vi.spyOn(console, 'error').mockImplementation(() => {})
      const acquire = vi.fn(async ({ path }: { path: string }) => ({
        id: path,
        mimeType: 'image/png',
        size: 4
      }))
      const readRange = vi.fn().mockResolvedValue({
        begin: 0,
        end: 4,
        total: 4,
        data: new Uint8Array(4)
      })
      const release = vi.fn().mockResolvedValue(undefined)
      Object.assign(window.api, { previewResources: { acquire, readRange, release } })
      const createUrl = vi
        .spyOn(URL, 'createObjectURL')
        .mockReturnValueOnce('blob:original')
        .mockReturnValue('blob:replacement')
      const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
      const markdown = Array.from(
        { length: 33 },
        (_, i) =>
          `![Figure ${i}](${attachmentPathPrefixes[i % attachmentPathPrefixes.length]}plot.png)`
      ).join('\n\n')
      const openLink = vi.fn(() => true)
      const renderDigest = async (sha256: string): Promise<void> => {
        const image = {
          ...note,
          id: 'att_plot',
          name: 'plot.png',
          mimeType: 'image/png',
          size: 4,
          sha256
        }
        const index = { ...group.index, files: [note, image] }
        await act(async () =>
          root.render(
            <PackageNoteMarkdown
              content={markdown}
              onOpenLink={openLink}
              resolveImage={resolveIntroductionImage(index, index)}
            />
          )
        )
      }
      await renderDigest('a'.repeat(64))
      expect([acquire.mock.calls.length, readRange.mock.calls.length]).toEqual([1, 1])
      expect(getAllByRole(container, 'img')).toHaveLength(33)
      expect(getByRole(container, 'img', { name: 'Figure 32' }).getAttribute('src')).toBe(
        'blob:original'
      )
      await renderDigest('a'.repeat(64))
      expect(acquire).toHaveBeenCalledTimes(1)

      await renderDigest('b'.repeat(64))
      expect(acquire).toHaveBeenCalledTimes(2)
      expect(readRange).toHaveBeenCalledTimes(2)
      expect(createUrl).toHaveBeenCalledTimes(2)
      expect(revokeUrl.mock.calls).toEqual([['blob:original']])
      expect(getByRole(container, 'img', { name: 'Figure 32' }).getAttribute('src')).toBe(
        'blob:replacement'
      )
      await act(async () => root.render(null))
      expect(revokeUrl.mock.calls).toEqual([['blob:original'], ['blob:replacement']])
      expect(release.mock.calls).toEqual(
        ['a', 'b'].map((digest) => [
          { resourceId: packageAttachmentPreviewPath('att_plot', digest.repeat(64)) }
        ])
      )
    }
  )

  it('releases a pending image acquisition after the introduction closes', async () => {
    const pending = Promise.withResolvers<{ id: string; size: number; mimeType: string }>()
    const acquire = vi.fn(() => pending.promise)
    const readRange = vi.fn()
    const release = vi.fn().mockResolvedValue(undefined)
    Object.assign(window.api, { previewResources: { acquire, readRange, release } })
    const objectUrl = vi.spyOn(URL, 'createObjectURL')
    await act(async () =>
      root.render(
        <PackageNoteMarkdown
          content="![Pending](plot.png)"
          onOpenLink={() => false}
          resolveImage={() => ({
            source: 'packageAttachment',
            projectId: group.index.projectId,
            sessionId: group.index.sessionId,
            path: packageAttachmentPreviewPath('att_plot', 'a'.repeat(64)),
            mimeType: 'image/png',
            size: 4
          })}
        />
      )
    )
    expect(acquire).toHaveBeenCalledOnce()
    await act(async () => root.render(null))
    await act(async () => pending.resolve({ id: 'pending', size: 4, mimeType: 'image/png' }))
    expect(release).toHaveBeenCalledExactlyOnceWith({ resourceId: 'pending' })
    expect(readRange).not.toHaveBeenCalled()
    expect(objectUrl).not.toHaveBeenCalled()
  })

  it('pins an inline Markdown image to the indexed attachment and releases it', async () => {
    const image = {
      ...note,
      id: 'att_plot',
      name: 'Data [1].png',
      mimeType: 'image/png',
      sha256: 'c'.repeat(64)
    }
    const url = 'open-science-preview://fixture/plot'
    const acquire = vi.fn().mockResolvedValue({
      id: 'plot-preview',
      url,
      mimeType: 'image/png',
      size: image.size,
      expiresAt: Date.now() + 1000
    })
    const release = vi.fn().mockResolvedValue(undefined)
    const readRange = vi.fn().mockResolvedValue({
      begin: 0,
      end: image.size,
      total: image.size,
      data: new Uint8Array(image.size)
    })
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fixture/plot')
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    Object.assign(window.api, {
      previewResources: { acquire, release, readRange },
      packageAttachments: {
        list: vi
          .fn()
          .mockResolvedValue([{ ...group, index: { ...group.index, files: [note, image] } }]),
        read
      }
    })
    const markdown = [
      '# Station summary',
      '![Verified chart](./attachment/Data%20%5B1%5D.png)',
      '![Outside chart](https://example.test/external.png)',
      '[Go to station summary](#station-summary)'
    ].join('\n\n')
    read.mockResolvedValueOnce({
      content: markdown,
      encoding: 'utf8',
      size: markdown.length,
      truncated: false
    })
    await render(open(note))
    expect(getByRole(container, 'img', { name: 'Verified chart' }).getAttribute('src')).toBe(
      'blob:fixture/plot'
    )
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(readRange).toHaveBeenCalledExactlyOnceWith({
      resourceId: 'plot-preview',
      begin: 0,
      end: image.size
    })
    expect(acquire).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        projectId: group.index.projectId,
        sessionId: group.index.sessionId,
        path: packageAttachmentPreviewPath(image.id, image.sha256)
      })
    )
    const imageLink = getByRole(container, 'link', { name: 'Verified chart' })
    imageLink.focus()
    expect(document.activeElement).toBe(imageLink)
    await act(async () => imageLink.click())
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe(
      usePreviewWorkbenchStore
        .getState()
        .items.find(
          (item) =>
            item.type === 'file' &&
            item.path === packageAttachmentPreviewPath(image.id, image.sha256)
        )?.id
    )
    expect(container.querySelector('img[src="https://example.test/external.png"]')).toBeNull()
    await act(async () =>
      getByRole(container, 'button', { name: /Load media from example\.test/ }).click()
    )
    expect(getByRole(container, 'img', { name: 'Outside chart' }).getAttribute('src')).toBe(
      'https://example.test/external.png'
    )
    await act(async () => getByRole(container, 'link', { name: 'Go to station summary' }).click())
    expect(document.activeElement).toBe(
      getByRole(container, 'heading', { name: 'Station summary' })
    )
    await act(async () => root.render(null))
    expect(release).toHaveBeenCalledExactlyOnceWith({ resourceId: 'plot-preview' })
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:fixture/plot')
  })

  it.each(['rich', 'fallback'])(
    'keeps the authored link around an image in %s Markdown',
    async (mode) => {
      richRenderer.fail = mode === 'fallback'
      if (richRenderer.fail) vi.spyOn(console, 'error').mockImplementation(() => {})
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
      await act(async () =>
        root.render(
          <PackageNoteMarkdown
            content={markdown}
            onOpenLink={open}
            resolveImage={(source) =>
              source === 'plot.png' ? { file: plot, mimeType: plot.type } : undefined
            }
          />
        )
      )

      getByRole(container, 'link', { name: 'Bare plot' })
      expect(queryByRole(container, 'link', { name: 'Missing plot' })).toBeNull()
      for (const name of ['Bare plot', 'Data plot', 'External plot', 'Blocked plot']) {
        const image = getByRole(container, 'img', { name })
        expect(
          image.closest('[role="link"]')?.parentElement?.closest('a,[role="link"]')
        ).toBeFalsy()
        await act(async () => fireEvent.click(image))
      }
      expect(open.mock.calls).toEqual([['plot.png'], ['data.csv']])
    }
  )
})
