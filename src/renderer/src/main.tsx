import { startBrowserLibrary } from '@/lib/browser/browser-library'
import { ApplicationStartup } from '@/components/ApplicationStartup'
import { DesktopRuntimeRecovery } from '@/components/desktop-runtime-recovery'
import { saveRuntimeDiagnostics } from '@/components/save-runtime-diagnostics'
import './assets/main.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { ApplicationErrorBoundary } from '@/components/application-error-boundary'
import { installStreamdown } from '@/components/streamdown/install-streamdown'
import { initI18n, prepareI18nLocale } from '@/i18n'
import { applyHtmlLang, resolveInitialLocale } from '@/lib/locale-preference'
import {
  applyInterfaceScale,
  isDesktopRenderer,
  resolveInterfaceScale
} from '@/lib/interface-scale'
import { applyTheme, resolveInitialTheme } from '@/lib/theme'
import { startNetworkMonitor } from '@/stores/network-store'
import { installRendererFailureDiagnostics } from './renderer-diagnostics'
import { useNavigationStore } from '@/stores/navigation-store'
import { useSettingsStore } from '@/stores/settings-store'
import { startLocalePreferenceSync } from '@/stores/locale-store'
import { useInterfaceScaleStore } from '@/stores/interface-scale-store'
import { WindowsTitleBar } from '@/components/WindowsTitleBar'
import { configureComposerDraftStorage } from '@/pages/workspace/composer-draft-storage'
import { ConnectMobileWindow } from '@/pages/connect-mobile/ConnectMobileWindow'

const rendererBootMark = 'open-science:renderer-boot-start'
performance.mark(rendererBootMark)

// Keep renderer JavaScript failures distinct from native renderer-process exits without relaying raw
// messages, stacks, URLs, or application state across preload. The bridge is Electron-only; the Web
// surface intentionally keeps this local diagnostics channel absent.
installRendererFailureDiagnostics({
  target: window,
  getSurface: () => {
    const settings = useSettingsStore.getState()
    if (settings.isSettingsOpen) return 'settings'
    if (settings.isLoaded && settings.onboardingCompletedAt === undefined) return 'onboarding'
    return useNavigationStore.getState().view
  },
  report: (report) => window.api.diagnostics?.reportRendererFailure(report)
})

// Apply the saved theme to <html> before the first paint so dark mode doesn't flash light on startup.
const stopBrowserLibrary = startBrowserLibrary()
import.meta.hot?.dispose(stopBrowserLibrary)
applyTheme(resolveInitialTheme())
const preparingInterfaceScale = applyInterfaceScale(resolveInterfaceScale()).catch(() => undefined)
// Install the shortcut subscription even when Settings has not been opened yet.
useInterfaceScaleStore.getState()

// Swallow file drops that miss an explicit dropzone: without this, Electron navigates the whole window
// to the dropped file (file://…), tearing down the app. Dropzones call stopPropagation/preventDefault
// themselves, so this only catches strays.
window.addEventListener('dragover', (event) => event.preventDefault())
window.addEventListener('drop', (event) => event.preventDefault())

// Load only the selected language before mounting, retaining a translated first app paint.
const initialLocale = resolveInitialLocale()
const isConnectMobileSurface = new URLSearchParams(window.location.search).has('connect-mobile')
const startRenderer = (): void => {
  if (isDesktopRenderer()) configureComposerDraftStorage('desktop-profile', 'profile')
  initI18n(initialLocale)
  applyHtmlLang(initialLocale)
  startLocalePreferenceSync()

  // Start connectivity monitoring (online/offline events + the initial reachability probe)
  // before React renders so indicators and the Network panel read a live store from first paint.
  if (!isConnectMobileSurface) startNetworkMonitor()

  // Install before React renders so Streamdown hooks work on first interaction.
  installStreamdown()

  const rendererRoot = createRoot(document.getElementById('root')!)
  performance.mark('open-science:renderer-root-created')
  performance.measure(
    'open-science:renderer-bootstrap',
    rendererBootMark,
    'open-science:renderer-root-created'
  )

  rendererRoot.render(
    <StrictMode>
      <WindowsTitleBar>
        <ApplicationErrorBoundary>
          {isConnectMobileSurface ? (
            <ConnectMobileWindow />
          ) : (
            <ApplicationStartup>
              <App />
              <DesktopRuntimeRecovery saveDiagnostics={saveRuntimeDiagnostics} />
            </ApplicationStartup>
          )}
        </ApplicationErrorBoundary>
      </WindowsTitleBar>
    </StrictMode>
  )
  performance.mark('open-science:renderer-render-scheduled')
}
const preparing = prepareI18nLocale(initialLocale)
{
  void Promise.all([preparing, preparingInterfaceScale])
    .then(startRenderer)
    .catch((error: unknown) => {
      initI18n('en')
      const StartupFailure = (): never => {
        throw error
      }
      createRoot(document.getElementById('root')!).render(
        <WindowsTitleBar>
          <ApplicationErrorBoundary>
            <StartupFailure />
          </ApplicationErrorBoundary>
        </WindowsTitleBar>
      )
    })
}
