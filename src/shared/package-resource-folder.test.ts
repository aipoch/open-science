import { describe, expect, it } from 'vitest'
import { unzipSync, strFromU8 } from 'fflate'
import { packPackageResourceFolder } from './package-resource-folder'
import { CONNECTOR_TEMPLATE_MAX_BYTES } from './settings-runtime'

function member(path: string, contents: string): File {
  return Object.defineProperty(
    new File([contents], path.split('/').at(-1)!),
    'webkitRelativePath',
    {
      value: path
    }
  )
}

describe('resource folder ZIP uploads', () => {
  it.each([
    ['skill', ['SKILL.md', 'references/methods.txt']],
    ['specialist', ['manifest.json', 'specialist.json', 'skills/demo/SKILL.md']],
    ['connector', ['example.json']]
  ] as const)('keeps paths relative to the selected %s folder', async (kind, paths) => {
    const files = paths.map((path) => member('review/' + path, path))
    const zip = await packPackageResourceFolder(kind, files, new AbortController().signal)
    expect(zip.name).toBe('review.zip')
    expect(zip.type).toBe('application/zip')
    const contents = unzipSync(new Uint8Array(await zip.arrayBuffer()))
    expect(Object.keys(contents)).toEqual(paths)
    for (const path of paths) expect(strFromU8(contents[path])).toBe(path)
  })

  it('omits ignored Skill metadata without reading it', async () => {
    const ignored = ['.gitignore', '.github/workflows/check.yml', '.env'].map((path) =>
      member('root/' + path, 'excluded')
    )
    for (const file of ignored) {
      Object.defineProperty(file, 'slice', {
        value: () => {
          throw new Error('unexpected read')
        }
      })
    }
    const signal = new AbortController().signal
    const zip = await packPackageResourceFolder(
      'skill',
      [...ignored, member('root/SKILL.md', 'skill')],
      signal
    )
    expect(Object.keys(unzipSync(new Uint8Array(await zip.arrayBuffer())))).toEqual(['SKILL.md'])
    await expect(packPackageResourceFolder('skill', ignored, signal)).rejects.toMatchObject({
      code: 'RESOURCE_FORMAT_INVALID'
    })
  })

  it('rejects unsafe paths, mixed selections, and ambiguous connector layouts', async () => {
    const signal = new AbortController().signal
    await expect(
      packPackageResourceFolder(
        'skill',
        [member('root/SKILL.md', 'skill'), member('root/.github/../bad', 'config')],
        signal
      )
    ).rejects.toMatchObject({ code: 'RESOURCE_FORMAT_INVALID' })
    for (const paths of [
      ['root/../bad.json'],
      ['root/child/bad.json'],
      ['root/one.json', 'root/two.json'],
      ['root/one.json', 'other/two.json'],
      ['root/.env'],
      []
    ]) {
      await expect(
        packPackageResourceFolder(
          'connector',
          paths.map((path) => member(path, '{}')),
          signal
        )
      ).rejects.toMatchObject({ code: 'RESOURCE_FORMAT_INVALID' })
    }
  })

  it('checks the entire input budget before reading, and honours cancellation', async () => {
    const file = member('review/example.json', '')
    Object.defineProperty(file, 'size', { value: CONNECTOR_TEMPLATE_MAX_BYTES + 1 })
    Object.defineProperty(file, 'slice', {
      value: () => {
        throw new Error('unexpected read')
      }
    })
    await expect(
      packPackageResourceFolder('connector', [file], new AbortController().signal)
    ).rejects.toMatchObject({
      code: 'RESOURCE_TOO_LARGE'
    })
    await expect(
      packPackageResourceFolder('connector', [file], AbortSignal.abort())
    ).rejects.toMatchObject({ name: 'AbortError' })
  })
})
