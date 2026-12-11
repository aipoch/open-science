import { expect, it, vi } from 'vitest'
import { introductionDocumentParts } from './package-introduction-document'

it('keeps author markup literal and substitutes only indexed image attributes', async () => {
  const prefix =
    '<!doctype html><style>@media print { body { color: blue } }</style><script>const example = \'<img src="invalid">\'</script>'
  const blob = new Blob(['png'], { type: 'image/png' })
  const read = vi.fn(async () => blob)
  const content =
    prefix +
    '<IMG SRC="./a%20b.png"><img alt="again" src="./a%20b.png"><img src="data:image/png;base64,AAAA">'
  const parts = await introductionDocumentParts(content, read, new AbortController().signal)
  expect(parts).toEqual([
    prefix + '<IMG ',
    blob,
    '><img alt="again" ',
    blob,
    '><img src="data:image/png;base64,AAAA">'
  ])
  expect(read.mock.calls).toEqual([['./a%20b.png']])
})

it('retains alt text for unavailable attachments and stops at the introduction image limit', async () => {
  const read = vi.fn(async () => undefined)
  const parts = await introductionDocumentParts(
    Array.from({ length: 33 }, (_, i) => '<img alt="figure" src="./' + i + '.png">').join(''),
    read,
    new AbortController().signal
  )
  expect(parts.join('')).toBe('<img alt="figure" >'.repeat(33))
  expect(read).toHaveBeenCalledTimes(32)
})
