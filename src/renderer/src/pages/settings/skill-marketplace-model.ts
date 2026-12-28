import type { SkillMarketplaceEntry } from '../../../../shared/skill-marketplace'
export {
  skillMarketplaceCategories,
  skillMarketplaceRepository,
  type SkillMarketplaceEntry
} from '../../../../shared/skill-marketplace'
export const SKILL_MARKETPLACE_PAGE_SIZE = 36

const CODE_FORGE_HOSTS = new Set([
  'github.com',
  'www.github.com',
  'gitlab.com',
  'bitbucket.org',
  'gitee.com',
  'codeberg.org'
])

export function skillMarketplaceSourceOwner(item: SkillMarketplaceEntry): string {
  try {
    const parsed = new URL(item.source.repository)
    const hostname = parsed.hostname.toLowerCase()
    if (CODE_FORGE_HOSTS.has(hostname)) {
      return parsed.pathname.split('/').filter(Boolean)[0] || item.publisher.name || parsed.hostname
    }
    return item.publisher.name || parsed.hostname
  } catch {
    return item.publisher.name
  }
}

export function skillMarketplaceAttribution(item: SkillMarketplaceEntry): string {
  return item.authors?.map((author) => author.name).join(', ') || skillMarketplaceSourceOwner(item)
}

export function filterSkillMarketplace(
  items: readonly SkillMarketplaceEntry[],
  query: string,
  category: string,
  sort: string,
  locale: string
): SkillMarketplaceEntry[] {
  const term = query.trim().toLocaleLowerCase(locale)
  const matches = items.filter(
    (item) =>
      (category === 'all' || item.category === category) &&
      [
        item.id,
        item.displayName,
        item.summary,
        item.category,
        item.categoryLabel,
        item.source.repository,
        item.providedBySpecialist?.displayName,
        skillMarketplaceSourceOwner(item),
        ...(item.authors?.map((a) => a.name) ?? [])
      ].some((value) => value?.toLocaleLowerCase(locale).includes(term))
  )
  return sort === 'name'
    ? matches.sort((a, b) => a.displayName.localeCompare(b.displayName, locale))
    : matches
}
