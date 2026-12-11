import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react'
import { CheckCircle2, ChevronDown, CircleHelp, Clock } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import {
  packageAttachmentPreviewPath,
  parsePackageAttachmentPreviewPath,
  type PackageAttachmentResourceStatus,
  type PackageResourceKind
} from '../../../../shared/package-attachment'
import { Popover, PopoverAnchor, PopoverPanel, PopoverTrigger } from '@/components/ui/popover'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { usePackageAttachments } from '@/lib/package-attachments/use-package-attachments'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'

import './package-resource-import-status.css'

const ImportResourceDialog = lazy(() => import('./PackageResourceImportDialog'))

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
  const labelId = useId()
  const actionId = useId()
  const [result, setResult] = useState<PackageAttachmentResourceStatus | null>()
  const [failed, setFailed] = useState(false)
  const refreshStatus = useRef<() => void>(null)
  const [open, setOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)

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
  const tone = !confirmed
    ? 'bg-muted text-muted-foreground'
    : complete
      ? 'bg-status-success-surface text-status-success-foreground dark:bg-status-success-dark-surface dark:text-status-success-dark-foreground'
      : 'bg-status-warning-surface text-status-warning-foreground dark:bg-status-warning-dark-surface dark:text-status-warning-dark-foreground'
  const Icon = confirmed ? (complete ? CheckCircle2 : Clock) : CircleHelp
  return (
    <div className="shrink-0 px-2 pt-1 pb-2" data-testid="package-resource-import-status">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverAnchor asChild>
          <div
            className={cn(
              'package-resource-status-header grid h-10 w-full min-w-0 grid-cols-[minmax(0,max-content)_auto_minmax(1.75rem,1fr)] rounded-md text-xs',
              open && 'rounded-b-none',
              tone
            )}
          >
            <PopoverTrigger asChild>
              <button
                type="button"
                aria-labelledby={labelId + ' ' + actionId}
                className="col-span-full row-start-1 grid cursor-pointer grid-cols-subgrid items-center rounded-[inherit] text-start focus-visible:keyboard-focus"
              >
                <span className="flex min-w-0 items-center gap-1.5 ps-3">
                  <Icon className="size-4 shrink-0" aria-hidden="true" />
                  <span id={labelId} role="status" className="truncate font-medium">
                    {title}
                  </span>
                </span>
                <span id={actionId} className="sr-only">
                  {t('Import details')}
                </span>
                <ChevronDown
                  className={cn(
                    'col-start-3 me-3 size-3.5 justify-self-end transition-transform duration-100 motion-reduce:transition-none',
                    open && 'rotate-180'
                  )}
                  aria-hidden="true"
                />
              </button>
            </PopoverTrigger>
            {confirmed && !complete && (
              <div className="pointer-events-none col-start-2 row-start-1 flex items-center gap-2 ps-2">
                <span aria-hidden="true" className="h-4 w-px shrink-0 bg-current opacity-30" />
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  className="pointer-events-auto"
                  onClick={() => {
                    setOpen(false)
                    setImportOpen(true)
                  }}
                >
                  {t('Import')}
                </Button>
              </div>
            )}
          </div>
        </PopoverAnchor>
        <PopoverPanel
          layout="custom"
          aria-label={t('Import details')}
          align="start"
          sideOffset={0}
          collisionPadding={0}
          avoidCollisions={false}
          className={cn(
            'package-resource-status-details relative grid w-(--radix-popover-trigger-width) max-w-none rounded-t-none rounded-b-md border-0 p-0 shadow-none dark:shadow-none',
            tone
          )}
        >
          <div className="min-h-0 overflow-hidden rounded-b-[inherit]">
            <div className="max-h-[min(16rem,var(--radix-popover-content-available-height))] overflow-y-auto overscroll-contain px-3 pt-1 pb-3">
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
                    <Button variant="secondary" size="xs" onClick={() => refreshStatus.current?.()}>
                      {t('Retry')}
                    </Button>
                  )}
                </div>
              )}
            </div>
          </div>
        </PopoverPanel>
      </Popover>
      {importOpen && (
        <Suspense fallback={null}>
          <ImportResourceDialog
            projectId={projectId}
            sessionId={sessionId}
            path={path}
            fileName={fileName}
            kind={kind}
            onClose={() => {
              setImportOpen(false)
              refreshStatus.current?.()
            }}
          />
        </Suspense>
      )}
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
