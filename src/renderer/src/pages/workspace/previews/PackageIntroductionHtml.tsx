import { createElement, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import {
  openPackageIntroductionAnchor,
  PACKAGE_INTRODUCTION_HTML_MAX_BYTES
} from '@/lib/package-attachments/package-introduction-content'
import { defaultTreeAdapter, parse, type DefaultTreeAdapterTypes } from 'parse5'
import { ErrorNotice } from '@/components/error-notice'
import {
  PackageIntroductionImage,
  type ResolvePackageIntroductionImage
} from './PackageIntroductionImage'

export { PACKAGE_INTRODUCTION_HTML_MAX_BYTES } from '@/lib/package-attachments/package-introduction-content'
const MAX_NODES = 10_000
const MAX_DEPTH = 80
const MAX_IMAGES = 32
const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml'
const tags = new Set(
  (
    'article aside address blockquote br caption cite code col colgroup dd del details dfn div dl dt em figcaption ' +
    'figure footer h1 h2 h3 h4 h5 h6 header hr i kbd li main mark nav ol p pre q s samp section small span strong ' +
    'sub summary sup table tbody td th thead tfoot time tr u ul var wbr b'
  ).split(' ')
)
const dimensions = new Set(['colspan', 'rowspan', 'span', 'width', 'height', 'start'])
const properties = new Set(
  (
    'background-color border border-top border-right border-bottom border-left border-color border-style border-width ' +
    'border-radius border-collapse border-spacing box-sizing color display flex flex-basis flex-direction flex-flow ' +
    'flex-grow flex-shrink flex-wrap gap column-gap row-gap align-content align-items align-self justify-content ' +
    'grid-template-columns grid-template-rows grid-column grid-row grid-auto-flow font font-family font-size font-style ' +
    'font-weight height letter-spacing line-height list-style-position list-style-type margin margin-block ' +
    'margin-inline margin-top margin-right margin-bottom margin-left max-height max-width min-height min-width ' +
    'object-fit opacity overflow-wrap padding padding-block padding-inline padding-top padding-right padding-bottom ' +
    'padding-left table-layout text-align text-decoration text-indent text-transform vertical-align white-space ' +
    'width word-break'
  ).split(' ')
)
const cssFunctions = new Set([
  'calc',
  'clamp',
  'hsl',
  'hsla',
  'lab',
  'lch',
  'max',
  'min',
  'minmax',
  'oklab',
  'oklch',
  'repeat',
  'rgb',
  'rgba'
])
const baseStyles = `
  :host { display:block; min-width:0; }
  [data-package-introduction] { overflow-wrap:anywhere; line-height:1.5; }
  img { max-width:100%; height:auto; }
  table { max-width:100%; border-collapse:collapse; }
  th, td { border:1px solid var(--border); padding:.35em .6em; vertical-align:top; }
  pre { max-width:100%; overflow:auto; }
  a[role=link] { color:var(--primary); text-decoration:underline; cursor:pointer; }
  :focus-visible { outline:2px solid var(--ring); outline-offset:2px; }
`

type Element = DefaultTreeAdapterTypes.Element
type ChildNode = DefaultTreeAdapterTypes.ChildNode

// Only reconstruct the properties whose values cannot load resources or escape the reader.
function staticStyles(declaration: CSSStyleDeclaration): Record<string, string> {
  const styles: Record<string, string> = {}
  for (const property of Array.from(declaration)) {
    if (!properties.has(property)) continue
    const value = declaration.getPropertyValue(property)
    if (
      /[\\@{};]/.test(value) ||
      Array.from(value.matchAll(/([\w-]+)\s*\(/g)).some(
        (match) => !cssFunctions.has(match[1].toLowerCase())
      )
    )
      continue
    styles[property] = value
  }
  return styles
}

function styleAttribute(css: string): CSSProperties {
  const element = document.createElement('div')
  element.style.cssText = css
  return Object.fromEntries(
    Object.entries(staticStyles(element.style)).map(([property, value]) => [
      property.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()),
      value
    ])
  )
}

function styleSheet(css: string): string {
  const sheet = new CSSStyleSheet()
  // Constructable stylesheets keep imports inert. Only approved declarations enter the DOM.
  if (!sheet.replaceSync) return ''
  sheet.replaceSync(css)
  return Array.from(sheet.cssRules, (rule) => {
    if (rule.type !== CSSRule.STYLE_RULE) return ''
    const { selectorText, style } = rule as CSSStyleRule
    if (/[:\\]/.test(selectorText)) return ''
    const selector = selectorText.replace(
      /(^|[\s,>+~])(body|html)(?=$|[\s,.#>+~[])/gi,
      '$1[data-package-introduction]'
    )
    const declarations = Object.entries(staticStyles(style))
      .map(([property, value]) => property + ':' + value)
      .join(';')
    return declarations ? selector + '{' + declarations + '}' : ''
  }).join('\n')
}

function elementChildren(node: DefaultTreeAdapterTypes.ParentNode): Element[] {
  return node.childNodes.filter(defaultTreeAdapter.isElementNode)
}

function parseIntroduction(content: string): { body: Element; styles: string } | undefined {
  if (
    content.length > PACKAGE_INTRODUCTION_HTML_MAX_BYTES ||
    new TextEncoder().encode(content).length > PACKAGE_INTRODUCTION_HTML_MAX_BYTES
  )
    return undefined
  const html = elementChildren(parse(content)).find((node) => node.tagName === 'html')
  if (!html) return undefined
  const children = elementChildren(html)
  const body = children.find((node) => node.tagName === 'body')
  if (!body) return undefined
  const stack: { node: DefaultTreeAdapterTypes.ParentNode; depth: number }[] = [
    { node: body, depth: 0 }
  ]
  let count = 0
  while (stack.length) {
    const { node, depth } = stack.pop()!
    count += node.childNodes.length
    if (depth > MAX_DEPTH || count > MAX_NODES) return undefined
    for (const child of elementChildren(node)) stack.push({ node: child, depth: depth + 1 })
  }
  const head = children.find((node) => node.tagName === 'head')
  const styles = [...(head ? elementChildren(head) : []), ...elementChildren(body)]
    .filter((node) => node.tagName === 'style')
    .map((node) =>
      node.childNodes
        .filter(defaultTreeAdapter.isTextNode)
        .map(({ value }) => value)
        .join('')
    )
    .map(styleSheet)
    .join('\n')
  return { body, styles }
}

function staticAttributes(attrs: Element['attrs']): Record<string, string | CSSProperties> {
  const props: Record<string, string | CSSProperties> = {}
  for (const { name, value, namespace } of attrs) {
    if (namespace) continue
    if (name === 'class') props.className = value
    else if (name === 'style') props.style = styleAttribute(value)
    else if (name === 'id' || name === 'title' || name === 'lang' || name === 'dir')
      props[name] = value
    else if (dimensions.has(name) && /^\d{1,4}$/.test(value)) {
      const prop = name === 'rowspan' ? 'rowSpan' : name === 'colspan' ? 'colSpan' : name
      props[prop] = value
    }
  }
  return props
}

function IntroductionLink({
  destination,
  onOpenLink,
  attributes,
  children
}: {
  destination: string
  onOpenLink: (destination: string) => boolean
  attributes: ReturnType<typeof staticAttributes>
  children: ReactNode
}): React.JSX.Element {
  const { t } = useTranslation()
  const [unavailable, setUnavailable] = useState(false)
  if (!destination || /^(?:[a-z][a-z\d+.-]*:|\/)/i.test(destination)) {
    return <span {...attributes}>{children}</span>
  }
  const open = (link: HTMLElement): void => {
    if (destination.startsWith('#')) openPackageIntroductionAnchor(link, destination)
    else if (!onOpenLink(destination)) setUnavailable(true)
  }
  return (
    <>
      <a
        {...attributes}
        role="link"
        tabIndex={0}
        onClick={(event) => open(event.currentTarget)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') open(event.currentTarget)
        }}
      >
        {children}
      </a>
      {unavailable && (
        <span role="alert">{t('The linked attachment could not be found in this package.')}</span>
      )}
    </>
  )
}

export function PackageIntroductionHtml({
  content,
  onOpenLink,
  resolveImage
}: {
  content: string
  onOpenLink: (destination: string) => boolean
  resolveImage?: ResolvePackageIntroductionImage
}): React.JSX.Element {
  const { t } = useTranslation()
  const [shadow, setShadow] = useState<ShadowRoot>()
  const parsed = useMemo(() => parseIntroduction(content), [content])
  if (!parsed)
    return <ErrorNotice inline description={t('This HTML introduction is too large to preview.')} />

  let images = 0
  function renderNode(node: ChildNode, key: number): ReactNode {
    if (defaultTreeAdapter.isTextNode(node)) return node.value
    if (!defaultTreeAdapter.isElementNode(node) || node.namespaceURI !== HTML_NAMESPACE) return null
    const { tagName, attrs } = node
    if (tagName === 'img') {
      const alt = attrs.find(({ name }) => name === 'alt')?.value ?? ''
      const source = attrs.find(({ name }) => name === 'src')?.value
      return (
        <PackageIntroductionImage
          key={key}
          alt={alt}
          image={source && images++ < MAX_IMAGES ? resolveImage?.(source) : undefined}
          attributes={staticAttributes(attrs)}
        />
      )
    }
    if (tagName === 'a') {
      const destination = attrs.find(({ name }) => name === 'href')?.value ?? ''
      const anchor = attrs.find(({ name }) => name === 'name')?.value
      const attributes = staticAttributes(attrs)
      if (anchor && !attributes.id) attributes.id = anchor
      return (
        <IntroductionLink
          key={key}
          destination={destination}
          onOpenLink={onOpenLink}
          attributes={attributes}
        >
          {node.childNodes.map(renderNode)}
        </IntroductionLink>
      )
    }
    if (!tags.has(tagName)) return null
    const props = { ...staticAttributes(attrs), key }
    return createElement(
      tagName,
      props,
      node.childNodes.length ? node.childNodes.map(renderNode) : undefined
    )
  }

  return (
    <div
      data-testid="package-introduction-html"
      ref={(host) => {
        if (host) setShadow(host.shadowRoot ?? host.attachShadow({ mode: 'open' }))
      }}
    >
      {shadow &&
        createPortal(
          <>
            <style>{baseStyles + parsed.styles}</style>
            <div {...staticAttributes(parsed.body.attrs)} data-package-introduction="">
              {parsed.body.childNodes.map(renderNode)}
            </div>
          </>,
          shadow
        )}
    </div>
  )
}
