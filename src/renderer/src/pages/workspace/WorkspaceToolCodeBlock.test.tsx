// @vitest-environment jsdom
import { noteText } from '@/components/source-editor/test-helpers'
import { preloadSourceEditor } from '@/components/source-editor/source-loader'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const highlightMock = vi.hoisted(() => vi.fn())

// Mimic dual-theme Shiki output: colors live in htmlStyle, not token.color.
vi.mock('@/components/streamdown/code-highlighter-runtime', () => ({
  code: {
    supportsLanguage: () => true,
    getThemes: () => ['github-light', 'github-dark'],
    highlight: (
      options: { code: string; language: string },
      callback?: (result: { tokens: Array<Array<Record<string, unknown>>> }) => void
    ) => highlightMock(options, callback)
  }
}))

await preloadSourceEditor()
const { WorkspaceToolCodeBlock } = await import('./WorkspaceToolCodeBlock')

describe('WorkspaceToolCodeBlock', () => {
  let container: HTMLDivElement
  let root: Root
  const writeText = vi.fn<() => Promise<void>>()

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    highlightMock
      .mockReset()
      .mockImplementation(
        (
          _options: { code: string },
          callback?: (result: { tokens: Array<Array<Record<string, unknown>>> }) => void
        ) => {
          callback?.({
            tokens: [
              [{ content: 'import', htmlStyle: { color: '#D73A49', '--shiki-dark': '#F97583' } }]
            ]
          })
          return null
        }
      )
    writeText.mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true
    })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    document.documentElement.classList.remove('dark')
    vi.clearAllMocks()
    vi.useRealTimers()
  })

  it('applies local-scheme light-dark Shiki colors to highlighted tokens', async () => {
    root = createRoot(container)
    await act(async () => {
      root.render(<WorkspaceToolCodeBlock code="import" language="python" />)
    })

    const token = container.querySelector<HTMLElement>('span[style]')

    expect(token?.textContent).toBe('import')
    expect(token?.style.color).toBe('light-dark(#D73A49, var(--shiki-dark, #D73A49))')
    expect(token?.style.getPropertyValue('--shiki-dark')).toBe('#F97583')
    expect(token?.className).not.toContain('dark:[color:var(--shiki-dark)]!')
  })

  it('rejects collided Shiki cache tokens and renders the exact plain source instead', async () => {
    const head = 'x'.repeat(110)
    const tail = 'y'.repeat(110)
    const currentScript = `${head}SAFE_ACTION${tail}`
    const collidedScript = `${head}DANGEROUS_!${tail}`
    highlightMock.mockImplementationOnce(
      (
        _options: { code: string },
        callback?: (result: { tokens: Array<Array<Record<string, unknown>>> }) => void
      ) => {
        callback?.({
          tokens: [[{ content: collidedScript, htmlStyle: { color: '#D73A49' } }]]
        })
        return null
      }
    )

    root = createRoot(container)
    await act(async () => {
      root.render(<WorkspaceToolCodeBlock code={currentScript} language="python" />)
    })

    const codeBlock = container.querySelector('[data-testid="tool-code-block"]')
    expect(codeBlock?.textContent).toBe(currentScript)
    expect(codeBlock?.textContent).not.toContain('DANGEROUS_!')
    expect(codeBlock?.querySelector('span[style]')).toBeNull()
  })

  it('does not steal focus when window find mounts ReviewFallback for a revealed risk line', async () => {
    let onShow: (() => void) | undefined
    let onHide: (() => void) | undefined
    const originalApi = window.api
    window.api = {
      window: {
        onShowWindowFind: (cb: () => void) => {
          onShow = cb
          return () => {}
        },
        onHideWindowFind: (cb: () => void) => {
          onHide = cb
          return () => {}
        }
      }
    } as unknown as Window['api']
    const findInput = document.createElement('input')
    document.body.appendChild(findInput)
    try {
      root = createRoot(container)
      await act(async () => {
        root.render(
          <WorkspaceToolCodeBlock
            code={'line 1\nline 2\nline 3'}
            language="python"
            highlightedLines={[2]}
            revealLine={{ line: 2 }}
          />
        )
      })
      findInput.focus()
      expect(document.activeElement).toBe(findInput)
      act(() => onShow?.())
      expect(container.querySelector('pre [data-code-line="2"]')).not.toBeNull()
      expect(document.activeElement).toBe(findInput)
      act(() => onHide?.())
    } finally {
      findInput.remove()
      window.api = originalApi
    }
  })

  it('does not report a successful copy when the Clipboard API rejects the request', async () => {
    writeText.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'))
    root = createRoot(container)
    await act(async () => {
      root.render(<WorkspaceToolCodeBlock code="import" language="python" copyable />)
    })

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="code-copy-button"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(writeText).toHaveBeenCalledWith('import')
    expect(container.querySelector('[aria-label="Copied"]')).toBeNull()
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Could not copy code. Try again.'
    )
    expect(container.querySelector('.lucide-circle-alert')).not.toBeNull()
  })

  it('shows a visible success while preserving the button and focus, then resets', async () => {
    vi.useFakeTimers()
    root = createRoot(container)
    await act(async () => root.render(<WorkspaceToolCodeBlock code="a" copyable />))
    const button = container.querySelector<HTMLButtonElement>('button')!
    button.focus()
    await act(async () => button.click())
    expect(container.querySelector('button')).toBe(button)
    expect(document.activeElement).toBe(button)
    expect(button.querySelector('.lucide-check')).not.toBeNull()
    expect(container.querySelector('[role="status"]')?.textContent).toBe('Copied')
    act(() => vi.advanceTimersByTime(2000))
    expect(button.getAttribute('aria-label')).toBe('Copy code')
  })

  it('retains a copy failure until retry succeeds, including unavailable clipboard', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
    root = createRoot(container)
    await act(async () => root.render(<WorkspaceToolCodeBlock code="a" copyable />))
    const button = container.querySelector<HTMLButtonElement>('button')!
    await act(async () => button.click())
    expect(button.getAttribute('aria-label')).toBe('Could not copy code. Try again.')
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await act(async () => button.click())
    expect(button.getAttribute('aria-label')).toBe('Copied')
    expect(button.querySelector('.lucide-circle-alert')).toBeNull()
  })

  it('ignores a late copy result after source replacement and does not revive an old success', async () => {
    let complete!: () => void
    writeText.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve
        })
    )
    root = createRoot(container)
    await act(async () => root.render(<WorkspaceToolCodeBlock code="a" copyable />))
    await act(async () => container.querySelector<HTMLButtonElement>('button')!.click())
    await act(async () => root.render(<WorkspaceToolCodeBlock code="b" copyable />))
    await act(async () => complete())
    expect(container.querySelector('button')?.getAttribute('aria-label')).toBe('Copy code')
    await act(async () => container.querySelector<HTMLButtonElement>('button')!.click())
    expect(container.querySelector('button')?.getAttribute('aria-label')).toBe('Copied')
    await act(async () => root.render(<WorkspaceToolCodeBlock code="a" copyable />))
    await act(async () => root.render(<WorkspaceToolCodeBlock code="b" copyable />))
    expect(container.querySelector('button')?.getAttribute('aria-label')).toBe('Copy code')
  })

  it('ignores an older request and clears its success timer when copying again', async () => {
    vi.useFakeTimers()
    let complete!: () => void
    writeText.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve
        })
    )
    root = createRoot(container)
    await act(async () => root.render(<WorkspaceToolCodeBlock code="a" copyable />))
    const button = container.querySelector<HTMLButtonElement>('button')!
    await act(async () => button.click())
    writeText.mockRejectedValueOnce(new Error('denied'))
    await act(async () => button.click())
    await act(async () => complete())
    expect(button.querySelector('.lucide-circle-alert')).not.toBeNull()
    await act(async () => button.click())
    act(() => vi.advanceTimersByTime(1500))
    await act(async () => button.click())
    act(() => vi.advanceTimersByTime(1000))
    expect(button.getAttribute('aria-label')).toBe('Copied')
    act(() => vi.advanceTimersByTime(1000))
    expect(button.getAttribute('aria-label')).toBe('Copy code')
    await act(async () => button.click())
    act(() => root.render(<></>))
    expect(vi.getTimerCount()).toBe(0)
  })

  it('numbers review lines, marks risks, and reveals them without changing copied source', async () => {
    const source = 'import\n\n  os.unlink(a_path)\n'
    root = createRoot(container)
    await act(async () => {
      root.render(
        <WorkspaceToolCodeBlock code={source} language="python" copyable highlightedLines={[3]} />
      )
    })
    const block = container.querySelector('[data-testid="tool-code-block"]')!
    expect(noteText(block.querySelector<HTMLElement>('.cm-content')!)).toBe(source)
    expect(block.querySelectorAll('.cm-line')).toHaveLength(4)
    expect(block.querySelectorAll('[data-highlighted="true"]')).toHaveLength(1)
    expect(block.querySelector('[data-code-line="3"]')?.textContent).toBe('  os.unlink(a_path)')
    expect(block.querySelector('.cm-gutters')?.getAttribute('aria-hidden')).toBe('true')
    await act(async () => {
      root.render(
        <WorkspaceToolCodeBlock
          code={source}
          language="python"
          copyable
          highlightedLines={[3]}
          revealLine={{ line: 3 }}
        />
      )
    })
    expect(document.activeElement).toBe(block.querySelector('[data-code-line="3"]'))
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="code-copy-button"]')!.click()
    )
    expect(writeText).toHaveBeenCalledWith(source)
    await act(async () => root.render(<WorkspaceToolCodeBlock code="replacement" />))
    expect(container.querySelector('[data-code-line]')).toBeNull()
    expect(container.querySelector('[data-testid="tool-code-block"]')?.textContent).toBe(
      'replacement'
    )
  })

  it('windows long numbered source, replaces the model and copies all source', async () => {
    const source = Array.from({ length: 1500 }, (_, index) => `print(${index + 1})`).join('\n')
    root = createRoot(container)
    await act(async () =>
      root.render(
        <WorkspaceToolCodeBlock
          code={source}
          language="python"
          copyable
          showLineNumbers
          highlightedLines={[1450]}
        />
      )
    )
    const input = container.querySelector<HTMLElement>('.cm-content')!
    expect(noteText(input)).toBe(source)
    expect(container.querySelectorAll('.cm-line').length).toBeLessThan(1500)
    await act(async () => container.querySelector<HTMLButtonElement>('button')!.click())
    expect(writeText).toHaveBeenCalledWith(source)
    // The actual viewport and off-screen focus are exercised in web-permission.spec.ts.
    await act(async () =>
      root.render(<WorkspaceToolCodeBlock code={'new\n'.repeat(400)} showLineNumbers />)
    )
    expect(noteText(container.querySelector<HTMLElement>('.cm-content')!)).toBe('new\n'.repeat(400))
  })

  it('pins the copy button outside the scrollable code area', async () => {
    root = createRoot(container)
    await act(async () => {
      root.render(<WorkspaceToolCodeBlock code="import" language="python" copyable />)
    })

    const codeBlock = container.querySelector('[data-testid="tool-code-block"]')
    const copyButton = container.querySelector('[data-testid="code-copy-button"]')

    expect(codeBlock?.tagName).toBe('PRE')
    expect(codeBlock?.className).toContain('overflow-auto')
    expect(codeBlock?.parentElement?.className).toContain('relative')
    expect(copyButton?.parentElement).toBe(codeBlock?.parentElement)
    expect(copyButton?.className).toContain('z-10')
  })
})
