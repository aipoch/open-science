// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { waitFor } from '@testing-library/react'
import { WorkspaceToolDiffBlock } from './WorkspaceToolDiffBlock'
import { DiffViewer } from '@/components/diff-viewer'
import * as sourceLoader from '@/components/source-editor/source-loader'
import {
  reconcileTextAnnotationRanges,
  textAnnotationAnchorForRange
} from './annotations/text-annotation-range'
import { noteText, noteView } from '@/components/source-editor/test-helpers'
import { preloadSourceEditor } from '@/components/source-editor/source-loader'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ToolActivity } from '@/stores/session-store'
import { useNavigationStore } from '@/stores/navigation-store'
import type { NotebookRunRecord } from '../../../../shared/notebook'

import { formatNotebookRunOutputLineMeta } from './notebook-run-figures'
import { buildToolActivityDetails } from './workspace-tool-activity-details'
import { WorkspaceToolDetailsRow } from './WorkspaceToolDetailsRow'
import { i18next } from '@/i18n'

const createActivity = (overrides: Partial<ToolActivity>): ToolActivity => ({
  id: 'tool-1',
  kind: 'tool',
  title: '',
  status: 'completed',
  eventIds: [],
  sortIndex: 1,
  createdAt: 1710000000000,
  updatedAt: 1710000000000,
  ...overrides
})

const createNotebookRun = (overrides: Partial<NotebookRunRecord> = {}): NotebookRunRecord => ({
  runId: 'notebook-run-1',
  cellId: 'cell-1',
  source: 'agent',
  kernelKind: 'r',
  script: 'plot(1:3)',
  status: 'completed',
  startedAt: 1710000000000,
  text: { stdout: 'saved: plot.png\n', stderr: '', traceback: '', plain: [] },
  outputs: [
    { type: 'stream', name: 'stdout', text: 'saved: plot.png\n' },
    { type: 'display', data: { 'image/png': 'QUJD' } }
  ],
  artifacts: [],
  workingFiles: [
    {
      path: '/workspace/plot.png',
      relativePath: 'plot.png',
      kind: 'other',
      createdByRunId: 'notebook-run-1'
    }
  ],
  ...overrides
})

describe('WorkspaceToolDetailsRow', () => {
  let container: HTMLDivElement
  let root: Root

  beforeAll(async () => {
    await preloadSourceEditor()
  })
  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('keeps the original patch and both labeled tool excerpts when the reader fails', async () => {
    root = createRoot(container)
    const loaded = vi.spyOn(sourceLoader, 'loaded', 'get').mockReturnValue(undefined)
    const preload = vi
      .spyOn(sourceLoader, 'preloadSourceEditor')
      .mockRejectedValue(new Error('offline'))
    const patch = '@@ -1 +1 @@\n-old\n+new\n'
    try {
      await act(async () =>
        root.render(
          <>
            <DiffViewer name="notes.txt" patch={patch} defaultOpen />
            <WorkspaceToolDiffBlock
              section={{
                kind: 'diff',
                label: 'Edit',
                path: 'notes.txt',
                oldText: 'before',
                newText: 'after',
                addedLines: 1,
                removedLines: 1
              }}
            />
          </>
        )
      )
      const blocks = container.querySelectorAll('pre')
      expect(blocks).toHaveLength(2)
      expect(blocks[0].textContent).toBe(patch)
      expect(blocks[1].textContent).toMatch(/Removed:.*before.*Added:.*after/s)
      expect(preload).toHaveBeenCalledTimes(2)
    } finally {
      loaded.mockRestore()
      preload.mockRestore()
    }
  })

  it.each([
    [null, 'new\r\n\r\nend\n', 'new\n\nend', '+ CRLF+ CRLF+'],
    ['old\n', '', 'old', '−'],
    ['a\rb', 'new', 'a\nb\nnew', '− CR−+'],
    ['old', 'new', 'old\nnew', '−+']
  ] as const)(
    'shows a read-only tool diff without synthetic line numbers for %s to %s',
    async (oldText, newText, value, signs) => {
      const activity = createActivity({
        providerToolName: 'Edit',
        toolKind: 'edit',
        title: 'Edit file.ts',
        toolContent: [{ type: 'diff', path: 'file.ts', oldText, newText }]
      })
      const details = buildToolActivityDetails(activity)!
      root = createRoot(container)
      const render = (expanded: boolean): React.JSX.Element => (
        <WorkspaceToolDetailsRow
          activity={activity}
          details={details}
          isExpanded={expanded}
          onToggle={() => undefined}
        />
      )
      await act(async () => root.render(render(false)))
      expect(container.querySelector('.cm-content')).toBeNull()
      await act(async () => root.render(render(true)))
      const body = container.querySelector<HTMLElement>(
        '[data-testid="tool-diff-block"] .cm-content'
      )!
      expect(body?.getAttribute('aria-readonly')).toBe('true')
      expect(noteText(body)).toBe(value)
      expect(container.querySelector('.cm-lineNumbers')?.textContent).toBe(signs)
      expect(container.querySelector('[data-diff-line]')).toBeNull()
    }
  )

  it.each([
    ['same\n\n', '−same− +'],
    ['same\r\n\r\n', '−same\r−\r+'],
    ['same\r\r', '−same\r\r+']
  ])('restores legacy tool anchors for %j without guessing duplicates', async (oldText, prefix) => {
    root = createRoot(container)
    await act(async () =>
      root.render(
        <WorkspaceToolDiffBlock
          section={{
            kind: 'diff',
            path: 'file.txt',
            label: 'file.txt',
            oldText,
            newText: 'same',
            addedLines: 1,
            removedLines: 2
          }}
        />
      )
    )
    const ranges = reconcileTextAnnotationRanges(
      container,
      [
        {
          id: 'second',
          quote: 'same',
          anchor: { position: { start: prefix.length, end: prefix.length + 4 }, prefix }
        },
        {
          id: 'both',
          quote: prefix.slice(1) + 'same',
          anchor: { position: { start: 1, end: prefix.length + 4 }, prefix: '−' }
        },
        { id: 'ambiguous', quote: 'same' }
      ],
      new Map()
    )
    expect(ranges.has('ambiguous')).toBe(false)
    expect(textAnnotationAnchorForRange(container, ranges.get('second')!)?.position).toEqual({
      start: 6,
      end: 10
    })
    expect(textAnnotationAnchorForRange(container, ranges.get('both')!)?.position).toEqual({
      start: 0,
      end: 10
    })
  })

  it.each(['create_schedule', 'manage_current_schedule'])(
    'keeps %s history free of duplicate or empty summary headings',
    async (tool) => {
      const activity = createActivity({
        title: `mcp__open_science_schedule__${tool}`,
        rawInput:
          tool === 'create_schedule'
            ? {
                draft: {
                  name: 'Weekly review',
                  rule: { kind: 'daily', time: '09:00', timeZone: 'UTC' },
                  action: {
                    kind: 'send_session_message',
                    message: 'Read the latest results.\nReport changes.'
                  }
                }
              }
            : { change: { kind: 'close' } }
      })
      const details = buildToolActivityDetails(activity)!
      root = createRoot(container)
      await act(async () =>
        root.render(
          <WorkspaceToolDetailsRow
            activity={activity}
            details={details}
            isExpanded
            onToggle={() => undefined}
          />
        )
      )
      const panel = container.querySelector('[data-testid="tool-details"]')!
      expect(panel.querySelector('h4')).toBeNull()
      expect(container.querySelector('[data-testid="tool-chip"]')?.textContent).not.toContain('·')
      if (tool === 'create_schedule') {
        expect(container.querySelector('[data-testid="tool-chip"]')?.textContent).toContain(
          'Weekly review'
        )
        expect(panel.querySelector('[data-testid="tool-summary-card"]')?.textContent).not.toContain(
          'Weekly review'
        )
        expect(panel.textContent).toContain('Read the latest results.')
      } else {
        expect(panel.querySelector('[data-testid="tool-summary-card"]')).toBeNull()
      }
    }
  )

  it.each([
    ['declined', 'completed', 'declined', 'declined by you'],
    ['closed', 'in_progress', 'permission-closed', 'request ended'],
    ['completed', 'completed', undefined, 'Allowed once'],
    ['awaiting-approval', 'pending', undefined, 'waiting for your approval']
  ] as const)(
    'renders a separate read-only %s code-review receipt from restored activity data',
    async (phase, status, toolDisposition, label) => {
      const source = 'import os\n\nos.unlink(path)\n'
      const original = createActivity({
        id: 'app-approval:receipt',
        appOwned: true,
        providerToolName: 'Open-Science',
        title: 'Review potentially destructive code',
        status,
        toolDisposition,
        rawInput: {
          code: source,
          notebookCodeRisk: {
            runId: 'internal-run-id',
            language: 'python',
            environment: 'default-python',
            cwd: '/workspace/data',
            risks: [{ operation: 'os.unlink', source: 'os.unlink(path)', line: 3 }]
          }
        }
      })
      const activity: ToolActivity = JSON.parse(JSON.stringify(original))
      const details = buildToolActivityDetails(activity)!
      expect(details.defaultExpanded).toBe(false)
      root = createRoot(container)
      await act(async () =>
        root.render(
          <WorkspaceToolDetailsRow
            activity={activity}
            details={details}
            phase={phase}
            isExpanded
            onToggle={() => undefined}
          />
        )
      )
      const header = container.querySelector('[data-testid="tool-chip"]')!
      expect(header.textContent).toContain('Code risk review')
      expect(header.textContent).toContain(label)
      expect(header.textContent).toContain('os.unlink')
      const receipt = container.querySelector('[data-testid="notebook-code-review-receipt"]')!
      expect(
        receipt.querySelector('[data-highlighted="true"]')?.getAttribute('data-code-line')
      ).toBe('3')
      expect(
        noteText(receipt.querySelector<HTMLElement>('[data-testid="tool-code-block"] .cm-content')!)
      ).toBe(source)
      expect(receipt.querySelector('details')?.open).toBe(false)
      expect(container.textContent).not.toContain('notebookCodeRisk')
      expect(container.textContent).not.toContain('internal-run-id')
      expect(container.textContent).not.toContain('/workspace/data')
      expect(container.textContent).not.toContain('Allow once')
      expect(container.querySelector('[data-testid="permission-header"]')).toBeNull()
    }
  )

  it.each([
    ['notebook_execute', 'python', 'python'],
    ['notebook_execute', 'r', 'r'],
    ['repl_execute', 'repl', 'javascript'],
    ['bash_execute', 'bash', 'bash']
  ])(
    'numbers %s / %s source lines without marking ordinary code as risky',
    async (tool, language, syntax) => {
      const source = '\n  first_line\n\nlast_line\n'
      const activity = createActivity({
        providerToolName: `mcp__open-science-notebook__${tool}`,
        rawInput: { language, code: source },
        rawOutput: { stdout: 'output\n', status: 'completed' }
      })
      const details = buildToolActivityDetails(activity)!
      root = createRoot(container)
      await act(async () =>
        root.render(
          <WorkspaceToolDetailsRow
            activity={activity}
            details={details}
            isExpanded
            onToggle={() => undefined}
          />
        )
      )
      const block = container.querySelector('[data-testid="tool-code-block"]')!
      expect(block.getAttribute('data-language')).toBe(syntax)
      const content = block.querySelector<HTMLElement>('.cm-content')!
      expect(noteText(content)).toBe(source)
      expect(noteView(content).state.doc.lines).toBe(5)
      expect(noteView(content).state.doc.line(2).text).toBe('  first_line')
      expect(block.querySelector('.cm-lineNumbers')).not.toBeNull()
      expect(block.querySelector('[data-highlighted="true"]')).toBeNull()
      const output = details.sections.find(
        (section) => section.kind === 'code' && section.label === 'Output'
      )
      expect(output).not.toHaveProperty('showLineNumbers', true)
    }
  )

  it('does not double-count the legacy plain projection of stdout and stderr', () => {
    root = createRoot(container)
    const run = createNotebookRun({
      outputs: [],
      text: {
        stdout: 'first\nsecond\n',
        stderr: 'warning\n',
        traceback: '',
        plain: ['first\nsecond\n', 'warning\n']
      }
    })

    expect(formatNotebookRunOutputLineMeta(run, i18next.t)).toBe('3 lines of output')
  })

  it.each([
    'mcp__open-science-literature__list_pdf_elements',
    'open_science_literature_list_pdf_elements',
    'mcp.open-science-literature.list_pdf_elements',
    'mcp__open_science_literature__list_pdf_elements'
  ])('shows discovery coverage without treating %s as read evidence', async (providerToolName) => {
    const activity = createActivity({
      providerToolName,
      rawInput: {},
      rawOutput: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              document: { documentId: 'private-binding', name: 'Trial.pdf' },
              elements: [
                {
                  elementRef: 'opaque-secret-reference',
                  kind: 'table',
                  caption: 'Table 2. Outcomes',
                  pageStart: 2,
                  pageEnd: 2
                }
              ],
              coverage: {
                checkedPages: [1, 2, 3],
                parsedPages: [2],
                unavailablePages: [1, 3],
                scanComplete: false
              },
              warnings: ['Some checked pages have no cache.'],
              nextCursor: 'private-cursor'
            })
          }
        ]
      }
    })
    root = createRoot(container)
    await act(async () =>
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={buildToolActivityDetails(activity)!}
          isExpanded
          onToggle={() => undefined}
        />
      )
    )
    expect(container.textContent).toContain('PDF figures and tables')
    expect(container.textContent).toContain('Trial.pdf')
    expect(container.textContent).toContain('Elements: 1')
    expect(container.textContent).toContain('Parsed pages: 1 / 3')
    expect(container.textContent).toContain('Some PDF content could not be extracted or delivered.')
    expect(container.textContent).toContain('More results are available')
    expect(container.textContent).not.toContain('opaque-secret-reference')
    expect(container.textContent).not.toContain('private-cursor')
    expect(container.textContent).not.toContain('passages')
  })

  it('renders annotation MCP results as the Literature card surface', async () => {
    const activity = createActivity({
      providerToolName: 'mcp__open-science-literature__list_pdf_annotations',
      rawInput: { documentId: 'paper-1' },
      rawOutput: {
        documentId: 'paper-1',
        total: 1,
        annotations: [{ id: 'a1', kind: 'highlight', pageNumber: 2, quote: 'Result' }]
      }
    })
    root = createRoot(container)
    await act(async () =>
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={buildToolActivityDetails(activity)!}
          isExpanded
          onToggle={() => undefined}
        />
      )
    )
    expect(container.querySelector('[data-testid="literature-tool-card"]')).not.toBeNull()
    expect(container.textContent).toContain('Notes & Annotations')
    expect(container.textContent).toContain('Result')
    expect(container.textContent).not.toContain('INPUT')
  })

  it('renders annotation MCP failures instead of an empty success card', async () => {
    const activity = createActivity({
      providerToolName: 'mcp__open-science-literature__create_pdf_annotation',
      rawOutput: { error: { code: 'PDF_ANNOTATION_FAILED', message: 'Target unavailable.' } }
    })
    root = createRoot(container)
    await act(async () =>
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={buildToolActivityDetails(activity)!}
          isExpanded
          onToggle={() => undefined}
        />
      )
    )
    expect(container.textContent).toContain('Target unavailable.')
    expect(container.textContent).not.toContain('Created')
  })

  it('shows the selected figure caption and image delivery without rendering Base64 as text', async () => {
    const activity = createActivity({
      providerToolName: 'mcp.open-science-literature.read_pdf_element',
      rawOutput: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              document: { name: 'Trial.pdf' },
              kind: 'figure',
              caption: 'Figure 3. Survival by treatment group.',
              pageStart: 2,
              pageEnd: 2,
              imageIncluded: true,
              warnings: [],
              nextCursor: null
            })
          },
          { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }
        ]
      }
    })
    root = createRoot(container)
    await act(async () =>
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={buildToolActivityDetails(activity)!}
          isExpanded
          onToggle={() => undefined}
        />
      )
    )
    expect(container.textContent).toContain('Figure 3. Survival by treatment group.')
    expect(container.textContent).toContain('Image delivered')
    expect(container.textContent).toContain('Page 2')
    expect(container.textContent).not.toContain('aW1hZ2U=')
  })

  it.each(['search', 'read'] as const)(
    'collapses and deduplicates row conflicts on a %s result despite complete coverage or image delivery',
    async (action) => {
      const element = {
        kind: 'table',
        caption: 'Table 1. Outcomes',
        pageStart: 3,
        pageEnd: 3,
        warnings: ['span-conflicts-with-source-rows', 'span-conflicts-with-source-rows']
      }
      const activity = createActivity({
        providerToolName: `open-science-literature/${action === 'search' ? 'list_pdf_elements' : 'read_pdf_element'}`,
        rawOutput: {
          document: { name: 'Trial.pdf' },
          ...(action === 'search'
            ? {
                elements: [
                  element,
                  {
                    kind: 'figure',
                    caption: 'Figure 5. Correlation',
                    pageStart: 7,
                    pageEnd: 7,
                    warnings: [
                      'Caption is truncated; inspect the source PDF for the complete text.'
                    ]
                  }
                ],
                coverage: {
                  checkedPages: [1, 2, 3, 4, 5, 6, 7, 8, 9],
                  parsedPages: [1, 2, 3, 4, 5, 6, 7, 8, 9],
                  unavailablePages: []
                }
              }
            : { ...element, imageIncluded: true }),
          nextCursor: null
        }
      })
      root = createRoot(container)
      await act(async () =>
        root.render(
          <WorkspaceToolDetailsRow
            activity={activity}
            details={buildToolActivityDetails(activity)!}
            isExpanded
            onToggle={() => undefined}
          />
        )
      )
      const notes = container.querySelector('details:has(summary)')
      expect(notes?.hasAttribute('open')).toBe(false)
      expect(notes?.querySelector('summary')?.textContent).toBe('Extraction notes')
      expect(notes?.textContent?.match(/Extracted merged cells conflict/gu)).toHaveLength(1)
      expect(container.textContent).not.toContain(
        'Some PDF content could not be extracted or delivered.'
      )
      expect(container.textContent).toContain('Page 3')
      expect(container.textContent).not.toContain('span-conflicts-with-source-rows')
      expect(container.textContent).not.toContain('Some evidence is unavailable or incomplete.')
      if (action === 'search') {
        expect(container.textContent).toContain('Parsed pages: 9 / 9')
        expect(container.textContent).not.toContain('Figure 5. Correlation')
        expect(container.textContent).not.toContain(
          'Caption or table preview shortened in this list.'
        )
      } else expect(container.textContent).toContain('Image delivered')
    }
  )

  it.each([
    ['Caption is truncated; inspect the source PDF for the complete text.', false, false],
    ['private/path/unknown-warning', true, false],
    ['No cells or image are available; caption alone is not detailed evidence.', false, true]
  ] as const)(
    'shows only the necessary surface for a listing warning: %s',
    async (warning, hasNotes, hasWarning) => {
      const activity = createActivity({
        providerToolName: 'open-science-literature/list_pdf_elements',
        rawOutput: {
          document: { name: 'Trial.pdf' },
          elements: [{ caption: 'Table 1', pageStart: 1, pageEnd: 1, warnings: [warning] }],
          coverage: { checkedPages: [1], parsedPages: [1], unavailablePages: [] }
        }
      })
      root = createRoot(container)
      await act(async () =>
        root.render(
          <WorkspaceToolDetailsRow
            activity={activity}
            details={buildToolActivityDetails(activity)!}
            isExpanded
            onToggle={() => undefined}
          />
        )
      )
      const notes = container.querySelector('details')
      expect(Boolean(notes)).toBe(hasNotes)
      if (notes) {
        expect(notes.open).toBe(false)
        expect(notes.querySelector('summary')?.textContent).toBe('Extraction notes')
        expect(notes.textContent).toContain('Some evidence is unavailable or incomplete.')
      }
      expect(
        container.textContent?.includes('Some PDF content could not be extracted or delivered.')
      ).toBe(hasWarning)
      expect(container.textContent).not.toContain(warning)
    }
  )

  it('counts the normalized notebook output shown by tool details', () => {
    const echoedRun = createNotebookRun({
      text: { stdout: '42\n', stderr: '', traceback: '', plain: ['42\n'] },
      outputs: [
        { type: 'stream', name: 'stdout', text: '42\n' },
        { type: 'display', data: { 'text/plain': '42', 'image/png': 'QUJD' } }
      ]
    })
    const traceback = 'Traceback...\nValueError: boom'
    const failedRun = createNotebookRun({
      status: 'failed',
      text: { stdout: '', stderr: traceback, traceback, plain: [traceback] },
      outputs: [
        { type: 'stream', name: 'stderr', text: traceback },
        { type: 'error', name: 'ValueError', message: 'boom', traceback },
        { type: 'display', data: { 'image/png': 'QUJD' } }
      ]
    })

    expect(formatNotebookRunOutputLineMeta(echoedRun, i18next.t)).toBe('1 line of output')
    expect(formatNotebookRunOutputLineMeta(failedRun, i18next.t)).toBe('2 lines of output')
  })

  it('renders one framework-neutral Literature result summary', async () => {
    const activity = createActivity({
      title: 'open_science_literature_read_document',
      rawInput: { query: 'CRAG comparison scores' },
      toolContent: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: JSON.stringify({
              openScienceLiteraturePresentation: {
                retrievalMode: 'bm25',
                documentNames: ['paper.pdf'],
                passageCount: 4,
                pageStart: 4,
                pageEnd: 13
              }
            })
          }
        },
        {
          type: 'content',
          content: {
            type: 'text',
            text: '{"passages":[{"documentId":"private-binding-id","content":"truncated…'
          }
        }
      ]
    })
    const details = buildToolActivityDetails(activity)

    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={details!}
          isExpanded={true}
          onToggle={vi.fn()}
        />
      )
    })

    expect(container.textContent).toContain('BM25')
    expect(container.textContent).toContain('4 passages')
    expect(container.textContent).toContain('Pages 4–13')
    expect(container.textContent).toContain('Sources')
    expect(container.textContent).toContain('paper.pdf')
    expect(container.textContent).toContain('CRAG comparison scores')
    expect(container.textContent).not.toContain('private-binding-id')
  })

  it('distinguishes batched Library searches by scope, result range, and completion', async () => {
    const activity = createActivity({
      providerToolName: 'mcp__open-science-library__search_library',
      title: 'mcp__open-science-library__search_library',
      rawInput: { scope: 'collection', query: 'TP53', offset: 20, limit: 5 },
      toolContent: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: JSON.stringify({
              openScienceLiteraturePresentation: {
                libraryAction: 'search',
                libraryScope: 'collection',
                itemTitles: ['Paper 21', 'Paper 22'],
                resultCount: 5,
                totalCount: 27,
                offset: 20,
                limit: 5,
                nextOffset: 25,
                hasMore: true
              }
            })
          }
        }
      ]
    })
    const details = buildToolActivityDetails(activity)

    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={details!}
          isExpanded={true}
          onToggle={vi.fn()}
        />
      )
    })

    expect(container.textContent).toContain('Collections')
    expect(container.textContent).toContain('Results 21–25 of 27')
    expect(container.textContent).not.toContain('Page 5')
    expect(container.textContent).toContain('More results are available')
    expect(container.textContent).toContain('TP53')
    expect(container.textContent).toContain('Paper 21 · Paper 22')
  })

  it.each([
    { input: { offset: 20, limit: 20 }, output: undefined, label: 'Requested results 21–40' },
    { input: { offset: 40 }, output: undefined, label: 'Starting at result 41' },
    {
      input: { offset: 40, limit: 20 },
      output: { items: [{ title: 'Last paper' }] },
      label: 'Results 41–41'
    },
    { input: { offset: 60, limit: 20 }, output: { items: [], totalCount: 50 }, label: '0 results' }
  ])(
    'renders search attributes without overstating returned results: $label',
    async ({ input, output, label }) => {
      const activity = createActivity({
        providerToolName: 'mcp.open-science-library.search_library',
        rawInput: { arguments: input },
        rawOutput: output
      })
      root = createRoot(container)
      await act(async () => {
        root.render(
          <WorkspaceToolDetailsRow
            activity={activity}
            details={buildToolActivityDetails(activity)!}
            isExpanded={true}
            onToggle={vi.fn()}
          />
        )
      })
      expect(container.textContent).toContain(label)
      if (output !== undefined) expect(container.textContent).not.toContain('Requested results')
    }
  )

  it('identifies a batch abstract read by its count and titles', async () => {
    const activity = createActivity({
      providerToolName: 'open_science_library_read_library_abstract',
      rawInput: { itemIds: ['private-1', 'private-2'] },
      rawOutput: { items: [{ title: 'TP53 regulation' }, { title: 'Cancer genomics' }] }
    })
    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={buildToolActivityDetails(activity)!}
          isExpanded={true}
          onToggle={vi.fn()}
        />
      )
    })
    expect(container.textContent).toContain('2 references')
    expect(container.textContent).toContain('TP53 regulation · Cancer genomics')
    expect(container.textContent).not.toContain('private-')
  })

  it.each([true, false])(
    'keeps standalone replay cards historical (receipt: %s)',
    async (hasReceipt) => {
      const activity = createActivity({
        providerToolName: 'mcp__open-science-library__save_to_inbox',
        rawInput: { candidates: [{ item: { title: 'Paper A' } }] },
        toolContent: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: JSON.stringify({
                ...(hasReceipt
                  ? { results: [{ kind: 'candidate', id: 'pending-1', state: 'pending' }] }
                  : {}),
                openScienceLiteraturePresentation: {
                  libraryAction: 'save',
                  itemTitles: ['Paper A'],
                  candidateCount: 1,
                  savedCount: 1
                }
              })
            }
          }
        ]
      })

      useNavigationStore.setState({ view: 'workspace' })
      root = createRoot(container)
      await act(async () => {
        root.render(
          <WorkspaceToolDetailsRow
            activity={activity}
            details={buildToolActivityDetails(activity)!}
            isExpanded={true}
            onToggle={vi.fn()}
          />
        )
      })

      const card = container.querySelector('[data-testid="literature-tool-card"]')!
      const openInbox = Array.from(card.querySelectorAll('button')).find(
        (button) => button.textContent === 'Open Inbox'
      )
      expect(openInbox).toBeUndefined()
      expect(card.textContent).not.toContain('Pending review:')
      if (hasReceipt) {
        expect(card.textContent).toContain(
          'Historical result; current library status is unavailable.'
        )
      }
      act(() => card.dispatchEvent(new MouseEvent('click', { bubbles: true })))
      expect(useNavigationStore.getState().view).toBe('workspace')
    }
  )

  it('presents citation document formatting as a first-party Literature action', async () => {
    const activity = createActivity({
      providerToolName: 'mcp__open-science-library__format_citation_document',
      rawInput: { sourceFile: 'review.docx' },
      toolContent: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: JSON.stringify({
              openScienceLiteraturePresentation: {
                libraryAction: 'format',
                documentNames: ['review.cited.docx'],
                resultCount: 4
              }
            })
          }
        }
      ]
    })
    const details = buildToolActivityDetails(activity)

    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={details!}
          isExpanded={true}
          onToggle={vi.fn()}
        />
      )
    })

    expect(container.textContent).toContain('Format')
    expect(container.textContent).toContain('Citation')
    expect(container.textContent).toContain('review.cited.docx')
  })

  it('presents formatted references as a compact Literature card', async () => {
    const activity = createActivity({
      providerToolName: 'mcp__open-science-library__format_references',
      rawInput: { itemIds: ['private-item-1', 'private-item-2'], styleId: 'apa', locale: 'en-US' },
      rawOutput: {
        structuredContent: {
          references: [
            { itemId: 'private-item-1', reference: 'Reference one', inText: '(One, 2025)' },
            { itemId: 'private-item-2', reference: 'Reference two', inText: '(Two, 2026)' }
          ]
        }
      }
    })

    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={buildToolActivityDetails(activity)!}
          isExpanded={true}
          onToggle={vi.fn()}
        />
      )
    })

    expect(container.textContent).toContain('Format')
    expect(container.textContent).toContain('APA · en-US')
    expect(container.textContent).toContain('2 references')
    expect(container.textContent).not.toContain('private-item-1')
    expect(container.textContent).not.toContain('Reference one')
  })

  it('labels exact-item searches separately from Project and Collection searches', async () => {
    const activity = createActivity({
      providerToolName: 'mcp__open-science-library__search_library',
      rawInput: { scope: 'items', itemIds: ['item-1', 'item-2'], limit: 20 },
      toolContent: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: JSON.stringify({
              openScienceLiteraturePresentation: {
                libraryAction: 'search',
                libraryScope: 'items',
                itemTitles: ['Paper one', 'Paper two'],
                resultCount: 2,
                totalCount: 2,
                offset: 0,
                limit: 20,
                hasMore: false
              }
            })
          }
        }
      ]
    })

    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={buildToolActivityDetails(activity)!}
          isExpanded={true}
          onToggle={vi.fn()}
        />
      )
    })

    expect(container.textContent).toContain('Selected references')
    expect(container.textContent).toContain('Results 1–2 of 2')
    expect(container.textContent).not.toContain('Page 1')
    expect(container.textContent).toContain('Paper one · Paper two')
  })

  it('does not read a path-only image artifact without a logical identity', async () => {
    const acquire = vi.fn()
    window.api = { previewResources: { acquire } } as unknown as Window['api']

    const activity = createActivity({
      providerToolName: 'write_artifact_file',
      toolKind: 'other',
      title: 'Write artifact file',
      rawInput: { filename: 'sin_curve.png', mimeType: 'image/png' },
      toolContent: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: JSON.stringify({
              artifact: {
                name: 'sin_curve.png',
                path: '/artifacts/.pending/run-1/sin_curve.png',
                mimeType: 'image/png',
                size: 57344
              }
            })
          }
        }
      ]
    })
    const details = buildToolActivityDetails(activity)

    expect(details?.sections[0]?.kind).toBe('summary')

    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={details!}
          isExpanded={true}
          onToggle={vi.fn()}
        />
      )
    })

    expect(acquire).not.toHaveBeenCalled()
    expect(container.querySelector('[data-testid="tool-output-image"]')).toBeNull()
    expect(container.textContent).toContain('Tool output image')
    expect(container.textContent).toContain('sin_curve.png')
    expect(container.textContent).toContain('56 KB')
  })

  it('renders a non-image, non-JSON tool output as a code section', async () => {
    const activity = createActivity({
      providerToolName: 'Bash',
      toolKind: 'execute',
      title: 'echo hi',
      terminalOutput: 'hi',
      terminalExitCode: 0
    })
    const details = buildToolActivityDetails(activity)

    expect(details?.sections[1]?.kind).toBe('code')

    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={details!}
          isExpanded={true}
          onToggle={vi.fn()}
        />
      )
    })

    expect(container.querySelector('[data-testid="tool-output-image"]')).toBeNull()
    expect(container.querySelectorAll('[data-testid="tool-code-block"]').length).toBeGreaterThan(0)
    expect(container.textContent).toContain('hi')
  })

  it('renders a closed permission as neutral terminal metadata', async () => {
    const activity = createActivity({
      providerToolName: 'Bash',
      toolKind: 'execute',
      title: 'echo hi',
      status: 'in_progress',
      toolDisposition: 'permission-closed'
    })
    const details = buildToolActivityDetails(activity)

    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          phase="closed"
          details={details!}
          isExpanded={false}
          onToggle={vi.fn()}
        />
      )
    })

    expect(container.textContent).toContain('request ended')
    expect(container.querySelector('.animate-spin')).toBeNull()
    expect(container.querySelector('[aria-live="polite"]')).toBeNull()
    expect(container.querySelector('.lucide-circle-minus')).not.toBeNull()
  })

  it('keeps local notebook figures visible when the tool details are collapsed and opens a dedicated preview', async () => {
    const activity = createActivity({
      providerToolName: 'mcp__open-science-notebook__notebook_execute',
      rawInput: { code: 'plot(1:3)', kernelKind: 'r' },
      rawOutput: {
        runId: 'notebook-run-1',
        status: 'completed',
        text: { stdout: 'saved: plot.png\n', stderr: '', traceback: '' }
      }
    })
    const details = buildToolActivityDetails(activity)
    const notebookRun = createNotebookRun()

    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={details!}
          notebookRun={notebookRun}
          isExpanded={false}
          onToggle={vi.fn()}
        />
      )
    })

    const figures = container.querySelectorAll('[data-testid="notebook-tool-figure-button"]')
    const figure = figures[0] as HTMLButtonElement | undefined

    expect(figure).not.toBeNull()
    expect(figures).toHaveLength(1)
    expect(figure?.className).toContain('w-fit')
    expect(figure?.className).toContain('max-w-full')
    expect(figure?.className).not.toContain('md:w-[52rem]')
    expect(figure?.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,QUJD')
    expect(figure?.querySelector('img')?.className).toContain('max-h-[300px]')
    expect(figure?.querySelector('img')?.className).toContain('w-auto')
    expect(container.querySelector('[data-testid="tool-details"]')).toBeNull()
    expect(container.textContent).toContain('plot.png')
    expect(container.textContent).not.toContain('Figure 1.png')
    expect(container.textContent).toContain('1 figure · 1 line of output')
    expect(container.textContent).not.toContain('Saved:')

    figure?.focus()
    await act(async () => {
      figure?.click()
    })

    const dialog = document.body.querySelector('[data-testid="notebook-figure-preview-dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.querySelector('[data-testid="notebook-figure-preview-image"]')).not.toBeNull()
    expect(dialog?.textContent).toContain('plot.png')
    expect(dialog?.textContent).toContain('Esc to close')
    expect(dialog?.querySelector('[aria-label="Close preview"]')).not.toBeNull()

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })

    expect(document.body.querySelector('[data-testid="notebook-figure-preview-dialog"]')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(figure))

    await act(async () => {
      figure?.click()
    })
    const closeButton = document.body.querySelector(
      '[aria-label="Close preview"]'
    ) as HTMLButtonElement | null
    expect(closeButton).not.toBeNull()

    await act(async () => {
      closeButton?.click()
    })
    expect(document.body.querySelector('[data-testid="notebook-figure-preview-dialog"]')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(figure))
  })

  it('mounts a figure data URL only while its card is near the viewport', async () => {
    const observed = new Map<Element, IntersectionObserverCallback>()
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private readonly callback: IntersectionObserverCallback

        constructor(callback: IntersectionObserverCallback) {
          this.callback = callback
        }

        observe = (element: Element): void => {
          observed.set(element, this.callback)
        }
        unobserve = vi.fn()
        disconnect = vi.fn()
      }
    )
    const activity = createActivity({
      providerToolName: 'mcp__open-science-notebook__notebook_execute',
      rawInput: { code: 'plot(1:3)', kernelKind: 'r' },
      rawOutput: { runId: 'notebook-run-1', status: 'completed' }
    })
    const details = buildToolActivityDetails(activity)

    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={details!}
          notebookRun={createNotebookRun()}
          isExpanded={false}
          onToggle={vi.fn()}
        />
      )
    })

    const figureButton = container.querySelector(
      '[data-testid="notebook-tool-figure-button"]'
    ) as HTMLButtonElement
    const intersectionCallback = observed.get(figureButton)
    expect(intersectionCallback).toBeDefined()
    expect(figureButton.querySelector('img')).toBeNull()
    expect(figureButton.innerHTML).not.toContain('QUJD')

    await act(async () => {
      intersectionCallback?.(
        [{ isIntersecting: true, target: figureButton } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver
      )
    })
    expect(figureButton.querySelector('img')?.getAttribute('src')).toBe(
      'data:image/png;base64,QUJD'
    )

    await act(async () => {
      intersectionCallback?.(
        [{ isIntersecting: false, target: figureButton } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver
      )
    })
    expect(figureButton.querySelector('img')).toBeNull()
  })

  it('mounts the stateful figure subtree when a run gains its first figure', async () => {
    const activity = createActivity({
      providerToolName: 'mcp__open-science-notebook__notebook_execute',
      rawInput: { code: 'plot(1:3)', kernelKind: 'r' },
      rawOutput: { runId: 'notebook-run-1', status: 'completed' }
    })
    const details = buildToolActivityDetails(activity)
    const renderRow = (notebookRun: NotebookRunRecord): void => {
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={details!}
          notebookRun={notebookRun}
          isExpanded={false}
          onToggle={vi.fn()}
        />
      )
    }

    root = createRoot(container)
    await act(async () => {
      renderRow(
        createNotebookRun({ outputs: [{ type: 'stream', name: 'stdout', text: 'working\n' }] })
      )
    })
    expect(container.querySelector('[data-testid="notebook-tool-figure-button"]')).toBeNull()

    await act(async () => {
      renderRow(createNotebookRun())
    })
    expect(container.querySelector('[data-testid="notebook-tool-figure-button"]')).not.toBeNull()
  })

  it('shows done beside the figure count when a completed run has no text output', async () => {
    const activity = createActivity({
      providerToolName: 'mcp__open-science-notebook__notebook_execute',
      rawInput: { code: 'plot(1:3)', kernelKind: 'r' },
      rawOutput: { runId: 'notebook-run-1', status: 'completed' }
    })
    const details = buildToolActivityDetails(activity)
    const notebookRun = createNotebookRun({
      text: { stdout: '', stderr: '', traceback: '', plain: [] },
      outputs: [{ type: 'display', data: { 'image/png': 'QUJD' } }]
    })

    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={details!}
          notebookRun={notebookRun}
          isExpanded={false}
          onToggle={vi.fn()}
        />
      )
    })

    expect(container.textContent).toContain('1 figure · done')
  })

  it('keeps a terminal failure status ahead of output-line metadata', async () => {
    const activity = createActivity({
      providerToolName: 'mcp__open-science-notebook__notebook_execute',
      rawInput: { code: 'stop("boom")', kernelKind: 'r' },
      rawOutput: { runId: 'notebook-run-1', status: 'failed' }
    })
    const details = buildToolActivityDetails(activity)
    const notebookRun = createNotebookRun({ status: 'failed' })

    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={details!}
          notebookRun={notebookRun}
          isExpanded={false}
          onToggle={vi.fn()}
        />
      )
    })

    expect(container.textContent).toContain('1 figure · error')
    expect(container.textContent).not.toContain('line of output')
  })

  it('requests near-viewport hydration for a missing historical notebook run', async () => {
    const activity = createActivity({
      providerToolName: 'mcp__open-science-notebook__notebook_execute',
      rawInput: { code: 'plot(1:3)', kernelKind: 'r' },
      rawOutput: { runId: 'historical-run-1', status: 'completed' }
    })
    const details = buildToolActivityDetails(activity)
    const onNotebookRunNearViewport = vi.fn()

    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={details!}
          isExpanded={false}
          onNotebookRunNearViewport={onNotebookRunNearViewport}
          onToggle={vi.fn()}
        />
      )
    })

    expect(onNotebookRunNearViewport).toHaveBeenCalledWith('historical-run-1', true)
  })

  it('keeps a hydrated notebook run registered while its row remains near the viewport', async () => {
    const activity = createActivity({
      providerToolName: 'mcp__open-science-notebook__notebook_execute',
      rawInput: { code: 'plot(1:3)', kernelKind: 'r' },
      rawOutput: { runId: 'notebook-run-1', status: 'completed' }
    })
    const details = buildToolActivityDetails(activity)
    const onNotebookRunNearViewport = vi.fn()

    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={details!}
          notebookRun={createNotebookRun()}
          isExpanded={false}
          onNotebookRunNearViewport={onNotebookRunNearViewport}
          onToggle={vi.fn()}
        />
      )
    })

    expect(onNotebookRunNearViewport).toHaveBeenCalledWith('notebook-run-1', true)
  })

  it('translates figure count meta', async () => {
    const activity = createActivity({
      providerToolName: 'mcp__open-science-notebook__notebook_execute',
      rawInput: { code: 'plot(1:3)', kernelKind: 'r' },
      rawOutput: {
        runId: 'notebook-run-1',
        status: 'completed',
        text: { stdout: 'saved: plot.png\n', stderr: '', traceback: '' }
      }
    })
    const details = buildToolActivityDetails(activity)
    const notebookRun = createNotebookRun()

    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={details!}
          notebookRun={notebookRun}
          isExpanded={true}
          onToggle={vi.fn()}
        />
      )
    })

    expect(container.textContent).toMatch(/1 figure/)

    await act(async () => {
      await i18next.changeLanguage('zh-Hans')
    })

    expect(container.textContent).toContain('1 个图表')
    expect(container.textContent).toContain('Notebook 运行')
    expect(container.textContent).toContain('代码')
    expect(container.textContent).toContain('输出')
    expect(container.textContent).not.toMatch(/\d+ figures?/)

    await act(async () => {
      await i18next.changeLanguage('en')
    })
  })

  it('translates local approval phase metadata without translating provider data', async () => {
    const activity = createActivity({ providerToolName: 'Provider Custom Name' })

    root = createRoot(container)
    await act(async () => {
      await i18next.changeLanguage('zh-Hans')
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          phase="awaiting-approval"
          details={{
            displayName: 'Write file',
            sections: [{ kind: 'code', label: 'Output', text: 'provider payload' }]
          }}
          isExpanded={true}
          onToggle={vi.fn()}
        />
      )
    })

    expect(container.textContent).toContain('写入文件')
    expect(container.textContent).toContain('正在等待你的批准')
    expect(container.textContent).toContain('输出')
    expect(container.textContent).toContain('provider payload')

    await act(async () => {
      await i18next.changeLanguage('en')
    })
  })

  it('renders an empty directory snapshot as a localized empty state instead of JSON', async () => {
    const activity = createActivity({
      title: 'mcp__open-science-notebook__list_authorized_directories',
      providerToolName: 'mcp__open-science-notebook__list_authorized_directories',
      rawOutput: { revision: 'v1', directories: [] }
    })
    root = createRoot(container)
    await act(async () => {
      await i18next.changeLanguage('zh-Hans')
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={buildToolActivityDetails(activity, i18next.t)!}
          isExpanded={true}
          onToggle={vi.fn()}
        />
      )
    })
    expect(container.textContent).toContain('列出已授权目录')
    expect(container.textContent).toContain('0 个目录')
    expect(container.textContent).toContain('尚未授予任何文件夹权限。')
    expect(container.textContent).not.toContain('mcp__')
    expect(container.querySelector('[data-testid="tool-code-block"]')).toBeNull()
    await act(async () => {
      await i18next.changeLanguage('en')
    })
  })

  it('renders a restored directory tool result and expands only its remaining directories', async () => {
    const activity = createActivity({
      providerToolName: 'mcp__open-science-notebook__list_authorized_directories',
      rawOutput: {
        result: {
          structuredContent: {
            revision: 'directories-1',
            directories: Array.from({ length: 6 }, (_, index) => ({
              name: `Research ${index}`,
              path: `/Users/test/Research ${index}`,
              access: 'rw',
              grantedAt: '2026-10-26T01:42:00.000Z'
            }))
          }
        }
      }
    })
    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={buildToolActivityDetails(activity)!}
          isExpanded
          onToggle={vi.fn()}
        />
      )
    })
    expect(container.querySelectorAll('li')).toHaveLength(5)
    expect(container.textContent).toContain('/Users/test/Research 0')
    expect(container.textContent).not.toContain('directories-1')
    const toggle = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Show remaining 1 directory'
    )!
    await act(async () => toggle.click())
    expect(container.querySelectorAll('li')).toHaveLength(6)
  })

  it('renders a directory result that no longer carries the internal record revision', async () => {
    const activity = createActivity({
      providerToolName: 'mcp__open-science-notebook__list_authorized_directories',
      rawOutput: {
        directories: [
          {
            name: 'Research',
            path: '/Users/test/Research',
            access: 'rw',
            grantedAt: '2026-10-26T01:42:00.000Z'
          }
        ]
      }
    })
    root = createRoot(container)
    await act(async () => {
      await i18next.changeLanguage('zh-Hans')
      root.render(
        <WorkspaceToolDetailsRow
          activity={activity}
          details={buildToolActivityDetails(activity, i18next.t)!}
          isExpanded
          onToggle={vi.fn()}
        />
      )
    })
    expect(container.textContent).toContain('列出已授权目录')
    expect(container.textContent).toContain('1 个目录')
    expect(container.textContent).toContain('/Users/test/Research')
    expect(container.querySelectorAll('li')).toHaveLength(1)
    expect(container.querySelector('[data-testid="tool-code-block"]')).toBeNull()
    await act(async () => {
      await i18next.changeLanguage('en')
    })
  })

  it('renders a localized memory action without exposing its MCP identity', async () => {
    const saveActivity = createActivity({
      providerToolName: 'mcp__open-science-notebook__remember_memory',
      toolKind: 'other',
      rawInput: {
        categoryId: 'memory-category-about-you',
        content: 'Prefers concise status updates.'
      },
      rawOutput: {
        status: 'created',
        memory: {
          id: 'memory-entry-1',
          categoryId: 'memory-category-about-you',
          categoryName: 'About you',
          scope: 'project',
          content: 'Prefers concise status updates.',
          revision: 1,
          provenance: { origin: 'agent' },
          updatedAt: 1710000000000
        }
      }
    })
    await act(async () => {
      await i18next.changeLanguage('zh-Hans')
    })
    const saveDetails = buildToolActivityDetails(saveActivity, i18next.t)
    const listActivity = createActivity({
      id: 'tool-2',
      providerToolName: 'mcp__open-science-notebook__list_memory_categories',
      toolKind: 'other',
      rawOutput: [{ id: 'memory-category-about-you', name: 'About you' }]
    })
    const listDetails = buildToolActivityDetails(listActivity, i18next.t)

    root = createRoot(container)
    await act(async () => {
      root.render(
        <>
          <WorkspaceToolDetailsRow
            activity={listActivity}
            details={listDetails!}
            isExpanded={false}
            onToggle={vi.fn()}
          />
          <WorkspaceToolDetailsRow
            activity={saveActivity}
            details={saveDetails!}
            isExpanded={false}
            onToggle={vi.fn()}
          />
        </>
      )
    })

    expect(container.textContent).toContain('记忆分类')
    expect(container.textContent).toContain('保存记忆')
    expect(container.textContent).toContain('关于你')
    expect(container.textContent).not.toContain('mcp__')

    await act(async () => {
      await i18next.changeLanguage('en')
    })
  })
})
