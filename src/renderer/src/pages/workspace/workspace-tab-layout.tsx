import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { MessageSquare, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { useSessionStore } from '@/stores/session-store'
import {
  otherPane,
  tabId,
  tabPane,
  type WorkspacePane,
  type WorkspaceTab
} from '@/stores/workspace-tabs-store'
import { TabPresentationContext } from './workspace-tab-presentation'
export function WorkspaceStrip({
  pane,
  renderPreview
}: {
  pane: WorkspacePane
  renderPreview: (key: WorkspaceTab) => ReactNode
}): React.JSX.Element | null {
  const presentation = useContext(TabPresentationContext)!,
    { layout, dragged, slots, select, start, end, close } = presentation
  const group = layout[pane],
    receiving = !!dragged && tabPane(layout, dragged) === otherPane(pane)
  const names = useSessionStore(
    useShallow((s) =>
      group.tabs.map((key) =>
        key.startsWith('session:') ? s.sessions.find((x) => x.id === tabId(key))?.title : undefined
      )
    )
  )
  const { t } = useTranslation()
  const [over, setOver] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return
    const reveal = (): void => {
      list
        .querySelector<HTMLElement>('[aria-selected="true"]')
        ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    }
    reveal()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(reveal)
    observer.observe(list)
    return () => observer.disconnect()
  }, [slots, pane, group.active])
  const solo = group.tabs.length === 1 && !group.tabs[0].startsWith('preview:')
  if (!slots[pane].strip || ((!group.tabs.length || solo) && !receiving)) return null
  const content = (
    <div
      ref={listRef}
      role="tablist"
      aria-label={pane === 'preview' ? t('Open previews') : t('Sessions')}
      data-testid={pane === 'preview' ? 'preview-tab-strip' : 'conversation-tab-strip'}
      data-tab-drop-target={receiving ? pane : undefined}
      className={`scrollbar-auto-hide flex h-9 min-w-0 flex-1 items-center gap-1 overflow-x-auto rounded-md ${receiving ? 'border border-dashed border-primary/30 bg-primary/5' : ''} ${receiving && over ? 'border-solid bg-primary/10' : ''}`}
      onDragOver={(e) => {
        if (receiving) {
          e.preventDefault()
          e.dataTransfer.dropEffect = 'move'
          setOver(true)
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false)
      }}
      onDrop={(e) => {
        if (
          receiving &&
          dragged &&
          e.dataTransfer.getData('application/x-open-science-workspace-tab') === dragged
        ) {
          e.preventDefault()
          e.stopPropagation()
          end()
          setOver(false)
          select(dragged, pane)
        }
      }}
      onKeyDown={(e) => {
        const tabs = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'))
        const index = tabs.indexOf(e.target as HTMLElement)
        if (index < 0) return
        const dest = {
          ArrowLeft: (index + tabs.length - 1) % tabs.length,
          ArrowRight: (index + 1) % tabs.length,
          Home: 0,
          End: tabs.length - 1
        }[e.key]
        if (dest !== undefined) {
          e.preventDefault()
          select(group.tabs[dest])
          tabs[dest]?.focus()
        } else if (e.key === 'Delete' || e.key === 'Backspace') {
          e.preventDefault()
          close(group.tabs[index])
        }
      }}
    >
      {group.tabs.map((key, index) => (
        <div
          key={key}
          draggable
          onDragStart={(e) => start(key, e)}
          onDragEnd={end}
          className="group flex h-8 shrink-0 items-center rounded-md"
        >
          {key.startsWith('preview:') ? (
            renderPreview(key)
          ) : (
            <div
              className={`flex h-8 max-w-40 items-center gap-1 rounded-md px-1 text-xs ${group.active === key ? 'bg-bg-300' : 'text-text-300 hover:bg-bg-200'}`}
            >
              <button
                role="tab"
                aria-selected={group.active === key}
                tabIndex={group.active === key ? 0 : -1}
                className="flex min-w-0 items-center gap-1 px-1"
                onClick={() => select(key)}
              >
                <MessageSquare className="size-3.5 shrink-0" />
                <span className="truncate">{names[index] ?? t('New conversation')}</span>
              </button>
              <button
                aria-label={t('Close')}
                className={`size-5 ${group.active !== key ? 'opacity-0 group-hover:opacity-100 focus:opacity-100' : ''}`}
                onClick={() => close(key)}
              >
                <X className="size-3.5" />
              </button>
            </div>
          )}
        </div>
      ))}
    </div>
  )
  return createPortal(content, slots[pane].strip)
}

// Keep the portal container stable across moves so tools retain their React and iframe state.
export function PaneContentHost({
  target,
  active,
  className = '',
  children
}: {
  target: HTMLElement | null
  active: boolean
  className?: string
  children: ReactNode
}): React.JSX.Element {
  const [host] = useState(() => document.createElement('div'))
  useLayoutEffect(() => {
    if (!target || target === host.parentNode) return
    const parent = target as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void }
    if (host.isConnected && target.isConnected && parent.moveBefore) parent.moveBefore(host, null)
    else target.appendChild(host)
  }, [host, target])
  useLayoutEffect(() => {
    host.toggleAttribute('hidden', !active)
    host.setAttribute('class', `h-full min-h-0 ${className}`)
  }, [host, active, className])
  useLayoutEffect(() => () => host.remove(), [host])
  return createPortal(children, host)
}
