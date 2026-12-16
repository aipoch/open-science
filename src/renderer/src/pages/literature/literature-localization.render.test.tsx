// @vitest-environment jsdom
import { create } from 'zustand'
import type { LiteratureRendererHost } from '@/pages/literature/public/host'
import { createLiteratureTestRenderer } from '../../../../../test/renderer/literature'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { i18next } from '@/i18n'
import {
  LITERATURE_ITEM_TYPES,
  type LiteratureItemType
} from '@aipoch/literature-citations/contracts'
import {
  LITERATURE_COLLECTION_NAME_CONFLICT,
  type LiteratureItemView
} from '@aipoch/literature-library/contracts'
import { literatureItemInputSchema } from '@aipoch/literature-library/item'
import {
  type ApplicationCommandErrorEnvelope,
  unwrapApplicationCommandOutcome
} from '../../../../shared/application-command-contract'
import { CitationStylesView } from './CitationStylesView'
import {
  CollectionEditorDialog,
  type CollectionEditorDialogHandle
} from './collections/CollectionEditorDialog'
import type { SmartCollectionCellActions } from './collections/SmartCollectionDecision'
import { LiteratureMetadataEditor } from './detail/LiteratureMetadataEditor'
import { LiteratureMergeReview } from './duplicates/LiteratureMergeReview'
import { LiteratureTypeControl } from './list/LiteratureInlineEditors'
import { LiteratureResultsTable } from './list/LiteratureResultsTable'
import { createLiteratureSelectionStore } from './list/literature-selection'

const { render } = createLiteratureTestRenderer({
  get api() {
    return window.api
  },
  onRecovered: () => () => {},
  useProjectStore: create(() => ({
    projects: []
  })) as unknown as LiteratureRendererHost['useProjectStore'],
  useNavigationStore: create(() => ({
    openSession: () => false
  })) as unknown as LiteratureRendererHost['useNavigationStore']
})

const previousApi = window.api
const locales = ['de', 'es', 'fr', 'zh-Hans', 'zh-Hant', 'ja', 'ko', 'ru'] as const
const switchLanguage = async (language: string): Promise<void> => {
  await act(async () => {
    await i18next.changeLanguage(language)
  })
}

afterEach(async () => {
  cleanup()
  window.api = previousApi
  await switchLanguage('en')
})

it('updates the selected type label without replacing the focused select trigger', async () => {
  const labels = Object.fromEntries(LITERATURE_ITEM_TYPES.map((type) => [type, type])) as Record<
    LiteratureItemType,
    string
  >
  const onCommit = vi.fn().mockResolvedValue(undefined)
  const view = render(
    <LiteratureTypeControl
      value="book"
      title="Reference"
      labels={{ ...labels, book: 'Book' }}
      onCommit={onCommit}
    />
  )
  const trigger = screen.getByRole('combobox', { name: 'Reference type: Reference' })
  expect(trigger.textContent).toBe('Book')
  trigger.focus()
  await switchLanguage('fr')
  view.rerender(
    <LiteratureTypeControl
      value="book"
      title="Reference"
      labels={{ ...labels, book: 'Livre' }}
      onCommit={onCommit}
    />
  )
  expect(screen.getByRole('combobox')).toBe(trigger)
  expect(trigger.textContent).toBe('Livre')
  expect(document.activeElement).toBe(trigger)
  expect(onCommit).not.toHaveBeenCalled()
})

it('retranslates shared rating labels without replacing focused row controls or their actions', async () => {
  const entry: LiteratureItemView = {
    id: 'rating-reference',
    item: literatureItemInputSchema.parse({ itemType: 'book', title: 'Reference' }),
    metadataRevision: 1,
    createdAt: 1,
    updatedAt: 1,
    attachments: [],
    collectionIds: [],
    projectIds: []
  }
  const persistInlineItem = vi.fn().mockResolvedValue(undefined)
  render(
    <LiteratureResultsTable
      menu={{
        scope: 'library',
        total: 1,
        style: { current: 'apa' },
        locale: 'en-US',
        resolveSelectedItemIds: vi.fn(),
        moveBetweenCollections: false,
        collections: [],
        projects: [],
        moveSelectedItems: vi.fn(),
        addSelectedItemsToProject: vi.fn(),
        requestReadSelection: vi.fn(),
        readingPending: false,
        requestBatchLookup: vi.fn(),
        exportSelectedItems: vi.fn(),
        openMerge: vi.fn(),
        previewRestoreSelection: vi.fn(),
        runLifecycleAction: vi.fn(),
        setError: vi.fn()
      }}
      tableScrollRef={createRef()}
      tableMinWidth={600}
      selectedCollection={undefined}
      smartTableBlocked={false}
      items={[entry]}
      selectionStore={createLiteratureSelectionStore()}
      visibleOrderedTableColumns={['rating']}
      tableColumnLabels={{
        readingStatus: 'Status',
        type: 'Type',
        authors: 'Authors',
        year: 'Year',
        publication: 'Publication',
        tags: 'Tags',
        abstract: 'Abstract',
        rating: 'Rating',
        notes: 'Notes',
        url: 'URL'
      }}
      rowNumbers={new Map([[entry.id, 1]])}
      section="library"
      isBatching={false}
      pendingDecisions={new Set()}
      collectionId={undefined}
      smartRunningCollection={undefined}
      smartView={undefined}
      completedReevaluation={undefined}
      singleReevaluation={undefined}
      attachmentOperations={[]}
      smartCellActions={{ current: {} as SmartCollectionCellActions }}
      itemTypeLabels={
        Object.fromEntries(LITERATURE_ITEM_TYPES.map((type) => [type, type])) as Record<
          LiteratureItemType,
          string
        >
      }
      rowActions={{
        current: {
          persistInlineItem,
          setReadingStatus: vi.fn(),
          openSelectedItemDetail: vi.fn(),
          previewFirstAttachment: vi.fn(),
          setItemsLifecycle: vi.fn(),
          requestPermanentDeletion: vi.fn()
        }
      }}
      entriesPageTransitionLoading={false}
      entriesPagination={null}
    />
  )
  const button = screen.getByRole('button', { name: 'Set rating to 4' })
  button.focus()
  for (const locale of ['zh-Hans', 'fr']) {
    await switchLanguage(locale)
    expect(
      screen.getByRole('button', {
        name: i18next.t('Set rating to {{rating}}', { rating: 4 })
      })
    ).toBe(button)
    expect(document.activeElement).toBe(button)
  }
  await act(async () => fireEvent.click(button))
  expect(persistInlineItem).toHaveBeenCalledWith(entry, { rating: 4 })
})

it.each([
  ['create', 'offline', 'Collection could not be created.'],
  ['edit', 'offline', 'Collection could not be updated.'],
  [
    'create',
    LITERATURE_COLLECTION_NAME_CONFLICT,
    'A collection with this name already exists at this level. Choose another name.'
  ]
] as const)(
  'retranslates an existing %s error (%s) without losing the draft or retry target',
  async (mode, cause, message) => {
    const transact = vi.fn().mockRejectedValueOnce(new Error(cause)).mockResolvedValue({})
    window.api = { literature: { transact } } as unknown as Window['api']
    const ref = createRef<CollectionEditorDialogHandle>()
    const onSaved = vi.fn()
    render(<CollectionEditorDialog ref={ref} onSaved={onSaved} />)
    act(() => {
      if (mode === 'create') ref.current!.openCreate()
      else
        ref.current!.openEdit({
          id: 'collection-a',
          name: 'Existing',
          revision: 1,
          description: '',
          itemCount: 0,
          createdAt: 1,
          updatedAt: 1
        })
    })
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Research 北京' } })
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'Draft description' }
    })
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', {
          name: mode === 'create' ? 'Create collection' : 'Save changes'
        })
      )
    })
    expect(screen.getByRole('alert').textContent).toBe(message)
    const dialog = screen.getByRole('dialog')
    await switchLanguage('zh-Hans')
    expect(screen.getByRole('dialog')).toBe(dialog)
    expect(
      screen.getByRole('heading', {
        name: i18next.t(mode === 'create' ? 'New collection' : 'Edit collection')
      })
    ).toBeTruthy()
    expect((screen.getByLabelText(i18next.t('Name')) as HTMLInputElement).value).toBe(
      'Research 北京'
    )
    expect((screen.getByLabelText(i18next.t('Description')) as HTMLTextAreaElement).value).toBe(
      'Draft description'
    )
    const retry = screen.getByRole('button', {
      name: i18next.t(mode === 'create' ? 'Create collection' : 'Save changes')
    })
    expect(i18next.t(message)).not.toBe(message)
    expect.soft(screen.getByRole('alert').textContent).toBe(i18next.t(message))
    await act(async () => {
      fireEvent.click(retry)
    })
    expect(transact).toHaveBeenCalledTimes(2)
    expect(transact.mock.calls[1]).toEqual(transact.mock.calls[0])
    expect(onSaved).toHaveBeenCalledWith({
      id: mode === 'edit' ? 'collection-a' : undefined,
      revision: mode === 'edit' ? 2 : undefined,
      name: 'Research 北京',
      description: 'Draft description'
    })
  }
)

// The renderer owns transport-error presentation, not CSL validation or filesystem storage.
const importStyleWithFailure = async (
  failure: ApplicationCommandErrorEnvelope,
  transport: 'electron' | 'web' = 'electron'
): Promise<string> => {
  const content = '<style/>'
  const citationStyles = vi.fn(async (request: { kind: 'import'; content: string }) => {
    expect(request.kind).toBe('import')
    const error = JSON.parse(JSON.stringify(failure))
    if (transport === 'electron') throw error
    return unwrapApplicationCommandOutcome({ ok: false, error })
  })
  window.api = { literature: { citationStyles } } as unknown as Window['api']
  const onStylesChange = vi.fn()
  render(<CitationStylesView styles={[]} onBack={vi.fn()} onStylesChange={onStylesChange} />)
  expect(screen.getByRole('button', { name: i18next.t('Import CSL') })).toBeTruthy()
  const file = new File([content], 'invalid.csl', { type: 'application/xml' })
  Object.defineProperty(file, 'text', { value: async () => content })
  await act(async () => {
    fireEvent.change(screen.getByLabelText(i18next.t('Import CSL'), { selector: 'input' }), {
      target: { files: [file] }
    })
  })
  expect(citationStyles).toHaveBeenCalledExactlyOnceWith({ kind: 'import', content })
  expect(onStylesChange).not.toHaveBeenCalled()
  return screen.getByRole('alert').textContent ?? ''
}

it.each(locales)(
  'localizes CSL XML transport errors and reacts to locale changes in %s',
  async (locale) => {
    await switchLanguage(locale)
    const message = await importStyleWithFailure(
      { code: 'csl-invalid-xml', message: 'The selected file is not valid CSL XML.' },
      'web'
    )
    expect(message).not.toBe('The selected file is not valid CSL XML.')
    expect(message).toBe(i18next.t('The selected file is not valid CSL XML.'))
    await switchLanguage('en')
    expect(screen.getByRole('alert').textContent).toBe('The selected file is not valid CSL XML.')
    await switchLanguage(locale)
    expect(screen.getByRole('alert').textContent).toBe(message)
  }
)

it.each([
  ['csl-missing-metadata', 'The CSL style must include a title and an id.'],
  [
    'csl-dependent-style',
    'Dependent CSL styles are not supported yet. Import an independent style.'
  ]
] as const)('localizes the %s transport error', async (code, english) => {
  await switchLanguage('zh-Hans')
  const message = await importStyleWithFailure({ code, message: english })
  expect(message).not.toBe(english)
  expect(message).toBe(i18next.t(english))
})

it('localizes an undefined CSL macro while preserving its exact name', async () => {
  await switchLanguage('zh-Hans')
  const macro = 'author-原名'
  const message = await importStyleWithFailure({
    code: 'csl-undefined-macro',
    message: `The CSL style references an undefined macro: ${macro}`,
    parameters: { macro }
  })
  expect(message).toContain(macro)
  expect(message).not.toBe(`The CSL style references an undefined macro: ${macro}`)
  expect(message).toBe(
    i18next.t('The CSL style references an undefined macro: {{macro}}', { macro })
  )
})

it.each(locales)(
  'uses the editor Place label in merge headings and choices in %s',
  async (locale) => {
    await switchLanguage(locale)
    const entries: LiteratureItemView[] = ['北京', 'Paris'].map((place, index) => ({
      id: `reference-${index}`,
      item: literatureItemInputSchema.parse({
        itemType: 'book',
        title: index === 0 ? '原书名' : 'Original title',
        typeFields: { publisherPlace: place }
      }),
      metadataRevision: 1,
      createdAt: 1,
      updatedAt: 1,
      attachments: [],
      collectionIds: [],
      projectIds: []
    }))
    const editor = render(
      <LiteratureMetadataEditor
        item={entries[0].item}
        saving={false}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />
    )
    const label = i18next.t('Place')
    expect((screen.getByLabelText(label) as HTMLInputElement).value).toBe('北京')
    editor.unmount()
    const onSourceChange = vi.fn()
    render(
      <LiteratureMergeReview
        entries={entries}
        survivorId={entries[0].id}
        onSurvivorChange={vi.fn()}
        sources={{}}
        onSourceChange={onSourceChange}
        fieldLabel={(field) => field}
        creatorLabel={() => ''}
        itemTypeLabels={
          Object.fromEntries(LITERATURE_ITEM_TYPES.map((type) => [type, type])) as Record<
            LiteratureItemType,
            string
          >
        }
        disabled={false}
      />
    )
    expect(screen.getAllByText('原书名').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Original title').length).toBeGreaterThan(0)
    expect(screen.getByText('北京')).toBeTruthy()
    expect(screen.getByText('Paris')).toBeTruthy()
    expect.soft(screen.queryByText('publisherPlace')).toBeNull()
    expect.soft(screen.queryByText(label)).not.toBeNull()
    const choice = screen.getByRole('radio', {
      name: i18next.t('Use {{field}} from reference {{number}}', { field: label, number: 2 })
    })
    fireEvent.click(choice)
    expect(onSourceChange).toHaveBeenCalledWith('type:publisherPlace', entries[1].id)
  }
)

it.each([
  ['list', 'Citation styles could not be loaded. Please try again.'],
  ['import', 'The CSL style could not be imported. Please try again.'],
  ['delete', 'The CSL style could not be deleted. Please try again.']
] as const)(
  'localizes unknown %s errors without exposing raw diagnostics',
  async (kind, message) => {
    await switchLanguage('zh-Hans')
    const citationStyles = vi.fn().mockRejectedValue(new Error('EACCES: /private/style.csl'))
    window.api = { literature: { citationStyles } } as unknown as Window['api']
    await act(async () => {
      render(
        <CitationStylesView
          styles={
            kind === 'list'
              ? undefined
              : [{ id: 'custom:style', title: 'Original title', source: 'custom' }]
          }
          onBack={vi.fn()}
          onStylesChange={vi.fn()}
        />
      )
    })
    if (kind === 'delete') {
      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', {
            name: i18next.t('Delete {{style}}', { style: 'Original title' })
          })
        )
      })
    } else if (kind === 'import') {
      const file = new File(['<'], 'invalid.csl')
      Object.defineProperty(file, 'text', { value: async () => '<' })
      await act(async () => {
        fireEvent.change(screen.getByLabelText(i18next.t('Import CSL'), { selector: 'input' }), {
          target: { files: [file] }
        })
      })
    }
    expect(screen.getByRole('alert').textContent).toBe(i18next.t(message))
    expect(screen.getByRole('alert').textContent).not.toContain('/private')
    await switchLanguage('en')
    expect(screen.getByRole('alert').textContent).toBe(message)
  }
)
