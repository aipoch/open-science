import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Eye, MessageSquarePlus, Trash2 } from 'lucide-react'
import { ActionMenuProvider, ActionMenuTarget } from '@/components/action-menu'
import { ErrorNotice } from '@/components/error-notice'
import { Button } from '@/components/ui/button'
import {
  PACKAGE_NOTE_FILENAME,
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
  const [failure, setFailure] = useState('')
  const [removal, setRemoval] = useState<PackageAttachmentReference & { expectedSha256: string }>()
  return (
    <ActionMenuProvider onActionError={(e) => setFailure(String(e))}>
      <div className="min-h-0 flex-1 overflow-auto px-4">
        {(failure || error) && <ErrorNotice inline role="alert" description={failure || error} />}
        {groups.map((group) => {
          const { projectId, sessionId, files } = group.index
          if (!files.length) return null
          return (
            <section key={sessionId} className="space-y-2 py-2">
              <h3 className="font-medium">{group.title}</h3>
              {[
                ...files
                  .filter((f) => f.name === PACKAGE_NOTE_FILENAME)
                  .map((f) => ({ id: f.id, label: '', files: [f] })),
                ...[...group.index.categories, { id: null }].map((c) => ({
                  id: c.id ?? 'uncategorized',
                  label: c.id
                    ? packageAttachmentCategoryPath(group.index.categories, c.id)
                        .map(({ name }) => name)
                        .join(' / ')
                    : t('Uncategorized'),
                  files: files.filter(
                    (f) => f.categoryId === c.id && f.name !== PACKAGE_NOTE_FILENAME
                  )
                }))
              ]
                .filter((c) => c.files.length)
                .map((c) => (
                  <div key={c.id}>
                    {c.label && <h4 className="text-xs text-muted-foreground">{c.label}</h4>}
                    {c.files.map((f) => {
                      const ref = { projectId, sessionId, attachmentId: f.id }
                      const confirmRemoval = (): void => {
                        setFailure('')
                        setRemoval({ ...ref, expectedSha256: f.sha256 })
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
                          targetId={f.id}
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
                              {f.originalName}
                            </button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => void chat().catch((e) => setFailure(String(e)))}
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
        {removal && (
          <div role="group">
            <Button
              onClick={() =>
                void window.api.packageAttachments.delete(removal).then(
                  () => {
                    setRemoval(undefined)
                    refresh()
                  },
                  (e) => {
                    setFailure(String(e))
                    setRemoval(undefined)
                    refresh()
                  }
                )
              }
            >
              {t('Confirm')}
            </Button>
            <Button variant="ghost" onClick={() => setRemoval(undefined)}>
              {t('Cancel')}
            </Button>
          </div>
        )}
      </div>
    </ActionMenuProvider>
  )
}
