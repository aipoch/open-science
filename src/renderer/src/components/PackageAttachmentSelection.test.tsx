// @vitest-environment jsdom
import { fireEvent, within } from '@testing-library/dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest'
import {
  PACKAGE_ATTACHMENT_CATEGORY_LIMIT,
  PACKAGE_ATTACHMENT_LIMIT,
  packageAttachmentDraftFromIndex,
  packageAttachmentDraftSchema,
  type PackageAttachmentDraft,
  type PackageAttachmentIndex,
  type PackageResourceKind
} from '../../../shared/package-attachment'
import type { PackageOperationRequest } from '../../../shared/session-package'
import { PackageAttachmentSelection } from './PackageAttachmentSelection'

let container: HTMLDivElement
let root: Root
const operationId = 'operation'
const savedIndex = (count = 0, categoryCount = 0): PackageAttachmentIndex => ({
  schemaVersion: 1,
  projectId: 'p',
  sessionId: 's',
  revision: 1,
  categories: Array.from({ length: categoryCount }, (_, i) => ({
    id: `cat_${i}`,
    name: `Category ${i}`,
    createdAt: '2026-12-01T00:00:00Z'
  })),
  files: Array.from({ length: count }, (_, i) => ({
    id: `att_${i}`,
    name: `original-${i}.txt`,
    originalName: `original-${i}.txt`,
    categoryId: null,
    size: 1,
    sha256: 'a'.repeat(64),
    mimeType: 'text/plain',
    addedAt: '2026-12-01T00:00:00Z'
  }))
})

type OperationResponse = Awaited<ReturnType<typeof window.api.sessions.packageOperation>>
const operationResult = {
  id: operationId,
  kind: 'export',
  state: 'awaiting-selection',
  progress: { phase: 'selecting' }
} as const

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

async function render(
  index: PackageAttachmentIndex,
  inspect: (
    request: PackageOperationRequest,
    name?: string
  ) => OperationResponse | Promise<OperationResponse> = () => null,
  saved?: PackageAttachmentDraft
): Promise<{
  ui: ReturnType<typeof within>
  stageLocalFile: Mock
  updates: PackageAttachmentDraft[]
  packageOperation: Mock<(request: PackageOperationRequest) => Promise<OperationResponse>>
}> {
  const staged = new Map<string, string>()
  const updates: PackageAttachmentDraft[] = []
  const stageLocalFile = vi.fn(async (file: File) => {
    const id = crypto.randomUUID()
    staged.set(id, file.name)
    return { id, path: `/pending/${id}`, originalName: file.name, size: file.size }
  })
  const packageOperation = vi.fn(
    async (request: PackageOperationRequest): Promise<OperationResponse> => {
      if (request.action === 'update-attachment-draft')
        updates.push(packageAttachmentDraftSchema.parse(request.draft))
      return inspect(
        request,
        'pendingId' in request && request.pendingId ? staged.get(request.pendingId) : undefined
      )
    }
  )
  vi.stubGlobal('api', {
    sessions: { packageOperation },
    uploads: {
      stageLocalFile,
      deleteUpload: vi.fn(async () => undefined)
    }
  })
  await act(async () =>
    root.render(
      <PackageAttachmentSelection
        operationId={operationId}
        selection={{ index, readOnly: false }}
        saved={saved}
        onSize={vi.fn()}
        onBusy={vi.fn()}
      />
    )
  )
  const ui = within(container)
  await act(async () => ui.getByRole('button', { name: 'Attachments' }).click())
  return { ui, stageLocalFile, updates, packageOperation }
}

it('opens the file picker directly and the folder picker from the upload menu', async () => {
  const { ui } = await render(savedIndex())
  const panel: HTMLElement = ui.getByRole('tabpanel', { name: 'Files' })
  const filePicker = vi.spyOn(panel.querySelector<HTMLInputElement>('input[multiple]')!, 'click')
  const folderPicker = vi.spyOn(
    panel.querySelector<HTMLInputElement>('input[webkitdirectory]')!,
    'click'
  )
  await act(async () => ui.getByRole('button', { name: 'Upload files' }).click())
  expect(filePicker).toHaveBeenCalledOnce()
  expect(folderPicker).not.toHaveBeenCalled()
  await act(async () =>
    fireEvent.keyDown(ui.getByRole('button', { name: 'Upload options' }), { key: 'ArrowDown' })
  )
  await act(async () =>
    within(document.body).getByRole('menuitem', { name: 'Upload folder' }).click()
  )
  expect(folderPicker).toHaveBeenCalledOnce()
  expect(filePicker).toHaveBeenCalledOnce()
})

it('uploads files and folders into the category whose menu was opened', async () => {
  const { ui, updates } = await render(savedIndex(0, 1))
  const category = ui.getByRole('button', { name: 'Category 0' })
  await act(async () => category.click())
  const trigger = ui.getByRole('button', { name: 'Upload to Category 0' })
  const panel: HTMLElement = ui.getByRole('tabpanel', { name: 'Files' })
  const fileInput = panel.querySelector<HTMLInputElement>('input[multiple]')!
  const folderInput = panel.querySelector<HTMLInputElement>('input[webkitdirectory]')!
  const choose = async (name: string): Promise<void> => {
    await act(async () => fireEvent.keyDown(trigger, { key: 'ArrowDown' }))
    await act(async () => within(document.body).getByRole('menuitem', { name }).click())
  }

  await choose('Upload files')
  await act(async () =>
    fireEvent.change(fileInput, { target: { files: [new File(['notes'], 'notes.txt')] } })
  )
  expect(updates.at(-1)?.files.at(-1)).toMatchObject({ categoryId: 'cat_0' })
  expect(category.getAttribute('aria-expanded')).toBe('true')

  const childFile = new File(['report'], 'report.txt')
  Object.defineProperty(childFile, 'webkitRelativePath', { value: 'Reports/report.txt' })
  await choose('Upload folder')
  await act(async () => fireEvent.change(folderInput, { target: { files: [childFile] } }))
  const draft = updates.at(-1)
  const subfolder = draft?.categories.find((folder) => folder.name === 'Reports')
  expect(subfolder).toMatchObject({ parentId: 'cat_0' })
  expect(draft?.files.at(-1)).toMatchObject({ categoryId: subfolder?.id })

  await act(async () => ui.getByRole('button', { name: 'Upload files' }).click())
  await act(async () =>
    fireEvent.change(fileInput, { target: { files: [new File(['root'], 'root.txt')] } })
  )
  expect(updates.at(-1)?.files.at(-1)).toMatchObject({ categoryId: null })
})

it('creates a subcategory inline under a collapsed parent up to the fourth level', async () => {
  const index = savedIndex(0, 4)
  index.categories = index.categories.map((category, i) =>
    i ? { ...category, parentId: `cat_${i - 1}` } : category
  )
  const { ui, updates } = await render(index)
  const parent = ui.getByRole('button', { name: 'Category 2' })
  const deepest = ui.getByRole('button', { name: 'Category 3' })
  expect(
    within(deepest.parentElement!).queryByRole('button', { name: 'New subcategory' })
  ).toBeNull()
  await act(async () => parent.click())
  expect(parent.getAttribute('aria-expanded')).toBe('false')
  const create = within(parent.parentElement!).getByRole('button', { name: 'New subcategory' })
  await act(async () => create.click())
  expect(parent.getAttribute('aria-expanded')).toBe('true')
  const input = ui.getByRole('textbox', { name: 'Category' })
  const confirm = ui.getByRole('button', { name: 'Confirm' })
  expect(document.activeElement).toBe(input)
  await act(async () => fireEvent.change(input, { target: { value: 'Category 3' } }))
  expect(confirm.hasAttribute('disabled')).toBe(true)
  await act(async () => fireEvent.change(input, { target: { value: 'Category 1' } }))
  await act(async () => confirm.click())
  expect(updates.at(-1)?.categories[0]).toMatchObject({
    name: 'Category 1',
    parentId: 'cat_2'
  })
  expect(ui.queryByRole('textbox', { name: 'Category' })).toBeNull()
  expect(document.activeElement).toBe(create)
})

it.each([PACKAGE_ATTACHMENT_LIMIT - 1, PACKAGE_ATTACHMENT_LIMIT])(
  'checks renamed file contents at %i saved files and accepts a unique file when there is space',
  async (count) => {
    const { ui, updates, packageOperation } = await render(savedIndex(count), (request, name) =>
      request.action === 'inspect-attachment-upload' && name === 'renamed.txt'
        ? { ...operationResult, packageAttachmentDuplicate: name }
        : null
    )
    const panel = ui.getByRole('tabpanel', { name: 'Files' })
    const files = [new File(['duplicate'], 'renamed.txt')]
    if (count < PACKAGE_ATTACHMENT_LIMIT) files.push(new File(['fresh'], 'new.txt'))
    await act(async () =>
      fireEvent.change(panel.querySelector('input[type=file]')!, {
        target: { files }
      })
    )
    expect(ui.getByRole('alert').textContent).toContain(
      'Skipped files already attached (renamed.txt).'
    )
    expect(
      packageOperation.mock.calls.filter(
        ([request]) => request.action === 'inspect-attachment-upload'
      )
    ).toHaveLength(files.length)
    if (files.length === 2)
      expect(updates.at(-1)?.files.at(-1)).toMatchObject({ originalName: 'new.txt' })
    else expect(updates).toEqual([])
  }
)

it.each([
  ['skill', 'Skills', 'duplicate.md'],
  ['connector', 'Connectors', 'duplicate.json'],
  ['specialist', 'Specialists', 'duplicate.zip']
] as const)(
  'shows the structured duplicate warning at capacity for %s',
  async (kind, tab, filename) => {
    const index = savedIndex()
    const resourceUploads = Array.from({ length: PACKAGE_ATTACHMENT_LIMIT }, (_, i) => {
      const pendingId = crypto.randomUUID()
      return {
        id: `local-${pendingId}`,
        pendingId,
        kind: kind as PackageResourceKind,
        name: `Existing resource ${i}`,
        size: 9,
        sha256: 'a'.repeat(64)
      }
    })
    const { ui, updates } = await render(
      index,
      (request) =>
        request.action === 'inspect-attachment-resource'
          ? { ...operationResult, packageAttachmentDuplicate: 'Existing resource 0' }
          : null,
      { ...packageAttachmentDraftFromIndex(index), resourceUploads }
    )
    await act(async () => fireEvent.keyDown(ui.getByRole('tab', { name: tab }), { key: 'Enter' }))
    const panel = ui.getByRole('tabpanel', { name: tab })
    await act(async () =>
      fireEvent.change(panel.querySelector('input[type=file]')!, {
        target: { files: [new File(['duplicate'], filename)] }
      })
    )
    expect(ui.getByRole('alert').textContent).toBe(
      'Skipped Existing resource 0 because it is already attached.'
    )
    expect(
      ui.getByRole('alert').closest('[data-notice-level]')?.getAttribute('data-notice-level')
    ).toBe('warning')
    expect(updates).toEqual([])
  }
)

it('keeps four levels of a selected folder and retains same-named files from deeper folders', async () => {
  const { ui, updates, packageOperation } = await render(savedIndex())
  const panel = ui.getByRole('tabpanel', { name: 'Files' })
  const files = ['repeat-a', 'repeat-b'].map((leaf) => {
    const file = new File([leaf], 'output.txt')
    Object.defineProperty(file, 'webkitRelativePath', {
      value: `Research/data/run/results/${leaf}/output.txt`
    })
    return file
  })
  await act(async () =>
    fireEvent.change(panel.querySelector('input[webkitdirectory]')!, { target: { files } })
  )
  const draft = updates.at(-1)!
  expect(draft.categories.map(({ name }) => name)).toEqual(['Research', 'data', 'run', 'results'])
  expect(draft.categories.slice(1).map(({ parentId }) => parentId)).toEqual(
    draft.categories.slice(0, 3).map(({ id }) => id)
  )
  expect(draft.files.map(({ categoryId }) => categoryId)).toEqual([
    draft.categories[3].id,
    draft.categories[3].id
  ])
  expect(
    packageOperation.mock.calls
      .filter(([r]) => r.action === 'inspect-attachment-upload')
      .map(([r]) => r)
  ).toEqual([
    expect.objectContaining({ matchContentOnly: true }),
    expect.objectContaining({ matchContentOnly: true })
  ])
  expect(ui.getByRole('button', { name: 'results' })).toBeDefined()
  expect(ui.queryByRole('button', { name: 'repeat-a' })).toBeNull()
})

it('waits for the last note edit before removing a saved file', async () => {
  const first = Promise.withResolvers<OperationResponse>()
  const continued = Promise.withResolvers<OperationResponse>()
  const write = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(continued.promise)
  const { ui, updates, packageOperation } = await render(savedIndex(1), (request) => {
    if (request.action === 'update-attachment-draft') return write()
    return null
  })
  const editor = ui.getByRole('textbox', { name: 'introduction.md' })
  await act(async () => fireEvent.change(editor, { target: { value: 'First edit' } }))
  await act(async () => fireEvent.change(editor, { target: { value: 'Intermediate edit' } }))
  await act(async () => fireEvent.change(editor, { target: { value: 'Final note' } }))
  await act(async () =>
    ui.getByRole('button', { name: 'Remove attachment original-0.txt' }).click()
  )
  await act(async () => within(document.body).getByRole('button', { name: 'Remove' }).click())
  expect(packageOperation.mock.calls.map(([request]) => request.action)).toEqual([
    'update-attachment-draft'
  ])
  await act(async () => first.resolve(operationResult))
  expect(updates.map(({ markdown }) => markdown)).toEqual(['First edit', 'Final note'])
  expect(packageOperation.mock.calls.map(([request]) => request.action)).toEqual([
    'update-attachment-draft',
    'update-attachment-draft'
  ])
  await act(async () => continued.resolve(operationResult))
  expect(packageOperation).toHaveBeenLastCalledWith({
    action: 'delete-attachment',
    operationId,
    attachmentId: 'att_0',
    baseRevision: 1
  })
})

it.each([
  ['a'.repeat(65), 0, false],
  [' ', 0, false],
  ['New category', PACKAGE_ATTACHMENT_CATEGORY_LIMIT, false],
  [' category 0 ', PACKAGE_ATTACHMENT_CATEGORY_LIMIT, true]
] as const)(
  'validates a dropped directory (%j, %i existing categories)',
  async (folder, count, allowed) => {
    const index = savedIndex(0, count)
    const { ui, updates, stageLocalFile } = await render(index)
    const file = new File(['first'], 'first.txt')
    const entry = {
      name: file.name,
      isFile: true,
      file: (receive: (file: File) => void) => receive(file)
    }
    const readEntries = vi
      .fn<(receive: (entries: unknown[]) => void) => void>()
      .mockImplementationOnce((receive) => receive([entry]))
      .mockImplementationOnce((receive) => receive([]))
    await act(async () =>
      fireEvent.drop(ui.getByRole('tabpanel', { name: 'Files' }), {
        dataTransfer: {
          files: [file],
          getData: () => '',
          items: [
            {
              kind: 'file',
              webkitGetAsEntry: () => ({
                name: folder,
                isDirectory: true,
                createReader: () => ({ readEntries })
              })
            }
          ]
        }
      })
    )
    if (allowed) {
      expect(stageLocalFile).toHaveBeenCalledOnce()
      expect(updates.at(-1)?.files).toMatchObject([
        { originalName: file.name, categoryId: 'cat_0' }
      ])
      expect(updates.at(-1)?.categories).toHaveLength(count)
    } else {
      expect(stageLocalFile).not.toHaveBeenCalled()
      expect(updates).toEqual([])
      expect(ui.getByRole('alert').textContent).toContain('Some folders were skipped.')
    }
  }
)
