import { expect, it, vi } from 'vitest'
import {
  packageAttachmentPreviewPath,
  parsePackageNoteDestination
} from '../../../../shared/package-attachment'
import { introductionDocumentParts } from './package-introduction-document'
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
  'reuses one %s image across equivalent paths and preserves author markup',
  async (source) => {
    const prefix =
      '<!doctype html><style>@media print { body { color: blue } }</style><script>const example = \'<img src="invalid">\'</script>'
    const blob = new Blob(['png'], { type: 'image/png' })
    const read = vi.fn(async () => blob)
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
      new AbortController().signal,
      new PackageIntroductionImages(read)
    )
    const image = { blob, destination: 'a%20b.png' }
    expect(parts).toEqual([
      prefix + '<IMG ',
      image,
      '><img alt="again" ',
      image,
      '><img ',
      image,
      '><img ',
      image,
      '><img src="data:image/png;base64,AAAA">'
    ])
    expect(read).toHaveBeenCalledTimes(1)
  }
)

it('keeps the verified package image on high-DPI displays', async () => {
  const file = new File(['png'], 'plot.png', { type: 'image/png' })
  const parts = await introductionDocumentParts(
    '<img srcset="https://example.org/plot.png 2x" src="plot.png" alt="Plot">',
    () => ({ file, mimeType: file.type }),
    new AbortController().signal
  )
  expect(parts).toEqual([
    '<img ',
    ' ',
    { blob: expect.any(Blob), destination: 'plot.png' },
    ' alt="Plot">'
  ])
})

it('retains alt text for unavailable attachments and stops at the introduction image limit', async () => {
  const read = vi.fn(async () => undefined)
  const parts = await introductionDocumentParts(
    Array.from({ length: 33 }, (_, i) => '<img alt="figure" src="./' + i + '.png">').join(''),
    (path) => indexedImage(path, 1),
    new AbortController().signal,
    new PackageIntroductionImages(read)
  )
  expect(parts.join('')).toBe('<img alt="figure" >'.repeat(33))
  expect(read).toHaveBeenCalledTimes(32)
})

it.each([
  [1, 32],
  [8 * 1024 * 1024, 8]
])('counts unique %i-byte images and reuses them after reaching the limit', async (size, count) => {
  const read = vi.fn(async () => new Blob(['x']))
  const parts = await introductionDocumentParts(
    '<img src="oversized.png">' +
      '<img src="0.png">'.repeat(33) +
      Array.from({ length: count }, (_, i) => '<img src="' + (i + 1) + '.png">').join('') +
      '<img src="./attachment/0.png">',
    (path) =>
      indexedImage(path.split('/').at(-1)!, path === 'oversized.png' ? 8 * 1024 * 1024 + 1 : size),
    new AbortController().signal,
    new PackageIntroductionImages(read)
  )
  const images = parts.filter((part) => typeof part !== 'string')
  expect(images).toHaveLength(33 + count)
  expect(images.at(-1)).toBe(images[0])
  expect(read).toHaveBeenCalledTimes(count)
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
    new AbortController().signal
  )

  expect(resolve.mock.calls).toEqual([['plot.png']])
  expect(parts).toEqual([
    prefix,
    { blob: expect.any(Blob), destination: 'plot.png' },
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
