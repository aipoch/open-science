// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { getByRole, queryByRole } from '@testing-library/dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import {
  packageAttachmentPreviewPath,
  type PackageAttachmentPreview
} from '../../../../../shared/package-attachment'
import {
  PackageAttachmentArchivePreview,
  PackageAttachmentPreviewStatus
} from './PackageAttachmentArchivePreview'
import { usePackageAttachmentPreview } from './use-package-attachment-preview'

vi.mock('./PreviewFileContent', () => ({
  PreviewFileContent: ({ item }: { item: PreviewFileItem }) => (
    <div data-format={item.format}>{item.path}</div>
  )
}))
it('keeps archive HTML as an interactive, scoped member', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn()
      disconnect = vi.fn()
    }
  )
  preparePreview.mockResolvedValueOnce({
    status: 'archive',
    kind: 'skill',
    entry: 'site/index.html',
    reused: false,
    members: [{ path: 'site/index.html', size: 23 }]
  })
  await render({ attachmentIsZip: true })
  expect(container.querySelector('[data-format=html]')?.textContent).toContain('site/index.html')
})
const preparePreview = vi.fn<() => Promise<PackageAttachmentPreview>>()
const file: PreviewFileItem = {
  id: 'a',
  projectId: 'project',
  sessionId: 'session',
  type: 'file',
  source: 'packageAttachment',
  name: 'method.zip',
  title: 'method.zip',
  format: 'unknown',
  path: packageAttachmentPreviewPath('att_a', 'a'.repeat(64))
}
let container: HTMLDivElement
let root: Root

function Probe({ item }: { item: PreviewFileItem }): React.JSX.Element | null {
  const { preview, retry } = usePackageAttachmentPreview(item, true)
  if (!preview) return null
  return (
    <>
      <PackageAttachmentPreviewStatus preview={preview} />
      {preview.status === 'file' ? (
        'Original content'
      ) : (
        <PackageAttachmentArchivePreview item={item} preview={preview} retry={retry} />
      )}
    </>
  )
}
const render = async (props: Partial<PreviewFileItem> = {}): Promise<void> => {
  await act(async () => root.render(<Probe item={{ ...file, ...props }} />))
}

beforeEach(() => {
  vi.stubGlobal('api', { packageAttachments: { preparePreview } })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  preparePreview.mockReset()
  vi.unstubAllGlobals()
})

it('keeps ordinary previews and resource badges without preparing non-ZIPs', async () => {
  await render({ name: 'image.png', attachmentIsZip: false, attachmentResource: null })
  expect(container.textContent).toContain('Session package attachment')
  await render({
    name: 'config.json',
    attachmentIsZip: false,
    attachmentResource: { kind: 'connector', importedSession: true }
  })
  expect(container.textContent).toContain('Connector')
  expect(container.textContent).toContain('Original content')
  await render({ source: 'artifact' })
  expect(container.textContent).toBe('')
  expect(preparePreview).not.toHaveBeenCalled()
})

it('preserves a restored ordinary tab when its optional lookup fails', async () => {
  preparePreview.mockRejectedValueOnce(new Error('Offline'))
  await render({ name: 'notes.md' })
  expect(preparePreview).toHaveBeenCalledOnce()
  expect(container.textContent).toContain('Original content')
})

it('uses shared loading for a stored ZIP and ignores stale results after switching files', async () => {
  let finish!: (result: PackageAttachmentPreview) => void
  preparePreview
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      })
    )
    .mockResolvedValueOnce({ status: 'file' })
  await render({ name: 'method', attachmentIsZip: true })
  expect(container.querySelector('[data-preview-status="loading"]')?.textContent).toContain(
    'Extracting attachment'
  )
  expect(container.querySelector('[data-preview-progress]')).not.toBeNull()
  await render({ path: packageAttachmentPreviewPath('att_b', 'b'.repeat(64)) })
  await act(async () => finish({ status: 'invalid', kind: 'skill' }))
  expect(container.textContent).toContain('Original content')
  expect(preparePreview).toHaveBeenCalledTimes(2)
})

it('retries a transient failure but offers no retry for a confirmed invalid ZIP', async () => {
  preparePreview
    .mockRejectedValueOnce(new Error('Temporary I/O failure'))
    .mockResolvedValueOnce({ status: 'invalid', kind: 'skill' })
  await render()
  await act(async () => getByRole(container, 'button', { name: 'Retry' }).click())
  expect(preparePreview).toHaveBeenCalledTimes(2)
  expect(getByRole(container, 'alert').textContent).toContain(
    'Could not prepare attachment preview'
  )
  expect(queryByRole(container, 'button', { name: 'Retry' })).toBeNull()
})
