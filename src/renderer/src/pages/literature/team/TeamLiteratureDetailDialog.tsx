import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import * as Dialog from '@/components/ui/dialog'
import {
  dialogBodyClassName,
  dialogCloseButtonClassName,
  dialogDescriptionClassName,
  dialogFooterClassName,
  dialogFormInputClassName,
  dialogFormLabelClassName,
  dialogFormTextareaClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import {
  AlertTriangle,
  Check,
  Cloud,
  Download,
  HardDriveDownload,
  Link2,
  LoaderCircle,
  Pencil,
  Save,
  Sparkles,
  Trash2,
  Upload,
  X
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import type { LiteraturePreviewItem } from '../renderer-host'
import { useLiteratureHost } from '../renderer-host'
import { literatureOverviewSource } from '../../../../../shared/literature-overview'
import type {
  TeamLiteratureAttachment,
  TeamLiteratureConflictDetail,
  TeamLiteratureErrorCode,
  TeamLiteratureItemDetail,
  TeamLiteratureResponse
} from '../../../../../shared/team-literature'
import { stageUploadFile } from '@/lib/upload-transfer'
import { LITERATURE_PREVIEW_SESSION_ID } from '../../../../../shared/literature-attachment-reference'
import { LiteratureRatingControl } from '../list/LiteratureInlineEditors'
import { LiteratureReadingStatusLabel } from '../LiteratureReadingStatusLabel'
import type { TeamLiteratureController } from './useTeamLiterature'

type TeamDetail = TeamLiteratureResponse['get']

type MetadataDraft = Readonly<{
  title: string
  abstract: string
  year: string
  containerTitle: string
  url: string
  doi: string
}>

const metadataDraft = (detail: TeamLiteratureItemDetail): MetadataDraft => ({
  title: detail.item.title,
  abstract: detail.item.abstract,
  year: detail.item.issued_year === null ? '' : String(detail.item.issued_year),
  containerTitle: detail.item.container_title,
  url: detail.item.url,
  doi: detail.item.identifiers.find(({ scheme }) => scheme.toLowerCase() === 'doi')?.value ?? ''
})

type MetadataPatch = {
  itemType?: TeamLiteratureItemDetail['item']['itemType']
  title?: string
  abstract?: string
  issued_text?: string
  issued_year?: number | null
  container_title?: string
  url?: string
  identifiers?: TeamLiteratureItemDetail['item']['identifiers']
}

/**
 * Patch only edited fields to preserve additional DOIs, free-form dates and concurrent changes.
 */
const draftItem = (
  draft: MetadataDraft,
  baseDetail: TeamLiteratureItemDetail,
  targetDetail: TeamLiteratureItemDetail = baseDetail
): MetadataPatch => {
  const base = metadataDraft(baseDetail)
  const patch: MetadataPatch = {}
  const trimmedTitle = draft.title.trim()
  if (trimmedTitle !== base.title.trim()) patch.title = trimmedTitle
  if (draft.abstract !== base.abstract) patch.abstract = draft.abstract
  if (draft.containerTitle !== base.containerTitle) patch.container_title = draft.containerTitle
  if (draft.url !== base.url) patch.url = draft.url

  const trimmedYear = draft.year.trim()
  if (trimmedYear !== base.year.trim()) {
    const parsedYear = Number(trimmedYear)
    const hasValidYear =
      trimmedYear !== '' && Number.isInteger(parsedYear) && parsedYear >= 1 && parsedYear <= 9999
    if (trimmedYear === '') {
      patch.issued_year = null
      patch.issued_text = ''
    } else if (hasValidYear) {
      patch.issued_year = parsedYear
      patch.issued_text = trimmedYear
    }
  }

  const trimmedDoi = draft.doi.trim()
  if (trimmedDoi !== base.doi.trim()) {
    const nextIdentifiers = [...targetDetail.item.identifiers]
    const firstDoiIndex = nextIdentifiers.findIndex(({ scheme }) => scheme.toLowerCase() === 'doi')
    if (trimmedDoi) {
      if (firstDoiIndex >= 0) {
        nextIdentifiers[firstDoiIndex] = {
          ...nextIdentifiers[firstDoiIndex],
          value: trimmedDoi
        }
      } else {
        nextIdentifiers.push({ scheme: 'doi', value: trimmedDoi })
      }
    } else if (firstDoiIndex >= 0) {
      nextIdentifiers.splice(firstDoiIndex, 1)
    }
    patch.identifiers = nextIdentifiers
  }
  return patch
}

// Compare only the fields shown in the metadata editor.
const conflictRows = (
  draft: MetadataDraft,
  latest: TeamLiteratureItemDetail,
  t: TFunction
): Array<{ label: string; mine: string; latest: string }> => {
  const current = metadataDraft(latest)
  return (
    [
      { label: t('Title'), mine: draft.title, latest: current.title },
      { label: t('Year'), mine: draft.year, latest: current.year },
      { label: t('Container title'), mine: draft.containerTitle, latest: current.containerTitle },
      { label: t('DOI'), mine: draft.doi, latest: current.doi },
      { label: t('URL'), mine: draft.url, latest: current.url },
      { label: t('Abstract'), mine: draft.abstract, latest: current.abstract }
    ] as const
  ).filter((row) => row.mine !== row.latest)
}

/** Show shared metadata, overviews and attachments alongside private reading state. */
export function TeamLiteratureDetailDialog({
  itemId,
  controller,
  onClose,
  onChanged,
  onPreview,
  onLinkToProject,
  onSaveToPersonal,
  onReadWithAgent
}: Readonly<{
  itemId: string | undefined
  controller: TeamLiteratureController
  onClose: () => void
  onChanged: () => void
  onPreview: (item: LiteraturePreviewItem) => void
  onLinkToProject: (itemId: string) => void
  onSaveToPersonal: (itemId: string) => void | Promise<void>
  onReadWithAgent: (itemId: string) => void
}>): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { api: hostApi, getPreviewFormatForFile } = useLiteratureHost()
  const [loadedDetail, setLoadedDetail] = useState<{
    connectionKey: string
    itemId: string
    detail: TeamDetail
  }>()
  const detail =
    itemId &&
    loadedDetail?.itemId === itemId &&
    loadedDetail.connectionKey === controller.connectionKey
      ? loadedDetail.detail
      : undefined
  const setDetail = useCallback(
    (next: TeamDetail | undefined, connectionKey = controller.connectionKey): void => {
      setLoadedDetail(next ? { connectionKey, itemId: next.item.id, detail: next } : undefined)
    },
    [controller.connectionKey]
  )
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<TeamLiteratureErrorCode>()
  const [revision, setRevision] = useState(0)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<MetadataDraft>()
  const [savingMetadata, setSavingMetadata] = useState(false)
  const [metadataError, setMetadataError] = useState<string>()
  const [conflict, setConflict] = useState<TeamLiteratureConflictDetail>()
  const [readingStatus, setReadingStatus] = useState<'unread' | 'reading' | 'read'>('unread')
  const [rating, setRating] = useState(0)
  const [note, setNote] = useState('')
  const [savingPrivate, setSavingPrivate] = useState(false)
  const [privateStatus, setPrivateStatus] = useState<string>()
  const [syncFeedback, setSyncFeedback] = useState<{
    itemId: string
    error?: TeamLiteratureErrorCode
  }>()
  const [attachmentBusy, setAttachmentBusy] = useState<string>()
  const [attachmentError, setAttachmentError] = useState<string>()
  const [uploading, setUploading] = useState(false)
  const [uploadKind, setUploadKind] = useState<'fullText' | 'supplement' | 'other'>('fullText')
  const [attachmentToDelete, setAttachmentToDelete] = useState<TeamLiteratureAttachment>()
  const [deletingAttachment, setDeletingAttachment] = useState(false)
  const [publishingOverview, setPublishingOverview] = useState(false)
  const [overviewStatus, setOverviewStatus] = useState<string>()
  const [savingToPersonal, setSavingToPersonal] = useState(false)
  const uploadInput = useRef<HTMLInputElement>(null)
  const mounted = useRef(true)
  const activeTarget = useRef({ connectionKey: controller.connectionKey, itemId })
  const isCurrentTarget = (connectionKey: string, targetItemId: string | undefined): boolean =>
    mounted.current &&
    activeTarget.current.connectionKey === connectionKey &&
    activeTarget.current.itemId === targetItemId

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    activeTarget.current = { connectionKey: controller.connectionKey, itemId }
    // Clear stale details and drafts when the target changes or the dialog closes.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Clear transient state when the target changes.
    setLoadedDetail((current) =>
      itemId && current?.itemId === itemId && current.connectionKey === controller.connectionKey
        ? current
        : undefined
    )
    setEditing(false)
    setDraft(undefined)
    setConflict(undefined)
    setMetadataError(undefined)
    setPrivateStatus(undefined)
    setSyncFeedback(undefined)
    setAttachmentError(undefined)
    setAttachmentToDelete(undefined)
    setOverviewStatus(undefined)
    setError(undefined)
  }, [controller.connectionKey, itemId])

  useEffect(() => {
    if (!itemId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- Stop loading when the dialog closes.
      setLoading(false)
      return
    }
    let active = true
    const requestConnectionKey = controller.connectionKey
    setLoading(true)
    setError(undefined)
    void controller.execute({ action: 'get', itemId }).then((result) => {
      if (!active) return
      setLoading(false)
      if (!result.ok) {
        setError(result.error)
        return
      }
      setDetail(result.data, requestConnectionKey)
    })
    return () => {
      active = false
    }
    // Depend on stable controller members to avoid refetching on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller.connectionKey, controller.execute, itemId, revision, setDetail])

  useEffect(() => {
    if (!detail) return
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Reset the draft when a new item or revision arrives.
    setEditing(false)
    setDraft(undefined)
    setConflict(undefined)
    setReadingStatus(detail.user_state.reading_status)
    setRating(detail.user_state.rating)
    setNote(detail.user_state.personal_note)
    setPrivateStatus(undefined)
    // Keep unsaved edits until the item or server data changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail?.item.id, detail?.item.metadata_revision])

  const refreshDetail = (): void => setRevision((value) => value + 1)
  const errorText = (code: TeamLiteratureErrorCode): string => controller.errorMessage(code)
  const sectionLabel = (key: string): string => {
    switch (key) {
      case 'question':
        return t('Question')
      case 'population':
        return t('Population')
      case 'methods':
        return t('Methods')
      case 'results':
        return t('Results')
      case 'limitations':
        return t('Limitations')
      default:
        return key
    }
  }
  const overviewEntries = useMemo(
    () => Object.entries(detail?.overviews ?? {}),
    [detail?.overviews]
  )
  const publicationCheck = detail?.publication_check
  const retractionDetail = (() => {
    if (
      !publicationCheck ||
      typeof publicationCheck !== 'object' ||
      Array.isArray(publicationCheck)
    )
      return undefined
    for (const field of ['retraction_note', 'reason', 'message', 'notice', 'summary']) {
      const value = (publicationCheck as Record<string, unknown>)[field]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
    return undefined
  })()

  const saveMetadata = async (item: MetadataPatch, expectedRevision: number): Promise<void> => {
    if (!detail || savingMetadata) return
    if (Object.keys(item).length === 0) {
      setEditing(false)
      setConflict(undefined)
      setDraft(undefined)
      return
    }
    const targetItemId = detail.item.id
    const targetConnection = controller.connectionKey
    setSavingMetadata(true)
    setMetadataError(undefined)
    const result = await controller.execute({
      action: 'patch',
      itemId: targetItemId,
      expectedMetadataRevision: expectedRevision,
      item
    })
    if (mounted.current) setSavingMetadata(false)
    if (!isCurrentTarget(targetConnection, targetItemId)) return
    if (!result.ok) {
      if (result.error === 'REVISION_CONFLICT' && result.conflict?.current_item) {
        setConflict(result.conflict)
        return
      }
      setMetadataError(errorText(result.error))
      return
    }
    setDetail(result.data, targetConnection)
    setEditing(false)
    setConflict(undefined)
    setDraft(undefined)
    onChanged()
  }

  const startEditing = (): void => {
    if (!detail) return
    setDraft(metadataDraft(detail))
    setConflict(undefined)
    setMetadataError(undefined)
    setEditing(true)
  }

  const savePrivate = async (nextRating = rating): Promise<void> => {
    if (!detail || savingPrivate) return
    const targetItemId = detail.item.id
    const targetConnection = controller.connectionKey
    setSavingPrivate(true)
    setPrivateStatus(undefined)
    const result = await controller.execute({
      action: 'patch',
      itemId: targetItemId,
      userState: { readingStatus, rating: nextRating, personalNote: note }
    })
    if (mounted.current) setSavingPrivate(false)
    if (!isCurrentTarget(targetConnection, targetItemId)) return
    if (!result.ok) {
      setPrivateStatus(errorText(result.error))
      return
    }
    setDetail(result.data, targetConnection)
    setRating(result.data.user_state.rating)
    setPrivateStatus(t('Saved'))
    onChanged()
  }

  const previewAttachment = async (attachment: TeamLiteratureAttachment): Promise<void> => {
    if (!detail || attachmentBusy) return
    const targetItemId = detail.item.id
    const targetConnection = controller.connectionKey
    setAttachmentBusy(attachment.id)
    setAttachmentError(undefined)
    const result = await controller.execute({
      action: 'ensureAttachmentCached',
      itemId: targetItemId,
      attachmentId: attachment.id
    })
    if (mounted.current) setAttachmentBusy(undefined)
    if (!isCurrentTarget(targetConnection, targetItemId)) return
    if (!result.ok) {
      setAttachmentError(errorText(result.error))
      return
    }
    const cached = result.data
    onPreview({
      id: `team:${attachment.id}`,
      sessionId: LITERATURE_PREVIEW_SESSION_ID,
      title: cached.filename,
      type: 'file',
      source: 'local',
      path: cached.filePath,
      format: getPreviewFormatForFile({
        name: cached.filename,
        mimeType: cached.contentType
      }),
      name: cached.filename,
      mimeType: cached.contentType,
      size: cached.sizeBytes
    })
  }

  const uploadAttachment = async (file: File): Promise<void> => {
    if (!detail || uploading) return
    const targetItemId = detail.item.id
    const targetConnection = controller.connectionKey
    setUploading(true)
    setAttachmentError(undefined)
    const transferId = globalThis.crypto.randomUUID()
    let uploadedPath: string | undefined
    try {
      const staged = await stageUploadFile(file, hostApi.uploads, {
        transferId,
        name: file.name
      })
      uploadedPath = staged.path
      const result = await controller.execute({
        action: 'uploadAttachment',
        itemId: targetItemId,
        filePath: staged.path,
        attachmentKind: uploadKind,
        title: file.name
      })
      if (!isCurrentTarget(targetConnection, targetItemId)) return
      if (!result.ok) {
        setAttachmentError(errorText(result.error))
        return
      }
      refreshDetail()
      onChanged()
    } catch {
      if (isCurrentTarget(targetConnection, targetItemId)) {
        setAttachmentError(t('The attachment could not be uploaded.'))
      }
    } finally {
      if (uploadedPath)
        await hostApi.uploads.deleteUpload({ path: uploadedPath }).catch(() => undefined)
      if (mounted.current) setUploading(false)
    }
  }

  const deleteAttachment = async (): Promise<void> => {
    if (!detail || !attachmentToDelete || deletingAttachment) return
    const targetItemId = detail.item.id
    const targetConnection = controller.connectionKey
    const targetAttachmentId = attachmentToDelete.id
    setDeletingAttachment(true)
    setAttachmentError(undefined)
    const result = await controller.execute({
      action: 'deleteAttachment',
      attachmentId: targetAttachmentId
    })
    if (mounted.current) setDeletingAttachment(false)
    if (!isCurrentTarget(targetConnection, targetItemId)) return
    if (!result.ok) {
      setAttachmentError(errorText(result.error))
      setAttachmentToDelete(undefined)
      return
    }
    setAttachmentToDelete(undefined)
    refreshDetail()
    onChanged()
  }

  const publishOverview = async (): Promise<void> => {
    if (!detail?.localLink || publishingOverview) return
    const targetItemId = detail.item.id
    const targetConnection = controller.connectionKey
    const targetAttachments = detail.attachments
    setPublishingOverview(true)
    setOverviewStatus(undefined)
    try {
      const local = await hostApi.literature.get(detail.localLink.localItemId)
      if (!isCurrentTarget(targetConnection, targetItemId)) return
      if (!local) {
        setOverviewStatus(t('The local reference is no longer available.'))
        return
      }
      const source = literatureOverviewSource(local)
      if (!source.active) {
        setOverviewStatus(t('The local PDF is not available for an AI overview.'))
        return
      }
      const snapshot = await hostApi.literature.studySnapshot({
        mode: 'read',
        itemId: local.id,
        expectedSourceKey: source.key,
        language: i18n.resolvedLanguage ?? i18n.language
      })
      if (!isCurrentTarget(targetConnection, targetItemId)) return
      if (!('sections' in snapshot) || 'sharedLanguage' in snapshot) {
        setOverviewStatus(t('Generate an AI overview for the local reference first.'))
        return
      }
      const matchingAttachment =
        snapshot.coverage !== 'abstract' && source.document
          ? targetAttachments.find(
              (attachment) =>
                attachment.kind === 'fullText' && attachment.sha256 === source.document?.checksum
            )
          : undefined
      const result = await controller.execute({
        action: 'patch',
        itemId: targetItemId,
        overview: {
          source_key: `local:${local.id}:${local.metadataRevision}`,
          language: i18n.resolvedLanguage ?? i18n.language,
          coverage: snapshot.coverage,
          model: snapshot.model,
          sections: snapshot.sections,
          ...(snapshot.mindMap ? { mind_map: snapshot.mindMap } : {}),
          ...(matchingAttachment ? { attachment_id: matchingAttachment.id } : {})
        }
      })
      if (!isCurrentTarget(targetConnection, targetItemId)) return
      if (!result.ok) {
        setOverviewStatus(errorText(result.error))
        return
      }
      setDetail(result.data, targetConnection)
      setOverviewStatus(t('Shared AI overview updated.'))
      onChanged()
    } catch {
      if (isCurrentTarget(targetConnection, targetItemId)) {
        setOverviewStatus(t('The AI overview could not be published.'))
      }
    } finally {
      if (mounted.current) setPublishingOverview(false)
    }
  }

  const syncTeamUpdate = async (): Promise<void> => {
    if (!detail?.localLink || savingPrivate) return
    const targetItemId = detail.item.id
    const targetConnection = controller.connectionKey
    setSavingPrivate(true)
    setSyncFeedback(undefined)
    const result = await controller.execute({
      action: 'materializeToLocal',
      itemId: targetItemId,
      syncIfOutdated: true
    })
    if (mounted.current) setSavingPrivate(false)
    if (!isCurrentTarget(targetConnection, targetItemId)) return
    setSyncFeedback({ itemId: targetItemId, ...(result.ok ? {} : { error: result.error }) })
    if (!result.ok) return
    refreshDetail()
    onChanged()
  }

  const body = (() => {
    if (loading && !detail) {
      return (
        <div
          role="status"
          className="flex min-h-48 items-center justify-center gap-2 text-sm text-muted-foreground"
        >
          <LoaderCircle
            className="size-4 animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
          {t('Loading…')}
        </div>
      )
    }
    if (error && !detail) {
      return (
        <Alert
          variant="inline"
          role="alert"
          level="warning"
          description={errorText(error)}
          actions={{ primary: { label: t('Retry'), onClick: refreshDetail } }}
        />
      )
    }
    if (!detail) return null
    const isDeleted = detail.item.status === 'deleted'
    const handleSaveToPersonal = async (): Promise<void> => {
      if (savingToPersonal || savingPrivate) return
      setSavingToPersonal(true)
      try {
        await onSaveToPersonal(detail.item.id)
        if (mounted.current) {
          refreshDetail()
          onChanged()
        }
      } finally {
        if (mounted.current) setSavingToPersonal(false)
      }
    }
    return (
      <div className="space-y-6">
        {detail.retracted ? (
          <Alert
            variant="inline"
            role="alert"
            level="error"
            description={
              retractionDetail
                ? t('This reference is retracted: {{detail}}', { detail: retractionDetail })
                : t(
                    'This reference is marked as retracted. Check the publication before relying on it.'
                  )
            }
          >
            <p className="mt-1 flex items-center gap-1.5 text-xs font-medium">
              <AlertTriangle className="size-3.5" aria-hidden="true" />
              {t('Retracted')}
            </p>
          </Alert>
        ) : null}

        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm text-muted-foreground">
              {t('Added by {{name}}', { name: detail.owner.display_name })}
              {' · '}
              {t('Last updated by {{name}}', { name: detail.updated_by.display_name })}
              {' · '}
              {t('Revision {{revision}}', { revision: detail.item.metadata_revision })}
            </p>
            <h3 className="mt-1 text-lg font-semibold break-words">{detail.item.title}</h3>
          </div>
          {!isDeleted ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={savingPrivate || savingToPersonal}
                onClick={() => void handleSaveToPersonal()}
              >
                <Save className="size-4" aria-hidden="true" />
                {t('Save to personal library')}
              </Button>
              {detail.localLink && (detail.localLink.hasRemoteUpdate || detail.has_overview) ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={savingPrivate || savingToPersonal}
                  onClick={() => void syncTeamUpdate()}
                >
                  <Download className="size-4" aria-hidden="true" />
                  {t('Sync team update')}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => onLinkToProject(detail.item.id)}
              >
                <Link2 className="size-4" aria-hidden="true" />
                {t('Link to project')}
              </Button>
              {detail.has_pdf ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onReadWithAgent(detail.item.id)}
                >
                  <Sparkles className="size-4" aria-hidden="true" />
                  {t('Read with Agent')}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>

        {syncFeedback?.itemId === detail.item.id &&
          (syncFeedback.error ? (
            <Alert
              variant="inline"
              role="alert"
              level="warning"
              description={errorText(syncFeedback.error)}
            />
          ) : (
            <p role="status" className="text-sm text-muted-foreground">
              {t('Saved to your personal library.')}
            </p>
          ))}

        <section aria-labelledby="team-detail-metadata">
          <div className="mb-2 flex items-center justify-between gap-3">
            <h4 id="team-detail-metadata" className="text-sm font-semibold">
              {t('Metadata')}
            </h4>
            {!editing && !isDeleted ? (
              <Button type="button" variant="ghost" size="sm" onClick={startEditing}>
                <Pencil className="size-3.5" aria-hidden="true" />
                {t('Edit metadata')}
              </Button>
            ) : null}
          </div>
          {editing && draft ? (
            <div className="space-y-3 rounded-xl border border-border-300/80 bg-bg-200 p-3">
              {metadataError ? (
                <Alert variant="inline" role="alert" level="warning" description={metadataError} />
              ) : null}
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className={dialogFormLabelClassName} htmlFor="team-metadata-title">
                    {t('Title')}
                  </label>
                  <Input
                    id="team-metadata-title"
                    value={draft.title}
                    disabled={savingMetadata}
                    className={dialogFormInputClassName}
                    onChange={(event) => setDraft({ ...draft, title: event.currentTarget.value })}
                  />
                </div>
                <div>
                  <label className={dialogFormLabelClassName} htmlFor="team-metadata-year">
                    {t('Year')}
                  </label>
                  <Input
                    id="team-metadata-year"
                    inputMode="numeric"
                    value={draft.year}
                    disabled={savingMetadata}
                    className={dialogFormInputClassName}
                    onChange={(event) => setDraft({ ...draft, year: event.currentTarget.value })}
                  />
                </div>
                <div>
                  <label className={dialogFormLabelClassName} htmlFor="team-metadata-container">
                    {t('Container title')}
                  </label>
                  <Input
                    id="team-metadata-container"
                    value={draft.containerTitle}
                    disabled={savingMetadata}
                    className={dialogFormInputClassName}
                    onChange={(event) =>
                      setDraft({ ...draft, containerTitle: event.currentTarget.value })
                    }
                  />
                </div>
                <div>
                  <label className={dialogFormLabelClassName} htmlFor="team-metadata-doi">
                    {t('DOI')}
                  </label>
                  <Input
                    id="team-metadata-doi"
                    value={draft.doi}
                    disabled={savingMetadata}
                    className={dialogFormInputClassName}
                    onChange={(event) => setDraft({ ...draft, doi: event.currentTarget.value })}
                  />
                </div>
              </div>
              <div>
                <label className={dialogFormLabelClassName} htmlFor="team-metadata-url">
                  {t('URL')}
                </label>
                <Input
                  id="team-metadata-url"
                  value={draft.url}
                  disabled={savingMetadata}
                  className={dialogFormInputClassName}
                  onChange={(event) => setDraft({ ...draft, url: event.currentTarget.value })}
                />
              </div>
              <div>
                <label className={dialogFormLabelClassName} htmlFor="team-metadata-abstract">
                  {t('Abstract')}
                </label>
                <Textarea
                  id="team-metadata-abstract"
                  rows={4}
                  value={draft.abstract}
                  disabled={savingMetadata}
                  className={dialogFormTextareaClassName}
                  onChange={(event) => setDraft({ ...draft, abstract: event.currentTarget.value })}
                />
              </div>
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={savingMetadata}
                  onClick={() => {
                    setEditing(false)
                    setDraft(undefined)
                    setMetadataError(undefined)
                  }}
                >
                  {t('Cancel')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={savingMetadata || !draft.title.trim()}
                  onClick={() => {
                    if (!draft || !detail) return
                    void saveMetadata(draftItem(draft, detail), detail.item.metadata_revision)
                  }}
                >
                  {savingMetadata ? (
                    <LoaderCircle
                      className="size-4 animate-spin motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                  ) : null}
                  {t('Save')}
                </Button>
              </div>
              {conflict?.current_item && draft ? (
                <div className="rounded-xl border border-border-300/80 bg-bg-000 p-3">
                  <h5 className="text-sm font-semibold">{t('Resolve metadata conflict')}</h5>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {t(
                      'This reference changed while you were editing. Compare your changes with the latest team version.'
                    )}
                  </p>
                  <div className="mt-3 overflow-hidden rounded-lg border border-border-300/80">
                    <table className="w-full table-fixed text-left text-xs">
                      <thead className="bg-bg-200">
                        <tr>
                          <th className="w-24 px-2 py-1.5">{t('Field')}</th>
                          <th className="px-2 py-1.5">{t('Your edit')}</th>
                          <th className="px-2 py-1.5">{t('Latest team version')}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border-300/70">
                        {conflictRows(draft, conflict.current_item, t).map((row) => (
                          <tr key={row.label}>
                            <td className="px-2 py-1.5 font-medium">{row.label}</td>
                            <td className="px-2 py-1.5 break-words">{row.mine || t('Empty')}</td>
                            <td className="px-2 py-1.5 break-words">{row.latest || t('Empty')}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="mt-3 flex flex-wrap justify-end gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setConflict(undefined)
                        setDraft(undefined)
                        setEditing(false)
                        refreshDetail()
                        onChanged()
                      }}
                    >
                      {t('Reload latest')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      disabled={savingMetadata || !draft.title.trim()}
                      onClick={() => {
                        const latest = conflict.current_item
                        if (!latest || !detail) return
                        void saveMetadata(
                          draftItem(draft, detail, latest),
                          latest.item.metadata_revision
                        )
                      }}
                    >
                      {t('Overwrite with my changes')}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <dl className="grid gap-x-6 gap-y-2 rounded-xl border border-border-300/80 bg-bg-200 p-3 text-sm sm:grid-cols-2">
              <MetadataRow label={t('Authors')} value={creatorNames(detail)} />
              <MetadataRow label={t('Year')} value={String(detail.item.issued_year ?? '')} />
              <MetadataRow label={t('Container title')} value={detail.item.container_title} />
              <MetadataRow
                label={t('DOI')}
                value={
                  detail.item.identifiers.find(({ scheme }) => scheme.toLowerCase() === 'doi')
                    ?.value ?? ''
                }
              />
              <MetadataRow label={t('URL')} value={detail.item.url} />
              <MetadataRow label={t('Abstract')} value={detail.item.abstract} />
            </dl>
          )}
        </section>

        <section aria-labelledby="team-detail-overview">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h4 id="team-detail-overview" className="text-sm font-semibold">
              {t('Shared AI overview')}
            </h4>
            {detail.localLink && !isDeleted ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={publishingOverview}
                onClick={() => void publishOverview()}
              >
                {publishingOverview ? (
                  <LoaderCircle
                    className="size-3.5 animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                ) : (
                  <Cloud className="size-3.5" aria-hidden="true" />
                )}
                {detail.has_overview ? t('Update shared AI overview') : t('Share AI overview')}
              </Button>
            ) : null}
          </div>
          {overviewStatus ? (
            <p role="status" className="mb-2 text-xs text-muted-foreground">
              {overviewStatus}
            </p>
          ) : null}
          {overviewEntries.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('No shared AI overview yet.')}</p>
          ) : (
            <div className="space-y-3">
              {overviewEntries.map(([key, overview]) => (
                <article key={key} className="rounded-xl border border-border-300/80 bg-bg-200 p-3">
                  <p className="text-xs text-muted-foreground">
                    {overview.author.display_name}
                    {' · '}
                    {overview.language}
                    {' · '}
                    {displayOverviewValue(overview.coverage)}
                    {' · '}
                    {overview.updated_at}
                  </p>
                  <OverviewSections sections={overview.sections} sectionLabel={sectionLabel} />
                  {overview.mind_map ? (
                    <div className="mt-2">
                      <p className="text-xs font-medium text-muted-foreground">{t('Mind map')}</p>
                      <MindMapSummary value={overview.mind_map} />
                    </div>
                  ) : null}
                </article>
              ))}
            </div>
          )}
        </section>

        <section aria-labelledby="team-detail-attachments">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h4 id="team-detail-attachments" className="text-sm font-semibold">
              {t('Attachments')}
            </h4>
            {!isDeleted ? (
              <div className="flex items-center gap-2">
                <Select
                  value={uploadKind}
                  disabled={uploading}
                  onValueChange={(value) =>
                    setUploadKind(value as 'fullText' | 'supplement' | 'other')
                  }
                >
                  <SelectTrigger aria-label={t('Attachment kind')} className="h-8 w-32 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="fullText">{t('Full text')}</SelectItem>
                    <SelectItem value="supplement">{t('Supplement')}</SelectItem>
                    <SelectItem value="other">{t('Other')}</SelectItem>
                  </SelectContent>
                </Select>
                <input
                  ref={uploadInput}
                  type="file"
                  className="sr-only"
                  aria-label={t('Upload attachment')}
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0]
                    event.currentTarget.value = ''
                    if (file) void uploadAttachment(file)
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={uploading}
                  onClick={() => uploadInput.current?.click()}
                >
                  {uploading ? (
                    <LoaderCircle
                      className="size-4 animate-spin motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                  ) : (
                    <Upload className="size-4" aria-hidden="true" />
                  )}
                  {uploading ? t('Uploading…') : t('Upload attachment')}
                </Button>
              </div>
            ) : null}
          </div>
          {attachmentError ? (
            <p role="alert" className="mb-2 text-sm text-danger-000">
              {attachmentError}
            </p>
          ) : null}
          {detail.attachments.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('No attachments.')}</p>
          ) : (
            <ul className="divide-y divide-border-300/80 overflow-hidden rounded-xl border border-border-300/80 bg-bg-000">
              {detail.attachments.map((attachment) => {
                const cached = detail.cachedAttachmentIds.includes(attachment.id)
                return (
                  <li
                    key={attachment.id}
                    className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{attachment.title}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {attachment.filename}
                        {' · '}
                        {attachment.kind === 'fullText'
                          ? t('Full text')
                          : attachment.kind === 'supplement'
                            ? t('Supplement')
                            : t('Other')}
                      </span>
                    </span>
                    <Badge variant="outline" className="gap-1">
                      {cached ? (
                        <HardDriveDownload className="size-3" aria-hidden="true" />
                      ) : (
                        <Cloud className="size-3" aria-hidden="true" />
                      )}
                      {cached ? t('Cached locally') : t('In team storage')}
                    </Badge>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={attachmentBusy === attachment.id}
                      onClick={() => void previewAttachment(attachment)}
                    >
                      {attachmentBusy === attachment.id ? (
                        <LoaderCircle
                          className="size-3.5 animate-spin motion-reduce:animate-none"
                          aria-hidden="true"
                        />
                      ) : (
                        <Download className="size-3.5" aria-hidden="true" />
                      )}
                      {t('Preview or download')}
                    </Button>
                    {!isDeleted &&
                    (attachment.can_delete ?? (controller.isTeamAdmin || detail.can_delete)) ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t('Delete {{name}}', { name: attachment.filename })}
                        onClick={() => setAttachmentToDelete(attachment)}
                      >
                        <Trash2 className="size-4" aria-hidden="true" />
                      </Button>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          )}
        </section>

        <section aria-labelledby="team-detail-private">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h4 id="team-detail-private" className="text-sm font-semibold">
              {t('Private reading details')}
            </h4>
            <span className="text-xs text-muted-foreground">{t('Only visible to you')}</span>
          </div>
          <div className="space-y-3 rounded-xl border border-border-300/80 bg-bg-200 p-3">
            <div className="flex flex-wrap items-center gap-4">
              <div className="flex items-center gap-2 text-sm">
                <span>{t('Reading status')}</span>
                <Select
                  value={readingStatus}
                  disabled={savingPrivate}
                  onValueChange={(value) =>
                    setReadingStatus(value as 'unread' | 'reading' | 'read')
                  }
                >
                  <SelectTrigger aria-label={t('Reading status')} className="h-8 w-36 text-xs">
                    <SelectValue>
                      <LiteratureReadingStatusLabel status={readingStatus} />
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {(['unread', 'reading', 'read'] as const).map((status) => (
                      <SelectItem key={status} value={status}>
                        <LiteratureReadingStatusLabel status={status} />
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex items-center gap-2 text-sm">
                <span>{t('Rating')}</span>
                <LiteratureRatingControl
                  value={rating}
                  disabled={savingPrivate}
                  labels={[1, 2, 3, 4, 5].map((value) =>
                    t('Set rating to {{rating}}', { rating: value })
                  )}
                  onCommit={async (value) => {
                    setRating(value)
                    await savePrivate(value)
                  }}
                />
                {rating === 0 ? (
                  <span className="text-xs text-muted-foreground">{t('No rating')}</span>
                ) : null}
              </div>
            </div>
            <div>
              <label className={dialogFormLabelClassName} htmlFor="team-private-note">
                {t('Personal note')}
              </label>
              <Textarea
                id="team-private-note"
                rows={3}
                maxLength={100_000}
                value={note}
                disabled={savingPrivate}
                className={dialogFormTextareaClassName}
                onChange={(event) => setNote(event.currentTarget.value)}
              />
            </div>
            <div className="flex items-center justify-end gap-2">
              {privateStatus ? (
                <span
                  role="status"
                  className={cn(
                    'mr-auto text-xs',
                    privateStatus === t('Saved')
                      ? 'text-status-success-foreground'
                      : 'text-danger-000'
                  )}
                >
                  {privateStatus}
                </span>
              ) : null}
              <Button
                type="button"
                size="sm"
                disabled={savingPrivate}
                onClick={() => void savePrivate()}
              >
                {savingPrivate ? (
                  <LoaderCircle
                    className="size-4 animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                ) : (
                  <Check className="size-4" aria-hidden="true" />
                )}
                {t('Save private reading details')}
              </Button>
            </div>
          </div>
        </section>
      </div>
    )
  })()

  return (
    <>
      <Dialog.Root
        open={itemId !== undefined}
        onOpenChange={(open) => {
          if (!open) {
            setEditing(false)
            setConflict(undefined)
            onClose()
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className={dialogOverlayClassName} />
          <Dialog.Content
            className={dialogPanelClassName(
              'flex max-h-[calc(100svh-2rem)] w-[min(920px,calc(100vw-2rem))] flex-col overflow-hidden p-0'
            )}
            aria-describedby={undefined}
          >
            <div className={dialogHeaderClassName}>
              <div className="min-w-0">
                <Dialog.Title className={dialogTitleClassName}>
                  {t('Team reference details')}
                </Dialog.Title>
                <Dialog.Description className={dialogDescriptionClassName}>
                  {t('Shared metadata, attachments, and your private reading state.')}
                </Dialog.Description>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className={dialogCloseButtonClassName}
                aria-label={t('Close')}
                onClick={onClose}
              >
                <X className="size-4" aria-hidden="true" />
              </Button>
            </div>
            <div className={`${dialogBodyClassName} min-h-0 overflow-y-auto`}>{body}</div>
            <div className={dialogFooterClassName}>
              <Button type="button" variant="ghost" onClick={onClose}>
                {t('Close')}
              </Button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <ConfirmActionDialog
        open={attachmentToDelete !== undefined}
        title={t('Delete team attachment?')}
        description={t(
          'This attachment is removed from the team library for everyone. This cannot be undone.'
        )}
        cancelLabel={t('Cancel')}
        confirmLabel={t('Delete attachment')}
        loadingLabel={t('Deleting…')}
        destructive
        loading={deletingAttachment}
        onCancel={() => {
          if (!deletingAttachment) setAttachmentToDelete(undefined)
        }}
        onConfirm={() => void deleteAttachment()}
      />
    </>
  )
}

function MetadataRow({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="break-words whitespace-pre-wrap">{value || '—'}</dd>
    </div>
  )
}

function creatorNames(detail: TeamDetail): string {
  return detail.item.creators
    .map((creator) => {
      const record = creator as Record<string, unknown>
      if (typeof record.name === 'string') return record.name
      const given = typeof record.given === 'string' ? record.given : ''
      const family = typeof record.family === 'string' ? record.family : ''
      return [given, family].filter(Boolean).join(' ')
    })
    .filter(Boolean)
    .join('; ')
}

function OverviewSections({
  sections,
  sectionLabel
}: {
  sections: unknown
  sectionLabel: (key: string) => string
}): React.JSX.Element | null {
  if (typeof sections === 'string') return <p className="mt-2 text-sm">{sections}</p>
  if (Array.isArray(sections)) {
    const parts = sections.filter((value): value is string => typeof value === 'string')
    if (parts.length === 0) return null
    return (
      <div className="mt-2 space-y-1 text-sm">
        {parts.map((part, index) => (
          <p key={index}>{part}</p>
        ))}
      </div>
    )
  }
  if (!sections || typeof sections !== 'object') return null
  return (
    <dl className="mt-2 space-y-1.5 text-sm">
      {Object.entries(sections as Record<string, unknown>).map(([key, value]) => {
        if (typeof value !== 'string' || !value.trim()) return null
        return (
          <div key={key}>
            <dt className="text-xs font-medium text-muted-foreground">{sectionLabel(key)}</dt>
            <dd className="whitespace-pre-wrap">{value}</dd>
          </div>
        )
      })}
    </dl>
  )
}

function displayOverviewValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map((entry) => displayOverviewValue(entry)).join(', ')
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    for (const key of ['label', 'name', 'value', 'title']) {
      if (typeof record[key] === 'string') return record[key] as string
    }
  }
  return ''
}

function MindMapSummary({ value }: { value: unknown }): React.JSX.Element | null {
  const nodes = collectMindMapNodes(value)
  if (nodes.length === 0) return null
  return (
    <ul className="mt-1 space-y-1 text-xs">
      {nodes.map((node, index) => (
        <li key={`${node.label}:${index}`}>
          <span className="font-medium">{node.label}</span>
          {node.detail ? <span className="text-muted-foreground"> · {node.detail}</span> : null}
        </li>
      ))}
    </ul>
  )
}

function collectMindMapNodes(value: unknown, depth = 0): Array<{ label: string; detail: string }> {
  if (depth > 3 || !value || typeof value !== 'object') return []
  if (Array.isArray(value)) return value.flatMap((entry) => collectMindMapNodes(entry, depth + 1))
  const record = value as Record<string, unknown>
  if (typeof record.label === 'string')
    return [{ label: record.label, detail: typeof record.detail === 'string' ? record.detail : '' }]
  return Object.values(record).flatMap((entry) => collectMindMapNodes(entry, depth + 1))
}
