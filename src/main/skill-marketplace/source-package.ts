import { createHash } from 'node:crypto'
import { z } from 'zod'
import { isReservedSkillName, normalizeSkillName, SAFE_SKILL_NAME } from '@aipoch/skills'
import { isUsableSkillName } from '@aipoch/skills/document'
import type { FetchedSkillFile, SkillReleasePolicy } from '@aipoch/skills/sources'

const hash = z.string().regex(/^[a-f0-9]{64}$/)
export const sha256 = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex')

export const marketplacePath = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (value) =>
      value === value.normalize('NFC') &&
      // eslint-disable-next-line no-control-regex -- Protocol paths must reject ASCII controls.
      !/[\\\x00-\x1f\x7f<>:"|?*]/.test(value) &&
      value
        .split('/')
        .every(
          (part) =>
            part &&
            Buffer.byteLength(part) <= 255 &&
            part !== '.' &&
            part !== '..' &&
            !/[. ]$/.test(part) &&
            !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)
        )
  )
export const subscribedMarketplaceReceiptSchema = z.strictObject({
  sourceId: z.string().min(1).max(128),
  remoteId: z.string().min(1).max(512),
  id: z.string().regex(SAFE_SKILL_NAME).refine(isUsableSkillName),
  legacyId: z.string().regex(SAFE_SKILL_NAME).refine(isUsableSkillName).optional(),
  version: z.string().min(1).max(128),
  descriptorSha256: hash,
  contentSha256: hash,
  installedContentSha256: hash
})
export type SubscribedMarketplaceReceipt = z.infer<typeof subscribedMarketplaceReceiptSchema>
export type SubscribedMarketplacePackage = {
  files: FetchedSkillFile[]
  receipt: Omit<SubscribedMarketplaceReceipt, 'installedContentSha256'>
  policy?: SkillReleasePolicy
}
export function normalizeMarketplaceSkillName(name: string, fallbackKey?: string): string {
  const normalized = normalizeSkillName(name)
  const candidate = isReservedSkillName(normalized)
    ? `external-${normalized}`.slice(0, 64).replace(/-+$/, '')
    : normalized.replace(/-+$/, '')
  if (candidate && SAFE_SKILL_NAME.test(candidate) && isUsableSkillName(candidate)) {
    return candidate
  }
  if (fallbackKey) {
    return `skill-${sha256(Buffer.from(fallbackKey)).slice(0, 12)}`
  }
  return 'skill'
}

export function subscribedInstallationKey(
  sourceId: string,
  remoteId: string,
  skillName: string
): string {
  const suffix = sha256(Buffer.from(`${sourceId}\0${remoteId}`)).slice(0, 10)
  const base = normalizeMarketplaceSkillName(skillName, remoteId)
  return normalizeMarketplaceSkillName(`${base.slice(0, 53)}-${suffix}`, remoteId)
}

// Protocol v1 hashes exact UTF-8 path bytes and contents, with unsigned 64-bit length framing.
export function marketplaceContentDigest(files: readonly FetchedSkillFile[]): string {
  const digest = createHash('sha256').update('OpenScience Skill content digest v1\0')
  const length = (value: number): Buffer => {
    const bytes = Buffer.alloc(8)
    bytes.writeBigUInt64BE(BigInt(value))
    return bytes
  }
  for (const file of [...files].sort((a, b) =>
    Buffer.compare(Buffer.from(a.relativePath), Buffer.from(b.relativePath))
  )) {
    const path = Buffer.from(file.relativePath)
    digest
      .update(length(path.length))
      .update(path)
      .update(length(file.content.length))
      .update(file.content)
  }
  return digest.digest('hex')
}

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
