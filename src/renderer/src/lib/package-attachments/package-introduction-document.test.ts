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
              mimeType: blob.type
            }
      },
      read,
      new AbortController().signal
    )
    expect(parts).toEqual([
      prefix + '<IMG ',
      blob,
      '><img alt="again" ',
      blob,
      '><img ',
      blob,
      '><img ',
      blob,
      '><img src="data:image/png;base64,AAAA">'
    ])
    expect(read).toHaveBeenCalledTimes(1)
  }
)

it('retains alt text for unavailable attachments and stops at the introduction image limit', async () => {
  const read = vi.fn(async () => undefined)
  const parts = await introductionDocumentParts(
    Array.from({ length: 33 }, (_, i) => '<img alt="figure" src="./' + i + '.png">').join(''),
    (path) => ({ path, source: 'packageAttachment' }),
    read,
    new AbortController().signal
  )
  expect(parts.join('')).toBe('<img alt="figure" >'.repeat(33))
  expect(read).toHaveBeenCalledTimes(32)
})
