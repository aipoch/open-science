// @vitest-environment jsdom
import type { PropsWithChildren } from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { PreviewFileItem } from '@/stores/preview-workbench-store'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const contentSpy = vi.fn()
const rootSpy = vi.fn()
const focusScopeSpy = vi.fn()
const previewSurfaceSpy = vi.fn()

vi.mock('@radix-ui/react-focus-scope', () => ({
  FocusScope: ({
    children,
    trapped
  }: PropsWithChildren<{ trapped?: boolean }>): React.JSX.Element => {
    focusScopeSpy({ trapped })
    return <div data-testid="focus-scope">{children}</div>
  }
}))

vi.mock('radix-ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('radix-ui')>()),
  Dialog: {
    Root: ({ open, modal, children }: PropsWithChildren<{ open?: boolean; modal?: boolean }>) => {
      rootSpy({ open, modal })
      return (
        <div data-testid="dialog-root" data-open={String(open)}>
          {children}
        </div>
      )
    },
    Portal: ({ children }: PropsWithChildren) => <>{children}</>,
    Content: ({ children, ...props }: PropsWithChildren<Record<string, unknown>>) => {
      contentSpy(props)
      return (
        <div role="dialog" {...props}>
          {children}
        </div>
      )
    },
    Title: ({ children }: PropsWithChildren) => <h2>{children}</h2>
  }
}))

vi.mock('./PreviewFileSurface', () => ({
  PreviewFileSurface: (props: {
    item: PreviewFileItem
    provenanceEntry?: string
    tooltipClassName?: string
    actionMenuContentClassName?: string
    retryResolutionEnabled?: boolean
  }) => {
    previewSurfaceSpy(props)
    return <div data-testid="preview-surface">{props.item.title}</div>
  }
}))

import { FilePreviewDialog } from './FilePreviewDialog'

let container: HTMLDivElement
let root: Root

const item: PreviewFileItem = {
  id: 'preview-1',
  sessionId: 'session-1',
  type: 'file',
  title: 'report.pdf',
  name: 'report.pdf',
  path: '/workspace/report.pdf',
  format: 'pdf',
  source: 'artifact'
}

beforeEach(() => {
  contentSpy.mockClear()
  rootSpy.mockClear()
  focusScopeSpy.mockClear()
  previewSurfaceSpy.mockClear()
  container = document.createElement('div')
  container.id = 'root'
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('FilePreviewDialog closing lifecycle', () => {
  it('forwards the Workspace annotation port to its retained file surface', () => {
    const onAddAnnotation = vi.fn()
    const onAnnotationError = vi.fn()
    const activeAnnotations = [
      {
        id: 'annotation-1',
        kind: 'text' as const,
        target: 'agent' as const,
        quote: 'Selected text',
        source: { kind: 'agent-message' as const, sessionId: 'session-1', messageId: 'message-1' }
      }
    ]
    act(() =>
      root.render(
        <FilePreviewDialog
          item={item}
          onClose={vi.fn()}
          activeAnnotations={activeAnnotations}
          onAddAnnotation={onAddAnnotation}
          onAnnotationError={onAnnotationError}
        />
      )
    )

    expect(previewSurfaceSpy).toHaveBeenCalledWith(
      expect.objectContaining({ activeAnnotations, onAddAnnotation, onAnnotationError })
    )
  })

  it('retains the last file surface while the controlled dialog closes', () => {
    act(() => root.render(<FilePreviewDialog item={item} onClose={vi.fn()} />))
    act(() => root.render(<FilePreviewDialog item={undefined} onClose={vi.fn()} />))

    expect(container.querySelector('[data-testid="dialog-root"]')?.getAttribute('data-open')).toBe(
      'false'
    )
    expect(container.querySelector('[data-testid="preview-surface"]')?.textContent).toBe(
      'report.pdf'
    )
    expect(previewSurfaceSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ retryResolutionEnabled: false })
    )
  })

  it('keeps the fullscreen chrome modal behavior without outside dismissal', () => {
    act(() => root.render(<FilePreviewDialog item={item} onClose={vi.fn()} />))

    expect(rootSpy).toHaveBeenCalledWith(expect.objectContaining({ modal: false }))
    expect(focusScopeSpy).toHaveBeenCalledWith({ trapped: true })
    expect(contentSpy).toHaveBeenCalledWith(
      expect.objectContaining({ 'data-slot': 'file-preview-dialog' })
    )

    const onInteractOutside = contentSpy.mock.calls[0]?.[0].onInteractOutside as
      | ((event: { preventDefault: () => void; detail: { originalEvent: Event } }) => void)
      | undefined
    const preventDefault = vi.fn()
    onInteractOutside?.({ preventDefault, detail: { originalEvent: new Event('pointerdown') } })
    expect(preventDefault).toHaveBeenCalledOnce()
  })

  it('places a direct Provenance entry in the modal header actions', () => {
    act(() => root.render(<FilePreviewDialog item={item} onClose={vi.fn()} />))

    expect(previewSurfaceSpy).toHaveBeenCalledWith(
      expect.objectContaining({ provenanceEntry: 'trailing' })
    )
  })

  it('layers Preview action menus and tooltips above the dialog', () => {
    act(() => root.render(<FilePreviewDialog item={item} onClose={vi.fn()} />))

    expect(previewSurfaceSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        tooltipClassName: 'z-[70]',
        actionMenuContentClassName: 'z-[70]'
      })
    )
  })

  it('exits the modal after View in context navigates to the origin session', () => {
    const onClose = vi.fn()
    act(() => root.render(<FilePreviewDialog item={item} onClose={onClose} />))

    expect(previewSurfaceSpy).toHaveBeenCalledWith(
      expect.objectContaining({ onViewInContextNavigate: onClose })
    )
  })

  it('releases its focus trap while a nested Streamdown fullscreen is open', async () => {
    act(() => root.render(<FilePreviewDialog item={item} onClose={vi.fn()} />))

    const nestedOverlay = document.createElement('div')
    nestedOverlay.dataset.streamdown = 'table-fullscreen'
    await act(async () => {
      document.body.appendChild(nestedOverlay)
      await Promise.resolve()
    })

    expect(focusScopeSpy).toHaveBeenLastCalledWith({ trapped: false })
    nestedOverlay.remove()
  })

  it('isolates the background until the closing animation finishes', () => {
    act(() => root.render(<FilePreviewDialog item={item} onClose={vi.fn()} />))
    expect(container.getAttribute('aria-hidden')).toBe('true')
    expect(container.inert).toBe(true)

    act(() => root.render(<FilePreviewDialog item={undefined} onClose={vi.fn()} />))
    expect(container.getAttribute('aria-hidden')).toBe('true')
    expect(container.inert).toBe(true)

    const onAnimationEnd = contentSpy.mock.calls.at(-1)?.[0].onAnimationEnd as
      ((event: { currentTarget: EventTarget; target: EventTarget }) => void) | undefined
    const content = container.querySelector('[role="dialog"]')
    act(() => onAnimationEnd?.({ currentTarget: content!, target: content! }))

    expect(container.hasAttribute('aria-hidden')).toBe(false)
    expect(container.inert).toBe(false)
  })

  it('keeps the background isolated until every open preview finishes closing', () => {
    const renderDialogs = (firstOpen: boolean, secondOpen: boolean): void => {
      act(() =>
        root.render(
          <>
            <FilePreviewDialog item={firstOpen ? item : undefined} onClose={vi.fn()} />
            <FilePreviewDialog
              item={secondOpen ? { ...item, id: 'preview-2' } : undefined}
              onClose={vi.fn()}
            />
          </>
        )
      )
    }

    renderDialogs(true, true)
    renderDialogs(false, true)

    const contents = container.querySelectorAll('[role="dialog"]')
    const firstOnAnimationEnd = contentSpy.mock.calls.at(-2)?.[0].onAnimationEnd as
      ((event: { currentTarget: EventTarget; target: EventTarget }) => void) | undefined
    act(() => firstOnAnimationEnd?.({ currentTarget: contents[0]!, target: contents[0]! }))

    expect(container.inert).toBe(true)
    expect(container.getAttribute('aria-hidden')).toBe('true')
  })
})

it('opens image previews with explicit editing activation', async () => {
  await act(async () =>
    root.render(
      <FilePreviewDialog
        item={{
          id: 'image',
          sessionId: 'session',
          type: 'file',
          format: 'image',
          path: 'image.png',
          name: 'image.png',
          title: 'image.png'
        }}
        onClose={() => {}}
      />
    )
  )
  expect(previewSurfaceSpy).toHaveBeenCalledWith(
    expect.objectContaining({ imageEditPresentation: 'dialog' })
  )
})
