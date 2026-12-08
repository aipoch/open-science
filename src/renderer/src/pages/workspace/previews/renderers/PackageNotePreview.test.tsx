// @vitest-environment jsdom
import { getAllByRole, getByRole } from '@testing-library/dom'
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
import { PREVIEW_TEXT_MAX_BYTES } from '../usePreviewFileContent'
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
const content = [
  formatPackageNoteLink('Data', packageNoteFileDestination(file.name)),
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

  it('opens canonical note links from legacy tabs with the pinned index', async () => {
    await render({ ...open(note), isPackageNote: undefined })
    await act(async () => getByRole(container, 'link', { name: 'Data' }).click())
    expect(usePreviewWorkbenchStore.getState().items).toContainEqual(
      expect.objectContaining({ path: packageAttachmentPreviewPath(file.id, file.sha256) })
    )
  })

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
})
