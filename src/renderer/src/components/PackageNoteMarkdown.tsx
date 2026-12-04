import { createContext, useContext, useState, type ComponentProps, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { ElementContent, Root } from 'hast'
import { ErrorNotice } from './error-notice'
import { AgentMarkdown, type AgentMarkdownExtension } from './streamdown/AgentMarkdown'

const OpenPackageNoteLink = createContext<(destination: string) => void>(() => {})
const packageLinkTag = 'package-note-link'
const isRelativePackageLink = (href: unknown): href is string =>
  typeof href === 'string' && href.length > 0 && !/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(href)

function preparePackageNoteLinks() {
  return (tree: Root): void => {
    function visit(children: (Root['children'][number] | ElementContent)[]): void {
      for (const node of children) {
        if (!node || node.type !== 'element') continue
        const { href, title } = node.properties
        if (node.tagName === 'a' && isRelativePackageLink(href)) {
          // Keep the sanitized relative destination before harden resolves dot segments against
          // its dummy URL origin. The component never emits a navigable browser href.
          node.tagName = packageLinkTag
          node.properties = { destination: href, title }
        }
        visit(node.children)
      }
    }
    visit(tree.children)
  }
}

function PackageNoteLink({
  children,
  destination,
  title
}: Record<string, unknown> & { children?: ReactNode }): React.JSX.Element {
  const openPackageLink = useContext(OpenPackageNoteLink)
  if (typeof destination !== 'string' || !destination) return <>{children}</>
  return (
    <button
      type="button"
      role="link"
      title={typeof title === 'string' ? title : undefined}
      data-streamdown="link"
      className="wrap-anywhere appearance-none text-start font-medium text-primary underline"
      onClick={() => openPackageLink(destination)}
    >
      {children}
    </button>
  )
}

function PackageNoteFallbackLink({
  href,
  title,
  children
}: ComponentProps<'a'>): React.JSX.Element {
  return isRelativePackageLink(href) ? (
    <PackageNoteLink destination={href} title={title}>
      {children}
    </PackageNoteLink>
  ) : (
    <span>{children}</span>
  )
}

const packageNoteExtension: AgentMarkdownExtension = {
  allowedTags: {},
  components: { [packageLinkTag]: PackageNoteLink },
  beforeLinkHardening: preparePackageNoteLinks,
  fallbackLink: PackageNoteFallbackLink
}

export function PackageNoteMarkdown({
  content,
  onOpenLink
}: {
  content: string
  onOpenLink: (destination: string) => boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const [unavailable, setUnavailable] = useState(false)
  return (
    <OpenPackageNoteLink.Provider value={(destination) => setUnavailable(!onOpenLink(destination))}>
      {unavailable && (
        <ErrorNotice
          inline
          role="alert"
          title={t('Attachment unavailable')}
          secondaryButton={{ label: t('Dismiss'), onClick: () => setUnavailable(false) }}
        />
      )}
      <AgentMarkdown content={content} extension={packageNoteExtension} />
    </OpenPackageNoteLink.Provider>
  )
}
