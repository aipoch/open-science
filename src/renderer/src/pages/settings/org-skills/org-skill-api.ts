import { createContext, useCallback, useContext } from 'react'
import { useSettingsStore } from '@/stores/settings-store'
import { buildLabConnectionKey } from '../../../../../shared/org-cases'
import type {
  OrgSkillLocal,
  OrgSkillsRequest,
  OrgSkillsResponse,
  OrgSkillsResult
} from '../../../../../shared/org-skills'

type OrgSkillContextValue = {
  local?: Record<string, OrgSkillLocal>
  updateCount?: number
  openShare?: (id: string) => void
  marketIntent?: { key: number; skillId?: string }
  openOrganizationMarket?: (skillId?: string) => void
  clearMarketIntent?: () => void
  refresh?: () => void
  revision?: number
}
export const OrgSkillContext = createContext<OrgSkillContextValue>({})
export function useOrgSkillContext(): OrgSkillContextValue {
  return useContext(OrgSkillContext)
}

type InvokeOrgSkill = <Action extends OrgSkillsRequest['action']>(
  request: Extract<OrgSkillsRequest, { action: Action }>
) => Promise<OrgSkillsResult<OrgSkillsResponse[Action]>>

export function useOrgSkillConnection(): string | undefined {
  const lab = useSettingsStore((state) => state.lab)
  if (
    lab?.state === 'authenticated' &&
    lab.accountId &&
    lab.orgId &&
    lab.serverUrl &&
    typeof window.api?.settings?.organizationSkill === 'function'
  )
    return buildLabConnectionKey(lab)
  return undefined
}

export function useOrgSkillApi(): InvokeOrgSkill {
  const connection = useOrgSkillConnection()
  return useCallback(
    <Action extends OrgSkillsRequest['action']>(
      request: Extract<OrgSkillsRequest, { action: Action }>
    ): Promise<OrgSkillsResult<OrgSkillsResponse[Action]>> => {
      const invoke = window.api?.settings?.organizationSkill
      if (!connection || !invoke) return Promise.resolve({ ok: false, error: 'unavailable' })
      return invoke(request, connection) as Promise<OrgSkillsResult<OrgSkillsResponse[Action]>>
    },
    [connection]
  )
}
