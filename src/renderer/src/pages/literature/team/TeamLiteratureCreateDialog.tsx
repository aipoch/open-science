import { ErrorNotice } from '@/components/error-notice'
import { Button } from '@/components/ui/button'
import * as Dialog from '@/components/ui/dialog'
import {
  dialogBodyClassName,
  dialogCloseButtonClassName,
  dialogFooterClassName,
  dialogFormInputClassName,
  dialogFormLabelClassName,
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
import { LoaderCircle, X } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  TeamLiteratureCollection,
  TeamLiteratureErrorCode,
  TeamLiteratureResponse
} from '../../../../../shared/team-literature'
import type { TeamLiteratureController } from './useTeamLiterature'

type TeamItemType =
  | 'journalArticle'
  | 'book'
  | 'bookSection'
  | 'conferencePaper'
  | 'thesis'
  | 'report'
  | 'preprint'
  | 'webpage'
  | 'patent'
  | 'newspaperArticle'
  | 'magazineArticle'
  | 'dataset'
  | 'document'

const ITEM_TYPES: readonly TeamItemType[] = [
  'journalArticle',
  'book',
  'bookSection',
  'conferencePaper',
  'thesis',
  'report',
  'preprint',
  'webpage',
  'patent',
  'newspaperArticle',
  'magazineArticle',
  'dataset',
  'document'
]

/** Collect the minimum metadata needed to create a team reference. */
export function TeamLiteratureCreateDialog({
  open,
  controller,
  collections,
  onClose,
  onCreated
}: Readonly<{
  open: boolean
  controller: TeamLiteratureController
  collections: readonly TeamLiteratureCollection[]
  onClose: () => void
  onCreated: (item: TeamLiteratureResponse['create']) => void
}>): React.JSX.Element {
  const { t } = useTranslation()
  const [title, setTitle] = useState('')
  const [itemType, setItemType] = useState<TeamItemType>('journalArticle')
  const [year, setYear] = useState('')
  const [doi, setDoi] = useState('')
  const [collectionId, setCollectionId] = useState('none')
  const [duplicatePolicy, setDuplicatePolicy] = useState<'reuse' | 'fill-missing' | 'separate'>(
    'reuse'
  )
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<TeamLiteratureErrorCode | 'title'>()
  const itemTypeLabels: Record<TeamItemType, string> = {
    journalArticle: t('Journal article'),
    book: t('Book'),
    bookSection: t('Book section'),
    conferencePaper: t('Conference paper'),
    thesis: t('Thesis'),
    report: t('Report'),
    preprint: t('Preprint'),
    webpage: t('Web page'),
    patent: t('Patent'),
    newspaperArticle: t('Newspaper article'),
    magazineArticle: t('Magazine article'),
    dataset: t('Dataset'),
    document: t('Document')
  }

  const reset = (): void => {
    setTitle('')
    setItemType('journalArticle')
    setYear('')
    setDoi('')
    setCollectionId('none')
    setDuplicatePolicy('reuse')
    setError(undefined)
  }

  const submit = async (): Promise<void> => {
    if (saving) return
    if (!title.trim()) {
      setError('title')
      return
    }
    setSaving(true)
    setError(undefined)
    const parsedYear = Number(year)
    const result = await controller.execute({
      action: 'create',
      item: {
        itemType,
        title: title.trim(),
        ...(Number.isInteger(parsedYear) && parsedYear >= 1 && parsedYear <= 9999
          ? { issued_year: parsedYear, issued_text: String(parsedYear) }
          : {}),
        ...(doi.trim()
          ? { identifiers: [{ scheme: 'doi', value: doi.trim() }] }
          : { identifiers: [] }),
        ...(collectionId === 'none' ? {} : { collection_ids: [collectionId] })
      },
      duplicatePolicy
    })
    setSaving(false)
    if (!result.ok) {
      setError(result.error)
      return
    }
    reset()
    onCreated(result.data)
  }

  const errorText =
    error === 'title'
      ? t('Enter a title for the team reference.')
      : error === 'REVISION_CONFLICT' || error === 'COLLECTION_NAME_CONFLICT'
        ? controller.errorMessage(error)
        : error
          ? controller.errorMessage(error)
          : undefined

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
            'flex w-[min(520px,calc(100vw-2rem))] flex-col overflow-hidden p-0'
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
                {t('Add to team library')}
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
                <label className={dialogFormLabelClassName} htmlFor="team-create-title">
                  {t('Title')}
                </label>
                <Input
                  id="team-create-title"
                  value={title}
                  autoFocus
                  maxLength={2000}
                  disabled={saving}
                  className={dialogFormInputClassName}
                  onChange={(event) => setTitle(event.currentTarget.value)}
                />
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className={dialogFormLabelClassName} htmlFor="team-create-type">
                    {t('Item type')}
                  </label>
                  <Select
                    value={itemType}
                    disabled={saving}
                    onValueChange={(value) => setItemType(value as TeamItemType)}
                  >
                    <SelectTrigger id="team-create-type" aria-label={t('Item type')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {ITEM_TYPES.map((type) => (
                        <SelectItem key={type} value={type}>
                          {itemTypeLabels[type]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <label className={dialogFormLabelClassName} htmlFor="team-create-year">
                    {t('Year')}
                  </label>
                  <Input
                    id="team-create-year"
                    inputMode="numeric"
                    value={year}
                    maxLength={4}
                    disabled={saving}
                    className={dialogFormInputClassName}
                    onChange={(event) => setYear(event.currentTarget.value)}
                  />
                </div>
              </div>
              <div>
                <label className={dialogFormLabelClassName} htmlFor="team-create-doi">
                  {t('DOI')}
                </label>
                <Input
                  id="team-create-doi"
                  value={doi}
                  maxLength={2048}
                  disabled={saving}
                  className={dialogFormInputClassName}
                  onChange={(event) => setDoi(event.currentTarget.value)}
                />
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className={dialogFormLabelClassName} htmlFor="team-create-collection">
                    {t('Team collection')}
                  </label>
                  <Select
                    value={collectionId}
                    disabled={saving}
                    onValueChange={(value) => setCollectionId(value)}
                  >
                    <SelectTrigger id="team-create-collection" aria-label={t('Team collection')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">{t('No team collection')}</SelectItem>
                      {collections.map((collection) => (
                        <SelectItem key={collection.id} value={collection.id}>
                          {collection.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <label className={dialogFormLabelClassName} htmlFor="team-create-duplicates">
                    {t('Existing team reference')}
                  </label>
                  <Select
                    value={duplicatePolicy}
                    disabled={saving}
                    onValueChange={(value) =>
                      setDuplicatePolicy(value as 'reuse' | 'fill-missing' | 'separate')
                    }
                  >
                    <SelectTrigger
                      id="team-create-duplicates"
                      aria-label={t('Existing team reference')}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="reuse">{t('Reuse existing')}</SelectItem>
                      <SelectItem value="fill-missing">{t('Fill missing fields')}</SelectItem>
                      <SelectItem value="separate">{t('Keep separate')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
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
                  {saving ? t('Adding…') : t('Add to team library')}
                </span>
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
