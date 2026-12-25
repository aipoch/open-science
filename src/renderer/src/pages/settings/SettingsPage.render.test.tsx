// @vitest-environment jsdom
import { createLiteratureTestRenderer } from '../../../../../test/renderer/literature'
import type { PdfAnnotation } from '../../../../shared/pdf-annotations'
import * as annotationReveal from '../workspace/annotations/annotation-reveal'
import { act, createRef, Profiler, StrictMode } from 'react'
import { type Root } from 'react-dom/client'
import { fireEvent, waitFor } from '@testing-library/react'
import * as Dialog from '@/components/ui/dialog'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { LinkSafetyModal } from '@/components/streamdown/LinkSafetyModal'
import { APP } from '../../../../shared/app-config'
import { MINIMUM_CLAUDE_CLI_VERSION } from '../../../../shared/claude-runtime'
import { TEAM_PROVIDER_ID } from '../../../../shared/team'
import type { ProviderView } from '../../../../shared/settings'
import { i18next } from '@/i18n'
import { createInitialComputeState, useComputeStore } from '@/stores/compute-store'
import { createInitialMemoryState, useMemoryStore } from '@/stores/memory-store'
import { useNavigationStore } from '@/stores/navigation-store'
import { previewLeaveGuards, workbenchPreviewGuardScope } from '@/stores/preview-leave-guard'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { createInitialProjectState, useProjectStore } from '@/stores/project-store'
import { usePermissionGrantsStore } from '@/stores/permission-grants-store'
import { createInitialSessionState, useSessionStore } from '@/stores/session-store'
import { useSpecialistStore } from '@/stores/specialist-store'
import { createInitialSettingsState, useSettingsStore } from '@/stores/settings-store'
import { useRuntimeSettingsStore } from '@/stores/runtime-settings-store'
import { useStorageInfoStore } from '@/stores/storage-info-store'
import { createInitialTagState, useTagStore } from '@/stores/tag-store'
import { SettingsPage, type SettingsPageHandle } from './SettingsPage'
import { clickRadixMenuItem, openRadixMenu } from './test-utils'
import { ProviderList } from './ProviderList'
import {
  marketplaceCatalog,
  marketplaceDetail
} from '../../../../shared/__fixtures__/skill-marketplace'

const { createRoot } = createLiteratureTestRenderer({
  get api() {
    return window.api
  },
  onRecovered: () => () => {}
})

vi.mock('../workspace/FilePreviewDialog', () => ({
  FilePreviewDialog: ({
    item,
    onClose
  }: {
    item: { name: string; path: string }
    onClose: () => void
  }) => (
    <div role="dialog" aria-label={item.name} data-preview-path={item.path}>
      <button onClick={onClose}>Close tagged PDF</button>
    </div>
  )
}))

if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = (): boolean => false
  Element.prototype.setPointerCapture = (): void => undefined
  Element.prototype.releasePointerCapture = (): void => undefined
}

let container: HTMLDivElement
let root: Root
const originalSettingsActions = (() => {
  const state = useSettingsStore.getState()
  return {
    refreshProviderModels: state.refreshProviderModels,
    persistProvider: state.persistProvider,
    saveValidatedProvider: state.saveValidatedProvider,
    validateProvider: state.validateProvider,
    addCustomServer: state.addCustomServer,
    updateCustomServer: state.updateCustomServer
  }
})()

// Settings feature modules are lazy in production. Pre-resolve their chunks for this broad legacy
// interaction suite so existing assertions remain focused on panel behavior rather than the shared
// Suspense boundary; lazy-loading itself has separate architecture coverage.
beforeAll(async () => {
  await Promise.all([
    import('../workspace/pdf-annotations/PdfAnnotationPreviewDialog'),
    import('./AgentPanel'),
    import('./ArchivedPanel'),
    import('./ComputeAddForm'),
    import('./ComputeHostDetail'),
    import('./ComputeTargetEditor'),
    import('./ComputePanel'),
    import('./CredentialsPanel'),
    import('./GeneralPanel'),
    import('./AppearancePanel'),
    import('./TeamPanel'),
    import('./NotificationsPanel'),
    import('./MemoryPanel'),
    import('./NetworkPanel'),
    import('./PermissionsPanel'),
    import('./RemoteControlPanel'),
    import('./RuntimesPanel'),
    import('./StoragePanel'),
    import('./TagsPanel'),
    import('./TokenUsagePanel')
  ])
})

// Minimal window.api surface the settings store touches when the dialog opens. Attached onto the
// real jsdom window so DOM globals radix relies on (getComputedStyle, etc.) stay intact.
const installApi = (): void => {
  ;(window as unknown as { api: unknown }).api = {
    runtime: {
      onPolicyChanged: vi.fn(() => vi.fn()),
      getAgentEnvironmentCreationEnabled: vi.fn().mockResolvedValue(true)
    },
    settings: {
      getSettings: vi.fn().mockResolvedValue({
        claude: {},
        opencode: {},
        codex: {},
        codebuddy: {},
        providers: [],
        agentFrameworkId: 'claude-code',
        agentFrameworks: [{ id: 'claude-code', displayName: 'Claude Code', supportsSkills: true }]
      }),
      detectOpencode: vi.fn().mockResolvedValue({
        claude: {},
        opencode: {},
        codex: {},
        codebuddy: {},
        providers: [],
        agentFrameworkId: 'claude-code',
        agentFrameworks: [{ id: 'claude-code', displayName: 'Claude Code', supportsSkills: true }]
      }),
      detectCodex: vi.fn().mockResolvedValue({
        claude: {},
        opencode: {},
        codex: {},
        codebuddy: {},
        providers: [],
        agentFrameworkId: 'claude-code',
        agentFrameworks: [{ id: 'claude-code', displayName: 'Claude Code', supportsSkills: true }]
      }),
      detectCodeBuddy: vi.fn(() =>
        (
          window as unknown as { api: { settings: { getSettings: () => Promise<unknown> } } }
        ).api.settings.getSettings()
      ),
      getPreflight: vi.fn().mockResolvedValue({ claudeReady: true, activeProviderReady: true }),
      isEncryptionAvailable: vi.fn().mockResolvedValue(true),
      isNpmAvailable: vi.fn().mockResolvedValue(true),
      listAppIcons: vi.fn().mockResolvedValue([]),
      setAppIconVariant: vi.fn().mockResolvedValue({ claude: {}, providers: [] }),
      listSkillMarketplace: vi.fn().mockResolvedValue({ ok: true, value: marketplaceCatalog }),
      getSkillMarketplaceDetail: vi.fn().mockResolvedValue({ ok: true, value: marketplaceDetail }),
      getSkillMarketplaceBatch: vi.fn().mockResolvedValue(null),
      startSkillMarketplaceBatch: vi.fn(),
      stopSkillMarketplaceBatch: vi.fn(),
      listSkills: vi.fn().mockResolvedValue([
        {
          id: 'alpha',
          name: 'Alpha',
          displayName: 'Alpha',
          description: 'First',
          source: 'featured',
          updatedAt: '2026-07-08T00:00:00.000Z',
          enabled: true
        }
      ]),
      onSkillCatalogChanged: vi.fn(() => vi.fn()),
      getSkillDetail: vi.fn().mockResolvedValue({
        id: 'alpha',
        name: 'Alpha',
        displayName: 'Alpha',
        description: 'First',
        source: 'featured',
        updatedAt: '2026-07-08T00:00:00.000Z',
        enabled: true,
        author: 'Test Author',
        license: 'Test License',
        body: '# Alpha body'
      }),
      listConnectors: vi.fn().mockResolvedValue({
        connectors: [
          {
            id: 'chemistry',
            displayName: 'Chemistry',
            description: 'Small-molecule chemistry via PubChem.',
            sources: ['PubChem'],
            requiresNcbi: false,
            enabled: true,
            autoAllow: false
          }
        ],
        customServers: [],
        ncbi: { hasApiKey: false }
      }),
      onConnectorRuntimeChanged: vi.fn().mockReturnValue(() => undefined),
      getPackageMirror: vi.fn().mockResolvedValue({}),
      setPackageMirror: vi.fn().mockResolvedValue({}),
      getNotebookNetworkStatus: vi.fn().mockResolvedValue({ kind: 'ready', warnings: [] })
    },
    acp: {
      getState: vi.fn().mockResolvedValue({ promptInFlight: false, promptInFlightSessionIds: [] }),
      // AgentPanel subscribes to live prompt-in-flight state; the mock returns a no-op unsubscribe.
      onState: vi.fn().mockReturnValue(() => {}),
      cancel: vi.fn()
    },
    permissions: {
      list: vi.fn().mockResolvedValue({
        grants: [
          {
            id: 'grant-1',
            revision: 1,
            family: 'connectors',
            capabilityKind: 'mcp_tool',
            capabilityLabel: 'Search articles',
            scopeKind: 'project',
            scopeLabel: 'Project: Oncology review',
            projectId: 'project-1'
          }
        ],
        counts: { all: 1, global: 0, project: 1, session: 0 }
      }),
      onChanged: vi.fn().mockReturnValue(() => undefined)
    },
    logs: {
      getStatus: vi.fn().mockResolvedValue({
        configured: true,
        path: '/Users/x/Library/Logs/Open-Science/main.log',
        existing: true,
        lastWriteSucceeded: true,
        lastFailureCategory: null
      }),
      openFile: vi.fn().mockResolvedValue({ opened: true }),
      revealInFolder: vi.fn().mockResolvedValue({ revealed: true })
    },
    notifications: {},
    storage: {
      getStatus: vi.fn().mockResolvedValue({
        dataRoot: '/Users/x/.open-science',
        isDefault: true,
        defaultDataRoot: '/Users/x/.open-science',
        defaultParent: '/Users/x',
        dataRootMissing: false,
        legacyDataMovePrompt: false
      }),
      getInfo: vi.fn().mockResolvedValue({
        dataRoot: '/Users/x/.open-science',
        isDefault: true,
        defaultDataRoot: '/Users/x/.open-science',
        defaultParent: '/Users/x',
        dataRootMissing: false,
        legacyDataMovePrompt: false,
        usage: { categories: [], totalBytes: 0 },
        availableBytes: 1_000_000_000
      })
    },
    sessions: {
      openRecoveryFolder: vi.fn().mockResolvedValue(undefined)
    },
    cli: {
      getStatus: vi.fn().mockResolvedValue({
        installed: false,
        target: '/Users/x/.local/bin/open-science',
        onPath: false
      }),
      install: vi.fn(),
      uninstall: vi.fn()
    },
    remoteAccess: {
      getSnapshot: vi.fn().mockResolvedValue({
        canManage: true,
        canManagePairing: true,
        mode: 'off',
        enabled: false,
        lifecycle: 'disabled',
        remoteIt: { installed: false, loggedIn: false, registered: false },
        pendingRequests: [],
        trustedBrowsers: []
      }),
      probe: vi.fn().mockResolvedValue({
        canManage: true,
        canManagePairing: true,
        mode: 'off',
        enabled: false,
        lifecycle: 'disabled',
        remoteIt: { installed: false, loggedIn: false, registered: false },
        pendingRequests: [],
        trustedBrowsers: []
      }),
      detect: vi.fn().mockResolvedValue({
        canManage: true,
        canManagePairing: true,
        mode: 'off',
        enabled: false,
        lifecycle: 'disabled',
        remoteIt: { installed: false, loggedIn: false, registered: false },
        pendingRequests: [],
        trustedBrowsers: []
      }),
      disable: vi.fn(),
      setMode: vi.fn(),
      approve: vi.fn(),
      reject: vi.fn(),
      revokeBrowser: vi.fn(),
      onChanged: vi.fn(() => () => undefined)
    },
    specialist: {
      list: vi.fn().mockResolvedValue({
        items: [{ kind: 'reviewer', id: 'reviewer' }],
        integrity: { status: 'ok' }
      }),
      create: vi.fn(),
      setEnabled: vi.fn(),
      onCatalogChanged: vi.fn(() => vi.fn())
    },
    compute: {
      list: vi.fn().mockResolvedValue([])
    },
    memory: {
      snapshot: vi.fn().mockResolvedValue({
        revision: 1,
        enabled: false,
        categories: [
          {
            id: 'memory-category-about-you',
            systemKey: 'about-you',
            autoRecall: true,
            revision: 1,
            createdAt: 1,
            updatedAt: 1,
            entries: []
          }
        ],
        projects: []
      }),
      setEnabled: vi.fn(),
      createCategory: vi.fn(),
      updateCategory: vi.fn(),
      deleteCategory: vi.fn(),
      createEntry: vi.fn(),
      updateEntry: vi.fn(),
      deleteEntry: vi.fn(),
      clearAll: vi.fn(),
      onChanged: vi.fn(() => vi.fn())
    },
    tags: {
      snapshot: vi.fn().mockResolvedValue({
        revision: 1,
        tags: [{ id: 'tag-favorite', systemKey: 'favorite', createdAt: 1, updatedAt: 1 }],
        assignments: []
      }),
      onChanged: vi.fn(() => vi.fn())
    },
    literature: {
      get: vi.fn().mockResolvedValue(undefined)
    }
  }
}

beforeEach(() => {
  document.documentElement.removeAttribute('data-open-science-notebook-network-unavailable')
  installApi()
  useSettingsStore.setState(createInitialSettingsState())
  useProjectStore.setState(createInitialProjectState())
  useNavigationStore.setState({ view: 'home', activeProjectId: undefined })
  useSessionStore.setState(createInitialSessionState())
  useComputeStore.setState(createInitialComputeState())
  useMemoryStore.setState(createInitialMemoryState())
  useTagStore.setState(createInitialTagState())
  useRuntimeSettingsStore.setState({
    envs: null,
    enablement: {},
    loaded: false,
    checkedAt: null,
    busy: false,
    error: null,
    packageCounts: {},
    packageCountsLoaded: {}
  })
  useStorageInfoStore.setState({
    status: null,
    info: null,
    scannedAt: null,
    isLoading: false,
    isRefreshing: false,
    loadError: undefined
  })
  usePermissionGrantsStore.setState({
    version: 0,
    incompleteStores: [],
    grants: [],
    counts: { all: 0, global: 0, project: 0, session: 0 },
    status: 'idle',
    error: undefined,
    undo: undefined,
    undoQueue: [],
    isRestoring: false,
    loadedAt: null
  })
  // Editor drafts persist across mounts by design; keep tests independent of each other.
  useSpecialistStore.setState({
    items: [],
    isLoaded: false,
    loadError: undefined,
    integrity: { status: 'ok' },
    editorDrafts: {}
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  previewLeaveGuards.clear()
  useSettingsStore.setState(originalSettingsActions)
  container.remove()
  document.body.innerHTML = ''
  delete (window as unknown as { api?: unknown }).api
  vi.unstubAllGlobals()
})

// Opens the Agent sub-panel via the left nav (the agent framework lives there; the Model panel
// itself shows providers).
const openAgentPanel = async (): Promise<void> => {
  const item = Array.from(
    document.body.querySelectorAll<HTMLButtonElement>('nav[aria-label="Settings"] button')
  ).find((candidate) => candidate.textContent?.trim() === 'Agent')
  await act(async () => item?.click())
}

// Finds a left-nav button by its exact label.
const navButton = (label: string): HTMLButtonElement | undefined =>
  Array.from(
    document.body.querySelectorAll<HTMLButtonElement>('nav[aria-label="Settings"] button')
  ).find((candidate) => candidate.textContent?.trim() === label)

// Picks a card in the Add provider picker, which opens the form seeded with that provider kind.
const pickProviderKind = (key: string): void => {
  const card = document.body.querySelector<HTMLButtonElement>(`[data-provider-kind="${key}"]`)
  expect(card, `Provider picker card ${key}`).not.toBeNull()
  act(() => card?.click())
}

const settingsSection = (title: string): HTMLElement | undefined =>
  Array.from(document.body.querySelectorAll<HTMLElement>('[data-slot="settings-section"]')).find(
    (section) => section.querySelector('h3')?.textContent?.trim() === title
  )

const installCustomProviderSnapshot = (): ProviderView => {
  const provider: ProviderView = {
    id: 'custom-messages',
    type: 'custom',
    name: 'Messages gateway',
    baseUrl: 'https://gateway.example',
    model: 'model-a',
    models: ['model-a'],
    apiEndpoints: ['messages'],
    supportsImageInput: false,
    hasKey: true,
    maskedKey: 'sk-…test',
    needsKey: false
  }
  window.api.settings.getSettings = vi.fn().mockResolvedValue({
    claude: {},
    opencode: { resolvedPath: '/x/opencode' },
    codex: {},
    providers: [provider],
    activeProviderId: provider.id,
    activeModel: provider.model,
    agentFrameworkId: 'opencode',
    agentFrameworks: [
      {
        id: 'opencode',
        displayName: 'OpenCode',
        supportedApiTypes: ['chat-completions', 'messages'],
        supportsSkills: true
      }
    ]
  })
  return provider
}

describe('SettingsPage layout', () => {
  it('shows native recovery only in the tested agent while retaining the HTTP failure elsewhere', async () => {
    const provider: ProviderView = {
      ...installCustomProviderSnapshot(),
      lastValidationFailure: {
        at: 10,
        category: 'model-not-found',
        target: { model: 'model-a', endpoint: 'messages' }
      },
      lastValidatedAt: 20,
      lastValidatedTarget: {
        model: 'model-a',
        endpoint: 'messages',
        frameworkId: 'claude-code',
        route: 'claude-anthropic'
      }
    }
    const render = async (agentFrameworkId: 'claude-code' | 'opencode'): Promise<void> => {
      await act(async () =>
        root.render(
          <ProviderList
            providers={[provider]}
            activeProviderId={provider.id}
            agentFrameworkId={agentFrameworkId}
            frameworkEndpoints={['messages']}
            onEdit={vi.fn()}
            onDelete={vi.fn()}
            onTest={vi.fn()}
          />
        )
      )
    }
    await render('claude-code')
    expect(container.querySelector('[aria-label="Connection verified"]')).not.toBeNull()
    expect(
      container.querySelector('[aria-label="Test failed: the configured model was not found."]')
    ).toBeNull()
    await render('opencode')
    expect(container.querySelector('[aria-label="Connection verified"]')).toBeNull()
    expect(
      container.querySelector('[aria-label="Test failed: the configured model was not found."]')
    ).not.toBeNull()
  })

  it.each([
    ['Manage skills', 'skills'],
    ['Add connector', 'connectors'],
    ['Add specialist', 'specialists']
  ] as const)('opens %s search results in Resource Center', async (query, resource) => {
    const onClose = vi.fn()
    useNavigationStore.setState({ view: 'workspace', activeProjectId: 'project-a' })
    usePreviewWorkbenchStore.setState({ activeProjectId: 'project-a', activeItemId: 'file-1' })
    let resume!: () => void
    previewLeaveGuards.register(workbenchPreviewGuardScope('project-a', 'file-1')!, (action) => {
      resume = action
      return false
    })
    await act(async () => root.render(<SettingsPage open onClose={onClose} />))
    const search = document.querySelector<HTMLInputElement>('[aria-label="Search settings"]')!
    await act(async () => {
      fireEvent.change(search, { target: { value: query } })
      search.focus()
    })
    await act(async () => fireEvent.keyDown(search, { key: 'Enter' }))
    expect(onClose).not.toHaveBeenCalled()
    expect(useNavigationStore.getState().view).toBe('workspace')
    await act(async () => resume())
    expect(onClose).toHaveBeenCalledOnce()
    expect(useNavigationStore.getState().resourceCenterIntent).toMatchObject({ resource })
  })

  it('retains the requested recovery model through the settings route', async () => {
    const provider = installCustomProviderSnapshot()
    provider.models.push('pinned-model')
    useSettingsStore.getState().openSettingsToProvider(provider.id, 'pinned-model')
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    const copy = 'Update the saved credential, then test the connection.'
    expect(document.body.textContent).toContain(copy)
    act(() =>
      useSettingsStore.setState({
        providers: [{ ...provider, lastValidatedAt: 20, lastValidatedTarget: { model: 'model-a' } }]
      })
    )
    expect(document.body.textContent).toContain(copy)
    act(() =>
      useSettingsStore.setState({
        providers: [
          { ...provider, lastValidatedAt: 30, lastValidatedTarget: { model: 'pinned-model' } }
        ]
      })
    )
    expect(document.body.textContent).not.toContain(copy)
  })

  it('opens image services from the scenario row and uses shared breadcrumbs for its editor', async () => {
    window.api.settings.getImageModels = vi
      .fn()
      .mockResolvedValue({ services: [], availableProviders: [] })
    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[data-scenario-model="image-generation"]')!.click()
    )
    const clickText = async (text: string): Promise<void> => {
      const button = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === text
      )
      expect(button).toBeDefined()
      await act(async () => button!.click())
    }
    await clickText('Image services')
    expect(document.querySelector('[aria-label="Back to model"]')).not.toBeNull()
    expect(document.body.textContent).toContain('No model services added')
    await clickText('Add image service')
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Search image services')
    const cards = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[data-slot="provider-picker-card"]')
    )
    expect(cards.map((card) => card.dataset.providerKind)).toEqual([
      'custom',
      'openai',
      'minimax',
      'volcengine',
      'bailian',
      'tencent'
    ])
    await act(async () => cards[1].click())
    expect(document.querySelector('[aria-label="Provider type"]')?.textContent).toContain('OpenAI')
    expect(document.querySelector('#image-service-name')).not.toBeNull()
    expect(document.body.textContent).toContain('Add image service')
    await clickText('Change')
    expect(document.querySelector('[aria-label="Search image services"]')).not.toBeNull()
    expect(document.querySelector<HTMLButtonElement>('[aria-label="Forward"]')?.disabled).toBe(
      false
    )
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="Back to model"]')!.click()
    )
    expect(document.querySelector('#image-service-name')).toBeNull()
    expect(document.body.textContent).toContain('No model services added')
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="Back to model"]')!.click()
    )
    expect(document.querySelector('[data-scenario-model="image-generation"]')).not.toBeNull()
  })

  it('retains model tab DOM across model routes and navigation Back', async () => {
    window.api.settings.getClassification = vi.fn().mockResolvedValue({ revision: 0, services: [] })
    window.api.localModels = {
      getSnapshot: vi.fn().mockResolvedValue({
        availability: 'notInstalled',
        recommendedRevision: 'v1',
        downloadBytes: 0,
        installedBytes: 0,
        transferredBytes: 0,
        updateAvailable: false,
        hasFiles: false,
        inUse: false
      })
    } as unknown as typeof window.api.localModels
    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    const list = document.querySelector('[role="tablist"][aria-label="Models"]')!
    expect(list).not.toBeNull()
    const tabs = list.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    await act(async () => fireEvent.keyDown(tabs[1], { key: 'Enter' }))
    expect(tabs[1].isConnected).toBe(true)
    expect(tabs[1].getAttribute('aria-selected')).toBe('true')
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Back"]')!.click())
    expect(tabs[0].isConnected).toBe(true)
    expect(tabs[0].getAttribute('aria-selected')).toBe('true')
  })

  it('gives Memory a definite-height owner so its note list scrolls internally', async () => {
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => navButton('Memory')?.click())

    const panel = document.body.querySelector<HTMLElement>('[data-slot="memory-panel"]')
    expect(panel).not.toBeNull()
    expect(panel?.parentElement?.className.split(/\s+/)).toContain('h-full')
  })

  it('refreshes Memory from the backend every time its navigation option opens', async () => {
    const readMemory = vi.mocked(window.api.memory.snapshot)
    readMemory.mockResolvedValue({
      revision: 2,
      enabled: true,
      categories: [
        {
          id: 'memory-category-about-you',
          systemKey: 'about-you',
          autoRecall: true,
          revision: 2,
          createdAt: 1,
          updatedAt: 2,
          entries: [
            {
              id: 'memory-entry-first',
              categoryId: 'memory-category-about-you',
              categoryName: null,
              projectId: 'project-a',
              projectName: 'Project A',
              content: 'First server memory',
              origin: 'agent',
              revision: 1,
              createdAt: 2,
              updatedAt: 2
            }
          ]
        }
      ],
      projects: []
    })

    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => navButton('Memory')?.click())
    await waitFor(() => expect(document.body.textContent).toContain('First server memory'))
    await act(async () => navButton('General')?.click())

    readMemory.mockResolvedValue({
      revision: 3,
      enabled: true,
      categories: [
        {
          id: 'memory-category-about-you',
          systemKey: 'about-you',
          autoRecall: true,
          revision: 3,
          createdAt: 1,
          updatedAt: 3,
          entries: [
            {
              id: 'memory-entry-latest',
              categoryId: 'memory-category-about-you',
              categoryName: null,
              projectId: 'project-a',
              projectName: 'Project A',
              content: 'Latest agent-created memory',
              origin: 'agent',
              revision: 1,
              createdAt: 3,
              updatedAt: 3
            }
          ]
        }
      ],
      projects: []
    })
    await act(async () => navButton('Memory')?.click())

    await waitFor(() => expect(document.body.textContent).toContain('Latest agent-created memory'))
  })

  it('switches to a project from its Memory container and closes Settings', async () => {
    const onClose = vi.fn()
    useProjectStore.setState({
      projects: [
        {
          id: 'project-a',
          name: 'Project A',
          description: '',
          isExample: false,
          createdAt: 1,
          updatedAt: 2
        }
      ],
      isLoaded: true
    })
    vi.mocked(window.api.memory.snapshot).mockResolvedValue({
      revision: 2,
      enabled: true,
      categories: [
        {
          id: 'memory-category-about-you',
          systemKey: 'about-you',
          autoRecall: true,
          revision: 2,
          createdAt: 1,
          updatedAt: 2,
          entries: []
        }
      ],
      projects: [
        {
          projectId: 'project-a',
          name: 'Project A',
          archived: false,
          entries: [
            {
              id: 'project-memory',
              categoryId: null,
              categoryName: null,
              projectId: 'project-a',
              projectName: 'Project A',
              content: 'Project memory',
              origin: 'agent',
              revision: 1,
              createdAt: 2,
              updatedAt: 2
            }
          ]
        }
      ]
    })

    await act(async () => root.render(<SettingsPage open onClose={onClose} />))
    await act(async () => navButton('Memory')?.click())
    await waitFor(() => expect(document.body.textContent).toContain('Project A'))
    await act(async () =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.includes('Project A'))
        ?.click()
    )
    await act(async () =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.trim() === 'Open project')
        ?.click()
    )

    expect(useNavigationStore.getState()).toMatchObject({
      view: 'workspace',
      activeProjectId: 'project-a'
    })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it.each(['literature', 'project', 'missing', 'location-unavailable'] as const)(
    'opens a tagged PDF annotation at its saved location (%s)',
    async (kind) => {
      const annotation: PdfAnnotation = {
        id: 'marked-1',
        version: 1,
        origin: 'user',
        kind: 'page-note',
        note: 'Review methods',
        tagIds: ['tag-favorite'],
        ...(kind === 'project'
          ? { projectId: 'project-a', sessionId: 'session-a' }
          : { literatureVersionId: 'pdf-version' }),
        target: {
          source: {
            kind: kind === 'project' ? 'upload-version' : 'literature-attachment-version',
            ...(kind === 'project' ? { projectId: 'project-a', sessionId: 'session-a' } : {}),
            sourceFileId: 'pdf-file',
            versionId: 'pdf-version',
            checksum: 'a'.repeat(64),
            name: 'Tagged.pdf',
            path:
              kind === 'project'
                ? 'upload-version:project-a/session-a/pdf-version'
                : 'literature-attachment-version:pdf-version'
          },
          selector: { kind: 'page-note', pageNumber: 3, pageRotation: 0, coordinateVersion: 1 }
        },
        createdAt: '2026-09-20T00:00:00.000Z',
        updatedAt: '2026-09-20T00:00:00.000Z'
      }
      vi.mocked(window.api.tags.snapshot).mockResolvedValue({
        revision: 20,
        tags: [{ id: 'tag-favorite', systemKey: 'favorite', createdAt: 1, updatedAt: 1 }],
        assignments: [
          {
            tagId: 'tag-favorite',
            resourceType: 'pdf.annotation',
            resourceId: annotation.id,
            createdAt: 1
          }
        ],
        pdfAnnotations: [
          {
            id: annotation.id,
            name: 'Tagged.pdf',
            note: 'Review methods',
            versionId: 'pdf-version',
            ...(kind === 'project'
              ? { projectId: 'project-a', sessionId: 'session-a' }
              : { literatureItemId: 'paper-1' })
          }
        ]
      })
      const list = vi.fn().mockResolvedValue({
        items: kind === 'missing' ? [] : [annotation],
        total: kind === 'missing' ? 0 : 1
      })
      window.api.pdfAnnotations = { list } as unknown as Window['api']['pdfAnnotations']
      const openLibrary = vi
        .spyOn(useNavigationStore.getState(), 'openLiteratureItem')
        .mockImplementation((_id, _origin, _annotation, done) => done?.())
      const openSession = vi
        .spyOn(useNavigationStore.getState(), 'openSession')
        .mockImplementation((_project, _session, _origin, done) => {
          done?.()
          return true
        })
      const reveal = vi
        .spyOn(annotationReveal, 'requestPdfAnnotationReveal')
        .mockResolvedValue(kind === 'location-unavailable' ? 'locator-unsupported' : 'revealed')
      try {
        const onClose = vi.fn()
        await act(async () => root.render(<SettingsPage open onClose={onClose} />))
        await act(async () => navButton('Tags')?.click())
        await waitFor(() =>
          expect(document.body.querySelector('[data-slot="tag-resource-row"]')).not.toBeNull()
        )
        await act(async () =>
          (
            document.body.querySelector('[data-slot="tag-resource-row"]') as HTMLButtonElement
          ).click()
        )
        expect(list).toHaveBeenCalledWith(
          expect.objectContaining({
            id: annotation.id,
            limit: 1,
            ...(kind === 'project'
              ? { projectId: 'project-a' }
              : { literatureVersionId: 'pdf-version' })
          })
        )
        expect(openLibrary).not.toHaveBeenCalled()
        expect(openSession).not.toHaveBeenCalled()
        expect(onClose).not.toHaveBeenCalled()
        if (kind !== 'missing') {
          await waitFor(() =>
            expect(reveal).toHaveBeenCalledWith(
              annotation,
              expect.objectContaining({ activatePreview: false })
            )
          )
          expect(
            document.querySelector('[data-preview-path]')?.getAttribute('data-preview-path')
          ).toBe(annotation.target.source.path)
          if (kind === 'location-unavailable') {
            expect(document.body.textContent).toContain(
              'The exact annotation location could not be found.'
            )
          }
          await act(async () => {
            Array.from(document.querySelectorAll('button'))
              .find((button) => button.textContent === 'Close tagged PDF')
              ?.click()
          })
          expect(document.querySelector('[data-preview-path]')).toBeNull()
          expect(document.body.querySelector('[data-slot="tag-resource-row"]')).not.toBeNull()
          expect(onClose).not.toHaveBeenCalled()
        } else {
          expect(onClose).not.toHaveBeenCalled()
          expect(document.body.textContent).toContain(
            'PDF annotations are unavailable for this source.'
          )
        }
      } finally {
        openLibrary.mockRestore()
        openSession.mockRestore()
        reveal.mockRestore()
      }
    }
  )

  it('opens Tag creation as a breadcrumb-backed Settings sub-view', async () => {
    vi.mocked(window.api.tags.snapshot).mockResolvedValue({
      revision: 1,
      tags: [{ id: 'tag-favorite', systemKey: 'favorite', createdAt: 1, updatedAt: 1 }],
      assignments: []
    })

    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => navButton('Tags')?.click())
    await waitFor(() =>
      expect(document.body.querySelector('[data-slot="tags-panel"]')).not.toBeNull()
    )

    const panel = document.body.querySelector<HTMLElement>('[data-slot="tags-panel"]')
    expect(panel?.parentElement?.className.split(/\s+/)).toContain('h-full')

    const newTag = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'New Tag'
    )
    await act(async () => newTag?.click())

    expect(document.body.querySelector('[data-slot="tag-form"]')).not.toBeNull()
    expect(
      document.body.querySelector<HTMLButtonElement>('[aria-label="Back to tags"]')
    ).not.toBeNull()
    expect(document.body.textContent).toContain('New Tag')

    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Back"]')?.click()
    )
    expect(document.body.querySelector('[data-slot="tags-panel"]')).not.toBeNull()
    expect(document.body.querySelector('[data-slot="tag-form"]')).toBeNull()
  })

  it('opens tagged Literature in a modal without leaving Settings', async () => {
    const onClose = vi.fn()
    vi.mocked(window.api.tags.snapshot).mockResolvedValue({
      revision: 2,
      tags: [{ id: 'tag-favorite', systemKey: 'favorite', createdAt: 1, updatedAt: 1 }],
      assignments: [
        {
          tagId: 'tag-favorite',
          resourceType: 'literature.item',
          resourceId: 'literature-1',
          createdAt: 1
        }
      ]
    })
    vi.mocked(window.api.literature.get).mockResolvedValue({
      id: 'literature-1',
      item: {
        itemType: 'journalArticle',
        title: 'Corrective Retrieval Augmented Generation',
        abstract: 'A retrieval augmented generation study.',
        issuedText: '2024',
        issuedYear: 2024,
        containerTitle: 'arXiv',
        shortTitle: '',
        language: 'en',
        rights: '',
        url: '',
        extra: '',
        typeFields: {},
        creators: [],
        identifiers: []
      },
      attachments: [],
      projectIds: [],
      collectionIds: [],
      metadataRevision: 1,
      createdAt: 1,
      updatedAt: 1
    })

    await act(async () => root.render(<SettingsPage open onClose={onClose} />))
    await act(async () => navButton('Tags')?.click())
    await waitFor(() =>
      expect(document.body.textContent).toContain('Corrective Retrieval Augmented Generation')
    )

    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[data-slot="tag-resource-row"]')?.click()
    )

    expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(2)
    expect(document.body.textContent).toContain('Publication metadata')
    expect(onClose).not.toHaveBeenCalled()
    expect(useNavigationStore.getState().view).toBe('home')
  })

  it('restores the Tag selected by a Settings history entry', async () => {
    vi.mocked(window.api.tags.snapshot).mockResolvedValue({
      revision: 2,
      tags: [
        { id: 'tag-favorite', systemKey: 'favorite', createdAt: 1, updatedAt: 1 },
        {
          id: 'tag-research',
          name: 'Research',
          iconKey: 'book-open',
          colorKey: 'purple',
          createdAt: 2,
          updatedAt: 2
        }
      ],
      assignments: [
        {
          tagId: 'tag-favorite',
          resourceType: 'catalog.skill',
          resourceId: 'alpha',
          createdAt: 1
        },
        {
          tagId: 'tag-research',
          resourceType: 'catalog.skill',
          resourceId: 'alpha',
          createdAt: 2
        }
      ]
    })

    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => navButton('Tags')?.click())

    const favorite = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Favorites'
    )
    await act(async () => favorite?.click())
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Back"]')?.click()
    )
    act(() => useTagStore.getState().setBrowserSelectedId('tag-research'))
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Forward"]')?.click()
    )

    const selectedTag = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('aside button')
    ).find((button) => button.getAttribute('aria-current') === 'page')
    expect(selectedTag?.textContent).toContain('Favorites')
  })

  it('preserves an in-panel Tag selection when returning from another Settings panel', async () => {
    vi.mocked(window.api.tags.snapshot).mockResolvedValue({
      revision: 2,
      tags: [
        { id: 'tag-favorite', systemKey: 'favorite', createdAt: 1, updatedAt: 1 },
        {
          id: 'tag-research',
          name: 'Research',
          iconKey: 'book-open',
          colorKey: 'purple',
          createdAt: 2,
          updatedAt: 2
        }
      ],
      assignments: [
        {
          tagId: 'tag-favorite',
          resourceType: 'catalog.skill',
          resourceId: 'alpha',
          createdAt: 1
        },
        {
          tagId: 'tag-research',
          resourceType: 'catalog.skill',
          resourceId: 'alpha',
          createdAt: 2
        }
      ]
    })

    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => navButton('Tags')?.click())

    const favorite = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Favorites'
    )
    await act(async () => favorite?.click())

    const research = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('aside button')
    ).find((button) => button.textContent?.includes('Research'))
    await act(async () => research?.click())

    await act(async () => navButton('General')?.click())
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Back"]')?.click()
    )

    const selectedTag = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('aside button')
    ).find((button) => button.getAttribute('aria-current') === 'page')
    expect(selectedTag?.textContent).toContain('Research')
  })

  it('records the default Tag in history before navigating to another Settings panel', async () => {
    vi.mocked(window.api.tags.snapshot).mockResolvedValue({
      revision: 2,
      tags: [
        { id: 'tag-favorite', systemKey: 'favorite', createdAt: 1, updatedAt: 1 },
        {
          id: 'tag-research',
          name: 'Research',
          iconKey: 'book-open',
          colorKey: 'purple',
          createdAt: 2,
          updatedAt: 2
        }
      ],
      assignments: [
        {
          tagId: 'tag-favorite',
          resourceType: 'catalog.skill',
          resourceId: 'alpha',
          createdAt: 1
        },
        {
          tagId: 'tag-research',
          resourceType: 'catalog.skill',
          resourceId: 'alpha',
          createdAt: 2
        }
      ]
    })

    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => navButton('Tags')?.click())

    const selectedDefault = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('aside button')
    ).find((button) => button.getAttribute('aria-current') === 'page')
    expect(selectedDefault?.textContent).toContain('Favorites')

    await act(async () => navButton('General')?.click())

    act(() => useTagStore.getState().setBrowserSelectedId('tag-research'))
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Back"]')?.click()
    )

    const restoredDefault = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('aside button')
    ).find((button) => button.getAttribute('aria-current') === 'page')
    expect(restoredDefault?.textContent).toContain('Favorites')
  })

  it('renders the model-dependent reasoning effort explanation naturally in Japanese', async () => {
    await i18next.changeLanguage('ja')
    try {
      useSettingsStore.getState().openSettingsToPanel('model')
      act(() => {
        root.render(<SettingsPage open onClose={vi.fn()} />)
      })

      expect(document.body.textContent).toContain(
        '選択肢は選択したモデルによって異なり、モデルを変更しても相対的な強度は維持されます。'
      )
    } finally {
      await i18next.changeLanguage('en')
    }
  })

  it('uses the header breadcrumb for archived project details', async () => {
    useProjectStore.setState({
      ...createInitialProjectState(),
      projects: [
        {
          id: 'project-1',
          name: 'Archived project',
          description: '',
          isExample: false,
          createdAt: 1,
          updatedAt: 1,
          archivedAt: 2
        }
      ],
      isLoaded: true
    })
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => navButton('Archived')?.click())

    const manage = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.includes('Manage')
    )
    await act(async () => manage?.click())

    const backToArchived = document.body.querySelector<HTMLButtonElement>(
      '[aria-label="Back to archived"]'
    )
    expect(backToArchived?.textContent).toBe('Archived')
    expect(document.body.textContent).toContain('Archived project')
    expect(document.body.textContent).not.toContain('Archived projects')

    await act(async () => backToArchived?.click())
    expect(document.body.querySelector('[aria-label="Back to archived"]')).toBeNull()
  })

  it('keeps Feedback in a fixed footer and Archived in the scrollable Workspace group', async () => {
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))

    const archived = navButton('Archived')
    const feedback = document.body.querySelector<HTMLAnchorElement>(
      `nav[aria-label="Settings"] a[href="${APP.links.githubFeedback}"]`
    )
    const scroll = document.body.querySelector<HTMLElement>(
      '[data-slot="settings-navigation-scroll"]'
    )
    const footer = document.body.querySelector<HTMLElement>(
      '[data-slot="settings-navigation-footer"]'
    )
    const workspaceGroup = Array.from(
      scroll?.querySelectorAll<HTMLElement>(':scope > div') ?? []
    ).find((group) => group.firstElementChild?.textContent?.trim() === 'Workspace')

    expect(scroll?.className).toContain('min-h-0')
    expect(scroll?.className).toContain('overflow-y-auto')
    expect(workspaceGroup?.contains(archived ?? null)).toBe(true)
    expect(feedback?.textContent?.trim()).toBe('Feedback')
    expect(feedback?.target).toBe('_blank')
    expect(footer?.className).toContain('shrink-0')
    expect(footer?.className).toContain('border-t')
    expect(footer?.contains(feedback ?? null)).toBe(true)
    expect(scroll?.nextElementSibling).toBe(footer)
  })

  it('shows and dismisses a settings write failure above the scrolling content', async () => {
    useSettingsStore.setState({
      settingsWriteError: 'notifications'
    })

    act(() => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })

    const alert = document.body.querySelector<HTMLElement>('[data-slot="settings-write-error"]')
    const scroll = document.body.querySelector<HTMLElement>('[data-slot="settings-content-scroll"]')
    expect(alert?.querySelector('[role="alert"]')).not.toBeNull()
    expect(alert?.textContent).toContain('Settings could not be saved')
    expect(alert?.textContent).toContain('Could not save notification preference. Try again.')
    expect(alert?.querySelector('section')?.dataset.alertVariant).toBe('card')
    expect(alert?.nextElementSibling).toBe(scroll)

    const dismiss = alert?.querySelector<HTMLButtonElement>('[aria-label="Dismiss settings error"]')

    act(() => {
      dismiss?.click()
    })

    expect(useSettingsStore.getState().settingsWriteError).toBeUndefined()
    expect(document.body.querySelector('[data-slot="settings-write-error"]')).toBeNull()
  })

  it.each([{ isComposing: true }, { keyCode: 229 }])(
    'preserves the native composing Escape action through the Settings dialog: %j',
    async (composition) => {
      const onClose = vi.fn()
      await act(async () => root.render(<SettingsPage open onClose={onClose} />))
      const search = document.querySelector<HTMLInputElement>(
        '[data-slot="settings-global-search"] input'
      )!
      await act(async () => {
        search.focus()
        fireEvent.change(search, { target: { value: 'proxy' } })
      })
      const event = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
        ...composition
      })
      await act(async () => {
        search.dispatchEvent(event)
      })
      expect(event.defaultPrevented).toBe(false)
      expect(search.value).toBe('proxy')
      expect(document.activeElement).toBe(search)
      expect(document.querySelector('[role="listbox"]')).not.toBeNull()
      expect(onClose).not.toHaveBeenCalled()
    }
  )

  it('keeps the dialog open when Escape closes the global search results', async () => {
    const onClose = vi.fn()
    await act(async () => root.render(<SettingsPage open onClose={onClose} />))

    const search = document.body.querySelector<HTMLInputElement>(
      '[data-slot="settings-global-search"] input'
    )
    expect(search).not.toBeNull()

    await act(async () => {
      search?.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
        search,
        'proxy'
      )
      search?.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(document.body.querySelector('[role="listbox"]')).not.toBeNull()

    // First Escape closes only the results list; the dialog stays open.
    await act(async () => {
      search?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      )
    })
    expect(document.body.querySelector('[role="listbox"]')).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
    expect(document.body.querySelector('[data-slot="settings-surface"]')).not.toBeNull()

    // Second Escape, with the list closed, falls through to the dialog's normal close path.
    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      )
    })
    expect(onClose).toHaveBeenCalled()
  })

  it('opens the team connection settings from the credentials panel', async () => {
    window.api.settings.getGitHubTokenStatus = vi.fn().mockResolvedValue({ configured: false })
    window.api.settings.listDeviceCredentials = vi.fn().mockResolvedValue({ credentials: [] })
    const snapshot = await window.api.settings.getSettings()
    vi.mocked(window.api.settings.getSettings).mockResolvedValue({
      ...snapshot,
      providers: [
        {
          id: TEAM_PROVIDER_ID,
          type: 'lab',
          name: 'team',
          models: ['team:research'],
          supportsImageInput: false,
          hasKey: false,
          needsKey: false
        }
      ]
    })
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => navButton('Credentials')?.click())

    const findManageButton = (): HTMLButtonElement | undefined =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === 'Manage'
      )
    await waitFor(() => expect(findManageButton()).toBeDefined())
    await act(async () => findManageButton()?.click())

    await waitFor(() =>
      expect(document.body.querySelector('[data-settings-anchor="team.connection"]')).not.toBeNull()
    )
    expect(navButton('Team')?.getAttribute('aria-current')).toBe('page')
  })

  it('mounts General by default with grouped nav items and a close control', async () => {
    useSettingsStore.setState({
      providers: [
        {
          id: 'p1',
          type: 'custom',
          name: 'Gateway',
          baseUrl: 'https://gateway.test/v1',
          model: 'test-model',
          models: ['test-model'],
          supportsImageInput: false,
          maskedKey: 'sk-a…wxyz',
          hasKey: true,
          needsKey: false,
          lastValidatedAt: 1
        }
      ],
      activeProviderId: 'p1',
      activeModel: 'test-model'
    })

    await act(async () => root.render(<SettingsPage open={false} onClose={vi.fn()} />))
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    useSettingsStore.getState().openSettings()
    await act(async () => {
      root.render(
        <SettingsPage open={useSettingsStore.getState().isSettingsOpen} onClose={vi.fn()} />
      )
    })

    // Dialog content is portaled to the document body.
    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.getAttribute('data-slot')).toBe('settings-dialog')
    expect(dialog?.querySelector('[data-slot="settings-surface"]')?.className).toContain(
      'overscroll-contain'
    )

    // Resource management belongs to Resource Center; Settings retains app configuration.
    const nav = document.body.querySelector('nav[aria-label="Settings"]')
    expect(nav).not.toBeNull()
    expect(nav?.className).toContain('bg-background')
    expect(nav?.className).toContain('md:w-48')
    expect(nav?.className).toContain('w-[min(86vw,320px)]')
    expect(nav?.className).toContain('min-h-0')
    expect(nav?.className).toContain('overflow-hidden')
    const navScroll = nav?.querySelector<HTMLElement>('[data-slot="settings-navigation-scroll"]')
    const navFooter = nav?.querySelector<HTMLElement>('[data-slot="settings-navigation-footer"]')
    expect(navScroll?.className).toContain('overflow-y-auto')
    expect(navFooter?.className).toContain('border-t')
    expect(nav?.parentElement?.nextElementSibling?.className).toContain('bg-card')
    expect(nav?.textContent).toContain('Intelligence')
    expect(nav?.textContent).toContain('Connections')
    expect(nav?.textContent).toContain('Workspace')
    expect(nav?.textContent).toContain('System')
    expect(nav?.textContent).not.toContain('Remote access')
    const navItems = navScroll?.querySelectorAll('li') ?? []
    expect([...navItems].map((item) => item.textContent?.trim())).toEqual([
      'General',
      'Appearance',
      'Notifications',
      'Built-in browser',
      'Model',
      'Agent',
      'Skills',
      'Specialists',
      'Memory',
      'Connectors',
      'Network',
      'Remote',
      'Team',
      'Credentials',
      'Compute',
      'Tags',
      'Permissions',
      'Runtimes',
      'Storage',
      'Usage',
      'Archived'
    ])
    const navGroups = Array.from(navScroll?.querySelectorAll(':scope > div') ?? [])
    const connectionsGroup = navGroups.find(
      (group) => group.firstElementChild?.textContent?.trim() === 'Connections'
    )
    const workspaceGroup = navGroups.find(
      (group) => group.firstElementChild?.textContent?.trim() === 'Workspace'
    )
    expect(connectionsGroup?.querySelector('li:last-child button')?.textContent).toBe('Compute')
    expect(workspaceGroup?.contains(navButton('Compute') ?? null)).toBe(false)
    expect(navFooter?.textContent).toContain('Feedback')
    const modelNavButton = navButton('Model')
    const agentNavButton = navButton('Agent')
    expect(modelNavButton?.querySelector('.lucide-brain')).not.toBeNull()
    expect(agentNavButton?.querySelector('.lucide-bot')).not.toBeNull()
    expect(navButton('Team')?.querySelector('.lucide-handshake')).not.toBeNull()
    expect(modelNavButton?.className).toContain('h-8')
    expect(agentNavButton?.className).toContain('h-8')
    expect(agentNavButton?.className).toContain('text-sm')
    expect(agentNavButton?.parentElement?.tagName).toBe('LI')
    expect(nav?.querySelector('[aria-current="page"]')?.textContent).toContain('General')
    expect(document.body.querySelector('[data-settings-anchor="general.about"]')).not.toBeNull()
    expect(document.body.querySelector('section[aria-label="Providers"]')).toBeNull()

    // The header shows the panel title and a close control.
    expect(document.body.querySelector('[aria-label="Close settings"]')).not.toBeNull()
    expect(document.body.querySelector('[aria-label="Back"]')?.getAttribute('data-slot')).toBe(
      'button'
    )
    expect(document.body.querySelector('[aria-label="Maximize"]')?.getAttribute('data-slot')).toBe(
      'button'
    )

    await act(async () => navButton('Model')?.click())

    // The Model panel splits the Main model section (model + reasoning effort on one row),
    // the Scenario models accordion card (Subagent / Reviewer / Vision), and provider management;
    // agent framework moved to the Agent sub-panel.
    expect(document.body.textContent).toContain('Main model')
    expect(document.body.textContent).toContain('Reasoning effort')
    expect(document.body.textContent).toContain('preserve relative strength when models change')
    expect(document.body.textContent).toContain('may approximate unsupported levels')
    expect(document.body.textContent).toContain('Providers')
    expect(document.body.textContent).not.toContain('Agent framework')
    expect(document.body.querySelectorAll('[data-slot="settings-section"]')).toHaveLength(3)
    expect(
      Array.from(document.body.querySelectorAll('[data-slot="settings-section"]')).map((section) =>
        section.getAttribute('aria-label')
      )
    ).toEqual(['Main model', 'Scenario models', 'Providers'])
    const mainModel = Array.from(
      document.body.querySelectorAll('[data-slot="settings-section"]')
    ).find((section) => section.getAttribute('aria-label') === 'Main model')
    expect(mainModel?.querySelector('[aria-label="Reasoning effort"]')).not.toBeNull()
    expect(mainModel?.querySelector('[data-slot="settings-row"]')?.className).toContain(
      'grid-cols-1'
    )
    expect(mainModel?.querySelector('[data-slot="settings-row"]')?.className).toContain(
      'lg:grid-cols-[minmax(0,1fr)_auto]'
    )
    expect(document.body.textContent).toContain(
      'Models for session details, subagents, review, and image understanding.'
    )
    // The add action is available beside the section heading and remains at the end of the list.
    const providersSection = document.body.querySelector<HTMLElement>(
      'section[aria-label="Providers"]'
    )
    const addButton = Array.from(
      providersSection?.querySelectorAll<HTMLButtonElement>('button') ?? []
    ).find((button) => button.textContent?.trim() === 'Add provider')
    expect(addButton?.getAttribute('data-variant')).toBe('outline')
    expect(addButton?.getAttribute('data-size')).toBe('sm')
    const addRow = Array.from(
      providersSection?.querySelectorAll<HTMLButtonElement>('button') ?? []
    ).find(
      (button) =>
        button.textContent?.trim() === 'Add provider' && button.className.includes('border-dashed')
    )
    expect(addRow?.className).toContain('border-dashed')
  })

  it('uses the Compute preload once, then refreshes hosts on a later entry', async () => {
    const listHosts = vi.mocked(window.api.compute.list)

    await act(async () =>
      root.render(
        <StrictMode>
          <SettingsPage open onClose={vi.fn()} />
        </StrictMode>
      )
    )
    await act(async () => navButton('Compute')?.click())

    expect(listHosts).toHaveBeenCalledOnce()

    await act(async () => navButton('Model')?.click())
    await act(async () => navButton('Compute')?.click())

    expect(listHosts).toHaveBeenCalledTimes(2)
  })

  it('opens the Permissions panel from Workspace navigation', async () => {
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => navButton('Permissions')?.click())

    expect(document.body.querySelector('h2:not(.sr-only)')?.textContent).toBe('Permissions')
    expect(
      document.body.querySelector<HTMLButtonElement>('[aria-label="Filter permissions by scope"]')
        ?.textContent
    ).toContain('All (1)')
    expect(document.body.textContent).toContain('Search articles')
    expect(document.body.textContent).toContain('Project: Oncology review')
    expect(
      document.body.querySelector<HTMLElement>('[data-slot="settings-content-scroll"]')?.className
    ).toContain('overflow-y-auto')
    expect(
      document.body.querySelector<HTMLElement>('[aria-label="Filter permissions by scope"]')
        ?.parentElement?.className
    ).toContain('sticky')
  })

  it('forwards session scope navigation from the Permissions panel', async () => {
    const onOpenSession = vi.fn()
    vi.mocked(window.api.permissions.list).mockResolvedValue({
      version: 1,
      incompleteStores: [],
      grants: [
        {
          id: 'session-grant',
          revision: 1,
          family: 'file_operations',
          capabilityKind: 'file_operation',
          capabilityLabel: 'Edit',
          scopeKind: 'session',
          scopeLabel: 'Session: Analyze samples',
          projectId: 'project-1',
          sessionId: 'session-1'
        }
      ],
      counts: { all: 1, global: 0, project: 0, session: 1 }
    })

    await act(async () =>
      root.render(<SettingsPage open onClose={vi.fn()} onOpenSession={onOpenSession} />)
    )
    await act(async () => navButton('Permissions')?.click())
    await waitFor(() =>
      expect(
        document.body.querySelector<HTMLButtonElement>(
          '[aria-label="Open Session: Analyze samples"]'
        )
      ).not.toBeNull()
    )
    await act(async () =>
      document.body
        .querySelector<HTMLButtonElement>('[aria-label="Open Session: Analyze samples"]')
        ?.click()
    )

    expect(onOpenSession).toHaveBeenCalledWith('session-1')
  })

  it('shows the agent framework on the Agent sub-panel', async () => {
    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })

    await openAgentPanel()

    expect(document.body.textContent).toContain('Agent framework')
    expect(document.body.textContent).not.toContain('Add provider')
    expect(document.body.querySelector('nav [aria-current="page"]')?.textContent?.trim()).toBe(
      'Agent'
    )
  })

  it('shows Repair for the failed selected runtime even when it has no detected path', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    api.settings.getPreflight = vi.fn().mockResolvedValue({
      claudeReady: false,
      opencodeReady: false,
      codexReady: false,
      agentFrameworkId: 'claude-code',
      agentReady: false,
      activeProviderReady: false
    })
    useSettingsStore.setState({
      environmentCheck: {
        checkedAt: 1,
        platform: 'darwin',
        architecture: 'arm64',
        ready: false,
        canAutoInstall: false,
        agentFrameworkId: 'claude-code',
        runtime: { found: false },
        checks: [
          {
            id: 'agent',
            label: 'Claude runtime',
            status: 'failed',
            summary: 'Claude is missing.',
            detail: 'No executable was found on PATH.'
          }
        ]
      }
    })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await openAgentPanel()

    expect(document.body.querySelector('[aria-label="Repair Claude Agent"]')).not.toBeNull()
    expect(document.body.querySelector('[aria-label="Repair OpenCode"]')).toBeNull()
    const repairNotice = document.body.querySelector('[aria-label="Agent runtime repair issues"]')
    expect(repairNotice?.textContent).toContain('Claude Code cannot be accessed.')
    expect(repairNotice?.textContent).toContain('Repair the selected agent before using it.')
    expect(repairNotice?.textContent).toContain('Claude runtime')
    expect(repairNotice?.textContent).toContain('Claude is missing.')
    expect(repairNotice?.textContent).not.toContain('No executable was found on PATH.')
  })

  it('opens repair from a failed Agent card and removes the notice after repair succeeds', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    api.settings.getPreflight = vi.fn().mockResolvedValue({
      claudeReady: false,
      opencodeReady: false,
      codexReady: false,
      agentFrameworkId: 'claude-code',
      agentReady: false,
      activeProviderReady: false
    })
    const failedEnvironment = {
      checkedAt: 1,
      platform: 'darwin' as const,
      architecture: 'arm64',
      ready: false,
      canAutoInstall: false,
      agentFrameworkId: 'claude-code' as const,
      runtime: { found: false },
      checks: [
        {
          id: 'agent' as const,
          label: 'Claude runtime',
          status: 'failed' as const,
          summary: 'Claude is missing.'
        }
      ]
    }
    const repairedEnvironment = {
      ...failedEnvironment,
      checkedAt: 2,
      ready: true,
      runtime: { found: true, path: '/data/claude' },
      checks: []
    }
    const installClaude = vi.fn().mockResolvedValue({ installId: 'claude-test', ok: true })
    const checkEnvironment = vi.fn().mockImplementation(async () => {
      useSettingsStore.setState({ environmentCheck: repairedEnvironment })
      return repairedEnvironment
    })
    useSettingsStore.setState({
      environmentCheck: failedEnvironment,
      installClaude,
      checkEnvironment
    })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await openAgentPanel()
    await act(async () => {
      document.body
        .querySelector<HTMLElement>('[aria-label="Repair required for Claude Agent"]')
        ?.click()
    })

    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    expect(dialog?.textContent).toContain('Claude Agent needs repair')
    const cancelButton = Array.from(
      dialog?.querySelectorAll<HTMLButtonElement>('button') ?? []
    ).find((button) => button.textContent === 'Cancel')
    const repairButton = dialog?.querySelector<HTMLButtonElement>(
      '[aria-label="Repair Claude Agent"]'
    )
    expect(cancelButton?.dataset.size).toBe('default')
    expect(repairButton?.dataset.size).toBe(cancelButton?.dataset.size)

    const idle = await window.api.acp.getState()
    const notify = vi.mocked(window.api.acp.onState).mock.calls.at(-1)?.[0]
    await act(async () =>
      notify?.({ ...idle, promptInFlight: true, promptInFlightSessionIds: ['active'] })
    )
    expect(repairButton?.disabled).toBe(true)
    await act(async () => notify?.(idle))
    openRadixMenu(repairButton)
    const managed = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')
    ).find((item) => item.textContent?.includes('App-managed download (recommended)'))
    await act(async () => {
      clickRadixMenuItem(managed)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(installClaude).toHaveBeenCalledWith('managed', undefined)
    expect(checkEnvironment).toHaveBeenCalledWith({ force: true })
    expect(document.body.querySelector('[aria-label="Agent runtime repair issues"]')).toBeNull()
  })

  it('shows every failed Codex component in the Agent repair notice', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    api.settings.getSettings = vi.fn().mockResolvedValue({
      claude: {},
      opencode: {},
      codex: { resolvedPath: '/usr/local/bin/codex-acp' },
      providers: [],
      agentFrameworkId: 'codex',
      agentFrameworks: [{ id: 'codex', displayName: 'Codex', supportsSkills: false }]
    })
    api.settings.getPreflight = vi.fn().mockResolvedValue({
      claudeReady: false,
      opencodeReady: false,
      codexReady: false,
      agentFrameworkId: 'codex',
      agentReady: false,
      activeProviderReady: false
    })
    useSettingsStore.setState({
      agentFrameworkId: 'codex',
      environmentCheck: {
        checkedAt: 1,
        platform: 'darwin',
        architecture: 'arm64',
        ready: false,
        canAutoInstall: false,
        agentFrameworkId: 'codex',
        runtime: { found: false },
        checks: [
          {
            id: 'agent',
            label: 'Codex native CLI',
            status: 'failed',
            summary: 'Native Codex CLI is not installed.'
          },
          {
            id: 'agent',
            label: 'Codex ACP adapter',
            status: 'failed',
            summary: 'Codex ACP adapter is not installed.'
          }
        ]
      }
    })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await openAgentPanel()

    const repairNotice = document.body.querySelector('[aria-label="Agent runtime repair issues"]')
    expect(repairNotice?.textContent).toContain('Codex cannot be accessed.')
    expect(repairNotice?.textContent).toContain('Repair the selected agent before using it.')
    expect(repairNotice?.textContent).toContain('Codex native CLI')
    expect(repairNotice?.textContent).toContain('Native Codex CLI is not installed.')
    expect(repairNotice?.textContent).toContain('Codex ACP adapter')
    expect(repairNotice?.textContent).toContain('Codex ACP adapter is not installed.')
  })

  it('shows system and installation-network blockers above the Agent cards', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    api.settings.getPreflight = vi.fn().mockResolvedValue({
      claudeReady: false,
      opencodeReady: false,
      codexReady: false,
      agentFrameworkId: 'claude-code',
      agentReady: false,
      activeProviderReady: false
    })
    useSettingsStore.setState({
      environmentCheck: {
        checkedAt: 1,
        platform: 'darwin',
        architecture: 'arm64',
        ready: false,
        canAutoInstall: false,
        agentFrameworkId: 'claude-code',
        runtime: { found: false },
        checks: [
          {
            id: 'system',
            label: 'System compatibility',
            status: 'failed',
            summary: 'This host has no app-managed runtime package.'
          },
          {
            id: 'install-network',
            label: 'Installation network',
            status: 'failed',
            summary: 'Neither trusted registry is reachable.'
          }
        ]
      }
    })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await openAgentPanel()

    const blocker = document.body.querySelector('[aria-label="Agent installation blockers"]')
    expect(blocker?.textContent).toContain('System compatibility')
    expect(blocker?.textContent).toContain('This host has no app-managed runtime package.')
    expect(blocker?.textContent).toContain('Installation network')
    expect(blocker?.textContent).toContain('Neither trusted registry is reachable.')

    const claudeInstallTrigger = document.body.querySelector<HTMLButtonElement>(
      '[aria-label="Install Claude Agent"]'
    )
    expect(claudeInstallTrigger).not.toBeNull()
    openRadixMenu(claudeInstallTrigger)
    const claudeManaged = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')
    ).find((item) => item.textContent?.includes('App-managed download'))
    expect(claudeManaged?.getAttribute('data-disabled')).toBe('')

    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    openRadixMenu(document.body.querySelector<HTMLButtonElement>('[aria-label="Install OpenCode"]'))
    const opencodeManaged = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')
    ).find((item) => item.textContent?.includes('App-managed download'))
    expect(opencodeManaged?.getAttribute('data-disabled')).toBeNull()
  })

  it('keeps Model and Agent as first-level tabs while navigating settings', async () => {
    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })

    expect(navButton('Model')?.parentElement?.tagName).toBe('LI')
    expect(navButton('Agent')?.parentElement?.tagName).toBe('LI')
    await act(async () => navButton('General')?.click())
    expect(navButton('Agent')).not.toBeUndefined()
    expect(navButton('Agent')?.tabIndex).toBe(0)
  })

  it('keeps Agent available when a skill mention deep-links into settings', async () => {
    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })

    await act(async () => {
      useSettingsStore.getState().openSettingsToSkill('alpha')
    })

    expect(navButton('Agent')?.parentElement?.tagName).toBe('LI')
    expect(navButton('Agent')?.tabIndex).toBe(0)
  })

  it('uses an off-canvas settings navigation on a narrow browser viewport', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query === '(max-width: 767px)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn()
      }))
    )

    const onClose = vi.fn()
    const settingsRef = createRef<SettingsPageHandle>()
    await act(async () => {
      root.render(<SettingsPage ref={settingsRef} open onClose={onClose} />)
    })
    const nav = document.body.querySelector<HTMLElement>('nav[aria-label="Settings"]')
    expect(nav?.getAttribute('aria-hidden')).toBe('true')
    expect(document.body.querySelector('[data-slot="settings-surface"]')?.className).toContain(
      'h-[calc(100dvh-var(--windows-titlebar-height))]'
    )

    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[aria-label="Open settings navigation"]')
        ?.click()
    })
    expect(nav?.getAttribute('aria-hidden')).toBeNull()
    const drawer = document.body.querySelector<HTMLElement>(
      '[data-slot="mobile-settings-navigation"]'
    )
    const content = document.body.querySelector<HTMLElement>('[data-slot="settings-main"]')
    expect(drawer?.getAttribute('role')).toBe('dialog')
    expect(drawer?.getAttribute('aria-modal')).toBe('true')
    expect(content?.hasAttribute('inert')).toBe(true)
    expect(content?.getAttribute('aria-hidden')).toBe('true')
    expect(nav?.contains(document.activeElement)).toBe(true)

    const search = nav!.querySelector<HTMLInputElement>('[aria-label="Search settings"]')!
    await act(async () => {
      search.focus()
      fireEvent.change(search, { target: { value: 'proxy' } })
    })
    expect(nav!.querySelector('[role="listbox"]')).not.toBeNull()
    await act(async () => fireEvent.keyDown(search, { key: 'Escape' }))
    expect(nav!.querySelector('[role="listbox"]')).toBeNull()
    expect(nav?.getAttribute('aria-hidden')).toBeNull()
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      )
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(nav?.getAttribute('aria-hidden')).toBe('true')
    expect(drawer?.getAttribute('role')).toBeNull()
    expect(content?.hasAttribute('inert')).toBe(false)
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Open settings navigation')
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[aria-label="Open settings navigation"]')
        ?.click()
    })

    const generalTab = Array.from(nav?.querySelectorAll('button') ?? []).find((button) =>
      /general/i.test(button.textContent ?? '')
    )
    await act(async () => generalTab?.click())
    expect(nav?.getAttribute('aria-hidden')).toBe('true')
    expect(
      Array.from(document.body.querySelectorAll('h2')).some((heading) =>
        heading.textContent?.includes('General')
      )
    ).toBe(true)

    await act(async () => navButton('Model')?.click())
    const addProvider = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button')
    ).find((button) => button.textContent?.trim() === 'Add provider')
    act(() => addProvider?.click())
    pickProviderKind('custom')
    expect(document.body.querySelector('[aria-label="Provider type"]')).not.toBeNull()

    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[aria-label="Open settings navigation"]')
        ?.click()
    })
    act(() => {
      expect(settingsRef.current?.closeActivePane()).toBe(true)
    })
    expect(nav?.getAttribute('aria-hidden')).toBe('true')
    expect(document.body.querySelector('[aria-label="Provider type"]')).not.toBeNull()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('opens Add provider as a history-driven sub-page and returns via the back arrow', () => {
    useSettingsStore.setState({ agentFrameworkId: 'claude-code' })
    useSettingsStore.getState().openSettingsToPanel('model')
    act(() => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })

    const clickByText = (text: string): void => {
      const button = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
        (candidate) => candidate.textContent?.trim() === text
      )
      act(() => button?.click())
    }

    clickByText('Add provider')

    // The sub-page shows a "Model › Add provider" breadcrumb and the provider picker, hiding the
    // Claude section. There is no standalone in-content back arrow. With Claude Code as the active
    // framework, Anthropic is the recommended provider.
    const crumb = document.body.querySelector<HTMLButtonElement>('[aria-label="Back to model"]')
    expect(crumb).not.toBeNull()
    expect(document.body.textContent).toContain('Add provider')
    expect(document.body.querySelector('[aria-label="Back to providers"]')).toBeNull()
    expect(document.body.querySelector('[aria-label="Search providers"]')).not.toBeNull()
    expect(document.body.querySelector('[aria-label="Provider type"]')).toBeNull()
    expect(
      document.body.querySelector('[data-provider-kind="official:anthropic"]')?.textContent
    ).toContain('Recommended')
    expect(document.body.querySelector('section[aria-label="Claude"]')).toBeNull()

    // Picking a card opens the form for that provider as its own history location.
    pickProviderKind('official:deepseek')
    const typeHeader = document.body.querySelector('[aria-label="Provider type"]')
    expect(typeHeader?.textContent).toContain('DeepSeek')
    expect(document.body.querySelector('[aria-label="Search providers"]')).toBeNull()

    // The shared top back arrow steps back to the picker, then to the provider list.
    const back = document.body.querySelector<HTMLButtonElement>('[aria-label="Back"]')
    act(() => back?.click())
    expect(document.body.querySelector('[aria-label="Search providers"]')).not.toBeNull()
    act(() => back?.click())
    expect(document.body.querySelector('section[aria-label="Providers"]')).not.toBeNull()
    expect(document.body.querySelector('[aria-label="Search providers"]')).toBeNull()

    // Forward re-enters the picker and then the form as history locations.
    const forward = document.body.querySelector<HTMLButtonElement>('[aria-label="Forward"]')
    act(() => forward?.click())
    act(() => forward?.click())
    expect(document.body.querySelector('[aria-label="Provider type"]')?.textContent).toContain(
      'DeepSeek'
    )

    // Change returns to the picker the form came from instead of stacking another one.
    clickByText('Change')
    expect(document.body.querySelector('[aria-label="Search providers"]')).not.toBeNull()
    expect(document.body.querySelector<HTMLButtonElement>('[aria-label="Forward"]')?.disabled).toBe(
      false
    )

    // The breadcrumb root crumb returns to the provider list too.
    const rootCrumb = document.body.querySelector<HTMLButtonElement>('[aria-label="Back to model"]')
    act(() => rootCrumb?.click())
    expect(document.body.querySelector('section[aria-label="Providers"]')).not.toBeNull()
  })

  it('switches an edited SenseNova Global provider to the China catalog and back', async () => {
    const provider: ProviderView = {
      id: 'sensenova-global',
      type: 'official',
      vendorId: 'sensenova',
      name: 'SenseNova',
      region: 'global',
      models: ['sensenova-6.8-flash-lite'],
      maskedKey: '••••test',
      hasKey: true,
      needsKey: false,
      supportsImageInput: true
    }
    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => {
      useSettingsStore.setState({ providers: [provider], activeProviderId: provider.id })
    })
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Edit"]')?.click()
    )
    expect(document.body.textContent).not.toContain('deepseek-v4-pro')
    for (const region of ['China', 'Global']) {
      openRadixMenu(document.body.querySelector<HTMLElement>('[aria-label="Endpoint"]'))
      clickRadixMenuItem(
        Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find(
          (option) => option.textContent === region
        )
      )
      expect(document.body.querySelector('[aria-label="Endpoint"]')?.textContent).toBe(region)
      expect(document.body.textContent?.includes('deepseek-v4-pro')).toBe(region === 'China')
      expect(document.body.textContent).toContain('sensenova-6.8-flash-lite')
    }
    expect(useSettingsStore.getState().providers[0]?.region).toBe('global')
  })

  it('scopes catalog history to the current key and workspace and retries a settings read independently', async () => {
    const catalog = { fetchedAt: 123, models: [{ id: 'workspace-only' }] }
    const provider: ProviderView = {
      id: 'account',
      name: 'Anthropic',
      type: 'official',
      vendorId: 'anthropic',
      models: ['workspace-only'],
      hasKey: true,
      needsKey: false,
      supportsImageInput: false,
      catalogParameters: { workspaceId: 'first' },
      modelCatalog: catalog,
      modelCatalogStatus: { attemptedAt: 124, ok: false, code: 'timeout' }
    }
    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    const saved = { fetchedAt: 125, models: [{ id: 'new-saved-model' }] }
    const refresh = vi.fn().mockResolvedValue({
      ok: true,
      category: 'ok',
      catalog: saved,
      catalogStatus: { attemptedAt: 125, ok: true },
      refreshFailed: true
    })
    await act(async () =>
      useSettingsStore.setState({ providers: [provider], refreshProviderModels: refresh })
    )
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Edit"]')!.click()
    )
    const button = (name: string): HTMLButtonElement =>
      Array.from(document.body.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === name
      )!
    for (const [id, next, original] of [
      ['catalog-workspaceId', 'second', 'first'],
      ['provider-key', 'new-key', '']
    ]) {
      expect(document.body.textContent).toContain('Last updated:')
      expect(document.body.textContent).toContain('Model refresh failed.')
      const input = document.getElementById(id)!
      act(() => fireEvent.change(input, { target: { value: next } }))
      expect(document.body.textContent).not.toContain('workspace-only')
      expect(document.body.textContent).not.toContain('Last updated:')
      expect(document.body.textContent).not.toContain('Model refresh failed.')
      expect(button('Refresh model list').disabled).toBe(false)
      act(() => fireEvent.change(input, { target: { value: original } }))
    }
    await act(async () => button('Refresh model list').click())
    expect(document.body.textContent).toContain('Model list saved.')
    expect(document.body.textContent).toContain('new-saved-model')
    expect(document.body.textContent).not.toContain('Model refresh failed.')
    const read = vi.mocked(window.api.settings.getSettings)
    read.mockResolvedValueOnce({
      ...(await read()),
      providers: [
        { ...provider, modelCatalog: saved, modelCatalogStatus: { attemptedAt: 125, ok: true } }
      ]
    })
    await act(async () => button('Retry').click())
    expect(document.body.textContent).not.toContain('Model list saved.')
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('keeps a local catalog write failure distinct from a vendor network failure', async () => {
    const provider: ProviderView = {
      id: 'anthropic-provider',
      configRevision: 4,
      type: 'official',
      vendorId: 'anthropic',
      name: 'Anthropic',
      models: ['claude-sonnet-4-5'],
      model: 'claude-sonnet-4-5',
      maskedKey: 'sk-…test',
      hasKey: true,
      needsKey: false,
      supportsImageInput: true
    }
    useSettingsStore.setState({ providers: [provider], activeProviderId: provider.id })
    const refreshProviderModels = vi.fn().mockRejectedValue(new Error('settings.json write failed'))
    useSettingsStore.setState({ refreshProviderModels: refreshProviderModels as never })

    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => {
      useSettingsStore.setState({ providers: [provider], activeProviderId: provider.id })
    })
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Edit"]')?.click()
    )
    const refresh = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Refresh model list'
    )
    await act(async () => refresh?.click())

    expect(refreshProviderModels).toHaveBeenCalledWith({
      providerId: provider.id,
      expectedConfigRevision: 4
    })
    const alertText = document.body.querySelector('[role="alert"]')?.textContent ?? ''
    expect(alertText).toContain('Model refresh failed. The previous list is kept.')
    expect(alertText).toContain('Something went wrong. Try again.')
    expect(alertText).not.toContain('Check your network')
  })

  it('opens Usage as a standalone history-driven settings panel', async () => {
    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })

    const usageEntry = navButton('Usage')
    expect(usageEntry).not.toBeNull()
    await act(async () => usageEntry?.click())
    await waitFor(() =>
      expect(document.body.querySelector('[data-slot="token-usage-panel"]')).not.toBeNull()
    )

    expect(document.body.querySelector('[data-slot="token-usage-panel"]')).not.toBeNull()
    expect(
      document.body.querySelector('nav[aria-label="Settings"] [aria-current="page"]')?.textContent
    ).toContain('Usage')
    expect(document.body.querySelector('[aria-label="Back to model"]')).toBeNull()

    const back = document.body.querySelector<HTMLButtonElement>('[aria-label="Back"]')
    act(() => back?.click())
    expect(navButton('General')?.getAttribute('aria-current')).toBe('page')

    const forward = document.body.querySelector<HTMLButtonElement>('[aria-label="Forward"]')
    act(() => forward?.click())
    expect(document.body.querySelector('[data-slot="token-usage-panel"]')).not.toBeNull()
  })

  it('closes a nested dialog, then a breadcrumb, then Settings with the close-pane shortcut', () => {
    const onClose = vi.fn()
    const settingsRef = createRef<SettingsPageHandle>()
    useSettingsStore.getState().openSettingsToPanel('model')
    act(() => {
      root.render(<SettingsPage ref={settingsRef} open onClose={onClose} />)
    })

    const addProvider = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button')
    ).find((button) => button.textContent?.trim() === 'Add provider')
    act(() => addProvider?.click())
    pickProviderKind('custom')
    expect(document.body.querySelector('[aria-label="Provider type"]')).not.toBeNull()

    act(() => {
      root.render(
        <>
          <SettingsPage ref={settingsRef} open onClose={onClose} />
          <Dialog.Root defaultOpen>
            <Dialog.Portal>
              <Dialog.Content>
                <Dialog.Title>Nested Settings dialog</Dialog.Title>
              </Dialog.Content>
            </Dialog.Portal>
          </Dialog.Root>
        </>
      )
    })
    expect(document.body.textContent).toContain('Nested Settings dialog')

    act(() => {
      expect(settingsRef.current?.closeActivePane()).toBe(true)
    })
    expect(document.body.textContent).not.toContain('Nested Settings dialog')
    expect(document.body.querySelector('[aria-label="Provider type"]')).not.toBeNull()
    expect(onClose).not.toHaveBeenCalled()

    const inlineDialog = document.createElement('div')
    inlineDialog.setAttribute('role', 'dialog')
    inlineDialog.setAttribute('aria-modal', 'true')
    document.body.appendChild(inlineDialog)
    act(() => {
      expect(settingsRef.current?.closeActivePane()).toBe(true)
    })
    inlineDialog.remove()
    // The form steps back to the Add provider picker, then the picker to the provider list.
    expect(document.body.querySelector('[aria-label="Search providers"]')).not.toBeNull()
    act(() => {
      expect(settingsRef.current?.closeActivePane()).toBe(true)
    })
    expect(document.body.querySelector('section[aria-label="Providers"]')).not.toBeNull()
    expect(document.body.querySelector<HTMLButtonElement>('[aria-label="Back"]')?.disabled).toBe(
      true
    )
    expect(onClose).not.toHaveBeenCalled()

    act(() => {
      expect(settingsRef.current?.closeActivePane()).toBe(true)
    })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('dispatches the close-pane Escape to an active link-safety dialog', () => {
    const settingsRef = createRef<SettingsPageHandle>()
    const onLinkClose = vi.fn()
    act(() => {
      root.render(
        <>
          <SettingsPage ref={settingsRef} open onClose={vi.fn()} />
          <LinkSafetyModal
            url="https://example.com/paper"
            isOpen
            onClose={onLinkClose}
            onConfirm={vi.fn()}
          />
        </>
      )
    })

    act(() => {
      expect(settingsRef.current?.closeActivePane()).toBe(true)
    })

    expect(onLinkClose).toHaveBeenCalledOnce()
  })

  it('recommends the framework vendor in the Add provider picker (Codex → OpenAI, OpenCode → DeepSeek)', async () => {
    // Claude Code → Anthropic is covered by the history-navigation test above.
    const scenarios = [
      {
        framework: 'codex',
        runtime: { codex: { resolvedPath: '/x/codex' } },
        key: 'official:openai',
        label: 'OpenAI'
      },
      {
        framework: 'opencode',
        runtime: { opencode: { resolvedPath: '/x/opencode' } },
        key: 'official:deepseek',
        label: 'DeepSeek'
      }
    ] as const

    for (const { framework, runtime, key, label } of scenarios) {
      useSettingsStore.getState().openSettingsToPanel('model')
      await act(async () => {
        root.render(<SettingsPage open onClose={vi.fn()} />)
      })
      // Set the framework after the initial load() settles, and give the runtime a resolved path
      // so the detect-on-view effect doesn't overwrite it.
      useSettingsStore.setState({ agentFrameworkId: framework, ...runtime })

      const addProvider = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>('button')
      ).find((button) => button.textContent?.trim() === 'Add provider')
      act(() => addProvider?.click())

      const recommended = Array.from(
        document.body.querySelectorAll('[data-slot="provider-picker-card"]')
      ).filter((card) => card.textContent?.includes('Recommended'))
      expect(recommended.map((card) => card.getAttribute('data-provider-kind'))).toEqual([key])
      expect(recommended[0]?.textContent).toContain(label)

      act(() => root.unmount())
      container.remove()
      document.body.innerHTML = ''
      container = document.createElement('div')
      document.body.appendChild(container)
      root = createRoot(container)
    }
  })

  it('defaults a custom gateway to the active framework API format', async () => {
    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    useSettingsStore.setState({
      agentFrameworkId: 'opencode',
      agentFrameworks: [
        {
          id: 'opencode',
          displayName: 'OpenCode',
          supportedApiTypes: ['chat-completions', 'messages'],
          supportsSkills: true
        }
      ],
      opencode: { resolvedPath: '/x/opencode' }
    })

    const addProvider = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button')
    ).find((button) => button.textContent?.trim() === 'Add provider')
    act(() => addProvider?.click())
    pickProviderKind('custom')

    expect(document.body.querySelector('[aria-label="API format"]')?.textContent).toContain(
      '/v1/chat/completions'
    )
  })

  it('waits for gateway discovery and keeps refresh failures inside the open picker', async () => {
    installCustomProviderSnapshot()
    const failure = { ok: false, category: 'network', code: 'timeout' } as const
    let fail!: () => void
    const refreshProviderModels = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            fail = () => resolve(failure)
          })
      )
      .mockResolvedValueOnce({
        ok: true,
        category: 'ok',
        catalog: { fetchedAt: 1, models: [{ id: 'candidate' }] }
      })
      .mockResolvedValueOnce(failure)
      .mockResolvedValueOnce({
        ok: true,
        category: 'ok',
        catalog: { fetchedAt: 2, models: [{ id: 'replacement' }] }
      })
      .mockResolvedValue(failure)
    useSettingsStore.setState({ refreshProviderModels })
    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Edit"]')!.click()
    )
    const button = (label: string): HTMLButtonElement =>
      Array.from(document.body.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === label
      )!
    const trigger = button('Get models')
    const picker = (): Element | null =>
      document.body
        .querySelector('input[aria-label="Search models"]')
        ?.closest('[role="dialog"]') ?? null
    act(() => trigger.click())
    expect(trigger.disabled).toBe(true)
    expect(trigger.getAttribute('aria-busy')).toBe('true')
    expect(picker()).toBeNull()
    await act(async () => fail())
    expect(picker()).toBeNull()
    expect(document.body.textContent).toContain('The model catalog request timed out.')
    expect(document.body.textContent).toContain('You can still add models manually.')
    expect(document.body.textContent).not.toContain('The previous list is kept.')
    expect(button('Add model').disabled).toBe(false)

    await act(async () => trigger.click())
    const dialog = picker()!
    expect(dialog.textContent).toContain('candidate')
    const clickInPicker = (label: string): void =>
      dialog.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click()
    act(() => clickInPicker('Add model · candidate'))
    await act(async () => clickInPicker('Refresh model list'))
    expect(picker()).toBe(dialog)
    expect(dialog.textContent).toContain('The previous list is kept.')
    expect(dialog.textContent).toContain('candidate')
    await act(async () => clickInPicker('Refresh model list'))
    expect(dialog.textContent).toContain('replacement')
    act(() => clickInPicker('Remove model · candidate'))
    expect(dialog.textContent).not.toContain('candidate')
    act(() => button('Finish').click())
    expect(document.body.textContent).not.toContain('The previous list is kept.')
    await act(async () => button('Get models').click())
    expect(picker()).toBeNull()
    expect(document.body.textContent).toContain('Could not fetch the model list.')
  })

  it('preserves the saved API format when editing a custom gateway', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    const provider = {
      id: 'custom-messages',
      type: 'custom',
      name: 'Messages gateway',
      baseUrl: 'https://gateway.example',
      model: 'model-a',
      models: ['model-a'],
      apiEndpoints: ['messages'],
      supportsImageInput: false,
      hasKey: true,
      maskedKey: 'sk-…test',
      needsKey: false
    }
    api.settings.getSettings = vi.fn().mockResolvedValue({
      claude: {},
      opencode: { resolvedPath: '/x/opencode' },
      codex: {},
      providers: [provider],
      activeProviderId: provider.id,
      activeModel: provider.model,
      agentFrameworkId: 'opencode',
      agentFrameworks: [
        {
          id: 'opencode',
          displayName: 'OpenCode',
          supportedApiTypes: ['chat-completions', 'messages'],
          supportsSkills: true
        }
      ]
    })
    api.settings.getPreflight = vi.fn().mockResolvedValue({
      opencodeReady: true,
      agentFrameworkId: 'opencode',
      agentReady: true,
      activeProviderReady: true
    })

    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[aria-label="Edit"]')?.click()
    })

    expect(document.body.querySelector('[aria-label="Provider type"]')?.textContent).toContain(
      'Custom Gateway'
    )
    expect(document.body.querySelector('[aria-label="API format"]')?.textContent).toContain(
      '/v1/messages'
    )
  })

  it('tests the current Provider edit without saving and keeps actions outside the scrolling form', async () => {
    installCustomProviderSnapshot()
    const validateProvider = vi.fn().mockResolvedValue({ ok: false, category: 'auth' })
    const saveValidatedProvider = vi.fn()
    useSettingsStore.setState({ validateProvider, saveValidatedProvider })
    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Edit"]')?.click()
    )
    fireEvent.change(document.body.querySelector<HTMLInputElement>('[aria-label="API key"]')!, {
      target: { value: 'candidate-key' }
    })
    const test = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Test connection'
    )
    expect(test).toBeDefined()
    expect(test?.closest('[data-slot="settings-content-scroll"]')).toBeNull()
    await act(async () => test?.click())
    expect(validateProvider).toHaveBeenCalledWith({
      edit: expect.objectContaining({
        id: 'custom-messages',
        key: 'candidate-key',
        requireExisting: true
      })
    })
    expect(saveValidatedProvider).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('Authentication failed. Check the API key.')
    expect(document.body.textContent).toContain('Changes have not been saved.')
    expect(document.body.querySelector<HTMLInputElement>('[aria-label="API key"]')?.value).toBe(
      'candidate-key'
    )
    fireEvent.change(document.body.querySelector<HTMLInputElement>('[aria-label="API key"]')!, {
      target: { value: 'another-key' }
    })
    expect(document.body.textContent).not.toContain('Authentication failed. Check the API key.')
  })

  it('persists an empty Magpie refresh in the editor without probing a model', async () => {
    const provider: ProviderView = {
      ...installCustomProviderSnapshot(),
      localPresetId: 'magpie',
      baseUrl: 'http://127.0.0.1:3425/v1',
      localModels: [{ id: 'model-a' }],
      modelCatalog: { fetchedAt: 1, models: [{ id: 'model-a' }] }
    }
    const catalog = { fetchedAt: 2, models: [] }
    const refreshProviderModels = vi.fn().mockResolvedValue({
      ok: true,
      category: 'ok',
      models: [],
      catalog,
      draftToken: 'empty-catalog'
    })
    const persistProvider = vi.fn(async () => {
      useSettingsStore.setState({
        providers: [
          {
            ...provider,
            model: undefined,
            models: [],
            localModels: [],
            modelCatalog: catalog,
            configRevision: 1
          }
        ],
        activeModel: undefined
      })
      return provider.id
    })
    const saveValidatedProvider = vi.fn()
    const validateProvider = vi.fn()
    vi.mocked(window.api.settings.getSettings).mockResolvedValue({
      ...(await window.api.settings.getSettings()),
      providers: [provider]
    })
    useSettingsStore.setState({
      refreshProviderModels,
      persistProvider,
      saveValidatedProvider,
      validateProvider
    })
    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    const edit = (): void =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Edit"]')?.click()
    const buttonByText = (label: string, selector = 'button'): HTMLButtonElement | undefined =>
      [...document.body.querySelectorAll<HTMLButtonElement>(selector)].find(
        (button) => button.textContent?.trim() === label
      )
    const footerButton = (label: string): HTMLButtonElement | undefined =>
      buttonByText(label, '[data-slot="provider-form-footer"] button')
    await act(async () => edit())
    await act(async () => buttonByText('Refresh model list')?.click())

    expect(refreshProviderModels).toHaveBeenCalledOnce()
    expect(document.body.textContent).toContain('Save to apply the refreshed model list.')
    expect(footerButton('Save')?.disabled).toBe(false)
    expect(footerButton('Test connection')).toBeUndefined()
    await act(async () => footerButton('Save')?.click())
    expect(persistProvider).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        id: provider.id,
        expectedConfigRevision: 0,
        requireExisting: true,
        model: '',
        localModels: [],
        catalogDraftToken: 'empty-catalog'
      })
    )
    expect(saveValidatedProvider).not.toHaveBeenCalled()
    expect(validateProvider).not.toHaveBeenCalled()
    await act(async () => edit())
    expect(document.body.querySelector('[aria-label="Model ID"]')).toBeNull()
    expect(footerButton('Save')?.disabled).toBe(false)
    expect(footerButton('Test connection')).toBeUndefined()
  })

  it('blocks Provider save and preserves the draft when a live refresh removes the target', async () => {
    const provider = installCustomProviderSnapshot()
    const saveValidatedProvider = vi
      .fn()
      .mockResolvedValue({ providerId: provider.id, validation: { ok: true, category: 'ok' } })
    useSettingsStore.setState({
      saveValidatedProvider,
      validateProvider: vi.fn().mockResolvedValue(undefined)
    })

    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[aria-label="Edit"]')?.click()
    })

    fireEvent.change(document.body.querySelector<HTMLInputElement>('[aria-label="API key"]')!, {
      target: { value: 'replacement-key' }
    })
    act(() => useSettingsStore.setState({ providers: [] }))

    const save = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Save'
    )
    expect(document.body.textContent).toContain(
      'This Provider no longer exists. Your draft has not been saved.'
    )
    expect(document.body.querySelector<HTMLInputElement>('[aria-label="API key"]')?.value).toBe(
      'replacement-key'
    )
    expect(save?.disabled).toBe(true)
    expect(saveValidatedProvider).not.toHaveBeenCalled()
  })

  it('keeps a conflicting provider draft and reapplies only edited fields to the latest revision', async () => {
    const provider = installCustomProviderSnapshot()
    const saveValidatedProvider = vi
      .fn()
      .mockResolvedValue({ providerId: provider.id, validation: { ok: true, category: 'ok' } })
    useSettingsStore.setState({
      saveValidatedProvider,
      validateProvider: vi.fn().mockResolvedValue(undefined)
    })
    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Edit"]')?.click()
    )
    fireEvent.change(document.body.querySelector<HTMLInputElement>('[aria-label="API key"]')!, {
      target: { value: 'new-secret' }
    })
    act(() =>
      useSettingsStore.setState({
        providers: [{ ...provider, baseUrl: 'https://new.example', configRevision: 1 }]
      })
    )
    const button = (label: string): HTMLButtonElement | undefined =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
        (entry) => entry.textContent?.trim() === label
      )
    expect(button('Save')?.disabled).toBe(true)
    expect(document.body.textContent).toContain(
      'Provider configuration changed. Your draft has not been saved.'
    )
    await act(async () => button('Reapply my changes to the latest configuration')?.click())
    await act(async () => button('Save')?.click())
    expect(saveValidatedProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'https://new.example',
        key: 'new-secret',
        expectedConfigRevision: 1,
        requireExisting: true
      })
    )
  })

  it('marks a Provider edit save as requiring the existing target', async () => {
    const provider = installCustomProviderSnapshot()
    const saveValidatedProvider = vi
      .fn()
      .mockResolvedValue({ providerId: provider.id, validation: { ok: true, category: 'ok' } })
    useSettingsStore.setState({
      saveValidatedProvider,
      validateProvider: vi.fn().mockResolvedValue(undefined)
    })

    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Edit"]')?.click()
    )
    await act(async () =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.trim() === 'Save')
        ?.click()
    )

    expect(saveValidatedProvider).toHaveBeenCalledWith(
      expect.objectContaining({ id: provider.id, requireExisting: true })
    )
  })

  it('M04: shows preflight failure separately and retries without saving a provider again', async () => {
    installCustomProviderSnapshot()
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    const persistProvider = vi.fn()
    useSettingsStore.setState({ persistProvider })
    vi.mocked(window.api.settings.getPreflight).mockRejectedValueOnce(
      new Error('preflight unavailable')
    )
    await act(async () => {
      await useSettingsStore
        .getState()
        .refreshPreflight()
        .catch(() => undefined)
    })
    expect(document.body.textContent).toContain(
      'Could not refresh environment readiness. Saved settings are unchanged.'
    )
    const retry = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Retry preflight'
    )
    expect(retry).toBeDefined()
    await act(async () => retry!.click())
    expect(document.body.textContent).not.toContain('Retry preflight')
    expect(persistProvider).not.toHaveBeenCalled()
  })

  it('closes the Provider form when a committed save publishes its new revision before returning', async () => {
    const provider = installCustomProviderSnapshot()
    const saveValidatedProvider = vi.fn(async () => {
      useSettingsStore.setState({ providers: [{ ...provider, configRevision: 1 }] })
      await new Promise((resolve) => setTimeout(resolve, 0))
      return { providerId: provider.id, validation: { ok: true, category: 'ok' as const } }
    })
    useSettingsStore.setState({ saveValidatedProvider })
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Edit"]')?.click()
    )
    await act(async () => {
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.trim() === 'Save')
        ?.click()
      await new Promise((resolve) => setTimeout(resolve, 5))
    })
    expect(document.body.querySelector('[data-slot="provider-form-footer"]')).toBeNull()
  })

  it('reports a committed Provider save separately from a failed Agent reconnect', async () => {
    installCustomProviderSnapshot()
    const saveValidatedProvider = vi.fn().mockResolvedValue({
      providerId: 'custom-messages',
      validation: { ok: true, category: 'ok' },
      runtimeReconnectFailed: true
    })
    useSettingsStore.setState({ saveValidatedProvider })
    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Edit"]')?.click()
    )
    await act(async () =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.trim() === 'Save')
        ?.click()
    )
    expect(document.body.querySelector('[data-slot="provider-form-footer"]')).toBeNull()
    expect(document.body.textContent).toContain(
      'Provider saved, but the Agent could not reconnect. Your changes do not need to be saved again.'
    )
    expect(saveValidatedProvider).toHaveBeenCalledOnce()
  })

  it('keeps a rejected save in the form without covering the saved configuration', async () => {
    const provider = installCustomProviderSnapshot()
    const saveValidatedProvider = vi
      .fn()
      .mockResolvedValue({ validation: { ok: false, category: 'auth' } })
    const persistProvider = vi.fn()
    useSettingsStore.setState({ saveValidatedProvider, persistProvider })
    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Edit"]')?.click()
    )
    fireEvent.change(document.body.querySelector<HTMLInputElement>('[aria-label="API key"]')!, {
      target: { value: 'rejected-key' }
    })
    await act(async () =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.trim() === 'Save')
        ?.click()
    )
    expect(saveValidatedProvider).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'rejected-key', expectedConfigRevision: 0 })
    )
    expect(document.body.textContent).toContain('Changes have not been saved.')
    expect(document.body.querySelector<HTMLInputElement>('[aria-label="API key"]')?.value).toBe(
      'rejected-key'
    )
    expect(useSettingsStore.getState().providers).toContainEqual(provider)
    expect(persistProvider).not.toHaveBeenCalled()
  })

  it('does not present a superseded Provider test as a successful connection', async () => {
    installCustomProviderSnapshot()
    useSettingsStore.setState({
      validateProvider: vi.fn().mockResolvedValue({ ok: true, category: 'ok', applied: false })
    })
    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Edit"]')?.click()
    )
    await act(async () =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.trim() === 'Test connection')
        ?.click()
    )
    expect(document.body.textContent).not.toContain('Connection succeeded.')
    expect(document.body.textContent).toContain(
      'Provider configuration changed. Your draft has not been saved.'
    )
  })

  it('ignores a pending test after leaving and reopening the same Provider form', async () => {
    installCustomProviderSnapshot()
    let finish: ((result: { ok: boolean; category: 'auth' }) => void) | undefined
    const validateProvider = vi.fn(
      () =>
        new Promise<{ ok: boolean; category: 'auth' }>((resolve) => {
          finish = resolve
        })
    )
    useSettingsStore.setState({ validateProvider })
    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Edit"]')?.click()
    )
    const button = (label: string): HTMLButtonElement | undefined =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
        (entry) => entry.textContent?.trim() === label
      )
    await act(async () => button('Test connection')?.click())
    await act(async () => button('Cancel')?.click())
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Edit"]')?.click()
    )
    await act(async () => finish?.({ ok: false, category: 'auth' }))
    expect(document.body.textContent).not.toContain('Authentication failed. Check the API key.')
    expect(button('Test connection')?.disabled).toBe(false)
  })

  it('ignores a pending test after the saved Provider is deleted', async () => {
    installCustomProviderSnapshot()
    let finish: ((result: { ok: boolean; category: 'auth' }) => void) | undefined
    const validateProvider = vi.fn(
      () =>
        new Promise<{ ok: boolean; category: 'auth' }>((resolve) => {
          finish = resolve
        })
    )
    useSettingsStore.setState({ validateProvider })
    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Edit"]')?.click()
    )
    await act(async () =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.trim() === 'Test connection')
        ?.click()
    )
    act(() => useSettingsStore.setState({ providers: [] }))
    await act(async () => finish?.({ ok: false, category: 'auth' }))
    expect(document.body.textContent).not.toContain('Authentication failed. Check the API key.')
    expect(document.body.textContent).toContain('This Provider no longer exists.')
  })

  it('switches to the General panel and shows the diagnostic log file', async () => {
    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })

    const generalTab = Array.from(
      document.body.querySelectorAll('nav[aria-label="Settings"] button')
    ).find((button) => /general/i.test(button.textContent ?? '')) as HTMLButtonElement | undefined
    expect(generalTab).not.toBeUndefined()

    await act(async () => {
      generalTab?.click()
    })

    // Window behavior, diagnostics, and command line tool; app information and community use
    // direct resource layouts.
    expect(document.body.querySelectorAll('[data-slot="settings-section"]')).toHaveLength(3)
    expect(document.body.querySelector('[data-slot="settings-row"]')).not.toBeNull()

    // The Diagnostics panel surfaces the log file path plus Open and Show in folder controls.
    expect(document.body.textContent).toContain('main.log')
    const buttons = Array.from(document.body.querySelectorAll('button'))
    const openButton = buttons.find((button) => /^open$/i.test((button.textContent ?? '').trim()))
    const revealButton = buttons.find((button) =>
      /^show in folder$/i.test((button.textContent ?? '').trim())
    )
    expect(openButton).not.toBeUndefined()
    expect(revealButton).not.toBeUndefined()

    await act(async () => {
      openButton?.click()
    })

    expect(
      (window as unknown as { api: { logs: { openFile: ReturnType<typeof vi.fn> } } }).api.logs
        .openFile
    ).toHaveBeenCalledTimes(1)

    await act(async () => {
      revealButton?.click()
    })

    expect(
      (window as unknown as { api: { logs: { revealInFolder: ReturnType<typeof vi.fn> } } }).api
        .logs.revealInFolder
    ).toHaveBeenCalledTimes(1)
  })

  it('does not enable log actions for a configured path whose file does not exist', async () => {
    const logs = (
      window as unknown as {
        api: {
          logs: {
            getStatus: ReturnType<typeof vi.fn>
          }
        }
      }
    ).api.logs
    logs.getStatus.mockResolvedValueOnce({
      configured: true,
      path: '/Users/x/Library/Logs/Open-Science/main.log',
      existing: false,
      lastWriteSucceeded: null,
      lastFailureCategory: null
    })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await act(async () => navButton('General')?.click())

    const buttons = Array.from(document.body.querySelectorAll('button'))
    const openButton = buttons.find((button) => /^open$/i.test((button.textContent ?? '').trim()))
    const revealButton = buttons.find((button) =>
      /^show in folder$/i.test((button.textContent ?? '').trim())
    )
    expect(openButton?.disabled).toBe(true)
    expect(revealButton?.disabled).toBe(true)
  })

  it('opens the Remote panel with three scenario-based access modes', async () => {
    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })

    const remoteTab = navButton('Remote')
    expect(remoteTab).not.toBeUndefined()

    await act(async () => remoteTab?.click())
    expect(document.body.textContent).toContain('Remote browser access')
    expect(document.body.textContent).toContain('Off')
    expect(document.body.textContent).toContain('App access')
    expect(document.body.textContent).toContain('Browser access')
    const remoteItDownload = document.body.querySelector<HTMLAnchorElement>(
      'a[href="https://www.remote.it/download/"]'
    )
    expect(remoteItDownload?.textContent).toBe('Download Remote.It App')
    expect(remoteItDownload?.className).toContain('underline')
    expect(remoteItDownload?.className).toContain('bg-primary/10')
    expect(remoteItDownload?.querySelector('svg')).not.toBeNull()
    expect(remoteItDownload?.closest('[data-slot="settings-section"]')).toBe(
      settingsSection('Remote browser access')
    )
    expect(remoteItDownload?.closest('button')).toBeNull()
    expect(settingsSection('Remote App Access')).toBeUndefined()
    expect(settingsSection('Remote Browser Access')).toBeUndefined()
    expect(document.body.textContent).not.toContain('Trusted browsers')
    expect(document.body.textContent).not.toContain('Pairing requests')
    const status = document.body.querySelector('[data-testid="remote-access-status"]')
    expect(status?.textContent).toBe('Remote access is off')
    expect(status?.className).toContain('sm:absolute')
    expect(status?.className).toContain('sm:right-0')
    expect(status?.className).toContain('sm:top-0')
    expect(status?.parentElement?.className).toContain('w-full')
    expect(status?.parentElement?.className).toContain('sm:w-auto')
    expect(document.body.textContent).not.toContain('Recommended')
    expect(status?.closest('[data-slot="settings-section"]')).toBe(
      settingsSection('Remote browser access')
    )
    expect(
      document.body.querySelector('[data-testid="remote-control-panel"]')?.className
    ).toContain('space-y-5')
    expect(settingsSection('Remote browser access')?.lastElementChild?.className).toContain(
      'space-y-3'
    )
    const modeGrid = document.body.querySelector(
      '[role="radiogroup"][aria-label="Remote access mode"]'
    )
    expect(modeGrid?.className).toContain('grid-cols-1')
    expect(modeGrid?.className).toContain('sm:grid-cols-3')
    expect(document.body.textContent).not.toContain('route on exit')
    expect(document.body.textContent).not.toContain('service on exit')
    const remoteAccess = (
      window as unknown as {
        api: {
          remoteAccess: {
            probe: ReturnType<typeof vi.fn>
            detect: ReturnType<typeof vi.fn>
          }
        }
      }
    ).api.remoteAccess
    expect(remoteAccess.probe).toHaveBeenCalledOnce()
    expect(remoteAccess.detect).not.toHaveBeenCalled()
  })

  it('shows retained trusted-browser expiry and revocation controls while access is off', async () => {
    const remoteAccess = (
      window as unknown as {
        api: {
          remoteAccess: {
            getSnapshot: ReturnType<typeof vi.fn>
            probe: ReturnType<typeof vi.fn>
          }
        }
      }
    ).api.remoteAccess
    const snapshot = {
      canManage: true,
      canManagePairing: true,
      mode: 'off',
      enabled: false,
      lifecycle: 'disabled',
      remoteIt: { installed: true, loggedIn: true, registered: true },
      pendingRequests: [],
      trustedBrowsers: [
        {
          id: 'trusted-browser',
          browser: 'Safari',
          platform: 'macOS',
          createdAt: Date.now() - 1_000,
          lastSeenAt: Date.now(),
          expiresAt: Date.now() + 180 * 24 * 60 * 60 * 1_000
        }
      ]
    }
    remoteAccess.getSnapshot.mockResolvedValue(snapshot)
    remoteAccess.probe.mockResolvedValue(snapshot)

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await act(async () => navButton('Remote')?.click())

    expect(document.body.textContent).toContain('Trusted browsers')
    expect(document.body.textContent).toContain('Safari / macOS')
    expect(document.body.textContent).toContain('Expires')
    expect(document.body.textContent).toContain(
      'Remote access is paused. Provider setup and trusted browsers are kept for reuse.'
    )
    expect(document.body.textContent).not.toContain('permanent access')
    expect(document.body.querySelector('button[aria-label="Revoke Safari"]')).not.toBeNull()
    expect(document.body.textContent).not.toContain('Pairing requests')
  })

  it('exits loading when the initial remote access snapshot fails', async () => {
    const remoteAccess = (
      window as unknown as {
        api: {
          remoteAccess: {
            getSnapshot: ReturnType<typeof vi.fn>
          }
        }
      }
    ).api.remoteAccess
    const retrySnapshot = {
      canManage: true,
      canManagePairing: true,
      mode: 'off',
      enabled: false,
      lifecycle: 'disabled',
      remoteIt: { installed: false, loggedIn: false, registered: false },
      pendingRequests: [],
      trustedBrowsers: []
    }
    let finishRetry!: (snapshot: typeof retrySnapshot) => void
    remoteAccess.getSnapshot
      .mockRejectedValueOnce(new Error('Remote access is unavailable.'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRetry = resolve
          })
      )

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await act(async () => navButton('Remote')?.click())

    expect(document.body.textContent).not.toContain('Loading remote access')
    expect(document.body.textContent).toContain('Remote access is unavailable.')
    const retryButton = Array.from(document.body.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Try again')
    )
    expect(retryButton).not.toBeUndefined()

    act(() => {
      retryButton?.click()
      retryButton?.click()
    })

    expect(remoteAccess.getSnapshot).toHaveBeenCalledTimes(2)
    expect(document.body.textContent).toContain('Loading remote access')
    expect(document.body.textContent).not.toContain('Try again')

    await act(async () => {
      finishRetry(retrySnapshot)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(document.body.textContent).not.toContain('Remote access is unavailable.')
    expect(document.body.querySelector('[data-testid="remote-access-status"]')?.textContent).toBe(
      'Remote access is off'
    )
  })

  it('does not probe after leaving the Remote panel during the initial snapshot load', async () => {
    const remoteAccess = (
      window as unknown as {
        api: {
          remoteAccess: {
            getSnapshot: ReturnType<typeof vi.fn>
            probe: ReturnType<typeof vi.fn>
          }
        }
      }
    ).api.remoteAccess
    const manageableSnapshot = {
      canManage: true,
      canManagePairing: true,
      mode: 'off',
      enabled: false,
      lifecycle: 'disabled',
      remoteIt: { installed: false, loggedIn: false, registered: false },
      pendingRequests: [],
      trustedBrowsers: []
    }
    let finishInitialLoad!: (snapshot: typeof manageableSnapshot) => void
    remoteAccess.getSnapshot.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishInitialLoad = resolve
        })
    )

    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => navButton('Remote')?.click())
    expect(document.body.textContent).toContain('Loading remote access')

    act(() => navButton('Model')?.click())
    await act(async () => {
      finishInitialLoad(manageableSnapshot)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(remoteAccess.probe).not.toHaveBeenCalled()
  })

  it('does not probe after leaving the Remote panel during an initial-load retry', async () => {
    const remoteAccess = (
      window as unknown as {
        api: {
          remoteAccess: {
            getSnapshot: ReturnType<typeof vi.fn>
            probe: ReturnType<typeof vi.fn>
          }
        }
      }
    ).api.remoteAccess
    const manageableSnapshot = {
      canManage: true,
      canManagePairing: true,
      mode: 'off',
      enabled: false,
      lifecycle: 'disabled',
      remoteIt: { installed: false, loggedIn: false, registered: false },
      pendingRequests: [],
      trustedBrowsers: []
    }
    let finishRetry!: (snapshot: typeof manageableSnapshot) => void
    remoteAccess.getSnapshot
      .mockRejectedValueOnce(new Error('Remote access is unavailable.'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRetry = resolve
          })
      )

    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => navButton('Remote')?.click())
    const retryButton = Array.from(document.body.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Try again')
    )
    act(() => retryButton?.click())

    act(() => navButton('Model')?.click())
    await act(async () => {
      finishRetry(manageableSnapshot)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(remoteAccess.probe).not.toHaveBeenCalled()
  })

  it('reuses the remote access snapshot when the panel is reopened within 60 seconds', async () => {
    const remoteAccess = (
      window as unknown as {
        api: {
          remoteAccess: {
            getSnapshot: ReturnType<typeof vi.fn>
            probe: ReturnType<typeof vi.fn>
          }
        }
      }
    ).api.remoteAccess
    const manageableSnapshot = {
      canManage: true,
      canManagePairing: true,
      mode: 'off',
      enabled: false,
      lifecycle: 'disabled',
      remoteIt: { installed: false, loggedIn: false, registered: false },
      pendingRequests: [],
      trustedBrowsers: []
    }
    remoteAccess.getSnapshot.mockResolvedValue(manageableSnapshot)
    remoteAccess.probe.mockResolvedValue(manageableSnapshot)

    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => navButton('Remote')?.click())
    await act(async () => navButton('Model')?.click())
    await act(async () => navButton('Remote')?.click())

    expect(remoteAccess.getSnapshot).toHaveBeenCalledOnce()
    expect(remoteAccess.probe).toHaveBeenCalledOnce()
  })

  it('invalidates the remote access cache when a pairing request arrives while the panel is closed', async () => {
    const remoteAccess = (
      window as unknown as {
        api: {
          remoteAccess: {
            getSnapshot: ReturnType<typeof vi.fn>
            onChanged: ReturnType<typeof vi.fn>
          }
        }
      }
    ).api.remoteAccess
    const initialSnapshot = {
      canManage: false,
      canManagePairing: true,
      mode: 'remoteit' as const,
      enabled: true,
      lifecycle: 'running' as const,
      remoteIt: { installed: true, loggedIn: true, registered: true },
      pendingRequests: [],
      trustedBrowsers: []
    }
    const updatedSnapshot = {
      ...initialSnapshot,
      pendingRequests: [
        {
          id: 'pending-after-close',
          code: '654321',
          browser: 'Safari',
          platform: 'macOS',
          requestedAt: Date.now(),
          expiresAt: Date.now() + 60_000
        }
      ]
    }
    remoteAccess.getSnapshot
      .mockResolvedValueOnce(initialSnapshot)
      .mockResolvedValueOnce(updatedSnapshot)

    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => navButton('Remote')?.click())
    await act(async () => navButton('Model')?.click())

    const lifecycleListener = remoteAccess.onChanged.mock.calls[0]?.[0] as (() => void) | undefined
    act(() => lifecycleListener?.())
    await act(async () => navButton('Remote')?.click())

    expect(remoteAccess.getSnapshot).toHaveBeenCalledTimes(2)
    expect(document.body.textContent).toContain('Safari / macOS')
    expect(document.body.textContent).toContain('654321')
  })

  it('does not let an older initial probe overwrite a newer lifecycle snapshot', async () => {
    const remoteAccess = (
      window as unknown as {
        api: {
          remoteAccess: {
            getSnapshot: ReturnType<typeof vi.fn>
            probe: ReturnType<typeof vi.fn>
            onChanged: ReturnType<typeof vi.fn>
          }
        }
      }
    ).api.remoteAccess
    const initialSnapshot = {
      canManage: true,
      canManagePairing: true,
      mode: 'off',
      enabled: false,
      lifecycle: 'disabled',
      remoteIt: { installed: false, loggedIn: false, registered: false },
      pendingRequests: [],
      trustedBrowsers: []
    }
    const eventSnapshot = {
      ...initialSnapshot,
      mode: 'remoteit-public',
      enabled: true,
      lifecycle: 'running',
      remoteIt: { installed: true, loggedIn: true, registered: true }
    }
    let finishInitialProbe!: (snapshot: typeof initialSnapshot) => void
    remoteAccess.getSnapshot
      .mockResolvedValueOnce(initialSnapshot)
      .mockResolvedValueOnce(eventSnapshot)
    remoteAccess.probe.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishInitialProbe = resolve
        })
    )

    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => navButton('Remote')?.click())
    expect(remoteAccess.probe).toHaveBeenCalledOnce()

    const lifecycleListener = remoteAccess.onChanged.mock.calls[0]?.[0] as (() => void) | undefined
    await act(async () => {
      lifecycleListener?.()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(document.body.querySelector('[data-testid="remote-access-status"]')?.textContent).toBe(
      'Browser access is on'
    )

    await act(async () => {
      finishInitialProbe(initialSnapshot)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(document.body.querySelector('[data-testid="remote-access-status"]')?.textContent).toBe(
      'Browser access is on'
    )
  })

  it('covers the whole app while a remote mode system command is still running', async () => {
    const remoteAccess = (
      window as unknown as {
        api: {
          remoteAccess: {
            getSnapshot: ReturnType<typeof vi.fn>
            setMode: ReturnType<typeof vi.fn>
            probe: ReturnType<typeof vi.fn>
            detect: ReturnType<typeof vi.fn>
            onChanged: ReturnType<typeof vi.fn>
          }
        }
      }
    ).api.remoteAccess
    const enabledSnapshot = {
      canManage: true,
      canManagePairing: true,
      mode: 'remoteit',
      enabled: true,
      lifecycle: 'running',
      remoteIt: {
        installed: true,
        loggedIn: true,
        registered: true,
        service: {
          id: 'service-1',
          host: '127.0.0.1',
          port: 44100,
          enabled: true,
          ready: true
        }
      },
      pendingRequests: [],
      trustedBrowsers: []
    }
    let finishModeChange!: (snapshot: typeof enabledSnapshot) => void
    remoteAccess.setMode.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishModeChange = resolve
        })
    )

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await act(async () => navButton('Remote')?.click())
    const remoteItMode = document.body.querySelector<HTMLInputElement>(
      'input[name="remote-access-mode"][aria-label="App access"]'
    )

    act(() => remoteItMode?.click())

    expect(remoteAccess.setMode).toHaveBeenCalledTimes(1)
    const overlay = document.body.querySelector('[data-testid="remote-access-operation-overlay"]')
    const scrim = document.body.querySelector('[data-testid="remote-access-operation-scrim"]')
    expect(scrim).not.toBeNull()

    expect(overlay).not.toBeNull()
    expect(overlay?.textContent).toContain('Applying remote access settings')
    expect(scrim?.className).toContain('fixed')
    expect(scrim?.className).toContain('inset-0')
    expect(overlay?.getAttribute('role')).toBe('dialog')
    expect(overlay?.getAttribute('aria-modal')).toBe('true')
    expect(overlay?.contains(document.activeElement)).toBe(true)
    expect(document.body.querySelector('[data-testid="remote-access-status"]')?.textContent).toBe(
      'Changing access mode…'
    )

    // The main process broadcasts lifecycle progress before the provider command has finished.
    // Refreshing that progress must not dismiss the global operation overlay.
    remoteAccess.getSnapshot.mockResolvedValue({
      ...enabledSnapshot,
      enabled: false,
      lifecycle: 'starting'
    })
    const lifecycleListener = remoteAccess.onChanged.mock.calls[0]?.[0] as (() => void) | undefined
    await act(async () => {
      lifecycleListener?.()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(
      document.body.querySelector('[data-testid="remote-access-operation-overlay"]')
    ).not.toBeNull()
    expect(document.body.querySelector('[data-testid="remote-access-status"]')?.textContent).toBe(
      'Changing access mode…'
    )

    await act(async () => {
      finishModeChange(enabledSnapshot)
      await Promise.resolve()
    })
    expect(
      document.body.querySelector('[data-testid="remote-access-operation-overlay"]')
    ).toBeNull()
    expect(document.activeElement).toBe(remoteItMode)
    expect(document.body.querySelector('[data-testid="remote-access-status"]')?.textContent).toBe(
      'App access is on'
    )

    let finishDetection!: (snapshot: typeof enabledSnapshot) => void
    remoteAccess.detect.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishDetection = resolve
        })
    )
    const detectButton = Array.from(document.body.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Detect again')
    )
    act(() => detectButton?.click())
    const detectOverlay = document.body.querySelector(
      '[data-testid="remote-access-operation-overlay"]'
    )
    expect(detectOverlay?.textContent).toContain('Checking and setting up remote access')
    expect(document.body.querySelector('[data-testid="remote-access-status"]')?.textContent).toBe(
      'Checking access…'
    )

    await act(async () => {
      finishDetection(enabledSnapshot)
      await Promise.resolve()
    })
    expect(
      document.body.querySelector('[data-testid="remote-access-operation-overlay"]')
    ).toBeNull()
  })

  it('surfaces a provider detection error while access is Off', async () => {
    const remoteAccess = (
      window as unknown as {
        api: {
          remoteAccess: {
            getSnapshot: ReturnType<typeof vi.fn>
            probe: ReturnType<typeof vi.fn>
          }
        }
      }
    ).api.remoteAccess
    const staleOffSnapshot = {
      canManage: true,
      canManagePairing: true,
      mode: 'off',
      enabled: false,
      lifecycle: 'error',
      error: 'The remote access app is not connected.',
      remoteIt: { installed: true, loggedIn: true, registered: true },
      pendingRequests: [],
      trustedBrowsers: []
    }
    remoteAccess.getSnapshot.mockResolvedValue(staleOffSnapshot)
    remoteAccess.probe.mockResolvedValue(staleOffSnapshot)

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await act(async () => navButton('Remote')?.click())

    expect(document.body.textContent).toContain('The remote access app is not connected')
    expect(document.body.querySelector('[data-testid="remote-access-status"]')?.textContent).toBe(
      'Remote access is off'
    )
  })

  it('keeps a failed provider selected and shows only that mode error', async () => {
    const remoteAccess = (
      window as unknown as {
        api: {
          remoteAccess: {
            getSnapshot: ReturnType<typeof vi.fn>
            probe: ReturnType<typeof vi.fn>
          }
        }
      }
    ).api.remoteAccess
    const appErrorSnapshot = {
      canManage: true,
      canManagePairing: true,
      mode: 'remoteit',
      enabled: false,
      lifecycle: 'error',
      error: 'The remote access app is installed but not signed in.',
      remoteIt: { installed: true, loggedIn: false, registered: false },
      pendingRequests: [],
      trustedBrowsers: []
    }
    remoteAccess.getSnapshot.mockResolvedValue(appErrorSnapshot)
    remoteAccess.probe.mockResolvedValue(appErrorSnapshot)

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await act(async () => navButton('Remote')?.click())

    expect(
      document.body.querySelector<HTMLInputElement>(
        'input[name="remote-access-mode"][aria-label="App access"]'
      )?.checked
    ).toBe(true)
    expect(document.body.textContent).toContain(
      'The remote access app is installed but not signed in'
    )
    expect(document.body.querySelector('[data-testid="remote-access-status"]')?.textContent).toBe(
      'Needs attention'
    )
    expect(settingsSection('Remote App Access')).not.toBeUndefined()
    expect(settingsSection('Remote Browser Access')).toBeUndefined()
  })

  it.each([
    {
      mode: 'remoteit',
      accessUrl: undefined,
      currentSection: 'Remote App Access',
      otherSection: 'Remote Browser Access'
    },
    {
      mode: 'remoteit-public',
      accessUrl: 'https://open-science.connect.remote.it/',
      currentSection: 'Remote Browser Access',
      otherSection: 'Remote App Access'
    }
  ] as const)(
    'lets an approved Web session manage two-step verification without desktop controls in $mode mode',
    async ({ mode, accessUrl, currentSection, otherSection }) => {
      const remoteAccess = (
        window as unknown as {
          api: {
            remoteAccess: {
              getSnapshot: ReturnType<typeof vi.fn>
              probe: ReturnType<typeof vi.fn>
            }
          }
        }
      ).api.remoteAccess
      remoteAccess.getSnapshot.mockResolvedValue({
        canManage: false,
        canManagePairing: true,
        mode,
        enabled: true,
        lifecycle: 'running',
        accessUrl,
        remoteIt: { installed: true, loggedIn: true, registered: true },
        pendingRequests: [
          {
            id: 'pending-1',
            code: '123456',
            browser: 'Google Chrome',
            platform: 'Windows',
            requestedAt: Date.now(),
            expiresAt: Date.now() + 60_000
          }
        ],
        trustedBrowsers: [
          {
            id: 'trusted-1',
            browser: 'Chrome on iOS',
            platform: 'iOS/iPadOS',
            createdAt: Date.now(),
            lastSeenAt: Date.now(),
            expiresAt: Date.now() + 180 * 24 * 60 * 60 * 1_000
          }
        ]
      })

      await act(async () => {
        root.render(<SettingsPage open onClose={vi.fn()} />)
      })
      await act(async () => navButton('Remote')?.click())

      expect(document.body.textContent).toContain('Chrome on iOS / iOS/iPadOS')
      expect(document.body.textContent).toContain('Google Chrome / Windows')
      expect(document.body.textContent).toContain('123456')
      expect(document.body.textContent).toContain('Allow for up to 12 hours')
      expect(document.body.textContent).not.toContain('Allow once')
      expect(document.body.textContent).not.toContain('Invalid Date')
      expect(document.body.textContent).toContain(
        'Two-step verification requests and trusted browsers can be managed below'
      )
      expect(
        document.body.querySelector<HTMLInputElement>('input[name="remote-access-mode"]:checked')
          ?.disabled
      ).toBe(true)
      expect(settingsSection(currentSection)).not.toBeUndefined()
      expect(settingsSection(otherSection)).toBeUndefined()
      expect(remoteAccess.probe).not.toHaveBeenCalled()
    }
  )

  it('shows the app-only Remote.It flow without asking for an IP address or port', async () => {
    const remoteAccess = (
      window as unknown as {
        api: {
          remoteAccess: {
            getSnapshot: ReturnType<typeof vi.fn>
            probe: ReturnType<typeof vi.fn>
          }
        }
      }
    ).api.remoteAccess
    const remoteItSnapshot = {
      canManage: true,
      canManagePairing: true,
      mode: 'remoteit',
      enabled: true,
      lifecycle: 'running',
      remoteIt: {
        installed: true,
        loggedIn: true,
        registered: true,
        account: 'person@example.com',
        service: {
          id: 'service-1',
          host: '127.0.0.1',
          port: 44100,
          enabled: true,
          ready: true
        }
      },
      pendingRequests: [],
      trustedBrowsers: []
    }
    remoteAccess.getSnapshot.mockResolvedValue(remoteItSnapshot)
    remoteAccess.probe.mockResolvedValue(remoteItSnapshot)

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await act(async () => navButton('Remote')?.click())

    expect(document.body.textContent).toContain('Remote App Access')
    expect(document.body.textContent).not.toContain('127.0.0.1:44100')
    expect(
      document.body.querySelector<HTMLAnchorElement>('a[href="https://www.remote.it/download/"]')
    ).not.toBeNull()
    expect(document.body.textContent).toContain('six-digit code')
    expect(document.body.textContent).toContain('Trusted browsers')
    expect(document.body.textContent).toContain('Pairing requests')
    expect(settingsSection('Remote App Access')).not.toBeUndefined()
    expect(settingsSection('Remote Browser Access')).toBeUndefined()
    const connectedBadge = Array.from(
      settingsSection('Remote App Access')?.querySelectorAll('[data-slot="badge"]') ?? []
    ).find((badge) => badge.textContent === 'Connected')
    expect(connectedBadge?.className).toContain('bg-primary/10')
    expect(connectedBadge?.className).toContain('text-primary')
    expect(connectedBadge?.className).toContain('border-0')
    const guide = document.body.querySelector('[data-testid="remoteit-access-guide"]')
    expect(guide?.textContent).toContain('1.')
    expect(guide?.textContent).toContain('2.')
    expect(guide?.textContent).toContain('3.')
    const phoneIcon = guide?.querySelector('[data-testid="remoteit-guide-phone-icon"]')
    expect(phoneIcon?.getAttribute('class')).toContain('size-5')
    expect(phoneIcon?.getAttribute('class')).toContain('mt-0.5')
    expect(phoneIcon?.parentElement?.className).not.toContain('bg-')
  })

  it('keeps the intermediate Ready provider status neutral', async () => {
    const remoteAccess = (
      window as unknown as {
        api: {
          remoteAccess: {
            getSnapshot: ReturnType<typeof vi.fn>
            probe: ReturnType<typeof vi.fn>
          }
        }
      }
    ).api.remoteAccess
    const readySnapshot = {
      canManage: true,
      canManagePairing: true,
      mode: 'remoteit',
      enabled: false,
      lifecycle: 'starting',
      remoteIt: {
        installed: true,
        loggedIn: true,
        registered: true,
        service: {
          id: 'service-1',
          host: '127.0.0.1',
          port: 44100,
          enabled: true,
          ready: true
        }
      },
      pendingRequests: [],
      trustedBrowsers: []
    }
    remoteAccess.getSnapshot.mockResolvedValue(readySnapshot)
    remoteAccess.probe.mockResolvedValue(readySnapshot)

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await act(async () => navButton('Remote')?.click())

    const readyBadge = Array.from(
      settingsSection('Remote App Access')?.querySelectorAll('[data-slot="badge"]') ?? []
    ).find((badge) => badge.textContent === 'Ready')
    expect(readyBadge).not.toBeUndefined()
    expect(readyBadge?.className).not.toContain('bg-primary/10')
    expect(readyBadge?.className).not.toContain('text-primary')
    expect(readyBadge?.className).not.toContain('border-0')
  })

  it('shows a paired Remote.It public browser URL with a scannable QR code', async () => {
    const remoteAccess = (
      window as unknown as {
        api: {
          remoteAccess: {
            getSnapshot: ReturnType<typeof vi.fn>
            probe: ReturnType<typeof vi.fn>
          }
        }
      }
    ).api.remoteAccess
    const publicSnapshot = {
      canManage: true,
      canManagePairing: true,
      mode: 'remoteit-public',
      enabled: true,
      lifecycle: 'running',
      accessUrl: 'https://open-science.connect.remote.it/',
      remoteItPublicUrl: 'https://open-science.connect.remote.it/',
      remoteIt: {
        installed: true,
        loggedIn: true,
        registered: true,
        account: 'person@example.com',
        service: {
          id: 'service-1',
          host: '127.0.0.1',
          port: 44100,
          enabled: true,
          ready: true
        }
      },
      pendingRequests: [],
      trustedBrowsers: []
    }
    remoteAccess.getSnapshot.mockResolvedValue(publicSnapshot)
    remoteAccess.probe.mockResolvedValue(publicSnapshot)

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await act(async () => navButton('Remote')?.click())

    expect(document.body.textContent).toContain('Browser access is on')
    expect(document.body.textContent).toContain('Remote Browser Access')
    expect(document.body.textContent).toContain('Download Remote.It App')
    expect(document.body.textContent).toContain('Browser link is ready')
    expect(document.body.textContent).toContain('Scan to open')
    expect(document.body.textContent).toContain('two-step verification')
    expect(document.body.textContent).toContain('six-digit code')
    expect(document.body.textContent).toContain('Trusted browsers')
    expect(document.body.textContent).toContain('Pairing requests')
    const guide = document.body.querySelector('[data-testid="remoteit-public-access-guide"]')
    const qr = guide?.querySelector('[data-testid="remoteit-public-qr"]')
    const steps = guide?.querySelector('ol')
    expect(qr?.querySelector('svg')).not.toBeNull()
    expect(steps?.parentElement?.className).toContain('border-t')
    expect(guide?.firstElementChild?.className).toContain('sm:grid-cols-[minmax(0,1fr)_auto]')
    expect(guide?.firstElementChild?.firstElementChild?.contains(steps ?? null)).toBe(true)
    expect(guide?.firstElementChild?.lastElementChild).toBe(qr)
    expect(
      document.body.querySelector('input[aria-label="Remote.It Persistent Public URL"]')
    ).toBeNull()
    expect(settingsSection('Remote Browser Access')).not.toBeUndefined()
    expect(settingsSection('Remote App Access')).toBeUndefined()
  })

  it('reports and announces a rejected browser-link copy attempt', async () => {
    const remoteAccess = (
      window as unknown as {
        api: {
          remoteAccess: {
            getSnapshot: ReturnType<typeof vi.fn>
            probe: ReturnType<typeof vi.fn>
          }
        }
      }
    ).api.remoteAccess
    const publicSnapshot = {
      canManage: true,
      canManagePairing: true,
      mode: 'remoteit-public',
      enabled: true,
      lifecycle: 'running',
      accessUrl: 'https://open-science.connect.remote.it/',
      remoteItPublicUrl: 'https://open-science.connect.remote.it/',
      remoteIt: {
        installed: true,
        loggedIn: true,
        registered: true,
        service: { id: 'service-1', host: '127.0.0.1', port: 44100, enabled: true, ready: true }
      },
      pendingRequests: [],
      trustedBrowsers: []
    }
    remoteAccess.getSnapshot.mockResolvedValue(publicSnapshot)
    remoteAccess.probe.mockResolvedValue(publicSnapshot)
    const writeText = vi.fn().mockRejectedValue(new Error('Clipboard permission denied'))
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await act(async () => navButton('Remote')?.click())
    const copyButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Copy'
    )

    await act(async () => {
      copyButton?.click()
      await Promise.resolve()
    })

    expect(writeText).toHaveBeenCalledWith(publicSnapshot.accessUrl)
    const copyError = document.body.querySelector('[data-testid="remote-link-copy-error"]')
    expect(copyError?.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not copy the browser link'
    )
    expect(copyError?.textContent).toContain('Could not copy the browser link')
  })

  it('explains Remote.It Device setup after a pre-install selection failed', async () => {
    const remoteAccess = (
      window as unknown as {
        api: {
          remoteAccess: {
            getSnapshot: ReturnType<typeof vi.fn>
            probe: ReturnType<typeof vi.fn>
          }
        }
      }
    ).api.remoteAccess
    const setupSnapshot = {
      canManage: true,
      canManagePairing: true,
      mode: 'remoteit',
      enabled: false,
      lifecycle: 'error',
      error: 'Remote.It device setup is not complete.',
      remoteIt: {
        installed: true,
        loggedIn: false,
        registered: false,
        version: '4.1.0'
      },
      pendingRequests: [],
      trustedBrowsers: []
    }
    remoteAccess.getSnapshot.mockResolvedValue(setupSnapshot)
    remoteAccess.probe.mockResolvedValue(setupSnapshot)

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await act(async () => navButton('Remote')?.click())

    expect(document.body.textContent).toContain('Detect again')
    expect(document.body.textContent).toContain('added once')
    const setupBadge = Array.from(
      settingsSection('Remote App Access')?.querySelectorAll('[data-slot="badge"]') ?? []
    ).find((badge) => badge.textContent === 'Device setup required')
    expect(setupBadge?.className).not.toContain('bg-primary/10')
    expect(document.body.textContent).not.toContain('Sign-in required')
  })

  it('switches to the Network panel, configures a mirror, and saves it', async () => {
    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })

    const networkTab = Array.from(
      document.body.querySelectorAll('nav[aria-label="Settings"] button')
    ).find((button) => /network/i.test(button.textContent ?? '')) as HTMLButtonElement | undefined
    expect(networkTab).not.toBeUndefined()

    await act(async () => {
      networkTab?.click()
    })

    // Unconfigured by default (the mocked getSettings snapshot has no packageMirror).
    expect(document.body.textContent).toContain('Automatic mirror selection')

    const configureButton = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button')
    ).find((button) => button.textContent?.trim() === 'Configure')
    await act(async () => {
      configureButton?.click()
    })

    const condaInput = document.body.querySelector<HTMLInputElement>('#mirror-conda-channel')
    expect(condaInput).not.toBeNull()
    await act(async () => {
      condaInput?.dispatchEvent(new Event('focus'))
      Object.defineProperty(condaInput, 'value', {
        value: 'https://mirror.example/conda',
        writable: true
      })
      condaInput?.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const saveButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Save'
    )
    await act(async () => {
      saveButton?.click()
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(
      (window as unknown as { api: { settings: { setPackageMirror: ReturnType<typeof vi.fn> } } })
        .api.settings.setPackageMirror
    ).toHaveBeenCalledWith(
      expect.objectContaining({ condaChannel: 'https://mirror.example/conda' })
    )
  })

  it('opens Agent & Notebook network from the Runtimes network summary', async () => {
    useRuntimeSettingsStore.setState({
      envs: { python: [], r: [] },
      loaded: true,
      checkedAt: Date.now()
    })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })

    await act(async () => {
      navButton('Runtimes')?.click()
    })
    await act(async () => {
      await Promise.resolve()
    })

    const banner = document.body.querySelector('[data-testid="notebook-network-protection-banner"]')
    expect(banner?.querySelector('h3')?.textContent).toBe('Agent & Notebook network')

    const manage = Array.from(banner?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(
      (button) => button.textContent?.trim() === 'Manage access'
    )
    expect(manage).toBeDefined()
    await act(async () => {
      manage?.click()
    })

    expect(document.body.querySelector('[aria-label="Back to network"]')).not.toBeNull()
    expect(document.body.textContent).toContain('Agent & Notebook network')
    expect(document.body.textContent).toContain('Trusted unsafe networks')
  })

  it('hides local-only Notebook network settings from remote Web', async () => {
    document.documentElement.setAttribute('data-open-science-notebook-network-unavailable', '')
    useRuntimeSettingsStore.setState({
      envs: { python: [], r: [] },
      loaded: true,
      checkedAt: Date.now()
    })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await act(async () => {
      navButton('Runtimes')?.click()
      await Promise.resolve()
    })

    expect(
      document.body.querySelector('[data-testid="notebook-network-protection-banner"]')
    ).toBeNull()
    expect(window.api.settings.getNotebookNetworkStatus).not.toHaveBeenCalled()
  })

  it('hides Notebook network settings when compatibility bootstrap metadata omits the RPC', async () => {
    ;(
      window.api.settings as unknown as {
        getNotebookNetworkStatus?: typeof window.api.settings.getNotebookNetworkStatus
      }
    ).getNotebookNetworkStatus = undefined
    useRuntimeSettingsStore.setState({
      envs: { python: [], r: [] },
      loaded: true,
      checkedAt: Date.now()
    })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await act(async () => {
      navButton('Runtimes')?.click()
      await Promise.resolve()
    })

    expect(
      document.body.querySelector('[data-testid="notebook-network-protection-banner"]')
    ).toBeNull()
  })

  it('falls back from an unavailable remote Notebook domains route', async () => {
    document.documentElement.setAttribute('data-open-science-notebook-network-unavailable', '')
    useSettingsStore.setState({
      pendingSettingsIntent: {
        requestId: 1,
        route: { panel: 'network', view: { kind: 'domains' } }
      }
    })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
      await Promise.resolve()
    })

    expect(navButton('Network')?.getAttribute('aria-current')).toBe('page')
    expect(document.body.querySelector('[aria-label="Back to network"]')).toBeNull()
    expect(document.body.querySelector('[aria-label="Custom public domains"]')).toBeNull()
    expect(document.body.querySelector('[aria-label="Agent & Notebook network"]')).toBeNull()
    expect(document.body.querySelector('[aria-label="Network status"]')).not.toBeNull()
  })

  it('opens directly on a requested settings panel and consumes the target', async () => {
    useSettingsStore.getState().openSettingsToPanel('storage')

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(navButton('Storage')?.getAttribute('aria-current')).toBe('page')
    expect(useSettingsStore.getState().pendingSettingsIntent).toBeUndefined()
  })

  it('pushes Agent after storage recovery so Back returns to Storage', async () => {
    const failedStorage = {
      checkedAt: 1,
      platform: 'darwin',
      architecture: 'arm64',
      checks: [
        {
          id: 'storage' as const,
          label: 'App storage permission',
          status: 'failed' as const,
          summary: 'Open-Science cannot write to its private data folder.'
        }
      ],
      ready: false,
      canAutoInstall: false,
      agentFrameworkId: 'claude-code' as const,
      runtime: { found: false }
    }
    const repairedStorage = {
      ...failedStorage,
      checkedAt: 2,
      checks: [
        {
          id: 'storage' as const,
          label: 'App storage permission',
          status: 'passed' as const,
          summary: 'Open-Science can write to its private data folder.'
        },
        {
          id: 'agent' as const,
          label: 'Claude runtime',
          status: 'failed' as const,
          summary: 'Claude is missing.'
        }
      ]
    }
    const checkEnvironment = vi.fn().mockImplementation(async () => {
      useSettingsStore.setState({ environmentCheck: repairedStorage })
      return repairedStorage
    })
    useSettingsStore.getState().openSettingsToPanel('storage')
    useSettingsStore.setState({
      environmentCheck: failedStorage,
      checkEnvironment
    })

    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => {
      await Promise.resolve()
    })
    const checkAgain = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Check again'
    )
    await act(async () => checkAgain?.click())
    const continueToAgent = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button')
    ).find((button) => button.textContent?.trim() === 'Continue to repair Agent')
    await act(async () => continueToAgent?.click())

    expect(navButton('Agent')?.getAttribute('aria-current')).toBe('page')
    const back = document.body.querySelector<HTMLButtonElement>('[aria-label="Back"]')
    expect(back?.disabled).toBe(false)
    await act(async () => back?.click())
    expect(navButton('Storage')?.getAttribute('aria-current')).toBe('page')
  })

  it('blocks key storage in the provider form when encryption is unavailable', async () => {
    // The store loads encryptionAvailable from this call when the dialog opens.
    ;(
      window as unknown as {
        api: { settings: { isEncryptionAvailable: ReturnType<typeof vi.fn> } }
      }
    ).api.settings.isEncryptionAvailable.mockResolvedValue(false)

    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await act(async () => {
      await Promise.resolve()
    })

    // No secure-storage error appears on the provider list itself.
    expect(document.body.textContent).not.toContain('Secure key storage is unavailable')

    const addProvider = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button')
    ).find((button) => button.textContent?.trim() === 'Add provider')
    await act(async () => {
      addProvider?.click()
    })
    pickProviderKind('official:anthropic')

    // The Add provider form explains that secret writes fail closed.
    expect(document.body.textContent).toContain('Secure key storage is unavailable')
    expect(document.body.textContent).toContain('API keys cannot be saved')
  })

  it('does not render when closed', () => {
    act(() => {
      root.render(<SettingsPage open={false} onClose={vi.fn()} />)
    })

    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  })

  it('does not rerender the closed settings surface when sessions stream updates', () => {
    let commits = 0
    act(() => {
      root.render(
        <Profiler id="settings" onRender={() => (commits += 1)}>
          <SettingsPage open={false} onClose={vi.fn()} />
        </Profiler>
      )
    })
    const commitsBeforeSessionUpdate = commits

    act(() => {
      useSessionStore.setState({
        sessions: [
          {
            id: 'streaming-session',
            projectId: 'project-1',
            title: 'Streaming session',
            cwd: '/workspace',
            status: 'idle',
            createdAt: 1,
            updatedAt: 1,
            messages: []
          }
        ]
      })
    })

    expect(commits).toBe(commitsBeforeSessionUpdate)
  })

  it('navigates settings history with the back/forward controls', async () => {
    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })

    const back = (): HTMLButtonElement | null =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Back"]')
    const forward = (): HTMLButtonElement | null =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Forward"]')

    // Start on General: back and forward are both disabled.
    expect(navButton('General')?.getAttribute('aria-current')).toBe('page')
    expect(back()?.disabled).toBe(true)
    expect(forward()?.disabled).toBe(true)

    // Navigate General -> Model enables Back.
    await act(async () => navButton('Model')?.click())
    expect(navButton('Model')?.getAttribute('aria-current')).toBe('page')
    expect(back()?.disabled).toBe(false)

    // Back returns to General and enables Forward.
    await act(async () => {
      back()?.click()
    })
    expect(navButton('General')?.getAttribute('aria-current')).toBe('page')
    expect(forward()?.disabled).toBe(false)
    await act(async () => forward()?.click())
    expect(navButton('Model')?.getAttribute('aria-current')).toBe('page')
  })

  it('toggles the dialog size with the maximize control', async () => {
    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })

    const maximize = document.body.querySelector<HTMLButtonElement>('[aria-label="Maximize"]')
    expect(maximize).not.toBeNull()

    await act(async () => {
      maximize?.click()
    })

    // After maximizing, the control flips to Restore.
    expect(document.body.querySelector('[aria-label="Restore"]')).not.toBeNull()
    expect(document.body.querySelector('[aria-label="Maximize"]')).toBeNull()
    const dialog = document.body.querySelector<HTMLElement>('[data-slot="settings-surface"]')
    expect(dialog?.className).toContain('md:top-[calc(var(--windows-titlebar-height)+1rem)]')
    expect(dialog?.className).toContain('md:bottom-4')
    expect(dialog?.className).not.toContain('h-[80vh]')
    expect(dialog?.className).not.toContain('w-[80vw]')
  })
})

describe('SettingsPage uninstall confirmation', () => {
  const findButton = (root: ParentNode, text: string): HTMLButtonElement | undefined =>
    Array.from(root.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === text
    )

  const bothFrameworks = [
    { id: 'claude-code', displayName: 'Claude Code', supportsSkills: true },
    { id: 'opencode', displayName: 'OpenCode', supportsSkills: true }
  ]

  it('gates the uninstall call behind the confirmation dialog', async () => {
    // Claude is managed but NOT the active framework (OpenCode is), so its Uninstall is enabled.
    // OpenCode carries a path so the "auto-detect when active + missing" effect doesn't run.
    const snapshot = {
      claude: { resolvedPath: '/data/claude-code/bin/claude', version: MINIMUM_CLAUDE_CLI_VERSION },
      opencode: { resolvedPath: '/usr/local/bin/opencode', version: '1.18.3' },
      providers: [],
      agentFrameworkId: 'opencode',
      agentFrameworks: bothFrameworks,
      claudeManaged: true,
      opencodeManaged: false
    }
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    api.settings.getSettings = vi.fn().mockResolvedValue(snapshot)
    const uninstallClaude = vi
      .fn()
      .mockResolvedValue({ ...snapshot, claude: {}, claudeManaged: false })
    api.settings.uninstallClaude = uninstallClaude

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await openAgentPanel()

    // The inactive managed Claude card exposes an Uninstall action, and no confirmation is open yet.
    const cardUninstall = findButton(document.body, 'Uninstall')
    expect(cardUninstall).toBeDefined()
    expect(cardUninstall?.disabled).toBe(false)
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()

    // Clicking it only opens the confirmation — the uninstall must not fire yet.
    await act(async () => {
      cardUninstall?.click()
    })
    const confirmDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    expect(confirmDialog).not.toBeNull()
    expect(uninstallClaude).not.toHaveBeenCalled()

    // Only confirming in the dialog performs the uninstall.
    const confirm = findButton(confirmDialog!, 'Uninstall')
    expect(confirm).toBeDefined()
    await act(async () => {
      confirm?.click()
    })
    expect(uninstallClaude).toHaveBeenCalledTimes(1)
  })

  it('disables uninstall on the active runtime card', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    // Claude is both managed and the active framework — its Uninstall must be disabled.
    api.settings.getSettings = vi.fn().mockResolvedValue({
      claude: { resolvedPath: '/data/claude-code/bin/claude', version: MINIMUM_CLAUDE_CLI_VERSION },
      opencode: {},
      providers: [],
      agentFrameworkId: 'claude-code',
      agentFrameworks: bothFrameworks,
      claudeManaged: true,
      opencodeManaged: false
    })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await openAgentPanel()

    const cardUninstall = findButton(document.body, 'Uninstall')
    expect(cardUninstall).toBeDefined()
    // The active managed runtime is greyed via aria-disabled (kept hoverable for its explainer tooltip),
    // not the native disabled attribute.
    expect(cardUninstall?.getAttribute('aria-disabled')).toBe('true')
  })

  it('gates a framework switch behind the confirmation dialog', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    // OpenCode must be ready (preflight passed) to be selectable as the framework.
    api.settings.getPreflight = vi
      .fn()
      .mockResolvedValue({ claudeReady: true, opencodeReady: true, activeProviderReady: true })
    api.settings.getSettings = vi.fn().mockResolvedValue({
      claude: { resolvedPath: '/data/claude-code/bin/claude', version: MINIMUM_CLAUDE_CLI_VERSION },
      opencode: { resolvedPath: '/usr/local/bin/opencode', version: '1.18.3' },
      providers: [],
      agentFrameworkId: 'claude-code',
      agentFrameworks: bothFrameworks,
      claudeManaged: true,
      opencodeManaged: false
    })
    const setAgentFramework = vi.fn().mockResolvedValue({
      claude: {},
      opencode: {},
      providers: [],
      agentFrameworkId: 'opencode',
      agentFrameworks: bothFrameworks,
      claudeManaged: true,
      opencodeManaged: false
    })
    api.settings.setAgentFramework = setAgentFramework

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await openAgentPanel()

    // Selecting the inactive OpenCode card opens the switch confirmation without switching yet.
    const opencodeRadio = document.body.querySelector<HTMLButtonElement>(
      '[aria-label="Use OpenCode"]'
    )
    expect(opencodeRadio).not.toBeNull()
    await act(async () => {
      opencodeRadio?.click()
    })
    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    expect(dialog?.textContent).toContain('Switch to OpenCode?')
    expect(setAgentFramework).not.toHaveBeenCalled()

    // Confirming performs the switch.
    await act(async () => {
      findButton(dialog!, 'Switch')?.click()
    })
    expect(setAgentFramework).toHaveBeenCalledWith({ id: 'opencode' })
  })

  it('locks every framework card until a confirmed Settings switch finishes', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    api.settings.getPreflight = vi
      .fn()
      .mockResolvedValue({ claudeReady: true, opencodeReady: true, activeProviderReady: true })
    const readySnapshot = {
      claude: { resolvedPath: '/data/claude-code/bin/claude', version: MINIMUM_CLAUDE_CLI_VERSION },
      opencode: { resolvedPath: '/usr/local/bin/opencode', version: '1.18.3' },
      providers: [],
      agentFrameworkId: 'claude-code',
      agentFrameworks: bothFrameworks,
      claudeManaged: true,
      opencodeManaged: false
    }
    api.settings.getSettings = vi.fn().mockResolvedValue(readySnapshot)
    let resolveSwitch: ((snapshot: typeof readySnapshot) => void) | undefined
    api.settings.setAgentFramework = vi.fn().mockImplementation(
      () =>
        new Promise<typeof readySnapshot>((resolve) => {
          resolveSwitch = resolve
        })
    )
    const checkEnvironment = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({ checkEnvironment })

    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await openAgentPanel()
    const opencodeRadio = document.body.querySelector<HTMLElement>('[aria-label="Use OpenCode"]')
    await act(async () => opencodeRadio?.click())
    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    await act(async () => findButton(dialog!, 'Switch')?.click())

    expect(
      document.body.querySelector('[aria-label="Use Claude Agent"]')?.getAttribute('aria-disabled')
    ).toBe('true')
    expect(
      document.body.querySelector('[aria-label="Use OpenCode"]')?.getAttribute('aria-disabled')
    ).toBe('true')
    expect(checkEnvironment).not.toHaveBeenCalled()

    await act(async () =>
      resolveSwitch?.({
        ...readySnapshot,
        agentFrameworkId: 'opencode'
      })
    )

    expect(checkEnvironment).toHaveBeenCalledWith({ force: true })
  })

  // An inactive but managed Claude (OpenCode active) whose Uninstall would otherwise be enabled.
  const inactiveManagedClaudeSnapshot = {
    claude: { resolvedPath: '/data/claude-code/bin/claude', version: MINIMUM_CLAUDE_CLI_VERSION },
    opencode: { resolvedPath: '/usr/local/bin/opencode', version: '1.18.3' },
    providers: [],
    agentFrameworkId: 'opencode',
    agentFrameworks: bothFrameworks,
    claudeManaged: true,
    opencodeManaged: false
  }

  it('disables uninstall while a prompt is in flight and blocks confirming a dialog opened before it', async () => {
    const api = (
      window as unknown as {
        api: { settings: Record<string, unknown>; acp: Record<string, unknown> }
      }
    ).api
    api.settings.getSettings = vi.fn().mockResolvedValue(inactiveManagedClaudeSnapshot)
    const uninstallClaude = vi.fn().mockResolvedValue(inactiveManagedClaudeSnapshot)
    api.settings.uninstallClaude = uninstallClaude

    // Capture the live listener; start idle so the dialog can be opened.
    let emitAcp:
      ((s: { promptInFlight: boolean; promptInFlightSessionIds: string[] }) => void) | undefined
    api.acp.getState = vi
      .fn()
      .mockResolvedValue({ promptInFlight: false, promptInFlightSessionIds: [] })
    api.acp.onState = vi.fn().mockImplementation((cb: typeof emitAcp) => {
      emitAcp = cb
      return () => {}
    })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await openAgentPanel()

    // Idle → the card Uninstall is enabled and opens the confirmation.
    const cardUninstall = findButton(document.body, 'Uninstall')
    expect(cardUninstall?.disabled).toBe(false)
    await act(async () => {
      cardUninstall?.click()
    })
    expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull()

    // A prompt starts while the dialog is open — the card control disables live, but confirming must
    // also be intercepted so the busy runtime isn't torn down out from under the task.
    await act(async () => {
      emitAcp?.({ promptInFlight: true, promptInFlightSessionIds: ['s1'] })
    })
    const confirmDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    const confirm = confirmDialog ? findButton(confirmDialog, 'Uninstall') : undefined
    await act(async () => {
      confirm?.click()
    })
    expect(uninstallClaude).not.toHaveBeenCalled()
    // Revalidation closes the dialog instead of proceeding.
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
  })

  it('lets a live in-flight event win the race against a later idle initial snapshot', async () => {
    const api = (
      window as unknown as {
        api: { settings: Record<string, unknown>; acp: Record<string, unknown> }
      }
    ).api
    api.settings.getSettings = vi.fn().mockResolvedValue(inactiveManagedClaudeSnapshot)

    // getState resolves LATE with a stale idle snapshot; a live in-flight event fires first. The
    // effect must keep the button disabled — the stale snapshot must not clobber the live state.
    let resolveGetState:
      ((s: { promptInFlight: boolean; promptInFlightSessionIds: string[] }) => void) | undefined
    api.acp.getState = vi.fn().mockReturnValue(
      new Promise((resolve) => {
        resolveGetState = resolve
      })
    )
    let emitAcp:
      ((s: { promptInFlight: boolean; promptInFlightSessionIds: string[] }) => void) | undefined
    api.acp.onState = vi.fn().mockImplementation((cb: typeof emitAcp) => {
      emitAcp = cb
      return () => {}
    })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await openAgentPanel()

    // Live event arrives first (prompt in flight), then the stale idle getState resolves last.
    await act(async () => {
      emitAcp?.({ promptInFlight: true, promptInFlightSessionIds: ['s1'] })
      resolveGetState?.({ promptInFlight: false, promptInFlightSessionIds: [] })
    })

    const cardUninstall = findButton(document.body, 'Uninstall')
    expect(cardUninstall?.getAttribute('aria-disabled')).toBe('true')
  })
})

it('removes the Pi update action when the installed runtime becomes ready', async () => {
  const settings = window.api.settings
  const snapshot = await settings.getSettings()
  vi.mocked(settings.getSettings).mockResolvedValue({
    ...snapshot,
    agentFrameworks: [{ id: 'pi', displayName: 'Pi', supportsSkills: true }]
  })
  const preflight = {
    ...(await settings.getPreflight()),
    piRuntimePath: '/data/pi-managed/adapter/dist/bin.js',
    piReady: false
  }
  vi.mocked(settings.getPreflight).mockResolvedValue(preflight)
  await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
  await openAgentPanel()
  expect(document.body.querySelector('[aria-label="Update Pi"]')).not.toBeNull()

  vi.mocked(settings.getPreflight).mockResolvedValue({ ...preflight, piReady: true })
  await act(async () => useSettingsStore.getState().refreshPreflight())
  const readyCard = document.body.querySelector('[aria-label="Use Pi"]')
  expect(readyCard?.textContent).toContain('Uninstall')
  expect(readyCard?.querySelector('[aria-label="Update Pi"]')).toBeNull()
})

describe('SettingsPage Codex framework', () => {
  const frameworks = [
    { id: 'claude-code', displayName: 'Claude Code', supportsSkills: true },
    { id: 'opencode', displayName: 'OpenCode', supportsSkills: true },
    {
      id: 'codex',
      displayName: 'Codex',
      supportsSkills: true,
      supportedApiTypes: ['responses']
    },
    {
      id: 'codebuddy',
      displayName: 'CodeBuddy',
      supportsSkills: false,
      supportedApiTypes: ['chat-completions']
    }
  ]

  it('omits the version line when Codex has never been detected', async () => {
    window.api.settings.getSettings = vi.fn().mockResolvedValue({
      claude: {},
      opencode: {},
      codebuddy: {},
      codex: {},
      providers: [],
      agentFrameworkId: 'codex',
      agentFrameworks: frameworks,
      claudeManaged: false,
      opencodeManaged: false,
      codexManaged: false
    })
    window.api.settings.getPreflight = vi.fn().mockResolvedValue({
      codexReady: false,
      agentReady: false,
      agentFrameworkId: 'codex',
      activeProviderReady: false
    })
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await openAgentPanel()
    expect(document.body.textContent).not.toContain('Codex CLI Unknown')
  })

  it.each([
    [true, '0.157.1', true],
    [false, '0.144.6', true],
    [true, '0.166.0', false],
    [true, '0.167.0', false],
    [true, undefined, true]
  ])(
    'requires repair for unsupported managed or external CLIs (%s, %s)',
    async (nativeManaged, nativeVersion, expected) => {
      const api = window.api.settings
      const snapshot = {
        claude: {},
        opencode: {},
        codebuddy: {},
        codex: {
          resolvedPath: '/data/codex-managed/adapter/dist/index.js',
          version: '2.6.0',
          nativeVersion,
          nativeManaged
        },
        providers: [],
        agentFrameworkId: 'codex',
        agentFrameworks: frameworks,
        claudeManaged: false,
        opencodeManaged: false,
        codexManaged: true
      }
      api.getSettings = vi.fn().mockResolvedValue(snapshot)
      api.getPreflight = vi.fn().mockResolvedValue({
        codexReady: true,
        agentReady: true,
        agentFrameworkId: 'codex',
        activeProviderReady: false
      })
      await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
      await openAgentPanel()
      const repair = document.body.querySelector<HTMLButtonElement>('[aria-label="Repair Codex"]')
      expect(Boolean(repair)).toBe(expected)
      if (!nativeManaged)
        expect(document.body.textContent).toContain('without changing your external installation')
      if (expected) {
        const installCodex = vi
          .fn()
          .mockResolvedValue({ installId: 'upgrade', ok: false, error: 'Codex is in use' })
        api.installCodex = installCodex
        api.onInstallLog = vi.fn().mockReturnValue(() => undefined)
        openRadixMenu(repair)
        const sources = document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')
        expect(sources).toHaveLength(1)
        expect(sources[0].textContent).toContain('App-managed download')
        await act(async () => clickRadixMenuItem(sources[0]))
        expect(installCodex).toHaveBeenCalledWith({ source: 'managed' })
      }
    }
  )

  it('offers Codex as a selectable framework behind the switch confirmation', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    const snapshot = {
      claude: { resolvedPath: '/data/claude', version: MINIMUM_CLAUDE_CLI_VERSION },
      opencode: {},
      codex: {
        resolvedPath: '/data/codex-managed/adapter/dist/index.js',
        version: '2.6.0',
        nativeVersion: '0.166.0'
      },
      providers: [],
      agentFrameworkId: 'claude-code',
      agentFrameworks: frameworks,
      claudeManaged: true,
      opencodeManaged: false,
      codexManaged: true
    }
    api.settings.getSettings = vi.fn().mockResolvedValue(snapshot)
    api.settings.getPreflight = vi.fn().mockResolvedValue({
      claudeReady: true,
      opencodeReady: false,
      codexReady: true,
      agentFrameworkId: 'claude-code',
      agentReady: true,
      activeProviderReady: false
    })
    const setAgentFramework = vi.fn().mockResolvedValue({
      ...snapshot,
      agentFrameworkId: 'codex'
    })
    api.settings.setAgentFramework = setAgentFramework
    const checkEnvironment = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({ checkEnvironment })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await openAgentPanel()

    const codexRadio = document.body.querySelector<HTMLButtonElement>('[aria-label="Use Codex"]')
    expect(codexRadio).not.toBeNull()
    // The native and adapter versions are displayed separately; the repo link points at the ACP adapter.
    expect(document.body.textContent).toContain('Codex CLI 0.166.0, ACP 2.6.0')
    expect(document.body.textContent).toContain('agentclientprotocol/codex-acp')

    await act(async () => codexRadio?.click())
    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    expect(dialog?.textContent).toContain('Switch to Codex?')

    const confirm = Array.from(dialog?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.trim() === 'Switch'
    )
    await act(async () => confirm?.click())
    expect(setAgentFramework).toHaveBeenCalledWith({ id: 'codex' })
    expect(checkEnvironment).toHaveBeenCalledWith({ force: true })
  })

  it('switches to a ready CodeBuddy framework after confirmation', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    const snapshot = {
      claude: { resolvedPath: '/data/claude', version: MINIMUM_CLAUDE_CLI_VERSION },
      opencode: {},
      codex: { resolvedPath: '/data/codex-acp', version: '2.6.0' },
      codebuddy: { resolvedPath: '/opt/homebrew/bin/codebuddy', version: '2.138.0' },
      providers: [],
      agentFrameworkId: 'codex',
      agentFrameworks: frameworks,
      claudeManaged: true,
      opencodeManaged: false,
      codexManaged: true,
      codebuddyManaged: false
    }
    api.settings.getSettings = vi.fn().mockResolvedValue(snapshot)
    api.settings.getPreflight = vi.fn().mockResolvedValue({
      claudeReady: true,
      opencodeReady: false,
      codexReady: true,
      codebuddyReady: true,
      agentFrameworkId: 'codex',
      agentReady: true,
      activeProviderReady: false
    })
    const setAgentFramework = vi.fn().mockResolvedValue({
      ...snapshot,
      agentFrameworkId: 'codebuddy'
    })
    api.settings.setAgentFramework = setAgentFramework
    const checkEnvironment = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({ checkEnvironment })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await openAgentPanel()

    const codeBuddyRadio = document.body.querySelector<HTMLButtonElement>(
      '[aria-label="Use CodeBuddy"]'
    )
    expect(codeBuddyRadio).not.toBeNull()
    await act(async () => codeBuddyRadio?.click())

    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    expect(dialog?.textContent).toContain('Switch to CodeBuddy?')
    const confirm = Array.from(dialog?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.trim() === 'Switch'
    )
    await act(async () => confirm?.click())

    expect(setAgentFramework).toHaveBeenCalledWith({ id: 'codebuddy' })
    expect(checkEnvironment).toHaveBeenCalledWith({ force: true })
  })

  it('does not show the obsolete Skill limitation for active CodeBuddy', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    const snapshot = {
      claude: { resolvedPath: '/data/claude', version: MINIMUM_CLAUDE_CLI_VERSION },
      opencode: {},
      codex: { resolvedPath: '/data/codex-acp', version: '2.6.0' },
      codebuddy: { resolvedPath: '/opt/homebrew/bin/codebuddy', version: '2.138.0' },
      providers: [],
      agentFrameworkId: 'codebuddy',
      agentFrameworks: frameworks,
      claudeManaged: true,
      opencodeManaged: false,
      codexManaged: true,
      codebuddyManaged: false
    }
    api.settings.getSettings = vi.fn().mockResolvedValue(snapshot)
    api.settings.getPreflight = vi.fn().mockResolvedValue({
      claudeReady: true,
      opencodeReady: false,
      codexReady: true,
      codebuddyReady: true,
      agentFrameworkId: 'codebuddy',
      agentReady: true,
      activeProviderReady: false
    })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await openAgentPanel()

    expect(document.body.textContent).not.toContain(
      "Skills aren't available with CodeBuddy; use Claude Code for skill-based workflows."
    )
  })

  it('routes the default app-managed install action to installCodex', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    api.settings.getSettings = vi.fn().mockResolvedValue({
      claude: { resolvedPath: '/data/claude', version: MINIMUM_CLAUDE_CLI_VERSION },
      opencode: { resolvedPath: '/usr/local/bin/opencode', version: '1.18.3' },
      codex: {},
      codebuddy: {},
      providers: [],
      agentFrameworkId: 'claude-code',
      agentFrameworks: frameworks,
      claudeManaged: true,
      opencodeManaged: false,
      codexManaged: false,
      codebuddyManaged: false
    })
    api.settings.getPreflight = vi.fn().mockResolvedValue({
      claudeReady: true,
      opencodeReady: true,
      codexReady: false,
      codebuddyReady: false,
      agentFrameworkId: 'claude-code',
      agentReady: true,
      activeProviderReady: false
    })
    const installCodex = vi.fn().mockResolvedValue({ installId: 'codex-test', ok: true })
    api.settings.installCodex = installCodex
    api.settings.onInstallLog = vi.fn().mockReturnValue(() => undefined)
    const checkEnvironment = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({ checkEnvironment })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await openAgentPanel()

    const installTrigger = document.body.querySelector<HTMLButtonElement>(
      '[aria-label="Install Codex"]'
    )
    expect(installTrigger).not.toBeNull()
    openRadixMenu(installTrigger)

    // The Install button opens a source menu; the app-managed source is the recommended default.
    const managedItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')
    ).find((item) => item.textContent?.includes('App-managed download (recommended)'))
    expect(managedItem).toBeDefined()
    clickRadixMenuItem(managedItem)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(installCodex).toHaveBeenCalledWith({ source: 'managed' })
    expect(checkEnvironment).toHaveBeenCalledWith({ force: true })
  })

  it('groups cards by install state and re-detects every framework from the section action', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    const snapshot = {
      claude: { resolvedPath: '/data/claude', version: MINIMUM_CLAUDE_CLI_VERSION },
      opencode: { resolvedPath: '/usr/local/bin/opencode', version: '1.18.3' },
      codex: {},
      providers: [],
      agentFrameworkId: 'claude-code',
      agentFrameworks: frameworks,
      claudeManaged: true,
      opencodeManaged: false,
      codexManaged: false
    }
    api.settings.getSettings = vi.fn().mockResolvedValue(snapshot)
    api.settings.getPreflight = vi.fn().mockResolvedValue({
      claudeReady: true,
      opencodeReady: true,
      codexReady: false,
      agentFrameworkId: 'claude-code',
      agentReady: true,
      activeProviderReady: false
    })
    const detectClaude = vi.fn().mockResolvedValue(snapshot)
    const detectOpencode = vi.fn().mockResolvedValue(snapshot)
    const detectCodex = vi.fn().mockResolvedValue(snapshot)
    const detectCodeBuddy = vi.fn().mockResolvedValue(snapshot)
    api.settings.detectClaude = detectClaude
    api.settings.detectOpencode = detectOpencode
    api.settings.detectCodex = detectCodex
    api.settings.detectCodeBuddy = detectCodeBuddy
    const checkEnvironment = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({ checkEnvironment })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await openAgentPanel()

    // Two ready runtimes land in the Installed group; Codex/CodeBuddy (not ready) in Available.
    expect(document.body.textContent).toContain('Installed / 2')
    expect(document.body.textContent).toContain('Available / 2')
    // Claude is renamed in this panel only.
    expect(document.body.textContent).toContain('Claude Agent')

    // The section-level Re-detect re-scans every framework at once.
    const redetect = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Re-detect'
    )
    expect(redetect).toBeDefined()
    expect(redetect?.parentElement?.className).toContain('ml-auto')
    await act(async () => redetect?.click())

    expect(detectClaude).toHaveBeenCalledTimes(1)
    expect(detectOpencode).toHaveBeenCalledTimes(1)
    expect(detectCodex).toHaveBeenCalledTimes(1)
    expect(detectCodeBuddy).toHaveBeenCalledTimes(2)
    expect(checkEnvironment).toHaveBeenCalledTimes(1)
  })

  it('keeps detected CodeBuddy in Installed even while preflight still needs repair', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    api.settings.getSettings = vi.fn().mockResolvedValue({
      claude: { resolvedPath: '/data/claude', version: MINIMUM_CLAUDE_CLI_VERSION },
      opencode: {},
      codex: {},
      codebuddy: {
        resolvedPath: '/Users/x/.open-science/codebuddy-managed/bin/codebuddy',
        version: '2.138.0'
      },
      providers: [],
      agentFrameworkId: 'claude-code',
      agentFrameworks: frameworks,
      claudeManaged: true,
      opencodeManaged: false,
      codexManaged: false,
      codebuddyManaged: true
    })
    api.settings.getPreflight = vi.fn().mockResolvedValue({
      claudeReady: true,
      opencodeReady: false,
      codexReady: false,
      codebuddyReady: false,
      agentFrameworkId: 'claude-code',
      agentReady: true,
      activeProviderReady: false
    })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await openAgentPanel()

    expect(document.body.textContent).toContain('Installed / 2')
    expect(document.body.textContent).toContain('Available / 2')
    expect(document.body.textContent).toContain('CodeBuddy')
    expect(document.body.textContent).toContain('v2.138.0')
    expect(document.body.textContent).toContain(
      '/Users/x/.open-science/codebuddy-managed/bin/codebuddy'
    )
    expect(document.body.querySelector('[aria-label="Repair CodeBuddy"]')).not.toBeNull()
    expect(document.body.querySelector('[aria-label="Install CodeBuddy"]')).toBeNull()
  })

  it('auto-detects a user-installed CodeBuddy when the Agent panel is shown', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    const initialSnapshot = {
      claude: { resolvedPath: '/data/claude', version: MINIMUM_CLAUDE_CLI_VERSION },
      opencode: {},
      codex: { resolvedPath: '/data/codex-acp', version: '2.6.0' },
      codebuddy: {},
      providers: [],
      agentFrameworkId: 'codex',
      agentFrameworks: frameworks,
      claudeManaged: true,
      opencodeManaged: false,
      codexManaged: true,
      codebuddyManaged: false
    }
    const detectedSnapshot = {
      ...initialSnapshot,
      codebuddy: { resolvedPath: '/opt/homebrew/bin/codebuddy', version: '2.138.0' }
    }
    api.settings.getSettings = vi.fn().mockResolvedValue(initialSnapshot)
    api.settings.getPreflight = vi.fn().mockResolvedValue({
      claudeReady: true,
      opencodeReady: false,
      codexReady: true,
      codebuddyReady: false,
      agentFrameworkId: 'codex',
      agentReady: true,
      activeProviderReady: false
    })
    const detectCodeBuddy = vi.fn().mockResolvedValue(detectedSnapshot)
    api.settings.detectCodeBuddy = detectCodeBuddy

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await openAgentPanel()

    await waitFor(() => expect(detectCodeBuddy).toHaveBeenCalledOnce())
    await waitFor(() => {
      expect(document.body.textContent).toContain('/opt/homebrew/bin/codebuddy')
    })

    expect(document.body.textContent).toContain('v2.138.0')
    expect(document.body.querySelector('[aria-label="Repair CodeBuddy"]')).not.toBeNull()
    expect(document.body.querySelector('[aria-label="Install CodeBuddy"]')).toBeNull()
  })

  it('re-detects CodeBuddy after Settings is reopened', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    const initialSnapshot = {
      revision: 1,
      claude: { resolvedPath: '/data/claude', version: MINIMUM_CLAUDE_CLI_VERSION },
      opencode: {},
      codex: { resolvedPath: '/data/codex-acp', version: '2.6.0' },
      codebuddy: {},
      providers: [],
      agentFrameworkId: 'codex',
      agentFrameworks: frameworks,
      claudeManaged: true,
      opencodeManaged: false,
      codexManaged: true,
      codebuddyManaged: false
    }
    const detectedSnapshot = {
      ...initialSnapshot,
      revision: 2,
      codebuddy: { resolvedPath: '/opt/homebrew/bin/codebuddy', version: '2.138.0' }
    }
    api.settings.getSettings = vi.fn().mockResolvedValue(initialSnapshot)
    api.settings.getPreflight = vi.fn().mockResolvedValue({
      claudeReady: true,
      opencodeReady: false,
      codexReady: true,
      codebuddyReady: false,
      agentFrameworkId: 'codex',
      agentReady: true,
      activeProviderReady: false
    })
    const detectCodeBuddy = vi
      .fn()
      .mockResolvedValueOnce(initialSnapshot)
      .mockResolvedValue(detectedSnapshot)
    api.settings.detectCodeBuddy = detectCodeBuddy

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await openAgentPanel()
    await waitFor(() => expect(detectCodeBuddy).toHaveBeenCalledOnce())
    expect(document.body.querySelector('[aria-label="Install CodeBuddy"]')).not.toBeNull()

    await act(async () => {
      root.render(<SettingsPage open={false} onClose={vi.fn()} />)
    })
    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })

    await waitFor(() => expect(detectCodeBuddy).toHaveBeenCalledTimes(2))
    await waitFor(() => {
      expect(document.body.textContent).toContain('/opt/homebrew/bin/codebuddy')
    })
    expect(document.body.querySelector('[aria-label="Repair CodeBuddy"]')).not.toBeNull()
    expect(document.body.querySelector('[aria-label="Install CodeBuddy"]')).toBeNull()
  })

  it('keeps an outdated Codex ACP install in Installed and offers an update', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    api.settings.getSettings = vi.fn().mockResolvedValue({
      claude: { resolvedPath: '/data/claude', version: MINIMUM_CLAUDE_CLI_VERSION },
      opencode: {},
      codex: { resolvedPath: '/data/codex-acp', version: '1.1.4' },
      codebuddy: {},
      providers: [],
      agentFrameworkId: 'codex',
      agentFrameworks: frameworks,
      claudeManaged: true,
      opencodeManaged: false,
      codexManaged: true,
      codebuddyManaged: false
    })
    api.settings.getPreflight = vi.fn().mockResolvedValue({
      claudeReady: true,
      opencodeReady: false,
      codexReady: false,
      codebuddyReady: false,
      agentFrameworkId: 'codex',
      agentReady: false,
      activeProviderReady: false
    })

    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    await openAgentPanel()

    expect(document.body.textContent).toContain('Installed / 2')
    expect(document.body.textContent).toContain('Available / 2')
    expect(document.body.textContent).toContain('Needs repair')
    expect(document.body.querySelector('[aria-label="Repair Codex"]')).not.toBeNull()
    const frameworkRadios = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="radio"][aria-label^="Use "]')
    )
    expect(frameworkRadios).toHaveLength(1)
    expect(frameworkRadios[0]?.getAttribute('aria-label')).toBe('Use Claude Agent')
    expect(frameworkRadios[0]?.tabIndex).toBe(0)
  })

  it.each(['codex', 'open-science-agent'] as const)(
    'routes isolated subscription sign-out from the provider list under %s',
    async (agentFrameworkId) => {
      const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
      const provider = {
        id: 'builtin-codex-subscription',
        type: 'codex-isolated',
        name: 'Codex subscription',
        apiEndpoints: ['responses'],
        models: ['gpt-5.6-sol'],
        supportsImageInput: true,
        hasKey: false,
        needsKey: false,
        lastValidatedAt: 1
      }
      const snapshot = {
        claude: {},
        opencode: {},
        codex: { resolvedPath: '/data/codex-acp', version: '2.6.0' },
        providers: [provider],
        activeProviderId: provider.id,
        activeModel: 'gpt-5.6-sol',
        agentFrameworkId,
        agentFrameworks: frameworks,
        claudeManaged: false,
        opencodeManaged: false,
        codexManaged: true
      }
      api.settings.getSettings = vi.fn().mockResolvedValue(snapshot)
      api.settings.getPreflight = vi.fn().mockResolvedValue({
        codexReady: true,
        agentFrameworkId,
        agentReady: true,
        activeProviderReady: true
      })
      const logoutIsolatedCodex = vi.fn().mockResolvedValue({ ok: true, category: 'ok' })
      api.settings.logoutIsolatedCodex = logoutIsolatedCodex

      useSettingsStore.getState().openSettingsToPanel('model')
      await act(async () => {
        root.render(<SettingsPage open onClose={vi.fn()} />)
      })
      const signOut = document.body.querySelector<HTMLButtonElement>('[aria-label="Sign out"]')
      await act(async () => signOut?.click())

      expect(logoutIsolatedCodex).toHaveBeenCalledOnce()
      const errorAlert = document.body.querySelector('[role="alert"]')
      expect(errorAlert).toBeNull()
    }
  )

  it('surfaces a Codex sign-out timeout through the provider error alert', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    const provider = {
      id: 'builtin-codex-subscription',
      type: 'codex-isolated',
      name: 'Codex subscription',
      apiEndpoints: ['responses'],
      models: ['gpt-5.6-sol'],
      supportsImageInput: true,
      hasKey: false,
      needsKey: false,
      verified: true,
      lastValidatedAt: Date.now()
    }
    const snapshot = {
      claude: {},
      opencode: {},
      codex: { resolvedPath: '/data/codex-acp', version: '2.6.0' },
      providers: [provider],
      activeProviderId: provider.id,
      activeModel: 'gpt-5.6-sol',
      agentFrameworkId: 'codex',
      agentFrameworks: frameworks,
      claudeManaged: false,
      opencodeManaged: false,
      codexManaged: true
    }
    api.settings.getSettings = vi.fn().mockResolvedValue(snapshot)
    api.settings.getPreflight = vi.fn().mockResolvedValue({
      codexReady: true,
      agentFrameworkId: 'codex',
      agentReady: true,
      activeProviderReady: true
    })
    const logoutIsolatedCodex = vi
      .fn()
      .mockResolvedValue({ ok: false, category: 'timeout', message: 'Codex sign-out timed out.' })
    api.settings.logoutIsolatedCodex = logoutIsolatedCodex

    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    const signOut = document.body.querySelector<HTMLButtonElement>('[aria-label="Sign out"]')
    await act(async () => signOut?.click())

    expect(logoutIsolatedCodex).toHaveBeenCalledOnce()
    const errorAlert = document.body.querySelector('[role="alert"]')
    expect(errorAlert?.textContent).toBe('Codex sign-out timed out.')
  })

  it.each(['codex', 'open-science-agent'] as const)(
    'summarizes Codex login-check IPC failures and keeps their diagnostics available under %s',
    async (agentFrameworkId) => {
      const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
      const provider = {
        id: 'builtin-codex-subscription',
        type: 'codex-shared',
        name: 'Codex subscription',
        apiEndpoints: ['responses'],
        models: ['gpt-5.6-sol'],
        supportsImageInput: true,
        hasKey: false,
        needsKey: false
      }
      api.settings.getSettings = vi.fn().mockResolvedValue({
        claude: {},
        opencode: {},
        codex: { resolvedPath: '/data/codex-acp', version: '2.6.0' },
        providers: [provider],
        activeProviderId: provider.id,
        agentFrameworkId,
        agentFrameworks: frameworks,
        claudeManaged: false,
        opencodeManaged: false,
        codexManaged: true
      })
      api.settings.getPreflight = vi.fn().mockResolvedValue({
        codexReady: true,
        agentFrameworkId,
        agentReady: true,
        activeProviderReady: false
      })
      api.settings.validateProvider = vi
        .fn()
        .mockRejectedValue(new Error('The Codex adapter does not support authentication status.'))

      useSettingsStore.getState().openSettingsToPanel('model')
      await act(async () => {
        root.render(<SettingsPage open onClose={vi.fn()} />)
      })
      const testLogin = document.body.querySelector<HTMLButtonElement>(
        '[aria-label="Check Codex login"]'
      )
      await act(async () => testLogin?.click())

      expect(document.body.querySelector('[role="alert"]')?.textContent).toBe(
        'Could not test the provider connection.'
      )
      const details = document.body.querySelector('details')
      expect(details?.open).toBe(false)
      expect(details?.textContent).toContain(
        'The Codex adapter does not support authentication status.'
      )
    }
  )

  it('cancels a pending isolated sign-in when the dialog closes mid-flow', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    const provider = {
      id: 'builtin-codex-subscription',
      type: 'codex-isolated',
      name: 'Codex subscription',
      apiEndpoints: ['responses'],
      models: [],
      supportsImageInput: true,
      hasKey: false,
      needsKey: false
    }
    api.settings.getSettings = vi.fn().mockResolvedValue({
      claude: {},
      opencode: {},
      codex: { resolvedPath: '/data/codex-acp', version: '2.6.0' },
      providers: [provider],
      agentFrameworkId: 'codex',
      agentFrameworks: frameworks,
      claudeManaged: false,
      opencodeManaged: false,
      codexManaged: true
    })
    // The browser flow never settles on its own; closing the dialog is what cancels it.
    api.settings.loginIsolatedCodex = vi.fn(() => new Promise(() => undefined))
    api.settings.cancelCodexLogin = vi.fn().mockResolvedValue(undefined)

    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    const signIn = document.body.querySelector<HTMLButtonElement>('[aria-label="Sign in"]')
    await act(async () => signIn?.click())
    expect(document.body.querySelector('[aria-label="Cancel sign-in"]')).not.toBeNull()

    await act(async () => {
      root.render(<SettingsPage open={false} onClose={vi.fn()} />)
    })

    expect(api.settings.cancelCodexLogin).toHaveBeenCalledOnce()
  })

  it('summarizes isolated sign-in failures and keeps their diagnostics available', async () => {
    const api = (window as unknown as { api: { settings: Record<string, unknown> } }).api
    const provider = {
      id: 'builtin-codex-subscription',
      type: 'codex-isolated',
      name: 'Codex subscription',
      apiEndpoints: ['responses'],
      models: [],
      supportsImageInput: true,
      hasKey: false,
      needsKey: false
    }
    api.settings.getSettings = vi.fn().mockResolvedValue({
      claude: {},
      opencode: {},
      codex: { resolvedPath: '/data/codex-acp', version: '2.6.0' },
      providers: [provider],
      agentFrameworkId: 'codex',
      agentFrameworks: frameworks,
      claudeManaged: false,
      opencodeManaged: false,
      codexManaged: true
    })
    api.settings.loginIsolatedCodex = vi
      .fn()
      .mockRejectedValue(new Error('The Codex adapter failed to spawn.'))

    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => {
      root.render(<SettingsPage open onClose={vi.fn()} />)
    })
    const signIn = document.body.querySelector<HTMLButtonElement>('[aria-label="Sign in"]')
    await act(async () => signIn?.click())

    expect(document.body.querySelector('[role="alert"]')?.textContent).toBe(
      'Could not sign in to Codex.'
    )
    const details = document.body.querySelector('details')
    expect(details?.open).toBe(false)
    expect(details?.textContent).toContain('The Codex adapter failed to spawn.')
  })
})

describe('Provider editor leave protection', () => {
  const field = (label: string): HTMLInputElement =>
    document.querySelector(`[aria-label="${label}"]`)!
  const confirmation = (): HTMLElement | null =>
    document.querySelector('[data-testid="skill-discard-confirmation"]')
  const footerButton = (label: string): HTMLButtonElement => {
    const button = [
      ...document.querySelectorAll<HTMLButtonElement>('[data-slot="provider-form-footer"] button')
    ].find((item) => item.textContent?.trim() === label)
    expect(button, `Provider footer ${label}`).toBeDefined()
    return button!
  }
  const clickLabel = async (label: string): Promise<void> => {
    const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (item) => item.textContent?.trim() === label
    )!
    expect(button, label).toBeDefined()
    await act(async () => button.click())
  }
  const mountEditor = async (
    create = false,
    providerKind = 'official:anthropic'
  ): Promise<{
    onClose: ReturnType<typeof vi.fn<() => void>>
    handle: ReturnType<typeof createRef<SettingsPageHandle>>
  }> => {
    if (!create) installCustomProviderSnapshot()
    const onClose = vi.fn<() => void>()
    const handle = createRef<SettingsPageHandle>()
    useSettingsStore.getState().openSettingsToPanel('model')
    await act(async () => root.render(<SettingsPage ref={handle} open onClose={onClose} />))
    if (create) {
      await clickLabel('Add provider')
      pickProviderKind(providerKind)
    } else await act(async () => field('Edit').click())
    expect(field('Provider name')).not.toBeNull()
    return { onClose, handle }
  }
  const edit = (): void => {
    fireEvent.change(field('Provider name'), { target: { value: 'Research endpoint draft' } })
  }

  it('requires a model without a save hint when a new Magpie catalog is empty', async () => {
    await mountEditor(true, 'local:magpie')
    const refreshProviderModels = vi.fn().mockResolvedValue({
      ok: true,
      category: 'ok',
      models: [],
      catalog: { fetchedAt: 1, models: [] },
      draftToken: 'empty-catalog'
    })
    act(() => useSettingsStore.setState({ refreshProviderModels }))
    expect(field('Base URL').value).toBe('http://127.0.0.1:3425/v1')
    await clickLabel('Refresh model list')

    expect(refreshProviderModels).toHaveBeenCalledOnce()
    expect(footerButton('Save').disabled).toBe(true)
    expect(document.body.textContent).toContain('Model is required.')
    expect(document.body.textContent).not.toContain('Save to apply the refreshed model list.')
  })

  it('refreshes a switched provider with only its own key and catalog parameters', async () => {
    await mountEditor(true)
    act(() => {
      fireEvent.change(field('API key'), { target: { value: 'first-provider-key' } })
      fireEvent.change(document.getElementById('catalog-workspaceId')!, {
        target: { value: 'first-workspace' }
      })
    })
    // Changing the provider leaves this draft, so the entered key must be discarded first.
    await clickLabel('Change')
    expect(confirmation()?.textContent).toContain('Your provider edits have not been saved.')
    await clickLabel('Discard changes')
    pickProviderKind('official:openai')
    expect(field('API key').value).toBe('')
    const refresh = vi.fn().mockResolvedValue({ ok: true, category: 'ok' })
    useSettingsStore.setState({ refreshProviderModels: refresh })
    act(() => fireEvent.change(field('API key'), { target: { value: 'second-provider-key' } }))
    await clickLabel('Refresh model list')
    expect(refresh).toHaveBeenCalledWith({
      draft: expect.objectContaining({
        vendorId: 'openai',
        key: 'second-provider-key',
        catalogParameters: undefined
      })
    })
  })

  it('locks the new provider type through a pending save and allows retry after failure', async () => {
    let reject!: (error: Error) => void
    const saveValidatedProvider = vi
      .fn()
      .mockReturnValueOnce(
        new Promise((_resolve, fail) => {
          reject = fail
        })
      )
      .mockResolvedValueOnce({
        providerId: 'created-provider',
        validation: { ok: true, category: 'ok' }
      })
    await mountEditor(true)
    useSettingsStore.setState({ saveValidatedProvider })
    act(() => fireEvent.change(field('API key'), { target: { value: 'synthetic-provider-key' } }))
    await clickLabel('Save')

    const change = field('Change provider') as unknown as HTMLButtonElement
    expect(change.disabled).toBe(true)
    expect(footerButton('Cancel').disabled).toBe(true)
    expect(footerButton('Saving…').disabled).toBe(true)
    act(() => footerButton('Saving…').click())
    act(() => change.click())
    expect(field('Search providers')).toBeNull()
    expect(saveValidatedProvider).toHaveBeenCalledOnce()

    await act(async () => reject(new Error('Write failed')))
    expect(change.disabled).toBe(false)
    expect(footerButton('Cancel').disabled).toBe(false)
    expect(field('API key').value).toBe('synthetic-provider-key')
    expect(document.body.textContent).toContain('Write failed')
    await clickLabel('Change')
    await clickLabel('Discard changes')
    pickProviderKind('official:anthropic')
    expect(field('API key').value).toBe('')
    act(() => fireEvent.change(field('API key'), { target: { value: 'new-provider-key' } }))
    await clickLabel('Save')
    expect(saveValidatedProvider).toHaveBeenCalledTimes(2)
    expect(field('Provider type')).toBeNull()
  })

  it.each([
    'Back',
    'Forward',
    'breadcrumb',
    'panel',
    'search',
    'Cancel',
    'Close settings',
    'Escape',
    'close pane',
    'external intent',
    'resource connector',
    'resource skill',
    'resource specialist',
    'resource panel',
    'host navigation'
  ])('preserves provider edits until discard is confirmed through %s', async (route) => {
    const { onClose, handle } = await mountEditor()
    if (route === 'Forward') {
      await act(async () => navButton('General')!.click())
      await act(async () => field('Back').click())
    }
    act(edit)
    const leave = async (): Promise<void> => {
      await act(async () => {
        if (route === 'breadcrumb') field('Back to model').click()
        else if (route === 'panel') navButton('General')!.click()
        else if (route === 'search') {
          const search = field('Search settings')
          search.focus()
          fireEvent.change(search, { target: { value: 'language' } })
        } else if (route === 'close pane') handle.current!.closeActivePane()
        else if (route === 'host navigation') handle.current!.requestLeave(onClose)
        else if (route === 'resource connector')
          useSettingsStore.getState().openSettingsToConnector('connector-a')
        else if (route === 'resource skill')
          useSettingsStore.getState().openSettingsToSkill('alpha')
        else if (route === 'resource specialist')
          useSettingsStore.getState().openSettingsToSpecialist('specialist-a')
        else if (route === 'resource panel')
          useSettingsStore.getState().openSettingsToPanel('skills')
        else if (route === 'external intent')
          useSettingsStore.getState().openSettingsToPanel('general')
        else if (route === 'Escape') {
          field('Provider name').focus()
          fireEvent.keyDown(field('Provider name'), { key: 'Escape' })
        } else if (route !== 'Cancel') field(route).click()
      })
      if (route === 'Cancel') await clickLabel('Cancel')
      if (route === 'search')
        await act(async () => fireEvent.keyDown(field('Search settings'), { key: 'Enter' }))
    }
    await leave()
    expect(confirmation()?.textContent).toContain('Your provider edits have not been saved.')
    expect(field('Provider name').value).toBe('Research endpoint draft')
    expect(onClose).not.toHaveBeenCalled()
    if (route.startsWith('resource')) expect(useSettingsStore.getState().isSettingsOpen).toBe(true)
    if (route === 'search') expect(field('Search settings').value).toBe('language')
    await clickLabel('Keep editing')
    expect(confirmation()).toBeNull()
    expect(field('Provider name').value).toBe('Research endpoint draft')
    await leave()
    await clickLabel('Discard changes')
    expect(confirmation()).toBeNull()
    if (route.startsWith('resource')) {
      expect(onClose).toHaveBeenCalledOnce()
      const intent = useNavigationStore.getState().resourceCenterIntent
      if (route === 'resource connector')
        expect(intent).toMatchObject({
          resource: 'connectors',
          view: { kind: 'list', recoveryConnectorId: 'connector-a' }
        })
      else if (route === 'resource skill')
        expect(intent).toMatchObject({ resource: 'skills', skillId: 'alpha' })
      else if (route === 'resource specialist')
        expect(intent).toMatchObject({ resource: 'specialists', specialistId: 'specialist-a' })
      else expect(intent?.resource).toBe('skills')
    } else if (['Close settings', 'Escape', 'host navigation'].includes(route))
      expect(onClose).toHaveBeenCalledOnce()
    else expect(field('Provider name')).toBeNull()
  })

  it('protects a new provider draft and restores the requesting control focus', async () => {
    await mountEditor(true)
    act(edit)
    const back = field('Back')
    await act(async () => {
      back.focus()
      back.click()
    })
    await clickLabel('Keep editing')
    await waitFor(() => expect(document.activeElement).toBe(back))
    expect(field('Provider name').value).toBe('Research endpoint draft')
    await act(async () => back.click())
    await clickLabel('Discard changes')
    await act(async () => field('Forward').click())
    expect(field('Provider name').value).toBe('Anthropic')
  })

  it.each([
    [true, 'Close settings'],
    [true, 'host navigation'],
    [false, 'Close settings'],
    [false, 'host navigation']
  ] as const)(
    'discards a provider draft before closing and reopening the mounted Settings owner (create=%s, %s)',
    async (create, leaveThrough) => {
      const { onClose, handle } = await mountEditor(create)
      const initialName = field('Provider name').value
      const render = (open: boolean): void =>
        root.render(<SettingsPage ref={handle} open={open} onClose={onClose} />)
      onClose.mockImplementation(() => render(false))
      act(() => {
        edit()
        fireEvent.change(field('API key'), { target: { value: 'discarded-secret' } })
      })
      await act(async () => {
        if (leaveThrough === 'host navigation') handle.current!.requestLeave(onClose)
        else field('Close settings').click()
      })
      await clickLabel('Discard changes')
      expect(onClose).toHaveBeenCalledOnce()
      expect(document.querySelector('[data-slot="settings-dialog"]')).toBeNull()

      let expectedName = initialName
      if (!create) {
        const snapshot = await window.api.settings.getSettings()
        const latest = {
          ...snapshot.providers[0],
          name: 'Latest saved gateway',
          configRevision: 7
        }
        expectedName = latest.name
        ;(window.api.settings.getSettings as ReturnType<typeof vi.fn>).mockResolvedValue({
          ...snapshot,
          providers: [latest]
        })
        act(() => useSettingsStore.setState({ providers: [latest] }))
      }
      await act(async () => render(true))
      expect(field('Provider name').value).toBe(expectedName)
      expect(field('API key').value).toBe('')
      expect(document.body.textContent).not.toContain(
        'Provider configuration changed. Your draft has not been saved.'
      )
      await act(async () => field('Close settings').click())
      expect(confirmation()).toBeNull()
      expect(onClose).toHaveBeenCalledTimes(2)
      if (!create) {
        await act(async () => render(true))
        const saveValidatedProvider = vi.fn().mockResolvedValue({
          providerId: 'custom-messages',
          validation: { ok: true, category: 'ok' }
        })
        act(() => useSettingsStore.setState({ saveValidatedProvider }))
        await clickLabel('Save')
        expect(saveValidatedProvider).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            id: 'custom-messages',
            requireExisting: true,
            expectedConfigRevision: 7,
            key: undefined
          })
        )
      }
    }
  )

  it.each([false, true])(
    'protects a dirty provider through its actual footer Cancel and restores focus (create=%s)',
    async (create) => {
      const { onClose } = await mountEditor(create)
      act(() => {
        edit()
        fireEvent.change(field('API key'), { target: { value: 'unsaved-key' } })
      })
      const cancel = footerButton('Cancel')
      await act(async () => {
        cancel.focus()
        cancel.click()
      })
      expect(confirmation()?.textContent).toContain('Your provider edits have not been saved.')
      expect(field('Provider name').value).toBe('Research endpoint draft')
      await clickLabel('Keep editing')
      await waitFor(() => expect(document.activeElement).toBe(cancel))
      expect(field('API key').value).toBe('unsaved-key')
      await act(async () => cancel.click())
      await clickLabel('Discard changes')
      expect(confirmation()).toBeNull()
      expect(field('Provider name')).toBeNull()
      expect(onClose).not.toHaveBeenCalled()
      await act(async () => field('Back').click())
      expect(field('Provider name').value).toBe(create ? 'Anthropic' : 'Messages gateway')
      expect(field('API key').value).toBe('')
    }
  )

  it.each([
    [false, 'pristine'],
    [false, 'reverted'],
    [true, 'pristine'],
    [true, 'reverted']
  ] as const)(
    'leaves a provider through its actual footer Cancel without a decision (create=%s, %s)',
    async (create, draft) => {
      await mountEditor(create)
      const initial = field('Provider name').value
      if (draft === 'reverted') {
        act(edit)
        act(() => fireEvent.change(field('Provider name'), { target: { value: initial } }))
      }
      await act(async () => footerButton('Cancel').click())
      expect(confirmation()).toBeNull()
      expect(field('Provider name')).toBeNull()
    }
  )

  it.each(['resolve', 'reject', 'invalid'] as const)(
    'waits for a provider save to settle without implying cancellation (%s)',
    async (outcome) => {
      let resolve!: (result: {
        providerId?: string
        validation: { ok: boolean; category: 'ok' | 'auth' }
      }) => void
      let reject!: (error: Error) => void
      const saveValidatedProvider = vi.fn().mockReturnValue(
        new Promise((yes, no) => {
          resolve = yes
          reject = no
        })
      )
      const { onClose } = await mountEditor()
      useSettingsStore.setState({ saveValidatedProvider })
      act(edit)
      await clickLabel('Save')
      const cancel = footerButton('Cancel')
      expect(cancel.disabled).toBe(true)
      await act(async () => cancel.click())
      expect(confirmation()).toBeNull()
      expect(field('Provider name').value).toBe('Research endpoint draft')
      await act(async () => field('Close settings').click())
      expect(confirmation()?.textContent).toContain(
        'Wait for the provider save to finish before leaving.'
      )
      expect(
        [...confirmation()!.querySelectorAll('button')].every((button) => button.disabled)
      ).toBe(true)
      expect(onClose).not.toHaveBeenCalled()
      await act(async () => {
        if (outcome === 'reject') reject(new Error('Write failed'))
        else
          resolve(
            outcome === 'resolve'
              ? { providerId: 'custom-messages', validation: { ok: true, category: 'ok' } }
              : { validation: { ok: false, category: 'auth' } }
          )
      })
      if (outcome === 'resolve') {
        expect(confirmation()).toBeNull()
        expect(field('Provider name')).toBeNull()
        expect(onClose).not.toHaveBeenCalled()
      } else {
        expect(confirmation()).not.toBeNull()
        await clickLabel('Keep editing')
        expect(field('Provider name').value).toBe('Research endpoint draft')
        expect(document.body.textContent).toContain(
          outcome === 'reject' ? 'Write failed' : 'Authentication failed'
        )
      }
      expect(saveValidatedProvider).toHaveBeenCalledOnce()
    }
  )

  it('keeps the original dirty baseline when a background update conflicts', async () => {
    await mountEditor()
    act(edit)
    act(() =>
      useSettingsStore.setState({
        providers: [{ ...useSettingsStore.getState().providers[0], configRevision: 1 }]
      })
    )
    await act(async () => field('Back').click())
    expect(confirmation()).not.toBeNull()
    await clickLabel('Keep editing')
    expect(field('Provider name').value).toBe('Research endpoint draft')
    expect(document.body.textContent).toContain('Provider configuration changed.')
  })
})

describe('Settings Compute completion navigation', () => {
  it.each(['panel', 'back', 'closed', 'closed-during-exit'] as const)(
    'waits for a save during navigation but relinquishes completion authority after host-driven close (%s)',
    async (location) => {
      const previous = useComputeStore.getState()
      let resolve!: (host: Awaited<ReturnType<typeof previous.createHost>>) => void
      const createHost = vi.fn().mockReturnValue(
        new Promise((done) => {
          resolve = done
        })
      )
      const probeHost = vi
        .fn()
        .mockResolvedValue({ ok: true, probedAt: '', exitCode: 0, errorTail: null })
      if (location === 'closed-during-exit') {
        // Keep Radix Presence mounted through a simulated CSS exit animation. The form must revoke
        // completion authority as soon as Settings closes, rather than after the animation ends.
        const getComputedStyle = window.getComputedStyle.bind(window)
        vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudoElement) => {
          const style = getComputedStyle(element, pseudoElement)
          if (!element.matches('[data-slot="settings-dialog"]')) return style
          return new Proxy(style, {
            get(target, property) {
              if (property === 'animationName')
                return element.getAttribute('data-state') === 'closed' ? 'compute-exit' : 'none'
              const value = Reflect.get(target, property)
              return typeof value === 'function' ? value.bind(target) : value
            }
          })
        })
      }
      window.api.compute.passwordCapability = vi.fn().mockResolvedValue({ available: true })
      useComputeStore.setState({
        createHost,
        probeHost,
        loadSshAliases: vi.fn().mockResolvedValue(undefined)
      })
      const onClose = vi.fn()
      const render = (open: boolean): void =>
        root.render(<SettingsPage open={open} onClose={onClose} />)
      const click = async (label: string): Promise<void> => {
        const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
          (item) => item.getAttribute('aria-label') === label || item.textContent?.trim() === label
        )!
        expect(button, label).toBeDefined()
        await act(async () => button.click())
      }
      try {
        await act(async () => render(true))
        await act(async () => navButton('Compute')!.click())
        await click('Add SSH host')
        act(() =>
          fireEvent.change(document.querySelector('#compute-alias')!, {
            target: { value: 'cluster' }
          })
        )
        await click('Add')
        if (location === 'closed' || location === 'closed-during-exit') {
          await act(async () => render(false))
          if (location === 'closed-during-exit') {
            expect(
              document.querySelector('[data-slot="settings-dialog"]')?.getAttribute('data-state')
            ).toBe('closed')
            expect(document.querySelector('#compute-alias')).toBeNull()
          }
        } else {
          await act(async () => {
            if (location === 'panel') navButton('General')!.click()
            else document.querySelector<HTMLButtonElement>('[aria-label="Back"]')!.click()
          })
          expect(document.body.textContent).toContain(
            'Wait for the current save to finish before leaving.'
          )
          expect(
            document.querySelector<HTMLButtonElement>(
              '[data-testid="skill-discard-confirmation"] button[data-slot="button"]'
            )
          ).not.toBeNull()
          expect(navButton('Compute')?.getAttribute('aria-current')).toBe('page')
        }
        await act(async () =>
          resolve({ providerId: 'ssh:cluster' } as Awaited<ReturnType<typeof previous.createHost>>)
        )
        expect(createHost).toHaveBeenCalledOnce()
        expect(probeHost).toHaveBeenCalledExactlyOnceWith('ssh:cluster')
        if (location === 'closed' || location === 'closed-during-exit')
          await act(async () => render(true))
        if (location === 'closed' || location === 'closed-during-exit') {
          expect(document.querySelector<HTMLInputElement>('#compute-alias')?.value).toBe('')
        } else {
          expect(navButton('Compute')?.getAttribute('aria-current')).toBe('page')
          expect(document.querySelector('[data-testid="skill-discard-confirmation"]')).toBeNull()
          expect(document.querySelector('#compute-alias')).toBeNull()
        }
      } finally {
        useComputeStore.setState({
          createHost: previous.createHost,
          probeHost: previous.probeHost,
          loadSshAliases: previous.loadSshAliases
        })
      }
    }
  )
})

describe('Network editor leave protection', () => {
  it.each(['success', 'failure'])(
    'protects closing Settings during a pending network rule save: %s',
    async (outcome) => {
      const onClose = vi.fn()
      const saved = useSettingsStore.getState().notebookNetwork
      let finish!: (value: typeof saved) => void
      let fail!: (reason: Error) => void
      const save = vi.fn<(next: typeof saved) => Promise<typeof saved>>(
        () =>
          new Promise<typeof saved>((resolve, reject) => {
            finish = resolve
            fail = reject
          })
      )
      useSettingsStore.setState({
        pendingSettingsIntent: {
          requestId: 44,
          route: { panel: 'network', view: { kind: 'domains' } }
        },
        setNotebookNetwork: save
      })
      const click = async (label: string): Promise<void> => {
        await act(async () => {
          ;[...document.body.querySelectorAll<HTMLButtonElement>('button')]
            .find((item) => item.textContent?.trim() === label)!
            .click()
        })
      }
      await act(async () => root.render(<SettingsPage open onClose={onClose} />))
      await click('Add address')
      act(() =>
        fireEvent.change(document.querySelector('form input')!, {
          target: { value: 'lab.internal.example' }
        })
      )
      await click('Confirm')
      expect(save).toHaveBeenCalledOnce()
      await act(async () =>
        document.querySelector<HTMLButtonElement>('[aria-label="Close settings"]')!.click()
      )
      expect(document.body.textContent).toContain('Your network rules have not been saved.')
      const pending = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
        (item) => item.textContent?.trim() === 'Please wait…'
      )!
      expect(pending.disabled).toBe(true)
      await act(async () => pending.click())
      expect(onClose).not.toHaveBeenCalled()
      await act(async () => {
        if (outcome === 'success') finish(save.mock.calls[0]![0] ?? saved)
        else fail(new Error('Save failed'))
      })
      if (outcome === 'success') {
        expect(document.body.textContent).not.toContain('Your network rules have not been saved.')
        expect(document.querySelector('form')).toBeNull()
      } else {
        expect(document.body.textContent).toContain('Your network rules have not been saved.')
        await click('Keep editing')
        expect(document.querySelector<HTMLInputElement>('form input')!.value).toBe(
          'lab.internal.example'
        )
        expect(document.body.textContent).toContain(
          'Could not save network rules. Reopen this page and try again.'
        )
      }
      expect(onClose).not.toHaveBeenCalled()
    }
  )
  it.each(['breadcrumb', 'panel', 'Close settings'])(
    'keeps the network draft until discard through %s',
    async (route) => {
      window.api.settings.reviewNotebookPrivateDestination = vi.fn()
      const onClose = vi.fn()
      useSettingsStore.setState({
        pendingSettingsIntent: {
          requestId: 42,
          route: { panel: 'network', view: { kind: 'domains' } }
        }
      })
      await act(async () => root.render(<SettingsPage open onClose={onClose} />))
      await act(async () => {
        ;[...document.body.querySelectorAll<HTMLButtonElement>('button')]
          .find((button) => button.textContent?.trim() === 'Add address')!
          .click()
      })
      const input = document.body.querySelector<HTMLInputElement>('form input')!
      expect(input).not.toBeNull()
      act(() => fireEvent.change(input, { target: { value: 'unsaved.example' } }))
      const leave = async (): Promise<void> => {
        await act(async () => {
          if (route === 'panel') navButton('General')!.click()
          else
            document.body
              .querySelector<HTMLButtonElement>(
                `[aria-label="${route === 'breadcrumb' ? 'Back to network' : route}"]`
              )!
              .click()
        })
      }
      await leave()
      expect(document.body.textContent).toContain('Your network rules have not been saved.')
      expect(onClose).not.toHaveBeenCalled()
      const click = async (label: string): Promise<void> => {
        await act(async () => {
          ;[...document.body.querySelectorAll<HTMLButtonElement>('button')]
            .find((item) => item.textContent?.trim() === label)!
            .click()
        })
      }
      await click('Keep editing')
      expect(input.value).toBe('unsaved.example')
      await leave()
      await click('Discard changes')
      if (route === 'Close settings') expect(onClose).toHaveBeenCalledOnce()
      else expect(document.body.querySelector('form input')).toBeNull()
    }
  )
})

it('dismisses a network leave request when the pending save succeeds', async () => {
  useSettingsStore.setState({
    pendingSettingsIntent: { requestId: 43, route: { panel: 'network', view: { kind: 'domains' } } }
  })
  const onClose = vi.fn()
  await act(async () => root.render(<SettingsPage open onClose={onClose} />))
  const saved = useSettingsStore.getState().notebookNetwork
  let finish!: (value: typeof saved) => void
  act(() =>
    useSettingsStore.setState({
      setNotebookNetwork: vi.fn(
        () =>
          new Promise<typeof saved>((resolve) => {
            finish = resolve
          })
      )
    })
  )
  await act(async () =>
    [...document.body.querySelectorAll<HTMLButtonElement>('button')]
      .find((b) => b.textContent?.trim() === 'Add address')!
      .click()
  )
  act(() =>
    fireEvent.change(document.querySelector('form input')!, {
      target: { value: 'saved.local' }
    })
  )
  await act(async () =>
    [...document.body.querySelectorAll<HTMLButtonElement>('button')]
      .find((b) => b.textContent?.trim() === 'Confirm')!
      .click()
  )
  await act(async () =>
    document.body.querySelector<HTMLButtonElement>('[aria-label="Close settings"]')!.click()
  )
  expect(document.body.textContent).toContain('Your network rules have not been saved.')
  expect(
    [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Please wait…'
    )?.disabled
  ).toBe(true)
  await act(async () => finish(saved))
  expect(document.body.textContent).not.toContain('Your network rules have not been saved.')
  expect(onClose).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain('Trusted unsafe networks')
})

describe('Connection editor shared leave protection', () => {
  const click = async (label: string): Promise<void> => {
    const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (item) => item.getAttribute('aria-label') === label || item.textContent?.trim() === label
    )!
    expect(button, label).toBeDefined()
    await act(async () => button.click())
  }
  it('creates and edits a hosted configuration from the Compute breadcrumb', async () => {
    const config = {
      displayName: 'CPU workspace',
      namespace: 'lab',
      bucket: 'lab/private',
      image: 'ubuntu:24.04',
      flavor: 'cpu-basic',
      timeoutSeconds: 14400
    }
    const saved = { ...config, id: 'test', providerId: 'hf-jobs:test' }
    const create = vi
      .fn(async () => saved)
      .mockRejectedValueOnce(new Error('Connect the account before adding this configuration.'))
    const signIn = vi.fn(async (provider: string) => ({
      provider,
      state: 'connected',
      source: 'local'
    }))
    const update = vi.fn(async () => undefined)
    Object.assign(window.api.compute, {
      getComputePythonRuntime: vi.fn(async () => ({
        selection: { kind: 'managed' },
        revision: 0,
        candidates: []
      })),
      cancelAccountConnection: vi.fn(async () => ({
        provider: 'hugging-face',
        state: 'connected',
        source: 'local'
      })),
      accountStatus: vi.fn(async (provider: string) => ({ provider, state: 'connected' })),
      useLocalAccount: signIn,
      createHostedTarget: create,
      updateTarget: update,
      listHostedTargets: vi.fn(async () => (create.mock.calls.length ? [saved] : []))
    })
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => navButton('Compute')!.click())
    await click('Add Hugging Face Jobs target')
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull()
    await click('Use local sign-in')
    expect(document.querySelector('[aria-label="Back to compute"]')).not.toBeNull()
    const field = (name: string): HTMLInputElement =>
      document.querySelector(`input[name="${name}"]`)!
    const change = (name: string, value: string): void =>
      act(() => {
        fireEvent.change(field(name), { target: { value } })
      })
    expect(field('timeoutSeconds').value).toBe('14400')
    for (const [name, value] of Object.entries(config)) change(name, String(value))
    await click('Save')
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull()
    await click('Use local sign-in')
    expect(signIn).toHaveBeenCalledWith(
      'hugging-face',
      expect.objectContaining({ operationId: expect.any(String), revision: 0 })
    )
    expect(field('bucket').value).toBe(config.bucket)
    await click('Save')
    expect(create).toHaveBeenLastCalledWith(config)
    await click('Edit CPU workspace')
    expect(field('bucket').value).toBe('lab/private')
    change('bucket', 'lab/discard')
    await click('Cancel')
    expect(document.querySelector('[data-testid="skill-discard-confirmation"]')).not.toBeNull()
    await click('Discard changes')
    expect(update).not.toHaveBeenCalled()
    await click('Edit CPU workspace')
    expect(field('bucket').value).toBe('lab/private')
    change('flavor', 't4-small')
    await click('Save')
    expect(update).toHaveBeenCalledExactlyOnceWith(saved.providerId, {
      ...config,
      flavor: 't4-small'
    })
    expect(document.querySelector('input[name="flavor"]')).toBeNull()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  })
  it('protects Compute drafts through panel, breadcrumb, back and close', async () => {
    window.api.compute.passwordCapability = vi.fn().mockResolvedValue({ available: true })
    const onClose = vi.fn()
    await act(async () => root.render(<SettingsPage open onClose={onClose} />))
    await act(async () => navButton('Compute')!.click())
    await click('Add SSH host')
    const selector = '#compute-alias'
    const field = (): HTMLInputElement => document.querySelector(selector)!
    act(() => fireEvent.change(field(), { target: { value: 'Draft research connection' } }))
    const leaveButtons = [
      navButton('General')!,
      document.querySelector<HTMLButtonElement>('[aria-label="Back to compute"]')!,
      document.querySelector<HTMLButtonElement>('[aria-label="Back"]')!,
      document.querySelector<HTMLButtonElement>('[aria-label="Close settings"]')!
    ]
    for (const leave of leaveButtons) {
      expect(leave).not.toBeNull()
      await act(async () => leave.click())
      expect(document.querySelector('[data-testid="skill-discard-confirmation"]')).not.toBeNull()
      expect(onClose).not.toHaveBeenCalled()
      await click('Keep editing')
      expect(field().value).toBe('Draft research connection')
    }
    await act(async () => navButton('General')!.click())
    await click('Discard changes')
    expect(navButton('General')?.getAttribute('aria-current')).toBe('page')
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Back"]')!.click())
    expect(field().value).toBe('')
  })
})

describe('Resource editor leave protection', () => {
  it('protects Memory category drafts through panel navigation', async () => {
    await act(async () => root.render(<SettingsPage open onClose={vi.fn()} />))
    await act(async () => navButton('Memory')!.click())
    const newCategory = await waitFor(() =>
      [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent?.trim() === 'New category'
      )
    )
    await act(async () => newCategory!.click())
    const name = document.querySelector<HTMLInputElement>('input[name="memory-category-name"]')!
    const guidance = document.querySelector<HTMLTextAreaElement>(
      'textarea[name="memory-category-guidance"]'
    )!
    fireEvent.change(name, { target: { value: 'Unsaved category' } })
    fireEvent.change(guidance, { target: { value: 'Unsaved guidance' } })

    await act(async () => navButton('General')!.click())
    expect(document.querySelector('[data-testid="skill-discard-confirmation"]')).not.toBeNull()
    expect(document.body.textContent).toContain('Your changes have not been saved.')
    expect(name.value).toBe('Unsaved category')

    const keepEditing = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.trim() === 'Keep editing'
    )!
    await act(async () => keepEditing.click())
    expect(document.querySelector('[data-testid="skill-discard-confirmation"]')).toBeNull()
    expect(name.value).toBe('Unsaved category')
    expect(guidance.value).toBe('Unsaved guidance')

    await act(async () => navButton('General')!.click())
    const discard = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.trim() === 'Discard changes'
    )!
    await act(async () => discard.click())
    await waitFor(() => expect(navButton('General')?.getAttribute('aria-current')).toBe('page'))
    expect(document.querySelector('input[name="memory-category-name"]')).toBeNull()
  })

  it('resets discarded Memory drafts when Settings closes and reopens', async () => {
    const onClose = vi.fn()
    await act(async () => root.render(<SettingsPage open onClose={onClose} />))
    await act(async () => navButton('Memory')!.click())
    const newCategory = await waitFor(() =>
      [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent?.trim() === 'New category'
      )
    )
    await act(async () => newCategory!.click())
    const name = document.querySelector<HTMLInputElement>('input[name="memory-category-name"]')!
    const guidance = document.querySelector<HTMLTextAreaElement>(
      'textarea[name="memory-category-guidance"]'
    )!
    fireEvent.change(name, { target: { value: 'Discard on close' } })
    fireEvent.change(guidance, { target: { value: 'Discard this too' } })

    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="Close settings"]')!.click()
    )
    const discard = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.trim() === 'Discard changes'
    )!
    await act(async () => discard.click())
    expect(onClose).toHaveBeenCalledOnce()

    await act(async () => root.render(<SettingsPage open={false} onClose={onClose} />))
    await act(async () => root.render(<SettingsPage open onClose={onClose} />))
    await waitFor(() =>
      expect(document.querySelector('input[name="memory-category-name"]')).not.toBeNull()
    )
    expect(
      document.querySelector<HTMLInputElement>('input[name="memory-category-name"]')?.value
    ).toBe('')
    expect(
      document.querySelector<HTMLTextAreaElement>('textarea[name="memory-category-guidance"]')
        ?.value
    ).toBe('')
  })

  it.each(['back', 'forward', 'search', 'close'] as const)(
    'protects Memory category drafts through %s navigation',
    async (route) => {
      const onClose = vi.fn()
      await act(async () => root.render(<SettingsPage open onClose={onClose} />))
      await act(async () => navButton('Memory')!.click())
      const newCategory = await waitFor(() =>
        [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
          (button) => button.textContent?.trim() === 'New category'
        )
      )
      await act(async () => newCategory!.click())
      if (route === 'forward') {
        await act(async () => navButton('General')!.click())
        await act(async () =>
          document.querySelector<HTMLButtonElement>('[aria-label="Back"]')!.click()
        )
      }
      const name = document.querySelector<HTMLInputElement>('input[name="memory-category-name"]')!
      fireEvent.change(name, { target: { value: `Draft through ${route}` } })

      await act(async () => {
        if (route === 'back' || route === 'forward') {
          document
            .querySelector<HTMLButtonElement>(
              `[aria-label="${route === 'back' ? 'Back' : 'Forward'}"]`
            )!
            .click()
        } else if (route === 'close') {
          document.querySelector<HTMLButtonElement>('[aria-label="Close settings"]')!.click()
        } else {
          fireEvent.change(
            document.querySelector<HTMLInputElement>('[aria-label="Search settings"]')!,
            {
              target: { value: 'language' }
            }
          )
          fireEvent.keyDown(
            document.querySelector<HTMLInputElement>('[aria-label="Search settings"]')!,
            {
              key: 'Enter'
            }
          )
        }
      })
      expect(document.querySelector('[data-testid="skill-discard-confirmation"]')).not.toBeNull()
      expect(onClose).not.toHaveBeenCalled()
      expect(name.value).toBe(`Draft through ${route}`)

      const keepEditing = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent?.trim() === 'Keep editing'
      )!
      await act(async () => keepEditing.click())
      expect(name.value).toBe(`Draft through ${route}`)
    }
  )

  it.each(['resolve', 'reject'] as const)(
    'settles a leave request made during a Memory save (%s)',
    async (outcome) => {
      let finish!: (value: string) => void
      let fail!: (error: Error) => void
      const createCategory = vi.fn(
        () =>
          new Promise<string>((resolve, reject) => {
            finish = resolve
            fail = reject
          })
      )
      useMemoryStore.setState({ createCategory })
      const onClose = vi.fn()
      await act(async () => root.render(<SettingsPage open onClose={onClose} />))
      await act(async () => navButton('Memory')!.click())
      const newCategory = await waitFor(() =>
        [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
          (button) => button.textContent?.trim() === 'New category'
        )
      )
      await act(async () => newCategory!.click())
      const name = document.querySelector<HTMLInputElement>('input[name="memory-category-name"]')!
      fireEvent.change(name, { target: { value: 'Save before leaving' } })
      fireEvent.change(
        document.querySelector<HTMLTextAreaElement>('textarea[name="memory-category-guidance"]')!,
        { target: { value: 'Keep this guidance while saving' } }
      )
      await act(async () => name.closest('form')!.requestSubmit())
      await act(async () =>
        document.querySelector<HTMLButtonElement>('[aria-label="Close settings"]')!.click()
      )
      expect(document.querySelector('[data-testid="skill-discard-confirmation"]')).not.toBeNull()
      expect(onClose).not.toHaveBeenCalled()

      await act(async () => {
        if (outcome === 'resolve') finish('category-saved')
        else fail(new Error('Memory save failed'))
      })
      if (outcome === 'resolve') {
        expect(document.querySelector('[data-testid="skill-discard-confirmation"]')).toBeNull()
        expect(document.querySelector('input[name="memory-category-name"]')).toBeNull()
      } else {
        expect(document.querySelector('[data-testid="skill-discard-confirmation"]')).not.toBeNull()
        const keepEditing = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
          (button) => button.textContent?.trim() === 'Keep editing'
        )!
        await act(async () => keepEditing.click())
        expect(name.value).toBe('Save before leaving')
        expect(document.body.textContent).toContain('Memory could not be updated.')
      }
      expect(onClose).not.toHaveBeenCalled()
    }
  )
})
