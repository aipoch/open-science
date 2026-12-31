import { beforeAll, describe, expect, it, vi } from 'vitest'

import type { ApplicationEventChannel } from '../main/application-events'
import { REMOTE_LOCAL_ONLY_RPC_CHANNELS } from '../main/web-service/http-server'
import { RENDERER_CONTRACT_CATALOG } from './renderer-contract-catalog'
import { WEB_EVENT_CHANNELS, WEB_INVOKE_CHANNELS } from './web-api-map.generated'
import { WEB_RPC_ALLOWED_CHANNELS, WEB_RPC_UNAVAILABLE_CHANNELS } from './web-rpc-contract'

const { exposeMock } = vi.hoisted(() => ({ exposeMock: vi.fn() }))

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: exposeMock },
  ipcRenderer: {
    invoke: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
    send: vi.fn()
  },
  net: { fetch: vi.fn() },
  webUtils: { getPathForFile: vi.fn() }
}))

type GroupedInventory = Readonly<Record<string, readonly string[]>>

const expand = (groups: GroupedInventory, separator: string): string[] =>
  Object.entries(groups).flatMap(([prefix, names]) =>
    names.map((name) => (prefix ? `${prefix}${separator}${name}` : name))
  )

const expectSameSet = (actual: Iterable<string>, expected: Iterable<string>): void => {
  const actualValues = [...actual]
  const expectedValues = [...expected]

  expect(new Set(actualValues).size).toBe(actualValues.length)
  expect(new Set(expectedValues).size).toBe(expectedValues.length)
  expect(actualValues.sort()).toEqual(expectedValues.sort())
}

type InstalledWebEventChannel = (typeof WEB_EVENT_CHANNELS)[keyof typeof WEB_EVENT_CHANNELS]
type InstalledButNotDeliveredEventChannel = Exclude<
  InstalledWebEventChannel,
  ApplicationEventChannel
>

const INSTALLED_BUT_NOT_DELIVERED_EVENTS = {} as const satisfies Record<
  InstalledButNotDeliveredEventChannel,
  true
>

// These Electron preload functions are intentionally desktop-only or use shapes the AST generator
// does not recognize. T1b must make each omission explicit.
const GENERATED_SOURCE_OMISSIONS = [
  'artifacts.onReproducibilityCheckChanged',
  'acp.continueNotebookExecution',
  'acp.setForegroundSessions',
  'update.openProcessManager',
  'researchVideo.onActivityChanged',
  'packageAttachments.expandDroppedPaths',
  'packageAttachments.cancelDroppedPaths',
  'packageAttachments.resourceStatus',
  'packagePresentation.getState',
  'packagePresentation.onStateChanged',
  'packagePresentation.cancelTransfer',
  'runtimeStartup.getState',
  'runtimeStartup.stopAndContinue',
  'runtimeStartup.recover',
  'runtimeStartup.quit',
  'runtimeStartup.onStateChanged',
  'databaseStartup.getState',
  'databaseStartup.onStateChanged',
  'databaseStartup.quit',
  'databaseStartup.retry',
  'desktopRuntime.getState',
  'desktopRuntime.onStateChanged',
  'desktopRuntime.quit',
  'desktopRuntime.quitAndReopen',
  'desktopRuntime.reconciled',
  'desktopRuntime.reconnect',
  'diagnostics.reportRendererFailure',
  'getRuntimeVersions',
  'handoff.list',
  'handoff.onChanged',
  'handoff.retry',
  'locale.initialize',
  'locale.onChanged',
  'locale.setPreference',
  'network.checkConnectivity',
  'network.getInfo',
  'network.onSystemResumed',
  'notifications.getDesktopAvailability',
  'notifications.onOpenSession',
  'notifications.onViewProbe',
  'notifications.sendTest',
  'notifications.syncViewState',
  'officePreview.attachFrame',
  'pdfTranslation.deleteEdition',
  'pdfTranslation.listEditions',
  'pdfTranslation.selectEdition',
  'pdfTranslation.readCheckpoint',
  'pdfTranslation.recordLayout',
  'pdfTranslation.saveSnapshot',
  'pdfTranslation.skip',
  'pdfTranslation.begin',
  'pdfTranslation.cancelPdf',
  'pdfTranslation.generatePdf',
  'pdfTranslation.translate',
  'pdfTranslation.close',
  'officePreview.close',
  'officePreview.onState',
  'officePreview.open',
  'officePreview.reportState',
  'pptxDraft.accept',
  'pptxDraft.get',
  'pptxDraft.reject',
  'pptxEdit.apply',
  'pptxEdit.close',
  'pptxEdit.open',
  'pptxEdit.save',
  'previewContextMenu.onRequested',
  'remoteAccess.detect',
  'remoteAccess.disable',
  'remoteAccess.refreshOffer',
  'remoteAccess.selectLanAddress',
  'remoteAccess.setMode',
  'remoteAccess.setPinggyRegion',
  'remoteAccess.setPinggyToken',
  'resourceRecording.getState',
  'resourceRecording.onChanged',
  'resourceRecording.start',
  'resourceRecording.stop',
  'sessions.sendFlushResponse',
  'settings.exportCustomServerTemplate',
  'settings.onSessionSecretsChanged',
  'settings.onWslSetupChanged',
  'settings.sessionSecrets',
  'settings.selectCustomServerTemplate',
  'settings.teamCallPoints',
  'sourcePreview.data',
  'sourcePreview.onBrowserEvent',
  'sourcePreview.onContextMenu',
  'sourcePreview.onNavigationBlocked',
  'specialist.exportContributionTemplate',
  'specialist.onMarketplaceDownloadProgress',
  'specialist.onPendingSwitch',
  'specialist.savePackageReport',
  'specialist.selectPackage',
  'update.setAutomaticDownloads',
  'uploads.onTransferProgress',
  'window.announceInterfaceScaleShortcutReady',
  'window.announceWindowFindAppearance',
  'window.announceWindowFindContentReady',
  'window.announceWindowFindQueryReady',
  'window.announceWindowFindReady',
  'window.clearFind',
  'window.closeFind',
  'window.findInPage',
  'window.isFullScreen',
  'window.microphoneAccess',
  'window.onCloseActivePane',
  'window.onCloseConfirmDismiss',
  'window.onCloseConfirmRequest',
  'window.onFindInPageResult',
  'window.onFullScreenChanged',
  'window.onFindInOffice',
  'window.onHideWindowFind',
  'window.onInterfaceScaleShortcut',
  'window.onInterfaceScaleShortcutIntent',
  'window.onShowWindowFind',
  'window.onWindowFindAppearance',
  'window.onWindowFindQuery',
  'window.onWindowFindRefreshDone',
  'window.openConnectMobile',
  'window.openMicrophoneSettings',
  'window.refreshWindowFind',
  'window.sendCloseConfirmResponse',
  'window.setZoomFactor',
  'window.showTitleBarMenu',
  'window.updateTitleBar'
] as const

const BROWSER_NATIVE_CALLABLE_PATHS = [
  'artifacts.openInBrowser',
  'getRuntimeVersions',
  'saveBlobFile',
  'saveManagedFile',
  'window.close'
] as const

const WEB_UNAVAILABLE_CHANNELS = [
  'artifacts:open-in-browser',
  'file:artifact-save-progress',
  'file:cancel-artifact-save',
  'file:save-blob',
  'file:save-managed',
  'file:save-project-artifacts',
  'file:save-session-artifacts',
  'sessions:cancel-diagnostics',
  'sessions:inspect-diagnostics',
  'sessions:export-diagnostics',
  'sessions:open-recovery-folder',
  'uploads:stage-local-file',
  'window:close'
] as const

const REMOTE_LOCAL_ONLY_CHANNELS: GroupedInventory = {
  caseAttachments: ['close', 'open', 'progress', 'read'],
  'local-models': ['prepare-transcription', 'transcribe', 'cancel-transcription'],
  connectors: ['credential-replay-pending', 'credential-respond'],
  literature: ['team'],
  speech: ['cancel-read-answer', 'read-answer-pcm-chunk', 'read-answer-segment'],
  specialist: [
    'cancel-handoff',
    'create',
    'duplicate',
    'export-preview',
    'export-save',
    'get-handoff-events',
    'marketplace-download-progress-get',
    'marketplace-source-inspect-github',
    'marketplace-source-add',
    'marketplace-source-remove',

    'resolve-session-specialist',
    'retry-handoff'
  ],
  'background-result-delivery': ['session-activity', 'project-activity'],
  artifacts: [
    'cancel-reproducibility-check',
    'clear-reproducibility-outputs',
    'create-environment-from-lock',
    'describe-environment-lock',
    'export-environment-lock',
    'export-reproducibility-receipt',
    'get-reproducibility-check',
    'get-reproducibility-check-log',
    'get-reproducibility-output-storage',
    'import-environment-lock',
    'list-reproducibility-receipts',
    'open-file',
    'read-reproducibility-output',
    'session-reproducibility',
    'start-reproducibility-check'
  ],
  cli: ['install', 'uninstall'],
  compute: [
    'account-status',
    'cancel-account-connection',
    'change-authentication',
    'connect-account',
    'create-hosted-target',
    'create-kubernetes-target',
    'create-modal-target',
    'create-password',
    'create-ray-target',
    'disconnect-account',
    'download',
    'jobs:set-remote-cleanup',
    'list-ray-tokens',
    'password-capability',
    'python-runtime:get',
    'python-runtime:select',
    'remove-ray-token',
    'reset-password',
    'reveal-in-folder',
    'set-ray-token',
    'update-target',
    'use-local-account',
    'verify-target'
  ],
  'local-fs': [
    'get-roots',
    'grant-root',
    'granted-roots:list',
    'granted-roots:remove',
    'granted-roots:set-access',
    'list-dir',
    'list-drives',
    'open-in-browser',
    'open-path',
    'read-preview',
    'reveal'
  ],
  logs: ['get-status', 'open-file', 'reveal-in-folder'],
  'managed-file-versions': ['cancel-diff', 'diff-text', 'save-binary-edit', 'save-text-edit'],
  'notebook-env': ['cancel', 'provision', 'repair'],
  notebook: ['export-ipynb', 'export-ipynb-all', 'process-monitor', 'terminate-monitored-process'],
  'preview-resources': [
    'cancel-research-video-export',
    'export-research-video',
    'research-video-progress'
  ],
  'remote-access': ['probe'],
  'research-video': ['active-sessions', 'remove'],
  sessions: [
    'export-conversation',
    'fork',
    'export-package',
    'import-package',
    'package-operation',
    'org-case-cancel-import',
    'org-case-detail',
    'org-case-import',
    'org-cases-list',
    'use-case-catalog',
    'use-case-has-attachments',
    'use-case-introduction'
  ],
  runtime: [
    'pick-interpreter',
    'register-interpreter',
    'set-agent-environment-creation-enabled',
    'set-environment-enabled',
    'set-install-authorized',
    'set-sandbox-access',
    'unregister-interpreter'
  ],
  settings: [
    'import-agent-home-skills',
    'inspect-skill-marketplace-source',
    'add-skill-marketplace-source',
    'remove-skill-marketplace-source',
    'list-agent-home-skills',
    'preview-agent-home-skill',
    'organization-skill',
    'resolve-skill-document',
    'add-custom-server',
    'authenticate-custom-server',
    'authenticate-device-credential',
    'begin-xai-oauth-login',
    'cancel-claude-login',
    'cancel-codex-login',
    'cancel-custom-server-authentication',
    'cancel-device-credential-authentication',
    'cancel-isolated-claude-login',
    'cancel-xai-oauth-login',
    'codebuddy-account',
    'create-device-credential',
    'create-wsl-support-handoff',
    'disconnect-custom-server',
    'disconnect-device-credential',
    'export-skill',
    'get-classification',
    'get-image-models',
    'get-speech-models',
    'cancel-speech-test',
    'get-github-token-status',
    'get-local-shell-runtime-preference',
    'get-notebook-network-status',
    'get-wsl-setup-status',
    'get-wsl2-bash-preview-status',
    'install-claude',
    'install-codebuddy',
    'install-codex',
    'install-missing-wsl-dependencies',
    'install-notebook-network',
    'cancel-notebook-network-setup',
    'install-opencode',
    'install-pi',
    'install-recommended-wsl-distro',
    'install-wsl-platform',
    'lab-begin-login',
    'lab-cancel-login',
    'lab-check',
    'lab-logout',
    'lab-refresh',
    'lab-set-server',
    'lab-wait-login',
    'list-device-credentials',
    'login-isolated-claude',
    'login-isolated-claude-browser',
    'login-isolated-codex',
    'login-shared-claude',
    'logout-isolated-claude',
    'logout-isolated-codex',
    'logout-shared-claude',
    'logout-xai-oauth',
    'open-wsl-terminal',
    'preview-custom-server-template-export',
    'probe-wsl-setup',
    'refresh-image-model-catalog',
    'remove-custom-server',
    'remove-device-credential',
    'remove-github-token',
    'remove-notebook-network',
    'restore-codex-subscription-transport',
    'retry-connector-projection',
    'retry-custom-server',
    'review-notebook-private-destination',
    'save-github-token',
    'select-wsl-profile',
    'set-app-icon-variant',
    'set-close-preference',
    'set-custom-server-enabled',
    'set-default-permission-profile',
    'set-notifications-enabled',
    'set-show-notification-content',
    'set-openalex-credential',
    'set-package-mirror',
    'set-network-proxy',
    'set-notebook-network',
    'set-notebook-folder-restriction-enabled',
    'set-project-files-filter',
    'switch-local-shell-to-powershell',
    'team-notifications-ack-skills',
    'team-notifications-detail',
    'team-notifications-load-more',
    'team-notifications-mark-read',
    'team-notifications-online',
    'team-notifications-refresh',
    'team-notifications-snapshot',
    'test-classification',
    'test-image-model',
    'test-speech-model',
    'uninstall-claude',
    'uninstall-codebuddy',
    'uninstall-codex',
    'uninstall-opencode',
    'uninstall-pi',
    'update-classification',
    'update-image-models',
    'update-speech-models',
    'update-custom-server',
    'update-device-credential',
    'use-wsl2-bash',
    'validate-openalex-credential',
    'wait-xai-oauth-login'
  ],
  'side-chat': ['cancel', 'close', 'list', 'send', 'start'],
  storage: [
    'accept-missing-data-root',
    'ack-data-root-handoff-flush',
    'cancel-migrate',
    'clear-notebook-cache',
    'commit-and-relaunch',
    'discard-migrated-copy',
    'inspect-data-root',
    'migrate',
    'pick-directory',
    'reveal-app-storage',
    'set-data-root-and-relaunch',
    'validate-data-root'
  ],
  update: [
    'apply',
    'cancel',
    'download',
    'get-installer',
    'recheck',
    'recover',
    'reveal-installer'
  ],
  uploads: ['stage-local-path']
}

const ELECTRON_ONLY_CALLABLE_PATHS = [
  'getArtifactSaveProgress',
  'cancelArtifactSave',
  ...GENERATED_SOURCE_OMISSIONS.filter((path) => path !== 'getRuntimeVersions'),
  'saveSessionArtifacts',
  'sessions.cancelDiagnostics',
  'sessions.exportDiagnostics',
  'sessions.inspectDiagnostics',
  'sessions.openRecoveryFolder',
  'uploads.stageLocalFile'
] as const

const collectFunctionPaths = (value: unknown, prefix = ''): string[] => {
  if (typeof value === 'function') return [prefix]
  if (!value || typeof value !== 'object') return []

  return Object.entries(value).flatMap(([key, child]) =>
    collectFunctionPaths(child, prefix ? `${prefix}.${key}` : key)
  )
}

let exposedApi: unknown

beforeAll(async () => {
  Object.defineProperty(process, 'contextIsolated', { value: true, configurable: true })
  await import('../preload/index')
  exposedApi = exposeMock.mock.calls.find(([name]) => name === 'api')?.[1]
  if (!exposedApi) throw new Error('preload did not expose window.api')
})

describe('renderer surface inventory', () => {
  it('pins the cross-surface inventory and every generator omission', () => {
    const electronPaths = collectFunctionPaths(exposedApi)
    const generatedPaths = new Set([
      ...Object.keys(WEB_INVOKE_CHANNELS),
      ...Object.keys(WEB_EVENT_CHANNELS)
    ])

    expectSameSet(
      electronPaths,
      RENDERER_CONTRACT_CATALOG.map(({ publicPath }) => publicPath)
    )
    expectSameSet(
      electronPaths.filter((path) => !generatedPaths.has(path)),
      GENERATED_SOURCE_OMISSIONS
    )
  })

  it('does not install Web subscriptions that lack ApplicationEventHub delivery', () => {
    expectSameSet(Object.keys(INSTALLED_BUT_NOT_DELIVERED_EVENTS), [])
  })

  it('pins browser-native replacements and Electron-only categories', () => {
    expectSameSet(WEB_RPC_UNAVAILABLE_CHANNELS, WEB_UNAVAILABLE_CHANNELS)

    const electronPaths = new Set(collectFunctionPaths(exposedApi))
    const browserNativePaths = new Set<string>(BROWSER_NATIVE_CALLABLE_PATHS)
    const electronOnlyPaths = new Set<string>(ELECTRON_ONLY_CALLABLE_PATHS)

    expect(browserNativePaths.size).toBe(BROWSER_NATIVE_CALLABLE_PATHS.length)
    expect(electronOnlyPaths.size).toBe(ELECTRON_ONLY_CALLABLE_PATHS.length)
    expect([...browserNativePaths].every((path) => electronPaths.has(path))).toBe(true)
    expect([...electronOnlyPaths].every((path) => electronPaths.has(path))).toBe(true)
    expect([...browserNativePaths].every((path) => !electronOnlyPaths.has(path))).toBe(true)
  })

  it('pins remote local-only policy as an exact subset of local Web RPC', () => {
    const expectedRemoteLocalOnly = expand(REMOTE_LOCAL_ONLY_CHANNELS, ':')

    expectSameSet(REMOTE_LOCAL_ONLY_RPC_CHANNELS, expectedRemoteLocalOnly)
    expect(
      expectedRemoteLocalOnly.every((channel) => WEB_RPC_ALLOWED_CHANNELS.includes(channel))
    ).toBe(true)
  })
})
