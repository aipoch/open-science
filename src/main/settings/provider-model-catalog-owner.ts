import { createHash, randomUUID } from 'node:crypto'
import { createLogger } from '@aipoch/diagnostics/node'
import {
  isLocalProviderPresetId,
  mergeLocalCatalogModels,
  resolveLocalModelCatalogOptions,
  resolveLocalModelDiscoveryUrl,
  resolveVendorModelCatalog,
  sameProviderCredentialScope,
  type CatalogErrorCode,
  type CatalogSnapshot,
  type CatalogStatus
} from '@aipoch/providers'
import { createProvider } from '@aipoch/providers/client'
import {
  customProviderRequiresKey,
  getCustomProviderBaseUrlError
} from '../../shared/provider-url-policy'
import type {
  ProviderDraft,
  RefreshProviderModelsRequest,
  RefreshProviderModelsResult
} from '../../shared/settings'
import { isXaiSubscriptionProvider } from '../../shared/settings-runtime'
import { netFetchStandard } from '../network-fetch'
import { assertProviderDraftLimits, PROVIDER_RESOURCE_LIMITS } from './provider-resource-limits'
import {
  decodeCatalogParameters,
  decodeModelCatalog,
  providerCatalogState,
  type ProviderCatalogState
} from '../../shared/provider-model-catalog-codec'
import type { ResolvedProvider } from './provider-env'
import type { SettingsRepository } from './repository'
import type { XaiAccessCredential } from './xai-oauth'
import type { StoredProvider } from './types'

const log = createLogger('settings.model-catalog')

const refreshErrorCategory = (
  code: CatalogErrorCode | undefined
): RefreshProviderModelsResult['category'] =>
  code === 'authentication' || code === 'permission' || code === 'missing-key'
    ? 'auth'
    : code === 'network' || code === 'timeout'
      ? 'network'
      : 'unknown'

type DraftCatalog = {
  baseline?: ProviderCatalogState
  fingerprint: string
  expiresAt: number
  catalog: CatalogSnapshot
  catalogStatus: CatalogStatus
}
export class ProviderModelCatalogOwner {
  private readonly drafts = new Map<string, DraftCatalog>()
  private sequence = 0
  private readonly generations = new Map<string, number>()
  constructor(
    private readonly repository: SettingsRepository,
    private readonly resolveProvider: (
      provider: StoredProvider,
      allowInsecureHttp?: boolean
    ) => ResolvedProvider,
    private readonly getXaiAccessCredential: () => Promise<XaiAccessCredential>
  ) {}

  private fingerprint(
    provider: Pick<
      StoredProvider,
      'type' | 'vendorId' | 'region' | 'catalogParameters' | 'localPresetId' | 'baseUrl'
    >,
    key: string | undefined,
    id?: string,
    revision?: number
  ): string {
    return createHash('sha256')
      .update(
        JSON.stringify([
          id,
          revision ?? 0,
          provider.type,
          provider.vendorId,
          provider.region,
          provider.localPresetId,
          provider.type === 'custom' ? provider.baseUrl?.trim() : undefined,
          Object.entries(provider.catalogParameters ?? {}).sort(),
          key ?? ''
        ])
      )
      .digest('hex')
  }

  /** A renderer token grants access only to a main-owned snapshot of the exact refreshed draft. */
  applyDraft(
    token: string | undefined,
    provider: StoredProvider,
    existing: StoredProvider | undefined,
    allowInsecureHttp = false
  ): ProviderCatalogState | undefined {
    if (!token) return
    const result = this.drafts.get(token)
    if (
      !result ||
      result.expiresAt < Date.now() ||
      result.fingerprint !==
        this.fingerprint(
          provider,
          this.resolveProvider(provider, allowInsecureHttp).key,
          existing?.id,
          existing?.configRevision
        )
    ) {
      throw new Error('The provider changed while loading models. Try again.')
    }
    provider.modelCatalog = result.catalog
    provider.modelCatalogStatus = result.catalogStatus
    provider.fetchedModels = result.catalog.models.map((model) => model.id)
    return result.baseline
  }

  private async refreshCustomDraft(
    draft: ProviderDraft,
    stored: StoredProvider | undefined,
    allowInsecureHttp: boolean
  ): Promise<RefreshProviderModelsResult> {
    const baseUrl = draft.baseUrl?.trim()
    if (!baseUrl || getCustomProviderBaseUrlError(baseUrl, { allowInsecureHttp }))
      return { ok: false, category: 'bad-url', code: 'unsupported' }

    const modelsUrl = resolveLocalModelDiscoveryUrl(baseUrl)
    if (!modelsUrl) return { ok: false, category: 'bad-url', code: 'unsupported' }

    const savedKey =
      stored &&
      (draft.localPresetId || stored.baseUrl?.trim() === baseUrl) &&
      sameProviderCredentialScope(stored, { ...draft, baseUrl })
        ? this.resolveProvider(stored, allowInsecureHttp).key
        : undefined
    const key = draft.key?.trim() || savedKey
    if (!key && customProviderRequiresKey(baseUrl))
      return { ok: false, category: 'auth', code: 'missing-key' }

    const localPresetId = isLocalProviderPresetId(draft.localPresetId)
      ? draft.localPresetId
      : undefined
    const catalogOptions = resolveLocalModelCatalogOptions(localPresetId)
    const draftTarget = { type: 'custom' as const, localPresetId, baseUrl }
    const draftFingerprint = this.fingerprint(draftTarget, key, stored?.id, stored?.configRevision)
    const identity = `draft:${draftFingerprint}`
    const generation = ++this.sequence
    this.generations.set(identity, generation)
    const start = Date.now()
    log.info('Refreshing local model catalog', {
      providerId: stored?.id,
      preset: localPresetId,
      draft: true
    })

    const result = await createProvider({
      id: 'custom',
      key,
      fetch: netFetchStandard,
      discovery: {
        url: modelsUrl,
        ...(catalogOptions ? { options: catalogOptions } : {})
      }
    }).listModels({ limits: PROVIDER_RESOURCE_LIMITS, allowInsecureHttp })
    if (this.generations.get(identity) !== generation) {
      log.debug('Discarded superseded local model discovery result', {
        providerId: stored?.id,
        preset: localPresetId
      })
      return { ok: false, category: 'unknown', code: 'stale' }
    }
    this.generations.delete(identity)
    if (stored) {
      const { providers } = await this.repository.getSettings()
      const current = providers.find(({ id }) => id === stored.id)
      const configRevision = stored.configRevision ?? 0
      const currentConfigRevision = current ? (current.configRevision ?? 0) : undefined
      if (currentConfigRevision !== configRevision) {
        log.debug('Discarded stale local model discovery result', {
          providerId: stored.id,
          preset: draft.localPresetId,
          configRevision,
          currentConfigRevision
        })
        return { ok: false, category: 'unknown', code: 'stale' }
      }
    }
    const entries = result.catalog ?? result.models?.map((id) => ({ id }))
    const attemptedAt = Date.now()
    const catalog = result.ok
      ? decodeModelCatalog({ fetchedAt: attemptedAt, models: entries }, catalogOptions?.allowEmpty)
      : undefined
    const code = result.ok && !catalog ? 'invalid-response' : result.code
    const catalogStatus: CatalogStatus = {
      attemptedAt,
      ok: Boolean(catalog),
      code,
      status: result.status
    }
    log.info('Local model discovery completed', {
      providerId: stored?.id,
      preset: draft.localPresetId,
      phase: 'catalog',
      elapsedMs: Date.now() - start,
      ok: catalogStatus.ok,
      code,
      status: result.status,
      count: catalog?.models.length ?? 0
    })
    if (!catalog) {
      const previousDraft = draft.catalogDraftToken
        ? this.drafts.get(draft.catalogDraftToken)
        : undefined
      if (previousDraft && previousDraft.fingerprint === draftFingerprint)
        previousDraft.catalogStatus = catalogStatus
      return {
        ok: false,
        category: refreshErrorCategory(code),
        code,
        message: result.message,
        catalogStatus
      }
    }
    const models = catalog.models.map(({ id }) => id)
    // Generic gateways import selected IDs only. Never persist their candidate snapshot.
    if (!localPresetId) return { ok: true, category: 'ok', models, catalog, catalogStatus }
    for (const [token, value] of this.drafts)
      if (value.expiresAt < Date.now()) this.drafts.delete(token)
    if (this.drafts.size >= 32) this.drafts.delete(this.drafts.keys().next().value!)
    const draftToken = randomUUID()
    const sameSavedTarget =
      stored?.type === 'custom' &&
      stored.localPresetId === localPresetId &&
      stored.baseUrl?.trim() === baseUrl
    this.drafts.set(draftToken, {
      baseline:
        stored &&
        sameSavedTarget &&
        draftFingerprint === this.fingerprint(stored, savedKey, stored.id, stored.configRevision)
          ? providerCatalogState(stored)
          : undefined,
      fingerprint: draftFingerprint,
      expiresAt: Date.now() + 15 * 60_000,
      catalog,
      catalogStatus
    })
    return { ok: true, category: 'ok', models, catalog, catalogStatus, draftToken }
  }

  private async refreshSavedLocal(
    stored: StoredProvider,
    allowInsecureHttp: boolean
  ): Promise<RefreshProviderModelsResult> {
    const baseUrl = stored.baseUrl?.trim()
    if (!baseUrl || getCustomProviderBaseUrlError(baseUrl, { allowInsecureHttp }))
      return { ok: false, category: 'bad-url', code: 'unsupported' }
    const modelsUrl = resolveLocalModelDiscoveryUrl(baseUrl)
    if (!modelsUrl) return { ok: false, category: 'bad-url', code: 'unsupported' }
    const key = this.resolveProvider(stored, allowInsecureHttp).key
    if (!key && customProviderRequiresKey(baseUrl))
      return { ok: false, category: 'auth', code: 'missing-key' }

    const catalogOptions = resolveLocalModelCatalogOptions(stored.localPresetId)
    const identity = `saved:${stored.id}`
    const generation = ++this.sequence
    this.generations.set(identity, generation)
    const start = Date.now()
    log.info('Refreshing local model catalog', {
      providerId: stored.id,
      preset: stored.localPresetId,
      draft: false
    })

    const result = await createProvider({
      id: 'custom',
      key,
      fetch: netFetchStandard,
      discovery: {
        url: modelsUrl,
        ...(catalogOptions ? { options: catalogOptions } : {})
      }
    }).listModels({ limits: PROVIDER_RESOURCE_LIMITS, allowInsecureHttp })
    if (this.generations.get(identity) !== generation) {
      log.debug('Discarded superseded saved local model catalog refresh', {
        providerId: stored.id,
        preset: stored.localPresetId
      })
      return { ok: false, category: 'unknown', code: 'stale' }
    }
    this.generations.delete(identity)

    const entries = result.catalog ?? result.models?.map((id) => ({ id }))
    const attemptedAt = Date.now()
    const catalog = result.ok
      ? decodeModelCatalog({ fetchedAt: attemptedAt, models: entries }, catalogOptions?.allowEmpty)
      : undefined
    const code = result.ok && !catalog ? 'invalid-response' : result.code
    const catalogStatus: CatalogStatus = {
      attemptedAt,
      ok: Boolean(catalog),
      code,
      status: result.status
    }
    log.info('Saved local model catalog refresh completed', {
      providerId: stored.id,
      preset: stored.localPresetId,
      phase: 'catalog',
      elapsedMs: Date.now() - start,
      ok: catalogStatus.ok,
      code,
      status: result.status,
      count: catalog?.models.length ?? 0
    })
    if (!catalog) {
      const applied = await this.repository.updateProviderModelCatalogIfTargetMatches(
        stored,
        undefined,
        { modelCatalogStatus: catalogStatus }
      )
      if (!applied) {
        log.debug('Discarded stale saved local model catalog refresh', {
          providerId: stored.id,
          preset: stored.localPresetId,
          ok: false
        })
        return { ok: false, category: 'unknown', code: 'stale' }
      }
      return {
        ok: false,
        category: refreshErrorCategory(code),
        code,
        message: result.message,
        catalogStatus
      }
    }
    const models = catalog.models.map(({ id }) => id)
    const existingLocalModels = stored.localModels ?? (stored.model ? [{ id: stored.model }] : [])
    const mergedLocalModels = mergeLocalCatalogModels(existingLocalModels, catalog.models, {
      previousCatalog: stored.modelCatalog?.models ?? stored.fetchedModels?.map((id) => ({ id })),
      createModel: ({ id }) => ({ id }),
      limit: PROVIDER_RESOURCE_LIMITS.fetchedModels
    })
    const applied = await this.repository.updateProviderModelCatalogIfTargetMatches(
      stored,
      models,
      {
        modelCatalog: catalog,
        modelCatalogStatus: catalogStatus,
        localModels: mergedLocalModels
      }
    )
    if (!applied) {
      log.debug('Discarded stale saved local model catalog refresh', {
        providerId: stored.id,
        preset: stored.localPresetId,
        ok: true
      })
      return { ok: false, category: 'unknown', code: 'stale' }
    }
    return { ok: true, category: 'ok', models, catalog, catalogStatus }
  }

  async refresh(request: RefreshProviderModelsRequest): Promise<RefreshProviderModelsResult> {
    const start = Date.now()
    const draft = request.draft
    if (draft) {
      try {
        assertProviderDraftLimits(draft)
      } catch {
        return { ok: false, category: 'unknown', code: 'resource-limit' }
      }
    }
    const stored = request.providerId
      ? (await this.repository.getSettings()).providers.find((p) => p.id === request.providerId)
      : undefined
    if (request.providerId && !stored)
      return { ok: false, category: 'unknown', code: 'stale', message: 'Provider not found.' }
    if (
      request.expectedConfigRevision !== undefined &&
      request.expectedConfigRevision !== (stored?.configRevision ?? 0)
    )
      return { ok: false, category: 'unknown', code: 'stale' }
    const allowInsecureHttp = request.allowInsecureHttp === true
    if (draft?.type === 'custom') return this.refreshCustomDraft(draft, stored, allowInsecureHttp)
    if (!draft && stored?.type === 'custom' && isLocalProviderPresetId(stored.localPresetId))
      return this.refreshSavedLocal(stored, allowInsecureHttp)
    if (draft && draft.type !== 'official')
      return { ok: false, category: 'unknown', code: 'unsupported' }
    const target = draft
      ? ({
          ...stored,
          id: stored?.id ?? '',
          name: draft.name ?? '',
          type: draft.type,
          vendorId: draft.vendorId,
          region: draft.region,
          catalogParameters: decodeCatalogParameters(draft.catalogParameters)
        } as StoredProvider)
      : stored
    if (!target) return { ok: false, category: 'unknown', code: 'unsupported' }
    if (draft?.catalogParameters && !target.catalogParameters)
      return { ok: false, category: 'unknown', code: 'missing-parameter' }
    const subscription = isXaiSubscriptionProvider(target.type)
    const providerId =
      target.type === 'official' ? target.vendorId : subscription ? 'xai' : undefined
    if (!providerId || (!subscription && !resolveVendorModelCatalog(providerId, target.region)))
      return { ok: false, category: 'unknown', code: 'unsupported' }
    const sameSavedTarget =
      stored?.type === target.type &&
      stored.vendorId === target.vendorId &&
      stored.region === target.region
    const savedKey = stored && sameSavedTarget ? this.resolveProvider(stored).key : undefined
    let key = draft?.key || savedKey
    let expectedProvider = target
    if (subscription) {
      try {
        const credential = await this.getXaiAccessCredential()
        key = credential.token
        expectedProvider = { ...target, keyRef: credential.keyRef }
      } catch {
        return { ok: false, category: 'auth', code: 'authentication' }
      }
    }
    const draftFingerprint = draft
      ? this.fingerprint(target, key, stored?.id, stored?.configRevision)
      : undefined
    const identity = draftFingerprint ? `draft:${draftFingerprint}` : `saved:${target.id}`
    const generation = ++this.sequence
    this.generations.set(identity, generation)
    log.info('Refreshing model catalog', {
      providerId: request.providerId,
      vendor: providerId,
      region: target.region,
      draft: Boolean(draft)
    })
    const result = await createProvider({
      id: providerId,
      region: target.region,
      fetch: netFetchStandard,
      key,
      discovery: {
        ...(subscription ? { url: 'https://api.x.ai/v1/models' } : {}),
        parameters: target.catalogParameters
      }
    }).listModels({ limits: PROVIDER_RESOURCE_LIMITS })
    if (this.generations.get(identity) !== generation)
      return { ok: false, category: 'unknown', code: 'stale' }
    this.generations.delete(identity)
    const entries = result.catalog ?? result.models?.map((id) => ({ id }))
    const attemptedAt = Date.now()
    const catalog = result.ok
      ? decodeModelCatalog({
          fetchedAt: attemptedAt,
          models: subscription ? entries?.filter(({ id }) => id.startsWith('grok-')) : entries
        })
      : undefined
    const code = result.ok && !catalog ? 'invalid-response' : result.code
    const catalogStatus: CatalogStatus = {
      attemptedAt,
      ok: Boolean(catalog),
      code,
      status: result.status
    }
    log.info('Model catalog refresh completed', {
      vendor: providerId,
      phase: 'catalog',
      elapsedMs: Date.now() - start,
      ok: catalogStatus.ok,
      code,
      status: result.status,
      count: catalog?.models.length ?? 0
    })
    if (!catalog) {
      if (!draft) {
        const applied = await this.repository.updateProviderModelCatalogIfTargetMatches(
          expectedProvider,
          undefined,
          { modelCatalogStatus: catalogStatus }
        )
        if (!applied) return { ok: false, category: 'unknown', code: 'stale' }
      }
      const previousDraft = draft?.catalogDraftToken
        ? this.drafts.get(draft.catalogDraftToken)
        : undefined
      if (previousDraft && previousDraft.fingerprint === draftFingerprint)
        previousDraft.catalogStatus = catalogStatus
      return {
        ok: false,
        category: refreshErrorCategory(code),
        code,
        message: result.message,
        catalogStatus
      }
    }
    const models = catalog.models.map(({ id }) => id)
    if (draftFingerprint) {
      for (const [token, value] of this.drafts)
        if (value.expiresAt < Date.now()) this.drafts.delete(token)
      if (this.drafts.size >= 32) this.drafts.delete(this.drafts.keys().next().value!)
      const draftToken = randomUUID()
      this.drafts.set(draftToken, {
        baseline:
          stored &&
          sameSavedTarget &&
          draftFingerprint === this.fingerprint(stored, savedKey, stored.id, stored.configRevision)
            ? providerCatalogState(stored)
            : undefined,
        fingerprint: draftFingerprint,
        expiresAt: Date.now() + 15 * 60_000,
        catalog,
        catalogStatus
      })
      return { ok: true, category: 'ok', models, catalog, catalogStatus, draftToken }
    }
    const applied = await this.repository.updateProviderModelCatalogIfTargetMatches(
      expectedProvider,
      models,
      { modelCatalog: catalog, modelCatalogStatus: catalogStatus }
    )
    return applied
      ? { ok: true, category: 'ok', models, catalog, catalogStatus }
      : { ok: false, category: 'unknown', code: 'stale' }
  }
}
