import { useRetainedDialogValue } from '@/components/ui/use-retained-dialog-value'
import { useTranslation } from 'react-i18next'
import * as Dialog from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { DiffViewer } from '@/components/diff-viewer'
import { ErrorNotice } from '@/components/error-notice'
import { dialogOverlayClassName, dialogPanelClassName } from '@/components/ui/dialog-chrome'
import type { SkillMarketplaceUpdatePreview } from '../../../../shared/skill-marketplace'
import { SkillReplacementSummary } from './SkillImportCandidatePreview'

export function SkillMarketplaceUpdateDialog({
  preview,
  version,
  changelog,
  pending,
  error,
  onCancel,
  onRefresh,
  onConfirm
}: {
  preview: SkillMarketplaceUpdatePreview | undefined
  version: string
  changelog?: string
  pending: boolean
  error?: string
  onCancel: () => void
  onRefresh?: () => void
  onConfirm: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const dialogPreview = useRetainedDialogValue(preview)
  return (
    <Dialog.Root
      open={Boolean(preview)}
      onOpenChange={(open) => {
        if (!open && !pending) onCancel()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={dialogOverlayClassName} />
        <Dialog.Content
          className={dialogPanelClassName(
            'flex max-h-[88vh] w-[min(800px,calc(100vw-2rem))] flex-col overflow-hidden p-0'
          )}
        >
          <div className="border-b border-border px-5 py-4">
            <Dialog.Title className="text-base font-semibold">
              {t('Review Skill update')}
            </Dialog.Title>
            <Dialog.Description className="mt-2 text-sm text-muted-foreground">
              {t(
                'Update the existing Skill in place. Its identity and Specialist relationships will be preserved.'
              )}
            </Dialog.Description>
          </div>
          {dialogPreview ? (
            <div className="min-h-0 overflow-y-auto px-5 py-4">
              <p className="font-medium">{dialogPreview.displayName}</p>
              <p className="mt-1 text-sm text-muted-foreground">
                {t('Update Skill from {{from}} to {{to}}?', {
                  from: dialogPreview.installedVersion ?? t('Unknown'),
                  to: version
                })}
              </p>
              {changelog ? (
                <section className="mt-3 text-sm">
                  <h3 className="font-medium">{t('Changelog')}</h3>
                  <p className="whitespace-pre-wrap">{changelog}</p>
                </section>
              ) : null}
              <p className="mt-3 text-sm">
                {t('Affected Specialists')}:{' '}
                {dialogPreview.specialists.length
                  ? dialogPreview.specialists.map((item) => item.name).join(', ')
                  : t('None')}
              </p>
              {dialogPreview.mainEnabled ? (
                <p className="mt-1 text-sm">
                  {t('This Skill is also enabled for the Main Agent.')}
                </p>
              ) : null}
              <p className="mt-3 text-sm text-muted-foreground">
                {dialogPreview.localChanges === 'unknown'
                  ? t(
                      'The original installed content is unavailable. Local changes cannot be determined.'
                    )
                  : dialogPreview.localChanges === 'modified'
                    ? t('This Skill has local changes. Updating will replace them.')
                    : t('The installed files match the previous Marketplace release.')}
              </p>
              <SkillReplacementSummary
                replacement={{
                  targetId: dialogPreview.localSkillId,
                  sourceLabel: dialogPreview.source === 'personal' ? t('Personal') : t('Imported'),
                  added: dialogPreview.added,
                  modified: dialogPreview.modified,
                  removed: dialogPreview.removed
                }}
              />
              {dialogPreview.differences.map((file) => (
                <DiffViewer
                  key={file.path}
                  name={file.path}
                  patch={file.patch}
                  unavailable={t(
                    'Text comparison is unavailable for this file. It will be replaced or removed as listed above.'
                  )}
                />
              ))}
              {error ? (
                <div className="mt-3">
                  <ErrorNotice tone="amber" title={error} role="alert" />
                </div>
              ) : null}
            </div>
          ) : null}
          <div className="flex justify-end gap-2 border-t border-border px-5 py-4">
            <Button variant="outline" disabled={pending} onClick={onCancel}>
              {t('Cancel', { ns: 'common' })}
            </Button>
            {error && onRefresh ? (
              <Button disabled={pending} onClick={onRefresh}>
                {t('Refresh')}
              </Button>
            ) : (
              <Button disabled={pending || Boolean(error)} onClick={onConfirm}>
                {pending ? t('Installing…') : t('Update existing Skill')}
              </Button>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
