import { describe, expect, it } from 'vitest'
import { hydrateSession, type ChatSession } from './session-store-persistence-owner'
import {
  projectCompactionStarted,
  projectCompactionFinished
} from './session-store-run-terminal-helpers'
import { createInitialSessionState, useSessionStore } from './session-store'
import { copySnapshotMessage, createPersistedUpload } from './session-store-message-graph-helpers'

const sourceSession = (): ChatSession =>
  hydrateSession({
    id: 'session-1',
    projectId: 'project-1',
    title: 'Analysis',
    cwd: '/workspace',
    status: 'error',
    error: 'Context window exceeded',
    failure: { category: 'service' as const, diagnostics: {} },
    messages: [
      {
        id: 'prompt',
        role: 'user',
        content: 'Analyze data',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1,
        turnOutcome: {
          kind: 'failed',
          settledAt: 2,
          error: 'Context window exceeded',
          failure: { category: 'service' as const, diagnostics: {} }
        }
      }
    ],
    createdAt: 1,
    updatedAt: 2
  })

describe('compaction command gate', () => {
  it('copies harness evidence independently and retains its historical origin', () => {
    const source = sourceSession().messages[0]
    source.role = 'agent'
    source.harnessTurn = {
      schemaVersion: 1,
      status: 'interrupted',
      attemptedRequests: 0,
      requests: [],
      scope: {
        projectId: 'project-1',
        sessionId: 'session-1',
        agentFrameId: 'frame',
        messageBranchId: 'branch',
        promptMessageId: 'prompt',
        messageId: source.id,
        generation: 'generation',
        route: {
          id: 'route',
          providerId: 'provider',
          configRevision: 1,
          model: 'model',
          protocol: 'chat-completions'
        }
      }
    }
    source.harnessTurnInvalid = true
    const copied = copySnapshotMessage(source, 0, 'session-1')
    expect(copied.harnessTurn).toEqual(source.harnessTurn)
    expect(copied.harnessTurnInvalid).toBe(true)
    expect(copied.usageOrigin).toEqual({ sessionId: 'session-1', messageId: source.id })
    copied.harnessTurn!.scope.generation = 'modified-copy'
    expect(source.harnessTurn.scope.generation).toBe('generation')
  })
  it('retains the OCR requirement marker when projecting an uploaded attachment', () => {
    const upload = createPersistedUpload({
      id: 'upload-1',
      sessionId: 'session-1',
      name: 'scan.pdf',
      originalName: 'scan.pdf',
      mimeType: 'application/pdf',
      size: 128,
      versionId: 'version-1',
      pdfOcrRequired: true
    })

    expect(upload.pdfOcrRequired).toBe(true)
  })
  it('retains the Main terminal outcome and transcript across a failed control command', () => {
    const source = sourceSession()
    const started = projectCompactionStarted(source)
    expect(started).toEqual({ ...source, compacting: true })
    expect(started.messages).toBe(source.messages)
    expect(started.conversationGraph).toBe(source.conversationGraph)
    expect(projectCompactionFinished(started)).toEqual(source)
  })

  it('does not release an admitted run to admit automatic recovery', () => {
    const source = {
      ...sourceSession(),
      status: 'running' as const,
      activeRun: { promptMessageId: 'prompt', startedAt: 3 }
    }
    expect(projectCompactionStarted(source)).toBe(source)
  })

  it('uses ordinary transient projection without materializing or settling streaming state', () => {
    const source = sourceSession()
    useSessionStore.setState({ ...createInitialSessionState(), sessions: [source] })
    useSessionStore.getState().beginCompaction(source.id)
    const gated = useSessionStore.getState().sessions[0]
    expect(gated.messages).toBe(source.messages)
    expect(gated.status).toBe(source.status)
    expect(gated.error).toBe(source.error)
    useSessionStore.getState().finishCompaction(source.id)
    expect(useSessionStore.getState().sessions[0]).toEqual(source)
  })
})
