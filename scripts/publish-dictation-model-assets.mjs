/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import modelAssets from '../src/main/dictation/model-assets.json' with { type: 'json' }
import { dictationModelCdnUrl } from '../src/main/local-models/download-sources.ts'
import {
  checkNarrationCdn,
  publishNarrationAssets,
  stageNarrationAssets,
  verifyNarrationAssets
} from './publish-narration-assets.mjs'

export function readDictationModelCatalog(pack) {
  if (pack !== 'sensevoice' && pack !== 'whisper') throw new Error('Choose sensevoice or whisper.')
  const assets = modelAssets[pack]
  return {
    pack,
    assets: assets.map((asset) => ({
      ...asset,
      upstream: asset.url,
      url: dictationModelCdnUrl(asset)
    }))
  }
}

export async function checkDictationModelCdn(catalog, fetchImpl = fetch) {
  for (const asset of catalog.assets.filter(({ file }) => file.endsWith('.onnx'))) {
    const end = Math.min(asset.size, 1024) - 1
    const response = await fetchImpl(asset.url, {
      headers: { Range: `bytes=0-${end}` },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000)
    })
    try {
      if (
        response.status !== 206 ||
        response.headers.get('content-range') !== `bytes 0-${end}/${asset.size}` ||
        Number(response.headers.get('content-length')) !== end + 1 ||
        (await response.arrayBuffer()).byteLength !== end + 1
      )
        throw new Error(`Dictation CDN did not serve the requested range: ${asset.file}`)
    } finally {
      await response.body?.cancel().catch(() => undefined)
    }
  }
  await checkNarrationCdn(catalog, fetchImpl, { verifyBytes: true, timeoutMs: 5 * 60_000 })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, pack, directory = `out/dictation-models/${pack}`] = process.argv.slice(2)
  const catalog = readDictationModelCatalog(pack)
  if (mode === 'stage') await stageNarrationAssets(directory, catalog)
  else if (mode === 'verify') await verifyNarrationAssets(directory, catalog)
  else if (mode === 'check') await checkDictationModelCdn(catalog)
  else if (mode === 'publish') {
    await publishNarrationAssets(directory, catalog, process.env, undefined, dictationModelCdnUrl)
    await checkDictationModelCdn(catalog)
  } else
    throw new Error(
      'Usage: publish-dictation-model-assets.mjs stage|verify|check|publish sensevoice|whisper [directory]'
    )
  console.log(`Dictation model CDN ${mode} complete (${pack}, ${catalog.assets.length} files).`)
}
