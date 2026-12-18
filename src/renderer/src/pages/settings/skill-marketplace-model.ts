import type { SkillMarketplaceEntry } from '../../../../shared/skill-marketplace'
export {
  skillMarketplaceCategories,
  skillMarketplaceRepository,
  type SkillMarketplaceEntry
} from '../../../../shared/skill-marketplace'
export const SKILL_MARKETPLACE_PAGE_SIZE = 36

export function skillMarketplaceSourceOwner(item: SkillMarketplaceEntry): string {
  try {
    const parsed = new URL(item.source.repository)
    return parsed.pathname.split('/').filter(Boolean)[0] || parsed.hostname || item.publisher.name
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
