import { isReservedSkillName } from '@aipoch/skills'
import { TeamApiError, normalizeTeamServerUrl } from '../../shared/team'
import type { TeamSkillChangeItem } from '../../shared/team-notifications'
import {
  isNewerTeamSkillVersion,
  teamSkillReceiptSchema,
  teamSkillResponses,
  type TeamSkillLookup,
  type TeamSkillReceipt
} from '../../shared/team-skills'
import type { SkillCatalogModule } from '../skills/catalog'
import { readSkillSource, sameTeamSkillSource } from '../team-skills/package'
import { lookupTeamSkills } from '../team-skills/service'
import type { TeamAccountOwner } from './team-account-owner'

export type MatchedLocalTeamSkill = Readonly<{
  localSkillId: string
  skillName: string
  displayName: string
  receipt: TeamSkillReceipt
}>

export const buildSkillDedupeKey = (
  kind: 'update' | 'removed',
  skillId: string,
  latestVersion?: string
): string => `${kind}:${skillId}:${latestVersion ?? 'removed'}`

export const readMatchedLocalTeamSkills = async (
  skills: Pick<SkillCatalogModule, 'organizationLocalSkills'>,
  serverUrl: string,
  orgId: string
): Promise<MatchedLocalTeamSkill[]> => {
  const expectedServer = normalizeTeamServerUrl(serverUrl)
  const entries = await skills.organizationLocalSkills()
  const bySkillId = new Map<string, MatchedLocalTeamSkill>()
  for (const entry of entries) {
    if (
      !entry.available ||
      entry.skill.source === 'featured' ||
      isReservedSkillName(entry.skill.name)
    ) {
      continue
    }
    const marker = await readSkillSource(entry.skill)
    if (marker.marketplace !== undefined) continue
    const parsed = teamSkillReceiptSchema.safeParse(marker.lab)
    if (!parsed.success) continue
    const receipt = parsed.data
    if (
      receipt.id !== entry.skill.name.toLowerCase() ||
      !sameTeamSkillSource(receipt, {
        serverUrl: expectedServer,
        orgId,
        skillId: receipt.skillId
      })
    ) {
      continue
    }
    const candidate: MatchedLocalTeamSkill = {
      localSkillId: entry.skill.id,
      skillName: entry.skill.name,
      displayName: entry.skill.displayName || entry.skill.name,
      receipt
    }
    const existing = bySkillId.get(receipt.skillId)
    if (!existing || isNewerTeamSkillVersion(receipt.version, existing.receipt.version)) {
      bySkillId.set(receipt.skillId, candidate)
    }
  }
  return [...bySkillId.values()]
}

export const resolveTeamSkillChanges = async (
  team: Pick<TeamAccountOwner, 'teamSkill'>,
  matched: readonly MatchedLocalTeamSkill[],
  signal: AbortSignal,
  lookupBatch?: (ids: string[]) => Promise<Record<string, unknown>>
): Promise<TeamSkillChangeItem[]> => {
  // No matching local team receipts -> empty result, never call POST /api/skills/lookup.
  if (matched.length === 0) return []

  const ids = matched.map((entry) => entry.receipt.skillId)
  const remoteMap: Map<string, TeamSkillLookup> = await lookupTeamSkills(ids, async (batch) => {
    const raw = lookupBatch
      ? await lookupBatch(batch)
      : await team.teamSkill({ kind: 'lookup', ids: batch }, signal)
    const parsed = teamSkillResponses.lookup.safeParse(raw)
    if (!parsed.success) {
      throw new TeamApiError('invalid-response', 'The team skill lookup response is invalid.')
    }
    return parsed.data.items
  })

  const changes: TeamSkillChangeItem[] = []
  const seenSkillIds = new Set<string>()
  for (const entry of matched) {
    if (seenSkillIds.has(entry.receipt.skillId)) continue
    seenSkillIds.add(entry.receipt.skillId)
    const remote = remoteMap.get(entry.receipt.skillId)
    if (!remote) {
      changes.push({
        kind: 'removed',
        dedupeKey: buildSkillDedupeKey('removed', entry.receipt.skillId),
        skillId: entry.receipt.skillId,
        localSkillId: entry.localSkillId,
        skillName: entry.skillName,
        displayName: entry.displayName,
        installedVersion: entry.receipt.version
      })
    } else if (isNewerTeamSkillVersion(remote.version, entry.receipt.version)) {
      changes.push({
        kind: 'update',
        dedupeKey: buildSkillDedupeKey('update', entry.receipt.skillId, remote.version),
        skillId: entry.receipt.skillId,
        localSkillId: entry.localSkillId,
        skillName: remote.skill_name || entry.skillName,
        displayName: remote.display_name || entry.displayName,
        installedVersion: entry.receipt.version,
        latestVersion: remote.version,
        changelog: remote.changelog || undefined,
        updatedAt: remote.updated_at || undefined
      })
    }
  }
  return changes
}
