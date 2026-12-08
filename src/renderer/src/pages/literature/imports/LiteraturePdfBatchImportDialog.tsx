import { useLiteratureHost } from '../renderer-host'
import { Button } from '@/components/ui/button'
import {
  LITERATURE_IMPORT_IDENTITY_CONFLICT,
  type LiteratureDuplicatePolicy
} from '@aipoch/literature-library/contracts'
import { type LiteratureItemInput } from '@aipoch/literature-library/item'
import { Check, LoaderCircle } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { PdfNativeAnnotationImportProgress } from '../../../../../shared/pdf-annotations'
import type { UploadTransferProgress, UploadedAttachment } from '../../../../../shared/uploads'
import { stageUploadFile as stageComposerFile } from '@/lib/upload-transfer'
import { LiteratureErrorNotice } from '../LiteratureErrorNotice'
import { LiteratureDuplicatePolicyField } from './LiteratureDuplicatePolicyField'
import { LiteratureImportDialogFrame } from './LiteratureImportDialogFrame'
import { TeamLibraryBadge } from '../team/TeamLibraryBadge'
import { teamMatchForIdentifiers, useTeamIdentifierLookup } from '../team/useTeamIdentifierLookup'

type Row = {
  file: File
  draft: LiteratureItemInput
  checked: boolean
  status: 'pending' | 'reading' | 'ready' | 'importing' | 'done' | 'error'
  itemId?: string
  linked?: boolean
  uncertain?: boolean
  error?: string
  metadataNotice?: string
  nativeAnnotations?: { importedCount: number; unsupportedCount: number; truncated: boolean }
}
export type PdfImportDestination = { name: string; projectId?: string; collectionId?: string }

export function LiteraturePdfBatchImportDialog({
  files,
  destination,
  createDraft,
  onClose
}: {
  files: File[]
  destination: PdfImportDestination
  createDraft: (file: File) => LiteratureItemInput
  onClose: () => void
}): React.JSX.Element {
  const host = useLiteratureHost()
  const { api: hostApi } = host

  const { t } = useTranslation()
  const [rows, setRows] = useState<Row[]>(() =>
    files.map((file) => ({ file, draft: createDraft(file), checked: true, status: 'pending' }))
  )
  const rowsRef = useRef(rows.map((row) => ({ ...row })))
  const teamMatches = useTeamIdentifierLookup(rows.flatMap((row) => row.draft.identifiers ?? []))
  const [policy, setPolicy] = useState<LiteratureDuplicatePolicy>('reuse')
  const [reading, setReading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [visible, setVisible] = useState(100)
  const [progress, setProgress] = useState<UploadTransferProgress>()
  const [nativeProgress, setNativeProgress] = useState<PdfNativeAnnotationImportProgress>()
  const active = useRef(true)
  const running = useRef(false)
  const stopped = useRef(false)
  const upload = useRef<{ controller: AbortController; transferId: string } | undefined>(undefined)
  const nativeImport = useRef<{ operationId: string; stop: () => void } | undefined>(undefined)
  const publish = (): void => {
    if (active.current) setRows(rowsRef.current.map((row) => ({ ...row })))
  }
  const selectAll = (checked: boolean): void => {
    rowsRef.current.forEach((row) => {
      if (row.status !== 'done' && !row.uncertain) row.checked = checked
    })
    publish()
  }
  const stop = (): void => {
    stopped.current = true
    setStopping(true)
    const transfer = upload.current
    if (transfer) {
      transfer.controller.abort()
      void hostApi.uploads.abortTransfer({ transferId: transfer.transferId }).catch(() => undefined)
    }
    const activeNativeImport = nativeImport.current
    if (activeNativeImport) {
      void hostApi.literature
        .cancelPdfImport?.({ operationId: activeNativeImport.operationId })
        ?.catch(() => undefined)
    }
  }
  const metadataTranslation = useRef(t)
  useEffect(() => {
    active.current = true
    let disposed = false
    const read = async (): Promise<void> => {
      const { extractLiteraturePdfDraft, completeLiteraturePdfDraft, pdfMetadataNoticeLabel } =
        await import('./literature-pdf-metadata')
      for (const row of rowsRef.current) {
        if (disposed) return
        row.status = 'reading'
        publish()
        try {
          const notice = (value: Parameters<typeof pdfMetadataNoticeLabel>[0]): void => {
            if (!disposed)
              row.metadataNotice = pdfMetadataNoticeLabel(value, metadataTranslation.current)
          }
          const local = await extractLiteraturePdfDraft(host, row.file, row.draft, notice)
          if (disposed) return
          const draft = await completeLiteraturePdfDraft(hostApi, local, notice)
          if (disposed) return
          row.draft = draft
        } catch {
          row.metadataNotice = pdfMetadataNoticeLabel(
            { textUnavailable: true },
            metadataTranslation.current
          )
          // Metadata is optional; the importer validates PDF bytes before attaching them.
        }
        if (disposed) return
        row.status = 'ready'
        publish()
      }
    }
    void read()
      .catch(() => {
        if (!disposed) {
          for (const row of rowsRef.current) {
            row.status = 'ready'
            row.metadataNotice = metadataTranslation.current(
              'PDF text could not be read. For scanned pages, use a searchable PDF. Review the metadata before importing.'
            )
          }
          publish()
        }
      })
      .finally(() => {
        if (!disposed) setReading(false)
      })
    return () => {
      disposed = true
      active.current = false
      stopped.current = true
      const transfer = upload.current
      if (transfer) {
        transfer.controller.abort()
        void hostApi.uploads
          .abortTransfer({ transferId: transfer.transferId })
          .catch(() => undefined)
      }
    }
  }, [host, hostApi])

  const run = async (): Promise<void> => {
    if (running.current || reading) return
    running.current = true
    stopped.current = false
    setBusy(true)
    setStopping(false)
    try {
      for (const row of rowsRef.current) {
        if (stopped.current || !active.current) break
        if (!row.checked || row.status === 'done' || row.uncertain) continue
        row.status = 'importing'
        row.error = undefined
        publish()
        let staged: UploadedAttachment | undefined
        let creating = false
        try {
          if (!row.itemId) {
            creating = true
            const receipt = await hostApi.literature.transact({
              kind: 'create-item',
              item: row.draft,
              duplicatePolicy: policy
            })
            row.itemId = receipt.id
            creating = false
          }
          if (stopped.current || !active.current) {
            row.status = 'ready'
            continue
          }
          if (!row.linked) {
            if (destination.projectId)
              await hostApi.literature.transact({
                kind: 'set-project-item',
                projectId: destination.projectId,
                itemId: row.itemId,
                included: true,
                source: 'library'
              })
            else if (destination.collectionId)
              await hostApi.literature.transact({
                kind: 'set-collection-item',
                collectionId: destination.collectionId,
                itemId: row.itemId,
                included: true
              })
            row.linked = true
          }
          if (stopped.current || !active.current) {
            row.status = 'ready'
            continue
          }
          const transfer = { controller: new AbortController(), transferId: crypto.randomUUID() }
          upload.current = transfer
          staged = await stageComposerFile(row.file, hostApi.uploads, {
            transferId: transfer.transferId,
            name: row.file.name,
            signal: transfer.controller.signal,
            onProgress: (value) => {
              if (active.current) setProgress(value)
            }
          })
          try {
            await hostApi.uploads.claimLocalFile?.({ transferId: transfer.transferId })
          } catch (claimError) {
            await hostApi.uploads
              .abortTransfer({ transferId: transfer.transferId })
              .catch(() => undefined)
            throw claimError
          }
          if (transfer.controller.signal.aborted || !active.current)
            throw new DOMException('Upload cancelled.', 'AbortError')
          // Once submitted, finish the write before stopping; the upload is no longer cancellable.
          upload.current = undefined
          if (active.current) setProgress(undefined)
          const operationId = crypto.randomUUID()
          const stopNativeProgress = hostApi.pdfAnnotations?.onImportProgress
            ? hostApi.pdfAnnotations.onImportProgress((value) => {
                if (value.operationId === operationId && active.current) setNativeProgress(value)
              })
            : () => undefined
          nativeImport.current = { operationId, stop: stopNativeProgress }
          const receipt = await hostApi.literature.importPdf({
            itemId: row.itemId,
            attachment: staged,
            operationId
          })
          stopNativeProgress()
          nativeImport.current = undefined
          if (active.current) setNativeProgress(undefined)
          row.nativeAnnotations = receipt.nativeAnnotations
          row.status = 'done'
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const conflict = message.includes(LITERATURE_IMPORT_IDENTITY_CONFLICT)
          row.uncertain = creating && !conflict
          row.status = 'error'
          row.error = row.uncertain
            ? t(
                'The result could not be confirmed. Check your library before importing this file again.'
              )
            : conflict
              ? t('Conflicting identifiers')
              : stopped.current
                ? t('PDF upload cancelled. The reference was kept.')
                : row.itemId
                  ? t('The reference was kept. Retry to finish adding its PDF.')
                  : t('PDF could not be added.')
        } finally {
          if (staged)
            await hostApi.uploads.deleteUpload({ path: staged.path }).catch(() => undefined)
          upload.current = undefined
          nativeImport.current?.stop()
          nativeImport.current = undefined
          if (active.current) setNativeProgress(undefined)
          if (active.current) setProgress(undefined)
          publish()
        }
      }
    } finally {
      running.current = false
      if (active.current) {
        setBusy(false)
        setStopping(false)
      }
    }
  }
  const completed = rows.filter((row) => row.status === 'done').length
  const remaining = rows.filter(
    (row) => row.checked && row.status !== 'done' && !row.uncertain
  ).length
  const selectable = rows.filter((row) => row.status !== 'done' && !row.uncertain)
  const attempted = rows.some((row) => row.itemId || row.status === 'error')
  const retrySelected = rows.some(
    (row) =>
      row.checked &&
      !row.uncertain &&
      row.status !== 'done' &&
      (row.itemId || row.status === 'error')
  )
  const failed = rows.filter((row) => row.status === 'error').length
  const skipped = rows.filter(
    (row) => !row.checked && row.status !== 'done' && row.status !== 'error'
  ).length
  const canCreate = selectable.some((row) => !row.itemId)
  const description = busy
    ? t(
        'Keep this window open until the batch finishes. You can stop without losing completed imports.'
      )
    : !attempted
      ? t('Review the files, then import the selected PDFs.')
      : rows.some((row) => row.uncertain)
        ? t(
            'The result could not be confirmed. Check your library before importing this file again.'
          )
        : failed > 0
          ? t('Some PDFs could not be imported. Review the details below before retrying.')
          : remaining > 0
            ? t('You can import unfinished files or close this window.')
            : t('Selected PDFs imported. You can close this window.')
  const labels = {
    pending: t('Pending'),
    reading: t('Reading…'),
    ready: t('Ready'),
    importing: t('Importing…'),
    done: t('Completed'),
    error: t('Failed')
  }
  return (
    <LiteratureImportDialogFrame
      title={t('Import PDFs')}
      description={description}
      busy={busy}
      onClose={onClose}
      footer={
        <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border-300/80 px-5 py-4">
          {busy ? (
            <Button variant="outline" disabled={stopping} onClick={stop}>
              {stopping ? t('Stopping…') : t('Stop')}
            </Button>
          ) : attempted ? (
            <>
              {remaining > 0 ? (
                <Button variant="outline" onClick={() => void run()}>
                  {retrySelected ? t('Retry unfinished') : t('Import selected')}
                </Button>
              ) : null}
              <Button onClick={onClose}>{completed ? t('Done') : t('Close')}</Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={onClose}>
                {t('Cancel')}
              </Button>
              <Button disabled={reading || remaining === 0} onClick={() => void run()}>
                {t('Import selected')}
              </Button>
            </>
          )}
        </div>
      }
    >
      <div className="min-h-0 space-y-4 overflow-y-auto p-5">
        <p className="text-sm [overflow-wrap:anywhere]">
          {t('Import to')} · <strong>{destination.name}</strong>
        </p>
        {canCreate ? (
          <LiteratureDuplicatePolicyField value={policy} onChange={setPolicy} disabled={busy} />
        ) : (
          <p className="text-xs text-muted-foreground">
            {t('When identifiers match')} ·{' '}
            {policy === 'reuse'
              ? t('Reuse existing reference')
              : policy === 'separate'
                ? t('Keep as separate reference')
                : t('Fill empty fields')}
          </p>
        )}
        {!attempted ? (
          <p className="text-xs text-muted-foreground">
            {t(
              'PDFs are attached to matching references. Identical attachments are reused; different PDFs are kept separately.'
            )}
          </p>
        ) : null}
        <div role="status" className="space-y-2 text-sm">
          <p>
            {reading
              ? t('Reading…')
              : t('{{completed}} / {{total}} completed', { completed, total: rows.length })}
          </p>
          {!reading && !busy && attempted ? (
            <p className="text-xs text-muted-foreground">
              {t('Failed: {{failed}} · Skipped: {{skipped}}', { failed, skipped })}
            </p>
          ) : null}
          {stopping ? (
            <p>
              {t('Finishing the current operation before stopping. Completed references are kept.')}
            </p>
          ) : null}
          {progress ? (
            <>
              <p className="break-all">{progress.name}</p>
              <progress
                aria-label={t('Upload progress')}
                className="h-2 w-full accent-primary"
                max={Math.max(1, progress.totalBytes)}
                value={progress.receivedBytes}
              />
              <p className="text-xs text-muted-foreground">
                {t('{{received}} / {{total}} bytes uploaded', {
                  received: progress.receivedBytes.toLocaleString(),
                  total: progress.totalBytes.toLocaleString()
                })}
              </p>
            </>
          ) : null}
          {nativeProgress ? (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              {nativeProgress.phase === 'parsing' || nativeProgress.phase === 'saving' ? (
                <LoaderCircle
                  className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : null}
              {nativeProgress.phase === 'completed'
                ? t('Imported {{count}} native annotations.', {
                    count: nativeProgress.importedCount
                  })
                : nativeProgress.phase === 'cancelled'
                  ? t('Native annotation import cancelled.')
                  : nativeProgress.phase === 'failed'
                    ? t('Native annotation import failed.')
                    : t('Importing native annotations…')}{' '}
              {nativeProgress.pageCount > 0
                ? t('{{processed}} / {{total}} pages', {
                    processed: nativeProgress.pagesProcessed,
                    total: nativeProgress.pageCount
                  })
                : null}
              {nativeProgress.truncated
                ? ` · ${t('Native annotation import limit reached. Some annotations were not imported.')}`
                : null}
              {nativeProgress.unsupportedCount > 0
                ? ` · ${t('Unsupported native annotations: {{count}}', {
                    count: nativeProgress.unsupportedCount
                  })}`
                : null}
            </p>
          ) : null}
        </div>
        {selectable.length > 0 ? (
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              disabled={busy}
              checked={selectable.every((row) => row.checked)}
              onChange={(event) => selectAll(event.target.checked)}
            />
            {t('Select all')}
          </label>
        ) : null}
        <ul className="divide-y divide-border-300/80 rounded-lg border border-border-300/80">
          {rows.slice(0, visible).map((row, index) => (
            <li key={index} className="space-y-2 px-3 py-3">
              <div className="flex items-start gap-3">
                {row.status === 'done' ? (
                  <Check className="mt-1 size-4 shrink-0 text-primary" aria-hidden="true" />
                ) : (
                  <input
                    className="mt-1"
                    type="checkbox"
                    aria-label={t('Select {{name}}', { name: row.file.name })}
                    disabled={busy || row.uncertain}
                    checked={row.checked}
                    onChange={(event) => {
                      rowsRef.current[index].checked = event.target.checked
                      publish()
                    }}
                  />
                )}
                <div className="min-w-0 flex-1">
                  <p className="break-words text-sm font-medium">{row.draft.title}</p>
                  {(() => {
                    const match = teamMatchForIdentifiers(teamMatches, row.draft.identifiers ?? [])
                    return match ? (
                      <div className="mt-1">
                        <TeamLibraryBadge match={match} />
                      </div>
                    ) : null
                  })()}
                  <p className="break-all text-xs text-muted-foreground">{row.file.name}</p>
                </div>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {!row.checked ? t('Skipped') : labels[row.status]}
                </span>
              </div>
              {row.nativeAnnotations && row.nativeAnnotations.unsupportedCount > 0 ? (
                <p className="pl-7 text-xs text-status-warning-foreground dark:text-status-warning-dark-foreground">
                  {t('Unsupported native annotations: {{count}}', {
                    count: row.nativeAnnotations.unsupportedCount
                  })}
                </p>
              ) : null}
              {row.metadataNotice ? (
                <p className="text-xs text-muted-foreground" role="status">
                  {row.metadataNotice}
                </p>
              ) : null}
              {row.error ? <LiteratureErrorNotice title={row.error} /> : null}
            </li>
          ))}
        </ul>
        {visible < rows.length ? (
          <Button variant="ghost" onClick={() => setVisible((value) => value + 100)}>
            {t('Show more')}
          </Button>
        ) : null}
      </div>
    </LiteratureImportDialogFrame>
  )
}
