// @vitest-environment jsdom
import { noteText, noteView } from '@/components/source-editor/test-helpers'
import { preloadSourceEditor } from '@/components/source-editor/source-loader'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ManagedTextDiffTaskRunner } from '../../../../main/managed-file-versions/diff-task'
import type { ManagedFileVersionDiffResult } from '../../../../shared/managed-file-versions'
import { ManagedVersionDiffContent } from './ManagedVersionDiffContent'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

beforeAll(async () => {
  await preloadSourceEditor()
})

describe('ManagedVersionDiffContent', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it.each([
    ['text', 'script.py'],
    ['text', 'notes.txt'],
    ['markdown', 'README.md']
  ] as const)(
    'names a removed carriage return in %s %s while preserving raw content',
    async (format, name) => {
      const lines = await new ManagedTextDiffTaskRunner().run({
        requestId: 'visible-carriage-return',
        before: 'line\r\n',
        after: 'line\n'
      })
      await act(async () => {
        root.render(
          <ManagedVersionDiffContent
            result={{ baseVersionId: 'v1', selectedVersionId: 'v2', lines }}
            format={format}
            name={name}
          />
        )
      })
      if (format === 'markdown') {
        const removed = container.querySelector('del[data-managed-diff="removed"]')
        expect(removed?.querySelector('[data-managed-diff-content]')?.textContent).toBe('\r')
        const explanation = [
          container.textContent,
          removed?.getAttribute('aria-label'),
          removed?.getAttribute('title')
        ].join(' ')
        expect(explanation).toMatch(/carriage return|\bCR\b|CRLF/iu)
      } else {
        // Non-Markdown files default to SourceDiffViewer without a Markdown preview switch.
        expect(container.querySelector('button[aria-label="Source"]')).toBeNull()
        expect(container.querySelector('.cm-gutters')?.textContent).toContain('CRLF')
      }
    }
  )

  it.each([true, false])(
    'keeps a bare trailing carriage return distinct from a newline (added: %s)',
    async (added) => {
      const lines = await new ManagedTextDiffTaskRunner().run({
        requestId: `bare-carriage-return-${added}`,
        before: added ? 'line' : 'line\r',
        after: added ? 'line\r' : 'line'
      })
      await act(async () =>
        root.render(
          <ManagedVersionDiffContent
            result={{ baseVersionId: 'v1', selectedVersionId: 'v2', lines }}
            format="text"
            name="script.py"
          />
        )
      )
      expect(container.querySelector('.cm-gutters')?.textContent).toContain('CR')
      expect(container.textContent).not.toMatch(/Newline at end of file/u)
    }
  )

  it.each([true, false])('explains a trailing newline change (added: %s)', async (added) => {
    const lines = await new ManagedTextDiffTaskRunner().run({
      requestId: `ending-${added}`,
      before: added ? 'line' : 'line\n',
      after: added ? 'line\n' : 'line'
    })
    await act(async () =>
      root.render(
        <ManagedVersionDiffContent
          result={{ baseVersionId: 'v1', selectedVersionId: 'v2', lines }}
          format="markdown"
          name="notes.md"
        />
      )
    )
    expect(container.textContent).toContain(
      added ? 'Newline at end of file added' : 'Newline at end of file removed'
    )
  })

  it('displays omitted ranges and a BOM-only change without inventing source content', async () => {
    const lines = await new ManagedTextDiffTaskRunner().run({
      requestId: 'omitted-bom',
      before: 'same\n'.repeat(50),
      after: 'same\n'.repeat(50)
    })
    await act(async () =>
      root.render(
        <ManagedVersionDiffContent
          result={{
            baseVersionId: 'v1',
            selectedVersionId: 'v2',
            baseFormat: { hasUtf8Bom: true },
            selectedFormat: { hasUtf8Bom: false },
            lines
          }}
          format="markdown"
          name="notes.md"
        />
      )
    )
    expect(container.textContent).toContain('UTF-8 BOM removed')
    expect(container.textContent).toContain('No text changes.')
    expect(container.querySelector('[data-diff-kind="omitted"]')?.textContent).toContain(
      '44 (base 4–47, selected 4–47)'
    )
    expect(
      container.querySelector('[data-diff-kind="omitted"] [data-managed-diff-content]')
    ).toBeNull()
    expect(container.querySelector('.managed-version-diff-markdown')).toBeNull()
  })

  it('renders Markdown structure and semantic inline changes without visible line numbers', async () => {
    const result: ManagedFileVersionDiffResult = {
      baseVersionId: 'v1',
      selectedVersionId: 'v2',
      lines: [
        {
          kind: 'context',
          oldLineNumber: 990,
          newLineNumber: 990,
          segments: [{ kind: 'context', text: '# Stable heading' }]
        },
        {
          kind: 'context',
          oldLineNumber: 991,
          newLineNumber: 991,
          segments: [{ kind: 'context', text: '' }]
        },
        {
          kind: 'removed',
          oldLineNumber: 992,
          segments: [
            { kind: 'context', text: 'Sub title ' },
            { kind: 'removed', text: 'two' }
          ]
        },
        {
          kind: 'added',
          newLineNumber: 992,
          segments: [
            { kind: 'context', text: 'Sub title ' },
            { kind: 'added', text: 'three' }
          ]
        }
      ]
    }

    await act(async () => {
      root.render(<ManagedVersionDiffContent result={result} format="markdown" name="README.md" />)
    })

    expect(container.querySelector('h1')?.textContent).toBe('Stable heading')
    expect(container.querySelector('p')?.textContent).toContain('Sub title')
    const removed = container.querySelector('del')
    const added = container.querySelector('ins')
    expect(removed?.querySelector('[data-managed-diff-content]')?.textContent).toBe('two')
    expect(added?.querySelector('[data-managed-diff-content]')?.textContent).toBe('three')
    expect(removed?.querySelector('.sr-only')?.textContent).toBe('Removed: ')
    expect(added?.querySelector('.sr-only')?.textContent).toBe('Added: ')
    expect(removed?.closest('[data-diff-kind="mixed"]')?.className.split(/\s+/u)).toEqual(
      expect.arrayContaining([
        '[&_[data-managed-diff=removed]]:bg-diff-removed-highlight',
        '[&_[data-managed-diff=removed]]:line-through',
        '[&_[data-managed-diff=added]]:bg-diff-added-highlight',
        '[&_[data-managed-diff=added]]:no-underline'
      ])
    )
    expect(container.textContent).not.toMatch(/990|991|992/u)
    expect(container.querySelector('[aria-label="Added line"]')).toBeNull()
    expect(container.querySelector('[aria-label="Removed line"]')).toBeNull()
  })

  it.each(['text', 'markdown'] as const)(
    'keeps distinct unterminated records on separate lines when copying a %s comparison',
    async (format) => {
      const result: ManagedFileVersionDiffResult = {
        baseVersionId: 'a',
        selectedVersionId: 'b',
        lines: [
          { kind: 'removed', oldLineNumber: 1, segments: [{ kind: 'removed', text: 'old' }] },
          { kind: 'added', newLineNumber: 1, segments: [{ kind: 'added', text: 'new' }] }
        ]
      }
      await act(async () =>
        root.render(
          <ManagedVersionDiffContent
            result={result}
            format={format}
            name={format === 'markdown' ? 'file.md' : 'file.py'}
          />
        )
      )
      if (format === 'markdown') {
        await act(async () => {
          container.querySelector<HTMLButtonElement>('button[aria-label="Source"]')!.click()
        })
      } else {
        expect(container.querySelector('button[aria-label="Source"]')).toBeNull()
      }
      const body = container.querySelector<HTMLElement>('.cm-content')!
      const editor = noteView(body)
      editor.dispatch({ selection: { anchor: 0, head: editor.state.doc.length } })
      const setData = vi.fn()
      const event = new Event('copy', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: { setData } })
      body.dispatchEvent(event)
      expect(setData).toHaveBeenCalledWith('text/plain', 'old\nnew')
    }
  )

  it('switches semantic Markdown to a read-only comparison of the original segments', async () => {
    await preloadSourceEditor()
    const result: ManagedFileVersionDiffResult = {
      baseVersionId: 'a',
      selectedVersionId: 'b',
      lines: [
        {
          kind: 'removed',
          oldLineNumber: 48,
          segments: [
            { kind: 'context', text: '# ' },
            { kind: 'removed', text: 'Old' },
            { kind: 'context', text: '\r\n' }
          ]
        },
        { kind: 'omitted', oldLineNumber: 49, newLineNumber: 48, count: 5 },
        {
          kind: 'added',
          newLineNumber: 53,
          segments: [
            { kind: 'context', text: '# ' },
            { kind: 'added', text: 'New' }
          ]
        }
      ]
    }
    await act(async () =>
      root.render(<ManagedVersionDiffContent result={result} format="markdown" name="file.md" />)
    )
    const toggle = async (label: string): Promise<void> => {
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="' + label + '"]')!.click()
      })
    }
    await toggle('Source')
    const input = container.querySelector<HTMLElement>('.cm-content')!
    expect(noteText(input)).toBe('# Old\n# New')
    expect(input.getAttribute('aria-readonly')).toBe('true')
    expect(container.querySelector('.cm-gutters')?.textContent).toContain('−48')
    expect(container.querySelector('.cm-gutters')?.textContent).toContain('+53')
    expect(container.querySelector('[data-diff-kind="omitted"]')?.textContent).toContain('49')
    expect(container.querySelector('[data-diff-segment="added"]')?.textContent).toBe('New')
    expect(container.textContent).toContain('CRLF')
    await toggle('Preview')
    expect(container.querySelector('.cm-content')).toBeNull()
  })

  it('keeps a stable HTML wrapper rendered when only its text content changes', async () => {
    const lines = await new ManagedTextDiffTaskRunner().run({
      requestId: 'render-stable-html-wrapper-diff',
      before: '<h1 align="center">Claude Local Session Sync</h1>\n',
      after: '<h1 align="center">Claude Local Session Sync C</h1>\n'
    })

    await act(async () => {
      root.render(
        <ManagedVersionDiffContent
          result={{ baseVersionId: 'v1', selectedVersionId: 'v2', lines }}
          format="markdown"
          name="README.md"
        />
      )
    })

    const heading = container.querySelector('h1')
    expect(heading).not.toBeNull()
    expect(heading?.getAttribute('align')).toBe('center')
    expect(heading?.firstChild?.textContent).toBe('Claude Local Session Sync')
    expect(heading?.querySelector('del[data-managed-diff="removed"]')).toBeNull()

    const additions = heading?.querySelectorAll('ins[data-managed-diff="added"]')
    expect(additions).toHaveLength(1)
    expect(additions?.[0]?.querySelector('[data-managed-diff-content]')?.textContent).toBe(' C')
    expect(container.textContent).not.toContain('<h1')
    expect(container.textContent).not.toContain('</h1>')
    expect(container.querySelector('pre')).toBeNull()
  })

  it('keeps changed Markdown paragraphs rendered while marking only visible character changes', async () => {
    const removedTail =
      ' (e.g. via ccswitch / CC Switch), you may notice that your local agent mode sessions (Cowork) and xcode-mode sessions are isolated per account. Each provider login creates a different account ID under ~/Library/Application Support/Claude/, so the app only shows sessions belonging to the currently logged-in account. Your other sessions appear to vanish, but they are still on disk, just in a different directory'
    const lines = await new ManagedTextDiffTaskRunner().run({
      requestId: 'render-visible-character-markdown-diff',
      before: [
        '### What Is This?',
        '',
        "If you switch between Claude's **official subscription** and **third-party API routing** (e.g. via ccswitch / CC Switch), you may notice that your **local agent mode sessions** (Cowork) and xcode-mode sessions are isolated per account. Each provider login creates a different account ID under ~/Library/Application Support/Claude/, so the app only shows sessions belonging to the **currently logged-in account**. Your other sessions appear to vanish, but they are still on disk, just in a different directory.",
        ''
      ].join('\n'),
      after: [
        '### What Is This?? ?',
        '',
        'Wonderful',
        '',
        'If you switch between **official subscription** and **third-party API routing**.',
        ''
      ].join('\n')
    })

    await act(async () => {
      root.render(
        <ManagedVersionDiffContent
          result={{ baseVersionId: 'v1', selectedVersionId: 'v2', lines }}
          format="markdown"
          name="README.md"
        />
      )
    })

    const heading = container.querySelector('h3')
    expect(heading).not.toBeNull()
    expect(
      heading?.querySelector('ins[data-managed-diff="added"] [data-managed-diff-content]')
        ?.textContent
    ).toBe('? ?')

    const changedParagraph = Array.from(container.querySelectorAll('p')).find((paragraph) =>
      paragraph.textContent?.includes('If you switch between')
    )
    expect(changedParagraph).toBeDefined()
    expect(
      Array.from(
        changedParagraph?.querySelectorAll('[data-streamdown="strong"]') ?? [],
        (element) => element.textContent
      )
    ).toEqual(['official subscription', 'third-party API routing'])
    expect(
      Array.from(
        changedParagraph?.querySelectorAll(
          'del[data-managed-diff="removed"] [data-managed-diff-content]'
        ) ?? [],
        (element) => element.textContent
      )
    ).toEqual(["Claude's ", removedTail])

    const insertedParagraph = Array.from(container.querySelectorAll('p')).find((paragraph) =>
      paragraph.textContent?.includes('Wonderful')
    )
    expect(
      insertedParagraph?.querySelector('ins[data-managed-diff="added"] [data-managed-diff-content]')
        ?.textContent
    ).toBe('Wonderful')

    expect(container.textContent).not.toContain('**')
    expect(
      Array.from(container.querySelectorAll('pre')).some((element) =>
        element.textContent?.includes('If you switch between')
      )
    ).toBe(false)
    expect(container.querySelector('[data-managed-version-diff-fallback]')).toBeNull()
  })

  it('keeps Markdown punctuation inside a visible-character marker literal', async () => {
    const lines = await new ManagedTextDiffTaskRunner().run({
      requestId: 'render-literal-markdown-punctuation-diff',
      before: 'Prefix \\*\\* **stable** and **removed formatting**.\n',
      after: 'Prefix x **stable**.\n'
    })

    await act(async () => {
      root.render(
        <ManagedVersionDiffContent
          result={{ baseVersionId: 'v1', selectedVersionId: 'v2', lines }}
          format="markdown"
          name="README.md"
        />
      )
    })

    const removedText = Array.from(
      container.querySelectorAll('del[data-managed-diff="removed"] [data-managed-diff-content]'),
      (element) => element.textContent
    ).join('')
    expect(removedText).toBe('** and removed formatting')
    expect(
      container.querySelector('ins[data-managed-diff="added"] [data-managed-diff-content]')
        ?.textContent
    ).toBe('x')
    expect(container.querySelector('[data-streamdown="strong"]')?.textContent).toBe('stable')
  })

  it('renders non-Markdown version diffs directly in SourceDiffViewer with inline highlights', async () => {
    const result: ManagedFileVersionDiffResult = {
      baseVersionId: 'v1',
      selectedVersionId: 'v2',
      lines: [
        {
          kind: 'added',
          newLineNumber: 1,
          segments: [{ kind: 'added', text: 'new text' }]
        }
      ]
    }

    await act(async () => {
      root.render(<ManagedVersionDiffContent result={result} format="text" name="notes.txt" />)
    })

    expect(container.querySelector('button[aria-label="Source"]')).toBeNull()
    const row = container.querySelector('[data-diff-kind="added"]')
    const added = row?.querySelector('[data-diff-segment="added"]')
    expect(row?.className).toContain('bg-diff-added-surface')
    expect(added?.className).toContain('bg-diff-added-highlight')
    expect(added?.textContent).toBe('new text')
  })

  it.each([
    { kind: 'added' as const, before: '', after: '# Added heading\n' },
    { kind: 'removed' as const, before: '# Removed heading\n', after: '' }
  ])('renders a standalone Markdown $kind block without a full-width surface', async (fixture) => {
    const lines = await new ManagedTextDiffTaskRunner().run({
      requestId: `standalone-markdown-${fixture.kind}`,
      before: fixture.before,
      after: fixture.after
    })

    await act(async () => {
      root.render(
        <ManagedVersionDiffContent
          result={{ baseVersionId: 'v1', selectedVersionId: 'v2', lines }}
          format="markdown"
          name="README.md"
        />
      )
    })

    const block = container.querySelector(`[data-diff-kind="${fixture.kind}"]`)
    expect(block?.querySelector('h1')).not.toBeNull()
    expect(block?.className).not.toContain(`bg-diff-${fixture.kind}-surface`)
    expect(block?.getAttribute('data-managed-diff')).toBe(fixture.kind)
  })

  it('shows exact source characters when a Markdown heading cannot stay rendered', async () => {
    const lines = await new ManagedTextDiffTaskRunner().run({
      requestId: 'raw-atx-heading-fallback',
      before: '# Old heading\n',
      after: '## New heading\n'
    })

    await act(async () => {
      root.render(
        <ManagedVersionDiffContent
          result={{ baseVersionId: 'v1', selectedVersionId: 'v2', lines }}
          format="markdown"
          name="README.md"
        />
      )
    })

    const block = container.querySelector('[data-diff-kind="mixed"]')
    expect(block?.querySelector('pre')).not.toBeNull()
    expect(block?.querySelector('h1, h2')).toBeNull()
    expect(
      Array.from(
        block?.querySelectorAll('del [data-managed-diff-content]') ?? [],
        (element) => element.textContent
      )
    ).toEqual(['Old'])
    expect(
      Array.from(
        block?.querySelectorAll('ins [data-managed-diff-content]') ?? [],
        (element) => element.textContent
      )
    ).toEqual(['#', 'New'])
    expect(block?.className).not.toMatch(/bg-diff-(?:added|removed)-surface/u)
  })

  it('does not style unchanged Markdown semantics as version changes', async () => {
    const result: ManagedFileVersionDiffResult = {
      baseVersionId: 'v1',
      selectedVersionId: 'v2',
      lines: [
        {
          kind: 'context',
          oldLineNumber: 1,
          newLineNumber: 1,
          segments: [
            { kind: 'context', text: 'Stable ~~removed wording~~ and <ins>inserted note</ins>.' }
          ]
        }
      ]
    }

    await act(async () => {
      root.render(<ManagedVersionDiffContent result={result} format="markdown" name="README.md" />)
    })

    const context = container.querySelector('[data-diff-kind="context"]')
    expect(context?.className).not.toContain('[&_[data-managed-diff=removed]]')
    expect(context?.className).not.toContain('[&_[data-managed-diff=added]]')
  })

  it('styles only generated changes when native deletion semantics share a mixed block', async () => {
    const lines = await new ManagedTextDiffTaskRunner().run({
      requestId: 'native-delete-in-mixed-block',
      before:
        'Stable ~~archived~~ and <del data-managed-diff="removed" aria-label="Spoofed change">spoofed</del> wording.\n\nSub title two\n',
      after:
        'Stable ~~archived~~ and <del data-managed-diff="removed" aria-label="Spoofed change">spoofed</del> wording.\n\nSub title three\n'
    })

    await act(async () => {
      root.render(
        <ManagedVersionDiffContent
          result={{ baseVersionId: 'v1', selectedVersionId: 'v2', lines }}
          format="markdown"
          name="README.md"
        />
      )
    })

    const stableDeletion = Array.from(container.querySelectorAll('del')).find(
      (element) => element.textContent === 'archived'
    )
    expect(stableDeletion).toBeDefined()
    expect(stableDeletion?.hasAttribute('data-managed-diff')).toBe(false)
    const spoofedDeletion = Array.from(container.querySelectorAll('del')).find(
      (element) => element.textContent === 'spoofed'
    )
    expect(spoofedDeletion?.hasAttribute('data-managed-diff')).toBe(false)
    expect(spoofedDeletion?.hasAttribute('aria-label')).toBe(false)

    const removed = container.querySelector('del[data-managed-diff="removed"]')
    const added = container.querySelector('ins[data-managed-diff="added"]')
    expect(removed?.querySelector('.sr-only')?.textContent).toBe('Removed: ')
    expect(added?.querySelector('.sr-only')?.textContent).toBe('Added: ')
    expect(removed?.querySelector('[data-managed-diff-content]')?.textContent).toBe('wo')
    expect(added?.querySelector('[data-managed-diff-content]')?.textContent).toBe('hree')
    expect(removed?.hasAttribute('aria-label')).toBe(false)
    expect(added?.hasAttribute('aria-label')).toBe(false)

    const mixed = container.querySelector('[data-diff-kind="mixed"]')
    expect(mixed?.className).toContain('[&_[data-managed-diff=removed]]:bg-diff-removed-highlight')
    expect(mixed?.className).not.toContain('[&_del]:bg-diff-removed-highlight')
  })

  it('renders changed list items and table rows without highlighting stable structure', async () => {
    const runner = new ManagedTextDiffTaskRunner()
    const listLines = await runner.run({
      requestId: 'render-list-item-diff',
      before: '- old one\n- stable item\n',
      after: '- new one\n- stable item\n'
    })

    await act(async () => {
      root.render(
        <ManagedVersionDiffContent
          result={{ baseVersionId: 'v1', selectedVersionId: 'v2', lines: listLines }}
          format="markdown"
          name="README.md"
        />
      )
    })

    const listItems = container.querySelectorAll('li')
    expect(listItems).toHaveLength(2)
    expect(listItems[0]?.querySelector('del')?.textContent).toContain('old')
    expect(listItems[0]?.querySelector('ins')?.textContent).toContain('new')
    expect(listItems[1]?.textContent).toBe('stable item')
    expect(listItems[1]?.querySelector('del, ins')).toBeNull()

    const tableLines = await runner.run({
      requestId: 'render-table-row-diff',
      before: '| Name | Value |\n| --- | --- |\n| A | old |\n',
      after: '| Name | Value |\n| --- | --- |\n| A | new |\n'
    })
    await act(async () => {
      root.render(
        <ManagedVersionDiffContent
          result={{ baseVersionId: 'v1', selectedVersionId: 'v2', lines: tableLines }}
          format="markdown"
          name="README.md"
        />
      )
    })

    expect(container.querySelector('table')).not.toBeNull()
    expect(container.querySelector('th')?.textContent).toBe('Name')
    expect(container.querySelector('th del, th ins')).toBeNull()
    expect(container.querySelector('td del')?.textContent).toContain('old')
    expect(container.querySelector('td ins')?.textContent).toContain('new')
  })

  it('preserves inline Markdown inside a standalone changed list item', async () => {
    const lines = await new ManagedTextDiffTaskRunner().run({
      requestId: 'render-standalone-complex-list-item',
      before: '- parent\n    - stable nested\n',
      after: '- parent\n    - **important** [guide](https://example.com)\n    - stable nested\n'
    })

    await act(async () => {
      root.render(
        <ManagedVersionDiffContent
          result={{ baseVersionId: 'v1', selectedVersionId: 'v2', lines }}
          format="markdown"
          name="README.md"
        />
      )
    })

    const items = container.querySelectorAll('li')
    expect(items).toHaveLength(3)
    const marker = container.querySelector('[data-managed-diff-marker="added"]')
    const changedItem = marker?.closest('li')
    const parentItem = changedItem?.parentElement?.closest('li')
    expect(changedItem?.querySelector(':scope > [data-managed-diff-marker="added"]')).toBe(marker)
    expect(parentItem?.querySelector(':scope > [data-managed-diff-marker="added"]')).toBeNull()
    expect(changedItem?.querySelector('[data-streamdown="strong"]')?.textContent).toBe('important')
    expect(changedItem?.querySelector('[data-streamdown="link"]')?.textContent).toBe('guide')
    expect(changedItem?.closest('.managed-version-diff-markdown')).not.toBeNull()
  })

  it('keeps unsafe HTML and remote media disabled in rendered Markdown diffs', async () => {
    const lines = await new ManagedTextDiffTaskRunner().run({
      requestId: 'render-unsafe-markdown-diff',
      before: '',
      after:
        '<script>globalThis.compromised = true</script>\n\n![remote](https://example.com/image.png)\n'
    })

    await act(async () => {
      root.render(
        <ManagedVersionDiffContent
          result={{ baseVersionId: 'v1', selectedVersionId: 'v2', lines }}
          format="markdown"
          name="README.md"
        />
      )
    })

    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('img')).toBeNull()
  })
})
