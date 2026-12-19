// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  batchComposerDraftWrites,
  configureComposerDraftStorage,
  readComposerDraft,
  writeComposerDraft,
  writeComposerDraftSettings,
  readComposerDraftSettings,
  removeComposerDraftSettings,
  revokeComposerDraftStorage,
  removeComposerDrafts,
  flushComposerDrafts,
  preserveComposerDraftsForRecovery
} from './composer-draft-storage'
import { createSessionDiscussionAnnotation } from './session-discussion-annotation'
import type { ComposerDraft } from './workspace-composer-upload-controller'
const draft = (text: string): ComposerDraft => ({
  doc: { nodes: [{ type: 'text', text }] },
  annotations: [],
  attachments: [],
  attachmentTransfers: [],
  automaticReadingEnabled: true
})
afterEach(() => {
  vi.restoreAllMocks()
  revokeComposerDraftStorage()
  sessionStorage.clear()
  localStorage.clear()
})
describe('composer refresh storage', () => {
  it('restores desktop drafts after a new browser session without sharing Web tab storage', () => {
    configureComposerDraftStorage('desktop-profile', 'profile')
    writeComposerDraft('project', 'session', draft('unsent across update'))
    sessionStorage.clear()
    configureComposerDraftStorage('desktop-profile', 'profile')
    expect(readComposerDraft('project', 'session', 'retry')?.doc.nodes).toEqual([
      { type: 'text', text: 'unsent across update' }
    ])
    configureComposerDraftStorage('web-principal')
    expect(readComposerDraft('project', 'session', 'retry')).toBeUndefined()
    configureComposerDraftStorage('desktop-profile', 'profile')
    expect(readComposerDraft('project', 'session', 'retry')?.doc.nodes).toEqual([
      { type: 'text', text: 'unsent across update' }
    ])
    writeComposerDraft('project', 'session', draft(''))
    configureComposerDraftStorage('desktop-profile', 'profile')
    expect(readComposerDraft('project', 'session', 'retry')).toBeUndefined()
  })
  it('retains settings across empty content writes and clears them when a draft key is reused', () => {
    const key = 'new:project'
    const settings = {
      permission: 'ask' as const,
      autoReview: true,
      enabledHosts: ['host'],
      selectedHosts: ['host'],
      delegation: 'deny' as const
    }
    configureComposerDraftStorage('profile', 'profile')
    writeComposerDraftSettings('project', key, settings)
    writeComposerDraft('project', key, draft(''))
    configureComposerDraftStorage('profile', 'profile')
    expect(readComposerDraftSettings('project', key)).toEqual(settings)
    expect(readComposerDraft('project', key, 'retry')).toBeUndefined()
    removeComposerDraftSettings('project', key)
    configureComposerDraftStorage('profile', 'profile')
    expect(readComposerDraftSettings('project', key)).toBeUndefined()
    expect(flushComposerDrafts().count).toBe(0)
  })
  it('restores long paste text, pending states and receipts without trusting saved attachment paths', () => {
    configureComposerDraftStorage('host/principal')
    const value = draft('before ')
    value.doc.nodes.push({ type: 'pasted-text', id: 'paste', text: 'long text'.repeat(1000) })
    value.attachments.push({
      id: 'file',
      name: 'data.csv',
      originalName: 'data.csv',
      sessionId: '.pending',
      path: '/untrusted',
      size: 4,
      draftReceipt: 'signed-receipt'
    })
    value.attachmentTransfers.push({
      transferId: 'job',
      name: 'pending.csv',
      totalBytes: 8,
      receivedBytes: 2,
      status: 'uploading'
    })
    writeComposerDraft('project', 'session', value)
    expect(sessionStorage.getItem('open-science-composer-drafts-v1')).not.toContain('/untrusted')
    configureComposerDraftStorage('host/principal')
    const restored = readComposerDraft('project', 'session', 'retry')!
    expect(restored.doc.nodes).toEqual([
      { type: 'text', text: 'before ' + 'long text'.repeat(1000) }
    ])
    expect(restored.attachments).toEqual([])
    expect(restored.attachmentTransfers).toEqual([
      expect.objectContaining({
        name: 'data.csv',
        recoveryReceipt: 'signed-receipt',
        status: 'error'
      }),
      expect.objectContaining({ name: 'pending.csv', status: 'error', error: 'retry' })
    ])
  })
  it('isolates project, host and pairing identity and clears revoked access', () => {
    configureComposerDraftStorage('host/principal-a')
    writeComposerDraft('project-a', 'same-session', draft('secret'))
    expect(readComposerDraft('project-b', 'same-session', 'retry')).toBeUndefined()
    configureComposerDraftStorage('host/principal-b')
    expect(flushComposerDrafts().count).toBe(0)
    configureComposerDraftStorage('host/principal-a')
    expect(flushComposerDrafts().count).toBe(0)
    writeComposerDraft('project-a', 'same-session', draft('secret'))
    revokeComposerDraftStorage()
    writeComposerDraft('project-a', 'same-session', draft('late write'))
    expect(sessionStorage.getItem('open-science-composer-drafts-v1')).toBeNull()
  })
  it('preserves drafts only for the same authorization scope during recovery', () => {
    configureComposerDraftStorage('host/principal-a')
    writeComposerDraft('project', 'session', draft('keep me'))
    preserveComposerDraftsForRecovery()

    configureComposerDraftStorage('host/principal-a')
    expect(readComposerDraft('project', 'session', 'retry')?.doc.nodes).toEqual([
      { type: 'text', text: 'keep me' }
    ])
    expect(sessionStorage.getItem('open-science-composer-drafts-recovery-v1')).toBeNull()

    configureComposerDraftStorage('host/principal-a')
    writeComposerDraft('project', 'session', draft('discard me'))
    preserveComposerDraftsForRecovery()
    configureComposerDraftStorage('host/principal-b')
    expect(readComposerDraft('project', 'session', 'retry')).toBeUndefined()
  })
  it('does not revive deleted sessions or projects from late writes', () => {
    configureComposerDraftStorage('scope')
    writeComposerDraft('p', 's', draft('old'))
    removeComposerDrafts('p', 's')
    writeComposerDraft('p', 's', draft('late'))
    expect(flushComposerDrafts().count).toBe(0)
    writeComposerDraft('p', 'new:p', draft('new'))
    removeComposerDrafts('p')
    writeComposerDraft('p', 'new:p', draft('late'))
    expect(flushComposerDrafts().count).toBe(0)
  })
  it('removes deleted replay steps from parked and recovery drafts, even after a late write', () => {
    configureComposerDraftStorage('scope', 'profile')
    const step = (
      projectId: string,
      sourceSessionId: string
    ): ComposerDraft['annotations'][number] =>
      createSessionDiscussionAnnotation(
        {
          projectId,
          sourceSessionId,
          sourceTitle: 'Research',
          stepTitle: 'Selected step',
          branchId: 'main',
          stepId: 'step',
          stepOffsetMs: 0,
          fingerprint: 'fp',
          excerpt: 'Selected evidence',
          evidence: [{ kind: 'message', id: 'msg', projectId, sessionId: sourceSessionId }]
        },
        'snapshot'
      )!
    const deleted = step('p', 'import-a')
    const other = step('p', 'import-b')
    const foreign = step('q', 'import-a')
    const saved = draft('Keep my question')
    saved.annotations = [deleted, other, foreign]
    saved.attachmentTransfers.push({
      transferId: 'file',
      name: 'data.csv',
      totalBytes: 8,
      receivedBytes: 1,
      status: 'uploading'
    })
    writeComposerDraft('p', 'new:p', saved)
    writeComposerDraft('p', 'only-step', { ...draft(''), annotations: [deleted] })
    preserveComposerDraftsForRecovery()
    removeComposerDrafts('p', 'import-a')
    writeComposerDraft('p', 'new:p', saved)
    expect(readComposerDraft('p', 'new:p', 'retry')?.annotations).toEqual([other, foreign])
    configureComposerDraftStorage('scope', 'profile')
    expect(readComposerDraft('p', 'only-step', 'retry')).toBeUndefined()
    expect(readComposerDraft('p', 'new:p', 'retry')).toMatchObject({
      doc: saved.doc,
      annotations: [other, foreign],
      attachmentTransfers: [expect.objectContaining({ name: 'data.csv' })]
    })
  })
  it('retains exportable text when storage refuses writes', () => {
    configureComposerDraftStorage('scope')
    vi.spyOn(Object.getPrototypeOf(sessionStorage), 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    writeComposerDraft('p', 's', draft('copy me'))
    expect(flushComposerDrafts()).toMatchObject({ failed: true, count: 1, text: 'p\ns\ncopy me' })
  })
  it('removes stale saved text when a cleared draft cannot be persisted', () => {
    configureComposerDraftStorage('scope')
    writeComposerDraft('p', 's', draft('already sent'))
    vi.spyOn(Object.getPrototypeOf(sessionStorage), 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    writeComposerDraft('p', 's', draft(''))
    expect(sessionStorage.getItem('open-science-composer-drafts-v1')).toBeNull()
    expect(flushComposerDrafts()).toMatchObject({ failed: true, count: 0 })
  })

  it('ignores corrupt and unsupported formats', () => {
    sessionStorage.setItem('open-science-composer-drafts-v1', '{bad')
    expect(() => configureComposerDraftStorage('scope')).not.toThrow()
    expect(readComposerDraft('p', 's', 'retry')).toBeUndefined()
  })

  it('coalesces batched draft writes into a single storage write and skips identical saves', () => {
    configureComposerDraftStorage('scope')
    const setItem = vi.spyOn(Object.getPrototypeOf(sessionStorage), 'setItem')

    batchComposerDraftWrites(() => {
      writeComposerDraft('p', 's1', draft('first'))
      writeComposerDraft('p', 's2', draft('second'))
      writeComposerDraft('p', 's1', draft('first updated'))
    })

    expect(setItem).toHaveBeenCalledTimes(1)
    expect(readComposerDraft('p', 's1', 'retry')?.doc.nodes).toEqual([
      { type: 'text', text: 'first updated' }
    ])
    expect(readComposerDraft('p', 's2', 'retry')?.doc.nodes).toEqual([
      { type: 'text', text: 'second' }
    ])

    // Writing an identical payload skips redundant storage writes.
    setItem.mockClear()
    writeComposerDraft('p', 's1', draft('first updated'))
    expect(setItem).not.toHaveBeenCalled()

    // After a storage failure, retrying a changed payload writes again once storage recovers.
    setItem.mockImplementationOnce(() => {
      throw new Error('quota')
    })
    writeComposerDraft('p', 's1', draft('failed save'))
    expect(setItem).toHaveBeenCalledTimes(1)
    expect(flushComposerDrafts().failed).toBe(true)
    writeComposerDraft('p', 's1', draft('failed save'))
    expect(setItem).toHaveBeenCalledTimes(2)
    expect(flushComposerDrafts().failed).toBe(false)
  })
})
