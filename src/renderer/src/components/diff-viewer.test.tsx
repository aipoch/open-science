// @vitest-environment jsdom
import { noteView } from './source-editor/test-helpers'
import { preloadSourceEditor } from './source-editor/source-loader'
import type { Comparison } from './source-editor/comparison'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTwoFilesPatch } from 'diff'
import { DiffViewer } from './diff-viewer'
import { SourceDiffViewer } from './source-editor/SourceDiffViewer'
import { loadCodeHighlighter } from './streamdown/use-code-highlighter'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const harness = vi.hoisted(() => ({
  plugin: undefined as unknown,
  newlineLabel: 'No newline at end of file'
}))
vi.mock('@/components/streamdown/use-code-highlighter', () => ({
  loadCodeHighlighter: vi.fn(async () => harness.plugin)
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) =>
      key === 'No newline at end of file'
        ? harness.newlineLabel
        : key.replace('{{count}}', String(options?.count))
  })
}))
let root: Root
let container: HTMLDivElement
beforeEach(async () => {
  await preloadSourceEditor()
  harness.plugin = undefined
  harness.newlineLabel = 'No newline at end of file'
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})
const patch = (before: string, after: string): string =>
  createTwoFilesPatch('test.json', 'test.json', before, after)
const render = async (source?: string, defaultOpen = true): Promise<void> => {
  await act(async () =>
    root.render(
      <DiffViewer
        defaultOpen={defaultOpen}
        name="test.json"
        patch={source}
        unavailable="Unavailable"
      />
    )
  )
}

describe('DiffViewer', () => {
  it('renders real old/new coordinates and counts without patch headers', async () => {
    await render(patch('one\nold\nlast\n', 'one\nnew\nlast\n'))
    const removed = container.querySelector('[data-diff-kind="removed"]')!
    const added = container.querySelector('[data-diff-kind="added"]')!
    expect(removed.getAttribute('data-diff-line')).toBe('2')
    expect(added.getAttribute('data-diff-line')).toBe('2')
    expect(removed.className).toContain('cm-diff-removed')
    expect(added.className).toContain('cm-diff-added')
    expect(added.getAttribute('aria-label')).toBe('Added: new')
    expect(container.querySelector('.cm-lineNumbers')?.textContent).toContain('−2+2')
    expect(container.textContent).not.toContain('@@')
    expect(container.querySelector('summary')?.textContent).toContain('+1')
    expect(container.querySelector('summary')?.textContent).toContain('−1')
    expect(container.textContent).not.toContain('Index:')
    expect(container.querySelector('details')?.open).toBe(true)
  })
  it.each([
    ['', 'new\n', 'added'],
    ['old\n', '', 'removed']
  ])('handles zero ranges: %s to %s', async (before, after, kind) => {
    await render(patch(before, after))
    expect(container.querySelectorAll(`[data-diff-kind="${kind}"]`)).toHaveLength(1)
    expect(container.querySelector('.cm-content')?.textContent).toMatch(/new|old/)
  })
  it('keeps separate hunk coordinates and no-final-newline notices', async () => {
    const before = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n')
    await render(patch(before, before.replace('line 2\n', 'changed\n').replace('line 30', 'last')))
    expect(container.querySelectorAll('[data-diff-kind="added"]')).toHaveLength(2)
    expect(container.textContent).toContain('No newline at end of file')
    const rows = container.querySelectorAll('[data-diff-kind="added"]')
    expect(rows[1].getAttribute('data-diff-line')).toBe('30')
    expect(container.querySelectorAll('.cm-lineNumbers')).toHaveLength(1)
    expect(container.querySelectorAll('[data-diff-omitted]')).toHaveLength(1)
  })
  it('translates missing-final-newline metadata without changing source text', async () => {
    harness.newlineLabel = '文件末尾没有换行'
    await render(patch('old', 'new'))
    const notices = container.querySelectorAll('[data-diff-newline-notice]')
    expect([...notices].map((notice) => notice.textContent)).toEqual([
      harness.newlineLabel,
      harness.newlineLabel
    ])
    expect(container.textContent).not.toContain('No newline at end of file')
    expect(container.querySelector('[data-diff-kind="removed"]')?.textContent).toContain('old')
    expect(container.querySelector('[data-diff-kind="added"]')?.textContent).toContain('new')
  })
  it('counts leading and between-hunk omissions without inventing trailing context', async () => {
    const before = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n')
    const source = createTwoFilesPatch(
      'a',
      'a',
      before,
      before.replace('line 10\n', 'changed\n').replace('line 30\n', 'updated\n'),
      '',
      '',
      { context: 2 }
    )
    await render(source)
    expect(
      [...container.querySelectorAll('[data-diff-omitted]')].map((node) => node.textContent)
    ).toEqual(['7 unchanged lines omitted', '15 unchanged lines omitted'])
    expect(
      container.querySelectorAll('[data-diff-kind="added"]')[1].getAttribute('data-diff-line')
    ).toBe('30')
    expect(container.querySelectorAll('.cm-lineNumbers')).toHaveLength(1)
    await render(patch('', 'new\n'))
    expect(container.querySelector('[data-diff-omitted]')).toBeNull()
  })
  it('uses parser-normalized boundaries for zero-length insertion hunks', async () => {
    await render('--- a\n+++ b\n@@ -0,0 +1,1 @@\n+first\n')
    expect(container.querySelector('[data-diff-omitted]')).toBeNull()
    expect(
      container.querySelector('[data-diff-kind="added"]')?.getAttribute('data-diff-line')
    ).toBe('1')

    await render('--- a\n+++ b\n@@ -3,0 +4,1 @@\n+first\n@@ -8,0 +10,1 @@\n+second\n')
    expect(
      [...container.querySelectorAll('[data-diff-omitted]')].map((node) => node.textContent)
    ).toEqual(['3 unchanged lines omitted', '5 unchanged lines omitted'])
    expect(
      [...container.querySelectorAll('[data-diff-kind="added"]')].map((node) =>
        node.getAttribute('data-diff-line')
      )
    ).toEqual(['4', '10'])
  })
  it('escapes content and preserves malformed or multi-file patches without dropping data', async () => {
    await render(patch('', '<img src=x onerror=alert(1)>\n'))
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toContain('<img')
    for (const source of [
      '-old\n+new',
      '--- a\n+++ b\n@@ -1,2 +1,1 @@\n-old\n+new',
      patch('', 'first\n') + patch('', 'second\n')
    ]) {
      await render(source)
      expect(container.querySelector('pre')?.textContent).toBe(source)
    }
    await render()
    expect(container.textContent).toContain('Unavailable')
  })
  it('skips the highlighter for plain text and extensionless paths under dotted directories', async () => {
    vi.mocked(loadCodeHighlighter).mockClear()
    for (const name of ['dir.ts/README', 'output.csv', 'run.log', 'readme.txt']) {
      await act(async () =>
        root.render(
          <DiffViewer
            defaultOpen
            name={name}
            patch={patch('', 'value\n')}
            unavailable="Unavailable"
          />
        )
      )
      expect(container.querySelector('.cm-diff-added')?.textContent).toBe('value')
    }
    expect(loadCodeHighlighter).not.toHaveBeenCalled()
  })
  it('highlights each side separately and retains dark theme tokens', async () => {
    const highlight = vi.fn(({ code }: { code: string }) => ({
      tokens: code
        .split('\n')
        .map((content) => [{ content, htmlStyle: { color: '#123456', '--shiki-dark': '#abcdef' } }])
    }))
    harness.plugin = { supportsLanguage: () => true, getThemes: () => [], highlight }
    await render(patch('old\ncontext\n', 'new\ncontext\n'))
    expect(highlight.mock.calls.map(([input]) => input.code)).toEqual([
      'old\ncontext',
      'new\ncontext'
    ])
    const token = container.querySelector(
      '[data-diff-kind="added"] .cm-source-token'
    ) as HTMLElement
    expect(token.textContent).toBe('new')
    expect(token.style.getPropertyValue('--shiki-dark')).toBe('#abcdef')
    expect(token.classList.contains('cm-source-token')).toBe(true)
  })
  it('preserves oversized patches and provides room for large line numbers', async () => {
    const oversized = 'x'.repeat(128 * 1024 + 1)
    await render(oversized)
    expect(container.querySelector('pre')?.textContent).toBe(oversized)
    await render('--- a\n+++ b\n@@ -10000,1 +10000,1 @@\n-old\n+new\n')
    const row = container.querySelector('[data-diff-kind="added"]') as HTMLElement
    expect(row.getAttribute('data-diff-line')).toBe('10000')
    expect(container.querySelector('.cm-lineNumbers')?.textContent).toContain('−10000+10000')
  })
  it('survives highlighting failure and rejects stale asynchronous tokens', async () => {
    const callbacks: ((result: unknown) => void)[] = []
    harness.plugin = {
      supportsLanguage: () => true,
      getThemes: () => [],
      highlight: vi.fn((_input, callback) => {
        callbacks.push(callback)
        return undefined
      })
    }
    await render(patch('', 'old\n'))
    await render(patch('', 'new\n'))
    await act(async () =>
      callbacks.forEach((callback) => callback({ tokens: [[{ content: 'WRONG', color: 'red' }]] }))
    )
    expect(container.textContent).not.toContain('WRONG')
    expect(container.textContent).toContain('new')
    harness.plugin = {
      supportsLanguage: () => true,
      getThemes: () => [],
      highlight: () => {
        throw new Error('offline')
      }
    }
    await render(patch('', 'still readable\n'))
    expect(container.textContent).toContain('still readable')
  })

  it('still highlights resolved segments when another segment callback never fires', async () => {
    const callbacks: Array<{ code: string; cb: (result: unknown) => void }> = []
    harness.plugin = {
      supportsLanguage: () => true,
      getThemes: () => [],
      highlight: vi.fn(({ code }: { code: string }, cb: (result: unknown) => void) => {
        callbacks.push({ code, cb })
        return undefined
      })
    }
    await render(patch('old\ncontext\n', 'new\ncontext\n'))
    // Only resolve the second segment (added side); leave the first segment unresolved forever.
    const second = callbacks.find(({ code }) => code.startsWith('new'))
    expect(second).toBeDefined()
    await act(async () => {
      second!.cb({
        tokens: [
          [{ content: 'new', htmlStyle: { color: '#123456', '--shiki-dark': '#abcdef' } }],
          [{ content: 'context', htmlStyle: { color: '#123456', '--shiki-dark': '#abcdef' } }]
        ]
      })
    })
    const token = container.querySelector<HTMLElement>('[data-diff-kind="added"] .cm-source-token')
    expect(token?.textContent).toBe('new')
    expect(token?.style.getPropertyValue('--shiki-dark')).toBe('#abcdef')
  })

  it('isolates both lexers across omitted ranges and maps UTF-16 tokens to display rows', async () => {
    const highlight = vi.fn(({ code }: { code: string }) => ({
      tokens: code
        .split('\n')
        .map((content) => [{ content, color: '#123456', htmlStyle: { '--shiki-dark': '#abcdef' } }])
    }))
    harness.plugin = { supportsLanguage: () => true, getThemes: () => [], highlight }
    const comparison: Comparison = {
      rows: [
        { text: '/*', kind: 'removed', ending: '\n', spans: [] },
        { text: '💡', kind: 'added', ending: '\n', spans: [] },
        { text: 'context', kind: 'context', ending: '\n', spans: [] },
        { text: 'const two', kind: 'added', ending: '', spans: [] }
      ],
      notices: [{ before: 3, label: 'gap' }]
    }
    await act(async () =>
      root.render(
        <SourceDiffViewer
          loadHighlighter={loadCodeHighlighter}
          documentId="v"
          comparison={comparison}
          language="ts"
          label="Diff"
          className=""
          fallback={null}
        />
      )
    )
    expect(highlight.mock.calls.map(([input]) => input.code)).toEqual([
      '/*\ncontext',
      '💡\ncontext',
      'const two'
    ])
    const tokens = [...container.querySelectorAll<HTMLElement>('.cm-source-token')]
    expect(tokens.map((el) => el.textContent)).toEqual(['/*', '💡', 'context', 'const two'])
    expect(tokens[1].style.getPropertyValue('--shiki-dark')).toBe('#abcdef')
  })

  it('only mounts the read-only Git comparison while expanded and excludes patch metadata from copy', async () => {
    await render(patch('old\r\n', 'new'), false)
    const details = container.querySelector('details')!
    const toggle = async (open: boolean): Promise<void> => {
      await act(async () => {
        details.open = open
        details.dispatchEvent(new Event('toggle'))
      })
    }
    expect(container.querySelector('.cm-content')).toBeNull()
    await toggle(true)
    const body = container.querySelector<HTMLElement>('.cm-content')!
    expect(body?.getAttribute('aria-readonly')).toBe('true')
    expect(container.querySelector('.cm-diff-removed')).not.toBeNull()
    const editor = noteView(body)
    editor.dispatch({ selection: { anchor: 0, head: editor.state.doc.length } })
    const setData = vi.fn()
    const event = new Event('copy', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { setData } })
    body.dispatchEvent(event)
    expect(setData).toHaveBeenCalledWith('text/plain', 'old\r\nnew')
    await toggle(false)
    expect(container.querySelector('.cm-content')).toBeNull()
    await toggle(true)
    expect(container.querySelector('.cm-diff-removed')).not.toBeNull()
  })
})
