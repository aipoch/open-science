import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatMessage, ToolActivity } from '@/stores/session-store-contract'
import type { JobSummary } from '../../../../shared/compute'
import type { NotebookRunRecord } from '../../../../shared/notebook'
import type { WorkspaceConversationTimelineItem } from './workspace-conversation-timeline'
import { registerWindowFindParticipant, resolveWindowFindMatches } from './workspace-window-find'

const createMessage = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 'message-1',
  role: 'agent',
  content: 'Message body',
  status: 'complete',
  eventIds: [],
  createdAt: 1,
  updatedAt: 1,
  ...overrides
})

const createActivity = (overrides: Partial<ToolActivity> = {}): ToolActivity => ({
  id: 'activity-1',
  kind: 'tool',
  title: 'Run shell command',
  status: 'completed',
  eventIds: ['event-1'],
  sortIndex: 0,
  createdAt: 1,
  updatedAt: 1,
  ...overrides
})

describe('resolveWindowFindMatches', () => {
  it('returns empty match sets when query is empty', () => {
    const timeline: WorkspaceConversationTimelineItem[] = [
      {
        id: 'group-1',
        type: 'activity-group',
        title: 'Shell commands',
        createdAt: 1,
        sortIndex: 0,
        activities: [createActivity({ rawOutput: 'Needle output' })]
      },
      {
        id: 'msg-1',
        type: 'message',
        createdAt: 2,
        sortIndex: 1,
        message: createMessage({ id: 'msg-1', content: 'Needle message' })
      }
    ]
    const turnProcesses = new Map([['msg-1', { promptMessageId: 'prompt-1' }]])

    const result = resolveWindowFindMatches({
      query: '',
      fullConversationItems: timeline,
      turnProcesses
    })

    expect(result.matchedActivityGroupIds.size).toBe(0)
    expect(result.matchedActivityIds.size).toBe(0)
    expect(result.matchedTurnPromptIds.size).toBe(0)
  })

  it('expands only matching activity groups across title, input, output, terminal, notebook, and job fields', () => {
    const notebookRun: NotebookRunRecord = {
      runId: 'run-42',
      cellId: 'cell-1',
      source: 'agent',
      kernelKind: 'python',
      script: 'print("alpha")',
      status: 'completed',
      startedAt: 1,
      text: { stdout: 'NotebookStdoutMarker', stderr: '', traceback: '', plain: [] },
      outputs: [],
      workingFiles: []
    }
    const job: JobSummary = {
      job_id: 'job-99',
      provider_id: 'slurm',
      display_name: 'RemoteClusterRun',
      shape: 'gpu',
      session_id: 'session-1',
      status: 'success',
      intent: 'train',
      created_at: 1,
      started_at: undefined,
      finished_at: undefined,
      exit_code: undefined,
      error_code: undefined,
      remote_workdir: undefined,
      stdout_tail: undefined,
      stderr_tail: undefined,
      notified_at: undefined,
      notification_consumed_at: undefined
    }
    const timeline: WorkspaceConversationTimelineItem[] = [
      {
        id: 'group-title',
        type: 'activity-group',
        title: 'Inspect files',
        createdAt: 1,
        sortIndex: 0,
        activities: [
          createActivity({
            id: 'a1',
            providerToolName: 'Read config.json',
            title: 'Read config.json'
          })
        ]
      },
      {
        id: 'group-terminal',
        type: 'activity-group',
        title: 'Run tests',
        createdAt: 2,
        sortIndex: 1,
        activities: [createActivity({ id: 'a2', terminalOutput: 'AssertionError: expected 42' })]
      },
      {
        id: 'group-notebook',
        type: 'activity-group',
        title: 'Notebook',
        createdAt: 3,
        sortIndex: 2,
        activities: [
          createActivity({
            id: 'a3',
            providerToolName: 'mcp__open-science-notebook__notebook_execute',
            rawOutput: { runId: 'run-42' }
          })
        ]
      },
      {
        id: 'group-job',
        type: 'activity-group',
        title: 'Remote job',
        createdAt: 4,
        sortIndex: 3,
        activities: [
          createActivity({
            id: 'a4',
            rawOutput: { result: JSON.stringify({ job_id: 'job-99' }) }
          })
        ]
      },
      {
        id: 'group-unrelated',
        type: 'activity-group',
        title: 'Unrelated group',
        createdAt: 5,
        sortIndex: 4,
        activities: [
          createActivity({
            id: 'a5',
            rawInput: { command: 'ls -la' },
            toolContent: [
              {
                type: 'content',
                content: { type: 'image', data: 'A'.repeat(400), mimeType: 'image/png' }
              }
            ]
          })
        ]
      }
    ]

    const configMatch = resolveWindowFindMatches({
      query: 'CONFIG.JSON',
      fullConversationItems: timeline,
      turnProcesses: new Map()
    })
    expect(configMatch.matchedActivityGroupIds).toEqual(new Set(['group-title']))
    expect(configMatch.matchedActivityIds).toEqual(new Set(['a1']))

    const terminalMatch = resolveWindowFindMatches({
      query: 'assertionerror',
      fullConversationItems: timeline,
      turnProcesses: new Map()
    })
    expect(terminalMatch.matchedActivityGroupIds).toEqual(new Set(['group-terminal']))
    expect(terminalMatch.matchedActivityIds).toEqual(new Set(['a2']))

    const notebookMatch = resolveWindowFindMatches({
      query: 'notebookstdoutmarker',
      fullConversationItems: timeline,
      turnProcesses: new Map(),
      notebookRunsById: new Map([['run-42', notebookRun]])
    })
    expect(notebookMatch.matchedActivityGroupIds).toEqual(new Set(['group-notebook']))
    expect(notebookMatch.matchedActivityIds).toEqual(new Set(['a3']))

    const jobMatch = resolveWindowFindMatches({
      query: 'remoteclusterrun',
      fullConversationItems: timeline,
      turnProcesses: new Map(),
      jobsByActivityId: new Map([['job-99', job]])
    })
    expect(jobMatch.matchedActivityGroupIds).toEqual(new Set(['group-job']))
    expect(jobMatch.matchedActivityIds).toEqual(new Set(['a4']))

    // Does not expand a group or row when only its visible group header title matches, or for base64 image payloads.
    const titleOnlyMatch = resolveWindowFindMatches({
      query: 'Unrelated group',
      fullConversationItems: timeline,
      turnProcesses: new Map()
    })
    expect(titleOnlyMatch.matchedActivityGroupIds.size).toBe(0)
    expect(titleOnlyMatch.matchedActivityIds.size).toBe(0)
    const imageMatch = resolveWindowFindMatches({
      query: 'AAAA',
      fullConversationItems: timeline,
      turnProcesses: new Map()
    })
    expect(imageMatch.matchedActivityGroupIds.size).toBe(0)
    expect(imageMatch.matchedActivityIds.size).toBe(0)
  })

  it('expands only turn processes whose hidden items match the query', () => {
    const timeline: WorkspaceConversationTimelineItem[] = [
      {
        id: 'turn1-msg',
        type: 'message',
        createdAt: 1,
        sortIndex: 0,
        message: createMessage({ id: 'turn1-msg', content: 'Hidden reasoning step alpha' })
      },
      {
        id: 'turn2-group',
        type: 'activity-group',
        title: 'Turn 2 tools',
        createdAt: 2,
        sortIndex: 1,
        activities: [createActivity({ id: 'turn2-act', rawOutput: 'Beta diagnostics' })]
      }
    ]
    const turnProcesses = new Map([
      ['turn1-msg', { promptMessageId: 'prompt-1' }],
      ['turn2-group', { promptMessageId: 'prompt-2' }]
    ])

    const matchTurn1 = resolveWindowFindMatches({
      query: 'alpha',
      fullConversationItems: timeline,
      turnProcesses
    })
    expect(matchTurn1.matchedTurnPromptIds).toEqual(new Set(['prompt-1']))
    expect(matchTurn1.matchedActivityGroupIds.size).toBe(0)

    const matchTurn2 = resolveWindowFindMatches({
      query: 'beta',
      fullConversationItems: timeline,
      turnProcesses
    })
    expect(matchTurn2.matchedTurnPromptIds).toEqual(new Set(['prompt-2']))
    expect(matchTurn2.matchedActivityGroupIds).toEqual(new Set(['turn2-group']))
    expect(matchTurn2.matchedActivityIds).toEqual(new Set(['turn2-act']))
  })

  it('matches rendered status, disposition, and tool-kind labels inside collapsed turns and activity groups', () => {
    const timeline: WorkspaceConversationTimelineItem[] = [
      {
        id: 'group-failed',
        type: 'activity-group',
        createdAt: 1,
        sortIndex: 0,
        activities: [
          createActivity({
            id: 'failed-generic',
            title: 'custom_worker',
            providerToolName: 'custom_worker',
            status: 'failed',
            toolKind: 'other'
          })
        ]
      },
      {
        id: 'group-declined',
        type: 'activity-group',
        createdAt: 2,
        sortIndex: 1,
        activities: [
          createActivity({
            id: 'declined-exec',
            title: 'Execute',
            status: 'failed',
            toolDisposition: 'declined',
            toolKind: 'execute',
            rawInput: { command: 'echo test' }
          })
        ]
      },
      {
        id: 'group-read-kind',
        type: 'activity-group',
        createdAt: 3,
        sortIndex: 2,
        activities: [
          createActivity({
            id: 'read-kind-row',
            title: 'Read',
            providerToolName: 'Read',
            status: 'completed',
            toolKind: 'read',
            rawInput: { path: 'src/index.ts' }
          })
        ]
      }
    ]
    const turnProcesses = new Map([
      ['group-failed', { promptMessageId: 'prompt-failed' }],
      ['group-declined', { promptMessageId: 'prompt-declined' }],
      ['group-read-kind', { promptMessageId: 'prompt-read' }]
    ])

    const failedLabelMatch = resolveWindowFindMatches({
      query: 'Tool failed',
      fullConversationItems: timeline,
      turnProcesses
    })
    expect(failedLabelMatch.matchedTurnPromptIds).toEqual(new Set(['prompt-failed']))
    expect(failedLabelMatch.matchedActivityGroupIds).toEqual(new Set(['group-failed']))
    expect(failedLabelMatch.matchedActivityIds).toEqual(new Set(['failed-generic']))

    const stepCountMatch = resolveWindowFindMatches({
      query: '1 failed',
      fullConversationItems: timeline,
      turnProcesses
    })
    expect(stepCountMatch.matchedTurnPromptIds).toEqual(new Set(['prompt-failed']))

    const declinedLabelMatch = resolveWindowFindMatches({
      query: 'declined by you',
      fullConversationItems: timeline,
      turnProcesses
    })
    expect(declinedLabelMatch.matchedTurnPromptIds).toEqual(new Set(['prompt-declined']))
    expect(declinedLabelMatch.matchedActivityGroupIds).toEqual(new Set(['group-declined']))
    expect(declinedLabelMatch.matchedActivityIds).toEqual(new Set(['declined-exec']))

    const declinedGroupHeaderMatch = resolveWindowFindMatches({
      query: 'Tool activity',
      fullConversationItems: timeline,
      turnProcesses
    })
    expect(declinedGroupHeaderMatch.matchedTurnPromptIds).toEqual(new Set(['prompt-declined']))
    expect(declinedGroupHeaderMatch.matchedActivityGroupIds.size).toBe(0)

    const readCategoryHeaderMatch = resolveWindowFindMatches({
      query: 'Read a file',
      fullConversationItems: timeline,
      turnProcesses
    })
    expect(readCategoryHeaderMatch.matchedTurnPromptIds).toEqual(new Set(['prompt-read']))
    expect(readCategoryHeaderMatch.matchedActivityGroupIds.size).toBe(0)
  })

  it('excludes non-rendered review receipts, superseded ToolSearch wrappers, truncated tails, and unrendered fields', () => {
    const boundJob: JobSummary = {
      job_id: 'job-hidden-tail',
      provider_id: 'slurm',
      display_name: 'VisibleJobAlias',
      shape: 'gpu',
      session_id: 'session-1',
      status: 'running',
      intent: 'VisibleJobIntent',
      created_at: 1,
      started_at: undefined,
      finished_at: undefined,
      exit_code: undefined,
      error_code: undefined,
      remote_workdir: undefined,
      stdout_tail: 'unrendered-job-stdout-tail-needle',
      stderr_tail: 'unrendered-job-stderr-tail-needle',
      notified_at: undefined,
      notification_consumed_at: undefined
    }
    const longOutput = `${'RenderedPrefixMarker '.padEnd(20050, 'x')}TruncatedTailOnlyMarker`
    const timeline: WorkspaceConversationTimelineItem[] = [
      {
        id: 'group-receipt-only',
        type: 'activity-group',
        createdAt: 1,
        sortIndex: 0,
        activities: [
          createActivity({
            id: 'app-approval:receipt-only',
            appOwned: true,
            providerToolName: 'Open-Science',
            title: 'hidden-receipt-only-title',
            rawInput: {
              code: 'hidden-receipt-only-op()',
              notebookCodeRisk: {
                language: 'python',
                runId: 'run-1',
                risks: [
                  {
                    operation: 'hidden-receipt-only-op',
                    source: 'hidden-receipt-only-op()',
                    line: 1
                  }
                ]
              }
            }
          })
        ]
      },
      {
        id: 'group-mixed-hidden',
        type: 'activity-group',
        createdAt: 2,
        sortIndex: 1,
        activities: [
          createActivity({
            id: 'app-approval:receipt-mixed',
            appOwned: true,
            providerToolName: 'Open-Science',
            rawInput: {
              code: 'hidden-receipt-needle()',
              notebookCodeRisk: {
                language: 'python',
                runId: 'run-2',
                risks: [
                  { operation: 'hidden-receipt-needle', source: 'hidden-receipt-needle()', line: 1 }
                ]
              }
            }
          }),
          createActivity({
            id: 'tool-search-wrapper',
            providerToolName: 'ToolSearch',
            title: 'ToolSearch',
            rawInput: { query: 'hidden-wrapper-needle' },
            rawOutput: { query: 'hidden-wrapper-needle' }
          }),
          createActivity({
            id: 'concrete-web-search',
            providerToolName: 'WebSearch',
            title: 'WebSearch',
            toolContent: [
              {
                type: 'content',
                content: {
                  type: 'text',
                  text: JSON.stringify({
                    query: 'visible-search-needle',
                    results: [{ title: 'SearchHitTitle', url: 'https://example.com/search' }]
                  })
                }
              }
            ]
          })
        ]
      },
      {
        id: 'group-truncated-and-unrendered',
        type: 'activity-group',
        createdAt: 3,
        sortIndex: 2,
        activities: [
          createActivity({
            id: 'read-hidden-input',
            title: 'Read',
            providerToolName: 'Read',
            toolKind: 'read',
            rawInput: { hiddenArg: 'unrendered-read-raw-input-needle' },
            rawOutput: longOutput
          }),
          createActivity({
            id: 'job-activity',
            rawInput: { job_id: 'job-hidden-tail' },
            rawOutput: { result: JSON.stringify({ job_id: 'job-hidden-tail' }) }
          })
        ]
      }
    ]
    const turnProcesses = new Map([
      ['group-receipt-only', { promptMessageId: 'prompt-receipt-only' }],
      ['group-mixed-hidden', { promptMessageId: 'prompt-mixed' }],
      ['group-truncated-and-unrendered', { promptMessageId: 'prompt-truncated' }]
    ])

    for (const nonRenderedNeedle of [
      'hidden-receipt-only-title',
      'hidden-receipt-only-op',
      'hidden-receipt-needle',
      'hidden-wrapper-needle',
      'TruncatedTailOnlyMarker',
      'unrendered-read-raw-input-needle',
      'unrendered-job-stdout-tail-needle',
      'unrendered-job-stderr-tail-needle'
    ]) {
      const result = resolveWindowFindMatches({
        query: nonRenderedNeedle,
        fullConversationItems: timeline,
        turnProcesses,
        jobsByActivityId: new Map([['job-hidden-tail', boundJob]])
      })
      expect(result.matchedActivityGroupIds.size).toBe(0)
      expect(result.matchedActivityIds.size).toBe(0)
      expect(result.matchedTurnPromptIds.size).toBe(0)
    }

    const searchMatch = resolveWindowFindMatches({
      query: 'visible-search-needle',
      fullConversationItems: timeline,
      turnProcesses
    })
    expect(searchMatch.matchedActivityGroupIds).toEqual(new Set(['group-mixed-hidden']))
    expect(searchMatch.matchedActivityIds).toEqual(new Set(['concrete-web-search']))
    expect(searchMatch.matchedTurnPromptIds).toEqual(new Set(['prompt-mixed']))

    const renderedPrefixMatch = resolveWindowFindMatches({
      query: 'RenderedPrefixMarker',
      fullConversationItems: timeline,
      turnProcesses
    })
    expect(renderedPrefixMatch.matchedActivityGroupIds).toEqual(
      new Set(['group-truncated-and-unrendered'])
    )
    expect(renderedPrefixMatch.matchedActivityIds).toEqual(new Set(['read-hidden-input']))
    expect(renderedPrefixMatch.matchedTurnPromptIds).toEqual(new Set(['prompt-truncated']))
  })
})

describe('registerWindowFindParticipant', () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window
  })

  it('ref-counts find readiness and aggregates acknowledgements across mounted instances', () => {
    let onShow: (() => void) | undefined
    let onHide: (() => void) | undefined
    let onQuery: ((query: { queryId: number; text: string }) => void) | undefined
    let onRefreshDone: ((phase: 'reset' | 'scan') => void) | undefined
    const stopShow = vi.fn(() => {
      onShow = undefined
    })
    const stopHide = vi.fn(() => {
      onHide = undefined
    })
    const stopQuery = vi.fn(() => {
      onQuery = undefined
    })
    const stopRefreshDone = vi.fn(() => {
      onRefreshDone = undefined
    })
    const stopReady = vi.fn()
    const announceWindowFindReady = vi.fn(() => stopReady)
    const announceWindowFindContentReady = vi.fn()
    const announceWindowFindQueryReady = vi.fn()
    ;(globalThis as { window?: unknown }).window = {
      api: {
        window: {
          onShowWindowFind: vi.fn((listener: () => void) => {
            onShow = listener
            return stopShow
          }),
          onHideWindowFind: vi.fn((listener: () => void) => {
            onHide = listener
            return stopHide
          }),
          onWindowFindQuery: vi.fn(
            (listener: (query: { queryId: number; text: string }) => void) => {
              onQuery = listener
              return stopQuery
            }
          ),
          onWindowFindRefreshDone: vi.fn((listener: (phase: 'reset' | 'scan') => void) => {
            onRefreshDone = listener
            return stopRefreshDone
          }),
          announceWindowFindReady,
          announceWindowFindContentReady,
          announceWindowFindQueryReady
        }
      }
    }

    const p1Handlers = {
      onShow: vi.fn(),
      onHide: vi.fn(),
      onQuery: vi.fn(),
      onRefreshDone: vi.fn()
    }
    const p2Handlers = {
      onShow: vi.fn(),
      onHide: vi.fn(),
      onQuery: vi.fn(),
      onRefreshDone: vi.fn()
    }

    const p1 = registerWindowFindParticipant(() => p1Handlers)
    expect(announceWindowFindReady).toHaveBeenCalledTimes(1)

    // Mounting an auxiliary preview scroller reuses the shared subscriptions and ready handle.
    const p2 = registerWindowFindParticipant(() => p2Handlers)
    expect(announceWindowFindReady).toHaveBeenCalledTimes(1)

    onShow?.()
    expect(p1Handlers.onShow).toHaveBeenCalledTimes(1)
    expect(p2Handlers.onShow).toHaveBeenCalledTimes(1)
    p2.reportContentReady('subagent')
    expect(announceWindowFindContentReady).not.toHaveBeenCalled()
    p1.reportContentReady('main')
    expect(announceWindowFindContentReady).toHaveBeenCalledTimes(1)

    // Query readiness waits for all mounted instances and ORs reexpanded across them.
    onQuery?.({ queryId: 1, text: 'needle' })
    expect(p1Handlers.onQuery).toHaveBeenCalledWith({ queryId: 1, text: 'needle' })
    expect(p2Handlers.onQuery).toHaveBeenCalledWith({ queryId: 1, text: 'needle' })
    p2.reportQueryReady({ queryId: 1, reexpanded: false })
    expect(announceWindowFindQueryReady).not.toHaveBeenCalled()
    p1.reportQueryReady({ queryId: 1, reexpanded: true })
    expect(announceWindowFindQueryReady).toHaveBeenCalledTimes(1)
    expect(announceWindowFindQueryReady).toHaveBeenCalledWith({ queryId: 1, reexpanded: true })

    // If a secondary participant unmounts mid-query, remaining participants flush readiness and
    // primary readiness stays armed.
    onQuery?.({ queryId: 2, text: 'next' })
    p1.reportQueryReady({ queryId: 2, reexpanded: false })
    expect(announceWindowFindQueryReady).toHaveBeenCalledTimes(1)
    p2.unregister()
    expect(stopReady).not.toHaveBeenCalled()
    expect(announceWindowFindQueryReady).toHaveBeenCalledTimes(2)
    expect(announceWindowFindQueryReady).toHaveBeenLastCalledWith({
      queryId: 2,
      reexpanded: false
    })

    onRefreshDone?.('reset')
    expect(p1Handlers.onRefreshDone).toHaveBeenCalledWith('reset')
    expect(p2Handlers.onRefreshDone).not.toHaveBeenCalled()

    onHide?.()
    expect(p1Handlers.onHide).toHaveBeenCalledTimes(1)

    // Only unmounting the last participant unsubscribes IPC listeners and invokes stopReady.
    p1.unregister()
    expect(stopShow).toHaveBeenCalledTimes(1)
    expect(stopHide).toHaveBeenCalledTimes(1)
    expect(stopQuery).toHaveBeenCalledTimes(1)
    expect(stopRefreshDone).toHaveBeenCalledTimes(1)
    expect(stopReady).toHaveBeenCalledTimes(1)
    expect(onShow).toBeUndefined()
  })

  it('replays active find state to late-mounted participants and keeps them unready until they report', () => {
    let onShow: (() => void) | undefined
    let onQuery: ((query: { queryId: number; text: string }) => void) | undefined
    const announceWindowFindReady = vi.fn(() => vi.fn())
    const announceWindowFindContentReady = vi.fn()
    const announceWindowFindQueryReady = vi.fn()
    ;(globalThis as { window?: unknown }).window = {
      api: {
        window: {
          onShowWindowFind: vi.fn((listener: () => void) => {
            onShow = listener
            return vi.fn()
          }),
          onHideWindowFind: vi.fn(() => vi.fn()),
          onWindowFindQuery: vi.fn(
            (listener: (query: { queryId: number; text: string }) => void) => {
              onQuery = listener
              return vi.fn()
            }
          ),
          onWindowFindRefreshDone: vi.fn(() => vi.fn()),
          announceWindowFindReady,
          announceWindowFindContentReady,
          announceWindowFindQueryReady
        }
      }
    }

    const p1Handlers = {
      onShow: vi.fn(),
      onHide: vi.fn(),
      onQuery: vi.fn(),
      onRefreshDone: vi.fn()
    }
    const p2Handlers = {
      onShow: vi.fn(),
      onHide: vi.fn(),
      onQuery: vi.fn(),
      onRefreshDone: vi.fn()
    }
    const p3Handlers = {
      onShow: vi.fn(),
      onHide: vi.fn(),
      onQuery: vi.fn(),
      onRefreshDone: vi.fn()
    }

    const p1 = registerWindowFindParticipant(() => p1Handlers)
    onShow?.()
    p1.reportContentReady('main')
    expect(announceWindowFindContentReady).toHaveBeenCalledTimes(1)

    onQuery?.({ queryId: 1, text: 'needle' })

    // Late mount while queryId=1 is active replays onShow + active query and stays unready.
    const p2 = registerWindowFindParticipant(() => p2Handlers)
    expect(p2Handlers.onShow).toHaveBeenCalledTimes(1)
    expect(p2Handlers.onQuery).toHaveBeenCalledWith({ queryId: 1, text: 'needle' })

    p1.reportQueryReady({ queryId: 1, reexpanded: false })
    expect(announceWindowFindQueryReady).not.toHaveBeenCalled()

    p2.reportContentReady('subagent')
    expect(announceWindowFindContentReady).toHaveBeenCalledTimes(2)

    p2.reportQueryReady({ queryId: 1, reexpanded: true })
    expect(announceWindowFindQueryReady).toHaveBeenCalledTimes(1)
    expect(announceWindowFindQueryReady).toHaveBeenCalledWith({ queryId: 1, reexpanded: true })

    // Mounting after queryId=1 was already announced replays onShow + query, and unregistering
    // before reporting content ready does not spuriously re-announce content readiness.
    const p3 = registerWindowFindParticipant(() => p3Handlers)
    expect(p3Handlers.onShow).toHaveBeenCalledTimes(1)
    expect(p3Handlers.onQuery).toHaveBeenCalledWith({ queryId: 1, text: 'needle' })
    p3.unregister()
    expect(announceWindowFindContentReady).toHaveBeenCalledTimes(2)

    // Subsequent queries wait for both remaining participants.
    onQuery?.({ queryId: 2, text: 'later' })
    p1.reportQueryReady({ queryId: 2, reexpanded: false })
    expect(announceWindowFindQueryReady).toHaveBeenCalledTimes(1)
    p2.reportQueryReady({ queryId: 2, reexpanded: false })
    expect(announceWindowFindQueryReady).toHaveBeenCalledTimes(2)
    expect(announceWindowFindQueryReady).toHaveBeenLastCalledWith({ queryId: 2, reexpanded: false })

    p2.unregister()
    p1.unregister()
  })

  it('re-invalidates query readiness and rescans when participants join after a query is already announced', () => {
    let onShow: (() => void) | undefined
    let onQuery: ((query: { queryId: number; text: string }) => void) | undefined
    const announceWindowFindReady = vi.fn(() => vi.fn())
    const announceWindowFindContentReady = vi.fn()
    const announceWindowFindQueryReady = vi.fn()
    ;(globalThis as { window?: unknown }).window = {
      api: {
        window: {
          onShowWindowFind: vi.fn((listener: () => void) => {
            onShow = listener
            return vi.fn()
          }),
          onHideWindowFind: vi.fn(() => vi.fn()),
          onWindowFindQuery: vi.fn(
            (listener: (query: { queryId: number; text: string }) => void) => {
              onQuery = listener
              return vi.fn()
            }
          ),
          onWindowFindRefreshDone: vi.fn(() => vi.fn()),
          announceWindowFindReady,
          announceWindowFindContentReady,
          announceWindowFindQueryReady
        }
      }
    }

    const p1Handlers = {
      onShow: vi.fn(),
      onHide: vi.fn(),
      onQuery: vi.fn(),
      onRefreshDone: vi.fn()
    }
    const p2Handlers = {
      onShow: vi.fn(),
      onHide: vi.fn(),
      onQuery: vi.fn(),
      onRefreshDone: vi.fn()
    }
    const p3Handlers = {
      onShow: vi.fn(),
      onHide: vi.fn(),
      onQuery: vi.fn(),
      onRefreshDone: vi.fn()
    }
    const p4Handlers = {
      onShow: vi.fn(),
      onHide: vi.fn(),
      onQuery: vi.fn(),
      onRefreshDone: vi.fn()
    }

    const p1 = registerWindowFindParticipant(() => p1Handlers)
    onShow?.()
    p1.reportContentReady('main')
    onQuery?.({ queryId: 1, text: 'needle' })
    p1.reportQueryReady({ queryId: 1, reexpanded: false })
    expect(announceWindowFindQueryReady).toHaveBeenCalledTimes(1)
    expect(announceWindowFindQueryReady).toHaveBeenLastCalledWith({
      queryId: 1,
      reexpanded: false
    })

    // Two late participants join after queryId=1 was already announced; readiness is aggregated
    // across both new joiners and notifies main once with reexpanded: true.
    const p2 = registerWindowFindParticipant(() => p2Handlers)
    const p3 = registerWindowFindParticipant(() => p3Handlers)
    expect(p2Handlers.onShow).toHaveBeenCalledTimes(1)
    expect(p2Handlers.onQuery).toHaveBeenCalledWith({ queryId: 1, text: 'needle' })
    expect(p3Handlers.onShow).toHaveBeenCalledTimes(1)
    expect(p3Handlers.onQuery).toHaveBeenCalledWith({ queryId: 1, text: 'needle' })

    p2.reportQueryReady({ queryId: 1, reexpanded: false })
    expect(announceWindowFindQueryReady).toHaveBeenCalledTimes(1)

    p3.reportQueryReady({ queryId: 1, reexpanded: false })
    expect(announceWindowFindQueryReady).toHaveBeenCalledTimes(2)
    expect(announceWindowFindQueryReady).toHaveBeenLastCalledWith({
      queryId: 1,
      reexpanded: true
    })

    // Duplicate acknowledgement from an already-ready participant is ignored.
    p2.reportQueryReady({ queryId: 1, reexpanded: false })
    expect(announceWindowFindQueryReady).toHaveBeenCalledTimes(2)

    // Mounting another late participant and unmounting it before reporting does not rescan.
    const p4 = registerWindowFindParticipant(() => p4Handlers)
    expect(p4Handlers.onShow).toHaveBeenCalledTimes(1)
    expect(p4Handlers.onQuery).toHaveBeenCalledWith({ queryId: 1, text: 'needle' })
    p4.unregister()
    expect(announceWindowFindQueryReady).toHaveBeenCalledTimes(2)

    p3.unregister()
    p2.unregister()
    p1.unregister()
  })
})
