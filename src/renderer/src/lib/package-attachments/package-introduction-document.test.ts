import { expect, it, vi } from 'vitest'
import {
  packageAttachmentPreviewPath,
  parsePackageNoteDestination
} from '../../../../shared/package-attachment'
import { introductionDocumentParts } from './package-introduction-document'
import { INTRODUCTION_IMAGE_ACTIVE_BYTES } from './package-introduction-content'
import {
  PackageIntroductionImages,
  type ResolvePackageIntroductionImage
} from './package-introduction-images'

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
  (source) => {
    const prefix =
      '<!doctype html><style>@media print { body { color: blue } }</style><script>const example = \'<img src="invalid">\'</script>'
    const blob = new Blob(['png'], { type: 'image/png' })
    const content =
      prefix +
      '<IMG SRC="  a%20b.png "><img alt="again" src="./a%20b.png"><img src="attachment/a%20b.png"><img src="./attachment/a%20b.png"><img src="data:image/png;base64,AAAA">'
    const file = new File([blob], 'a b.png')
    const parts = introductionDocumentParts(content, (destination) => {
      const target = parsePackageNoteDestination(destination)
      if (!target || !('name' in target) || target.name !== file.name) return undefined
      return source === 'staged'
        ? { file, mimeType: blob.type }
        : indexedImage(packageAttachmentPreviewPath('att_figure', 'a'.repeat(64)), blob.size)
    })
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

it('keeps one package image reference on high-DPI displays', () => {
  const file = new File(['png'], 'plot.png', { type: 'image/png' })
  const parts = introductionDocumentParts(
    '<img srcset="https://example.org/plot.png 2x" src="plot.png" alt="Plot">',
    () => ({ file, mimeType: file.type })
  )
  expect(parts).toEqual([
    '<img ',
    ' ',
    { id: 'image-0', destination: 'plot.png', image: expect.anything() },
    ' alt="Plot">'
  ])
})

it('keeps trying distinct package images after the old introduction image limit', () => {
  const parts = introductionDocumentParts(
    Array.from({ length: 33 }, (_, i) => '<img alt="figure" src="./' + i + '.png">').join(''),
    (path) => indexedImage(path, 1)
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
  const half = INTRODUCTION_IMAGE_ACTIVE_BYTES / 2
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

it('preserves image offsets after a large script, including with malformed table markup', () => {
  const prefix =
    '<!DOCTYPE html>\r\n<script><!--<script>' +
    'const series = "' +
    '数📈'.repeat(50_000) +
    '";</script><img src="script.png">--></script>' +
    '<template><template><img src="template.png"></template></template>' +
    '<table>chart<img '
  const file = new File(['png'], 'plot.png', { type: 'image/png' })
  const resolve = vi.fn(() => ({ file, mimeType: file.type }))
  const parts = introductionDocumentParts(
    prefix + 'src="plot&#46;png" srcset="alternate.png 2x"><tr><td>end',
    resolve
  )

  expect(resolve.mock.calls).toEqual([['plot.png']])
  expect(parts).toEqual([
    prefix,
    { id: 'image-0', destination: 'plot.png', image: expect.anything() },
    ' ',
    '><tr><td>end'
  ])
})

it('counts text nodes at the document complexity boundary without images', () => {
  // The first pre loses its only newline. The second retains a whitespace text node.
  const content = '<pre>\n</pre><pre>\r\n  \t </pre>' + '<br>'.repeat(9_993)
  const resolve = vi.fn(() => undefined)

  expect(introductionDocumentParts(content, resolve)).toEqual([content])
  expect(() => introductionDocumentParts(content + 'x', resolve)).toThrow('too complex')
  expect(resolve).not.toHaveBeenCalled()
})

it.each([
  ['', '<br>'],
  ['<template>', '<br>'],
  ['<template>', '<!-- node -->']
])('rejects overly complex sandbox documents before opening any image (%s %s)', (prefix, node) => {
  const resolve = vi.fn(() => undefined)
  expect(() =>
    introductionDocumentParts('<img src="plot.png">' + prefix + node.repeat(10_000), resolve)
  ).toThrow('too complex')
  expect(resolve).not.toHaveBeenCalled()
})
