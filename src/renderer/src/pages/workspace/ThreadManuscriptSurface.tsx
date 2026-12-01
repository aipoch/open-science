import {
  Component,
  forwardRef,
  lazy,
  Suspense,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode
} from 'react'
import type { ManuscriptEditorHandle } from './previews/manuscript/ManuscriptEditor'
import { useTranslation } from 'react-i18next'

export type ThreadManuscriptSaveState = {
  canSave: boolean
  saving: boolean
  saveError?: string
  hasConflict: boolean
  canSaveAsDocx: boolean
  savingAsDocx: boolean
}

export type ThreadManuscriptSurfaceHandle = ManuscriptEditorHandle & {
  save: () => Promise<void>
  saveAsDocx: () => Promise<void>
  viewLatest: () => void
}

import { ErrorNotice } from '@/components/error-notice'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import type {
  ManagedFileVersionDescriptor,
  ManagedFileVersionInspectResult,
  ManagedFileVersionSaveTextEditRequest
} from '../../../../shared/managed-file-versions'
import { useManuscriptAskAI } from './previews/manuscript/ask-ai'
import { ManuscriptProposalReview } from './previews/manuscript/ManuscriptProposalReview'
import {
  matchesManuscriptProposal,
  matchesManuscriptProposalTarget,
  type ManuscriptProposal
} from './previews/manuscript/manuscript-proposal'
import { useManagedPreviewResource } from './previews/useManagedPreviewResource'
import './ThreadManuscriptSurface.css'

const ManuscriptEditor = lazy(() => import('./previews/manuscript/ManuscriptEditor'))

class ManuscriptErrorBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }
  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

const LoadManuscript = ({
  item,
  onLoaded
}: {
  item: PreviewFileItem
  onLoaded: (markdown: string) => void
}): React.JSX.Element => {
  const { t } = useTranslation()
  const docx = /\.docx$/iu.test(item.name)
  const maxBytes = (docx ? 8 : 1) * 1024 * 1024
  const { resource, error } = useManagedPreviewResource({ ...item, maxBytes })
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!resource) return
    const controller = new AbortController()
    const load = async (): Promise<void> => {
      if (resource.size > maxBytes) throw new Error('File exceeds editor limit')
      const response = await fetch(resource.url, { signal: controller.signal, cache: 'no-store' })
      if (!response.ok) throw new Error('File read failed')
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength !== resource.size || bytes.byteLength > maxBytes)
        throw new Error('Incomplete file')
      if (controller.signal.aborted) return
      const markdown = docx
        ? await (await import('./previews/manuscript/docx-import')).docxToMarkdown(bytes)
        : new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (markdown.includes('\0')) throw new Error('Not a text file')
      if (!controller.signal.aborted) onLoaded(markdown)
    }
    void load().catch(() => {
      if (!controller.signal.aborted) setFailed(true)
    })
    return () => controller.abort()
  }, [docx, maxBytes, onLoaded, resource])
  return failed || error ? (
    <ErrorNotice inline role="alert" title={t('Could not open this file.')} />
  ) : (
    <div role="status">{t('Loading…')}</div>
  )
}

export const ThreadManuscriptSurface = forwardRef<
  ThreadManuscriptSurfaceHandle,
  {
    item: PreviewFileItem
    projectId: string | undefined
    onDirtyChange: (dirty: boolean) => void
    managedInspect?: ManagedFileVersionInspectResult
    proposal?: ManuscriptProposal
    onDismissProposal?: (proposalId: string) => void
    reviewEnabled?: boolean
    onSaved?: (version: ManagedFileVersionDescriptor) => void
    onConflict?: (head: ManagedFileVersionDescriptor) => void
    onSaveStateChange?: (state: ThreadManuscriptSaveState) => void
  }
>(function ThreadManuscriptSurface(
  {
    item,
    projectId,
    onDirtyChange,
    managedInspect,
    proposal,
    onDismissProposal,
    reviewEnabled,
    onSaved,
    onConflict,
    onSaveStateChange
  },
  ref
): React.JSX.Element {
  const { t } = useTranslation()
  // Keep the source snapshot for this editing session. A metadata refresh or newer head must
  // not overwrite an in-progress manuscript. A different selection/reload gets a fresh key.
  const [source] = useState(item)
  const onAskAI = useManuscriptAskAI(projectId, source)
  const [markdown, setMarkdown] = useState<string>()
  const editorRef = useRef<ManuscriptEditorHandle>(null)
  const pendingSaveRef = useRef<ManagedFileVersionSaveTextEditRequest | undefined>(undefined)
  const [dirty, setDirty] = useState(false)
  const dirtyRef = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const reportDirty = (next: boolean): void => {
    dirtyRef.current = next
    setDirty(next)
    onDirtyChange(next)
  }
  const [reviewBusy, setReviewBusy] = useState(false)
  const [reviewFailure, setReviewFailure] = useState<{ id: string; stale: boolean }>()
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string>()
  const [savingAsDocx, setSavingAsDocx] = useState(false)
  const [saveAsDocxError, setSaveAsDocxError] = useState<string>()
  const [conflictHead, setConflictHead] = useState<ManagedFileVersionDescriptor>()
  const docx = /\.docx$/iu.test(source.name)
  type ManagedBaseline = {
    source: 'artifact'
    projectId: string
    fileId: string
    basedOnVersionId: string
    expectedHeadVersionId: string
  }
  const deriveManagedBaseline = (): ManagedBaseline | undefined =>
    managedInspect &&
    projectId &&
    (item.source === undefined || item.source === 'artifact') &&
    item.managedFileId &&
    /\.(md|markdown)$/iu.test(item.name) &&
    managedInspect.canEdit &&
    managedInspect.selectedVersionId === managedInspect.headVersionId
      ? {
          source: 'artifact',
          projectId,
          fileId: item.managedFileId,
          basedOnVersionId: managedInspect.selectedVersionId,
          expectedHeadVersionId: managedInspect.headVersionId
        }
      : undefined
  const [managedBaselineState, setManagedBaseline] = useState<ManagedBaseline | undefined>(
    deriveManagedBaseline
  )
  const managedBaseline = managedBaselineState ?? deriveManagedBaseline()
  const canPersist = managedBaseline !== undefined
  const save = async (): Promise<void> => {
    if (!canPersist || !managedBaseline || saving) return
    if (editorRef.current?.hasUnsupportedFormatting()) {
      setSaveError(
        t(
          'Markdown cannot save underline, color, alignment or paragraph indentation. Remove it and try again.'
        )
      )
      return
    }
    const content = editorRef.current?.getMarkdown() ?? markdown ?? ''
    const baseline = { ...managedBaseline, content }
    const pending = pendingSaveRef.current
    if (
      !pending ||
      pending.source !== baseline.source ||
      pending.projectId !== baseline.projectId ||
      pending.fileId !== baseline.fileId ||
      pending.basedOnVersionId !== baseline.basedOnVersionId ||
      pending.expectedHeadVersionId !== baseline.expectedHeadVersionId ||
      pending.content !== baseline.content
    ) {
      pendingSaveRef.current = { ...baseline, operationId: crypto.randomUUID() }
    }
    setSaving(true)
    setSaveError(undefined)
    try {
      const result = await window.api.managedFileVersions.saveTextEdit(pendingSaveRef.current!)
      if (!result.ok) {
        if (result.error.code === 'STORAGE_COLLISION' || result.error.code === 'OPERATION_FAILED')
          pendingSaveRef.current = undefined
        setSaveError(result.error.message)
        return
      }
      if (result.value.kind === 'conflict') {
        setConflictHead(result.value.actualHead)
        setSaveError(t('This file has a newer version.'))
        return
      }
      const savedVersion = result.value.version
      pendingSaveRef.current = undefined
      setConflictHead(undefined)
      if (editorRef.current?.getMarkdown() !== content) return
      editorRef.current?.reset(content)
      setManagedBaseline((current) =>
        current
          ? {
              ...current,
              basedOnVersionId: savedVersion.id,
              expectedHeadVersionId: savedVersion.id
            }
          : current
      )
      if (result.value.kind === 'created') onSaved?.(savedVersion)
    } catch {
      setSaveError(t('Changes could not be saved.'))
    } finally {
      setSaving(false)
    }
  }
  const viewLatest = (): void => {
    if (conflictHead) onConflict?.(conflictHead)
  }
  const editorMarkdown =
    canPersist && managedInspect?.text !== undefined ? managedInspect.text : markdown
  const canSaveAsDocx = docx && editorMarkdown !== undefined
  const saveAsDocx = async (): Promise<void> => {
    if (!canSaveAsDocx || savingAsDocx) return
    setSavingAsDocx(true)
    setSaveAsDocxError(undefined)
    try {
      const content = editorRef.current?.getMarkdown() ?? editorMarkdown ?? ''
      const { saveMarkdownAsDocx } = await import('./previews/manuscript/docx-export')
      await saveMarkdownAsDocx({
        markdown: content,
        name: source.name,
        save: (request) => window.api.saveBlobFile(request)
      })
    } catch {
      setSaveAsDocxError(t('Changes could not be saved.'))
    } finally {
      setSavingAsDocx(false)
    }
  }
  // The preview header owns the save controls, while this surface owns the editor state they act on.
  useEffect(() => {
    onSaveStateChange?.({
      canSave: canPersist,
      saving,
      saveError,
      hasConflict: conflictHead !== undefined,
      canSaveAsDocx,
      savingAsDocx
    })
  }, [canPersist, canSaveAsDocx, conflictHead, onSaveStateChange, saveError, saving, savingAsDocx])
  useImperativeHandle(ref, () => ({
    getMarkdown: () => editorRef.current?.getMarkdown() ?? editorMarkdown ?? '',
    reset: (nextMarkdown) => editorRef.current?.reset(nextMarkdown),
    hasUnsupportedFormatting: () => editorRef.current?.hasUnsupportedFormatting() ?? false,
    save,
    saveAsDocx,
    viewLatest
  }))
  const matchingProposal =
    proposal && matchesManuscriptProposalTarget(proposal, source) ? proposal : undefined

  const stale =
    matchingProposal &&
    managedInspect &&
    !matchesManuscriptProposal(matchingProposal, source, managedInspect)
  const review = async (decision: 'accept' | 'reject'): Promise<void> => {
    if (!matchingProposal || !projectId || reviewBusy || !reviewEnabled) return
    if (decision === 'accept' && (dirtyRef.current || saving || !managedInspect)) return
    const request = {
      projectId,
      sessionId: matchingProposal.target.sessionId,
      proposalId: matchingProposal.id
    }
    setReviewBusy(true)
    setReviewFailure(undefined)
    try {
      const outcome = await window.api.manuscriptProposal[decision](request)
      if (!mounted.current) return
      if (outcome.kind === 'saved') {
        if (!dirtyRef.current && outcome.result.version.id === outcome.result.headVersionId) {
          editorRef.current?.reset(matchingProposal.proposedContent)
          if (managedBaseline) {
            setManagedBaseline((current) =>
              current
                ? {
                    ...current,
                    basedOnVersionId: outcome.result.version.id,
                    expectedHeadVersionId: outcome.result.version.id
                  }
                : current
            )
          }
          onSaved?.(outcome.result.version)
        }
      } else if (outcome.kind !== 'rejected' && outcome.kind !== 'resolved') {
        setReviewFailure({ id: matchingProposal.id, stale: outcome.kind === 'stale' })
        return
      }
      onDismissProposal?.(matchingProposal.id)
    } catch {
      setReviewFailure({ id: matchingProposal.id, stale: false })
    } finally {
      setReviewBusy(false)
    }
  }

  return (
    <ManuscriptErrorBoundary
      fallback={<ErrorNotice inline role="alert" title={t('Could not open this file.')} />}
    >
      <div
        className="thread-manuscript-surface"
        data-thread-proposal={matchingProposal ? '' : undefined}
      >
        {matchingProposal ? (
          <ManuscriptProposalReview
            key={matchingProposal.id}
            proposal={matchingProposal}
            notice={
              dirty && reviewEnabled
                ? t('Save or discard your manuscript changes before accepting these edits.')
                : reviewFailure?.id === matchingProposal.id && !reviewFailure.stale
                  ? t('Changes could not be saved.')
                  : stale || (reviewFailure?.id === matchingProposal.id && reviewFailure.stale)
                    ? t(
                        'The file changed after these edits were suggested. Ask the AI to try again.'
                      )
                    : undefined
            }
            onDismiss={(proposalId) => onDismissProposal?.(proposalId)}
            onReject={reviewEnabled ? () => review('reject') : undefined}
            onAccept={
              reviewEnabled &&
              !dirty &&
              !saving &&
              managedInspect &&
              !stale &&
              !(reviewFailure?.id === matchingProposal.id && reviewFailure.stale)
                ? () => review('accept')
                : undefined
            }
            accepting={reviewBusy}
          />
        ) : null}
        {saveAsDocxError ? (
          <div
            role="alert"
            className="shrink-0 border-b border-border-300/50 px-3 py-2 text-xs text-destructive"
          >
            {saveAsDocxError}
          </div>
        ) : null}
        {editorMarkdown === undefined ? (
          <LoadManuscript item={source} onLoaded={setMarkdown} />
        ) : (
          <Suspense fallback={<div role="status">{t('Loading…')}</div>}>
            <div className="thread-manuscript-surface-editor" inert={saving || reviewBusy}>
              <ManuscriptEditor
                ref={editorRef}
                initialMarkdown={editorMarkdown}
                documentName={source.name}
                onAskAI={onAskAI}
                onDirtyChange={reportDirty}
                markdownOnly={canPersist || docx}
              />
            </div>
          </Suspense>
        )}
      </div>
    </ManuscriptErrorBoundary>
  )
})
