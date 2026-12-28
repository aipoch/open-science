import { randomUUID } from 'node:crypto'

import {
  TEAM_PROVIDER_TYPE,
  isTeamDeploymentUrl,
  joinTeamBaseUrl,
  teamAvailableModels,
  teamModelIdFromBootstrap,
  type TeamBootstrap,
  type TeamModelCapabilities
} from '../../shared/team'
import { TEAM_PROVIDER_ID, teamProviderIdentity } from '../../shared/settings-runtime'
import { TEAM_RESOURCE_LIMITS } from './team-resource-limits'
import type { StoredProvider } from './types'

// Pure helpers for the single `builtin-lab` provider record. The record is derived entirely from
// GET /api/me/bootstrap: models are namespaced for the renderer, while the wire model id is the raw
// public id the gateway expects.

export const buildTeamProviderRecord = (
  serverUrl: string,
  bootstrap: TeamBootstrap
): StoredProvider => {
  if (
    bootstrap.model_base_url?.trim() &&
    /^https?:\/\//iu.test(bootstrap.model_base_url.trim()) &&
    !isTeamDeploymentUrl(serverUrl, bootstrap.model_base_url.trim())
  ) {
    throw new Error('team model_base_url must stay on the configured deployment.')
  }
  const models = teamAvailableModels(bootstrap.models)
    .slice(0, TEAM_RESOURCE_LIMITS.maxModels)
    .map((model) => ({ ...model, id: teamModelIdFromBootstrap(model.id) }))
  const fetchedModels = models.map(({ id }) => id)
  const defaultModel = models.find(
    (model) =>
      model.id === teamModelIdFromBootstrap(bootstrap.default_model_id ?? '') &&
      model.endpoints.length > 0
  )?.id
  const modelProtocols = Object.fromEntries(models.map(({ id, endpoints }) => [id, endpoints]))
  const modelCapabilities: Record<string, TeamModelCapabilities> = Object.fromEntries(
    models.flatMap((model) => (model.capabilities ? [[model.id, model.capabilities] as const] : []))
  )
  const modelStreaming: Record<string, boolean> = Object.fromEntries(
    models.flatMap((model) =>
      model.streaming !== undefined ? [[model.id, model.streaming] as const] : []
    )
  )
  return {
    ...teamProviderIdentity(),
    type: TEAM_PROVIDER_TYPE,
    baseUrl: joinTeamBaseUrl(serverUrl, bootstrap.model_base_url),
    teamServerUrl: serverUrl.replace(/\/+$/u, ''),
    teamCatalogToken: randomUUID(),
    apiEndpoints: [...new Set(models.flatMap(({ endpoints }) => endpoints))],
    fetchedModels,
    ...(defaultModel ? { model: defaultModel } : {}),
    ...(Object.keys(modelProtocols).length > 0 ? { modelProtocols } : {}),
    ...(Object.keys(modelCapabilities).length > 0 ? { modelCapabilities } : {}),
    ...(Object.keys(modelStreaming).length > 0 ? { modelStreaming } : {})
  }
}

export const isTeamProviderRecordCurrent = (provider: StoredProvider, serverUrl: string): boolean =>
  provider.id === TEAM_PROVIDER_ID &&
  provider.type === TEAM_PROVIDER_TYPE &&
  provider.baseUrl !== undefined &&
  provider.baseUrl.startsWith(serverUrl.replace(/\/+$/u, ''))
