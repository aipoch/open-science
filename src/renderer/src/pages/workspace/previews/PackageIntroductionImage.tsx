import { useEffect, useState, type ComponentProps } from 'react'
import { useTranslation } from 'react-i18next'
import {
  INTRODUCTION_IMAGE_MAX_BYTES,
  isPackageIntroductionRasterMime,
  readIntroductionRasterBlob
} from '@/lib/package-attachments/package-introduction-content'
import { useManagedPreviewResource } from './useManagedPreviewResource'

type ImageRequest = Parameters<typeof useManagedPreviewResource>[0]
type DraftImage = { file: File; mimeType: string }
export type PackageIntroductionImageSource = ImageRequest | DraftImage
export type ResolvePackageIntroductionImage = (
  destination: string
) => PackageIntroductionImageSource | undefined

type ImageProps = {
  alt: string
  image?: PackageIntroductionImageSource
  attributes?: Omit<ComponentProps<'img'>, 'src' | 'alt'>
}

function VerifiedImage({
  alt,
  image,
  attributes
}: ImageProps & { image: ImageRequest }): React.JSX.Element {
  const { t } = useTranslation()
  const [loaded, setLoaded] = useState<{ resourceId: string; url: string }>()
  const [failed, setFailed] = useState<string>()
  const { resource } = useManagedPreviewResource(image)
  const id = resource?.id
  const size = resource?.size
  const mimeType = resource?.mimeType
  useEffect(() => {
    if (
      !id ||
      !size ||
      size > INTRODUCTION_IMAGE_MAX_BYTES ||
      !mimeType ||
      !isPackageIntroductionRasterMime(mimeType)
    )
      return
    let active = true
    let url: string | undefined
    const controller = new AbortController()
    const read = async (): Promise<void> => {
      const blob = await readIntroductionRasterBlob({ id, size, mimeType }, controller.signal)
      if (!active) return
      url = URL.createObjectURL(blob)
      setLoaded({ resourceId: id, url })
    }
    void read().catch(() => undefined)
    return () => {
      active = false
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [id, mimeType, size])
  const url = loaded?.resourceId === id ? loaded?.url : undefined
  return url && url !== failed ? (
    <img {...attributes} src={url} alt={alt} decoding="async" onError={() => setFailed(url)} />
  ) : (
    <span>{alt || t('Image unavailable')}</span>
  )
}

function DraftPreviewImage({
  alt,
  image: { file, mimeType },
  attributes
}: ImageProps & { image: DraftImage }): React.JSX.Element {
  const { t } = useTranslation()
  const [loaded, setLoaded] = useState<{ file: File; mimeType: string; url: string }>()
  const [failed, setFailed] = useState<string>()
  useEffect(() => {
    if (
      !file.size ||
      file.size > INTRODUCTION_IMAGE_MAX_BYTES ||
      !isPackageIntroductionRasterMime(mimeType)
    )
      return
    const url = URL.createObjectURL(file.slice(0, file.size, mimeType))
    let active = true
    queueMicrotask(() => {
      if (active) setLoaded({ file, mimeType, url })
    })
    return () => {
      active = false
      URL.revokeObjectURL(url)
    }
  }, [file, mimeType])
  const url = loaded?.file === file && loaded.mimeType === mimeType ? loaded.url : undefined
  return url && failed !== url ? (
    <img
      {...attributes}
      src={url}
      alt={alt}
      decoding="async"
      loading="lazy"
      onError={() => setFailed(url)}
    />
  ) : (
    <span>{alt || t('Image unavailable')}</span>
  )
}

export function PackageIntroductionImage({
  alt,
  image,
  attributes
}: ImageProps): React.JSX.Element {
  const { t } = useTranslation()
  if (image && 'file' in image)
    return <DraftPreviewImage image={image} alt={alt} attributes={attributes} />
  return image && (image.size ?? 0) <= INTRODUCTION_IMAGE_MAX_BYTES ? (
    <VerifiedImage key={image.path} image={image} alt={alt} attributes={attributes} />
  ) : (
    <span>{alt || t('Image unavailable')}</span>
  )
}
