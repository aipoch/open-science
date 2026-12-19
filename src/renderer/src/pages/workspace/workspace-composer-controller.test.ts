import { useSettingsStore } from '@/stores/settings-store'
// @vitest-environment jsdom
import { literatureItemInputSchema } from '@aipoch/literature-library/item'
import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  configureComposerDraftStorage,
  flushComposerDrafts,
  revokeComposerDraftStorage
} from './composer-draft-storage'

import type { CustomizePrefillIntent, WslSupportPrefillIntent } from '@/stores/navigation-store'
import {
  createInitialPreviewWorkbenchState,
  createPendingPdfContext,
  pendingPdfContextSelections,
  usePreviewWorkbenchStore,
  type PendingPdfContextSelection
} from '@/stores/preview-workbench-store'
import {
  ANNOTATION_LIMITS,
  type PdfAnnotation,
  type TextAnnotation
} from '../../../../shared/annotations'
import {
  SessionSizeLimitError,
  type SessionPdfContext
} from '../../../../shared/session-persistence'
import type { UploadedAttachment } from '../../../../shared/uploads'
import { createLinearConversationGraph } from '../../../../shared/conversation-graph'

import type { UploadStagingApi } from './composer-upload-transfer'
import {
  docToText,
  docFromText,
  emptyDoc,
  type ComposerDoc,
  type ComposerPastedTextNode
} from './composer/composer-doc'
import type { ComposerHistoryEntry } from './composer/composer-history'
import { createSessionDiscussionAnnotation } from './session-discussion-annotation'
import { useWorkspaceComposerController } from './workspace-composer-controller'
import {
  WorkspaceComposerDraftsProvider,
  useWorkspaceComposerDrafts
} from './workspace-composer-drafts'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const textDoc = (text: string): ComposerDoc => ({ nodes: [{ type: 'text', text }] })

const annotation = (id = 'annotation-1'): TextAnnotation => ({
  id,
  kind: 'text',
  target: 'agent',
  quote: 'Quoted Agent response',
  source: { kind: 'agent-message', sessionId: 'session-a', messageId: 'message-a' }
})

const pastedDoc = (node: ComposerPastedTextNode): ComposerDoc => ({
  nodes: [{ type: 'text', text: 'before ' }, node, { type: 'text', text: ' after' }]
})

const deferred = <Value>(): {
  promise: Promise<Value>
  resolve: (value: Value) => void
  reject: (error: unknown) => void
} => {
  let resolve!: (value: Value) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<Value>((accept, decline) => {
    resolve = accept
    reject = decline
  })
  return { promise, resolve, reject }
}

const flushAsyncWork = async (): Promise<void> => {
  await act(async () => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve()
  })
}

const uploads = (
  stageLocalFile: UploadStagingApi['stageLocalFile'] = vi.fn().mockResolvedValue(null)
): UploadStagingApi & { claimLocalFile: () => Promise<void> } => ({
  stageLocalFile,
  beginTransfer: vi.fn(),
  appendTransfer: vi.fn(),
  getTransferStatus: vi.fn(),
  finishTransfer: vi.fn(),
  abortTransfer: vi.fn().mockResolvedValue(undefined),
  deleteUpload: vi.fn().mockResolvedValue(undefined),
  onTransferProgress: vi.fn(() => () => undefined),
  claimLocalFile: vi.fn().mockResolvedValue(undefined)
})

type ControllerHook = {
  owner: () => ReturnType<typeof useWorkspaceComposerDrafts>
  result: { current: ReturnType<typeof useWorkspaceComposerController> }
  selectProject: (projectId: string) => void
  selectDraft: (draftKey: string) => void
  selectSession: (
    session: Parameters<typeof useWorkspaceComposerController>[0]['activeSession']
  ) => void
  setCustomizePrefill: (prefill: CustomizePrefillIntent) => void
  setWslPrefill: (prefill: WslSupportPrefillIntent) => void
  remount: () => void
  unmount: () => void
}

const renderController = (
  uploadApi = uploads(),
  loadSkills: Parameters<
    typeof useWorkspaceComposerController
  >[0]['historyPolicy']['loadSkills'] = vi.fn().mockResolvedValue(undefined),
  historyEntries: ComposerHistoryEntry[] = [],
  // Pass null to exercise the new-conversation draft (no active Session); undefined selects the
  // default Session.
  activeSession: Parameters<typeof useWorkspaceComposerController>[0]['activeSession'] | null = {
    id: 'session-a',
    projectId: 'project'
  },
  onSessionSizeLimit?: (sessionId: string) => void,
  historyPolicy: Partial<
    Parameters<typeof useWorkspaceComposerController>[0]['historyPolicy']
  > = {},
  strictMode = false
): ControllerHook => {
  let currentDraftKey = 'session-a'
  let activeProjectId = 'project'
  let selectedActiveSession = activeSession ?? undefined
  let pendingCustomizePrefill: CustomizePrefillIntent | undefined
  let pendingWslSupportPrefill: WslSupportPrefillIntent | undefined
  const container = document.createElement('div')
  const root = createRoot(container)
  const result = {
    current: undefined as unknown as ReturnType<typeof useWorkspaceComposerController>
  }
  let owner!: ReturnType<typeof useWorkspaceComposerDrafts>
  const Harness = (): null => {
    owner = useWorkspaceComposerDrafts()
    result.current = useWorkspaceComposerController({
      currentDraftKey,
      newConversationDraftKey: 'new:project',
      activeProjectId,
      pendingCustomizePrefill,
      pendingWslSupportPrefill,
      onCustomizePrefillApplied: vi.fn(),
      onWslSupportPrefillApplied: vi.fn(),
      historyEntries,
      activeSession: selectedActiveSession,
      historyPolicy: {
        catalogSkillIds: new Set(),
        allowedSkillIds: undefined,
        skillCatalogReady: true,
        refreshSkillCatalog: Boolean(window.api?.settings?.listSkills),
        specialistCatalogReady: true,
        specialistId: undefined,
        loadSkills,
        loadSpecialists: vi.fn().mockResolvedValue(undefined),
        ...historyPolicy
      },
      canStageAttachments: true,
      supportsImageInput: true,
      uploads: uploadApi,
      onSessionSizeLimit
    })
    return null
  }
  const render = (visible = true): void => {
    const tree = createElement(
      WorkspaceComposerDraftsProvider,
      null,
      visible ? createElement(Harness) : null
    )
    act(() => root.render(strictMode ? createElement(StrictMode, null, tree) : tree))
  }
  render()
  return {
    result,
    owner: () => owner,
    selectProject: (projectId: string): void => {
      activeProjectId = projectId
      render()
    },
    selectDraft: (draftKey: string): void => {
      currentDraftKey = draftKey
      render()
    },
    selectSession: (session): void => {
      selectedActiveSession = session
      currentDraftKey = session?.id ?? 'new:project'
      render()
    },
    setCustomizePrefill: (prefill: CustomizePrefillIntent): void => {
      pendingCustomizePrefill = prefill
      pendingWslSupportPrefill = undefined
      currentDraftKey = 'new:project'
      render()
    },
    setWslPrefill: (prefill: WslSupportPrefillIntent): void => {
      pendingWslSupportPrefill = prefill
      pendingCustomizePrefill = undefined
      currentDraftKey = 'new:project'
      selectedActiveSession = undefined
      render()
    },
    remount: (): void => {
      render(false)
      render()
    },
    unmount: (): void => act(() => root.unmount())
  }
}

const mounted: Array<ReturnType<typeof renderController>> = []
const originalApi = window.api

afterEach(() => {
  vi.useRealTimers()
  for (const hook of mounted.splice(0)) hook.unmount()
  usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
  window.api = originalApi
  revokeComposerDraftStorage()
  sessionStorage.clear()
})

describe('workspace composer controller', () => {
  it('undoes only the parked dictation edit and redoes it without changing the other draft', () => {
    const hook = renderController()
    mounted.push(hook)
    const a = docFromText('Before.  After.'),
      next = docFromText('Before. speech After.'),
      b = docFromText('only B')
    act(() => hook.result.current.actions.changeDoc(a))
    hook.selectDraft('session-b')
    act(() => hook.result.current.actions.changeDoc(b))
    const owner = hook.owner(),
      parked = owner.draftsRef.current['session-a']
    owner.dictation.parkedUndo.set(next, { before: parked.doc, caret: { nodeIndex: 0, offset: 8 } })
    owner.draftsRef.current['session-a'] = { ...parked, doc: next }
    hook.selectDraft('session-a')
    expect(hook.result.current.view.doc).toEqual(next)
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    expect(hook.result.current.view.doc).toEqual(a)
    act(() => expect(hook.result.current.actions.redo()).toBe(true))
    expect(hook.result.current.view.doc).toEqual(next)
    hook.selectDraft('session-b')
    expect(hook.result.current.view.doc).toEqual(b)
  })
  it('retains the failed validation baseline across draft switches and captures repeated failures', () => {
    const hook = renderController(uploads(), undefined, [], null)
    mounted.push(hook)
    const provider = useSettingsStore.getState().providers[0]
    useSettingsStore.setState({ providers: [{ ...provider, id: 'provider', lastValidatedAt: 10 }] })
    act(() => hook.result.current.actions.setError('Authentication required'))
    expect(hook.result.current.view.errorProviderValidations).toEqual({ provider: 10 })
    hook.selectDraft('second')
    hook.selectDraft('first')
    expect(hook.result.current.view.errorProviderValidations).toEqual({ provider: 10 })
    useSettingsStore.setState({ providers: [{ ...provider, id: 'provider', lastValidatedAt: 30 }] })
    act(() => hook.result.current.actions.setError('Authentication required'))
    expect(hook.result.current.view.errorProviderValidations).toEqual({ provider: 30 })
    act(() => hook.result.current.actions.setError(null))
    expect(hook.result.current.view.errorProviderValidations).toBeUndefined()
  })

  it('rejects changing the parent, updates its step and preserves ordinary annotations through undo', () => {
    const hook = renderController(uploads(), undefined, [], null)
    mounted.push(hook)
    const selected = (sourceSessionId: string, stepId: string): TextAnnotation =>
      createSessionDiscussionAnnotation(
        {
          projectId: 'project',
          sourceSessionId,
          sourceTitle: sourceSessionId,
          fingerprint: 'fp',
          branchId: 'main',
          stepId,
          stepOffsetMs: 0,
          excerpt: '',
          evidence: [
            { kind: 'message', id: stepId, projectId: 'project', sessionId: sourceSessionId }
          ]
        },
        stepId
      )!
    const first = selected('source-a', 'first')
    const second = selected('source-a', 'second')
    const replacement = selected('source-b', 'replacement')
    act(() => {
      hook.result.current.actions.addAnnotation(annotation())
      hook.result.current.actions.addAnnotation(first)
      hook.result.current.actions.addAnnotation(second)
    })
    expect(hook.result.current.view.annotations).toEqual([annotation(), second])
    expect(hook.result.current.actions.addAnnotation(replacement)).toBe('invalid')
    expect(hook.result.current.view.annotations).toEqual([annotation(), second])
    act(() => hook.result.current.actions.undo())
    expect(hook.result.current.view.annotations).toEqual([annotation(), first])
  })

  it('protects ordinary and other-source drafts while permitting another step from the same source', () => {
    const hook = renderController()
    mounted.push(hook)
    const conflict = (): boolean =>
      hook.result.current.lifecycle.discussionDraftConflict('p', 'import-a')
    expect(conflict()).toBe(false)
    act(() => hook.result.current.actions.changeDoc(textDoc('Keep me')))
    expect(conflict()).toBe(true)
    const selected = (sourceSessionId: string): TextAnnotation =>
      createSessionDiscussionAnnotation(
        {
          projectId: 'p',
          sourceSessionId,
          branchId: 'main',
          stepId: 'step',
          stepOffsetMs: 0,
          sourceTitle: 'Study',
          excerpt: '',
          fingerprint: 'fp',
          evidence: [{ kind: 'message', id: 'm', projectId: 'p', sessionId: sourceSessionId }]
        },
        'snapshot'
      )!
    act(() => hook.result.current.actions.addAnnotation(selected('import-b')))
    expect(conflict()).toBe(true)
    expect(hook.result.current.actions.addAnnotation(selected('import-a'))).toBe('invalid')
    expect(conflict()).toBe(true)
  })

  it('replaces repeated Ask snapshots by logical step and keeps whole-research scope singular', () => {
    const hook = renderController(uploads(), undefined, [], null)
    mounted.push(hook)
    const selected = (
      stepId: string,
      snapshotId: string,
      scope?: 'session',
      branchId = 'main'
    ): TextAnnotation =>
      createSessionDiscussionAnnotation(
        {
          projectId: 'project',
          sourceSessionId: 'source',
          sourceTitle: 'Study',
          fingerprint: 'fp',
          branchId,
          stepId,
          stepOffsetMs: snapshotId.length,
          scope,
          excerpt: '',
          evidence: [{ kind: 'message', id: stepId, projectId: 'project', sessionId: 'source' }]
        },
        snapshotId
      )!
    const first = selected('one', 'first')
    const repeated = selected('one', 'new-snapshot')
    const second = selected('two', 'second')
    act(() => {
      hook.result.current.actions.addAnnotation(annotation())
      hook.result.current.actions.addAnnotation(first)
      hook.result.current.actions.addAnnotation(repeated)
      hook.result.current.actions.addAnnotation(second)
    })
    expect(hook.result.current.view.annotations).toEqual([annotation(), second])
    const whole = selected('one', 'whole', 'session')
    const wholeAgain = selected('one', 'whole-again', 'session')
    act(() => {
      hook.result.current.actions.addAnnotation(whole)
      hook.result.current.actions.addAnnotation(wholeAgain)
    })
    expect(hook.result.current.view.annotations).toEqual([annotation(), wholeAgain])
    act(() => hook.result.current.actions.addAnnotation(first))
    expect(hook.result.current.view.annotations).toEqual([annotation(), first])
    const alternative = selected('one', 'alternative', undefined, 'other')
    act(() => hook.result.current.actions.addAnnotation(alternative))
    expect(hook.result.current.view.annotations).toEqual([annotation(), alternative])
    act(() => hook.result.current.actions.undo())
    expect(hook.result.current.view.annotations).toEqual([annotation(), first])
  })

  it('keeps first-message PDF evidence with its draft through undo, switching and failed-send recovery', () => {
    const hook = renderController(uploads(), undefined, [], null)
    mounted.push(hook)
    hook.selectSession(undefined)
    const evidence: PdfAnnotation = {
      id: 'pdf-draft',
      kind: 'pdf',
      target: 'agent',
      source: {
        kind: 'literature-attachment-version',
        projectId: 'project',
        versionId: 'version-1',
        path: 'literature-attachment-version:version-1',
        name: 'paper.pdf',
        checksum: 'a'.repeat(64)
      },
      selector: {
        kind: 'region',
        pageNumber: 1,
        pageRotation: 0,
        rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
        image: { data: 'AQID', mimeType: 'image/png', byteLength: 3 }
      }
    }
    act(() => {
      expect(hook.result.current.actions.addAnnotation(evidence)).toBeUndefined()
    })
    act(() => {
      expect(hook.result.current.actions.undo()).toBe(true)
    })
    expect(hook.result.current.view.annotations).toEqual([])
    act(() => {
      expect(hook.result.current.actions.redo()).toBe(true)
    })
    hook.selectSession({ id: 'session-b', projectId: 'project' })
    expect(hook.result.current.view.annotations).toEqual([])
    hook.selectSession(undefined)
    expect(hook.result.current.view.annotations).toEqual([evidence])
    const snapshot = hook.result.current.lifecycle.captureSend()
    expect(snapshot.annotations).toEqual([evidence])
    expect(snapshot.draftKey).toBe('new:project')
    act(() => {
      hook.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version)
    })
    act(() => {
      expect(hook.result.current.lifecycle.restoreFailedSend(snapshot, true)).toBe(true)
    })
    expect(hook.result.current.view.annotations).toEqual([evidence])
    act(() => hook.result.current.actions.removeAnnotation(evidence.id))
    expect(hook.result.current.lifecycle.captureSend().annotations).toEqual([])
  })

  it('restores rejected first-message draft into its bound Session without losing attachments', async () => {
    const attachment: UploadedAttachment = {
      id: 'upload-pdf',
      sessionId: 'new:project',
      name: 'paper.pdf',
      originalName: 'paper.pdf',
      path: 'upload-version:pdf-version',
      mimeType: 'application/pdf',
      size: 10,
      versionId: 'pdf-version',
      versionNumber: 1
    }
    const hook = renderController(
      uploads(vi.fn().mockResolvedValue(attachment)),
      undefined,
      [],
      null
    )
    mounted.push(hook)
    hook.selectSession(undefined)
    act(() => hook.result.current.actions.changeDoc(textDoc('Analyze this PDF')))
    act(() => hook.result.current.actions.addAnnotation(annotation()))
    act(() =>
      hook.result.current.actions.stageFiles([
        new File(['pdf'], 'paper.pdf', { type: 'application/pdf' })
      ])
    )
    await flushAsyncWork()
    const snapshot = hook.result.current.lifecycle.captureSend()
    expect(snapshot.attachments).toEqual([attachment])
    act(() => hook.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version))
    // Binding the pending Session changes WorkspacePage's draft key before dispatch rejects.
    hook.selectSession({ id: 'bound-session', projectId: 'project' })
    act(() => {
      expect(hook.result.current.lifecycle.restoreFailedSend(snapshot, true, 'bound-session')).toBe(
        true
      )
    })
    expect(docToText(hook.result.current.view.doc)).toBe('Analyze this PDF')
    expect(hook.result.current.view.annotations).toEqual(snapshot.annotations)
    expect(hook.result.current.lifecycle.captureSend().attachments).toEqual([attachment])
    expect(hook.result.current.lifecycle.captureSend().pendingPdfContextVersions).toEqual(
      snapshot.pendingPdfContextVersions
    )
  })

  it('keeps a newer bound-Session draft and stores the rejected first message with the original draft', () => {
    const hook = renderController(uploads(), undefined, [], null)
    mounted.push(hook)
    hook.selectSession(undefined)
    act(() => hook.result.current.actions.changeDoc(textDoc('Earlier rejected message')))
    const snapshot = hook.result.current.lifecycle.captureSend()
    act(() => hook.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version))
    hook.selectSession({ id: 'bound-session', projectId: 'project' })
    act(() => hook.result.current.actions.changeDoc(textDoc('Newer unsent message')))
    act(() => {
      expect(
        hook.result.current.lifecycle.restoreFailedSend(
          { ...snapshot, retrySessionOwner: { sessionId: 'bound-session', projectId: 'project' } },
          true,
          'bound-session'
        )
      ).toBe(false)
    })
    expect(docToText(hook.result.current.view.doc)).toBe('Newer unsent message')
    hook.selectSession(undefined)
    expect(docToText(hook.result.current.view.doc)).toBe('Earlier rejected message')
    expect(hook.result.current.lifecycle.captureSend().retrySessionOwner).toEqual({
      sessionId: 'bound-session',
      projectId: 'project'
    })
    const restored = hook.result.current.lifecycle.captureSend()
    act(() => hook.result.current.lifecycle.clearDraft(restored.draftKey, restored.version))
    act(() => hook.result.current.actions.changeDoc(textDoc('Another new conversation')))
    expect(hook.result.current.lifecycle.captureSend().retrySessionOwner).toBeUndefined()
  })

  describe('pre-admission rejection recovery from a restorer captured at submit time', () => {
    const pdfAttachment = (sessionId: string): UploadedAttachment => ({
      id: 'upload-pdf',
      sessionId,
      name: 'paper.pdf',
      originalName: 'paper.pdf',
      path: 'upload-version:pdf-version',
      mimeType: 'application/pdf',
      size: 10,
      versionId: 'pdf-version',
      versionNumber: 1
    })
    const stagePdf = async (hook: ControllerHook): Promise<void> => {
      act(() => hook.result.current.actions.changeDoc(textDoc('Analyze this PDF')))
      act(() =>
        hook.result.current.actions.stageFiles([
          new File(['pdf'], 'paper.pdf', { type: 'application/pdf' })
        ])
      )
      await flushAsyncWork()
    }

    it('restores text and attachments of an existing Session after the composer was cleared', async () => {
      const attachment = pdfAttachment('session-a')
      const hook = renderController(uploads(vi.fn().mockResolvedValue(attachment)))
      mounted.push(hook)
      await stagePdf(hook)
      const snapshot = hook.result.current.lifecycle.captureSend()
      expect(snapshot.attachments).toEqual([attachment])
      // The submit-time callback's render closure still sees the attachment that clearDraft removes.
      const restoreFailedSend = hook.result.current.lifecycle.restoreFailedSend
      act(() => hook.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version))
      expect(hook.result.current.view.attachments).toEqual([])
      act(() => expect(restoreFailedSend(snapshot, true)).toBe(true))
      expect(docToText(hook.result.current.view.doc)).toBe('Analyze this PDF')
      expect(hook.result.current.view.attachments).toEqual([attachment])
    })

    it('keeps the newer draft and surfaces the earlier one when the user typed while sending', async () => {
      const attachment = pdfAttachment('session-a')
      const hook = renderController(uploads(vi.fn().mockResolvedValue(attachment)))
      mounted.push(hook)
      await stagePdf(hook)
      const snapshot = hook.result.current.lifecycle.captureSend()
      const restoreFailedSend = hook.result.current.lifecycle.restoreFailedSend
      act(() => hook.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version))
      act(() => hook.result.current.actions.changeDoc(textDoc('Newer draft')))
      act(() => expect(restoreFailedSend(snapshot, true, undefined, true)).toBe(false))
      expect(docToText(hook.result.current.view.doc)).toBe('Newer draft')
      expect(hook.result.current.view.attachments).toEqual([])
      expect(hook.result.current.view.error).toBe(
        'Sending failed. Your newer draft was kept. Copy the earlier draft from the details below.'
      )
      expect(hook.result.current.view.errorDetail).toBe('Analyze this PDF\npaper.pdf')
    })

    it('restores a new conversation with attachments into the bound Session the user is viewing', async () => {
      const attachment = pdfAttachment('new:project')
      const hook = renderController(
        uploads(vi.fn().mockResolvedValue(attachment)),
        undefined,
        [],
        null
      )
      mounted.push(hook)
      hook.selectSession(undefined)
      await stagePdf(hook)
      const snapshot = hook.result.current.lifecycle.captureSend()
      const restoreFailedSend = hook.result.current.lifecycle.restoreFailedSend
      act(() => hook.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version))
      hook.selectSession({ id: 'bound-session', projectId: 'project' })
      act(() => expect(restoreFailedSend(snapshot, true, 'bound-session', true)).toBe(true))
      expect(docToText(hook.result.current.view.doc)).toBe('Analyze this PDF')
      expect(hook.result.current.view.attachments).toEqual([attachment])
      hook.selectSession(undefined)
      expect(docToText(hook.result.current.view.doc)).toBe('')
      expect(hook.result.current.view.attachments).toEqual([])
    })
  })

  it('keeps setup authority outside the document and clears it with the draft', () => {
    const hook = renderController(uploads(), undefined, [], null)
    mounted.push(hook)
    hook.setWslPrefill({
      projectId: 'project',
      doc: textDoc('visible diagnostics'),
      setupSessionToken: 'secret-setup-token',
      requestId: 1
    })

    expect(hook.result.current.view.isWslSetupDraft).toBe(true)
    expect(JSON.stringify(hook.result.current.view.doc)).not.toContain('secret-setup-token')
    expect(hook.result.current.lifecycle.captureSend().setupSessionToken).toBe('secret-setup-token')

    const snapshot = hook.result.current.lifecycle.captureSend()
    act(() => hook.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version))
    expect(hook.result.current.view.isWslSetupDraft).toBe(false)
    expect(hook.result.current.lifecycle.captureSend().setupSessionToken).toBeUndefined()
  })

  it('discards only the active unsent WSL2 setup draft', () => {
    const hook = renderController(uploads(), undefined, [], null)
    mounted.push(hook)
    hook.setWslPrefill({
      projectId: 'project',
      doc: textDoc('visible diagnostics'),
      setupSessionToken: 'secret-setup-token',
      requestId: 1
    })

    act(() => expect(hook.result.current.actions.discardWslSetupDraft()).toBe(true))

    expect(hook.result.current.view.isWslSetupDraft).toBe(false)
    expect(hook.result.current.view.doc).toEqual(emptyDoc)
    expect(hook.result.current.lifecycle.captureSend().setupSessionToken).toBeUndefined()

    hook.selectDraft('session-other')
    hook.selectDraft('new:project')
    expect(hook.result.current.view.isWslSetupDraft).toBe(false)
    expect(hook.result.current.view.doc).toEqual(emptyDoc)
  })

  it('does not discard an ordinary conversation draft through the WSL2 setup action', () => {
    const hook = renderController()
    mounted.push(hook)
    act(() => hook.result.current.actions.changeDoc(textDoc('ordinary unsent message')))

    act(() => expect(hook.result.current.actions.discardWslSetupDraft()).toBe(false))

    expect(hook.result.current.view.doc).toEqual(textDoc('ordinary unsent message'))
  })

  it('keeps a draft editable without republishing the same storage failure on every render', () => {
    vi.useFakeTimers()
    try {
      configureComposerDraftStorage('scope')
      const hook = renderController()
      mounted.push(hook)
      using storage = vi
        .spyOn(Object.getPrototypeOf(sessionStorage), 'setItem')
        .mockImplementation(() => {
          throw new Error('Storage unavailable')
        })
      act(() => hook.result.current.actions.changeDoc(textDoc('unsent draft')))
      expect(hook.result.current.view.error).toBeNull()
      act(() => vi.advanceTimersByTime(400))
      expect(hook.result.current.view.error).toBe(
        'Draft storage is unavailable. Copy your draft before leaving this page.'
      )
      expect(storage).toHaveBeenCalled()
      const validationSnapshot = hook.result.current.view.errorProviderValidations
      act(() => hook.result.current.actions.changeDoc(textDoc('updated draft')))
      act(() => vi.advanceTimersByTime(400))
      expect(hook.result.current.view.doc).toEqual(textDoc('updated draft'))
      expect(hook.result.current.view.errorProviderValidations).toBe(validationSnapshot)
    } finally {
      vi.useRealTimers()
    }
  })

  it('restores an active scratch from a new provider after reload and removes sent drafts', () => {
    vi.useFakeTimers()
    try {
      configureComposerDraftStorage('scope')
      const first = renderController(uploads(), undefined, [
        { id: 'old', messageId: 'old', doc: textDoc('old prompt') }
      ])
      act(() => first.result.current.actions.changeDoc(textDoc('unsent long draft')))
      act(() => first.result.current.actions.addAnnotation(annotation()))
      act(() => first.result.current.actions.navigateHistory('previous'))
      act(() => vi.advanceTimersByTime(400))
      const saved = sessionStorage.getItem('open-science-composer-drafts-v1')!
      first.unmount()
      sessionStorage.setItem('open-science-composer-drafts-v1', saved)
      configureComposerDraftStorage('scope')
      const reloaded = renderController()
      expect(reloaded.result.current.view.doc).toEqual(textDoc('unsent long draft'))
      expect(reloaded.result.current.view.annotations).toEqual([annotation()])
      const snapshot = reloaded.result.current.lifecycle.captureSend()
      act(() => reloaded.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version))
      reloaded.unmount()
      configureComposerDraftStorage('scope')
      const afterSend = renderController()
      mounted.push(afterSend)
      expect(afterSend.result.current.view.doc).toEqual(emptyDoc)
    } finally {
      vi.useRealTimers()
    }
  })

  it('revalidates completed attachments after provider recreation while retaining interrupted file notices', async () => {
    vi.useFakeTimers()
    try {
      configureComposerDraftStorage('scope')
      const file = {
        id: 'f',
        sessionId: '.pending',
        name: 'finished.txt',
        originalName: 'finished.txt',
        path: '/pending/f',
        size: 4,
        draftReceipt: 'receipt'
      }
      const staging = deferred<UploadedAttachment>()
      const first = renderController(
        uploads(
          vi
            .fn()
            .mockResolvedValueOnce(file)
            .mockImplementationOnce(() => staging.promise)
        )
      )
      act(() => first.result.current.actions.changeDoc(textDoc('keep text')))
      act(() => first.result.current.actions.stageFiles([new File(['done'], 'finished.txt')]))
      await flushAsyncWork()
      act(() => first.result.current.actions.stageFiles([new File(['wait'], 'pending.txt')]))
      await flushAsyncWork()
      act(() => vi.advanceTimersByTime(400))
      const saved = sessionStorage.getItem('open-science-composer-drafts-v1')!
      first.unmount()
      sessionStorage.setItem('open-science-composer-drafts-v1', saved)
      configureComposerDraftStorage('scope')
      window.api = {
        ...originalApi,
        uploads: { ...originalApi?.uploads, recoverDraft: vi.fn().mockResolvedValue(file) }
      } as Window['api']
      const restored = renderController()
      mounted.push(restored)
      expect(restored.result.current.view.attachments).toEqual([])
      await flushAsyncWork()
      expect(window.api.uploads.recoverDraft).toHaveBeenCalledWith({ receipt: 'receipt' })
      expect(restored.result.current.view.attachments).toEqual([file])
      expect(restored.result.current.view.transfers).toEqual([
        expect.objectContaining({ name: 'pending.txt', status: 'error' })
      ])
      expect(restored.result.current.view.doc).toEqual(textDoc('keep text'))
    } finally {
      vi.useRealTimers()
    }
  })

  it('DF-01 retains both conversation drafts and annotations after route remount', () => {
    const hook = renderController()
    mounted.push(hook)
    act(() => hook.result.current.actions.changeDoc(textDoc('A unsent')))
    act(() => hook.result.current.actions.addAnnotation(annotation()))
    hook.selectDraft('session-b')
    act(() => hook.result.current.actions.changeDoc(textDoc('B unsent')))
    hook.selectDraft('session-a')
    expect(hook.result.current.view.doc).toEqual(textDoc('A unsent'))
    hook.remount()
    expect(hook.result.current.view.doc).toEqual(textDoc('A unsent'))
    expect(hook.result.current.view.annotations).toEqual([annotation()])
    hook.selectDraft('session-b')
    expect(hook.result.current.view.doc).toEqual(textDoc('B unsent'))
  })

  it('retains drafts across repeated StrictMode route remounts and clears a sent draft', () => {
    const hook = renderController(undefined, undefined, [], undefined, undefined, {}, true)
    mounted.push(hook)
    act(() => hook.result.current.actions.changeDoc(textDoc('strict draft')))
    act(() => hook.result.current.actions.addAnnotation(annotation()))
    hook.remount()
    hook.remount()
    expect(hook.result.current.view.doc).toEqual(textDoc('strict draft'))
    expect(hook.result.current.view.annotations).toEqual([annotation()])
    const snapshot = hook.result.current.lifecycle.captureSend()
    act(() =>
      expect(hook.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version)).toBe(
        true
      )
    )
    hook.remount()
    expect(hook.result.current.view.doc).toEqual(emptyDoc)
    expect(hook.result.current.view.annotations).toEqual([])
  })

  it('does not resurrect a deleted draft or its failed send after route remount', () => {
    const hook = renderController()
    mounted.push(hook)
    act(() => hook.result.current.actions.changeDoc(textDoc('deleted draft')))
    const snapshot = hook.result.current.lifecycle.captureSend()
    expect(hook.result.current.lifecycle.beginSessionDeletion('session-a')).toBe(true)
    act(() => hook.result.current.lifecycle.settleSessionDeletion('session-a', true))
    hook.remount()
    act(() => expect(hook.result.current.lifecycle.restoreFailedSend(snapshot)).toBe(false))
    expect(hook.result.current.view.doc).toEqual(emptyDoc)
  })

  it('DF-01 parks the scratch rather than the browsed history item', () => {
    const hook = renderController(uploads(), undefined, [
      { id: 'recent', messageId: 'recent', doc: textDoc('history prompt') }
    ])
    mounted.push(hook)
    act(() => hook.result.current.actions.changeDoc(textDoc('scratch before history')))
    act(() => expect(hook.result.current.actions.navigateHistory('previous')).toBe(true))
    hook.remount()
    expect(hook.result.current.view.doc).toEqual(textDoc('scratch before history'))
  })

  it('DF-01 retains completed pending attachments and the draft version across remount', async () => {
    const api = uploads(vi.fn().mockResolvedValue(pendingAttachment))
    const hook = renderController(api)
    mounted.push(hook)
    act(() =>
      hook.result.current.actions.stageFiles([
        new File(['abc'], 'draft.txt', { type: 'text/plain' })
      ])
    )
    await flushAsyncWork()
    act(() => hook.result.current.actions.changeDoc(textDoc('unsent with file')))
    const snapshot = hook.result.current.lifecycle.captureSend()
    hook.remount()
    expect(hook.result.current.view.attachments).toEqual([pendingAttachment])
    expect(hook.result.current.lifecycle.captureSend().version).toBe(snapshot.version)
    expect(api.deleteUpload).not.toHaveBeenCalled()
  })

  it('DF-01 retains unfinished pasted text as editable text after cancelling the route upload', async () => {
    const pending = deferred<UploadedAttachment | null>()
    const api = uploads(vi.fn(() => pending.promise))
    const hook = renderController(api)
    mounted.push(hook)
    const node: ComposerPastedTextNode = {
      type: 'pasted-text',
      id: 'paste-remount',
      text: 'long payload'
    }
    act(() => hook.result.current.actions.stagePastedText(pastedDoc(node), node))
    await flushAsyncWork()
    hook.remount()
    expect(docToText(hook.result.current.view.doc)).toBe('before long payload after')
    expect(hook.result.current.view.transfers).toEqual([])
    expect(api.abortTransfer).toHaveBeenCalled()
    await act(async () => pending.resolve(pendingAttachment))
    await flushAsyncWork()
    expect(hook.result.current.view.attachments).toEqual([])
    expect(docToText(hook.result.current.view.doc)).toBe('before long payload after')
  })

  it.each(['skill', 'specialist'] as const)(
    'DF-02 preserves the outgoing draft on %s customization',
    (goal) => {
      const hook = renderController()
      mounted.push(hook)
      act(() => hook.result.current.actions.changeDoc(textDoc('Session A unsent work')))
      hook.setCustomizePrefill({ requestId: 1, projectId: 'project', goal })
      expect(docToText(hook.result.current.view.doc)).not.toBe('Session A unsent work')
      hook.selectDraft('session-a')
      expect(hook.result.current.view.doc).toEqual(textDoc('Session A unsent work'))
    }
  )

  it.each(['down', 'switch'] as const)(
    'DF-03 retains the scratch and cursor when a skill history entry is loading (%s)',
    (recovery) => {
      const hook = renderController(
        uploads(),
        () => new Promise(() => {}),
        [
          { id: 'recent', messageId: 'recent', doc: textDoc('recent prompt') },
          {
            id: 'older',
            messageId: 'older',
            doc: { nodes: [{ type: 'skill', id: 'skill-a', name: 'Skill A' }] }
          }
        ],
        undefined,
        undefined,
        { skillCatalogReady: false, refreshSkillCatalog: true }
      )
      mounted.push(hook)
      act(() => hook.result.current.actions.changeDoc(textDoc('original scratch')))
      act(() => expect(hook.result.current.actions.navigateHistory('previous')).toBe(true))
      act(() => expect(hook.result.current.actions.navigateHistory('previous')).toBe(false))
      expect(hook.result.current.view.historyStatus).toContain('loading')
      expect(hook.result.current.view.doc).toEqual(textDoc('recent prompt'))
      if (recovery === 'down') {
        act(() => expect(hook.result.current.actions.navigateHistory('next')).toBe(true))
      } else {
        hook.selectDraft('session-b')
        hook.selectDraft('session-a')
      }
      expect(hook.result.current.view.doc).toEqual(textDoc('original scratch'))
    }
  )

  const pendingAttachment: UploadedAttachment = {
    id: 'upload-df',
    sessionId: '.pending',
    name: 'draft.txt',
    originalName: 'draft.txt',
    path: '/uploads/.pending/draft.txt',
    mimeType: 'text/plain',
    size: 3
  }

  it.each(['active', 'background'] as const)(
    'DF-04 keeps a pending attachment still referenced after a failed send conflict (%s)',
    async (owner) => {
      const api = uploads(vi.fn().mockResolvedValue(pendingAttachment))
      const hook = renderController(api)
      mounted.push(hook)
      act(() =>
        hook.result.current.actions.stageFiles([
          new File(['abc'], 'draft.txt', { type: 'text/plain' })
        ])
      )
      await flushAsyncWork()
      act(() => hook.result.current.actions.addAnnotation(annotation()))
      const snapshot = hook.result.current.lifecycle.captureSend()
      act(() => hook.result.current.actions.changeDoc(textDoc('new draft')))
      if (owner === 'background') hook.selectDraft('session-b')
      act(() => expect(hook.result.current.lifecycle.restoreFailedSend(snapshot)).toBe(false))
      if (owner === 'background') hook.selectDraft('session-a')
      expect(hook.result.current.view.doc).toEqual(textDoc('new draft'))
      expect(hook.result.current.view.attachments).toEqual([pendingAttachment])
      expect(api.deleteUpload).not.toHaveBeenCalled()
    }
  )

  it.each(['remove', 'cancel'] as const)(
    'DF-05 preserves text undo and redo after attachment %s',
    async (action) => {
      const pending = deferred<UploadedAttachment | null>()
      const api = uploads(
        vi.fn(() => (action === 'remove' ? Promise.resolve(pendingAttachment) : pending.promise))
      )
      const hook = renderController(api)
      mounted.push(hook)
      act(() =>
        hook.result.current.actions.stageFiles([
          new File(['abc'], 'draft.txt', { type: 'text/plain' })
        ])
      )
      await flushAsyncWork()
      act(() => hook.result.current.actions.changeDoc(textDoc('original text')))
      act(() => hook.result.current.actions.changeDoc(textDoc('edited text')))
      act(() => {
        if (action === 'remove')
          hook.result.current.actions.removeAttachment(hook.result.current.view.attachments[0])
        else hook.result.current.actions.cancelTransfer(hook.result.current.view.transfers[0])
      })
      await flushAsyncWork()
      act(() => expect(hook.result.current.actions.undo()).toBe(true))
      expect(hook.result.current.view.doc).toEqual(textDoc('original text'))
      expect(hook.result.current.view.attachments).toEqual([])
      expect(hook.result.current.view.transfers).toEqual([])
      act(() => expect(hook.result.current.actions.redo()).toBe(true))
      expect(hook.result.current.view.doc).toEqual(textDoc('edited text'))
      expect(hook.result.current.view.attachments).toEqual([])
      expect(hook.result.current.view.transfers).toEqual([])
      if (action === 'cancel') {
        await act(async () => pending.resolve(pendingAttachment))
        await flushAsyncWork()
        expect(hook.result.current.view.attachments).toEqual([])
      }
    }
  )

  it('starts a Reading mutation for a newly selected Session after the previous Session settles', async () => {
    const sourceA = {
      sourceKind: 'upload-version' as const,
      sourceFileId: 'upload-a',
      sourceVersionId: 'version-a'
    }
    const sourceB = {
      sourceKind: 'upload-version' as const,
      sourceFileId: 'upload-b',
      sourceVersionId: 'version-b'
    }
    const bindingB = {
      version: 1 as const,
      bindingId: 'binding-b',
      ...sourceB,
      sourceFileId: 'upload-b',
      sourceSessionId: 'source-session',
      name: 'paper-b.pdf',
      mimeType: 'application/pdf' as const,
      sizeBytes: 42,
      checksum: 'b'.repeat(64),
      linkedAt: 1
    }
    const firstLink = deferred<{ version: 1; revision: number }>()
    const linkPdfContext = vi
      .fn()
      .mockImplementationOnce(() => firstLink.promise)
      .mockResolvedValueOnce({
        version: 1,
        revision: 1,
        pdfContext: { version: 1, bindings: [bindingB] }
      })
    window.api = {
      sessions: { linkPdfContext, unlinkPdfContext: vi.fn() }
    } as unknown as Window['api']
    const hook = renderController(uploads(), undefined, [], {
      id: 'session-a',
      projectId: 'project',
      runtimeContext: { revision: 0 }
    })
    mounted.push(hook)

    let linkA!: Promise<void>
    act(() => {
      linkA = hook.result.current.actions.linkReadingContext(sourceA)
    })
    act(() =>
      hook.selectSession({
        id: 'session-b',
        projectId: 'project',
        runtimeContext: { revision: 0 }
      })
    )
    let linkB!: Promise<void>
    act(() => {
      linkB = hook.result.current.actions.linkReadingContext(sourceB)
    })

    await act(async () => {
      firstLink.resolve({ version: 1, revision: 1 })
      await Promise.all([linkA, linkB])
    })

    expect(linkPdfContext).toHaveBeenLastCalledWith({
      projectId: 'project',
      sessionId: 'session-b',
      expectedRevision: 0,
      sources: [sourceB]
    })
  })

  it.each(['empty session', 'linked session', 'another project', 'return to origin'] as const)(
    'does not replay queued Reading into a later %s',
    async (destination) => {
      const sourceA = {
        sourceKind: 'upload-version' as const,
        sourceFileId: 'upload-a',
        sourceVersionId: 'version-a'
      }
      const sourceB = {
        sourceKind: 'upload-version' as const,
        sourceFileId: 'upload-b',
        sourceVersionId: 'version-b'
      }
      const bindingB = {
        version: 1 as const,
        bindingId: 'binding-b',
        ...sourceB,
        sourceFileId: 'upload-b',
        sourceSessionId: 'source-session',
        name: 'paper-b.pdf',
        mimeType: 'application/pdf' as const,
        sizeBytes: 42,
        checksum: 'b'.repeat(64),
        linkedAt: 1
      }
      const firstLink = deferred<{ version: 1; revision: number }>()
      const linkPdfContext = vi
        .fn()
        .mockImplementationOnce(() => firstLink.promise)
        .mockResolvedValueOnce({
          version: 1,
          revision: 1,
          pdfContext: { version: 1, bindings: [bindingB] }
        })
      window.api = {
        sessions: { linkPdfContext, unlinkPdfContext: vi.fn().mockResolvedValue({ revision: 1 }) }
      } as unknown as Window['api']
      const hook = renderController(uploads(), undefined, [], {
        id: 'session-a',
        projectId: 'project',
        runtimeContext: { revision: 0 }
      })
      mounted.push(hook)

      let linkA!: Promise<void>
      act(() => {
        linkA = hook.result.current.actions.linkReadingContext(sourceA)
      })
      act(() =>
        hook.selectSession({
          id: 'session-b',
          projectId: 'project',
          runtimeContext: { revision: 0 }
        })
      )
      let linkB!: Promise<void>
      act(() => {
        linkB = hook.result.current.actions.linkReadingContext(sourceB)
      })

      hook.selectSession({
        id: 'session-c',
        projectId: destination === 'another project' ? 'project-c' : 'project',
        runtimeContext: {
          revision: 0,
          ...(destination === 'linked session'
            ? {
                pdfContext: {
                  version: 1 as const,
                  bindings: [{ ...bindingB, bindingId: 'binding-c', sourceVersionId: 'version-c' }]
                }
              }
            : {})
        }
      })

      if (destination === 'return to origin') {
        hook.selectSession({
          id: 'session-b',
          projectId: 'project',
          runtimeContext: { revision: 0 }
        })
      }
      await act(async () => {
        firstLink.resolve({ version: 1, revision: 1 })
        await Promise.all([linkA, linkB])
      })

      expect({
        links: linkPdfContext.mock.calls.slice(1),
        unlinks: vi.mocked(window.api.sessions.unlinkPdfContext).mock.calls
      }).toEqual({ links: [], unlinks: [] })
    }
  )

  it('undoes and redoes Reading changes while coalescing rapid async mutations', async () => {
    const source = {
      sourceKind: 'upload-version' as const,
      sourceFileId: 'upload-1',
      sourceVersionId: 'version-1'
    }
    const binding = {
      version: 1 as const,
      bindingId: 'binding-1',
      ...source,
      sourceFileId: 'upload-1',
      sourceSessionId: 'source-session',
      name: 'paper.pdf',
      mimeType: 'application/pdf' as const,
      sizeBytes: 42,
      checksum: 'a'.repeat(64),
      linkedAt: 1
    }
    const firstLink = deferred<{
      version: 1
      revision: number
      pdfContext: { version: 1; bindings: [typeof binding] }
    }>()
    const linkPdfContext = vi
      .fn()
      .mockImplementationOnce(() => firstLink.promise)
      .mockResolvedValueOnce({
        version: 1,
        revision: 3,
        pdfContext: { version: 1, bindings: [binding] }
      })
    const unlinkPdfContext = vi.fn().mockResolvedValue({
      version: 1,
      revision: 2,
      pdfContext: { version: 1, bindings: [] }
    })
    window.api = {
      sessions: { linkPdfContext, unlinkPdfContext }
    } as unknown as Window['api']
    const hook = renderController(uploads(), undefined, [], {
      id: 'session-a',
      projectId: 'project',
      runtimeContext: { revision: 0 }
    })
    mounted.push(hook)

    let linking!: Promise<void>
    act(() => {
      linking = hook.result.current.actions.linkReadingContext(source)
    })
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    expect(linkPdfContext).toHaveBeenCalledOnce()
    expect(unlinkPdfContext).not.toHaveBeenCalled()

    await act(async () => {
      firstLink.resolve({
        version: 1,
        revision: 1,
        pdfContext: { version: 1, bindings: [binding] }
      })
      await linking
    })
    expect(unlinkPdfContext).toHaveBeenCalledWith({
      projectId: 'project',
      sessionId: 'session-a',
      expectedRevision: 1,
      bindingId: 'binding-1'
    })

    act(() => expect(hook.result.current.actions.redo()).toBe(true))
    await flushAsyncWork()
    expect(linkPdfContext).toHaveBeenLastCalledWith({
      projectId: 'project',
      sessionId: 'session-a',
      expectedRevision: 2,
      sources: [source]
    })
  })

  it('does not retain Reading undo entries when a coalesced link mutation fails', async () => {
    const sourceA = {
      sourceKind: 'upload-version' as const,
      sourceFileId: 'upload-a',
      sourceVersionId: 'version-a'
    }
    const sourceB = {
      sourceKind: 'upload-version' as const,
      sourceFileId: 'upload-b',
      sourceVersionId: 'version-b'
    }
    const failedLink = deferred<never>()
    const linkPdfContext = vi.fn().mockImplementation(() => failedLink.promise)
    window.api = {
      sessions: { linkPdfContext, unlinkPdfContext: vi.fn() }
    } as unknown as Window['api']
    const hook = renderController(uploads(), undefined, [], {
      id: 'session-a',
      projectId: 'project',
      runtimeContext: { revision: 0 }
    })
    mounted.push(hook)

    let links!: Promise<unknown>
    act(() => {
      links = Promise.allSettled([
        hook.result.current.actions.linkReadingContext(sourceA),
        hook.result.current.actions.linkReadingContext(sourceB)
      ])
    })
    await act(async () => {
      failedLink.reject(new Error('link failed'))
      await links
    })

    expect(hook.result.current.actions.undo()).toBe(false)
    await flushAsyncWork()
    expect(linkPdfContext).toHaveBeenCalledOnce()
  })

  it('reports a Reading context size failure through the Session recovery owner', async () => {
    const source = {
      sourceKind: 'upload-version' as const,
      sourceFileId: 'upload-a',
      sourceVersionId: 'version-a'
    }
    const linkPdfContext = vi.fn().mockRejectedValue(new SessionSizeLimitError())
    const onSessionSizeLimit = vi.fn()
    window.api = {
      sessions: { linkPdfContext, unlinkPdfContext: vi.fn() }
    } as unknown as Window['api']
    const hook = renderController(
      uploads(),
      undefined,
      [],
      {
        id: 'session-a',
        projectId: 'project',
        runtimeContext: { revision: 0 }
      },
      onSessionSizeLimit
    )
    mounted.push(hook)

    await act(async () => {
      await expect(hook.result.current.actions.linkReadingContext(source)).rejects.toThrow(
        'persistence limit'
      )
    })

    expect(onSessionSizeLimit).toHaveBeenCalledWith('session-a')
  })

  it('removes the Reading redo entry when a link fails after an in-flight undo', async () => {
    const source = {
      sourceKind: 'upload-version' as const,
      sourceFileId: 'upload-a',
      sourceVersionId: 'version-a'
    }
    const failedLink = deferred<never>()
    const linkPdfContext = vi.fn().mockImplementation(() => failedLink.promise)
    window.api = {
      sessions: { linkPdfContext, unlinkPdfContext: vi.fn() }
    } as unknown as Window['api']
    const hook = renderController(uploads(), undefined, [], {
      id: 'session-a',
      projectId: 'project',
      runtimeContext: { revision: 0 }
    })
    mounted.push(hook)

    let linking!: Promise<void>
    act(() => {
      linking = hook.result.current.actions.linkReadingContext(source)
    })
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    await act(async () => {
      failedLink.reject(new Error('link failed'))
      await expect(linking).rejects.toThrow('link failed')
    })

    expect(hook.result.current.actions.redo()).toBe(false)
    expect(linkPdfContext).toHaveBeenCalledOnce()
  })

  it('does not retain a Reading undo entry when unlink fails', async () => {
    const source = {
      sourceKind: 'upload-version' as const,
      sourceFileId: 'upload-a',
      sourceVersionId: 'version-a'
    }
    const binding = {
      version: 1 as const,
      bindingId: 'binding-a',
      ...source,
      sourceFileId: 'upload-a',
      sourceSessionId: 'source-session',
      name: 'paper-a.pdf',
      mimeType: 'application/pdf' as const,
      sizeBytes: 42,
      checksum: 'a'.repeat(64),
      linkedAt: 1
    }
    const unlinkPdfContext = vi.fn().mockRejectedValue(new Error('unlink failed'))
    window.api = {
      sessions: { linkPdfContext: vi.fn(), unlinkPdfContext }
    } as unknown as Window['api']
    const hook = renderController(uploads(), undefined, [], {
      id: 'session-a',
      projectId: 'project',
      runtimeContext: {
        revision: 1,
        pdfContext: { version: 1, bindings: [binding] }
      }
    })
    mounted.push(hook)

    act(() => hook.result.current.actions.unlinkReadingContext('binding-a'))
    await flushAsyncWork()

    expect(unlinkPdfContext).toHaveBeenCalledOnce()
    expect(hook.result.current.actions.undo()).toBe(false)
  })

  it('copies the transient PDF viewport position only when capturing a send snapshot', () => {
    const pdfContext = {
      version: 1 as const,
      bindings: [
        {
          version: 1 as const,
          bindingId: 'binding-1',
          sourceKind: 'artifact-version' as const,
          sourceFileId: 'artifact-1',
          sourceVersionId: 'version-1',
          sourceSessionId: 'source-session-1',
          name: 'paper.pdf',
          mimeType: 'application/pdf' as const,
          sizeBytes: 42,
          checksum: 'a'.repeat(64),
          linkedAt: 1
        }
      ]
    }
    usePreviewWorkbenchStore.setState({
      pdfReadingPositionByBindingId: {
        'binding-1': { pageNumber: 7, pageCount: 14 }
      }
    })
    const hook = renderController(uploads(), undefined, [], {
      id: 'session-a',
      projectId: 'project',
      runtimeContext: { revision: 1, pdfContext }
    })
    mounted.push(hook)

    // The view projection no longer exposes the live position (the chip dropped the page line);
    // captureSend still snapshots it straight from the store.
    expect(hook.result.current.view.readingContext).not.toHaveProperty('readingPosition')
    expect(hook.result.current.view.readingContext.bindings[0]).toMatchObject({
      bindingId: 'binding-1'
    })
    expect(hook.result.current.lifecycle.captureSend()).toMatchObject({
      pdfReadingPosition: { pageNumber: 7, pageCount: 14 },
      pdfContext: {
        activeBindingId: 'binding-1',
        readingPosition: { pageNumber: 7, pageCount: 14 }
      }
    })
    expect(pdfContext).not.toHaveProperty('readingPosition')
  })

  it.each(['draft', 'session', 'project', 'frame', 'branch'] as const)(
    'drops PDF prose areas when the %s scope changes and keeps the captured snapshot immutable',
    (scope) => {
      const binding: SessionPdfContext['bindings'][number] = {
        version: 1,
        bindingId: 'binding-1',
        sourceKind: 'artifact-version',
        sourceFileId: 'artifact-1',
        sourceVersionId: 'version-1',
        sourceSessionId: 'source-session',
        name: 'paper.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 42,
        checksum: 'a'.repeat(64),
        linkedAt: 1
      }
      const graph = createLinearConversationGraph({
        sessionId: 'session-a',
        messages: [],
        createdAt: 1,
        updatedAt: 1
      })
      const activeSession = {
        id: 'session-a',
        projectId: 'project',
        conversationGraph: graph,
        runtimeContext: { revision: 1, pdfContext: { version: 1 as const, bindings: [binding] } }
      }
      const hook = renderController(uploads(), undefined, [], activeSession)
      mounted.push(hook)
      const region = { page: 1, left: 0.1, top: 0.2, right: 0.9, bottom: 0.8, split: 0.5 }
      act(() => usePreviewWorkbenchStore.getState().setPdfProseRegions('binding-1', [region]))
      const snapshot = hook.result.current.lifecycle.captureSend()
      expect(snapshot.pdfProseReadingSelections).toEqual([
        {
          source: {
            sourceKind: 'artifact-version',
            sourceFileId: 'artifact-1',
            sourceVersionId: 'version-1'
          },
          proseRegions: [{ ...region }]
        }
      ])
      const expected = snapshot.pdfProseReadingSelections!.map((selection) => ({
        source: { ...selection.source },
        proseRegions: selection.proseRegions.map((area) => ({ ...area }))
      }))
      Object.assign(
        usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId['binding-1'][0],
        {
          split: 0.7
        }
      )
      expect(snapshot.pdfProseReadingSelections).toEqual(expected)
      region.split = 0.6
      act(() =>
        usePreviewWorkbenchStore.getState().setPdfProseRegions('binding-1', [{ ...region }])
      )
      expect(snapshot.pdfProseReadingSelections).toEqual(expected)
      act(() => usePreviewWorkbenchStore.getState().clearPdfProseRegions('binding-1'))
      expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toEqual([
        { source: expected[0].source, proseRegions: [] }
      ])
      if (scope === 'draft') hook.selectDraft('new:project')
      else if (scope === 'session') hook.selectSession({ ...activeSession, id: 'session-b' })
      else if (scope === 'project') hook.selectProject('project-b')
      else {
        const nextFrame = {
          ...graph.frames[0],
          id: scope === 'frame' ? 'frame-b' : graph.activeFrameId,
          activeBranchId: scope === 'branch' ? 'branch-b' : graph.frames[0].activeBranchId
        }
        hook.selectSession({
          ...activeSession,
          conversationGraph: {
            ...graph,
            activeFrameId: nextFrame.id,
            frames: [nextFrame]
          }
        })
      }
      expect(usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId).toEqual({})
      expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toBeUndefined()
      expect(snapshot.pdfProseReadingSelections).toEqual(expected)
    }
  )

  it('shows a staged-upload draft selection while its attachment is in the draft', async () => {
    const stageLocalFile = vi.fn().mockResolvedValue({
      id: 'upload-pdf-1',
      sessionId: '.pending',
      name: 'paper.pdf',
      originalName: 'paper.pdf',
      path: '/uploads/.pending/paper.pdf',
      mimeType: 'application/pdf',
      size: 3
    } satisfies UploadedAttachment)
    const hook = renderController(uploads(stageLocalFile), undefined, [], null)
    mounted.push(hook)

    act(() =>
      hook.result.current.actions.stageFiles([
        new File(['pdf'], 'paper.pdf', { type: 'application/pdf' })
      ])
    )
    await flushAsyncWork()
    expect(hook.result.current.view.attachments).toHaveLength(1)
    // The composer mirrors the draft's staged upload ids so preview surfaces can gate linking.
    expect(usePreviewWorkbenchStore.getState().draftStagedUploadIds).toEqual(['upload-pdf-1'])

    act(() =>
      usePreviewWorkbenchStore.getState().setPendingPdfContext('project', {
        kind: 'staged-upload',
        attachmentId: 'upload-pdf-1',
        previewItemId: 'upload:upload-pdf-1'
      })
    )

    expect(hook.result.current.view.readingContext.bindings[0]).toMatchObject({
      name: 'paper.pdf',
      draftSelection: true
    })
    expect(usePreviewWorkbenchStore.getState().pendingPdfContextByProject.project).toBeDefined()
    const region = { page: 1, left: 0.1, top: 0.2, right: 0.9, bottom: 0.8, split: 0.5 }
    act(() =>
      usePreviewWorkbenchStore.getState().setPdfProseRegions('staged:upload-pdf-1', [region])
    )
    expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toEqual([
      { source: { attachmentId: 'upload-pdf-1' }, proseRegions: [region] }
    ])
    expect(
      hook.result.current.lifecycle.captureSend(false).pdfProseReadingSelections
    ).toBeUndefined()
  })

  it('keeps first-send Discussion and Reading context visible while a pending Session settles', () => {
    const preview = usePreviewWorkbenchStore.getState()
    preview.activateProject('project')
    preview.upsertItem({
      id: 'literature:version-1',
      projectId: 'project',
      sessionId: 'literature-library',
      type: 'file',
      source: 'literature',
      title: 'paper.pdf',
      name: 'paper.pdf',
      format: 'pdf',
      path: 'literature-attachment-version:version-1',
      mimeType: 'application/pdf',
      size: 100
    })
    preview.setPendingPdfContext('project', {
      kind: 'version',
      sourceKind: 'literature-attachment-version',
      sourceVersionId: 'version-1',
      previewItemId: 'literature:version-1'
    })
    const hook = renderController(uploads(), undefined, [], null)
    mounted.push(hook)
    const discussion = createSessionDiscussionAnnotation(
      {
        projectId: 'project',
        sourceSessionId: 'source-session',
        sourceTitle: 'Study',
        fingerprint: 'fingerprint',
        branchId: 'main',
        stepId: 'step-1',
        stepNumber: 1,
        stepOffsetMs: 0,
        excerpt: '',
        evidence: [
          { kind: 'message', id: 'step-1', projectId: 'project', sessionId: 'source-session' }
        ]
      },
      'selection-1'
    )!
    act(() => hook.result.current.actions.addAnnotation(discussion))
    const snapshot = hook.result.current.lifecycle.captureSend()
    act(() => hook.result.current.lifecycle.preserveAdmissionContext(snapshot))
    expect(snapshot.annotations).toEqual([discussion])
    expect(snapshot.pendingPdfContextVersions).toEqual([
      { sourceKind: 'literature-attachment-version', sourceVersionId: 'version-1' }
    ])

    act(() => {
      hook.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version)
      preview.clearPendingPdfContext('project', {
        kind: 'version',
        sourceKind: 'literature-attachment-version',
        sourceVersionId: 'version-1',
        previewItemId: 'literature:version-1'
      })
    })
    expect(hook.result.current.view.annotations).toEqual([discussion])
    expect(hook.result.current.view.readingContext.bindings).toHaveLength(1)
    expect(hook.result.current.lifecycle.captureSend().annotations).toEqual([])
    act(() => {
      hook.result.current.lifecycle.bindAdmissionContext(snapshot, {
        sessionId: 'pending-session',
        messageId: 'first-prompt'
      })
      hook.selectSession({
        id: 'pending-session',
        projectId: 'project',
        isPending: true,
        messages: [{ id: 'first-prompt' }]
      })
    })

    expect(hook.result.current.view.annotations).toEqual([discussion])
    expect(hook.result.current.view.readingContext.bindings).toEqual([
      {
        bindingId: 'version:literature-attachment-version:version-1',
        name: 'paper.pdf',
        draftSelection: true
      }
    ])

    act(() => hook.selectSession(undefined))
    expect(hook.result.current.view.annotations).toEqual([])
    expect(hook.result.current.view.readingContext.bindings).toEqual([])
    expect(hook.result.current.view.readingContext.isPending).toBe(false)

    act(() =>
      hook.selectSession({
        id: 'unrelated-pending',
        projectId: 'project',
        isPending: true,
        messages: [{ id: 'other-prompt' }]
      })
    )
    expect(hook.result.current.view.annotations).toEqual([])
    expect(hook.result.current.view.readingContext.bindings).toEqual([])
    act(() =>
      hook.selectSession({
        id: 'durable-session',
        projectId: 'project',
        messages: [{ id: 'first-prompt' }]
      })
    )
    expect(hook.result.current.view.annotations).toEqual([discussion])
    expect(hook.result.current.view.readingContext.bindings).toHaveLength(1)

    act(() =>
      hook.selectSession({
        id: 'durable-session',
        projectId: 'project',
        messages: [{ id: 'first-prompt' }],
        isPending: false,
        runtimeContext: {
          revision: 1,
          pdfContext: {
            version: 1,
            bindings: [
              {
                version: 1,
                bindingId: 'binding-1',
                sourceKind: 'literature-attachment-version',
                sourceFileId: 'literature-file',
                sourceVersionId: 'version-1',
                name: 'paper.pdf',
                mimeType: 'application/pdf',
                sizeBytes: 100,
                checksum: 'a'.repeat(64),
                linkedAt: 1
              }
            ]
          },
          sessionContext: {
            version: 1,
            bindings: [
              {
                projectId: 'project',
                sessionId: 'source-session',
                contextId: 'latest',
                title: 'Study',
                branchId: 'main',
                promptMessageId: 'prompt',
                positions: [{ contextId: 'latest', branchId: 'main', stepTitle: 'Step' }]
              }
            ]
          }
        }
      })
    )
    expect(hook.result.current.view.annotations).toEqual([])
    expect(hook.result.current.view.readingContext.bindings).toMatchObject([
      { bindingId: 'binding-1', name: 'paper.pdf' }
    ])
  })

  it('does not expose a staged attachment until its local writer is claimed', async () => {
    const claimed = deferred<void>()
    const uploadApi = uploads(
      vi.fn().mockResolvedValue({
        id: 'upload-notes-1',
        sessionId: '.pending',
        name: 'research-notes.md',
        originalName: 'research-notes.md',
        path: '/uploads/.pending/research-notes.md',
        mimeType: 'text/markdown',
        size: 5
      } satisfies UploadedAttachment)
    )
    uploadApi.claimLocalFile = vi.fn(() => claimed.promise)
    const hook = renderController(uploadApi, undefined, [], null)
    mounted.push(hook)

    act(() =>
      hook.result.current.actions.stageFiles([
        new File(['notes'], 'research-notes.md', { type: 'text/markdown' })
      ])
    )
    await flushAsyncWork()

    expect(uploadApi.claimLocalFile).toHaveBeenCalledWith({ transferId: expect.any(String) })
    expect(hook.result.current.view.attachments).toEqual([])
    expect(hook.result.current.view.transfers).toHaveLength(1)

    await act(async () => {
      claimed.resolve()
      await claimed.promise
      await Promise.resolve()
    })

    expect(hook.result.current.view.attachments).toHaveLength(1)
    expect(hook.result.current.view.transfers).toEqual([])
  })

  it.each(['cancel', 'delete', 'unmount'] as const)(
    'Q02 does not attach a file after %s while its claim response is pending',
    async (action) => {
      const claimed = deferred<void>()
      const attachment: UploadedAttachment = {
        id: 'upload-notes-1',
        sessionId: '.pending',
        name: 'research-notes.md',
        originalName: 'research-notes.md',
        path: '/uploads/.pending/research-notes.md',
        mimeType: 'text/markdown',
        size: 5
      }
      const uploadApi = uploads(vi.fn().mockResolvedValue(attachment))
      uploadApi.claimLocalFile = vi.fn(() => claimed.promise)
      const hook = renderController(uploadApi)
      mounted.push(hook)
      act(() =>
        hook.result.current.actions.stageFiles([
          new File(['notes'], 'research-notes.md', { type: 'text/markdown' })
        ])
      )
      await flushAsyncWork()
      expect(uploadApi.claimLocalFile).toHaveBeenCalledOnce()
      const transfer = hook.result.current.view.transfers[0]
      expect(transfer).toBeDefined()
      if (action === 'cancel') act(() => hook.result.current.actions.cancelTransfer(transfer))
      if (action === 'delete') {
        act(() => {
          hook.result.current.lifecycle.beginSessionDeletion('session-a')
          hook.result.current.lifecycle.settleSessionDeletion('session-a', true)
        })
      }
      if (action === 'unmount') {
        mounted.splice(mounted.indexOf(hook), 1)
        hook.unmount()
      }
      await flushAsyncWork()
      if (action !== 'unmount') expect(hook.result.current.view.transfers).toEqual([])
      expect(uploadApi.abortTransfer).toHaveBeenCalledWith({ transferId: transfer.transferId })

      await act(async () => claimed.resolve())
      await flushAsyncWork()

      expect.soft(hook.result.current.view.attachments).toEqual([])
      expect.soft(uploadApi.deleteUpload).toHaveBeenCalledWith({ path: attachment.path })
      if (action !== 'unmount') expect(hook.result.current.view.transfers).toEqual([])
    }
  )

  it.each(['switch', 'deletion-rollback'] as const)(
    'Q02 retains a claimed attachment in its owning draft after %s',
    async (action) => {
      const claimed = deferred<void>()
      const attachment: UploadedAttachment = {
        id: 'notes',
        sessionId: '.pending',
        name: 'notes.txt',
        originalName: 'notes.txt',
        path: '/uploads/.pending/notes.txt',
        mimeType: 'text/plain',
        size: 5
      }
      const uploadApi = uploads(vi.fn().mockResolvedValue(attachment))
      uploadApi.claimLocalFile = vi.fn(() => claimed.promise)
      const hook = renderController(uploadApi)
      mounted.push(hook)
      act(() => hook.result.current.actions.stageFiles([new File(['notes'], 'notes.txt')]))
      await flushAsyncWork()
      expect(uploadApi.claimLocalFile).toHaveBeenCalledOnce()
      if (action === 'switch') hook.selectDraft('session-b')
      else
        act(() => {
          hook.result.current.lifecycle.beginSessionDeletion('session-a')
        })
      await act(async () => claimed.resolve())
      await flushAsyncWork()
      if (action === 'switch') {
        expect(hook.result.current.view.attachments).toEqual([])
        hook.selectDraft('session-a')
      } else act(() => hook.result.current.lifecycle.settleSessionDeletion('session-a', false))
      expect(hook.result.current.view.attachments).toEqual([attachment])
      expect(uploadApi.deleteUpload).not.toHaveBeenCalled()
      // Queue editing must retain the same attachment and annotations, without deleting its bytes.
      act(() => hook.result.current.actions.addAnnotation(annotation()))
      const snapshot = hook.result.current.lifecycle.captureSend()
      expect(hook.result.current.lifecycle.restoreFailedSend(snapshot, true)).toBe(false)
      act(() => hook.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version))
      act(() => expect(hook.result.current.lifecycle.restoreFailedSend(snapshot, true)).toBe(true))
      expect(hook.result.current.view.attachments).toEqual([attachment])
      expect(hook.result.current.view.annotations).toEqual([annotation()])
      expect(uploadApi.deleteUpload).not.toHaveBeenCalled()
    }
  )

  it('keeps a staged attachment unavailable when claiming its local writer fails', async () => {
    const uploadApi = uploads(
      vi.fn().mockResolvedValue({
        id: 'upload-notes-1',
        sessionId: '.pending',
        name: 'research-notes.md',
        originalName: 'research-notes.md',
        path: '/uploads/.pending/research-notes.md',
        mimeType: 'text/markdown',
        size: 5
      } satisfies UploadedAttachment)
    )
    uploadApi.claimLocalFile = vi.fn().mockRejectedValue(new Error('claim failed'))
    const hook = renderController(uploadApi, undefined, [], null)
    mounted.push(hook)

    act(() =>
      hook.result.current.actions.stageFiles([
        new File(['notes'], 'research-notes.md', { type: 'text/markdown' })
      ])
    )
    await flushAsyncWork()

    expect(hook.result.current.view.attachments).toEqual([])
    expect(hook.result.current.view.transfers).toEqual([
      expect.objectContaining({
        status: 'error',
        error: 'Could not attach the file. Try again.'
      })
    ])
    expect(hook.result.current.view.errorDetail).toBe('claim failed')
    expect(uploadApi.abortTransfer).toHaveBeenCalledWith({ transferId: expect.any(String) })
  })

  it('keeps the draft removal when staged copy cleanup fails', async () => {
    const file = {
      id: 'notes',
      name: 'notes.md',
      originalName: 'notes.md',
      path: '/staged/notes.md',
      size: 5,
      sessionId: '.pending'
    }
    const api = uploads(vi.fn().mockResolvedValue(file))
    vi.mocked(api.deleteUpload).mockRejectedValue(new Error('cleanup unavailable'))
    const hook = renderController(api)
    mounted.push(hook)
    act(() => hook.result.current.actions.stageFiles([new File(['notes'], file.name)]))
    await flushAsyncWork()
    act(() => hook.result.current.actions.removeAttachment(file))
    await flushAsyncWork()
    expect(hook.result.current.view.attachments).toEqual([])
    expect(hook.result.current.view.error).toBe(
      'Attachment removed from the draft. Cleanup of the temporary copy could not be confirmed.'
    )
    expect(hook.result.current.view.errorDetail).toBe('cleanup unavailable')
  })

  it('captures the viewed single-page PDF before send-time candidate filtering', () => {
    const preview = usePreviewWorkbenchStore.getState()
    preview.activateProject('project')
    const selections: PendingPdfContextSelection[] = [1, 2].map((id) => ({
      kind: 'version',
      sourceKind: 'literature-attachment-version',
      sourceVersionId: `version-${id}`,
      previewItemId: `literature:version-${id}`
    }))
    for (const id of [1, 2])
      preview.upsertItem({
        id: `literature:version-${id}`,
        projectId: 'project',
        sessionId: 'literature-library',
        type: 'file',
        source: 'literature',
        title: `paper-${id}.pdf`,
        name: `paper-${id}.pdf`,
        format: 'pdf',
        path: `literature-attachment-version:version-${id}`,
        mimeType: 'application/pdf',
        size: 100
      })
    preview.setPendingPdfContext('project', createPendingPdfContext(selections))
    // Workspace hydration must not remove the file identities backing this Reading draft.
    preview.activateProject('project', { items: [], panelState: 'collapsed' })
    const hook = renderController(uploads(), undefined, [], null)
    mounted.push(hook)
    act(() => {
      hook.result.current.actions.openReadingContext(
        'version:literature-attachment-version:version-1'
      )
      usePreviewWorkbenchStore
        .getState()
        .setPdfReadingPosition('version:literature-attachment-version:version-1', {
          pageNumber: 1,
          pageCount: 1
        })
    })
    expect(hook.result.current.lifecycle.captureSend()).toMatchObject({
      pendingPdfContextVersions: [
        { sourceKind: 'literature-attachment-version', sourceVersionId: 'version-1' },
        { sourceKind: 'literature-attachment-version', sourceVersionId: 'version-2' }
      ],
      pdfReadingPosition: { pageNumber: 1, pageCount: 1 },
      pdfReadingPositionSource: {
        sourceKind: 'literature-attachment-version',
        sourceVersionId: 'version-1'
      }
    })
  })

  it.each([false, true])(
    'keeps removed draft Reading unlinked on send (literature mention: %s)',
    (withMention) => {
      const preview = usePreviewWorkbenchStore.getState()
      preview.activateProject('project')
      preview.upsertItem({
        id: 'literature:version-1',
        projectId: 'project',
        sessionId: 'literature-library',
        type: 'file',
        source: 'literature',
        title: 'paper.pdf',
        name: 'paper.pdf',
        format: 'pdf',
        path: 'literature-attachment-version:version-1',
        mimeType: 'application/pdf',
        size: 100
      })
      preview.setPendingPdfContext('project', {
        kind: 'version',
        sourceKind: 'literature-attachment-version',
        sourceVersionId: 'version-1',
        previewItemId: 'literature:version-1'
      })
      const hook = renderController(uploads(), undefined, [], null)
      mounted.push(hook)
      act(() =>
        hook.result.current.actions.unlinkReadingContext(
          'version:literature-attachment-version:version-1'
        )
      )
      act(() =>
        hook.result.current.actions.changeDoc({
          nodes: [
            { type: 'text', text: 'Summarize this' },
            ...(withMention
              ? [
                  {
                    type: 'literature' as const,
                    itemId: 'paper',
                    metadataRevision: 1,
                    item: literatureItemInputSchema.parse({
                      itemType: 'journalArticle',
                      title: 'Paper'
                    }),
                    attachmentVersionId: 'version-1'
                  }
                ]
              : [])
          ]
        })
      )
      expect(hook.result.current.view.readingContext.bindings).toEqual([])
      const snapshot = hook.result.current.lifecycle.captureSend()
      expect(snapshot.pendingPdfContextVersions).toBeUndefined()
      expect(snapshot.automaticReadingEnabled).toBe(true)
      expect(snapshot.doc.nodes.some((node) => node.type === 'literature')).toBe(withMention)
      act(() => {
        hook.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version)
      })
      act(() => {
        hook.result.current.lifecycle.restoreFailedSend(snapshot)
      })
      expect(hook.result.current.lifecycle.captureSend().pendingPdfContextVersions).toBeUndefined()
      // The removed Literature PDF can still be explicitly selected again.
      act(() =>
        preview.setPendingPdfContext('project', {
          kind: 'version',
          sourceKind: 'literature-attachment-version',
          sourceVersionId: 'version-1',
          previewItemId: 'literature:version-1'
        })
      )
      expect(hook.result.current.lifecycle.captureSend().pendingPdfContextVersions).toEqual([
        { sourceKind: 'literature-attachment-version', sourceVersionId: 'version-1' }
      ])
    }
  )

  it('preserves automatic PDF file mentions when an unrelated pending PDF is removed', () => {
    const preview = usePreviewWorkbenchStore.getState()
    preview.activateProject('project')
    preview.setPendingPdfContext('project', {
      kind: 'version',
      sourceKind: 'literature-attachment-version',
      sourceVersionId: 'removed-version',
      previewItemId: 'literature:removed-version'
    })
    const hook = renderController(uploads(), undefined, [], null)
    mounted.push(hook)
    act(() =>
      hook.result.current.actions.changeDoc({
        nodes: [
          {
            type: 'artifact',
            id: 'other-paper',
            name: 'other-paper.pdf',
            path: '/other-paper.pdf',
            source: 'artifact',
            sourceFileId: 'other-paper',
            mimeType: 'application/pdf',
            versionId: 'other-version'
          }
        ]
      })
    )
    act(() =>
      hook.result.current.actions.unlinkReadingContext(
        'version:literature-attachment-version:removed-version'
      )
    )
    expect(hook.result.current.lifecycle.captureSend().pendingPdfContextVersions).toEqual([
      {
        sourceKind: 'artifact-version',
        sourceFileId: 'other-paper',
        sourceVersionId: 'other-version'
      }
    ])
  })

  it('previews and removes individual PDFs from a three-document draft and sends the remaining sources', () => {
    const preview = usePreviewWorkbenchStore.getState()
    preview.activateProject('project')
    const selections: PendingPdfContextSelection[] = [1, 2, 3].map((id) => ({
      kind: 'version',
      sourceKind: 'literature-attachment-version',
      sourceVersionId: `version-${id}`,
      previewItemId: `literature:version-${id}`
    }))
    for (const id of [1, 2, 3])
      preview.upsertItem({
        id: `literature:version-${id}`,
        projectId: 'project',
        sessionId: 'literature-library',
        type: 'file',
        source: 'literature',
        title: `paper-${id}.pdf`,
        name: `paper-${id}.pdf`,
        format: 'pdf',
        path: `literature-attachment-version:version-${id}`,
        mimeType: 'application/pdf',
        size: 100
      })
    preview.setPendingPdfContext('project', createPendingPdfContext(selections))
    // Workspace hydration must not remove the file identities backing this Reading draft.
    preview.activateProject('project', { items: [], panelState: 'collapsed' })
    const hook = renderController(uploads(), undefined, [], null)
    mounted.push(hook)
    const region = { page: 1, left: 0.1, top: 0.2, right: 0.9, bottom: 0.8, split: 0.5 }
    act(() => {
      for (const id of [1, 2, 3])
        preview.setPdfProseRegions(`version:literature-attachment-version:version-${id}`, [region])
    })
    expect(hook.result.current.view.readingContext.bindings.map(({ name }) => name)).toEqual([
      'paper-1.pdf',
      'paper-2.pdf',
      'paper-3.pdf'
    ])
    act(() =>
      hook.result.current.actions.openReadingContext(
        'version:literature-attachment-version:version-2'
      )
    )
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('literature:version-2')
    act(() =>
      hook.result.current.actions.unlinkReadingContext(
        'version:literature-attachment-version:version-2'
      )
    )
    expect(hook.result.current.view.readingContext.bindings.map(({ name }) => name)).toEqual([
      'paper-1.pdf',
      'paper-3.pdf'
    ])
    expect(
      pendingPdfContextSelections(
        usePreviewWorkbenchStore.getState().pendingPdfContextByProject.project
      )
    ).toHaveLength(2)
    expect(hook.result.current.lifecycle.captureSend().pendingPdfContextVersions).toEqual([
      { sourceKind: 'literature-attachment-version', sourceVersionId: 'version-1' },
      { sourceKind: 'literature-attachment-version', sourceVersionId: 'version-3' }
    ])
    expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toEqual([
      {
        source: { sourceKind: 'literature-attachment-version', sourceVersionId: 'version-1' },
        proseRegions: [region]
      },
      {
        source: { sourceKind: 'literature-attachment-version', sourceVersionId: 'version-3' },
        proseRegions: [region]
      }
    ])
    expect(
      hook.result.current.lifecycle.captureSend(false).pdfProseReadingSelections
    ).toBeUndefined()
    expect(
      hook.result.current.lifecycle.captureSend(false).pendingPdfContextVersions
    ).toBeUndefined()
    act(() =>
      hook.result.current.actions.changeDoc({
        nodes: [
          {
            type: 'artifact',
            id: 'literature:version-1',
            name: 'paper-1.pdf',
            source: 'literature',
            path: 'literature-attachment-version:version-1',
            mimeType: 'application/pdf',
            versionId: 'version-1'
          }
        ]
      })
    )
    expect(hook.result.current.lifecycle.captureSend().pendingPdfContextVersions).toHaveLength(2)
    act(() => {
      hook.result.current.actions.openReadingContext(
        'version:literature-attachment-version:version-3'
      )
      usePreviewWorkbenchStore
        .getState()
        .setPdfReadingPosition('version:literature-attachment-version:version-3', {
          pageNumber: 9,
          pageCount: 12
        })
    })
    expect(hook.result.current.lifecycle.captureSend()).toMatchObject({
      pendingPdfContextVersions: [
        { sourceVersionId: 'version-3' },
        { sourceVersionId: 'version-1' }
      ],
      pdfReadingPosition: { pageNumber: 9, pageCount: 12 }
    })
  })

  it('captures the pending PDF viewport position on the first send', async () => {
    const stageLocalFile = vi.fn().mockResolvedValue({
      id: 'upload-pdf-1',
      sessionId: '.pending',
      name: 'paper.pdf',
      originalName: 'paper.pdf',
      path: '/uploads/.pending/paper.pdf',
      mimeType: 'application/pdf',
      size: 3
    } satisfies UploadedAttachment)
    const hook = renderController(uploads(stageLocalFile), undefined, [], null)
    mounted.push(hook)

    act(() =>
      hook.result.current.actions.stageFiles([
        new File(['pdf'], 'paper.pdf', { type: 'application/pdf' })
      ])
    )
    await flushAsyncWork()
    act(() => {
      usePreviewWorkbenchStore.getState().setPendingPdfContext('project', {
        kind: 'staged-upload',
        attachmentId: 'upload-pdf-1',
        previewItemId: 'upload:upload-pdf-1'
      })
      usePreviewWorkbenchStore
        .getState()
        .setPdfReadingPosition('staged:upload-pdf-1', { pageNumber: 7, pageCount: 14 })
    })

    expect(hook.result.current.lifecycle.captureSend()).toMatchObject({
      pendingPdfContextAttachmentIds: ['upload-pdf-1'],
      pdfReadingPosition: { pageNumber: 7, pageCount: 14 },
      pdfReadingPositionSource: { attachmentId: 'upload-pdf-1' }
    })
  })

  it('captures a PDF-only new-conversation reading intent without showing draft context', async () => {
    const staged = ['paper-a.pdf', 'paper-b.pdf'].map((name, index) => ({
      id: `upload-pdf-${index + 1}`,
      sessionId: '.pending',
      name,
      originalName: name,
      path: `/uploads/.pending/${name}`,
      mimeType: 'application/pdf',
      size: 3
    })) satisfies UploadedAttachment[]
    const stageLocalFile = vi.fn().mockResolvedValueOnce(staged[0]).mockResolvedValueOnce(staged[1])
    const filterPdfContextCandidates = vi.fn().mockResolvedValue({
      sources: [],
      pendingAttachmentIds: ['upload-pdf-1', 'upload-pdf-2']
    })
    window.api = {
      sessions: {
        filterPdfContextCandidates
      }
    } as unknown as Window['api']
    const hook = renderController(uploads(stageLocalFile), undefined, [], null)
    mounted.push(hook)

    act(() =>
      hook.result.current.actions.stageFiles([
        new File(['pdf'], 'paper-a.pdf', { type: 'application/pdf' }),
        new File(['pdf'], 'paper-b.pdf', { type: 'application/pdf' })
      ])
    )
    await flushAsyncWork()

    expect(hook.result.current.view.readingContext.bindings).toEqual([])
    expect(hook.result.current.view.readingContext.automaticAttachmentCount).toBe(2)
    expect(filterPdfContextCandidates).not.toHaveBeenCalled()
    expect(usePreviewWorkbenchStore.getState().pendingPdfContextByProject.project).toBeUndefined()
    expect(hook.result.current.lifecycle.captureSend()).toMatchObject({
      pendingPdfContextAttachmentIds: ['upload-pdf-1', 'upload-pdf-2']
    })

    act(() => hook.result.current.actions.dismissAutomaticReading())
    expect(hook.result.current.view.readingContext.automaticAttachmentCount).toBe(0)
    expect(hook.result.current.view.attachments).toEqual(staged)

    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    expect(hook.result.current.view.readingContext.automaticAttachmentCount).toBe(2)

    act(() => expect(hook.result.current.actions.redo()).toBe(true))
    expect(hook.result.current.view.readingContext.automaticAttachmentCount).toBe(0)
    expect(hook.result.current.view.attachments).toEqual(staged)
    expect(
      hook.result.current.lifecycle.captureSend().pendingPdfContextAttachmentIds
    ).toBeUndefined()
  })

  it('keeps automatic staged Reading when a branch excludes inherited context', async () => {
    const staged = {
      id: 'upload-pdf-2',
      sessionId: '.pending',
      name: 'follow-up.pdf',
      originalName: 'follow-up.pdf',
      path: '/uploads/.pending/follow-up.pdf',
      mimeType: 'application/pdf',
      size: 3
    } satisfies UploadedAttachment
    const hook = renderController(uploads(vi.fn().mockResolvedValue(staged)), undefined, [], {
      id: 'session-a',
      projectId: 'project',
      runtimeContext: {
        revision: 1,
        pdfContext: {
          version: 1,
          bindings: [
            {
              version: 1,
              bindingId: 'binding-1',
              sourceKind: 'upload-version',
              sourceFileId: 'upload-pdf-1',
              sourceVersionId: 'version-1',
              sourceSessionId: 'session-a',
              name: 'first.pdf',
              mimeType: 'application/pdf',
              sizeBytes: 3,
              checksum: 'a'.repeat(64),
              linkedAt: 1
            }
          ]
        }
      }
    })
    mounted.push(hook)

    act(() =>
      hook.result.current.actions.stageFiles([
        new File(['pdf'], staged.name, { type: staged.mimeType })
      ])
    )
    await flushAsyncWork()

    expect(hook.result.current.view.readingContext.automaticAttachmentCount).toBe(1)
    const snapshot = hook.result.current.lifecycle.captureSend(false)
    expect(snapshot).not.toHaveProperty('pdfContext')
    expect(snapshot.pendingPdfContextAttachmentIds).toEqual([staged.id])
  })

  it('does not let an unverified automatic PDF displace an immutable Reading candidate', async () => {
    const staged = {
      id: 'upload-pdf-3',
      sessionId: '.pending',
      name: 'unverified.pdf',
      originalName: 'unverified.pdf',
      path: '/uploads/.pending/unverified.pdf',
      mimeType: 'application/pdf',
      size: 3
    } satisfies UploadedAttachment
    const binding = (index: number): SessionPdfContext['bindings'][number] => ({
      version: 1 as const,
      bindingId: `binding-${index}`,
      sourceKind: 'upload-version' as const,
      sourceFileId: `upload-pdf-${index}`,
      sourceVersionId: `version-${index}`,
      sourceSessionId: 'session-a',
      name: `paper-${index}.pdf`,
      mimeType: 'application/pdf' as const,
      sizeBytes: 3,
      checksum: String(index).repeat(64),
      linkedAt: index
    })
    const hook = renderController(uploads(vi.fn().mockResolvedValue(staged)), undefined, [], {
      id: 'session-a',
      projectId: 'project',
      runtimeContext: {
        revision: 1,
        pdfContext: { version: 1, bindings: [binding(1), binding(2)] }
      }
    })
    mounted.push(hook)

    act(() => {
      hook.result.current.actions.stageFiles([
        new File(['pdf'], staged.name, { type: staged.mimeType })
      ])
      hook.result.current.actions.changeDoc({
        nodes: [
          { type: 'text', text: 'Compare with ' },
          {
            type: 'artifact',
            id: 'paper-3',
            name: 'paper-3.pdf',
            path: '/paper-3.pdf',
            source: 'artifact',
            sourceFileId: 'paper-3',
            mimeType: 'application/pdf',
            versionId: 'version-3'
          }
        ]
      })
    })
    await flushAsyncWork()

    expect(hook.result.current.lifecycle.captureSend()).toMatchObject({
      pendingPdfContextAttachmentIds: [staged.id],
      pendingPdfContextVersions: [
        {
          sourceKind: 'artifact-version',
          sourceFileId: 'paper-3',
          sourceVersionId: 'version-3'
        }
      ]
    })
  })

  it('adds an immutable PDF mentioned with @ as a send-time Reading candidate', () => {
    const hook = renderController()
    mounted.push(hook)
    act(() =>
      hook.result.current.actions.changeDoc({
        nodes: [
          { type: 'text', text: 'Summarize ' },
          {
            type: 'artifact',
            id: 'paper',
            name: 'paper.pdf',
            path: '/paper.pdf',
            source: 'artifact',
            sourceFileId: 'paper',
            mimeType: 'application/pdf',
            versionId: 'paper-version'
          }
        ]
      })
    )

    expect(hook.result.current.lifecycle.captureSend()).toMatchObject({
      pendingPdfContextVersions: [
        {
          sourceKind: 'artifact-version',
          sourceFileId: 'paper',
          sourceVersionId: 'paper-version'
        }
      ]
    })
    expect(hook.result.current.lifecycle.captureSend(false)).toMatchObject({
      pendingPdfContextVersions: [
        {
          sourceKind: 'artifact-version',
          sourceFileId: 'paper',
          sourceVersionId: 'paper-version'
        }
      ]
    })
  })

  it('clears a staged-upload draft selection whose attachment is not in the draft', () => {
    const hook = renderController(uploads(), undefined, [], null)
    mounted.push(hook)

    // A preview tab can outlive its composer attachment; a selection pointing at the missing
    // upload would read linked in the preview header while no chip or send could honor it.
    act(() =>
      usePreviewWorkbenchStore.getState().setPendingPdfContext('project', {
        kind: 'staged-upload',
        attachmentId: 'upload-gone',
        previewItemId: 'upload:upload-gone'
      })
    )

    expect(usePreviewWorkbenchStore.getState().pendingPdfContextByProject.project).toBeUndefined()
    expect(hook.result.current.view.readingContext.bindings).toEqual([])
  })

  it('owns annotations in the draft and captured send snapshot', () => {
    const hook = renderController()
    mounted.push(hook)

    act(() => expect(hook.result.current.actions.addAnnotation(annotation())).toBeUndefined())

    expect(hook.result.current.view.annotations).toEqual([annotation()])
    expect(hook.result.current.lifecycle.captureSend().annotations).toEqual([annotation()])

    act(() => hook.result.current.actions.updateAnnotationNote('annotation-1', '  Recheck this.  '))
    expect(hook.result.current.view.annotations[0]).toMatchObject({ note: 'Recheck this.' })

    act(() => hook.result.current.actions.removeAnnotation('annotation-1'))
    expect(hook.result.current.view.annotations).toEqual([])
  })

  it('undoes and redoes annotation add, edit, and removal', () => {
    const hook = renderController()
    mounted.push(hook)

    act(() => expect(hook.result.current.actions.addAnnotation(annotation())).toBeUndefined())
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    expect(hook.result.current.view.annotations).toEqual([])

    act(() => expect(hook.result.current.actions.redo()).toBe(true))
    expect(hook.result.current.view.annotations).toEqual([annotation()])

    act(() => hook.result.current.actions.updateAnnotationNote('annotation-1', 'Review'))
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    expect(hook.result.current.view.annotations[0]?.note).toBeUndefined()

    act(() => hook.result.current.actions.removeAnnotation('annotation-1'))
    expect(hook.result.current.view.annotations).toEqual([])
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    expect(hook.result.current.view.annotations).toEqual([annotation()])
  })

  it('keeps annotation callbacks stable through composer renders and uses the latest annotations', () => {
    const hook = renderController()
    mounted.push(hook)
    const { addAnnotation, updateAnnotationNote, removeAnnotation } = hook.result.current.actions

    act(() => hook.result.current.actions.changeDoc(textDoc('Unrelated composer edit')))
    hook.selectSession({ id: 'session-a', projectId: 'project' })
    expect(hook.result.current.actions.updateAnnotationNote).toBe(updateAnnotationNote)
    expect(hook.result.current.actions.removeAnnotation).toBe(removeAnnotation)

    act(() => addAnnotation(annotation()))
    act(() => expect(updateAnnotationNote('annotation-1', '  First note  ')).toBeUndefined())
    act(() => addAnnotation(annotation('annotation-2')))
    act(() => expect(updateAnnotationNote('annotation-2', '  Latest note  ')).toBeUndefined())
    expect(hook.result.current.view.annotations).toEqual([
      { ...annotation(), note: 'First note' },
      { ...annotation('annotation-2'), note: 'Latest note' }
    ])
    expect(hook.result.current.actions.updateAnnotationNote).toBe(updateAnnotationNote)
    expect(hook.result.current.actions.removeAnnotation).toBe(removeAnnotation)

    act(() => removeAnnotation('annotation-1'))
    expect(hook.result.current.view.annotations).toEqual([
      { ...annotation('annotation-2'), note: 'Latest note' }
    ])
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    expect(hook.result.current.view.annotations).toEqual([
      { ...annotation(), note: 'First note' },
      { ...annotation('annotation-2'), note: 'Latest note' }
    ])
  })

  it('uses the active draft after switching Sessions through retained annotation callbacks', () => {
    const hook = renderController()
    mounted.push(hook)
    act(() => hook.result.current.actions.addAnnotation({ ...annotation(), note: 'Session A' }))
    const { updateAnnotationNote, removeAnnotation } = hook.result.current.actions

    hook.selectSession({ id: 'session-b', projectId: 'project' })
    const second = { ...annotation(), quote: 'Session B quote', note: 'Session B' }
    act(() => hook.result.current.actions.addAnnotation(second))
    expect(hook.result.current.actions.updateAnnotationNote).toBe(updateAnnotationNote)
    expect(hook.result.current.actions.removeAnnotation).toBe(removeAnnotation)
    act(() => expect(updateAnnotationNote(second.id, '  ')).toBeUndefined())
    expect(hook.result.current.view.annotations).toEqual([{ ...second, note: undefined }])
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    expect(hook.result.current.view.annotations).toEqual([second])
    act(() => removeAnnotation(second.id))
    expect(hook.result.current.view.annotations).toEqual([])
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    expect(hook.result.current.view.annotations).toEqual([second])

    hook.selectSession({ id: 'session-a', projectId: 'project' })
    expect(hook.result.current.view.annotations).toEqual([{ ...annotation(), note: 'Session A' }])
  })

  it('does not dirty the draft or capture undo for rejected annotation notes or absent removals', () => {
    const hook = renderController()
    mounted.push(hook)
    const { updateAnnotationNote, removeAnnotation } = hook.result.current.actions
    act(() => hook.result.current.actions.addAnnotation(annotation()))
    const revision = (): ReturnType<typeof hook.result.current.lifecycle.captureRevision> =>
      hook.result.current.lifecycle.captureRevision(
        hook.result.current.view.doc,
        hook.result.current.view.annotations
      )
    const before = revision()

    act(() => {
      expect(updateAnnotationNote('annotation-1', 'x'.repeat(ANNOTATION_LIMITS.note + 1))).toBe(
        'note-too-long'
      )
      removeAnnotation('absent')
    })
    expect(revision()).toEqual(before)
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    expect(hook.result.current.view.annotations).toEqual([])
  })

  it('restores annotations with a failed send snapshot', () => {
    const hook = renderController()
    mounted.push(hook)
    act(() => hook.result.current.actions.addAnnotation(annotation()))
    const snapshot = hook.result.current.lifecycle.captureSend()

    act(() => hook.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version))
    expect(hook.result.current.view.annotations).toEqual([])
    act(() => expect(hook.result.current.lifecycle.restoreFailedSend(snapshot)).toBe(true))
    expect(hook.result.current.view.annotations).toEqual([annotation()])
  })

  it('keeps annotations isolated by draft key', () => {
    const hook = renderController()
    mounted.push(hook)
    act(() => hook.result.current.actions.addAnnotation(annotation('session-a-annotation')))

    hook.selectDraft('session-b')
    expect(hook.result.current.view.annotations).toEqual([])
    act(() => hook.result.current.actions.addAnnotation(annotation('session-b-annotation')))

    hook.selectDraft('session-a')
    expect(hook.result.current.view.annotations.map(({ id }) => id)).toEqual([
      'session-a-annotation'
    ])
  })

  it('keeps multiple annotated drafts isolated across Sessions and New Conversation', () => {
    const hook = renderController()
    mounted.push(hook)
    const projectAnnotation: TextAnnotation = {
      id: 'project-source',
      kind: 'text',
      target: 'agent',
      quote: 'Quoted project source',
      note: 'Check the source.',
      source: {
        kind: 'project-file',
        projectId: 'project',
        path: 'results/report.md',
        name: 'report.md',
        versionId: 'version-a'
      }
    }

    act(() => hook.result.current.actions.changeDoc(textDoc('Session A draft')))
    act(() => hook.result.current.actions.addAnnotation(annotation('agent-source')))
    act(() => hook.result.current.actions.addAnnotation(projectAnnotation))

    hook.selectDraft('new:project')
    act(() => hook.result.current.actions.changeDoc(textDoc('New Conversation draft')))
    act(() => hook.result.current.actions.addAnnotation(annotation('new-conversation-source')))

    hook.selectDraft('session-b')
    expect(hook.result.current.view).toMatchObject({ doc: emptyDoc, annotations: [] })

    hook.selectDraft('session-a')
    expect(hook.result.current.view.doc).toEqual(textDoc('Session A draft'))
    expect(hook.result.current.view.annotations).toEqual([
      annotation('agent-source'),
      projectAnnotation
    ])

    hook.selectDraft('new:project')
    expect(hook.result.current.view.doc).toEqual(textDoc('New Conversation draft'))
    expect(hook.result.current.view.annotations).toEqual([annotation('new-conversation-source')])
  })

  it('freezes annotations in a send snapshot while the live draft remains editable', () => {
    const hook = renderController()
    mounted.push(hook)
    act(() => hook.result.current.actions.addAnnotation(annotation()))
    const snapshot = hook.result.current.lifecycle.captureSend()

    act(() => hook.result.current.actions.updateAnnotationNote('annotation-1', 'New note'))
    act(() => hook.result.current.actions.addAnnotation(annotation('annotation-2')))

    expect(snapshot.annotations).toEqual([annotation()])
    expect(hook.result.current.view.annotations).toEqual([
      { ...annotation(), note: 'New note' },
      annotation('annotation-2')
    ])
  })

  it('captures an inline revision without mutating the active composer draft', () => {
    const hook = renderController()
    mounted.push(hook)
    act(() => hook.result.current.actions.changeDoc(textDoc('Unrelated composer draft')))
    const revisionDoc = textDoc('Edited historical prompt')
    const revisionAnnotation = annotation('revision-annotation')

    const snapshot = hook.result.current.lifecycle.captureRevision(revisionDoc, [
      revisionAnnotation
    ])

    expect(snapshot).toMatchObject({
      draftKey: 'session-a',
      doc: revisionDoc,
      annotations: [revisionAnnotation],
      attachments: []
    })
    expect(hook.result.current.view.doc).toEqual(textDoc('Unrelated composer draft'))
    expect(hook.result.current.view.annotations).toEqual([])
  })

  it('drops deleted Session drafts only after deletion succeeds', () => {
    const hook = renderController()
    mounted.push(hook)
    act(() => hook.result.current.actions.changeDoc(textDoc('Delete me')))
    act(() => hook.result.current.actions.addAnnotation(annotation()))

    expect(hook.result.current.lifecycle.beginSessionDeletion('session-a')).toBe(true)
    act(() => hook.result.current.lifecycle.settleSessionDeletion('session-a', false))
    expect(hook.result.current.view.doc).toEqual(textDoc('Delete me'))
    expect(hook.result.current.view.annotations).toEqual([annotation()])

    expect(hook.result.current.lifecycle.beginSessionDeletion('session-a')).toBe(true)
    act(() => hook.result.current.lifecycle.settleSessionDeletion('session-a', true))
    expect(hook.result.current.view.doc).toEqual(emptyDoc)
    expect(hook.result.current.view.annotations).toEqual([])

    hook.selectDraft('session-b')
    hook.selectDraft('session-a')
    expect(hook.result.current.view.doc).toEqual(emptyDoc)
    expect(hook.result.current.view.annotations).toEqual([])
  })

  it('removes a deleted background Session draft without affecting the active draft', () => {
    const hook = renderController()
    mounted.push(hook)
    act(() => hook.result.current.actions.addAnnotation(annotation('session-a-annotation')))
    hook.selectDraft('session-b')
    act(() => hook.result.current.actions.changeDoc(textDoc('Session B draft')))

    expect(hook.result.current.lifecycle.beginSessionDeletion('session-a')).toBe(true)
    act(() => hook.result.current.lifecycle.settleSessionDeletion('session-a', true))
    expect(hook.result.current.view.doc).toEqual(textDoc('Session B draft'))

    hook.selectDraft('session-a')
    expect(hook.result.current.view).toMatchObject({ doc: emptyDoc, annotations: [] })
  })

  it('does not restore a failed send into a deleted Session draft', () => {
    const hook = renderController()
    mounted.push(hook)
    act(() => hook.result.current.actions.addAnnotation(annotation()))
    const snapshot = hook.result.current.lifecycle.captureSend()

    expect(hook.result.current.lifecycle.beginSessionDeletion('session-a')).toBe(true)
    act(() => hook.result.current.lifecycle.settleSessionDeletion('session-a', true))

    expect(hook.result.current.lifecycle.restoreFailedSend(snapshot)).toBe(false)
    expect(hook.result.current.view).toMatchObject({ doc: emptyDoc, annotations: [] })
  })
  it('undoes typed text through the current Composer draft', () => {
    const hook = renderController()
    mounted.push(hook)

    act(() => hook.result.current.actions.changeDoc(textDoc('draft')))
    act(() => expect(hook.result.current.actions.undo()).toBe(true))

    expect(hook.result.current.view.doc).toEqual(emptyDoc)
    expect(hook.result.current.actions.undo()).toBe(false)
    expect(hook.result.current.view.doc).toEqual(emptyDoc)
  })

  it('redoes the latest undone document edit and clears redo after a new edit', () => {
    const hook = renderController()
    mounted.push(hook)

    act(() => hook.result.current.actions.changeDoc(textDoc('draft')))
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    act(() => expect(hook.result.current.actions.redo()).toBe(true))
    expect(hook.result.current.view.doc).toEqual(textDoc('draft'))

    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    act(() => hook.result.current.actions.changeDoc(textDoc('replacement')))
    expect(hook.result.current.actions.redo()).toBe(false)
    expect(hook.result.current.view.doc).toEqual(textDoc('replacement'))
  })

  it('restores the caret captured before a Composer document edit', () => {
    const hook = renderController()
    mounted.push(hook)

    act(() => hook.result.current.actions.changeDoc(textDoc('draft'), { nodeIndex: 0, offset: 2 }))
    act(() => expect(hook.result.current.actions.undo()).toBe(true))

    expect(hook.result.current.view.caretRequest?.position).toEqual({ nodeIndex: 0, offset: 2 })
  })

  it('restores the post-edit caret when redoing a Composer document edit', () => {
    const hook = renderController()
    mounted.push(hook)

    act(() => hook.result.current.actions.changeDoc(textDoc('draft'), { nodeIndex: 0, offset: 2 }))
    act(() => expect(hook.result.current.actions.undo({ nodeIndex: 0, offset: 5 })).toBe(true))
    act(() => expect(hook.result.current.actions.redo()).toBe(true))

    expect(hook.result.current.view.caretRequest?.position).toEqual({ nodeIndex: 0, offset: 5 })
  })

  it('releases Composer undo history when its session is deleted', () => {
    const hook = renderController()
    mounted.push(hook)

    act(() => hook.result.current.actions.changeDoc(textDoc('draft')))
    expect(hook.result.current.lifecycle.beginSessionDeletion('session-a')).toBe(true)
    act(() => hook.result.current.lifecycle.settleSessionDeletion('session-a', true))

    expect(hook.result.current.actions.undo()).toBe(false)
    expect(hook.result.current.actions.redo()).toBe(false)
  })

  it('undoes a pasted image after its attachment finishes staging', async () => {
    const image = {
      id: 'upload-image',
      sessionId: '.pending',
      name: 'figure.png',
      originalName: 'figure.png',
      path: '/uploads/figure.png',
      mimeType: 'image/png',
      size: 5
    }
    const uploadApi = uploads(vi.fn().mockResolvedValue(image))
    const hook = renderController(uploadApi)
    mounted.push(hook)

    act(() =>
      hook.result.current.actions.stageFiles([
        new File(['image'], 'figure.png', { type: 'image/png' })
      ])
    )
    await flushAsyncWork()
    expect(hook.result.current.view.attachments).toEqual([image])

    act(() => expect(hook.result.current.actions.undo()).toBe(true))

    expect(hook.result.current.view.attachments).toEqual([])
    expect(uploadApi.deleteUpload).not.toHaveBeenCalled()

    act(() => expect(hook.result.current.actions.redo()).toBe(true))
    expect(hook.result.current.view.attachments).toEqual([image])
    expect(uploadApi.deleteUpload).not.toHaveBeenCalled()

    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    act(() => hook.result.current.actions.changeDoc(textDoc('replacement')))
    expect(hook.result.current.actions.redo()).toBe(false)
    expect(uploadApi.deleteUpload).toHaveBeenCalledWith({ path: '/uploads/figure.png' })
  })

  it('deletes an attachment retained only by redo history when the controller unmounts', async () => {
    const image = {
      id: 'upload-image',
      sessionId: '.pending',
      name: 'figure.png',
      originalName: 'figure.png',
      path: '/uploads/figure.png',
      mimeType: 'image/png',
      size: 5
    }
    const uploadApi = uploads(vi.fn().mockResolvedValue(image))
    const hook = renderController(uploadApi)

    act(() =>
      hook.result.current.actions.stageFiles([
        new File(['image'], 'figure.png', { type: 'image/png' })
      ])
    )
    await flushAsyncWork()
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    expect(uploadApi.deleteUpload).not.toHaveBeenCalled()

    hook.unmount()

    expect(uploadApi.deleteUpload).toHaveBeenCalledWith({ path: '/uploads/figure.png' })
  })

  it('undoes a pasted image while its upload is still pending', () => {
    const pending = deferred<UploadedAttachment | null>()
    const uploadApi = uploads(vi.fn(() => pending.promise))
    const hook = renderController(uploadApi)
    mounted.push(hook)

    act(() =>
      hook.result.current.actions.stageFiles([
        new File(['image'], 'figure.png', { type: 'image/png' })
      ])
    )
    expect(hook.result.current.view.transfers).toHaveLength(1)
    const originalTransferId = hook.result.current.view.transfers[0].transferId

    act(() => expect(hook.result.current.actions.undo()).toBe(true))

    expect(hook.result.current.view.transfers).toEqual([])
    expect(uploadApi.abortTransfer).toHaveBeenCalledOnce()

    act(() => expect(hook.result.current.actions.redo()).toBe(true))
    expect(hook.result.current.view.transfers).toHaveLength(1)
    expect(hook.result.current.view.transfers[0].transferId).not.toBe(originalTransferId)
    expect(uploadApi.stageLocalFile).toHaveBeenCalledTimes(2)
  })

  it('retries only the failed file in a mixed batch and deduplicates repeated clicks', async () => {
    const retryResult = deferred<UploadedAttachment | null>()
    const attachment = (name: string): UploadedAttachment => ({
      id: name,
      sessionId: '.pending',
      name,
      originalName: name,
      path: `/uploads/.pending/${name}`,
      size: 1
    })
    const stageLocalFile = vi
      .fn()
      .mockResolvedValueOnce(attachment('a.txt'))
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce(attachment('c.txt'))
      .mockReturnValueOnce(retryResult.promise)
    const uploadApi = uploads(stageLocalFile)
    const hook = renderController(uploadApi)
    mounted.push(hook)
    const files = ['a.txt', 'b.txt', 'c.txt'].map((name) => new File(['x'], name))
    act(() => hook.result.current.actions.stageFiles(files))
    await flushAsyncWork()
    const completed = hook.result.current.view.attachments
    expect(completed.map((item) => item.id)).toEqual(['a.txt', 'c.txt'])
    const failed = hook.result.current.view.transfers[0]
    expect(failed).toMatchObject({ name: 'b.txt', status: 'error', canRetry: true })
    act(() => {
      hook.result.current.actions.retryTransfer(failed)
      hook.result.current.actions.retryTransfer(failed)
    })
    expect(stageLocalFile).toHaveBeenCalledTimes(4)
    expect(stageLocalFile.mock.calls[3][0]).toBe(files[1])
    expect(stageLocalFile.mock.calls[3][1].transferId).not.toBe(failed.transferId)
    retryResult.resolve(attachment('b.txt'))
    await flushAsyncWork()
    expect(hook.result.current.view.transfers).toEqual([])
    expect(hook.result.current.view.attachments).toEqual([...completed, attachment('b.txt')])
    expect(uploadApi.deleteUpload).not.toHaveBeenCalled()
    act(() => hook.result.current.actions.retryTransfer(failed))
    expect(stageLocalFile).toHaveBeenCalledTimes(4)
  })

  it('cancels a retry without removing earlier successful attachments', async () => {
    const pending = deferred<UploadedAttachment | null>()
    const successful: UploadedAttachment = {
      id: 'done',
      sessionId: '.pending',
      name: 'done.txt',
      originalName: 'done.txt',
      path: '/uploads/.pending/done.txt',
      size: 1
    }
    const stageLocalFile = vi
      .fn()
      .mockResolvedValueOnce(successful)
      .mockRejectedValueOnce(new Error('offline'))
      .mockReturnValueOnce(pending.promise)
    const uploadApi = uploads(stageLocalFile)
    const hook = renderController(uploadApi)
    mounted.push(hook)
    act(() =>
      hook.result.current.actions.stageFiles([
        new File(['x'], 'done.txt'),
        new File(['y'], 'retry.txt')
      ])
    )
    await flushAsyncWork()
    act(() => hook.result.current.actions.retryTransfer(hook.result.current.view.transfers[0]))
    const retry = hook.result.current.view.transfers[0]
    act(() => hook.result.current.actions.cancelTransfer(retry))
    pending.resolve({ ...successful, id: 'cancelled', path: '/uploads/.pending/cancelled.txt' })
    await flushAsyncWork()
    expect(hook.result.current.view.transfers).toEqual([])
    expect(hook.result.current.view.attachments).toEqual([successful])
    expect(uploadApi.deleteUpload).toHaveBeenCalledWith({ path: '/uploads/.pending/cancelled.txt' })
    expect(uploadApi.deleteUpload).not.toHaveBeenCalledWith({ path: successful.path })
  })

  it('ignores a retry requested from a different active draft', async () => {
    const stageLocalFile = vi.fn().mockRejectedValue(new Error('offline'))
    const hook = renderController(uploads(stageLocalFile))
    mounted.push(hook)
    act(() => hook.result.current.actions.stageFiles([new File(['x'], 'a.txt')]))
    await flushAsyncWork()
    const failed = hook.result.current.view.transfers[0]
    act(() => hook.selectDraft('session-b'))
    act(() => hook.result.current.actions.retryTransfer(failed))
    expect(stageLocalFile).toHaveBeenCalledOnce()
    act(() => hook.selectDraft('session-a'))
    expect(hook.result.current.view.transfers[0]).toMatchObject({ canRetry: true, status: 'error' })
  })

  it('restores a failed upload on redo without retrying it', async () => {
    const stageLocalFile = vi.fn().mockRejectedValue(new Error('disk full'))
    const hook = renderController(uploads(stageLocalFile))
    mounted.push(hook)

    act(() => hook.result.current.actions.stageFiles([new File(['paper'], 'paper.pdf')]))
    await flushAsyncWork()
    expect(hook.result.current.view.transfers[0]).toMatchObject({
      name: 'paper.pdf',
      status: 'error',
      error: 'Free up space on the device running Open Science, then try again.'
    })

    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    expect(hook.result.current.view.transfers).toEqual([])
    act(() => expect(hook.result.current.actions.redo()).toBe(true))

    expect(hook.result.current.view.transfers[0]).toMatchObject({
      name: 'paper.pdf',
      status: 'error',
      error: 'Free up space on the device running Open Science, then try again.'
    })
    expect(stageLocalFile).toHaveBeenCalledOnce()
  })

  it('preserves a shared pending transfer while undoing and redoing a later text edit', () => {
    const pending = deferred<UploadedAttachment | null>()
    const stageLocalFile = vi.fn(() => pending.promise)
    const uploadApi = uploads(stageLocalFile)
    const hook = renderController(uploadApi)
    mounted.push(hook)

    act(() => hook.result.current.actions.stageFiles([new File(['image'], 'figure.png')]))
    const transferId = hook.result.current.view.transfers[0].transferId
    act(() => hook.result.current.actions.changeDoc(textDoc('describe it')))

    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    expect(hook.result.current.view.transfers[0].transferId).toBe(transferId)
    act(() => expect(hook.result.current.actions.redo()).toBe(true))

    expect(hook.result.current.view.doc).toEqual(textDoc('describe it'))
    expect(hook.result.current.view.transfers[0].transferId).toBe(transferId)
    expect(stageLocalFile).toHaveBeenCalledOnce()
    expect(uploadApi.abortTransfer).not.toHaveBeenCalled()
  })

  it('keeps an attachment whose pending transfer completed after a later text edit', async () => {
    const pending = deferred<UploadedAttachment | null>()
    const uploadApi = uploads(vi.fn(() => pending.promise))
    const hook = renderController(uploadApi)
    mounted.push(hook)

    act(() => hook.result.current.actions.stageFiles([new File(['a'], 'paper.pdf')]))
    act(() => hook.result.current.actions.changeDoc(textDoc('explain this')))
    await act(async () => {
      pending.resolve({
        id: 'upload-a',
        sessionId: '.pending',
        name: 'paper.pdf',
        originalName: 'paper.pdf',
        path: '/uploads/paper.pdf',
        size: 1
      })
      await pending.promise
      await Promise.resolve()
    })

    act(() => expect(hook.result.current.actions.undo()).toBe(true))

    expect(hook.result.current.view.doc).toEqual(emptyDoc)
    expect(hook.result.current.view.attachments.map(({ id }) => id)).toEqual(['upload-a'])
    expect(hook.result.current.view.transfers).toEqual([])
    expect(uploadApi.deleteUpload).not.toHaveBeenCalled()
  })

  it('clears draft undo when prompt history replaces the Composer document', () => {
    const historyEntry: ComposerHistoryEntry = {
      id: 'session:message',
      messageId: 'message',
      doc: textDoc('history prompt')
    }
    const hook = renderController(uploads(), vi.fn().mockResolvedValue(undefined), [historyEntry])
    mounted.push(hook)

    act(() => hook.result.current.actions.changeDoc(textDoc('scratch')))
    act(() => expect(hook.result.current.actions.navigateHistory('previous')).toBe(true))

    expect(hook.result.current.view.doc).toEqual(textDoc('history prompt'))
    expect(hook.result.current.actions.undo()).toBe(false)
    expect(hook.result.current.actions.redo()).toBe(false)
  })

  it('clears draft undo when a customize prefill replaces the Composer document', () => {
    const hook = renderController()
    mounted.push(hook)
    hook.selectDraft('new:project')
    act(() => hook.result.current.actions.changeDoc(textDoc('scratch')))

    hook.setCustomizePrefill({
      requestId: 1,
      projectId: 'project',
      goal: 'specialist'
    })

    expect(docToText(hook.result.current.view.doc)).not.toBe('scratch')
    expect(hook.result.current.actions.undo()).toBe(false)
    expect(hook.result.current.actions.redo()).toBe(false)
  })

  it('undoes a long paste as one Composer edit', async () => {
    const uploadApi = uploads(
      vi.fn().mockResolvedValue({
        id: 'upload-paste',
        sessionId: '.pending',
        name: 'Pastedtext-payload.txt',
        originalName: 'Pastedtext-payload.txt',
        path: '/uploads/paste.txt',
        mimeType: 'text/plain',
        size: 7
      })
    )
    const hook = renderController(uploadApi)
    mounted.push(hook)
    const node: ComposerPastedTextNode = { type: 'pasted-text', id: 'paste-1', text: 'payload' }

    act(() =>
      hook.result.current.actions.stagePastedText(pastedDoc(node), node, {
        nodeIndex: 0,
        offset: 3
      })
    )
    await flushAsyncWork()
    act(() => expect(hook.result.current.actions.undo()).toBe(true))

    expect(hook.result.current.view.doc).toEqual(emptyDoc)
    expect(hook.result.current.view.caretRequest?.position).toEqual({ nodeIndex: 0, offset: 3 })
    expect(hook.result.current.view.attachments).toEqual([])
    expect(uploadApi.deleteUpload).not.toHaveBeenCalled()

    act(() => expect(hook.result.current.actions.redo()).toBe(true))
    expect(hook.result.current.view.doc.nodes[1]).toMatchObject({
      type: 'pasted-text',
      id: 'paste-1',
      attachmentId: 'upload-paste'
    })
    expect(hook.result.current.view.attachments[0]?.id).toBe('upload-paste')
  })

  it('stages a long pasted text node and binds the managed attachment back to its anchor', async () => {
    const pastedTextName = 'Pastedtext-div-data-pane-body-l.txt'
    const stageLocalFile = vi.fn().mockResolvedValue({
      id: 'upload-paste',
      sessionId: '.pending',
      name: pastedTextName,
      originalName: pastedTextName,
      path: `/uploads/${pastedTextName}`,
      mimeType: 'text/plain',
      size: 7
    })
    const hook = renderController(uploads(stageLocalFile))
    mounted.push(hook)
    const node: ComposerPastedTextNode = {
      type: 'pasted-text',
      id: 'paste-1',
      text: `<div data-pane-body="left">${'x'.repeat(50)}`
    }

    act(() => hook.result.current.actions.stagePastedText(pastedDoc(node), node))
    expect(hook.result.current.view.transfers[0]).toMatchObject({
      pastedTextId: 'paste-1',
      name: pastedTextName,
      mimeType: 'text/plain'
    })

    await flushAsyncWork()

    expect(hook.result.current.view.attachments).toHaveLength(1)
    expect(stageLocalFile.mock.calls[0]?.[0]).toBeInstanceOf(File)
    expect(stageLocalFile.mock.calls[0]?.[0].name).toBe(pastedTextName)
    expect(Array.from(pastedTextName.replace(/^Pastedtext-|\.txt$/gu, ''))).toHaveLength(20)
    expect(hook.result.current.view.doc.nodes[1]).toMatchObject({
      type: 'pasted-text',
      id: 'paste-1',
      attachmentId: 'upload-paste',
      transferId: undefined
    })
    expect(docToText(hook.result.current.view.doc)).toBe('before  after')
  })

  it('restarts and rebinds an undone pending long paste when it is redone', async () => {
    const first = deferred<UploadedAttachment | null>()
    const second = deferred<UploadedAttachment | null>()
    const stageLocalFile = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
    const uploadApi = uploads(stageLocalFile)
    const hook = renderController(uploadApi)
    mounted.push(hook)
    const node: ComposerPastedTextNode = { type: 'pasted-text', id: 'paste-1', text: 'payload' }

    act(() => hook.result.current.actions.stagePastedText(pastedDoc(node), node))
    const firstTransferId = hook.result.current.view.transfers[0].transferId
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    act(() => expect(hook.result.current.actions.redo()).toBe(true))

    const secondTransferId = hook.result.current.view.transfers[0].transferId
    expect(secondTransferId).not.toBe(firstTransferId)
    expect(hook.result.current.view.doc.nodes[1]).toMatchObject({
      type: 'pasted-text',
      id: 'paste-1',
      transferId: secondTransferId
    })

    await act(async () => {
      first.resolve({
        id: 'upload-old',
        sessionId: '.pending',
        name: 'old.txt',
        originalName: 'old.txt',
        path: '/uploads/old.txt',
        mimeType: 'text/plain',
        size: 7
      })
      await first.promise
      await Promise.resolve()
    })
    await act(async () => {
      second.resolve({
        id: 'upload-redone',
        sessionId: '.pending',
        name: 'redone.txt',
        originalName: 'redone.txt',
        path: '/uploads/redone.txt',
        mimeType: 'text/plain',
        size: 7
      })
      await second.promise
      await Promise.resolve()
    })

    expect(hook.result.current.view.attachments[0]?.id).toBe('upload-redone')
    expect(hook.result.current.view.doc.nodes[1]).toMatchObject({
      type: 'pasted-text',
      id: 'paste-1',
      transferId: undefined,
      attachmentId: 'upload-redone'
    })
    expect(uploadApi.deleteUpload).toHaveBeenCalledWith({ path: '/uploads/old.txt' })
  })

  it('releases a re-staged pasted attachment replaced by repeated undo and redo', async () => {
    const stageLocalFile = vi
      .fn()
      .mockResolvedValueOnce({
        id: 'upload-old',
        sessionId: '.pending',
        name: 'old.txt',
        originalName: 'old.txt',
        path: '/uploads/old.txt',
        mimeType: 'text/plain',
        size: 3
      })
      .mockResolvedValueOnce({
        id: 'upload-new',
        sessionId: '.pending',
        name: 'new.txt',
        originalName: 'new.txt',
        path: '/uploads/new.txt',
        mimeType: 'text/plain',
        size: 3
      })
      .mockResolvedValueOnce({
        id: 'upload-old-restaged',
        sessionId: '.pending',
        name: 'old-restaged.txt',
        originalName: 'old-restaged.txt',
        path: '/uploads/old-restaged.txt',
        mimeType: 'text/plain',
        size: 3
      })
      .mockResolvedValueOnce({
        id: 'upload-old-restaged-again',
        sessionId: '.pending',
        name: 'old-restaged-again.txt',
        originalName: 'old-restaged-again.txt',
        path: '/uploads/old-restaged-again.txt',
        mimeType: 'text/plain',
        size: 3
      })
    const uploadApi = uploads(stageLocalFile)
    const hook = renderController(uploadApi)
    mounted.push(hook)
    const oldPaste: ComposerPastedTextNode = { type: 'pasted-text', id: 'paste-old', text: 'old' }
    const newPaste: ComposerPastedTextNode = { type: 'pasted-text', id: 'paste-new', text: 'new' }

    act(() => hook.result.current.actions.stagePastedText(pastedDoc(oldPaste), oldPaste))
    await flushAsyncWork()
    act(() => hook.result.current.actions.stagePastedText(pastedDoc(newPaste), newPaste))
    await flushAsyncWork()
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    await flushAsyncWork()
    expect(hook.result.current.view.attachments[0]?.id).toBe('upload-old-restaged')

    act(() => expect(hook.result.current.actions.redo()).toBe(true))
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    await flushAsyncWork()

    expect(hook.result.current.view.attachments[0]?.id).toBe('upload-old-restaged-again')
    expect(uploadApi.deleteUpload).toHaveBeenCalledWith({ path: '/uploads/old-restaged.txt' })
  })

  it('stages copied pasted-text anchors as one independent upload batch', async () => {
    const stageLocalFile = vi
      .fn()
      .mockResolvedValueOnce({
        id: 'upload-a',
        sessionId: '.pending',
        name: 'Pasted text.txt',
        originalName: 'Pasted text.txt',
        path: '/uploads/a.txt',
        mimeType: 'text/plain',
        size: 5
      })
      .mockResolvedValueOnce({
        id: 'upload-b',
        sessionId: '.pending',
        name: 'Pasted text.txt',
        originalName: 'Pasted text.txt',
        path: '/uploads/b.txt',
        mimeType: 'text/plain',
        size: 5
      })
    const hook = renderController(uploads(stageLocalFile))
    mounted.push(hook)
    const pasteA: ComposerPastedTextNode = { type: 'pasted-text', id: 'copy-a', text: 'alpha' }
    const pasteB: ComposerPastedTextNode = { type: 'pasted-text', id: 'copy-b', text: 'bravo' }
    const doc: ComposerDoc = {
      nodes: [
        { type: 'text', text: 'before ' },
        pasteA,
        { type: 'text', text: ' middle ' },
        pasteB,
        { type: 'text', text: ' after' }
      ]
    }

    act(() => hook.result.current.actions.stagePastedText(doc, [pasteA, pasteB]))

    expect(hook.result.current.view.transfers).toHaveLength(2)
    expect(hook.result.current.view.transfers.map((transfer) => transfer.pastedTextId)).toEqual([
      'copy-a',
      'copy-b'
    ])

    await flushAsyncWork()

    expect(stageLocalFile).toHaveBeenCalledTimes(2)
    expect(hook.result.current.view.attachments.map((attachment) => attachment.id)).toEqual([
      'upload-a',
      'upload-b'
    ])
    expect(
      hook.result.current.view.doc.nodes
        .filter((node): node is ComposerPastedTextNode => node.type === 'pasted-text')
        .map((node) => ({ id: node.id, attachmentId: node.attachmentId }))
    ).toEqual([
      { id: 'copy-a', attachmentId: 'upload-a' },
      { id: 'copy-b', attachmentId: 'upload-b' }
    ])
  })

  it('restores staged pasted text at its exact position and Cmd+Z converts it back', async () => {
    const uploadApi = uploads(
      vi
        .fn()
        .mockResolvedValueOnce({
          id: 'upload-paste',
          sessionId: '.pending',
          name: 'Pasted text.txt',
          originalName: 'Pasted text.txt',
          path: '/uploads/Pasted text.txt',
          mimeType: 'text/plain',
          size: 7
        })
        .mockResolvedValueOnce({
          id: 'upload-paste-restaged',
          sessionId: '.pending',
          name: 'Pasted text.txt',
          originalName: 'Pasted text.txt',
          path: '/uploads/Pasted text-restaged.txt',
          mimeType: 'text/plain',
          size: 7
        })
    )
    const hook = renderController(uploadApi)
    mounted.push(hook)
    const node: ComposerPastedTextNode = {
      type: 'pasted-text',
      id: 'paste-1',
      text: 'payload'
    }
    act(() => hook.result.current.actions.stagePastedText(pastedDoc(node), node))
    await flushAsyncWork()

    expect(hook.result.current.view.attachments).toHaveLength(1)
    act(() =>
      hook.result.current.actions.changeDoc({
        nodes: [...hook.result.current.view.doc.nodes, { type: 'text', text: ' typed' }]
      })
    )
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    act(() => hook.result.current.actions.restorePastedText('paste-1'))

    expect(hook.result.current.view.doc).toEqual(textDoc('before payload after'))
    expect(hook.result.current.actions.redo()).toBe(false)
    expect(hook.result.current.view.attachments).toEqual([])
    expect(hook.result.current.view.caretRequest?.position).toEqual({
      nodeIndex: 0,
      offset: 'before payload'.length
    })
    expect(uploadApi.deleteUpload).toHaveBeenCalledWith({ path: '/uploads/Pasted text.txt' })

    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    await flushAsyncWork()

    expect(hook.result.current.view.doc.nodes[1]).toMatchObject({
      type: 'pasted-text',
      id: 'paste-1',
      attachmentId: 'upload-paste-restaged'
    })
    expect(docToText(hook.result.current.view.doc)).toBe('before  after')
    expect(hook.result.current.view.attachments[0]?.id).toBe('upload-paste-restaged')

    hook.selectDraft('session-b')
    expect(hook.result.current.view.caretRequest).toBeUndefined()
  })

  it('shows an actionable summary after attachment staging fails', async () => {
    const hook = renderController(uploads(vi.fn().mockRejectedValue(new Error('disk full'))))
    mounted.push(hook)
    const node: ComposerPastedTextNode = {
      type: 'pasted-text',
      id: 'paste-1',
      text: 'payload'
    }

    act(() => hook.result.current.actions.stagePastedText(pastedDoc(node), node))
    await flushAsyncWork()

    expect(hook.result.current.view.transfers).toEqual([])
    expect(hook.result.current.view.doc).toEqual(textDoc('before payload after'))
    expect(hook.result.current.view.attachments).toEqual([])
    expect(hook.result.current.view.attachmentNotice?.description).toBe(
      'Your pasted text is back in the draft. You can edit or send it.'
    )
    expect(hook.result.current.view.errorDetail).toBe('disk full')
    expect(hook.result.current.view.error).toMatch(/try again|storage|space/i)
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    expect(hook.result.current.view.doc).toEqual(emptyDoc)
  })

  it('keeps later text edits undoable when a converted paste upload fails', async () => {
    const pending = deferred<UploadedAttachment | null>()
    const hook = renderController(uploads(vi.fn(() => pending.promise)))
    mounted.push(hook)
    const node: ComposerPastedTextNode = { type: 'pasted-text', id: 'paste-1', text: 'payload' }

    act(() => hook.result.current.actions.stagePastedText(pastedDoc(node), node))
    act(() =>
      hook.result.current.actions.changeDoc({
        nodes: [...hook.result.current.view.doc.nodes, { type: 'text', text: ' typed' }]
      })
    )
    pending.reject(new Error('disk full'))
    await flushAsyncWork()

    expect(docToText(hook.result.current.view.doc)).toBe('before payload after typed')
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    expect(docToText(hook.result.current.view.doc)).toBe('before payload after')
  })

  it('rebinds an undo snapshot when a pending long paste finishes uploading', async () => {
    const pending = deferred<UploadedAttachment | null>()
    const hook = renderController(uploads(vi.fn(() => pending.promise)))
    mounted.push(hook)
    const node: ComposerPastedTextNode = { type: 'pasted-text', id: 'paste-1', text: 'payload' }

    act(() => hook.result.current.actions.stagePastedText(pastedDoc(node), node))
    act(() =>
      hook.result.current.actions.changeDoc({
        nodes: [...hook.result.current.view.doc.nodes, { type: 'text', text: ' question' }]
      })
    )
    await act(async () => {
      pending.resolve({
        id: 'upload-paste',
        sessionId: '.pending',
        name: 'Pastedtext-payload.txt',
        originalName: 'Pastedtext-payload.txt',
        path: '/uploads/paste.txt',
        mimeType: 'text/plain',
        size: 7
      })
      await pending.promise
      await Promise.resolve()
    })

    act(() => expect(hook.result.current.actions.undo()).toBe(true))

    expect(hook.result.current.view.doc.nodes[1]).toMatchObject({
      type: 'pasted-text',
      id: 'paste-1',
      attachmentId: 'upload-paste',
      transferId: undefined
    })
    expect(hook.result.current.view.attachments.map(({ id }) => id)).toEqual(['upload-paste'])
    expect(hook.result.current.view.transfers).toEqual([])
  })

  it('keeps the long paste inline when the composer attachment cap is already full', () => {
    const blocked = deferred<UploadedAttachment | null>()
    const hook = renderController(uploads(vi.fn(() => blocked.promise)))
    mounted.push(hook)
    act(() =>
      hook.result.current.actions.stageFiles(
        Array.from({ length: 10 }, (_, index) => new File(['x'], `file-${index}.txt`))
      )
    )
    expect(hook.result.current.view.transfers).toHaveLength(10)
    const node: ComposerPastedTextNode = {
      type: 'pasted-text',
      id: 'paste-1',
      text: 'payload'
    }

    act(() => hook.result.current.actions.stagePastedText(pastedDoc(node), node))

    expect(hook.result.current.view.doc).toEqual(textDoc('before payload after'))
    expect(hook.result.current.view.error).toBe('You can attach up to 10 files.')
  })

  it('finishes a pasted-text upload in the draft that started it after a session switch', async () => {
    const staged = deferred<UploadedAttachment | null>()
    const hook = renderController(uploads(vi.fn(() => staged.promise)))
    mounted.push(hook)
    const node: ComposerPastedTextNode = {
      type: 'pasted-text',
      id: 'paste-1',
      text: 'payload'
    }
    act(() => hook.result.current.actions.stagePastedText(pastedDoc(node), node))
    hook.selectDraft('session-b')

    await act(async () => {
      staged.resolve({
        id: 'upload-paste',
        sessionId: '.pending',
        name: 'Pasted text.txt',
        originalName: 'Pasted text.txt',
        path: '/uploads/Pasted text.txt',
        mimeType: 'text/plain',
        size: 7
      })
      await staged.promise
      await Promise.resolve()
    })

    expect(hook.result.current.view.attachments).toEqual([])
    hook.selectDraft('session-a')
    expect(hook.result.current.view.attachments[0]?.id).toBe('upload-paste')
    expect(hook.result.current.view.doc.nodes[1]).toMatchObject({
      type: 'pasted-text',
      id: 'paste-1',
      attachmentId: 'upload-paste'
    })
  })

  it('undoes a pasted attachment close by re-staging it, then undoes ordinary typing', async () => {
    const stageLocalFile = vi
      .fn()
      .mockResolvedValueOnce({
        id: 'upload-first',
        sessionId: '.pending',
        name: 'Pasted text.txt',
        originalName: 'Pasted text.txt',
        path: '/uploads/first.txt',
        mimeType: 'text/plain',
        size: 7
      })
      .mockResolvedValueOnce({
        id: 'upload-restaged',
        sessionId: '.pending',
        name: 'Pasted text.txt',
        originalName: 'Pasted text.txt',
        path: '/uploads/restaged.txt',
        mimeType: 'text/plain',
        size: 7
      })
    const uploadApi = uploads(stageLocalFile)
    const hook = renderController(uploadApi)
    mounted.push(hook)
    const node: ComposerPastedTextNode = {
      type: 'pasted-text',
      id: 'paste-1',
      text: 'payload'
    }
    act(() => hook.result.current.actions.stagePastedText(pastedDoc(node), node))
    await flushAsyncWork()
    expect(hook.result.current.view.attachments).toHaveLength(1)

    const firstAttachment = hook.result.current.view.attachments[0]
    act(() => hook.result.current.actions.removeAttachment(firstAttachment))
    expect(hook.result.current.view.doc).toEqual(textDoc('before  after'))
    expect(hook.result.current.view.attachments).toEqual([])

    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    await flushAsyncWork()
    expect(hook.result.current.view.attachments[0]?.id).toBe('upload-restaged')
    expect(hook.result.current.view.doc.nodes[1]).toMatchObject({
      type: 'pasted-text',
      id: 'paste-1',
      attachmentId: 'upload-restaged'
    })
    expect(uploadApi.deleteUpload).toHaveBeenCalledWith({ path: '/uploads/first.txt' })

    act(() => hook.result.current.actions.removeAttachment(hook.result.current.view.attachments[0]))
    act(() => hook.result.current.actions.changeDoc(textDoc('new typing')))
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    expect(hook.result.current.view.doc).toEqual(textDoc('before  after'))
  })

  it('undoes an atomic pasted-text anchor deletion emitted by the editor', async () => {
    const stageLocalFile = vi
      .fn()
      .mockResolvedValueOnce({
        id: 'upload-first',
        sessionId: '.pending',
        name: 'Pastedtext-payload.txt',
        originalName: 'Pastedtext-payload.txt',
        path: '/uploads/first.txt',
        mimeType: 'text/plain',
        size: 7
      })
      .mockResolvedValueOnce({
        id: 'upload-restaged',
        sessionId: '.pending',
        name: 'Pastedtext-payload.txt',
        originalName: 'Pastedtext-payload.txt',
        path: '/uploads/restaged.txt',
        mimeType: 'text/plain',
        size: 7
      })
    const hook = renderController(uploads(stageLocalFile))
    mounted.push(hook)
    const node: ComposerPastedTextNode = {
      type: 'pasted-text',
      id: 'paste-1',
      text: 'payload'
    }
    act(() => hook.result.current.actions.stagePastedText(pastedDoc(node), node))
    await flushAsyncWork()

    act(() => hook.result.current.actions.changeDoc(textDoc('before  after')))
    expect(hook.result.current.view.attachments).toEqual([])

    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    await flushAsyncWork()
    expect(hook.result.current.view.doc.nodes[1]).toMatchObject({
      type: 'pasted-text',
      id: 'paste-1',
      attachmentId: 'upload-restaged'
    })
  })

  it('undoes a selection edit that removes a pasted-text anchor and surrounding text', async () => {
    const stageLocalFile = vi
      .fn()
      .mockResolvedValueOnce({
        id: 'upload-first',
        sessionId: '.pending',
        name: 'Pastedtext-payload.txt',
        originalName: 'Pastedtext-payload.txt',
        path: '/uploads/first.txt',
        mimeType: 'text/plain',
        size: 7
      })
      .mockResolvedValueOnce({
        id: 'upload-restaged',
        sessionId: '.pending',
        name: 'Pastedtext-payload.txt',
        originalName: 'Pastedtext-payload.txt',
        path: '/uploads/restaged.txt',
        mimeType: 'text/plain',
        size: 7
      })
    const hook = renderController(uploads(stageLocalFile))
    mounted.push(hook)
    const node: ComposerPastedTextNode = { type: 'pasted-text', id: 'paste-1', text: 'payload' }
    act(() => hook.result.current.actions.stagePastedText(pastedDoc(node), node))
    await flushAsyncWork()

    act(() => hook.result.current.actions.changeDoc(textDoc('replacement')))
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    await flushAsyncWork()

    expect(hook.result.current.view.doc.nodes).toContainEqual(
      expect.objectContaining({
        type: 'pasted-text',
        id: 'paste-1',
        attachmentId: 'upload-restaged'
      })
    )
  })

  it('undoes only the closed paste when another staged paste falls back inline', async () => {
    const failedSecond = deferred<UploadedAttachment | null>()
    const stageLocalFile = vi
      .fn()
      .mockResolvedValueOnce({
        id: 'upload-a',
        sessionId: '.pending',
        name: 'Pasted text.txt',
        originalName: 'Pasted text.txt',
        path: '/uploads/a.txt',
        mimeType: 'text/plain',
        size: 5
      })
      .mockImplementationOnce(() => failedSecond.promise)
      .mockResolvedValueOnce({
        id: 'upload-a-restaged',
        sessionId: '.pending',
        name: 'Pasted text.txt',
        originalName: 'Pasted text.txt',
        path: '/uploads/a-restaged.txt',
        mimeType: 'text/plain',
        size: 5
      })
    const hook = renderController(uploads(stageLocalFile))
    mounted.push(hook)
    const pasteA: ComposerPastedTextNode = { type: 'pasted-text', id: 'paste-a', text: 'alpha' }
    const pasteB: ComposerPastedTextNode = { type: 'pasted-text', id: 'paste-b', text: 'bravo' }

    act(() => hook.result.current.actions.stagePastedText(pastedDoc(pasteA), pasteA))
    await flushAsyncWork()
    const boundA = hook.result.current.view.doc.nodes.find(
      (node): node is ComposerPastedTextNode => node.type === 'pasted-text'
    )!
    act(() =>
      hook.result.current.actions.stagePastedText(
        {
          nodes: [
            { type: 'text', text: 'before ' },
            boundA,
            { type: 'text', text: ' middle ' },
            pasteB,
            { type: 'text', text: ' after' }
          ]
        },
        pasteB
      )
    )
    act(() => hook.result.current.actions.removeAttachment(hook.result.current.view.attachments[0]))
    failedSecond.reject(new Error('disk full'))
    await flushAsyncWork()

    expect(hook.result.current.view.doc.nodes.some((node) => node.type === 'pasted-text')).toBe(
      false
    )
    expect(docToText(hook.result.current.view.doc)).toBe('before  middle bravo after')

    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    await flushAsyncWork()
    expect(docToText(hook.result.current.view.doc)).toBe('before  middle bravo after')
    expect(hook.result.current.view.doc.nodes).toContainEqual(
      expect.objectContaining({
        type: 'pasted-text',
        id: 'paste-a',
        attachmentId: 'upload-a-restaged'
      })
    )
    expect(hook.result.current.view.doc.nodes).not.toContainEqual(
      expect.objectContaining({ type: 'pasted-text', id: 'paste-b' })
    )
  })

  it('deletes an existing pasted attachment when a new long paste replaces its anchor', async () => {
    const stageLocalFile = vi
      .fn()
      .mockResolvedValueOnce({
        id: 'upload-old',
        sessionId: '.pending',
        name: 'Pasted text.txt',
        originalName: 'Pasted text.txt',
        path: '/uploads/old.txt',
        mimeType: 'text/plain',
        size: 3
      })
      .mockResolvedValueOnce({
        id: 'upload-new',
        sessionId: '.pending',
        name: 'Pasted text.txt',
        originalName: 'Pasted text.txt',
        path: '/uploads/new.txt',
        mimeType: 'text/plain',
        size: 3
      })
      .mockResolvedValueOnce({
        id: 'upload-old-restaged',
        sessionId: '.pending',
        name: 'Pasted text.txt',
        originalName: 'Pasted text.txt',
        path: '/uploads/old-restaged.txt',
        mimeType: 'text/plain',
        size: 3
      })
    const uploadApi = uploads(stageLocalFile)
    const hook = renderController(uploadApi)
    mounted.push(hook)
    const oldPaste: ComposerPastedTextNode = { type: 'pasted-text', id: 'paste-old', text: 'old' }
    const newPaste: ComposerPastedTextNode = { type: 'pasted-text', id: 'paste-new', text: 'new' }

    act(() => hook.result.current.actions.stagePastedText(pastedDoc(oldPaste), oldPaste))
    await flushAsyncWork()
    act(() => hook.result.current.actions.stagePastedText(pastedDoc(newPaste), newPaste))
    await flushAsyncWork()

    expect(uploadApi.deleteUpload).toHaveBeenCalledWith({ path: '/uploads/old.txt' })
    expect(hook.result.current.view.attachments.map((attachment) => attachment.id)).toEqual([
      'upload-new'
    ])
    expect(hook.result.current.view.doc.nodes).toContainEqual(
      expect.objectContaining({ type: 'pasted-text', id: 'paste-new' })
    )
    expect(hook.result.current.view.doc.nodes).not.toContainEqual(
      expect.objectContaining({ type: 'pasted-text', id: 'paste-old' })
    )

    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    await flushAsyncWork()

    expect(hook.result.current.view.doc.nodes).toContainEqual(
      expect.objectContaining({
        type: 'pasted-text',
        id: 'paste-old',
        attachmentId: 'upload-old-restaged'
      })
    )
    expect(hook.result.current.view.attachments.map(({ id }) => id)).toEqual([
      'upload-old-restaged'
    ])
  })

  it('re-stages a pending pasted attachment when undo restores its replaced anchor', async () => {
    const oldUpload = deferred<UploadedAttachment | null>()
    const newUpload = deferred<UploadedAttachment | null>()
    const stageLocalFile = vi
      .fn()
      .mockImplementationOnce(() => oldUpload.promise)
      .mockImplementationOnce(() => newUpload.promise)
      .mockResolvedValueOnce({
        id: 'upload-old-restaged',
        sessionId: '.pending',
        name: 'Pasted text.txt',
        originalName: 'Pasted text.txt',
        path: '/uploads/old-restaged.txt',
        mimeType: 'text/plain',
        size: 3
      })
    const hook = renderController(uploads(stageLocalFile))
    mounted.push(hook)
    const oldPaste: ComposerPastedTextNode = { type: 'pasted-text', id: 'paste-old', text: 'old' }
    const newPaste: ComposerPastedTextNode = { type: 'pasted-text', id: 'paste-new', text: 'new' }

    act(() => hook.result.current.actions.stagePastedText(pastedDoc(oldPaste), oldPaste))
    act(() => hook.result.current.actions.stagePastedText(pastedDoc(newPaste), newPaste))
    act(() => expect(hook.result.current.actions.undo()).toBe(true))
    await flushAsyncWork()

    expect(stageLocalFile).toHaveBeenCalledTimes(3)
    expect(hook.result.current.view.doc.nodes).toContainEqual(
      expect.objectContaining({
        type: 'pasted-text',
        id: 'paste-old',
        attachmentId: 'upload-old-restaged'
      })
    )
    expect(hook.result.current.view.attachments.map(({ id }) => id)).toEqual([
      'upload-old-restaged'
    ])
  })

  it('reuses the attachment slot when a new long paste replaces an anchor at the cap', () => {
    const blocked = deferred<UploadedAttachment | null>()
    const hook = renderController(uploads(vi.fn(() => blocked.promise)))
    mounted.push(hook)
    act(() =>
      hook.result.current.actions.stageFiles(
        Array.from({ length: 9 }, (_, index) => new File(['x'], `file-${index}.txt`))
      )
    )
    const oldPaste: ComposerPastedTextNode = { type: 'pasted-text', id: 'paste-old', text: 'old' }
    act(() => hook.result.current.actions.stagePastedText(pastedDoc(oldPaste), oldPaste))
    expect(hook.result.current.view.transfers).toHaveLength(10)

    const newPaste: ComposerPastedTextNode = { type: 'pasted-text', id: 'paste-new', text: 'new' }
    act(() => hook.result.current.actions.stagePastedText(pastedDoc(newPaste), newPaste))

    expect(hook.result.current.view.transfers).toHaveLength(10)
    expect(
      hook.result.current.view.transfers.some((item) => item.pastedTextId === 'paste-old')
    ).toBe(false)
    expect(
      hook.result.current.view.transfers.some((item) => item.pastedTextId === 'paste-new')
    ).toBe(true)
    expect(hook.result.current.view.doc.nodes).toContainEqual(
      expect.objectContaining({ type: 'pasted-text', id: 'paste-new' })
    )
    expect(hook.result.current.view.error).toBeNull()
  })

  it('commits a completed upload to the draft that started it after selection changes', async () => {
    const staged = deferred<UploadedAttachment | null>()
    const hook = renderController(uploads(vi.fn(() => staged.promise)))
    mounted.push(hook)

    act(() => hook.result.current.actions.stageFiles([new File(['a'], 'a.txt')]))
    hook.selectDraft('session-b')

    await act(async () => {
      staged.resolve({
        id: 'upload-a',
        sessionId: '.pending',
        name: 'a.txt',
        originalName: 'a.txt',
        path: '/uploads/a.txt',
        size: 1
      })
      await staged.promise
      await Promise.resolve()
    })

    expect(hook.result.current.view.attachments).toEqual([])
    hook.selectDraft('session-a')
    expect(hook.result.current.view.attachments.map((item) => item.id)).toEqual(['upload-a'])
  })

  it('restores a failed send only while its captured draft version is still current', () => {
    const hook = renderController()
    mounted.push(hook)

    act(() => hook.result.current.actions.changeDoc(textDoc('original')))
    const original = hook.result.current.lifecycle.captureSend()
    act(() => hook.result.current.lifecycle.clearDraft('session-a'))
    act(() => hook.result.current.lifecycle.restoreFailedSend(original))
    expect(hook.result.current.view.doc).toEqual(textDoc('original'))

    const superseded = hook.result.current.lifecycle.captureSend()
    act(() => hook.result.current.lifecycle.clearDraft('session-a'))
    act(() => hook.result.current.actions.changeDoc(textDoc('new intent')))
    act(() => hook.result.current.lifecycle.restoreFailedSend(superseded))
    expect(hook.result.current.view.doc).toEqual(textDoc('new intent'))
    expect(hook.result.current.view.errorDetail).toBe('original')
  })

  describe('restored PDF prose reading policy', () => {
    const region = { page: 1, left: 0.1, top: 0.2, right: 0.9, bottom: 0.8, split: 0.5 }
    const binding: SessionPdfContext['bindings'][number] = {
      version: 1,
      bindingId: 'reading-binding',
      sourceKind: 'artifact-version',
      sourceFileId: 'paper',
      sourceVersionId: 'paper-version',
      sourceSessionId: 'source-session',
      name: 'paper.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 42,
      checksum: 'a'.repeat(64),
      linkedAt: 1
    }
    const source = {
      sourceKind: binding.sourceKind,
      sourceFileId: binding.sourceFileId,
      sourceVersionId: binding.sourceVersionId
    }
    const activeSession = {
      id: 'session-a',
      projectId: 'project',
      runtimeContext: { revision: 1, pdfContext: { version: 1 as const, bindings: [binding] } }
    }

    it('consumes an admitted selection once and restores its frozen policy after a send failure', () => {
      const hook = renderController(uploads(), undefined, [], activeSession)
      mounted.push(hook)
      act(() => {
        hook.result.current.actions.changeDoc(textDoc('First question'))
        usePreviewWorkbenchStore.getState().setPdfProseRegions(binding.bindingId, [region])
        usePreviewWorkbenchStore.getState().setPdfProseRegions('unrelated-binding', [region])
      })
      const first = hook.result.current.lifecycle.captureSend()
      act(() => hook.result.current.lifecycle.clearDraft(first.draftKey, first.version))
      // Clearing or capturing a draft is not admission and must preserve the policy.
      expect(
        usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId[binding.bindingId]
      ).toEqual([region])
      act(() => hook.result.current.lifecycle.consumePdfProseReading(first))
      expect(usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId).toEqual({
        'unrelated-binding': [region]
      })
      act(() => hook.result.current.actions.changeDoc(textDoc('Next question')))
      expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toBeUndefined()
      expect(first.pdfProseReadingSelections).toEqual([{ source, proseRegions: [region] }])
      act(() => hook.result.current.lifecycle.clearDraft(first.draftKey))
      act(() => expect(hook.result.current.lifecycle.restoreFailedSend(first, true)).toBe(true))
      expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toEqual([
        { source, proseRegions: [region] }
      ])
    })

    it.each([
      'redraw',
      'clear',
      'native-to-area',
      'same-area-redraw',
      'clear-then-same-area'
    ] as const)('preserves a newer %s policy when the captured message is admitted', (change) => {
      const hook = renderController(uploads(), undefined, [], activeSession)
      mounted.push(hook)
      act(() =>
        usePreviewWorkbenchStore
          .getState()
          .setPdfProseRegions(binding.bindingId, change === 'native-to-area' ? [] : [region])
      )
      const snapshot = hook.result.current.lifecycle.captureSend()
      const newer =
        change === 'clear'
          ? []
          : change === 'same-area-redraw' || change === 'clear-then-same-area'
            ? [region]
            : [{ ...region, split: 0.6 }]
      if (change === 'clear-then-same-area')
        act(() => usePreviewWorkbenchStore.getState().clearPdfProseRegions(binding.bindingId))
      act(() => usePreviewWorkbenchStore.getState().setPdfProseRegions(binding.bindingId, newer))
      act(() => hook.result.current.lifecycle.consumePdfProseReading(snapshot))
      expect(
        usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId[binding.bindingId]
      ).toEqual(newer)
      expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toEqual([
        { source, proseRegions: newer }
      ])
    })

    it('does not consume another scope or a newly linked binding for the same PDF Version', () => {
      const hook = renderController(uploads(), undefined, [], activeSession)
      mounted.push(hook)
      act(() => usePreviewWorkbenchStore.getState().setPdfProseRegions(binding.bindingId, [region]))
      const snapshot = hook.result.current.lifecycle.captureSend()
      hook.selectSession({ ...activeSession, id: 'session-b' })
      act(() => usePreviewWorkbenchStore.getState().setPdfProseRegions(binding.bindingId, [region]))
      act(() => hook.result.current.lifecycle.consumePdfProseReading(snapshot))
      expect(
        usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId[binding.bindingId]
      ).toEqual([region])
      hook.selectSession({
        ...activeSession,
        runtimeContext: {
          revision: 2,
          pdfContext: { version: 1, bindings: [{ ...binding, bindingId: 'fresh-binding' }] }
        }
      })
      act(() => usePreviewWorkbenchStore.getState().setPdfProseRegions('fresh-binding', [region]))
      act(() => hook.result.current.lifecycle.consumePdfProseReading(snapshot))
      expect(
        usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId['fresh-binding']
      ).toEqual([region])
    })

    it.each([
      ['failed send', true],
      ['failed send', false],
      ['queued edit', true],
      ['queued edit', false]
    ] as const)('keeps %s policy after editing text (prose areas: %s)', (kind, withAreas) => {
      const hook = renderController(uploads(), undefined, [], activeSession)
      mounted.push(hook)
      if (withAreas)
        act(() =>
          usePreviewWorkbenchStore.getState().setPdfProseRegions(binding.bindingId, [region])
        )
      act(() => hook.result.current.actions.changeDoc(textDoc('Read this PDF')))
      const snapshot = hook.result.current.lifecycle.captureSend()
      if (kind === 'queued edit')
        snapshot.queuedEdit = {
          kind: 'user',
          sessionId: 'session-a',
          agentFrameId: 'frame',
          messageBranchId: 'branch',
          permissionProfile: 'full',
          specialistId: undefined,
          projectId: 'project',
          cwd: undefined
        }
      act(() => hook.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version))
      act(() =>
        usePreviewWorkbenchStore
          .getState()
          .setPdfProseRegions(binding.bindingId, [{ ...region, split: 0.7 }])
      )
      const liveMap = usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId
      act(() => expect(hook.result.current.lifecycle.restoreFailedSend(snapshot, true)).toBe(true))
      act(() => hook.result.current.actions.changeDoc(textDoc('Read this PDF, revised')))
      expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toEqual([
        { source, proseRegions: withAreas ? [region] : [] }
      ])
      expect(usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId).not.toBe(liveMap)
      expect(
        usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId[binding.bindingId]
      ).toEqual(withAreas ? [region] : [])
      if (snapshot.pdfProseReadingSelections)
        Object.assign(snapshot.pdfProseReadingSelections[0].proseRegions[0], { split: 0.8 })
      expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toEqual([
        { source, proseRegions: withAreas ? [region] : [] }
      ])
      act(() =>
        usePreviewWorkbenchStore
          .getState()
          .setPdfProseRegions(binding.bindingId, [{ ...region, split: 0.6 }])
      )
      hook.selectSession({ id: 'session-b', projectId: 'project' })
      hook.selectSession(activeSession)
      hook.remount()
      expect(
        usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId[binding.bindingId]
      ).toEqual([{ ...region, split: 0.6 }])
      expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toEqual([
        { source, proseRegions: [{ ...region, split: 0.6 }] }
      ])
      act(() => usePreviewWorkbenchStore.getState().clearPdfProseRegions(binding.bindingId))
      expect(
        usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId[binding.bindingId]
      ).toEqual([])
      expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toEqual([
        { source, proseRegions: [] }
      ])
    })

    it.each([false, true])(
      'parks an inactive failed send without changing the visible scope (preserve conflict: %s)',
      (preserve) => {
        const hook = renderController(uploads(), undefined, [], activeSession)
        mounted.push(hook)
        act(() => {
          hook.result.current.actions.changeDoc(textDoc('Earlier message'))
          usePreviewWorkbenchStore.getState().setPdfProseRegions(binding.bindingId, [region])
        })
        const snapshot = hook.result.current.lifecycle.captureSend()
        act(() => hook.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version))
        hook.selectSession({ ...activeSession, id: 'session-b' })
        act(() =>
          usePreviewWorkbenchStore
            .getState()
            .setPdfProseRegions(binding.bindingId, [{ ...region, split: 0.7 }])
        )
        const liveMap = usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId
        act(() =>
          expect(hook.result.current.lifecycle.restoreFailedSend(snapshot, preserve)).toBe(
            !preserve
          )
        )
        expect(usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId).toBe(liveMap)
        expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toEqual([
          { source, proseRegions: [{ ...region, split: 0.7 }] }
        ])
        hook.selectSession(activeSession)
        act(() => hook.result.current.actions.changeDoc(textDoc('Earlier message, revised')))
        expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toEqual([
          { source, proseRegions: [region] }
        ])
      }
    )

    it.each([false, true])(
      'restores into a bound Session with fresh binding IDs (inactive target: %s)',
      (inactive) => {
        const hook = renderController(uploads(), undefined, [], activeSession)
        mounted.push(hook)
        act(() => {
          hook.result.current.actions.changeDoc(textDoc('Message before binding'))
          usePreviewWorkbenchStore.getState().setPdfProseRegions(binding.bindingId, [region])
        })
        const snapshot = hook.result.current.lifecycle.captureSend()
        act(() => hook.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version))
        const boundSession = {
          ...activeSession,
          id: 'bound-session',
          runtimeContext: {
            revision: 2,
            pdfContext: {
              version: 1 as const,
              bindings: [{ ...binding, bindingId: 'fresh-binding' }]
            }
          }
        }
        hook.selectSession(inactive ? { id: 'other-session', projectId: 'project' } : boundSession)
        const liveMap = usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId
        act(() =>
          expect(
            hook.result.current.lifecycle.restoreFailedSend(snapshot, true, 'bound-session')
          ).toBe(!inactive)
        )
        if (inactive) {
          expect(usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId).toBe(liveMap)
          hook.selectSession(boundSession)
        }
        expect(
          usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId['fresh-binding']
        ).toEqual([region])
        expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toEqual([
          { source, proseRegions: [region] }
        ])
        act(() =>
          usePreviewWorkbenchStore
            .getState()
            .setPdfProseRegions('fresh-binding', [{ ...region, split: 0.6 }])
        )
        expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toEqual([
          { source, proseRegions: [{ ...region, split: 0.6 }] }
        ])
      }
    )

    it('invalidates restored policy on branch changes and filters unlinked or different Versions', () => {
      const graph = createLinearConversationGraph({
        sessionId: 'session-a',
        messages: [],
        createdAt: 1,
        updatedAt: 1
      })
      const sessionWithGraph = { ...activeSession, conversationGraph: graph }
      const hook = renderController(uploads(), undefined, [], sessionWithGraph)
      mounted.push(hook)
      act(() => {
        hook.result.current.actions.changeDoc(textDoc('Read this PDF'))
        usePreviewWorkbenchStore.getState().setPdfProseRegions(binding.bindingId, [region])
      })
      const snapshot = hook.result.current.lifecycle.captureSend()
      act(() => hook.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version))
      act(() => hook.result.current.lifecycle.restoreFailedSend(snapshot, true))
      hook.selectSession({
        ...sessionWithGraph,
        runtimeContext: {
          revision: 2,
          pdfContext: {
            version: 1,
            bindings: [
              {
                ...binding,
                bindingId: 'different-version-binding',
                sourceVersionId: 'different-version'
              }
            ]
          }
        }
      })
      expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toBeUndefined()
      hook.selectSession({
        ...sessionWithGraph,
        runtimeContext: {
          revision: 3,
          pdfContext: {
            version: 1,
            bindings: []
          }
        }
      })
      expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toBeUndefined()
      hook.selectSession({
        ...sessionWithGraph,
        conversationGraph: {
          ...graph,
          frames: [{ ...graph.frames[0], activeBranchId: 'different-branch' }]
        }
      })
      expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toBeUndefined()
      hook.selectSession(sessionWithGraph)
      expect(hook.result.current.lifecycle.captureSend().pdfProseReadingSelections).toBeUndefined()
    })

    it.each([
      [true, 3],
      [false, 3],
      [true, 0],
      [false, 0]
    ] as const)(
      'restores finalized staged policy to the visible target (areas: %s, linked PDFs: %s)',
      async (withAreas, linkedCount) => {
        const attachment: UploadedAttachment = {
          id: 'staged-pdf',
          sessionId: '.pending',
          name: 'paper.pdf',
          originalName: 'paper.pdf',
          path: '/uploads/.pending/paper.pdf',
          mimeType: 'application/pdf',
          size: 3
        }
        const hook = renderController(
          uploads(vi.fn().mockResolvedValue(attachment)),
          undefined,
          [],
          null
        )
        mounted.push(hook)
        hook.selectSession(undefined)
        act(() =>
          hook.result.current.actions.stageFiles([
            new File(['pdf'], 'paper.pdf', { type: 'application/pdf' })
          ])
        )
        await flushAsyncWork()
        act(() => {
          usePreviewWorkbenchStore.getState().setPendingPdfContext('project', {
            kind: 'staged-upload',
            attachmentId: attachment.id,
            previewItemId: `upload:${attachment.id}`
          })
          if (withAreas)
            usePreviewWorkbenchStore
              .getState()
              .setPdfProseRegions(`staged:${attachment.id}`, [region])
        })
        const snapshot = hook.result.current.lifecycle.captureSend()
        act(() => hook.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version))
        // The production conversation controller replaces the snapshot attachments at binding.
        snapshot.attachments = [
          {
            ...attachment,
            sessionId: 'bound-session',
            path: 'upload-version:finalized-version',
            versionId: 'finalized-version',
            versionNumber: 1
          }
        ]
        const finalizedBinding = {
          ...binding,
          bindingId: 'fresh-upload-binding',
          sourceKind: 'upload-version' as const,
          sourceFileId: attachment.id,
          sourceVersionId: 'finalized-version'
        }
        hook.selectSession(
          linkedCount
            ? {
                id: 'bound-session',
                projectId: 'project',
                runtimeContext: {
                  revision: 2,
                  pdfContext: {
                    version: 1,
                    bindings: linkedCount
                      ? [
                          finalizedBinding,
                          { ...binding, bindingId: 'other-a', sourceVersionId: 'other-version-a' },
                          { ...binding, bindingId: 'other-b', sourceVersionId: 'other-version-b' }
                        ]
                      : []
                  }
                }
              }
            : undefined
        )
        const targetId = linkedCount ? finalizedBinding.bindingId : `staged:${attachment.id}`
        act(() =>
          usePreviewWorkbenchStore
            .getState()
            .setPdfProseRegions(targetId, [{ ...region, split: 0.7 }])
        )
        act(() =>
          expect(
            hook.result.current.lifecycle.restoreFailedSend(
              snapshot,
              true,
              linkedCount ? 'bound-session' : undefined
            )
          ).toBe(true)
        )
        expect(usePreviewWorkbenchStore.getState().pdfProseRegionsByBindingId[targetId]).toEqual(
          withAreas ? [region] : []
        )
        const captured = hook.result.current.lifecycle.captureSend()
        expect(captured.pdfProseReadingSelections).toEqual([
          {
            source: linkedCount
              ? {
                  sourceKind: 'upload-version',
                  sourceFileId: attachment.id,
                  sourceVersionId: 'finalized-version'
                }
              : { attachmentId: attachment.id },
            proseRegions: withAreas ? [region] : []
          }
        ])
        if (linkedCount) expect(captured.pendingPdfContextAttachmentIds).toBeUndefined()
      }
    )

    it('retains a staged selection after clearing its preview link and restoring its attachment', async () => {
      const attachment: UploadedAttachment = {
        id: 'staged-pdf',
        sessionId: '.pending',
        name: 'paper.pdf',
        originalName: 'paper.pdf',
        path: '/uploads/.pending/paper.pdf',
        mimeType: 'application/pdf',
        size: 3
      }
      const hook = renderController(
        uploads(vi.fn().mockResolvedValue(attachment)),
        undefined,
        [],
        null
      )
      mounted.push(hook)
      act(() =>
        hook.result.current.actions.stageFiles([
          new File(['pdf'], 'paper.pdf', { type: 'application/pdf' })
        ])
      )
      await flushAsyncWork()
      act(() => {
        usePreviewWorkbenchStore.getState().setPendingPdfContext('project', {
          kind: 'staged-upload',
          attachmentId: attachment.id,
          previewItemId: `upload:${attachment.id}`
        })
        usePreviewWorkbenchStore.getState().setPdfProseRegions(`staged:${attachment.id}`, [region])
      })
      const snapshot = hook.result.current.lifecycle.captureSend()
      act(() => hook.result.current.lifecycle.clearDraft(snapshot.draftKey, snapshot.version))
      expect(usePreviewWorkbenchStore.getState().pendingPdfContextByProject.project).toBeUndefined()
      act(() => hook.result.current.lifecycle.restoreFailedSend(snapshot, true))
      act(() => hook.result.current.actions.changeDoc(textDoc('Read restored upload')))
      expect(hook.result.current.lifecycle.captureSend()).toMatchObject({
        pendingPdfContextAttachmentIds: [attachment.id],
        pdfProseReadingSelections: [
          { source: { attachmentId: attachment.id }, proseRegions: [region] }
        ]
      })
    })
  })

  it.each(['ordinary', 'revision'] as const)(
    'Q01 preserves %s queue intent through editing, undo and draft switching',
    (kind) => {
      const hook = renderController()
      mounted.push(hook)
      const queued = hook.result.current.lifecycle.captureRevision(textDoc('Queued'), [
        annotation()
      ])
      queued.queuedEdit = {
        kind: 'user',
        sessionId: 'session-a',
        agentFrameId: 'root',
        messageBranchId: 'branch-a',
        permissionProfile: 'full',
        specialistId: undefined,
        projectId: 'project',
        cwd: undefined,
        agentConfiguration: { providerId: 'provider', model: 'model-b', reasoningEffort: 'high' },
        ...(kind === 'revision' ? { revisionMessageId: 'historical-message' } : {})
      }
      act(() => expect(hook.result.current.lifecycle.restoreFailedSend(queued, true)).toBe(true))
      act(() => hook.result.current.actions.changeDoc(textDoc('Changed')))
      act(() => expect(hook.result.current.actions.undo()).toBe(true))
      expect(hook.result.current.view.doc).toEqual(queued.doc)
      act(() => expect(hook.result.current.actions.redo()).toBe(true))
      hook.selectDraft('session-b')
      expect(hook.result.current.view.queuedEdit).toBeUndefined()
      hook.selectDraft('session-a')
      const restored = hook.result.current.lifecycle.captureSend()
      expect(restored).toMatchObject({
        doc: textDoc('Changed'),
        annotations: [annotation()],
        attachments: [],
        queuedEdit: queued.queuedEdit
      })
      act(() => hook.result.current.actions.cancelQueuedEdit?.())
      expect(hook.result.current.view.queuedEdit).toBeUndefined()
      expect(hook.result.current.view.doc).toEqual(textDoc('Changed'))
      expect(hook.result.current.actions.undo()).toBe(false)
    }
  )

  it.each(['text', 'annotation', 'mention'] as const)(
    'Q01 rejects an occupied %s draft at equal and different versions',
    (content) => {
      const hook = renderController()
      mounted.push(hook)
      if (content === 'text')
        act(() => hook.result.current.actions.changeDoc(textDoc('Independent')))
      if (content === 'annotation')
        act(() => hook.result.current.actions.addAnnotation(annotation()))
      if (content === 'mention')
        act(() =>
          hook.result.current.actions.changeDoc({
            nodes: [{ type: 'skill', id: 'skill', name: 'skill' }]
          })
        )
      const before = hook.result.current.lifecycle.captureSend()
      const revision = hook.result.current.lifecycle.captureRevision(textDoc('Revision'), [])
      expect(revision.version).toBe(before.version)
      expect(hook.result.current.lifecycle.restoreFailedSend(revision, true)).toBe(false)
      expect(
        hook.result.current.lifecycle.restoreFailedSend(
          { ...revision, version: revision.version - 1 },
          true
        )
      ).toBe(false)
      expect(hook.result.current.lifecycle.captureSend()).toEqual(before)
    }
  )

  it('reports a queued-edit conflict without replacing the newer composer draft', () => {
    const hook = renderController()
    mounted.push(hook)

    act(() => hook.result.current.actions.changeDoc(textDoc('queued intent')))
    const queued = hook.result.current.lifecycle.captureSend()
    act(() => hook.result.current.lifecycle.clearDraft(queued.draftKey, queued.version))
    act(() => hook.result.current.actions.changeDoc(textDoc('new intent')))

    expect(hook.result.current.lifecycle.restoreFailedSend(queued, true)).toBe(false)
    expect(hook.result.current.view.doc).toEqual(textDoc('new intent'))
  })

  it('restores an older queued item after later queued drafts leave the composer empty', () => {
    const hook = renderController()
    mounted.push(hook)

    act(() => hook.result.current.actions.changeDoc(textDoc('first queued intent')))
    const first = hook.result.current.lifecycle.captureSend()
    act(() => hook.result.current.lifecycle.clearDraft(first.draftKey, first.version))
    act(() => hook.result.current.actions.changeDoc(textDoc('second queued intent')))
    const second = hook.result.current.lifecycle.captureSend()
    act(() => hook.result.current.lifecycle.clearDraft(second.draftKey, second.version))

    act(() => expect(hook.result.current.lifecycle.restoreFailedSend(first, true)).toBe(true))
    expect(hook.result.current.view.doc).toEqual(textDoc('first queued intent'))
  })

  it('discards queued uploads without changing the current draft version', () => {
    const uploadApi = uploads()
    const hook = renderController(uploadApi)
    mounted.push(hook)

    act(() => hook.result.current.actions.changeDoc(textDoc('current intent')))
    const current = hook.result.current.lifecycle.captureSend()
    act(() =>
      hook.result.current.lifecycle.discardSnapshot({
        ...current,
        attachments: [
          {
            id: 'queued-upload',
            sessionId: '.pending',
            name: 'queued.txt',
            originalName: 'queued.txt',
            path: '/uploads/queued.txt',
            size: 1
          }
        ]
      })
    )

    expect(uploadApi.deleteUpload).toHaveBeenCalledWith({ path: '/uploads/queued.txt' })
    expect(hook.result.current.lifecycle.captureSend().version).toBe(current.version)
  })

  it('clears a Side chat first prompt only when the captured draft is still current', () => {
    const hook = renderController()
    mounted.push(hook)

    act(() => hook.result.current.actions.changeDoc(textDoc('first prompt')))
    const admitted = hook.result.current.lifecycle.captureSend()
    act(() =>
      expect(hook.result.current.lifecycle.clearDraft(admitted.draftKey, admitted.version)).toBe(
        true
      )
    )
    expect(hook.result.current.view.doc).toEqual({ nodes: [] })

    act(() => hook.result.current.actions.changeDoc(textDoc('captured')))
    const superseded = hook.result.current.lifecycle.captureSend()
    act(() => hook.result.current.actions.changeDoc(textDoc('new intent')))
    act(() =>
      expect(
        hook.result.current.lifecycle.clearDraft(superseded.draftKey, superseded.version)
      ).toBe(false)
    )
    expect(hook.result.current.view.doc).toEqual(textDoc('new intent'))
  })

  it('refreshes a cached Skill catalog when the settings bridge is available', async () => {
    window.api = { settings: { listSkills: vi.fn() } } as unknown as Window['api']
    const loadSkills = vi.fn().mockResolvedValue(undefined)
    const hook = renderController(uploads(), loadSkills)
    mounted.push(hook)

    await act(async () => {
      await Promise.resolve()
    })

    expect(loadSkills).toHaveBeenCalledOnce()
  })

  it('skips draft persistence on unrelated re-renders and batches debounced rapid typing', () => {
    vi.useFakeTimers()
    try {
      configureComposerDraftStorage('scope')
      using setItem = vi.spyOn(Object.getPrototypeOf(sessionStorage), 'setItem')
      const hook = renderController()
      mounted.push(hook)
      expect(setItem).not.toHaveBeenCalled()

      // Park session-a and switch to session-b so multiple drafts exist.
      act(() => hook.result.current.actions.changeDoc(textDoc('parked draft')))
      act(() => vi.advanceTimersByTime(400))
      expect(setItem).toHaveBeenCalledTimes(1)
      hook.selectDraft('session-b')
      setItem.mockClear()

      // Unrelated re-render on the same draft key must perform 0 storage writes.
      hook.selectDraft('session-b')
      expect(setItem).not.toHaveBeenCalled()

      // 10 rapid typing updates perform 0 storage writes during typing, then 1 batched write.
      for (let i = 1; i <= 10; i += 1) {
        act(() => hook.result.current.actions.changeDoc(textDoc('a'.repeat(i))))
      }
      expect(setItem).not.toHaveBeenCalled()
      act(() => vi.advanceTimersByTime(400))
      expect(setItem).toHaveBeenCalledTimes(1)
      expect(sessionStorage.getItem('open-science-composer-drafts-v1')).toContain('aaaaaaaaaa')
    } finally {
      vi.useRealTimers()
    }
  })

  it('flushes pending debounced drafts synchronously on draft switch, pagehide, beforeunload, flushComposerDrafts, and unmount', () => {
    vi.useFakeTimers()
    try {
      configureComposerDraftStorage('scope')
      using setItem = vi.spyOn(Object.getPrototypeOf(sessionStorage), 'setItem')
      const hook = renderController()
      mounted.push(hook)

      // 1. Draft switch flushes immediately.
      act(() => hook.result.current.actions.changeDoc(textDoc('flush on switch')))
      expect(setItem).not.toHaveBeenCalled()
      hook.selectDraft('session-b')
      expect(setItem).toHaveBeenCalledTimes(1)
      expect(sessionStorage.getItem('open-science-composer-drafts-v1')).toContain('flush on switch')

      // 2. pagehide flushes immediately.
      setItem.mockClear()
      act(() => hook.result.current.actions.changeDoc(textDoc('flush on pagehide')))
      expect(setItem).not.toHaveBeenCalled()
      act(() => {
        window.dispatchEvent(new Event('pagehide'))
      })
      expect(setItem).toHaveBeenCalledTimes(1)
      expect(sessionStorage.getItem('open-science-composer-drafts-v1')).toContain(
        'flush on pagehide'
      )

      // 3. beforeunload flushes immediately.
      setItem.mockClear()
      act(() => hook.result.current.actions.changeDoc(textDoc('flush on beforeunload')))
      expect(setItem).not.toHaveBeenCalled()
      act(() => {
        window.dispatchEvent(new Event('beforeunload'))
      })
      expect(setItem).toHaveBeenCalledTimes(1)
      expect(sessionStorage.getItem('open-science-composer-drafts-v1')).toContain(
        'flush on beforeunload'
      )

      // 4. flushComposerDrafts() flushes immediately.
      setItem.mockClear()
      act(() => hook.result.current.actions.changeDoc(textDoc('flush via api')))
      expect(setItem).not.toHaveBeenCalled()
      const flushed = flushComposerDrafts()
      expect(flushed.text).toContain('flush via api')
      expect(setItem).toHaveBeenCalledTimes(1)

      // 5. Unmount flushes immediately.
      setItem.mockClear()
      act(() => hook.result.current.actions.changeDoc(textDoc('flush on unmount')))
      expect(setItem).not.toHaveBeenCalled()
      hook.unmount()
      expect(setItem).toHaveBeenCalledTimes(1)
      expect(sessionStorage.getItem('open-science-composer-drafts-v1')).toContain(
        'flush on unmount'
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('isolates sequential non-empty doc edits from re-rendering the controller host while notifying subscribers', () => {
    let renderCount = 0
    const container = document.createElement('div')
    const root = createRoot(container)
    const result = {
      current: undefined as unknown as ReturnType<typeof useWorkspaceComposerController>
    }
    const Harness = (): null => {
      renderCount += 1
      result.current = useWorkspaceComposerController({
        currentDraftKey: 'session-a',
        newConversationDraftKey: 'new:project',
        activeProjectId: 'project',
        pendingCustomizePrefill: undefined,
        onCustomizePrefillApplied: vi.fn(),
        historyEntries: [],
        activeSession: { id: 'session-a', projectId: 'project' },
        historyPolicy: {
          catalogSkillIds: new Set(),
          allowedSkillIds: undefined,
          skillCatalogReady: true,
          refreshSkillCatalog: false,
          specialistCatalogReady: true,
          specialistId: undefined,
          loadSkills: vi.fn().mockResolvedValue(undefined),
          loadSpecialists: vi.fn().mockResolvedValue(undefined)
        },
        canStageAttachments: true,
        supportsImageInput: true,
        uploads: uploads()
      })
      return null
    }

    try {
      act(() =>
        root.render(createElement(WorkspaceComposerDraftsProvider, null, createElement(Harness)))
      )
      const listener = vi.fn()
      const unsubscribe = result.current.view.subscribeDoc?.(listener)
      const initialRenders = renderCount

      // Empty -> non-empty flips coarse boundary (triggers 1 re-render).
      act(() => result.current.actions.changeDoc(textDoc('a')))
      expect(renderCount).toBe(initialRenders + 1)
      expect(listener).toHaveBeenCalledTimes(1)

      // Characters 2..10 must NOT re-render the host, while still updating view.doc & notifying subscribeDoc.
      const rendersAfterFirstChar = renderCount
      for (let i = 2; i <= 10; i += 1) {
        act(() => result.current.actions.changeDoc(textDoc('a'.repeat(i))))
        expect(renderCount, `at i=${i}`).toBe(rendersAfterFirstChar)
      }
      expect(listener).toHaveBeenCalledTimes(10)
      expect(docToText(result.current.view.doc)).toBe('aaaaaaaaaa')

      // Crossing back to empty flips coarse boundary (triggers 1 re-render).
      act(() => result.current.actions.changeDoc(emptyDoc))
      expect(renderCount).toBe(rendersAfterFirstChar + 1)
      unsubscribe?.()
    } finally {
      act(() => root.unmount())
    }
  })

  it('persists transfer removal when asynchronous transfer cancellation finishes after the debounce window', async () => {
    vi.useFakeTimers()
    try {
      configureComposerDraftStorage('scope')
      const stageDeferred = deferred<UploadedAttachment>()
      const abortDeferred = deferred<void>()
      const customUploads = uploads(vi.fn(() => stageDeferred.promise))
      customUploads.abortTransfer = vi.fn(() => abortDeferred.promise)

      const hook = renderController(customUploads)
      mounted.push(hook)

      act(() =>
        hook.result.current.actions.stageFiles([
          new File(['data'], 'slow-cancel.txt', { type: 'text/plain' })
        ])
      )
      expect(hook.result.current.view.transfers).toHaveLength(1)

      act(() => hook.result.current.actions.cancelTransfer(hook.result.current.view.transfers[0]))

      // Initial debounce flushes while abortTransfer is still pending (transfer persisted as cancelling).
      act(() => vi.advanceTimersByTime(400))
      expect(sessionStorage.getItem('open-science-composer-drafts-v1')).toContain('slow-cancel.txt')

      // Switch drafts before abortTransfer resolves to also exercise parked-draft persistence.
      hook.selectDraft('session-b')

      abortDeferred.resolve(undefined)
      await flushAsyncWork()

      act(() => vi.advanceTimersByTime(400))
      expect(sessionStorage.getItem('open-science-composer-drafts-v1') ?? '').not.toContain(
        'slow-cancel.txt'
      )
    } finally {
      vi.useRealTimers()
    }
  })
})

it('appends Library references to the restored target draft, preserves undo, and rejects stale targets', () => {
  const hook = renderController()
  mounted.push(hook)
  const reference = {
    type: 'literature' as const,
    itemId: 'paper',
    metadataRevision: 1,
    item: literatureItemInputSchema.parse({ itemType: 'journalArticle', title: 'Paper' })
  }
  act(() => hook.result.current.actions.changeDoc(textDoc('Draft A')))
  hook.selectDraft('session-b')
  act(() => hook.result.current.actions.changeDoc(textDoc('Draft B')))
  act(() =>
    expect(hook.result.current.actions.appendLiterature('session-a', [reference])).toBe(false)
  )
  expect(docToText(hook.result.current.view.doc)).toBe('Draft B')
  act(() =>
    expect(hook.result.current.actions.appendLiterature('session-b', [reference])).toBe(true)
  )
  expect(docToText(hook.result.current.view.doc)).toBe('Draft B @Paper')
  act(() => hook.result.current.actions.undo())
  expect(docToText(hook.result.current.view.doc)).toBe('Draft B')
  hook.selectDraft('session-a')
  expect(docToText(hook.result.current.view.doc)).toBe('Draft A')
})
