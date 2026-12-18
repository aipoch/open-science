import { UserSkillRepository as Repository, type BundledSkill } from '@aipoch/skills'
import type { SkillReleaseUpdateGuard } from '@aipoch/skills/document'
import type { AnyMarketplacePackage } from './package'
import type { SkillReleasePolicy } from '@aipoch/skills/sources'
import {
  OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID,
  skillMarketplaceStableVersionPattern,
  type SkillMarketplaceEntry
} from '../../shared/skill-marketplace'
import {
  marketplaceContentDigest,
  marketplaceReceiptSchema,
  subscribedMarketplaceReceiptSchema
} from './package'
import { sha256 } from './protocol'

function compareStableMarketplaceVersions(offered: string, installed: string): boolean {
  if (
    !skillMarketplaceStableVersionPattern.test(offered) ||
    !skillMarketplaceStableVersionPattern.test(installed)
  ) {
    return false
  }
  const left = offered.split('+')[0].split('.').map(BigInt)
  const right = installed.split('+')[0].split('.').map(BigInt)
  const different = left.findIndex((value, index) => value !== right[index])
  return different >= 0 && left[different] > right[different]
}

// The historical receipt namespace and wire digest belong to this source, not the Skill repository.
export const marketplaceReleasePolicy: SkillReleasePolicy = {
  metadataKey: 'marketplace',
  parseRelease: (value) =>
    marketplaceReceiptSchema.omit({ installedContentSha256: true }).parse(value),
  parseReceipt: (value) => marketplaceReceiptSchema.parse(value),
  contentDigest: marketplaceContentDigest,
  isNewerVersion: compareStableMarketplaceVersions,
  diffLabel: 'Marketplace'
}

export function subscribedSourceReleasePolicy(
  sourceId: string,
  remoteId: string,
  diffLabel = 'Marketplace'
): SkillReleasePolicy {
  const metadataKey = `ms_${sha256(Buffer.from(`${sourceId}\0${remoteId}`)).slice(0, 16)}`
  return {
    metadataKey,
    parseRelease: (value) =>
      subscribedMarketplaceReceiptSchema.omit({ installedContentSha256: true }).parse(value),
    parseReceipt: (value) => subscribedMarketplaceReceiptSchema.parse(value),
    contentDigest: marketplaceContentDigest,
    isNewerVersion: (offered, installed) => {
      if (
        skillMarketplaceStableVersionPattern.test(offered) &&
        skillMarketplaceStableVersionPattern.test(installed)
      ) {
        return compareStableMarketplaceVersions(offered, installed)
      }
      return Boolean(offered && installed && offered !== installed && offered !== 'latest')
    },
    diffLabel
  }
}

export function policyForSkillMarketplaceEntry(
  entry: Pick<SkillMarketplaceEntry, 'sourceId' | 'id' | 'remoteId' | 'sourceName'>
): SkillReleasePolicy {
  if (!entry.sourceId || entry.sourceId === OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID) {
    return marketplaceReleasePolicy
  }
  return subscribedSourceReleasePolicy(
    entry.sourceId,
    entry.remoteId ?? entry.id,
    entry.sourceName ?? 'Marketplace'
  )
}

/** Adapts the official and subscribed marketplace sources to the repository without adding a filesystem writer. */
export class MarketplaceSkillRepository extends Repository {
  marketplaceInstallation(
    id: string,
    version: string,
    reservedNames: readonly string[],
    localSkills?: readonly BundledSkill[],
    policy: SkillReleasePolicy = marketplaceReleasePolicy
  ): ReturnType<Repository['releaseInstallation']> {
    return this.releaseInstallation(policy, id, version, reservedNames, localSkills)
  }
  installMarketplace(
    pkg: AnyMarketplacePackage,
    expectedVersion: string | null,
    reservedNames: readonly string[],
    updateToken?: string,
    impact?: SkillReleaseUpdateGuard,
    withImpactLock?: <T>(operation: () => Promise<T>) => Promise<T>,
    policy?: SkillReleasePolicy
  ): ReturnType<Repository['installRelease']> {
    const resolvedPolicy =
      policy ?? ('policy' in pkg && pkg.policy ? pkg.policy : marketplaceReleasePolicy)
    return this.installRelease(
      resolvedPolicy,
      pkg,
      expectedVersion,
      reservedNames,
      updateToken,
      impact,
      withImpactLock
    )
  }
  previewMarketplaceUpdate(
    pkg: AnyMarketplacePackage,
    reservedNames: readonly string[],
    impact?: SkillReleaseUpdateGuard,
    policy?: SkillReleasePolicy
  ): ReturnType<Repository['previewReleaseUpdate']> {
    const resolvedPolicy =
      policy ?? ('policy' in pkg && pkg.policy ? pkg.policy : marketplaceReleasePolicy)
    return this.previewReleaseUpdate(resolvedPolicy, pkg, reservedNames, impact)
  }
}
