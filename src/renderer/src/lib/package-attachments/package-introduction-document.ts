import { parsePackageNoteDestination } from '../../../../shared/package-attachment'
import { prepareIntroduction } from '../../../../shared/introduction-runtime'
import { directoryReader, type IntroductionSources } from './package-introduction-assets'
import type {
  IntroductionImage,
  ResolvePackageIntroductionImage
} from './package-introduction-images'

type ImageReference = { destination: string; image: IntroductionImage }

// Directory dependencies must be ready before the authored scripts run. Business images
// only need an identity here, and the frame acquires them as they enter the viewport.
export async function introductionDocumentParts(
  content: string,
  resolveImage: ResolvePackageIntroductionImage,
  signal: AbortSignal,
  assets?: IntroductionSources,
  onCount?: (count: number) => void
): ReturnType<typeof prepareIntroduction<ImageReference & { id: string }>> {
  const parts = await prepareIntroduction<ImageReference>(content, {
    signal,
    readAsset: directoryReader(assets),
    onCount,
    async businessImage(src) {
      const destination = src.trim()
      if (!parsePackageNoteDestination(destination)) return
      const image = resolveImage(destination)
      return image ? { destination, image } : undefined
    }
  })
  let next = 0
  return parts.map((part) =>
    typeof part === 'string' || 'asset' in part ? part : { ...part, id: `image-${next++}` }
  )
}
