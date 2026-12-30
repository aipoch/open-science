// @vitest-environment jsdom
import { parseReferences } from './package-note-references'
import { undo, redo } from '@codemirror/commands'
import { changeNote, noteText, noteView } from './source-editor/test-helpers'
import { fireEvent, within } from '@testing-library/dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, onTestFinished, vi, type Mock } from 'vitest'
import {
  PACKAGE_ATTACHMENT_CATEGORY_LIMIT,
  PACKAGE_ATTACHMENT_FILE_LIMIT,
  PACKAGE_ATTACHMENT_LIMIT,
  PACKAGE_MAX_ATTACHMENT_ENTRIES,
  PACKAGE_INTRODUCTION_HTML_MAX_BYTES,
  PACKAGE_NOTE_INLINE_BYTES,
  packageAttachmentDraftFromIndex,
  packageAttachmentDraftSchema,
  type PackageAttachmentDraft,
  type PackageAttachmentIndex,
  type PackageResourceKind
} from '../../../shared/package-attachment'
import type { PackageOperationRequest } from '../../../shared/session-package'
import { usePackageOperationStore } from '../stores/package-operation-store'
import type { PreviewFileItem } from '../stores/preview-workbench-contract'
import { PackageAttachmentSelection } from './PackageAttachmentSelection'

const TestPreview = vi.fn(({ item, onClose }: { item?: PreviewFileItem; onClose: () => void }) =>
  item ? <button onClick={onClose}>Close preview</button> : null
)

// Exercise the last slot without mounting 1000 file rows in jsdom.
vi.mock('../../../shared/package-attachment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../shared/package-attachment')>()),
  PACKAGE_ATTACHMENT_FILE_LIMIT: 10
}))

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
  vi.stubGlobal(
    'Worker',
    class {
      onmessage?: (event: { data: unknown }) => void
      postMessage(): void {
        this.onmessage?.({ data: [] })
      }
      terminate = vi.fn()
    }
  )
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
  saved?: PackageAttachmentDraft,
  introduction?: string,
  {
    reservedFileCount,
    legacyHtmlSource,
    introductionPaths,
    expand = true,
    read = vi.fn()
  }: {
    reservedFileCount?: number
    legacyHtmlSource?: { id: string; sha256: string }
    introductionPaths?: string[]
    expand?: boolean
    read?: Mock
  } = {}
): Promise<{
  ui: ReturnType<typeof within>
  stageLocalFile: Mock
  updates: PackageAttachmentDraft[]
  packageOperation: Mock<(request: PackageOperationRequest) => Promise<OperationResponse>>
  flush: () => Promise<boolean>
}> {
  const staged = new Map<string, string>()
  const updates: PackageAttachmentDraft[] = []
  const stageLocalFile = vi.fn(async (file: File, { name }: { name: string }) => {
    const id = crypto.randomUUID()
    staged.set(id, name)
    return { id, path: `/pending/${id}`, originalName: name, size: file.size }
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
    packageAttachments: { read },
    previewResources: {
      acquire: vi.fn(async () => ({
        id: 'draft-frame',
        url: 'about:blank',
        application: { id: 'a'.repeat(64), path: 'introduction.html' }
      })),
      release: vi.fn(async () => undefined)
    },
    uploads: {
      stageLocalFile,
      abortTransfer: vi.fn(async () => undefined),
      deleteUpload: vi.fn(async () => undefined)
    }
  })
  const saveRef = { current: null as { flush: () => Promise<boolean> } | null }
  await act(async () =>
    root.render(
      <PackageAttachmentSelection
        operationId={operationId}
        attachmentPreviewDialog={TestPreview}
        selection={{
          index,
          readOnly: false,
          introduction,
          reservedFileCount,
          legacyHtmlSource,
          introductionPaths
        }}
        saved={saved}
        saveRef={saveRef}
        onSize={vi.fn()}
        onBusy={vi.fn()}
      />
    )
  )
  const ui = within(container)
  if (expand) await act(async () => ui.getByRole('button', { name: 'Attachments' }).click())
  await act(async () => {
    await vi.dynamicImportSettled()
  })
  return { ui, stageLocalFile, updates, packageOperation, flush: () => saveRef.current!.flush() }
}

async function chooseFormat(trigger: HTMLElement, value: 'md' | 'html'): Promise<void> {
  Element.prototype.scrollIntoView ??= () => undefined
  await act(async () => fireEvent.keyDown(trigger, { key: 'ArrowDown' }))
  const option = within(document.body).getByRole('option', { name: value })
  await act(async () => fireEvent.keyDown(option, { key: 'Enter' }))
}

const introIndex = (format: 'html' | 'md', size = 1, count = 1): PackageAttachmentIndex => {
  const index = savedIndex(count)
  if (format === 'html') index.introductionFormat = format
  const name = 'introduction.' + format
  Object.assign(index.files[0], { name, originalName: name, size })
  return index
}

async function pick(selector: string, ...files: File[]): Promise<void> {
  await act(async () => fireEvent.change(container.querySelector(selector)!, { target: { files } }))
}

const pickFile = (): Promise<void> =>
  pick('[role="tabpanel"] input[multiple]', new File(['x'], 'new.txt'))

const legacyHtmlSource = { id: 'att_old', sha256: 'b'.repeat(64) }
it('loads legacy HTML only on manual switch, keeps it in source mode and respects explicit clearing', async () => {
  const bytes = Buffer.from('<h1>旧 HTML</h1>')
  const { ui, updates, packageOperation } = await render(
    introIndex('md'),
    () => ({
      ...operationResult,
      htmlDraftBody: { size: bytes.length, content: bytes.toString('base64') }
    }),
    undefined,
    'M',
    { legacyHtmlSource, reservedFileCount: 1 }
  )
  const format = ui.getByRole('combobox', { name: 'Introduction format' })
  await act(async () => ui.getByRole('radio', { name: 'Preview' }).click())
  expect(packageOperation).not.toHaveBeenCalled()
  await chooseFormat(format, 'html')
  const editor = (): HTMLElement =>
    ui.getByRole('textbox', { name: 'introduction.html' }) as HTMLElement
  expect(noteText(editor())).toBe(bytes.toString())
  expect(window.api.previewResources.acquire).not.toHaveBeenCalled()
  for (const value of ['Edited', '']) {
    await act(async () => changeNote(editor(), value))
    await chooseFormat(format, 'md')
    await chooseFormat(format, 'html')
    expect(noteText(editor())).toBe(value)
    expect(updates.at(-1)?.introduction).toBe(value)
  }
  expect(
    packageOperation.mock.calls.filter(([r]) => r.action === 'read-legacy-attachment-html')
  ).toHaveLength(1)
})

it('mounts a restricted dialog only when previewing a stored attachment', async () => {
  const { ui } = await render(savedIndex(1))
  expect(TestPreview).not.toHaveBeenCalled()
  await act(async () => ui.getByRole('button', { name: 'Preview' }).click())
  expect(TestPreview.mock.calls[0][0]).toMatchObject({
    allowAddToChat: false,
    allowReadingContext: false,
    item: { source: 'packageAttachment', name: 'original-0.txt', mimeType: 'text/plain', size: 1 }
  })
  await act(async () => ui.getByRole('button', { name: 'Close preview' }).click())
  expect(ui.queryByRole('button', { name: 'Close preview' })).toBeNull()
  expect(ui.getByTitle('original-0.txt')).toBeDefined()
})

it('uses the renderer format and MIME fallback for files inside categories', async () => {
  const index = savedIndex(3, 1)
  const metadata = [
    ['report.PDF', 'application/octet-stream'],
    ['data', 'text/csv'],
    ['binary.unknown', 'application/octet-stream']
  ]
  index.files.forEach((file, i) => {
    const [name, mimeType] = metadata[i]
    Object.assign(file, { name, originalName: name, mimeType, categoryId: index.categories[0].id })
  })
  const { ui } = await render(index)
  const buttons = ui.getAllByRole('button', { name: 'Preview' })
  expect(buttons).toHaveLength(2)
  for (const [i, format] of ['pdf', 'csv'].entries()) {
    await act(async () => buttons[i].click())
    expect(TestPreview.mock.lastCall?.[0].item).toMatchObject({ name: metadata[i][0], format })
    await act(async () => ui.getByRole('button', { name: 'Close preview' }).click())
  }
})

it('retries an unavailable ZIP check without adding a keyboard stop or extracting the archive', async () => {
  const index = savedIndex(1)
  Object.assign(index.files[0], {
    name: 'method.zip',
    originalName: 'method.zip',
    mimeType: 'application/zip'
  })
  let showRow!: () => void
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
      observe(target: Element): void {
        if (!target.hasAttribute('data-package-note-row')) return
        showRow = () => this.callback([{ isIntersecting: true }])
      }
      disconnect = vi.fn()
    }
  )
  const { ui } = await render(index)
  const preparePreview = vi
    .fn()
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValue({ status: 'file', archiveSupported: true })
  window.api.packageAttachments.preparePreview = preparePreview
  const row = ui.getByTitle('method.zip').closest('[data-package-note-row]')!
  expect(row.tabIndex).toBe(-1)
  showRow()
  await vi.waitFor(() => expect(preparePreview).toHaveBeenCalledOnce())
  expect(ui.queryByRole('button', { name: 'Preview' })).toBeNull()
  await act(async () => {
    fireEvent.pointerEnter(row)
  })
  expect(ui.getByRole('button', { name: 'Preview' })).toBeDefined()
  expect(preparePreview.mock.calls.map(([request]) => request.inspectOnly)).toEqual([true, true])
})

it('does not preview old bytes when a saved file has a pending replacement', async () => {
  const index = savedIndex(1, 1)
  const draft = packageAttachmentDraftFromIndex(index)
  const pendingId = crypto.randomUUID()
  const sha256 = 'b'.repeat(64)
  Object.assign(draft.files[0], {
    pendingId,
    size: 10,
    pendingPreview: { sha256, mimeType: 'text/csv' }
  })
  const { ui } = await render(index, undefined, draft)
  expect(ui.getByText('10 B')).toBeDefined()
  expect(ui.getByRole('combobox', { name: 'Move to category' })).toBeDefined()
  await act(async () => ui.getByRole('button', { name: 'Preview' }).click())
  expect(TestPreview.mock.lastCall?.[0].item).toMatchObject({
    path: `pending_${operationId}_${pendingId}:${sha256}`,
    size: 10,
    mimeType: 'text/csv'
  })
})

it('rejects an introduction folder that cannot fit alongside existing files before upload', async () => {
  const { ui, stageLocalFile, updates } = await render(savedIndex(1))
  stageLocalFile.mockRejectedValueOnce(new Error('Unexpected upload'))
  await pick(
    '[data-introduction-directory]',
    folderFile('intro/introduction.html', 'Guide'),
    ...Array.from({ length: PACKAGE_MAX_ATTACHMENT_ENTRIES - 1 }, (_, i) =>
      folderFile(`intro/assets/${i}.png`, 'x')
    )
  )
  expect(stageLocalFile).not.toHaveBeenCalled()
  expect(updates).toHaveLength(0)
  expect(ui.getByRole('alert').textContent).toContain('too many items')
})

it('stores assets from an introduction folder in the draft', async () => {
  const entry = new File(['<img src="./assets/logo.png">'], 'introduction.html', {
    type: 'text/html'
  })
  const asset = new File(['png'], 'logo.png', { type: 'image/png' })
  Object.defineProperty(entry, 'webkitRelativePath', { value: 'intro/introduction.html' })
  Object.defineProperty(asset, 'webkitRelativePath', { value: 'intro/assets/logo.png' })
  const { updates, ui, flush } = await render(savedIndex(), undefined, undefined, undefined, {
    expand: true
  })

  await pick(
    '[data-introduction-directory]',
    folderFile('intro/.DS_Store', ''),
    entry,
    asset,
    folderFile('intro/assets/Thumbs.db', 'x'),
    folderFile('intro/.git/file', 'x')
  )

  const draft = updates.at(-1)
  expect(draft?.folderUploads).toEqual([
    expect.objectContaining({ path: 'assets/logo.png', size: asset.size })
  ])
  const editor = ui.getByRole('textbox', { name: 'introduction.html' })
  await act(async () => changeNote(editor, ''))
  await act(async () => expect(await flush()).toBe(true))
  expect(updates.at(-1)?.introduction).toBe('')
  await act(async () => {
    undo(noteView(editor))
  })
  await act(async () => expect(await flush()).toBe(true))
  expect(updates.at(-1)?.introduction).toBe(draft?.introduction)
  await act(async () => changeNote(editor, '<p>Edited</p>'))
  await act(async () => expect(await flush()).toBe(true))
  expect(updates.at(-1)?.folderUploads).toEqual(draft?.folderUploads)
  expect(updates.at(-1)?.introduction).toBe('<p>Edited</p>')
})

it('keeps Markdown on a failed legacy read and ignores a late retry after unmount', async () => {
  const { ui, updates, packageOperation } = await render(
    introIndex('md'),
    () => {
      throw new Error('Changed')
    },
    undefined,
    'M',
    { legacyHtmlSource }
  )
  const format = ui.getByRole('combobox', { name: 'Introduction format' })
  await chooseFormat(format, 'html')
  expect(format.textContent).toBe('md')
  expect(ui.getByRole('alert')).toBeDefined()
  const retry = Promise.withResolvers<OperationResponse>()
  packageOperation.mockReturnValueOnce(retry.promise)
  await chooseFormat(format, 'html')
  expect(packageOperation).toHaveBeenCalledTimes(2)
  await act(async () => root.render(null))
  await act(async () =>
    retry.resolve({ ...operationResult, htmlDraftBody: { size: 1, content: 'YQ==' } })
  )
  expect(updates).toEqual([])
})

it('only submits the selected introduction while restoring both drafts during format changes', async () => {
  const { ui, updates } = await render(savedIndex())
  const format = ui.getByRole('combobox', { name: 'Introduction format' })
  const source = (filename: string): HTMLElement =>
    ui.getByRole('textbox', { name: filename }) as HTMLElement

  expect(format.textContent).toBe('md')
  await act(async () => changeNote(source('introduction.md'), '# Notes'))
  await chooseFormat(format, 'html')
  expect(noteText(source('introduction.html'))).toBe('')
  expect(ui.getByRole('status').textContent).toContain('without an introduction')
  expect(updates.at(-1)).toMatchObject({ introductionFormat: 'html', introduction: '' })
  await act(async () => changeNote(source('introduction.html'), '<h1>HTML notes</h1>'))
  await chooseFormat(format, 'md')
  expect(updates.at(-2)).toMatchObject({
    introductionFormat: 'html',
    introduction: '<h1>HTML notes</h1>'
  })
  expect(noteText(source('introduction.md'))).toBe('# Notes')
  expect(updates.at(-1)).toMatchObject({ introductionFormat: 'md', introduction: '# Notes' })
  await chooseFormat(format, 'html')
  expect(noteText(source('introduction.html'))).toBe('<h1>HTML notes</h1>')
})

it('opens the stored HTML introduction even when a historical Markdown file is present', async () => {
  const index = introIndex('html', 1, 2)
  index.files[1].name = index.files[1].originalName = 'introduction.md'
  const { ui } = await render(index, undefined, undefined, '<h1>Saved</h1>')
  expect(ui.getByRole('combobox', { name: 'Introduction format' }).textContent).toBe('html')
  expect(noteText(ui.getByRole('textbox', { name: 'introduction.html' }) as HTMLElement)).toBe(
    '<h1>Saved</h1>'
  )
  const files = within(ui.getByRole('tabpanel', { name: 'Files' }))
  expect(files.queryByText('introduction.md')).toBeNull()
  expect(files.queryByText('introduction.html')).toBeNull()
})

it('blocks both reserved filenames from the regular attachment picker', async () => {
  const { ui, stageLocalFile, updates } = await render(savedIndex())
  const fileInput = ui.getByRole('tabpanel', { name: 'Files' }).querySelector('input[multiple]')!
  for (const name of ['Introduction.MD', 'introduction.html.']) {
    await act(async () =>
      fireEvent.change(fileInput, { target: { files: [new File(['notes'], name)] } })
    )
    expect(ui.getByRole('alert').textContent).toContain('reserved for the package introduction')
  }
  expect(stageLocalFile).not.toHaveBeenCalled()
  expect(updates).toHaveLength(0)
})

function folderFile(path: string, content: string | Uint8Array<ArrayBuffer>): File {
  const file = new File([content], path.split('/').at(-1)!)
  Object.defineProperty(file, 'webkitRelativePath', { value: path })
  return file
}

const pickFolder = (...files: File[]): Promise<void> =>
  pick('[role="tabpanel"] input[webkitdirectory]', ...files)

it('keeps introduction assets out of business files when selecting a resource folder', async () => {
  const { updates, ui } = await render(savedIndex())
  await pickFolder(
    folderFile('Study/fig.png', 'business'),
    folderFile('Study/introduction/assets/fig.png', 'mark'),
    folderFile('Study/introduction/introduction.md', '![Mark](./assets/fig.png)')
  )
  const draft = updates.at(-1)!
  expect(draft.folderUploads).toEqual([expect.objectContaining({ path: 'assets/fig.png' })])
  expect(draft.categories.map((category) => category.name)).toEqual(['Study'])
  expect(draft.files.map((file) => file.originalName).sort()).toEqual([
    'fig.png',
    'introduction.md'
  ])
  expect(ui.queryByRole('alert')).toBeNull()
})

it('recognizes a standalone introduction folder without adding a business category', async () => {
  const { updates } = await render(savedIndex())
  await pickFolder(
    folderFile('Introduction/introduction.html', '<p>Guide</p>'),
    folderFile('Introduction/styles/main.css', 'body {}')
  )
  expect(updates.at(-1)).toMatchObject({
    introduction: '<p>Guide</p>',
    folderUploads: [{ path: 'styles/main.css' }],
    files: [],
    categories: []
  })
})

it.each(['Study/introduction.md', 'Other/introduction/assets/other.png'])(
  'does not mix an introduction folder with %s',
  async (other) => {
    const { updates, ui, stageLocalFile } = await render(savedIndex())
    await pickFolder(
      folderFile('Study/introduction/introduction.html', '<p>Guide</p>'),
      folderFile(other, 'other')
    )
    expect(ui.getByRole('alert').textContent).toContain('exactly one nonempty')
    expect(stageLocalFile).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)
  }
)

it('rejects an invalid introduction before staging any business files', async () => {
  const { updates, ui, stageLocalFile } = await render(savedIndex())
  await pickFolder(
    folderFile('Study/data.csv', 'data'),
    folderFile('Study/introduction/introduction.md', 'Study'),
    folderFile('Study/introduction/styles/main.css', 'body {}')
  )
  expect(ui.getByRole('alert').textContent).toContain('styles/main.css')
  expect(stageLocalFile).not.toHaveBeenCalled()
  expect(updates).toHaveLength(0)
})

it('uses the selected HTML introduction and keeps the previous Markdown draft intact', async () => {
  const { ui, updates } = await render(savedIndex())
  const format = ui.getByRole('combobox', { name: 'Introduction format' })
  await pickFolder(folderFile('First/Introduction.MD', '# Original'))
  await chooseFormat(format, 'html')
  await pickFolder(
    folderFile('Report/introduction.md', '# Ignored'),
    folderFile('Report/Introduction.HTML', '<p>Results</p>'),
    folderFile('Report/data.csv', '1,2')
  )
  expect(updates.at(-1)).toMatchObject({
    introductionFormat: 'html',
    introduction: '<p>Results</p>',
    categories: [{ name: 'Report' }]
  })
  expect(
    updates
      .at(-1)
      ?.files.filter((file) => !file.deleted)
      .map((file) => file.originalName)
  ).toEqual(['data.csv'])
  expect(ui.getByRole('alert').textContent).toContain(
    'Used Introduction.HTML and skipped introduction.md.'
  )
  await chooseFormat(format, 'md')
  expect(noteText(ui.getByRole('textbox', { name: 'introduction.md' }))).toBe('# Original')
})

it('leaves the editor alone when two folders supply the same introduction format', async () => {
  const { ui, updates } = await render(savedIndex())
  await pickFolder(
    folderFile('One/introduction.md', '# One'),
    folderFile('Two/Introduction.MD', '# Two')
  )
  expect(ui.getByRole('alert').textContent).toContain('one folder at a time')
  expect(updates).toHaveLength(0)
})

it('does not switch format or overwrite the editor when folder HTML is invalid', async () => {
  const { ui, updates } = await render(introIndex('md'), undefined, undefined, '# Original')
  await pickFolder(folderFile('Report/introduction.html', Uint8Array.of(0xc3, 0x28)))
  expect(ui.getByRole('alert').textContent).toContain('encoded in UTF-8')
  expect(noteText(ui.getByRole('textbox', { name: 'introduction.md' }))).toBe('# Original')
  expect(updates).toHaveLength(0)
})

it('reserves the last file slot for the root introduction and skips nested introductions', async () => {
  const { ui, updates } = await render(savedIndex(PACKAGE_ATTACHMENT_FILE_LIMIT - 1))
  await pickFolder(
    folderFile('Report/data.csv', '1,2'),
    folderFile('Report/notes/introduction.md', '# Nested'),
    folderFile('Report/introduction.html', '<p>Root</p>')
  )
  expect(updates.at(-1)).toMatchObject({
    introductionFormat: 'html',
    introduction: '<p>Root</p>',
    categories: []
  })
  expect(ui.getByRole('alert').textContent).toContain('Too many attachments.')
  expect(ui.getByRole('alert').textContent).toContain('introduction.md')
})

it('reads an exact-limit HTML replacement as UTF-8 and keeps it through rejected replacements', async () => {
  const { ui, updates, stageLocalFile, packageOperation } = await render(savedIndex())
  const format = ui.getByRole('combobox', { name: 'Introduction format' })
  await chooseFormat(format, 'html')
  const input = container.querySelector('input[accept=".html"]')!
  const text = '<p>' + 'é'.repeat((PACKAGE_INTRODUCTION_HTML_MAX_BYTES - 8) / 2) + '</p>\n'
  const file = new File([text], 'notes.HTML')
  await act(async () => fireEvent.change(input, { target: { files: [file] } }))
  expect(updates.at(-1)).toMatchObject({
    introductionFormat: 'html',
    introductionPages: undefined
  })
  expect(updates.at(-1)?.introduction).toBe(text)
  for (const [replacement, message] of [
    [new File([file, 'a'], 'large.html'), 'exceeds the upload size limit'],
    [new File([Uint8Array.of(0xc3, 0x28)], 'invalid.html'), 'encoded in UTF-8']
  ] as const) {
    const previous = updates.length
    await act(async () => fireEvent.change(input, { target: { files: [replacement] } }))
    expect(ui.getByRole('alert').textContent).toContain(message)
    expect(updates).toHaveLength(previous)
  }
  await chooseFormat(format, 'md')
  await chooseFormat(format, 'html')
  expect(noteText(ui.getByRole('textbox', { name: 'introduction.html' }) as HTMLElement)).toBe(text)
  expect(window.api.previewResources.acquire).not.toHaveBeenCalled()
  expect(stageLocalFile).not.toHaveBeenCalled()
  expect(packageOperation).not.toHaveBeenCalledWith(
    expect.objectContaining({ action: 'read-attachment-note-page' })
  )
  expect(ui.queryByRole('button', { name: 'Next page' })).toBeNull()
  await act(async () => ui.getByRole('radio', { name: 'Preview' }).click())
  expect(window.api.previewResources.acquire).toHaveBeenCalledExactlyOnceWith({
    source: 'html-draft-frame',
    path: 'draft.html',
    sessionId: expect.stringMatching(/^draft:/),
    browserDocument: { html: expect.stringContaining(text), assets: [] }
  })
  expect(ui.getByRole('button', { name: 'Show HTML source' })).toBeDefined()
  await act(async () => ui.getByRole('button', { name: 'Attachments' }).click())
  expect(window.api.previewResources.release).toHaveBeenCalledWith({ resourceId: 'draft-frame' })
}, 30_000)

it('loads an existing large HTML introduction once when opening the editor', async () => {
  const text = 'a'.repeat(PACKAGE_NOTE_INLINE_BYTES + 1)
  const index = introIndex('html', text.length)
  const [file] = index.files
  const read = vi.fn(async () => ({
    encoding: 'base64',
    size: file.size,
    truncated: false,
    content: btoa(text)
  }))
  const { ui, packageOperation } = await render(index, undefined, undefined, undefined, {
    expand: false,
    read
  })
  expect(read).not.toHaveBeenCalled()
  const toggle = ui.getByRole('button', { name: 'Attachments' })
  await act(async () => toggle.click())
  expect(read).toHaveBeenCalledExactlyOnceWith({
    projectId: index.projectId,
    sessionId: index.sessionId,
    attachmentId: file.id,
    expectedSha256: file.sha256,
    encoding: 'base64',
    maxBytes: PACKAGE_INTRODUCTION_HTML_MAX_BYTES
  })
  expect(noteText(ui.getByRole('textbox', { name: 'introduction.html' }) as HTMLElement)).toBe(text)
  expect(ui.queryByRole('button', { name: 'Next page' })).toBeNull()
  await act(async () => toggle.click())
  await act(async () => toggle.click())
  expect(read).toHaveBeenCalledTimes(1)
  expect(packageOperation).not.toHaveBeenCalled()
})

it('offers a download for an oversized historical HTML introduction without reading its text', async () => {
  const index = introIndex('html', PACKAGE_INTRODUCTION_HTML_MAX_BYTES + 1)
  const { ui, packageOperation, flush } = await render(index)
  expect(ui.queryByRole('textbox', { name: 'introduction.html' })).toBeNull()
  expect(ui.getByRole('button', { name: /download/i })).toBeDefined()
  await act(async () => expect(await flush()).toBe(true))
  expect(packageOperation).not.toHaveBeenCalled()
  expect(window.api.packageAttachments.read).not.toHaveBeenCalled()
})

it('keeps the saved introduction identity when an empty replacement removes its text', async () => {
  const index = introIndex('html')
  const { ui, updates } = await render(index, undefined, undefined, '<p>Original</p>')
  await pick('input[accept=".html"]', new File([], 'empty.html'))
  expect(noteText(ui.getByRole('textbox', { name: 'introduction.html' }) as HTMLElement)).toBe('')
  expect(ui.getByRole('status').textContent).toContain('without an introduction')
  expect(updates.at(-1)).toMatchObject({
    introductionFormat: 'html',
    introduction: '',
    files: [{ id: index.files[0].id }]
  })
})

it.each([0, 1])(
  'counts a stored note with %i hidden slots and frees capacity on clear or switch',
  async (reservedFileCount) => {
    const index = introIndex(
      'md',
      reservedFileCount,
      PACKAGE_ATTACHMENT_FILE_LIMIT - reservedFileCount
    )
    const { ui, updates, stageLocalFile } = await render(
      index,
      undefined,
      undefined,
      reservedFileCount ? 'M' : '',
      { reservedFileCount }
    )
    await pickFile()
    expect(ui.getByRole('alert').textContent).toContain('Too many attachments')
    expect(stageLocalFile).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)
    if (reservedFileCount) {
      await chooseFormat(ui.getByRole('combobox', { name: 'Introduction format' }), 'html')
      await pick('input[accept=".html"]', new File(['<p>H</p>'], 'note.html'))
    } else await pick('input[accept=".md"]', new File([], 'empty.md'))
    await pickFile()
    expect(updates.at(-1)?.files.at(-1)?.originalName).toBe('new.txt')
    expect(updates.at(-1)?.introduction).toBe(reservedFileCount ? '<p>H</p>' : '')
    if (reservedFileCount) {
      await chooseFormat(ui.getByRole('combobox', { name: 'Introduction format' }), 'md')
      expect(ui.getByRole('alert').textContent).toContain('Too many attachments')
      expect(updates.at(-1)?.introductionFormat).toBe('html')
    }
  }
)

it('offers to reload saved Markdown when its edited pages refer to older bytes', async () => {
  const index = savedIndex(1)
  index.files[0].name = index.files[0].originalName = 'introduction.md'
  index.files[0].size = PACKAGE_NOTE_INLINE_BYTES + 1
  const [file] = index.files
  const { ui, updates } = await render(
    index,
    (request) =>
      request.action === 'read-attachment-note-page'
        ? {
            ...operationResult,
            packageNotePage: {
              offset: 0,
              end: 12,
              text: '<p>Fresh</p>',
              source: { id: file.id, sha256: file.sha256 }
            }
          }
        : operationResult,
    {
      ...packageAttachmentDraftFromIndex(index),
      introductionPages: [
        {
          offset: 0,
          end: 12,
          text: '<p>Edited</p>',
          source: { id: file.id, sha256: 'b'.repeat(64) }
        }
      ]
    }
  )
  const editor = ui.getByRole('textbox', { name: 'introduction.md' }) as HTMLElement
  expect(noteView(editor).state.readOnly).toBe(true)
  expect(noteText(editor)).toBe('<p>Fresh</p>')
  await act(async () => ui.getByRole('button', { name: 'Reload' }).click())
  expect(noteView(editor).state.readOnly).toBe(false)
  expect(updates.at(-1)?.introductionPages).toBeUndefined()
})

async function openIntroductionHelp(button: HTMLElement): Promise<HTMLElement> {
  expect(button.getAttribute('aria-expanded')).toBe('false')
  await act(async () => button.click())
  expect(button.getAttribute('aria-expanded')).toBe('true')
  const panel = within(document.body).getByRole('dialog', {
    name: button.getAttribute('aria-label')!
  })
  return within(panel).getByRole('button', { name: 'Copy prompt' })
}

it('opens introduction help on sustained hover, bridges the gap and preserves editor focus', async () => {
  const { ui } = await render(savedIndex())
  const help = ui.getByRole('button', { name: 'Help for introduction.md' })
  const editor = ui.getByRole('textbox', { name: 'introduction.md' })
  await act(async () => editor.focus())
  vi.useFakeTimers()
  const advance = async (ms: number): Promise<void> => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  }
  try {
    fireEvent.pointerOver(help, { pointerType: 'touch' })
    await advance(300)
    expect(help.getAttribute('aria-expanded')).toBe('false')
    fireEvent.pointerOut(help)
    fireEvent.pointerOver(help, { pointerType: 'mouse' })
    fireEvent.pointerOut(help)
    await advance(300)
    expect(help.getAttribute('aria-expanded')).toBe('false')
    fireEvent.pointerOver(help, { pointerType: 'mouse' })
    await advance(300)
    const panel = within(document.body).getByRole('dialog', { name: 'Help for introduction.md' })
    expect(document.activeElement).toBe(editor)
    fireEvent.pointerOut(help)
    await advance(80)
    fireEvent.pointerOver(panel)
    await advance(300)
    expect(help.getAttribute('aria-expanded')).toBe('true')
    fireEvent.pointerOut(panel)
    await advance(300)
    expect(help.getAttribute('aria-expanded')).toBe('false')
    await advance(1)
    expect(document.activeElement).toBe(editor)

    fireEvent.pointerOver(help, { pointerType: 'mouse' })
    await advance(300)
    await advance(1)
    await act(async () => {
      fireEvent.pointerDown(help, { pointerType: 'mouse' })
      help.focus()
      help.click()
    })
    fireEvent.pointerOut(help)
    await advance(300)
    const copy = within(document.body).getByRole('button', { name: 'Copy prompt' })
    expect(document.activeElement).toBe(copy)
    await act(async () => fireEvent.keyDown(copy, { key: 'Escape' }))
    await advance(1)
    expect(document.activeElement).toBe(help)
  } finally {
    vi.useRealTimers()
  }
})

function mockPromptClipboard(): Mock<(value: string) => Promise<void>> {
  const writeText = vi.fn<(value: string) => Promise<void>>().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  return writeText
}

it.each([false, true])(
  'waits for a file batch before copying the retained files (cancel=%s)',
  async (cancel) => {
    const write = mockPromptClipboard()
    const { ui, stageLocalFile } = await render(savedIndex())
    const gate = Promise.withResolvers<void>()
    const stage = stageLocalFile.getMockImplementation()!
    stageLocalFile.mockImplementation(async (file: File, request: { name: string }) => {
      if (file.name === 'two.txt') await gate.promise
      return stage(file, request)
    })
    await pick(
      '[role="tabpanel"] input[multiple]',
      new File(['1'], 'one.txt'),
      new File(['2'], 'two.txt')
    )
    expect(stageLocalFile).toHaveBeenCalledTimes(2)
    expect(ui.getByRole('progressbar')).toBeDefined()
    const copy = await openIntroductionHelp(
      ui.getByRole('button', { name: 'Help for introduction.md' })
    )
    expect(copy.hasAttribute('disabled')).toBe(true)
    await act(async () => {
      copy.click()
      fireEvent.keyDown(copy, { key: 'c', metaKey: true })
    })
    expect(write).not.toHaveBeenCalled()
    if (cancel) await act(async () => ui.getByRole('button', { name: 'Cancel' }).click())
    await act(async () => gate.resolve())
    expect(ui.queryByRole('progressbar')).toBeNull()
    const ready = within(document.body).getByRole('button', { name: 'Copy prompt' })
    await act(async () => ready.click())
    expect(write).toHaveBeenCalledOnce()
    expect(write.mock.calls[0][0]).toContain('./one.txt')
    expect(write.mock.calls[0][0].includes('./two.txt')).toBe(!cancel)
  }
)

it('keeps help readable while restoring an HTML draft and enables copying after restoration', async () => {
  const htmlDraftId = crypto.randomUUID()
  const restore = Promise.withResolvers<OperationResponse>()
  usePackageOperationStore.setState({ operation: { ...operationResult, htmlDraftId } })
  try {
    const { ui } = await render(introIndex('html'), (request) =>
      request.action === 'read-attachment-html-draft' ? restore.promise : null
    )
    const copy = await openIntroductionHelp(
      ui.getByRole('button', { name: 'Help for introduction.html' })
    )
    expect(copy.hasAttribute('disabled')).toBe(true)
    await act(async () =>
      restore.resolve({
        ...operationResult,
        htmlDraftId,
        htmlDraftBody: { size: 1, content: 'YQ==' }
      })
    )
    expect(
      within(document.body).getByRole('button', { name: 'Copy prompt' }).hasAttribute('disabled')
    ).toBe(false)
  } finally {
    await act(async () => usePackageOperationStore.setState({ operation: null }))
  }
})

it.each(['md', 'html'] as const)(
  'explains why a full package cannot add introduction.%s',
  async (format) => {
    const write = mockPromptClipboard()
    const index = savedIndex(PACKAGE_ATTACHMENT_FILE_LIMIT)
    index.introductionFormat = format
    const { ui } = await render(index)
    const copy = await openIntroductionHelp(
      ui.getByRole('button', { name: 'Help for introduction.' + format })
    )
    expect(copy.hasAttribute('disabled')).toBe(true)
    expect(within(document.body).getByRole('dialog').textContent).toContain(
      'Remove a file before adding introduction.' + format
    )
    await act(async () => fireEvent.keyDown(copy, { key: 'c', ctrlKey: true }))
    expect(write).not.toHaveBeenCalled()
  }
)

it('rechecks hidden slots on a format switch and permits an existing introduction at the limit', async () => {
  const index = savedIndex(PACKAGE_ATTACHMENT_FILE_LIMIT - 1)
  const { ui } = await render(index, undefined, undefined, undefined, { reservedFileCount: 1 })
  const md = ui.getByRole('button', { name: 'Help for introduction.md' })
  expect((await openIntroductionHelp(md)).hasAttribute('disabled')).toBe(true)
  await act(async () => md.click())
  await chooseFormat(ui.getByRole('combobox'), 'html')
  const html = ui.getByRole('button', { name: 'Help for introduction.html' })
  expect((await openIntroductionHelp(html)).hasAttribute('disabled')).toBe(false)
  await act(async () => html.click())
  await act(async () =>
    changeNote(ui.getByRole('textbox', { name: 'introduction.html' }), '<p>Methods</p>')
  )
  expect((await openIntroductionHelp(html)).hasAttribute('disabled')).toBe(false)
})

it.each([true, false])(
  'ignores a stale clipboard result after reopening help (success=%s)',
  async (success) => {
    const write = mockPromptClipboard()
    const gate = Promise.withResolvers<void>()
    write.mockReturnValueOnce(gate.promise)
    const { ui } = await render(savedIndex())
    const md = ui.getByRole('button', { name: 'Help for introduction.md' })
    const first = await openIntroductionHelp(md)
    await act(async () => {
      first.click()
      fireEvent.keyDown(first, { key: 'c', ctrlKey: true })
    })
    expect(write).toHaveBeenCalledOnce()
    await act(async () => md.click())
    if (success) await chooseFormat(ui.getByRole('combobox'), 'html')
    const format = success ? 'html' : 'md'
    const reopened = await openIntroductionHelp(
      ui.getByRole('button', { name: 'Help for introduction.' + format })
    )
    await act(async () => reopened.click())
    expect(write).toHaveBeenCalledOnce()
    await act(async () => {
      if (success) gate.resolve()
      else gate.reject(new Error('Denied'))
    })
    expect(reopened.textContent).toContain('Copy prompt')
    await act(async () => reopened.click())
    expect(write).toHaveBeenCalledTimes(2)
    expect(write.mock.calls[1][0]).toContain('introduction.' + format)
    expect(reopened.textContent).toContain('Copied')
  }
)

it('marks supported nonempty images for on-demand preview and includes selected resources', async () => {
  const write = mockPromptClipboard()
  const max = 64 * 1024 * 1024
  const avifMax = 8 * 1024 * 1024
  const rows = [
    ['plot #1.png', 'image/png', max],
    ['plot #1 (2).png', 'image/png', max + 1],
    ['empty.jpg', 'image/jpeg', 0],
    ['vector.svg', 'image/svg+xml', 1],
    ['icon.bmp', 'image/bmp', 10],
    ['photo.webp', 'image/webp', 1],
    ['small.avif', 'image/avif', avifMax],
    ['large.avif', 'image/avif', avifMax + 1]
  ] as const
  const index = savedIndex(rows.length)
  rows.forEach(([name, mimeType, size], i) =>
    Object.assign(index.files[i], {
      name,
      originalName: i === 1 ? 'plot #1.png' : name,
      mimeType,
      size
    })
  )
  index.resourceReferences = [
    { kind: 'skill', id: 'kept', name: 'Analysis' },
    { kind: 'connector', id: 'skipped', name: 'Excluded' }
  ]
  const draft = packageAttachmentDraftFromIndex(index)
  draft.excludedResourceKeys = ['connector:skipped']
  const { ui } = await render(index, undefined, draft)
  const copy = await openIntroductionHelp(
    ui.getByRole('button', { name: 'Help for introduction.md' })
  )
  await act(async () => copy.click())
  const prompt = write.mock.calls[0][0]
  const items = prompt
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line))
  expect(items.map((item) => item.inlineImage)).toEqual([
    true,
    false,
    false,
    false,
    false,
    true,
    true,
    false,
    false
  ])
  expect(items[0]).toMatchObject({
    name: 'plot #1.png',
    destination: './plot%20%231.png',
    sizeBytes: max
  })
  expect(items[1]).toMatchObject({
    name: 'plot #1.png',
    destination: './plot%20%231%20%282%29.png'
  })
  expect(items.at(-1).name).toBe('Analysis')
  expect(prompt).not.toContain('Excluded')
  expect(prompt).toContain('Images are loaded on demand.')
  expect(prompt).toContain('preview behavior')
})

it('uses English labels for non-ASCII file and resource names without changing link targets', async () => {
  const write = mockPromptClipboard()
  const index = savedIndex(1)
  const filename = '人体心脏血流 #1 100%.gif'
  Object.assign(index.files[0], {
    name: filename,
    originalName: filename,
    mimeType: 'image/gif',
    size: 30
  })
  index.resourceReferences = [
    { kind: 'skill', id: '表格', name: '表格处理' },
    { kind: 'connector', id: 'clinical-trials', name: 'Essais cliniques 🧪' },
    { kind: 'specialist', id: 'nutrition-hepatocyst-evidence', name: '营养–肝囊肿证据整合专家' }
  ]
  const { ui, updates } = await render(index)
  const copy = await openIntroductionHelp(
    ui.getByRole('button', { name: 'Help for introduction.md' })
  )
  await act(async () => copy.click())
  const prompt = write.mock.calls[0][0]
  expect(prompt).toMatch(/^[\x20-\x7e\n]+$/)
  const rows = prompt
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line))
  expect(rows).toEqual([
    {
      label: 'Image 1',
      destination: './' + encodeURIComponent(filename),
      inlineImage: true,
      sizeBytes: 30
    },
    {
      label: 'Skill 2',
      destination: './.resources/skill/' + encodeURIComponent('表格'),
      inlineImage: false
    },
    {
      label: 'Connector 3',
      destination: './.resources/connector/clinical-trials',
      inlineImage: false
    },
    {
      label: 'Specialist 4',
      destination: './.resources/specialist/nutrition-hepatocyst-evidence',
      inlineImage: false
    }
  ])
  expect(updates).toEqual([])
})

it('separates introduction assets from business files across directory and format changes', async () => {
  const write = mockPromptClipboard()
  const index = introIndex('md', 1, 2)
  index.files[1].name = index.files[1].originalName = 'logo.png'
  const { ui } = await render(index, undefined, undefined, 'M', {
    introductionPaths: ['assets/logo.png']
  })
  const copy = async (format: 'md' | 'html'): Promise<string> => {
    const help = ui.getByRole('button', { name: 'Help for introduction.' + format })
    const button = await openIntroductionHelp(help)
    await act(async () => button.click())
    await act(async () => help.click())
    return write.mock.calls.at(-1)![0]
  }
  const md = await copy('md')
  expect(md).toContain(
    'Introduction assets (examples only)\n{"path":"./assets/logo.png","type":"image/png"}'
  )
  expect(md).toContain(
    'Business attachments and resources (examples only)\n{"name":"logo.png","destination":"./logo.png"'
  )
  expect(md).toContain('![Logo](./assets/logo.png)')
  expect(md).toContain('group attachments by purpose')
  expect(md).toContain('[study-data.csv](./study-data.csv)\n![Growth curve](./growth-curve.png)')
  expect(md).toContain('Images are loaded on demand.')
  expect(md).not.toMatch(/getAssetText|Base64|10,000/)

  await pick(
    '[data-introduction-directory]',
    folderFile('Private/introduction.html', '<p>Private draft</p>'),
    folderFile('Private/data/图 #1.json', '{"secret":123}')
  )
  const html = await copy('html')
  for (const [format, prompt] of Object.entries({ md, html })) {
    expect(prompt.split('\n\n')[0]).toContain('ask the user which files or folder to process')
    expect(prompt).toContain('without asking for confirmation, even for a single file')
    expect(prompt).toContain('wait for their answer')
    expect(prompt).toContain('one resource folder')
    expect(prompt).toContain(`introduction/introduction.${format}`)
    expect(prompt).toContain('without asking which list to use')
    expect(prompt).toContain('package attachment index')
    expect(prompt).toContain('All snippets and both lists below are examples only.')
    expect(prompt).toMatch(/^[\x20-\x7e\n]+$/)
    expect(prompt.split('\n').at(-1)).toContain('Before reporting completion')
  }
  expect(html).toContain('<link rel="stylesheet" href="./styles/main.css">')
  expect(html).toContain(
    '<a href="./study-data.csv">study-data.csv</a>\n<img src="./growth-curve.png" alt="Growth curve">'
  )
  expect(html).toContain('{"path":"./data/%E5%9B%BE%20%231.json","type":"application/json"}')
  expect(html).toContain('introduction/styles/ for CSS')
  expect(html).toContain('A simple text introduction can use just the entry file.')
  expect(html).toContain('For rich or interactive pages')
  expect(html).toContain('Avoid @import, image-set()')
  expect(html).toContain('Base64')
  expect(html).toContain('10,000')
  expect(html).toContain('8 MiB')
  expect(html).toContain('paginate')
  expect(html).toContain('Preserve source values, units and field meanings')
  expect(html).toContain('introduction.getAssetText')
  expect(html).toContain('introduction.getAssetUrl')
  expect(html).not.toMatch(/"path":"\.\/assets\/logo.png"|Private|secret/)
  await chooseFormat(ui.getByRole('combobox', { name: 'Introduction format' }), 'md')
  expect(await copy('md')).toBe(md)
})

it('copies the introduction prompt with the same destinations as the attachment picker', async () => {
  const index = savedIndex(2, 1)
  Object.assign(index.files[0], {
    originalName: 'results.csv',
    name: 'results (2).csv',
    categoryId: 'cat_0'
  })
  const draft = packageAttachmentDraftFromIndex(index)
  draft.files[1].deleted = true
  let clipboard = ''
  vi.stubGlobal('navigator', {
    clipboard: {
      writeText: async (value: string) => {
        clipboard = value
      }
    }
  })
  const { ui, updates } = await render(index, undefined, draft)
  const copy = await openIntroductionHelp(
    ui.getByRole('button', { name: 'Help for introduction.md' })
  )
  await act(async () => copy.click())
  expect(clipboard).toContain('introduction.md')
  expect(clipboard).toContain('Use only English filenames in examples.')
  expect(clipboard).toContain(
    'Business attachments and resources (examples only)\n{"name":"results.csv"'
  )
  expect(clipboard).toContain('./results%20%282%29.csv')
  expect(clipboard).not.toContain('Category 0/')
  expect(clipboard).not.toContain('original-1.txt')
  expect(copy.textContent).toContain('Copied')
  expect(updates).toEqual([])
})

it('allows retrying a failed prompt copy with no attachments', async () => {
  let clipboard = ''
  let denied = true
  vi.stubGlobal('navigator', {
    clipboard: {
      writeText: async (value: string) => {
        if (denied) throw new Error('Denied')
        clipboard = value
      }
    }
  })
  const { ui } = await render(introIndex('html'), undefined, undefined, '<p>Private draft</p>')
  const help = ui.getByRole('button', { name: 'Help for introduction.html' })
  const copy = await openIntroductionHelp(help)
  await act(async () => fireEvent.keyDown(copy, { key: 'c', ctrlKey: true }))
  expect(copy.textContent).toContain('Try again')
  denied = false
  await act(async () => copy.click())
  expect(clipboard).toContain('introduction.html')
  expect(clipboard).toContain('Use only English filenames in examples.')
  expect(clipboard).toContain('Introduction assets (examples only)\nNo examples')
  expect(clipboard).toContain('Business attachments and resources (examples only)\nNo examples')
  expect(clipboard).not.toContain('./logo.png')
  expect(clipboard).toContain('<a href=')
  expect(clipboard).toContain('<img src=')
  expect(clipboard).not.toContain('Private draft')
  expect(copy.textContent).toContain('Copied')
})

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
  await act(async () => vi.waitFor(() => expect(updates[0]?.resourceUploads).toHaveLength(1)))
  expect(stageLocalFile.mock.calls[0][0].name).toBe('screening.zip')
  expect(within(panel).queryByText('Folder packaged as screening.zip.')).toBeNull()
  await act(async () => save.resolve())
  expect(ui.getByRole('alert').textContent).toContain('Could not save changes.')
  expect(within(panel).queryByText('Folder packaged as screening.zip.')).toBeNull()
  await act(async () => ui.getByRole('button', { name: 'Retry' }).click())
  const success = within(panel).getByRole('status')
  expect(success.textContent).toBe('Folder packaged as screening.zip.')
  expect(success.closest('[data-alert-level]')?.getAttribute('data-alert-level')).toBe('success')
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
  document.elementFromPoint = (x, y) => (x >= 10 && x < 410 && y >= 40 && y < 360 ? list : null)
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

it('accelerates toward the edge and stops scrolling on retreat, sideways exit and cancellation', async () => {
  const drag = await startCategoryDrag()
  const list = drag.button.closest('fieldset')!
  Object.defineProperties(list, { scrollHeight: { value: 1600 }, clientHeight: { value: 320 } })
  list.scrollTop = 400
  vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const travel = (): number => {
    const start = list.scrollTop
    act(() => vi.advanceTimersByTime(160))
    return list.scrollTop - start
  }

  await drag.move(90, 320)
  const slow = travel()
  expect(slow).toBeGreaterThan(0)
  await drag.move(90, 358)
  expect(travel()).toBeGreaterThan(slow)
  await drag.move(90, 200)
  expect(travel()).toBe(0)
  await drag.move(90, 32)
  expect(travel()).toBeLessThan(0)
  expect(drag.line()).toBeNull()
  expect(drag.zones()).toBeNull()
  await drag.move(420, 42)
  expect(travel()).toBe(0)
  await drag.move(90, 42)
  expect(travel()).toBeLessThan(0)
  await act(async () => fireEvent.keyDown(window, { key: 'Escape' }))
  expect(travel()).toBe(0)
  expect(drag.updates).toHaveLength(0)
})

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

it('cancels a sort if scrolling changes the drop action before the preview updates', async () => {
  const drag = await startCategoryDrag()
  await drag.move(90, 293)
  expect(drag.hint()).toContain('Release to move before “Category 4”')
  // Layout has moved one frame, but the scroll event has not fired yet.
  const list = drag.button.closest('fieldset')!
  list.scrollTop += 6
  for (const row of list.querySelectorAll('[data-attachment-category-id]')) {
    const { x, y, width, height } = row.getBoundingClientRect()
    row.getBoundingClientRect = () => new DOMRect(x, y - 6, width, height)
  }
  await drag.release(90, 293)
  expect(drag.updates).toHaveLength(0)
  expect(drag.hint()).toBeUndefined()
})

it.each(['flatten', 'nest'])(
  'uses the full expanded category to %s the source tree',
  async (mode) => {
    const drag = await startCategoryDrag()
    await drag.move(90, 214)
    expect(drag.zones()?.style.height).toBe('88px')
    expect(drag.line()).toBeNull()
    const x = mode === 'flatten' ? 110 : 310
    await drag.move(x, 258)
    expect(drag.zones()?.style.height).toBe('88px')
    // The visible label is centered exactly on the first child's top edge.
    await drag.move(x, 236)
    expect(drag.hint()).toContain(
      mode === 'flatten'
        ? 'Release to move all files into “Category 2” and remove all source categories'
        : 'Release to add as a subcategory of “Category 2”'
    )
    await drag.release(x, 236)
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

it.each([PACKAGE_ATTACHMENT_FILE_LIMIT - 1, PACKAGE_ATTACHMENT_FILE_LIMIT])(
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
    if (count < PACKAGE_ATTACHMENT_FILE_LIMIT)
      files.push(new File(['fresh'], 'new.txt'), new File(['extra'], 'extra.txt'))
    await act(async () =>
      fireEvent.change(panel.querySelector('input[type=file]')!, {
        target: { files }
      })
    )
    const alert = within(panel).getByRole('alert')
    if (count === PACKAGE_ATTACHMENT_FILE_LIMIT) {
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
    expect(updates.at(-1)?.files).toHaveLength(PACKAGE_ATTACHMENT_FILE_LIMIT)
    expect(updates.at(-1)?.files.at(-1)).toMatchObject({ originalName: 'new.txt' })
  }
)

it('keeps progress and cancellation in Files and stops the remaining selection', async () => {
  const { ui, stageLocalFile, updates } = await render(savedIndex(1))
  const gate = Promise.withResolvers<void>()
  const stage = stageLocalFile.getMockImplementation()!
  stageLocalFile.mockImplementationOnce(async (file: File) => {
    await gate.promise
    return stage(file)
  })
  const panel = within(ui.getByRole('tabpanel', { name: 'Files' }))
  const preview = panel.getByRole('button', { name: 'Preview' })
  const input = panel
    .getByRole('button', { name: 'Upload files' })
    .closest('[role="tabpanel"]')!
    .querySelector('input[type=file][multiple]')!
  await act(async () =>
    fireEvent.change(input, {
      target: { files: [new File(['one'], 'one.txt'), new File(['two'], 'two.txt')] }
    })
  )
  expect(preview.matches(':disabled')).toBe(true)
  expect(panel.getByRole('status').textContent).toBe('Processing selected files…')
  expect(panel.getByRole('progressbar', { name: 'Upload progress' })).toBeDefined()
  await act(async () => panel.getByRole('button', { name: 'Cancel' }).click())
  await act(async () => gate.resolve())
  expect(preview.matches(':disabled')).toBe(false)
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
  expect(alert.closest('[data-alert-level="warning"]')?.classList).toContain('alert-card')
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
  expect(alert.closest('[data-alert-level="error"]')?.classList).toContain('alert-card')
})

it('keeps the existing draft ready to export when a new introduction exceeds capacity', async () => {
  const index = savedIndex(PACKAGE_ATTACHMENT_FILE_LIMIT)
  const { ui, updates, flush } = await render(index)
  const editor = ui.getByRole('textbox', { name: 'introduction.md' }) as HTMLElement

  await act(async () => changeNote(editor, 'New introduction'))

  expect(ui.getByRole('alert').textContent).toBe('Remove a file before adding introduction.md.')
  expect(noteText(editor)).toBe('')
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
  expect(alert.closest('[data-alert-level]')?.getAttribute('data-alert-level')).toBe('error')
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
  await act(async () => changeNote(editor, 'First edit'))
  await act(async () => changeNote(editor, 'Intermediate edit'))
  await act(async () => changeNote(editor, 'Final note'))
  await act(async () =>
    ui.getByRole('button', { name: 'Remove attachment original-0.txt' }).click()
  )
  await act(async () => within(document.body).getByRole('button', { name: 'Remove' }).click())
  expect(packageOperation.mock.calls.map(([request]) => request.action)).toEqual([
    'update-attachment-draft'
  ])
  const help = ui.getByRole('button', { name: 'Help for introduction.md' })
  expect((await openIntroductionHelp(help)).hasAttribute('disabled')).toBe(true)
  await act(async () => first.resolve(operationResult))
  expect(updates.map(({ introduction }) => introduction)).toEqual(['First edit', 'Final note'])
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
    if (
      request.action === 'update-attachment-draft' &&
      request.draft.introduction === 'Edited note'
    ) {
      if (updates.length === 1) throw new Error('Could not write /tmp/private-workspace')
    }
    return operationResult
  })
  const editor = ui.getByRole('textbox', { name: 'introduction.md' }) as HTMLElement
  await act(async () => changeNote(editor, 'Edited note'))
  expect(ui.getByRole('alert').textContent).toContain('Could not save changes.')
  expect(ui.getByRole('alert').textContent).not.toContain('private-workspace')
  await act(async () => ui.getByRole('button', { name: 'Retry' }).click())
  expect(updates.map(({ introduction }) => introduction)).toEqual(['Edited note', 'Edited note'])
  expect(noteText(editor)).toBe('Edited note')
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

it('keeps a folder intact when deletion fails and requests a new confirmation', async () => {
  const index = savedIndex(1, 1)
  index.files[0].categoryId = 'cat_0'
  const { ui } = await render(index, async (request) => {
    if (request.action === 'delete-attachment-folder')
      throw new Error('Package attachments changed. Review the updated selection.')
    return null
  })
  await act(async () => ui.getByRole('button', { name: 'Delete category' }).click())
  const confirmation = within(document.body).getByRole('dialog', {
    name: 'Delete folder “Category 0”?'
  })
  await act(async () =>
    within(confirmation).getByRole('button', { name: 'Confirm deletion' }).click()
  )
  expect(ui.getByRole('alert').textContent).toContain('Review')
  expect(ui.getByRole('button', { name: 'Category 0' })).toBeTruthy()
  expect(ui.getByText('original-0.txt')).toBeTruthy()
  expect(
    within(document.body).queryByRole('dialog', { name: 'Delete folder “Category 0”?' })
  ).toBeNull()
})

it('keeps checks advisory, rejects stale results and jumps from preview into the exact source range', async () => {
  const workers: MockWorker[] = []
  class MockWorker {
    onmessage?: (event: { data: unknown }) => void
    postMessage(): void {
      workers.push(this)
    }
    terminate = vi.fn()
  }
  vi.stubGlobal('Worker', MockWorker)
  const { ui, flush } = await render(introIndex('md'), undefined, undefined, '[a](a.txt)')
  const editor = (): HTMLElement => ui.getByRole('textbox', { name: 'introduction.md' })
  await act(async () => {
    await vi.waitFor(() => expect(workers).toHaveLength(1))
  })
  await act(async () => changeNote(editor(), 'x\n[b](b.txt)'))
  await act(async () => {
    await vi.waitFor(() => expect(workers).toHaveLength(2))
  })
  await act(async () => {
    expect(await flush()).toBe(true)
  })
  await act(async () => {
    workers[1].onmessage?.({ data: [{ path: 'b.txt', from: 6, to: 11, line: 2, column: 5 }] })
    workers[0].onmessage?.({ data: [{ path: 'a.txt', from: 4, to: 9, line: 1, column: 5 }] })
  })
  const warning = ui.getByRole('button', { name: /local resource/i })
  await act(async () => ui.getByRole('radio', { name: 'Preview' }).click())
  await act(async () => warning.click())
  const details = within(document.body).getByRole('dialog', { name: 'Local attachment links' })
  const line = within(details).getByRole('button', { name: 'Line 2' })
  await act(async () => line.click())
  expect(noteView(editor()).state.selection.main).toMatchObject({ from: 6, to: 11 })
  expect(document.activeElement).toBe(editor())
})

it('debounces note checks, clears old warnings, and keeps one request for continuous edits', async () => {
  vi.useFakeTimers()
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const workers: MockWorker[] = []
  class MockWorker {
    onmessage?: (event: { data: unknown }) => void
    postMessage(): void {
      workers.push(this)
    }
    terminate = vi.fn()
  }
  vi.stubGlobal('Worker', MockWorker)
  const { ui } = await render(introIndex('md'), undefined, undefined, '[old](old.txt)')
  const editor = (): HTMLElement => ui.getByRole('textbox', { name: 'introduction.md' })

  await act(async () => vi.advanceTimersByTimeAsync(299))
  expect(workers).toHaveLength(0)
  expect(ui.queryByLabelText('Checking local attachment links')).toBeNull()
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(workers).toHaveLength(1)
  workers[0].onmessage?.({ data: [{ path: 'old.txt', from: 7, to: 14, line: 1, column: 8 }] })
  await act(async () => undefined)
  expect(ui.getByRole('button', { name: /local resource/i })).toBeTruthy()

  await act(async () => changeNote(editor(), '[new](new.txt)'))
  expect(ui.queryByRole('button', { name: /local resource/i })).toBeNull()
  expect(ui.queryByLabelText('Checking local attachment links')).toBeNull()
  await act(async () => vi.advanceTimersByTimeAsync(299))
  expect(workers).toHaveLength(1)
  await act(async () => changeNote(editor(), '[newer](newer.txt)'))
  await act(async () => vi.advanceTimersByTimeAsync(299))
  expect(workers).toHaveLength(1)
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(workers).toHaveLength(2)
  expect(ui.getByLabelText('Checking local attachment links')).toBeTruthy()
})

function stubParsingWorker(): Mock<typeof parseReferences> {
  const parsed = vi.fn(parseReferences)
  vi.stubGlobal(
    'Worker',
    class {
      onmessage?: (event: { data: unknown }) => void
      postMessage(input: Parameters<typeof parseReferences>): void {
        this.onmessage?.({ data: parsed(...input) })
      }
      terminate = vi.fn()
    }
  )
  return parsed
}

it('keeps warnings for unsupported image references and reuses the parse on upload', async () => {
  const parsed = stubParsingWorker()
  const index = introIndex('md', 1, 3)
  Object.assign(index.files[1], {
    originalName: 'huge.png',
    name: 'huge.png',
    mimeType: 'image/png',
    size: 9 * 1024 ** 2
  })
  Object.assign(index.files[2], {
    originalName: 'data.csv',
    name: 'data.csv',
    mimeType: 'text/csv'
  })
  await render(
    index,
    () => operationResult,
    undefined,
    '[ok](data.csv) ![bad](data.csv) ![huge](huge.png) [new](new.txt)'
  )
  await act(async () => {
    await vi.waitFor(() => expect(parsed).toHaveBeenCalledOnce())
  })
  const warnings = (): string[] =>
    Array.from(container.querySelectorAll('.cm-source-warning'), (el) => el.textContent!)
  expect(warnings()).toEqual(['data.csv', 'new.txt'])
  await pickFile()
  expect(warnings()).toEqual(['data.csv'])
  expect(parsed).toHaveBeenCalledOnce()
})

it('preserves the source selection and history through a preview round trip', async () => {
  const { ui } = await render(introIndex('md'), undefined, undefined, 'original')
  const editor = (): HTMLElement => ui.getByRole('textbox', { name: 'introduction.md' })
  await act(async () => changeNote(editor(), 'edited', 3))
  for (const name of ['Preview', 'Source'])
    await act(async () => ui.getByRole('radio', { name }).click())
  expect(noteView(editor()).state.selection.main.head).toBe(3)
  act(() => {
    undo(noteView(editor()))
  })
  expect(noteText(editor())).toBe('original')
  act(() => {
    redo(noteView(editor()))
  })
  expect(noteText(editor())).toBe('edited')
})

it('shares pages between editing and checking, and clears the split warning when edited', async () => {
  const size = PACKAGE_NOTE_INLINE_BYTES + 1
  const index = introIndex('md', size)
  const { id, sha256 } = index.files[0]
  const reads: number[] = []
  const parsed = stubParsingWorker()
  const last = Promise.withResolvers<void>()
  const { ui } = await render(index, async (request) => {
    if (request.action !== 'read-attachment-note-page') return operationResult
    const { offset } = request
    reads.push(offset)
    if (offset) await last.promise
    return {
      ...operationResult,
      packageNotePage: {
        offset,
        end: offset ? size : 6,
        text: offset ? 'txt)' : '[x](a.',
        source: { id, sha256 }
      }
    }
  })
  const editor = (): HTMLElement => ui.getByRole('textbox', { name: 'introduction.md' })
  await act(async () => {
    await vi.waitFor(() => expect(reads).toContain(6))
  })
  await act(async () => changeNote(editor(), '[x](b.'))
  await act(async () => last.resolve())
  await act(async () => {
    await vi.waitFor(() => expect(parsed).toHaveBeenCalledWith('md', '[x](b.txt)'))
  })
  await act(async () => ui.getByRole('button', { name: /local resource/i }).click())
  await act(async () => within(document.body).getByRole('button', { name: 'Line 1' }).click())
  expect(ui.getByText(/continues on the next page/)).toBeDefined()
  await act(async () => changeNote(editor(), 'fixed'))
  expect(ui.queryByText(/continues on the next page/)).toBeNull()
  await act(async () => ui.getByRole('button', { name: 'Next page' }).click())
  expect(reads).toEqual([0, 6])
})

it('does not offer retry when the document is over the fixed checking limit', async () => {
  const index = introIndex('md', 9 * 1024 ** 2)
  const { id, sha256 } = index.files[0]
  const { ui } = await render(index, () => ({
    ...operationResult,
    packageNotePage: { offset: 0, end: 3, text: 'abc', source: { id, sha256 } }
  }))
  expect(ui.getByText(/Could not check local links/)).toBeDefined()
  expect(ui.queryByRole('button', { name: 'Retry' })).toBeNull()
})

it.each(['stale SHA', 'timeout'])(
  'retries a later page after %s without discarding validated pages',
  async (failure) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const size = PACKAGE_NOTE_INLINE_BYTES + 1
    const index = introIndex('md', size)
    const { id, sha256 } = index.files[0]
    const reads: number[] = []
    const { ui, flush } = await render(index, (request) => {
      if (request.action !== 'read-attachment-note-page') return operationResult
      const { offset } = request
      const stale = offset && !reads.includes(offset)
      reads.push(offset)
      if (stale && failure === 'timeout') return new Promise<OperationResponse>(() => {})
      return {
        ...operationResult,
        packageNotePage: {
          offset,
          end: offset ? size : 3,
          text: 'abc',
          source: { id, sha256: stale ? 'b'.repeat(64) : sha256 }
        }
      }
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15001)
    })
    await act(async () => {
      expect(await flush()).toBe(true)
    })
    await act(async () => ui.getByRole('button', { name: 'Retry' }).click())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350)
    })
    expect(ui.queryByText(/Could not check local links/)).toBeNull()
    expect(reads).toEqual([0, 3, 3])
  }
)
