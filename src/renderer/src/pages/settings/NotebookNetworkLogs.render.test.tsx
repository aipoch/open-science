// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { parse } from 'papaparse'
import { NotebookNetworkLogs } from './NotebookNetworkLogs'
let root: Root, container: HTMLDivElement
const query = vi.fn(),
  retention = vi.fn(),
  saveBlobFile = vi.fn()
beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  query.mockReset().mockResolvedValue({ records: [], retentionDays: 90, warnings: [] })
  retention.mockReset().mockResolvedValue(30)
  saveBlobFile.mockReset().mockResolvedValue({ saved: true })
  ;(window as unknown as { api: unknown }).api = {
    network: { queryNotebookLogs: query, setNotebookLogRetention: retention },
    saveBlobFile
  }
})
afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
  container.remove()
  delete (window as unknown as { api?: unknown }).api
})
it('loads on entry as a secondary page with the last seven local dates and advanced options collapsed', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 0, 3, 17))
  await act(async () => root.render(<NotebookNetworkLogs />))
  expect(query).toHaveBeenCalledWith({
    from: new Date(2025, 11, 28).getTime(),
    to: new Date(2026, 0, 3, 23, 59, 59, 999).getTime()
  })
  expect(
    container.querySelector('[aria-expanded="false"][aria-controls]')?.getAttribute('aria-label')
  ).toBe('Advanced options')
  expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  expect(document.body.textContent).toContain('No matching network records.')
  expect(document.body.textContent).toContain('Retention days')
  expect(document.body.textContent).toContain(
    'Agent web fetches follow public-web rules independently of Relaxed and Strict modes and show “—” under Network mode. Agent connector calls show the mode set at the time of the call for reference.'
  )
})
it('displays a previously saved custom retention without changing it on entry', async () => {
  query.mockResolvedValueOnce({ records: [], retentionDays: 45, warnings: [] })
  await act(async () => root.render(<NotebookNetworkLogs />))
  expect(document.querySelector('button[aria-label="Retention days"]')?.textContent).toBe('45')
  expect(
    [...document.querySelectorAll('button')].some((button) => button.textContent === 'Save')
  ).toBe(false)
  expect(retention).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain(
    'Every 3 days, logs older than the configured retention period are deleted.'
  )
})

it('keeps the last successful query when a new filter fails before loading more', async () => {
  const firstPage = {
    records: [
      {
        t: '2026-11-12T00:00:00.000Z',
        level: 'info' as const,
        scope: 'notebook:network' as const,
        msg: 'network access' as const,
        data: {
          eventId: 'event-1',
          requestId: 'request-1',
          mode: 'relaxed' as const,
          projectId: 'project-1',
          sessionId: 'session-1',
          runtime: 'python',
          host: 'example.org',
          port: 443,
          protocol: 'https' as const,
          notebookRunId: 'run-1'
        }
      }
    ],
    cursor: 'cursor-relaxed',
    retentionDays: 90,
    warnings: []
  }
  let calls = 0
  query.mockImplementation(async () => {
    calls++
    if (calls === 1) return firstPage
    if (calls === 2) throw new Error('temporary read failure')
    return { ...firstPage, records: [] }
  })
  await act(async () => root.render(<NotebookNetworkLogs />))
  await act(async () => {
    fireEvent.submit(document.querySelector('form')!)
  })
  expect(document.body.textContent).toContain('Could not load network logs.')
  await act(async () =>
    fireEvent.click(
      [...document.querySelectorAll('button')].find((b) => b.textContent === 'Load more')!
    )
  )
  expect(query).toHaveBeenLastCalledWith({ ...query.mock.calls[0][0], cursor: 'cursor-relaxed' })
})

it('exports every matching page with separate name columns and literal spreadsheet cells', async () => {
  const first = {
    t: '2026-11-12T00:00:00.000Z',
    data: {
      eventId: 'event-1',
      source: 'connector',
      actor: 'agent',
      mode: 'strict',
      connector: 'pubmed',
      tool: 'search_articles',
      httpAddresses: ['https://example.org'],
      projectId: 'project-1',
      projectName: '  =1+1',
      sessionId: 'session-1',
      sessionName: 'Report, "draft"',
      outcome: 'completed'
    }
  }
  const page = { records: [first], cursor: 'next', warnings: [], retentionDays: 90 }
  query
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce({
      ...page,
      records: [{ ...first, data: { ...first.data, sessionId: 'session-2' } }],
      cursor: undefined
    })
  await act(async () => root.render(<NotebookNetworkLogs />))
  const exportButton = screen.getByRole('button', { name: 'Export CSV' })
  expect(exportButton.textContent).toBe('')
  await act(async () => fireEvent.click(exportButton))
  const applied = query.mock.calls[0][0]
  expect(query.mock.calls.slice(1).map(([request]) => request)).toEqual([
    { ...applied, limit: 200, cursor: undefined },
    { ...applied, limit: 200, cursor: 'next' }
  ])
  expect(saveBlobFile).toHaveBeenCalledOnce()
  const { data, mimeType, suggestedName } = saveBlobFile.mock.calls[0][0]
  expect(mimeType).toBe('text/csv')
  expect(suggestedName).toBe('network-logs.csv')
  const result = parse<Record<string, string>>(new TextDecoder().decode(data), { header: true })
  expect(result.errors).toEqual([])
  expect(result.data).toMatchObject([
    {
      Target: 'pubmed\nsearch_articles\nhttps://example.org',
      'Project ID': 'project-1',
      'Project name': "'  =1+1",
      'Session ID': 'session-1',
      'Session name': 'Report, "draft"'
    },
    { 'Session ID': 'session-2' }
  ])
})

it('retains read warnings through pagination and failed searches until a new search succeeds', async () => {
  const page = { records: [], retentionDays: 90, warnings: ['Invalid record'], cursor: 'next' }
  query
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ...page, cursor: 'last' })
    .mockResolvedValueOnce({ ...page, cursor: undefined, warnings: [] })
    .mockRejectedValueOnce(new Error('read failed'))
  await act(async () => root.render(<NotebookNetworkLogs />))
  const warning = 'Network logs may be incomplete.'
  for (let i = 0; i < 2; i++) {
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Load more' })))
    expect(screen.getAllByText(warning)).toHaveLength(1)
  }
  const form = container.querySelector('form')!
  await act(async () => fireEvent.submit(form))
  expect(screen.queryByText(warning)).not.toBeNull()
  await act(async () => fireEvent.submit(form))
  expect(screen.queryByText(warning)).toBeNull()
})
