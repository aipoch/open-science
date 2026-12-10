import { useEffect, useState, type ComponentProps } from 'react'
import { useTranslation } from 'react-i18next'
import { isPackageIntroductionRasterMime } from '@/lib/package-attachments/package-introduction-content'
import { useManagedPreviewResource } from '@/pages/workspace/previews/useManagedPreviewResource'

type ImageRequest = Parameters<typeof useManagedPreviewResource>[0]
type DraftImage = { file: File; mimeType: string }
const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024
const PREVIEW_READ_CHUNK_BYTES = 1024 * 1024
export type ResolvePackageIntroductionImage = (
  destination: string
) => ImageRequest | DraftImage | undefined

type ImageProps = {
  alt: string
  image?: ImageRequest | DraftImage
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
      size > MAX_INLINE_IMAGE_BYTES ||
      !mimeType ||
      !isPackageIntroductionRasterMime(mimeType)
    )
      return
    let active = true
    let url: string | undefined
    const read = async (): Promise<void> => {
      const bytes = new Uint8Array(size)
      for (let begin = 0; begin < size && active; begin += PREVIEW_READ_CHUNK_BYTES) {
        const end = Math.min(begin + PREVIEW_READ_CHUNK_BYTES, size)
        const range = await window.api.previewResources.readRange({ resourceId: id, begin, end })
        if (range.begin !== begin || range.end !== end || range.total !== size)
          throw new Error('Inline image preview returned an unexpected range.')
        // Local Web serializes the typed array as indexed JSON values.
        const count =
          range.data instanceof Uint8Array ? range.data.length : Object.keys(range.data).length
        if (count !== end - begin)
          throw new Error('Inline image preview returned an incomplete range.')
        for (let index = 0; index < count; index++) bytes[begin + index] = range.data[index]
      }
      if (!active) return
      // The image element cannot make a new request against a capability after the dialog closes.
      url = URL.createObjectURL(new Blob([bytes], { type: mimeType }))
      setLoaded({ resourceId: id, url })
    }
    void read().catch(() => undefined)
    return () => {
      active = false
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
      file.size > MAX_INLINE_IMAGE_BYTES ||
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
  return image && (image.size ?? 0) <= MAX_INLINE_IMAGE_BYTES ? (
    <VerifiedImage key={image.path} image={image} alt={alt} attributes={attributes} />
  ) : (
    <span>{alt || t('Image unavailable')}</span>
  )
}
