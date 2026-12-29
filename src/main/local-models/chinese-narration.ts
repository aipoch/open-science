import { mandarinRevisions, multilingualNarrationRevisions } from '@aipoch/research-film'
import { constants } from 'node:fs'
import { copyFile, lstat, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { researchNarrationCdnUrl } from './download-sources'
import { createLocalModelOwner } from './owner'

// Local staging is optional for development. Published builds use the ordinary downloader.
export function createChineseNarrationOwner(
  directory?: string
): ReturnType<typeof createLocalModelOwner> {
  const revisions = mandarinRevisions(researchNarrationCdnUrl)
  const revision = revisions[0]
  return createLocalModelOwner({
    namespace: 'kokoro-zh-quantized',
    revisions,
    reuseNarrationRuntime: multilingualNarrationRevisions(researchNarrationCdnUrl),
    requireRecommendedRevision: true,
    download: !directory
      ? undefined
      : async (_url, target, options) => {
          options?.signal?.throwIfAborted()
          const asset = revision.assets.find((a) => basename(target) === a.file)
          if (!asset) throw Error('Unknown narration asset.')
          const source = join(directory, asset.file)
          const stat = await lstat(source)
          if (!stat.isFile() || stat.size !== asset.size) throw Error('Invalid narration asset.')
          // Never overwrite a previously staged hard link in place.
          await rm(target, { force: true })
          await copyFile(source, target, constants.COPYFILE_EXCL)
          return target
        }
  })
}
