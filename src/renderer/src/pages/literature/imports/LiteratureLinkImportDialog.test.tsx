// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { literatureItemInputSchema } from '@aipoch/literature-library/item'
import {
  ApplicationCommandError,
  type LiteratureMetadataLookupFailure
} from '../../../../../shared/application-command-contract'
import { LiteratureLinkImportDialog } from './LiteratureLinkImportDialog'

const { lookupMetadata } = vi.hoisted(() => ({ lookupMetadata: vi.fn() }))
vi.mock('../renderer-host', () => ({
  useLiteratureHost: () => ({ api: { literature: { lookupMetadata } } })
}))
afterEach(cleanup)
beforeEach(() => {
  lookupMetadata.mockReset()
})
const item = literatureItemInputSchema.parse({
  itemType: 'preprint',
  title: 'A discovered paper',
  identifiers: [{ scheme: 'arxiv', value: '2401.12345', isPrimary: true }]
})
const enter = (value: string): void => {
  fireEvent.change(screen.getByLabelText('DOI, arXiv, PMID, PMCID or links'), { target: { value } })
}

it('describes input limits in the empty dialog without enabling lookup', () => {
  render(
    <LiteratureLinkImportDialog onBatchResolved={vi.fn()} onClose={vi.fn()} onResolved={vi.fn()} />
  )
  const input = screen.getByRole('textbox') as HTMLTextAreaElement
  expect(input.placeholder).toBe('Paste one identifier or link per line')
  expect(screen.getByText('Lines: 0 / 100')).not.toBeNull()
  expect(screen.getByText('Up to 2048 characters per line.')).not.toBeNull()
  expect(input.value).toBe('')
  expect(
    (screen.getByRole('button', { name: 'Find references' }) as HTMLButtonElement).disabled
  ).toBe(true)
})

it('can compare examples while editing and collapse them without changing the input', () => {
  render(
    <LiteratureLinkImportDialog onBatchResolved={vi.fn()} onClose={vi.fn()} onResolved={vi.fn()} />
  )
  const input = screen.getByRole('textbox') as HTMLTextAreaElement
  enter('10.1234/paper')
  const toggle = screen.getByRole('button', { name: 'View examples', expanded: false })
  const examples = document.getElementById(toggle.getAttribute('aria-controls')!)!
  expect(examples.hidden).toBe(true)
  fireEvent.click(toggle)
  expect(examples.hidden).toBe(false)
  expect(examples.textContent?.split('\n')).toEqual([
    'https://doi.org/10.1038/nphys1170',
    '10.1038/171737a0',
    '1706.03762',
    '35486828',
    'PMC3690193'
  ])
  enter('10.1234/paper\nPMC3690193')
  fireEvent.click(screen.getByRole('button', { name: 'Hide examples', expanded: true }))
  expect(examples.hidden).toBe(true)
  expect(input.value).toBe('10.1234/paper\nPMC3690193')
  expect(lookupMetadata).not.toHaveBeenCalled()
})

it('focuses the input when the dialog opens', async () => {
  render(
    <LiteratureLinkImportDialog onBatchResolved={vi.fn()} onClose={vi.fn()} onResolved={vi.fn()} />
  )
  const input = screen.getByLabelText('DOI, arXiv, PMID, PMCID or links')
  await waitFor(() => expect(document.activeElement).toBe(input))
})

it('rejects unsupported URLs locally and permits correction', async () => {
  const onResolved = vi.fn()
  render(
    <LiteratureLinkImportDialog
      onBatchResolved={vi.fn()}
      onClose={vi.fn()}
      onResolved={onResolved}
    />
  )
  enter('https://example.com/paper')
  fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
  expect(await screen.findByRole('alert')).not.toBeNull()
  expect(lookupMetadata).not.toHaveBeenCalled()
  lookupMetadata.mockResolvedValue(item)
  enter('https://arxiv.org/pdf/2401.12345v2.pdf')
  fireEvent.keyDown(screen.getByLabelText('DOI, arXiv, PMID, PMCID or links'), {
    key: 'Enter',
    ctrlKey: true
  })
  await waitFor(() => expect(onResolved).toHaveBeenCalledWith(item, 'arXiv'))
  expect(lookupMetadata).toHaveBeenCalledExactlyOnceWith('arxiv:2401.12345')
})

it('shows the failed identifier in the results and allows retry', async () => {
  lookupMetadata.mockRejectedValueOnce(new Error('Offline')).mockResolvedValue(item)
  const onResolved = vi.fn()
  render(
    <LiteratureLinkImportDialog
      onBatchResolved={vi.fn()}
      onClose={vi.fn()}
      onResolved={onResolved}
    />
  )
  enter('10.1234/paper')
  fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
  expect((await screen.findByRole('alert')).textContent).toBe('Reference lookup failed. Try again.')
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.getByRole('rowheader', { name: '10.1234/paper' })).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(onResolved).toHaveBeenCalledWith(item, 'DOI'))
})

it('deduplicates submissions and ignores late results after cancellation', async () => {
  let finish!: (value: typeof item) => void
  lookupMetadata.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  const onClose = vi.fn()
  const onResolved = vi.fn()
  render(
    <LiteratureLinkImportDialog
      onBatchResolved={vi.fn()}
      onClose={onClose}
      onResolved={onResolved}
    />
  )
  enter('10.1234/paper')
  fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter', ctrlKey: true })
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Find references' })).toBeNull()
  expect(lookupMetadata).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('status').textContent).toBe('Searching…')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(onClose).toHaveBeenCalledOnce()
  await act(async () => finish(item))
  expect(onResolved).not.toHaveBeenCalled()
})

it('ignores a lookup result after unmount', async () => {
  let finish!: (value: typeof item) => void
  lookupMetadata.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  const onResolved = vi.fn()
  const { unmount } = render(
    <LiteratureLinkImportDialog
      onBatchResolved={vi.fn()}
      onClose={vi.fn()}
      onResolved={onResolved}
    />
  )
  enter('10.1234/paper')
  fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
  unmount()
  await act(async () => finish(item))
  expect(onResolved).not.toHaveBeenCalled()
})

it('does not dispatch another lookup after close even if the parent has not unmounted it', () => {
  lookupMetadata.mockResolvedValue(item)
  const onClose = vi.fn()
  render(
    <LiteratureLinkImportDialog onBatchResolved={vi.fn()} onClose={onClose} onResolved={vi.fn()} />
  )
  enter('10.1234/paper')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(onClose).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
  expect(lookupMetadata).not.toHaveBeenCalled()
})

it.each([
  ['https://pubmed.ncbi.nlm.nih.gov/35486828/', 'pmid:35486828', 'PMID'],
  ['https://pmc.ncbi.nlm.nih.gov/articles/PMC12345/', 'pmcid:PMC12345', 'PMCID']
])('resolves %s through the existing review flow', async (input, reference, source) => {
  lookupMetadata.mockResolvedValue(item)
  const onResolved = vi.fn()
  render(
    <LiteratureLinkImportDialog
      onBatchResolved={vi.fn()}
      onClose={vi.fn()}
      onResolved={onResolved}
    />
  )
  enter(input)
  fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
  await waitFor(() => expect(onResolved).toHaveBeenCalledWith(item, source))
  expect(lookupMetadata).toHaveBeenCalledWith(reference)
})

it('keeps partial failures, deduplicates identifiers, and forwards successful records for selection', async () => {
  lookupMetadata.mockResolvedValueOnce(item).mockRejectedValueOnce(new Error('Offline'))
  const onBatchResolved = vi.fn()
  const onResolved = vi.fn()
  render(
    <LiteratureLinkImportDialog
      onBatchResolved={onBatchResolved}
      onClose={vi.fn()}
      onResolved={onResolved}
    />
  )
  enter('arxiv:2401.12345\nhttps://arxiv.org/abs/2401.12345v2\ninvalid\nPMID:35486828')
  fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
  const review = await screen.findByRole('button', { name: 'Review references' })
  expect(lookupMetadata).toHaveBeenCalledTimes(2)
  const table = screen.getByRole('table', { name: 'Lookup results' })
  const rows = within(table).getAllByRole('row').slice(1)
  expect(rows.map((row) => within(row).getByRole('rowheader').textContent)).toEqual([
    'arxiv:2401.12345',
    'invalid',
    'PMID:35486828'
  ])
  expect(rows.map((row) => within(row).getByRole('cell').textContent)).toEqual([
    item.title,
    'Use a DOI, arXiv ID, PMID, PMCID, or a supported article link.',
    expect.stringContaining('Reference lookup failed. Try again.')
  ])
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Find references' })).toBeNull()
  expect(within(rows[1]).queryByRole('button', { name: 'Retry' })).toBeNull()
  expect(within(rows[2]).getByRole('button', { name: 'Retry' })).not.toBeNull()
  expect(review.getAttribute('data-variant')).toBe('default')
  expect(screen.getByText('PMID:35486828')).not.toBeNull()
  expect(onResolved).not.toHaveBeenCalled()
  fireEvent.click(review)
  expect(onBatchResolved.mock.calls[0][0]).toEqual([item])
})

it('bounds the batch and keeps Enter available for multiline input', async () => {
  render(
    <LiteratureLinkImportDialog onBatchResolved={vi.fn()} onClose={vi.fn()} onResolved={vi.fn()} />
  )
  enter('10.1234/a')
  fireEvent.keyDown(screen.getByLabelText('DOI, arXiv, PMID, PMCID or links'), { key: 'Enter' })
  expect(lookupMetadata).not.toHaveBeenCalled()
  enter(Array.from({ length: 100 }, () => '10.1234/a').join('\n\n'))
  expect(screen.getByText('Lines: 100 / 100')).not.toBeNull()
  expect(screen.getByRole('button', { name: 'Find references' }).hasAttribute('disabled')).toBe(
    false
  )
  enter(Array.from({ length: 101 }, () => '10.1234/a').join('\n'))
  expect(screen.getByText('Lines: 101 / 100')).not.toBeNull()
  expect(screen.getByRole('button', { name: 'Find references' }).hasAttribute('disabled')).toBe(
    true
  )
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', ctrlKey: true })
  expect(await screen.findByRole('alert')).not.toBeNull()
  expect(lookupMetadata).not.toHaveBeenCalled()
  enter('10.1234/a')
  expect(screen.queryByRole('alert')).toBeNull()
})

it('counts completed and remaining queue rows, including failures', async () => {
  let failFirst!: (reason: Error) => void
  let finishSecond!: (value: typeof item) => void
  lookupMetadata
    .mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          failFirst = reject
        })
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSecond = resolve
        })
    )
  render(
    <LiteratureLinkImportDialog onBatchResolved={vi.fn()} onClose={vi.fn()} onResolved={vi.fn()} />
  )
  enter('10.1234/a\nhttps://doi.org/10.1234/a\ninvalid\n\n35486828')
  expect(screen.getByText('Lines: 4 / 100')).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
  expect(screen.getByRole('status').textContent).toContain('Completed 1/3 · 2 remaining')
  expect(within(screen.getByRole('status')).getByText('Failed: 1')).not.toBeNull()
  const table = screen.getByRole('table', { name: 'Lookup results' })
  const cells = (): (string | null)[] =>
    within(table)
      .getAllByRole('cell')
      .map((cell) => cell.textContent)
  expect(cells()).toEqual([
    'Searching…',
    'Use a DOI, arXiv ID, PMID, PMCID, or a supported article link.',
    'Queued'
  ])
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('button', { name: 'View examples' })).toBeNull()
  expect(lookupMetadata.mock.calls).toEqual([['10.1234/a']])
  await act(async () => failFirst(new Error('Offline')))
  expect(screen.getByRole('status').textContent).toContain('Completed 2/3 · 1 remaining')
  expect(within(screen.getByRole('status')).getByText('Failed: 2')).not.toBeNull()
  expect(lookupMetadata.mock.calls).toEqual([['10.1234/a'], ['pmid:35486828']])
  expect(cells()).toEqual([
    'Reference lookup failed. Try again.',
    'Use a DOI, arXiv ID, PMID, PMCID, or a supported article link.',
    'Searching…'
  ])
  await act(async () => finishSecond(item))
  expect(screen.getByRole('status').textContent).toBe('Failed: 2')
  expect(screen.getByRole('button', { name: 'Review references' })).not.toBeNull()
})

it('stops dispatching remaining batch lookups after cancellation', async () => {
  let finish!: (value: typeof item) => void
  lookupMetadata.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  const onBatchResolved = vi.fn()
  render(
    <LiteratureLinkImportDialog
      onBatchResolved={onBatchResolved}
      onClose={vi.fn()}
      onResolved={vi.fn()}
    />
  )
  enter('10.1234/a\n10.1234/b')
  fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await act(async () => finish(item))
  expect(lookupMetadata).toHaveBeenCalledTimes(1)
  expect(onBatchResolved).not.toHaveBeenCalled()
})

it('continues after an early provider failure and preserves native metadata without serialization', async () => {
  const rich = literatureItemInputSchema.parse({
    ...item,
    itemType: 'review',
    rights: 'CC BY 4.0',
    citationKey: 'existing-key',
    extra: 'Keep this note',
    typeFields: { volume: '12', custom: 'Keep this field' },
    identifiers: [
      { scheme: 'pmcid', value: 'PMC12345', isPrimary: true },
      { scheme: 'pmid', value: '35486828', isPrimary: false }
    ]
  })
  lookupMetadata
    .mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValueOnce(rich)
    .mockResolvedValueOnce(item)
  const onBatchResolved = vi.fn()
  render(
    <LiteratureLinkImportDialog
      onBatchResolved={onBatchResolved}
      onClose={vi.fn()}
      onResolved={vi.fn()}
    />
  )
  enter('10.1234/missing\nPMC12345\ninvalid\narxiv:2401.12345')
  fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Review references' }))
  expect(lookupMetadata.mock.calls.map(([reference]) => reference)).toEqual([
    '10.1234/missing',
    'pmcid:PMC12345',
    'arxiv:2401.12345'
  ])
  expect(onBatchResolved).toHaveBeenCalledExactlyOnceWith([rich, item])
})

it('allows retry when every lookup fails and never offers an empty import', async () => {
  lookupMetadata.mockRejectedValue(new Error('Offline'))
  render(
    <LiteratureLinkImportDialog onBatchResolved={vi.fn()} onClose={vi.fn()} onResolved={vi.fn()} />
  )
  enter('10.1234/a\n10.1234/b')
  fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
  const retries = await screen.findAllByRole('button', { name: 'Retry' })
  expect(retries).toHaveLength(2)
  expect(screen.queryByRole('button', { name: 'Find references' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Review references' })).toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
  lookupMetadata.mockResolvedValue(item)
  fireEvent.click(retries[1])
  expect(await screen.findByRole('button', { name: 'Review references' })).not.toBeNull()
  expect(lookupMetadata.mock.calls.flat()).toEqual(['10.1234/a', '10.1234/b', '10.1234/b'])
  expect(screen.getByRole('status').textContent).toBe('Failed: 1')
  expect(screen.queryByRole('textbox')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Start a new batch' }))
  const freshInput = screen.getByRole('textbox') as HTMLTextAreaElement
  expect(freshInput.value).toBe('')
  expect(document.activeElement).toBe(freshInput)
  expect(screen.queryByRole('table')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Review references' })).toBeNull()
  expect(lookupMetadata).toHaveBeenCalledTimes(3)
  enter('10.1234/c')
  expect(screen.getByRole('button', { name: 'Find references' })).not.toBeNull()
})

it('ignores a single-row retry that resolves after cancellation', async () => {
  let finish!: (value: typeof item) => void
  lookupMetadata.mockRejectedValueOnce(new Error('Offline')).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  const onResolved = vi.fn()
  const onClose = vi.fn()
  render(
    <LiteratureLinkImportDialog
      onBatchResolved={vi.fn()}
      onClose={onClose}
      onResolved={onResolved}
    />
  )
  enter('10.1234/paper')
  fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
  expect(screen.queryByRole('textbox')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await act(async () => finish(item))
  expect(onClose).toHaveBeenCalledOnce()
  expect(onResolved).not.toHaveBeenCalled()
  expect(lookupMetadata.mock.calls.flat()).toEqual(['10.1234/paper', '10.1234/paper'])
})

it('treats a successful single lookup as a terminal handoff even before the parent unmounts', async () => {
  lookupMetadata.mockResolvedValue(item)
  const onResolved = vi.fn()
  render(
    <LiteratureLinkImportDialog
      onBatchResolved={vi.fn()}
      onClose={vi.fn()}
      onResolved={onResolved}
    />
  )
  enter('10.1234/a')
  fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
  await waitFor(() => expect(onResolved).toHaveBeenCalledOnce())
  expect(screen.queryByRole('button', { name: 'Find references' })).toBeNull()
  expect(lookupMetadata).toHaveBeenCalledTimes(1)
})

const metadataError = (failures: LiteratureMetadataLookupFailure[]): ApplicationCommandError =>
  new ApplicationCommandError('literature-metadata-lookup-failed', 'Private provider diagnostics', {
    failures
  })

it.each<readonly [LiteratureMetadataLookupFailure, string]>([
  [{ source: 'crossref', reason: 'not-found' }, 'Crossref did not return a matching record.'],
  [
    { source: 'datacite', reason: 'rate-limit' },
    'DataCite is rate limiting requests. Try again later.'
  ],
  [{ source: 'pubmed', reason: 'timeout' }, 'PubMed request timed out.'],
  [{ source: 'europe-pmc', reason: 'network' }, 'Could not connect to Europe PMC.'],
  [
    { source: 'crossref', reason: 'service-unavailable' },
    'Crossref is temporarily unavailable. Try again later.'
  ],
  [{ source: 'arxiv', reason: 'authentication' }, 'Access to arXiv was denied.'],
  [{ source: 'arxiv', reason: 'invalid-response' }, 'arXiv returned an invalid response.'],
  [{ source: 'pubmed', reason: 'no-title' }, 'PubMed returned metadata without a title.'],
  [{ source: 'provider', reason: 'unknown' }, 'Metadata source lookup failed. Try again.']
])('shows the safe source and reason for a single failure: %j', async (failure, message) => {
  lookupMetadata.mockRejectedValue(metadataError([failure]))
  render(
    <LiteratureLinkImportDialog onBatchResolved={vi.fn()} onClose={vi.fn()} onResolved={vi.fn()} />
  )
  enter('10.1234/paper')
  fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
  expect((await screen.findByRole('alert')).textContent).toBe(message)
  expect(screen.queryByText('Private provider diagnostics')).toBeNull()
  expect(screen.getAllByRole('alert')).toHaveLength(1)
  expect(screen.getByRole('button', { name: 'Retry' })).not.toBeNull()
})

it('preserves each actual fallback failure and updates only the retried row', async () => {
  lookupMetadata
    .mockResolvedValueOnce(item)
    .mockRejectedValueOnce(
      metadataError([
        { source: 'crossref', reason: 'not-found' },
        { source: 'datacite', reason: 'timeout' },
        { source: 'europe-pmc', reason: 'network' }
      ])
    )
    .mockRejectedValueOnce(
      new ApplicationCommandError(
        'literature-metadata-temporarily-unavailable',
        'Private provider diagnostics',
        { failures: [{ source: 'europe-pmc', reason: 'rate-limit' }] }
      )
    )
    .mockResolvedValueOnce(item)
  const onBatchResolved = vi.fn()
  render(
    <LiteratureLinkImportDialog
      onBatchResolved={onBatchResolved}
      onClose={vi.fn()}
      onResolved={vi.fn()}
    />
  )
  enter('arxiv:2401.12345\n10.1234/paper')
  fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
  expect(
    await screen.findByText(
      'Crossref did not return a matching record. DataCite request timed out. Could not connect to Europe PMC.'
    )
  ).not.toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByText(item.title)).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(
    await screen.findByText('Europe PMC is rate limiting requests. Try again later.')
  ).not.toBeNull()
  expect(screen.queryByText(/Crossref did not return/u)).toBeNull()
  expect(screen.getByText(item.title)).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() =>
    expect(screen.queryByText('Europe PMC is rate limiting requests. Try again later.')).toBeNull()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Review references' }))
  expect(onBatchResolved).toHaveBeenCalledExactlyOnceWith([item, item])
  expect(lookupMetadata.mock.calls.flat()).toEqual([
    'arxiv:2401.12345',
    '10.1234/paper',
    '10.1234/paper',
    '10.1234/paper'
  ])
})

it('distinguishes titleless metadata from invalid input and never reviews either row', async () => {
  lookupMetadata.mockResolvedValue({ ...item, title: '  ' })
  const onBatchResolved = vi.fn()
  render(
    <LiteratureLinkImportDialog
      onBatchResolved={onBatchResolved}
      onClose={vi.fn()}
      onResolved={vi.fn()}
    />
  )
  enter('invalid\nPMID:35486828')
  fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
  expect(await screen.findByText('The returned metadata has no title.')).not.toBeNull()
  expect(
    screen.getByText('Use a DOI, arXiv ID, PMID, PMCID, or a supported article link.')
  ).not.toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Review references' })).toBeNull()
  expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1)
  expect(onBatchResolved).not.toHaveBeenCalled()
})

it.each([
  new Error('https://user:secret@example.com/private?api_key=secret'),
  {
    code: 'literature-metadata-lookup-failed',
    message: 'private upstream response',
    parameters: { failures: [{ source: 'https://secret.example', reason: 'not-found' }] }
  },
  { code: 'command-failed', message: 'Crossref lookup timed out', parameters: undefined }
])(
  'uses neutral copy for unrecognized failures without showing raw diagnostics: %j',
  async (failure) => {
    lookupMetadata.mockRejectedValue(failure)
    render(
      <LiteratureLinkImportDialog
        onBatchResolved={vi.fn()}
        onClose={vi.fn()}
        onResolved={vi.fn()}
      />
    )
    enter('PMC12345')
    fireEvent.click(screen.getByRole('button', { name: 'Find references' }))
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Reference lookup failed. Try again.'
    )
    expect(screen.getByRole('dialog').textContent).not.toMatch(/secret|private upstream|Crossref/u)
  }
)
