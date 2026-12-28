import { createContext, useCallback, useContext } from 'react'
import { useSettingsStore } from '@/stores/settings-store'
import { buildTeamConnectionKey } from '../../../../../shared/team-cases'
import type {
  TeamSkillLocal,
  TeamSkillsRequest,
  TeamSkillsResponse,
  TeamSkillsResult
} from '../../../../../shared/team-skills'

type TeamSkillContextValue = {
  local?: Record<string, TeamSkillLocal>
  updateCount?: number
  openShare?: (id: string) => void
  marketIntent?: { key: number; skillId?: string }
  openTeamMarket?: (skillId?: string) => boolean
  clearMarketIntent?: () => void
  refresh?: () => void
  revision?: number
}
export const TeamSkillContext = createContext<TeamSkillContextValue>({})
export function useTeamSkillContext(): TeamSkillContextValue {
  return useContext(TeamSkillContext)
}

type InvokeTeamSkill = <Action extends TeamSkillsRequest['action']>(
  request: Extract<TeamSkillsRequest, { action: Action }>
) => Promise<TeamSkillsResult<TeamSkillsResponse[Action]>>

export function useTeamSkillConnection(): string | undefined {
  const team = useSettingsStore((state) => state.team)
  if (
    team?.state === 'authenticated' &&
    team.accountId &&
    team.orgId &&
    team.serverUrl &&
    typeof window.api?.settings?.organizationSkill === 'function'
  )
    return buildTeamConnectionKey(team)
  return undefined
}

export function useTeamSkillApi(): InvokeTeamSkill {
  const connection = useTeamSkillConnection()
  return useCallback(
    <Action extends TeamSkillsRequest['action']>(
      request: Extract<TeamSkillsRequest, { action: Action }>
    ): Promise<TeamSkillsResult<TeamSkillsResponse[Action]>> => {
      const invoke = window.api?.settings?.organizationSkill
      if (!connection || !invoke) return Promise.resolve({ ok: false, error: 'unavailable' })
      return invoke(request, connection) as Promise<TeamSkillsResult<TeamSkillsResponse[Action]>>
    },
    [connection]
  )
}
