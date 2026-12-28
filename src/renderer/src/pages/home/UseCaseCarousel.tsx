import { useCallback, useEffect, useId, useRef, useState } from 'react'
import {
  ArrowUpRight,
  ChevronRight,
  Download,
  GalleryHorizontalEnd,
  LoaderCircle
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import { importSessionPackage } from '@/lib/session-package-import'
import {
  teamSettingsAvailable,
  teamCaseSharingAvailable,
  sessionPackageImportAvailable
} from '@/lib/session-package-capabilities'
import { packageOperationActive, usePackageOperationStore } from '@/stores/package-operation-store'
import { UseCaseIntroductionLoader } from './use-case-introduction-loader'
import { UseCaseCover } from './UseCaseCover'
import { useSettingsStore } from '@/stores/settings-store'
import { TeamCaseDetailsDialog } from './TeamCaseDetailsDialog'
import { UseCaseSourceToggle } from './TeamCaseCard'
import { TeamCaseSectionContent } from './TeamCaseSectionContent'
import {
  useTeamCaseConnectionSync,
  useTeamCaseStore,
  type UseCaseSourceKind
} from '@/stores/team-cases-store'
import { buildTeamConnectionKey } from '../../../../shared/team-cases'
import { TeamCaseDetailsPage } from '../marketplace/TeamCaseDetailsPage'
import { UseCaseDetailsDialog } from './UseCaseDetailsDialog'
import { UseCaseGalleryList } from '../marketplace/UseCaseGalleryList'
import { UseCaseDetailsPage } from '../marketplace/UseCaseDetailsPage'
import { useNavigationStore, type MarketplaceListSnapshot } from '@/stores/navigation-store'
import { useUseCaseGalleryStore } from './use-case-gallery-store'
import type { UseCase } from '../../../../shared/use-cases'

export const UseCaseCarousel = ({
  sectionRef,
  variant = 'home',
  compact = false,
  active = true,
  teamCaseId,
  teamSource,
  onTeamCaseIdConsumed
}: {
  sectionRef?: (element: HTMLElement | null) => void
  variant?: 'home' | 'marketplace'
  compact?: boolean
  active?: boolean
  teamCaseId?: string
  teamSource?: boolean
  onTeamCaseIdConsumed?: () => void
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const headingId = useId()
  const team = useSettingsStore((state) => state.team)
  const teamAuthenticated = team?.state === 'authenticated'
  const teamConnectionKey = buildTeamConnectionKey(team)
  const teamCasesEnabled = teamAuthenticated && teamCaseSharingAvailable()
  const canOpenTeamSettings = teamSettingsAvailable()
  const rawSource = useTeamCaseStore((state) => state.source)
  const source = teamCasesEnabled ? rawSource : 'official'
  const teamCaseEpoch = useTeamCaseStore((state) => state.epoch)
  const storeConnectionKey = useTeamCaseStore((state) => state.connectionKey)
  const effectiveEpoch =
    teamCasesEnabled && storeConnectionKey !== teamConnectionKey ? teamCaseEpoch + 1 : teamCaseEpoch
  const [selectedTeamCase, setSelectedTeamCase] = useState<{
    id: string
    epoch: number
  } | null>(null)
  if (!teamCasesEnabled && selectedTeamCase !== null) {
    setSelectedTeamCase(null)
  }
  const [browser, setBrowser] = useState<{ slug: string; opener: HTMLElement } | null>(null)
  const pendingIntentToken = teamCaseId
    ? `case:${teamCaseId}`
    : teamSource
      ? 'source:team'
      : undefined
  const [consumedIntentToken, setConsumedIntentToken] = useState<string>()
  if (
    pendingIntentToken &&
    active &&
    teamCasesEnabled &&
    pendingIntentToken !== consumedIntentToken
  ) {
    setConsumedIntentToken(pendingIntentToken)
    setBrowser(null)
    if (teamCaseId) {
      setSelectedTeamCase({ id: teamCaseId, epoch: effectiveEpoch })
    }
  } else if (!pendingIntentToken && consumedIntentToken !== undefined) {
    setConsumedIntentToken(undefined)
  }
  const selectedTeamCaseId =
    source === 'team' && selectedTeamCase?.epoch === teamCaseEpoch ? selectedTeamCase.id : null
  const projectId = useNavigationStore((state) => state.activeProjectId)
  const initialListState = useNavigationStore((state) =>
    state.marketplaceListContext?.projectId === state.activeProjectId
      ? state.marketplaceListContext?.list
      : undefined
  )
  // Capture the owning Project so a late list update cannot overwrite a different Project.
  const updateListFilters = useCallback(
    (snapshot: MarketplaceListSnapshot): void => {
      if (projectId) useNavigationStore.getState().updateMarketplaceList(projectId, snapshot)
    },
    [projectId]
  )
  const [introductions] = useState(() => new UseCaseIntroductionLoader())
  useEffect(() => () => introductions.cancelPrefetch(), [introductions])
  const openMarketplace = (): void => {
    setBrowser(null)
    setSelectedTeamCase(null)
    useNavigationStore.getState().openMarketplace('user')
  }
  const { items, slugs, receive, loadMore, refreshRevision } = useUseCaseGalleryStore()
  const [catalogStatus, setCatalogStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  // Every mounted gallery rechecks its warm renderer cache after the native refresh completes.
  useEffect(() => {
    if (refreshRevision)
      void introductions.refreshCached(useUseCaseGalleryStore.getState().items ?? [])
  }, [introductions, refreshRevision])
  const [refreshing, setRefreshing] = useState(false)
  const [refreshCompletion, setRefreshCompletion] = useState<number | null>(null)
  const refreshInFlight = useRef(false)
  const catalogRevision = useRef(0)
  const refreshCatalog = async (): Promise<void> => {
    if (refreshInFlight.current) return
    refreshInFlight.current = true
    catalogRevision.current++
    setRefreshing(true)
    setRefreshCompletion(null)
    useUseCaseGalleryStore.getState().retryFailedCovers()
    if (!useUseCaseGalleryStore.getState().items?.length) setCatalogStatus('loading')
    try {
      receive(await window.api.sessions.useCaseCatalog('reload'), true)
      setCatalogStatus('ready')
    } catch {
      // A failed request leaves the current catalog intact.
      setCatalogStatus('error')
    } finally {
      setRefreshCompletion(catalogRevision.current)
      refreshInFlight.current = false
      setRefreshing(false)
    }
  }
  const [sentinel, setSentinel] = useState<HTMLDivElement | null>(null)
  const [pending, setPending] = useState<string>()
  const operation = usePackageOperationStore((state) => state.operation)
  const useCaseFailure = usePackageOperationStore((state) => state.useCaseFailure)
  const useCaseFailureMessage = usePackageOperationStore((state) => state.useCaseFailureMessage)
  const useCaseSlug = usePackageOperationStore((state) => state.useCaseSlug)
  const operationActive = packageOperationActive(operation)
  const [cancelFailed, setCancelFailed] = useState(false)
  const cancelDownload = async (): Promise<void> => {
    if (!operation?.useCaseDownload) return
    setCancelFailed(false)
    try {
      await window.api.sessions.packageOperation({ action: 'cancel', operationId: operation.id })
    } catch {
      setCancelFailed(true)
    }
  }

  useEffect(() => {
    let active = true
    const revision = catalogRevision.current
    const load = async (): Promise<void> => {
      try {
        const cached = await window.api.sessions.useCaseCatalog('cached').catch(() => undefined)
        if (
          cached &&
          active &&
          revision === catalogRevision.current &&
          !useUseCaseGalleryStore.getState().items
        )
          receive(cached)
        const refreshed = await window.api.sessions.useCaseCatalog('refreshed')
        if (active && revision === catalogRevision.current) {
          receive(refreshed)
          setCatalogStatus('ready')
        }
      } catch {
        // Keep the cached list when the application transport is temporarily unavailable.
        if (active && revision === catalogRevision.current) setCatalogStatus('error')
      }
    }
    void load()
    return () => {
      active = false
    }
  }, [receive])

  const importExample = async (item: UseCase): Promise<void> => {
    if (pending || operationActive) return
    setCancelFailed(false)
    setPending(item.slug)
    try {
      await importSessionPackage(undefined, { useCase: item.slug })
    } finally {
      setPending(undefined)
    }
  }
  const visible = slugs.flatMap((slug) => {
    const item = items?.find((item) => item.slug === slug)
    return item ? [item] : []
  })
  const visibleKey = visible.map((item) => item.slug).join(',')
  const homeHasMore = variant === 'home' && slugs.length < (items?.length ?? 0)

  // Observe the shared homepage viewport so reaching the list end (or opening/resizing into a
  // tall viewport that already reveals the current batch end) appends one batch at a time.
  useEffect(() => {
    if (!homeHasMore || source !== 'official' || !sentinel) return
    let active = true
    const root = sentinel.closest('[data-home-scroll]') as HTMLElement | null
    let cleanup = (): void => {}
    const loadNextBatch = (): void => {
      if (!active) return
      active = false
      cleanup()
      loadMore()
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadNextBatch()
      },
      { root, rootMargin: '0px 0px 80px 0px' }
    )
    const onScroll = (): void => {
      if (
        !root ||
        root.clientHeight <= 0 ||
        root.scrollHeight <= 0 ||
        root.scrollTop + root.clientHeight < root.scrollHeight - 80
      )
        return
      loadNextBatch()
    }
    cleanup = () => {
      observer.disconnect()
      root?.removeEventListener('scroll', onScroll)
    }
    observer.observe(sentinel)
    root?.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      active = false
      cleanup()
    }
  }, [homeHasMore, source, sentinel, visibleKey, loadMore])

  const renderImport = (item: UseCase): React.JSX.Element => {
    const download =
      operation?.useCaseDownload?.slug === item.slug ? operation.useCaseDownload : undefined
    const downloading = Boolean(download && operationActive)
    const ownsOperation =
      operation?.kind === 'import' &&
      operationActive &&
      (useCaseSlug === item.slug || pending === item.slug)
    const waiting = ownsOperation && !download && operation?.state === 'awaiting-selection'
    const importing = ownsOperation || downloading || pending === item.slug
    const busy = importing && !waiting
    const percent = download?.totalBytes
      ? Math.min(100, Math.floor((download.completedBytes / download.totalBytes) * 100))
      : undefined
    // Detail imports keep the primary action in place as its label becomes live progress.
    const label = waiting
      ? t('Continue')
      : busy
        ? operation?.state === 'cancelling'
          ? t('Cancelling…')
          : downloading
            ? percent === undefined
              ? t('Preparing download…')
              : percent === 100
                ? t('Verifying download…')
                : t('Downloading {{percent}}%', { percent })
            : t('Importing…')
        : pending || (operationActive && useCaseSlug)
          ? t('Importing another case')
          : t('Import')
    return (
      <>
        <Button
          variant="default"
          size="lg"
          className="min-w-32 rounded-lg px-4 text-sm hover:bg-[color-mix(in_oklch,var(--primary),black_10%)] aria-busy:disabled:opacity-100"
          aria-busy={busy}
          disabled={
            !waiting && (Boolean(pending) || operationActive || !sessionPackageImportAvailable())
          }
          onClick={() =>
            waiting ? usePackageOperationStore.getState().setOpen(true) : void importExample(item)
          }
        >
          {busy ? (
            <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
          ) : waiting ? (
            <ChevronRight className="size-3.5" aria-hidden="true" />
          ) : (
            <Download className="size-3.5" aria-hidden="true" />
          )}
          <span aria-live="polite">{label}</span>
        </Button>
        {downloading && (
          <Button
            variant="ghost"
            size="lg"
            className="px-3 text-muted-foreground"
            disabled={operation?.state === 'cancelling'}
            onClick={() => void cancelDownload()}
          >
            {t('Cancel')}
          </Button>
        )}
      </>
    )
  }

  // Share download progress and recovery between the card and its open detail dialog.
  const renderDownloadStatus = (item: UseCase, inline = false): React.JSX.Element => {
    const download =
      operation?.useCaseDownload?.slug === item.slug ? operation.useCaseDownload : undefined
    const downloading = Boolean(download && operationActive)
    const downloadFailed =
      (download && operation?.state === 'failed') || useCaseFailure === item.slug
    const downloadError =
      download && operation?.state === 'failed'
        ? operation.error
        : useCaseFailure === item.slug
          ? useCaseFailureMessage
          : undefined
    const percent = download?.totalBytes
      ? Math.min(100, Math.floor((download.completedBytes / download.totalBytes) * 100))
      : 0
    const progressLabel = download?.totalBytes
      ? percent === 100
        ? t('Verifying download…')
        : t('Downloading {{percent}}%', { percent })
      : t('Preparing download…')
    return (
      <>
        {downloading && !inline && (
          <div
            data-case-download-status="true"
            className="absolute inset-x-0 bottom-0 z-20 flex items-center justify-between gap-2 border-t border-border bg-background/95 pr-3 text-xs shadow-sm sm:pr-4"
          >
            <div className="relative flex h-[35px] min-w-0 flex-1 items-center overflow-hidden px-3 sm:px-4">
              <div
                role="progressbar"
                aria-label={t('Example download progress')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={download?.totalBytes ? percent : undefined}
                aria-valuetext={progressLabel}
                className="pointer-events-none absolute inset-0"
              >
                <span
                  style={{ transform: `scaleX(${percent / 100})` }}
                  className="block h-full w-full origin-left bg-primary/25 transition-transform duration-150 ease-linear motion-reduce:transition-none"
                />
              </div>
              <span role="status" className="relative tabular-nums text-text-100">
                {operation?.state === 'cancelling' ? t('Cancelling…') : progressLabel}
              </span>
            </div>
            <Button
              size="sm"
              variant="ghost"
              className="text-status-warning-foreground hover:bg-status-warning-surface hover:text-status-warning-foreground dark:text-status-warning-dark-foreground dark:hover:bg-status-warning-dark-surface dark:hover:text-status-warning-dark-foreground"
              disabled={operation?.state === 'cancelling'}
              onClick={() => void cancelDownload()}
            >
              {t('Cancel')}
            </Button>
          </div>
        )}
        {(downloadFailed || (downloading && cancelFailed)) && (
          <div
            className={
              inline
                ? 'mt-2'
                : `absolute inset-0 z-10 overflow-auto bg-background/95 p-3 sm:p-4 ${downloading ? 'pb-14' : ''}`
            }
          >
            <Alert
              level="warning"
              variant="inline"
              role="alert"
              description={
                cancelFailed && downloading
                  ? t('Could not cancel download. Try again.')
                  : (downloadError ?? t('Could not download this example. Try again.'))
              }
              actions={{
                primary: downloadFailed
                  ? {
                      label: t('Try again'),
                      disabled: Boolean(pending) || operationActive,
                      onClick: () => void importExample(item)
                    }
                  : undefined
              }}
            />
          </div>
        )}
      </>
    )
  }

  const renderCards = (cases: UseCase[]): React.JSX.Element[] =>
    cases.map((item) => {
      return (
        <article
          key={item.slug}
          data-case-slug={item.slug}
          aria-label={item.title}
          onMouseEnter={() => introductions.schedulePrefetch(item)}
          onMouseLeave={() => introductions.cancelPrefetch()}
          onFocusCapture={() => introductions.schedulePrefetch(item)}
          onBlurCapture={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) introductions.cancelPrefetch()
          }}
          className="group relative min-w-0 overflow-hidden rounded-xl border border-border bg-bg-000 transition-[box-shadow,border-color] duration-300 ease-out hover:border-primary/25 hover:shadow-card-opaque focus-within:border-primary/40 focus-within:shadow-card-opaque motion-reduce:transition-none"
        >
          <button
            type="button"
            aria-label={item.title}
            onClick={(event) => setBrowser({ slug: item.slug, opener: event.currentTarget })}
            className="absolute inset-0 z-10 cursor-pointer rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
          {/* Home covers stay compact so the gallery balances with the project lists above. */}
          <div
            className={`relative aspect-[16/9] w-full overflow-hidden bg-bg-100 ${variant === 'marketplace' ? 'max-h-50' : 'max-h-40'}`}
          >
            <div className="absolute inset-0 transition-transform duration-300 ease-out group-hover:scale-[1.025] group-focus-within:scale-[1.025] motion-reduce:transform-none motion-reduce:transition-none">
              <UseCaseCover key={item.imageUrl} src={item.imageUrl} />
            </div>
            {renderDownloadStatus(item)}
          </div>
          {/* Keep padding outside the clamped text so a third line cannot bleed into it. */}
          <div className="h-16 px-3 py-3 sm:px-4">
            <h3
              title={item.title}
              className="line-clamp-2 font-medium text-sm leading-5 text-text-000 [overflow-wrap:anywhere] sm:text-base sm:leading-5"
            >
              {item.title}
            </h3>
          </div>
        </article>
      )
    })

  const setSource = useTeamCaseStore((state) => state.setSource)
  const teamItems = useTeamCaseStore((state) => state.items)
  const teamDetailById = useTeamCaseStore((state) => state.detailById)
  const teamDetailLoadingId = useTeamCaseStore((state) => state.detailLoadingId)
  const teamDetailError = useTeamCaseStore((state) => state.detailError)
  const teamDownload = useTeamCaseStore((state) => state.download)
  const teamDownloadError = useTeamCaseStore((state) => state.downloadError)
  const loadTeamCaseDetail = useTeamCaseStore((state) => state.loadCaseDetail)
  const importTeamCase = useTeamCaseStore((state) => state.importCase)
  const cancelTeamCaseImport = useTeamCaseStore((state) => state.cancelImport)
  const dismissTeamDownloadError = useTeamCaseStore((state) => state.dismissDownloadError)
  const teamOpenerRef = useRef<HTMLElement | null>(null)
  const openSettingsToPanel = useSettingsStore((state) => state.openSettingsToPanel)
  useTeamCaseConnectionSync(active && teamCasesEnabled)

  const importDisabled = !sessionPackageImportAvailable()
  const selected = items?.find((item) => item.slug === browser?.slug)
  const selectedTeamCaseDetail = selectedTeamCaseId
    ? (teamDetailById[selectedTeamCaseId] ?? null)
    : null
  const selectedTeamCaseItem = selectedTeamCaseId
    ? (teamItems.find((item) => item.id === selectedTeamCaseId) ?? selectedTeamCaseDetail ?? null)
    : null
  const inlineDetails = variant === 'marketplace' && compact
  const showOfficialDetailsPage =
    inlineDetails && source === 'official' && Boolean(browser && selected)
  const showTeamDetailsPage =
    teamCasesEnabled && inlineDetails && source === 'team' && Boolean(selectedTeamCaseId)
  const handleLoadTeamCaseDetail = useCallback(
    (caseId: string) => {
      void loadTeamCaseDetail(caseId)
    },
    [loadTeamCaseDetail]
  )
  const restoreTeamOpenerFocus = useCallback((): void => {
    const opener = teamOpenerRef.current
    teamOpenerRef.current = null
    if (opener?.isConnected) opener.focus({ preventScroll: true })
  }, [])
  const handleChangeSource = (next: UseCaseSourceKind): void => {
    setSource(next)
    if (next === 'official') setSelectedTeamCase(null)
  }
  const handleOpenTeamDetails = useCallback(
    (caseId: string, opener?: HTMLElement | null): void => {
      teamOpenerRef.current =
        opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
      setSelectedTeamCase({
        id: caseId,
        epoch: useTeamCaseStore.getState().epoch
      })
      void loadTeamCaseDetail(caseId)
    },
    [loadTeamCaseDetail, setSelectedTeamCase]
  )
  useEffect(() => {
    if ((!teamCaseId && !teamSource) || !active || !teamCasesEnabled) return
    const store = useTeamCaseStore.getState()
    store.syncTeamConnection(useSettingsStore.getState().team)
    setSource('team')
    void useTeamCaseStore.getState().loadCases()
    if (teamCaseId) {
      void loadTeamCaseDetail(teamCaseId)
    }
    onTeamCaseIdConsumed?.()
  }, [
    active,
    loadTeamCaseDetail,
    onTeamCaseIdConsumed,
    setSource,
    teamCaseId,
    teamCasesEnabled,
    teamSource
  ])
  const handleImportTeamCase = useCallback(
    (caseId: string): void => {
      void importTeamCase(caseId)
    },
    [importTeamCase]
  )
  const handleCancelTeamCaseImport = useCallback(
    (caseId: string): void => {
      void cancelTeamCaseImport(caseId)
    },
    [cancelTeamCaseImport]
  )
  const handleBackFromTeamDetails = useCallback((): void => {
    setSelectedTeamCase(null)
    requestAnimationFrame(() => {
      restoreTeamOpenerFocus()
    })
  }, [restoreTeamOpenerFocus, setSelectedTeamCase])
  const handleCloseTeamDialog = useCallback((): void => {
    setSelectedTeamCase(null)
    requestAnimationFrame(() => {
      if (!usePackageOperationStore.getState().open) {
        restoreTeamOpenerFocus()
      } else {
        teamOpenerRef.current = null
      }
    })
  }, [restoreTeamOpenerFocus, setSelectedTeamCase])
  const handleOpenDialogTeamSettings = useCallback((): void => {
    teamOpenerRef.current = null
    setSelectedTeamCase(null)
    openSettingsToPanel('team')
  }, [openSettingsToPanel, setSelectedTeamCase])
  const handleOpenInlineTeamSettings = useCallback((): void => {
    openSettingsToPanel('team')
  }, [openSettingsToPanel])

  if (!teamCasesEnabled && !items?.length && variant === 'home') {
    return null
  }

  return (
    <>
      {variant === 'marketplace' ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div
            className={
              showOfficialDetailsPage || showTeamDetailsPage
                ? 'hidden'
                : 'flex min-h-0 flex-1 flex-col'
            }
          >
            <UseCaseGalleryList
              items={items ?? []}
              catalogStatus={catalogStatus}
              renderCards={renderCards}
              refreshing={refreshing}
              refreshCompletion={refreshCompletion}
              onResetRefreshCompletion={() => setRefreshCompletion(null)}
              onRefresh={() => void refreshCatalog()}
              source={source}
              onChangeSource={teamCasesEnabled ? handleChangeSource : undefined}
              onOpenTeamCase={handleOpenTeamDetails}
              initialState={initialListState}
              onFiltersChange={updateListFilters}
              onOpenMarketplace={
                compact
                  ? (snapshot) => {
                      setSelectedTeamCase(null)
                      useNavigationStore.getState().openMarketplace('user', snapshot)
                    }
                  : undefined
              }
            />
          </div>
          {showOfficialDetailsPage && browser && selected && (
            <UseCaseDetailsPage
              item={selected}
              introductions={introductions}
              onBack={() => {
                const opener = browser.opener
                setBrowser(null)
                requestAnimationFrame(() => {
                  if (opener.isConnected) opener.focus({ preventScroll: true })
                })
              }}
              renderImport={renderImport}
              renderDownloadStatus={(item) => renderDownloadStatus(item, true)}
            />
          )}
          {showTeamDetailsPage && selectedTeamCaseId && (
            <TeamCaseDetailsPage
              caseId={selectedTeamCaseId}
              item={selectedTeamCaseItem}
              detail={selectedTeamCaseDetail}
              detailLoading={teamDetailLoadingId === selectedTeamCaseId}
              detailError={
                teamDetailError?.caseId === selectedTeamCaseId ? teamDetailError.errorCode : null
              }
              download={teamDownload}
              downloadError={
                teamDownloadError?.caseId === selectedTeamCaseId
                  ? teamDownloadError.errorCode
                  : null
              }
              importBusy={Boolean(teamDownload && teamDownload.caseId !== selectedTeamCaseId)}
              importDisabled={importDisabled}
              onBack={handleBackFromTeamDetails}
              onLoadDetail={handleLoadTeamCaseDetail}
              onImport={handleImportTeamCase}
              onCancelImport={handleCancelTeamCaseImport}
              onDismissDownloadError={dismissTeamDownloadError}
              onOpenTeamSettings={canOpenTeamSettings ? handleOpenInlineTeamSettings : undefined}
            />
          )}
        </div>
      ) : (
        <section
          ref={sectionRef}
          aria-labelledby={headingId}
          data-home-gallery-has-more={source === 'official' && homeHasMore ? 'true' : 'false'}
          className="mt-7 -mx-3 overflow-visible px-3 sm:mt-8 [&_button:enabled]:cursor-pointer"
        >
          <div className="sticky top-0 z-20 -mx-3 mb-3 flex items-center justify-between gap-4 bg-bg-10 px-3 py-2">
            <h2 id={headingId} className="text-base font-medium text-text-000">
              <button
                type="button"
                onClick={openMarketplace}
                className="inline-flex cursor-pointer items-center gap-1 rounded-sm transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <GalleryHorizontalEnd className="size-4 text-text-100" aria-hidden="true" />
                {t('Use Cases')}
              </button>
            </h2>
            <div className="flex items-center gap-2">
              {teamCasesEnabled ? (
                <UseCaseSourceToggle compact source={source} onChange={handleChangeSource} />
              ) : null}
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('Browse all examples')}
                title={t('Browse all examples')}
                onClick={openMarketplace}
              >
                <ArrowUpRight className="size-4" aria-hidden="true" />
              </Button>
            </div>
          </div>
          {source === 'team' ? (
            <TeamCaseSectionContent
              variant="home"
              importDisabled={importDisabled}
              onOpenDetails={handleOpenTeamDetails}
            />
          ) : (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3">
                {renderCards(visible)}
              </div>
              {homeHasMore ? <div ref={setSentinel} className="h-px" aria-hidden="true" /> : null}
            </>
          )}
        </section>
      )}
      {!inlineDetails && source === 'official' && browser && selected && (
        <UseCaseDetailsDialog
          key={`${selected.slug}:${selected.sha256}`}
          item={selected}
          introductions={introductions}
          opener={browser.opener}
          onClose={() => setBrowser(null)}
          onOpenMarketplace={variant === 'home' ? openMarketplace : undefined}
          renderImport={renderImport}
          renderDownloadStatus={(item) => renderDownloadStatus(item, true)}
        />
      )}
      {teamCasesEnabled &&
        !inlineDetails &&
        source === 'team' &&
        selectedTeamCaseId &&
        (selectedTeamCaseItem ||
          teamDetailLoadingId === selectedTeamCaseId ||
          teamDetailError?.caseId === selectedTeamCaseId) && (
          <TeamCaseDetailsDialog
            open
            onOpenChange={(open) => {
              if (!open) handleCloseTeamDialog()
            }}
            caseId={selectedTeamCaseId}
            item={selectedTeamCaseItem}
            detail={selectedTeamCaseDetail}
            detailLoading={teamDetailLoadingId === selectedTeamCaseId}
            detailError={
              teamDetailError?.caseId === selectedTeamCaseId ? teamDetailError.errorCode : null
            }
            download={teamDownload}
            downloadError={
              teamDownloadError?.caseId === selectedTeamCaseId ? teamDownloadError.errorCode : null
            }
            importBusy={Boolean(teamDownload && teamDownload.caseId !== selectedTeamCaseId)}
            importDisabled={importDisabled}
            onRestoreFocus={restoreTeamOpenerFocus}
            onRetryDetail={() => {
              void loadTeamCaseDetail(selectedTeamCaseId)
            }}
            onImport={(id) => {
              void importTeamCase(id, () => {
                teamOpenerRef.current = null
                setSelectedTeamCase(null)
              })
            }}
            onCancelImport={(id) => {
              void cancelTeamCaseImport(id)
            }}
            onDismissDownloadError={dismissTeamDownloadError}
            onOpenTeamSettings={canOpenTeamSettings ? handleOpenDialogTeamSettings : undefined}
          />
        )}
    </>
  )
}
