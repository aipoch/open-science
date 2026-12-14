import { useEffect, useState, type ComponentProps, type ReactNode } from 'react'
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

type ImageViewProps = {
  alt: string
  attributes?: Omit<ComponentProps<'img'>, 'src' | 'alt' | 'decoding' | 'onError'>
  wrapImage?: (image: React.JSX.Element) => ReactNode
}

type ImageResourceProps = {
  maxBytes?: number
  children: (url?: string) => ReactNode
}

function VerifiedImageResource({
  image,
  maxBytes = INTRODUCTION_IMAGE_MAX_BYTES,
  children
}: ImageResourceProps & { image: ImageRequest }): ReactNode {
  const [loaded, setLoaded] = useState<{ resourceId: string; url: string }>()
  const { resource } = useManagedPreviewResource({
    ...image,
    maxBytes: Math.min(image.maxBytes ?? maxBytes, maxBytes)
  })
  const id = resource?.id
  const size = resource?.size
  const mimeType = resource?.mimeType
  useEffect(() => {
    if (!id || !size || size > maxBytes || !mimeType || !isPackageIntroductionRasterMime(mimeType))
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
  }, [id, maxBytes, mimeType, size])
  return children(loaded?.resourceId === id ? loaded?.url : undefined)
}

function DraftImageResource({
  image: { file, mimeType },
  maxBytes = INTRODUCTION_IMAGE_MAX_BYTES,
  children
}: ImageResourceProps & { image: DraftImage }): ReactNode {
  const [loaded, setLoaded] = useState<{ file: File; mimeType: string; url: string }>()
  useEffect(() => {
    if (!file.size || file.size > maxBytes || !isPackageIntroductionRasterMime(mimeType)) return
    const url = URL.createObjectURL(file.slice(0, file.size, mimeType))
    let active = true
    queueMicrotask(() => {
      if (active) setLoaded({ file, mimeType, url })
    })
    return () => {
      active = false
      URL.revokeObjectURL(url)
    }
  }, [file, maxBytes, mimeType])
  return children(loaded?.file === file && loaded.mimeType === mimeType ? loaded.url : undefined)
}

export function PackageIntroductionImageResource({
  image,
  maxBytes = INTRODUCTION_IMAGE_MAX_BYTES,
  children
}: ImageResourceProps & { image?: PackageIntroductionImageSource }): ReactNode {
  if (image && 'file' in image)
    return (
      <DraftImageResource image={image} maxBytes={maxBytes}>
        {children}
      </DraftImageResource>
    )
  if (image && (image.size ?? 0) <= maxBytes)
    return (
      <VerifiedImageResource image={image} maxBytes={maxBytes}>
        {children}
      </VerifiedImageResource>
    )
  return children()
}

export function PackageIntroductionImageView({
  alt,
  attributes,
  url,
  wrapImage
}: ImageViewProps & { url?: string }): ReactNode {
  const { t } = useTranslation()
  const [failed, setFailed] = useState<string>()
  if (!url || url === failed) return <span>{alt || t('Image unavailable')}</span>
  const image = (
    <img {...attributes} src={url} alt={alt} decoding="async" onError={() => setFailed(url)} />
  )
  return wrapImage ? wrapImage(image) : image
}

export function PackageIntroductionImage({
  image,
  attributes,
  ...view
}: ImageViewProps & { image?: PackageIntroductionImageSource }): React.JSX.Element {
  const loading = image && 'file' in image ? 'lazy' : undefined
  return (
    <PackageIntroductionImageResource image={image}>
      {(url) => (
        <PackageIntroductionImageView {...view} url={url} attributes={{ ...attributes, loading }} />
      )}
    </PackageIntroductionImageResource>
  )
}
