import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { redactSensitiveText } from '@aipoch/diagnostics'
import { Eye, MessageSquarePlus, Trash2 } from 'lucide-react'
import { ActionMenuProvider, ActionMenuTarget } from '@/components/action-menu'
import { ErrorNotice } from '@/components/error-notice'
import { Button } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import {
  filterInactivePackageIntroduction,
  getPackageIntroduction,
  packageAttachmentCategoryPath,
  type PackageAttachmentGroup,
  type PackageAttachmentReference
} from '../../../../shared/package-attachment'
import { openPackageAttachment } from '@/lib/package-attachments/package-attachment-actions'
import {
  addPackageAttachmentToChat,
  PACKAGE_ATTACHMENT_DRAG
} from './project-file-mention-transfer'
const catalog = {
  preview: { labelKey: 'Preview', icon: Eye },
  chat: { labelKey: 'Add to chat', icon: MessageSquarePlus },
  delete: { labelKey: 'Delete', icon: Trash2, danger: true }
}
export function PackageAttachmentList({
  groups,
  refresh,
  error
}: {
  groups: PackageAttachmentGroup[]
  refresh: () => void
  error?: string
}): React.JSX.Element {
  const { t } = useTranslation()
  const [failure, setFailure] = useState<string>()
  const [removal, setRemoval] = useState<{
    name: string
    request: PackageAttachmentReference & { expectedSha256: string }
  }>()
  const [removalError, setRemovalError] = useState<string>()
  const [removing, setRemoving] = useState(false)
  const removalPending = useRef(false)
  const remove = async (): Promise<void> => {
    if (!removal || removalPending.current) return
    removalPending.current = true
    setRemoving(true)
    setRemovalError(undefined)
    try {
      await window.api.packageAttachments.delete(removal.request)
      setRemoval(undefined)
      refresh()
    } catch (error) {
      setRemovalError(redactSensitiveText(String(error)).slice(0, 4096))
    } finally {
      removalPending.current = false
      setRemoving(false)
    }
  }
  const reportFailure = (error: unknown): void =>
    setFailure(redactSensitiveText(String(error)).slice(0, 4096))
  return (
    <ActionMenuProvider onActionError={reportFailure}>
      <div className="min-h-0 flex-1 overflow-auto px-4">
        {(failure || error) && (
          <ErrorNotice
            inline
            role="alert"
            description={
              failure
                ? t('Could not attach the file. Try again.')
                : t('Could not load project files')
            }
            errorCode={failure ?? (error && redactSensitiveText(error).slice(0, 4096))}
            diagnosticsLabel={t('Technical details')}
            primaryButton={error && !failure ? { label: t('Retry'), onClick: refresh } : undefined}
            dismissButton={
              failure
                ? {
                    label: t('Dismiss'),
                    onClick: () => setFailure(undefined)
                  }
                : undefined
            }
          />
        )}
        {!error &&
          !groups.some(({ index }) => filterInactivePackageIntroduction(index).files.length) && (
            <p className="py-4 text-sm text-muted-foreground">{t('No results found')}</p>
          )}
        {groups.map((group) => {
          const { projectId, sessionId, files } = filterInactivePackageIntroduction(group.index)
          const introduction = getPackageIntroduction(group.index)
          if (!files.length) return null
          return (
            <section key={sessionId} className="space-y-2 py-2">
              <h3 className="font-medium">{group.title}</h3>
              {[
                ...files
                  .filter((file) => file === introduction)
                  .map((f) => ({ id: f.id, label: '', files: [f] })),
                ...[...group.index.categories, { id: null }].map((c) => ({
                  id: c.id ?? 'uncategorized',
                  label: c.id
                    ? packageAttachmentCategoryPath(group.index.categories, c.id)
                        .map(({ name }) => name)
                        .join(' / ')
                    : t('Uncategorized'),
                  files: files.filter((file) => file.categoryId === c.id && file !== introduction)
                }))
              ]
                .filter((c) => c.files.length)
                .map((c) => (
                  <div key={c.id}>
                    {c.label && <h4 className="text-xs text-muted-foreground">{c.label}</h4>}
                    {c.files.map((f) => {
                      const ref = { projectId, sessionId, attachmentId: f.id }
                      const confirmRemoval = (): void => {
                        setFailure(undefined)
                        setRemovalError(undefined)
                        setRemoval({
                          name: f.originalName,
                          request: { ...ref, expectedSha256: f.sha256 }
                        })
                      }
                      const preview = (): void => openPackageAttachment(group, f)
                      const chat = async (): Promise<void> => {
                        if (!(await addPackageAttachmentToChat(ref)))
                          throw new Error(t('Could not attach the file. Try again.'))
                      }
                      return (
                        <ActionMenuTarget
                          key={f.id}
                          asChild
                          targetId={`${sessionId}:${f.id}`}
                          identityKey={JSON.stringify([projectId, sessionId, f.id, f.sha256])}
                          invocation={ref}
                          catalog={catalog}
                          recipe={() => [
                            { kind: 'action', action: 'preview' },
                            { kind: 'action', action: 'chat' },
                            ...(!group.readOnly
                              ? [{ kind: 'action' as const, action: 'delete' as const }]
                              : [])
                          ]}
                          bindings={{
                            preview: { execute: preview },
                            chat: { execute: chat },
                            delete: { execute: confirmRemoval }
                          }}
                        >
                          <div
                            draggable
                            onDragStart={(e) =>
                              e.dataTransfer.setData(PACKAGE_ATTACHMENT_DRAG, JSON.stringify(ref))
                            }
                            className="flex items-center gap-2 py-1"
                          >
                            <button className="min-w-0 flex-1 truncate text-left" onClick={preview}>
                              {f === introduction ? f.name : f.originalName}
                            </button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => void chat().catch(reportFailure)}
                            >
                              {t('Add to chat')}
                            </Button>
                            {!group.readOnly && (
                              <Button size="sm" variant="ghost" onClick={confirmRemoval}>
                                {t('Delete')}
                              </Button>
                            )}
                          </div>
                        </ActionMenuTarget>
                      )
                    })}
                  </div>
                ))}
            </section>
          )
        })}
      </div>
      <ConfirmActionDialog
        open={Boolean(removal)}
        title={t('Remove “{{name}}”?', { name: removal?.name ?? '' })}
        description={t('This permanently deletes the attachment from this Session.')}
        cancelLabel={t('Cancel')}
        confirmLabel={t('Delete')}
        loading={removing}
        destructive
        onCancel={() => {
          if (!removalPending.current) setRemoval(undefined)
        }}
        onConfirm={() => void remove()}
      >
        {removalError && (
          <ErrorNotice
            inline
            role="alert"
            description={t('Could not remove the attachment. Try again.')}
            errorCode={removalError}
            diagnosticsLabel={t('Technical details')}
          />
        )}
      </ConfirmActionDialog>
    </ActionMenuProvider>
  )
}
