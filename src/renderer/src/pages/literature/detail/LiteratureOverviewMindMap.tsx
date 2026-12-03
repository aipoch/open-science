import { Fragment, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, Download, FileText } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ZoomControls } from '@/components/ui/zoom-controls'
import {
  buildOverviewMindMapSvg,
  overviewMindMapCurve,
  overviewMindMapLayout,
  type OverviewMindMapPalette,
  type OverviewMindMapRow,
  type OverviewMindMapTextMeasure
} from './literature-overview-mind-map'

const branchStyle = (index: number): CSSProperties => ({
  backgroundColor: `color-mix(in srgb, var(--chart-${index + 1}) 7%, var(--card))`,
  borderColor: `color-mix(in srgb, var(--chart-${index + 1}) 55%, var(--border))`
})

// Rasterizing one local color pixel resolves computed hsl/oklch/color-mix values to portable RGB.
// The canvas contains only CSS colors, so exporting does not depend on external fonts or resources.
function exportPalette(
  canvas: HTMLElement,
  center: HTMLElement,
  branches: HTMLElement[]
): { palette: OverviewMindMapPalette; measure: OverviewMindMapTextMeasure } {
  const pixel = document.createElement('canvas')
  pixel.width = pixel.height = 1
  const context = pixel.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('Color resolution is unavailable.')
  const color = (value: string): string => {
    context.clearRect(0, 0, 1, 1)
    context.fillStyle = value
    context.fillRect(0, 0, 1, 1)
    const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data
    return `rgba(${red}, ${green}, ${blue}, ${alpha! / 255})`
  }
  const canvasStyle = getComputedStyle(canvas)
  const centerStyle = getComputedStyle(center)
  let currentWeight: boolean | undefined
  const measure: OverviewMindMapTextMeasure = (text, bold) => {
    if (currentWeight !== bold) {
      context.font = `${bold ? 600 : 400} 14px ${canvasStyle.fontFamily}`
      currentWeight = bold
    }
    return context.measureText(text).width
  }
  return {
    measure,
    palette: {
      background: color(canvasStyle.backgroundColor),
      foreground: color(canvasStyle.color),
      centerFill: color(centerStyle.backgroundColor),
      centerBorder: color(centerStyle.borderColor),
      fontFamily: canvasStyle.fontFamily,
      branches: branches.map((branch) => {
        const style = getComputedStyle(branch)
        return { fill: color(style.backgroundColor), stroke: color(style.borderColor) }
      })
    }
  }
}

export function LiteratureOverviewMindMap({
  title,
  rows,
  metadata,
  saving,
  onExport,
  active = true
}: {
  active?: boolean
  title: string
  rows: readonly OverviewMindMapRow[]
  metadata: readonly string[]
  saving: boolean
  onExport: (buildSvg: () => string) => Promise<void>
}): React.JSX.Element {
  const { t } = useTranslation()
  const contentKey = JSON.stringify([title, rows])
  const [selection, setSelected] = useState<{
    branch: number
    topic?: number
    contentKey: string
  } | null>(null)
  // Invalidate selected details when regeneration replaces the displayed content.
  const selected = selection?.contentKey === contentKey ? selection : null
  const [zoom, setZoom] = useState(1)
  const canvas = useRef<HTMLDivElement>(null)
  const center = useRef<HTMLDivElement>(null)
  const branches = useRef<HTMLElement[]>([])
  const viewport = useRef<HTMLDivElement>(null)
  const [inlineDetail, setInlineDetail] = useState(true)
  const [canScrollVertically, setCanScrollVertically] = useState(false)
  const detailHeading = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => {
    const frame = viewport.current
    if (!frame || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const frameEntry = entries.find((entry) => entry.target === frame)
      if (frameEntry) setInlineDetail(frameEntry.contentRect.width < 640)
      setCanScrollVertically(frame.scrollHeight > frame.clientHeight)
    })
    observer.observe(frame)
    if (canvas.current) observer.observe(canvas.current)
    return () => observer.disconnect()
  }, [])
  const scrollPosition = useRef({ left: 0, top: 0 })
  const revealDetail = useRef(false)
  const detailId = useId()
  useLayoutEffect(() => {
    if (active && viewport.current) {
      viewport.current.scrollLeft = scrollPosition.current.left
      viewport.current.scrollTop = scrollPosition.current.top
    }
  }, [active])
  const layout = overviewMindMapLayout(rows)
  const hasTopics = rows.some((row) => row[2]?.length)
  const selectedRow = selected ? rows[selected.branch] : undefined
  const selectedTopic =
    selected?.topic === undefined ? undefined : selectedRow?.[2]?.[selected.topic]
  const selectedId = selected
    ? `${detailId}-${selected.branch}${selected.topic === undefined ? '' : `-topic-${selected.topic}`}`
    : undefined
  useLayoutEffect(() => {
    if (!revealDetail.current) return
    revealDetail.current = false
    if (!active || !selectedId) return
    const nearest = { block: 'nearest', inline: 'nearest', behavior: 'instant' } as const
    // The heading’s scroll margin reserves its bottom gap and two lines of body text.
    if (!inlineDetail) detailHeading.current?.scrollIntoView(nearest)
    document.getElementById(selectedId)?.scrollIntoView(nearest)
  }, [active, inlineDetail, selectedId])
  const detailPanel = selectedRow ? (
    <section
      id={detailId}
      role="region"
      aria-labelledby={selectedId}
      className={
        inlineDetail
          ? 'min-w-0 pl-[1em] pr-2 pb-2'
          : 'min-w-0 rounded-lg border border-border bg-card p-3'
      }
    >
      {!inlineDetail && (
        <h4
          ref={detailHeading}
          className="mb-2 scroll-mb-14 text-sm font-medium [overflow-wrap:anywhere]"
        >
          {selectedTopic?.label ?? selectedRow[0]}
        </h4>
      )}
      <p
        className={`whitespace-pre-wrap text-sm leading-6 [overflow-wrap:anywhere] ${inlineDetail ? 'text-foreground' : 'text-muted-foreground'}`}
      >
        {selectedTopic?.detail ?? selectedRow[1]}
      </p>
      {selectedTopic ? (
        <figure className="mt-3 border-l-2 border-border pl-3">
          <blockquote
            className={`whitespace-pre-wrap text-sm leading-6 [overflow-wrap:anywhere] ${inlineDetail ? 'text-muted-foreground' : ''}`}
          >
            {selectedTopic.evidence.quote}
          </blockquote>
          <figcaption className="mt-1 text-xs text-muted-foreground">
            {selectedTopic.sourceLabel}
          </figcaption>
        </figure>
      ) : null}
    </section>
  ) : null
  const save = (): Promise<void> =>
    onExport(() => {
      const { palette, measure } = exportPalette(canvas.current!, center.current!, branches.current)
      return buildOverviewMindMapSvg(title, rows, palette, measure, metadata)
    })
  const boxStyle = (box: { x: number; y: number; width: number; height: number }): CSSProperties =>
    ({
      '--node-left': `${(box.x / layout.width) * 100}%`,
      '--node-top': `${(box.y / layout.height) * 100}%`,
      '--node-width': `${(box.width / layout.width) * 100}%`,
      '--node-height': `${(box.height / layout.height) * 100}%`
    }) as CSSProperties
  // Fit columns to the viewport without shrinking text or row heights. The SVG follows the same axes.
  // Inline details start after space-y-1; reserve that gap plus one leading-6 body line.
  const nodePosition =
    'aria-expanded:scroll-mb-7 @min-[640px]/mindmap:aria-expanded:scroll-mb-0 relative w-full @min-[640px]/mindmap:absolute @min-[640px]/mindmap:left-[var(--node-left)] @min-[640px]/mindmap:top-[var(--node-top)] @min-[640px]/mindmap:w-[var(--node-width)] @min-[640px]/mindmap:h-[var(--node-height)]'
  return (
    <div className="mt-3 min-w-0 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <ZoomControls
            onZoomIn={() => setZoom((value) => Math.min(2, value + 0.25))}
            onZoomOut={() => setZoom((value) => Math.max(0.5, value - 0.25))}
            onReset={() => setZoom(1)}
            canZoomIn={zoom < 2}
            canZoomOut={zoom > 0.5}
          />
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={saving}
          onClick={() => void save()}
        >
          <Download className="size-3.5" aria-hidden="true" />
          {t('Export full overview as SVG')}
        </Button>
      </div>
      <div
        ref={viewport}
        onFocus={(event) => {
          const node = event.target
          const frame = event.currentTarget
          if (
            node === frame ||
            !node.matches(':focus-visible') ||
            (frame.scrollWidth <= frame.clientWidth && frame.scrollHeight <= frame.clientHeight)
          )
            return
          node.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: 'instant' })
        }}
        onScroll={(event) => {
          if (active)
            scrollPosition.current = {
              left: event.currentTarget.scrollLeft,
              top: event.currentTarget.scrollTop
            }
        }}
        className={`@container/mindmap overflow-auto ${canScrollVertically ? 'overscroll-y-contain' : ''} [scrollbar-gutter:stable] rounded-lg border border-border bg-card focus-visible:keyboard-focus focus-visible:-outline-offset-2 ${inlineDetail ? '' : 'max-h-[max(8rem,calc(100dvh-7rem))]'}`}
        tabIndex={0}
        role="region"
        aria-label={t('Mind map')}
      >
        <div
          ref={canvas}
          className="relative space-y-4 bg-card p-4 text-foreground w-[var(--compact-width)] @min-[640px]/mindmap:w-[var(--map-width)] @min-[640px]/mindmap:h-[var(--map-height)] @min-[640px]/mindmap:space-y-0 @min-[640px]/mindmap:p-0"
          style={
            {
              '--compact-width': `${100 * zoom}%`,
              '--map-width': `calc(min(100cqw, ${layout.width}px) * ${zoom})`,
              '--map-height': `${layout.height * zoom}px`,
              fontSize: `${14 * zoom}px`
            } as CSSProperties
          }
        >
          <svg
            className="pointer-events-none absolute inset-0 hidden size-full @min-[640px]/mindmap:block"
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {layout.branches.map((branch, index) => (
              <g key={index}>
                {[
                  overviewMindMapCurve(layout.center, branch),
                  ...layout.topics[index]!.map((topic) => overviewMindMapCurve(branch, topic))
                ].map((curve, curveIndex) => (
                  <path
                    key={curveIndex}
                    d={curve}
                    fill="none"
                    stroke={`color-mix(in srgb, var(--chart-${index + 1}) 55%, var(--border))`}
                    strokeWidth={1.5}
                  />
                ))}
              </g>
            ))}
          </svg>
          <div
            ref={center}
            role="img"
            aria-label={title}
            title={title}
            className={`border-primary/30 bg-primary/5 ${inlineDetail ? 'sr-only' : `${nodePosition} flex items-center justify-center rounded-xl border px-[0.6em] text-center font-medium leading-snug [overflow-wrap:anywhere]`}`}
            style={boxStyle(layout.center)}
          >
            <span className="line-clamp-4">{title}</span>
          </div>
          {rows.map(([heading, , topics = []], index) => {
            const open = selected?.branch === index && selected.topic === undefined
            return (
              <div key={index} className="space-y-1 @min-[640px]/mindmap:contents">
                <Button
                  ref={(element) => {
                    if (element) branches.current[index] = element
                  }}
                  type="button"
                  variant="ghost"
                  id={`${detailId}-${index}`}
                  title={heading}
                  aria-expanded={open}
                  aria-controls={open ? detailId : undefined}
                  className={`group ${nodePosition} h-auto min-h-[3.15em] py-[0.45em] @min-[640px]/mindmap:min-h-0 @min-[640px]/mindmap:py-0 justify-start ${inlineDetail ? 'w-fit max-w-full rounded-md border-0 border-l-[3px]' : 'rounded-none border-0 border-b'} px-[0.65em] text-left text-[1em] font-medium leading-snug whitespace-normal hover:text-primary aria-expanded:hover:text-primary ${open ? 'ring-1 ring-primary/20' : ''}`}
                  style={{ ...boxStyle(layout.branches[index]!), ...branchStyle(index) }}
                  onClick={() => {
                    revealDetail.current = !open
                    setSelected(open ? null : { branch: index, contentKey })
                  }}
                >
                  <span
                    className={`[overflow-wrap:anywhere] ${inlineDetail && open ? '' : 'line-clamp-2'}`}
                  >
                    {heading}
                  </span>
                  {inlineDetail && (
                    <FileText aria-hidden="true" className="size-[1em] text-muted-foreground" />
                  )}
                </Button>
                {inlineDetail && open && detailPanel}
                {topics.map((topic, topicIndex) => {
                  const topicOpen = selected?.branch === index && selected.topic === topicIndex
                  return (
                    <Fragment key={topicIndex}>
                      <Button
                        type="button"
                        variant={inlineDetail ? 'ghost' : 'outline'}
                        id={`${detailId}-${index}-topic-${topicIndex}`}
                        title={topic.label}
                        aria-expanded={topicOpen}
                        aria-controls={topicOpen ? detailId : undefined}
                        className={`group ${nodePosition} h-auto min-h-[3.15em] py-[0.45em] @min-[640px]/mindmap:min-h-0 @min-[640px]/mindmap:py-0 justify-start rounded-md px-[1em] @min-[640px]/mindmap:px-[0.7em] text-left text-[1em] font-normal leading-snug whitespace-normal aria-expanded:bg-primary/5 ${inlineDetail ? 'border-0 hover:bg-muted/50 aria-expanded:font-medium aria-expanded:text-primary' : topicOpen ? 'border-primary bg-primary/5 ring-1 ring-primary/20 hover:border-primary hover:bg-primary/5' : 'border-border bg-card hover:border-foreground/20 hover:bg-card'}`}
                        style={boxStyle(layout.topics[index]![topicIndex]!)}
                        onClick={() => {
                          revealDetail.current = !topicOpen
                          setSelected(
                            topicOpen ? null : { branch: index, topic: topicIndex, contentKey }
                          )
                        }}
                      >
                        <span
                          className={`[overflow-wrap:anywhere] ${inlineDetail && topicOpen ? '' : 'line-clamp-2'}`}
                        >
                          {topic.label}
                        </span>
                        {inlineDetail && (
                          <ChevronDown
                            aria-hidden="true"
                            className="ml-auto size-[1em] shrink-0 -rotate-90 text-muted-foreground group-aria-expanded:rotate-0"
                          />
                        )}
                      </Button>
                      {inlineDetail && topicOpen && detailPanel}
                    </Fragment>
                  )
                })}
              </div>
            )
          })}
        </div>
      </div>
      {!hasTopics ? (
        <p className="text-xs text-muted-foreground">
          {t('Regenerate the overview to add article-specific topics.')}
        </p>
      ) : null}
      {selected === null ? (
        <p className="text-xs text-muted-foreground">
          {hasTopics
            ? t('Choose a topic or category to read more.')
            : t('Choose a branch to read its overview.')}
        </p>
      ) : inlineDetail ? null : (
        detailPanel
      )}
    </div>
  )
}
