import { Alert } from '@/components/ui/alert'
/* Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V5 */
import {
  Component,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ComponentProps,
  type ReactNode
} from 'react'
import { Trans, useTranslation } from 'react-i18next'
import ReactMarkdown, { type Components as ReadableMarkdownComponents } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { cjk } from '@streamdown/cjk'
import { createMathPlugin } from '@streamdown/math'
import {
  Streamdown,
  defaultRehypePlugins,
  type AllowedTags,
  type Components,
  type LinkSafetyConfig,
  type PluginConfig,
  type StreamdownProps,
  type ThemeInput
} from 'streamdown'
import type { Schema } from 'hast-util-sanitize'
import type { Plugin, Pluggable } from 'unified'
import 'katex/dist/katex.min.css'

import { createMarkdownPluginNeedsScanner } from './code-fence'
import {
  createIncrementalMarkdownBlocks,
  dropUnsettledStreamingTableTail
} from './incremental-markdown-blocks'
import { retainMarkdownParser } from './markdown-parser'
import { AGENT_ALLOWED_TAGS, AGENT_CONTROLS } from './streamdown-config'
import {
  DeferredImage,
  DeferredVideo,
  DeferredAudio,
  ApprovedSource,
  ApprovedTrack,
  LocalSvgUse
} from './DeferredMedia'
import { LinkSafetyModal } from './LinkSafetyModal'
import { SessionMessageLink } from './SessionMessageLink'
import { createStreamingBlockquote } from './streaming-blockquote'
import { RevealContext } from './use-animated-presentation-height'
import { AnimatedPresentationContainer } from './AnimatedPresentationContainer'
import { AsyncStreamingBlock } from './AsyncStreamingBlock'
import { createAgentMarkdownNormalizer } from './normalize-agent-markdown'
import { useCodeHighlighter } from './use-code-highlighter'
import { useSmoothStreamingContent } from './use-smooth-streaming-content'
import { registerAgentMarkdownRoot } from './mermaid-source-registry'
import { cn } from '@/lib/utils'

type AgentMarkdownExtension = {
  allowedTags: AllowedTags
  components: Components
  literalTagContent?: string[]
  beforeLinkHardening?: Pluggable
  fallbackLink?: ReadableMarkdownComponents['a']
  fallbackImage?: ReadableMarkdownComponents['img']
}

type AgentMarkdownProps = {
  content: string
  isAnimating?: boolean
  allowMedia?: boolean
  sessionLinks?: boolean
  extension?: AgentMarkdownExtension
  fallback?: ReactNode
  components?: Components
}

type RichAgentMarkdownProps = AgentMarkdownProps & {
  incrementalBlocks?: boolean
}

const deferredMediaComponents = {
  img: DeferredImage,
  video: DeferredVideo,
  audio: DeferredAudio,
  source: ApprovedSource,
  track: ApprovedTrack,
  use: LocalSvgUse
} satisfies Components

const sessionLinkComponents = { a: SessionMessageLink } satisfies Components

// Import previews render untrusted Markdown. Removing every element that can initiate a media fetch
// prevents opening a candidate from disclosing viewer activity to an external host. `use` is
// included because an SVG use element may reference a remote document.
// Stable references let completed blocks skip unchanged media-policy props during streaming.
const EMBEDDED_DOCUMENT_ELEMENTS = ['iframe', 'object', 'embed']
const NETWORK_FETCHING_MEDIA_ELEMENTS = [
  'img',
  'video',
  'audio',
  'source',
  'track',
  'iframe',
  'object',
  'embed',
  'use'
] as const

type ReadableMarkdownFallbackProps = {
  content: string
  fallbackLink?: AgentMarkdownExtension['fallbackLink']
  fallbackImage?: AgentMarkdownExtension['fallbackImage']
}

type AgentMarkdownErrorBoundaryProps = ReadableMarkdownFallbackProps & {
  isAnimating: boolean
  children: ReactNode
  fallback?: ReactNode
}

type AgentMarkdownErrorBoundaryState = {
  failedContent: string | null
  failedWhileAnimating: boolean | null
  hasError: boolean
}

const fallbackRemarkPlugins = [remarkGfm]
const fallbackComponents = {
  a: ({ children }: ComponentProps<'a'>) => <span>{children}</span>,
  img: ({ alt }: ComponentProps<'img'>) => <span>{alt}</span>,
  table: ({ children }: ComponentProps<'table'>) => (
    <div className="max-w-full overflow-x-auto">
      <table>{children}</table>
    </div>
  )
}

// This renderer defaults to inert links and has no rich plugins or external media. It keeps Markdown
// readable if Streamdown or one of its optional renderers fails on a streamed message.
const ReadableMarkdownFallback = ({
  content,
  fallbackLink,
  fallbackImage
}: ReadableMarkdownFallbackProps): React.JSX.Element => (
  <div data-agent-markdown-fallback="" className="agent-markdown-root max-w-full min-w-0">
    <div className="agent-markdown prose prose-sm prose-p:my-1 prose-ul:my-1 prose-ol:my-1 prose-li:my-0.5 prose-headings:my-2">
      <ReactMarkdown
        remarkPlugins={fallbackRemarkPlugins}
        components={{
          ...fallbackComponents,
          a: fallbackLink ?? fallbackComponents.a,
          img: fallbackImage ?? fallbackComponents.img
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  </div>
)

class ReadableMarkdownFallbackBoundary extends Component<
  ReadableMarkdownFallbackProps,
  { hasError: boolean }
> {
  state = { hasError: false }

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true }
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    console.error('Failed to render fallback Markdown; showing source text.', error, errorInfo)
  }

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <pre
          data-agent-markdown-source-fallback=""
          className="agent-markdown-root m-0 max-w-full min-w-0 whitespace-pre-wrap break-words font-sans text-inherit"
        >
          {this.props.content}
        </pre>
      )
    }
    return <ReadableMarkdownFallback {...this.props} />
  }
}

type MermaidErrorPanelProps = {
  chart: string
  error: string
  retry: () => void
}

const MermaidErrorPanel = ({ chart, error, retry }: MermaidErrorPanelProps): React.JSX.Element => {
  const { t } = useTranslation()
  const mediaBlocked = error.includes('MERMAID_IMAGE_BLOCKED')
  // These are Mermaid's parser/diagram detection failures; unchanged source cannot recover.
  const syntaxError =
    /^(?:Parse error on line \d+:|Lexical error on line \d+\.|No diagram type detected matching given configuration for text:)/.test(
      error
    )
  return (
    <Alert
      level="warning"
      className="my-2"
      title={
        mediaBlocked
          ? t('Images in Mermaid diagrams are blocked')
          : t('Mermaid syntax could not be rendered')
      }
      description={mediaBlocked ? t('Use a separate Markdown image to load it explicitly.') : error}
      actions={{
        primary: !mediaBlocked && !syntaxError ? { label: t('Retry'), onClick: retry } : undefined
      }}
    >
      {!mediaBlocked && (
        <p className="text-xs leading-5 text-muted-foreground">
          <Trans
            t={t}
            i18nKey="Common causes: an xychart is missing the <kw1>title</kw1> keyword, axis labels are not quoted, or <kw2>y-axis</kw2> or <kw3>bar/line</kw3> data rows are missing."
            components={{
              kw1: <code className="rounded bg-muted px-1" />,
              kw2: <code className="rounded bg-muted px-1" />,
              kw3: <code className="rounded bg-muted px-1" />
            }}
          />
        </p>
      )}
      <details className="mt-2">
        <summary className="cursor-pointer text-xs text-muted-foreground">
          {t('View source')}
        </summary>
        <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded-lg bg-muted p-3 font-mono text-xs text-foreground [overflow-wrap:anywhere]">
          {chart}
        </pre>
      </details>
    </Alert>
  )
}

const math = createMathPlugin({ singleDollarTextMath: true })
const basePlugins = { math, cjk } as const
const shikiThemes: [ThemeInput, ThemeInput] = ['github-light', 'github-light']
const mermaidOptions = {
  config: { theme: 'default' as const },
  errorComponent: MermaidErrorPanel
}

const useMarkdownPlugins = (content: string): PluginConfig => {
  // Append-only streaming rescans just the appended lines instead of the full message.
  const [pluginNeedsScanner] = useState(() => createMarkdownPluginNeedsScanner())
  const needs = useMemo(() => pluginNeedsScanner(content), [pluginNeedsScanner, content])
  const [optionalPlugins, setOptionalPlugins] = useState<PluginConfig>({})
  const code = useCodeHighlighter(needs.code)

  useEffect(() => {
    if (!needs.mermaid || optionalPlugins.mermaid) return

    let active = true
    void import('./mermaid-runtime').then(
      ({ mermaid }) => {
        if (active) setOptionalPlugins((current) => ({ ...current, mermaid }))
      },
      (error: unknown) => console.error('Failed to load Mermaid rendering.', error)
    )
    return () => {
      active = false
    }
  }, [needs.mermaid, optionalPlugins.mermaid])

  return useMemo(
    () => ({ ...basePlugins, ...(code ? { code } : {}), ...optionalPlugins }),
    [code, optionalPlugins]
  )
}

const agentLinkSafety: LinkSafetyConfig = {
  enabled: true,
  renderModal: (props) => <LinkSafetyModal {...props} />
}

// Contains rich-renderer failures to one message and preserves its source as readable plain text.
class AgentMarkdownErrorBoundary extends Component<
  AgentMarkdownErrorBoundaryProps,
  AgentMarkdownErrorBoundaryState
> {
  state: AgentMarkdownErrorBoundaryState = {
    failedContent: null,
    failedWhileAnimating: null,
    hasError: false
  }

  static getDerivedStateFromProps(
    props: AgentMarkdownErrorBoundaryProps,
    state: AgentMarkdownErrorBoundaryState
  ): AgentMarkdownErrorBoundaryState | null {
    if (
      !state.hasError ||
      state.failedContent === null ||
      (props.content === state.failedContent && props.isAnimating === state.failedWhileAnimating)
    ) {
      return null
    }

    // Completion retries a transient streaming failure even when the final text is unchanged.
    return { failedContent: null, failedWhileAnimating: null, hasError: false }
  }

  static getDerivedStateFromError(): Partial<AgentMarkdownErrorBoundaryState> {
    return { hasError: true }
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    this.setState((_state, props) => ({
      failedContent: props.content,
      failedWhileAnimating: props.isAnimating
    }))
    console.error('Failed to render rich Markdown; showing readable fallback.', error, errorInfo)
  }

  render(): ReactNode {
    if (this.state.hasError) {
      if (this.props.fallback !== undefined) return this.props.fallback
      return (
        <ReadableMarkdownFallbackBoundary
          content={this.props.content}
          fallbackLink={this.props.fallbackLink}
          fallbackImage={this.props.fallbackImage}
        />
      )
    }

    return this.props.children
  }
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

// Renders agent markdown with Streamdown tuned for incremental AI output.
const RichAgentMarkdown = memo(
  ({
    content,
    isAnimating = false,
    allowMedia = true,
    sessionLinks = false,
    components,
    incrementalBlocks = false,
    extension
  }: RichAgentMarkdownProps): React.JSX.Element => {
    const rootRef = useRef<HTMLDivElement>(null)
    useIsomorphicLayoutEffect(() => {
      const root = rootRef.current
      if (!root) return
      return registerAgentMarkdownRoot(root)
    }, [])

    // Append-only streaming re-normalizes just the trailing block instead of the full message.
    const [normalizer] = useState(() => createAgentMarkdownNormalizer())
    const [splitBlocks] = useState(() => createIncrementalMarkdownBlocks())
    const segmentBlocks = useCallback(
      (markdown: string): string[] => {
        const blocks = splitBlocks(markdown)
        return isAnimating ? dropUnsettledStreamingTableTail(blocks) : blocks
      },
      [isAnimating, splitBlocks]
    )
    useEffect(() => (isAnimating ? retainMarkdownParser() : undefined), [isAnimating])
    const renderedContent = useMemo(() => normalizer(content), [normalizer, content])
    const allowedTags = useMemo(
      () => (extension ? { ...AGENT_ALLOWED_TAGS, ...extension.allowedTags } : AGENT_ALLOWED_TAGS),
      [extension]
    )
    const beforeLinkHardening = extension?.beforeLinkHardening
    const rehypePlugins = useMemo((): StreamdownProps['rehypePlugins'] => {
      if (!beforeLinkHardening) return undefined
      const [sanitize, schema] = defaultRehypePlugins.sanitize as [Plugin, Schema]
      return [
        defaultRehypePlugins.raw,
        [
          sanitize,
          {
            ...schema,
            tagNames: [...(schema.tagNames ?? []), ...Object.keys(allowedTags)],
            attributes: { ...schema.attributes, ...allowedTags }
          }
        ],
        beforeLinkHardening,
        defaultRehypePlugins.harden
      ]
    }, [allowedTags, beforeLinkHardening])
    const plugins = useMarkdownPlugins(renderedContent)
    const renderedComponents = useMemo(() => {
      const merged = {
        ...(sessionLinks ? sessionLinkComponents : {}),
        ...components,
        ...extension?.components,
        ...deferredMediaComponents
      }
      // While streaming, hide quotes with no non-empty paragraph render-side instead of the old
      // `blockquote:not(:has(p:not(:empty)))` rule, a style-recalc hotspot on each DOM commit.
      if (!isAnimating) return merged
      return {
        ...merged,
        blockquote: createStreamingBlockquote(merged?.blockquote, merged?.p)
      }
    }, [components, extension, sessionLinks, isAnimating])

    return (
      <AnimatedPresentationContainer active={isAnimating} contentLength={renderedContent.length}>
        <div
          ref={rootRef}
          className={cn(
            'agent-markdown-root max-w-full min-w-0',
            isAnimating && 'agent-markdown-streaming'
          )}
        >
          <Streamdown
            className="agent-markdown prose prose-sm prose-p:my-1 prose-ul:my-1 prose-ol:my-1 prose-li:my-0.5 prose-headings:my-2"
            plugins={plugins}
            controls={AGENT_CONTROLS}
            linkSafety={agentLinkSafety}
            components={renderedComponents}
            rehypePlugins={rehypePlugins}
            dir="auto"
            mode={isAnimating || incrementalBlocks ? 'streaming' : 'static'}
            isAnimating={isAnimating}
            animated={false}
            BlockComponent={AsyncStreamingBlock}
            parseMarkdownIntoBlocksFn={segmentBlocks}
            parseIncompleteMarkdown={isAnimating}
            normalizeHtmlIndentation={!isAnimating}
            allowedTags={allowedTags}
            literalTagContent={extension?.literalTagContent}
            disallowedElements={
              allowMedia ? EMBEDDED_DOCUMENT_ELEMENTS : NETWORK_FETCHING_MEDIA_ELEMENTS
            }
            shikiTheme={plugins.code ? shikiThemes : undefined}
            mermaid={plugins.mermaid ? mermaidOptions : undefined}
          >
            {renderedContent}
          </Streamdown>
        </div>
      </AnimatedPresentationContainer>
    )
  }
)

RichAgentMarkdown.displayName = 'RichAgentMarkdown'

// Renders already-paced content. Message surfaces that own a broader visual lifecycle can use this
// directly so their cursor and terminal chrome settle in the same render.
const PresentedAgentMarkdown = memo(
  ({
    content,
    isAnimating = false,
    allowMedia = true,
    sessionLinks = false,
    components,
    incrementalBlocks = true,
    extension,
    fallback
  }: RichAgentMarkdownProps): React.JSX.Element => (
    <AgentMarkdownErrorBoundary
      content={content}
      isAnimating={isAnimating}
      fallback={fallback}
      fallbackLink={extension?.fallbackLink}
      fallbackImage={extension?.fallbackImage}
    >
      <RichAgentMarkdown
        content={content}
        isAnimating={isAnimating}
        allowMedia={allowMedia}
        sessionLinks={sessionLinks}
        components={components}
        incrementalBlocks={incrementalBlocks}
        extension={extension}
      />
    </AgentMarkdownErrorBoundary>
  )
)

PresentedAgentMarkdown.displayName = 'PresentedAgentMarkdown'

// Keeps renderer-specific failures from unmounting the surrounding workspace.
const AgentMarkdown = memo(
  ({
    content,
    isAnimating = false,
    allowMedia = true,
    sessionLinks = false,
    components,
    extension,
    fallback
  }: AgentMarkdownProps): React.JSX.Element => {
    const presentation = useSmoothStreamingContent(content, isAnimating)

    return (
      <RevealContext value={presentation.reveal}>
        <PresentedAgentMarkdown
          content={presentation.content}
          isAnimating={presentation.isPresenting}
          allowMedia={allowMedia}
          sessionLinks={sessionLinks}
          components={components}
          incrementalBlocks={false}
          extension={extension}
          fallback={fallback}
        />
      </RevealContext>
    )
  }
)

AgentMarkdown.displayName = 'AgentMarkdown'

export { AgentMarkdown, PresentedAgentMarkdown }
export type { AgentMarkdownExtension }
