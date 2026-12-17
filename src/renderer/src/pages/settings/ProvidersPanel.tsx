import { localSettingsCommandsAvailable } from '@/lib/session-package-capabilities'
import { resolveProviderEffectiveModel } from '../../../../shared/provider-reasoning-effort'
import { Alert } from '@/components/ui/alert'
import { useRetainedDialogValue } from '@/components/ui/use-retained-dialog-value'
import type { TFunction } from 'i18next'
import { useEffect, useMemo, useRef, useState } from 'react'
import * as AlertDialog from '@/components/ui/alert-dialog'
import { Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  dialogBodyClassName,
  dialogDescriptionClassName,
  dialogFooterClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import {
  selectFrameworkApiEndpoints,
  selectFrameworkDisplayName,
  useSettingsStore
} from '@/stores/settings-store'
import type {
  ProviderView,
  ValidateProviderResult,
  XaiOAuthDeviceAuthorization
} from '../../../../shared/settings'
import {
  CLAUDE_ISOLATED_PROVIDER_ID,
  CLAUDE_SHARED_PROVIDER_ID,
  isClaudeSubscriptionProvider,
  isCodexSubscriptionProvider,
  isTeamProvider
} from '../../../../shared/settings-runtime'
import { DiagnosticDetails } from '@/components/diagnostic-details'
import { errorDetail } from '@/lib/error-detail'
import { ActiveModelSelect } from './ActiveModelSelect'
import { ProviderList } from './ProviderList'
import { ReasoningEffortSelect } from './ReasoningEffortSelect'
import { ScenarioModelList } from './ScenarioModelList'
import {
  SettingsField,
  SettingsRow,
  SettingsSection,
  SettingsListAddAction
} from './SettingsLayout'
import { ClaudeIsolatedSignInModal } from './ClaudeIsolatedSignInModal'
import { XaiOAuthSignInDialog } from './XaiOAuthSignInDialog'
import { modelCatalogErrorMessage } from './model-catalog-feedback'
import { localizeProviderResourceMessage } from './validation-message'

type ProvidersPanelProps = {
  recoveryProviderId?: string
  recoveryModel?: string
  // Navigation callbacks into the page-level history: the add/edit provider form is a breadcrumb
  // sub-view owned by SettingsPage, not by this panel.
  onManageSpeech?: (target: 'local' | 'services') => void
  onManageImages?: () => void
  onCreateProvider: () => void
  onEditProvider: (provider: ProviderView) => void
  // Shared with the page: the add/edit form's post-save validation also marks the provider busy, so
  // the owner lives in SettingsPage and is passed down.
  busyProviderId?: string
  onBusyProviderChange: (providerId: string | undefined) => void
}

type ProviderActionError = {
  action:
    | 'test'
    | 'delete'
    | 'codex-sign-in'
    | 'codex-sign-out'
    | 'codex-reimport'
    | 'claude-token-save'
    | 'claude-sign-in'
    | 'claude-sign-out'
    | 'claude-disconnect'
    | 'xai-sign-in'
    | 'xai-sign-out'
  detail?: string
}

type ProviderPanelError = string | ProviderActionError

const providerErrorCopy = (error: ProviderPanelError, t: TFunction): string => {
  if (typeof error === 'string') return localizeProviderResourceMessage(error, t)

  switch (error.action) {
    case 'test':
      return t('Could not test the provider connection.')
    case 'delete':
      return t('Could not delete the provider.')
    case 'codex-sign-in':
      return t('Could not sign in to Codex.')
    case 'codex-sign-out':
      return t('Could not sign out of Codex.')
    case 'codex-reimport':
      return t('Could not re-import the Codex login.')
    case 'claude-token-save':
      return t('Could not save the Claude token.')
    case 'claude-sign-in':
      return t('Could not sign in to Claude.')
    case 'claude-sign-out':
      return t('Could not sign out of Claude.')
    case 'claude-disconnect':
      return t('Could not disconnect Claude from Open-Science.')
    case 'xai-sign-in':
      return t('Could not sign in to xAI.')
    case 'xai-sign-out':
      return t('Could not sign out of xAI.')
  }
}

// The Model settings panel: active-model selection, reasoning effort, and the provider list with
// its connection tests and Codex subscription sign-in/out. Store-driven; only the form navigation
// and the shared busy flag come in as props.
const ProvidersPanel = ({
  recoveryProviderId,
  recoveryModel,
  onManageSpeech,
  onManageImages,
  onCreateProvider,
  onEditProvider,
  busyProviderId,
  onBusyProviderChange
}: ProvidersPanelProps): React.JSX.Element => {
  const { t } = useTranslation()
  const providers = useSettingsStore((state) => state.providers)
  const activeProviderId = useSettingsStore((state) => state.activeProviderId)
  const activeModel = useSettingsStore((state) => state.activeModel)
  const claudeSubscriptionProviderId = useSettingsStore(
    (state) => state.claudeSubscriptionProviderId
  )
  const agentFrameworkId = useSettingsStore((state) => state.agentFrameworkId)
  const frameworkEndpoints = useSettingsStore(selectFrameworkApiEndpoints)
  const frameworkName = useSettingsStore(selectFrameworkDisplayName)
  const subagentModel = useSettingsStore((state) => state.subagentModel)
  const reviewerModel = useSettingsStore((state) => state.reviewerModel)
  const sessionDetailsModel = useSettingsStore((state) => state.sessionDetailsModel)
  const promptOptimizationModel = useSettingsStore((state) => state.promptOptimizationModel)
  const visionModel = useSettingsStore((state) => state.visionModel)
  const deleteProvider = useSettingsStore((state) => state.deleteProvider)
  const refreshProviderModels = useSettingsStore((state) => state.refreshProviderModels)
  const saveProvider = useSettingsStore((state) => state.saveProvider)
  const validateProvider = useSettingsStore((state) => state.validateProvider)
  const cancelCodexLogin = useSettingsStore((state) => state.cancelCodexLogin)
  const loginIsolatedCodex = useSettingsStore((state) => state.loginIsolatedCodex)
  const logoutIsolatedCodex = useSettingsStore((state) => state.logoutIsolatedCodex)
  const loginSharedClaude = useSettingsStore((state) => state.loginSharedClaude)
  const cancelSharedClaudeLogin = useSettingsStore((state) => state.cancelSharedClaudeLogin)
  const logoutSharedClaude = useSettingsStore((state) => state.logoutSharedClaude)
  const loginIsolatedClaude = useSettingsStore((state) => state.loginIsolatedClaude)
  const loginIsolatedClaudeBrowser = useSettingsStore((state) => state.loginIsolatedClaudeBrowser)
  const cancelIsolatedClaudeLogin = useSettingsStore((state) => state.cancelIsolatedClaudeLogin)
  const logoutIsolatedClaude = useSettingsStore((state) => state.logoutIsolatedClaude)
  const beginXaiOAuthLogin = useSettingsStore((state) => state.beginXaiOAuthLogin)
  const waitXaiOAuthLogin = useSettingsStore((state) => state.waitXaiOAuthLogin)
  const cancelXaiOAuthLogin = useSettingsStore((state) => state.cancelXaiOAuthLogin)
  const logoutXaiOAuth = useSettingsStore((state) => state.logoutXaiOAuth)

  // The last connection-test/sign-in failure, shown as an error line under the list.
  const [providerTestError, setProviderTestError] = useState<ProviderPanelError | undefined>(
    undefined
  )
  // True while the explicit isolated Codex sign-in is open in the browser; drives the cancel action.
  const [isCodexLoginPending, setIsCodexLoginPending] = useState(false)
  // True while the explicit shared Claude sign-in is open in the browser.
  const [isClaudeSharedLoginPending, setIsClaudeSharedLoginPending] = useState(false)
  // True while the claude-isolated browser sign-in (`claude setup-token`) is open in the browser.
  const [isClaudeIsolatedLoginPending, setIsClaudeIsolatedLoginPending] = useState(false)
  // Modal state for the Claude subscription's setup-token paste. The modal now doubles as the
  // fallback for the browser sign-in: "Sign in with browser" opens the browser AND this modal, so a
  // user whose browser didn't open (or who prefers a token) can paste one. The wizard uses its own
  // flow, so this state lives on the panel rather than the store.
  const [isClaudeSignInOpen, setIsClaudeSignInOpen] = useState(false)
  const [xaiSession, setXaiSession] = useState<XaiOAuthDeviceAuthorization>()
  const [isXaiLoginPending, setIsXaiLoginPending] = useState(false)
  const [providerPendingDeletion, setProviderPendingDeletion] = useState<ProviderView>()
  const dialogProvider = useRetainedDialogValue(providerPendingDeletion)
  const [providerDeletionPending, setProviderDeletionPending] = useState(false)
  const xaiLoginCancelledRef = useRef(false)
  // Guards the race between the two isolated sign-in paths. The browser flow (setup-token + its
  // localhost callback) and a manual paste both write the same provider token; whichever finishes
  // first wins. When the manual paste wins we cancel the background browser login, and this flag
  // stops that cancelled login's rejection from surfacing a spurious error over the paste's success.
  const manualClaudePasteWonRef = useRef(false)

  // A pending sign-in lives in the main process for up to five minutes. This panel unmounts when
  // Settings closes (or the user switches panels), and an orphaned flow would have no cancel
  // affordance on reopen — so tear it down on unmount. Slightly broader than the pre-split
  // close-only cancel: navigating away mid-flow cancels too.
  const isCodexLoginPendingRef = useRef(isCodexLoginPending)
  useEffect(() => {
    isCodexLoginPendingRef.current = isCodexLoginPending
  }, [isCodexLoginPending])
  useEffect(() => {
    return () => {
      if (isCodexLoginPendingRef.current) void cancelCodexLogin()
    }
  }, [cancelCodexLogin])

  // Tear down in-flight Claude sign-ins the same way: both shared (browser OAuth) and isolated
  // (setup-token) can outlive the panel if the user navigates away mid-flow.
  const isClaudeSharedLoginPendingRef = useRef(isClaudeSharedLoginPending)
  useEffect(() => {
    isClaudeSharedLoginPendingRef.current = isClaudeSharedLoginPending
  }, [isClaudeSharedLoginPending])
  const isClaudeIsolatedLoginPendingRef = useRef(isClaudeIsolatedLoginPending)
  useEffect(() => {
    isClaudeIsolatedLoginPendingRef.current = isClaudeIsolatedLoginPending
  }, [isClaudeIsolatedLoginPending])
  useEffect(() => {
    return () => {
      if (isClaudeSharedLoginPendingRef.current) void cancelSharedClaudeLogin()
      if (isClaudeIsolatedLoginPendingRef.current) void cancelIsolatedClaudeLogin()
    }
  }, [cancelSharedClaudeLogin, cancelIsolatedClaudeLogin])
  const isXaiLoginPendingRef = useRef(isXaiLoginPending)
  useEffect(() => {
    isXaiLoginPendingRef.current = isXaiLoginPending
  }, [isXaiLoginPending])
  useEffect(() => {
    return () => {
      if (isXaiLoginPendingRef.current) {
        xaiLoginCancelledRef.current = true
        void cancelXaiOAuthLogin()
      }
    }
  }, [cancelXaiOAuthLogin])

  // Subscription accounts stay visible for the frameworks that own their authentication transport.
  const showCodeBuddyAccounts =
    agentFrameworkId === 'codebuddy' && localSettingsCommandsAvailable('codeBuddyAccount')
  const visibleProviders = providers.filter((provider) => {
    // Team is a separate enterprise surface with its own Settings panel; it is never an editable
    // personal provider and must not offer Add/Edit/Delete/Test controls here.
    if (isTeamProvider(provider.type)) return false
    if (provider.type === 'codebuddy-subscription') return showCodeBuddyAccounts
    if (provider.type === 'claude-isolated' || provider.type === 'claude-shared')
      return agentFrameworkId === 'claude-code'
    if (isCodexSubscriptionProvider(provider.type))
      return agentFrameworkId === 'codex' || agentFrameworkId === 'open-science-agent'

    return true
  })

  const handleTest = async (provider: ProviderView): Promise<void> => {
    onBusyProviderChange(provider.id)
    setProviderTestError(undefined)

    try {
      // The pass/fail result is reflected on the provider's card (green check or warning), not as a
      // separate status line.
      await validateProvider({ providerId: provider.id })
    } catch (error) {
      setProviderTestError({ action: 'test', detail: errorDetail(error) })
    } finally {
      onBusyProviderChange(undefined)
    }
  }

  const handleRefreshModels = async (provider: ProviderView): Promise<void> => {
    onBusyProviderChange(provider.id)
    setProviderTestError(undefined)

    try {
      const result = await refreshProviderModels({
        providerId: provider.id,
        expectedConfigRevision: provider.configRevision ?? 0
      })
      if (!result.ok) {
        setProviderTestError(modelCatalogErrorMessage(result.code, t))
      }
    } catch (error) {
      setProviderTestError(modelCatalogErrorMessage(undefined, t) || errorDetail(error))
    } finally {
      onBusyProviderChange(undefined)
    }
  }

  // The explicit isolated sign-in: opens the browser login and records the outcome on the provider,
  // so the card flips to verified (or shows the failure reason) when the flow settles. Infrastructure
  // failures (adapter spawn, IPC) surface through the same error line a failed test uses.
  const handleCodexLogin = async (): Promise<void> => {
    setIsCodexLoginPending(true)
    setProviderTestError(undefined)

    try {
      await loginIsolatedCodex()
    } catch (error) {
      setProviderTestError({ action: 'codex-sign-in', detail: errorDetail(error) })
    } finally {
      setIsCodexLoginPending(false)
    }
  }

  const handleCodexLogout = async (): Promise<void> => {
    setProviderTestError(undefined)

    try {
      const result = await logoutIsolatedCodex()
      // A timeout or other failure leaves the credential in place; surface the reason so the user
      // knows to retry rather than assuming they are signed out.
      if (!result.ok) {
        setProviderTestError(result.message ?? t('Codex sign-out did not complete. Try again.'))
      }
    } catch (error) {
      setProviderTestError({ action: 'codex-sign-out', detail: errorDetail(error) })
    }
  }

  // Imported authentication is copied into the app-owned profile. Refresh only on this explicit
  // action so ordinary edits stay self-contained, while users can still pick up a later CLI login or
  // loopback-route change without toggling auth modes.
  const handleCodexReimport = async (provider: ProviderView): Promise<void> => {
    onBusyProviderChange(provider.id)
    setProviderTestError(undefined)

    try {
      await saveProvider({
        id: provider.id,
        type: 'codex-shared',
        reimportCodexAuthentication: true
      })
    } catch (error) {
      setProviderTestError({ action: 'codex-reimport', detail: errorDetail(error) })
    } finally {
      onBusyProviderChange(undefined)
    }
  }

  // The Claude subscription's paste-token sign-in (the modal's submit). Forwards the token to main
  // and surfaces any failure through the same error line the other flows use. When a browser sign-in
  // is still running in the background, the manual paste takes over: mark it as the winner and cancel
  // the background login so the two paths don't both write the provider (or race a stale result onto
  // the card). The winner flag stops the cancelled login from surfacing its own error.
  const handleClaudeSignIn = async (token: string): Promise<ValidateProviderResult | undefined> => {
    setProviderTestError(undefined)

    if (isClaudeIsolatedLoginPending) {
      manualClaudePasteWonRef.current = true
      await cancelIsolatedClaudeLogin()
    }

    try {
      const result = await loginIsolatedClaude(token)
      if (!result.ok) {
        setProviderTestError(result.message ?? t('Could not save the Claude token. Try again.'))
      }

      return result
    } catch (error) {
      setProviderTestError({ action: 'claude-token-save', detail: errorDetail(error) })

      return undefined
    }
  }

  // The claude-isolated browser sign-in. The app runs `claude setup-token` under the isolated config
  // dir; the CLI opens the browser, runs its own localhost callback, captures the code, and prints
  // the token to stdout — the happy path needs no manual paste. We open the paste modal alongside it
  // as a fallback (browser didn't open / user prefers a token). On a successful browser callback we
  // close that modal automatically. Mirrors handleCodexLogin's pending/error handling otherwise.
  const handleClaudeIsolatedBrowserLogin = async (): Promise<void> => {
    manualClaudePasteWonRef.current = false
    setIsClaudeIsolatedLoginPending(true)
    setProviderTestError(undefined)
    // Open the fallback paste modal at the same time as the browser flow starts.
    setIsClaudeSignInOpen(true)

    try {
      const result = await loginIsolatedClaudeBrowser()
      // A manual paste finished first and cancelled this browser login: its outcome already won, so
      // don't overwrite the modal/card with this (now-cancelled) result.
      if (manualClaudePasteWonRef.current) return

      if (result.ok) {
        // Browser callback captured the token: close the fallback modal — the user's done.
        setIsClaudeSignInOpen(false)
      } else {
        // Browser login failed (e.g. it never opened). Leave the modal open so the user can paste a
        // token, and surface the reason there rather than only on the card behind it.
        setProviderTestError(result.message ?? t('Could not sign in to Claude. Try again.'))
      }
    } catch (error) {
      if (manualClaudePasteWonRef.current) return
      setProviderTestError({ action: 'claude-sign-in', detail: errorDetail(error) })
    } finally {
      setIsClaudeIsolatedLoginPending(false)
    }
  }

  const handleClaudeLogout = async (): Promise<void> => {
    setProviderTestError(undefined)

    try {
      const result = await logoutIsolatedClaude()
      if (!result.ok) {
        setProviderTestError(result.message ?? t('Claude sign-out did not complete. Try again.'))
      }
    } catch (error) {
      setProviderTestError({ action: 'claude-sign-out', detail: errorDetail(error) })
    }
  }

  // Claude shared mode: browser OAuth login via `claude auth login --claudeai`.
  const handleClaudeSharedLogin = async (): Promise<void> => {
    setIsClaudeSharedLoginPending(true)
    setProviderTestError(undefined)

    try {
      const result = await loginSharedClaude()
      if (!result.ok && !result.cancelled) {
        setProviderTestError(result.message ?? t('Could not sign in to Claude. Try again.'))
      }
    } catch (error) {
      setProviderTestError({ action: 'claude-sign-in', detail: errorDetail(error) })
    } finally {
      setIsClaudeSharedLoginPending(false)
    }
  }

  const handleClaudeSharedDisconnect = async (): Promise<void> => {
    setProviderTestError(undefined)

    try {
      const result = await logoutSharedClaude()
      if (!result.ok) {
        setProviderTestError(result.message ?? t('Could not disconnect Claude from Open-Science.'))
      }
    } catch (error) {
      setProviderTestError({ action: 'claude-disconnect', detail: errorDetail(error) })
    }
  }

  const handleXaiLogin = async (): Promise<void> => {
    setProviderTestError(undefined)
    xaiLoginCancelledRef.current = false
    isXaiLoginPendingRef.current = true
    setIsXaiLoginPending(true)
    try {
      const session = await beginXaiOAuthLogin()
      if (xaiLoginCancelledRef.current) return
      setXaiSession(session)
      await waitXaiOAuthLogin()
      if (xaiLoginCancelledRef.current) return
      setXaiSession(undefined)
    } catch (error) {
      if (xaiLoginCancelledRef.current) return
      setProviderTestError({ action: 'xai-sign-in', detail: errorDetail(error) })
    } finally {
      isXaiLoginPendingRef.current = false
      setIsXaiLoginPending(false)
    }
  }

  const handleCancelXaiLogin = (): void => {
    xaiLoginCancelledRef.current = true
    isXaiLoginPendingRef.current = false
    void cancelXaiOAuthLogin()
    setXaiSession(undefined)
    setIsXaiLoginPending(false)
  }

  const handleXaiLogout = async (): Promise<void> => {
    setProviderTestError(undefined)
    try {
      await logoutXaiOAuth()
    } catch (error) {
      setProviderTestError({ action: 'xai-sign-out', detail: errorDetail(error) })
    }
  }

  const affectedScenarios = useMemo(() => {
    const removedProviderIds = new Set(
      providerPendingDeletion
        ? isClaudeSubscriptionProvider(providerPendingDeletion.type)
          ? [CLAUDE_SHARED_PROVIDER_ID, CLAUDE_ISOLATED_PROVIDER_ID]
          : [providerPendingDeletion.id]
        : []
    )
    return providerPendingDeletion
      ? [
          ...(subagentModel.mode === 'fixed' && removedProviderIds.has(subagentModel.providerId)
            ? [{ id: 'subagent' as const, label: t('Subagent') }]
            : []),
          ...(reviewerModel.mode === 'fixed' && removedProviderIds.has(reviewerModel.providerId)
            ? [{ id: 'reviewer' as const, label: t('Reviewer') }]
            : []),
          ...(sessionDetailsModel.mode === 'fixed' &&
          removedProviderIds.has(sessionDetailsModel.providerId)
            ? [{ id: 'session-details' as const, label: t('Session details') }]
            : []),
          ...(promptOptimizationModel.mode === 'fixed' &&
          removedProviderIds.has(promptOptimizationModel.providerId)
            ? [{ id: 'prompt-optimization' as const, label: t('Prompt optimization') }]
            : []),
          ...(visionModel && removedProviderIds.has(visionModel.providerId)
            ? [{ id: 'vision' as const, label: t('Vision') }]
            : [])
        ]
      : []
  }, [
    providerPendingDeletion,
    subagentModel,
    reviewerModel,
    sessionDetailsModel,
    promptOptimizationModel,
    visionModel,
    t
  ])
  const dialogAffectedScenarios =
    useRetainedDialogValue(providerPendingDeletion ? affectedScenarios : undefined) ?? []

  const confirmProviderDeletion = async (
    scenarioModelHandling: 'preserve' | 'inherit'
  ): Promise<void> => {
    if (!providerPendingDeletion) return
    setProviderDeletionPending(true)
    setProviderTestError(undefined)
    try {
      await deleteProvider(providerPendingDeletion.id, scenarioModelHandling)
      setProviderPendingDeletion(undefined)
    } catch (error) {
      setProviderTestError({ action: 'delete', detail: errorDetail(error) })
      setProviderPendingDeletion(undefined)
    } finally {
      setProviderDeletionPending(false)
    }
  }

  const reassignAffectedScenario = (): void => {
    const scenarioId = affectedScenarios[0]?.id
    setProviderPendingDeletion(undefined)
    if (!scenarioId) return
    requestAnimationFrame(() => {
      const row = document.querySelector<HTMLButtonElement>(`[data-scenario-model="${scenarioId}"]`)
      if (row?.getAttribute('aria-expanded') === 'false') row.click()
      row?.focus()
      row?.scrollIntoView?.({ block: 'nearest' })
    })
  }

  const recoveryProvider = providers.find(
    (provider) => provider.id === recoveryProviderId && !isTeamProvider(provider.type)
  )
  const [recoveryBaseline, setRecoveryBaseline] = useState({
    id: recoveryProviderId,
    model: recoveryModel,
    validatedAt: recoveryProvider?.lastValidatedAt
  })
  if (recoveryBaseline.id !== recoveryProviderId || recoveryBaseline.model !== recoveryModel)
    setRecoveryBaseline({
      id: recoveryProviderId,
      model: recoveryModel,
      validatedAt: recoveryProvider?.lastValidatedAt
    })
  const recoveryComplete =
    recoveryProvider?.lastValidatedAt !== undefined &&
    recoveryProvider.lastValidatedAt > (recoveryBaseline.validatedAt ?? 0) &&
    !recoveryProvider.needsKey &&
    (recoveryProvider.lastValidationFailure?.category !== 'auth' ||
      recoveryProvider.lastValidationFailure.at < recoveryProvider.lastValidatedAt) &&
    (!recoveryProvider.lastValidatedTarget?.model ||
      recoveryProvider.lastValidatedTarget.model ===
        resolveProviderEffectiveModel(recoveryProvider, recoveryModel))

  const recoveryPending =
    isCodexLoginPending ||
    isClaudeSharedLoginPending ||
    isClaudeIsolatedLoginPending ||
    isXaiLoginPending ||
    busyProviderId === recoveryProviderId
  const recoverProvider = (): void => {
    if (!recoveryProvider || recoveryPending) return
    switch (recoveryProvider.type) {
      case 'codex-shared':
        void handleCodexReimport(recoveryProvider)
        break
      case 'codex-isolated':
        if (recoveryProvider.codexAuthMode === 'imported')
          void handleCodexReimport(recoveryProvider)
        else void handleCodexLogin()
        break
      case 'claude-shared':
        void handleClaudeSharedLogin()
        break
      case 'claude-isolated':
        void handleClaudeIsolatedBrowserLogin()
        break
      case 'xai-subscription':
        void handleXaiLogin()
        break
      default:
        onEditProvider(recoveryProvider)
    }
  }
  const recoveryUsesKey =
    recoveryProvider?.type === 'custom' || recoveryProvider?.type === 'official'
  const recoveryUsesImport =
    recoveryProvider?.type === 'codex-shared' || recoveryProvider?.codexAuthMode === 'imported'
  return (
    <div className="space-y-5 p-5">
      {recoveryProvider && !recoveryComplete ? (
        <Alert
          level="warning"
          title={recoveryProvider.name}
          description={
            recoveryUsesKey
              ? t('Update the saved credential, then test the connection.')
              : recoveryUsesImport
                ? t('Sign in to the Codex CLI, then re-import its login here.')
                : t('Sign in again to restore access to this account.')
          }
          actions={{
            primary: {
              label: recoveryUsesKey
                ? t('Update credential')
                : recoveryUsesImport
                  ? t('Re-import login')
                  : t('Sign in again'),
              onClick: recoverProvider,
              loading: recoveryPending
            }
          }}
        />
      ) : null}
      {/* Main model selection and reasoning effort share one section and one row, mirroring the
          scenario model selectors below. The Model field needs at least one provider; the effort
          control is always visible. */}
      <SettingsSection
        data-settings-anchor="model.main"
        title={t('Main model')}
        aria-label={t('Main model')}
        description={
          <>
            {t('The model that drives new agent sessions.')}{' '}
            {t(
              'Higher levels think longer, while lower levels respond faster. Choices follow the selected model and preserve relative strength when models change; some agent frameworks may approximate unsupported levels. Applies to subsequent requests.'
            )}
          </>
        }
      >
        <SettingsRow layout="model-effort" className="py-0 lg:grid-cols-[minmax(0,1fr)_auto]">
          {visibleProviders.length > 0 ? (
            <SettingsField label={t('Model')}>
              <ActiveModelSelect />
            </SettingsField>
          ) : null}
          {/* Not a SettingsField: a <label> would forward clicks to the segmented control's first
              radio option. The styling matches SettingsField's. */}
          <div className="grid min-w-0 gap-1.5 text-sm font-medium">
            <span>{t('Reasoning effort')}</span>
            <ReasoningEffortSelect />
          </div>
        </SettingsRow>
      </SettingsSection>

      {/* Subagent / Reviewer / Vision routing collapsed into a single accordion card. */}
      <ScenarioModelList onManageSpeech={onManageSpeech} onManageImages={onManageImages} />

      <SettingsSection
        title={t('Providers')}
        aria-label={t('Providers')}
        actionClassName="ml-auto"
        action={
          !showCodeBuddyAccounts && (
            <Button type="button" variant="outline" size="sm" onClick={onCreateProvider}>
              <Plus aria-hidden="true" />
              {t('Add provider')}
            </Button>
          )
        }
      >
        <ProviderList
          providers={visibleProviders}
          activeProviderId={activeProviderId}
          activeModel={activeModel}
          agentFrameworkId={agentFrameworkId}
          frameworkEndpoints={frameworkEndpoints}
          frameworkName={frameworkName}
          claudeSubscriptionProviderId={claudeSubscriptionProviderId}
          busyProviderId={busyProviderId}
          onEdit={onEditProvider}
          onDelete={setProviderPendingDeletion}
          onTest={(provider) => void handleTest(provider)}
          onRefreshModels={(provider) => void handleRefreshModels(provider)}
          isCodexLoginPending={isCodexLoginPending}
          onCancelCodexLogin={() => void cancelCodexLogin()}
          onLoginIsolatedCodex={() => void handleCodexLogin()}
          onLogoutIsolatedCodex={() => void handleCodexLogout()}
          onReimportCodexAuthentication={(provider) => void handleCodexReimport(provider)}
          isClaudeSharedLoginPending={isClaudeSharedLoginPending}
          onLoginSharedClaude={() => void handleClaudeSharedLogin()}
          onCancelSharedClaudeLogin={() => void cancelSharedClaudeLogin()}
          onLogoutSharedClaude={() => void handleClaudeSharedDisconnect()}
          isClaudeIsolatedLoginPending={isClaudeIsolatedLoginPending}
          onLoginIsolatedClaude={() => void handleClaudeIsolatedBrowserLogin()}
          onCancelIsolatedClaudeLogin={() => {
            // Explicit cancel: suppress the "Sign-in cancelled" error the browser flow would
            // otherwise surface when its promise resolves, and close the fallback paste modal.
            manualClaudePasteWonRef.current = true
            setIsClaudeSignInOpen(false)
            void cancelIsolatedClaudeLogin()
          }}
          onLoginIsolatedClaudePaste={() => setIsClaudeSignInOpen(true)}
          onLogoutIsolatedClaude={() => void handleClaudeLogout()}
          isXaiLoginPending={isXaiLoginPending}
          onLoginXai={() => void handleXaiLogin()}
          onCancelXaiLogin={handleCancelXaiLogin}
          onLogoutXai={() => void handleXaiLogout()}
        />
        {providerTestError ? (
          <Alert
            level="error"
            variant="inline"
            role="alert"
            className="mt-2"
            description={providerErrorCopy(providerTestError, t)}
          >
            <DiagnosticDetails
              detail={
                typeof providerTestError === 'string' || !providerTestError.detail
                  ? undefined
                  : localizeProviderResourceMessage(providerTestError.detail, t)
              }
            />
          </Alert>
        ) : null}
        {/* The add action lives with the list: a dashed ghost row appended after the last provider,
            matching the Available-group placeholder treatment. */}
        <SettingsListAddAction data-settings-anchor="model.add-provider" onClick={onCreateProvider}>
          {t('Add provider')}
        </SettingsListAddAction>
      </SettingsSection>
      {/* The Claude subscription's sign-in modal collects the pasted token. Closing it (without a
          successful paste) is a no-op for the store — the token only lands if the user confirms. */}
      <ClaudeIsolatedSignInModal
        open={isClaudeSignInOpen}
        onOpenChange={setIsClaudeSignInOpen}
        onSubmit={(token) => handleClaudeSignIn(token)}
        browserSignInPending={isClaudeIsolatedLoginPending}
      />
      <XaiOAuthSignInDialog
        open={Boolean(xaiSession)}
        session={xaiSession}
        error={providerTestError ? providerErrorCopy(providerTestError, t) : undefined}
        onCancel={handleCancelXaiLogin}
      />
      <AlertDialog.Root
        open={Boolean(providerPendingDeletion)}
        onOpenChange={(open) => {
          if (!open && !providerDeletionPending) setProviderPendingDeletion(undefined)
        }}
      >
        <AlertDialog.Portal>
          <AlertDialog.Overlay className={dialogOverlayClassName} />
          <AlertDialog.Content
            className={dialogPanelClassName('w-[min(520px,calc(100vw-2rem))] p-0')}
          >
            <div className={dialogHeaderClassName}>
              <AlertDialog.Title className={dialogTitleClassName}>
                {t('Delete {{provider}}?', { provider: dialogProvider?.name ?? '' })}
              </AlertDialog.Title>
            </div>
            <div className={dialogBodyClassName}>
              <AlertDialog.Description asChild>
                <div className={dialogDescriptionClassName}>
                  {dialogAffectedScenarios.length > 0 ? (
                    <>
                      <p>{t('Deleting this provider affects these scenario models:')}</p>
                      <ul className="mt-2 list-disc space-y-1 pl-5 text-foreground">
                        {dialogAffectedScenarios.map((scenario) => (
                          <li key={scenario.id}>{scenario.label}</li>
                        ))}
                      </ul>
                      <p className="mt-3">
                        {t(
                          'Keep their saved selections as unavailable, or reset them to use the main model.'
                        )}
                      </p>
                      {dialogAffectedScenarios.some((scenario) => scenario.id === 'vision') ? (
                        <p className="mt-2">
                          {t(
                            'For Vision, using the main model disables the separate fallback model.'
                          )}
                        </p>
                      ) : null}
                    </>
                  ) : (
                    t('This provider will be removed from Open-Science.')
                  )}
                </div>
              </AlertDialog.Description>
            </div>
            <div className={`${dialogFooterClassName} flex-wrap`}>
              <AlertDialog.Cancel asChild>
                <Button type="button" variant="outline" disabled={providerDeletionPending}>
                  {t('Cancel')}
                </Button>
              </AlertDialog.Cancel>
              {dialogAffectedScenarios.length > 0 ? (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={providerDeletionPending}
                    onClick={reassignAffectedScenario}
                  >
                    {t('Reassign first')}
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={providerDeletionPending}
                    onClick={() => void confirmProviderDeletion('preserve')}
                  >
                    {t('Keep unavailable')}
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={providerDeletionPending}
                    onClick={() => void confirmProviderDeletion('inherit')}
                  >
                    {t('Use main model')}
                  </Button>
                </>
              ) : (
                <Button
                  type="button"
                  variant="destructive"
                  disabled={providerDeletionPending}
                  onClick={() => void confirmProviderDeletion('preserve')}
                >
                  {t('Delete')}
                </Button>
              )}
            </div>
          </AlertDialog.Content>
        </AlertDialog.Portal>
      </AlertDialog.Root>
    </div>
  )
}

export { ProvidersPanel }
