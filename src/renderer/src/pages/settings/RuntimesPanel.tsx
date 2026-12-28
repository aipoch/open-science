import { HostPathButton } from '@/components/HostPathButton'
import { isLocalWebSurface, isRemoteWebSurface } from '@/lib/session-package-capabilities'
import { Alert } from '@/components/ui/alert'
/* Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V5 */
/* Hallmark · macrostructure: Workbench · genre: modern-minimal · tone: technical/austere
 * theme: existing Open-Science Settings tokens · enrichment: none · motion: existing controls only
 */
import * as AlertDialog from '@/components/ui/alert-dialog'
import * as Dialog from '@/components/ui/dialog'
import {
  CheckCircle2,
  FolderInput,
  LoaderCircle,
  Package,
  RefreshCw,
  Search,
  Upload,
  X
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  dialogBodyClassName,
  dialogCancelButtonClassName,
  dialogCloseButtonClassName,
  dialogDescriptionClassName,
  dialogFooterClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import { Input } from '@/components/ui/input'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useRetainedDialogValue } from '@/components/ui/use-retained-dialog-value'
import { useDateTimeFormat } from '@/hooks/useDateTimeFormat'
import { cn } from '@/lib/utils'
import { useNotebookEnvStore } from '@/stores/notebook-env-store'
import { useRuntimeSettingsStore } from '@/stores/runtime-settings-store'
import { type DiscoveredInterpreter, type EnvPackage } from '@aipoch/environment/contracts'
import type { ImportArtifactEnvironmentLockResult } from '../../../../shared/artifact-reproducibility'
import { fileToBase64 } from '../workspace/browser-artifact-download'
import type { NotebookLanguage } from '../../../../shared/notebook-language-contract'
import { isEnvEnabled, type RuntimeUsage } from '../../../../shared/notebook-runtime'
import type { Wsl2BashPreviewStatus } from '../../../../shared/wsl-setup'
import { provisionProgressText } from '../workspace/provision-progress-text'
import { PythonIcon, RIcon } from '@/components/language-icons'
import { NotebookNetworkProtectionBanner } from './NotebookNetworkProtectionBanner'
import { NotebookRecoveryNotice } from './NotebookRecoveryNotice'
import { envReadyLine, managedLine, providerType } from './runtimes-panel-view'
import {
  getSettingsSearchKeyShortcuts,
  useSettingsSearchShortcut
} from './settings-search-shortcut'
import { SettingsRow, SettingsSection, SettingsToggle } from './SettingsLayout'
import { useNotebookNetworkStatus } from './use-notebook-network-status'
import { WslLocalShellSection } from './WslLocalShellSection'

// v4 Runtime Registry write surface: one CARD per discovered interpreter per language. Each card can
// be enabled/disabled (the agent only ever sees enabled envs); external envs additionally expose a
// separate, high-risk "allow package install" opt-in. A separate section drives the app-managed
// acquisition/download flow, and "Add interpreter…" registers the user's own interpreter into the
// discovery catalog. Effective enable/auth state loads from the PERSISTED per-language enablement
// (runtime.getEnablement), then refreshes from each setter's returned enablement.

// Native disabled controls cannot receive keyboard focus. Keep their disabled semantics and
// expose the explanation on a focusable wrapper that also receives their pointer events.
function RuntimeDisabledHint({
  reason,
  label,
  className,
  children
}: {
  reason?: string
  label: string
  className?: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            className={cn(
              'inline-flex min-w-0',
              reason &&
                'cursor-not-allowed rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring [&>*]:pointer-events-none',
              className
            )}
            role={reason ? 'group' : undefined}
            aria-label={reason ? label : undefined}
            aria-disabled={reason ? true : undefined}
            tabIndex={reason ? 0 : undefined}
          >
            {children}
          </span>
        </TooltipTrigger>
        {reason ? <TooltipContent>{reason}</TooltipContent> : null}
      </Tooltip>
    </TooltipProvider>
  )
}

const LANGUAGES: ReadonlyArray<{ id: NotebookLanguage; label: string; icon: React.JSX.Element }> = [
  { id: 'python', label: 'Python', icon: <PythonIcon /> },
  { id: 'r', label: 'R', icon: <RIcon /> }
]

const DEFAULT_ENV_BY_LANGUAGE: Record<NotebookLanguage, string> = {
  python: 'default-python',
  r: 'default-r'
}

const isDefaultManagedRuntime = (language: NotebookLanguage, env: DiscoveredInterpreter): boolean =>
  env.provenance === 'app-managed' && env.condaEnv === DEFAULT_ENV_BY_LANGUAGE[language]

type ManagedRepairRequest = {
  language: NotebookLanguage
  runtimeIdentity: string
  label: string
  action: 'reinstall' | 'reset'
}

type ManagedOperationView = {
  preparing: boolean
  finishing: boolean
  progress: number
  message?: string
  error?: string
}

type RuntimesPanelProps = {
  showLocalShell?: boolean
  headingAs?: 'h2' | 'h3'
  title: string
  description: React.ReactNode
  onOpenNetworkProtection?: () => void
}

const RuntimesPanel = ({
  showLocalShell = true,
  title,
  headingAs,
  description,
  onOpenNetworkProtection
}: RuntimesPanelProps): React.JSX.Element => {
  const { t } = useTranslation()
  const formatDate = useDateTimeFormat()
  const envs = useRuntimeSettingsStore((state) => state.envs)
  const enablement = useRuntimeSettingsStore((state) => state.enablement)
  const agentEnvironmentCreationEnabled = useRuntimeSettingsStore(
    (state) => state.agentEnvironmentCreationEnabled
  )
  const loaded = useRuntimeSettingsStore((state) => state.loaded)
  const checkedAt = useRuntimeSettingsStore((state) => state.checkedAt)
  const networkStatus = useNotebookNetworkStatus(
    window.api.platform === 'win32' || Boolean(onOpenNetworkProtection),
    checkedAt
  )
  const busy = useRuntimeSettingsStore((state) => state.busy)
  const error = useRuntimeSettingsStore((state) => state.error)
  const packageCounts = useRuntimeSettingsStore((state) => state.packageCounts)
  const loadRuntimeSettings = useRuntimeSettingsStore((state) => state.load)
  const recheckRuntimeSettings = useRuntimeSettingsStore((state) => state.recheck)
  const setBusy = useRuntimeSettingsStore((state) => state.setBusy)
  const setError = useRuntimeSettingsStore((state) => state.setError)
  const setEnablement = useRuntimeSettingsStore((state) => state.setEnablement)
  const setAgentEnvironmentCreationEnabled = useRuntimeSettingsStore(
    (state) => state.setAgentEnvironmentCreationEnabled
  )
  const updatePackageCount = useRuntimeSettingsStore((state) => state.updatePackageCount)
  const [runtimeAccessMessage, setRuntimeAccessMessage] = useState<Record<string, string>>({})
  const setSandboxAccess = async (
    env: DiscoveredInterpreter,
    authorized: boolean
  ): Promise<void> => {
    setBusy(true)
    setError(null)
    setRuntimeAccessMessage((current) => ({ ...current, [env.envId]: '' }))
    try {
      const result = await window.api.runtime.setSandboxAccess('r', env.envId, authorized)
      if (!result.cancelled)
        setRuntimeAccessMessage((current) => ({
          ...current,
          [env.envId]: authorized ? t('R access verified') : t('R access removed')
        }))
    } catch (error) {
      const detail = error instanceof Error ? error.message : t('Could not update R access.')
      setError(
        authorized
          ? `${t('R access was not verified. Permission may already be granted. Use Remove R access to revoke it.')} ${detail}`
          : detail
      )
    } finally {
      if (!authorized) {
        try {
          setEnablement('r', await window.api.runtime.getEnablement('r'))
        } catch {
          setError(t('Could not re-check runtimes.'))
        }
      }
      setBusy(false)
    }
  }
  const [managedOperations, setManagedOperations] = useState<
    Partial<Record<NotebookLanguage, boolean>>
  >({})
  const [importingEnvironmentLock, setImportingEnvironmentLock] = useState(false)
  const environmentLockFileInputRef = useRef<HTMLInputElement>(null)
  const [environmentLockImportResult, setEnvironmentLockImportResult] =
    useState<ImportArtifactEnvironmentLockResult>()
  // Set while confirming a disable that would affect live sessions (WS11): the runtime being disabled
  // plus its current usage, so the dialog can warn before revoking.
  const [disableImpact, setDisableImpact] = useState<{
    language: NotebookLanguage
    env: DiscoveredInterpreter
    usage: RuntimeUsage
  } | null>(null)
  const dialogDisableImpact = useRetainedDialogValue(disableImpact)
  const [managedRepair, setManagedRepair] = useState<ManagedRepairRequest | null>(null)
  const dialogManagedRepair = useRetainedDialogValue(managedRepair)
  // The env whose installed-packages dialog is open (null = closed).
  const [packagesEnv, setPackagesEnv] = useState<DiscoveredInterpreter | null>(null)
  const dialogPackagesEnv = useRetainedDialogValue(packagesEnv)
  // Dialog content: the fetched list, or a load error with a Retry affordance. retryNonce re-runs
  // the fetch effect without closing/reopening the dialog.
  const [packages, setPackages] = useState<EnvPackage[] | null>(null)
  const [packagesError, setPackagesError] = useState<string | null>(null)
  const [packagesRetryNonce, setPackagesRetryNonce] = useState(0)
  const [installLibraries, setInstallLibraries] = useState<Record<string, string>>({})
  const [wsl2Preview, setWsl2Preview] = useState<{
    available: boolean
    development: boolean
    needsPowerShellRecovery: boolean
    reason: Wsl2BashPreviewStatus['reason']
  }>()

  useEffect(() => {
    let cancelled = false
    if (!showLocalShell || window.api.platform !== 'win32') return
    void Promise.all([
      window.api.settings
        .getWsl2BashPreviewStatus()
        .catch((): Wsl2BashPreviewStatus => ({ available: false, reason: 'not-initialized' })),
      window.api.settings.getLocalShellRuntimePreference().catch(() => undefined)
    ]).then(([status, preference]) => {
      if (!cancelled) {
        setWsl2Preview({
          available: status.available,
          development: status.development === true,
          needsPowerShellRecovery: !status.available && preference === 'wsl2-bash',
          reason: status.reason
        })
      }
    })
    return () => {
      cancelled = true
    }
  }, [showLocalShell])
  const [packagesFilter, setPackagesFilter] = useState('')
  const packagesFilterRef = useRef<HTMLInputElement>(null)
  useSettingsSearchShortcut(packagesFilterRef, packagesEnv !== null)
  const initEnv = useNotebookEnvStore((state) => state.init)
  const provisionEnv = useNotebookEnvStore((state) => state.provision)
  const cancelEnv = useNotebookEnvStore((state) => state.cancel)
  const resetEnv = useNotebookEnvStore((state) => state.reset)
  const envStatus = useNotebookEnvStore((state) => state.status)
  const recovery = envStatus.recovery
  const blockedLabel = (language: NotebookLanguage): string =>
    (language === 'python' ? envStatus.pythonRepairRequired : envStatus.rRepairRequired)
      ? t('Runtime repair required')
      : t('Runtime recovery blocked')
  const [rechecking, setRechecking] = useState(false)
  const statusError = useNotebookEnvStore((state) => state.statusError)
  // Per-language provisioning state: python and R each track their own progress/preparing/error, so
  // requesting one never makes the other's card look cancelled (the provisioner serializes the runs).
  const byLang = useNotebookEnvStore((state) => state.byLang)

  const languageOperationActive = (language: NotebookLanguage): boolean =>
    managedOperations[language] === true || byLang[language]?.preparing === true

  useEffect(() => {
    void initEnv()
  }, [initEnv])

  useEffect(() => {
    const remove = useRuntimeSettingsStore.getState().listen()
    void loadRuntimeSettings().catch(() => undefined)
    return remove
  }, [loadRuntimeSettings])

  // Fetches the open dialog's package list; re-runs on Retry via packagesRetryNonce. A successful
  // fetch also refreshes the card's count badge (the dialog shows the same truth). The loading/error
  // reset happens in the open/retry click handlers, not synchronously here (react-hooks lint).
  useEffect(() => {
    if (packagesEnv === null) return
    const env = packagesEnv
    let cancelled = false
    window.api.runtime
      .listPackages(env.language, env.envId)
      .then((list) => {
        if (cancelled) return
        setPackages(list)
        updatePackageCount(env.envId, list.length)
      })
      .catch((e: unknown) => {
        if (cancelled) return
        setPackagesError(e instanceof Error ? e.message : t('Could not list packages.'))
      })
    return () => {
      cancelled = true
    }
  }, [packagesEnv, packagesRetryNonce, t, updatePackageCount])

  // Recheck refreshes both halves of the runtime registry together for the same reason as initial
  // loading: cards and their permissions must describe one coherent backend snapshot. Counts are
  // cleared after a successful refresh so every badge refetches against the new env list; a failed
  // refresh retains both the last complete registry snapshot and its matching counts.
  const recheck = async (): Promise<void> => {
    if (rechecking || LANGUAGES.some(({ id }) => languageOperationActive(id))) return
    setRechecking(true)
    setError(null)
    try {
      await initEnv()
      await recheckRuntimeSettings()
    } catch {
      setError('Could not re-check runtimes.')
    } finally {
      setRechecking(false)
    }
  }

  const importEnvironmentLock = async (file?: File): Promise<void> => {
    const importBundle = window.api?.artifacts?.importEnvironmentLock
    if (!importBundle || importingEnvironmentLock) return
    if (isLocalWebSurface() && !file) {
      environmentLockFileInputRef.current?.click()
      return
    }
    setImportingEnvironmentLock(true)
    setEnvironmentLockImportResult(undefined)
    setError(null)
    try {
      const result = await importBundle(
        file ? { archiveBase64: await fileToBase64(file, 16 * 1024 * 1024) } : {}
      )
      setEnvironmentLockImportResult(result)
      if (result.imported) {
        try {
          await recheckRuntimeSettings()
        } catch {
          setError('Could not re-check runtimes.')
        }
      }
    } catch {
      setError(t('Environment lock could not be imported.'))
    } finally {
      setImportingEnvironmentLock(false)
    }
  }

  const isEnabled = (language: NotebookLanguage, env: DiscoveredInterpreter): boolean =>
    isEnvEnabled(env, enablement[language])

  const isInstallAuthorized = (language: NotebookLanguage, env: DiscoveredInterpreter): boolean =>
    // Display persisted consent so historical R grants without a library can still be revoked.
    // Package admission separately requires a library before an R installation can run.
    enablement[language]?.installAuthorized[env.envId] ?? false

  const selectedRLibrary = (env: DiscoveredInterpreter): string | undefined =>
    enablement.r?.installLibraries?.[env.envId] ??
    installLibraries[env.envId] ??
    (env.personalRLibraries?.length === 1 ? env.personalRLibraries[0] : undefined)

  const chooseRLibrary = async (env: DiscoveredInterpreter): Promise<void> => {
    if (busy || languageOperationActive('r')) return
    setBusy(true)
    try {
      const selected = await window.api.storage.pickDirectory()
      if (selected) setInstallLibraries((current) => ({ ...current, [env.envId]: selected }))
    } catch (error) {
      setError(error instanceof Error ? error.message : t('Could not select a folder.'))
    } finally {
      setBusy(false)
    }
  }

  const applyEnabled = async (
    language: NotebookLanguage,
    env: DiscoveredInterpreter,
    enabled: boolean,
    force?: boolean
  ): Promise<void> => {
    if (languageOperationActive(language)) return
    setBusy(true)
    setError(null)
    setRuntimeAccessMessage((current) => ({ ...current, [env.envId]: '' }))
    try {
      // set-environment-enabled rejects when it would disable the LAST enabled env for a language
      // (the ">= 1 usable" invariant); surface that reason inline instead of silently no-op'ing.
      // force (disable only) aborts a running cell now instead of draining.
      const next = await window.api.runtime.setEnvironmentEnabled(
        language,
        env.envId,
        enabled,
        force
      )
      setEnablement(language, next)
    } catch (e) {
      setError(e instanceof Error ? e.message : t('Could not change that runtime.'))
    } finally {
      setBusy(false)
    }
  }

  const toggleEnabled = async (
    language: NotebookLanguage,
    env: DiscoveredInterpreter
  ): Promise<void> => {
    if (languageOperationActive(language)) return
    // Enabling never affects live sessions — apply immediately.
    if (!isEnabled(language, env)) {
      await applyEnabled(language, env, true)
      return
    }
    // Disabling: warn first if live sessions are using it. Dormant-only (bound but no live kernel) or
    // no usage disables straight away; running/idle sessions get a confirm dialog (WS11).
    setBusy(true)
    setError(null)
    try {
      const usage = await window.api.runtime.describeUsage(language, env.envId)
      if (usage.running + usage.idle > 0) {
        setDisableImpact({ language, env, usage })
        return
      }
    } catch {
      setError(t('Could not check whether that runtime is in use, so it was not disabled.'))
      return
    } finally {
      setBusy(false)
    }
    await applyEnabled(language, env, false)
  }

  // Disable after current work finishes (drain) — the default, safe option.
  const confirmDisable = async (): Promise<void> => {
    if (!disableImpact) return
    const { language, env } = disableImpact
    setDisableImpact(null)
    await applyEnabled(language, env, false)
  }

  // Stop running work and disable now (force) — aborts a running cell (recorded cancelled).
  const confirmForceStop = async (): Promise<void> => {
    if (!disableImpact) return
    const { language, env } = disableImpact
    setDisableImpact(null)
    await applyEnabled(language, env, false, true)
  }

  const toggleInstallAuthorized = async (
    language: NotebookLanguage,
    env: DiscoveredInterpreter
  ): Promise<void> => {
    if (languageOperationActive(language)) return
    setBusy(true)
    setError(null)
    try {
      const next = await window.api.runtime.setInstallAuthorized(
        language,
        env.envId,
        !isInstallAuthorized(language, env),
        ...(language === 'r' ? [selectedRLibrary(env)] : [])
      )
      setEnablement(language, next)
    } catch (e) {
      const message =
        e instanceof Error
          ? e.message
              .replace(/^Error invoking remote method '[^']*':\s*/, '')
              .replace(/^Error:\s*/, '')
          : ''
      setError(
        message === 'Select an existing personal library visible to this R runtime.'
          ? t(
              'This folder cannot be used to install packages for this R. Click Recheck and use a detected personal package folder, or use an app-managed R environment.'
            )
          : message || t('Could not change package-install authorization.')
      )
    } finally {
      setBusy(false)
    }
  }

  const toggleAgentEnvironmentCreation = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await setAgentEnvironmentCreationEnabled(!agentEnvironmentCreationEnabled)
    } catch (e) {
      setError(e instanceof Error ? e.message : t('Could not change Agent environment creation.'))
    } finally {
      setBusy(false)
    }
  }

  const addInterpreter = async (
    language: NotebookLanguage,
    enteredPath?: string
  ): Promise<void> => {
    if (languageOperationActive(language)) return
    setBusy(true)
    setError(null)
    try {
      const path = enteredPath ?? (await window.api.runtime.pickInterpreter())
      if (!path) return
      // The native picker already checks the selected file. Validate a typed path with a
      // bounded file read before registration writes it to the runtime settings.
      if (enteredPath)
        await window.api.localFs.readPreview({ path, maxBytes: 1, encoding: 'base64' })
      await window.api.runtime.registerInterpreter(language, path)
      const nextSnapshot = await recheckRuntimeSettings()
      // Best-effort: enable the just-added env so it is usable immediately.
      const added = nextSnapshot.envs[language].find((env) => env.interpreterPath === path)
      if (added && !isEnvEnabled(added, nextSnapshot.enablement[language])) {
        const next = await window.api.runtime.setEnvironmentEnabled(language, added.envId, true)
        setEnablement(language, next)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : t('Could not add that interpreter.'))
    } finally {
      setBusy(false)
    }
  }

  const provisionManaged = async (language: NotebookLanguage): Promise<void> => {
    if (statusError || languageOperationActive(language)) return
    // Provisioning deliberately avoids the panel-wide busy flag. Per-language store state marks only
    // the active runtime as preparing and leaves its Cancel action available throughout the download.
    setManagedOperations((current) => ({ ...current, [language]: true }))
    setError(null)
    try {
      await provisionEnv(language)
      // The provisioner updates files and registry metadata in the main process; reload both the
      // discovered environments and persisted enablement before rendering the completed card.
      await recheckRuntimeSettings()
    } catch (e) {
      setError(e instanceof Error ? e.message : t('Could not refresh runtime readiness.'))
    } finally {
      setManagedOperations((current) => ({ ...current, [language]: false }))
    }
  }

  // Explicit recovery for a recovery-BLOCKED runtime (a prior setup's worker couldn't be confirmed
  // stopped, so plain provision keeps refusing). Reset force-clears the quarantine and rebuilds.
  const resetManaged = async (
    language: NotebookLanguage,
    runtimeIdentity: string,
    action: ManagedRepairRequest['action']
  ): Promise<void> => {
    if (statusError || languageOperationActive(language)) return
    setManagedOperations((current) => ({ ...current, [language]: true }))
    setError(null)
    const fallbackError =
      action === 'reinstall'
        ? t('Could not reinstall the runtime.')
        : t('Could not reset the runtime.')
    try {
      await resetEnv(language, runtimeIdentity, fallbackError)
      await recheckRuntimeSettings()
    } catch {
      setError(fallbackError)
    } finally {
      setManagedOperations((current) => ({ ...current, [language]: false }))
    }
  }

  const requestManagedRepair = (
    language: NotebookLanguage,
    runtimeIdentity: string,
    label: string,
    action: ManagedRepairRequest['action']
  ): void => {
    if (busy || statusError || languageOperationActive(language)) return
    setManagedRepair({ language, runtimeIdentity, label, action })
  }

  const confirmManagedRepair = (): void => {
    if (!dialogManagedRepair) return
    const { language, runtimeIdentity, action } = dialogManagedRepair
    if (busy || statusError || languageOperationActive(language)) return
    setManagedRepair(null)
    setPackagesEnv(null)
    setPackages(null)
    void resetManaged(language, runtimeIdentity, action)
  }

  // Cancels an in-flight app-managed download/setup so it is never a locked, un-abortable state.
  const cancelProvision = async (language: NotebookLanguage): Promise<void> => {
    setError(null)
    try {
      await cancelEnv(language)
      await recheckRuntimeSettings()
    } catch (e) {
      setError(e instanceof Error ? e.message : t('Could not cancel the setup.'))
    }
  }

  // Managed readiness is derived from discovery: the app-managed env for a language is present and
  // runnable once it is set up (replaces the old survey().managed readiness).
  const managedRunnableFor = (language: NotebookLanguage): boolean =>
    (envs?.[language] ?? []).some((env) => isDefaultManagedRuntime(language, env) && env.runnable)

  // One environment card (detected app-managed or user-own): identity + readiness + enable toggle,
  // plus the install-authorization row for an enabled external env. Shared by the managed-first card
  // and each own interpreter so they render identically.
  const renderEnvCard = (
    language: NotebookLanguage,
    env: DiscoveredInterpreter,
    operation?: ManagedOperationView
  ): React.JSX.Element => {
    const enabled = isEnabled(language, env)
    const external = env.provenance === 'user-own'
    const operationActive = operation?.preparing === true || operation?.finishing === true
    const statusText = operationActive
      ? (operation?.message ?? (operation?.finishing ? t('Finishing setup…') : t('Reinstalling…')))
      : operation?.error
        ? t('Not runnable')
        : envReadyLine(env, t)
    const showReady = env.runnable && !operationActive && operation?.error === undefined
    const defaultManaged = isDefaultManagedRuntime(language, env)
    const recoveryBlocked = operation?.error?.includes('RUNTIME_RECOVERY_BLOCKED') === true
    const busyHint = busy
      ? t('A runtime operation is in progress. Wait for it to finish, then try again.')
      : undefined
    const operationHint =
      busyHint ??
      (languageOperationActive(language)
        ? t('This runtime is being set up. Wait for setup to finish, then try again.')
        : undefined)
    const installHint =
      operationHint ??
      (language === 'r' && !isInstallAuthorized(language, env) && !selectedRLibrary(env)?.trim()
        ? t(
            'Select a personal R library before allowing package installation. Use Advanced options to choose an existing folder.'
          )
        : undefined)
    const libraryHint =
      operationHint ??
      (isInstallAuthorized(language, env)
        ? t('Turn off Allow package install before changing the personal R library.')
        : undefined)
    const verifyHint =
      busyHint ??
      (!enabled
        ? t('Enable this R runtime before authorizing access.')
        : !env.runnable
          ? t('This R runtime is not runnable. Resolve its reported issue, then click Recheck.')
          : networkStatus.kind !== 'ready'
            ? t(
                'R access verification requires network protection to be ready. Review Network settings, then recheck runtimes.'
              )
            : undefined)

    return (
      <div
        key={env.envId}
        data-testid="runtime-card"
        className="rounded-lg border border-border bg-card p-3"
      >
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span
                className="min-w-0 truncate text-sm font-medium text-foreground"
                title={env.label}
              >
                {env.label}
              </span>
              <Badge variant="secondary">{providerType(env, t)}</Badge>
            </div>
            <div className="mt-0.5 flex items-center gap-1 text-[13px] text-muted-foreground">
              {showReady ? (
                <CheckCircle2 className="size-3.5 text-primary" aria-hidden="true" />
              ) : null}
              <span>{statusText}</span>
            </div>
            {operationActive ? (
              <div
                className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted"
                role="progressbar"
                aria-label={t('Setting up {{language}} runtime', { language: env.label })}
                aria-valuenow={Math.round((operation?.progress ?? 0) * 100)}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-300"
                  style={{
                    width: `${Math.max(2, Math.min(100, Math.round((operation?.progress ?? 0) * 100)))}%`
                  }}
                />
              </div>
            ) : null}
            {!operationActive && operation?.error ? (
              <Alert
                level="error"
                variant="inline"
                role="alert"
                className="mt-1"
                data-testid={`runtime-operation-error-${language}`}
                description={recoveryBlocked ? blockedLabel(language) : operation.error}
              />
            ) : null}
            <code
              className="mt-1 block truncate text-xs text-muted-foreground"
              title={env.interpreterPath}
            >
              {env.interpreterPath}
            </code>
          </div>
          <SettingsToggle
            enabled={enabled}
            onToggle={() => void toggleEnabled(language, env)}
            disabled={busy || languageOperationActive(language)}
            aria-label={t('Enable {{label}}', { label: env.label })}
          />
        </div>

        {env.runnable || defaultManaged ? (
          <div
            className="mt-2 flex flex-wrap items-center gap-2"
            data-testid="runtime-card-actions"
          >
            {env.runnable ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="runtime-packages-button"
                disabled={busy || languageOperationActive(language)}
                onClick={() => {
                  setPackages(null)
                  setPackagesError(null)
                  setPackagesFilter('')
                  setPackagesEnv(env)
                }}
              >
                <Package aria-hidden="true" />
                {t('Packages')}
                {typeof packageCounts[env.envId] === 'number' ? (
                  <Badge variant="secondary" data-testid="runtime-packages-count">
                    {packageCounts[env.envId]}
                  </Badge>
                ) : null}
              </Button>
            ) : null}
            {defaultManaged ? (
              operationActive ? (
                <Button type="button" variant="outline" size="sm" disabled>
                  {t('Reinstalling…')}
                </Button>
              ) : recoveryBlocked ? (
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  data-testid={`runtime-reset-${language}`}
                  disabled={busy || Boolean(statusError)}
                  onClick={() => requestManagedRepair(language, env.envId, env.label, 'reset')}
                >
                  {t('Reset runtime')}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid={`runtime-reinstall-${language}`}
                  disabled={busy || Boolean(statusError)}
                  onClick={() => requestManagedRepair(language, env.envId, env.label, 'reinstall')}
                >
                  {t('Reinstall')}
                </Button>
              )
            ) : null}
          </div>
        ) : null}

        {(external || defaultManaged) && language === 'r' && window.api.platform === 'win32' ? (
          <div className="mt-3 border-t border-border pt-3">
            <p className="text-xs text-muted-foreground">
              {t(
                "Allow the sandbox to list names in this R installation's parent folders. Other file contents remain protected. Administrator approval may be required."
              )}
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              <RuntimeDisabledHint reason={verifyHint} label={t('Authorize and verify')}>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={Boolean(verifyHint)}
                  onClick={() => void setSandboxAccess(env, true)}
                >
                  {t('Authorize and verify')}
                </Button>
              </RuntimeDisabledHint>
              <RuntimeDisabledHint reason={busyHint} label={t('Remove R access')}>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => void setSandboxAccess(env, false)}
                >
                  {t('Remove R access')}
                </Button>
              </RuntimeDisabledHint>
            </div>
            {networkStatus.kind !== 'ready' ? (
              <p className="mt-2 text-xs text-muted-foreground">
                {t(
                  'R access verification requires network protection to be ready. Review Network settings, then recheck runtimes.'
                )}
              </p>
            ) : null}
            {runtimeAccessMessage[env.envId] ? (
              <p role="status" className="mt-2 text-xs">
                {runtimeAccessMessage[env.envId]}
              </p>
            ) : null}
          </div>
        ) : null}

        {external && enabled ? (
          <div className="mt-3 border-t border-border pt-3">
            <SettingsRow
              className="min-h-0 py-0"
              label={t('Allow package install')}
              description={
                language === 'r'
                  ? t(
                      'Authorize an existing personal R library. Installation may change packages used by other projects. Environment restoration requires a matching interpreter.'
                    )
                  : t(
                      'Lets Open-Science install packages into this environment. Installs go to your own environment, not the app-managed storage.'
                    )
              }
            >
              <RuntimeDisabledHint
                reason={installHint}
                label={t('Allow package install for {{label}}', { label: env.label })}
              >
                <SettingsToggle
                  enabled={isInstallAuthorized(language, env)}
                  onToggle={() => void toggleInstallAuthorized(language, env)}
                  disabled={Boolean(installHint)}
                  aria-label={t('Allow package install for {{label}}', { label: env.label })}
                />
              </RuntimeDisabledHint>
            </SettingsRow>
            {language === 'r' ? (
              <div className="mt-2 space-y-2 text-xs">
                {(env.personalRLibraries?.length ?? 0) > 1 ? (
                  <RuntimeDisabledHint
                    reason={libraryHint}
                    label={t('Personal R package library')}
                    className="w-full"
                  >
                    <select
                      className="w-full rounded-md border border-input bg-background p-2"
                      aria-label={t('Personal R package library')}
                      value={selectedRLibrary(env) ?? ''}
                      disabled={Boolean(libraryHint)}
                      onChange={(event) =>
                        setInstallLibraries((current) => ({
                          ...current,
                          [env.envId]: event.target.value
                        }))
                      }
                    >
                      <option value="">{t('Select a personal R library')}</option>
                      {[
                        ...new Set([
                          ...env.personalRLibraries!,
                          ...(selectedRLibrary(env) ? [selectedRLibrary(env)!] : [])
                        ])
                      ].map((path) => (
                        <option key={path} value={path}>
                          {path}
                        </option>
                      ))}
                    </select>
                  </RuntimeDisabledHint>
                ) : selectedRLibrary(env) ? (
                  <p
                    className="break-all text-muted-foreground"
                    aria-label={t('Personal R package library')}
                  >
                    {selectedRLibrary(env)}
                  </p>
                ) : (
                  <p className="text-muted-foreground">
                    {t(
                      'No personal package folder was found for this R. Use an app-managed R environment, or set up a personal package folder in this R and click Recheck.'
                    )}
                  </p>
                )}
                <details>
                  <summary className="cursor-pointer">{t('Advanced options')}</summary>
                  <p className="my-2 text-muted-foreground">
                    {t(
                      'If you have already set up a personal package folder in this R, select that folder here.'
                    )}
                  </p>
                  {isLocalWebSurface() ? (
                    <HostPathButton
                      label={t('Choose library folder…')}
                      title={t('Personal R package library')}
                      disabled={Boolean(libraryHint)}
                      onSelect={(path) =>
                        setInstallLibraries((current) => ({ ...current, [env.envId]: path }))
                      }
                    />
                  ) : (
                    <RuntimeDisabledHint reason={libraryHint} label={t('Choose library folder…')}>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={isRemoteWebSurface() || Boolean(libraryHint)}
                        onClick={() => void chooseRLibrary(env)}
                      >
                        {t('Choose library folder…')}
                      </Button>
                    </RuntimeDisabledHint>
                  )}
                </details>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    )
  }

  const loading = !loaded

  // Dialog table derivations. Build/Channel columns appear only for conda-style listings (any
  // package carrying build/channel); pip/CRAN listings get just Name/Version.
  const visiblePackages = (packages ?? []).filter((pkg) =>
    pkg.name.toLowerCase().includes(packagesFilter.trim().toLowerCase())
  )
  const hasCondaFields = (packages ?? []).some(
    (pkg) => pkg.build !== undefined || pkg.channel !== undefined
  )
  const condaPackageCount = (packages ?? []).filter(
    (pkg) => pkg.build !== undefined || pkg.channel !== undefined
  ).length

  return (
    <div className="p-5" data-testid="runtimes-panel">
      {isLocalWebSurface() ? (
        <input
          ref={environmentLockFileInputRef}
          type="file"
          accept=".zip,application/zip"
          className="hidden"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            if (file) void importEnvironmentLock(file)
          }}
        />
      ) : null}
      <SettingsSection
        data-settings-anchor="runtimes.runtimes"
        title={title}
        headingAs={headingAs}
        description={description}
        aria-label={title}
        contentClassName="space-y-5"
        actionClassName="ml-auto"
        action={
          <div className="flex flex-col items-end gap-1.5">
            <div className="flex flex-wrap justify-end gap-2">
              {window.api?.artifacts?.importEnvironmentLock ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="runtimes-import-environment"
                  onClick={() => void importEnvironmentLock()}
                  disabled={
                    importingEnvironmentLock ||
                    busy ||
                    loading ||
                    LANGUAGES.some(({ id }) => languageOperationActive(id))
                  }
                  aria-busy={Boolean(importingEnvironmentLock)}
                >
                  <span key={String(importingEnvironmentLock)} className="button-feedback">
                    {importingEnvironmentLock ? (
                      <LoaderCircle
                        className="animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    ) : (
                      <Upload aria-hidden="true" />
                    )}
                    {importingEnvironmentLock ? t('Importing…') : t('Import environment…')}
                  </span>
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="runtimes-recheck"
                onClick={() => void recheck()}
                disabled={
                  rechecking ||
                  importingEnvironmentLock ||
                  busy ||
                  loading ||
                  LANGUAGES.some(({ id }) => languageOperationActive(id))
                }
              >
                <RefreshCw className={cn(busy && 'animate-spin')} aria-hidden="true" />
                {t('Recheck')}
              </Button>
            </div>
            {checkedAt !== null ? (
              <span
                className="whitespace-nowrap text-xs tabular-nums text-muted-foreground"
                data-testid="runtimes-checked-at"
              >
                {t('Last checked {{time}}', {
                  time: formatDate(checkedAt, 'dateTime')
                })}
              </span>
            ) : null}
          </div>
        }
      >
        {statusError ? (
          <Alert
            level="warning"
            title={t('Could not re-check runtimes.')}
            diagnostics={{ mode: 'visible', text: statusError }}
          />
        ) : null}
        <NotebookRecoveryNotice recovery={recovery} />
        {onOpenNetworkProtection ? (
          <NotebookNetworkProtectionBanner
            onOpen={onOpenNetworkProtection}
            status={networkStatus}
          />
        ) : null}
        {environmentLockImportResult?.imported ? (
          <p
            role="status"
            className="text-sm text-status-info-foreground dark:text-status-info-dark-foreground"
          >
            {environmentLockImportResult.reused
              ? t('Environment {{name}} is already available.', {
                  name: environmentLockImportResult.environmentName
                })
              : t('Environment imported as {{name}}.', {
                  name: environmentLockImportResult.environmentName
                })}
          </p>
        ) : null}
        {error !== null && (
          <Alert
            level="error"
            variant="inline"
            role="alert"
            data-testid="runtimes-error"
            description={
              error === 'Could not load runtimes.'
                ? t('Could not load runtimes.')
                : error === 'Could not re-check runtimes.'
                  ? t('Could not re-check runtimes.')
                  : error
            }
          />
        )}
        {!loading && envs !== null ? (
          <SettingsRow
            label={t('Let the Agent create environments')}
            description={t('Creates environments and sets up missing runtimes.')}
          >
            <div className="flex justify-end">
              <SettingsToggle
                enabled={agentEnvironmentCreationEnabled}
                onToggle={() => void toggleAgentEnvironmentCreation()}
                disabled={busy}
                aria-label={t('Let the Agent create environments')}
              />
            </div>
          </SettingsRow>
        ) : null}
        {loading ? (
          <p className="text-sm text-muted-foreground">{t('Detecting runtimes…')}</p>
        ) : envs === null ? null : (
          LANGUAGES.map(({ id, label, icon }) => {
            const list = envs[id]
            // Per-language provisioning state — set immediately on click and cleared when THIS language's
            // run settles, independent of the other language (fixes the concurrent python/R phantom-cancel).
            const langState = byLang[id]
            const preparing = langState?.preparing ?? false
            const finishing = managedOperations[id] === true && !preparing
            const settingUp = preparing || finishing
            const langProgress = langState?.progress
            const progress = finishing ? 1 : (langProgress?.progress ?? 0)
            const progressMessage = provisionProgressText(t, langProgress?.event) || undefined
            const langError = langState?.error
            const managedRunnable = managedRunnableFor(id)
            const managedEnv = list.find((env) => isDefaultManagedRuntime(id, env))
            const managedOperation: ManagedOperationView | undefined = managedEnv
              ? {
                  preparing,
                  finishing,
                  progress,
                  message: finishing ? undefined : progressMessage,
                  error: langError
                }
              : undefined

            // App-managed goes FIRST; the user's own detected interpreters follow. A provisioned
            // app-managed env appears in `list` (provenance app-managed) and renders as a normal card;
            // when it isn't set up yet there is no such entry, so a setup card is shown in its place.
            const ownEnvs = list.filter((env) => env !== managedEnv)

            return (
              <SettingsSection
                key={id}
                title={label}
                icon={icon}
                aria-label={t('{{label}} runtime', { label })}
                action={
                  isLocalWebSurface() ? (
                    <HostPathButton
                      label={t('Add interpreter…')}
                      title={t('Add interpreter…')}
                      disabled={busy || languageOperationActive(id)}
                      onSelect={(path) => void addInterpreter(id, path)}
                    />
                  ) : (
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={isRemoteWebSurface() || busy || languageOperationActive(id)}
                            onClick={() => void addInterpreter(id)}
                          >
                            <FolderInput aria-hidden="true" />
                            {t('Add interpreter…')}
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent className="max-w-xs">
                          {id === 'r'
                            ? t(
                                'Pick your Rscript executable — e.g. Rscript.exe (Windows) or bin/Rscript (macOS/Linux). Choose the file, not a folder.'
                              )
                            : t(
                                'Pick your Python interpreter executable — e.g. python.exe (Windows) or bin/python (macOS/Linux). Choose the file, not a folder.'
                              )}
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  )
                }
              >
                <div className="space-y-2" data-testid={`runtimes-cards-${id}`}>
                  {/* App-managed FIRST: a real card once provisioned, else a setup card in the same frame. */}
                  {managedEnv ? (
                    renderEnvCard(id, managedEnv, managedOperation)
                  ) : (
                    <div
                      data-testid="runtime-card"
                      className="rounded-lg border border-border bg-card p-3"
                    >
                      <div className="flex items-start justify-between gap-4">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-medium text-foreground">
                              {t('App-managed environment')}
                            </span>
                            <Badge variant="secondary">{t('App-managed')}</Badge>
                          </div>
                          <div className="mt-0.5 text-[13px] text-muted-foreground">
                            {managedLine(
                              managedRunnable,
                              settingUp,
                              t,
                              finishing ? t('Finishing setup…') : progressMessage
                            )}
                          </div>
                          {settingUp ? (
                            <div
                              className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted"
                              role="progressbar"
                              aria-label={t('Setting up {{language}} runtime', { language: label })}
                              aria-valuenow={Math.round(progress * 100)}
                              aria-valuemin={0}
                              aria-valuemax={100}
                            >
                              <div
                                className="h-full rounded-full bg-primary transition-[width] duration-300"
                                style={{
                                  width: `${Math.max(2, Math.min(100, Math.round(progress * 100)))}%`
                                }}
                              />
                            </div>
                          ) : null}
                          {!settingUp && langError ? (
                            <Alert
                              level="error"
                              variant="inline"
                              role="alert"
                              className="mt-1"
                              data-testid={`runtimes-provision-error-${id}`}
                              description={
                                langError.includes('RUNTIME_RECOVERY_BLOCKED')
                                  ? blockedLabel(id)
                                  : langError
                              }
                            />
                          ) : null}
                        </div>
                        {preparing ? (
                          // A download/setup in progress is cancelable — never a locked, un-abortable state.
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="shrink-0"
                            disabled={busy}
                            onClick={() => void cancelProvision(id)}
                          >
                            {t('Cancel')}
                          </Button>
                        ) : finishing ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="shrink-0"
                            disabled
                          >
                            {t('Finishing setup…')}
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            variant="default"
                            size="sm"
                            className="shrink-0"
                            disabled={busy || Boolean(statusError)}
                            onClick={() =>
                              langError?.includes('RUNTIME_RECOVERY_BLOCKED')
                                ? requestManagedRepair(
                                    id,
                                    DEFAULT_ENV_BY_LANGUAGE[id],
                                    label,
                                    'reset'
                                  )
                                : void provisionManaged(id)
                            }
                          >
                            {langError?.includes('RUNTIME_RECOVERY_BLOCKED')
                              ? t('Reset runtime')
                              : langError
                                ? t('Retry setup')
                                : t('Download and set up')}
                          </Button>
                        )}
                      </div>
                    </div>
                  )}

                  {ownEnvs.map((env) => renderEnvCard(id, env))}
                </div>
              </SettingsSection>
            )
          })
        )}
      </SettingsSection>
      {showLocalShell && (wsl2Preview?.available || wsl2Preview?.needsPowerShellRecovery) ? (
        <WslLocalShellSection
          previewAvailable={wsl2Preview.available}
          developmentPreview={wsl2Preview.development}
          previewUnavailableReason={wsl2Preview.available ? undefined : wsl2Preview.reason}
        />
      ) : null}

      <AlertDialog.Root
        open={managedRepair !== null}
        onOpenChange={(open) => {
          if (!open) setManagedRepair(null)
        }}
      >
        <AlertDialog.Portal>
          <AlertDialog.Overlay className={dialogOverlayClassName} />
          <AlertDialog.Content
            data-testid="runtime-reinstall-dialog"
            className={dialogPanelClassName('w-[min(480px,calc(100vw-2rem))] p-0')}
          >
            <div className={dialogHeaderClassName}>
              <div className="min-w-0">
                <AlertDialog.Title className={dialogTitleClassName}>
                  {dialogManagedRepair?.action === 'reset'
                    ? t('Reset {{label}}?', { label: dialogManagedRepair.label })
                    : t('Reinstall {{label}}?', { label: dialogManagedRepair?.label ?? '' })}
                </AlertDialog.Title>
              </div>
              <TooltipProvider>
                <Tooltip>
                  <AlertDialog.Cancel asChild>
                    <TooltipTrigger
                      asChild
                      onFocus={(event) => {
                        if (!event.currentTarget.matches(':focus-visible')) event.preventDefault()
                      }}
                    >
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t('Close')}
                        className={dialogCloseButtonClassName}
                      >
                        <X className="size-4" aria-hidden="true" />
                      </Button>
                    </TooltipTrigger>
                  </AlertDialog.Cancel>
                  <TooltipContent>{t('Close')}</TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </div>

            <div className={dialogBodyClassName}>
              <AlertDialog.Description className={dialogDescriptionClassName}>
                <span>
                  {t(
                    'This deletes and recreates the app-managed {{label}} environment prefix. Active Notebook kernels will be stopped and idle kernels will be closed. Notebook files, artifacts, and other data are not deleted.',
                    { label: dialogManagedRepair?.label ?? '' }
                  )}
                </span>
                <span className="mt-2 block">
                  {t('Packages installed after the original setup may need to be installed again.')}
                </span>
              </AlertDialog.Description>
            </div>

            <div className={dialogFooterClassName}>
              <AlertDialog.Cancel asChild>
                <Button type="button" variant="ghost" className={dialogCancelButtonClassName}>
                  {t('Cancel')}
                </Button>
              </AlertDialog.Cancel>
              <Button
                type="button"
                variant="destructive"
                disabled={
                  busy ||
                  Boolean(statusError) ||
                  (dialogManagedRepair
                    ? languageOperationActive(dialogManagedRepair.language)
                    : false)
                }
                onClick={confirmManagedRepair}
              >
                {dialogManagedRepair?.action === 'reset'
                  ? t('Reset runtime')
                  : t('Reinstall runtime')}
              </Button>
            </div>
          </AlertDialog.Content>
        </AlertDialog.Portal>
      </AlertDialog.Root>

      <AlertDialog.Root
        open={disableImpact !== null}
        onOpenChange={(open) => {
          if (!open) setDisableImpact(null)
        }}
      >
        <AlertDialog.Portal>
          <AlertDialog.Overlay className={dialogOverlayClassName} />
          <AlertDialog.Content
            data-testid="disable-impact-dialog"
            className={dialogPanelClassName('w-[min(440px,calc(100vw-2rem))] p-0')}
          >
            <div className={dialogHeaderClassName}>
              <div className="min-w-0">
                <AlertDialog.Title className={dialogTitleClassName}>
                  {t('Disable {{label}}?', { label: dialogDisableImpact?.env.label ?? '' })}
                </AlertDialog.Title>
              </div>
              <AlertDialog.Cancel asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('Close')}
                  className={dialogCloseButtonClassName}
                >
                  <X className="size-4" aria-hidden="true" />
                </Button>
              </AlertDialog.Cancel>
            </div>

            <div className={dialogBodyClassName}>
              <AlertDialog.Description className={dialogDescriptionClassName}>
                {t(
                  'It is in use by {{total}} active session(s) — {{running}} running, {{idle}} idle. Disabling lets any running cell finish, then closes its kernel; those sessions must switch to another runtime to keep working.',
                  {
                    total:
                      (dialogDisableImpact?.usage.running ?? 0) +
                      (dialogDisableImpact?.usage.idle ?? 0),
                    running: dialogDisableImpact?.usage.running ?? 0,
                    idle: dialogDisableImpact?.usage.idle ?? 0
                  }
                )}
              </AlertDialog.Description>
            </div>

            <div className={dialogFooterClassName}>
              <AlertDialog.Cancel asChild>
                <Button type="button" variant="ghost" className={dialogCancelButtonClassName}>
                  {t('Cancel')}
                </Button>
              </AlertDialog.Cancel>
              {(dialogDisableImpact?.usage.running ?? 0) > 0 ? (
                <AlertDialog.Action asChild>
                  <Button
                    type="button"
                    variant="destructive"
                    onClick={() => void confirmForceStop()}
                  >
                    {t('Stop running work')}
                  </Button>
                </AlertDialog.Action>
              ) : null}
              <AlertDialog.Action asChild>
                <Button type="button" onClick={() => void confirmDisable()}>
                  {t('Disable after current work')}
                </Button>
              </AlertDialog.Action>
            </div>
          </AlertDialog.Content>
        </AlertDialog.Portal>
      </AlertDialog.Root>

      <Dialog.Root
        open={packagesEnv !== null}
        onOpenChange={(open) => {
          if (!open) setPackagesEnv(null)
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className={dialogOverlayClassName} />
          <Dialog.Content
            data-testid="runtime-packages-dialog"
            className={dialogPanelClassName(
              'flex max-h-[85vh] w-[min(760px,calc(100vw-2rem))] flex-col p-0'
            )}
          >
            {dialogPackagesEnv ? (
              <>
                <div className={dialogHeaderClassName}>
                  <div className="min-w-0">
                    <Dialog.Title className={dialogTitleClassName}>
                      {t('Packages in {{label}}', { label: dialogPackagesEnv.label })}
                      {dialogPackagesEnv.version ? ` / ${dialogPackagesEnv.version}` : ''}
                    </Dialog.Title>
                    <Dialog.Description className="sr-only">
                      {t('Installed packages in this environment.')}
                    </Dialog.Description>
                  </div>
                  <Dialog.Close asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t('Close')}
                      className={dialogCloseButtonClassName}
                    >
                      <X className="size-4" aria-hidden="true" />
                    </Button>
                  </Dialog.Close>
                </div>

                <div
                  className={`${dialogBodyClassName} flex min-h-0 flex-1 flex-col overflow-hidden`}
                >
                  <p className={cn(dialogDescriptionClassName, 'shrink-0')}>
                    {t('Installed packages in this environment.')}
                  </p>

                  <div className="mt-2 flex shrink-0 flex-wrap items-center gap-2 text-[13px] text-muted-foreground">
                    <Badge variant="secondary">{providerType(dialogPackagesEnv, t)}</Badge>
                    {/* Conda env name badge — but only when the provenance badge doesn't already carry
                      it: providerType() returns the "Conda: <name>" label for user-own conda envs, so
                      the name badge is added just for app-owned (app-managed/agent-created) conda
                      envs. Comparing against the same catalog string keeps that true in any locale. */}
                    {dialogPackagesEnv.condaEnv &&
                    providerType(dialogPackagesEnv, t) !==
                      t('Conda: {{name}}', { name: dialogPackagesEnv.condaEnv }) ? (
                      <Badge variant="secondary">
                        {t('Conda: {{name}}', { name: dialogPackagesEnv.condaEnv })}
                      </Badge>
                    ) : null}
                    <Badge variant={dialogPackagesEnv.runnable ? 'secondary' : 'destructive'}>
                      {dialogPackagesEnv.runnable ? t('Ready') : t('Not runnable')}
                    </Badge>
                    <code className="truncate text-xs">{dialogPackagesEnv.interpreterPath}</code>
                  </div>

                  <div className="mt-3 flex shrink-0 items-center gap-3">
                    <div className="relative max-w-sm flex-1">
                      <Search
                        aria-hidden="true"
                        className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                      />
                      <Input
                        ref={packagesFilterRef}
                        value={packagesFilter}
                        onChange={(event) => setPackagesFilter(event.target.value)}
                        placeholder={t('Filter packages…')}
                        aria-label={t('Filter packages')}
                        aria-keyshortcuts={getSettingsSearchKeyShortcuts()}
                        data-testid="runtime-packages-filter"
                        className="pl-8"
                      />
                    </div>
                    {packages !== null ? (
                      <span className="text-xs text-muted-foreground">
                        {t('{{visible}} of {{total}}', {
                          visible: visiblePackages.length,
                          total: packages.length
                        })}
                        {hasCondaFields
                          ? ` / ${t('{{conda}} conda, {{pypi}} pypi', {
                              conda: condaPackageCount,
                              pypi: packages.length - condaPackageCount
                            })}`
                          : ''}
                      </span>
                    ) : null}
                  </div>

                  <div className="relative mt-2 max-h-[48vh] min-h-0 flex-1 overflow-y-auto rounded-md border border-border">
                    {packagesError !== null ? (
                      <Alert
                        level="error"
                        role="alert"
                        className="m-3 w-auto"
                        description={packagesError}
                        actions={{
                          primary: {
                            label: t('Retry'),
                            onClick: () => {
                              setPackages(null)
                              setPackagesError(null)
                              setPackagesRetryNonce((nonce) => nonce + 1)
                            }
                          }
                        }}
                      />
                    ) : packages === null ? (
                      <p className="px-3 py-6 text-center text-sm text-muted-foreground">
                        {t('Listing packages…')}
                      </p>
                    ) : (
                      <table className="w-full border-collapse text-[13px]">
                        <thead className="sticky top-0 bg-card">
                          <tr className="border-b border-border text-left text-xs text-muted-foreground">
                            <th className="py-2 pl-3 pr-3 font-medium">{t('Name')}</th>
                            <th className="py-2 pr-3 font-medium">{t('Version')}</th>
                            {hasCondaFields ? (
                              <>
                                <th className="py-2 pr-3 font-medium">{t('Build')}</th>
                                <th className="py-2 pr-3 font-medium">{t('Channel')}</th>
                              </>
                            ) : null}
                          </tr>
                        </thead>
                        <tbody>
                          {visiblePackages.map((pkg) => (
                            <tr
                              key={pkg.name}
                              data-testid="runtime-package-row"
                              className="border-b border-border last:border-b-0"
                            >
                              <td className="py-1.5 pl-3 pr-3 text-foreground">{pkg.name}</td>
                              <td className="py-1.5 pr-3">
                                <code className="text-xs text-muted-foreground">{pkg.version}</code>
                              </td>
                              {hasCondaFields ? (
                                <>
                                  <td className="py-1.5 pr-3">
                                    <code className="text-xs text-muted-foreground">
                                      {pkg.build ?? '—'}
                                    </code>
                                  </td>
                                  <td className="py-1.5 pr-3 text-xs text-muted-foreground">
                                    {pkg.channel ?? '—'}
                                  </td>
                                </>
                              ) : null}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                    {packages !== null &&
                    packagesError === null &&
                    packages.length > 0 &&
                    visiblePackages.length === 0 ? (
                      <p className="px-3 py-6 text-center text-sm text-muted-foreground">
                        {t('No packages match “{{filter}}”.', { filter: packagesFilter })}
                      </p>
                    ) : null}
                    {packages !== null && packagesError === null && packages.length === 0 ? (
                      <p className="px-3 py-6 text-center text-sm text-muted-foreground">
                        {t('No packages installed.')}
                      </p>
                    ) : null}
                  </div>
                </div>

                <div className={dialogFooterClassName}>
                  <Dialog.Close asChild>
                    <Button type="button" variant="outline">
                      {t('Close')}
                    </Button>
                  </Dialog.Close>
                </div>
              </>
            ) : null}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  )
}

export { RuntimesPanel }
