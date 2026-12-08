import { describe, expect, it } from 'vitest'
import type { PersistedChatMessage } from './session-message-contract'
import { canResendConversationPrompt, recoverableConversationPrompt } from './conversation-recovery'
import {
  materializeSessionConversationGraph,
  setTurnOutcome,
  createSessionFile,
  decodeSessionFile,
  type PersistedChatSession
} from './session-persistence'

const fixture = (): PersistedChatSession =>
  materializeSessionConversationGraph({
    id: 's',
    projectId: 'p',
    title: 'Request',
    cwd: '/workspace',
    status: 'error',
    createdAt: 1,
    updatedAt: 2,
    messages: [
      {
        id: 'prompt',
        role: 'user',
        content: 'Analyze',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      }
    ]
  })

describe('durable conversation recovery evidence', () => {
  it('never treats missing output or admission evidence as permission to resend', () => {
    const session = fixture()
    expect(recoverableConversationPrompt(session)?.id).toBe('prompt')
    expect(canResendConversationPrompt(session, session.messages[0])).toBe(false)
  })

  it('resends only a definitive pre-dispatch failure and keeps that evidence through restart', () => {
    const session = setTurnOutcome(fixture(), 'prompt', {
      kind: 'failed',
      settledAt: 2,
      execution: 'not-started'
    })
    const decoded = decodeSessionFile(createSessionFile(session))
    if (decoded.status !== 'ok') throw new Error('Expected valid session')
    const restored = decoded.session
    expect(canResendConversationPrompt(restored, restored.messages[0])).toBe(true)
  })

  it.each(['app-restart', 'connection-lost'] as const)(
    'keeps %s uncertainty after a later pre-dispatch failure and restart',
    (cause) => {
      const interrupted = setTurnOutcome(fixture(), 'prompt', {
        kind: 'interrupted',
        settledAt: 2,
        cause,
        recovery: 'resume'
      })
      const failed = setTurnOutcome(interrupted, 'prompt', {
        kind: 'failed',
        settledAt: 3,
        execution: 'not-started'
      })
      const decoded = decodeSessionFile(createSessionFile(failed))
      if (decoded.status !== 'ok') throw new Error('Expected valid session')
      const restored = decoded.session
      expect(restored.messages[0].failureHistory).toMatchObject([{ kind: 'interrupted', cause }])
      expect(canResendConversationPrompt(restored, restored.messages[0])).toBe(false)
    }
  )

  it.each([null, { kind: 'interrupted', settledAt: 1 }, [{ kind: 'unknown' }]])(
    'treats a malformed persisted failure history as uncertain (%j)',
    (failureHistory) => {
      const session = setTurnOutcome(fixture(), 'prompt', {
        kind: 'failed',
        settledAt: 2,
        execution: 'not-started'
      })
      const envelope = createSessionFile(session)
      Object.assign(envelope.session.messages[0], { failureHistory })
      Object.assign(envelope.session.conversationGraph.messages[0], { failureHistory })
      const decoded = decodeSessionFile(envelope)
      if (decoded.status !== 'ok') throw new Error('Expected valid session')
      expect(canResendConversationPrompt(decoded.session, decoded.session.messages[0])).toBe(false)
    }
  )

  it('retains uncertain dispatch even when multiple attempts share a timestamp', () => {
    const preDispatch = { kind: 'failed', settledAt: 2, execution: 'not-started' } as const
    const first = setTurnOutcome(fixture(), 'prompt', preDispatch)
    const uncertain = setTurnOutcome(first, 'prompt', { kind: 'failed', settledAt: 2 })
    const latest = setTurnOutcome(uncertain, 'prompt', preDispatch)
    expect(canResendConversationPrompt(latest, latest.messages[0])).toBe(false)
  })

  it('keeps inherited fork failures historical even with an explicit resume marker', () => {
    const session = fixture()
    session.forkHeadMessageId = 'prompt'
    expect(recoverableConversationPrompt(session)).toBeUndefined()
    session.resumeRecovery = {
      kind: 'resume-required',
      cause: 'app-restart',
      promptMessageId: 'prompt'
    }
    expect(recoverableConversationPrompt(session)).toBeUndefined()
  })

  it.each<Pick<PersistedChatMessage, 'content' | 'images'>>([
    { content: 'Completed analysis' },
    { content: '', images: [{ id: 'image', data: 'AA==', mimeType: 'image/png', byteLength: 1 }] }
  ])(
    'never resends an observed reply even if a later failure was before dispatch (%j)',
    (reply) => {
      const session = setTurnOutcome(fixture(), 'prompt', {
        kind: 'failed',
        settledAt: 2,
        execution: 'not-started'
      })
      session.conversationGraph!.messages.push({
        ...session.conversationGraph!.messages[0],
        id: 'reply',
        role: 'agent',
        responseToMessageId: 'prompt',
        ...reply
      })
      expect(canResendConversationPrompt(session, session.messages[0])).toBe(false)
    }
  )

  it('does not grant model recovery to a publication failure or an older failed turn', () => {
    const publication = setTurnOutcome(fixture(), 'prompt', {
      kind: 'failed',
      settledAt: 2,
      recovery: 'retry-artifact-publication'
    })
    expect(recoverableConversationPrompt(publication)).toBeUndefined()
    const graph = publication.conversationGraph!
    const first = graph.messages[0]
    graph.messages.push({
      ...first,
      id: 'next',
      content: 'New request',
      parentMessageId: first.id,
      turnOutcome: undefined
    })
    graph.branches[0].headMessageId = 'next'
    expect(recoverableConversationPrompt(publication, first.id)).toBeUndefined()
  })
})
