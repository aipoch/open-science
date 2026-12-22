// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ComposerMessageQueueContent, ComposerMessageQueueTrigger } from './ComposerMessageQueue'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

afterEach(() => {
  act(() => root?.unmount())
  vi.useRealTimers()
  Reflect.deleteProperty(document, 'elementFromPoint')
})

const click = (element: Element): void => {
  act(() => element.dispatchEvent(new MouseEvent('click', { bubbles: true })))
}

const dispatchPointer = (
  element: Element,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  clientY: number,
  pointerType: 'mouse' | 'touch'
): void => {
  const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: 10, clientY })
  Object.defineProperties(event, {
    isPrimary: { value: true },
    pointerId: { value: 1 },
    pointerType: { value: pointerType }
  })
  act(() => element.dispatchEvent(event))
}

const QueueHarness = (
  props: Omit<React.ComponentProps<typeof ComposerMessageQueueContent>, 'expanded'>
): React.JSX.Element => {
  const [expanded, setExpanded] = useState(false)
  return (
    <>
      <div data-testid="notebook-bar">
        <ComposerMessageQueueTrigger
          items={props.items}
          expanded={expanded}
          onExpandedChange={setExpanded}
        />
      </div>
      <div data-testid="composer">
        <ComposerMessageQueueContent {...props} expanded={expanded} />
      </div>
    </>
  )
}

describe('ComposerMessageQueue', () => {
  it.each([
    [
      false,
      'The queued message was not admitted.',
      'This message is still in the queue and has not been sent.'
    ],
    [
      false,
      'Authentication required',
      'Check your model sign-in or API key before sending this message.'
    ],
    [
      false,
      'ApplicationCommandError: offline',
      'Could not confirm delivery. Check the conversation before sending again.'
    ],
    [
      true,
      'The queued message was not admitted.',
      'Could not confirm delivery. Check the conversation before sending again.'
    ]
  ] as const)(
    'explains a queued failure when expanded (appended: %s, detail: %s)',
    (messageAppended, detail, expected) => {
      container = document.createElement('div')
      root = createRoot(container)
      act(() =>
        root.render(
          <QueueHarness
            items={[
              {
                id: 'failed',
                text: 'retry this',
                attachmentCount: 0,
                phase: 'error',
                messageAppended,
                error: { kind: 'send', detail }
              }
            ]}
            announcement="Message added to queue."
            actions={{
              move: vi.fn(),
              moveTo: vi.fn(),
              remove: vi.fn(),
              edit: vi.fn(),
              sendNow: vi.fn(async () => undefined)
            }}
          />
        )
      )
      const trigger = container.querySelector('[data-testid="composer-queue-trigger"]')!
      expect(trigger.textContent).toContain('Queue (1)')
      expect(trigger.textContent).not.toContain('Not saved')
      expect(trigger.querySelector('[role="status"]')?.textContent).toContain('Needs attention: 1')
      expect(container.querySelector('[data-queue-error]')).toBeNull()
      click(trigger)
      expect(container.querySelector('[data-queue-error]')?.textContent).toBe(expected)
      const details = container.querySelector('details')
      if (detail.startsWith('ApplicationCommandError') || messageAppended) {
        expect(details?.open).toBe(false)
        expect(details?.textContent).toContain(detail)
      } else {
        expect(details).toBeNull()
      }
    }
  )

  it('keeps an unconfirmed message available to copy or remove without offering send and edit', async () => {
    container = document.createElement('div')
    root = createRoot(container)
    const actions = {
      move: vi.fn(),
      moveTo: vi.fn(),
      remove: vi.fn(),
      edit: vi.fn(),
      sendNow: vi.fn(async () => undefined)
    }
    const text = 'Exclude the calibration samples.'
    const writeText = vi.fn(async () => undefined)
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    try {
      act(() =>
        root.render(
          <QueueHarness
            items={[
              {
                id: 'unconfirmed',
                text,
                attachmentCount: 0,
                phase: 'error',
                error: { kind: 'delivery-unconfirmed' }
              }
            ]}
            announcement="Could not confirm delivery. Check the conversation before sending again."
            actions={actions}
          />
        )
      )
      const trigger = container.querySelector('[data-testid="composer-queue-trigger"]')!
      expect(trigger.textContent).toContain('Needs attention: 1')
      click(trigger)
      expect(container.querySelector('[data-queue-error]')?.textContent).toContain(
        'Could not confirm delivery. Check the conversation before sending again.'
      )
      expect(container.querySelector('p[title]')?.textContent).toBe(text)
      expect(container.querySelector('[aria-label="Send now"]')).toBeNull()
      expect(container.querySelector('[aria-label="Edit queued message 1"]')).toBeNull()
      const copy = container.querySelector<HTMLButtonElement>('[aria-label="Copy message"]')!
      vi.useFakeTimers()
      await act(async () => copy.click())
      expect(copy.getAttribute('aria-label')).toBe('Copied')
      expect(writeText).toHaveBeenCalledExactlyOnceWith(text)
      expect(container.querySelector('[data-queue-error] [role="status"]')?.textContent).toBe(
        'Copied'
      )
      act(() => {
        vi.advanceTimersByTime(2000)
      })
      expect(copy.getAttribute('aria-label')).toBe('Copy message')
      writeText.mockRejectedValueOnce(new Error('clipboard unavailable'))
      await act(async () => copy.click())
      expect(container.querySelector('[data-queue-error] [role="status"]')?.textContent).toContain(
        'Select the text and copy it manually.'
      )
      click(container.querySelector('[aria-label="Remove queued message 1"]')!)
      expect(actions.remove).toHaveBeenCalledExactlyOnceWith('unconfirmed')
      expect(actions.edit).not.toHaveBeenCalled()
      expect(actions.sendNow).not.toHaveBeenCalled()
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  })

  it('keeps Undo reachable when removing the last item empties the queue', () => {
    container = document.createElement('div')
    root = createRoot(container)
    const undoRemove = vi.fn()
    act(() =>
      root.render(
        <QueueHarness
          items={[]}
          removed={[
            {
              id: 'removed',
              sessionId: 'session-a',
              text: 'recover this',
              expiresAt: Date.now() + 8000
            }
          ]}
          announcement="Queued message removed."
          actions={{
            move: vi.fn(),
            moveTo: vi.fn(),
            remove: vi.fn(),
            edit: vi.fn(),
            sendNow: vi.fn(async () => undefined),
            undoRemove
          }}
        />
      )
    )
    const undo = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Undo'
    )!
    expect(undo).toBeDefined()
    click(undo)
    expect(undoRemove).toHaveBeenCalledWith('removed')
  })

  it('expands on demand and exposes the queued message actions', () => {
    container = document.createElement('div')
    root = createRoot(container)
    const actions = {
      move: vi.fn(),
      moveTo: vi.fn(),
      remove: vi.fn(),
      edit: vi.fn(),
      sendNow: vi.fn(async () => undefined)
    }
    act(() =>
      root.render(
        <QueueHarness
          items={[
            {
              id: 'queued-a',
              text: 'Analyze the next sample with a deliberately long single-line prompt',
              attachmentCount: 1,
              phase: 'queued'
            }
          ]}
          announcement="Message added to queue."
          actions={actions}
        />
      )
    )

    const trigger = container.querySelector('[data-testid="composer-queue-trigger"]')!
    expect(trigger.parentElement?.dataset.testid).toBe('notebook-bar')
    expect(trigger.textContent).toContain('Queue (1)')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[data-testid="composer-queue-item"]')).toBeNull()
    click(trigger)

    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(
      container.querySelector('[data-testid="composer"] [data-testid="composer-queue-item"]')
    ).not.toBeNull()
    expect(container.querySelector('[aria-label="Reorder queued message 1"]')).toBeNull()
    const preview = container.querySelector('p[title]')!
    expect(preview.textContent).toContain('Analyze the next sample')
    expect(preview.className).toContain('truncate')
    expect(preview.parentElement?.className).toContain('overflow-hidden')
    expect(container.textContent).toContain('Attachments: 1')

    click(container.querySelector('[aria-label="Edit queued message 1"]')!)
    click(container.querySelector('[aria-label="Remove queued message 1"]')!)
    click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Send now')
      )!
    )
    expect(actions.edit).toHaveBeenCalledWith('queued-a')
    expect(actions.remove).toHaveBeenCalledWith('queued-a')
    expect(actions.sendNow).toHaveBeenCalledWith('queued-a')
  })

  it('keeps the warning and removal without copying empty text for an attachment', () => {
    container = document.createElement('div')
    root = createRoot(container)
    act(() =>
      root.render(
        <ComposerMessageQueueContent
          expanded
          items={[
            {
              id: 'file',
              text: '',
              attachmentCount: 1,
              phase: 'error',
              error: { kind: 'delivery-unconfirmed' }
            }
          ]}
          announcement=""
          actions={{
            move: vi.fn(),
            moveTo: vi.fn(),
            remove: vi.fn(),
            edit: vi.fn(),
            sendNow: vi.fn()
          }}
        />
      )
    )
    expect(container.querySelector('[data-queue-error]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Copy message"]')).toBeNull()
    expect(container.querySelector('[aria-label="Remove queued message 1"]')).not.toBeNull()
  })

  it('briefly acknowledges each deferred Send now click and preserves the full announcement', () => {
    vi.useFakeTimers()
    container = document.createElement('div')
    root = createRoot(container)
    const actions = {
      move: vi.fn(),
      moveTo: vi.fn(),
      remove: vi.fn(),
      edit: vi.fn(),
      sendNow: vi.fn(async () => undefined)
    }
    const announcement = 'Queued message will send after the current run finishes.'
    const render = (deferredUntilIdle: boolean): void =>
      act(() =>
        root.render(
          <QueueHarness
            items={[
              {
                id: 'queued-a',
                text: 'Follow up',
                attachmentCount: 0,
                phase: 'queued',
                deferredUntilIdle
              }
            ]}
            announcement={deferredUntilIdle ? announcement : ''}
            actions={actions}
          />
        )
      )
    render(false)
    const trigger = container.querySelector('[data-testid="composer-queue-trigger"]')!
    click(trigger)
    const row = container.querySelector('[data-testid="composer-queue-item"]')!
    const send = row.querySelector<HTMLButtonElement>('[aria-label="Send now"]')!
    click(send)
    expect(row.textContent).not.toContain('Sends after this run')
    render(true)
    expect(row.textContent).toContain('Sends after this run')
    expect(row.textContent).not.toContain(announcement)
    expect(container.querySelector('[data-testid="composer"] [aria-live]')?.textContent).toBe(
      announcement
    )
    expect(send.disabled).toBe(false)
    act(() => {
      vi.advanceTimersByTime(2000)
    })
    click(send)
    act(() => {
      vi.advanceTimersByTime(1500)
    })
    expect(row.textContent).toContain('Sends after this run')
    act(() => {
      vi.advanceTimersByTime(1500)
    })
    expect(row.textContent).not.toContain('Sends after this run')
    expect(actions.sendNow).toHaveBeenCalledTimes(2)
    click(send)
    click(trigger)
    click(trigger)
    expect(container.querySelector('li')?.textContent).not.toContain('Sends after this run')
  })

  it('maps arrow keys on the drag handle to keyboard reordering', () => {
    container = document.createElement('div')
    root = createRoot(container)
    const move = vi.fn()
    act(() =>
      root.render(
        <QueueHarness
          items={[
            {
              id: 'queued-a',
              text: 'First',
              attachmentCount: 0,
              phase: 'queued'
            },
            {
              id: 'queued-b',
              text: 'Second',
              attachmentCount: 0,
              phase: 'queued'
            }
          ]}
          announcement=""
          actions={{
            move,
            moveTo: vi.fn(),
            remove: vi.fn(),
            edit: vi.fn(),
            sendNow: vi.fn(async () => undefined)
          }}
        />
      )
    )
    click(container.querySelector('[data-testid="composer-queue-trigger"]')!)
    const handle = container.querySelector('[aria-label="Reorder queued message 1"]')!
    act(() =>
      handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    )
    expect(move).toHaveBeenCalledWith('queued-a', 'down')
  })

  it('reorders with mouse and touch pointers after the movement threshold', () => {
    container = document.createElement('div')
    root = createRoot(container)
    const moveTo = vi.fn()
    act(() =>
      root.render(
        <QueueHarness
          items={[
            { id: 'queued-a', text: 'First', attachmentCount: 0, phase: 'queued' },
            { id: 'queued-b', text: 'Second', attachmentCount: 0, phase: 'queued' }
          ]}
          announcement=""
          actions={{
            move: vi.fn(),
            moveTo,
            remove: vi.fn(),
            edit: vi.fn(),
            sendNow: vi.fn(async () => undefined)
          }}
        />
      )
    )
    click(container.querySelector('[data-testid="composer-queue-trigger"]')!)
    const rows = Array.from(
      container.querySelectorAll<HTMLElement>('[data-testid="composer-queue-item"]')
    )
    vi.spyOn(rows[0], 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 30,
      left: 0,
      right: 300,
      width: 300,
      height: 30,
      x: 0,
      y: 0,
      toJSON: () => undefined
    })
    vi.spyOn(rows[1], 'getBoundingClientRect').mockReturnValue({
      top: 30,
      bottom: 60,
      left: 0,
      right: 300,
      width: 300,
      height: 30,
      x: 0,
      y: 30,
      toJSON: () => undefined
    })
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: vi.fn(() => rows[1])
    })
    const handle = rows[0].querySelector('button') as HTMLButtonElement
    handle.setPointerCapture = vi.fn()
    handle.hasPointerCapture = vi.fn(() => true)
    handle.releasePointerCapture = vi.fn()

    dispatchPointer(handle, 'pointerdown', 10, 'mouse')
    dispatchPointer(handle, 'pointermove', 50, 'mouse')
    expect(rows[0].className).toContain('opacity-25')
    expect(rows[1].style.transform).toBe('translateY(-30px)')
    dispatchPointer(handle, 'pointerup', 50, 'mouse')
    expect(moveTo).toHaveBeenCalledWith('queued-a', 'queued-b', 'after')
    expect(rows[1].style.transform).toBe('translateY(0px)')

    moveTo.mockClear()
    dispatchPointer(handle, 'pointerdown', 10, 'touch')
    dispatchPointer(handle, 'pointermove', 14, 'touch')
    expect(rows[0].className).not.toContain('opacity-25')
    expect(moveTo).not.toHaveBeenCalled()

    dispatchPointer(handle, 'pointermove', 50, 'touch')
    expect(rows[0].className).toContain('opacity-25')
    expect(rows[1].style.transform).toBe('translateY(-30px)')

    dispatchPointer(handle, 'pointerup', 50, 'touch')
    expect(moveTo).toHaveBeenCalledWith('queued-a', 'queued-b', 'after')
    expect(handle.releasePointerCapture).toHaveBeenCalledWith(1)
    expect(rows[1].style.transform).toBe('translateY(0px)')
  })
})
