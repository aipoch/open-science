import { tokensMatchSource } from '@/components/source-editor/source-tokens'
import { SourceReader } from '@/components/source-editor/SourceSurface'
import { sourceLanguage } from '@/components/source-editor/source-language'
import type { HighlightResult } from '@streamdown/code'
import { cn } from '@/lib/utils'
import { Check, CircleAlert, Copy } from 'lucide-react'
import { Fragment, useCallback, useEffect, useMemo, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { BundledLanguage } from 'shiki'

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useCodeHighlighter } from '@/components/streamdown/use-code-highlighter'

type WorkspaceToolCodeBlockProps = {
  code: string
  language?: string
  className?: string
  // When true, renders a copy button overlaying the top-right corner. Defaults false to avoid
  // changing the transcript's code-block appearance; the permission dialog opts in.
  copyable?: boolean
  // Opt-in review annotations; transcript code keeps its existing presentation.
  showLineNumbers?: boolean
  highlightedLines?: readonly number[]
  revealLine?: { line: number }
}

type HighlightState = {
  key: string
  result: HighlightResult
}

// Shiki font-style bitmask: Italic = 1, Bold = 2, Underline = 4.
const fontStyleToCss = (fontStyle: number | undefined): React.CSSProperties => {
  if (!fontStyle) return {}

  const style: React.CSSProperties = {}

  if (fontStyle & 1) style.fontStyle = 'italic'
  if (fontStyle & 2) style.fontWeight = 600
  if (fontStyle & 4) style.textDecoration = 'underline'

  return style
}

// Keys a highlight request to its exact input so stale tokens never paint newer code.
const createHighlightKey = (code: string, language: string | undefined): string =>
  language ? `${language}\0${code}` : ''

function ReviewFallback({
  code,
  highlightedLines,
  revealLine,
  focusOnMount = true
}: WorkspaceToolCodeBlockProps & { focusOnMount?: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  const viewport = useRef<HTMLPreElement>(null)
  // Window find mounts with the last reveal request. Only a new risk link should move focus.
  const [initialReveal] = useState(revealLine)
  const warnings = new Set(highlightedLines)
  useLayoutEffect(() => {
    const root = viewport.current
    if (!root || !revealLine) return
    const target = root.querySelector<HTMLElement>('[data-code-line="' + revealLine.line + '"]')
    if (!target) return
    root.scrollTop = target.offsetTop - (root.clientHeight - target.offsetHeight) / 2
    if (focusOnMount || revealLine !== initialReveal) target.focus({ preventScroll: true })
  }, [focusOnMount, initialReveal, code, revealLine])
  return (
    <pre
      aria-label={t('Code')}
      ref={viewport}
      className="relative m-0 min-h-0 flex-1 overflow-auto py-2 font-mono text-xs leading-relaxed"
    >
      {code.split(/\r\n?|\n/).map((text, i) => {
        const line = i + 1
        const marked = warnings.has(line)
        return (
          <span
            key={i}
            tabIndex={-1}
            data-code-line={line}
            data-highlighted={marked}
            className={cn(
              'block w-max min-w-full pe-10 focus-visible:keyboard-focus',
              marked && 'bg-status-warning-foreground/15'
            )}
          >
            <span
              aria-hidden
              className="inline-block min-w-12 select-none pe-2 text-right text-muted-foreground"
            >
              {line}
            </span>
            {text}
          </span>
        )
      })}
    </pre>
  )
}

// Renders code with lazy Shiki highlighting, falling back to plain text before tokens resolve.
const WorkspaceToolCodeBlock = ({
  code: source,
  language,
  className,
  copyable = false,
  showLineNumbers = false,
  highlightedLines,
  revealLine
}: WorkspaceToolCodeBlockProps): React.JSX.Element => {
  const { t } = useTranslation()
  const numbered = showLineNumbers || highlightedLines !== undefined
  const lineCount = useMemo(
    () => (numbered ? source.split(/\r\n?|\n/).length : 0),
    [numbered, source]
  )
  const highlightEnabled = !numbered && Boolean(language) && source.length <= 20_000
  const [highlighted, setHighlighted] = useState<HighlightState | null>(null)
  const copyIdentity = useMemo(() => ({ source }), [source])
  const [copyResult, setCopyResult] = useState<{
    identity: typeof copyIdentity
    success: boolean
  }>()
  const copyRequest = useRef(0)
  const copyTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const copied = copyResult?.identity === copyIdentity && copyResult.success
  const copyFailed = copyResult?.identity === copyIdentity && !copyResult.success
  const copyLabel = copied
    ? t('Copied')
    : copyFailed
      ? t('Could not copy code. Try again.')
      : t('Copy code')
  const normalizedSource = useMemo(() => source.replace(/\r\n?/g, '\n'), [source])
  const highlightKey = createHighlightKey(normalizedSource, language)
  const highlighter = useCodeHighlighter(highlightEnabled)

  useEffect(() => {
    return () => {
      copyRequest.current += 1
      clearTimeout(copyTimer.current)
    }
  }, [copyIdentity])

  const copyCode = useCallback(async () => {
    const request = ++copyRequest.current
    clearTimeout(copyTimer.current)
    setCopyResult(undefined)
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable')
      await navigator.clipboard.writeText(copyIdentity.source)
      if (request !== copyRequest.current) return
      setCopyResult({ identity: copyIdentity, success: true })
      copyTimer.current = setTimeout(() => setCopyResult(undefined), 2000)
    } catch {
      if (request === copyRequest.current) setCopyResult({ identity: copyIdentity, success: false })
    }
  }, [copyIdentity])

  useEffect(() => {
    if (
      !highlightEnabled ||
      !language ||
      !highlighter?.supportsLanguage(language as BundledLanguage)
    )
      return

    let active = true
    const apply = (result: HighlightResult): void => {
      if (active) setHighlighted({ key: highlightKey, result })
    }
    // The highlighter loads languages/themes asynchronously; cached hits return immediately instead.
    const immediate = highlighter.highlight(
      {
        code: normalizedSource,
        language: language as BundledLanguage,
        themes: highlighter.getThemes()
      },
      apply
    )

    if (immediate) queueMicrotask(() => apply(immediate))

    return () => {
      active = false
    }
  }, [normalizedSource, language, highlightKey, highlighter, highlightEnabled])

  // Only paint tokens that match the exact rendered code and language.
  const tokens =
    highlightEnabled &&
    highlighted?.key === highlightKey &&
    tokensMatchSource(highlighted.result.tokens, normalizedSource)
      ? highlighted.result.tokens
      : undefined

  const renderTokens = (line: HighlightResult['tokens'][number]): React.ReactNode =>
    line.map((token, tokenIndex) => {
      const tokenStyle = token.htmlStyle as React.CSSProperties | undefined
      const lightColor = token.color ?? tokenStyle?.color ?? 'currentColor'
      return (
        <span
          key={tokenIndex}
          // Follow the local color-scheme so fixed-light Session Replay stays readable in dark mode.
          style={{
            ...tokenStyle,
            color: `light-dark(${lightColor}, var(--shiki-dark, ${lightColor}))`,
            ...fontStyleToCss(token.fontStyle)
          }}
        >
          {token.content}
        </span>
      )
    })

  return (
    <div
      className={cn(
        'group relative max-h-[320px] overflow-hidden rounded-md border border-border-200 bg-bg-000',
        className
      )}
    >
      {copyable && (
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                data-testid="code-copy-button"
                aria-label={copyLabel}
                onClick={() => void copyCode()}
                className="absolute right-2 top-2 z-10 inline-flex items-center justify-center rounded bg-bg-100/80 p-1.5 text-text-200 backdrop-blur-sm hover:bg-bg-200 hover:text-text-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                <span key={copyLabel} className="button-feedback">
                  {copied ? (
                    <Check
                      className="size-3.5 text-status-success-foreground dark:text-status-success-dark-foreground"
                      aria-hidden
                    />
                  ) : copyFailed ? (
                    <CircleAlert className="size-3.5 text-destructive" aria-hidden />
                  ) : (
                    <Copy className="size-3.5" aria-hidden />
                  )}
                </span>
              </button>
            </TooltipTrigger>
            <TooltipContent>{copyLabel}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}
      {copyable && (
        <span className="sr-only" role="status">
          {copied || copyFailed ? copyLabel : ''}
        </span>
      )}
      {numbered ? (
        <div
          data-testid="tool-code-block"
          data-language={language}
          style={{ height: Math.min(318, Math.ceil(lineCount * 19.5) + 32) }}
        >
          <SourceReader
            sourceDocument
            documentId="review"
            value={source}
            fixedColumns
            language={source.length <= 20000 ? sourceLanguage(language ?? '') : 'text'}
            warningLines={highlightedLines}
            focusLine={revealLine}
            loadingFallback={
              <pre
                aria-label={t('Code')}
                className="size-full overflow-auto whitespace-pre-wrap break-words p-2 pe-10 font-mono text-xs"
              >
                {source}
              </pre>
            }
            findContent={
              <ReviewFallback
                code={source}
                highlightedLines={highlightedLines}
                revealLine={revealLine}
                focusOnMount={false}
              />
            }
            fallback={
              <ReviewFallback
                code={source}
                highlightedLines={highlightedLines}
                revealLine={revealLine}
              />
            }
            contentAttributes={{ 'aria-label': t('Code') }}
            className="rounded-none bg-transparent text-xs [&_.cm-scroller]:leading-[1.625]! [&_.cm-line]:pe-10!"
          />
        </div>
      ) : (
        <pre
          data-testid="tool-code-block"
          data-language={language}
          className="scrollbar-auto-hide m-0 max-h-[320px] overflow-auto px-3 py-2.5 [scrollbar-color:auto]! [scrollbar-width:auto]"
        >
          <code className="block whitespace-pre font-mono text-[12px] leading-relaxed text-text-000">
            {tokens
              ? tokens.map((line, index) => (
                  <Fragment key={index}>
                    {renderTokens(line)}
                    {index < tokens.length - 1 ? '\n' : null}
                  </Fragment>
                ))
              : source}
          </code>
        </pre>
      )}
    </div>
  )
}

export { WorkspaceToolCodeBlock }
