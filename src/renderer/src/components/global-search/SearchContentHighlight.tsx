import { SourceSearchQuery } from '../source-editor/source-document'
import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { searchContentRanges } from './search-content-ranges'

const HIGHLIGHT_NAME = 'global-search-content'

const scrollToRange = (range: Range): void => {
  let parent = range.startContainer.parentElement
  while (parent) {
    const style = getComputedStyle(parent)
    if (/(auto|scroll)/.test(style.overflowY) && parent.scrollHeight > parent.clientHeight) {
      const rect = range.getBoundingClientRect()
      const viewport = parent.getBoundingClientRect()
      parent.scrollTop += rect.top - viewport.top - parent.clientHeight / 2 + rect.height / 2
    }
    if (/(auto|scroll)/.test(style.overflowX) && parent.scrollWidth > parent.clientWidth) {
      const rect = range.getBoundingClientRect()
      const viewport = parent.getBoundingClientRect()
      if (rect.left < viewport.left || rect.right > viewport.right)
        parent.scrollLeft += rect.left - viewport.left - parent.clientWidth / 2
    }
    if (parent.classList.contains('search-detail-content')) break
    parent = parent.parentElement
  }
}

export const SearchContentHighlight = ({
  query,
  children,
  className
}: {
  query: string
  children: ReactNode
  className?: string
}): React.JSX.Element => {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const root = ref.current
    if (!root) return
    let ranges: Range[] = []
    let positioned = false
    let canceled = false
    let frame: number | undefined
    const highlight =
      typeof Highlight !== 'undefined' && globalThis.CSS?.highlights
        ? (CSS.highlights.get(HIGHLIGHT_NAME) ?? new Highlight())
        : undefined
    if (highlight) CSS.highlights.set(HIGHLIGHT_NAME, highlight)
    const viewport = root.closest<HTMLElement>('.search-detail-content')
    if (viewport) viewport.scrollTop = 0
    const position = (): void => {
      if (!canceled && !positioned && ranges[0]) {
        scrollToRange(ranges[0])
        positioned = true
      }
    }
    const update = (): void => {
      ranges.forEach((range) => highlight?.delete(range))
      ranges = query.trim() ? searchContentRanges(root, query) : []
      ranges.forEach((range) => highlight?.add(range))
      let sourceMatchCount = 0
      for (const element of root.querySelectorAll<HTMLElement>('[data-source-matches]')) {
        if (!element.closest('[hidden]')) {
          sourceMatchCount += Number(element.dataset.sourceMatches ?? 0)
        }
      }
      root.dataset.searchMatchCount = String(ranges.length + sourceMatchCount)
      if (!positioned && ranges[0]) {
        const animations = root.closest('.global-search-body')?.getAnimations?.() ?? []
        if (animations.length)
          void Promise.all(animations.map((animation) => animation.finished.catch(() => {}))).then(
            position
          )
        else position()
      }
    }
    update()
    // File reads and optional Markdown renderers finish after the initial mount.
    const observer = new MutationObserver((records) => {
      if (
        records.every((r) => {
          if (r.type === 'attributes') return false
          const element = r.target instanceof Element ? r.target : r.target.parentElement
          return Boolean(element?.closest('[data-source-matches], .cm-editor'))
        })
      )
        return
      if (frame !== undefined) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        update()
      })
    })
    observer.observe(root, {
      attributes: true,
      attributeFilter: ['data-source-matches', 'hidden'],
      subtree: true,
      childList: true,
      characterData: true
    })
    return () => {
      canceled = true
      observer.disconnect()
      if (frame !== undefined) cancelAnimationFrame(frame)
      ranges.forEach((range) => highlight?.delete(range))
      if (highlight?.size === 0) CSS.highlights.delete(HIGHLIGHT_NAME)
    }
  }, [query])
  return (
    <div ref={ref} className={className}>
      <SourceSearchQuery.Provider value={query}>{children}</SourceSearchQuery.Provider>
    </div>
  )
}
