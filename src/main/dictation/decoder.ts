import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DICTATION_TIMEOUT, type DictationLanguage } from '../../shared/local-models'
import type { LocalModelUse } from '../local-models/owner'
import { runtimeMetadata } from '../runtime-metadata'

export const isEngineFile = (file: string): boolean =>
  /\.(?:node|dylib|dll|so(?:\.\d+)*)$/.test(file)

export type DictationDecoder = { decode(pcm: Buffer): Promise<string>; close(): Promise<void> }

export const dictationWorkerPath = (applicationPath: string): string =>
  join(
    basename(applicationPath) === 'app.asar' ? applicationPath + '.unpacked' : applicationPath,
    'resources',
    'dictation.cjs'
  )

export async function openDictationDecoder(
  model: LocalModelUse,
  signal: AbortSignal,
  language: DictationLanguage,
  extension?: LocalModelUse
): Promise<DictationDecoder> {
  const { applicationPath } = runtimeMetadata()
  const asset = (name: string): string => {
    const file = (extension ?? model).assets.find((a) => a.file === name)
    if (!file) throw new Error('Missing speech recognition asset.')
    return file.path
  }
  const directory = await mkdtemp(join(tmpdir(), 'open-science-dictation-'))
  try {
    // Load only the reviewed addon and libraries from a private directory for this recording.
    for (const file of model.assets.filter((a) => isEngineFile(a.file))) {
      signal.throwIfAborted()
      const bytes = await readFile(file.path)
      if (createHash('sha256').update(bytes).digest('hex') !== file.sha256)
        throw new Error('Speech engine integrity check failed.')
      await writeFile(join(directory, file.file), bytes, { flag: 'wx', mode: 0o600 })
    }
    signal.throwIfAborted()
    const files = extension
      ? ['base-tokens.txt', 'base-encoder.int8.onnx', 'base-decoder.int8.onnx']
      : ['tokens.txt', 'model.int8.onnx']
    const child = spawn(
      process.execPath,
      [
        dictationWorkerPath(applicationPath),
        join(directory, 'sherpa-onnx.node'),
        language,
        ...files.map(asset)
      ],
      {
        cwd: directory,
        windowsHide: true,
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: {
          ELECTRON_RUN_AS_NODE: '1',
          ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot })
        }
      }
    )
    let pending: ReturnType<typeof Promise.withResolvers<string>> | undefined
    const kill = (): void => {
      child.kill('SIGKILL')
    }
    const failed = (): void => {
      pending?.reject(new Error('Speech recognition failed.'))
    }
    signal.addEventListener('abort', kill, { once: true })
    const closed = new Promise<void>((resolve) =>
      child.once('close', () => {
        failed()
        resolve()
      })
    )
    child.on('error', failed)
    child.on('message', (text) => {
      if (typeof text === 'string' && text.length <= 65536) pending?.resolve(text)
      else failed()
    })
    return {
      async decode(pcm) {
        signal.throwIfAborted()
        if (!child.connected || pending) throw new Error('Speech recognition is unavailable.')
        pending = Promise.withResolvers<string>()
        const timer = setTimeout(() => {
          pending?.reject(new Error(DICTATION_TIMEOUT))
          kill()
        }, 90_000)
        try {
          child.send(pcm, (error) => {
            if (error) failed()
          })
          return await pending.promise
        } finally {
          clearTimeout(timer)
          pending = undefined
        }
      },
      async close() {
        signal.removeEventListener('abort', kill)
        kill()
        await closed
        await rm(directory, { recursive: true, force: true })
      }
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}
