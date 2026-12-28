/* Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V4 */
import { AlertTriangle, FileText, Loader2, Search } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import type { ProjectFileItem } from '../../../../shared/project-files'
import type { SessionPdfContextSource } from '../../../../shared/session-persistence'
import { Alert } from '@/components/ui/alert'
import { Popover, PopoverPanel, PopoverTrigger } from '@/components/ui/popover'

import { ExtensionPreservingFileName } from './ExtensionPreservingFileName'
import { fuzzyScore } from './composer/fuzzy-match'
import { loadAllProjectFiles } from './composer/load-project-files'
import { searchLiteraturePdfOptions } from './literature-pdf-options'

type ReadingContextPickerProps = {
  projectId: string
  linkedSources: readonly SessionPdfContextSource[]
  atLimit: boolean
  children: ReactNode
  onSelect: (source: SessionPdfContextSource) => Promise<void>
}

type EligiblePdf = {
  name: string
  description?: string
  origin: 'project' | 'library'
  source: SessionPdfContextSource
}

const sourceKey = (source: SessionPdfContextSource): string =>
  `${source.sourceKind}:${source.sourceVersionId}`

const toSource = (file: ProjectFileItem): SessionPdfContextSource | undefined =>
  file.sourceVersionId
    ? {
        sourceKind: file.source === 'upload' ? 'upload-version' : 'artifact-version',
        sourceFileId: file.sourceFileId,
        sourceVersionId: file.sourceVersionId
      }
    : undefined

const isPdfCandidate = (file: ProjectFileItem): boolean =>
  file.mimeType?.split(';', 1)[0]?.trim().toLowerCase() === 'application/pdf' ||
  file.name.toLowerCase().endsWith('.pdf')

const inspectCandidates = async (
  projectId: string,
  candidates: readonly EligiblePdf[]
): Promise<{ items: EligiblePdf[]; unavailableCount: number }> => {
  const byKey = new Map<string, EligiblePdf>()
  for (const candidate of candidates) {
    if (!byKey.has(sourceKey(candidate.source))) byKey.set(sourceKey(candidate.source), candidate)
  }

  const uniqueCandidates = [...byKey.values()]
  const eligible = new Set<string>()
  let unavailableCount = 0
  for (let offset = 0; offset < uniqueCandidates.length; offset += 100) {
    const page = uniqueCandidates.slice(offset, offset + 100)
    const result = await window.api.sessions.filterPdfContextCandidates({
      projectId,
      sources: page.map(({ source }) => source)
    })
    unavailableCount += result.unavailableSources?.length ?? 0
    for (const source of result.sources) eligible.add(sourceKey(source))
  }
  return {
    items: uniqueCandidates.filter(({ source }) => eligible.has(sourceKey(source))),
    unavailableCount
  }
}

const loadProjectPdfs = async (
  projectId: string
): Promise<{ items: EligiblePdf[]; unavailableCount: number }> => {
  const [files, literature] = await Promise.all([
    loadAllProjectFiles(projectId),
    searchLiteraturePdfOptions('', { projectId })
  ])
  const candidates = [
    ...files.flatMap((file): EligiblePdf[] => {
      const source = isPdfCandidate(file) ? toSource(file) : undefined
      return source ? [{ name: file.name, origin: 'project', source }] : []
    }),
    ...literature.map((option): EligiblePdf => ({
      name: option.name,
      description: option.description,
      origin: 'project',
      source: option.source
    }))
  ]
  return inspectCandidates(projectId, candidates)
}

const loadLibraryPdfs = async (
  projectId: string,
  query: string
): Promise<{ items: EligiblePdf[]; unavailableCount: number }> => {
  const options = await searchLiteraturePdfOptions(query)
  return inspectCandidates(
    projectId,
    options.map((option) => ({
      name: option.name,
      description: option.description,
      origin: 'library',
      source: option.source
    }))
  )
}

export const ReadingContextPicker = ({
  projectId,
  linkedSources,
  atLimit,
  children,
  onSelect
}: ReadingContextPickerProps): React.JSX.Element => {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [source, setSource] = useState<'project' | 'library'>('project')
  const [query, setQuery] = useState('')
  const [pendingKey, setPendingKey] = useState<string>()
  const [loadRevision, setLoadRevision] = useState(0)
  const [result, setResult] = useState<{
    projectId?: string
    items: EligiblePdf[]
    unavailableCount?: number
    status: 'idle' | 'loading' | 'loaded' | 'error'
  }>({ items: [], status: 'idle' })
  const sourceQuery = source === 'library' ? query : ''

  useEffect(() => {
    if (!open || atLimit) return
    let cancelled = false
    const timeout = window.setTimeout(
      () => {
        void (
          source === 'project'
            ? loadProjectPdfs(projectId)
            : loadLibraryPdfs(projectId, sourceQuery)
        ).then(
          (loaded) => {
            if (!cancelled) setResult({ projectId, ...loaded, status: 'loaded' })
          },
          () => {
            if (!cancelled) setResult({ projectId, items: [], status: 'error' })
          }
        )
      },
      source === 'library' ? 120 : 0
    )
    return () => {
      cancelled = true
      window.clearTimeout(timeout)
    }
  }, [atLimit, loadRevision, open, projectId, source, sourceQuery])

  const isCurrentProject = result.projectId === projectId
  const linked = useMemo(() => new Set(linkedSources.map(sourceKey)), [linkedSources])
  const items = useMemo(() => {
    if (!isCurrentProject) return []
    const needle = query.trim()
    return result.items
      .filter(({ source }) => !linked.has(sourceKey(source)))
      .map((item) => ({
        item,
        match: needle && item.origin === 'project' ? fuzzyScore(needle, item.name) : undefined
      }))
      .filter(({ match }) => match !== null)
      .sort((a, b) => (b.match?.score ?? 0) - (a.match?.score ?? 0))
      .map(({ item }) => item)
  }, [isCurrentProject, linked, query, result.items])

  const select = async (item: EligiblePdf): Promise<void> => {
    if (!isCurrentProject || result.status !== 'loaded') return
    const key = sourceKey(item.source)
    setPendingKey(key)
    try {
      await onSelect(item.source)
      setOpen(false)
      setQuery('')
      setResult({ items: [], status: 'idle' })
    } catch {
      // The controller owns the visible composer error; keep the picker open for another choice.
    } finally {
      setPendingKey(undefined)
    }
  }

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen)
        setResult(
          nextOpen && !atLimit ? { items: [], status: 'loading' } : { items: [], status: 'idle' }
        )
      }}
    >
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverPanel
        aria-label={t('Search PDFs')}
        side="top"
        align="start"
        sideOffset={8}
        className="w-80"
        bodyClassName="p-1.5"
      >
        {!atLimit ? (
          <>
            <div className="mb-1 grid grid-cols-2 gap-0.5 rounded-lg bg-bg-100 p-0.5">
              {(['project', 'library'] as const).map((candidateSource) => (
                <button
                  key={candidateSource}
                  type="button"
                  aria-pressed={source === candidateSource}
                  onClick={() => {
                    if (candidateSource === source) return
                    setSource(candidateSource)
                    setResult({ items: [], status: 'loading' })
                  }}
                  className="h-7 rounded-md px-2 text-xs font-medium text-text-300 transition-colors hover:text-text-100 aria-pressed:bg-bg-000 aria-pressed:text-text-000 aria-pressed:shadow-sm"
                >
                  {candidateSource === 'project' ? t('Project') : t('Library')}
                </button>
              ))}
            </div>
            <label className="mb-1 flex h-8 items-center gap-2 rounded-lg border border-border-200 bg-bg-100 px-2 focus-within:border-border-300 focus-within:ring-[3px] focus-within:ring-ring/30">
              <Search className="size-3.5 shrink-0 text-text-300" aria-hidden="true" />
              <input
                autoFocus
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value)
                  if (source === 'library') setResult({ items: [], status: 'loading' })
                }}
                placeholder={t('Search PDFs')}
                aria-label={t('Search PDFs')}
                className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-text-400"
              />
            </label>
          </>
        ) : null}
        {isCurrentProject && result.status === 'loaded' && !!result.unavailableCount ? (
          <div role="alert" className="px-2 py-2">
            <Alert
              level="warning"
              icon={AlertTriangle}
              title={t('Some PDFs are unavailable. Available PDFs are listed below.')}
              actions={{
                primary: {
                  label: t('Retry'),
                  onClick: () => {
                    setResult({ items: [], status: 'loading' })
                    setLoadRevision((revision) => revision + 1)
                  }
                }
              }}
            />
          </div>
        ) : null}
        {atLimit ? (
          <p className="px-2 py-2 text-sm text-text-300">
            {t('A conversation can link up to 3 PDFs.')}
          </p>
        ) : !isCurrentProject || result.status === 'loading' || result.status === 'idle' ? (
          <p role="status" className="flex items-center gap-2 px-2 py-2 text-sm text-text-300">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            {t('Checking PDFs…')}
          </p>
        ) : result.status === 'error' ? (
          <div role="alert" className="px-2 py-2">
            <Alert
              level="warning"
              icon={AlertTriangle}
              title={
                source === 'project'
                  ? t('Could not load project files')
                  : t('Literature could not be loaded.')
              }
              actions={{
                primary: {
                  label: t('Retry'),
                  onClick: () => {
                    setResult({ items: [], status: 'loading' })
                    setLoadRevision((revision) => revision + 1)
                  }
                }
              }}
            />
          </div>
        ) : items.length === 0 ? (
          <p className="px-2 py-2 text-sm text-text-300">{t('No multi-page PDFs available')}</p>
        ) : (
          <ul
            role="listbox"
            aria-label={t('Artifact suggestions')}
            className="max-h-56 overflow-y-auto"
          >
            {items.map((item) => {
              const key = sourceKey(item.source)
              const pending = pendingKey === key
              return (
                <li key={key}>
                  <button
                    type="button"
                    role="option"
                    aria-selected="false"
                    disabled={pendingKey !== undefined}
                    onClick={() => void select(item)}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-bg-200 hover:text-text-000 active:bg-bg-300 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {pending ? (
                      <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden="true" />
                    ) : (
                      <FileText className="size-4 shrink-0 text-text-300" aria-hidden="true" />
                    )}
                    <span className="min-w-0 flex-1">
                      {item.origin === 'project' ? (
                        <ExtensionPreservingFileName name={item.name} className="font-medium" />
                      ) : (
                        <span className="block truncate font-medium">{item.name}</span>
                      )}
                      {item.description ? (
                        <span className="block truncate text-xs text-text-300">
                          {item.description}
                        </span>
                      ) : null}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </PopoverPanel>
    </Popover>
  )
}
