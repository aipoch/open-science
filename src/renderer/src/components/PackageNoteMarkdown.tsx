import { createContext, useContext, useState, type ComponentProps, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { ElementContent, Root } from 'hast'
import { AgentMarkdown, type AgentMarkdownExtension } from './streamdown/AgentMarkdown'

const PackageNoteLinks = createContext<{
  content: string
  open: (destination: string) => boolean
  unavailableMessage: string
}>({ content: '', open: () => false, unavailableMessage: '' })
const packageLinkTag = 'package-note-link'
const isRelativePackageLink = (href: unknown): href is string =>
  typeof href === 'string' && href.length > 0 && !/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(href)
const focusQuote = (quote: HTMLSpanElement | null): void => quote?.focus()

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
  const { content, open, unavailableMessage } = useContext(PackageNoteLinks)
  const [failed, setFailed] = useState<{ content: string; destination: string }>()
  const unavailable = failed?.content === content && failed.destination === destination
  if (failed && !unavailable) setFailed(undefined)
  if (typeof destination !== 'string' || !destination) return <>{children}</>
  if (unavailable) {
    // Note links can be inside a paragraph or heading, so keep the replacement phrasing content.
    return (
      <span
        ref={focusQuote}
        role="blockquote"
        tabIndex={-1}
        className="my-2 block border-s-2 border-sd-prose-th ps-3 wrap-anywhere text-sm text-sd-prose-quote focus-visible:keyboard-focus"
      >
        <span className="block font-medium">{children}</span>
        <span role="alert" className="block font-normal">
          {unavailableMessage}
        </span>
      </span>
    )
  }
  return (
    <button
      type="button"
      role="link"
      title={typeof title === 'string' ? title : undefined}
      data-streamdown="link"
      className="wrap-anywhere appearance-none text-start font-medium text-primary underline"
      onClick={() => {
        if (!open(destination)) setFailed({ content, destination })
      }}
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
  return (
    <PackageNoteLinks.Provider
      value={{
        content,
        open: onOpenLink,
        unavailableMessage: t('The linked attachment could not be found in this package.')
      }}
    >
      <AgentMarkdown content={content} extension={packageNoteExtension} />
    </PackageNoteLinks.Provider>
  )
}
