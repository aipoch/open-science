import { LiteratureReadingStatusLabel } from '../LiteratureReadingStatusLabel'
import { useLiteratureHost, type LiteratureRendererHost } from '../renderer-host'
import {
  BookOpenText,
  ChevronDown,
  CloudUpload,
  MoreHorizontal,
  Paperclip,
  Pencil,
  RotateCcw,
  Trash2
} from 'lucide-react'
import { memo, useContext, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import {
  SmartCollectionCells,
  type SmartCollectionCellActions
} from '../collections/SmartCollectionDecision'
import { JournalAttributes } from '../JournalAttributes'
import { LiteratureRowNumbers } from './literature-row-numbers'

import { ExternalTextLink } from '@/components/ExternalTextLink'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'

import type { LiteratureItemType } from '@aipoch/literature-citations/contracts'
import type { LiteratureItemInput } from '@aipoch/literature-library/item'
import type {
  LiteratureAttachmentView,
  LiteratureItemView,
  LiteratureReadingStatus
} from '@aipoch/literature-library/contracts'
import { ResourceTagBadges, ResourceTagMenu } from '../../settings/ResourceTagControls'
import { LiteratureTextTooltip } from '../LiteratureTable'
import { LiteratureSelectionStore } from './literature-selection'
import { LiteratureSelectionCheckbox, LiteratureSelectionRow } from './LiteratureSelection'

import { LiteratureTableColumn } from './literature-table-preferences'

import {
  LiteratureNoteControl,
  LiteratureRatingControl,
  LiteratureTypeControl
} from './LiteratureInlineEditors'
import { LiteratureSearchHighlight } from './LiteratureSearchHighlight'

import {
  creatorLabel,
  fullCreatorLabel,
  getExternalLiteratureUrl
} from '../literature-item-display'

export type LiteratureRowActions = {
  setReadingStatus: (status: LiteratureReadingStatus, itemIds?: string[]) => Promise<void>
  openSelectedItemDetail: (entry: LiteratureItemView, initiator?: HTMLElement) => void
  persistInlineItem: (
    entry: LiteratureItemView,
    patch: Partial<Pick<LiteratureItemInput, 'itemType' | 'personalNote' | 'rating'>>,
    onPersisted?: (reload: () => Promise<LiteratureItemView>) => void
  ) => Promise<void>
  previewAttachment: (entry: LiteratureItemView, attachment: LiteratureAttachmentView) => void
  setItemsLifecycle: (
    ids: readonly string[] | undefined,
    state: 'active' | 'deleted'
  ) => Promise<void>
  requestPermanentDeletion: (ids: string[]) => void
  shareToTeam?: (itemIds: string[]) => void
}

function rowAttachments(
  attachments: LiteratureAttachmentView[],
  getFormat: LiteratureRendererHost['getPreviewFormatForFile']
): {
  pdfs: LiteratureAttachmentView[]
  tables: LiteratureAttachmentView[]
  images: LiteratureAttachmentView[]
  others: LiteratureAttachmentView[]
} {
  const tables: LiteratureAttachmentView[] = []
  const images: LiteratureAttachmentView[] = []
  const others: LiteratureAttachmentView[] = []
  const pdfs: LiteratureAttachmentView[] = []
  for (const attachment of attachments) {
    const version = attachment.versions[0]
    if (!version) continue
    const format = getFormat({ name: version.filename, mimeType: version.contentType })
    if (format === 'pdf') {
      pdfs.push(attachment)
    } else if (format === 'csv' || format === 'spreadsheet') {
      tables.push(attachment)
    } else if (format === 'image' || format === 'tiff') {
      images.push(attachment)
    } else {
      others.push(attachment)
    }
  }
  return { pdfs, tables, images, others }
}

type AttachmentGroup = {
  label: string
  files: LiteratureAttachmentView[]
}

function AttachmentItems({
  pdf,
  files,
  onPreview,
  disabled
}: {
  pdf: boolean
  files: LiteratureAttachmentView[]
  onPreview: (attachment: LiteratureAttachmentView) => void
  disabled: boolean
}): React.JSX.Element[] {
  const { t } = useTranslation()
  const { FileTypeIcon } = useLiteratureHost()
  const labels = files.map((file) => file.versions[0].filename.normalize().replace(/\s+/g, ' '))
  const lastNumber = new Map(labels.map((label) => [label, 0]))
  return files.map((attachment, index) => {
    const filename = labels[index]
    let number = (lastNumber.get(filename) ?? 0) + 1
    while (number > 1 && lastNumber.has(`${filename} (${number})`)) number++
    lastNumber.set(filename, number)
    return (
      <DropdownMenuItem
        key={attachment.id}
        disabled={disabled || attachment.versions[0].availability === 'unavailable'}
        onSelect={() => onPreview(attachment)}
      >
        <FileTypeIcon
          name={attachment.versions[0].filename}
          mimeType={attachment.versions[0].contentType}
          className="size-4 border-0 bg-transparent p-0"
        />
        <span className="max-w-xs break-all">
          {filename}
          {number > 1 && ` (${number})`}
        </span>
        {pdf && attachment.kind === 'supplementary' && (
          <span className="ml-auto shrink-0 pl-2 text-xs text-muted-foreground">
            {t('Supplement')}
          </span>
        )}
      </DropdownMenuItem>
    )
  })
}

function AttachmentMenu({
  pdf = false,
  groups,
  total,
  disabled,
  onPreview
}: {
  pdf?: boolean
  groups: AttachmentGroup[]
  total: number
  disabled: boolean
  onPreview: (attachment: LiteratureAttachmentView) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const trigger = useRef<HTMLButtonElement>(null)
  const label = pdf ? `${t('PDF')} (${total})` : t('Attachments: {{total}}', { total })
  const select = (attachment: LiteratureAttachmentView): void => {
    trigger.current?.focus({ preventScroll: true })
    onPreview(attachment)
  }
  return (
    <DropdownMenu modal={false}>
      <Tooltip>
        <TooltipTrigger
          asChild
          onFocus={(event) => {
            if (!event.currentTarget.matches(':focus-visible')) event.preventDefault()
          }}
        >
          <DropdownMenuTrigger asChild>
            <Button
              ref={trigger}
              type="button"
              variant="ghost"
              size="sm"
              className="gap-0.5 px-1 text-xs text-primary"
              aria-label={label}
              disabled={disabled}
            >
              {pdf ? <PdfIcon /> : <Paperclip className="size-4" aria-hidden="true" />}
              {total}
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>
          <div>{label}</div>
          {!pdf && groups.map((group) => `${group.label} (${group.files.length})`).join(' · ')}
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end">
        {groups.map(({ label, files }, index) => (
          <DropdownMenuGroup key={label} aria-label={label}>
            {index > 0 && <DropdownMenuSeparator />}
            <DropdownMenuLabel>{label}</DropdownMenuLabel>
            <AttachmentItems pdf={pdf} files={files} disabled={disabled} onPreview={select} />
          </DropdownMenuGroup>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function PdfIcon(): React.JSX.Element {
  return (
    <svg
      aria-hidden="true"
      className="size-[18px]"
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path strokeWidth="1.4" d="M3 9V2.5A1.5 1.5 0 0 1 4.5 1H11l4 4v4M11 1v4h4" />
      <path
        strokeWidth="1.25"
        d="M2 17v-5h2a1.4 1.4 0 0 1 0 2.8H2M8 12v5h1.2a2 2 0 0 0 2-2v-1a2 2 0 0 0-2-2ZM14 17v-5h3m-3 2.5h2.3"
      />
    </svg>
  )
}

function LiteratureRowNumber({ itemId }: { itemId: string }): React.JSX.Element {
  const number = useContext(LiteratureRowNumbers).get(itemId)
  return (
    <td
      data-row-number={number}
      className="px-2 py-2 text-center align-middle text-xs tabular-nums text-muted-foreground"
    >
      {number}
    </td>
  )
}

// Render inputs are explicit; event handlers read the latest owner guards at interaction time.
export const LiteratureItemRow = memo(function LiteratureItemRow({
  entry,
  query,
  trash,
  smart,
  smartTableBlocked,
  selectionBlocked,
  decisionDisabled,
  updateDisabled,
  completed,
  evaluating,
  attachmentPending,
  selectionStore,
  smartCellActions,
  visibleOrderedTableColumns,
  itemTypeLabels,
  ratingLabels,
  actions
}: {
  entry: LiteratureItemView
  query?: string
  trash: boolean
  smart: boolean
  smartTableBlocked: boolean
  selectionBlocked: boolean
  decisionDisabled: boolean
  updateDisabled: boolean
  completed: boolean
  evaluating: boolean
  attachmentPending: boolean
  selectionStore: LiteratureSelectionStore
  smartCellActions: React.RefObject<SmartCollectionCellActions>
  visibleOrderedTableColumns: LiteratureTableColumn[]
  itemTypeLabels: Record<LiteratureItemType, string>
  ratingLabels: readonly string[]
  actions: React.RefObject<LiteratureRowActions>
}): React.JSX.Element {
  const host = useLiteratureHost()
  const searchQuery = query ?? ''

  const { t } = useTranslation()
  const { pdfs, tables, images, others } = rowAttachments(entry.attachments, (file) =>
    host.getPreviewFormatForFile(file)
  )
  const total = tables.length + images.length + others.length
  const previewDisabled = trash || attachmentPending || entry.deletedAt !== undefined
  const onPreview = (attachment: LiteratureAttachmentView): void =>
    actions.current.previewAttachment(entry, attachment)
  const previewButton = (attachment: LiteratureAttachmentView): React.JSX.Element => {
    const version = attachment.versions[0]
    const isPdf = attachment === pdfs[0]
    const title =
      isPdf && attachment.kind === 'supplementary'
        ? `${version.filename} · ${t('Supplement')}`
        : version.filename
    return (
      <LiteratureTextTooltip text={title}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="gap-0.5 px-1 text-xs text-primary"
          aria-label={t('Preview {{title}}', { title })}
          disabled={previewDisabled || version.availability === 'unavailable'}
          onClick={() => onPreview(attachment)}
        >
          {isPdf ? (
            <PdfIcon />
          ) : (
            <>
              <Paperclip className="size-4" aria-hidden="true" />
              {total}
            </>
          )}
        </Button>
      </LiteratureTextTooltip>
    )
  }
  const hasUnavailableAttachment = entry.attachments.some((attachment) =>
    attachment.versions.some((version) => version.availability === 'unavailable')
  )
  const title = (
    <>
      <span className="min-w-0 line-clamp-2 break-words font-medium text-foreground">
        <LiteratureSearchHighlight text={entry.item.title} query={searchQuery} />
      </span>
      {entry.mergedIntoItemId ? (
        <span className="shrink-0 text-xs text-muted-foreground">{t('Merged duplicate')}</span>
      ) : null}
    </>
  )
  return (
    <LiteratureSelectionRow
      className="group h-16 bg-bg-000 hover:bg-bg-200 focus-within:bg-bg-200 has-[[data-literature-selection]:checked]:bg-[color-mix(in_oklab,var(--primary)_10%,var(--bg-000))] has-[[data-literature-selection]:checked]:hover:bg-[color-mix(in_oklab,var(--primary)_15%,var(--bg-000))] has-[[data-literature-selection]:checked]:focus-within:bg-[color-mix(in_oklab,var(--primary)_15%,var(--bg-000))]"
      disabled={selectionBlocked}
      itemId={entry.id}
      store={selectionStore}
    >
      <td className="px-3 py-2 align-middle">
        <LiteratureSelectionCheckbox
          disabled={selectionBlocked}
          itemId={entry.id}
          label={t('Select {{title}}', { title: entry.item.title })}
          store={selectionStore}
          className="size-4"
        />
      </td>
      <LiteratureRowNumber itemId={entry.id} />
      <td className="p-0 align-middle">
        <LiteratureTextTooltip text={entry.item.title}>
          {trash ? (
            <span className="flex min-h-16 w-full min-w-0 items-center gap-2 px-2 py-2">
              {title}
            </span>
          ) : (
            <button
              type="button"
              data-literature-selection-title=""
              className="flex h-full min-h-16 w-full min-w-0 items-center gap-2 px-2 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              onClick={(event) =>
                actions.current.openSelectedItemDetail(entry, event.currentTarget)
              }
            >
              {title}
            </button>
          )}
        </LiteratureTextTooltip>
      </td>
      {smart && (
        <SmartCollectionCells
          itemId={entry.id}
          row={entry.smartDecision}
          actions={smartCellActions}
          completed={completed}
          evaluating={evaluating}
          disabled={decisionDisabled}
          updateDisabled={updateDisabled}
        />
      )}
      {visibleOrderedTableColumns.map((column) => {
        if (column.startsWith('journal:'))
          return (
            <td
              key={column}
              className="w-[180px] min-w-[180px] max-w-[180px] overflow-hidden px-2 py-2 align-middle"
            >
              <JournalAttributes item={entry.item} itemId={entry.id} fieldKey={column.slice(8)} />
            </td>
          )
        switch (column) {
          case 'readingStatus':
            return (
              <td key={column} className="px-2 py-2 align-middle">
                <Select
                  value={entry.readingStatus ?? 'unread'}
                  disabled={trash || selectionBlocked}
                  onValueChange={(value) =>
                    void actions.current.setReadingStatus(value as LiteratureReadingStatus, [
                      entry.id
                    ])
                  }
                >
                  <SelectTrigger
                    aria-label={`${t('Reading status')}: ${entry.item.title}`}
                    className="h-7 w-full border-transparent bg-transparent px-1.5 text-xs hover:border-border hover:bg-muted"
                  >
                    <SelectValue>
                      <LiteratureReadingStatusLabel status={entry.readingStatus} />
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
              </td>
            )
          case 'abstract':
            return (
              <LiteratureTextTooltip key={column} text={entry.item.abstract}>
                <td
                  tabIndex={entry.item.abstract ? 0 : undefined}
                  className="px-3 py-2 align-middle text-muted-foreground"
                >
                  <span className="line-clamp-2 leading-5">
                    {entry.item.abstract ? (
                      <LiteratureSearchHighlight text={entry.item.abstract} query={searchQuery} />
                    ) : (
                      '—'
                    )}
                  </span>
                </td>
              </LiteratureTextTooltip>
            )
          case 'year':
            return (
              <td
                key={column}
                className="px-3 py-2 align-middle text-muted-foreground tabular-nums"
              >
                {entry.item.issuedYear ?? '—'}
              </td>
            )
          case 'publication':
            return (
              <LiteratureTextTooltip key={column} text={entry.item.containerTitle}>
                <td
                  tabIndex={entry.item.containerTitle ? 0 : undefined}
                  className="truncate px-3 py-2 align-middle text-muted-foreground"
                >
                  {entry.item.containerTitle || '—'}
                </td>
              </LiteratureTextTooltip>
            )
          case 'authors':
            return (
              <LiteratureTextTooltip key={column} text={fullCreatorLabel(entry.item)}>
                <td
                  tabIndex={entry.item.creators.length ? 0 : undefined}
                  className="truncate px-3 py-2 align-middle text-muted-foreground"
                >
                  {creatorLabel(entry.item) || t('Unknown')}
                </td>
              </LiteratureTextTooltip>
            )
          case 'type':
            return (
              <td key={column} className="px-2 py-2 align-middle">
                <LiteratureTypeControl
                  disabled={trash || smartTableBlocked}
                  key={`${entry.id}:${entry.metadataRevision}:type`}
                  value={entry.item.itemType}
                  title={entry.item.title}
                  labels={itemTypeLabels}
                  onCommit={(itemType) => actions.current.persistInlineItem(entry, { itemType })}
                />
              </td>
            )
          case 'tags':
            return (
              <td key={column} className="px-2 py-2 align-middle">
                <ResourceTagMenu
                  reference={{
                    resourceType: 'literature.item',
                    resourceId: entry.id
                  }}
                  trigger={
                    <button
                      type="button"
                      aria-label={t('Manage Tags')}
                      disabled={trash || smartTableBlocked}
                      className="flex h-8 w-full min-w-0 items-center justify-between gap-2 rounded-md px-1.5 text-left outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className="min-w-0 flex-1">
                        <ResourceTagBadges
                          reference={{
                            resourceType: 'literature.item',
                            resourceId: entry.id
                          }}
                          removable={false}
                          className="min-w-0 justify-start"
                        />
                      </span>
                      <ChevronDown
                        className="size-3.5 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                    </button>
                  }
                />
              </td>
            )
          case 'rating':
            return (
              <td key={column} className="px-2 py-2 align-middle">
                <LiteratureRatingControl
                  labels={ratingLabels}
                  disabled={trash || smartTableBlocked}
                  key={`${entry.id}:${entry.metadataRevision}:rating`}
                  value={entry.item.rating ?? 0}
                  onCommit={(rating) => actions.current.persistInlineItem(entry, { rating })}
                />
              </td>
            )
          case 'notes':
            return (
              <td key={column} className="px-2 py-2 align-middle">
                <LiteratureNoteControl
                  disabled={trash || smartTableBlocked}
                  key={entry.id}
                  entry={entry}
                  query={searchQuery}
                  onCommit={(base, personalNote, onPersisted) =>
                    actions.current.persistInlineItem(base, { personalNote }, onPersisted)
                  }
                />
              </td>
            )
          case 'url': {
            const externalUrl = getExternalLiteratureUrl(entry.item.url)
            return (
              <td key={column} className="px-2 py-2 text-center align-middle text-muted-foreground">
                {externalUrl ? (
                  <ExternalTextLink
                    href={externalUrl.href}
                    aria-label={`${t('URL')}: ${externalUrl.href}`}
                    className="size-8 justify-center rounded-md no-underline hover:bg-muted"
                  >
                    <span className="sr-only">{externalUrl.href}</span>
                  </ExternalTextLink>
                ) : (
                  '—'
                )}
              </td>
            )
          }
          default:
            return null
        }
      })}
      <td className="@min-[640px]/literature-results:sticky right-12 z-20 border-l border-transparent bg-inherit @min-[640px]/literature-results:group-data-[overflow-right=true]/journal-scroll:border-border-300/60 px-2 py-2 text-center align-middle before:pointer-events-none before:absolute before:inset-y-0 before:right-full before:w-2 before:bg-linear-to-l before:from-foreground/5 before:to-transparent before:opacity-0 @min-[640px]/literature-results:group-data-[overflow-right=true]/journal-scroll:before:opacity-100">
        <div className="grid grid-cols-2 items-center justify-items-center">
          {!pdfs.length && !total ? (
            <span className="col-span-2 text-muted-foreground">—</span>
          ) : (
            <div>
              {pdfs.length === 1 && previewButton(pdfs[0])}
              {pdfs.length > 1 && (
                <AttachmentMenu
                  pdf
                  groups={[{ label: t('PDF'), files: pdfs }]}
                  total={pdfs.length}
                  disabled={previewDisabled}
                  onPreview={onPreview}
                />
              )}
            </div>
          )}
          {total === 1 && previewButton(tables[0] ?? images[0] ?? others[0])}
          {total > 1 && (
            <AttachmentMenu
              groups={[
                { label: t('Tables'), files: tables },
                { label: t('Images'), files: images },
                { label: t('Other files'), files: others }
              ].filter((group) => group.files.length)}
              total={total}
              disabled={previewDisabled}
              onPreview={onPreview}
            />
          )}
        </div>
        {hasUnavailableAttachment ? (
          <button
            type="button"
            className="block w-full text-xs text-danger-000"
            disabled={trash}
            onClick={(event) => actions.current.openSelectedItemDetail(entry, event.currentTarget)}
          >
            {t('Attachment unavailable')}
          </button>
        ) : null}
      </td>
      <td className="@min-[640px]/literature-results:sticky right-0 z-20 w-12 min-w-12 max-w-12 bg-inherit px-2 py-2 align-middle">
        <div className="flex items-center justify-end">
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('More actions')}
                disabled={selectionBlocked}
                className="transition-none"
              >
                <MoreHorizontal className="size-4" aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                disabled={trash}
                onSelect={() => actions.current.openSelectedItemDetail(entry)}
              >
                <Pencil className="mr-2 size-4" aria-hidden="true" />
                {t('Edit')}
              </DropdownMenuItem>
              {trash ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={selectionBlocked || Boolean(entry.mergedIntoItemId)}
                    onSelect={() => void actions.current.setItemsLifecycle([entry.id], 'active')}
                  >
                    <RotateCcw className="mr-2 size-4" aria-hidden="true" />
                    {t('Restore')}
                  </DropdownMenuItem>
                  {entry.mergedIntoItemId ? (
                    <DropdownMenuItem
                      onSelect={() =>
                        host.useNavigationStore
                          .getState()
                          .openLiteratureItem(entry.mergedIntoItemId!, 'user')
                      }
                    >
                      <BookOpenText className="mr-2 size-4" aria-hidden="true" />
                      {t('Open retained reference')}
                    </DropdownMenuItem>
                  ) : null}
                </>
              ) : null}
              {!trash ? (
                <>
                  {actions.current.shareToTeam ? (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        disabled={selectionBlocked}
                        onSelect={() => actions.current.shareToTeam?.([entry.id])}
                      >
                        <CloudUpload className="mr-2 size-4" aria-hidden="true" />
                        {t('Share to team library')}
                      </DropdownMenuItem>
                    </>
                  ) : null}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={selectionBlocked}
                    onSelect={() => void actions.current.setItemsLifecycle([entry.id], 'deleted')}
                  >
                    <Trash2 className="mr-2 size-4" aria-hidden="true" />
                    {t('Move to Trash')}
                  </DropdownMenuItem>
                </>
              ) : (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    className="text-danger-000 focus:text-danger-000"
                    disabled={selectionBlocked}
                    onSelect={() => actions.current.requestPermanentDeletion([entry.id])}
                  >
                    <Trash2 className="mr-2 size-4" aria-hidden="true" />
                    {t('Delete permanently')}
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </td>
    </LiteratureSelectionRow>
  )
})
