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
      new AbortController().signal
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
    new AbortController().signal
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
    new AbortController().signal
  )
  expect(parts.filter((part) => typeof part !== 'string')).toHaveLength(33)
})

it('retains more images than the old count and aggregate budgets', async () => {
  const read = vi.fn(async () => new Blob(['png'], { type: 'image/png' }))
  const images = new PackageIntroductionImages(read)
  const uses = Array.from({ length: 40 }, (_, index) =>
    images.retain(indexedImage(`figure-${index}.png`, 8 * 1024 * 1024))
  )
  expect(uses.every(Boolean)).toBe(true)
  await Promise.all(uses.map((use) => use!.blob))
  expect(read).toHaveBeenCalledTimes(40)
  uses.forEach((use) => use!.release())
})

it('releases active preview bytes before admitting another image', async () => {
  const read = vi.fn(async () => {
    const blob = new Blob(['png'], { type: 'image/png' })
    Object.defineProperty(blob, 'size', { value: INTRODUCTION_IMAGE_ACTIVE_BYTES / 2 })
    return blob
  })
  const images = new PackageIntroductionImages(read)
  const first = images.retain(indexedImage('first.png', 1))!
  const second = images.retain(indexedImage('second.png', 1))!
  const third = images.retain(indexedImage('third.png', 1))!

  await expect(first.blob).resolves.toBeInstanceOf(Blob)
  await expect(second.blob).resolves.toBeInstanceOf(Blob)
  await expect(third.blob).resolves.toBeUndefined()

  first.release()
  const retry = images.retain(indexedImage('retry.png', 1))!
  await expect(retry.blob).resolves.toBeInstanceOf(Blob)
  second.release()
  retry.release()
})

it.each([
  [1, 40],
  [8 * 1024 * 1024, 16]
])(
  'counts unique %i-byte images and reuses them without an introduction budget',
  async (size, count) => {
    const parts = await introductionDocumentParts(
      '<img src="oversized.png">' +
        '<img src="0.png">'.repeat(33) +
        Array.from({ length: count }, (_, i) => '<img src="' + (i + 1) + '.png">').join('') +
        '<img src="./attachment/0.png">',
      (path) =>
        indexedImage(
          path.split('/').at(-1)!,
          path === 'oversized.png' ? 8 * 1024 * 1024 + 1 : size
        ),
      new AbortController().signal
    )
    const images = parts.filter((part) => typeof part !== 'string')
    expect(images).toHaveLength(35 + count)
    expect(images[1]).toMatchObject({ id: 'image-1' })
  }
)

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
    new AbortController().signal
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
  const signal = new AbortController().signal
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
