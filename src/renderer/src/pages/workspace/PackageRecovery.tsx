import type { DiscoveredInterpreter } from '@aipoch/environment/contracts'
import { isEnvEnabled } from '../../../../shared/notebook-runtime'
import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSettingsStore } from '@/stores/settings-store'
import { Button } from '@/components/ui/button'
import { isRemoteWebSurface } from '@/lib/session-package-capabilities'
import { useNotebookMemoryNoticeStore } from '@/stores/notebook-memory-notice-store'
import type { PackageRetryTarget } from '../../../../shared/acp'
import type { NotebookSessionRequest } from '../../../../shared/notebook'

const PackageRecoveryContext = createContext<
  | {
      session: NotebookSessionRequest
      prepare?: (prompt: string, instructions: string, target: PackageRetryTarget) => void
      exportDiagnostics?: () => void
    }
  | undefined
>(undefined)

export const PackageRecoveryProvider = PackageRecoveryContext.Provider

type PackageRecoveryProps = {
  reason: 'kernel_in_use' | 'kernel_record_unreadable' | 'kernel_cleanup_unverified'
  input?: Record<string, unknown>
  target?: Record<string, unknown>
}

export function PackageRecovery(props: PackageRecoveryProps): React.JSX.Element | null {
  const controls = useContext(PackageRecoveryContext)
  if (!controls || isRemoteWebSurface()) return null
  return (
    <RecoveryActions
      key={JSON.stringify([controls.session, !!controls.prepare])}
      {...props}
      controls={controls}
    />
  )
}

function RecoveryActions({
  controls,
  reason,
  input,
  target
}: PackageRecoveryProps & {
  controls: NonNullable<React.ContextType<typeof PackageRecoveryContext>>
}): React.JSX.Element {
  const { t } = useTranslation()
  const openCompute = useNotebookMemoryNoticeStore((state) => state.openCompute)
  const [choices, setChoices] = useState<DiscoveredInterpreter[]>()
  const [checking, setChecking] = useState<{ selected?: string }>()
  const busy = checking !== undefined
  const rechecking = busy && checking.selected === undefined
  const pending = useRef<symbol | null>(null)
  const {
    session: { sessionId },
    prepare
  } = controls
  useLayoutEffect(
    () => () => {
      pending.current = null
    },
    []
  )
  const language = input?.language
  const canCheck =
    prepare &&
    input &&
    (language === 'python' || language === 'r') &&
    target?.language === language &&
    typeof target.runtimeId === 'string' &&
    target.runtimeId.length > 0 &&
    (target.selection === 'implicit-default' || target.selection === 'explicit-binding') &&
    (input.operation === undefined ||
      input.operation === 'install' ||
      input.operation === 'uninstall') &&
    Array.isArray(input.packages) &&
    input.packages.length > 0 &&
    input.packages.every((pkg) => typeof pkg === 'string') &&
    typeof window.api?.notebook?.state === 'function' &&
    typeof window.api?.runtime?.listEnvironments === 'function' &&
    typeof window.api.runtime.getEnablement === 'function'

  const check = async (selected?: string): Promise<void> => {
    if (!canCheck || pending.current) return
    const attempt = Symbol()
    pending.current = attempt
    setChecking({ selected })
    try {
      const [state, registry, enablement] = await Promise.all([
        window.api.notebook.state({ ...controls.session, deferImages: true, historyLimit: 1 }),
        window.api.runtime.listEnvironments(),
        window.api.runtime.getEnablement(language)
      ])
      if (pending.current !== attempt) return
      const binding = state.runtimeBindings?.[language]
      // First execution may bind the same default between refusal and recheck.
      const wasDefault =
        target.selection === 'implicit-default' && target.environmentName === `default-${language}`
      const matches = binding
        ? binding.runtimeId === target.runtimeId &&
          (binding.status ?? 'active') === 'active' &&
          (target.selection === 'explicit-binding' ||
            (wasDefault && binding.source === 'managed' && binding.provenance === 'app-managed'))
        : wasDefault
      const available = registry[language].filter(
        (env) =>
          env.language === language &&
          env.runnable &&
          isEnvEnabled(env, enablement) &&
          (env.provenance !== 'user-own' ||
            (enablement.installAuthorized[env.envId] &&
              (language !== 'r' || enablement.installLibraries?.[env.envId])))
      )
      const current = available.find(
        (env) => env.envId === target.runtimeId && (binding || env.provenance === 'app-managed')
      )
      if (
        !matches ||
        state.sessionId !== sessionId ||
        state.activeWrite ||
        state.activeRunId ||
        !current
      ) {
        setChoices([])
        return
      }
      const options =
        reason === 'kernel_record_unreadable' || input.operation === 'uninstall'
          ? [current]
          : available
      setChoices(options)
      const choice = options.find((env) => env.envId === selected)
      if (choice && selected) {
        const { packages, operation = 'install', usePip, installer, channels } = input
        const request = JSON.stringify({
          language,
          packages,
          operation,
          usePip,
          installer,
          channels
        })
        const retryTarget = { language: choice.language, runtimeId: choice.envId }
        const details = { runtime: choice.label, specs: (packages as string[]).join(', ') }
        const prompt =
          operation === 'uninstall'
            ? t(
                'Please retry removing {{specs}} from {{runtime}} once and verify the result.',
                details
              )
            : t(
                'Please retry installing {{specs}} in {{runtime}} once and verify the result.',
                details
              )
        if (selected !== current.envId) {
          prepare(
            [
              t('Switch to {{runtime}}.', details),
              t('Switching may restart the kernel and clear in-memory variables.'),
              prompt
            ].join(' '),
            t(
              'Only if this session still uses {{current}}, use {{tool}} for {{language}} with runtimeId {{runtime}}. After confirming the new binding, run {{manager}} once and verify the result. Request: {{request}}',
              {
                current: current.envId,
                manager: 'manage_packages',
                tool: binding ? 'notebook_switch_runtime' : 'notebook_bind_runtime',
                language,
                runtime: selected,
                request
              }
            ),
            retryTarget
          )
          return
        }
        prepare(
          prompt,
          t(
            'Only if this session still uses {{runtime}}, recheck with {{manager}} once and verify the result. Request: {{request}}',
            { runtime: selected, manager: 'manage_packages', request }
          ),
          retryTarget
        )
      }
    } catch {
      if (pending.current === attempt) setChoices([])
    } finally {
      if (pending.current === attempt) {
        pending.current = null
        setChecking(undefined)
      }
    }
  }
  return (
    <div className="flex flex-wrap gap-2">
      {canCheck && (
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          aria-busy={rechecking}
          onClick={() => void check()}
        >
          <span className="button-feedback" key={String(rechecking)}>
            {rechecking ? t('Checking…') : t('Recheck')}
          </span>
        </Button>
      )}
      {choices &&
        (choices.length ? (
          <>
            <span className="w-full text-xs">
              {t('Choose a runtime to draft a request for review.')}
            </span>
            {choices.length > 1 && (
              <>
                <span className="w-full text-xs">
                  {t('Switching may restart the kernel and clear in-memory variables.')}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => useSettingsStore.getState().openSettingsToPanel('runtimes')}
                >
                  {t('Runtimes')}
                </Button>
              </>
            )}
            {choices.map((env) => {
              const selected = checking?.selected === env.envId
              return (
                <Button
                  key={env.envId}
                  size="sm"
                  variant="outline"
                  className="h-auto max-w-full whitespace-normal py-1"
                  disabled={busy}
                  aria-busy={selected}
                  onClick={() => void check(env.envId)}
                >
                  <span
                    className="button-feedback min-w-0 [overflow-wrap:anywhere]"
                    key={String(selected)}
                  >
                    {selected ? t('Checking…') : env.label}
                  </span>
                </Button>
              )
            })}
          </>
        ) : (
          <span>
            {t('This environment is unavailable. Check Runtimes or choose another environment.')}
          </span>
        ))}
      {reason === 'kernel_in_use' &&
        openCompute &&
        typeof window.api?.notebook?.getProcessMonitor === 'function' && (
          <Button variant="outline" size="sm" onClick={() => openCompute(() => undefined)}>
            {t('Open Compute')}
          </Button>
        )}
      {controls.exportDiagnostics && (
        <Button variant="outline" size="sm" onClick={() => controls.exportDiagnostics?.()}>
          {t('Export diagnostics')}
        </Button>
      )}
    </div>
  )
}
