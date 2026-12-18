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

const semverLikePattern =
  /^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

function comparePrereleaseIdentifiers(left: string, right: string): number {
  const leftParts = left.split('.')
  const rightParts = right.split('.')
  const count = Math.min(leftParts.length, rightParts.length)
  for (let index = 0; index < count; index += 1) {
    const a = leftParts[index]
    const b = rightParts[index]
    const aNum = /^\d+$/.test(a)
    const bNum = /^\d+$/.test(b)
    if (aNum && bNum) {
      const diff = BigInt(a) - BigInt(b)
      if (diff !== 0n) return diff > 0n ? 1 : -1
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1
    } else if (a !== b) {
      return a < b ? -1 : 1
    }
  }
  return leftParts.length - rightParts.length
}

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

function compareSubscribedVersions(offered: string, installed: string): boolean {
  if (!offered || !installed) return false
  const leftMatch = semverLikePattern.exec(offered)
  const rightMatch = semverLikePattern.exec(installed)
  if (leftMatch && rightMatch) {
    const leftCore = [BigInt(leftMatch[1]), BigInt(leftMatch[2]), BigInt(leftMatch[3])]
    const rightCore = [BigInt(rightMatch[1]), BigInt(rightMatch[2]), BigInt(rightMatch[3])]
    for (let index = 0; index < 3; index += 1) {
      if (leftCore[index] !== rightCore[index]) {
        return leftCore[index] > rightCore[index]
      }
    }
    const leftPre = leftMatch[4]
    const rightPre = rightMatch[4]
    if (!leftPre && !rightPre) return false
    if (leftPre && !rightPre) return false
    if (!leftPre && rightPre) return true
    return comparePrereleaseIdentifiers(leftPre!, rightPre!) > 0
  }
  const normalizedLeft = offered.replace(/^v(?=\d)/i, '')
  const normalizedRight = installed.replace(/^v(?=\d)/i, '')
  return normalizedLeft !== normalizedRight && offered !== 'latest'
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
    isNewerVersion: compareSubscribedVersions,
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
