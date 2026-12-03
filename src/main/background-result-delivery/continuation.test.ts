import { describe, expect, it } from 'vitest'

import { createLinearConversationGraph } from '../../shared/conversation-graph'
import type { PersistedChatSession } from '../../shared/session-persistence'
import {
  buildAgentResultContinuationPrompt,
  readSavedAgentResultContinuation
} from './continuation'

const prompt = {
  id: 'continuation-1',
  role: 'user' as const,
  status: 'complete',
  content: 'Background result 1',
  agentFrameId: 'frame-1',
  introducedOnBranchId: 'branch-1',
  runtimeSegmentId: 'segment-1',
  attribution: {
    kind: 'application',
    feature: 'background-results',
    purpose: 'agent-result-delivery',
    deliveryKey: 'agent-result-delivery:continuation-1',
    deliveryIds: ['local-run:run-1']
  }
}
const reply = {
  id: 'reply-1',
  role: 'agent' as const,
  status: 'complete',
  content: 'Result explained.',
  responseToMessageId: 'continuation-1'
}

describe('readSavedAgentResultContinuation', () => {
  it('keeps the persisted payload even when the prompt has no completed Agent reply', () => {
    const payload = { text: prompt.content, deliveryIds: ['local-run:run-1'], reusable: false }
    expect(readSavedAgentResultContinuation([prompt, reply], prompt.id)).toEqual({
      ...payload,
      complete: true
    })
    expect(readSavedAgentResultContinuation([reply], prompt.id)).toBeUndefined()
    expect(readSavedAgentResultContinuation([prompt], prompt.id)).toEqual({
      ...payload,
      complete: false
    })
  })

  it('does not treat a reply to an unrelated prompt as a delivered result', () => {
    expect(
      readSavedAgentResultContinuation([{ ...prompt, attribution: undefined }, reply], prompt.id)
    ).toMatchObject({ deliveryIds: [], complete: false })
  })

  it('only reuses a saved prompt on the active frame, branch and segment', () => {
    const path = { agentFrameId: 'frame-1', branchId: 'branch-1', runtimeSegmentId: 'segment-1' }
    expect(readSavedAgentResultContinuation([prompt], prompt.id, path)?.reusable).toBe(true)
    expect(
      readSavedAgentResultContinuation([prompt], prompt.id, { ...path, branchId: 'fork' })?.reusable
    ).toBe(false)
    expect(
      readSavedAgentResultContinuation([prompt], prompt.id, { ...path, runtimeSegmentId: 'new' })
        ?.reusable
    ).toBe(false)
  })
})

describe('buildAgentResultContinuationPrompt', () => {
  it('preserves active conversation ancestry for the delivery turn', () => {
    const messages: PersistedChatSession['messages'] = [
      {
        id: 'original-prompt',
        role: 'user',
        content: 'Run it.',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 'original-reply',
        role: 'agent',
        content: 'Submitted.',
        status: 'complete',
        responseToMessageId: 'original-prompt',
        eventIds: [],
        createdAt: 2,
        updatedAt: 2
      }
    ]
    const session: PersistedChatSession = {
      id: 'session-1',
      projectId: 'project-1',
      title: 'Background analysis',
      cwd: '/workspace',
      status: 'idle',
      messages,
      conversationGraph: createLinearConversationGraph({
        sessionId: 'session-1',
        messages,
        frameworkId: 'opencode',
        providerId: 'provider-1',
        model: 'model-1',
        createdAt: 1,
        updatedAt: 2
      }),
      createdAt: 1,
      updatedAt: 2
    }
    expect(
      buildAgentResultContinuationPrompt(session, {
        sessionId: 'session-1',
        text: 'Outcomes available.',
        continuationMessageId: 'delivery-prompt'
      }).provenanceContext
    ).toMatchObject({
      promptMessageId: 'delivery-prompt',
      runtimeSegmentId: 'runtime-segment-session-1'
    })
  })
})
