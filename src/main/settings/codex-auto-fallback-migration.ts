import { lstat, open, opendir } from 'node:fs/promises'
import { join } from 'node:path'

import { isCodexModelProviderId } from '../../shared/application-command-contract'
import { CODEX_SUBSCRIPTION_MODEL_PROVIDERS } from '../../shared/codex-runtime'

const MAX_ENTRIES = 20_000
const MAX_HEADER_BYTES = 64 * 1024

const readRolloutProvider = async (path: string, buffer: Buffer): Promise<string> => {
  const handle = await open(path, 'r')
  try {
    const metadata = await handle.stat()
    if (!metadata.isFile()) throw new Error('Expected a regular Codex rollout file.')
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        Math.min(1024, buffer.length - offset),
        offset
      )
      if (!bytesRead) break
      const end = buffer.subarray(offset, offset + bytesRead).indexOf(10)
      if (end !== -1) {
        const header = JSON.parse(buffer.toString('utf8', 0, offset + end))
        if (
          header?.type === 'session_meta' &&
          isCodexModelProviderId(header.payload?.model_provider)
        )
          return header.payload.model_provider
        break
      }
      offset += bytesRead
    }
    throw new Error('Codex rollout metadata could not be read.')
  } finally {
    await handle.close()
  }
}

export const inspectCodexAutoFallbackRollouts = async (
  codexHome: string
): Promise<'safe' | 'https-sessions' | 'incomplete'> => {
  const sessions = join(codexHome, 'sessions')
  let entries = 0
  const buffer = Buffer.alloc(MAX_HEADER_BYTES)
  const containsHttps = async (directory: string, depth: number): Promise<boolean> => {
    if (depth > 8) throw new Error('Codex rollout scan exceeded its depth limit.')
    for await (const entry of await opendir(directory)) {
      if (++entries > MAX_ENTRIES) throw new Error('Codex rollout scan exceeded its entry limit.')
      if (entry.isSymbolicLink()) throw new Error('Codex rollout scan found a symbolic link.')
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (await containsHttps(path, depth + 1)) return true
      } else if (entry.name.startsWith('rollout-')) {
        if (!entry.isFile()) throw new Error('Codex rollout scan found an unsupported entry.')
        if (!entry.name.endsWith('.jsonl')) {
          // Compressed history and writer lock artifacts cannot prove the absence of HTTPS threads.
          throw new Error('Codex rollout scan could not verify all session metadata.')
        }
        if ((await readRolloutProvider(path, buffer)) === CODEX_SUBSCRIPTION_MODEL_PROVIDERS.https)
          return true
      }
    }
    return false
  }

  try {
    const home = await lstat(codexHome).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (home && !home.isDirectory()) return 'incomplete'
    const root = await lstat(sessions).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (!root) return 'safe'
    if (!root.isDirectory()) return 'incomplete'
    return (await containsHttps(sessions, 0)) ? 'https-sessions' : 'safe'
  } catch {
    return 'incomplete'
  }
}
