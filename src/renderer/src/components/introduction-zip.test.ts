import { strToU8, zipSync } from 'fflate'
import { expect, it } from 'vitest'
import { readIntroductionZip, INTRODUCTION_ZIP_MAX_BYTES } from './introduction-zip'

function archive(files: Record<string, string>, level: 0 | 6 = 6): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(
    zipSync(
      Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])),
      { level }
    )
  )
}

const read = (
  data: Uint8Array<ArrayBuffer>,
  signal = new AbortController().signal
): ReturnType<typeof readIntroductionZip> =>
  readIntroductionZip(new File([data], 'introduction.zip'), signal)

it.each([0, 6] as const)('reads stored and compressed introductions (level %i)', async (level) => {
  const files = await read(
    archive(
      {
        'introduction/': '',
        'introduction/introduction.html': '<p>你好</p>',
        'introduction/图表/样式.css': 'body{color:blue}',
        '__MACOSX/._introduction': 'metadata',
        'introduction/.DS_Store': 'metadata'
      },
      level
    )
  )
  expect(files.map(({ path }) => path)).toEqual(['introduction.html', '图表/样式.css'])
  expect(await files[0].file.text()).toBe('<p>你好</p>')
  expect(files[1].file.type).toBe('text/css')
})

it('also accepts a root Markdown entry and stops when cancelled', async () => {
  const data = archive({ 'introduction.md': '# Results' })
  const [item] = await read(data)
  expect(item.path).toBe('introduction.md')
  await expect(read(data, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
})

it.each([
  '../introduction.md',
  '/introduction.md',
  'assets/../a.png',
  'C:/test.png',
  'assets\\x.png',
  'assets//x.png',
  'INTRODUCTION.HTML'
])('rejects unsafe or duplicate paths: %s', async (path) => {
  await expect(read(archive({ 'introduction.html': 'Hello', [path]: 'text' }))).rejects.toThrow()
})

it('rejects unreadable entries, malformed archives and bad checksums', async () => {
  await expect(read(strToU8('not zip') as Uint8Array<ArrayBuffer>)).rejects.toThrow()
  await expect(read(archive({ 'introduction.md': '  ' }))).rejects.toThrow()
  const data = archive({ 'introduction.md': '# Results' }, 0)
  data[30 + 'introduction.md'.length] ^= 1
  await expect(read(data)).rejects.toThrow()
})

it.each(['link', 'encrypted', 'large', 'short', 'mismatched'])(
  'rejects invalid metadata: %s',
  async (kind) => {
    const data = archive({ 'introduction.html': '<h1>Results</h1>' })
    const view = new DataView(data.buffer)
    const offset = view.getUint32(data.length - 6, true)
    if (kind === 'link') view.setUint32(offset + 38, 0o120777 << 16, true)
    if (kind === 'encrypted') {
      view.setUint16(offset + 8, 1, true)
      view.setUint16(6, 1, true)
    }
    if (kind === 'large' || kind === 'short') {
      const size = kind === 'large' ? INTRODUCTION_ZIP_MAX_BYTES + 1 : 2
      view.setUint32(offset + 24, size, true)
      view.setUint32(22, size, true)
    }
    if (kind === 'mismatched') data[30] ^= 1
    await expect(read(data)).rejects.toThrow()
  }
)
