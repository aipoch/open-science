import { ErrorNotice } from '@/components/error-notice'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import * as Dialog from '@/components/ui/dialog'
import {
  dialogBodyClassName,
  dialogCloseButtonClassName,
  dialogDescriptionClassName,
  dialogFooterClassName,
  dialogFormLabelClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import { Switch } from '@/components/ui/switch'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Check, FolderOpen, LoaderCircle, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  TeamLiteratureCollection,
  TeamLiteratureDuplicatePolicy,
  TeamLiteratureErrorCode,
  TeamLiteratureResponse
} from '../../../../../shared/team-literature'
import type { TeamLiteratureController } from '../team/useTeamLiterature'

type ShareResult = TeamLiteratureResponse['shareFromLocal']

/** Share attachments by default and exclude private reading data. */
export function LiteratureShareToTeamDialog({
  open,
  controller,
  localItemIds,
  collections,
  describeItem,
  onClose,
  onShared
}: Readonly<{
  open: boolean
  controller: TeamLiteratureController
  localItemIds: readonly string[]
  collections: readonly TeamLiteratureCollection[]
  describeItem?: (localItemId: string) => string | undefined
  onClose: () => void
  onShared?: () => void
}>): React.JSX.Element {
  const { t } = useTranslation()
  const [collectionIds, setCollectionIds] = useState<readonly string[]>([])
  const [duplicatePolicy, setDuplicatePolicy] =
    useState<TeamLiteratureDuplicatePolicy>('update-existing')
  const [includeAttachments, setIncludeAttachments] = useState(true)
  const [sharing, setSharing] = useState(false)
  const [error, setError] = useState<TeamLiteratureErrorCode>()
  const [result, setResult] = useState<ShareResult>()

  useEffect(() => {
    if (!open) return
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Reset sharing options on open or connection change.
    setCollectionIds([])
    setDuplicatePolicy('update-existing')
    setIncludeAttachments(true)
    setSharing(false)
    setError(undefined)
    setResult(undefined)
  }, [open, controller.connectionKey])

  const share = async (): Promise<void> => {
    if (sharing || localItemIds.length === 0) return
    setSharing(true)
    setError(undefined)
    const batchSize = 200
    const combined: ShareResult['items'] = []
    for (let offset = 0; offset < localItemIds.length; offset += batchSize) {
      const response = await controller.execute({
        action: 'shareFromLocal',
        localItemIds: localItemIds.slice(offset, offset + batchSize),
        ...(collectionIds.length > 0 ? { collectionIds: [...collectionIds] } : {}),
        includeAttachments,
        duplicatePolicy
      })
      if (!response.ok) {
        setSharing(false)
        if (combined.length > 0) {
          setResult({ items: combined })
          onShared?.()
        }
        setError(response.error)
        return
      }
      combined.push(...response.data.items)
    }
    setSharing(false)
    setResult({ items: combined })
    onShared?.()
  }

  const reused = result?.items.filter((item) => item.reused).length ?? 0
  const shared = (result?.items.length ?? 0) - reused
  const attachments = result?.items.reduce((sum, item) => sum + item.attachmentsUploaded, 0) ?? 0

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && !sharing) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={dialogOverlayClassName} />
        <Dialog.Content
          className={dialogPanelClassName(
            'flex w-[min(520px,calc(100vw-2rem))] flex-col overflow-hidden p-0'
          )}
          onInteractOutside={(event) => {
            if (sharing) event.preventDefault()
          }}
        >
          <div className={dialogHeaderClassName}>
            <div className="min-w-0">
              <Dialog.Title className={dialogTitleClassName}>
                {t('Share to team library')}
              </Dialog.Title>
              <Dialog.Description className={dialogDescriptionClassName}>
                {controller.orgName
                  ? `${t('Team · {{name}}', { name: controller.orgName })} · ${t('Choose how these references join the shared team library.')}`
                  : t('Choose how these references join the shared team library.')}
              </Dialog.Description>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className={dialogCloseButtonClassName}
              aria-label={t('Close')}
              disabled={sharing}
              onClick={onClose}
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          </div>
          <div className={`${dialogBodyClassName} min-h-0 space-y-4 overflow-y-auto`}>
            {error ? (
              <ErrorNotice
                inline
                role="alert"
                tone="amber"
                description={controller.errorMessage(error)}
              />
            ) : null}
            {result ? (
              <div className="space-y-2 rounded-xl border border-border-300/80 bg-bg-200 p-3 text-sm">
                <p className="font-medium">{t('Share complete')}</p>
                <p>
                  {t('Shared {{shared}}, reused {{reused}}.', {
                    shared,
                    reused
                  })}
                </p>
                {attachments > 0 ? (
                  <p className="text-muted-foreground">
                    {t('Uploaded {{count}} attachments.', {
                      count: attachments,
                      defaultValue_one: 'Uploaded {{count}} attachment.'
                    })}
                  </p>
                ) : null}
                {result.items.some((item) => !item.reused) ? (
                  <p className="flex items-center gap-1.5 text-muted-foreground">
                    <Check className="size-3.5" aria-hidden="true" />
                    {t('These references are now available to the whole team.')}
                  </p>
                ) : null}
                <ul className="divide-y divide-border-300/80 overflow-hidden rounded-lg border border-border-300/80">
                  {result.items.map((item) => (
                    <li
                      key={item.localItemId}
                      className="flex min-h-8 items-center gap-2 bg-bg-000 px-2 py-1"
                    >
                      <span className="min-w-0 flex-1 truncate">
                        {describeItem?.(item.localItemId) ?? t('Reference')}
                      </span>
                      <Badge variant={item.reused ? 'secondary' : 'outline'}>
                        {item.metadataUpdated
                          ? t('Updated')
                          : item.reused
                            ? t('Reused')
                            : t('Shared')}
                      </Badge>
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <>
                <div>
                  <p className="mb-1.5 text-sm font-medium">{t('Team collections')}</p>
                  {collections.length === 0 ? (
                    <p className="text-sm text-muted-foreground">{t('No team collections yet.')}</p>
                  ) : (
                    <div className="max-h-40 space-y-1 overflow-y-auto rounded-xl border border-border-300/80 p-2">
                      {collections.map((collection) => {
                        const checked = collectionIds.includes(collection.id)
                        return (
                          <label
                            key={collection.id}
                            className="flex min-h-8 cursor-pointer items-center gap-2 rounded-lg px-2 py-1 text-sm hover:bg-muted"
                          >
                            <input
                              type="checkbox"
                              className="size-4"
                              checked={checked}
                              disabled={sharing}
                              onChange={() =>
                                setCollectionIds((current) =>
                                  checked
                                    ? current.filter((id) => id !== collection.id)
                                    : [...current, collection.id]
                                )
                              }
                            />
                            <FolderOpen
                              className="size-4 text-muted-foreground"
                              aria-hidden="true"
                            />
                            <span className="min-w-0 flex-1 truncate">{collection.name}</span>
                            <span className="text-xs text-muted-foreground">
                              {collection.active_item_count}
                            </span>
                          </label>
                        )
                      })}
                    </div>
                  )}
                </div>
                <div>
                  <label className={dialogFormLabelClassName} htmlFor="team-share-duplicate-policy">
                    {t('Existing team reference')}
                  </label>
                  <Select
                    value={duplicatePolicy}
                    disabled={sharing}
                    onValueChange={(value) =>
                      setDuplicatePolicy(value as TeamLiteratureDuplicatePolicy)
                    }
                  >
                    <SelectTrigger
                      id="team-share-duplicate-policy"
                      aria-label={t('Existing team reference')}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="update-existing">
                        {t('Sync local bibliographic details')}
                      </SelectItem>
                      <SelectItem value="reuse">{t('Reuse existing')}</SelectItem>
                      <SelectItem value="fill-missing">{t('Fill missing fields')}</SelectItem>
                      <SelectItem value="separate">{t('Keep separate')}</SelectItem>
                    </SelectContent>
                  </Select>
                  {duplicatePolicy === 'update-existing' ? (
                    <p className="mt-2 text-xs text-muted-foreground">
                      {t(
                        'Filled fields from this device update the matching team reference. Other team values are kept.'
                      )}
                    </p>
                  ) : null}
                </div>
                <div className="flex items-center gap-3">
                  <Switch
                    id="team-share-attachments"
                    checked={includeAttachments}
                    disabled={sharing}
                    onCheckedChange={setIncludeAttachments}
                  />
                  <label htmlFor="team-share-attachments" className="cursor-pointer text-sm">
                    {t('Include PDF and supplemental attachments')}
                  </label>
                </div>
                <p className="rounded-lg bg-muted/50 px-3 py-2 text-xs leading-5 text-muted-foreground">
                  {t(
                    'Personal reading status, rating, personal notes, and Open-Science PDF annotations are excluded. Original PDF files are uploaded unchanged, including any annotations embedded inside the file.'
                  )}
                </p>
              </>
            )}
          </div>
          <div className={dialogFooterClassName}>
            {result ? (
              <Button type="button" onClick={onClose}>
                {t('Done')}
              </Button>
            ) : (
              <>
                <Button type="button" variant="ghost" disabled={sharing} onClick={onClose}>
                  {t('Cancel')}
                </Button>
                <Button
                  type="button"
                  disabled={sharing || localItemIds.length === 0}
                  aria-busy={sharing}
                  onClick={() => void share()}
                >
                  <span key={String(sharing)} className="button-feedback">
                    {sharing ? (
                      <LoaderCircle
                        className="size-4 animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    ) : null}
                    {sharing
                      ? t('Sharing…')
                      : t('Share {{count}} references', {
                          count: localItemIds.length,
                          defaultValue_one: 'Share {{count}} reference'
                        })}
                  </span>
                </Button>
              </>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
