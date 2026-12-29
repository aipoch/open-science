// @vitest-environment jsdom
import { noteView, noteText } from '@/components/source-editor/test-helpers'
import {
  revealSourceTarget,
  quoteOccurrenceForRange,
  rangeForTextOccurrence,
  textAnnotationAnchorForRange,
  reconcileTextAnnotationRanges
} from '../../annotations/text-annotation-range'
import { SearchContentHighlight } from '@/components/global-search/SearchContentHighlight'
import { act, cleanup, fireEvent, render, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { usePreviewFileContent } from '../usePreviewFileContent'
import { SourcePreviewContent } from './SourcePreview'

const sourceItem = {
  id: 'x',
  sessionId: 's',
  name: 'file.txt',
  title: 'file.txt',
  format: 'text',
  path: '/file.txt',
  type: 'file'
} as const

const gutterNumbers = (container: HTMLElement): string[] =>
  Array.from(container.querySelectorAll<HTMLElement>('.cm-lineNumbers .cm-gutterElement'))
    .filter((cell) => cell.style.visibility !== 'hidden')
    .map((cell) => cell.textContent ?? '')
const PaginatedSource = ({
  maxBytes,
  fileId = 'file-1'
}: {
  maxBytes: number
  fileId?: string
}): React.JSX.Element => {
  const state = usePreviewFileContent({
    projectId: 'project-1',
    managedFileId: fileId,
    path: '/managed/source.txt',
    source: 'artifact',
    maxBytes
  })
  return state.status === 'ready' ? (
    <SourcePreviewContent
      item={{ ...sourceItem, id: fileId }}
      content={state.preview.content}
      pagination={state.pagination}
    />
  ) : (
    <div>{state.status}</div>
  )
}

const installFile = (content: string): void => {
  const bytes = new TextEncoder().encode(content)
  window.api = {
    previewResources: {
      acquire: vi.fn().mockResolvedValue({
        id: 'resource-1',
        url: 'https://preview.test/resource-1',
        size: bytes.length,
        mimeType: 'text/plain',
        version: 1
      }),
      release: vi.fn().mockResolvedValue(undefined)
    }
  } as unknown as Window['api']
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input, init) => {
      const range = new Headers(init?.headers).get('range')?.match(/^bytes=(\d+)-(\d+)$/u)
      if (!range) throw new Error('Expected a byte Range request.')
      const begin = Number(range[1])
      const end = Math.min(Number(range[2]) + 1, bytes.length)
      return new Response(bytes.slice(begin, end), {
        status: 206,
        headers: { 'Content-Range': `bytes ${begin}-${end - 1}/${bytes.length}` }
      })
    })
  )
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Source preview display bounds and locations', () => {
  it('bounds rendered rows for dense newlines and offers continued viewing', async () => {
    const { container, getByRole } = render(
      <SourcePreviewContent item={sourceItem} content={'\n'.repeat(65_536)} />
    )
    const input = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('.cm-content')
      expect(el).not.toBeNull()
      return el!
    })
    expect(noteView(input).state.doc.lines).toBeLessThanOrEqual(10_000)
    expect(getByRole('button', { name: 'Next preview page' })).toBeTruthy()
  })

  it('renders one line for equally sized text without newlines', async () => {
    const { container } = render(
      <SourcePreviewContent item={sourceItem} content={'x'.repeat(65_536)} />
    )
    const input = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('.cm-content')
      expect(el).not.toBeNull()
      return el!
    })
    expect(noteView(input).state.doc.lines).toBe(1)
  })

  it('keeps file line numbers across byte pages without changing the pinned resource', async () => {
    const content = 'alpha\nbeta\ngamma'
    installFile(content)
    const { container } = render(<PaginatedSource maxBytes={8} />)
    const displayed: Array<{ text: string; numbers: number[]; expected: number[] }> = []
    let offset = 0
    for (let page = 0; page < 10; page += 1) {
      await waitFor(() => expect(container.querySelector('.cm-content')).not.toBeNull())
      const text = noteText(container.querySelector<HTMLElement>('.cm-content')!)
      const lines = text.split('\n')
      const startingLine = content.slice(0, offset).split('\n').length
      displayed.push({
        text,
        numbers: gutterNumbers(container).map(Number),
        expected: lines.map((_line, index) => startingLine + index)
      })
      offset += text.length
      const next = container.querySelector<HTMLButtonElement>('[aria-label="Next preview page"]')
      if (!next || next.disabled) break
      fireEvent.click(next)
    }
    expect(displayed.map((page) => page.text).join('')).toBe(content)
    expect(window.api.previewResources.acquire).toHaveBeenCalledTimes(1)
    expect(displayed.map((page) => page.numbers)).toEqual(displayed.map((page) => page.expected))
  })

  it('discloses a continued line when a long line exceeds the byte budget', async () => {
    installFile('abcdefghijklmnop')
    const { container, getByRole } = render(<PaginatedSource maxBytes={8} />)
    await waitFor(() => expect(container.querySelector('.cm-content')).not.toBeNull())
    fireEvent.click(getByRole('button', { name: 'Next preview page' }))
    await waitFor(() =>
      expect(container.querySelector('.cm-content')?.textContent).toContain('ijklmnop')
    )
    expect(container.textContent).toMatch(/continued|continuation|fragment/i)
    expect(window.api.previewResources.acquire).toHaveBeenCalledTimes(1)
  })

  it('visits every display slice in both directions and resets for replacement content', async () => {
    const lines = Array.from({ length: 4001 }, (_, index) => `row-${index + 1}`)
    const { container, getByRole, rerender } = render(
      <SourcePreviewContent item={sourceItem} content={lines.join('\n')} />
    )
    await waitFor(() => expect(container.querySelector('.cm-content')).not.toBeNull())
    const visible = (): string[] =>
      noteText(container.querySelector<HTMLElement>('.cm-content')!).split('\n')
    const collected = [...visible()]
    expect(collected).toHaveLength(2000)
    fireEvent.click(getByRole('button', { name: 'Next preview page' }))
    collected.push(...visible())
    expect(gutterNumbers(container)[0]).toBe('2001')
    fireEvent.click(getByRole('button', { name: 'Next preview page' }))
    collected.push(...visible())
    expect(collected).toEqual(lines)
    expect((getByRole('button', { name: 'Next preview page' }) as HTMLButtonElement).disabled).toBe(
      true
    )
    fireEvent.click(getByRole('button', { name: 'Previous preview page' }))
    expect(visible()[0]).toBe('row-2001')
    fireEvent.click(getByRole('button', { name: 'Previous preview page' }))
    expect(visible()[0]).toBe('row-1')
    fireEvent.click(getByRole('button', { name: 'Next preview page' }))
    rerender(<SourcePreviewContent item={sourceItem} content="replacement" />)
    expect(visible()).toEqual(['replacement'])
    expect(container.querySelector('[aria-label="Next preview page"]')).toBeNull()
  })

  it('returns to the last display slice of a previous byte page and resets on file switches', async () => {
    installFile('a\n'.repeat(3000) + 'b\n'.repeat(1000))
    const { container, getByRole, rerender } = render(<PaginatedSource maxBytes={6000} />)
    const firstNumber = (): string | null | undefined => gutterNumbers(container)[0]
    await waitFor(() => expect(firstNumber()).toBe('1'))
    fireEvent.click(getByRole('button', { name: 'Next preview page' }))
    expect(firstNumber()).toBe('2001')
    fireEvent.click(getByRole('button', { name: 'Next preview page' }))
    await waitFor(() => expect(firstNumber()).toBe('3001'))
    fireEvent.click(getByRole('button', { name: 'Previous preview page' }))
    await waitFor(() => expect(firstNumber()).toBe('2001'))
    expect(window.api.previewResources.acquire).toHaveBeenCalledTimes(1)
    rerender(<PaginatedSource maxBytes={6000} fileId="file-2" />)
    await waitFor(() => expect(firstNumber()).toBe('1'))
    expect(window.api.previewResources.acquire).toHaveBeenCalledTimes(2)
  })

  it.each([1, 2, 5, 8])(
    'preserves UTF-8, CRLF, empty lines and locations with a %i-byte budget',
    async (maxBytes) => {
      const content = 'α\r\n\r\n猫\nlast\n'
      installFile(content)
      const { result } = renderHook(() =>
        usePreviewFileContent({
          projectId: 'project-1',
          managedFileId: 'file-1',
          source: 'artifact',
          path: '/managed/source.txt',
          maxBytes
        })
      )
      let consumed = ''
      for (let page = 0; page < 30; page += 1) {
        await waitFor(() => expect(result.current.status).toBe('ready'))
        const state = result.current
        if (state.status !== 'ready') throw new Error('Expected a ready page')
        expect(state.preview.content).not.toContain('�')
        expect(state.preview.content.endsWith('\r')).toBe(false)
        expect(state.pagination.startingLineNumber).toBe(consumed.split('\n').length)
        expect(state.pagination.startsMidLine).toBe(consumed.length > 0 && !consumed.endsWith('\n'))
        expect(state.pagination.byteStart).toBe(new TextEncoder().encode(consumed).length)
        consumed += state.preview.content
        expect(state.pagination.byteEnd).toBe(new TextEncoder().encode(consumed).length)
        expect(state.pagination.endsMidLine).toBe(
          state.preview.truncated && !consumed.endsWith('\n')
        )
        if (!state.pagination.hasNext) break
        act(() => state.pagination.nextPage())
      }
      expect(consumed).toBe(content)
      expect(window.api.previewResources.acquire).toHaveBeenCalledTimes(1)
    }
  )

  it('anchors across blank lines without gutter text and recovers a second legacy occurrence', async () => {
    const value = 'same\n\n😀 same'
    const { container, findByRole } = render(
      <SourcePreviewContent item={sourceItem} content={value} />
    )
    const input = await findByRole('textbox', { name: 'file.txt' })
    const view = noteView(input)
    const range = document.createRange()
    const start = view.domAtPos(0),
      end = view.domAtPos(value.length)
    range.setStart(start.node, start.offset)
    range.setEnd(end.node, end.offset)
    expect(textAnnotationAnchorForRange(container, range)?.position).toEqual({
      start: 0,
      end: value.length
    })
    const legacy = '1same2\u00a03😀 '
    const saved = {
      id: 'a',
      quote: 'same',
      anchor: { position: { start: legacy.length, end: legacy.length + 4 }, prefix: legacy }
    }
    const found = reconcileTextAnnotationRanges(container, [saved], new Map()).get('a')
    expect(found?.toString()).toBe('same')
    expect(found && view.posAtDOM(found.startContainer, found.startOffset)).toBe(
      value.lastIndexOf('same')
    )
    expect(
      reconcileTextAnnotationRanges(container, [{ id: 'b', quote: 'same' }], new Map()).size
    ).toBe(0)
  })
  it('keeps explicit BibTeX previews on the highlighted fallback', () => {
    const ui = render(
      <SourcePreviewContent
        item={{ ...sourceItem, name: 'references.bib' }}
        content="@article{example, title={Source editor}}"
        language="bibtex"
      />
    )
    expect(ui.queryByRole('textbox')).toBeNull()
    expect(ui.container.querySelector('pre')).not.toBeNull()
    expect(ui.container.textContent).toContain('@article')
  })
  it('searches the entire displayed slice and keeps the next slice separate', async () => {
    const value = 'needle\n'.repeat(2000) + 'last'
    const ui = render(
      <SearchContentHighlight query="needle">
        <SourcePreviewContent item={sourceItem} presentation="search" content={value} />
      </SearchContentHighlight>
    )
    const input = await ui.findByRole('textbox', { name: 'file.txt' })
    expect(noteText(input).split('\n')).toHaveLength(2000)
    await waitFor(() =>
      expect(ui.container.firstElementChild?.getAttribute('data-search-match-count')).toBe('2000')
    )
    fireEvent.click(ui.getByRole('button', { name: 'Next preview page' }))
    expect(noteText(ui.getByRole('textbox', { name: 'file.txt' }))).toBe('last')
    await waitFor(() =>
      expect(ui.container.firstElementChild?.getAttribute('data-search-match-count')).toBe('0')
    )
  })

  it('sums matches across multiple visible source editors and skips hidden ones', async () => {
    const ui = render(
      <SearchContentHighlight query="needle">
        <div hidden>
          <SourcePreviewContent
            item={{ ...sourceItem, id: 'hidden-doc', name: 'hidden.txt' }}
            presentation="search"
            content={'needle\nneedle\nneedle'}
          />
        </div>
        <SourcePreviewContent
          item={{ ...sourceItem, id: 'doc-1', name: 'a.txt' }}
          presentation="search"
          content={'needle\nneedle'}
        />
        <SourcePreviewContent
          item={{ ...sourceItem, id: 'doc-2', name: 'b.txt' }}
          presentation="search"
          content="needle"
        />
      </SearchContentHighlight>
    )
    await waitFor(() =>
      expect(ui.container.firstElementChild?.getAttribute('data-search-match-count')).toBe('3')
    )
    ui.container.querySelector<HTMLElement>('[hidden]')!.hidden = false
    await waitFor(() =>
      expect(ui.container.firstElementChild?.getAttribute('data-search-match-count')).toBe('6')
    )
  })

  it('shows partial-context highlight notice for paginated syntax-supported files without explicit language prop', async () => {
    const ui = render(
      <SourcePreviewContent
        item={{ ...sourceItem, name: 'data.json', format: 'json' }}
        content={'{"a":1}\n'.repeat(2005)}
      />
    )
    await ui.findByRole('textbox', { name: 'data.json' })
    expect(ui.container.textContent).toContain(
      'Partial source context; syntax highlighting is unavailable'
    )
  })

  it('rebuilds and reveals the exact overlapping quote without moving to its first match', async () => {
    const ui = render(<SourcePreviewContent item={sourceItem} content="AAAA" />)
    const view = noteView(await ui.findByRole('textbox'))
    const target = {
      id: 'a',
      quote: 'AAA',
      anchor: { position: { start: 1, end: 4 }, prefix: 'A' }
    }
    const found = reconcileTextAnnotationRanges(ui.container, [target], new Map()).get('a')!
    expect(textAnnotationAnchorForRange(ui.container, found)).toEqual(target.anchor)
    expect(quoteOccurrenceForRange(ui.container, 'AAA', found)).toBe(1)
    expect(
      textAnnotationAnchorForRange(ui.container, rangeForTextOccurrence(ui.container, 'AAA', 1)!)
    ).toEqual(target.anchor)
    const dispatch = vi.spyOn(view, 'dispatch')
    expect(revealSourceTarget(ui.container, target)).toBe(true)
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        effects: expect.objectContaining({
          value: expect.objectContaining({ range: expect.objectContaining({ from: 1 }) })
        })
      })
    )
    expect(
      reconcileTextAnnotationRanges(ui.container, [{ id: 'b', quote: 'AAA' }], new Map()).size
    ).toBe(0)
  })
  it('rejects a unique quote on the wrong slice and restores it on return', async () => {
    const ui = render(
      <SourcePreviewContent
        item={sourceItem}
        content={'a needle x\n' + 'z\n'.repeat(1999) + 'b needle y'}
      />
    )
    await ui.findByRole('textbox')
    const target = {
      id: 'a',
      quote: 'needle',
      anchor: { position: { start: 2, end: 8 }, prefix: 'a ', suffix: ' x\n' }
    }
    const found = (): boolean =>
      reconcileTextAnnotationRanges(ui.container, [target], new Map()).has('a')
    expect(found()).toBe(true)
    fireEvent.click(ui.getByRole('button', { name: 'Next preview page' }))
    expect(found()).toBe(false)
    expect(revealSourceTarget(ui.container, target)).toBe(false)
    fireEvent.click(ui.getByRole('button', { name: 'Previous preview page' }))
    expect(found()).toBe(true)
  })

  it.each([
    [2001, 0],
    [1, 512]
  ])('pins even whole-page selections to line %i and byte %i', async (firstLine, byteStart) => {
    const page = (line: number, offset: number): React.JSX.Element => (
      <SourcePreviewContent
        item={sourceItem}
        content="needle"
        pagination={{
          pageNumber: 1,
          startingLineNumber: line,
          byteStart: offset,
          hasNext: true,
          hasPrevious: false,
          nextPage: vi.fn(),
          previousPage: vi.fn()
        }}
      />
    )
    const ui = render(page(1, 0))
    await ui.findByRole('textbox')
    const anchor = textAnnotationAnchorForRange(
      ui.container,
      rangeForTextOccurrence(ui.container, 'needle')!
    )!
    const target = { id: 'a', quote: 'needle', anchor: JSON.parse(JSON.stringify(anchor)) }
    ui.rerender(page(firstLine, byteStart))
    expect(revealSourceTarget(ui.container, target)).toBe(false)
    ui.rerender(page(1, 0))
    expect(revealSourceTarget(ui.container, target)).toBe(true)
  })
  it('drops a paginated annotation safely after switching to a full source view', async () => {
    const pagination = {
      pageNumber: 1,
      startingLineNumber: 1,
      byteStart: 0,
      byteEnd: 6,
      hasNext: true,
      hasPrevious: false,
      nextPage: vi.fn(),
      previousPage: vi.fn()
    }
    const ui = render(
      <SourcePreviewContent item={sourceItem} content="needle" pagination={pagination} />
    )
    await ui.findByRole('textbox', { name: 'file.txt' })
    const target = {
      id: 'paginated',
      quote: 'needle',
      anchor: { position: { start: 0, end: 6 }, sourcePage: { firstLine: 1, byteStart: 0 } }
    }
    ui.rerender(<SourcePreviewContent item={sourceItem} content="needle" />)
    await ui.findByRole('textbox', { name: 'file.txt' })
    expect(() => reconcileTextAnnotationRanges(ui.container, [target], new Map())).not.toThrow()
    expect(reconcileTextAnnotationRanges(ui.container, [target], new Map()).size).toBe(0)
  })
})
