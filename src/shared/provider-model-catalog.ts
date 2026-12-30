import {
  configuredProviderConnectionKind,
  resolveConfiguredProviderCatalog,
  type CloudflareGateway,
  type ManualProviderConnection,
  getOfficialVendor,
  getOfficialModel,
  resolveVendorBaseUrl,
  resolveVendorModelCatalog,
  resolveVendorChatCompletionsBaseUrl,
  resolveVendorResponsesBaseUrl,
  resolveVendorModelApiEndpoints,
  isVendorModelMultimodal,
  getVendorModelReasoningCapability,
  type ModelProtocol,
  type OfficialVendorId,
  type CatalogModel,
  type CatalogSnapshot
} from '@aipoch/providers'
import {
  DEFAULT_OFFICIAL_MODEL_CONTEXT_WINDOW,
  getOfficialVendorModelIds
} from './provider-model-policy'
import { kiloModelSupportsAnonymousAccess } from './provider-url-policy'
import type { ProviderModel } from './configured-provider-model'
import { resolveReasoningEffortProfile } from './reasoning-effort'

export const KILO_FREE_MODEL_ID = 'kilo-auto/free'

// The Anthropic Models API reports input and output caps separately from the full context window.
const ANTHROPIC_DISCOVERED_CONTEXT_WINDOWS = new Map([
  ['claude-sonnet-4-6', 1_000_000],
  ['claude-opus-4-6', 1_000_000],
  ['claude-opus-4-7', 1_000_000]
])

export type OfficialCatalogSource = {
  vendorId?: OfficialVendorId
  hasKey?: boolean
  needsKey?: boolean
  keyRef?: string
  region?: string
  cloudflare?: CloudflareGateway
  manualConnection?: ManualProviderConnection
  model?: string
  contextWindow?: number
  fetchedModels?: readonly string[]
  // ProviderView already contains the region and legacy discovery policy applied by main.
  models?: readonly string[]
  modelCatalog?: CatalogSnapshot
  manualModels?: readonly ProviderModel[]
}

export const usesBundledModelCatalog = (vendorId: OfficialVendorId | undefined): boolean =>
  vendorId === 'openrouter' || vendorId === 'requesty'

// Disk snapshots may be edited independently of discovery. Only a vendor that publishes routes
// can supply a new path, and it must still belong to the registered discovery origin.
function resolveSnapshotRoutes(
  cached: CatalogModel['routes'],
  bundled: NonNullable<CatalogModel['routes']>,
  discoveryOrigin: string | undefined
): NonNullable<CatalogModel['routes']> {
  if (!cached) return bundled
  const routes: NonNullable<CatalogModel['routes']> = {}
  for (const protocol of ['messages', 'responses', 'chat-completions'] as const) {
    const base = cached[protocol]
    if (!base) continue
    if (base === bundled[protocol]) {
      routes[protocol] = base
    } else if (discoveryOrigin) {
      const url = URL.parse(base)
      if (
        url?.origin === discoveryOrigin &&
        (url.protocol === 'https:' || url.protocol === 'http:') &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      )
        routes[protocol] = url.href.replace(/\/$/, '')
    }
  }
  return routes
}

/** Membership comes from the configured list or latest complete snapshot. */
export function resolveOfficialModelCatalog(source: OfficialCatalogSource): CatalogModel[] {
  const { vendorId, region, modelCatalog } = source
  if (!vendorId) return []
  if (configuredProviderConnectionKind(vendorId)) {
    const models =
      source.manualModels && new Map(source.manualModels.map((model) => [model.id, model]))
    return resolveConfiguredProviderCatalog(
      vendorId,
      source,
      source.model,
      models && [...models.keys()]
    ).map(({ id, routes, publishedContextWindow, defaultContextWindow }) => {
      const configured = models?.get(id)
      if (configured) {
        const effort = resolveReasoningEffortProfile(
          configured.reasoningEffortPreset ?? 'unsupported'
        )
        return {
          id,
          name: configured.displayName,
          contextWindow: configured.contextWindow ?? publishedContextWindow,
          reasoningEffort: effort.supported
            ? { supported: true, values: [...new Set(effort.slots)] }
            : { supported: false },
          routes
        }
      }
      return {
        id,
        contextWindow:
          publishedContextWindow ??
          (id === source.model ? source.contextWindow : undefined) ??
          defaultContextWindow,
        routes
      }
    })
  }
  const vendor = getOfficialVendor(vendorId)
  if (!vendor) return []
  const keylessKilo =
    vendorId === 'kilo' && (source.needsKey || !(source.hasKey ?? Boolean(source.keyRef)))
  const curated = usesBundledModelCatalog(vendorId)
  const discovery =
    modelCatalog && !curated ? resolveVendorModelCatalog(vendorId, region) : undefined
  const discoveryOrigin = discovery?.options.routes ? URL.parse(discovery.url)?.origin : undefined
  const live = new Map(
    (curated ? undefined : modelCatalog)?.models.map((model) => [model.id, model])
  )
  const ids = curated
    ? vendor.models.map((model) => model.id)
    : modelCatalog
      ? [...live.keys()]
      : [...(source.models ?? getOfficialVendorModelIds(vendorId, region, source.fetchedModels))]
  // Keep Kilo’s free auto-routing model first after a catalog refresh.
  if (vendorId === 'kilo') {
    const freeRoute = ids.indexOf(KILO_FREE_MODEL_ID)
    if (freeRoute > 0) ids.unshift(...ids.splice(freeRoute, 1))
  }
  if (vendorId === 'deepseek' && modelCatalog) {
    for (const alias of ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']) {
      if (!live.has(alias)) ids.push(alias)
    }
  }
  return ids
    .filter((id) => !/\[1m\]$/i.test(id))
    .filter((id) => !keylessKilo || kiloModelSupportsAnonymousAccess(live.get(id) ?? { id }))
    .map((id) => {
      const bundled = getOfficialModel(vendorId, id)
      const endpoints = resolveVendorModelApiEndpoints(vendorId, id)
      const routes: CatalogModel['routes'] = {}
      for (const endpoint of endpoints) {
        const base =
          endpoint === 'responses'
            ? (resolveVendorResponsesBaseUrl(vendorId, region) ??
              resolveVendorChatCompletionsBaseUrl(vendorId, region) ??
              resolveVendorBaseUrl(vendorId, region))
            : endpoint === 'chat-completions'
              ? (resolveVendorChatCompletionsBaseUrl(vendorId, region) ??
                resolveVendorBaseUrl(vendorId, region))
              : resolveVendorBaseUrl(vendorId, region)
        if (base) routes[endpoint] = base
      }
      const cached = live.get(id)
      const contextWindow =
        cached?.contextWindow ??
        bundled?.contextWindow ??
        (vendorId === 'minimax'
          ? DEFAULT_OFFICIAL_MODEL_CONTEXT_WINDOW
          : vendorId === 'anthropic'
            ? ANTHROPIC_DISCOVERED_CONTEXT_WINDOWS.get(id)
            : undefined)
      const maxOutputTokens = cached?.maxOutputTokens ?? bundled?.maxOutputTokens
      const supportsReasoning = cached?.supportsReasoning ?? bundled?.supportsReasoning
      return {
        ...cached,
        id,
        ...(contextWindow !== undefined && { contextWindow }),
        ...(maxOutputTokens !== undefined && { maxOutputTokens }),
        ...(supportsReasoning !== undefined && { supportsReasoning }),
        supportsImageInput: cached?.supportsImageInput ?? isVendorModelMultimodal(vendorId, id),
        reasoningEffort:
          vendorId === 'minimax' && supportsReasoning === false
            ? { supported: false }
            : (cached?.reasoningEffort ?? getVendorModelReasoningCapability(vendorId, id)),
        routes: resolveSnapshotRoutes(cached?.routes, routes, discoveryOrigin)
      }
    })
}

export function catalogModelApiEndpoints(model: CatalogModel | undefined): ModelProtocol[] {
  return model && isCatalogModelAvailable(model)
    ? (Object.keys(model.routes ?? {}) as ModelProtocol[])
    : []
}

const isoShutdownDate =
  /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?)?$/

function isRetired(lifecycle: string): boolean {
  if (['retired', 'offline', 'shutdown'].includes(lifecycle)) return true
  const match = isoShutdownDate.exec(lifecycle)
  if (!match) return false

  // Interpret dates and unqualified times in UTC on every host reading the snapshot.
  const [, date, time = '00:00', offset = 'Z'] = match
  const day = new Date(date)
  // Date.parse normalizes some invalid days, which must not retire an otherwise usable model.
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date) return false
  return Date.parse(`${date}T${time}${offset}`) <= Date.now()
}

export function isCatalogModelAvailable(model: CatalogModel): boolean {
  return (
    !isRetired(model.lifecycle ?? '') && (!model.routes || Object.keys(model.routes).length > 0)
  )
}

/** Share catalog availability between settings recovery and runtime selection. */
export function availableOfficialModelIds(source: OfficialCatalogSource): string[] {
  return resolveOfficialModelCatalog(source)
    .filter(isCatalogModelAvailable)
    .map(({ id }) => id)
}
