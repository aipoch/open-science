import { blobToBase64 } from '@/lib/browser/blob-to-base64'
import { browserEvent, type BrowserEvent } from '../../../../shared/browser-event'
import { HostedDownloads, type PendingDownload } from './hosted-downloads'
import { copyText } from '@/lib/clipboard'
import { textLimit, type BrowserCommand } from '../../../../shared/browser-command'
import {
  useRef,
  useCallback,
  useLayoutEffect,
  useImperativeHandle,
  useState,
  type RefObject,
  type MouseEvent
} from 'react'
import { readBrowserLibrary } from '@/lib/browser/browser-library'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Textarea } from '@/components/ui/textarea'
import { BrowserFind } from './BrowserNavigation'
import type { BrowserGuestEvent, SourcePreviewLoadState } from '../../../../shared/source-preview'

export type HostedControls = {
  image: (chunk: import('../../../../shared/browser-command').ImageChunk) => void
  goToOffset: (offset: number) => void
  stop: () => void
  reload: () => void
  loadURL: (url: string) => Promise<void>
  clearSite: (origin: string) => void
  focus: () => void
  find: () => void
}

const dimensions = (node: HTMLElement, zoom: number): { width: number; height: number } => ({
  width: Math.min(4096, Math.max(1, Math.round((node.clientWidth * 100) / zoom))),
  height: Math.min(4096, Math.max(1, Math.round((node.clientHeight * 100) / zoom)))
})
const bytes = (data: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
export function HostedBrowser({
  controls,
  concealed = false,
  child,
  zoom = 100,
  sourceUrl,
  resourceId,
  title,
  onState,
  onBrowserEvent
}: {
  concealed?: boolean
  child?: string
  zoom?: number
  controls?: RefObject<HostedControls | null>
  sourceUrl: string
  resourceId?: string
  title: string
  onState: (state: SourcePreviewLoadState) => void
  onBrowserEvent?: (event: BrowserGuestEvent) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const canvas = useRef<HTMLCanvasElement>(null)
  const keyboard = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const transport = useRef<WebSocket | null>(null)
  const scale = useRef(zoom)
  useLayoutEffect(() => {
    scale.current = zoom
    if (canvas.current?.clientWidth && transport.current?.readyState === WebSocket.OPEN)
      transport.current.send(
        JSON.stringify({ type: 'resize', ...dimensions(canvas.current, zoom) })
      )
  }, [zoom])
  const audio = useRef<AudioContext | null>(null)
  const [downloads] = useState(() => new HostedDownloads())
  const [pendingFile, setPendingFile] = useState<PendingDownload>()
  const pendingNavigation = useRef<BrowserCommand | undefined>(undefined)
  const save = (blob: Blob, name: string): void => {
    const link = document.createElement('a')
    link.download = name
    link.href = URL.createObjectURL(blob)
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(link.href), 30000)
  }
  const [transferError, setTransferError] = useState<
    'upload' | 'download' | 'clear' | 'paste' | 'size'
  >()
  const [id] = useState(() => child ?? crypto.randomUUID())
  const [ready, setReady] = useState(false)
  const [find, setFind] = useState(false)
  const [uncopied, setUncopied] = useState<string>()
  const [found, setFound] = useState<boolean | undefined>()
  const handlers = useRef({ onState, onBrowserEvent })
  useLayoutEffect(() => {
    handlers.current = { onState, onBrowserEvent }
  }, [onState, onBrowserEvent])
  const endDownload = useCallback((): void => {
    if (downloads.empty) handlers.current.onBrowserEvent?.({ type: 'download-ended', guestId: 0 })
  }, [downloads])
  const dismissDownload = (): void => {
    downloads.dismiss()
    setPendingFile(downloads.first)
    endDownload()
  }
  const send = (message: BrowserCommand): void => {
    if (transport.current?.readyState === WebSocket.OPEN)
      transport.current.send(JSON.stringify(message))
    else if (message.type === 'reload' || message.type === 'navigate' || message.type === 'chapter')
      pendingNavigation.current = message
    else if (message.type === 'stop') pendingNavigation.current = undefined
    else if (message.type === 'clear-site') setTransferError('clear')
  }
  const hidden = useRef(concealed)
  useLayoutEffect(() => {
    hidden.current = concealed
    const target = canvas.current
    send({ type: 'visible', value: !concealed && !!target?.clientWidth && !!target.clientHeight })
  }, [concealed])
  const pressed = useRef(new Set<string>())
  const insertText = (text: string): void => {
    if (text.length > textLimit) setTransferError('paste')
    else if (text) send({ type: 'text', text })
  }
  useImperativeHandle(
    controls,
    () => ({
      image: send,
      goToOffset: (offset: number) => send({ type: 'traverse', offset }),
      reload: () => send({ type: 'reload' }),
      stop: () => send({ type: 'stop' }),
      loadURL: async (url: string) =>
        send(url.startsWith('/') ? { type: 'chapter', path: url } : { type: 'navigate', url }),
      clearSite: (origin) => {
        setTransferError(undefined)
        send({ type: 'clear-site', origin })
      },
      focus: () => keyboard.current?.focus({ preventScroll: true }),
      find: () => setFind(true)
    }),
    []
  )
  useLayoutEffect(() => {
    const target = canvas.current!
    const isVisible = (): boolean =>
      !hidden.current && target.clientWidth > 0 && target.clientHeight > 0
    let stopped = false
    let terminal = false
    let retry = 0
    let frame = 0,
      painted = 0,
      playAt = 0
    let navigationId = 0
    let currentUrl = sourceUrl
    let timer: number | undefined
    const report = (reason?: string): void => {
      terminal = reason !== 'navigation'
      handlers.current.onState({
        phase: 'failed',
        sourceUrl,
        currentUrl,
        navigationId,
        errorDescription: reason === 'unavailable' ? 'ERR_BROWSER_UNAVAILABLE' : undefined,
        failure: reason === 'navigation' ? 'network' : 'process-gone'
      })
    }
    const connect = (): void => {
      const endpoint = new URL('/browser', location.href)
      endpoint.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
      endpoint.searchParams.set('client', document.documentElement.dataset.browserClient!)
      const socket = new WebSocket(endpoint)
      transport.current = socket
      socket.onopen = () => {
        if (stopped || transport.current !== socket) {
          socket.close()
          return
        }
        const file = resourceId ? URL.parse(sourceUrl) : undefined
        if (resourceId && !file) {
          report()
          socket.close()
          return
        }
        send({
          type: 'attach',
          visible: isVisible(),
          id,
          ...dimensions(target, scale.current),
          ...(child
            ? { child: true }
            : file
              ? { resourceId, chapter: file.pathname + file.search + file.hash }
              : { url: sourceUrl })
        })
        if (pendingNavigation.current) {
          send(pendingNavigation.current)
          pendingNavigation.current = undefined
        }
      }
      socket.onmessage = ({ data }) => {
        if (stopped || transport.current !== socket) return
        if (data instanceof Blob) {
          const serial = ++frame
          void createImageBitmap(data)
            .then((bitmap) => {
              if (!stopped && serial > painted && transport.current === socket) {
                painted = serial
                if (target.width !== bitmap.width) target.width = bitmap.width
                if (target.height !== bitmap.height) target.height = bitmap.height
                target.getContext('2d')?.drawImage(bitmap, 0, 0)
                if (navigationId) setReady(true)
              }
              bitmap.close()
            })
            .catch((error) => {
              if (!stopped && transport.current === socket)
                console.warn('Could not decode a hosted browser frame', error)
            })
          return
        }
        let event: BrowserEvent
        try {
          event = browserEvent.parse(JSON.parse(data))
        } catch (error) {
          console.warn('Invalid hosted browser event', error)
          report()
          socket.close()
          return
        }
        switch (event.type) {
          case 'loading':
            handlers.current.onState({ phase: 'loading', sourceUrl, currentUrl, navigationId })
            break
          case 'history':
            currentUrl = event.entries[event.index].url
            retry = 0
            handlers.current.onBrowserEvent?.({ ...event, guestId: 0 })
            if (event.failed) {
              report('navigation')
              break
            }
            handlers.current.onState({
              phase: 'loaded',
              currentUrl,
              sourceUrl,
              navigationId: ++navigationId
            })
            break
          case 'page-menu':
          case 'link-menu': {
            const viewport = dimensions(target, scale.current)
            const bounds = target.getBoundingClientRect()
            handlers.current.onBrowserEvent?.({
              ...event,
              guestId: 0,
              x: (event.x * bounds.width) / viewport.width,
              y: (event.y * bounds.height) / viewport.height
            })
            break
          }
          case 'file-drag':
          case 'branch':
          case 'chapter':
          case 'new-tab':
          case 'child-closed':
          case 'missing-resource':
          case 'film-ready':
          case 'directory-failed':
          case 'package-asset-request':
          case 'package-image-request':
          case 'package-image-release':
          case 'attachment':
          case 'open-web':
            handlers.current.onBrowserEvent?.({ ...event, guestId: 0 })
            break
          case 'error':
            report(event.reason)
            break
          case 'resource-too-large':
            setTransferError('size')
            break
          case 'clear-failed':
            setTransferError('clear')
            break
          case 'found':
            setFound((previous) => (previous === undefined ? undefined : event.found))
            break
          case 'selection':
            if (event.text) void copyText(event.text).catch(() => setUncopied(event.text))
            break
          case 'choose':
            if (picker.current) {
              picker.current.multiple = event.multiple
              picker.current.click()
            }
            break
          case 'audio': {
            const ctx = audio.current
            if (!ctx || !target.clientWidth || ctx.state !== 'running') break
            const pcm = new Int16Array(bytes(event.data).buffer)
            const chunk = ctx.createBuffer(1, pcm.length, 24000)
            const samples = chunk.getChannelData(0)
            for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768
            const player = ctx.createBufferSource()
            player.buffer = chunk
            player.connect(ctx.destination)
            if (playAt < ctx.currentTime || playAt > ctx.currentTime + 0.35)
              playAt = ctx.currentTime + 0.025
            player.start(playAt)
            playAt += chunk.duration
            break
          }
          case 'download':
            if (!downloads.start(event.id, event.name)) setTransferError('download')
            break
          case 'chunk':
            if (!downloads.append(event.id, bytes(event.data))) setTransferError('download')
            break
          case 'download-failed':
            downloads.fail(event.id)
            setTransferError('download')
            break
          case 'complete': {
            const ask = readBrowserLibrary().download === 'ask'
            const file = downloads.finish(event.id, ask)
            if (!file) break
            if (ask) setPendingFile(downloads.first)
            else {
              save(file.blob, file.name)
              endDownload()
            }
            break
          }
        }
      }
      socket.onclose = (event) => {
        if (stopped || transport.current !== socket) return
        if (downloads.interrupt()) setTransferError('download')
        if (terminal) return
        if (event.code === 1008 || retry >= 5) {
          report()
          return
        }
        timer = window.setTimeout(connect, 250 * 2 ** retry++)
      }
    }
    const resize = new ResizeObserver(() => {
      const visible = isVisible()
      if (visible) send({ type: 'resize', ...dimensions(target, scale.current) })
      send({ type: 'visible', value: visible })
    })
    resize.observe(target)
    connect()
    return () => {
      stopped = true
      pendingNavigation.current = undefined
      downloads.interrupt()
      void audio.current?.close()
      audio.current = null
      resize.disconnect()
      window.clearTimeout(timer)
      send({ type: 'close' })
      const socket = transport.current
      if (socket && socket.readyState <= WebSocket.OPEN) socket.close()
      transport.current = null
    }
  }, [child, id, resourceId, sourceUrl, downloads, endDownload])
  const pointer = (
    e: MouseEvent,
    event: Extract<BrowserCommand, { type: 'pointer' }>['event'],
    deltaX?: number,
    deltaY?: number
  ): void => {
    // Buttons 3 and 4 belong to BrowserSurface's back/forward handler.
    if ((event === 'mousePressed' || event === 'mouseReleased') && (e.button < 0 || e.button > 2))
      return
    const node = canvas.current!
    const bounds = node.getBoundingClientRect()
    if (!bounds.width || !bounds.height) return
    const viewport = dimensions(node, zoom)
    const left = Math.min(1, Math.max(0, (e.clientX - bounds.left) / bounds.width))
    const top = Math.min(1, Math.max(0, (e.clientY - bounds.top) / bounds.height))
    if (event === 'mousePressed' && keyboard.current) {
      if (window.AudioContext) {
        audio.current ??= new AudioContext()
        if (audio.current.state === 'suspended') void audio.current.resume().catch(() => {})
      }
      keyboard.current.style.left = left * node.clientWidth + 'px'
      keyboard.current.style.top = top * node.clientHeight + 'px'
      keyboard.current.focus({ preventScroll: true })
    }
    const modifiers =
      Number(e.altKey) + 2 * Number(e.ctrlKey) + 4 * Number(e.metaKey) + 8 * Number(e.shiftKey)
    send({
      type: 'pointer',
      event,
      x: left * viewport.width,
      y: top * viewport.height,
      button:
        event === 'mouseMoved' || event === 'mouseWheel'
          ? 'none'
          : (['left', 'middle', 'right'] as const)[e.button],
      buttons: e.buttons,
      deltaX: deltaX === undefined ? undefined : Math.max(-10000, Math.min(10000, deltaX)),
      deltaY: deltaY === undefined ? undefined : Math.max(-10000, Math.min(10000, deltaY)),
      modifiers,
      clickCount: Math.min(3, e.detail)
    })
  }
  return (
    <div className="absolute inset-0 overflow-hidden bg-bg-000">
      <canvas
        data-hosted-browser=""
        data-ready={ready}
        aria-label={title}
        className="block size-full touch-none"
        ref={canvas}
        onContextMenu={(event) => {
          event.preventDefault()
          event.stopPropagation()
        }}
        onMouseMove={(event) => pointer(event, 'mouseMoved')}
        onMouseDown={(event) => {
          event.preventDefault()
          pointer(event, 'mousePressed')
        }}
        onMouseUp={(event) => pointer(event, 'mouseReleased')}
        onWheel={(event) => pointer(event, 'mouseWheel', event.deltaX, event.deltaY)}
      />
      <textarea
        ref={keyboard}
        aria-label={title}
        className="pointer-events-none absolute left-0 top-0 size-px opacity-0"
        autoComplete="off"
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.key === 'Process') return
          event.stopPropagation()
          const shortcut = event.metaKey || event.ctrlKey
          if (shortcut && event.key === 'f') {
            event.preventDefault()
            setFind(true)
            return
          }
          if (shortcut && event.key === 'v') return
          if (shortcut && event.key === 'c') {
            event.preventDefault()
            send({ type: 'copy' })
            return
          }
          if (event.key.length === 1 && event.key !== ' ' && !shortcut && !event.altKey) return
          event.preventDefault()
          pressed.current.add(event.key)
          send({ type: 'key', key: event.key, down: true })
        }}
        onKeyUp={(event) => {
          if (pressed.current.delete(event.key)) send({ type: 'key', key: event.key, down: false })
        }}
        onBlur={() => {
          // Focus may move to Find before the OS releases the shortcut keys.
          for (const key of pressed.current) send({ type: 'key', key, down: false })
          pressed.current.clear()
        }}
        onCompositionEnd={(event) => {
          insertText(event.data)
          event.currentTarget.value = ''
        }}
        onInput={(event) => {
          if ((event.nativeEvent as InputEvent).isComposing) return
          insertText(event.currentTarget.value)
          event.currentTarget.value = ''
        }}
      />
      <input
        hidden
        type="file"
        ref={picker}
        onChange={async (event) => {
          const list = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ''
          if (list.length > 40 || list.reduce((size, f) => size + f.size, 0) > 8 * 1024 * 1024) {
            setTransferError('upload')
            return
          }
          const files = await Promise.all(
            list.map(async (file) => ({
              name: file.name,
              mime: file.type,
              data: await blobToBase64(file)
            }))
          ).catch((error) => {
            console.warn('Could not read selected browser files', error)
            setTransferError('upload')
          })
          if (files) send({ type: 'upload', files })
        }}
      />
      {pendingFile && (
        <ConfirmActionDialog
          key={pendingFile.id}
          open
          title={t('Download')}
          description={pendingFile.name}
          cancelLabel={t('Cancel')}
          confirmLabel={t('Download')}
          onCancel={dismissDownload}
          onConfirm={() => {
            save(pendingFile.blob, pendingFile.name)
            dismissDownload()
          }}
        />
      )}
      <div className="pointer-events-none absolute end-2 top-2 z-10 flex w-[min(28rem,calc(100%-1rem))] flex-col items-end gap-2">
        {uncopied && (
          <Alert
            className="pointer-events-auto"
            role="alert"
            level="warning"
            title={t('Could not copy details. Select the text and copy it manually.')}
            onDismiss={() => setUncopied(undefined)}
          >
            <Textarea
              readOnly
              value={uncopied}
              aria-label={t('Could not copy details. Select the text and copy it manually.')}
              onFocus={(e) => e.currentTarget.select()}
            />
          </Alert>
        )}
        {transferError && (
          <Alert
            className="pointer-events-auto"
            role="alert"
            level="warning"
            title={
              transferError === 'size'
                ? t('File too large to preview')
                : transferError === 'paste'
                  ? t('Paste a shorter selection.')
                  : transferError === 'clear'
                    ? t('Could not clear site data. Close other tabs for this site and try again.')
                    : transferError === 'upload'
                      ? t('Upload failed')
                      : t('Download failed')
            }
            onDismiss={() => setTransferError(undefined)}
          />
        )}
        {find && (
          <BrowserFind
            overlay
            missing={found === false}
            onChange={() => setFound(undefined)}
            onFind={(text, backwards) => {
              setFound(true)
              send({ type: 'find', text, backwards })
            }}
            onClose={() => {
              setFound(undefined)
              setFind(false)
              if (!concealed) keyboard.current?.focus()
            }}
          />
        )}
      </div>
    </div>
  )
}
