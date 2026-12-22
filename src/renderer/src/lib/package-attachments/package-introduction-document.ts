import { parsePackageNoteDestination } from '../../../../shared/package-attachment'
import { prepareIntroduction } from '../../../../shared/introduction-runtime'
import {
  readIntroductionAssets,
  directoryReader,
  type IntroductionSources
} from './package-introduction-assets'
import {
  introductionImageIdentity,
  PackageIntroductionImages,
  type ResolvePackageIntroductionImage
} from './package-introduction-images'

type ImagePart = { blob: Blob; destination: string }

export async function introductionDocumentParts(
  content: string,
  resolveImage: ResolvePackageIntroductionImage,
  signal: AbortSignal,
  images = new PackageIntroductionImages(),
  assets?: IntroductionSources,
  onCount?: (count: number) => void
): ReturnType<typeof prepareIntroduction<ImagePart>> {
  signal.throwIfAborted()
  const byIdentity = new Map<ReturnType<typeof introductionImageIdentity>, ImagePart | undefined>()
  const releases: Array<() => void> = []
  const releaseImages = (): void => {
    for (const release of releases) release()
  }
  signal.addEventListener('abort', releaseImages, { once: true })
  try {
    return await prepareIntroduction(content, {
      signal,
      assets:
        assets && !('scope' in assets) ? await readIntroductionAssets(assets, signal) : undefined,
      readAsset: directoryReader(assets),
      onCount,
      async businessImage(destination) {
        const normalizedSource = destination.trim()
        if (!parsePackageNoteDestination(normalizedSource)) return
        const image = resolveImage(normalizedSource)
        if (!image) return
        const identity = introductionImageIdentity(image)
        if (!byIdentity.has(identity)) {
          const lease = images.retain(image)
          if (lease) releases.push(lease.release)
          const blob = await lease?.blob
          signal.throwIfAborted()
          const target = parsePackageNoteDestination(normalizedSource)
          const normalizedDestination =
            target && 'name' in target ? encodeURIComponent(target.name) : normalizedSource
          byIdentity.set(identity, blob ? { blob, destination: normalizedDestination } : undefined)
        }
        return byIdentity.get(identity)
      }
    })
  } finally {
    signal.removeEventListener('abort', releaseImages)
    releaseImages()
  }
}
