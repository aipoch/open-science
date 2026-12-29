import {
  PackageAttachmentSelection,
  type PackageAttachmentPreviewDialog,
  type PackageAttachmentSize
} from './PackageAttachmentSelection'
import type { PackageAttachmentDraft } from '../../../shared/package-attachment'
import { PackageWebOmissions } from './PackageWebOmissions'
import { Alert } from '@/components/ui/alert'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Checkbox } from 'radix-ui'
import {
  Check,
  ChevronDown,
  FileCheck2,
  Info,
  Files,
  ListFilter,
  Minus,
  SlidersHorizontal,
  Upload
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import {
  dialogBodyClassName,
  dialogFooterClassName,
  dialogCancelButtonClassName,
  dialogSectionChevronClassName,
  dialogSectionClassName,
  dialogSectionTriggerClassName
} from '@/components/ui/dialog-chrome'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { usePackageOperationStore } from '@/stores/package-operation-store'
import {
  TEAM_CASE_DESCRIPTION_MAX_LENGTH,
  TEAM_CASE_NAME_MAX_LENGTH,
  clampTeamCaseName,
  teamCaseUploadMetadataSchema,
  unicodeCharacterLength,
  type TeamCaseUploadMetadata
} from '../../../shared/team-cases'
import type {
  PackageSelectableFile,
  PackageSelectionSummary
} from '../../../shared/session-package'

import {
  formatPackageBytes as packageBytes,
  packageContentBytes,
  packageContentIdentity,
  PACKAGE_MAX_FILE_BYTES
} from '../../../shared/session-package'
const PAGE_SIZE = 25

function PackageFileSectionHeader({
  title,
  icon: Icon,
  contentId,
  expanded,
  onToggle,
  helpLabel,
  help,
  size,
  heading: Heading
}: {
  title: string
  icon: LucideIcon
  contentId: string
  expanded: boolean
  onToggle: () => void
  helpLabel: string
  help: string
  size?: string
  heading: 'h3' | 'h4'
}): React.JSX.Element {
  const sizeId = `${contentId}-size`
  return (
    <div className="relative flex min-h-10 items-center gap-1 ps-3 pe-10">
      <Heading className="pointer-events-none min-w-0">
        <Button
          variant="ghost"
          className={`${dialogSectionTriggerClassName} pointer-events-auto absolute inset-0 h-full justify-end`}
          aria-label={title}
          aria-describedby={size ? sizeId : undefined}
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={onToggle}
        >
          <ChevronDown className={dialogSectionChevronClassName} aria-hidden="true" />
        </Button>
        <span
          aria-hidden="true"
          className="relative flex min-w-0 items-center gap-2 py-2 text-sm font-medium"
        >
          <Icon className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0">{title}</span>
        </span>
      </Heading>
      <TooltipProvider delayDuration={200}>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={helpLabel}
              className="relative text-muted-foreground"
            >
              <Info className="size-3.5" aria-hidden="true" />
            </Button>
          </TooltipTrigger>
          <TooltipContent className="max-w-72">{help}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
      {size && (
        <span
          id={sizeId}
          className="pointer-events-none relative ms-auto shrink-0 text-xs text-muted-foreground tabular-nums"
        >
          {size}
        </span>
      )}
    </div>
  )
}

export const PackageFileSelection = ({
  files,
  operationId,
  attachmentDraft,
  attachmentPreviewDialog,
  summary,
  defaultTitle,
  canUploadToTeam = false,
  initialTeamCase,
  openTeamCaseByDefault = false,
  onSelect,
  onCancel,
  onAttachmentSizeChange,
  onAttachmentBusyChange,
  notice,
  children
}: {
  operationId?: string
  attachmentDraft?: PackageAttachmentDraft
  attachmentPreviewDialog?: PackageAttachmentPreviewDialog
  files: PackageSelectableFile[]
  summary?: PackageSelectionSummary
  defaultTitle?: string
  canUploadToTeam?: boolean
  initialTeamCase?: { name: string; description: string } | null
  openTeamCaseByDefault?: boolean
  onSelect: (
    excludedStorageKeys: string[],
    includePdfNotes?: boolean,
    includeResearchFilms?: boolean,
    uploadTarget?: TeamCaseUploadMetadata
  ) => void | Promise<void>
  onCancel: () => void
  onAttachmentSizeChange: (size: PackageAttachmentSize) => void
  onAttachmentBusyChange?: (busy: boolean) => void
  notice?: React.ReactNode
  children?: React.ReactNode
}): React.JSX.Element => {
  const { t } = useTranslation()
  const [attachmentBusy, setAttachmentBusy] = useState(false)
  const handleBusy = useCallback(
    (busy: boolean, unsaved: boolean) => {
      setAttachmentBusy(busy)
      onAttachmentBusyChange?.(busy || unsaved)
    },
    [onAttachmentBusyChange]
  )
  const [attachmentBlocked, setAttachmentBlocked] = useState(false)
  const submitting = useRef(false)
  const attachmentSave = useRef<{ flush: () => Promise<boolean> }>(null)
  const thresholdId = useId()
  const fileFiltersId = useId()
  const optionalFilesId = useId()
  const customizationId = useId()
  const retainedFilesId = useId()
  const caseNameId = useId()
  const caseDescriptionId = useId()
  const teamPanelRef = useRef<HTMLElement>(null)
  const caseNameInputRef = useRef<HTMLInputElement>(null)
  const focusFrameRef = useRef<number | null>(null)
  const defaultCaseName = clampTeamCaseName(defaultTitle, t('Session'))
  const [teamCaseOpen, setTeamCaseOpen] = useState(
    Boolean(canUploadToTeam && openTeamCaseByDefault)
  )
  const [caseName, setCaseName] = useState(initialTeamCase?.name ?? defaultCaseName)
  const [caseDescription, setCaseDescription] = useState(initialTeamCase?.description ?? '')
  const [uploadValidationError, setUploadValidationError] = useState<string>()
  const [showRetainedFiles, setShowRetainedFiles] = useState(false)
  const {
    excludedStorageKeys,
    selectionPreset,
    threshold,
    setThreshold,
    includePdfNotes,
    setIncludePdfNotes,
    includeResearchFilms,
    setIncludeResearchFilms
  } = usePackageOperationStore()
  const [query, setQuery] = useState('')
  const [customizing, setCustomizing] = useState(false)
  const [showFileFilters, setShowFileFilters] = useState(false)
  const [page, setPage] = useState(0)
  const [retainedPage, setRetainedPage] = useState(0)
  const [retainedCategory, setRetainedCategory] = useState('')
  const retainedCategories = [
    { id: 'notebooks', label: t('Notebook') },
    { id: 'artifacts', label: t('Artifacts') },
    { id: 'uploads', label: t('Uploads') },
    { id: 'execution-file-evidence', label: t('Execution evidence') },
    { id: 'other', label: t('Other files') }
  ]
  const requiredDisplayFiles = useMemo(() => {
    const groups = new Map<
      string,
      PackageSelectionSummary['retainedFiles'][number] & { paths: string[] }
    >()
    const requiredEntries = [
      ...(summary?.retainedFiles ?? []),
      ...files
        .filter((file) => file.requiredForEvidence)
        .map((file) => ({
          storageKey: file.storageKey,
          filename: file.filename,
          sizeBytes: file.sizeBytes,
          checksum: file.checksum,
          requiredForEvidence: true
        }))
    ]
    for (const file of requiredEntries) {
      const identity = packageContentIdentity(file)
      const existing = groups.get(identity)
      if (existing) existing.paths.push(file.storageKey)
      else groups.set(identity, { ...file, paths: [file.storageKey] })
    }
    return [...groups.values()]
      .map((file) => {
        const categories = [
          ...new Set(
            file.paths.map((path) => {
              const source = path.split('/')[0]
              return ['notebook-file-evidence', 'file-evidence'].includes(source)
                ? 'execution-file-evidence'
                : ['notebooks', 'artifacts', 'uploads', 'execution-file-evidence'].includes(source)
                  ? source
                  : 'other'
            })
          )
        ]
        return { ...file, categories }
      })
      .sort((a, b) => b.sizeBytes - a.sizeBytes)
  }, [files, summary?.retainedFiles])
  const retainedByCategory = useMemo(() => {
    const groups = new Map<string, typeof requiredDisplayFiles>()
    for (const file of requiredDisplayFiles) {
      for (const category of file.categories) {
        const group = groups.get(category)
        if (group) group.push(file)
        else groups.set(category, [file])
      }
    }
    return groups
  }, [requiredDisplayFiles])
  const visibleRetainedFiles = retainedCategory
    ? (retainedByCategory.get(retainedCategory) ?? [])
    : requiredDisplayFiles
  const retainedPages = Math.max(1, Math.ceil(visibleRetainedFiles.length / PAGE_SIZE))
  const currentRetainedPage = Math.min(retainedPage, retainedPages - 1)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [versionCounts, setVersionCounts] = useState<Record<string, number>>({})
  const excluded = useMemo(() => new Set(excludedStorageKeys ?? []), [excludedStorageKeys])
  // Required evidence is rendered in its own section. Keep it out of the optional
  // grouping so a file cannot appear in both lists with a disabled checkbox.
  const optionalFiles = useMemo(() => files.filter((file) => !file.requiredForEvidence), [files])
  const groups = useMemo(() => {
    const result = new Map<string, PackageSelectableFile[]>()
    const sizes = new Map<string, number>()
    for (const file of optionalFiles) {
      const key = `${file.source}:${file.groupId}`
      sizes.set(key, (sizes.get(key) ?? 0) + file.sizeBytes)
      const group = result.get(key)
      if (group) group.push(file)
      else result.set(key, [file])
    }
    return [...result].sort((a, b) => sizes.get(b[0])! - sizes.get(a[0])!)
  }, [optionalFiles])
  const normalizedQuery = query.toLocaleLowerCase()
  const filtered = useMemo(
    () =>
      normalizedQuery
        ? groups.filter(([, entries]) =>
            entries.some((file) => file.filename.toLocaleLowerCase().includes(normalizedQuery))
          )
        : groups,
    [groups, normalizedQuery]
  )
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const currentPage = Math.min(page, pages - 1)
  const toggle = (entries: PackageSelectableFile[], include: boolean): void =>
    usePackageOperationStore.setState((previous) => {
      const next = new Set(previous.excludedStorageKeys ?? [])
      for (const file of entries) {
        if (file.requiredForEvidence) continue
        if (include && file.sizeBytes <= PACKAGE_MAX_FILE_BYTES) next.delete(file.storageKey)
        else next.add(file.storageKey)
      }
      return { excludedStorageKeys: [...next], selectionPreset: 'custom' }
    })
  const requiredSelectableFiles = useMemo(
    () => files.filter((file) => file.requiredForEvidence),
    [files]
  )
  const presetSizes = useMemo(() => {
    if (!summary) return undefined
    const retained = summary.retainedFiles ?? []
    const films = includeResearchFilms ? (summary.researchFilms?.sizeBytes ?? 0) : 0
    return {
      compact:
        summary.metadataBytes +
        packageContentBytes([...retained, ...requiredSelectableFiles]) +
        films,
      full: summary.metadataBytes + packageContentBytes([...retained, ...files]) + films
    }
  }, [files, includeResearchFilms, requiredSelectableFiles, summary])
  const stats = useMemo(() => {
    let optionalCount = 0,
      selectedOptionalCount = 0
    let oversized = false,
      requiredOversized = false
    for (const file of files) {
      const selected = !excluded.has(file.storageKey)
      if (!file.requiredForEvidence) {
        optionalCount++
        if (selected) {
          selectedOptionalCount++
        }
      }
      if (file.sizeBytes > PACKAGE_MAX_FILE_BYTES) {
        oversized = true
        if (file.requiredForEvidence) requiredOversized = true
      }
    }
    const requiredContent = [
      ...(summary?.retainedFiles ?? []),
      ...files.filter((file) => file.requiredForEvidence)
    ]
    return {
      selectedBytes:
        packageContentBytes([
          ...(summary?.retainedFiles ?? []),
          ...files.filter((file) => !excluded.has(file.storageKey))
        ]) - packageContentBytes(summary?.retainedFiles ?? []),
      requiredBytes:
        packageContentBytes(requiredContent) - packageContentBytes(summary?.retainedFiles ?? []),
      optionalCount,
      selectedOptionalCount,
      selectedOptionalBytes:
        packageContentBytes([
          ...requiredContent,
          ...optionalFiles.filter((file) => !excluded.has(file.storageKey))
        ]) - packageContentBytes(requiredContent),
      oversized,
      requiredOversized
    }
  }, [files, optionalFiles, excluded, summary])
  const { selectedBytes, oversized, requiredOversized } = stats
  const retainedBytes = useMemo(
    () => (summary?.metadataBytes ?? 0) + packageContentBytes(summary?.retainedFiles ?? []),
    [summary]
  )
  const compactUnavailable = files.some(
    (file) => file.source === 'literature' && file.requiredForEvidence
  )
  const choosePreset = (preset: 'full' | 'compact'): void => {
    if (preset === 'compact' && compactUnavailable) return
    usePackageOperationStore.setState({
      selectionPreset: preset,
      excludedStorageKeys:
        preset === 'full'
          ? []
          : files.filter((file) => !file.requiredForEvidence).map((file) => file.storageKey)
    })
    setCustomizing(false)
  }
  useEffect(
    () => () => {
      if (focusFrameRef.current !== null) cancelAnimationFrame(focusFrameRef.current)
    },
    []
  )
  const nameLength = unicodeCharacterLength(caseName.trim())
  const descriptionLength = unicodeCharacterLength(caseDescription.trim())
  const validateTeamCase = (): TeamCaseUploadMetadata | null => {
    const parsed = teamCaseUploadMetadataSchema.safeParse({
      name: caseName,
      description: caseDescription
    })
    if (!parsed.success) {
      if (!caseName.trim()) {
        setUploadValidationError(t('Enter a case name.'))
      } else if (nameLength > TEAM_CASE_NAME_MAX_LENGTH) {
        setUploadValidationError(
          t('Case name must be {{limit}} characters or fewer.', {
            limit: TEAM_CASE_NAME_MAX_LENGTH
          })
        )
      } else if (descriptionLength > TEAM_CASE_DESCRIPTION_MAX_LENGTH) {
        setUploadValidationError(
          t('Case description must be {{limit}} characters or fewer.', {
            limit: TEAM_CASE_DESCRIPTION_MAX_LENGTH
          })
        )
      } else {
        setUploadValidationError(t('Check the case name and description, then try again.'))
      }
      return null
    }
    setUploadValidationError(undefined)
    return parsed.data
  }
  const submitSelection = async (metadata?: TeamCaseUploadMetadata): Promise<void> => {
    if (attachmentBusy || attachmentBlocked || submitting.current) return
    submitting.current = true
    try {
      if (attachmentSave.current && !(await attachmentSave.current.flush())) return
      const current = usePackageOperationStore.getState()
      if (operationId && current.operation?.id !== operationId) return
      await onSelect(
        [...(current.excludedStorageKeys ?? [])],
        current.includePdfNotes,
        current.includeResearchFilms,
        metadata
      )
    } finally {
      submitting.current = false
    }
  }
  const handleTeamUploadClick = (): void => {
    if (requiredOversized || !canUploadToTeam) return
    if (!teamCaseOpen) {
      if (!caseName.trim()) setCaseName(defaultCaseName)
      setTeamCaseOpen(true)
      setUploadValidationError(undefined)
      if (focusFrameRef.current !== null) cancelAnimationFrame(focusFrameRef.current)
      focusFrameRef.current = requestAnimationFrame(() => {
        focusFrameRef.current = null
        teamPanelRef.current?.scrollIntoView?.({ block: 'nearest' })
        caseNameInputRef.current?.focus()
        caseNameInputRef.current?.select()
      })
      return
    }
    const metadata = validateTeamCase()
    if (!metadata) {
      caseNameInputRef.current?.focus()
      return
    }
    void submitSelection(metadata)
  }

  return (
    <>
      <div
        data-workflow-body
        className={`${dialogBodyClassName} min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]`}
      >
        <div data-workflow-content className="space-y-4">
          {notice}

          <fieldset className="grid gap-2 sm:grid-cols-2">
            <legend className="sr-only">{t('Package contents')}</legend>
            {(['compact', 'full'] as const).map((preset) => (
              <label
                key={preset}
                className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${selectionPreset === preset ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted/50'} ${(preset === 'full' && oversized) || (preset === 'compact' && compactUnavailable) ? 'cursor-not-allowed opacity-50' : ''}`}
              >
                <input
                  type="radio"
                  name="package-preset"
                  className="mt-0.5 shrink-0 accent-primary"
                  aria-label={preset === 'full' ? t('Full export') : t('Essential export')}
                  checked={selectionPreset === preset}
                  disabled={
                    (preset === 'full' && oversized) || (preset === 'compact' && compactUnavailable)
                  }
                  onChange={() => choosePreset(preset)}
                />
                <span className="space-y-1">
                  <span className="flex items-center gap-2 font-medium">
                    {preset === 'compact' ? (
                      <FileCheck2 className="size-4 shrink-0" aria-hidden="true" />
                    ) : (
                      <Files className="size-4 shrink-0" aria-hidden="true" />
                    )}
                    {preset === 'full' ? t('Full export') : t('Essential export')}
                  </span>
                  <span className="block text-xs leading-relaxed text-muted-foreground">
                    {preset === 'full'
                      ? t('Plus all available files')
                      : t('History + required evidence')}
                  </span>
                  {presetSizes ? (
                    <span className="block text-xs tabular-nums text-muted-foreground">
                      {packageBytes(presetSizes[preset === 'full' ? 'full' : 'compact'])}
                    </span>
                  ) : null}
                </span>
              </label>
            ))}
          </fieldset>
          {compactUnavailable ? (
            <p className="text-xs text-status-warning">
              {t(
                'Essential export is unavailable because a Literature PDF is required evidence. Use Full export or customize the contents.'
              )}
            </p>
          ) : null}
          {oversized ? (
            <Alert
              level="warning"
              variant="inline"
              role="note"
              description={
                requiredOversized
                  ? t(
                      'Required evidence exceeds {{limit}} per file. This Session cannot be exported.',
                      { limit: packageBytes(PACKAGE_MAX_FILE_BYTES) }
                    )
                  : t(
                      'Full export is unavailable because a file exceeds {{limit}}. Choose Essential export or customize the contents.',
                      { limit: packageBytes(PACKAGE_MAX_FILE_BYTES) }
                    )
              }
            />
          ) : null}
          {stats.optionalCount > 0 && stats.selectedOptionalCount < stats.optionalCount ? (
            <Alert
              level="warning"
              variant="inline"
              role="note"
              description={t("Some files won't be included in this session package.")}
            />
          ) : null}
          <div className="space-y-3 rounded-lg bg-muted/50 p-4">
            {selectionPreset === 'custom' ? (
              <p className="text-sm font-medium">{t('Custom selection')}</p>
            ) : null}
            <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1">
                {t('Estimated size')}
                <TooltipProvider delayDuration={200}>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t('About the size estimate')}
                      >
                        <Info className="size-3.5" aria-hidden="true" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {t('Uncompressed upper estimate. The final package may be smaller.')}
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              </span>
              <strong className="text-base font-semibold tabular-nums text-foreground">
                {summary
                  ? packageBytes(
                      retainedBytes +
                        selectedBytes +
                        (includeResearchFilms ? (summary?.researchFilms?.sizeBytes ?? 0) : 0)
                    )
                  : '—'}
              </strong>
            </div>
            <PackageWebOmissions omissions={summary?.webOmissions} />
            {summary ? (
              <p className="flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
                <span>{t('History and required evidence')}</span>
                <span className="tabular-nums">
                  {packageBytes(retainedBytes + stats.requiredBytes)}
                </span>
              </p>
            ) : null}
            {stats.optionalCount > 0 ? (
              <p className="flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
                <span>
                  {t('Optional files: {{selected}} / {{total}} selected', {
                    selected: stats.selectedOptionalCount,
                    total: stats.optionalCount
                  })}
                </span>
                <span className="tabular-nums">{packageBytes(stats.selectedOptionalBytes)}</span>
              </p>
            ) : null}
          </div>
          <section className={dialogSectionClassName}>
            <PackageFileSectionHeader
              heading="h3"
              title={t('Customize contents')}
              icon={SlidersHorizontal}
              contentId={customizationId}
              expanded={customizing}
              onToggle={() => {
                setCustomizing(!customizing)
                setShowFileFilters(false)
              }}
              helpLabel={t('Package contents')}
              help={t(
                'Conversation and evidence metadata are always included. Unselected file contents are recorded as not included.'
              )}
            />
            {customizing ? (
              <div id={customizationId} className="space-y-3 p-3">
                {files.some((file) => file.source === 'literature') ? (
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {t(
                      'Literature metadata is always included. Full export includes PDFs; Essential export omits them. Choose PDFs in Customize contents.'
                    )}
                  </p>
                ) : null}

                {requiredDisplayFiles.length > 0 ? (
                  <section className="rounded-lg bg-muted/30 text-xs">
                    <PackageFileSectionHeader
                      heading="h4"
                      title={t('Required files')}
                      icon={Files}
                      contentId={retainedFilesId}
                      expanded={showRetainedFiles}
                      onToggle={() => setShowRetainedFiles(!showRetainedFiles)}
                      helpLabel={t('Required evidence')}
                      help={t(
                        'Required to preserve research evidence. These files cannot be excluded.'
                      )}
                      size={packageBytes(packageContentBytes(requiredDisplayFiles))}
                    />
                    {showRetainedFiles ? (
                      <div id={retainedFilesId} className="px-3 py-2">
                        <div
                          className="mb-2 flex flex-wrap gap-1"
                          role="group"
                          aria-label={t('Required files')}
                        >
                          {[{ id: '', label: t('All') }, ...retainedCategories].map((category) => {
                            const count = category.id
                              ? (retainedByCategory.get(category.id)?.length ?? 0)
                              : requiredDisplayFiles.length
                            return count > 0 ? (
                              <Button
                                key={category.id}
                                size="xs"
                                variant={retainedCategory === category.id ? 'secondary' : 'ghost'}
                                aria-pressed={retainedCategory === category.id}
                                onClick={() => {
                                  setRetainedCategory(category.id)
                                  setRetainedPage(0)
                                }}
                              >
                                {category.label}
                                <span className="tabular-nums text-muted-foreground">{count}</span>
                              </Button>
                            ) : null
                          })}
                        </div>
                        <ul className="space-y-1">
                          {visibleRetainedFiles
                            .slice(
                              currentRetainedPage * PAGE_SIZE,
                              (currentRetainedPage + 1) * PAGE_SIZE
                            )
                            .map((file) => (
                              <li key={file.storageKey} className="min-w-0 rounded-md px-2 py-1.5">
                                <div className="flex items-baseline gap-3">
                                  <span
                                    className="min-w-0 flex-1 truncate font-medium"
                                    title={file.filename}
                                  >
                                    {file.filename.split(/[\\/]/).pop() || file.filename}
                                    {file.paths.length > 1 ? ` ×${file.paths.length}` : ''}
                                  </span>
                                  {!retainedCategory ? (
                                    <span className="max-w-[40%] shrink-0 truncate text-muted-foreground">
                                      {file.categories
                                        .map(
                                          (id) =>
                                            retainedCategories.find(
                                              (category) => category.id === id
                                            )?.label
                                        )
                                        .join(' / ')}
                                    </span>
                                  ) : null}
                                  <span className="shrink-0 tabular-nums">
                                    {packageBytes(file.sizeBytes)}
                                  </span>
                                </div>
                                <p
                                  className="mt-0.5 truncate text-muted-foreground"
                                  title={file.paths.join('\n')}
                                >
                                  {file.paths.join(' · ')}
                                </p>
                              </li>
                            ))}
                        </ul>
                        {retainedPages > 1 ? (
                          <div className="mt-2 flex items-center justify-between gap-2 text-text-200">
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={currentRetainedPage === 0}
                              onClick={() => setRetainedPage(currentRetainedPage - 1)}
                            >
                              {t('Previous')}
                            </Button>
                            <span>
                              {t('Page {{page}} of {{pages}}', {
                                page: currentRetainedPage + 1,
                                pages: retainedPages
                              })}
                            </span>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={currentRetainedPage + 1 >= retainedPages}
                              onClick={() => setRetainedPage(currentRetainedPage + 1)}
                            >
                              {t('Next')}
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </section>
                ) : null}
                <section aria-labelledby={optionalFilesId} className="space-y-2">
                  <h4 id={optionalFilesId} className="text-sm font-semibold text-foreground">
                    {t('Optional files')}
                  </h4>
                  <div className="space-y-3 rounded-lg bg-muted/30 p-3">
                    <div className="flex items-center gap-2">
                      <Input
                        aria-label={t('Search optional files')}
                        placeholder={t('Search optional files')}
                        value={query}
                        onChange={(event) => {
                          setQuery(event.target.value)
                          setPage(0)
                        }}
                      />
                      <TooltipProvider delayDuration={200}>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              aria-label={t('File filters')}
                              aria-controls={fileFiltersId}
                              aria-expanded={showFileFilters}
                              onClick={() => setShowFileFilters(!showFileFilters)}
                              className="shrink-0 cursor-pointer text-muted-foreground aria-expanded:bg-primary/10 aria-expanded:text-primary"
                            >
                              <ListFilter aria-hidden="true" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>{t('File filters')}</TooltipContent>
                        </Tooltip>
                      </TooltipProvider>
                    </div>
                    <div id={fileFiltersId} hidden={!showFileFilters} className="mt-3 space-y-2">
                      <Label htmlFor={thresholdId} className="text-xs text-muted-foreground">
                        {t('Large-file threshold (MiB)')}
                      </Label>
                      <div className="flex flex-wrap items-center gap-2">
                        <Input
                          id={thresholdId}
                          type="number"
                          min="1"
                          value={threshold}
                          onChange={(event) => setThreshold(event.target.value)}
                          className="w-24 tabular-nums"
                        />
                        <Button
                          variant="outline"
                          disabled={!Number.isFinite(Number(threshold)) || Number(threshold) <= 0}
                          onClick={() =>
                            toggle(
                              optionalFiles.filter(
                                (file) => file.sizeBytes > Number(threshold) * 1024 ** 2
                              ),
                              false
                            )
                          }
                        >
                          {t('Exclude large files')}
                        </Button>
                      </div>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {t(
                          'Optional files are sorted by size, largest first. Files larger than {{limit}} cannot be included.',
                          { limit: packageBytes(PACKAGE_MAX_FILE_BYTES) }
                        )}
                      </p>
                    </div>
                    <div>
                      {stats.optionalCount > 0 ? (
                        <div className="flex justify-end border-b border-border py-2">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => toggle(optionalFiles, true)}
                          >
                            {t('Select all')}
                          </Button>
                        </div>
                      ) : null}
                      {filtered
                        .slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE)
                        .map(([key, entries]) => {
                          const all = entries.every((file) => !excluded.has(file.storageKey))
                          const partial =
                            !all && entries.some((file) => !excluded.has(file.storageKey))
                          const visibleEntries = query
                            ? entries.filter((file) =>
                                file.filename.toLocaleLowerCase().includes(normalizedQuery)
                              )
                            : entries
                          const isExpanded = Boolean(query) || (expanded[key] ?? false)
                          return (
                            <div key={key} className="border-b border-border py-3 last:border-0">
                              <label className="flex items-center gap-2 text-sm font-medium">
                                <Checkbox.Root
                                  aria-label={entries[0].filename}
                                  disabled={entries.every(
                                    (file) =>
                                      file.requiredForEvidence ||
                                      file.sizeBytes > PACKAGE_MAX_FILE_BYTES
                                  )}
                                  checked={partial ? 'indeterminate' : all}
                                  onCheckedChange={(value) => toggle(entries, value === true)}
                                  className="grid size-4 shrink-0 place-items-center rounded border border-border disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground"
                                >
                                  <Checkbox.Indicator>
                                    {partial ? (
                                      <Minus className="size-3" />
                                    ) : (
                                      <Check className="size-3" />
                                    )}
                                  </Checkbox.Indicator>
                                </Checkbox.Root>
                                <span className="min-w-0 flex-1 break-all">
                                  {entries[0].filename}
                                </span>
                                {entries[0].source === 'literature' ? (
                                  <span className="text-xs text-muted-foreground">
                                    {t('Literature')}
                                  </span>
                                ) : null}
                                {entries.some((file) => file.requiredForEvidence) ? (
                                  <TooltipProvider delayDuration={200}>
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <Button
                                          type="button"
                                          variant="ghost"
                                          size="xs"
                                          className="text-muted-foreground"
                                        >
                                          {t('Required evidence')}
                                          <Info className="size-3" aria-hidden="true" />
                                        </Button>
                                      </TooltipTrigger>
                                      <TooltipContent className="max-w-72">
                                        {t(
                                          'Required files stay included to preserve research evidence. Possible duplicates are retained without scanning file contents.'
                                        )}
                                      </TooltipContent>
                                    </Tooltip>
                                  </TooltipProvider>
                                ) : null}
                                {entries.length > 1 ? (
                                  <span className="shrink-0 text-xs text-text-200">
                                    {t('All versions')}
                                  </span>
                                ) : null}
                                <span className="shrink-0 text-xs tabular-nums text-text-200">
                                  {packageBytes(
                                    entries.reduce((sum, file) => sum + file.sizeBytes, 0)
                                  )}
                                </span>
                              </label>
                              <details
                                open={isExpanded}
                                onToggle={(event) => {
                                  if (query) return
                                  const open = event.currentTarget.open
                                  setExpanded((previous) => {
                                    if ((previous[key] ?? false) === open) return previous
                                    return { ...previous, [key]: open }
                                  })
                                }}
                                className="ml-6 mt-2 text-xs"
                              >
                                <summary className="cursor-pointer text-text-200">
                                  {t('Versions and dependencies')}
                                </summary>
                                {isExpanded ? (
                                  <>
                                    {visibleEntries
                                      .slice(0, versionCounts[key] ?? 50)
                                      .map((file) => (
                                        <label
                                          key={file.storageKey}
                                          className="mt-2 flex items-start gap-2"
                                        >
                                          <input
                                            type="checkbox"
                                            className="accent-primary"
                                            checked={!excluded.has(file.storageKey)}
                                            disabled={
                                              file.requiredForEvidence ||
                                              file.sizeBytes > PACKAGE_MAX_FILE_BYTES
                                            }
                                            onChange={(event) =>
                                              toggle([file], event.target.checked)
                                            }
                                          />
                                          <span className="min-w-0 flex-1">
                                            {file.source === 'reproducibility'
                                              ? t('Reproduced output')
                                              : t('Version {{number}}', {
                                                  number: file.versionNumber
                                                })}
                                            {file.filename !== entries[0].filename ? (
                                              <span className="mt-1 block break-all">
                                                {file.filename}
                                              </span>
                                            ) : null}
                                            {file.dependentFiles.length ? (
                                              <span className="mt-1 block break-words text-text-200">
                                                {t('Used by: {{files}}', {
                                                  files: file.dependentFiles.join(', ')
                                                })}
                                              </span>
                                            ) : null}
                                          </span>
                                          <span className="shrink-0 tabular-nums text-text-200">
                                            {packageBytes(file.sizeBytes)}
                                          </span>
                                        </label>
                                      ))}
                                    {visibleEntries.length > (versionCounts[key] ?? 50) ? (
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        onClick={() =>
                                          setVersionCounts((previous) => ({
                                            ...previous,
                                            [key]: (previous[key] ?? 50) + 50
                                          }))
                                        }
                                      >
                                        {t('Show more versions')}
                                      </Button>
                                    ) : null}
                                  </>
                                ) : null}
                              </details>
                            </div>
                          )
                        })}
                      {filtered.length === 0 ? (
                        <p className="pb-1 text-sm text-text-200">
                          {t('No optional files match.')}
                        </p>
                      ) : null}
                    </div>
                    {pages > 1 ? (
                      <div className="flex items-center justify-between text-xs">
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={currentPage === 0}
                          onClick={() => setPage(currentPage - 1)}
                        >
                          {t('Previous')}
                        </Button>
                        <span>
                          {t('Page {{page}} of {{pages}}', { page: currentPage + 1, pages })}
                        </span>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={currentPage + 1 === pages}
                          onClick={() => setPage(currentPage + 1)}
                        >
                          {t('Next')}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                </section>
                {children}
              </div>
            ) : null}
          </section>
          {operationId && summary?.packageAttachments && (
            <PackageAttachmentSelection
              operationId={operationId}
              selection={summary.packageAttachments}
              key={operationId}
              onSize={onAttachmentSizeChange}
              saved={attachmentDraft}
              attachmentPreviewDialog={attachmentPreviewDialog}
              onBusy={handleBusy}
              onBlocked={setAttachmentBlocked}
              saveRef={attachmentSave}
            />
          )}
          {summary?.researchFilms ? (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={includeResearchFilms}
                onChange={(event) => setIncludeResearchFilms(event.target.checked)}
              />
              {t('Include research films')}
              <span className="text-muted-foreground tabular-nums">
                {packageBytes(summary.researchFilms.sizeBytes)}
              </span>
            </label>
          ) : null}
          {summary?.pdfNotesAvailable ? (
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                checked={includePdfNotes}
                onChange={(event) => setIncludePdfNotes(event.target.checked)}
              />
              {t(
                'Include shared PDF notes and annotations from all projects as a read-only snapshot'
              )}
            </label>
          ) : null}
          {canUploadToTeam && teamCaseOpen ? (
            <section
              ref={teamPanelRef}
              aria-label={t('team case details')}
              className="space-y-3 rounded-lg border border-border bg-muted/30 p-3.5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <p className="text-sm font-medium text-foreground">{t('Upload to team')}</p>
                  <p className="text-xs text-muted-foreground">
                    {t('Share directly with your team without saving locally.')}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setTeamCaseOpen(false)
                    setUploadValidationError(undefined)
                  }}
                >
                  {t('Collapse')}
                </Button>
              </div>
              <div className="space-y-1.5">
                <div className="flex items-baseline justify-between gap-2">
                  <Label htmlFor={caseNameId} className="text-xs font-medium">
                    {t('Case name')}
                  </Label>
                  <span
                    className={`text-xs tabular-nums ${nameLength > TEAM_CASE_NAME_MAX_LENGTH ? 'text-status-failure-foreground dark:text-status-failure-dark-foreground' : 'text-muted-foreground'}`}
                  >
                    {`${nameLength} / ${TEAM_CASE_NAME_MAX_LENGTH}`}
                  </span>
                </div>
                <Input
                  ref={caseNameInputRef}
                  id={caseNameId}
                  value={caseName}
                  placeholder={defaultCaseName}
                  aria-invalid={
                    uploadValidationError &&
                    (!caseName.trim() || nameLength > TEAM_CASE_NAME_MAX_LENGTH)
                      ? true
                      : undefined
                  }
                  onChange={(event) => {
                    setCaseName(event.target.value)
                    if (uploadValidationError) setUploadValidationError(undefined)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      event.preventDefault()
                      handleTeamUploadClick()
                    }
                  }}
                />
              </div>
              <div className="space-y-1.5">
                <div className="flex items-baseline justify-between gap-2">
                  <Label htmlFor={caseDescriptionId} className="text-xs font-medium">
                    {t('Description (optional)')}
                  </Label>
                  <span
                    className={`text-xs tabular-nums ${descriptionLength > TEAM_CASE_DESCRIPTION_MAX_LENGTH ? 'text-status-failure-foreground dark:text-status-failure-dark-foreground' : 'text-muted-foreground'}`}
                  >
                    {`${descriptionLength} / ${TEAM_CASE_DESCRIPTION_MAX_LENGTH}`}
                  </span>
                </div>
                <Textarea
                  id={caseDescriptionId}
                  rows={3}
                  value={caseDescription}
                  placeholder={t('Add optional context or notes for teammates…')}
                  aria-invalid={
                    uploadValidationError && descriptionLength > TEAM_CASE_DESCRIPTION_MAX_LENGTH
                      ? true
                      : undefined
                  }
                  onChange={(event) => {
                    setCaseDescription(event.target.value)
                    if (uploadValidationError) setUploadValidationError(undefined)
                  }}
                />
              </div>
              {uploadValidationError ? (
                <p
                  role="alert"
                  className="text-xs text-status-failure-foreground dark:text-status-failure-dark-foreground"
                >
                  {uploadValidationError}
                </p>
              ) : null}
            </section>
          ) : null}
        </div>
      </div>
      <div data-package-footer className={`${dialogFooterClassName} shrink-0 flex-wrap`}>
        <Button variant="ghost" className={dialogCancelButtonClassName} onClick={onCancel}>
          {t('Cancel')}
        </Button>
        {canUploadToTeam ? (
          <Button
            variant={teamCaseOpen ? 'default' : 'outline'}
            disabled={requiredOversized || attachmentBusy || attachmentBlocked}
            onClick={handleTeamUploadClick}
          >
            <Upload className="size-4" aria-hidden="true" />
            {teamCaseOpen ? t('Confirm and upload') : t('Export and upload')}
          </Button>
        ) : null}
        <Button
          variant={canUploadToTeam && teamCaseOpen ? 'outline' : 'default'}
          disabled={requiredOversized || attachmentBusy || attachmentBlocked}
          onClick={() => void submitSelection()}
        >
          {t('Choose save location…')}
        </Button>
      </div>
    </>
  )
}
