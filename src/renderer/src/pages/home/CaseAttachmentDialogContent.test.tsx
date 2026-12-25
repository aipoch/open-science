// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { fireEvent, within } from '@testing-library/dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as Dialog from '@/components/ui/dialog'
import type { CaseAttachmentApi } from '../../../../shared/case-attachments'
import type { PackageAttachmentIndex } from '../../../../shared/package-attachment'
import { CaseAttachmentDialogContent } from './CaseAttachmentDialogContent'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const caseAttachmentFile = (
  name: string,
  mimeType: string
): PackageAttachmentIndex['files'][number] => ({
  id: `att_${name.split('.')[0]}`,
  name,
  originalName: name,
  categoryId: null,
  size: 100,
  sha256: 'b'.repeat(64),
  mimeType,
  addedAt: '2026-12-04T00:00:00Z'
})

const caseAttachmentIndex = {
  schemaVersion: 1,
  projectId: 'archived-project',
  sessionId: 'archived-session',
  revision: 1,
  categories: [],
  files: [
    caseAttachmentFile('data.txt', 'text/plain'),
    caseAttachmentFile('introduction.md', 'text/markdown'),
    caseAttachmentFile('archive.zip', 'application/zip')
  ],
  resourceReferences: [{ kind: 'skill', id: 'skill-1', name: 'Reference skill' }]
} satisfies PackageAttachmentIndex

const openCaseDetails = async (): Promise<ReturnType<typeof within>> => {
  await act(async () => {
    root.render(
      <Dialog.Root open>
        <CaseAttachmentDialogContent
          source={{ kind: 'official', slug: 'case-1' }}
          collapsedSize="max-w-xl"
          header={
            <>
              <Dialog.Title>Case details</Dialog.Title>
              <Dialog.Description>Case attachment test</Dialog.Description>
            </>
          }
        />
      </Dialog.Root>
    )
  })
  return within(within(document.body).getByRole('dialog', { name: 'Case details' }))
}

it('discards a cancelled open, retries, then hides a stale banner when the package has no attachments', async () => {
  const pending = Promise.withResolvers<{ index: PackageAttachmentIndex }>()
  const open = vi
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValueOnce({ index: null })
  const close = vi.fn(async () => undefined)
  const read = vi.fn()
  const progress = vi.fn(async () => null)
  vi.stubGlobal('api', { ...window.api, caseAttachments: { open, close, read, progress } })
  const dialog = await openCaseDetails()
  const getBanner = (): HTMLElement =>
    dialog.getByRole('button', { name: 'Science package attachments' })

  await act(async () => fireEvent.click(getBanner()))
  expect(dialog.getByText('Loading attachments…')).toBeTruthy()
  await act(async () => fireEvent.click(getBanner()))
  expect(close).toHaveBeenCalledWith({ requestId: open.mock.calls[0][0].requestId })
  await act(async () => fireEvent.click(getBanner()))
  expect(dialog.getByText('Could not load case attachments.')).toBeTruthy()
  await act(async () => pending.resolve({ index: caseAttachmentIndex }))
  expect(dialog.getByText('Could not load case attachments.')).toBeTruthy()
  await act(async () => fireEvent.click(dialog.getByRole('button', { name: 'Try again' })))
  expect(dialog.queryByRole('button', { name: 'Science package attachments' })).toBeNull()
  expect(dialog.queryByText('File preview')).toBeNull()
  expect(close).toHaveBeenCalledWith({ requestId: open.mock.calls[2][0].requestId })
  expect(read).not.toHaveBeenCalled()
})

it('reopens an expired preview on retry and restores the selected attachment', async () => {
  const open = vi.fn<CaseAttachmentApi['open']>(async () => ({ index: caseAttachmentIndex }))
  const close = vi.fn(async () => undefined)
  const progress = vi.fn(async () => null)
  const read = vi.fn<CaseAttachmentApi['read']>(async ({ requestId, attachmentId }) => {
    if (requestId === open.mock.calls[0][0].requestId && attachmentId === 'att_data')
      throw new Error('Case attachment preview is unavailable.')
    return { content: 'Content from this lease', encoding: 'utf8', size: 23, truncated: false }
  })
  vi.stubGlobal('api', { ...window.api, caseAttachments: { open, close, progress, read } })
  const dialog = await openCaseDetails()
  await act(async () =>
    fireEvent.click(dialog.getByRole('button', { name: 'Science package attachments' }))
  )
  await act(async () => vi.dynamicImportSettled())
  const file = dialog.getByRole('button', { name: 'data.txt' })
  expect(file.getAttribute('title')).toBe('data.txt')
  expect(within(file).getByText('100 B')).toBeTruthy()
  expect(within(file).getByTestId('file-name-extension').textContent).toBe('.txt')
  await act(async () => fireEvent.click(file))
  await act(async () => fireEvent.click(await dialog.findByRole('button', { name: 'Retry' })))
  await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2))
  expect(read).toHaveBeenLastCalledWith(
    expect.objectContaining({
      attachmentId: 'att_data',
      requestId: open.mock.calls[1][0].requestId
    })
  )
})

it('selects the first previewable file and ignores a read that finishes after a file switch', async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<CaseAttachmentApi['read']>>>()
  const open = vi.fn<CaseAttachmentApi['open']>(async () => ({
    index: {
      ...caseAttachmentIndex,
      files: [
        caseAttachmentFile('archive.zip', 'application/zip'),
        caseAttachmentFile('data.txt', 'text/plain'),
        caseAttachmentFile('other.txt', 'text/plain')
      ]
    }
  }))
  const close = vi.fn(async () => undefined)
  const progress = vi.fn(async () => null)
  const read = vi.fn<CaseAttachmentApi['read']>(({ attachmentId }) =>
    attachmentId === 'att_data'
      ? pending.promise
      : Promise.resolve({ content: 'Latest file', encoding: 'utf8', size: 11, truncated: false })
  )
  vi.stubGlobal('api', { ...window.api, caseAttachments: { open, close, read, progress } })
  const dialog = await openCaseDetails()

  await act(async () =>
    fireEvent.click(dialog.getByRole('button', { name: 'Science package attachments' }))
  )
  await act(async () => vi.dynamicImportSettled())
  expect(dialog.getByRole('button', { name: 'data.txt' }).getAttribute('aria-current')).toBe('true')
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ attachmentId: 'att_data' }))
  await act(async () => fireEvent.click(dialog.getByRole('button', { name: 'other.txt' })))
  await act(async () =>
    pending.resolve({ content: 'Obsolete file', encoding: 'utf8', size: 13, truncated: false })
  )
  expect(dialog.getByText('Latest file')).toBeTruthy()
  expect(dialog.queryByText('Obsolete file')).toBeNull()
  const { requestId } = open.mock.calls[0][0]
  await act(async () => root.render(null))
  expect(close).toHaveBeenCalledExactlyOnceWith({ requestId })
})

it('opens only the chosen HTML introduction and reuses the second tab for the current file', async () => {
  const index = {
    ...caseAttachmentIndex,
    introductionFormat: 'html' as const,
    files: [
      ...caseAttachmentIndex.files,
      { ...caseAttachmentFile('introduction.html', 'application/x-ipynb+json'), id: 'att_html' }
    ]
  }
  const open = vi.fn<CaseAttachmentApi['open']>(async () => ({
    index,
    hasIntroductionDirectory: true
  }))
  const read = vi.fn<CaseAttachmentApi['read']>(async ({ attachmentId }) => {
    const html = attachmentId === 'att_html'
    const text = html ? '<h1>Field report</h1>' : 'Verified observations'
    return {
      content: html ? btoa(text) : text,
      encoding: html ? 'base64' : 'utf8',
      size: text.length,
      truncated: false
    }
  })
  vi.stubGlobal('api', {
    ...window.api,
    previewResources: {
      acquire: vi.fn().mockResolvedValue({
        id: 'frame',
        url: 'about:blank',
        application: { id: 'a'.repeat(64), path: 'introduction.html', introduction: true }
      }),
      release: vi.fn().mockResolvedValue(undefined)
    },
    caseAttachments: { open, read, close: async () => undefined, progress: async () => null }
  })
  const dialog = await openCaseDetails()
  await act(async () =>
    fireEvent.click(dialog.getByRole('button', { name: 'Science package attachments' }))
  )
  await act(async () => vi.dynamicImportSettled())

  const introduction = await dialog.findByRole('tab', { name: 'introduction.html' })
  expect(introduction.getAttribute('aria-selected')).toBe('true')
  expect(dialog.queryByRole('button', { name: 'introduction.md' })).toBeNull()
  expect(read).not.toHaveBeenCalledWith(
    expect.objectContaining({ attachmentId: 'att_introduction' })
  )
  const frame = dialog.getByTitle('Preview of introduction.html')
  await act(async () => fireEvent.click(dialog.getByRole('button', { name: 'data.txt' })))
  expect(dialog.getByRole('tab', { name: 'data.txt' }).getAttribute('aria-selected')).toBe('true')
  expect(dialog.getByText('Verified observations')).toBeTruthy()
  await act(async () => fireEvent.mouseDown(introduction, { button: 0, ctrlKey: false }))
  expect(introduction.getAttribute('aria-selected')).toBe('true')
  await act(async () => fireEvent.click(dialog.getByRole('button', { name: 'archive.zip' })))
  expect(dialog.getAllByRole('tab')).toHaveLength(2)
  expect(dialog.getByRole('tab', { name: 'archive.zip' }).getAttribute('aria-selected')).toBe(
    'true'
  )
  expect(dialog.queryByRole('tab', { name: 'data.txt' })).toBeNull()
  expect(dialog.getByTitle('Preview of introduction.html')).toBe(frame)
  expect(read.mock.calls.filter(([arg]) => arg.attachmentId === 'att_html')).toHaveLength(1)
})

it('does not read the inactive introduction even when the chosen format is absent', async () => {
  const index = { ...caseAttachmentIndex, introductionFormat: 'html' as const }
  const open = vi.fn<CaseAttachmentApi['open']>(async () => ({ index }))
  const read = vi.fn<CaseAttachmentApi['read']>(async () => ({
    content: 'Verified observations',
    encoding: 'utf8',
    size: 21,
    truncated: false
  }))
  vi.stubGlobal('api', {
    ...window.api,
    caseAttachments: { open, read, close: async () => undefined, progress: async () => null }
  })
  const dialog = await openCaseDetails()
  await act(async () =>
    fireEvent.click(dialog.getByRole('button', { name: 'Science package attachments' }))
  )
  await act(async () => vi.dynamicImportSettled())
  expect(dialog.queryByRole('tablist')).toBeNull()
  expect(dialog.queryByRole('button', { name: 'introduction.md' })).toBeNull()
  expect(dialog.getByText('Verified observations')).toBeTruthy()
  expect(read).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ attachmentId: 'att_data' })
  )
})
