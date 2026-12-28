import type { Ref } from 'react'

export function HtmlPreviewFrame({
  src,
  title,
  ref,
  isolatedFilm = false,
  allowFullScreen = false
}: {
  src: string
  title: string
  ref?: Ref<HTMLIFrameElement>
  isolatedFilm?: boolean
  allowFullScreen?: boolean
}): React.JSX.Element {
  return (
    <iframe
      ref={ref}
      title={title}
      sandbox={isolatedFilm ? 'allow-scripts allow-same-origin' : 'allow-scripts'}
      allowFullScreen={allowFullScreen}
      referrerPolicy="no-referrer"
      src={src}
      className="min-h-0 flex-1 border-0 bg-bg-000"
    />
  )
}
