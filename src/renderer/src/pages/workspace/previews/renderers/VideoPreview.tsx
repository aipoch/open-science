import { MuteButton, PlayButton, Time, TimeSlider, VolumeSlider } from '@videojs/react'
import { Video, VideoPlayer, usePlayer } from '@videojs/react/video'
import {
  ChevronDown,
  LoaderCircle,
  Maximize,
  Minimize,
  Pause,
  Play,
  Volume2,
  VolumeX
} from 'lucide-react'
import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ErrorNotice } from '@/components/error-notice'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'

import { VIDEO_PREVIEW_MIME_BY_EXTENSION } from '../../../../../../shared/preview-resources'
import { getFileExtension } from '../../preview-support'
import { PreviewLoadingContent } from '../PreviewFallback'
import { useManagedPreviewResource } from '../useManagedPreviewResource'
import { usePreviewResourceKey } from '../usePreviewResourceGeneration'
import { usePreviewRuntime } from '../preview-runtime-context'
import { useVideoControlsVisibility } from '../use-video-controls-visibility'
import { VideoPreviewPresentation } from '../video-preview-presentation'

type VideoSource = { url: string; name: string }
type VideoPreviewSource = VideoSource | { file: File; name: string }

const overlayButtonClass =
  'text-white hover:bg-white/15 hover:text-white aria-expanded:bg-white/15 pointer-coarse:min-h-11 pointer-coarse:min-w-11'
const sliderClass =
  'relative flex h-6 touch-none select-none items-center rounded-md outline-none focus-visible:keyboard-focus data-[disabled]:opacity-50'
const sliderTrackClass = 'relative h-1 w-full overflow-hidden rounded-full bg-white/25'
const sliderFillClass = 'absolute inset-y-0 left-0 w-[var(--media-slider-fill)] bg-white'
const sliderThumbClass =
  'pointer-events-none absolute left-[var(--media-slider-fill)] size-3 -translate-x-1/2 rounded-full bg-white'

function VideoPlayback({
  source,
  loading,
  loadFailed,
  remoteFailure,
  onMediaError,
  onRetry
}: {
  source?: VideoSource
  loading?: boolean
  loadFailed?: boolean
  remoteFailure?: boolean
  onMediaError?: () => void
  onRetry: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const presentation = useContext(VideoPreviewPresentation)
  const [dragging, setDragging] = useState(false)
  const [speedOpen, setSpeedOpen] = useState(false)
  const [keyboardFocus, setKeyboardFocus] = useState(false)
  const [elementError, setElementError] = useState(false)
  const surfaceRef = useRef<HTMLDivElement>(null)
  const controlsRef = useRef<HTMLDivElement>(null)
  const returningPointerFocus = useRef(false)
  const returnFocusToSurface = useCallback(() => {
    if (!controlsRef.current?.contains(document.activeElement)) return
    // The controls are about to become inert. Keep the keyboard anchor within this Tab.
    returningPointerFocus.current = true
    surfaceRef.current?.focus({ preventScroll: true })
    returningPointerFocus.current = false
  }, [])
  const player = usePlayer()
  const playing = usePlayer((state) => !state.paused && !state.ended)
  const waiting = usePlayer((state) => state.waiting)
  const mediaError = usePlayer((state) => state.error)
  const muted = usePlayer((state) => state.muted)
  const rate = usePlayer((state) => state.playbackRate)
  const rates = usePlayer((state) => state.playbackRates)
  const failed = Boolean(mediaError || elementError || loadFailed)
  const { reveal, visible } = useVideoControlsVisibility(
    playing && !failed,
    waiting || dragging || speedOpen || keyboardFocus,
    returnFocusToSurface
  )
  const remote = Boolean(source?.url.startsWith('https:') || remoteFailure)
  const speedLabel = t('Playback speed')
  const muteLabel = muted ? t('Unmute video') : t('Mute video')
  const playLabel = playing ? t('Pause video') : t('Play video')
  const expandLabel = presentation?.expanded
    ? t('Restore video preview')
    : t('Expand video preview')

  return (
    <div
      ref={surfaceRef}
      role="group"
      aria-label={t('Video player')}
      tabIndex={0}
      data-testid="video-preview"
      className="relative size-full min-h-0 min-w-0 overflow-hidden bg-black text-white outline-none focus-visible:keyboard-focus focus-visible:-outline-offset-2"
      onPointerEnter={reveal}
      onPointerMove={reveal}
      onPointerDown={() => {
        setKeyboardFocus(false)
        reveal()
      }}
      onKeyDownCapture={(event) => {
        if (event.currentTarget.contains(event.target as Node)) setKeyboardFocus(true)
        reveal()
      }}
      onFocusCapture={(event) => {
        if (returningPointerFocus.current) return
        setKeyboardFocus(event.target.matches(':focus-visible'))
        reveal()
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setKeyboardFocus(false)
      }}
    >
      {source ? (
        <Video
          aria-label={source.name}
          className={cn('block size-full object-contain', !failed && 'cursor-pointer')}
          src={source.url}
          playsInline
          preload="metadata"
          disablePictureInPicture
          disableRemotePlayback
          fallback={null}
          onClick={(event) => {
            if (failed) return
            const { paused, ended } = event.currentTarget
            if (paused || ended) void player.play().catch(() => undefined)
            else player.pause()
          }}
          onError={() => {
            setElementError(true)
            onMediaError?.()
          }}
        />
      ) : null}
      {loading || failed || (playing && waiting) ? (
        <div className="pointer-events-none absolute inset-0 grid place-items-center p-4 pb-20">
          {failed ? (
            <ErrorNotice
              tone="red"
              role="alert"
              title={
                remote
                  ? t('Could not load the video.')
                  : t('This video could not be played. Its format or codec may not be supported.')
              }
              className="pointer-events-auto max-w-md"
              primaryButton={{ label: t('Retry'), onClick: onRetry }}
            />
          ) : loading ? (
            <PreviewLoadingContent compact />
          ) : (
            <span
              role="status"
              className="pointer-events-none rounded-full bg-black/65 p-3"
              aria-label={t('Buffering video')}
            >
              <LoaderCircle
                aria-hidden="true"
                className="size-6 animate-spin motion-reduce:animate-none"
              />
            </span>
          )}
        </div>
      ) : null}
      <div
        ref={controlsRef}
        data-testid="video-preview-controls"
        data-visible={visible}
        inert={!visible}
        className={cn(
          'absolute inset-x-2 bottom-2 rounded-lg bg-black/75 px-3 pb-1.5 text-white transition-opacity duration-150 motion-reduce:transition-none',
          visible ? 'opacity-100' : 'pointer-events-none opacity-0'
        )}
      >
        <TimeSlider.Root
          data-testid="video-time-track"
          label={t('Playback position')}
          className={cn(sliderClass, 'cursor-pointer')}
          onDragStart={() => setDragging(true)}
          onDragEnd={() => setDragging(false)}
        >
          <TimeSlider.Track className={sliderTrackClass}>
            <TimeSlider.Buffer className="absolute inset-y-0 left-0 w-[var(--media-slider-buffer)] bg-white/40" />
            <TimeSlider.Fill className={sliderFillClass} />
          </TimeSlider.Track>
          <TimeSlider.Thumb className={sliderThumbClass} />
        </TimeSlider.Root>
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <PlayButton
            disabled={!source || failed}
            aria-label={playLabel}
            title={playLabel}
            render={<Button variant="ghost" size="icon-sm" className={overlayButtonClass} />}
          >
            {playing ? <Pause /> : <Play />}
          </PlayButton>
          <Time.Group className="shrink-0 text-xs tabular-nums">
            <Time.Value />
            <Time.Separator className="px-1 text-white/65" />
            <Time.Value type="duration" />
          </Time.Group>
          <MuteButton
            aria-label={muteLabel}
            title={muteLabel}
            render={<Button variant="ghost" size="icon-sm" className={overlayButtonClass} />}
          >
            {muted ? <VolumeX /> : <Volume2 />}
          </MuteButton>
          <VolumeSlider.Root
            label={t('Playback volume')}
            className={cn(sliderClass, 'w-14 shrink-0 cursor-pointer')}
            onDragStart={() => setDragging(true)}
            onDragEnd={() => setDragging(false)}
          >
            <VolumeSlider.Track className={sliderTrackClass}>
              <VolumeSlider.Fill className={sliderFillClass} />
            </VolumeSlider.Track>
            <VolumeSlider.Thumb className={sliderThumbClass} />
          </VolumeSlider.Root>
          <div className="ml-auto flex items-center gap-0.5">
            <DropdownMenu open={speedOpen} onOpenChange={setSpeedOpen} modal={false}>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className={overlayButtonClass}
                  aria-label={speedLabel}
                  aria-description={`${rate}×`}
                  title={speedLabel}
                >
                  {rate}× <ChevronDown />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="end">
                {rates.map((option) => (
                  <DropdownMenuCheckboxItem
                    key={option}
                    checked={rate === option}
                    onSelect={() => player.setPlaybackRate(option)}
                  >
                    {option}×
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            {presentation ? (
              <Button
                variant="ghost"
                size="icon-sm"
                className={overlayButtonClass}
                aria-label={expandLabel}
                title={expandLabel}
                onClick={presentation.toggle}
              >
                {presentation.expanded ? <Minimize /> : <Maximize />}
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}

export function VideoPreview({
  media,
  loading,
  loadFailed,
  remoteFailure,
  onMediaError,
  onRetryLoad
}: {
  media?: VideoPreviewSource
  loading?: boolean
  loadFailed?: boolean
  remoteFailure?: boolean
  onMediaError?: () => void
  onRetryLoad?: () => void
}): React.JSX.Element {
  const [attempt, setAttempt] = useState(0)
  const file = media && 'file' in media ? media.file : undefined
  const [objectSource, setObjectSource] = useState<{ file: File; url: string }>()

  useEffect(() => {
    if (!file) return
    const url = URL.createObjectURL(file)
    let disposed = false
    queueMicrotask(() => {
      if (!disposed) setObjectSource({ file, url })
    })
    return () => {
      disposed = true
      URL.revokeObjectURL(url)
      setObjectSource((current) => (current?.url === url ? undefined : current))
    }
  }, [file])

  const url =
    media && 'url' in media
      ? media.url
      : objectSource?.file === file
        ? objectSource?.url
        : undefined
  return (
    <VideoPlayer key={JSON.stringify([url, attempt])}>
      <VideoPlayback
        source={url && media ? { url, name: media.name } : undefined}
        loadFailed={loadFailed}
        remoteFailure={remoteFailure}
        loading={loading || Boolean(file && !url)}
        onMediaError={onMediaError}
        onRetry={() => {
          if (onRetryLoad) onRetryLoad()
          else setAttempt((current) => current + 1)
        }}
      />
    </VideoPlayer>
  )
}

function ManagedVideoPreview({
  item,
  retry
}: {
  item: PreviewFileItem
  retry: () => void
}): React.JSX.Element {
  const request = {
    ...item,
    mimeType: VIDEO_PREVIEW_MIME_BY_EXTENSION.get(getFileExtension(item.name)) ?? item.mimeType
  }
  const requestKey = usePreviewResourceKey(request)
  const [failed, setFailed] = useState<{ key: string; remote: boolean }>()
  const playbackFailed = failed?.key === requestKey
  const state = useManagedPreviewResource(request, !playbackFailed)

  return (
    <VideoPreview
      media={state.resource ? { url: state.resource.url, name: item.name } : undefined}
      loading={!playbackFailed && state.status !== 'ready' && state.status !== 'error'}
      loadFailed={state.status === 'error' || playbackFailed}
      remoteFailure={playbackFailed && failed.remote}
      onMediaError={() =>
        setFailed({ key: requestKey, remote: Boolean(state.resource?.url.startsWith('https:')) })
      }
      onRetryLoad={retry}
    />
  )
}

export function VideoPreviewRenderer({ item }: { item: PreviewFileItem }): React.JSX.Element {
  const [attempt, setAttempt] = useState(0)
  const runtime = usePreviewRuntime()
  return (
    <ManagedVideoPreview
      key={attempt}
      item={item}
      retry={() => {
        runtime?.retry()
        setAttempt((current) => current + 1)
      }}
    />
  )
}
