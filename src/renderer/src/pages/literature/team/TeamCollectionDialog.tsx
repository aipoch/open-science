import { ErrorNotice } from '@/components/error-notice'
import { Button } from '@/components/ui/button'
import * as Dialog from '@/components/ui/dialog'
import {
  dialogBodyClassName,
  dialogCloseButtonClassName,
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
import { LoaderCircle, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  TeamLiteratureCollection,
  TeamLiteratureErrorCode
} from '../../../../../shared/team-literature'

export type TeamCollectionDraft = Readonly<{
  name: string
  description: string
  parentId: string | null
}>

// 团队集合编辑器：根集合统一归一化为 null，子集合只允许挂到同一团队。
export function TeamCollectionDialog({
  open,
  collection,
  collections,
  saving,
  error,
  onClose,
  onSubmit
}: Readonly<{
  open: boolean
  collection?: TeamLiteratureCollection
  collections: readonly TeamLiteratureCollection[]
  saving: boolean
  error?: TeamLiteratureErrorCode
  onClose: () => void
  onSubmit: (draft: TeamCollectionDraft) => Promise<boolean>
}>): React.JSX.Element {
  const { t } = useTranslation()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [parentId, setParentId] = useState('root')
  const [localError, setLocalError] = useState<string>()

  useEffect(() => {
    if (!open) return
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 每次打开对话框都重置本地草稿。
    setName(collection?.name ?? '')
    setDescription(collection?.description ?? '')
    setParentId(collection?.parent_id ?? 'root')
    setLocalError(undefined)
  }, [collection, open])

  const submit = async (): Promise<void> => {
    if (!name.trim()) {
      setLocalError(t('Enter a name for the team collection.'))
      return
    }
    setLocalError(undefined)
    if (
      await onSubmit({
        name: name.trim(),
        description: description.trim(),
        parentId: parentId === 'root' ? null : parentId
      })
    )
      onClose()
  }

  const errorText = error
    ? error === 'COLLECTION_NAME_CONFLICT'
      ? t('A team collection with this name already exists.')
      : t('The team collection could not be saved. Try again.')
    : localError

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && !saving) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={dialogOverlayClassName} />
        <Dialog.Content
          className={dialogPanelClassName(
            'flex w-[min(480px,calc(100vw-2rem))] flex-col overflow-hidden p-0'
          )}
          onInteractOutside={(event) => {
            if (saving) event.preventDefault()
          }}
          onEscapeKeyDown={(event) => {
            if (saving || event.isComposing) event.preventDefault()
          }}
        >
          <form
            className="flex min-h-0 flex-col"
            onSubmit={(event) => {
              event.preventDefault()
              void submit()
            }}
          >
            <div className={dialogHeaderClassName}>
              <Dialog.Title className={dialogTitleClassName}>
                {collection ? t('Rename team collection') : t('New team collection')}
              </Dialog.Title>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className={dialogCloseButtonClassName}
                aria-label={t('Close')}
                disabled={saving}
                onClick={onClose}
              >
                <X className="size-4" aria-hidden="true" />
              </Button>
            </div>
            <div className={`${dialogBodyClassName} min-h-0 space-y-4 overflow-y-auto`}>
              {errorText ? (
                <ErrorNotice inline role="alert" tone="amber" description={errorText} />
              ) : null}
              <div>
                <label className={dialogFormLabelClassName} htmlFor="team-collection-name">
                  {t('Name')}
                </label>
                <Input
                  id="team-collection-name"
                  value={name}
                  disabled={saving}
                  maxLength={200}
                  autoFocus
                  className={dialogFormInputClassName}
                  onChange={(event) => setName(event.currentTarget.value)}
                />
              </div>
              <div>
                <label className={dialogFormLabelClassName} htmlFor="team-collection-parent">
                  {t('Parent collection')}
                </label>
                <Select
                  value={parentId}
                  disabled={saving}
                  onValueChange={(value) => setParentId(value)}
                >
                  <SelectTrigger id="team-collection-parent" aria-label={t('Parent collection')}>
                    <SelectValue placeholder={t('No parent')} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="root">{t('No parent')}</SelectItem>
                    {collections
                      .filter((entry) => entry.id !== collection?.id)
                      .map((entry) => (
                        <SelectItem key={entry.id} value={entry.id}>
                          {entry.name}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label className={dialogFormLabelClassName} htmlFor="team-collection-description">
                  {t('Description')}
                </label>
                <Textarea
                  id="team-collection-description"
                  value={description}
                  disabled={saving}
                  rows={3}
                  maxLength={10_000}
                  className={dialogFormTextareaClassName}
                  onChange={(event) => setDescription(event.currentTarget.value)}
                />
              </div>
            </div>
            <div className={dialogFooterClassName}>
              <Button type="button" variant="ghost" disabled={saving} onClick={onClose}>
                {t('Cancel')}
              </Button>
              <Button type="submit" disabled={saving} aria-busy={saving}>
                <span key={String(saving)} className="button-feedback">
                  {saving ? (
                    <LoaderCircle
                      className="size-4 animate-spin motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                  ) : null}
                  {saving ? t('Saving…') : collection ? t('Save') : t('Create')}
                </span>
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
