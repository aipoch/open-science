import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { Pencil, Unlink2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'

// Imported and edited links are inert spans. Delegate hover to the editing host so new,
// moved, or restored links do not need listeners (or focusable controls) inside the text.
export function ManuscriptLinkHover({
  editor,
  viewport,
  onAction,
  onVisibilityChange
}: {
  editor: RefObject<HTMLDivElement | null>
  viewport: RefObject<HTMLDivElement | null>
  onAction: (link: HTMLElement, action: 'edit' | 'remove') => void
  onVisibilityChange?: (visible: boolean) => void
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const [target, setTarget] = useState<HTMLElement | null>(null)
  const visible = target !== null
  const bubble = useRef<HTMLDivElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => {
    onVisibilityChange?.(visible)
    return () => onVisibilityChange?.(false)
  }, [onVisibilityChange, visible])
  function keep(): void {
    clearTimeout(timer.current)
  }
  const leave = useCallback((): void => {
    keep()
    timer.current = setTimeout(() => setTarget(null), 180)
  }, [])
  useEffect(() => {
    const host = editor.current!,
      port = viewport.current!,
      doc = host.ownerDocument
    function close(): void {
      keep()
      setTarget(null)
    }
    function over(event: PointerEvent): void {
      if (event.buttons || event.pointerType === 'touch') return
      const link =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>('[data-markdown-link]')
          : null
      if (link && host.contains(link)) {
        keep()
        setTarget(link)
      }
    }
    function out(event: PointerEvent): void {
      if (!(event.target instanceof Element) || !event.target.closest('[data-markdown-link]'))
        return
      if (event.relatedTarget instanceof Node && bubble.current?.contains(event.relatedTarget))
        return
      leave()
    }
    function outside(event: Event): void {
      if (!(event.target instanceof Node) || !bubble.current?.contains(event.target)) close()
    }
    const controller = new AbortController(),
      { signal } = controller
    host.addEventListener('pointerover', over, { signal })
    host.addEventListener('pointerout', out, { signal })
    host.addEventListener('input', close, { signal })
    host.addEventListener('compositionstart', close, { signal })
    port.addEventListener('scroll', close, { signal, passive: true })
    doc.addEventListener('pointerdown', outside, { signal, capture: true })
    doc.addEventListener('keydown', outside, { signal })
    doc.defaultView?.addEventListener('blur', close, { signal })
    return () => {
      controller.abort()
      keep()
    }
  }, [editor, viewport, leave])
  useLayoutEffect(() => {
    if (!target) return
    const panel = bubble.current!,
      port = viewport.current!
    function position(): void {
      if (!target || !port.contains(target) || !target.hasAttribute('data-markdown-link')) {
        setTarget(null)
        return
      }
      const r = target.getBoundingClientRect(),
        v = port.getBoundingClientRect(),
        p = panel.getBoundingClientRect()
      if (r.bottom <= v.top || r.top >= v.bottom) {
        setTarget(null)
        return
      }
      panel.style.left = `${Math.max(4, Math.min(r.left - v.left, v.width - p.width - 4))}px`
      const above = r.top - v.top - p.height - 5
      panel.style.top = `${above >= 4 ? above : Math.max(4, Math.min(r.bottom - v.top + 5, v.height - p.height - 4))}px`
    }
    position()
    const resize = new ResizeObserver(position)
    resize.observe(port)
    resize.observe(panel)
    return () => resize.disconnect()
  }, [target, viewport])
  if (!target) return null
  return (
    <div
      ref={bubble}
      role="group"
      aria-label={t('Link')}
      className="ms-link-hover"
      onPointerEnter={keep}
      onPointerLeave={leave}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          setTarget(null)
          editor.current?.focus({ preventScroll: true })
        }
      }}
    >
      <span className="ms-hover-address" dir="auto" title={target.dataset.markdownLink}>
        {target.dataset.markdownLink}
      </span>
      <TooltipProvider>
        {(['edit', 'remove'] as const).map((action) => {
          const label = action === 'edit' ? t('Edit link') : t('Remove link'),
            Icon = action === 'edit' ? Pencil : Unlink2
          return (
            <Tooltip key={action}>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label={label}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    keep()
                    setTarget(null)
                    if (
                      editor.current?.contains(target) &&
                      target.hasAttribute('data-markdown-link')
                    )
                      onAction(target, action)
                  }}
                >
                  <Icon size={16} aria-hidden="true" />
                </button>
              </TooltipTrigger>
              <TooltipContent>{label}</TooltipContent>
            </Tooltip>
          )
        })}
      </TooltipProvider>
    </div>
  )
}
