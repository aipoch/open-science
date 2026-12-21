import {
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/ui/button'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { MessageSquare, X, Plus } from 'lucide-react'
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
import {
  hasWorkspaceStrip,
  TabPresentationContext,
  workspaceTabDragType
} from './workspace-tab-presentation'

type WorkspaceTabDrop = {
  receiving: boolean
  over: boolean
  events: Pick<React.HTMLAttributes<HTMLDivElement>, 'onDragOver' | 'onDragLeave' | 'onDrop'> & {
    'data-tab-drop-target'?: WorkspacePane
  }
}

const useWorkspaceTabDrop = (pane: WorkspacePane, showFeedback = true): WorkspaceTabDrop => {
  const { layout, dragged, select, end } = useContext(TabPresentationContext)!
  const receiving = !!dragged && tabPane(layout, dragged) === otherPane(pane)
  const [over, setOver] = useState(false)
  if (!receiving && over) setOver(false)
  return {
    receiving,
    over: receiving && over,
    events: {
      'data-tab-drop-target': receiving && showFeedback ? pane : undefined,
      onDragOver: (event: DragEvent<HTMLDivElement>): void => {
        if (!receiving || !event.dataTransfer.types.includes(workspaceTabDragType)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        if (showFeedback) setOver(true)
      },
      onDragLeave: (event: DragEvent<HTMLDivElement>): void => {
        if (showFeedback && !event.currentTarget.contains(event.relatedTarget as Node))
          setOver(false)
      },
      onDrop: (event: DragEvent<HTMLDivElement>): void => {
        if (!receiving || event.dataTransfer.getData(workspaceTabDragType) !== dragged) return
        event.preventDefault()
        event.stopPropagation()
        end()
        setOver(false)
        select(dragged, pane)
      }
    }
  }
}

export function WorkspacePaneEmpty({ pane }: { pane: WorkspacePane }): React.JSX.Element {
  const { t } = useTranslation()
  const { events } = useWorkspaceTabDrop(pane, false)
  return (
    <div className="h-full min-h-0 px-2 pt-11 pb-2">
      <div
        data-testid="workspace-pane-empty"
        className="grid size-full min-w-0 grid-rows-[minmax(0,1fr)_auto_minmax(0,2fr)] justify-items-center rounded-lg border border-dashed border-border bg-bg-200/30 px-4 py-2 text-center dark:border-text-300/25 dark:bg-bg-200/55"
        {...events}
      >
        <div className="row-start-2 w-full max-w-sm">
          <h2 className="text-base leading-6 font-semibold text-text-000/[31.5%] contrast-more:text-text-000 dark:text-text-000/35 dark:contrast-more:text-text-000">
            {t('Empty pane')}
          </h2>
          <p className="mt-1 text-[13px] leading-5 text-text-300/40 contrast-more:text-text-300 dark:text-text-300/[38.5%] dark:contrast-more:text-text-300">
            {t('Drag a tab from the other pane to open it here.')}
          </p>
        </div>
      </div>
    </div>
  )
}

export function WorkspaceStrip({
  pane,
  renderPreview
}: {
  pane: WorkspacePane
  renderPreview: (key: WorkspaceTab) => ReactNode
}): React.JSX.Element | null {
  const presentation = useContext(TabPresentationContext)!,
    { layout, dragged, slots, select, start, end, close } = presentation
  const group = layout[pane]
  const names = useSessionStore(
    useShallow((s) =>
      group.tabs.map((key) =>
        key.startsWith('session:') ? s.sessions.find((x) => x.id === tabId(key))?.title : undefined
      )
    )
  )
  const { t } = useTranslation()
  const { receiving, over, events } = useWorkspaceTabDrop(pane)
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
  if (!slots[pane].strip || !hasWorkspaceStrip(layout, pane, dragged)) return null
  const hasTabs = group.tabs.length > 0
  const content = (
    <div
      ref={listRef}
      role={hasTabs ? 'tablist' : undefined}
      aria-label={hasTabs ? (pane === 'preview' ? t('Open previews') : t('Sessions')) : undefined}
      data-testid={pane === 'preview' ? 'preview-tab-strip' : 'conversation-tab-strip'}
      className={`scrollbar-auto-hide flex h-9 min-w-0 flex-1 items-center gap-1 overflow-x-auto rounded-md ${receiving ? 'border border-dashed border-primary/30 bg-primary/5' : ''} ${over ? 'border-solid bg-primary/10' : ''}`}
      {...events}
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
  return createPortal(
    <>
      {content}
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={t('New web page')}
        title={t('New web page')}
        onClick={() =>
          usePreviewWorkbenchStore.getState().openNewBrowserTab(
            {
              id: 'source:' + crypto.randomUUID(),
              type: 'source',
              sessionId: '__sources__',
              url: '',
              title: t('New web page')
            },
            pane
          )
        }
      >
        <Plus />
      </Button>
    </>,
    slots[pane].strip
  )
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
