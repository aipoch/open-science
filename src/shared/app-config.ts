// Single source of truth for project identity and external links. Shared by the main process
// (GitHub star-count fetch) and the renderer (every entry-point link). Keep this UI-free — no
// icons, no JSX — so both processes can import it and any screen reuses the same values.

import { DEFAULT_LOCALE, type Locale } from './locale'

const GITHUB_OWNER = 'aipoch'
const GITHUB_REPO = 'open-science'
const GITHUB_REPO_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}`
const CDN_BASE_URL = 'https://statics.aipoch.com/open-science'

export const APP = {
  name: 'Open-Science',
  githubOwner: GITHUB_OWNER,
  githubRepo: GITHUB_REPO,
  cdnBaseUrl: CDN_BASE_URL,
  links: {
    website: 'https://www.aipoch.com/open-science',
    docs: 'https://www.aipoch.com/docs/',
    githubRepo: GITHUB_REPO_URL,
    security: `${GITHUB_REPO_URL}/blob/main/SECURITY.md`,
    license: `${GITHUB_REPO_URL}/blob/main/LICENSE`,
    githubReleases: `${GITHUB_REPO_URL}/releases`,
    githubApi: `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}`,
    githubIssues: `${GITHUB_REPO_URL}/issues`,
    githubFeedback: `${GITHUB_REPO_URL}/issues/new?template=feature_request.yml`,
    discord: 'https://discord.gg/zxQAYjReRv',
    x: 'https://x.com/aipoch_ai'
  },
  copyright: '© 2026 AIPOCH',
  update: {
    manifestUrl: `${CDN_BASE_URL}/app/stable/version.json`,
    downloadPage: 'https://aipoch.com/open-science/download'
  }
} as const

// The documentation site uses the same locale identifiers as the app. English lives at the root;
// translated homepages use a locale subdirectory. Callers supply the already-resolved app locale.
export const getDocumentationUrl = (locale: Locale): string =>
  `${APP.links.docs}${locale === DEFAULT_LOCALE ? '' : `${locale}/`}`

export const getInstallationDocumentationUrl = (locale: Locale): string =>
  `${getDocumentationUrl(locale)}guides/installation/#manual-update`
