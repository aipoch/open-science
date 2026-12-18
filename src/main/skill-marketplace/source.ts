import {
  OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID,
  type SkillMarketplaceSourceKind,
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

export const SKILL_MARKETPLACE_PRESET_SOURCES: ReadonlyArray<{
  id: string
  kind: Exclude<SkillMarketplaceSourceKind, 'official'>
  name: string
  url: string
  description: string
}> = [
  {
    id: 'preset-skillhub',
    kind: 'skillhub',
    name: 'SkillHub',
    url: 'https://api.skillhub.cn',
    description: 'Community and enterprise AI skills hub with security reports'
  },
  {
    id: 'preset-skills-sh',
    kind: 'skills-sh',
    name: 'skills.sh',
    url: 'https://skills.sh',
    description: 'Public agent skills directory and leaderboard'
  },
  {
    id: 'preset-specialist-marketplace',
    kind: 'openscience-specialist-json',
    name: 'Open-Science Specialist Skills',
    url: 'https://statics.aipoch.com/open-science/specialist-marketplace/v1/marketplace.json',
    description: 'Skills bundled with official Open-Science Specialists'
  }
]
