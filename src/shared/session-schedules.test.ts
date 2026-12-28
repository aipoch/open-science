import { expect, it } from 'vitest'
import { scheduleTurnPromptText } from './session-schedules'

const turnRefHint = (ref: string): string =>
  `Supply this private turnRef in Schedule calls: ${ref}. For creation supply a stable requestId and reuse it for retries. Do not repeat the reference in replies.`

const wakeReminder = (scheduleId: string): string =>
  `This wake belongs to schedule ${scheduleId}. Report the result normally. One-time tasks complete automatically after a successful run; recurring tasks keep their schedule. Do not call close to mark this run complete. Use manage_current_schedule only to change the next run time or intentionally cancel future runs; close records the task as cancelled and does not stop this running turn.`

it('injects only the private turn ref for other frameworks and the wake reminder', () => {
  // open-science-agent carries the turn identity through trusted tool context and its Schedule tool
  // description already says the host supplies it, so a normal turn adds no text.
  expect(scheduleTurnPromptText({ frameworkId: 'open-science-agent', turnRef: 'turn-1' })).toBe('')

  // Other frameworks receive the private turn ref and the stable creation key inline.
  expect(scheduleTurnPromptText({ frameworkId: 'opencode', turnRef: 'turn-1' })).toBe(
    `\n\n${turnRefHint('turn-1')}`
  )

  // The scheduled-wake reminder names the current task and its completion/cancellation rules.
  expect(
    scheduleTurnPromptText({
      frameworkId: 'opencode',
      turnRef: 'turn-1',
      scheduled: { scheduleId: 'sched-1' }
    })
  ).toBe(`\n\n${turnRefHint('turn-1')} ${wakeReminder('sched-1')}`)
  expect(
    scheduleTurnPromptText({
      frameworkId: 'open-science-agent',
      turnRef: 'turn-1',
      scheduled: { scheduleId: 'sched-1' }
    })
  ).toBe(`\n\n${wakeReminder('sched-1')}`)
})

it('does not duplicate Schedule usage instructions that the tool descriptions already carry', () => {
  for (const input of [
    { frameworkId: 'open-science-agent', turnRef: 'turn-1' },
    { frameworkId: 'opencode', turnRef: 'turn-1' },
    { frameworkId: 'open-science-agent', turnRef: 'turn-1', scheduled: { scheduleId: 'sched-1' } },
    { frameworkId: 'opencode', turnRef: 'turn-1', scheduled: { scheduleId: 'sched-1' } }
  ] as const) {
    const text = scheduleTurnPromptText(input)
    expect(text).not.toContain('Use Schedule tools when requested')
    expect(text).not.toContain('Do not wrap arguments in draft or action')
    expect(text).not.toContain('use script only for explicitly requested code')
    expect(text).not.toContain('The host supplies the turn identity and creation request ID')
  }
})
