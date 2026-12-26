/* Hallmark · component: async package operation · genre: modern-minimal · theme: project tokens
 * structure: result-led package ledger · states: loading · warning · error · success
 * contrast: pass · pre-emit critique: P5 H5 E5 S5 R5 V5
 */
import { PackageRecovery } from './PackageRecovery'
import { Alert } from '@/components/ui/alert'
import type { ToolActivity } from '@/stores/session-store-contract'
import { cn } from '@/lib/utils'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { AnnotationPort } from './annotations/annotation-port'
import { TextAnnotationSurface } from './annotations/TextAnnotationSurface'
import { WorkspaceActivityIcon } from './WorkspaceActivityIcon'
import { WorkspaceCollapsiblePanel } from './WorkspaceCollapsiblePanel'
import type { ToolExecutionPhase } from './tool-execution-phase'
import {
  getManagePackagesFallbackText,
  parseManagePackagesResult
} from './workspace-tool-activity-details'

type WorkspaceManagePackagesActivityRowProps = {
  activity: ToolActivity
  phase: ToolExecutionPhase
  isExpanded: boolean
  onToggle: (activityId: string, nextExpanded: boolean) => void
  annotationPort?: AnnotationPort
  revealRequest?: Readonly<{ requestId: number; itemId: string; sectionId?: string }>
}

const ELAPSED_TICK_MS = 1_000

const managePackagesInput = (activity: ToolActivity): Record<string, unknown> | undefined => {
  if (
    !activity.rawInput ||
    typeof activity.rawInput !== 'object' ||
    Array.isArray(activity.rawInput)
  ) {
    return undefined
  }
  const input = activity.rawInput as Record<string, unknown>
  const args =
    input.arguments && typeof input.arguments === 'object' && !Array.isArray(input.arguments)
      ? (input.arguments as Record<string, unknown>)
      : input
  return args
}

const formatElapsed = (elapsedMs: number): string => {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1_000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return minutes > 0 ? `${minutes}:${seconds.toString().padStart(2, '0')}` : `${seconds}s`
}

type PackageDetail = {
  name: string
  identity: string
  change?: string
  version?: string
  source?: string
}

const normalizePackageIdentityPart = (value: string): string =>
  value.trim().normalize('NFKC').toLowerCase()

const boundedIdentityHash = (value: string): string => {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

const packageAnnotationSectionId = (
  detail: PackageDetail,
  scope: 'package' | 'related-package',
  field: 'identity' | 'version'
): string => {
  const normalizedName = normalizePackageIdentityPart(detail.name)
  const readableName = normalizedName.replace(/[^a-z0-9._-]+/gu, '_').slice(0, 24) || 'package'
  return `${scope}:${readableName}:${boundedIdentityHash(detail.identity)}:${field}`
}

const githubRepositoryFromSpec = (spec: string): string | undefined => {
  const repository = spec.trim().split('@', 1)[0]
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository) ? repository : undefined
}

const packageNameFromSpec = (spec: string, language: unknown): string => {
  const repository = language === 'r' ? githubRepositoryFromSpec(spec) : undefined
  if (repository) return repository.split('/').at(-1) ?? spec
  const unqualified = spec.trim().split('::').at(-1) ?? spec.trim()
  const name = unqualified.match(/^[A-Za-z0-9_.-]+/u)?.[0] ?? unqualified
  if (language !== 'r') return name
  if (name.toLowerCase().startsWith('r-')) return name.slice(2)
  if (name.toLowerCase().startsWith('bioconductor-')) {
    return name.slice('bioconductor-'.length)
  }
  return name
}

// A renderer-only projection for the long-running package tool. It deliberately derives everything
// from the existing activity so no progress chatter enters the tool result or Agent context.
const WorkspaceManagePackagesActivityRow = ({
  activity,
  phase,
  isExpanded,
  onToggle,
  annotationPort,
  revealRequest
}: WorkspaceManagePackagesActivityRowProps): React.JSX.Element => {
  const { t } = useTranslation()
  const [now, setNow] = useState(() => Date.now())
  const [dismissed, setDismissed] = useState<string>()
  const input = managePackagesInput(activity)
  const requestedPackages = Array.isArray(input?.packages)
    ? input.packages.filter((value): value is string => typeof value === 'string')
    : []
  const count = requestedPackages.length
  const isRemoving = input?.operation === 'uninstall'
  const isActive = phase === 'executing'
  const result = parseManagePackagesResult(activity)
  const fallback = result ? undefined : getManagePackagesFallbackText(activity)
  const legacy =
    result?.ok !== true &&
    result?.reason === undefined &&
    result?.installerStarted === undefined &&
    (result?.error ?? fallback) ===
      'Notebook processes using this environment could not be stopped.'
  const unconfirmed = phase === 'completed' && result?.ok !== true && result?.ok !== false
  const isFailed = phase === 'failed' || result?.ok === false || unconfirmed
  const checking = isActive && !isRemoving && result?.installerStarted === false
  const refusal = legacy
    ? 'kernel_cleanup_unverified'
    : result?.ok === false &&
        result.installerStarted === false &&
        result.needsRestart === false &&
        (result.reason === 'kernel_cleanup_unverified' ||
          result.reason === 'kernel_record_unreadable' ||
          result.reason === 'kernel_in_use')
      ? result.reason
      : undefined
  const target = result?.target as Record<string, unknown> | undefined
  const failureMessage = refusal
    ? null
    : typeof result?.error === 'string' && result.error.trim()
      ? result.error.trim()
      : fallback
  const needsRestart = result?.needsRestart === true
  const packageChanges = Array.isArray(result?.packageChanges)
    ? result.packageChanges.filter(
        (change): change is Record<string, unknown> =>
          typeof change === 'object' && change !== null && !Array.isArray(change)
      )
    : []
  const detailFromChange = (change: Record<string, unknown>): PackageDetail => {
    const name = typeof change.name === 'string' ? change.name : ''
    const source =
      change.source && typeof change.source === 'object' && !Array.isArray(change.source)
        ? (change.source as Record<string, unknown>)
        : undefined
    const sourceLabel =
      source?.type === 'github' && typeof source.repository === 'string'
        ? `${source.repository}${typeof source.ref === 'string' ? `@${source.ref}` : ''}`
        : source?.type === 'bioconductor'
          ? [t('Bioconductor'), typeof source.version === 'string' ? source.version : null]
              .filter(Boolean)
              .join(' ')
          : undefined
    const sourceIdentity =
      source?.type === 'github' && typeof source.repository === 'string'
        ? `github:${normalizePackageIdentityPart(source.repository)}@${typeof source.ref === 'string' ? source.ref.trim() : ''}`
        : source?.type === 'bioconductor'
          ? `bioconductor:${typeof source.version === 'string' ? source.version.trim() : ''}`
          : ''
    const beforeVersion =
      typeof change?.beforeVersion === 'string' ? change.beforeVersion.trim() : undefined
    const afterVersion =
      typeof change?.afterVersion === 'string' ? change.afterVersion.trim() : undefined
    const version =
      change?.change === 'updated' && beforeVersion && afterVersion
        ? `${beforeVersion} → ${afterVersion}`
        : isRemoving
          ? beforeVersion
          : afterVersion

    return {
      name,
      identity: `${normalizePackageIdentityPart(name)}\u0000${sourceIdentity}`,
      change: typeof change?.change === 'string' ? change.change : undefined,
      version: version || undefined,
      source: sourceLabel
    }
  }
  const requestedChanges = packageChanges.filter((change) => change.relationship === 'requested')
  const packageDetails: PackageDetail[] = requestedPackages.map((spec) => {
    const name = packageNameFromSpec(spec, input?.language)
    const repository = input?.language === 'r' ? githubRepositoryFromSpec(spec) : undefined
    const change = packageChanges.find((candidate) => {
      if (typeof candidate.name !== 'string') return false
      if (candidate.name.toLowerCase() === name.toLowerCase()) return true
      if (!repository || !candidate.source || typeof candidate.source !== 'object') return false
      const source = candidate.source as Record<string, unknown>
      return (
        source.type === 'github' &&
        typeof source.repository === 'string' &&
        source.repository.toLowerCase() === repository.toLowerCase()
      )
    })
    return change
      ? detailFromChange(change)
      : {
          name,
          identity: normalizePackageIdentityPart(name),
          version: refusal ? spec.match(/==([\w.+-]+)$/u)?.[1] : undefined
        }
  })
  for (const change of requestedChanges) {
    const detail = detailFromChange(change)
    if (
      detail.name &&
      !packageDetails.some(
        (candidate) => candidate.name.toLowerCase() === detail.name.toLowerCase()
      )
    ) {
      packageDetails.push(detail)
    }
  }
  const relatedPackageDetails = packageChanges
    .filter((change) => change.relationship !== 'requested' && change.change !== 'unchanged')
    .map(detailFromChange)
    .filter((detail) => detail.name)
  const languageLabel =
    input?.language === 'r' ? 'R' : input?.language === 'python' ? 'Python' : null
  const noInstallerNeeded =
    result?.ok === true &&
    !result.method &&
    packageChanges.length > 0 &&
    packageChanges.every((change) => change.change === 'unchanged')
  const installer =
    refusal || noInstallerNeeded || checking || (isFailed && !result?.method)
      ? null
      : typeof result?.method === 'string' && result.method.trim()
        ? result.method === 'biocmanager'
          ? t('Bioconductor')
          : result.method === 'github'
            ? 'GitHub'
            : result.method.trim()
        : input?.installer === 'biocmanager'
          ? t('Bioconductor')
          : input?.installer === 'github'
            ? 'GitHub'
            : input?.usePip === true
              ? 'pip'
              : 'conda'
  const environmentName =
    typeof result?.environmentName === 'string' && result.environmentName.trim()
      ? result.environmentName.trim()
      : typeof target?.environmentName === 'string'
        ? target.environmentName
        : typeof target?.label === 'string'
          ? target.label
          : null
  const elapsedUntil = isActive ? now : activity.updatedAt
  const showDetails = isActive || isExpanded
  const verificationFailed =
    result?.failureStage === 'verification' ||
    (result?.verification as { result?: string } | undefined)?.result === 'failure'
  const installerFailed =
    Array.isArray(result?.attempts) &&
    result.attempts.some((attempt) => attempt?.status === 'failed')
  const operationLabel = (): string => {
    if (refusal)
      return isRemoving ? t('Removal has not started') : t('Installation has not started')
    if (unconfirmed) return isRemoving ? t('Removal unconfirmed') : t('Installation unconfirmed')
    if (checking) return t('Checking environment…')
    if (isFailed) {
      if (verificationFailed) return t('Package verification failed')
      if (isRemoving) return t('Removal failed')
      return installerFailed ? t('Installer failed') : t('Installation failed')
    }
    return isRemoving
      ? isActive
        ? count > 0
          ? t('Removing {{count}} packages', {
              count,
              defaultValue_one: 'Removing {{count}} package'
            })
          : t('Removing packages')
        : count > 0
          ? t('Removed {{count}} packages', {
              count,
              defaultValue_one: 'Removed {{count}} package'
            })
          : t('Removed packages')
      : isActive
        ? count > 0
          ? t('Installing {{count}} packages', {
              count,
              defaultValue_one: 'Installing {{count}} package'
            })
          : t('Installing packages')
        : count > 0
          ? t('Installed {{count}} packages', {
              count,
              defaultValue_one: 'Installed {{count}} package'
            })
          : t('Installed packages')
  }
  const actionLabel = operationLabel()

  useEffect(() => {
    if (!isActive) return undefined
    const timer = setInterval(() => setNow(Date.now()), ELAPSED_TICK_MS)
    return () => clearInterval(timer)
  }, [isActive])

  const relatedChangesRef = useRef<HTMLDetailsElement>(null)
  useLayoutEffect(() => {
    if (
      revealRequest?.itemId === activity.id &&
      (revealRequest.sectionId === 'related-changes' ||
        revealRequest.sectionId?.startsWith('related-package:')) &&
      relatedChangesRef.current
    ) {
      relatedChangesRef.current.open = true
    }
  }, [activity.id, revealRequest])
  const annotateTerminalText = (children: React.ReactNode, sectionId: string): React.JSX.Element =>
    !isActive && annotationPort ? (
      <TextAnnotationSurface
        source={{
          kind: 'session-item',
          sessionId: annotationPort.sessionId,
          itemType: 'tool-activity',
          itemId: activity.id,
          sectionId
        }}
        activeAnnotations={annotationPort.activeAnnotations}
        onAdd={annotationPort.onAdd}
        onUpdateNote={annotationPort.onUpdateNote}
        onRemove={annotationPort.onRemove}
        onError={annotationPort.onError}
      >
        {children}
      </TextAnnotationSurface>
    ) : (
      <>{children}</>
    )

  return (
    <div
      className="rounded-lg px-1.5 pb-2 pt-1"
      data-testid="manage-packages-progress"
      role="status"
      aria-live="polite"
    >
      <button
        type="button"
        className="flex min-h-[44px] w-full items-start gap-2 rounded-md py-2 text-[13px] hover:bg-bg-100 md:min-h-0"
        aria-expanded={showDetails}
        disabled={isActive}
        onClick={() => onToggle(activity.id, !isExpanded)}
      >
        <span
          className={cn(
            'mt-0.5 inline-flex shrink-0',
            isActive
              ? 'text-status-info-foreground dark:text-status-info-dark-foreground'
              : isFailed
                ? 'text-status-failure-foreground dark:text-status-failure-dark-foreground'
                : needsRestart
                  ? 'text-status-warning-foreground dark:text-status-warning-dark-foreground'
                  : 'text-status-success-foreground dark:text-status-success-dark-foreground'
          )}
        >
          <WorkspaceActivityIcon activity={activity} phase={isFailed ? 'failed' : phase} />
        </span>
        <span className="min-w-0 flex-1 text-left">
          <span className="block font-medium leading-5 text-text-000">{actionLabel}</span>
          <span className="mt-0.5 block text-[12px] leading-4 text-text-100">
            {[languageLabel, environmentName, installer].filter(Boolean).join(' · ')}
          </span>
        </span>
        <span className="shrink-0 tabular-nums text-[12px] text-text-100" aria-hidden="true">
          {formatElapsed(elapsedUntil - activity.createdAt)}
        </span>
        <span
          aria-hidden="true"
          className={cn(
            'mt-0.5 inline-block text-text-100 transition-transform duration-150 motion-reduce:transition-none',
            showDetails ? 'rotate-90' : undefined
          )}
        >
          ›
        </span>
      </button>
      {refusal && dismissed !== refusal && (
        <Alert
          level="warning"
          onDismiss={() => setDismissed(refusal)}
          description={
            refusal === 'kernel_record_unreadable'
              ? t('The kernel record could not be read.')
              : refusal === 'kernel_in_use'
                ? t('A task is using this environment. Check again when it finishes.')
                : t('Could not verify whether the kernel released this environment.')
          }
        >
          <PackageRecovery
            key={JSON.stringify([activity.id, refusal, target, input])}
            reason={refusal}
            input={input}
            target={target}
          />
        </Alert>
      )}
      <WorkspaceCollapsiblePanel isOpen={showDetails && packageDetails.length > 0}>
        <div className="ml-[26px] border-y border-border-200" data-testid="manage-packages-details">
          <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 border-b border-border-200 px-2.5 py-1.5 text-[11px] font-medium text-text-200 sm:grid-cols-[minmax(0,1fr)_minmax(76px,auto)_minmax(88px,auto)]">
            <span>{t('Package')}</span>
            <span className="hidden sm:block">{t('Status')}</span>
            <span className="text-right">{t('Version')}</span>
          </div>
          <div className="divide-y divide-border-200">
            {packageDetails.map((detail, index) => {
              const changeLabel =
                refusal || unconfirmed
                  ? actionLabel
                  : checking
                    ? t('Checking…')
                    : isActive
                      ? isRemoving
                        ? t('Removing…')
                        : t('Installing…')
                      : detail.change === 'updated'
                        ? t('Updated')
                        : detail.change === 'removed'
                          ? t('Removed')
                          : detail.change === 'unchanged'
                            ? t('Unchanged')
                            : detail.change === 'installed'
                              ? t('Installed')
                              : isFailed
                                ? t('Failed')
                                : t('Installed')

              return (
                <div
                  key={`${detail.name}-${index}`}
                  className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2.5 py-2 text-[12px] sm:grid-cols-[minmax(0,1fr)_minmax(76px,auto)_minmax(88px,auto)]"
                  data-testid="manage-packages-package-row"
                >
                  <div className="min-w-0" title={detail.name}>
                    {annotateTerminalText(
                      <span className="block min-w-0">
                        <span className="block truncate font-medium text-text-000">
                          {detail.name}
                        </span>
                        {detail.source ? (
                          <span className="block truncate text-[11px] text-text-200">
                            {detail.source}
                          </span>
                        ) : null}
                      </span>,
                      packageAnnotationSectionId(detail, 'package', 'identity')
                    )}
                    <span
                      className={cn(
                        'mt-0.5 block text-[11px] sm:hidden',
                        isActive
                          ? 'text-status-info-foreground dark:text-status-info-dark-foreground'
                          : isFailed
                            ? 'text-status-failure-foreground dark:text-status-failure-dark-foreground'
                            : needsRestart
                              ? 'text-status-warning-foreground dark:text-status-warning-dark-foreground'
                              : 'text-status-success-foreground dark:text-status-success-dark-foreground'
                      )}
                      data-testid="manage-packages-package-status-mobile"
                    >
                      {changeLabel}
                    </span>
                  </div>
                  <span
                    className={cn(
                      'hidden sm:block',
                      isActive
                        ? 'text-status-info-foreground dark:text-status-info-dark-foreground'
                        : isFailed
                          ? 'text-status-failure-foreground dark:text-status-failure-dark-foreground'
                          : needsRestart
                            ? 'text-status-warning-foreground dark:text-status-warning-dark-foreground'
                            : 'text-status-success-foreground dark:text-status-success-dark-foreground'
                    )}
                    data-testid="manage-packages-package-status"
                  >
                    {changeLabel}
                  </span>
                  {annotateTerminalText(
                    <span
                      className="block truncate text-right font-mono tabular-nums text-text-100"
                      data-testid="manage-packages-package-version"
                    >
                      {detail.version ?? '—'}
                    </span>,
                    packageAnnotationSectionId(detail, 'package', 'version')
                  )}
                </div>
              )
            })}
          </div>
        </div>
      </WorkspaceCollapsiblePanel>
      {showDetails && relatedPackageDetails.length > 0 ? (
        <details
          ref={relatedChangesRef}
          className="group ml-[26px] border-b border-border-200 text-[12px]"
        >
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 py-2 text-text-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 [&::-webkit-details-marker]:hidden">
            <span className="inline-flex items-center gap-1.5 font-medium text-text-000">
              <span
                aria-hidden="true"
                className="inline-block transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
              >
                ›
              </span>
              {t('Related changes')}
            </span>
            <span className="tabular-nums">{relatedPackageDetails.length}</span>
          </summary>
          <div className="divide-y divide-border-200 border-t border-border-200">
            {relatedPackageDetails.map((detail, index) => (
              <div
                key={`${detail.name}-${index}`}
                className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2.5 py-2 sm:grid-cols-[minmax(0,1fr)_minmax(76px,auto)_minmax(88px,auto)]"
                data-testid="manage-packages-related-row"
              >
                {annotateTerminalText(
                  <span className="block min-w-0 truncate font-medium text-text-000">
                    {detail.name}
                  </span>,
                  packageAnnotationSectionId(detail, 'related-package', 'identity')
                )}
                <span
                  className="hidden text-text-100 sm:block"
                  data-testid="manage-packages-related-status"
                >
                  {detail.change === 'updated'
                    ? t('Updated')
                    : detail.change === 'removed'
                      ? t('Removed')
                      : t('Installed')}
                </span>
                {annotateTerminalText(
                  <span className="block truncate text-right font-mono tabular-nums text-text-100">
                    {detail.version ?? '—'}
                  </span>,
                  packageAnnotationSectionId(detail, 'related-package', 'version')
                )}
              </div>
            ))}
          </div>
        </details>
      ) : null}
      {showDetails ? (
        <div className="ml-[26px] mt-2">
          {isActive ? (
            <>
              <div className="flex items-center justify-between gap-3 text-[11px] text-text-100">
                <span>{t('This can take several minutes')}</span>
                <span className="shrink-0 text-status-info-foreground dark:text-status-info-dark-foreground">
                  {checking ? t('Checking…') : isRemoving ? t('Removing…') : t('Installing…')}
                </span>
              </div>
              <div
                className="mt-1.5 h-0.5 overflow-hidden rounded-full bg-border-200"
                aria-hidden="true"
              >
                <div className="install-progress-indeterminate h-full w-1/3 rounded-full bg-status-info-foreground motion-reduce:animate-none dark:bg-status-info-dark-foreground" />
              </div>
            </>
          ) : isFailed && !refusal ? (
            annotateTerminalText(
              <p
                className="line-clamp-2 break-words text-[12px] text-status-failure-foreground dark:text-status-failure-dark-foreground"
                title={failureMessage ?? undefined}
              >
                {failureMessage ?? t('Failed')}
              </p>,
              'failure'
            )
          ) : needsRestart ? (
            <p className="text-[12px] text-status-warning-foreground dark:text-status-warning-dark-foreground">
              {isRemoving
                ? t('Removed R packages need a kernel restart to unload.')
                : t('Installed R packages need a kernel restart to load.')}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export { WorkspaceManagePackagesActivityRow }
