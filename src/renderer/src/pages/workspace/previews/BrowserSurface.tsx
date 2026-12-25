import { copyText } from '@/lib/clipboard'
import { ActionMenuProviderContext } from '@/components/action-menu/action-menu-context'
import { BrowserFailure, BrowserLoading } from './BrowserFailure'
import { ActionMenuTarget, ActionMenuProvider, useActionMenu } from '@/components/action-menu'
import { PreviewActionMenuAdapterProvider } from '../preview-actions/preview-action-adapter'
import {
  PREVIEW_CAPABILITY_CATALOG,
  BROWSER_MENU_RECIPE,
  type PreviewActionBindings,
  type PreviewCapabilityId,
  shouldHandlePreviewContextMenu
} from '../preview-actions/preview-action-model'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { HostedBrowser, type HostedControls } from './HostedBrowser'
import {
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useLayoutEffect,
  type ReactNode
} from 'react'
import { X, FolderPlus, FileArchive, Minimize } from 'lucide-react'
import { useSettingsStore } from '@/stores/settings-store'
import { BrowserNavigation, type BrowserStep } from './BrowserNavigation'
import { BrowserFileContext } from './browser-file-context'
import { useBrowserBranches, type Engine, type Context, type History } from './use-browser-branches'
import { useBrowserVisits } from './use-browser-visits'
import { readBrowserLibrary } from './browser-library'
import type { PreviewSourceItem } from '@/stores/preview-workbench-contract'
import { useTranslation } from 'react-i18next'
import type { WebviewTag } from 'electron'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Alert } from '@/components/ui/alert'
import {
  browserDocumentForItem,
  usePreviewWorkbenchStore,
  type PreviewFileItem
} from '@/stores/preview-workbench-store'
import {
  applicationOrigin,
  applicationPartition,
  type BrowserGuestEvent
} from '../../../../../shared/source-preview'
import type { ManagedPreviewResource } from '../../../../../shared/preview-resources'
import { browserAddress, type BrowserDocument } from '../../../../../shared/browser-navigation'
import { SourceWebview } from './SourceWebview'

export function BrowserSurface(props: Parameters<typeof BrowserContent>[0]): React.JSX.Element {
  const provider = useContext(ActionMenuProviderContext)
  return provider ? (
    <BrowserContent {...props} />
  ) : (
    <ActionMenuProvider>
      <BrowserContent {...props} />
    </ActionMenuProvider>
  )
}

function BrowserContent({
  item,
  resource,
  browserZip,
  toolbar,
  source,
  sourceVisible = false,
  onClose,
  introduction,
  onFilmReady,
  addResources,
  activeTab = true
}: {
  item: PreviewFileItem | PreviewSourceItem
  resource?: ManagedPreviewResource
  browserZip?: string
  onClose?: () => void
  addResources?: (folder: boolean) => void
  onFilmReady?: (duration?: number) => void
  introduction?: {
    image?: (
      message: import('../../../../../shared/source-preview').FrameImageMessage,
      reply: (chunk: import('../../../../../shared/browser-command').ImageChunk) => Promise<void>
    ) => void
    open: (destination: string) => void
  }
  activeTab?: boolean
  sourceVisible?: boolean
  toolbar?: ReactNode
  source?: ReactNode
}): React.JSX.Element {
  const { t } = useTranslation()
  const fileOwner = useContext(BrowserFileContext)
  const tools = item.type === 'file' ? fileOwner : undefined
  const container = useRef<HTMLDivElement>(null)
  const [zoom, setZoom] = useState(() => readBrowserLibrary().zoom)
  const [find, setFind] = useState(false)
  const application = resource?.application
  const origin = application ? applicationOrigin(application.id, window.api.platform) : ''
  const initial = application
    ? origin + '/' + application.path.split('/').map(encodeURIComponent).join('/')
    : ''
  const chapter = item.type === 'file' ? item.browserChapter?.path : undefined
  const child = item.type === 'source' ? item.child : undefined
  const direct = item.type === 'source' ? item.url || (child ? 'about:blank' : '') : ''
  const [popup, setPopup] = useState<PreviewSourceItem>()
  const { openMenu } = useActionMenu()
  const menuTarget = 'browser:' + item.id
  const [operationError, setOperationError] = useState<string>()
  const reportFailure = useCallback(
    (): void => setOperationError(t('Something went wrong. Try again.')),
    [t]
  )
  const [copyError, setCopyError] = useState<string>()
  const copyLink = (url: string): Promise<void> => copyText(url).catch(() => setCopyError(url))
  const [missing, setMissing] = useState<string>()
  const [transferError, setTransferError] = useState(false)
  const original = item.type === 'file' ? item.name : undefined
  const hosted = Boolean(document.documentElement.dataset.browserClient)
  const hostedFile = useRef<HostedControls | null>(null)
  const fallbackHost = useRef<HostedControls | null>(null)
  const fallbackGuest = useRef<WebviewTag | null>(null)
  const {
    active,
    contexts,
    parked,
    pending,
    boundary,
    fileRef,
    update,
    setActive,
    startWeb,
    discardForward,
    restoreBranch,
    resume,
    handleLoad
  } = useBrowserBranches(application?.id, initial, chapter ? origin + chapter : initial, direct)
  const hostedWeb = contexts.web?.host ?? fallbackHost
  const webRef = contexts.web?.native ?? fallbackGuest
  const [clearSite, setClearSite] = useState<string>()
  const current = contexts[active]!
  const history = current.history
  const entry = history?.entries[history.index]
  const committed =
    current.load && current.load.phase !== 'loading' ? current.load.currentUrl : undefined
  const location =
    entry?.url ??
    (active === 'web' && committed && browserAddress(committed) ? committed : current.url)
  const site = hosted && active === 'web' && entry ? browserAddress(entry.url)?.origin : undefined
  const file = !current.paused && active === 'file' && location.split(/[?#]/, 1)[0] === initial
  const showSource = file && sourceVisible
  useEffect(() => {
    // Escape leaves browser fullscreen before the owning dialog handles it.
    const escape = (event: KeyboardEvent): void => {
      const target = document.fullscreenElement
      if (
        !target ||
        event.key !== 'Escape' ||
        (target !== container.current && target !== webRef.current && target !== fileRef.current)
      )
        return
      event.preventDefault()
      event.stopImmediatePropagation()
      void document.exitFullscreen().catch(reportFailure)
    }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  }, [webRef, fileRef, reportFailure])
  const online = browserAddress(location)?.href
  const place = useBrowserVisits({
    active,
    activeTab,
    current,
    applicationId: application?.id,
    origin,
    file,
    item,
    online
  })
  const attach = tools?.attach
  useLayoutEffect(() => {
    attach?.(file ? 'file' : 'web')
    return () => attach?.(undefined)
  }, [attach, file])
  const loading = !current.paused && (pending || current.load?.phase === 'loading')
  const ref = hosted
    ? active === 'file'
      ? hostedFile
      : hostedWeb
    : active === 'file'
      ? fileRef
      : webRef
  const displayAddress = (): string => {
    if (!origin || !location.startsWith(origin + '/'))
      return online ?? (location ? t('Web page') : '')
    const path = location.slice(origin.length + 1)
    try {
      return decodeURI(path)
    } catch {
      return path
    }
  }
  const address = displayAddress()
  const [generation] = useState(
    () =>
      usePreviewWorkbenchStore.getState().items.find((i) => i.id === item.id)?.browser?.generation
  )
  const commit = useEffectEvent((current: History['entries'][number]): void => {
    if (generation === undefined) return
    const { url, title, method } = current
    const document: BrowserDocument =
      initial && url.split(/[?#]/, 1)[0] === initial
        ? browserDocumentForItem(item)!
        : browserAddress(url)
          ? { kind: 'web', url, method: method ?? 'unknown' }
          : { kind: 'temporary', label: title }
    usePreviewWorkbenchStore
      .getState()
      .commitBrowserDocument(item.id, generation, { document, title })
  })
  const switchTo = (engine: Engine): void => {
    setFind(false)
    setActive(engine)
  }
  const openChapter = (path: string, background: boolean): void => {
    if (item.type !== 'file' || !application || !path.startsWith('/')) return
    usePreviewWorkbenchStore
      .getState()
      .openLinkedBrowserTab(
        { ...item, browserChapter: { path, zip: browserZip } },
        item.id,
        background
      )
  }
  const loadURL = (url: string): void => {
    const guest = ref.current
    setOperationError(undefined)
    void guest?.loadURL(url).catch(() => {
      // Electron also rejects loadURL for navigations handled by SourceWebview's
      // did-fail-load (including cancellations). Only a failed host command needs a notice.
      if (hosted && guest === ref.current) reportFailure()
    })
  }
  const openWeb = (url: string): void => {
    if (active === 'file' && url.startsWith('/')) {
      loadURL(hosted ? url : origin + url)
      return
    }
    if (!browserAddress(url)) return
    setFind(false)
    if (active === 'web' && !current.paused && ref.current) {
      loadURL(url)
      return
    }
    startWeb(url)
  }
  const onEvent = (engine: Engine, event: BrowserGuestEvent): void => {
    if (event.type === 'exit-fullscreen') {
      if (
        (engine === active &&
          document.fullscreenElement &&
          document.fullscreenElement === fileRef.current) ||
        (engine === active &&
          document.fullscreenElement &&
          document.fullscreenElement === webRef.current)
      )
        void document.exitFullscreen().catch(reportFailure)
      return
    }
    if (event.type === 'directory-failed') {
      if (engine === 'file' && application?.introduction)
        setOperationError(t("HTML couldn't be read for preview"))
      return
    }
    if (event.type === 'missing-resource') {
      if (engine === 'file' && event.path && event.path !== 'favicon.ico') {
        let path = event.path
        try {
          path = decodeURIComponent(path)
        } catch {
          /* Show malformed paths verbatim. */
        }
        setMissing(path)
      }
      return
    }
    if (event.type === 'film-ready') {
      if (engine === 'file') onFilmReady?.(event.duration)
      return
    }
    if (event.type === 'chapter') {
      if (active === 'file' && engine === 'file') openChapter(event.path, event.background)
      return
    }
    if (event.type === 'file-drag') {
      if (engine === 'file' && file && activeTab && !showSource && introduction)
        container.current?.dispatchEvent(new Event('package-guest-drag', { bubbles: true }))
      return
    }
    if (event.type === 'branch') {
      if (engine === 'file' && active === 'file' && !pending && contexts.web) {
        discardForward()
      }
      return
    }
    if (
      event.type === 'package-asset-request' ||
      event.type === 'package-image-request' ||
      event.type === 'package-image-release'
    ) {
      if (engine === 'file' && application?.introduction) {
        const guest = fileRef.current
        introduction?.image?.(event, async (chunk) => {
          if (hosted) hostedFile.current?.image(chunk)
          else if (guest?.isConnected && guest === fileRef.current)
            await guest.executeJavaScript(
              'if(location.href.startsWith(' +
                JSON.stringify(origin + '/') +
                ')) window.postMessage(' +
                JSON.stringify(chunk) +
                ', "*")'
            )
        })
      }
      return
    }
    if (event.type === 'attachment') {
      if (file && activeTab && engine === 'file' && !showSource && introduction)
        introduction.open(event.destination)
      return
    }
    if (event.type === 'download-ended') {
      if (engine === 'web' && !contexts.web?.history) {
        if (pending) refresh()
        else if (item.type === 'source' && item.openerId) onClose?.()
      } else update(engine, { load: undefined })
      return
    }
    if (event.type === 'download-failed') {
      setTransferError(true)
      return
    }
    if (event.type === 'child-closed') {
      if (child) onClose?.()
      return
    }
    if (event.type === 'link-menu' || event.type === 'page-menu') {
      if (
        active === engine &&
        activeTab &&
        !showSource &&
        !popup &&
        (event.type === 'page-menu' ||
          browserAddress(event.url) ||
          (engine === 'file' && event.url.startsWith('/')))
      ) {
        const offset = container.current
          ?.querySelector(`[data-browser-engine="${engine}"]`)
          ?.getBoundingClientRect()
        if (offset)
          openMenu({
            targetId: menuTarget,
            invocation: event.type === 'link-menu' ? event.url : undefined,
            pointer: { x: offset.left + event.x, y: offset.top + event.y },
            focusTarget: hosted ? container.current : (ref.current as HTMLElement)
          })
      }
      return
    }
    if (event.type === 'new-tab') {
      const page: PreviewSourceItem = {
        type: 'source',
        id: 'source:' + crypto.randomUUID(),
        sessionId: item.sessionId,
        projectId: item.projectId,
        url: event.url,
        child: event.child,
        title: browserAddress(event.url)?.hostname ?? t('Web page')
      }
      const store = usePreviewWorkbenchStore.getState()
      if (
        !event.background &&
        (!store.items.some((tab) => tab.id === item.id) ||
          container.current?.closest('[role="dialog"]'))
      )
        setPopup(page)
      else store.openLinkedBrowserTab(page, item.id, event.background)
      return
    }
    if (event.type === 'traverse') {
      if (engine === active && activeTab && !showSource)
        jump((event.offset === -1 ? back : forward)[0])
      return
    }
    if (event.type === 'open-web') {
      update(engine, { load: undefined })
      if (engine === active) openWeb(event.url)
      return
    }
    if (event.type !== 'history' || event.index < 0) return
    if (
      engine === 'file' &&
      active === 'file' &&
      contexts.web &&
      !pending &&
      boundary !== undefined
    ) {
      const before = contexts.file.history
      if (
        before &&
        (event.index > boundary ||
          (event.index > before.index &&
            event.entries[event.index]?.url !== before.entries[event.index]?.url))
      ) {
        discardForward()
      }
    }
    update(engine, { history: event })
  }
  const initialFailure =
    !entry && current.load?.phase === 'failed' ? current.load.currentUrl : undefined
  useEffect(() => {
    if (pending || (parked && active === 'web')) return
    if (entry) commit(entry)
    else if (active === 'web' && initialFailure) {
      // An initial load can fail before Chromium supplies a history entry.
      // The original GET intent no longer represents a reusable page.
      commit({ url: initialFailure, title: '', method: 'unknown' })
    }
  }, [entry, active, pending, parked, initialFailure])
  const travel = (engine: Engine, target: number): void => {
    const offset = target - (contexts[engine]?.history?.index ?? 0)
    if (engine === 'file' && (parked || pending)) restoreBranch()
    if (active !== engine) switchTo(engine)
    if (offset && !contexts[engine]?.paused)
      (hosted
        ? engine === 'file'
          ? hostedFile
          : hostedWeb
        : engine === 'file'
          ? fileRef
          : webRef
      ).current?.goToOffset(offset)
  }
  const steps = (engine: Engine): BrowserStep[] => {
    const snapshot = contexts[engine]?.history
    return (
      snapshot?.entries.map(({ title, url }, index) => ({
        label:
          (url.startsWith(origin + '/') && origin ? original : title) ||
          browserAddress(url)?.href ||
          t('Web page'),
        engine,
        index
      })) ?? []
    )
  }
  const fileSteps = steps('file').slice(0, (boundary ?? contexts.file.history?.index ?? -1) + 1)
  const webSteps = steps('web')
  const all = contexts.web && application ? [...fileSteps, ...webSteps] : steps(active)
  const position = (active === 'web' && application ? fileSteps.length : 0) + (history?.index ?? 0)
  const back = all.slice(0, position).reverse()
  const forward = all.slice(position + 1)
  const jump = (step?: BrowserStep): void => {
    if (step) travel(step.engine, step.index)
  }
  const home = (): void => {
    if (!contexts.file.history?.entries[0]?.url.startsWith(initial)) {
      fileRef.current = null
      update('file', {
        attempt: contexts.file.attempt + 1,
        history: undefined,
        load: undefined,
        url: initial
      })
      setActive('file')
    } else travel('file', 0)
  }
  const refresh = (): void => {
    if (current.paused) resume()
    else if (pending) {
      restoreBranch()
    } else if (loading) {
      ref.current?.stop()
      // Chromium reports a cancelled provisional navigation as ERR_ABORTED.
      // The old document remains committed and can still be refreshed.
      if (current.load)
        update(active, {
          load: { ...current.load, currentUrl: location, phase: 'loaded' }
        })
    } else retry()
  }
  const retry = (): void => {
    if (current.load?.phase === 'failed' && current.load.failure === 'process-gone') {
      update(active, {
        url: location,
        attempt: current.attempt + 1,
        load: undefined,
        history: undefined
      })
    } else {
      if (current.load?.phase === 'failed') update(active, { load: undefined })
      ref.current?.reload()
    }
  }
  useLayoutEffect(() => {
    if (!hosted && current.load?.phase === 'loaded') {
      try {
        ;(active === 'web' ? webRef : fileRef).current?.setZoomFactor(zoom / 100)
      } catch {
        /* Attaching */
      }
    }
  }, [zoom, active, current.load, hosted, webRef, fileRef])
  useLayoutEffect(() => {
    if (hosted || !container.current) return
    const parent = container.current
    const sync = (): void => {
      for (const guest of [fileRef.current, webRef.current]) {
        if (!guest?.isConnected) continue
        const hidden =
          guest !== ref.current || showSource || !activeTab || !parent.clientWidth || !!popup
        if (hidden) guest.blur()
        try {
          if (hidden === guest.isAudioMuted()) continue
          guest.setAudioMuted(hidden)
          if (hidden) {
            void guest
              .executeJavaScript(
                "document.querySelectorAll('audio,video').forEach(media => media.pause())"
              )
              .catch(() => {
                if (guest.isConnected && guest === ref.current && !guest.isLoading())
                  reportFailure()
              })
          }
        } catch {
          /* The guest is attaching. */
        }
      }
    }
    sync()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(sync)
    observer.observe(parent)
    return () => observer.disconnect()
  }, [ref, showSource, activeTab, hosted, popup, current.load, webRef, fileRef, reportFailure])
  const onFileEvent = (event: BrowserGuestEvent): void => onEvent('file', event)
  const onWebEvent = (event: BrowserGuestEvent): void => onEvent('web', event)
  const view = (engine: Engine, context: Context, inactive = false): React.JSX.Element => (
    <div
      key={engine + context.attempt}
      data-browser-engine={inactive ? undefined : engine}
      hidden={inactive || ((active !== engine || showSource) && !(pending && engine === 'web'))}
      className={
        pending && engine === 'web'
          ? 'invisible absolute inset-0 pointer-events-none'
          : 'relative min-h-0 flex-1'
      }
    >
      {context.paused ? (
        <div className="flex size-full flex-col items-center justify-center gap-3 text-sm">
          {t('Page stopped for data management.')}
          <Button variant="outline" onClick={resume}>
            {t('Reload')}
          </Button>
        </div>
      ) : (
        <>
          {engine === 'web' && !inactive && context.url && context.load?.phase !== 'failed' && (
            <BrowserLoading
              initial={!context.history}
              loading={!context.load || context.load.phase === 'loading'}
            />
          )}
          {context.load?.phase === 'failed' && (
            <BrowserFailure loadState={context.load} displayedUrl={online} retry={retry} />
          )}
          {hosted ? (
            <HostedBrowser
              concealed={inactive || engine !== active || !activeTab || showSource || !!popup}
              child={engine === 'web' && context.attempt === 0 ? child : undefined}
              key={context.attempt}
              zoom={zoom}
              controls={engine === 'file' ? hostedFile : inactive ? parked!.web.host : hostedWeb}
              sourceUrl={context.url}
              resourceId={engine === 'file' ? resource?.id : undefined}
              title={engine === 'file' ? item.title : context.url}
              onState={(load) => {
                if (!inactive) handleLoad(engine, load)
              }}
              onBrowserEvent={engine === 'file' ? onFileEvent : inactive ? () => {} : onWebEvent}
            />
          ) : (
            <SourceWebview
              concealed={
                inactive ||
                engine !== active ||
                !activeTab ||
                showSource ||
                !!popup ||
                context.load?.phase === 'failed'
              }
              key={context.attempt}
              sourceUrl={
                engine === 'file' && application?.launch
                  ? initial +
                    '?launch=' +
                    application.launch +
                    (context.url === initial
                      ? ''
                      : '&chapter=' + encodeURIComponent(context.url.slice(origin.length)))
                  : context.url
              }
              title={
                engine === 'file'
                  ? t('Preview of {{name}}', { name: item.title })
                  : (context.history?.entries[context.history.index]?.title ??
                    t('Source preview: {{title}}', { title: item.title }))
              }
              partition={
                engine === 'file'
                  ? applicationPartition(application!.id, window.api.platform)
                  : undefined
              }
              webviewRef={engine === 'file' ? fileRef : inactive ? parked!.web.native : webRef}
              onState={(load) => {
                if (!inactive) handleLoad(engine, load)
              }}
              onBrowserEvent={engine === 'file' ? onFileEvent : inactive ? () => {} : onWebEvent}
            />
          )}
        </>
      )}
    </div>
  )
  const close = tools?.close ?? onClose
  const duplicate = (): void => {
    if (active === 'file' && origin && location.startsWith(origin + '/')) {
      openChapter(location.slice(origin.length), false)
      return
    }
    usePreviewWorkbenchStore.getState().openNewBrowserTab(
      online
        ? {
            type: 'source',
            id: item.id,
            projectId: item.projectId,
            sessionId: item.sessionId,
            title: entry?.title || online,
            url: online
          }
        : item
    )
  }
  const bindings: PreviewActionBindings = {
    ...(file && tools?.bindings),
    'new-link-tab': {
      disabled: !location,
      execute: (url) => {
        if (!url) return duplicate()
        if (url.startsWith('/')) openChapter(url, true)
        else onEvent(active, { type: 'new-tab', guestId: 0, url, background: true })
      }
    },
    'follow-link': {
      hidden: (url) => !url,
      execute: (url) => {
        if (url) openWeb(url)
      }
    },
    'copy-source-url': {
      hidden: (url) => !url && !online,
      execute: (url) => copyLink(url ?? online!)
    },
    'open-source': {
      hidden: !online,
      labelKey: 'Open in browser',
      execute: () => {
        if (online) window.open(online, '_blank', 'noopener,noreferrer')
      }
    },
    find: {
      disabled: !location,
      execute: () => {
        requestAnimationFrame(() =>
          hosted ? (active === 'file' ? hostedFile : hostedWeb).current?.find() : setFind(true)
        )
      }
    },
    'zoom-out': { disabled: zoom <= 50, execute: () => setZoom(zoom - 10) },
    'reset-zoom': { execute: () => setZoom(100) },
    'zoom-in': { disabled: zoom >= 200, execute: () => setZoom(zoom + 10) },
    fullscreen: {
      ...(document.fullscreenElement ? { labelKey: 'Exit full screen', icon: Minimize } : {}),
      execute: () =>
        void (
          document.fullscreenElement
            ? document.exitFullscreen()
            : (!hosted && !showSource && ref.current && 'requestFullscreen' in ref.current
                ? ref.current
                : container.current
              )?.requestFullscreen()
        )?.catch(reportFailure)
    },
    'browser-settings': {
      execute: () => {
        const target = active === 'file' ? application?.id : online && new URL(online).origin
        if (target) sessionStorage.setItem('browser-settings-target', target)
        else sessionStorage.removeItem('browser-settings-target')
        useSettingsStore.getState().openSettingsToPanel('browser')
      }
    },
    'clear-site': { hidden: !site, execute: () => setClearSite(site) },
    close: close ? { execute: close } : undefined
  }
  const surface = (
    <div
      ref={container}
      data-browser-surface=""
      className="relative flex size-full min-w-0 flex-col overflow-hidden bg-bg-10"
      onMouseDown={(e) => {
        if (e.button === 3 || e.button === 4) {
          e.preventDefault()
          jump((e.button === 3 ? back : forward)[0])
        }
      }}
      onKeyDown={(e) => {
        if (
          !activeTab ||
          e.nativeEvent.isComposing ||
          e.defaultPrevented ||
          e.target instanceof HTMLInputElement ||
          e.target instanceof HTMLTextAreaElement
        )
          return
        const previous = (e.metaKey && e.key === '[') || (e.altKey && e.key === 'ArrowLeft')
        const next = (e.metaKey && e.key === ']') || (e.altKey && e.key === 'ArrowRight')
        if (previous || next) {
          e.preventDefault()
          e.stopPropagation()
          jump((previous ? back : forward)[0])
        }
      }}
    >
      {operationError && (
        <Alert
          role="alert"
          level="warning"
          variant="inline"
          title={operationError}
          onDismiss={() => setOperationError(undefined)}
        />
      )}
      {copyError && (
        <Alert
          role="alert"
          variant="inline"
          level="warning"
          title={t('Could not copy the browser link. Select it and copy it manually.')}
          description={copyError}
          onDismiss={() => setCopyError(undefined)}
        />
      )}
      <BrowserNavigation
        title={item.title}
        address={address}
        url={online}
        original={file ? undefined : original}
        travel={jump}
        back={back}
        forward={forward}
        loading={loading}
        blank={!location}
        place={place}
        projectId={item.projectId}
        navigate={openWeb}
        home={home}
        refresh={refresh}
        close={close}
      >
        {file && toolbar}
      </BrowserNavigation>
      {find && (
        <div data-preview-escape-boundary className="flex items-center gap-1 border-b px-2 py-1">
          <Input
            aria-label={t('Find')}
            autoFocus
            onKeyDown={(e) => {
              const guest = (active === 'file' ? fileRef : webRef).current
              if (e.key === 'Escape') {
                e.stopPropagation()
                guest?.stopFindInPage('clearSelection')
                setFind(false)
                guest?.focus()
              }
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.currentTarget.value)
                guest?.findInPage(e.currentTarget.value, { forward: !e.shiftKey })
            }}
          />
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={t('Close')}
            title={t('Close')}
            onClick={() => {
              ;(active === 'file' ? fileRef : webRef).current?.stopFindInPage('clearSelection')
              setFind(false)
            }}
          >
            <X />
          </Button>
        </div>
      )}
      {clearSite && (
        <ConfirmActionDialog
          open={clearSite === site}
          destructive
          title={t('Clear site data')}
          description={t(
            'Clear local storage and databases for {{site}} on the host and reload? You may lose notes. Project files and downloads are kept.',
            { site: clearSite }
          )}
          confirmLabel={t('Clear site data')}
          cancelLabel={t('Cancel')}
          onCancel={() => setClearSite(undefined)}
          onConfirm={() => {
            if (clearSite === site) hostedWeb.current?.clearSite(clearSite)
            setClearSite(undefined)
          }}
        />
      )}
      {source && (
        <div hidden={!showSource} style={{ zoom: zoom / 100 }} className="min-h-0 flex-1">
          {source}
        </div>
      )}
      {active === 'file' && !showSource && missing && (
        <Alert
          role="alert"
          level="warning"
          variant="inline"
          description={t('Missing resource: {{path}}', { path: missing })}
          actions={
            file && addResources
              ? {
                  extra: (
                    <>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        title={t('Add resource folder…')}
                        aria-label={t('Add resource folder…')}
                        onClick={() => addResources(true)}
                      >
                        <FolderPlus />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        title={t('Add resource ZIP…')}
                        aria-label={t('Add resource ZIP…')}
                        onClick={() => addResources(false)}
                      >
                        <FileArchive />
                      </Button>
                    </>
                  )
                }
              : undefined
          }
          onDismiss={() => setMissing(undefined)}
        />
      )}
      {transferError && (
        <Alert
          role="alert"
          level="warning"
          title={t('Download failed')}
          onDismiss={() => setTransferError(false)}
        />
      )}
      {popup && (
        <div className="absolute inset-0 z-20 bg-bg-000" data-browser-child="">
          <BrowserSurface
            item={popup}
            key={popup.id}
            onClose={() => {
              setPopup(undefined)
              ;(active === 'file' ? fileRef : webRef).current?.focus()
            }}
          />
        </div>
      )}
      {application && view('file', contexts.file)}
      {parked && view('web', parked.web, true)}
      {contexts.web?.url && view('web', contexts.web)}
      {!location && (
        <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-text-300">
          {t('Enter a web address')}
        </div>
      )}
      {zoom !== 100 && (
        <div className="flex justify-end border-t px-2">
          <Button size="xs" variant="ghost" onClick={() => setZoom(100)}>
            {zoom}%
          </Button>
        </div>
      )}
    </div>
  )
  return (
    <PreviewActionMenuAdapterProvider targetId={menuTarget}>
      <ActionMenuTarget<PreviewCapabilityId, string | undefined>
        asChild
        targetId={menuTarget}
        identityKey={JSON.stringify([
          tools?.identityKey ?? item.id,
          active,
          current.attempt,
          history?.index,
          location
        ])}
        catalog={PREVIEW_CAPABILITY_CATALOG}
        recipe={BROWSER_MENU_RECIPE}
        bindings={bindings}
        invocation={undefined}
        resolveInvocation={(event) =>
          shouldHandlePreviewContextMenu(event.target) ? undefined : null
        }
        renderLabel={(entry) => (entry.action === 'reset-zoom' ? zoom + '%' : undefined)}
        onRestoreFocus={(restore) => {
          const target = container.current
          if (
            target?.isConnected &&
            !target.closest('[hidden], [inert], [aria-hidden="true"]') &&
            target.getClientRects().length
          )
            restore()
        }}
      >
        {surface}
      </ActionMenuTarget>
    </PreviewActionMenuAdapterProvider>
  )
}
