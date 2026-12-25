import {
  introductionAssetMime,
  validIntroductionAssets
} from '../../../../../shared/introduction-assets'
import { introductionAssetPath } from '../../../../../shared/introduction-runtime'
import {
  directoryAsset,
  type IntroductionSources,
  type IntroductionAssetSource
} from '@/lib/package-attachments/package-introduction-assets'
import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode
} from 'react'
import { useTranslation } from 'react-i18next'
import { openPackageIntroductionAnchor } from '@/lib/package-attachments/package-introduction-content'
import type { ElementContent, Root } from 'hast'
import { AgentMarkdown, type AgentMarkdownExtension } from '@/components/streamdown/AgentMarkdown'
import {
  PackageIntroductionImages,
  introductionImageIdentity,
  type ResolvePackageIntroductionImage
} from '@/lib/package-attachments/package-introduction-images'

const PackageNoteLinks = createContext<{
  content: string
  open: (destination: string) => boolean
  images: PackageIntroductionImages
  presentation?: {
    assets: Pick<Map<string, IntroductionAssetSource>, 'get'>
    images: PackageIntroductionImages
  }
  resolveImage?: ResolvePackageIntroductionImage
  unavailableMessage: string
}>({
  content: '',
  open: () => false,
  images: new PackageIntroductionImages(),
  unavailableMessage: ''
})
const InsideFallbackLink = createContext(false)
const packageLinkTag = 'package-note-link'
const packageImageTag = 'package-note-image'
const isRelativePackageLink = (href: unknown): href is string =>
  typeof href === 'string' && href.length > 0 && !/^(?:[a-z][a-z\d+.-]*:|\/)/i.test(href)
const focusQuote = (quote: HTMLSpanElement | null): void => quote?.focus()

function preparePackageNoteLinks() {
  return (tree: Root): void => {
    function visit(
      children: (Root['children'][number] | ElementContent)[],
      inAuthorLink: boolean
    ): void {
      for (const node of children) {
        if (!node || node.type !== 'element') continue
        const { href, title, alt, src } = node.properties
        const isAuthorLink = node.tagName === 'a'
        if (isAuthorLink && isRelativePackageLink(href)) {
          // Keep the sanitized relative destination before harden resolves dot segments against
          // its dummy URL origin. The component never emits a navigable browser href.
          node.tagName = packageLinkTag
          node.properties = { destination: href, title }
        }
        // Leave explicit HTTP(S) images to AgentMarkdown's per-image approval gate.
        if (node.tagName === 'img' && !(typeof src === 'string' && /^https?:\/\//i.test(src))) {
          node.tagName = packageImageTag
          // Hardening may remove an authored href. Its images still belong to that link.
          node.properties = { destination: src, alt, inAuthorLink }
        }
        visit(node.children, inAuthorLink || isAuthorLink)
      }
    }
    visit(tree.children, false)
  }
}

function PackageNoteLink({
  children,
  destination,
  title,
  imageLabel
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
      aria-label={typeof imageLabel === 'string' ? imageLabel : undefined}
      data-streamdown="link"
      className="max-w-full cursor-pointer wrap-anywhere appearance-none text-start font-medium text-primary underline focus-visible:keyboard-focus"
      onClick={(event) => {
        if (destination.startsWith('#'))
          openPackageIntroductionAnchor(event.currentTarget, destination)
        else if (!open(destination)) setFailed({ content, destination })
      }}
    >
      {children}
    </button>
  )
}

function PackageNoteImage({
  destination,
  alt,
  inAuthorLink
}: Record<string, unknown>): React.JSX.Element {
  const { images: business, resolveImage, presentation } = useContext(PackageNoteLinks)
  const inFallbackLink = useContext(InsideFallbackLink)
  const label = typeof alt === 'string' ? alt : ''
  const source =
    isRelativePackageLink(destination) && !destination.startsWith('#') ? destination : undefined
  const path = source && introductionAssetPath(source)
  const asset = path && presentation?.assets.get(path)
  const images = asset && presentation ? presentation.images : business
  const image = asset ? { asset } : source && !path ? resolveImage?.(source) : undefined
  const { t } = useTranslation()
  const identity = image && introductionImageIdentity(image)
  const container = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined')
  const [loaded, setLoaded] = useState<{
    images: PackageIntroductionImages
    identity: typeof identity
    url: string
  }>()
  const [failed, setFailed] = useState<string>()
  const [placeholder, setPlaceholder] = useState<{
    identity: typeof identity
    style: CSSProperties
  }>()
  const retain = useEffectEvent(() => image && images.retain(image))
  useEffect(() => {
    const element = container.current
    if (!element) return
    if (typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      ([entry]) => {
        const inView = entry.isIntersecting || element.contains(document.activeElement)
        setVisible(inView)
        if (!inView) {
          const img = element.querySelector('img')
          if (img?.naturalWidth && img.naturalHeight) {
            // Only the image scales when the pane resizes. Keep prose spacing fixed.
            setPlaceholder({
              identity,
              style: {
                width: img.naturalWidth,
                aspectRatio: img.naturalWidth + ' / ' + img.naturalHeight,
                paddingBottom: entry.boundingClientRect.height - img.getBoundingClientRect().height
              }
            })
          }
        }
      },
      { rootMargin: '256px' }
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [identity])
  useEffect(() => {
    if (!visible) return
    const lease = retain()
    if (!lease) return
    void lease.blob
      .then((blob) => {
        const url = blob && lease.objectUrl(blob)
        if (url) setLoaded({ images, identity, url })
      })
      .catch(() => undefined)
    return lease.release
  }, [identity, images, visible])

  const url =
    visible && loaded?.images === images && loaded.identity === identity ? loaded.url : undefined
  // A read can finish after the observer fires but before React commits the exit.
  if (loaded && !url) setLoaded(undefined)
  const className = 'inline-block max-w-full align-top'
  if (!url || url === failed)
    return (
      <span
        ref={container}
        className={className + ' box-content'}
        style={placeholder?.identity === identity ? placeholder?.style : undefined}
      >
        {label || t('Image unavailable')}
      </span>
    )
  const node = (
    <img
      src={url}
      alt={label}
      decoding="async"
      loading={image && 'file' in image ? 'lazy' : undefined}
      onError={() => setFailed(url)}
    />
  )
  return (
    <span ref={container} className={className}>
      {!source || asset || inAuthorLink || inFallbackLink ? (
        node
      ) : (
        <PackageNoteLink destination={source} imageLabel={label || source}>
          {node}
        </PackageNoteLink>
      )}
    </span>
  )
}

function PackageNoteFallbackLink({
  href,
  title,
  children
}: ComponentProps<'a'>): React.JSX.Element {
  return (
    <InsideFallbackLink.Provider value>
      {isRelativePackageLink(href) ? (
        <PackageNoteLink destination={href} title={title}>
          {children}
        </PackageNoteLink>
      ) : (
        <span>{children}</span>
      )}
    </InsideFallbackLink.Provider>
  )
}

const packageNoteExtension: AgentMarkdownExtension = {
  allowedTags: {},
  components: { [packageLinkTag]: PackageNoteLink, [packageImageTag]: PackageNoteImage },
  beforeLinkHardening: preparePackageNoteLinks,
  fallbackLink: PackageNoteFallbackLink,
  fallbackImage: ({ src, alt }) => <PackageNoteImage destination={src} alt={alt} />
}

export function PackageNoteMarkdown({
  content,
  onOpenLink,
  assets,
  resolveImage
}: {
  content: string
  assets?: IntroductionSources
  onOpenLink: (destination: string) => boolean
  resolveImage?: ResolvePackageIntroductionImage
}): React.JSX.Element {
  const { t } = useTranslation()
  const imageScope = useMemo(
    () => ({
      content,
      images: new PackageIntroductionImages(),
      presentation: assets && {
        assets:
          'scope' in assets
            ? {
                get: (path: string) =>
                  introductionAssetMime(path)?.startsWith('image/') &&
                  validIntroductionAssets([{ path, size: 1 }], 'md')
                    ? directoryAsset(assets, path)
                    : undefined
              }
            : new Map(assets.map((asset) => [asset.path, asset])),
        images: new PackageIntroductionImages()
      }
    }),
    [content, assets]
  )
  return (
    <PackageNoteLinks.Provider
      value={{
        ...imageScope,
        open: onOpenLink,
        resolveImage,
        unavailableMessage: t('The linked attachment could not be found in this package.')
      }}
    >
      <div data-package-introduction="">
        <AgentMarkdown content={content} extension={packageNoteExtension} />
      </div>
    </PackageNoteLinks.Provider>
  )
}
