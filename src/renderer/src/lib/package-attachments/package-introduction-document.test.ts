import { expect, it, vi } from 'vitest'
import { introductionAssetPath, prepareIntroduction } from '../../../../shared/introduction-runtime'
import {
  packageAttachmentPreviewPath,
  parsePackageNoteDestination
} from '../../../../shared/package-attachment'
import { directoryReader } from './package-introduction-assets'
import { introductionDocumentParts } from './package-introduction-document'
import { INTRODUCTION_PREVIEW_ACTIVE_BYTES } from './package-introduction-content'
import {
  PackageIntroductionImages,
  type ResolvePackageIntroductionImage
} from './package-introduction-images'

const signal = new AbortController().signal
const indexedImage = (
  path: string,
  size: number
): NonNullable<ReturnType<ResolvePackageIntroductionImage>> => ({
  source: 'packageAttachment',
  path,
  size,
  mimeType: 'image/png',
  projectId: 'project-1',
  sessionId: 'session-1'
})

it.each(['staged', 'stored'] as const)(
  'emits one %s image reference per equivalent path and preserves author markup',
  async (source) => {
    const prefix =
      '<!doctype html><style>@media print { body { color: blue } }</style><script>const example = \'<img src="invalid">\'</script>'
    const blob = new Blob(['png'], { type: 'image/png' })
    const content =
      prefix +
      '<IMG SRC="  a%20b.png "><img alt="again" src="./a%20b.png"><img src="attachment/a%20b.png"><img src="./attachment/a%20b.png"><img src="data:image/png;base64,AAAA">'
    const file = new File([blob], 'a b.png')
    const parts = await introductionDocumentParts(
      content,
      (destination) => {
        const target = parsePackageNoteDestination(destination)
        if (!target || !('name' in target) || target.name !== file.name) return undefined
        return source === 'staged'
          ? { file, mimeType: blob.type }
          : indexedImage(packageAttachmentPreviewPath('att_figure', 'a'.repeat(64)), blob.size)
      },
      signal
    )
    expect(parts).toEqual([
      prefix + '<IMG ',
      { id: 'image-0', destination: 'a%20b.png', image: expect.anything() },
      '><img alt="again" ',
      { id: 'image-1', destination: './a%20b.png', image: expect.anything() },
      '><img ',
      { id: 'image-2', destination: 'attachment/a%20b.png', image: expect.anything() },
      '><img ',
      { id: 'image-3', destination: './attachment/a%20b.png', image: expect.anything() },
      '><img src="data:image/png;base64,AAAA">'
    ])
  }
)

it('keeps one package image reference on high-DPI displays', async () => {
  const file = new File(['png'], 'plot.png', { type: 'image/png' })
  const parts = await introductionDocumentParts(
    '<img srcset="https://example.org/plot.png 2x" src="plot.png" alt="Plot">',
    () => ({ file, mimeType: file.type }),
    signal
  )
  expect(parts).toEqual([
    '<img ',
    ' ',
    { id: 'image-0', destination: 'plot.png', image: expect.anything() },
    ' alt="Plot">'
  ])
})

it('keeps trying distinct package images after the old introduction image limit', async () => {
  const parts = await introductionDocumentParts(
    Array.from({ length: 33 }, (_, i) => '<img alt="figure" src="./' + i + '.png">').join(''),
    (path) => indexedImage(path, 1),
    signal
  )
  expect(parts.filter((part) => typeof part !== 'string')).toHaveLength(33)
})

it('rejects oversized AVIF drafts and checks the actual managed preview before reading', async ({
  onTestFinished
}) => {
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  const images = new PackageIntroductionImages()
  const size = 8 * 1024 * 1024 + 1
  const mimeType = 'image/avif'
  const file = new File(['avif'], 'draft.avif', { type: mimeType })
  Object.defineProperty(file, 'size', { value: size })
  expect(images.retain({ file, mimeType })).toBeUndefined()

  const acquire = vi.fn().mockResolvedValue({ id: 'preview', size, mimeType })
  const readRange = vi.fn()
  const release = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('window', { api: { previewResources: { acquire, readRange, release } } })
  const use = images.retain(indexedImage('figure.png', 1))!
  await expect(use.blob).resolves.toBeUndefined()
  expect(readRange).not.toHaveBeenCalled()
  expect(release).toHaveBeenCalledExactlyOnceWith({ resourceId: 'preview' })
  use.release()
})

it('limits parallel reads and drops a queued image when its last reference leaves', async ({
  onTestFinished
}) => {
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  const gate = Promise.withResolvers<void>()
  const acquire = vi.fn(async ({ path }: { path: string }) => {
    await gate.promise
    return { id: path, size: 1, mimeType: 'image/png' }
  })
  const readRange = vi
    .fn()
    .mockResolvedValue({ begin: 0, end: 1, total: 1, data: new Uint8Array(1) })
  vi.stubGlobal('window', {
    api: { previewResources: { acquire, readRange, release: vi.fn().mockResolvedValue(undefined) } }
  })
  const images = new PackageIntroductionImages()
  const uses = Array.from({ length: 6 }, (_, index) =>
    images.retain(indexedImage(`figure-${index}.png`, 1))!
  )
  await Promise.resolve()
  expect(acquire).toHaveBeenCalledTimes(4)
  uses[4].release()
  gate.resolve()
  const results = await Promise.all(uses.map((use) => use.blob))
  expect(results[4]).toBeUndefined()
  expect(results[5]).toBeInstanceOf(Blob)
  expect(acquire).toHaveBeenCalledTimes(5)
  uses.forEach((use) => use.release())
})

it('resumes the same visible image after the last shared reference frees space', async () => {
  const images = new PackageIntroductionImages()
  const draft = (name: string, size: number): { file: File; mimeType: string } => {
    const file = new File(['png'], name, { type: 'image/png' })
    // Simulate the metadata without allocating two 64 MiB test files.
    Object.defineProperty(file, 'size', { value: size })
    return { file, mimeType: file.type }
  }
  const half = INTRODUCTION_PREVIEW_ACTIVE_BYTES / 2
  const source = draft('first.png', half)
  const first = images.retain(source)!
  const duplicate = images.retain(source)!
  const second = images.retain(draft('second.png', half - 1))!
  await Promise.all([first.blob, second.blob])
  const waiting = draft('third.png', 2)
  const slice = vi.spyOn(waiting.file, 'slice')
  const third = images.retain(waiting)!
  const cancelled = images.retain(draft('cancelled.png', 2))!
  await Promise.resolve()
  first.release()
  cancelled.release()
  await expect(cancelled.blob).resolves.toBeUndefined()
  expect(slice).not.toHaveBeenCalled()
  duplicate.release()
  await expect(third.blob).resolves.toBeInstanceOf(Blob)
  expect(slice).toHaveBeenCalledOnce()
  second.release()
  third.release()
})

it('preserves image offsets after a large script, including with malformed table markup', async () => {
  const prefix =
    '<!DOCTYPE html>\r\n<script><!--<script>' +
    'const series = "' +
    '数📈'.repeat(50_000) +
    '";</script><img src="script.png">--></script>' +
    '<template><template><img src="template.png"></template></template>' +
    '<table>chart<img '
  const file = new File(['png'], 'plot.png', { type: 'image/png' })
  const resolve = vi.fn(() => ({ file, mimeType: file.type }))
  const parts = await introductionDocumentParts(
    prefix + 'src="plot&#46;png" srcset="alternate.png 2x"><tr><td>end',
    resolve,
    signal
  )

  expect(resolve.mock.calls).toEqual([['plot.png']])
  expect(parts).toEqual([
    prefix,
    { id: 'image-0', destination: 'plot.png', image: expect.anything() },
    ' ',
    '><tr><td>end'
  ])
})

it('counts text nodes at the document complexity boundary without images', async () => {
  // The first pre loses its only newline. The second retains a whitespace text node.
  const content = '<pre>\n</pre><pre>\r\n  \t </pre>' + '<br>'.repeat(9_993)
  const resolve = vi.fn(() => undefined)

  await expect(introductionDocumentParts(content, resolve, signal)).resolves.toEqual([content])
  await expect(introductionDocumentParts(content + 'x', resolve, signal)).rejects.toThrow(
    'too complex'
  )
  expect(resolve).not.toHaveBeenCalled()
})

it.each([
  ['', '<br>'],
  ['<template>', '<br>'],
  ['<template>', '<!-- node -->']
])(
  'rejects overly complex sandbox documents before opening any image (%s %s)',
  async (prefix, node) => {
    const resolve = vi.fn(() => undefined)
    await expect(
      introductionDocumentParts(
        '<img src="plot.png">' + prefix + node.repeat(10_000),
        resolve,
        new AbortController().signal
      )
    ).rejects.toThrow('too complex')
    expect(resolve).not.toHaveBeenCalled()
  }
)

it('keeps presentation images separate from same-name business targets, including CSS and fonts', async () => {
  const picture = new Blob(['data'], { type: 'image/png' })
  const readAsset = vi.fn(async (path: string) => {
    if (path === 'assets/logo.png') return picture
    if (path === 'styles/main.css')
      return new Blob([
        '/*url(fake)*/p{content:"url(fake)";background:url(../assets/logo.png)}@font-face{src:url("./font.woff2")}'
      ])
    if (path === 'styles/font.woff2' || path === 'scripts/load.js') return new Blob(['data'])
    throw new Error(path)
  })
  const businessImage = vi.fn(async (destination: string) => ({ destination, blob: picture }))
  const script = '<script>const sample = \'<img src="a.png">\'</script>'
  const parts = await prepareIntroduction(
    script +
      '<link rel=stylesheet href="./styles/main.css"><script defer src="./scripts/load.js"></script>' +
      '<style>p{background:url(./assets/logo.png)}</style><i style="background:url(&quot;./assets/logo.png&quot;)"></i>' +
      '<img src="./assets/logo.png"><img src="./logo.png">',
    {
      signal: new AbortController().signal,
      readAsset,
      businessImage
    }
  )
  expect(businessImage.mock.calls).toEqual([['./logo.png']])
  expect(parts).toContainEqual({ destination: './logo.png', blob: picture })
  expect(parts).toContainEqual(expect.objectContaining({ asset: 'assets/logo.png', as: 'src' }))
  expect(parts).toContainEqual(expect.objectContaining({ asset: 'scripts/load.js', as: 'src' }))
  expect(parts).toContainEqual(
    expect.objectContaining({
      asset: 'styles/main.css',
      as: 'href',
      css: expect.arrayContaining([{ path: 'assets/logo.png' }, { path: 'styles/font.woff2' }])
    })
  )
  expect(readAsset).toHaveBeenCalledTimes(4)
  expect(parts.filter((part) => typeof part === 'string').join('')).toContain(script)
})

it.each([
  '<script src="./business.js"></script>',
  '<script type="module">import "./scripts/load.js"</script>',
  '<link rel="stylesheet" href="./styles/missing.css">',
  '<img src="./assets/missing.png">',
  '<img src="./assets/%2e%2e/logo.png">',
  '<style>body{background:url(../assets/logo.png)}</style>',
  '<style>body{background:url(./logo.png)}</style>',
  '<style>@import "./styles/main.css"</style>'
])(
  'rejects unsupported or missing dependencies before opening business images: %s',
  async (markup) => {
    const businessImage = vi.fn(async () => undefined)
    await expect(
      prepareIntroduction('<img src="./logo.png">' + markup, {
        signal: new AbortController().signal,
        readAsset: async (path) => {
          throw new Error(path)
        },
        businessImage
      })
    ).rejects.toThrow()
    expect(businessImage).not.toHaveBeenCalled()
  }
)

it('decodes only once and resolves literal dot segments only from CSS', async () => {
  expect(introductionAssetPath('./assets/%2520.png')).toBeUndefined()
  expect(introductionAssetPath('../assets/e%CC%81.png', 'styles/main.css')).toBeUndefined()
  for (const path of [
    './attachment/logo.png',
    './.resources/skill/id',
    '%2E%2E/file.png',
    './../assets/x',
    '//a/a.png',
    'assets/%2f.png',
    'assets/f?x',
    'assets/f#x',
    'assets//x'
  ]) {
    expect(introductionAssetPath(path)).toBeUndefined()
  }
})

it('preserves v1 notes with missing dependencies and strips active request hints in directory previews', async () => {
  const signal = new AbortController().signal
  const businessImage = vi.fn(async () => undefined)
  const legacy =
    '<link rel="stylesheet" href="missing.css"><script src="legacy.js"></script><p>Guide</p>'
  expect(await prepareIntroduction(legacy, { signal, businessImage })).toEqual([legacy])
  const parts = await prepareIntroduction(
    '<base href="https://invalid.test/"><meta http-equiv="refresh" content="0;url=https://invalid.test/">' +
      '<link rel=preload as=script href="https://invalid.test/"><iframe srcdoc="remote" src="remote"></iframe>' +
      '<picture><source srcset="remote"><img alt="Offline" srcset="remote" src="remote"></picture>',
    {
      signal,
      businessImage,
      readAsset: async (path) => {
        throw new Error(path)
      }
    }
  )
  const html = parts.join('')
  expect(html).toContain('alt="Offline"')
  expect(html).not.toMatch(/invalid|remote|srcset|srcdoc|preload|refresh|<base/)
})

it('does not decode unused draft assets when previewing a folder', async () => {
  const file = new File([Uint8Array.of(255)], 'unused.txt')
  const parts = await introductionDocumentParts(
    '<p>Body</p>',
    () => undefined,
    new AbortController().signal,
    directoryReader([{ file, path: 'data/unused.txt', size: 1, mimeType: 'text/plain' }])
  )
  expect(parts).toEqual(['<p>Body</p>'])
})

it('trims local HTML URLs before discovering and binding directory assets', async () => {
  const parts = await prepareIntroduction(
    '<script src=" ./js/main.js "></script><img src=" ./img/a.png ">',
    {
      signal,
      readAsset: async () => new Blob(['x']),
      businessImage: async () => undefined
    }
  )
  for (const asset of ['js/main.js', 'img/a.png'])
    expect(parts).toContainEqual(expect.objectContaining({ asset, as: 'src' }))
})

it('decodes a shared external stylesheet only once for discovery and output', async () => {
  const decode = vi.spyOn(TextDecoder.prototype, 'decode')
  try {
    const parts = await prepareIntroduction('<link rel=stylesheet href="css/a.css">'.repeat(2), {
      signal,
      readAsset: async () => new Blob(['p{background:url(../img/a.png)}']),
      businessImage: async () => undefined
    })
    expect(parts.filter((part) => typeof part !== 'string' && 'css' in part)).toHaveLength(2)
    expect(decode).toHaveBeenCalledTimes(1)
  } finally {
    decode.mockRestore()
  }
})
