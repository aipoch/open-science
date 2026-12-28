import {
  OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID,
  type SkillMarketplaceSourceView
} from '../../shared/skill-marketplace'

// Official transport locations only. Publisher metadata cannot choose download hosts.
export const OFFICIAL_SKILL_MARKETPLACE_SOURCE = {
  repository: 'aipoch/openscience-skill-marketplace',
  ref: 'published',
  cdnBaseUrl: 'https://statics.aipoch.com/open-science/skill-marketplace/v1/'
} as const

export const OFFICIAL_SKILL_MARKETPLACE_SOURCE_VIEW: SkillMarketplaceSourceView = {
  id: OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID,
  kind: 'official',
  name: 'Open-Science Official',
  url: 'https://statics.aipoch.com/open-science/skill-marketplace/v1/marketplace.json',
  ref: OFFICIAL_SKILL_MARKETPLACE_SOURCE.ref,
  trust: 'official',
  removable: false,
  remoteSearch: false,
  supportsBatch: true
}
