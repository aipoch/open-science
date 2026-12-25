// @vitest-environment jsdom

import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatSession } from '@/stores/session-store'
import type { AcpAgentRuntimeUpdate } from '../../../../shared/acp'

const runtimeUpdateHarness = {
  owner: createSubagentTranscriptOwner(),
  publish(update: AcpAgentRuntimeUpdate) {
    this.owner.ingest(update)
  },
  reset() {
    this.owner = createSubagentTranscriptOwner()
  }
}

vi.mock('@/lib/acp/useWorkspaceAgentRuntime', async () => {
  const { useSubagentRuntimePresentation } =
    await import('@/lib/acp/workspace-subagent-runtime-presentation')
  return {
    useWorkspaceSubagentRuntimeSession: (
      session: ChatSession,
      detail: Parameters<typeof useSubagentRuntimePresentation>[2]
    ) => useSubagentRuntimePresentation(runtimeUpdateHarness.owner, session, detail)
  }
})

import {
  createInitialPreviewWorkbenchState,
  createSessionSubagentsPreviewItem,
  PROJECT_LIBRARY_PREVIEW_ID,
  usePreviewWorkbenchStore
} from '@/stores/preview-workbench-store'
import { createInitialSessionState, useSessionStore } from '@/stores/session-store'
import {
  createSubagentTranscriptOwner,
  useSubagentRuntimePresentation
} from '@/lib/acp/workspace-subagent-runtime-presentation'

import {
  SubagentAvailabilityNotice,
  SubagentPreview,
  SubagentsBar
} from './SubagentReleaseSurfaces'
import { MobilePreviewSheet } from './MobilePreviewSheet'

const renderSurface = (surface: React.ReactNode): ReturnType<typeof render> => render(surface)

const createSession = (): ChatSession => {
  const now = 1_700_000_000_000
  return {
    id: 'session-1',
    projectId: 'project-1',
    title: 'Release gate',
    cwd: '/tmp/release-gate',
    status: 'running',
    messages: [],
    createdAt: now,
    updatedAt: now,
    conversationGraph: {
      schemaVersion: 1,
      rootFrameId: 'root',
      activeFrameId: 'root',
      frames: [
        {
          id: 'root',
          originBindingState: 'root',
          kind: 'root',
          status: 'running',
          activeBranchId: 'root-branch',
          createdAt: now
        },
        {
          id: 'child-a',
          parentFrameId: 'root',
          originMessageId: 'root-prompt',
          originBindingState: 'validated',
          kind: 'delegate',
          delegateName: 'Evidence landscape',
          agentName: 'Main Agent',
          status: 'running',
          activeBranchId: 'child-a-branch',
          createdAt: now + 1
        },
        {
          id: 'child-b',
          parentFrameId: 'root',
          originMessageId: 'root-prompt',
          originBindingState: 'validated',
          kind: 'delegate',
          delegateName: 'Challenge assumptions',
          agentName: 'Risk Specialist',
          status: 'error',
          activeBranchId: 'child-b-branch',
          createdAt: now + 2
        }
      ],
      branches: [
        {
          id: 'root-branch',
          agentFrameId: 'root',
          headMessageId: 'root-prompt',
          createdAt: now,
          updatedAt: now
        },
        {
          id: 'child-a-branch',
          agentFrameId: 'child-a',
          headMessageId: 'child-a-answer',
          createdAt: now + 1,
          updatedAt: now + 3
        },
        {
          id: 'child-b-branch',
          agentFrameId: 'child-b',
          headMessageId: 'child-b-prompt',
          createdAt: now + 2,
          updatedAt: now + 2
        }
      ],
      messages: [
        {
          id: 'root-prompt',
          role: 'user',
          content: 'Compare the evidence',
          status: 'complete',
          eventIds: [],
          createdAt: now,
          updatedAt: now,
          agentFrameId: 'root',
          introducedOnBranchId: 'root-branch'
        },
        {
          id: 'child-a-prompt',
          role: 'user',
          content: 'Map the evidence',
          status: 'complete',
          eventIds: [],
          createdAt: now + 1,
          updatedAt: now + 1,
          agentFrameId: 'child-a',
          introducedOnBranchId: 'child-a-branch',
          runtimeSegmentId: 'runtime-a'
        },
        {
          id: 'child-a-answer',
          role: 'agent',
          content: 'Fourteen strong studies remain.',
          status: 'complete',
          eventIds: [],
          responseToMessageId: 'child-a-prompt',
          createdAt: now + 3,
          updatedAt: now + 3,
          agentFrameId: 'child-a',
          introducedOnBranchId: 'child-a-branch',
          parentMessageId: 'child-a-prompt',
          runtimeSegmentId: 'runtime-a'
        },
        {
          id: 'child-b-prompt',
          role: 'user',
          content: 'Challenge assumptions',
          status: 'complete',
          eventIds: [],
          createdAt: now + 2,
          updatedAt: now + 2,
          agentFrameId: 'child-b',
          introducedOnBranchId: 'child-b-branch',
          runtimeSegmentId: 'runtime-b'
        }
      ],
      activities: [],
      activityGroups: [],
      runtimeSegments: [
        {
          id: 'runtime-a',
          agentFrameId: 'child-a',
          frameworkId: 'claude-code',
          startedAt: now + 1
        },
        {
          id: 'runtime-b',
          agentFrameId: 'child-b',
          frameworkId: 'claude-code',
          startedAt: now + 2
        }
      ]
    },
    runtimeContext: {
      version: 1,
      revision: 2,
      delegatedWork: {
        records: [
          {
            agentFrameId: 'child-a',
            attempts: [
              {
                id: 'attempt-a',
                status: 'running',
                resolvedAgent: { kind: 'main' },
                runtimeSegmentIds: ['runtime-a'],
                startedAt: now + 1
              }
            ]
          },
          {
            agentFrameId: 'child-b',
            attempts: [
              {
                id: 'attempt-b',
                status: 'error',
                resolvedAgent: {
                  kind: 'specialist',
                  profileId: 'risk',
                  revision: 2,
                  displayName: 'Risk Specialist'
                },
                runtimeSegmentIds: ['runtime-b'],
                startedAt: now + 2,
                endedAt: now + 4,
                error: { code: 'provider', message: 'Provider turn failed' }
              }
            ]
          }
        ]
      }
    }
  }
}

describe('release-gate Subagent surfaces', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  beforeEach(() => {
    vi.stubGlobal('api', {
      ...window.api,
      reviewer: {
        ...window.api?.reviewer,
        getForSession: vi.fn().mockResolvedValue([])
      }
    } as Window['api'])
    runtimeUpdateHarness.reset()
    usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
    useSessionStore.setState({ ...createInitialSessionState(), sessions: [createSession()] })
  })

  it('shows total and running counts, then switches the stable preview from the expanded bar', () => {
    const session = createSession()
    renderSurface(<SubagentsBar session={session} permissions={[]} />)

    const bar = screen.getByRole('button', { name: '2 subagents, 1 running' })
    expect(bar.textContent).toContain('2 subagents')
    expect(bar.textContent).toContain('1 running')
    expect(bar.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('button', { name: /Evidence landscape, running/i })).toBeNull()

    fireEvent.click(bar)
    expect(bar.getAttribute('aria-expanded')).toBe('true')
    const errorRow = screen.getByRole('button', { name: /Challenge assumptions, error/i })
    expect(within(errorRow).getByText('error').previousElementSibling?.tagName).toBe('svg')
    expect(within(errorRow).getByTitle('Challenge assumptions').className).toContain(
      'font-semibold'
    )
    fireEvent.click(errorRow)
    expect(
      usePreviewWorkbenchStore
        .getState()
        .items.filter((item) => item.id === 'tool:session-1:subagents')
    ).toHaveLength(1)

    expect(usePreviewWorkbenchStore.getState().items[0]).toMatchObject({
      selectedAgentFrameId: 'child-b'
    })
    expect(bar.getAttribute('aria-expanded')).toBe('false')
  })

  it('uses the shared Subagent entry points for CodeBuddy', () => {
    const session = createSession()
    session.agentFrameworkId = 'codebuddy'

    renderSurface(
      <>
        <SubagentAvailabilityNotice onTurnOnDelegation={vi.fn()} onOpenSettings={vi.fn()} />
        <SubagentsBar session={session} permissions={[]} />
      </>
    )

    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByTestId('subagents-bar')).toBeTruthy()
  })

  it('omits repeated agent identities but retains mixed identities and origin warnings', () => {
    const session = createSession()
    const { rerender } = renderSurface(<SubagentsBar session={session} permissions={[]} />)
    fireEvent.click(screen.getByRole('button', { name: '2 subagents, 1 running' }))
    expect(screen.getByText('Main Agent')).toBeTruthy()
    expect(screen.getByText('Risk Specialist')).toBeTruthy()

    const uniform = structuredClone(session)
    const child = uniform.conversationGraph!.frames.find(({ id }) => id === 'child-b')!
    child.agentName = 'Main Agent'
    child.originBindingState = 'legacy-unavailable'
    delete child.originMessageId
    Object.assign(uniform.runtimeContext!.delegatedWork!.records[1].attempts[0], {
      resolvedAgent: { kind: 'main' }
    })
    rerender(<SubagentsBar session={uniform} permissions={[]} />)
    expect(screen.queryByText('Main Agent')).toBeNull()
    expect(screen.queryByText('Risk Specialist')).toBeNull()
    expect(screen.getByText('Imported history may be incomplete')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Challenge assumptions, error' })).toBeTruthy()
  })

  it('keeps imported child history readable without counting it as current running work', () => {
    const session = createSession()
    session.packageOrigin = {
      importId: 'import-1',
      sourceProjectId: 'source-project',
      sourceSessionId: 'source-session',
      importedAt: 1,
      manifestChecksum: 'a'.repeat(64)
    }
    renderSurface(<SubagentsBar session={session} permissions={[]} />)
    fireEvent.click(screen.getByRole('button', { name: '2 subagents' }))
    expect(screen.getByRole('button', { name: 'Evidence landscape, running' })).toBeTruthy()
    expect(session.conversationGraph?.frames.find(({ id }) => id === 'child-a')?.status).toBe(
      'running'
    )
  })

  it('marks imported Subagent history when its origin Message is unavailable', () => {
    const session = createSession()
    const importedFrame = session.conversationGraph?.frames.find(({ id }) => id === 'child-a')
    if (!importedFrame) throw new Error('Expected child-a fixture')
    importedFrame.originBindingState = 'legacy-unavailable'
    delete importedFrame.originMessageId

    renderSurface(<SubagentsBar session={session} permissions={[]} />)
    fireEvent.click(screen.getByRole('button', { name: '2 subagents, 1 running' }))

    const importedRow = screen.getByRole('button', {
      name: 'Evidence landscape, running',
      description: 'Imported history may be incomplete'
    })
    expect(within(importedRow).getByText('Imported history may be incomplete')).toBeTruthy()
  })

  it('shows a terminal child continuation as running before its first Agent response', () => {
    const completed = structuredClone(createSession())
    const completedFrame = completed.conversationGraph?.frames.find(({ id }) => id === 'child-a')
    const completedAttempt = completed.runtimeContext?.delegatedWork?.records
      .find(({ agentFrameId }) => agentFrameId === 'child-a')
      ?.attempts.at(-1)
    if (!completedFrame || !completedAttempt) throw new Error('Expected child-a fixtures')
    completedFrame.status = 'completed'
    completedFrame.completedAt = completed.updatedAt + 4
    Object.assign(completedAttempt, {
      status: 'completed',
      endedAt: completed.updatedAt + 4
    })
    useSessionStore.getState().hydrateSessions([completed])

    const continued = structuredClone(completed)
    const continuedGraph = continued.conversationGraph!
    const continuedFrame = continuedGraph.frames.find(({ id }) => id === 'child-a')!
    const continuedBranch = continuedGraph.branches.find(
      ({ id }) => id === continuedFrame.activeBranchId
    )!
    const continuedAt = completed.updatedAt + 5
    const continuedRuntime = continued.runtimeContext!
    const continuedDelegatedWork = continuedRuntime.delegatedWork!
    continued.runtimeContext = {
      ...continuedRuntime,
      revision: continuedRuntime.revision + 1,
      delegatedWork: {
        ...continuedDelegatedWork,
        records: continuedDelegatedWork.records.map((record) =>
          record.agentFrameId === 'child-a'
            ? {
                ...record,
                attempts: [
                  ...record.attempts,
                  {
                    id: 'attempt-a-continuation',
                    status: 'running' as const,
                    resolvedAgent: { kind: 'main' as const },
                    runtimeSegmentIds: [],
                    startedAt: continuedAt
                  }
                ]
              }
            : record
        )
      }
    }
    continuedFrame.status = 'running'
    delete continuedFrame.completedAt
    continuedGraph.messages.push({
      id: 'child-a-continuation',
      role: 'user',
      content: 'Continue with the new evidence.',
      status: 'complete',
      eventIds: [],
      agentFrameId: 'child-a',
      introducedOnBranchId: continuedBranch.id,
      parentMessageId: continuedBranch.headMessageId,
      createdAt: continuedAt,
      updatedAt: continuedAt
    })
    continuedBranch.headMessageId = 'child-a-continuation'
    continuedBranch.updatedAt = continuedAt

    useSessionStore.getState().upsertPersistedSession(continued)

    const merged = useSessionStore.getState().sessions[0]
    expect(merged.conversationGraph?.messages.some(({ id }) => id === 'child-a-continuation')).toBe(
      true
    )
    renderSurface(<SubagentsBar session={merged} permissions={[]} />)
    expect(screen.getByRole('button', { name: '2 subagents, 1 running' })).toBeTruthy()
  })

  it('collapses the expanded list when clicking elsewhere in the app', () => {
    const session = createSession()
    renderSurface(
      <>
        <span data-testid="app-surface">elsewhere in the app</span>
        <SubagentsBar session={session} permissions={[]} />
      </>
    )

    const bar = screen.getByRole('button', { name: '2 subagents, 1 running' })
    fireEvent.click(bar)
    expect(bar.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByLabelText('Subagents')).toBeTruthy()

    fireEvent.click(screen.getByTestId('app-surface'))

    expect(bar.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByLabelText('Subagents')).toBeNull()
  })

  it('collapses the expanded list on Escape', () => {
    const session = createSession()
    renderSurface(<SubagentsBar session={session} permissions={[]} />)

    const bar = screen.getByRole('button', { name: '2 subagents, 1 running' })
    fireEvent.click(bar)
    expect(bar.getAttribute('aria-expanded')).toBe('true')

    const row = screen.getByRole('button', { name: 'Evidence landscape, running' })
    row.focus()
    fireEvent.keyDown(row, { key: 'Escape' })

    expect(bar.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByLabelText('Subagents')).toBeNull()
    expect(document.activeElement).toBe(bar)
  })

  it('shows a truncated single name with hover text and only a running icon', () => {
    const session = createSession()
    const longName = 'Reproduce the complete statistical analysis with sensitivity checks'
    const singleSession: ChatSession = {
      ...session,
      conversationGraph: session.conversationGraph
        ? {
            ...session.conversationGraph,
            frames: session.conversationGraph.frames
              .filter(({ id }) => id !== 'child-b')
              .map((frame) =>
                frame.id === 'child-a' ? { ...frame, delegateName: longName } : frame
              )
          }
        : undefined,
      runtimeContext: session.runtimeContext
        ? {
            ...session.runtimeContext,
            delegatedWork: session.runtimeContext.delegatedWork
              ? {
                  ...session.runtimeContext.delegatedWork,
                  records: session.runtimeContext.delegatedWork.records.filter(
                    ({ agentFrameId }) => agentFrameId !== 'child-b'
                  )
                }
              : undefined
          }
        : undefined
    }
    renderSurface(<SubagentsBar session={singleSession} permissions={[]} />)

    const bar = screen.getByRole('button', { name: `${longName}, running` })
    expect(bar.title).toBe(longName)
    expect(bar.querySelector('.truncate')?.textContent).toBe(longName)
    expect(within(bar).getByLabelText('Running')).toBeTruthy()
    expect(bar.textContent).not.toContain('1 subagent')
    expect(bar.textContent).not.toContain('running')
    expect(bar.getAttribute('aria-expanded')).toBeNull()

    fireEvent.click(bar)

    expect(screen.queryByLabelText('Subagents')).toBeNull()
    expect(usePreviewWorkbenchStore.getState().items[0]).toMatchObject({
      selectedAgentFrameId: 'child-a'
    })
  })

  it('provides a read-only Frame selector, raw status, error detail, and Close focus return', () => {
    const trigger = document.createElement('button')
    trigger.textContent = 'Open Subagents'
    document.body.append(trigger)
    trigger.focus()

    renderSurface(
      <SubagentPreview
        item={{
          id: 'tool:session-1:subagents',
          type: 'tool',
          toolKind: 'subagents',
          title: 'Subagents',
          sessionId: 'session-1',
          projectId: 'project-1',
          selectedAgentFrameId: 'child-b'
        }}
        returnFocus={trigger}
      />
    )

    expect(screen.getByLabelText('Subagent Frame').className).toContain('focus-visible:ring-3')
    expect(screen.getByText('error')).toBeTruthy()
    expect(screen.getByText('Provider turn failed')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /stop/i })).toBeNull()

    const closeButton = screen.getByRole('button', { name: 'Close Subagents preview' })
    expect(closeButton.className).toContain('focus-visible:keyboard-focus')
    fireEvent.click(closeButton)
    expect(document.activeElement).toBe(trigger)
  })

  it('provides a visible tooltip for the icon-only Preview close control', async () => {
    renderSurface(
      <SubagentPreview
        item={{
          id: 'tool:session-1:subagents',
          type: 'tool',
          toolKind: 'subagents',
          title: 'Subagents',
          sessionId: 'session-1',
          selectedAgentFrameId: 'child-a'
        }}
      />
    )

    const closeButton = screen.getByRole('button', { name: 'Close Subagents preview' })
    fireEvent.focus(closeButton)
    expect((await screen.findByRole('tooltip')).textContent).toContain('Close Subagents preview')
  })

  it('does not advertise a saved result when completion has no terminal message', () => {
    const session = createSession()
    session.conversationGraph!.frames.find(({ id }) => id === 'child-a')!.status = 'completed'
    useSessionStore.setState({ sessions: [session] })
    renderSurface(
      <SubagentPreview
        item={createSessionSubagentsPreviewItem('session-1', 'project-1', 'child-a')}
      />
    )
    expect(
      screen.getByText('Execution completed; check the Main Agent conversation for receipt.')
    ).toBeTruthy()
    expect(
      screen.queryByText('Result saved below; check the Main Agent conversation for receipt.')
    ).toBeNull()
    expect(screen.queryByText('Saved result available below.')).toBeNull()
  })

  it('selects another Frame through the shared Select without opening a second preview', () => {
    const item = {
      id: 'tool:session-1:subagents',
      type: 'tool' as const,
      toolKind: 'subagents' as const,
      title: 'Subagents',
      sessionId: 'session-1',
      projectId: 'project-1',
      selectedAgentFrameId: 'child-b'
    }
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(item)
    const { rerender } = renderSurface(<SubagentPreview item={item} />)
    expect(screen.getByText('Provider turn failed')).toBeTruthy()

    expect(within(screen.getByLabelText('Subagent Frame')).getByText('error')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Subagent Frame'))
    const runningOption = screen.getByRole('option', { name: 'Evidence landscape, running' })
    expect(within(runningOption).getByText('running')).toBeTruthy()
    expect(screen.getByRole('option', { name: 'Challenge assumptions, error' })).toBeTruthy()
    fireEvent.click(runningOption)

    expect(usePreviewWorkbenchStore.getState().items).toHaveLength(1)
    expect(usePreviewWorkbenchStore.getState().items[0]).toMatchObject({
      selectedAgentFrameId: 'child-a'
    })
    const updatedItem = usePreviewWorkbenchStore.getState().items[0]
    if (updatedItem?.type !== 'tool') throw new Error('Expected the Subagents preview item')
    rerender(<SubagentPreview item={updatedItem} />)

    expect(within(screen.getByLabelText('Subagent Frame')).getByText('running')).toBeTruthy()
    expect(screen.getByText('Fourteen strong studies remain.')).toBeTruthy()
    expect(screen.queryByText('Provider turn failed')).toBeNull()
  })

  it('opens Library mentions from the child branch in the same project preview', () => {
    const session = createSession()
    const prompt = session.conversationGraph!.messages.find(({ id }) => id === 'child-a-prompt')!
    prompt.parts = [
      { type: 'literature-scope', scope: 'project' },
      {
        type: 'literature-scope',
        scope: 'collection',
        collectionId: 'collection-1',
        name: 'TP53 evidence'
      }
    ]
    useSessionStore.setState({ sessions: [session] })
    usePreviewWorkbenchStore.setState({ activeProjectId: session.projectId })
    const item = createSessionSubagentsPreviewItem(session.id, session.projectId, 'child-a')
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(item)
    renderSurface(<SubagentPreview item={item} />)

    fireEvent.click(screen.getByRole('button', { name: 'Open TP53 evidence' }))
    expect(usePreviewWorkbenchStore.getState()).toMatchObject({
      activeItemId: PROJECT_LIBRARY_PREVIEW_ID,
      panelState: 'open',
      items: expect.arrayContaining([
        expect.objectContaining({
          id: PROJECT_LIBRARY_PREVIEW_ID,
          libraryScopeRequest: { collectionId: 'collection-1', collectionName: 'TP53 evidence' }
        })
      ])
    })

    fireEvent.click(screen.getByRole('button', { name: "Open this project's Library" }))
    expect(
      usePreviewWorkbenchStore.getState().items.find(({ id }) => id === PROJECT_LIBRARY_PREVIEW_ID)
    ).toMatchObject({ libraryScopeRequest: {} })

    act(() => usePreviewWorkbenchStore.setState({ activeProjectId: 'another-project' }))
    const previewBefore = usePreviewWorkbenchStore.getState()
    fireEvent.click(screen.getByRole('button', { name: 'Open TP53 evidence' }))
    expect(usePreviewWorkbenchStore.getState()).toBe(previewBefore)
  })

  it('streams the selected running Frame without mutating root state and completes token usage on stop', async () => {
    const session = createSession()
    const childBranch = session.conversationGraph?.branches.find(
      (branch) => branch.id === 'child-a-branch'
    )
    if (childBranch) childBranch.headMessageId = 'child-a-prompt'
    if (session.conversationGraph) {
      session.conversationGraph.messages = session.conversationGraph.messages.filter(
        (message) => message.id !== 'child-a-answer'
      )
    }
    session.agentStatus = 'root retry status'
    useSessionStore.setState({ ...createInitialSessionState(), sessions: [session] })
    const rootBefore = structuredClone(useSessionStore.getState().sessions[0])
    const detail = {
      frameId: 'child-a',
      status: 'running' as const,
      attempt: session.runtimeContext?.delegatedWork?.records
        .find(({ agentFrameId }) => agentFrameId === 'child-a')
        ?.attempts.at(-1),
      messages:
        session.conversationGraph?.messages.filter(
          ({ agentFrameId }) => agentFrameId === 'child-a'
        ) ?? []
    }
    const presentation = renderHook(() =>
      useSubagentRuntimePresentation(runtimeUpdateHarness.owner, session, detail)
    )

    renderSurface(
      <SubagentPreview
        item={{
          id: 'tool:session-1:subagents',
          type: 'tool',
          toolKind: 'subagents',
          title: 'Subagents',
          sessionId: 'session-1',
          projectId: 'project-1',
          selectedAgentFrameId: 'child-a'
        }}
      />
    )

    expect(screen.getByText('Thinking')).toBeTruthy()
    await act(async () => {
      runtimeUpdateHarness.publish({
        scope: {
          projectId: 'project-1',
          sessionId: 'other-session',
          agentFrameId: 'child-a',
          attemptId: 'attempt-a',
          runtimeSegmentId: 'runtime-a',
          promptMessageId: 'child-a-prompt'
        },
        event: {
          id: 'other-session-message',
          timestamp: 1_700_000_000_011,
          kind: 'message',
          level: 'info',
          role: 'assistant',
          messageId: 'child-stream',
          text: 'Other session output'
        }
      })
      runtimeUpdateHarness.publish({
        scope: {
          projectId: 'project-1',
          sessionId: 'session-1',
          agentFrameId: 'child-a',
          attemptId: 'attempt-a',
          runtimeSegmentId: 'runtime-a',
          promptMessageId: 'child-a-prompt'
        },
        event: {
          id: 'child-warning-1',
          timestamp: 1_700_000_000_005,
          kind: 'system',
          level: 'warning',
          text: 'child retry status'
        }
      })
    })
    expect(screen.getByText('child retry status')).toBeTruthy()
    expect(screen.queryByText('root retry status')).toBeNull()

    await act(async () => {
      runtimeUpdateHarness.publish({
        scope: {
          projectId: 'project-1',
          sessionId: 'session-1',
          agentFrameId: 'child-a',
          attemptId: 'attempt-a',
          runtimeSegmentId: 'runtime-a',
          promptMessageId: 'stale-child-prompt'
        },
        event: {
          id: 'stale-child-message',
          timestamp: 1_700_000_000_009,
          kind: 'message',
          level: 'info',
          role: 'assistant',
          messageId: 'stale-child-stream',
          text: 'Stale child output'
        }
      })
      runtimeUpdateHarness.publish({
        scope: {
          projectId: 'project-1',
          sessionId: 'session-1',
          agentFrameId: 'child-a',
          attemptId: 'attempt-a',
          runtimeSegmentId: 'runtime-a',
          promptMessageId: 'child-a-prompt'
        },
        event: {
          id: 'child-message-1',
          timestamp: 1_700_000_000_010,
          kind: 'message',
          level: 'info',
          role: 'assistant',
          messageId: 'child-stream',
          text: 'Live child evidence'
        }
      })
    })

    expect(await screen.findByText('Live child evidence', {}, { timeout: 5000 })).toBeTruthy()
    expect(screen.queryByText('Stale child output')).toBeNull()
    expect(useSessionStore.getState().sessions[0]).toEqual(rootBefore)

    await act(async () => {
      runtimeUpdateHarness.publish({
        scope: {
          projectId: 'project-1',
          sessionId: 'session-1',
          agentFrameId: 'child-b',
          attemptId: 'attempt-b',
          runtimeSegmentId: 'runtime-b',
          promptMessageId: 'child-b-prompt'
        },
        event: {
          id: 'other-child-message',
          timestamp: 1_700_000_000_011,
          kind: 'message',
          level: 'info',
          role: 'assistant',
          messageId: 'child-stream',
          text: 'Other child output'
        }
      })
      runtimeUpdateHarness.publish({
        scope: {
          projectId: 'project-1',
          sessionId: 'session-1',
          agentFrameId: 'child-a',
          attemptId: 'attempt-a',
          runtimeSegmentId: 'runtime-a',
          promptMessageId: 'child-a-prompt'
        },
        event: {
          id: 'child-message-2',
          timestamp: 1_700_000_000_012,
          kind: 'message',
          level: 'info',
          role: 'assistant',
          messageId: 'child-stream',
          text: ' and updated findings'
        }
      })
    })
    expect(presentation.result.current.messages.at(-1)?.content).toBe(
      'Live child evidence and updated findings'
    )
    expect(
      await screen.findByText('Live child evidence and updated findings', {}, { timeout: 5000 })
    ).toBeTruthy()
    expect(screen.queryByText('Other child output')).toBeNull()
    expect(screen.queryByText('Other session output')).toBeNull()

    await act(async () => {
      runtimeUpdateHarness.publish({
        scope: {
          projectId: 'project-1',
          sessionId: 'session-1',
          agentFrameId: 'child-a',
          attemptId: 'attempt-a',
          runtimeSegmentId: 'runtime-a',
          promptMessageId: 'child-a-prompt'
        },
        event: {
          id: 'child-stop-1',
          timestamp: 1_700_000_000_020,
          kind: 'stop',
          level: 'info',
          turnUsage: { inputTokens: 31, cacheTokens: 15, outputTokens: 14 },
          modelCallUsage: [
            {
              id: 'child-stream:model-call:0',
              index: 0,
              sourceInvocationId: 'provider-child-call-1',
              inputTokens: 31,
              cacheTokens: 15,
              outputTokens: 14,
              contextUsedTokens: 46,
              contextWindowSize: 128_000
            }
          ]
        }
      })
    })

    expect(
      await screen.findByRole('button', { name: 'Token usage for this response' })
    ).toBeTruthy()
    expect(screen.queryByText('Thinking')).toBeNull()
    expect(presentation.result.current.messages.at(-1)?.content).toBe(
      'Live child evidence and updated findings'
    )
    expect(presentation.result.current.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          streamId: 'child-stream',
          modelCallUsage: [
            expect.objectContaining({
              id: 'child-stream:model-call:0',
              sourceInvocationId: 'provider-child-call-1'
            })
          ]
        })
      ])
    )
    expect(useSessionStore.getState().sessions[0]).toEqual(rootBefore)
  })

  it('shows the latest child output after a hidden preview reopens', async () => {
    const session = createSession()
    session.conversationGraph!.messages = session.conversationGraph!.messages.filter(
      ({ id }) => id !== 'child-a-answer'
    )
    session.conversationGraph!.branches.find(({ id }) => id === 'child-a-branch')!.headMessageId =
      'child-a-prompt'
    useSessionStore.setState({ ...createInitialSessionState(), sessions: [session] })
    const item = createSessionSubagentsPreviewItem(session.id, session.projectId, 'child-a')
    const view = renderSurface(
      <section hidden>
        <SubagentPreview item={item} isActive={false} />
      </section>
    )
    const publish = async (id: string, text: string): Promise<void> => {
      await act(async () => {
        runtimeUpdateHarness.publish({
          scope: {
            projectId: 'project-1',
            sessionId: 'session-1',
            agentFrameId: 'child-a',
            attemptId: 'attempt-a',
            runtimeSegmentId: 'runtime-a',
            promptMessageId: 'child-a-prompt'
          },
          event: {
            id,
            timestamp: 1_700_000_000_020,
            kind: 'message',
            level: 'info',
            role: 'assistant',
            messageId: 'hidden-child-stream',
            text
          }
        })
      })
    }
    await publish('hidden-child-1', 'Hidden child output')
    await publish('hidden-child-2', ' then more')

    view.rerender(
      <section>
        <SubagentPreview item={item} isActive />
      </section>
    )
    expect(
      await screen.findByText('Hidden child output then more', {}, { timeout: 5000 })
    ).toBeTruthy()
    view.unmount()
  })

  it('keeps every live child chunk when a newer root Session snapshot arrives mid-run', async () => {
    const session = createSession()
    session.conversationGraph!.messages = session.conversationGraph!.messages.filter(
      ({ id }) => id !== 'child-a-answer'
    )
    session.conversationGraph!.branches.find(({ id }) => id === 'child-a-branch')!.headMessageId =
      'child-a-prompt'
    useSessionStore.setState({ ...createInitialSessionState(), sessions: [session] })
    const item = createSessionSubagentsPreviewItem(session.id, session.projectId, 'child-a')
    const view = renderSurface(<SubagentPreview item={item} />)

    const publish = (id: string, text: string): void => {
      runtimeUpdateHarness.publish({
        scope: {
          projectId: session.projectId,
          sessionId: session.id,
          agentFrameId: 'child-a',
          attemptId: 'attempt-a',
          runtimeSegmentId: 'runtime-a',
          promptMessageId: 'child-a-prompt'
        },
        event: {
          id,
          timestamp: 1_700_000_000_020,
          kind: 'message',
          level: 'info',
          role: 'assistant',
          messageId: 'child-stream',
          text
        }
      })
    }
    await act(async () => {
      publish('refresh-chunk-1', 'First')
      publish('refresh-chunk-2', ' second')
    })
    expect(await screen.findByText('First second')).toBeTruthy()

    view.rerender(<SubagentPreview item={item} isActive={false} />)
    act(() => {
      useSessionStore.setState({
        sessions: [
          {
            ...session,
            revision: (session.revision ?? 0) + 1,
            updatedAt: Date.now() + 1
          }
        ]
      })
    })
    view.rerender(<SubagentPreview item={item} isActive />)
    expect(screen.getByText('First second')).toBeTruthy()

    await act(async () => publish('refresh-chunk-3', ' third'))
    expect(await screen.findByText('First second third')).toBeTruthy()

    const staged = structuredClone(session)
    staged.revision = (session.revision ?? 0) + 2
    staged.updatedAt = Date.now() + 2
    staged.conversationGraph!.branches.find(({ id }) => id === 'child-a-branch')!.headMessageId =
      'durable-refresh-answer'
    staged.conversationGraph!.messages.push({
      id: 'durable-refresh-answer',
      role: 'agent',
      content: 'First second third',
      status: 'complete',
      eventIds: ['refresh-chunk-1', 'refresh-chunk-2', 'refresh-chunk-3'],
      responseToMessageId: 'child-a-prompt',
      createdAt: staged.updatedAt,
      updatedAt: staged.updatedAt,
      agentFrameId: 'child-a',
      introducedOnBranchId: 'child-a-branch',
      parentMessageId: 'child-a-prompt',
      runtimeSegmentId: 'runtime-a'
    })
    act(() => useSessionStore.setState({ sessions: [staged] }))
    expect(screen.getAllByText('First second third')).toHaveLength(1)
    expect(document.querySelector('[data-message-id="durable-refresh-answer"]')).not.toBeNull()

    const completed = structuredClone(staged)
    completed.revision = (session.revision ?? 0) + 3
    completed.updatedAt = staged.updatedAt + 1
    const frame = completed.conversationGraph!.frames.find(({ id }) => id === 'child-a')!
    const attempt = completed.runtimeContext!.delegatedWork!.records.find(
      ({ agentFrameId }) => agentFrameId === 'child-a'
    )!.attempts[0]
    frame.status = 'completed'
    frame.completedAt = completed.updatedAt
    Object.assign(attempt, {
      status: 'completed',
      endedAt: completed.updatedAt,
      terminalMessageId: 'durable-refresh-answer'
    })
    act(() => useSessionStore.setState({ sessions: [completed] }))
    expect(screen.getAllByText('First second third')).toHaveLength(1)
    expect(document.querySelector('[data-message-id="durable-refresh-answer"]')).not.toBeNull()
    expect(document.querySelector('[data-message-id^="agent-runtime:"]')).toBeNull()
  })

  it('keeps a live child tool through a root snapshot and applies its later completion', () => {
    const session = createSession()
    const prompt = session.conversationGraph!.messages.find(({ id }) => id === 'child-a-prompt')!
    const detail: Parameters<typeof useSubagentRuntimePresentation>[2] = {
      frameId: 'child-a',
      status: 'running',
      attempt: session.runtimeContext!.delegatedWork!.records.find(
        ({ agentFrameId }) => agentFrameId === 'child-a'
      )!.attempts[0],
      messages: [prompt]
    }
    const view = renderHook(
      ({ currentSession }) =>
        useSubagentRuntimePresentation(runtimeUpdateHarness.owner, currentSession, detail),
      { initialProps: { currentSession: session } }
    )
    const publishTool = (id: string, status: 'in_progress' | 'completed'): void => {
      runtimeUpdateHarness.publish({
        scope: {
          projectId: session.projectId,
          sessionId: session.id,
          agentFrameId: detail.frameId,
          attemptId: detail.attempt!.id,
          runtimeSegmentId: 'runtime-a',
          promptMessageId: prompt.id
        },
        event: {
          id,
          timestamp: 1_700_000_000_020,
          kind: 'tool',
          level: 'info',
          toolCallId: 'review-tool',
          title: 'Review evidence',
          status
        }
      })
    }
    act(() => {
      runtimeUpdateHarness.publish({
        scope: {
          projectId: session.projectId,
          sessionId: session.id,
          agentFrameId: detail.frameId,
          attemptId: detail.attempt!.id,
          runtimeSegmentId: 'runtime-a',
          promptMessageId: prompt.id
        },
        event: {
          id: 'review-group-start',
          timestamp: 1_700_000_000_019,
          kind: 'tool',
          level: 'info',
          toolCallId: 'review-group',
          providerToolName: 'mcp__open-science-activity__begin_activity_group',
          rawInput: { title: 'Evidence review' },
          status: 'completed'
        }
      })
      publishTool('review-start', 'in_progress')
    })
    expect(view.result.current.activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: 'Review evidence', status: 'in_progress' })
      ])
    )

    view.rerender({
      currentSession: {
        ...session,
        revision: (session.revision ?? 0) + 1,
        updatedAt: Date.now() + 1
      }
    })
    expect(view.result.current.activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: 'Review evidence', status: 'in_progress' })
      ])
    )
    act(() => publishTool('review-stop', 'completed'))
    expect(view.result.current.activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: 'Review evidence', status: 'completed' })
      ])
    )
    expect(view.result.current.activityGroups).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'review-group' })])
    )

    const staged = structuredClone(session)
    staged.revision = (session.revision ?? 0) + 2
    staged.updatedAt = Date.now() + 2
    staged.conversationGraph!.activities.push({
      id: 'durable-review-tool',
      kind: 'tool',
      title: 'Review evidence',
      status: 'completed',
      activityGroupId: 'agent-runtime:runtime-a:review-group',
      promptMessageId: prompt.id,
      eventIds: ['review-start', 'review-stop'],
      sortIndex: 1,
      createdAt: staged.updatedAt,
      updatedAt: staged.updatedAt,
      agentFrameId: 'child-a',
      messageBranchId: 'child-a-branch',
      runtimeSegmentId: 'runtime-a'
    })
    staged.conversationGraph!.activityGroups.push({
      id: 'agent-runtime:runtime-a:review-group',
      title: 'Evidence review',
      promptMessageId: prompt.id,
      sortIndex: 1,
      activityIds: ['durable-review-tool'],
      createdAt: staged.updatedAt,
      updatedAt: staged.updatedAt,
      agentFrameId: 'child-a',
      messageBranchId: 'child-a-branch'
    })
    view.rerender({ currentSession: staged })
    expect(
      view.result.current.activities?.filter(({ title }) => title === 'Review evidence')
    ).toEqual([expect.objectContaining({ id: 'durable-review-tool', status: 'completed' })])
    expect(view.result.current.activityGroups).toEqual([
      expect.objectContaining({ id: 'agent-runtime:runtime-a:review-group' })
    ])
  })

  it('rejects updates from the previous prompt after a child branch changes', () => {
    const session = createSession()
    const prompt = session.conversationGraph!.messages.find(({ id }) => id === 'child-a-prompt')!
    const attempt = session.runtimeContext!.delegatedWork!.records.find(
      ({ agentFrameId }) => agentFrameId === 'child-a'
    )!.attempts[0]
    const detail: Parameters<typeof useSubagentRuntimePresentation>[2] = {
      frameId: 'child-a',
      status: 'running',
      attempt,
      messages: [prompt]
    }
    const nextDetail = {
      ...detail,
      messages: [
        {
          ...prompt,
          id: 'next-child-prompt',
          content: 'Next child branch',
          updatedAt: prompt.updatedAt + 100
        }
      ]
    }
    const nextSession = { ...session, updatedAt: session.updatedAt + 100 }
    const view = renderHook(
      ({ currentSession, currentDetail }) =>
        useSubagentRuntimePresentation(runtimeUpdateHarness.owner, currentSession, currentDetail),
      { initialProps: { currentSession: session, currentDetail: detail } }
    )
    const publish = (id: string, promptMessageId: string, text: string): void => {
      runtimeUpdateHarness.publish({
        scope: {
          projectId: 'project-1',
          sessionId: 'session-1',
          agentFrameId: 'child-a',
          attemptId: 'attempt-a',
          runtimeSegmentId: 'runtime-a',
          promptMessageId
        },
        event: {
          id,
          timestamp: 1_700_000_000_030,
          kind: 'message',
          level: 'info',
          role: 'assistant',
          messageId: `stream-${promptMessageId}`,
          text
        }
      })
    }
    act(() => publish('old-1', 'child-a-prompt', 'Old branch output'))
    view.rerender({ currentSession: nextSession, currentDetail: nextDetail })
    act(() => {
      publish('old-2', 'child-a-prompt', ' stale update')
      publish('new-1', 'next-child-prompt', 'New branch output')
    })
    expect(view.result.current.messages.map(({ content }) => content)).toContain(
      'New branch output'
    )
    expect(view.result.current.messages.map(({ content }) => content)).not.toContain(
      'Old branch output stale update'
    )
    expect(view.result.current.messages.map(({ content }) => content)).not.toContain(
      'Old branch output'
    )
    view.unmount()
  })

  it('reconciles a newer durable projection for the same running Attempt', async () => {
    const running = createSession()
    const childBranch = running.conversationGraph?.branches.find(
      (branch) => branch.id === 'child-a-branch'
    )
    if (childBranch) childBranch.headMessageId = 'child-a-prompt'
    if (running.conversationGraph) {
      running.conversationGraph.messages = running.conversationGraph.messages.filter(
        (message) => message.id !== 'child-a-answer'
      )
    }
    useSessionStore.setState({ ...createInitialSessionState(), sessions: [running] })

    renderSurface(
      <SubagentPreview
        item={{
          id: 'tool:session-1:subagents',
          type: 'tool',
          toolKind: 'subagents',
          title: 'Subagents',
          sessionId: 'session-1',
          projectId: 'project-1',
          selectedAgentFrameId: 'child-a'
        }}
      />
    )
    expect(screen.getByText('Thinking')).toBeTruthy()
    expect(screen.queryByText('Durable child evidence')).toBeNull()

    const completed = structuredClone(running)
    completed.updatedAt += 100
    const completedFrame = completed.conversationGraph?.frames.find(({ id }) => id === 'child-a')
    const completedBranch = completed.conversationGraph?.branches.find(
      ({ id }) => id === 'child-a-branch'
    )
    const completedAttempt = completed.runtimeContext?.delegatedWork?.records
      .find(({ agentFrameId }) => agentFrameId === 'child-a')
      ?.attempts.at(-1)
    if (!completed.conversationGraph || !completedFrame || !completedBranch || !completedAttempt) {
      throw new Error('Expected child-a durable fixtures')
    }
    completedFrame.status = 'completed'
    completedFrame.completedAt = completed.updatedAt
    Object.assign(completedAttempt, {
      status: 'completed',
      endedAt: completed.updatedAt,
      terminalMessageId: 'child-a-durable-answer'
    })
    completedBranch.headMessageId = 'child-a-durable-answer'
    completed.conversationGraph.messages.push({
      id: 'child-a-durable-answer',
      role: 'agent',
      content: 'Durable child evidence',
      status: 'complete',
      eventIds: [],
      responseToMessageId: 'child-a-prompt',
      createdAt: completed.updatedAt,
      updatedAt: completed.updatedAt,
      agentFrameId: 'child-a',
      introducedOnBranchId: 'child-a-branch',
      parentMessageId: 'child-a-prompt',
      runtimeSegmentId: 'runtime-a'
    })

    await act(async () => {
      useSessionStore.setState({ sessions: [completed] })
    })

    expect(screen.getByText('Durable child evidence')).toBeTruthy()
    expect(screen.queryByText('Saved result available below.')).toBeNull()
    expect(
      screen.getByText('Result saved below; check the Main Agent conversation for receipt.')
    ).toBeTruthy()
    expect(screen.queryByText('Thinking')).toBeNull()
  })

  it('does not read hidden restored tabs, then hydrates only the activated Session once', async () => {
    const durable = createSession()
    useSessionStore.setState({
      sessions: [
        {
          ...durable,
          contentLoaded: false,
          conversationGraph: undefined,
          runtimeContext: undefined
        }
      ]
    })
    let finish!: (value: ChatSession) => void
    const loadOne = vi.fn(
      () =>
        new Promise<ChatSession>((resolve) => {
          finish = resolve
        })
    )
    const loadAll = vi.fn()
    vi.stubGlobal('api', { ...window.api, sessions: { ...window.api.sessions, loadOne, loadAll } })
    const item = {
      id: 'tool:session-1:subagents',
      type: 'tool' as const,
      toolKind: 'subagents' as const,
      title: 'Subagents',
      sessionId: durable.id,
      projectId: durable.projectId,
      selectedAgentFrameId: 'child-a'
    }
    const surface = (active: boolean): React.JSX.Element => (
      <StrictMode>
        <SubagentPreview item={item} isActive={active} />
        {Array.from({ length: 20 }, (_, index) => (
          <SubagentPreview
            key={index}
            item={{ ...item, id: `hidden-${index}`, sessionId: `hidden-session-${index}` }}
            isActive={false}
          />
        ))}
      </StrictMode>
    )
    const view = renderSurface(surface(false))
    expect(loadOne).not.toHaveBeenCalled()
    expect(loadAll).not.toHaveBeenCalled()
    view.rerender(surface(true))
    expect(loadOne).toHaveBeenCalledExactlyOnceWith({
      projectId: durable.projectId,
      sessionId: durable.id
    })
    expect(screen.queryByRole('alert')).toBeNull()
    view.rerender(surface(false))
    view.rerender(surface(true))
    expect(loadOne).toHaveBeenCalledTimes(1)
    await act(async () => {
      finish(durable)
    })
    view.rerender(surface(false))
    view.rerender(surface(true))
    expect(loadOne).toHaveBeenCalledTimes(1)
    expect(loadAll).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps an opened transcript visible when its Session becomes a summary between tab visits', async () => {
    const durable = createSession()
    useSessionStore.setState({ sessions: [durable] })
    const item = createSessionSubagentsPreviewItem(durable.id, durable.projectId, 'child-a')
    let fail!: (reason: Error) => void
    const loadOne = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<ChatSession>((_resolve, reject) => {
            fail = reject
          })
      )
      .mockResolvedValue(durable)
    vi.stubGlobal('api', {
      ...window.api,
      sessions: { ...window.api.sessions, loadOne }
    })
    const view = renderSurface(<SubagentPreview item={item} isActive />)
    expect(screen.getByText('Fourteen strong studies remain.')).toBeTruthy()

    view.rerender(<SubagentPreview item={item} isActive={false} />)
    act(() => {
      useSessionStore.setState({
        sessions: [
          {
            ...durable,
            contentLoaded: false,
            conversationGraph: undefined,
            runtimeContext: undefined
          }
        ]
      })
    })
    expect(loadOne).not.toHaveBeenCalled()
    view.rerender(<SubagentPreview item={item} isActive />)
    expect(loadOne).toHaveBeenCalledExactlyOnceWith({
      projectId: durable.projectId,
      sessionId: durable.id
    })
    expect(screen.getByText('Fourteen strong studies remain.')).toBeTruthy()
    expect(screen.queryByText('Loading…')).toBeNull()

    await act(async () => fail(new Error('read failed')))
    expect(screen.getByText('Fourteen strong studies remain.')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('could not be read')
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Retry Subagent preview' }))
    )
    expect(loadOne).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('Fourteen strong studies remain.')).toBeTruthy()
  })

  it('automatically loads an initially visible restored tab and retries only on request after failure', async () => {
    const durable = createSession()
    useSessionStore.setState({ sessions: [] })
    const loadOne = vi
      .fn()
      .mockRejectedValueOnce(new Error('read failed'))
      .mockResolvedValue(durable)
    const loadAll = vi.fn()
    vi.stubGlobal('api', { ...window.api, sessions: { ...window.api.sessions, loadOne, loadAll } })
    const item = {
      id: 'tool:session-1:subagents',
      type: 'tool' as const,
      toolKind: 'subagents' as const,
      title: 'Subagents',
      sessionId: durable.id,
      projectId: durable.projectId,
      selectedAgentFrameId: 'child-a'
    }
    const view = renderSurface(
      <StrictMode>
        <SubagentPreview item={item} />
      </StrictMode>
    )
    await act(async () => {})
    expect(loadOne).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alert').textContent).toContain('could not be read')
    view.rerender(
      <StrictMode>
        <SubagentPreview item={item} isActive={false} />
      </StrictMode>
    )
    view.rerender(
      <StrictMode>
        <SubagentPreview item={item} />
      </StrictMode>
    )
    expect(loadOne).toHaveBeenCalledTimes(1)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry Subagent preview' }))
    })
    expect(loadOne).toHaveBeenCalledTimes(2)
    expect(loadAll).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('recovers the selected Frame without waiting for unrelated Session history', async () => {
    const durable = createSession()
    const incomplete = createSession()
    incomplete.conversationGraph!.frames = incomplete.conversationGraph!.frames.filter(
      (frame) => frame.id !== 'child-a'
    )
    useSessionStore.setState({ sessions: [incomplete] })
    let releaseCatalog!: () => void
    const catalogGate = new Promise<void>((resolve) => {
      releaseCatalog = resolve
    })
    vi.stubGlobal('api', {
      ...window.api,
      sessions: {
        ...window.api.sessions,
        loadAll: async () => {
          await catalogGate
          return { sessions: [durable] }
        },
        loadOne: async (request: { projectId: string; sessionId: string }) =>
          request.projectId === durable.projectId && request.sessionId === durable.id
            ? durable
            : undefined
      }
    })
    renderSurface(
      <SubagentPreview
        item={{
          id: 'tool:session-1:subagents',
          type: 'tool',
          toolKind: 'subagents',
          title: 'Subagents',
          sessionId: durable.id,
          selectedAgentFrameId: 'child-a'
        }}
      />
    )
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Retry Subagent preview' }))
      })
      expect(
        screen.queryByRole('alert') === null,
        'selected Frame remains blocked by unrelated history'
      ).toBe(true)
    } finally {
      await act(async () => {
        releaseCatalog()
      })
    }
  })

  it('recovers a restored legacy tab before its Session owner is known', async () => {
    useSessionStore.setState({ sessions: [] })
    vi.stubGlobal('api', {
      ...window.api,
      sessions: { ...window.api.sessions, loadAll: async () => ({ sessions: [createSession()] }) }
    })
    renderSurface(
      <SubagentPreview
        item={{
          id: 'tool:session-1:subagents',
          type: 'tool',
          toolKind: 'subagents',
          title: 'Subagents',
          sessionId: 'session-1',
          selectedAgentFrameId: 'child-a'
        }}
      />
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry Subagent preview' }))
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('offers Retry when the selected durable Frame cannot be read', () => {
    renderSurface(
      <SubagentPreview
        item={{
          id: 'tool:session-1:subagents',
          type: 'tool',
          toolKind: 'subagents',
          title: 'Subagents',
          sessionId: 'session-1',
          selectedAgentFrameId: 'missing'
        }}
      />
    )

    expect(screen.getByRole('alert').textContent).toContain('could not be read')
    expect(screen.getByRole('button', { name: 'Retry Subagent preview' }).className).toContain(
      'focus-visible:keyboard-focus'
    )
  })

  it('hides the notice without an admission rejection', () => {
    renderSurface(
      <SubagentAvailabilityNotice onTurnOnDelegation={vi.fn()} onOpenSettings={vi.fn()} />
    )
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('routes a Delegation-policy rejection to the composer agent controls menu', () => {
    const onTurnOnDelegation = vi.fn()
    renderSurface(
      <SubagentAvailabilityNotice
        unavailable={{
          kind: 'delegation-disabled',
          reason: 'Delegation is disabled for this Session.'
        }}
        onTurnOnDelegation={onTurnOnDelegation}
        onOpenSettings={vi.fn()}
      />
    )

    expect(screen.getByRole('status').textContent).toContain(
      'Delegation is off for this conversation'
    )
    // The agent-facing rejection text is restated for the user, not rendered verbatim.
    expect(screen.getByRole('status').textContent).not.toContain(
      'Delegation is disabled for this Session.'
    )
    expect(screen.getByRole('status').textContent).toContain(
      'The agent cannot create new Subagents. Enable Delegation from the composer agent controls menu.'
    )
    const turnOnButton = screen.getByRole('button', { name: 'Turn on Delegation' })
    expect(turnOnButton.className).toContain('focus-visible:keyboard-focus')
    fireEvent.click(turnOnButton)
    expect(onTurnOnDelegation).toHaveBeenCalledOnce()
  })

  it('routes a configuration unavailability to Settings with its user-facing reason', () => {
    const onOpenSettings = vi.fn()
    renderSurface(
      <SubagentAvailabilityNotice
        unavailable={{
          kind: 'unavailable',
          reason:
            'The configured Subagent model is unavailable. Open Settings → Model → Scenario models and choose an available model.'
        }}
        onTurnOnDelegation={vi.fn()}
        onOpenSettings={onOpenSettings}
      />
    )

    expect(screen.getByRole('status').textContent).toContain(
      'Subagents unavailable for this configuration'
    )
    expect(screen.getByRole('status').textContent).toContain(
      'The configured Subagent model is unavailable.'
    )
    const settingsButton = screen.getByRole('button', { name: 'Open Settings' })
    expect(settingsButton.className).toContain('focus-visible:keyboard-focus')
    fireEvent.click(settingsButton)
    expect(onOpenSettings).toHaveBeenCalledOnce()
  })

  it('renders the same Frame selector and close controls in the mobile Preview sheet', () => {
    usePreviewWorkbenchStore.getState().upsertAndActivateItem({
      id: 'tool:session-1:subagents',
      type: 'tool',
      toolKind: 'subagents',
      title: 'Subagents',
      sessionId: 'session-1',
      projectId: 'project-1',
      selectedAgentFrameId: 'child-a'
    })
    renderSurface(<MobilePreviewSheet open onClose={vi.fn()} />)

    const sheet = screen.getByTestId('mobile-preview-sheet')
    expect(within(sheet).getByLabelText('Subagent Frame')).toBeTruthy()
    expect(within(sheet).getByRole('button', { name: 'Close Subagents preview' })).toBeTruthy()
    expect(within(sheet).getByText('Fourteen strong studies remain.')).toBeTruthy()
  })
})
