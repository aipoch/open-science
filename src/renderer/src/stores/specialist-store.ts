import {
  canImportSpecialistPackage,
  chooseSpecialistZip,
  uploadSpecialistZip
} from '../lib/specialist-package-upload'
import { create, type StoreApi } from 'zustand'
import type { SpecialistListItem, SpecialistView } from '../../../shared/specialist'
import type {
  SpecialistDocumentIntegrity,
  CreateSpecialistInput,
  UpdateSpecialistInput,
  ConnectorToolRule
} from '@aipoch/specialists'
import type {
  SpecialistPackageCandidatePreview,
  SpecialistPackageInstallResult,
  SpecialistExportPreview,
  SpecialistDeletePreview,
  SpecialistDeleteResult,
  SpecialistPackageInstallRequest
} from '@aipoch/specialists'
import { saveBrowserExport } from '@/lib/save-browser-export'
import type { SpecialistExportSaveResult } from '../../../shared/specialist'
import type {
  MarketplaceDownloadProgress,
  MarketplaceInstallPreview
} from '../../../shared/specialist-marketplace'

// Draft key for the create-specialist form; edit drafts are keyed by specialist id.
export const CREATE_SPECIALIST_DRAFT_KEY = '__create__'

// One snapshot of the specialist editor's form state, kept while the editor is unmounted so a
// round trip through Settings (e.g. opening a capability's detail page) loses nothing.
export type SpecialistEditorFormDraft = {
  id: string
  name: string
  packageVersion: string
  description: string
  systemPrompt: string
  iconKey: string
  colorKey: string
  capabilityMode: 'full' | 'selected'
  excludedSkillIds: string[]
  selectedSkillIds: string[]
  excludedConnectorIds: string[]
  connectorIds: string[]
  fullConnectorTools: ConnectorToolRule[]
  selectedConnectorTools: ConnectorToolRule[]
  baseRevision: number
}

export type SpecialistEditorDraft = {
  form: SpecialistEditorFormDraft
  initialInput?: CreateSpecialistInput
  idTouched: boolean
  activeCapTab: 'skills' | 'connectors'
}

let packageUploadController: AbortController | undefined

type SpecialistStoreData = {
  packageUploadPercent?: number
  items: SpecialistListItem[]
  isLoaded: boolean
  loadError: string | undefined
  integrity: SpecialistDocumentIntegrity
  packagePreview?: SpecialistPackageCandidatePreview
  exportPreview?: SpecialistExportPreview
  editorDrafts: Record<string, SpecialistEditorDraft>
}

type SpecialistStoreActions = {
  load: (options?: { force?: boolean }) => Promise<void>
  create: (input: CreateSpecialistInput) => Promise<SpecialistView>
  update: (input: UpdateSpecialistInput) => Promise<SpecialistView>
  setEnabled: (id: string, enabled: boolean) => Promise<void>
  previewDelete: (id: string) => Promise<SpecialistDeletePreview>
  delete: (
    id: string,
    expectedRevision: number,
    deleteSkillIds: readonly string[]
  ) => Promise<SpecialistDeleteResult>
  duplicate: (id: string) => Promise<CreateSpecialistInput>
  selectPackage: () => Promise<{ cancelled: true } | SpecialistPackageCandidatePreview>
  installPackage: (
    options?: Omit<SpecialistPackageInstallRequest, 'candidateToken'>
  ) => Promise<SpecialistPackageInstallResult>
  cancelPackage: () => Promise<void>
  previewExport: (
    specialistId: string,
    includedSkillIds?: readonly string[]
  ) => Promise<SpecialistExportPreview>
  exportSpecialist: (
    preview: SpecialistExportPreview,
    includedSkillIds: readonly string[]
  ) => Promise<SpecialistExportSaveResult>
  clearExport: () => void
  saveEditorDraft: (key: string, draft: SpecialistEditorDraft) => void
  clearEditorDraft: (key: string) => void
}

type SpecialistStore = SpecialistStoreData & SpecialistStoreActions

const SAFE_SPECIALIST_LOAD_ERROR = 'Open-Science could not load Specialists. Retry to continue.'
const SPECIALIST_DOCUMENT_READ_ONLY_ERROR =
  'Specialist data must be repaired before changes can be saved.'

let latestCatalogRequest = 0
let latestExportPreviewRequest = 0
let removeCatalogChangedListener: (() => void) | undefined
let catalogLoadRequest: Promise<void> | undefined

const refreshCatalog = async (set: StoreApi<SpecialistStore>['setState']): Promise<void> => {
  const requestId = ++latestCatalogRequest
  set({ loadError: undefined })
  try {
    const snapshot = await window.api.specialist.list()
    if (requestId === latestCatalogRequest) {
      set({
        items: snapshot.items,
        integrity: snapshot.integrity,
        isLoaded: true,
        loadError: undefined
      })
    }
  } catch (error) {
    if (requestId === latestCatalogRequest) {
      console.warn('Specialist catalog loading failed', error)
      set({ loadError: SAFE_SPECIALIST_LOAD_ERROR })
    }
    throw error
  }
}

// Mutation receipts are authoritative even if the broader catalog cannot be enriched.
const applySpecialistReceipt = (
  set: StoreApi<SpecialistStore>['setState'],
  view: SpecialistView
): void => {
  set((state) => {
    const exists = state.items.some((item) => item.kind === 'custom' && item.id === view.id)
    return {
      items: exists
        ? state.items.map((item) =>
            item.kind === 'custom' && item.id === view.id
              ? { ...item, ...view, kind: 'custom' as const }
              : item
          )
        : [{ ...view, kind: 'custom' as const }, ...state.items]
    }
  })
}

const useSpecialistStore = create<SpecialistStore>((set) => ({
  items: [],
  isLoaded: false,
  loadError: undefined,
  integrity: { status: 'ok' },
  packagePreview: undefined,
  exportPreview: undefined,
  editorDrafts: {},

  load: (options) => {
    // Guard: specialist.list is Electron-only and unavailable in the web gateway.
    if (typeof window.api?.specialist?.list !== 'function') {
      latestCatalogRequest += 1
      set({ items: [], integrity: { status: 'ok' }, isLoaded: true, loadError: undefined })
      return Promise.resolve()
    }
    removeCatalogChangedListener ??= window.api.specialist.onCatalogChanged?.(() => {
      void refreshCatalog(set).catch(() => undefined)
    })
    if (!options?.force) {
      if (useSpecialistStore.getState().isLoaded) return Promise.resolve()
      if (catalogLoadRequest) return catalogLoadRequest
    }
    const request = refreshCatalog(set)
    const trackedRequest = request.finally(() => {
      if (catalogLoadRequest === trackedRequest) catalogLoadRequest = undefined
    })
    catalogLoadRequest = trackedRequest
    // Keep ignored startup/event refreshes handled while preserving rejection for
    // callers that await load() before consuming the catalog.
    void trackedRequest.catch(() => undefined)
    return trackedRequest
  },

  create: async (input: CreateSpecialistInput) => {
    if (useSpecialistStore.getState().integrity.status === 'degraded') {
      throw new Error(SPECIALIST_DOCUMENT_READ_ONLY_ERROR)
    }
    const view = await window.api.specialist.create(input)
    applySpecialistReceipt(set, view)
    void refreshCatalog(set).catch(() => undefined)
    return view
  },

  update: async (input: UpdateSpecialistInput) => {
    if (useSpecialistStore.getState().integrity.status === 'degraded') {
      throw new Error(SPECIALIST_DOCUMENT_READ_ONLY_ERROR)
    }
    let view: SpecialistView
    try {
      view = await window.api.specialist.update(input)
    } catch (error) {
      if (error instanceof Error && /revision conflict/i.test(error.message)) {
        // Refresh the precondition, but never replay a stale edit without another user decision.
        await refreshCatalog(set).catch(() => undefined)
      }
      throw error
    }
    applySpecialistReceipt(set, view)
    // Keep derived catalog fields and ordering synchronized without making mutation completion depend
    // on the broader catalog read. Catalog-change events may race this refresh; request IDs ensure
    // only the newest response is applied.
    void refreshCatalog(set).catch(() => undefined)
    return view
  },

  setEnabled: async (id: string, enabled: boolean) => {
    if (useSpecialistStore.getState().integrity.status === 'degraded') {
      throw new Error(SPECIALIST_DOCUMENT_READ_ONLY_ERROR)
    }
    const view = await window.api.specialist.setEnabled({ id, enabled })
    applySpecialistReceipt(set, view)
    void refreshCatalog(set).catch(() => undefined)
  },

  previewDelete: async (id: string) => window.api.specialist.previewDelete({ id }),

  delete: async (id: string, expectedRevision: number, deleteSkillIds: readonly string[]) => {
    if (useSpecialistStore.getState().integrity.status === 'degraded') {
      throw new Error(SPECIALIST_DOCUMENT_READ_ONLY_ERROR)
    }
    const result = await window.api.specialist.delete({ id, expectedRevision, deleteSkillIds })
    if (result.status === 'deleted') {
      set((state) => ({ items: state.items.filter((item) => item.id !== id) }))
      void refreshCatalog(set).catch(() => undefined)
    }
    return result
  },

  duplicate: async (id: string) => window.api.specialist.duplicate({ id }),

  selectPackage: async () => {
    if (!canImportSpecialistPackage()) throw new Error('Specialist ZIP import is unavailable.')
    if (useSpecialistStore.getState().integrity.status === 'degraded') {
      throw new Error(SPECIALIST_DOCUMENT_READ_ONLY_ERROR)
    }
    let ownsSelection = true
    const result =
      typeof window.api.specialist?.selectPackage === 'function'
        ? await window.api.specialist.selectPackage()
        : await (async () => {
            packageUploadController?.abort()
            const controller = new AbortController()
            packageUploadController = controller
            try {
              const file = await chooseSpecialistZip(controller.signal)
              if (!file || controller.signal.aborted) return { cancelled: true as const }
              set({ packageUploadPercent: 0 })
              return await uploadSpecialistZip(file, controller.signal, (progress) => {
                if (controller.signal.aborted || packageUploadController !== controller) return
                set({
                  packageUploadPercent: progress.totalBytes
                    ? Math.round((progress.receivedBytes * 100) / progress.totalBytes)
                    : 100
                })
              })
            } catch (error) {
              if (controller.signal.aborted) return { cancelled: true as const }
              throw error
            } finally {
              ownsSelection = packageUploadController === controller
              if (ownsSelection) {
                packageUploadController = undefined
                set({ packageUploadPercent: undefined })
              }
            }
          })()
    if (ownsSelection) set({ packagePreview: 'cancelled' in result ? undefined : result })
    return result
  },

  installPackage: async (options = {}) => {
    if (useSpecialistStore.getState().integrity.status === 'degraded') {
      throw new Error(SPECIALIST_DOCUMENT_READ_ONLY_ERROR)
    }
    const preview = useSpecialistStore.getState().packagePreview
    if (!preview) return { status: 'failed', code: 'candidate-invalid' }
    const result = await window.api.specialist.installPackage({
      candidateToken: preview.candidateToken,
      ...options
    })
    if (result.status === 'installed') {
      applySpecialistReceipt(set, result.specialist)
      set({ packagePreview: undefined })
      void refreshCatalog(set).catch(() => undefined)
    }
    return result
  },

  cancelPackage: async () => {
    packageUploadController?.abort()
    const preview = useSpecialistStore.getState().packagePreview
    if (preview) {
      await window.api.specialist.cancelPackage({ candidateToken: preview.candidateToken })
    }
    set({ packagePreview: undefined })
  },

  previewExport: async (specialistId: string, includedSkillIds?: readonly string[]) => {
    const requestId = ++latestExportPreviewRequest
    const preview = await window.api.specialist.previewExport({
      specialistId,
      ...(includedSkillIds === undefined ? {} : { includedSkillIds })
    })
    if (requestId === latestExportPreviewRequest) set({ exportPreview: preview })
    return preview
  },

  exportSpecialist: async (
    preview: SpecialistExportPreview,
    includedSkillIds: readonly string[]
  ) => {
    const result = await window.api.specialist.exportSpecialist({
      specialistId: preview.specialistId,
      expectedRevision: preview.expectedRevision,
      includedSkillIds
    })
    if ('saved' in result) return result
    return (await saveBrowserExport(result)) ?? { saved: false }
  },

  clearExport: () => {
    latestExportPreviewRequest += 1
    set({ exportPreview: undefined })
  },

  saveEditorDraft: (key, draft) => {
    set((state) => ({ editorDrafts: { ...state.editorDrafts, [key]: draft } }))
  },

  clearEditorDraft: (key) => {
    set((state) => {
      if (!(key in state.editorDrafts)) return state
      const editorDrafts = { ...state.editorDrafts }
      delete editorDrafts[key]
      return { editorDrafts }
    })
  }
}))

export { useSpecialistStore }

type SpecialistMarketplaceInstallOperation = {
  progressId?: string
  selection?: { skillIds: string[]; connectorIds: string[] }
  error?: string
  errorCode?: Extract<SpecialistPackageInstallResult, { status: 'failed' }>['code']
  recoveryPending?: boolean
  busy: boolean
  progress?: MarketplaceDownloadProgress
  preview?: MarketplaceInstallPreview
  candidateToken?: string
}

type SpecialistMarketplaceInstallState = {
  operations: Record<string, SpecialistMarketplaceInstallOperation>
  setOperation: (
    key: string,
    progressId: string,
    selection?: SpecialistMarketplaceInstallOperation['selection']
  ) => void
  updateOperation: (key: string, patch: Partial<SpecialistMarketplaceInstallOperation>) => void
  reportProgress: (progress: MarketplaceDownloadProgress) => void
  reset: () => void
}

export const useSpecialistMarketplaceInstallStore = create<SpecialistMarketplaceInstallState>(
  (set) => ({
    operations: {},
    setOperation: (key, progressId, selection) =>
      set((state) => ({
        operations: { ...state.operations, [key]: { progressId, selection, busy: true } }
      })),
    updateOperation: (key, patch) =>
      set((state) => ({
        operations: {
          ...state.operations,
          [key]: { ...(state.operations[key] ?? { busy: false }), ...patch }
        }
      })),
    reportProgress: (progress) =>
      set((state) => {
        const key = `marketplace-release:${progress.sourceId}:${progress.specialistId}:${progress.version}`
        const operation = state.operations[key]
        if (!operation?.busy || operation.progressId !== progress.progressId) return state
        return {
          operations: { ...state.operations, [key]: { ...operation, progress } }
        }
      }),
    reset: () => set({ operations: {} })
  })
)

export const resetSpecialistMarketplaceInstallStoreForTests = (): void => {
  useSpecialistMarketplaceInstallStore.getState().reset()
}
