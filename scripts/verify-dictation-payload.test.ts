import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import asar from '@electron/asar'
import { expect, it, onTestFinished } from 'vitest'
import verify from './verify-dictation-payload.cjs'

async function fixture(packed: string[], loose: string[] = []): Promise<string> {
  const tmp = await mkdtemp(join(tmpdir(), 'dictation-payload-'))
  onTestFinished(() => rm(tmp, { recursive: true, force: true }))
  const root = join(tmp, 'app'),
    source = join(tmp, 'source')
  for (const [dir, files] of [
    [source, packed],
    [root, loose]
  ] as const) {
    await mkdir(dir)
    for (const file of files) {
      await mkdir(dirname(join(dir, file)), { recursive: true })
      await writeFile(join(dir, file), '')
    }
  }
  await asar.createPackage(source, join(root, 'app.asar'))
  return root
}

it.each(['sherpa-onnx.node', 'libsherpa-onnx-c-api.dylib'])('rejects archived %s', async (name) => {
  const root = await fixture([`vendor/${name}`])
  await expect(verify(root, 'darwin-arm64')).rejects.toThrow(`app.asar:vendor/${name}`)
})

it.each([
  'app.asar.unpacked/libsherpa-onnx-cxx-api.so.2',
  'vendor/SHERPA-ONNX-C-API.DLL',
  'backend/node_modules/sherpa-onnx-win-x64/onnxruntime.dll'
])('rejects loose %s regardless of target', async (file) => {
  const root = await fixture(['index.js'], [file])
  await expect(verify(root, 'linux-x64')).rejects.toThrow(file)
})

it('allows the worker and non-Sherpa native dependencies', async () => {
  const root = await fixture(
    ['resources/dictation.cjs', 'other/addon.node'],
    ['backend/libonnxruntime.so.1']
  )
  await expect(verify(root, 'win32-x64')).resolves.toBeUndefined()
})
