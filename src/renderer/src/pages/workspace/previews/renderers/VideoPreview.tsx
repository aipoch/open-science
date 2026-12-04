import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import { VIDEO_PREVIEW_MIME_BY_EXTENSION } from '../../../../../../shared/preview-resources'
import { getFileExtension } from '../../preview-support'
import { PreviewErrorCard, PreviewLoadingContent } from '../PreviewFallback'
import { useManagedPreviewResource } from '../useManagedPreviewResource'
import { usePreviewResourceKey } from '../usePreviewResourceGeneration'

const playbackSpeeds = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]

function VideoPlayer({
  url,
  name,
  onError
}: {
  url: string
  name: string
  onError: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const videoRef = useRef<HTMLVideoElement>(null)
  const [speed, setSpeed] = useState(1)
  return (
    <div className="flex size-full min-h-0 flex-col justify-center gap-2 p-3">
      <video
        ref={videoRef}
        className="min-h-0 w-full rounded-lg bg-black object-contain"
        aria-label={name}
        src={url}
        preload="metadata"
        controls
        controlsList="nodownload"
        playsInline
        disableRemotePlayback
        onRateChange={(event) => setSpeed(event.currentTarget.playbackRate)}
        onError={onError}
      />
      <div className="flex shrink-0 justify-end">
        <Select
          value={String(speed)}
          onValueChange={(value) => {
            if (videoRef.current) videoRef.current.playbackRate = Number(value)
          }}
        >
          <SelectTrigger className="h-8 w-20 text-xs" aria-label={t('Playback speed')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {playbackSpeeds.map((rate) => (
              <SelectItem key={rate} value={String(rate)}>{`${rate}×`}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  )
}

export function VideoPreviewRenderer({ item }: { item: PreviewFileItem }): React.JSX.Element {
  const { t } = useTranslation()
  const request = {
    ...item,
    mimeType: VIDEO_PREVIEW_MIME_BY_EXTENSION.get(getFileExtension(item.name)) ?? item.mimeType
  }
  const requestKey = usePreviewResourceKey(request)
  const [failedKey, setFailedKey] = useState<string>()
  const playbackFailed = failedKey === requestKey
  const state = useManagedPreviewResource(request, !playbackFailed)

  if (state.status === 'error' || playbackFailed) {
    return (
      <PreviewErrorCard
        name={item.name}
        error={state.error}
        fallbackMessage={t(
          'This video could not be played. Its format or codec may not be supported.'
        )}
      />
    )
  }
  if (state.status !== 'ready') return <PreviewLoadingContent />
  return (
    <VideoPlayer
      key={state.resource.id}
      url={state.resource.url}
      name={item.name}
      onError={() => setFailedKey(requestKey)}
    />
  )
}
