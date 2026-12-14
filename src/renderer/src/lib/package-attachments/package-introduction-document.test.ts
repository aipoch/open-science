import { expect, it, vi } from 'vitest'
import {
  packageAttachmentPreviewPath,
  parsePackageNoteDestination
} from '../../../../shared/package-attachment'
import { introductionDocumentParts } from './package-introduction-document'

it.each(['staged', 'stored'] as const)(
  'reuses one %s image across equivalent paths and preserves author markup',
  async (source) => {
    const prefix =
      '<!doctype html><style>@media print { body { color: blue } }</style><script>const example = \'<img src="invalid">\'</script>'
    const blob = new Blob(['png'], { type: 'image/png' })
    const read = vi.fn(async () => blob)
    const content =
      prefix +
      '<IMG SRC="a%20b.png"><img alt="again" src="./a%20b.png"><img src="attachment/a%20b.png"><img src="./attachment/a%20b.png"><img src="data:image/png;base64,AAAA">'
    const file = new File([blob], 'a b.png')
    const parts = await introductionDocumentParts(
      content,
      (destination) => {
        const target = parsePackageNoteDestination(destination)
        if (!target || !('name' in target) || target.name !== file.name) return undefined
        return source === 'staged'
          ? { file, mimeType: blob.type }
          : {
              source: 'packageAttachment',
              path: packageAttachmentPreviewPath('att_figure', 'a'.repeat(64)),
              size: blob.size,
              mimeType: blob.type
            }
      },
      read,
      new AbortController().signal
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

it('retains alt text for unavailable attachments and stops at the introduction image limit', async () => {
  const read = vi.fn(async () => undefined)
  const parts = await introductionDocumentParts(
    Array.from({ length: 33 }, (_, i) => '<img alt="figure" src="./' + i + '.png">').join(''),
    (path) => ({ path, size: 1, source: 'packageAttachment' }),
    read,
    new AbortController().signal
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
    '<img src="0.png">'.repeat(33) +
      Array.from({ length: count }, (_, i) => '<img src="' + (i + 1) + '.png">').join('') +
      '<img src="./attachment/0.png">',
    (path) => ({ path: path.split('/').at(-1)!, size, source: 'packageAttachment' }),
    read,
    new AbortController().signal
  )
  const images = parts.filter((part) => typeof part !== 'string')
  expect(images).toHaveLength(33 + count)
  expect(images.at(-1)).toBe(images[0])
  expect(read).toHaveBeenCalledTimes(count)
})

it('rejects overly complex sandbox documents before opening any image', async () => {
  const resolve = vi.fn(() => undefined)
  await expect(
    introductionDocumentParts(
      '<img src="plot.png">' + '<br>'.repeat(10_000),
      resolve,
      async () => undefined,
      new AbortController().signal
    )
  ).rejects.toThrow('too complex')
  expect(resolve).not.toHaveBeenCalled()
})
