/* Hallmark · component: import dialog · genre: modern-minimal · theme: Open-Science
 * states: default · hover · focus · active · disabled · loading · error · success
 * pre-emit critique: P5 H4 E4 S5 R5 V4
 */
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import type { LiteratureItemType } from '@aipoch/literature-citations/contracts'
import type {
  LiteratureDuplicatePolicy,
  LiteratureRecordImportSource,
  LiteratureRecordImportResult
} from '@aipoch/literature-library/contracts'
import type { LiteratureItemInput } from '@aipoch/literature-library/item'
import { Check, Info, LoaderCircle, Upload } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { LiteratureAlert } from '../LiteratureAlert'
import { recordImportWarningLabel } from '../literature-item-display'
import { LiteratureDuplicatePolicyField } from './LiteratureDuplicatePolicyField'
import { LiteratureImportDialogFrame } from './LiteratureImportDialogFrame'
import { TeamLibraryBadge } from '../team/TeamLibraryBadge'
import { teamMatchForIdentifiers, useTeamIdentifierLookup } from '../team/useTeamIdentifierLookup'

export type RecordImportDraft = Readonly<{
  reading?: boolean
  fileName: string
  source: LiteratureRecordImportSource
  preview?: LiteratureRecordImportResult
  error?: string
  failedCount?: number
}>
const LITERATURE_IMPORT_PREVIEW_PAGE_SIZE = 100
export const LiteratureRecordImportDialog = ({
  recordImport,
  isImportingRecords,
  destination,
  itemDescription,
  itemTypeLabels,
  onClose,
  onCloseAutoFocus,
  duplicatePolicy,
  onDuplicatePolicyChange,
  onImport,
  onPreviewSelection
}: {
  recordImport: RecordImportDraft
  isImportingRecords: boolean
  destination: string
  itemDescription: (item: LiteratureItemInput) => string
  itemTypeLabels: Record<LiteratureItemType, string>
  onClose: () => void
  onCloseAutoFocus?: (event: Event) => void
  duplicatePolicy: LiteratureDuplicatePolicy
  onDuplicatePolicyChange: (value: LiteratureDuplicatePolicy) => void
  onImport: (selectedItemIndexes?: number[]) => void
  onPreviewSelection: (
    source: LiteratureRecordImportSource,
    selectedItemIndexes: number[]
  ) => Promise<LiteratureRecordImportResult>
}): React.JSX.Element => {
  const { t } = useTranslation()
  const id = useId()
  const [recordImportVisibleCount, setRecordImportVisibleCount] = useState(
    LITERATURE_IMPORT_PREVIEW_PAGE_SIZE
  )
  const [problemsOnly, setProblemsOnly] = useState(false)
  const [selectionSource, setSelectionSource] = useState(recordImport.source)
  const [excludedIndexes, setExcludedIndexes] = useState<Set<number>>(new Set())
  if (selectionSource !== recordImport.source) {
    setSelectionSource(recordImport.source)
    setExcludedIndexes(new Set())
    setProblemsOnly(false)
    setRecordImportVisibleCount(LITERATURE_IMPORT_PREVIEW_PAGE_SIZE)
  }
  const selectedIndexes = (recordImport.preview?.items ?? [])
    .map((_, index) => index)
    .filter((index) => !excludedIndexes.has(index))
  const selectionKey = JSON.stringify(selectedIndexes)
  const needsPreview =
    excludedIndexes.size > 0 && selectedIndexes.length > 0 && !recordImport.preview?.imported
  const [selectionResult, setSelectionResult] = useState<{
    key: string
    source: LiteratureRecordImportSource
    basePreview?: LiteratureRecordImportResult
    preview?: LiteratureRecordImportResult
    failed?: boolean
  }>()
  const [previousSelectionKey, setPreviousSelectionKey] = useState(selectionKey)
  if (previousSelectionKey !== selectionKey) {
    setPreviousSelectionKey(selectionKey)
    setSelectionResult(undefined)
  }
  const [retrySelection, setRetrySelection] = useState(0)
  const currentSelectionResult =
    selectionResult?.key === selectionKey &&
    selectionResult.source === recordImport.source &&
    selectionResult.basePreview === recordImport.preview
      ? selectionResult
      : undefined
  const selectionFailed = needsPreview && Boolean(currentSelectionResult?.failed)
  const selectionPending = needsPreview && !currentSelectionResult
  useEffect(() => {
    if (!needsPreview) return
    let active = true
    const source = recordImport.source
    const basePreview = recordImport.preview
    void onPreviewSelection(source, JSON.parse(selectionKey) as number[]).then(
      (preview) => {
        if (active) setSelectionResult({ key: selectionKey, source, basePreview, preview })
      },
      () => {
        if (active) setSelectionResult({ key: selectionKey, source, basePreview, failed: true })
      }
    )
    return () => {
      active = false
    }
  }, [
    needsPreview,
    selectionKey,
    recordImport.source,
    recordImport.preview,
    onPreviewSelection,
    retrySelection
  ])
  const entries = (recordImport.preview?.entries ?? []).map((entry) =>
    needsPreview && !excludedIndexes.has(entry.index)
      ? (currentSelectionResult?.preview?.entries.find((next) => next.index === entry.index) ??
        entry)
      : entry
  )
  const problemEntries = entries.filter(
    (entry) => entry.status === 'conflict' || entry.status === 'invalid' || Boolean(entry.error)
  )
  const visibleEntries = problemsOnly ? problemEntries : entries
  const selectedEntries = entries.filter((entry) => entry.item && !excludedIndexes.has(entry.index))
  const allConflictCount =
    recordImport.preview?.entries.filter((entry) => entry.status === 'conflict').length ?? 0
  const selectionLocked = isImportingRecords || Boolean(recordImport.preview?.imported)
  const teamIdentifierCandidates = entries.flatMap((entry) => entry.item?.identifiers ?? [])
  const teamMatches = useTeamIdentifierLookup(teamIdentifierCandidates)
  const invalidImportCount =
    recordImport.preview?.entries.filter((entry) => entry.status === 'invalid').length ?? 0
  const truncatedImportCount = recordImport.preview
    ? Math.max(0, recordImport.preview.scannedEntries - recordImport.preview.entries.length)
    : 0
  const skippedImportCount = invalidImportCount + truncatedImportCount + excludedIndexes.size
  const existingCount = selectedEntries.filter((entry) => entry.status === 'existing').length
  const conflictCount = selectedEntries.filter((entry) => entry.status === 'conflict').length
  const blockedByConflict = conflictCount > 0 && duplicatePolicy !== 'separate'
  const newReferenceCount =
    selectedIndexes.length - (duplicatePolicy === 'separate' ? 0 : existingCount + conflictCount)
  const settingsNeedAttention =
    blockedByConflict || existingCount > 0 || duplicatePolicy !== 'reuse'
  const settingsContext = `${blockedByConflict}:${existingCount > 0}:${duplicatePolicy}`
  const [settings, setSettings] = useState({
    source: recordImport.source,
    context: settingsContext,
    open: settingsNeedAttention
  })
  if (settings.source !== recordImport.source || settings.context !== settingsContext) {
    setSettings({
      source: recordImport.source,
      context: settingsContext,
      open:
        settings.source !== recordImport.source
          ? settingsNeedAttention
          : settingsNeedAttention || settings.open
    })
  }
  const pastedReferences = recordImport.preview?.format === 'items'
  const sourceFormat =
    recordImport.preview && !pastedReferences
      ? recordImport.preview.format === 'nbib'
        ? t('PubMed NBIB')
        : recordImport.preview.format.toUpperCase()
      : undefined
  const sourceDescription = [
    ...new Set(
      [pastedReferences ? undefined : recordImport.fileName, sourceFormat].filter(Boolean)
    ),
    recordImport.preview &&
    recordImport.preview.scannedEntries !== recordImport.preview.items.length
      ? t('{{count}} references', {
          count: recordImport.preview.scannedEntries,
          defaultValue_one: '{{count}} reference'
        })
      : undefined
  ]
    .filter(Boolean)
    .join(' · ')
  const hasImportReceipt =
    Boolean(recordImport.preview?.imported) || recordImport.failedCount !== undefined
  const referenceList = recordImport.preview ? (
    <div className="divide-y divide-border-300/80 border-y border-border-300/80">
      {visibleEntries.slice(0, recordImportVisibleCount).map((entry) => (
        <div
          key={`${entry.index}:${entry.title}`}
          className="grid grid-cols-[1.75rem_minmax(0,1fr)] items-start gap-2 px-3 py-2.5"
        >
          {entry.item ? (
            <input
              id={`${id}-reference-${entry.index}`}
              type="checkbox"
              className="mt-1 size-4 accent-primary"
              checked={!excludedIndexes.has(entry.index)}
              disabled={selectionLocked}
              aria-label={t('Select reference {{number}}: {{title}}', {
                number: entry.index + 1,
                title: entry.title
              })}
              onChange={(event) => {
                const included = event.target.checked
                setExcludedIndexes((current) => {
                  const next = new Set(current)
                  if (included) next.delete(entry.index)
                  else next.add(entry.index)
                  return next
                })
              }}
            />
          ) : (
            <span className="pt-0.5 text-xs tabular-nums text-muted-foreground" aria-hidden="true">
              {entry.index + 1}
            </span>
          )}
          <div className="min-w-0">
            <div className="flex items-start gap-2">
              <label
                htmlFor={entry.item ? `${id}-reference-${entry.index}` : undefined}
                title={entry.title}
                className="min-w-0 flex-1 line-clamp-2 text-sm font-medium [overflow-wrap:anywhere]"
              >
                {entry.title || t('Unknown')}
              </label>
              {excludedIndexes.has(entry.index) ? (
                <span className="text-xs text-muted-foreground">{t('Excluded')}</span>
              ) : null}
              {entry.item
                ? (() => {
                    const match = teamMatchForIdentifiers(teamMatches, entry.item.identifiers)
                    return match ? <TeamLibraryBadge match={match} /> : null
                  })()
                : null}
              {entry.status !== 'ready' &&
              (entry.status !== 'warning' || entry.warnings.length === 0) ? (
                <span className="shrink-0 rounded bg-bg-200 px-2 py-0.5 text-[11px] text-muted-foreground">
                  {entry.status === 'conflict'
                    ? t('Conflicting identifiers')
                    : entry.status === 'existing'
                      ? t('Existing')
                      : entry.status === 'warning'
                        ? t('Warning')
                        : t('Invalid')}
                </span>
              ) : null}
            </div>
            {entry.item ? (
              <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
                {itemDescription(entry.item) || itemTypeLabels[entry.item.itemType]}
              </p>
            ) : null}
            {entry.conflict ? (
              <div className="mt-1 space-y-1 text-xs [overflow-wrap:anywhere]">
                <p>
                  {entry.conflict.identifiers
                    .map(({ scheme, value }) => `${scheme.toUpperCase()}: ${value}`)
                    .join(' · ')}
                </p>
                {entry.conflict.matches.map((match) => (
                  <p key={match.itemId ?? match.inputIndex}>
                    {match.inputIndex === undefined
                      ? t('Library reference: {{title}}', { title: match.title })
                      : t('File reference {{number}}: {{title}}', {
                          number: match.inputIndex + 1,
                          title: match.title
                        })}
                  </p>
                ))}
              </div>
            ) : null}
            {entry.warnings.length > 0 ? (
              <p className="mt-1 text-xs text-status-warning-foreground dark:text-status-warning-dark-foreground">
                {entry.warnings.map((warning) => recordImportWarningLabel(warning, t)).join(' · ')}
              </p>
            ) : entry.error ? (
              <p className="mt-1 line-clamp-2 text-xs text-danger-000">{entry.error}</p>
            ) : null}
          </div>
        </div>
      ))}
      {problemsOnly && visibleEntries.length === 0 ? (
        <p role="status" className="px-3 py-3 text-sm text-muted-foreground">
          {t('No issues found')}
        </p>
      ) : null}
      {recordImportVisibleCount < visibleEntries.length ? (
        <div className="flex justify-center border-t border-border-300/80 p-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() =>
              setRecordImportVisibleCount((count) =>
                Math.min(count + LITERATURE_IMPORT_PREVIEW_PAGE_SIZE, visibleEntries.length)
              )
            }
          >
            {t('Show more')}
          </Button>
        </div>
      ) : null}
    </div>
  ) : null
  const referenceDetails = hasImportReceipt ? (
    <details
      key={recordImport.preview?.imported ? 'imported' : 'preview'}
      open={!recordImport.preview?.imported || excludedIndexes.size > 0 || problemsOnly}
      className="overflow-hidden rounded-lg border border-border-300/80"
    >
      <summary className="cursor-pointer bg-bg-100 px-3 py-2.5 text-sm font-medium hover:bg-bg-200 focus-visible:outline-2 focus-visible:outline-ring active:bg-bg-300">
        {t('View details')}
      </summary>
      {referenceList}
    </details>
  ) : (
    referenceList
  )
  const importFeedback = recordImport.preview ? (
    isImportingRecords ? (
      <p role="status" className="flex items-start gap-2 text-sm text-muted-foreground">
        <LoaderCircle
          className="mt-0.5 size-4 shrink-0 animate-spin motion-reduce:animate-none"
          aria-hidden="true"
        />
        {t('Saving references and authors. Large imports may take a moment.')}
      </p>
    ) : recordImport.preview.imported ? (
      <p role="status" className="flex items-center gap-2 text-sm font-medium">
        <Check className="size-4 text-primary" aria-hidden="true" />
        {t('Import complete')}
      </p>
    ) : null
  ) : null
  const importReceipt = recordImport.preview ? (
    recordImport.preview.imported || recordImport.failedCount !== undefined ? (
      <div className="grid grid-cols-2 gap-3 border-y border-border-300/80 py-3 text-center text-sm sm:grid-cols-4">
        <div>
          <strong className="block text-lg">
            {recordImport.preview.imported?.createdCount ?? 0}
          </strong>
          <span className="text-xs text-muted-foreground">{t('Created')}</span>
        </div>
        <div>
          <strong className="block text-lg">
            {recordImport.preview.imported?.reusedCount ?? 0}
          </strong>
          <span className="text-xs text-muted-foreground">{t('Reused')}</span>
        </div>
        <div>
          <strong className="block text-lg">{skippedImportCount}</strong>
          <span className="inline-flex items-center justify-center gap-0.5 text-xs text-muted-foreground">
            {t('Skipped')}
            {skippedImportCount > 0 ? (
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="-my-1 text-muted-foreground"
                      aria-label={t('Why were references skipped?')}
                    >
                      <Info className="size-3" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top" className="max-w-72 space-y-1 p-2">
                    {excludedIndexes.size > 0 ? (
                      <p>
                        {t('Excluded references were not imported. Their details remain below.')}
                      </p>
                    ) : null}
                    {truncatedImportCount > 0 ? (
                      <p>{t('References after the first 1,000 were skipped.')}</p>
                    ) : null}
                    {invalidImportCount > 0 ? (
                      <p>
                        {t(
                          'Invalid references were skipped. Open View details to review their errors.'
                        )}
                      </p>
                    ) : null}
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            ) : null}
          </span>
        </div>
        <div>
          <strong className="block text-lg">{recordImport.failedCount ?? 0}</strong>
          <span className="text-xs text-muted-foreground">{t('Failed')}</span>
        </div>
      </div>
    ) : null
  ) : null
  return (
    <LiteratureImportDialogFrame
      title={t('Import references')}
      className="overflow-hidden"
      description={sourceDescription}
      descriptionClassName="text-xs"
      busy={isImportingRecords}
      onClose={onClose}
      onCloseAutoFocus={onCloseAutoFocus}
      footer={
        <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border-300/80 px-5 py-4">
          {recordImport.preview?.imported ? (
            <Button type="button" disabled={isImportingRecords} onClick={() => onClose()}>
              {t('Done')}
            </Button>
          ) : (
            <>
              <div
                aria-hidden="true"
                className={`mr-auto flex items-center gap-1.5 text-xs text-muted-foreground ${selectionPending ? '' : 'invisible'}`}
              >
                <LoaderCircle
                  className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
                <span>{t('Checking selected references…')}</span>
              </div>
              <Button
                type="button"
                variant="outline"
                disabled={isImportingRecords}
                onClick={() => onClose()}
              >
                {t('Cancel')}
              </Button>
              <Button
                type="button"
                disabled={
                  isImportingRecords ||
                  blockedByConflict ||
                  selectionPending ||
                  selectionFailed ||
                  !recordImport.preview ||
                  selectedIndexes.length === 0
                }
                onClick={() => onImport(excludedIndexes.size ? selectedIndexes : undefined)}
                aria-busy={Boolean(isImportingRecords)}
              >
                <span key={String(isImportingRecords)} className="button-feedback">
                  {isImportingRecords ? (
                    <LoaderCircle
                      className="size-4 animate-spin motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                  ) : (
                    <Upload className="size-4" aria-hidden="true" />
                  )}
                  {isImportingRecords ? t('Importing…') : t('Import selected')}
                </span>
              </Button>
            </>
          )}
        </div>
      }
    >
      <div className="relative min-h-0 overflow-y-auto overscroll-contain p-5">
        {recordImport.error && !recordImport.preview ? (
          <LiteratureAlert title={recordImport.error} />
        ) : !recordImport.preview ? (
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <LoaderCircle
              className="size-4 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
            {recordImport.reading ? t('Reading…') : t('Loading…')}
          </p>
        ) : (
          <div className="space-y-3">
            {recordImport.error ? <LiteratureAlert title={recordImport.error} /> : null}
            {hasImportReceipt ? importFeedback : null}
            {importReceipt}
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <div className="flex min-w-0 items-baseline gap-2 text-sm">
                <span className="shrink-0 text-muted-foreground">{t('Import to')}</span>
                <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{destination}</span>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span role="status">
                  {t('{{selected}} of {{total}} selected', {
                    selected: selectedIndexes.length,
                    total: recordImport.preview.items.length
                  })}
                </span>
                {selectionPending ? (
                  <span role="status" className="sr-only">
                    {t('Checking selected references…')}
                  </span>
                ) : null}
                {problemEntries.length > 0 || problemsOnly ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={isImportingRecords}
                    aria-pressed={problemsOnly}
                    onClick={() => {
                      setProblemsOnly((current) => !current)
                      setRecordImportVisibleCount(LITERATURE_IMPORT_PREVIEW_PAGE_SIZE)
                    }}
                  >
                    {problemsOnly ? t('Show all rows') : t('Show problem rows')}
                  </Button>
                ) : null}
                {!recordImport.preview.imported ? (
                  <>
                    {!problemsOnly ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={isImportingRecords}
                        onClick={() =>
                          setExcludedIndexes(
                            excludedIndexes.size
                              ? new Set()
                              : new Set(recordImport.preview!.items.map((_, index) => index))
                          )
                        }
                      >
                        {excludedIndexes.size ? t('Check all') : t('Uncheck all')}
                      </Button>
                    ) : null}
                    {allConflictCount > 0 ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={
                          isImportingRecords ||
                          selectionPending ||
                          selectionFailed ||
                          conflictCount === 0
                        }
                        onClick={() =>
                          setExcludedIndexes(
                            (current) =>
                              new Set([
                                ...current,
                                ...entries
                                  .filter((entry) => entry.status === 'conflict')
                                  .map((entry) => entry.index)
                              ])
                          )
                        }
                      >
                        {t('Exclude conflicting references')}
                      </Button>
                    ) : null}
                  </>
                ) : null}
              </div>
            </div>
            {excludedIndexes.size > 0 && recordImport.preview.imported ? (
              <p role="status" className="text-sm text-muted-foreground">
                {t('Excluded references were not imported. Their details remain below.')}
              </p>
            ) : null}
            {selectionFailed ? (
              <LiteratureAlert
                title={t('Could not check selected references.')}
                actions={{
                  primary: {
                    label: t('Retry'),
                    onClick: () => {
                      setSelectionResult(undefined)
                      setRetrySelection((value) => value + 1)
                    }
                  }
                }}
              />
            ) : null}
            {!selectionPending &&
            !selectionFailed &&
            conflictCount > 0 &&
            !recordImport.preview.imported ? (
              <LiteratureAlert
                title={t('Conflicting identifiers')}
                description={t(
                  'Some identifiers disagree or match different references. Exclude conflicting references, correct the source file, or keep separate copies of the selected references.'
                )}
              />
            ) : null}
            {referenceDetails}
            {!recordImport.preview.imported && recordImport.failedCount === undefined ? (
              <div
                aria-busy={selectionPending}
                className="flex min-h-8 flex-nowrap items-baseline gap-x-5 overflow-x-auto border-y border-border-300/80 py-2 text-sm"
              >
                <div className="shrink-0 whitespace-nowrap">
                  <strong className="mr-1.5 font-semibold tabular-nums">{newReferenceCount}</strong>
                  <span className="text-xs text-muted-foreground">{t('New references')}</span>
                </div>
                {existingCount > 0 ? (
                  <div className="shrink-0 whitespace-nowrap">
                    <strong className="mr-1.5 font-semibold tabular-nums">{existingCount}</strong>
                    <span className="text-xs text-muted-foreground">{t('Existing')}</span>
                  </div>
                ) : null}
                {skippedImportCount > 0 ? (
                  <div className="shrink-0 whitespace-nowrap">
                    <strong className="mr-1.5 font-semibold tabular-nums">
                      {skippedImportCount}
                    </strong>
                    <span className="text-xs text-muted-foreground">{t('Skipped')}</span>
                  </div>
                ) : null}
                {conflictCount > 0 ? (
                  <div className="shrink-0 whitespace-nowrap">
                    <strong className="mr-1.5 font-semibold tabular-nums">{conflictCount}</strong>
                    <span className="text-xs text-muted-foreground">
                      {t('Conflicting identifiers')}
                    </span>
                  </div>
                ) : null}
              </div>
            ) : null}
            {!recordImport.preview.imported ? (
              <details
                open={settings.open}
                onToggle={(event) => {
                  const open = event.currentTarget.open
                  setSettings((current) => (current.open === open ? current : { ...current, open }))
                }}
              >
                <summary className="cursor-pointer py-1 text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
                  {t('Import settings')}
                </summary>
                <div className="space-y-2 pt-2">
                  <LiteratureDuplicatePolicyField
                    value={duplicatePolicy}
                    onChange={onDuplicatePolicyChange}
                    disabled={isImportingRecords}
                  />
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {t('PDFs are not downloaded.')}
                  </p>
                </div>
              </details>
            ) : null}
            {recordImport.preview.truncated && !recordImport.preview.imported ? (
              <p
                role="status"
                className="flex items-start gap-2 rounded-lg bg-status-warning-surface px-3 py-2.5 text-sm text-status-warning-foreground dark:bg-status-warning-dark-surface dark:text-status-warning-dark-foreground"
              >
                <Info className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span>{t('Only the first 1,000 references will be imported.')}</span>
              </p>
            ) : null}
            {!hasImportReceipt ? importFeedback : null}
            {recordImport.preview.items.length === 0 ? (
              <p role="alert" className="text-sm text-danger-000">
                {t('No valid references found.')}
              </p>
            ) : null}
          </div>
        )}
      </div>
    </LiteratureImportDialogFrame>
  )
}
