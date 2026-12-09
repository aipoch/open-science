import { Check } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Card } from '@/components/ui/card'
import { WorkflowDialogFrame } from '@/components/ui/workflow-dialog-frame'
import { cn } from '@/lib/utils'
import { DEFAULT_AGENT_FRAMEWORK_ID } from '../../../../shared/agent-framework-id'
import { APP } from '../../../../shared/app-config'
import type { ProviderView } from '../../../../shared/settings'
import type { StorageInfo } from '../../../../shared/storage'
import { useNotebookEnvStore } from '@/stores/notebook-env-store'
import { useSettingsStore } from '@/stores/settings-store'
import { selectAgentEnvironmentReady, selectFreeKiloActive } from './onboarding-readiness'
import {
  createEmptyProviderFormValue,
  selectedKindKey,
  type ProviderFormValue
} from '../settings/provider-form-value'
import { RuntimesPanel } from '../settings/RuntimesPanel'
import { AgentStep } from './AgentStep'
import { EnvironmentStep } from './EnvironmentStep'
import { LocationStep, type LocationDraft } from './LocationStep'
import { NotebookStep } from './NotebookStep'
import { OnboardingReadyStep, OnboardingWelcome } from './OnboardingEntry'
import type { OnboardingFailure } from './OnboardingErrorNotice'
import { onboardingErrorMessage } from './onboarding-error'
import { ProviderStep } from './ProviderStep'
import { useProviderStepOperation } from './use-provider-step-operation'

type WizardStep = 'environment' | 'agent' | 'provider' | 'notebook' | 'location'
type OnboardingWizardProps = {
  loadStorageInfo?: () => Promise<StorageInfo>
  showWelcome?: boolean
}

type EntryPhase = 'welcome' | 'connect' | 'ready' | 'advanced'

const defaultAgentReady = (): boolean => {
  const state = useSettingsStore.getState()
  return state.agentFrameworkId === DEFAULT_AGENT_FRAMEWORK_ID && selectAgentEnvironmentReady(state)
}

// Storage is chosen before either runtime step so a recommended Windows data drive is active when
// the app-managed Notebook environment is installed.
const STEP_ORDER: WizardStep[] = ['environment', 'location', 'agent', 'provider', 'notebook']

// The step id is a runtime value, so it can't be interpolated into a natural-language key.
const STEP_LABELS = {
  environment: 'Environment',
  agent: 'Agent runtime',
  provider: 'Model provider',
  notebook: 'Notebook runtime',
  location: 'Data location'
}
const loadStorageInfoFromBridge = (): Promise<StorageInfo> => window.api.storage.getInfo()
const WINDOWS_STORAGE_RECOMMENDATION_TIMEOUT_MS = 2_000

const windowsDriveLetter = (path: string): string | undefined => {
  const match = /^([a-z]):[\\/]/i.exec(path)
  return match?.[1].toUpperCase()
}

// On a fresh Windows setup, prefer the first usable data drive (D:, E:, F:, ...). Existing
// OpenScience folders are deliberately skipped: adopting historical data remains an explicit user
// choice through Browse rather than a silent onboarding default.
const findWindowsStorageDefault = async (
  storageInfo: StorageInfo,
  signal: AbortSignal
): Promise<LocationDraft | null> => {
  if (
    window.api.platform !== 'win32' ||
    !storageInfo.isDefault ||
    !storageInfo.canAutoSelectDataDrive
  ) {
    return null
  }

  const defaultDrive = windowsDriveLetter(storageInfo.defaultDataRoot)
  if (!defaultDrive) return null

  let drives: Awaited<ReturnType<typeof window.api.localFs.listDrives>>
  try {
    drives = await window.api.localFs.listDrives()
  } catch {
    return null
  }
  if (signal.aborted) return null

  const candidates = drives
    .map((drive) => ({ drive, letter: windowsDriveLetter(drive.path) }))
    .filter(
      (candidate): candidate is { drive: (typeof drives)[number]; letter: string } =>
        candidate.letter !== undefined &&
        candidate.letter >= 'D' &&
        candidate.letter !== defaultDrive
    )
    .sort((left, right) => left.letter.localeCompare(right.letter))

  for (const { drive } of candidates) {
    if (signal.aborted) return null
    try {
      const inspection = await window.api.storage.inspectDataRoot(drive.path)
      if (signal.aborted) return null
      if (inspection.kind === 'move' && inspection.targetWasAbsent === true) {
        return {
          chosenDataRoot: inspection.dataRoot,
          chosenKind: 'move',
          selection: inspection.selection
        }
      }
    } catch {
      // This is an opportunistic default. A failed probe must not block onboarding or surface an
      // error for a location the user never chose.
    }
  }

  return null
}

// Drive enumeration and candidate inspection cross the OS filesystem boundary, where a disconnected
// mapped drive may never settle. Recommendation is opportunistic, so bound the whole attempt and
// keep the already-loaded default instead of leaving the setup UI busy indefinitely.
const resolveWindowsStorageDefault = async (
  storageInfo: StorageInfo,
  signal: AbortSignal
): Promise<LocationDraft | null> => {
  const controller = new AbortController()
  const stopped = new Promise<null>((resolve) => {
    controller.signal.addEventListener('abort', () => resolve(null), { once: true })
  })
  const stop = (): void => controller.abort()
  if (signal.aborted) stop()
  else signal.addEventListener('abort', stop, { once: true })
  const timeout = setTimeout(stop, WINDOWS_STORAGE_RECOMMENDATION_TIMEOUT_MS)

  try {
    return await Promise.race([findWindowsStorageDefault(storageInfo, controller.signal), stopped])
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', stop)
  }
}

// The modal groups runtime and provider selection; the standalone recovery flow keeps its order.
const OnboardingProgress = ({
  step,
  compact = false
}: {
  step: WizardStep
  compact?: boolean
}): React.JSX.Element => {
  const { t } = useTranslation()
  const steps: WizardStep[] = compact ? ['location', 'agent', 'provider', 'notebook'] : STEP_ORDER
  const currentIndex = steps.indexOf(step)

  return (
    <ol
      aria-label={t('Setup progress')}
      className={
        compact ? 'onboarding-advanced-progress flex flex-wrap gap-x-6 gap-y-3' : 'mt-7 space-y-3'
      }
    >
      {steps.map((wizardStep, index) => {
        const state = index < currentIndex ? 'done' : index === currentIndex ? 'active' : 'upcoming'

        return (
          <li
            key={wizardStep}
            aria-current={state === 'active' ? 'step' : undefined}
            className={cn(
              'flex items-center gap-2 text-sm',
              state === 'active' ? 'font-medium text-text-000' : 'text-muted-foreground'
            )}
          >
            <span
              className={cn(
                'flex size-5 shrink-0 items-center justify-center rounded-full text-[11px]',
                state === 'active'
                  ? 'bg-primary font-medium text-primary-foreground'
                  : state === 'done'
                    ? 'border border-primary/40 text-primary'
                    : 'border border-border-300 bg-bg-000'
              )}
              aria-hidden="true"
            >
              {state === 'done' ? <Check className="size-3" strokeWidth={2.4} /> : index + 1}
            </span>
            <span>{t(STEP_LABELS[wizardStep])}</span>
          </li>
        )
      })}
    </ol>
  )
}

// First-run gate: inspect the host, choose where data lives, install the agent runtime, configure
// and validate a model provider, then optionally set up the notebook runtime — one focused step
// each. Completed users repair later environment regressions from the relevant Settings panel.
const OnboardingWizard = ({
  loadStorageInfo = loadStorageInfoFromBridge,
  showWelcome = false
}: OnboardingWizardProps): React.JSX.Element => {
  const { t } = useTranslation()
  const environmentCheck = useSettingsStore((state) => state.environmentCheck)
  const environmentCheckError = useSettingsStore((state) => state.environmentCheckError)
  const isCheckingEnvironment = useSettingsStore((state) => state.isCheckingEnvironment)
  const checkEnvironment = useSettingsStore((state) => state.checkEnvironment)
  const notebookSettingsOpen = useSettingsStore(
    (state) => state.isSettingsOpen && state.pendingSettingsIntent?.route.panel === 'runtimes'
  )
  const closeSettings = useSettingsStore((state) => state.closeSettings)
  // First-time setup always starts on the visible environment summary, even when every check has
  // already passed. The user explicitly continues to agent setup after reviewing it.

  const envInit = useNotebookEnvStore((s) => s.init)
  const completeOnboarding = useSettingsStore((state) => state.completeOnboarding)
  const addOnboardingKiloProvider = useSettingsStore((state) => state.addOnboardingKiloProvider)
  const notebookProvisioning = useNotebookEnvStore(
    (s) => s.status.provisioning || Object.values(s.byLang).some((state) => state?.preparing)
  )

  const [step, setStep] = useState<WizardStep>('environment')
  const [entryPhase, setEntryPhase] = useState<EntryPhase>(showWelcome ? 'welcome' : 'advanced')
  const [advancedKind, setAdvancedKind] = useState<string>()
  const [readySource, setReadySource] = useState<'connect' | 'advanced'>('connect')
  const runtimeReady = useSettingsStore(selectAgentEnvironmentReady)
  const [skipError, setSkipError] = useState<OnboardingFailure>()
  const dialogRef = useRef<HTMLDivElement>(null)
  const previousDialogFocus = useRef<HTMLElement | null>(null)
  const providerOperation = useProviderStepOperation()
  const { begin: beginProviderOperation, finish: finishProviderOperation } = providerOperation
  const stepCard = useRef<HTMLDivElement>(null)
  const previousStep = useRef(step)
  useEffect(() => {
    if (previousStep.current === step) return
    previousStep.current = step
    // Settings-backed steps already own an h2. Keep focus scoped to the wizard and only move it
    // when the step changes, never when async checks or form inputs update.
    const heading = stepCard.current?.querySelector('h2')
    if (heading) {
      heading.tabIndex = -1
      heading.focus()
    }
  }, [step])
  // The provider draft lives here (not in ProviderStep) so going Back and returning keeps it.
  const [providerDraft, setProviderDraft] = useState<{
    value: ProviderFormValue
    providerId?: string
    savedLocalProvider?: ProviderView
    generation: number
  }>(() => ({ value: createEmptyProviderFormValue(), generation: 0 }))
  const setFormValue = useCallback<React.Dispatch<React.SetStateAction<ProviderFormValue>>>(
    (update) => {
      setProviderDraft((current) => {
        const value = typeof update === 'function' ? update(current.value) : update
        if (value === current.value) return current
        const changedKind =
          value.type !== current.value.type ||
          selectedKindKey(value) !== selectedKindKey(current.value)
        return changedKind ? { value, generation: current.generation + 1 } : { ...current, value }
      })
    },
    []
  )
  const recordSavedProvider = (providerId: string | undefined): void => {
    const savedLocalProvider = useSettingsStore
      .getState()
      .providers.find((provider) => provider.id === providerId && provider.localPresetId)
    // A response for an abandoned provider kind cannot attach its identity to the new draft.
    setProviderDraft((current) =>
      current.generation === providerDraft.generation
        ? { ...current, providerId, savedLocalProvider }
        : current
    )
  }
  // Fetched once, up front, so Location has the default to show and a post-selection relaunch can
  // resume after the already-completed storage step.
  const [dataRootInfo, setDataRootInfo] = useState<StorageInfo | null>(null)
  const [dataRootError, setDataRootError] = useState<string | undefined>(undefined)
  // Like the provider draft, the data-location choice belongs to the stable shell so Back/Continue
  // does not discard it when LocationStep unmounts.
  const [locationDraft, setLocationDraft] = useState<LocationDraft>({
    chosenDataRoot: '',
    chosenKind: null
  })
  const [didResolveStorageDefault, setDidResolveStorageDefault] = useState(false)
  const didResolveStorageResume = useRef(false)
  // A slow automatic drive probe must never overwrite a location the user explicitly browsed to
  // (or their explicit reset back to the system default).
  const locationDraftTouched = useRef(false)
  const handleLocationDraftChange = useCallback((draft: LocationDraft): void => {
    locationDraftTouched.current = true
    setDidResolveStorageDefault(true)
    setLocationDraft(draft)
  }, [])
  const suppressStorageResume = useCallback((): void => {
    didResolveStorageResume.current = true
  }, [])
  const leaveLocation = useCallback((nextStep: 'environment' | 'agent'): void => {
    // Leaving freezes the displayed choice. The effect cleanup stops the renderer-side probe, and
    // marking it resolved prevents Back/return loops from accumulating uncancellable IPC requests.
    didResolveStorageResume.current = true
    if (nextStep !== 'environment') locationDraftTouched.current = true
    setDidResolveStorageDefault(true)
    setStep(nextStep)
  }, [])
  const [relaunchError, setRelaunchError] = useState<string | undefined>(undefined)
  // Relaunching replaces the whole wizard with a bare screen — owned here because LocationStep
  // unmounts (and the layout disappears) while it is in flight.
  const [isRelaunching, setIsRelaunching] = useState(false)

  const openAdvancedEntry = (nextStep: 'location' | 'agent' | 'provider'): void => {
    setAdvancedKind(undefined)
    setStep(nextStep)
    setEntryPhase('advanced')
  }

  const browseProviders = async (): Promise<void> => {
    if (!dataRootInfo || dataRootError || dataRootInfo.dataRootMissing) {
      openAdvancedEntry('location')
      return
    }
    if (!beginProviderOperation()) return
    try {
      // Keep the active data folder. A different drive or an adopted folder requires a restart
      // and explicit confirmation in LocationStep.
      handleLocationDraftChange({ chosenDataRoot: '', chosenKind: null })
      setRelaunchError(undefined)
      const settings = useSettingsStore.getState()
      if (settings.agentFrameworkId !== DEFAULT_AGENT_FRAMEWORK_ID) {
        await settings.setAgentFramework(DEFAULT_AGENT_FRAMEWORK_ID)
      }
      if (!defaultAgentReady()) await settings.checkEnvironment({ force: true })
      openAdvancedEntry(defaultAgentReady() ? 'provider' : 'agent')
    } catch {
      // AgentStep owns framework selection and recovery from a failed switch or check.
      openAdvancedEntry('agent')
    } finally {
      finishProviderOperation()
    }
  }
  const openReadyEntry = useCallback((): void => {
    setReadySource('connect')
    setEntryPhase('ready')
  }, [])
  const skipEntry = useCallback(async (): Promise<void> => {
    if (!beginProviderOperation()) return
    setSkipError(undefined)
    try {
      await addOnboardingKiloProvider()
      if (!selectFreeKiloActive(useSettingsStore.getState())) {
        throw new Error(t('Could not save provider.'))
      }
      await completeOnboarding()
    } catch (error) {
      setSkipError({
        summary: t('Could not skip setup. You can retry or use Advanced options.'),
        details: onboardingErrorMessage(error, 'addOnboardingKiloProvider / completeOnboarding')
      })
      setEntryPhase('connect')
      finishProviderOperation()
    }
  }, [
    addOnboardingKiloProvider,
    beginProviderOperation,
    completeOnboarding,
    finishProviderOperation,
    t
  ])

  useEffect(() => {
    if (!showWelcome) return
    return () => {
      previousDialogFocus.current?.focus()
      previousDialogFocus.current = null
    }
  }, [showWelcome])

  useEffect(() => {
    if (!showWelcome) return

    const dialog = dialogRef.current
    if (!dialog) return
    if (!previousDialogFocus.current && document.activeElement instanceof HTMLElement) {
      previousDialogFocus.current = document.activeElement
    }

    const focusable = (): HTMLElement[] =>
      Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
        )
      ).filter((element) => !element.closest('[inert]'))
    // Entry focus belongs to the shell, not the first provider action (which reveals its card).
    dialog.focus()

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        if (entryPhase === 'connect') {
          dialog.querySelector<HTMLButtonElement>('[data-onboarding-action="skip"]')?.click()
        } else if (entryPhase === 'ready') {
          dialog.querySelector<HTMLButtonElement>('[data-onboarding-action="finish"]')?.click()
        } else if (entryPhase === 'welcome') void skipEntry()
        return
      }
      if (event.key !== 'Tab') return
      const items = focusable()
      if (items.length === 0) {
        event.preventDefault()
        dialog.focus()
        return
      }
      const first = items[0]
      const last = items[items.length - 1]
      if (
        event.shiftKey &&
        (document.activeElement === first || document.activeElement === dialog)
      ) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }

    dialog.addEventListener('keydown', handleKeyDown)
    return () => dialog.removeEventListener('keydown', handleKeyDown)
  }, [entryPhase, showWelcome, skipEntry])

  const didRequestCheck = useRef(false)
  const didKickEnv = useRef(false)
  // Fetch the current data location once, up front, for Location display and relaunch resume.
  const handleDataRootInfoSuccess = useCallback(
    (info: StorageInfo): void => {
      setDataRootInfo(info)
      setDataRootError(undefined)
      // A non-default root is the durable resume signal after Location persisted the selected drive
      // and relaunched. Restore both the entry dialog and the first unfinished step.
      if (!didResolveStorageResume.current) {
        didResolveStorageResume.current = true
        if (!info.isDefault && !info.dataRootMissing && !locationDraftTouched.current) {
          if (showWelcome) setEntryPhase('advanced')
          setStep('agent')
        }
      }
    },
    [showWelcome]
  )
  const handleDataRootInfoFailure = useCallback((error: unknown): void => {
    setDataRootError(
      onboardingErrorMessage(error, 'Could not load the default data location. Please try again.')
    )
  }, [])
  const retryDataRootInfo = useCallback((): void => {
    setDataRootError(undefined)
    void loadStorageInfo().then(handleDataRootInfoSuccess, handleDataRootInfoFailure)
  }, [handleDataRootInfoFailure, handleDataRootInfoSuccess, loadStorageInfo])

  useEffect(() => {
    void loadStorageInfo().then(handleDataRootInfoSuccess, handleDataRootInfoFailure)
  }, [handleDataRootInfoFailure, handleDataRootInfoSuccess, loadStorageInfo])

  useEffect(() => {
    if (
      step !== 'location' ||
      !dataRootInfo ||
      didResolveStorageDefault ||
      locationDraftTouched.current
    ) {
      return
    }

    let cancelled = false
    const controller = new AbortController()
    void resolveWindowsStorageDefault(dataRootInfo, controller.signal).then((recommendedDraft) => {
      if (cancelled || locationDraftTouched.current) return

      if (recommendedDraft) {
        setLocationDraft((current) => (current.chosenDataRoot ? current : recommendedDraft))
      }
      setDidResolveStorageDefault(true)
    })

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [dataRootInfo, didResolveStorageDefault, step])

  const isResolvingStorageDefault =
    step === 'location' &&
    window.api.platform === 'win32' &&
    dataRootError === undefined &&
    (dataRootInfo === null ||
      (dataRootInfo.isDefault && dataRootInfo.canAutoSelectDataDrive && !didResolveStorageDefault))

  // App starts this check on every launch. This local fallback also keeps the wizard self-contained in
  // tests or alternate entry surfaces where it may be mounted without App as its parent.
  useEffect(() => {
    if (
      !environmentCheck &&
      !environmentCheckError &&
      !isCheckingEnvironment &&
      !didRequestCheck.current
    ) {
      didRequestCheck.current = true
      void checkEnvironment()
    }
  }, [environmentCheck, environmentCheckError, isCheckingEnvironment, checkEnvironment])

  // Detect-only: hydrate the env store so the Notebook step's status/progress row reflects the real
  // managed-python state, but do NOT auto-provision here. A fresh env is built lazily on first
  // notebook use. Guarded so re-renders don't refire it.
  useEffect(() => {
    if (didKickEnv.current) return
    didKickEnv.current = true
    void envInit()
  }, [envInit])

  const stepContent = (
    <>
      {/* Each step owns its validation gate and advances only through its callback. The shell
          owns cross-step drafts so Back/Continue never discards provider or location input. */}
      {step === 'environment' ? (
        <EnvironmentStep onContinue={() => setStep('location')} />
      ) : step === 'location' ? (
        <LocationStep
          dataRootInfo={dataRootInfo}
          dataRootError={dataRootError}
          locationDraft={locationDraft}
          onLocationDraftChange={handleLocationDraftChange}
          relaunchError={relaunchError}
          onRelaunchErrorChange={setRelaunchError}
          onRetryDataRootInfo={retryDataRootInfo}
          onInteractionStart={suppressStorageResume}
          onBack={() => {
            leaveLocation('environment')
            if (showWelcome) setEntryPhase('connect')
          }}
          onContinue={() => leaveLocation('agent')}
          isResolvingDefaultLocation={isResolvingStorageDefault}
          setIsRelaunching={setIsRelaunching}
        />
      ) : step === 'agent' ? (
        <AgentStep
          inDialog={showWelcome}
          onBack={() => setStep('location')}
          onContinue={() => setStep('provider')}
        />
      ) : step === 'provider' ? (
        <ProviderStep
          operation={providerOperation}
          formValue={providerDraft.value}
          setFormValue={setFormValue}
          providerId={providerDraft.providerId}
          savedLocalProvider={providerDraft.savedLocalProvider}
          onProviderSaved={recordSavedProvider}
          picker={showWelcome ? { kind: advancedKind, select: setAdvancedKind } : undefined}
          onBack={() => setStep('agent')}
          onAdvance={() => setStep('notebook')}
          canContinue={!showWelcome || runtimeReady}
        />
      ) : step === 'notebook' ? (
        <NotebookStep
          onBack={() => setStep('provider')}
          onComplete={
            showWelcome
              ? () => {
                  setReadySource('advanced')
                  setEntryPhase('ready')
                }
              : undefined
          }
        />
      ) : null}
    </>
  )

  if (isRelaunching) {
    return (
      <main className="flex h-svh items-center justify-center bg-bg-10 text-text-000">
        <p className="text-sm text-text-100">{t('Setting up your workspace…')}</p>
      </main>
    )
  }

  const notebookSettingsDialog = notebookSettingsOpen ? (
    <WorkflowDialogFrame
      title={t('Runtimes')}
      busy={notebookProvisioning}
      onClose={closeSettings}
      footer={null}
    >
      <RuntimesPanel
        showLocalShell={false}
        title={t('Notebook runtimes')}
        description={t(
          'Choose which Python and R environments notebooks and the Agent can use. App-managed environments are enabled by default.'
        )}
      />
    </WorkflowDialogFrame>
  ) : null

  if (showWelcome) {
    return (
      <main className="relative grid min-h-svh place-items-center overflow-hidden isolate bg-transparent text-text-000">
        <div className="fixed inset-0 z-0 bg-foreground/28" aria-hidden="true" />
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label={t('Open-Science onboarding')}
          tabIndex={-1}
          className={cn(
            'relative z-1 max-h-[min(840px,calc(100svh_-_1.5rem))] overflow-hidden rounded-[1.25rem] border-0 bg-bg-000 shadow-onboarding-shell outline-none transition-[width,max-height] duration-520 ease-onboarding motion-reduce:transition-none onboarding-narrow:w-[calc(100vw_-_1rem)] onboarding-narrow:max-h-[calc(100svh_-_1rem)] onboarding-narrow:rounded-2xl',
            entryPhase === 'welcome' && 'w-[min(650px,calc(100vw_-_2rem))]',
            entryPhase === 'connect' && 'w-[min(1200px,calc(100vw_-_1.5rem))]',
            entryPhase === 'advanced' &&
              'w-[min(1040px,calc(100vw_-_2rem))] h-[min(760px,calc(100svh_-_2rem))]',
            entryPhase === 'ready' && 'w-[min(900px,calc(100vw_-_2rem))] overflow-y-auto'
          )}
        >
          {entryPhase === 'welcome' ? (
            <OnboardingWelcome
              onNext={() => {
                suppressStorageResume()
                setEntryPhase('connect')
              }}
            />
          ) : entryPhase === 'connect' ? (
            <ProviderStep
              operation={providerOperation}
              variant="quick"
              formValue={providerDraft.value}
              setFormValue={setFormValue}
              providerId={providerDraft.providerId}
              savedLocalProvider={providerDraft.savedLocalProvider}
              onProviderSaved={recordSavedProvider}
              onBack={() => setEntryPhase('welcome')}
              onAdvance={openReadyEntry}
              onAdvanced={() => openAdvancedEntry('location')}
              onBrowseProviders={dataRootInfo || dataRootError ? browseProviders : undefined}
              onSkip={skipEntry}
              skipError={skipError && { ...skipError, onDismiss: () => setSkipError(undefined) }}
            />
          ) : entryPhase === 'advanced' ? (
            <section className="flex h-full flex-col" data-onboarding-entry="advanced">
              <header className="shrink-0 pt-6 px-6 pb-5 border-b border-b-border">
                <h1 className="m-0 mb-4 font-onboarding-serif text-[1.65rem]">
                  {t('Advanced options')}
                </h1>
                <OnboardingProgress step={step} compact />
              </header>
              <div
                ref={stepCard}
                className="[&_:is(h2,h3)]:text-[1.0625rem] [&_:is(h2,h3)]:leading-6 [&_:is(h2,h3)]:font-medium flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
              >
                {stepContent}
              </div>
            </section>
          ) : (
            <OnboardingReadyStep
              onBack={() => setEntryPhase(readySource)}
              onStart={completeOnboarding}
            />
          )}
        </div>
        {notebookSettingsDialog}
      </main>
    )
  }

  return (
    <main className="h-svh overflow-y-auto bg-bg-10 text-text-000">
      <div className="mx-auto min-h-full w-full max-w-[1040px] px-4 py-5 sm:px-8 sm:py-7">
        <a
          href={APP.links.website}
          target="_blank"
          rel="noreferrer"
          className="font-serif text-[26px] font-medium leading-none tracking-[-0.02em] text-text-000 transition-colors duration-150 ease-out hover:text-text-100"
        >
          Open-Science
        </a>

        <div
          data-onboarding-layout="split"
          className="mt-8 grid grid-cols-1 gap-6 md:mt-12 md:grid-cols-[240px_minmax(0,1fr)] md:gap-10"
        >
          <section aria-labelledby="onboarding-introduction-title" className="md:pt-2">
            <p className="text-[11px] font-medium text-muted-foreground">{t('FIRST-TIME SETUP')}</p>
            <h1
              id="onboarding-introduction-title"
              className="mt-2 font-serif text-[28px] leading-[1.15] font-medium text-text-000"
            >
              {t('Set up your research workspace.')}
            </h1>
            <p className="mt-3 max-w-60 text-sm leading-5 text-muted-foreground">
              {t(
                'A quick host check confirms this computer is ready, then you choose where your data lives before connecting the model you want to use.'
              )}
            </p>
            <OnboardingProgress step={step} />
          </section>

          {/* One stable work surface keeps the setup steps aligned as their content changes. */}
          <Card
            ref={stepCard}
            className="min-h-[420px] gap-0 rounded-lg bg-bg-000 py-0 shadow-card ring-1 ring-border-200"
          >
            {stepContent}
          </Card>
        </div>
      </div>
      {notebookSettingsDialog}
    </main>
  )
}

export { OnboardingWizard }
