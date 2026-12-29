import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { load } from 'js-yaml'
import {
  checkDictationModelCdn,
  readDictationModelCatalog
} from './publish-dictation-model-assets.mjs'
import {
  readNarrationCatalog,
  stageNarrationAssets,
  verifyNarrationAssets,
  publishNarrationAssets,
  checkNarrationCdn
} from './publish-narration-assets.mjs'
import {
  researchNarrationCdnUrl,
  dictationModelCdnUrl,
  localModelDownloadSources
} from '../src/main/local-models/download-sources'

const bytes = Buffer.from('narration fixture')
const asset = {
  file: 'model.onnx',
  size: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
  url: ''
}
asset.url = researchNarrationCdnUrl(asset)
const environment = {
  CDN_BASE_URL: 'https://statics.aipoch.com',
  S3_PREFIX: 'open-science/app/stable',
  S3_BUCKET: 'fixture-bucket'
}
const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
const stage = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'narration-publish-'))
  roots.push(root)
  await mkdir(join(root, asset.sha256))
  await writeFile(join(root, asset.sha256, asset.file), bytes)
  return root
}

it('deduplicates the platform catalogs and uses the same URLs as the client', async () => {
  const catalog = await readNarrationCatalog({ candidate: true })
  expect(new Set(catalog.assets.map((entry) => entry.url)).size).toBe(catalog.assets.length)
  expect(catalog.assets.filter((entry) => entry.file === 'model_quantized.onnx')).toHaveLength(1)
  for (const entry of catalog.assets) expect(entry.url).toBe(researchNarrationCdnUrl(entry))
  const { multilingualNarrationRevisions, mandarinRevisions } =
    await import('../packages/research-film/dist/model-catalog.js')
  const published = new Set(catalog.assets.map((entry) => entry.url))
  for (const revision of [
    ...multilingualNarrationRevisions(researchNarrationCdnUrl).filter((r) =>
      r.revision.startsWith('kokoro-node-v5-')
    ),
    ...mandarinRevisions(researchNarrationCdnUrl)
  ]) {
    for (const entry of revision.assets) {
      const [primary] = localModelDownloadSources(entry, 'research-narration')
      if (entry.url.startsWith('https://unpkg.com/onnxruntime-node@1.21.0/')) {
        expect(primary).toContain('https://registry.npmmirror.com/onnxruntime-node/1.21.0/files/')
        expect(published.has(researchNarrationCdnUrl(entry))).toBe(false)
      } else expect(published.has(primary)).toBe(true)
    }
  }
})

it('creates missing objects with conditional writes and pinned checksums', async () => {
  const root = await stage()
  const invoke = vi
    .fn()
    .mockReturnValueOnce({ status: 1, stderr: '(404)' })
    .mockReturnValue({ status: 0, stdout: '{}' })
  await publishNarrationAssets(root, { assets: [asset] }, environment, invoke)
  const args = invoke.mock.calls[1][1]
  expect(args).toContain('put-object')
  expect(args).toContain('--if-none-match')
  expect(args).toContain('*')
  expect(args).toContain(Buffer.from(asset.sha256, 'hex').toString('base64'))
  expect(args).toContain(new URL(asset.url).pathname.slice(1))
})

it('reuses identical objects and refuses conflicting existing bytes', async () => {
  const root = await stage()
  const invoke = vi.fn().mockReturnValue({
    status: 0,
    stdout: JSON.stringify({
      ContentLength: asset.size,
      ChecksumSHA256: Buffer.from(asset.sha256, 'hex').toString('base64')
    })
  })
  await publishNarrationAssets(root, { assets: [asset] }, environment, invoke)
  expect(invoke).toHaveBeenCalledOnce()
  invoke.mockReturnValue({ status: 0, stdout: '{}' })
  await expect(
    publishNarrationAssets(root, { assets: [asset] }, environment, invoke)
  ).rejects.toThrow('differ')
  expect(invoke).toHaveBeenCalledTimes(2)
})

it('refuses writes after corrupt staging bytes, forbidden HEAD or wrong destination', async () => {
  const root = await stage()
  const invoke = vi.fn().mockReturnValue({ status: 1, stderr: '(403) Forbidden' })
  await expect(
    publishNarrationAssets(root, { assets: [asset] }, environment, invoke)
  ).rejects.toThrow('Cannot inspect')
  expect(invoke).toHaveBeenCalledOnce()
  invoke.mockClear()
  await writeFile(join(root, asset.sha256, asset.file), Buffer.alloc(bytes.length))
  await expect(
    publishNarrationAssets(root, { assets: [asset] }, environment, invoke)
  ).rejects.toThrow('catalog')
  await expect(
    publishNarrationAssets(
      root,
      { assets: [asset] },
      { ...environment, CDN_BASE_URL: 'https://wrong.test' },
      invoke
    )
  ).rejects.toThrow('configuration')
  expect(invoke).not.toHaveBeenCalled()
})

it('verifies served bytes rather than trusting CDN response metadata', async () => {
  await checkNarrationCdn({ assets: [asset] }, async () => new Response(bytes), {
    verifyBytes: true
  })
  await expect(
    checkNarrationCdn({ assets: [asset] }, async () => new Response(Buffer.alloc(bytes.length)), {
      verifyBytes: true
    })
  ).rejects.toThrow('SHA-256')
})

it('publishes the immutable workflow revision without a separate source-ref override', async () => {
  const workflow = load(await readFile('.github/workflows/research-narration-cdn.yml', 'utf8')) as {
    on: { workflow_dispatch: { inputs: Record<string, { default?: unknown }> } }
    jobs: {
      publish: {
        steps: { name: string; uses?: string; with?: Record<string, unknown>; if?: string }[]
      }
    }
  }
  expect(workflow.on.workflow_dispatch.inputs.ref).toBeUndefined()
  expect(workflow.on.workflow_dispatch.inputs.dry_run.default).toBe(true)
  const steps = workflow.jobs.publish.steps
  const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout@'))!
  expect(checkout.with).toMatchObject({ ref: '${{ github.sha }}', 'persist-credentials': false })
  for (const name of ['Configure AWS credentials', 'Publish immutable narration assets']) {
    expect(steps.find((step) => step.name === name)?.if).toBe('${{ !inputs.dry_run }}')
  }
})

it.each([
  ['sensevoice', 3],
  ['whisper', 4]
] as const)('publishes the %s files to the same URLs the client uses', (pack, count) => {
  const catalog = readDictationModelCatalog(pack)
  expect(catalog.assets).toHaveLength(count)
  for (const { upstream, url, ...asset } of catalog.assets) {
    expect(url).toBe(dictationModelCdnUrl(asset))
    expect(upstream).toMatch(/^https:\/\//)
  }
  expect(() => readDictationModelCatalog('invalid')).toThrow('Choose sensevoice or whisper')
})

it('checks dictation CDN range support and the full verified object', async () => {
  const fixture = { ...asset, url: dictationModelCdnUrl(asset) }
  const catalog = { pack: 'sensevoice', assets: [fixture] }
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    if (!new Headers(init?.headers).has('Range')) return new Response(bytes)
    return new Response(bytes, {
      status: 206,
      headers: {
        'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}`,
        'Content-Length': String(bytes.length)
      }
    })
  })
  await checkDictationModelCdn(catalog, fetchImpl)
  expect(fetchImpl).toHaveBeenCalledTimes(2)
  await expect(checkDictationModelCdn(catalog, async () => new Response(bytes))).rejects.toThrow(
    'did not serve the requested range'
  )
})

it('publishes four basic voices, Japanese data and only the dedicated Mandarin voice', async () => {
  const { assets } = await readNarrationCatalog({ candidate: true })
  const voices = assets.filter((a) => a.file.startsWith('runtime-kokoro-js-voices-'))
  expect(voices).toHaveLength(4)
  expect(assets.filter((a) => a.file.startsWith('kokoro-zh-'))).toHaveLength(0)
  expect(assets.filter((a) => a.file === 'zm_009.bin')).toHaveLength(1)
  expect(voices.reduce((sum, a) => sum + a.size, 0)).toBe(4 * 522240)
  const dictionaries = assets.filter((a) => a.file.includes('-lexicon.'))
  expect(dictionaries.map((a) => a.file)).toEqual(['kokoro-ja-lexicon.bin.gz'])
  for (const asset of [...voices, ...dictionaries]) {
    expect(asset.upstream).toMatch(
      /^https:\/\/huggingface\.co\/[\w.-]+\/[\w.-]+\/resolve\/[a-f0-9]{40}\//
    )
    expect(
      localModelDownloadSources({ ...asset, url: asset.upstream }, 'research-narration')
    ).toEqual([researchNarrationCdnUrl(asset), asset.upstream])
  }
})

it('keeps unapproved packs out of the default promotion and refuses candidate writes', async () => {
  const bundles = await import('../packages/speech/dist/narration-bundles.js')
  vi.spyOn(bundles, 'narrationRollout').mockReturnValue('pending')
  const approved = await readNarrationCatalog()
  const next = await readNarrationCatalog({ candidate: true })
  expect(next.publicationBlocked).toBe(true)
  expect(
    approved.assets.some((a) => a.file === 'model_zh_uint8.onnx' || a.file.startsWith('espeak-ng'))
  ).toBe(false)
  const generated = next.assets.filter((a) => !a.upstream).map((a) => a.file)
  expect(generated.sort()).toEqual(
    [
      'espeak-ng.bin.gz',
      'model_zh_uint8.onnx',
      'segment.bin.gz',
      'pronunciation.bin.gz',
      'en.bin.gz'
    ].sort()
  )
  const invoke = vi.fn()
  await expect(publishNarrationAssets('unused', next, environment, invoke)).rejects.toThrow(
    /pending review/
  )
  expect(invoke).not.toHaveBeenCalled()
  const js = next.assets.find((a) => a.file === 'espeak-ng.js')!
  expect(js.revisions).toHaveLength(5)
  expect(js.upstream).toContain('@echogarden/espeak-ng-emscripten@0.3.5/')
  expect(next.assets.filter((a) => a.file === 'tokenizer.json')).toHaveLength(2)
})

it('stages generated inputs without fetching the CDN or accepting mismatched local bytes', async () => {
  const root = await stage(),
    inputs = join(root, 'input'),
    destination = join(root, 'verified')
  await mkdir(inputs)
  const catalog = { publicationBlocked: true, assets: [{ ...asset, upstream: null }] }
  await expect(stageNarrationAssets(destination, catalog)).rejects.toThrow(/generated inputs/)
  await writeFile(join(inputs, asset.file), Buffer.alloc(asset.size))
  await expect(stageNarrationAssets(destination, catalog, inputs)).rejects.toThrow(/catalog/)
  const staged = join(destination, asset.sha256, asset.file)
  await writeFile(staged, Buffer.alloc(asset.size))
  await writeFile(join(inputs, asset.file), bytes)
  await stageNarrationAssets(destination, catalog, inputs)
  await stageNarrationAssets(destination, catalog, inputs)
  await verifyNarrationAssets(destination, catalog)
  expect(JSON.parse(await readFile(join(destination, 'manifest.json'), 'utf8'))).toEqual(catalog)
})

it.each(['pending', 'approved', 'published'] as const)(
  'separates candidate publication from default distribution: %s',
  async (stage) => {
    const bundles = await import('../packages/speech/dist/narration-bundles.js')
    vi.spyOn(bundles, 'narrationRollout').mockReturnValue(stage)
    const current = await readNarrationCatalog()
    const candidate = await readNarrationCatalog({ candidate: true })
    expect(current.publicationBlocked).toBe(false)
    expect(current.assets.some((a) => a.file === 'model_zh_uint8.onnx')).toBe(stage === 'published')
    expect(candidate.publicationBlocked).toBe(stage === 'pending')
    expect(candidate.assets.some((a) => a.file === 'espeak-ng.js')).toBe(true)
  }
)
