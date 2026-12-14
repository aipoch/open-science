import { useEffect, useEffectEvent, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import {
  introductionImageIdentity,
  type PackageIntroductionImages,
  type ResolvePackageIntroductionImage
} from '@/lib/package-attachments/package-introduction-images'

export type { ResolvePackageIntroductionImage } from '@/lib/package-attachments/package-introduction-images'

export function PackageIntroductionImage({
  alt,
  image,
  images,
  wrapImage
}: {
  alt: string
  image?: ReturnType<ResolvePackageIntroductionImage>
  images: PackageIntroductionImages
  wrapImage?: (image: React.JSX.Element) => ReactNode
}): ReactNode {
  const { t } = useTranslation()
  const identity = image && introductionImageIdentity(image)
  const [loaded, setLoaded] = useState<{
    images: PackageIntroductionImages
    identity: typeof identity
    url: string
  }>()
  const [failed, setFailed] = useState<string>()
  const retain = useEffectEvent(() => image && images.retain(image))
  useEffect(() => {
    const lease = retain()
    if (!lease) return
    void lease.blob
      .then((blob) => {
        const url = blob && lease.objectUrl(blob)
        if (url) setLoaded({ images, identity, url })
      })
      .catch(() => undefined)
    return lease.release
  }, [identity, images])

  const url = loaded?.images === images && loaded.identity === identity ? loaded.url : undefined
  if (!url || url === failed) return <span>{alt || t('Image unavailable')}</span>
  const node = (
    <img
      src={url}
      alt={alt}
      decoding="async"
      loading={image && 'file' in image ? 'lazy' : undefined}
      onError={() => setFailed(url)}
    />
  )
  return wrapImage ? wrapImage(node) : node
}
