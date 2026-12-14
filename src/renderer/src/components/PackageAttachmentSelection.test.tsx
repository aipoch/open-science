// @vitest-environment jsdom
import { fireEvent, within } from '@testing-library/dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, onTestFinished, vi, type Mock } from 'vitest'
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
  flush: () => Promise<boolean>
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
  const saveRef = { current: null as { flush: () => Promise<boolean> } | null }
  await act(async () =>
    root.render(
      <PackageAttachmentSelection
        operationId={operationId}
        selection={{ index, readOnly: false }}
        saved={saved}
        saveRef={saveRef}
        onSize={vi.fn()}
        onBusy={vi.fn()}
      />
    )
  )
  const ui = within(container)
  await act(async () => ui.getByRole('button', { name: 'Attachments' }).click())
  return { ui, stageLocalFile, updates, packageOperation, flush: () => saveRef.current!.flush() }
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

it('announces a packed folder only after its draft is saved, including after a retry', async () => {
  let writes = 0
  const save = Promise.withResolvers<void>()
  const { ui, updates, stageLocalFile } = await render(savedIndex(), async (request, fileName) => {
    if (request.action === 'inspect-attachment-resource')
      return {
        ...operationResult,
        packageResourceUpload: {
          kind: request.kind,
          id: `local-${request.pendingId}`,
          pendingId: request.pendingId,
          name: 'Screening',
          size: 120,
          fileName
        }
      }
    if (request.action === 'update-attachment-draft' && ++writes === 1) {
      await save.promise
      throw new Error('Disk full')
    }
    return null
  })
  const select = (name: string): Promise<void> =>
    act(async () => {
      fireEvent.keyDown(ui.getByRole('tab', { name }), { key: 'Enter' })
    })
  await select('Skills')
  const panel: HTMLElement = ui.getByRole('tabpanel', { name: 'Skills' })
  const picker = panel.querySelector<HTMLInputElement>('input[webkitdirectory]')!
  const click = vi.spyOn(picker, 'click')
  await act(async () =>
    fireEvent.keyDown(within(panel).getByRole('button', { name: 'Upload options' }), {
      key: 'ArrowDown'
    })
  )
  await act(async () =>
    within(document.body).getByRole('menuitem', { name: 'Upload folder' }).click()
  )
  expect(click).toHaveBeenCalledOnce()
  const skill = new File(['---\nname: screening\n---\nScreening'], 'SKILL.md')
  Object.defineProperty(skill, 'webkitRelativePath', { value: 'screening/SKILL.md' })
  await act(async () => fireEvent.change(picker, { target: { files: [skill] } }))
  expect(stageLocalFile.mock.calls[0][0].name).toBe('screening.zip')
  expect(updates[0]?.resourceUploads).toHaveLength(1)
  expect(within(panel).queryByText('Folder packaged as screening.zip.')).toBeNull()
  await act(async () => save.resolve())
  expect(ui.getByRole('alert').textContent).toContain('Could not save changes.')
  expect(within(panel).queryByText('Folder packaged as screening.zip.')).toBeNull()
  await act(async () => ui.getByRole('button', { name: 'Retry' }).click())
  const success = within(panel).getByRole('status')
  expect(success.textContent).toBe('Folder packaged as screening.zip.')
  expect(success.closest('[data-notice-level]')?.getAttribute('data-notice-level')).toBe('success')
  await select('Connectors')
  expect(ui.queryByRole('status')).toBeNull()
  await select('Skills')
  await act(async () =>
    within(ui.getByRole('tabpanel', { name: 'Skills' }))
      .getByRole('button', { name: 'Dismiss' })
      .click()
  )
  expect(ui.queryByRole('status')).toBeNull()
  expect(ui.getByRole('checkbox', { name: 'Screening' }).getAttribute('aria-checked')).toBe('true')
  expect(stageLocalFile).toHaveBeenCalledOnce()
  expect(updates[1]).toEqual(updates[0])
  expect(window.api.uploads.deleteUpload).not.toHaveBeenCalled()
})

it('keeps cancelled, invalid and duplicate resource folders out of the draft', async () => {
  let inspections = 0
  const { ui, updates, stageLocalFile } = await render(savedIndex(), (request) => {
    if (request.action !== 'inspect-attachment-resource') return null
    if (++inspections === 1) throw new Error('Inspection unavailable')
    return { ...operationResult, packageAttachmentDuplicate: 'Search' }
  })
  await act(async () =>
    fireEvent.keyDown(ui.getByRole('tab', { name: 'Connectors' }), { key: 'Enter' })
  )
  const panel: HTMLElement = ui.getByRole('tabpanel', { name: 'Connectors' })
  const input = panel.querySelector<HTMLInputElement>('input[webkitdirectory]')!
  const upload = (files: File[]): Promise<void> =>
    act(async () => {
      fireEvent.change(input, { target: { files } })
    })
  const file = new File(['{}'], 'server.json')
  Object.defineProperty(file, 'webkitRelativePath', { value: 'search/server.json' })
  const reading = Promise.withResolvers<ArrayBuffer>()
  const paused = vi
    .spyOn(file, 'slice')
    .mockReturnValue({ arrayBuffer: () => reading.promise } as Blob)
  await upload([file])
  const controls = within(panel)
  expect(controls.getByRole('status').textContent).toBe('Packaging search…')
  await act(async () => controls.getByRole('button', { name: 'Cancel' }).click())
  await act(async () => reading.resolve(new ArrayBuffer(2)))
  paused.mockRestore()
  expect(controls.queryByRole('status')).toBeNull()
  expect(controls.queryByRole('alert')).toBeNull()
  expect(stageLocalFile).not.toHaveBeenCalled()
  await upload([])
  expect(controls.getByRole('alert').textContent).toContain('Could not package this folder.')
  await upload([file])
  expect(controls.getByRole('alert').textContent).toContain('Could not check this file.')
  expect(window.api.uploads.deleteUpload).toHaveBeenCalledOnce()
  await upload([file])
  expect(controls.getByRole('alert').textContent).toContain(
    'Skipped Search because it is already attached.'
  )
  expect(controls.queryByRole('status')).toBeNull()
  expect(updates).toEqual([])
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

async function startCategoryDrag(): Promise<{
  updates: PackageAttachmentDraft[]
  button: HTMLElement
  move: (x: number, y: number) => Promise<boolean>
  release: (x: number, y: number) => Promise<boolean>
  line: () => HTMLElement | null
  zones: () => HTMLElement | null
  hint: () => string | null | undefined
}> {
  const index = savedIndex(1, 5)
  index.categories[1].parentId = 'cat_0'
  index.categories[3].parentId = 'cat_2'
  index.files[0].categoryId = 'cat_1'
  const { ui, updates } = await render(index)
  const button: HTMLElement = ui.getByRole('button', { name: 'Category 0' })
  const list = button.closest('fieldset')!
  // jsdom has no layout or pointer capture. Each expanded box includes its descendants.
  list.getBoundingClientRect = () => new DOMRect(10, 40, 400, 320)
  list.querySelector('[data-category-icon]')!.getBoundingClientRect = () =>
    new DOMRect(34, 74, 16, 16)
  function place(id: number, top: number, height: number, indent = 0): void {
    const category = list.querySelector(`[data-attachment-category-id="cat_${id}"]`)!
    category.getBoundingClientRect = () => new DOMRect(10 + indent, top, 400 - indent, height)
  }
  place(0, 60, 132)
  place(1, 104, 88, 32)
  place(2, 192, 88)
  place(3, 236, 44, 32)
  place(4, 280, 44)
  document.elementFromPoint = (x) => (x >= 10 && x < 410 ? list : null)
  onTestFinished(() => {
    Reflect.deleteProperty(document, 'elementFromPoint')
  })
  button.setPointerCapture = vi.fn()
  const pointer = { pointerId: 1, isPrimary: true, button: 0 }
  await act(async () => fireEvent.pointerDown(button, { ...pointer, clientX: 90, clientY: 82 }))
  return {
    updates,
    button,
    move: (clientX: number, clientY: number) =>
      act(async () => fireEvent.pointerMove(button, { ...pointer, clientX, clientY })),
    release: (clientX: number, clientY: number) =>
      act(async () => fireEvent.pointerUp(button, { ...pointer, clientX, clientY })),
    line: () => list.querySelector<HTMLElement>('[data-slot="category-sort-line"]'),
    zones: () => list.querySelector<HTMLElement>('[data-slot="category-drop-zones"]'),
    hint: () => document.querySelector('[data-slot="category-drag-preview"]')?.textContent
  }
}

it.each([1, 2])(
  'aligns the guide on a shared edge and saves the chosen level %i',
  async (level) => {
    const drag = await startCategoryDrag()
    await drag.move(90, 267)
    expect(drag.line()?.style.left).toBe('32px')
    expect(drag.line()?.style.top).toBe('240px')
    expect(drag.hint()).toContain('Release to move before “Category 4”')
    await drag.move(122, 267)
    expect(drag.line()?.style.left).toBe('64px')
    expect(drag.hint()).toContain('Release to move after “Category 3”')
    if (level === 1) {
      await drag.move(90, 267)
      expect(drag.line()?.style.left).toBe('32px')
    }
    expect(drag.updates).toHaveLength(0)
    await drag.release(level === 1 ? 90 : 122, 267)
    expect(drag.updates).toHaveLength(1)
    expect(drag.updates[0].categories[2].parentId).toBe(level === 1 ? undefined : 'cat_2')
    expect(drag.updates[0].categories.map((c) => c.id)).toEqual([
      'cat_2',
      'cat_3',
      'cat_0',
      'cat_1',
      'cat_4'
    ])
    expect(drag.hint()).toBeUndefined()
  }
)

it.each(['flatten', 'nest'])(
  'uses the full expanded category to %s the source tree',
  async (mode) => {
    const drag = await startCategoryDrag()
    await drag.move(90, 214)
    expect(drag.zones()?.style.height).toBe('88px')
    expect(drag.line()).toBeNull()
    const x = mode === 'flatten' ? 90 : 320
    await drag.move(x, 258)
    expect(drag.zones()?.style.height).toBe('88px')
    expect(drag.hint()).toContain(
      mode === 'flatten'
        ? 'Release to move all files into “Category 2” and remove all source categories'
        : 'Release to add as a subcategory of “Category 2”'
    )
    await drag.release(x, 258)
    expect(drag.updates).toHaveLength(1)
    const { categories, files } = drag.updates[0]
    if (mode === 'flatten') {
      expect(categories.map((c) => c.id)).toEqual(['cat_2', 'cat_3', 'cat_4'])
      expect(files[0].categoryId).toBe('cat_2')
    } else {
      expect(categories.find((c) => c.id === 'cat_0')?.parentId).toBe('cat_2')
      expect(categories.find((c) => c.id === 'cat_1')?.parentId).toBe('cat_0')
      expect(files[0].categoryId).toBe('cat_1')
    }
  }
)

it('clears invalid drop cues and cancels a drag without saving or toggling the folder', async () => {
  const drag = await startCategoryDrag()
  await drag.move(92, 82)
  expect(drag.hint()).toBeUndefined()
  await drag.move(90, 214)
  expect(drag.zones()).not.toBeNull()
  await drag.move(90, 126)
  expect(drag.hint()).toContain('Cannot move a category into itself or its descendants')
  expect(drag.zones()).toBeNull()
  await drag.move(420, 280)
  expect(drag.line()).toBeNull()
  expect(drag.zones()).toBeNull()
  await drag.move(90, 280)
  await act(async () => fireEvent.keyDown(window, { key: 'Escape' }))
  expect(drag.hint()).toBeUndefined()
  expect(drag.line()).toBeNull()
  await drag.release(90, 280)
  await act(async () => fireEvent.click(drag.button, { detail: 1 }))
  expect(drag.button.getAttribute('aria-expanded')).toBe('true')
  expect(drag.updates).toHaveLength(0)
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

it.each([99, 100])(
  'checks renamed file contents only when there is capacity (%i saved files)',
  async (count) => {
    const { ui, updates, packageOperation, stageLocalFile } = await render(
      savedIndex(count),
      (request, name) =>
        request.action === 'inspect-attachment-upload' && name === 'renamed.txt'
          ? { ...operationResult, packageAttachmentDuplicate: name }
          : null
    )
    const panel = ui.getByRole('tabpanel', { name: 'Files' })
    const files = [new File(['duplicate'], 'renamed.txt')]
    if (count < 100) files.push(new File(['fresh'], 'new.txt'), new File(['extra'], 'extra.txt'))
    await act(async () =>
      fireEvent.change(panel.querySelector('input[type=file]')!, {
        target: { files }
      })
    )
    const alert = within(panel).getByRole('alert')
    if (count === 100) {
      expect(alert.textContent).toContain('Too many attachments.')
      expect(stageLocalFile).not.toHaveBeenCalled()
      expect(updates).toEqual([])
      return
    }
    expect(alert.textContent).toContain('Skipped files already attached (renamed.txt).')
    expect(alert.textContent).toContain('Too many attachments.')
    expect(
      packageOperation.mock.calls.filter(
        ([request]) => request.action === 'inspect-attachment-upload'
      )
    ).toHaveLength(2)
    expect(updates.at(-1)?.files).toHaveLength(100)
    expect(updates.at(-1)?.files.at(-1)).toMatchObject({ originalName: 'new.txt' })
  }
)

it('keeps progress and cancellation in Files and stops the remaining selection', async () => {
  const { ui, stageLocalFile, updates } = await render(savedIndex())
  const gate = Promise.withResolvers<void>()
  const stage = stageLocalFile.getMockImplementation()!
  stageLocalFile.mockImplementationOnce(async (file: File) => {
    await gate.promise
    return stage(file)
  })
  const panel = within(ui.getByRole('tabpanel', { name: 'Files' }))
  const input = panel
    .getByRole('button', { name: 'Upload files' })
    .closest('[role="tabpanel"]')!
    .querySelector('input[type=file][multiple]')!
  await act(async () =>
    fireEvent.change(input, {
      target: { files: [new File(['one'], 'one.txt'), new File(['two'], 'two.txt')] }
    })
  )
  expect(panel.getByRole('status').textContent).toBe('Processing selected files…')
  expect(panel.getByRole('progressbar', { name: 'Upload progress' })).toBeDefined()
  await act(async () => panel.getByRole('button', { name: 'Cancel' }).click())
  await act(async () => gate.resolve())
  expect(panel.queryByRole('progressbar')).toBeNull()
  expect(stageLocalFile).toHaveBeenCalledTimes(1)
  expect(updates).toEqual([])
})

it('shows connector intake and validation feedback in its own tab', async () => {
  const firstInspection = Promise.withResolvers<OperationResponse>()
  const retryInspection = Promise.withResolvers<OperationResponse>()
  const inspect = vi
    .fn()
    .mockReturnValueOnce(firstInspection.promise)
    .mockReturnValueOnce(retryInspection.promise)
  const { ui } = await render(savedIndex(), (request) =>
    request.action === 'inspect-attachment-resource' ? inspect() : null
  )
  const select = (tab: string): Promise<void> =>
    act(async () => {
      fireEvent.keyDown(ui.getByRole('tab', { name: tab }), { key: 'Enter' })
    })
  const connectors = (): HTMLElement => ui.getByRole('tabpanel', { name: 'Connectors' })
  const upload = (file: File): Promise<void> =>
    act(async () => {
      fireEvent.change(connectors().querySelector('input[type=file]')!, {
        target: { files: [file] }
      })
    })
  await select('Connectors')
  await upload(new File(['{'], 'invalid.json'))
  const panel = within(connectors())
  expect(panel.getByRole('status').textContent).toBe('Processing selected files…')
  expect(panel.getByRole('progressbar', { name: 'Upload progress' })).toBeDefined()
  expect(panel.getByRole('button', { name: 'Cancel' })).toBeDefined()
  await select('Files')
  expect(ui.queryByRole('progressbar', { name: 'Upload progress' })).toBeNull()
  await select('Connectors')
  expect(within(connectors()).getByRole('progressbar', { name: 'Upload progress' })).toBeDefined()
  await act(async () =>
    firstInspection.resolve({
      ...operationResult,
      packageResourceProblem: {
        code: 'CONNECTOR_JSON_INVALID',
        technicalInfo: 'The selected file is not valid JSON.'
      }
    })
  )
  expect(within(connectors()).queryByRole('progressbar')).toBeNull()
  expect(within(connectors()).getByRole('alert').textContent).toContain('not valid JSON')
  await upload(new File(['{}'], 'replacement.json'))
  const retry = within(connectors())
  expect(retry.getByRole('progressbar', { name: 'Upload progress' })).toBeDefined()
  expect(retry.queryByRole('alert')).toBeNull()
  await act(async () => retry.getByRole('button', { name: 'Cancel' }).click())
  await act(async () => retryInspection.resolve(null))
})

it('shows the note replacement error above the editor while attachments are expanded', async () => {
  const { ui } = await render(savedIndex())
  await act(async () =>
    fireEvent.change(container.querySelector('input[accept=".md"]')!, {
      target: { files: [new File(['Plain text'], 'invalid-note.txt')] }
    })
  )
  const attachments = ui.getByRole('button', { name: 'Attachments' })
  await act(async () => attachments.click())
  expect(ui.queryByRole('alert')).toBeNull()
  await act(async () => attachments.click())
  const editor = ui.getByRole('textbox', { name: 'introduction.md' })
  const alert = ui.getByRole('alert')
  expect(alert.textContent).toContain('Choose a local .md file')
  expect(alert.compareDocumentPosition(editor) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(alert.closest('[data-notice-level="warning"]')?.classList).toContain(
    'bg-status-warning-surface'
  )
})

it('uses the error surface when uploading a replacement note fails', async () => {
  const { ui, stageLocalFile } = await render(savedIndex())
  stageLocalFile.mockRejectedValueOnce(new Error('Could not stage the selected file'))
  await act(async () =>
    fireEvent.change(container.querySelector('input[accept=".md"]')!, {
      target: { files: [new File(['Markdown'], 'note.md')] }
    })
  )
  const alert = ui.getByRole('alert')
  expect(alert.textContent).toContain('Check the selected files and try again.')
  expect(alert.closest('[data-notice-level="error"]')?.classList).toContain(
    'bg-status-failure-surface'
  )
})

it('keeps the existing draft ready to export when a new introduction exceeds capacity', async () => {
  const index = savedIndex(100)
  const { ui, updates, flush } = await render(index)
  const editor = ui.getByRole('textbox', { name: 'introduction.md' }) as HTMLTextAreaElement

  await act(async () => fireEvent.change(editor, { target: { value: 'New introduction' } }))

  expect(ui.getByRole('alert').textContent).toBe('Remove a file before adding introduction.md.')
  expect(editor.value).toBe('')
  expect(updates).toEqual([])

  await act(async () => ui.getByRole('button', { name: 'New category' }).click())
  await act(async () =>
    fireEvent.change(ui.getByRole('textbox', { name: 'Category' }), {
      target: { value: 'Measurements' }
    })
  )
  await act(async () => ui.getByRole('button', { name: 'Confirm' }).click())
  await act(async () => {
    await expect(flush()).resolves.toBe(true)
  })
  expect(updates).toEqual([
    {
      ...packageAttachmentDraftFromIndex(index),
      categories: [{ id: expect.any(String), name: 'Measurements' }]
    }
  ])
})

it.each([
  ['skill', 'Skills', 'duplicate.md'],
  ['connector', 'Connectors', 'duplicate.json'],
  ['specialist', 'Specialists', 'duplicate.zip']
] as const)('rejects a %s at capacity before staging the file', async (kind, tab, filename) => {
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
  const { ui, updates, stageLocalFile } = await render(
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
  const alert = within(panel).getByRole('alert')
  expect(alert.textContent).toContain('Too many attachments.')
  expect(stageLocalFile).not.toHaveBeenCalled()
  expect(alert.closest('[data-notice-level]')?.getAttribute('data-notice-level')).toBe('error')
  expect(updates).toEqual([])
})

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

it('keeps a failed note save recoverable and out of the visible error summary', async () => {
  const { ui, updates } = await render(savedIndex(), (request) => {
    if (request.action === 'update-attachment-draft' && request.draft.markdown === 'Edited note') {
      if (updates.length === 1) throw new Error('Could not write /tmp/private-workspace')
    }
    return operationResult
  })
  const editor = ui.getByRole('textbox', { name: 'introduction.md' }) as HTMLTextAreaElement
  await act(async () => fireEvent.change(editor, { target: { value: 'Edited note' } }))
  expect(ui.getByRole('alert').textContent).toContain('Could not save changes.')
  expect(ui.getByRole('alert').textContent).not.toContain('private-workspace')
  await act(async () => ui.getByRole('button', { name: 'Retry' }).click())
  expect(updates.map(({ markdown }) => markdown)).toEqual(['Edited note', 'Edited note'])
  expect(editor.value).toBe('Edited note')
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
