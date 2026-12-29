import { tokensMatchSource } from '@/components/source-editor/source-tokens'
import type { HighlightResult } from '@streamdown/code'
import type { BundledLanguage } from 'shiki'
import { useEffect, useState } from 'react'

import { cn } from '@/lib/utils'
import { useCodeHighlighter } from '@/components/streamdown/use-code-highlighter'
import { cachedOffThreadHighlight, highlightOffThread } from './code-highlight-worker-client'
import { markHighlighted, scheduleIdleHighlight, wasHighlighted } from './deferred-highlight'

const MAX_HIGHLIGHT_BYTES = 256 * 1024

type HighlightedCodeLinesProps = {
  code: string
  language?: string
  startingLineNumber?: number
  highlightLine?: number
  rowClassName?: string
  rowStyle?: React.CSSProperties
  lineNumberClassName?: string
  contentClassName?: string
  // Highlight in a worker (or, without one, only while idle and not scrolling) for virtualized lists.
  deferHighlight?: boolean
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

// Shared read-only line renderer for preview surfaces. It keeps highlighting optional so large,
// unknown, or unsupported languages fall back to selectable plain text without blocking preview.
const HighlightedCodeLines = ({
  code,
  language,
  highlightLine,
  startingLineNumber = 1,
  rowClassName,
  rowStyle,
  lineNumberClassName,
  contentClassName,
  deferHighlight = false
}: HighlightedCodeLinesProps): React.JSX.Element => {
  const [highlighted, setHighlighted] = useState<{ key: string; result: HighlightResult } | null>(
    null
  )
  const source = code.replace(/\0/g, '').replace(/\r\n/g, '\n')
  const highlightKey = language ? `${language}\0${source}` : ''
  const lines = source.length > 0 ? source.split(/\r?\n/) : ['']
  const isWithinHighlightLimit = language
    ? new TextEncoder().encode(source).byteLength <= MAX_HIGHLIGHT_BYTES
    : false
  const highlighter = useCodeHighlighter(Boolean(language) && isWithinHighlightLimit)
  const shouldHighlight = Boolean(
    isWithinHighlightLimit && language && highlighter?.supportsLanguage(language as BundledLanguage)
  )

  useEffect(() => {
    if (!shouldHighlight) return

    let active = true
    const apply = (result: HighlightResult): void => {
      markHighlighted(highlightKey)
      if (active) setHighlighted({ key: highlightKey, result })
    }
    const start = (): void => {
      const immediate = highlighter?.highlight(
        {
          code: source,
          language: language as BundledLanguage,
          themes: highlighter.getThemes()
        },
        apply
      )

      if (immediate) queueMicrotask(() => apply(immediate))
    }
    const startOnMainThread = (): (() => void) | undefined => {
      if (deferHighlight && !wasHighlighted(highlightKey)) return scheduleIdleHighlight(start)
      start()
      return undefined
    }
    // Keep a cache hit in state: the shared worker cache is bounded, so a row that stays mounted
    // must not depend on the entry surviving until its next render.
    const cached = deferHighlight ? cachedOffThreadHighlight(highlightKey) : undefined
    if (cached) {
      queueMicrotask(() => apply(cached))
      return () => {
        active = false
      }
    }
    let cancel: (() => void) | undefined
    const offThread = deferHighlight
      ? highlightOffThread(highlightKey, source, language as string)
      : undefined
    if (offThread) {
      cancel = offThread.cancel
      offThread.promise.then(apply, () => {
        if (active) cancel = startOnMainThread()
      })
    } else {
      cancel = startOnMainThread()
    }

    return () => {
      active = false
      cancel?.()
    }
  }, [deferHighlight, highlightKey, language, shouldHighlight, source, highlighter])

  // A remounted row reuses the worker's result in its first render instead of flashing plain text.
  const current =
    highlighted?.key === highlightKey
      ? highlighted.result
      : deferHighlight && highlightKey
        ? cachedOffThreadHighlight(highlightKey)
        : undefined
  const tokens = current && tokensMatchSource(current.tokens, source) ? current.tokens : undefined
  const lineNumberStyle = rowStyle
    ? undefined
    : { minWidth: `${String(startingLineNumber + lines.length - 1).length + 2}ch` }

  return (
    <>
      {lines.map((line, index) => {
        return (
          <div
            key={`${index}-${line}`}
            className={cn(
              rowClassName,
              highlightLine === startingLineNumber + index && 'bg-danger-900'
            )}
            style={rowStyle}
          >
            <span
              data-testid="source-line-number"
              className={cn('select-none text-right text-text-300', lineNumberClassName)}
              style={lineNumberStyle}
              aria-hidden="true"
            >
              {startingLineNumber + index}
            </span>
            <span className={cn('whitespace-pre-wrap break-words text-text-000', contentClassName)}>
              {tokens?.[index]?.map((token, tokenIndex) => {
                const tokenStyle = token.htmlStyle as React.CSSProperties | undefined
                const lightColor = token.color ?? tokenStyle?.color ?? 'currentColor'
                return (
                  <span
                    key={tokenIndex}
                    data-testid="source-code-token"
                    // A fixed-light Replay inside a dark app must use its own color-scheme.
                    style={{
                      ...tokenStyle,
                      color: `light-dark(${lightColor}, var(--shiki-dark, ${lightColor}))`,
                      ...fontStyleToCss(token.fontStyle)
                    }}
                  >
                    {token.content}
                  </span>
                )
              }) ??
                (line || '\u00a0')}
            </span>
          </div>
        )
      })}
    </>
  )
}

export { HighlightedCodeLines }
