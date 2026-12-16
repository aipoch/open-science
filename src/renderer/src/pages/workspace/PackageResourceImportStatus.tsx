import { useEffect, useRef, useState } from 'react'
import { CircleHelp, Clock, LoaderCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import {
  packageAttachmentPreviewPath,
  parsePackageAttachmentPreviewPath,
  type PackageAttachmentResourceStatus,
  type PackageResourceKind
} from '../../../../shared/package-attachment'
import { ExpandableBanner } from '@/components/ui/expandable-banner'
import { Button } from '@/components/ui/button'
import { usePackageAttachments } from '@/lib/package-attachments/use-package-attachments'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'

import { unwrapIpcErrorDetail } from '../../../../shared/failure/messages'
import { Alert } from '@/components/ui/alert'
import { useNavigationStore } from '@/stores/navigation-store'
import { AttachmentImportConflict } from './attachment-import-conflict'

type ImportState = 'idle' | 'running' | 'succeeded' | { error: Error; dismissed: boolean }

function statusTitle(t: TFunction, result: PackageAttachmentResourceStatus): string {
  const total = result.items.length
  const matched = result.items.filter((item) => item.status === 'imported').length
  if (matched > 0 && matched < total)
    return t('Imported {{matched}} of {{total}}', { matched, total })
  if (!matched && result.items.some((item) => item.status === 'different'))
    return t('This version has not been imported')
  switch (result.kind) {
    case 'skill':
      return matched ? t('This Skill has been imported') : t('This Skill has not been imported')
    case 'connector':
      return matched
        ? t('This Connector has been imported')
        : t('This Connector has not been imported')
    case 'specialist':
      return matched
        ? t('This Specialist has been imported')
        : t('This Specialist has not been imported')
  }
}

function ResourceStatusIsland({
  projectId,
  sessionId,
  path,
  fileName,
  kind,
  importedSession
}: {
  projectId: string
  sessionId: string
  path: string
  fileName: string
  kind: PackageResourceKind
  importedSession: boolean
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const [result, setResult] = useState<PackageAttachmentResourceStatus | null>()
  const [failed, setFailed] = useState(false)
  const refreshStatus = useRef<() => void>(null)
  const [open, setOpen] = useState(false)
  const [action, setAction] = useState<ImportState>('idle')
  const importRequest = useRef<AbortController | null>(null)
  useEffect(() => () => importRequest.current?.abort(), [])

  async function startImport(): Promise<void> {
    if (importRequest.current) return
    const request = new AbortController()
    importRequest.current = request
    setOpen(false)
    setAction('running')
    try {
      const { importPackageAttachment } = await import('./import-package-attachment')
      await importPackageAttachment({ projectId, sessionId, path, fileName, kind }, request.signal)
      if (!request.signal.aborted) {
        setAction('succeeded')
        refreshStatus.current?.()
      }
    } catch (error) {
      if (!request.signal.aborted) {
        setAction({
          error:
            error instanceof Error
              ? error
              : new Error(t('Unable to read the selected content file.')),
          dismissed: false
        })
      }
    } finally {
      importRequest.current = null
    }
  }

  useEffect(() => {
    const query = window.api.packageAttachments?.resourceStatus
    let active = true
    let loading = false
    let pending = false
    async function refresh(): Promise<void> {
      if (!active || !query) return
      if (loading) {
        pending = true
        return
      }
      loading = true
      do {
        pending = false
        try {
          const status = await query({
            projectId,
            sessionId,
            ...parsePackageAttachmentPreviewPath(path)
          })
          if (active && !pending) {
            setResult(status)
            setFailed(false)
            if (status?.items.every((item) => item.status === 'imported')) {
              setAction((previous) => (typeof previous === 'object' ? 'idle' : previous))
            } else {
              setAction((previous) => (previous === 'succeeded' ? 'idle' : previous))
            }
          }
        } catch {
          if (active && !pending) setFailed(true)
        }
      } while (active && pending)
      loading = false
    }
    refreshStatus.current = refresh
    void refresh()
    window.addEventListener('focus', refresh)
    const unsubscribe =
      kind === 'skill'
        ? window.api.settings?.onSkillCatalogChanged?.(refresh)
        : kind === 'connector'
          ? window.api.settings?.onConnectorRuntimeChanged?.(refresh)
          : window.api.specialist?.onCatalogChanged?.(refresh)
    return () => {
      active = false
      refreshStatus.current = null
      unsubscribe?.()
      window.removeEventListener('focus', refresh)
    }
  }, [projectId, sessionId, path, kind])

  if (result === null || (!importedSession && !result)) return null
  const confirmed = result && !failed
  const complete = confirmed && result.items.every((item) => item.status === 'imported')
  const title = confirmed
    ? statusTitle(t, result)
    : failed
      ? t('Could not check import status')
      : t('Checking import status…')
  const importError = typeof action === 'object' ? action : null
  const recovery =
    importError?.error instanceof AttachmentImportConflict ? importError.error.intent : null
  const busy = action === 'running'
  const showImportAction = !complete && action !== 'succeeded' && (confirmed || busy || importError)
  const actionLabel = busy
    ? t('Importing…')
    : importError
      ? t('Retry')
      : kind === 'connector'
        ? t('Trust and import')
        : t('Import')
  return (
    <div className="shrink-0 pt-1 pb-2" data-testid="package-resource-import-status">
      <ExpandableBanner
        open={open}
        onOpenChange={setOpen}
        title={title}
        detailsLabel={t('Import details')}
        level={!confirmed ? 'info' : complete ? 'success' : 'warning'}
        icon={!confirmed ? CircleHelp : complete ? undefined : Clock}
        announce="polite"
        action={
          showImportAction && (
            <Button
              type="button"
              size="xs"
              variant="default"
              className="border-0 disabled:opacity-100"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={() => void startImport()}
            >
              {busy && (
                <LoaderCircle
                  aria-hidden="true"
                  className="animate-spin motion-reduce:animate-none"
                />
              )}
              {actionLabel}
            </Button>
          )
        }
        feedback={
          importError &&
          !importError.dismissed && (
            <Alert
              variant="inline"
              level="error"
              role="alert"
              className="mx-3 max-h-40 overflow-y-auto pb-2"
              description={
                unwrapIpcErrorDetail(importError.error.message) ||
                t('Unable to read the selected content file.')
              }
              dismissLabel={t('Dismiss error')}
              onDismiss={() => setAction({ ...importError, dismissed: true })}
              actions={{
                secondary: recovery
                  ? {
                      label:
                        recovery.resource === 'connectors' && recovery.view?.kind === 'add'
                          ? t('Use configuration')
                          : t('View details'),
                      onClick: () =>
                        useNavigationStore.getState().openResourceCenter('user', recovery)
                    }
                  : undefined
              }}
            />
          )
        }
      >
        {confirmed ? (
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1 text-xs">
            <dt>{t('Resource name')}</dt>
            <dd className="wrap-anywhere">{result.name}</dd>
            <dt>{t('Source session')}</dt>
            <dd className="wrap-anywhere">{result.sessionTitle}</dd>
            <dt>{t('Local match')}</dt>
            <dd>
              <ul>
                {result.items.map((item, index) => (
                  <li key={index} className="wrap-anywhere">
                    {item.name} ·{' '}
                    {item.status === 'imported'
                      ? t('Imported')
                      : item.status === 'different'
                        ? t('Different version installed')
                        : t('Not imported')}
                  </li>
                ))}
              </ul>
            </dd>
          </dl>
        ) : (
          <div className="flex items-center justify-between gap-2">
            <span>{title}</span>
            {failed && (
              <Button
                variant="secondary"
                size="xs"
                className="border-0"
                onClick={() => refreshStatus.current?.()}
              >
                {t('Retry')}
              </Button>
            )}
          </div>
        )}
      </ExpandableBanner>
    </div>
  )
}

export function PackageResourceImportStatus({
  item,
  projectId
}: {
  item: PreviewFileItem
  projectId: string
}): React.JSX.Element | null {
  // Older persisted tabs have no resource hint. Recover only from their pinned index entry.
  const { groups } = usePackageAttachments(
    item.attachmentResource === undefined ? projectId : undefined
  )
  let hint = item.attachmentResource
  if (hint === undefined) {
    const group = groups.find(({ index }) => index.sessionId === item.sessionId)
    const file = group?.index.files.find(
      (f) => packageAttachmentPreviewPath(f.id, f.sha256) === item.path
    )
    if (file?.resource && group)
      hint = { kind: file.resource.kind, importedSession: group.readOnly }
  }
  return hint ? (
    <ResourceStatusIsland
      {...hint}
      projectId={projectId}
      sessionId={item.sessionId}
      path={item.path}
      fileName={item.name}
    />
  ) : null
}
