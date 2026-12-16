import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Alert } from '@/components/ui/alert'
import {
  dialogBodyClassName,
  dialogFooterClassName,
  dialogFormLabelClassName,
  dialogFormTextareaClassName
} from '@/components/ui/dialog-chrome'
import { cn } from '@/lib/utils'
import {
  MAX_LITERATURE_LINK_LENGTH,
  parseLiteratureLink
} from '../../../../../shared/literature-link'
import {
  isLiteratureMetadataLookupErrorCode,
  parseApplicationCommandError,
  parseLiteratureMetadataLookupParameters,
  type LiteratureMetadataLookupFailure
} from '../../../../../shared/application-command-contract'
import type { LiteratureItemInput } from '@aipoch/literature-library/item'
import { useLiteratureHost } from '../renderer-host'
import { LiteratureTable, LiteratureTextTooltip } from '../LiteratureTable'
import { LiteratureImportDialogFrame } from './LiteratureImportDialogFrame'
import { TeamLibraryBadge } from '../team/TeamLibraryBadge'
import { teamMatchForIdentifiers, useTeamIdentifierLookup } from '../team/useTeamIdentifierLookup'

type LookupFailure =
  | { kind: 'invalid-input' | 'no-title' | 'unknown' }
  | { kind: 'provider'; failures: readonly LiteratureMetadataLookupFailure[] }

type LookupResult = {
  key: string
  input: string
  reference?: string
  status: 'queued' | 'searching' | 'complete'
  item?: LiteratureItemInput
  failure?: LookupFailure
}

const lookupFailed = (row: LookupResult): boolean => row.status === 'complete' && !row.item

const lookupFailure = (cause: unknown): LookupFailure => {
  const error = parseApplicationCommandError(cause)
  if (error && isLiteratureMetadataLookupErrorCode(error.code)) {
    const parameters = parseLiteratureMetadataLookupParameters(error.parameters)
    if (parameters) return { kind: 'provider', failures: parameters.failures }
  }
  return { kind: 'unknown' }
}

const sourceLabels = {
  crossref: 'Crossref',
  datacite: 'DataCite',
  pubmed: 'PubMed',
  'europe-pmc': 'Europe PMC',
  arxiv: 'arXiv'
} as const

const MAX_REFERENCES = 100

const referenceExamples = [
  'https://doi.org/10.1038/nphys1170',
  '10.1038/171737a0',
  '1706.03762',
  '35486828',
  'PMC3690193'
].join('\n')

export function LiteratureLinkImportDialog({
  onClose,
  onCloseAutoFocus,
  onResolved,
  onBatchResolved
}: {
  onClose: () => void
  onCloseAutoFocus?: (event: Event) => void
  onBatchResolved: (items: LiteratureItemInput[]) => void
  onResolved: (item: LiteratureItemInput, source: string) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const { api } = useLiteratureHost()
  const id = useId()
  const [input, setInput] = useState('')
  const [examplesOpen, setExamplesOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [retryingKey, setRetryingKey] = useState<string>()
  const [error, setError] = useState<string>()
  const [results, setResults] = useState<LookupResult[]>([])
  const teamMatches = useTeamIdentifierLookup(results.flatMap((row) => row.item?.identifiers ?? []))
  const newBatchRef = useRef<HTMLButtonElement>(null)
  const reviewRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const wasBusy = useRef(false)
  const lines = input
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
  const overLimit = lines.length > MAX_REFERENCES
  const inputError = overLimit ? t('Enter at most 100 references, one per line.') : error
  const completed = results.filter((row) => row.status === 'complete').length
  const failed = results.filter(lookupFailed).length
  const hasReview = results.some((row) => row.item)
  const canReview = !busy && hasReview
  const phase = useRef<'idle' | 'pending' | 'closed'>('idle')
  useEffect(() => {
    phase.current = 'idle'
    return () => {
      phase.current = 'closed'
    }
  }, [])
  useEffect(() => {
    if (busy) {
      if (!retryingKey) cancelRef.current?.focus()
    } else if (
      wasBusy.current &&
      phase.current !== 'closed' &&
      (document.activeElement === cancelRef.current || document.activeElement === document.body)
    ) {
      ;(reviewRef.current ?? newBatchRef.current)?.focus()
    }
    wasBusy.current = busy
  }, [busy, retryingKey])
  const resultText = (row: LookupResult): string =>
    row.status === 'queued'
      ? t('Queued')
      : row.status === 'searching'
        ? t('Searching…')
        : (row.item?.title ?? '')
  const failureText = (failure?: LookupFailure): string => {
    if (failure?.kind === 'invalid-input')
      return t('Use a DOI, arXiv ID, PMID, PMCID, or a supported article link.')
    if (failure?.kind === 'no-title') return t('The returned metadata has no title.')
    if (failure?.kind !== 'provider') return t('Reference lookup failed. Try again.')
    return failure.failures
      .map(({ source: sourceId, reason }) => {
        const source = sourceId === 'provider' ? t('Metadata source') : sourceLabels[sourceId]
        switch (reason) {
          case 'not-found':
            return t('{{source}} did not return a matching record.', { source })
          case 'timeout':
            return t('{{source}} request timed out.', { source })
          case 'network':
            return t('Could not connect to {{source}}.', { source })
          case 'rate-limit':
            return t('{{source}} is rate limiting requests. Try again later.', { source })
          case 'service-unavailable':
            return t('{{source}} is temporarily unavailable. Try again later.', { source })
          case 'authentication':
            return t('Access to {{source}} was denied.', { source })
          case 'invalid-response':
            return t('{{source}} returned an invalid response.', { source })
          case 'no-title':
            return t('{{source}} returned metadata without a title.', { source })
          case 'unknown':
            return t('{{source}} lookup failed. Try again.', { source })
        }
      })
      .join(' ')
  }
  const isClosed = (): boolean => phase.current === 'closed'
  const close = (): void => {
    phase.current = 'closed'
    onClose()
  }
  const runLookup = async (rows: LookupResult[], retryKey?: string): Promise<void> => {
    phase.current = 'pending'
    setError(undefined)
    setBusy(true)
    setRetryingKey(retryKey)
    setResults([...rows])
    try {
      for (const [index, { key, reference }] of rows.entries()) {
        if (isClosed()) return
        if (retryKey && key !== retryKey) continue
        let item: LiteratureItemInput | undefined
        let failure: LookupFailure = { kind: 'invalid-input' }
        if (reference) {
          rows[index] = { ...rows[index], status: 'searching', failure: undefined }
          setResults([...rows])
          try {
            const found = await api.literature.lookupMetadata(reference)
            if (found.title.trim()) item = found
            else failure = { kind: 'no-title' }
          } catch (cause) {
            // One failed lookup must not discard successful rows or stop later inputs.
            failure = lookupFailure(cause)
          }
        }
        if (isClosed()) return
        rows[index] = {
          ...rows[index],
          status: 'complete',
          item,
          failure: item ? undefined : failure
        }
        setResults([...rows])
        if (lines.length === 1 && item && reference) {
          phase.current = 'closed'
          onResolved(
            item,
            reference.startsWith('arxiv:')
              ? 'arXiv'
              : reference.startsWith('pmcid:')
                ? 'PMCID'
                : reference.startsWith('pmid:')
                  ? 'PMID'
                  : 'DOI'
          )
          return
        }
      }
    } finally {
      if (!isClosed()) {
        phase.current = 'idle'
        setBusy(false)
        setRetryingKey(undefined)
      }
    }
  }
  const search = async (): Promise<void> => {
    if (phase.current !== 'idle' || results.length) return
    if (overLimit) {
      setError(t('Enter at most 100 references, one per line.'))
      return
    }
    if (!lines.length) return
    if (lines.length === 1 && !parseLiteratureLink(lines[0])) {
      setError(t('Use a DOI, arXiv ID, PMID, PMCID, or a supported article link.'))
      return
    }
    const seen = new Set<string>()
    const rows = lines.flatMap<LookupResult>((line, index) => {
      const reference = parseLiteratureLink(line)
      if (reference && seen.has(reference)) return []
      if (reference) seen.add(reference)
      return [
        {
          key: reference ?? `invalid:${index}`,
          input: line,
          reference,
          status: reference ? 'queued' : 'complete',
          failure: reference ? undefined : { kind: 'invalid-input' }
        }
      ]
    })
    await runLookup(rows)
  }
  const retry = async (row: LookupResult): Promise<void> => {
    if (phase.current !== 'idle' || !lookupFailed(row) || !row.reference) return
    await runLookup([...results], row.key)
  }
  return (
    <LiteratureImportDialogFrame
      className="w-[min(640px,calc(100vw-2rem))]"
      // Metadata lookup is read-only; cancellation remains available while it runs.
      busy={false}
      onClose={close}
      onCloseAutoFocus={onCloseAutoFocus}
      title={t('Add from identifiers or links')}
      footer={
        <div className={cn(dialogFooterClassName, 'items-center')}>
          {busy || failed > 0 ? (
            <p
              role="status"
              className="mr-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground"
            >
              {busy &&
                (results.length === 1
                  ? t('Searching…')
                  : t('Completed {{completed}}/{{total}} · {{remaining}} remaining', {
                      completed,
                      total: results.length,
                      remaining: results.length - completed
                    }))}
              {failed > 0 ? (
                <span className="font-medium text-foreground">
                  {t('Failed: {{total}}', { total: failed })}
                </span>
              ) : null}
            </p>
          ) : null}
          <Button ref={cancelRef} variant="outline" onClick={close}>
            {t('Cancel')}
          </Button>
          {!busy && !results.length ? (
            <Button disabled={!lines.length || overLimit} onClick={() => void search()}>
              {t('Find references')}
            </Button>
          ) : null}
          {hasReview && (!busy || retryingKey) ? (
            <Button
              ref={reviewRef}
              disabled={!canReview}
              onClick={() => {
                if (phase.current !== 'idle') return
                phase.current = 'closed'
                onBatchResolved(results.flatMap((row) => (row.item ? [row.item] : [])))
              }}
            >
              {t('Review references')}
            </Button>
          ) : null}
        </div>
      }
    >
      <div className={cn(dialogBodyClassName, 'min-h-0 space-y-4 overflow-y-auto')}>
        {!results.length ? (
          <div>
            <label htmlFor={id} className={dialogFormLabelClassName}>
              {t('DOI, arXiv, PMID, PMCID or links')}
            </label>
            <Textarea
              className={cn(
                dialogFormTextareaClassName,
                'field-sizing-fixed min-h-24 max-h-52 resize-y overflow-y-auto'
              )}
              rows={6}
              id={id}
              placeholder={t('Paste one identifier or link per line')}
              value={input}
              disabled={busy}
              autoFocus
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              aria-invalid={Boolean(inputError)}
              aria-describedby={`${id}-lines ${id}-limit${inputError ? ` ${id}-error` : ''}`}
              onChange={(event) => {
                if (phase.current !== 'idle') return
                setInput(event.currentTarget.value)
                setError(undefined)
              }}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  (event.ctrlKey || event.metaKey) &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault()
                  void search()
                }
              }}
            />
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <span id={`${id}-lines`}>
                {t('Lines: {{entered}} / {{limit}}', {
                  entered: lines.length,
                  limit: MAX_REFERENCES
                })}
              </span>
              <span id={`${id}-limit`}>
                {t('Up to {{limit}} characters per line.', { limit: MAX_LITERATURE_LINK_LENGTH })}
              </span>
              <Button
                type="button"
                variant="link"
                size="xs"
                className="px-0"
                disabled={busy}
                aria-expanded={examplesOpen}
                aria-controls={`${id}-examples`}
                onClick={() => setExamplesOpen((open) => !open)}
              >
                {examplesOpen ? t('Hide examples') : t('View examples')}
              </Button>
            </div>
            <pre
              id={`${id}-examples`}
              hidden={!examplesOpen}
              className="mt-1 rounded-md bg-muted px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all"
            >
              {referenceExamples}
            </pre>
          </div>
        ) : null}
        {results.length ? (
          <LiteratureTable
            className="w-full table-fixed text-left text-sm"
            aria-label={t('Lookup results')}
          >
            <thead className="border-b border-border-300/80 text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="w-2/5 px-2 py-2 font-medium">
                  {t('Input')}
                </th>
                <th scope="col" className="px-2 py-2 font-medium">
                  {t('Result')}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-300/60">
              {results.map((row) => (
                <tr key={row.key} tabIndex={-1}>
                  <th scope="row" className="px-2 py-3 align-top font-normal text-muted-foreground">
                    <LiteratureTextTooltip text={row.input} overflowOnly>
                      <span tabIndex={0} className="block truncate">
                        {row.input}
                      </span>
                    </LiteratureTextTooltip>
                  </th>
                  <td className="h-12 px-2 py-3 align-top">
                    {lookupFailed(row) ? (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span
                          role={results.length === 1 ? 'alert' : undefined}
                          className="inline-flex min-w-0 max-w-full items-start gap-1 text-xs text-danger-000"
                        >
                          <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                          <span className="min-w-0 break-words">{failureText(row.failure)}</span>
                        </span>
                        {row.reference && (!busy || retryingKey) ? (
                          <Button
                            variant="outline"
                            size="xs"
                            disabled={busy}
                            onClick={(event) => {
                              event.currentTarget.closest('tr')?.focus()
                              void retry(row)
                            }}
                          >
                            {t('Retry')}
                          </Button>
                        ) : null}
                      </div>
                    ) : (
                      <>
                        <LiteratureTextTooltip text={resultText(row)} overflowOnly>
                          <span
                            tabIndex={0}
                            className={cn('block truncate', !row.item && 'text-muted-foreground')}
                          >
                            {resultText(row)}
                          </span>
                        </LiteratureTextTooltip>
                        {row.item
                          ? (() => {
                              const match = teamMatchForIdentifiers(
                                teamMatches,
                                row.item.identifiers
                              )
                              return match ? (
                                <div className="mt-1">
                                  <TeamLibraryBadge match={match} />
                                </div>
                              ) : null
                            })()
                          : null}
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </LiteratureTable>
        ) : null}
        {results.length > 0 && !busy ? (
          <Button
            ref={newBatchRef}
            variant="link"
            size="sm"
            className="px-0"
            onClick={() => {
              if (phase.current !== 'idle') return
              setInput('')
              setExamplesOpen(false)
              setError(undefined)
              setResults([])
            }}
          >
            {t('Start a new batch')}
          </Button>
        ) : null}
        {inputError ? (
          <div id={`${id}-error`}>
            <Alert level="warning" variant="inline" role="alert" description={inputError} />
          </div>
        ) : null}
      </div>
    </LiteratureImportDialogFrame>
  )
}
