// @vitest-environment jsdom
import { ApplicationCommandError } from '../../../../../shared/application-command-contract'
import { undo } from '@codemirror/commands'
import * as sourceLoader from '@/components/source-editor/source-loader'
import { changeNote, noteText, noteView } from '@/components/source-editor/test-helpers'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { formatScheduleLocalDateTime } from '../../../../../shared/schedule-time'
import type { ScheduleEditRequest, ScheduleView } from '../../../../../shared/session-schedules'
import { ScheduleDialog } from './ScheduleDialog'
let mockSessions: Array<{
  id: string
  projectId: string
  title: string
  number?: number
  updatedAt: number
  packageOrigin?: unknown
  isPending?: boolean
  archivedAt?: number
}> = []
let mockSelectedSessionId: string | undefined

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } })
}))
vi.mock('@/stores/session-store', () => ({
  useSessionStore: (
    select: (state: { sessions: typeof mockSessions; selectedSessionId?: string }) => unknown
  ) => select({ sessions: mockSessions, selectedSessionId: mockSelectedSessionId })
}))
afterEach(() => {
  cleanup()
  mockSessions = []
  mockSelectedSessionId = undefined
})
it('keeps the draft CAS baseline through live updates until explicit review', async () => {
  const original = Object.getOwnPropertyDescriptor(window, 'api')
  const task: ScheduleView = {
    id: 'job',
    revision: 1,
    target: { projectId: 'p', sessionId: null, agentFrameId: null, messageBranchId: null },
    originPromptId: null,
    pausedAt: null,
    finishedAt: null,
    pauseReason: null,
    nextDueAt: Date.now() + 86400000,
    draft: {
      name: 'Original',
      rule: { kind: 'daily', time: '09:00', timeZone: 'UTC' },
      action: { kind: 'send_session_message', message: 'Original instructions' }
    }
  }
  const latest: ScheduleView = {
    ...task,
    revision: 2,
    draft: {
      ...task.draft,
      rule: { kind: 'daily', time: '10:30', timeZone: 'UTC' },
      action: { kind: 'send_session_message', message: 'New remote instructions' }
    }
  }
  const edit = vi.fn(async (request: ScheduleEditRequest) => {
    if (request.expectedRevision !== latest.revision) throw new Error('Conflict')
    return latest
  })
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { schedules: { edit, get: async () => latest } }
  })
  try {
    const props = { projectId: 'p', onSaved: vi.fn(), onClose: vi.fn() }
    const view = render(<ScheduleDialog {...props} task={task} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'My title' }
    })
    view.rerender(<ScheduleDialog {...props} task={latest} />)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText('This task changed while you were editing.')
    expect(edit.mock.calls[0][0].expectedRevision).toBe(1)
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveProperty('value', 'My title')
    expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByRole('button', { name: 'Review my changes' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(edit).toHaveBeenCalledTimes(2))
    expect(edit.mock.calls[1][0]).toMatchObject({
      expectedRevision: 2,
      change: {
        draft: {
          name: 'My title',
          rule: { time: '10:30' },
          action: { message: 'New remote instructions' }
        }
      }
    })
    expect(props.onSaved).toHaveBeenCalledTimes(1)
  } finally {
    cleanup()
    if (original) Object.defineProperty(window, 'api', original)
    else Reflect.deleteProperty(window, 'api')
  }
})

it('shows a stored date offset rather than the computers current seasonal offset', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-14T00:00:00Z'))
  try {
    render(
      <ScheduleDialog
        projectId="p"
        onClose={() => {}}
        onSaved={() => {}}
        task={{
          id: 'past',
          revision: 1,
          target: { projectId: 'p', sessionId: null, agentFrameId: null, messageBranchId: null },
          originPromptId: null,
          pausedAt: 1,
          finishedAt: null,
          pauseReason: null,
          nextDueAt: null,
          draft: {
            name: 'Past run',
            action: { kind: 'send_session_message', message: 'Check' },
            rule: {
              kind: 'once',
              at: Date.parse('2026-07-01T00:00:00Z'),
              timeZone: 'Australia/Sydney'
            }
          }
        }}
      />
    )
    expect(screen.getByLabelText('Time zone').textContent).toBe('GMT+10')
  } finally {
    cleanup()
    vi.useRealTimers()
  }
})

it.each(['live', 'rejected'] as const)(
  'preserves edits when admission becomes pending through %s state',
  async (source) => {
    const original = Object.getOwnPropertyDescriptor(window, 'api')
    const task: ScheduleView = {
      id: 'pending',
      revision: 1,
      target: { projectId: 'p', sessionId: null, agentFrameId: null, messageBranchId: null },
      originPromptId: null,
      pausedAt: null,
      finishedAt: null,
      pauseReason: null,
      nextDueAt: Date.now() + 86400000,
      draft: {
        name: 'Review',
        rule: { kind: 'daily', time: '09:00', timeZone: 'UTC' },
        action: { kind: 'send_session_message', message: 'Original instructions' }
      }
    }
    const pending: ScheduleView = {
      ...task,
      currentRun: {
        status: 'dispatching',
        scheduledAt: Date.now(),
        reason: null,
        runSessionId: null,
        scriptRunId: null
      }
    }
    const reason =
      'This task is waiting to run. Its instructions and schedule cannot be changed yet.'
    const edit = vi.fn(async (request: ScheduleEditRequest) => {
      if (
        request.change.kind === 'edit' &&
        request.change.draft.action.kind === 'send_session_message' &&
        request.change.draft.action.message !== 'Original instructions'
      )
        throw new ApplicationCommandError('schedule-pending', reason)
      return pending
    })
    Object.defineProperty(window, 'api', { configurable: true, value: { schedules: { edit } } })
    try {
      const props = { projectId: 'p', onSaved: vi.fn(), onClose: vi.fn() }
      const view = render(<ScheduleDialog {...props} task={task} />)
      fireEvent.change(screen.getByRole('textbox', { name: 'Instructions' }), {
        target: { value: 'My draft' }
      })
      if (source === 'live') view.rerender(<ScheduleDialog {...props} task={pending} />)
      else fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await screen.findByText(reason)
      expect(screen.getByRole('textbox', { name: 'Instructions' })).toHaveProperty(
        'value',
        'My draft'
      )
      expect(screen.getByRole('textbox', { name: 'Instructions' }).matches(':disabled')).toBe(true)
      expect(screen.getByRole('combobox', { name: 'Repeat' }).matches(':disabled')).toBe(true)
      expect(screen.getByRole('button', { name: 'Save' }).matches(':disabled')).toBe(true)
      expect(props.onSaved).not.toHaveBeenCalled()
      view.rerender(<ScheduleDialog {...props} task={pending} />)
      fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
      expect(screen.getByRole('textbox', { name: 'Instructions' })).toHaveProperty(
        'value',
        'Original instructions'
      )
      expect(screen.getByRole('button', { name: 'Pause' }).matches(':disabled')).toBe(false)
      fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
        target: { value: 'Renamed' }
      })
      expect(screen.getByRole('button', { name: 'Save' }).matches(':disabled')).toBe(false)
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(props.onSaved).toHaveBeenCalledTimes(1))
      expect(edit).toHaveBeenLastCalledWith(
        expect.objectContaining({
          expectedRevision: 1,
          change: {
            kind: 'edit',
            draft: { ...task.draft, name: 'Renamed', permissionProfile: 'ask' }
          }
        })
      )
    } finally {
      cleanup()
      if (original) Object.defineProperty(window, 'api', original)
      else Reflect.deleteProperty(window, 'api')
    }
  }
)

it('uses the committed cursor until the rule changes, including live claims', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-14T08:00:00Z'))
  try {
    const task: ScheduleView = {
      id: 'cursor',
      revision: 1,
      target: { projectId: 'p', sessionId: null, agentFrameId: null, messageBranchId: null },
      originPromptId: null,
      pausedAt: null,
      finishedAt: null,
      pauseReason: null,
      nextDueAt: Date.parse('2026-11-14T08:15:00Z'),
      draft: {
        name: 'Check',
        rule: { timeZone: 'UTC', time: '09:00', kind: 'daily' },
        action: { kind: 'send_session_message', message: 'Check' }
      }
    }
    const props = { projectId: 'p', onClose: vi.fn(), onSaved: vi.fn() }
    const rendered = render(<ScheduleDialog {...props} task={task} />)
    expect(screen.getByText('Next run').parentElement?.textContent).toContain('8:15 AM')
    const time = screen.getByLabelText('Time', { selector: 'input' })
    fireEvent.change(time, { target: { value: '10:00' } })
    expect(screen.getByText('Next run').parentElement?.textContent).toContain('10:00 AM')
    fireEvent.change(time, { target: { value: '09:00' } })
    expect(screen.getByText('Next run').parentElement?.textContent).toContain('8:15 AM')
    rendered.rerender(<ScheduleDialog {...props} task={{ ...task, nextDueAt: null }} />)
    expect(screen.queryByText('Next run')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('saves a name-only edit while the final dated run waits for admission', async () => {
  const original = Object.getOwnPropertyDescriptor(window, 'api')
  const task: ScheduleView = {
    id: 'last-dated',
    revision: 1,
    target: { projectId: 'p', sessionId: null, agentFrameId: null, messageBranchId: null },
    originPromptId: null,
    pausedAt: null,
    finishedAt: null,
    pauseReason: null,
    nextDueAt: null,
    currentRun: {
      status: 'dispatching',
      scheduledAt: Date.parse('2026-11-14T09:00:00Z'),
      reason: null,
      runSessionId: null,
      scriptRunId: null
    },
    draft: {
      name: 'Original',
      endAt: Date.parse('2026-11-14T09:30:00Z'),
      rule: { kind: 'daily', time: '09:00', timeZone: 'UTC' },
      action: { kind: 'send_session_message', message: 'Check' }
    }
  }
  const edit = vi.fn().mockResolvedValue(task)
  Object.defineProperty(window, 'api', { configurable: true, value: { schedules: { edit } } })
  try {
    const onSaved = vi.fn()
    render(<ScheduleDialog projectId="p" task={task} onClose={() => {}} onSaved={onSaved} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'Renamed' }
    })
    expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
    expect(edit).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedRevision: 1,
        change: {
          kind: 'edit',
          draft: { ...task.draft, name: 'Renamed', permissionProfile: 'ask' }
        }
      })
    )
  } finally {
    if (original) Object.defineProperty(window, 'api', original)
    else Reflect.deleteProperty(window, 'api')
  }
})

it('mounts the time picker inside the dialog scroll boundary and keeps wheel scrolling enabled', async () => {
  const task: ScheduleView = {
    id: 'scroll-picker',
    revision: 1,
    target: { projectId: 'p', sessionId: null, agentFrameId: null, messageBranchId: null },
    originPromptId: null,
    pausedAt: null,
    finishedAt: null,
    pauseReason: null,
    nextDueAt: Date.now() + 86400000,
    draft: {
      name: 'Scroll test',
      rule: { kind: 'daily', time: '09:00', timeZone: 'UTC' },
      action: { kind: 'send_session_message', message: 'Check' }
    }
  }
  render(<ScheduleDialog projectId="p" task={task} onClose={() => {}} onSaved={() => {}} />)
  const editor = screen.getByRole('dialog', { name: 'Edit task' })
  fireEvent.click(screen.getByRole('button', { name: 'Choose time' }))
  const picker = await screen.findByRole('dialog', { name: 'Choose time' })
  expect(editor.contains(picker)).toBe(true)

  const hours = screen.getByRole('radiogroup', { name: 'Hours' })
  hours.style.overflowY = 'auto'
  Object.defineProperties(hours, {
    scrollHeight: { configurable: true, value: 800 },
    clientHeight: { configurable: true, value: 176 },
    scrollTop: { configurable: true, writable: true, value: 100 }
  })

  const hourOption = hours.querySelector('[role="radio"]')!
  const insideWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 })
  hourOption.dispatchEvent(insideWheel)
  expect(insideWheel.defaultPrevented).toBe(false)

  const outsideWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 })
  document.body.dispatchEvent(outsideWheel)
  expect(outsideWheel.defaultPrevented).toBe(true)
})

it('preserves user scroll position in time picker columns across hour selection and rerenders', async () => {
  const task: ScheduleView = {
    id: 'preserve-scroll',
    revision: 1,
    target: { projectId: 'p', sessionId: null, agentFrameId: null, messageBranchId: null },
    originPromptId: null,
    pausedAt: null,
    finishedAt: null,
    pauseReason: null,
    nextDueAt: Date.now() + 86400000,
    draft: {
      name: 'Scroll preserve',
      rule: { kind: 'daily', time: '09:00', timeZone: 'UTC' },
      action: { kind: 'send_session_message', message: 'Check' }
    }
  }
  const props = { projectId: 'p', onClose: () => {}, onSaved: () => {} }
  const view = render(<ScheduleDialog {...props} task={task} />)
  fireEvent.click(screen.getByRole('button', { name: 'Choose time' }))
  await screen.findByRole('dialog', { name: 'Choose time' })

  const hours = screen.getByRole('radiogroup', { name: 'Hours' })
  const minutes = screen.getByRole('radiogroup', { name: 'Minutes' })
  minutes.scrollTop = 180

  const hour14 = Array.from(hours.querySelectorAll<HTMLElement>('[role="radio"]')).find(
    (item) => item.textContent === '14'
  )!
  fireEvent.click(hour14)
  expect(minutes.scrollTop).toBe(180)
  expect(screen.getByLabelText('Time', { selector: 'input' })).toHaveProperty('value', '14:00')

  const minute35 = Array.from(minutes.querySelectorAll<HTMLElement>('[role="radio"]')).find(
    (item) => item.textContent === '35'
  )!
  fireEvent.focus(minute35)
  fireEvent.click(minute35)
  expect(screen.getByLabelText('Time', { selector: 'input' })).toHaveProperty('value', '14:35')

  const editor = screen.getByRole('dialog', { name: 'Edit task' })
  expect(editor.className).not.toContain('-translate-x-1/2')
  expect(editor.className).not.toContain('-translate-y-1/2')

  view.rerender(<ScheduleDialog {...props} task={{ ...task, nextDueAt: task.nextDueAt! + 1000 }} />)
  expect(minutes.scrollTop).toBe(180)
})

it('creates a task with an example, weekly day toggle, target conversation picker, and discard prompt', async () => {
  const original = Object.getOwnPropertyDescriptor(window, 'api')
  mockSessions = [
    {
      id: 'sess-1',
      projectId: 'p',
      title: 'Weekly Review Session',
      number: 12,
      updatedAt: Date.now()
    }
  ]
  mockSelectedSessionId = 'sess-1'
  const loadOne = vi.fn().mockResolvedValue({
    conversationGraph: {
      activeFrameId: 'frame-1',
      frames: [{ id: 'frame-1', activeBranchId: 'branch-1' }]
    }
  })
  const create = vi.fn().mockResolvedValue({
    id: 'created-1',
    revision: 1,
    target: {
      projectId: 'p',
      sessionId: 'sess-1',
      agentFrameId: 'frame-1',
      messageBranchId: 'branch-1'
    },
    originPromptId: null,
    pausedAt: null,
    finishedAt: null,
    pauseReason: null,
    nextDueAt: Date.now() + 86400000,
    draft: {
      name: 'Review this week’s literature',
      rule: { kind: 'weekly', weekdays: [1, 5], time: '16:00', timeZone: 'UTC' },
      action: { kind: 'send_session_message', message: 'Check' }
    }
  })
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { sessions: { loadOne }, schedules: { create } }
  })
  try {
    const onClose = vi.fn()
    const onSaved = vi.fn()
    render(
      <ScheduleDialog
        projectId="p"
        initialSessionId="sess-1"
        task={null}
        onClose={onClose}
        onSaved={onSaved}
      />
    )
    const editor = screen.getByRole('dialog', { name: 'Schedule a task' })
    fireEvent.click(screen.getByText('Start from an example'))
    fireEvent.click(screen.getByRole('button', { name: /Review this week’s literature/ }))

    const monday = screen.getAllByRole('checkbox')[1]
    fireEvent.click(monday)

    const targetTrigger = screen.getByRole('combobox', { name: 'Target conversation' })
    fireEvent.click(targetTrigger)
    const listbox = await screen.findByRole('listbox', { name: 'Conversations' })
    expect(editor.contains(listbox)).toBe(true)

    listbox.style.overflowY = 'auto'
    Object.defineProperties(listbox, {
      scrollHeight: { configurable: true, value: 600 },
      clientHeight: { configurable: true, value: 160 },
      scrollTop: { configurable: true, writable: true, value: 40 }
    })
    const convWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 60 })
    listbox.dispatchEvent(convWheel)
    expect(convWheel.defaultPrevented).toBe(false)

    fireEvent.click(screen.getByRole('option', { name: /Weekly Review Session/ }))
    await waitFor(() =>
      expect(loadOne).toHaveBeenCalledWith({ projectId: 'p', sessionId: 'sess-1' })
    )

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await screen.findByRole('alertdialog')
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(create).toHaveBeenCalledOnce())
    expect(onSaved).toHaveBeenCalledOnce()

    render(
      <ScheduleDialog
        projectId="p"
        initialDraft={{
          name: 'Draft to discard',
          rule: { kind: 'daily', time: '09:00', timeZone: 'UTC' },
          action: { kind: 'send_session_message', message: 'Check' }
        }}
        task={null}
        onClose={onClose}
        onSaved={() => {}}
      />
    )
    const discardButtons = screen.getAllByRole('button', { name: 'Cancel' })
    fireEvent.change(screen.getAllByRole('textbox', { name: 'Name' }).at(-1)!, {
      target: { value: 'Edited' }
    })
    fireEvent.click(discardButtons.at(-1)!)
    await screen.findByRole('alertdialog')
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
    expect(onClose).toHaveBeenCalledOnce()
  } finally {
    if (original) Object.defineProperty(window, 'api', original)
    else Reflect.deleteProperty(window, 'api')
  }
})

it('pauses an active task and renders finished tasks as read-only', async () => {
  const original = Object.getOwnPropertyDescriptor(window, 'api')
  const task: ScheduleView = {
    id: 'pause-job',
    revision: 1,
    target: { projectId: 'p', sessionId: null, agentFrameId: null, messageBranchId: null },
    originPromptId: null,
    pausedAt: null,
    finishedAt: null,
    pauseReason: null,
    nextDueAt: Date.now() + 86400000,
    draft: {
      name: 'Daily check',
      rule: { kind: 'daily', time: '09:00', timeZone: 'UTC' },
      action: { kind: 'send_session_message', message: 'Check status' }
    }
  }
  const pausedTask: ScheduleView = { ...task, revision: 2, pausedAt: Date.now() }
  const edit = vi.fn().mockResolvedValue(pausedTask)
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { schedules: { edit } }
  })
  try {
    const onSaved = vi.fn()
    render(<ScheduleDialog projectId="p" task={task} onClose={() => {}} onSaved={onSaved} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(pausedTask))
    expect(edit).toHaveBeenCalledWith(
      expect.objectContaining({
        scheduleId: 'pause-job',
        expectedRevision: 1,
        change: { kind: 'pause' }
      })
    )

    cleanup()
    render(
      <ScheduleDialog
        projectId="p"
        task={{ ...task, finishedAt: Date.now(), finishReason: 'completed' }}
        onClose={() => {}}
        onSaved={onSaved}
      />
    )
    expect(screen.getByText('Completed')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  } finally {
    if (original) Object.defineProperty(window, 'api', original)
    else Reflect.deleteProperty(window, 'api')
  }
})

it('bounds datetime-local inputs, supports calendar-and-time picker, and rejects abnormal values', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.setSystemTime(new Date('2026-12-09T06:00:00Z'))
  try {
    render(<ScheduleDialog projectId="p" task={null} onClose={() => {}} onSaved={() => {}} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Instructions' }), {
      target: { value: 'Check progress' }
    })

    // End time in Advanced
    fireEvent.click(screen.getByText('Advanced'))
    const endCondition = screen.getByRole('combobox', { name: 'End condition' })
    fireEvent.click(endCondition)
    fireEvent.click(screen.getByRole('option', { name: 'End time' }))
    await waitFor(() => expect(endCondition.getAttribute('aria-expanded')).toBe('false'))
    const expectedMin = formatScheduleLocalDateTime(
      0,
      Intl.DateTimeFormat().resolvedOptions().timeZone
    )
    const endInput = screen.getByLabelText('End time', {
      selector: 'input'
    }) as HTMLInputElement
    expect(endInput.min).toBe(expectedMin)
    expect(endInput.max).toBe('9999-12-31T23:59')

    // Abnormal 6-digit year value shows error on blur and disables Create
    fireEvent.change(endInput, { target: { value: '202612-12-01T09:00' } })
    fireEvent.blur(endInput)
    expect(screen.getByText('Choose a valid date and time.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Create' })).toHaveProperty('disabled', true)

    // Open Choose date and time popover inside dialog, navigate month, pick day & time
    const editor = screen.getByRole('dialog', { name: 'Schedule a task' })
    fireEvent.click(screen.getByRole('button', { name: 'Choose date and time' }))
    const picker = await screen.findByRole('dialog', { name: 'Choose date and time' })
    expect(editor.contains(picker)).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Next month' }))
    fireEvent.click(screen.getByRole('button', { name: '2027-01-15' }))
    const hours = screen.getByRole('radiogroup', { name: 'Hours' })
    const hour14 = Array.from(hours.querySelectorAll<HTMLElement>('[role="radio"]')).find(
      (item) => item.textContent === '14'
    )!
    fireEvent.click(hour14)
    expect(endInput.value).toMatch(/^2027-01-15T14:/)
    expect(screen.queryByText('Choose a valid date and time.')).toBeNull()

    // Wheel scrolling inside time column is not prevented
    hours.style.overflowY = 'auto'
    Object.defineProperties(hours, {
      scrollHeight: { configurable: true, value: 800 },
      clientHeight: { configurable: true, value: 176 },
      scrollTop: { configurable: true, writable: true, value: 100 }
    })
    const hourOption = hours.querySelector('[role="radio"]')!
    const insideWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 })
    hourOption.dispatchEvent(insideWheel)
    expect(insideWheel.defaultPrevented).toBe(false)

    // Switch Repeat to Fixed interval and clear Minutes (no NaN warning, shows validation error)
    const repeat = screen.getByRole('combobox', { name: 'Repeat' })
    fireEvent.click(repeat)
    fireEvent.click(screen.getByRole('option', { name: 'Fixed interval' }))
    const startInput = screen.getByLabelText('Start time', {
      selector: 'input'
    }) as HTMLInputElement
    expect(startInput.min).toBe(expectedMin)
    expect(startInput.max).toBe('9999-12-31T23:59')

    const minutesInput = screen.getByLabelText('Minutes', { selector: 'input' }) as HTMLInputElement
    fireEvent.change(minutesInput, { target: { value: '' } })
    fireEvent.blur(minutesInput)
    expect(minutesInput.value).toBe('')
    expect(screen.getByText('Enter whole minutes between 1 and 525600.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Create' })).toHaveProperty('disabled', true)
  } finally {
    vi.useRealTimers()
  }
})

it('preserves valid persisted epoch-0 negative-offset anchors and far-future end times', async () => {
  const epochTask: ScheduleView = {
    id: 'epoch-la',
    revision: 1,
    target: { projectId: 'p', sessionId: null, agentFrameId: null, messageBranchId: null },
    originPromptId: null,
    pausedAt: null,
    finishedAt: null,
    pauseReason: null,
    nextDueAt: Date.now() + 60_000,
    draft: {
      name: 'Epoch anchor',
      rule: { kind: 'interval', anchor: 0, minutes: 30, timeZone: 'America/Los_Angeles' },
      action: { kind: 'send_session_message', message: 'Check' }
    }
  }
  render(<ScheduleDialog projectId="p" task={epochTask} onClose={() => {}} onSaved={() => {}} />)
  const startInput = screen.getByLabelText('Start time', {
    selector: 'input'
  }) as HTMLInputElement
  expect(startInput.min).toBe('1969-12-31T16:00')
  expect(startInput.value).toBe('1969-12-31T16:00')
  fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
    target: { value: 'Epoch anchor renamed' }
  })
  expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false)

  cleanup()
  const farFutureTask: ScheduleView = {
    id: 'far-future',
    revision: 1,
    target: { projectId: 'p', sessionId: null, agentFrameId: null, messageBranchId: null },
    originPromptId: null,
    pausedAt: null,
    finishedAt: null,
    pauseReason: null,
    nextDueAt: Date.now() + 60_000,
    draft: {
      name: 'Far future',
      endAt: Date.UTC(12000, 0, 1, 0, 0),
      rule: { kind: 'daily', time: '09:00', timeZone: 'UTC' },
      action: { kind: 'send_session_message', message: 'Check' }
    }
  }
  render(
    <ScheduleDialog projectId="p" task={farFutureTask} onClose={() => {}} onSaved={() => {}} />
  )
  fireEvent.click(screen.getByText('Advanced'))
  expect(screen.getByRole('button', { name: 'Choose date and time' })).toHaveProperty(
    'disabled',
    true
  )
  fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
    target: { value: 'Far future renamed' }
  })
  expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false)

  cleanup()
  const positiveEpochTask: ScheduleView = {
    id: 'epoch-shanghai',
    revision: 1,
    target: { projectId: 'p', sessionId: null, agentFrameId: null, messageBranchId: null },
    originPromptId: null,
    pausedAt: null,
    finishedAt: null,
    pauseReason: null,
    nextDueAt: Date.now() + 60_000,
    draft: {
      name: 'Epoch Shanghai',
      rule: { kind: 'interval', anchor: 0, minutes: 30, timeZone: 'Asia/Shanghai' },
      action: { kind: 'send_session_message', message: 'Check' }
    }
  }
  render(
    <ScheduleDialog projectId="p" task={positiveEpochTask} onClose={() => {}} onSaved={() => {}} />
  )
  fireEvent.click(screen.getByRole('button', { name: 'Choose date and time' }))
  await screen.findByRole('dialog', { name: 'Choose date and time' })
  const hours = screen.getByRole('radiogroup', { name: 'Hours' })
  const hour00 = Array.from(hours.querySelectorAll<HTMLElement>('[role="radio"]')).find(
    (item) => item.textContent === '00'
  )!
  expect(hour00.hasAttribute('disabled')).toBe(true)
})

it.each([false, true])('preserves scheduled source with finished=%s', async (finished) => {
  const task: ScheduleView = {
    id: 'job',
    revision: 1,
    target: { projectId: 'p', sessionId: 's', agentFrameId: 'f', messageBranchId: 'b' },
    originPromptId: null,
    pausedAt: null,
    finishedAt: finished ? Date.now() : null,
    pauseReason: null,
    nextDueAt: Date.now() + 86400000,
    draft: {
      name: 'Task',
      rule: { kind: 'daily', time: '09:00', timeZone: 'UTC' },
      action: { kind: 'run_script', language: 'python', code: 'print(42)\n' }
    }
  }
  render(<ScheduleDialog projectId="p" task={task} onSaved={vi.fn()} onClose={vi.fn()} />)
  if (finished) fireEvent.click(screen.getByText('Script'))
  const script = await screen.findByRole('textbox', { name: 'Script' })
  expect(script.getAttribute('aria-readonly')).toBe(String(finished))
  expect(noteText(script)).toBe('print(42)\n')
})

const scriptTask = (): ScheduleView => ({
  id: 'crlf-job',
  revision: 1,
  target: { projectId: 'p', sessionId: 's', agentFrameId: 'f', messageBranchId: 'b' },
  originPromptId: null,
  pausedAt: null,
  finishedAt: null,
  pauseReason: null,
  nextDueAt: Date.now() + 86400000,
  draft: {
    name: 'CRLF Task',
    rule: { kind: 'daily', time: '09:00', timeZone: 'UTC' },
    action: { kind: 'run_script', language: 'python', code: 'x = 1\r\ny = 2\r\n' }
  }
})

it('validates a blank script on blur even when the editor cannot load', async () => {
  const loaded = vi.spyOn(sourceLoader, 'loaded', 'get').mockReturnValue(undefined)
  const preload = vi
    .spyOn(sourceLoader, 'preloadSourceEditor')
    .mockRejectedValue(new Error('offline'))
  try {
    render(<ScheduleDialog projectId="p" task={scriptTask()} onSaved={vi.fn()} onClose={vi.fn()} />)
    await screen.findByRole('button', { name: 'Retry' })
    const script = screen.getByRole('textbox', { name: 'Script' })
    fireEvent.change(script, { target: { value: '' } })
    fireEvent.blur(script)
    expect(script.getAttribute('aria-invalid')).toBe('true')
    expect(
      document.getElementById(script.getAttribute('aria-describedby')!)?.textContent
    ).toBeTruthy()
    fireEvent.change(script, { target: { value: 'print(42)' } })
    expect(script.getAttribute('aria-invalid')).toBe('false')
  } finally {
    loaded.mockRestore()
    preload.mockRestore()
  }
})

it('normalizes CRLF scripts so undo clears dirty state after an invalid edit', async () => {
  const onClose = vi.fn()
  render(<ScheduleDialog projectId="p" task={scriptTask()} onSaved={vi.fn()} onClose={onClose} />)
  const script = await screen.findByRole('textbox', { name: 'Script' })
  expect(noteText(script)).toBe('x = 1\ny = 2\n')

  // Clear script and blur to trigger validation -> destructive border on SourceSurface wrapper.
  act(() => changeNote(script, ''))
  fireEvent.blur(script)
  await waitFor(() =>
    expect(script.closest('.source-editor')?.className).toContain('border-destructive')
  )

  // Restoring LF-normalized content resets dirty state so Cancel closes immediately.
  act(() => {
    undo(noteView(script))
  })
  expect(noteText(script)).toBe('x = 1\ny = 2\n')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(onClose).toHaveBeenCalledTimes(1)
})
