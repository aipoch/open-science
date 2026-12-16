import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

export function SpeechPreviewAudio({
  url,
  audio
}: {
  url: string
  audio: React.RefObject<HTMLAudioElement | null>
}): React.JSX.Element {
  const { t } = useTranslation()
  const [blocked, setBlocked] = useState(false)

  useEffect(() => {
    const player = audio.current
    if (!player) return
    let current = true
    void player.play().catch(() => {
      if (current) setBlocked(true)
    })
    return () => {
      current = false
      player.pause()
    }
  }, [audio, url])

  return (
    <>
      <audio
        controls
        ref={audio}
        className="h-9 max-w-full"
        aria-label={t('Preview')}
        src={url}
        onPlaying={() => setBlocked(false)}
        onError={() => setBlocked(true)}
      />
      {blocked && (
        <p role="status" className="text-sm text-muted-foreground">
          {t('Preview did not start. Press Play or check your audio output.')}
        </p>
      )}
    </>
  )
}
