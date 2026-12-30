import { scenePlayerPolicy, scenePreviewHeader } from './managed-preview-policy'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

// Reuses the Web transport's authenticated streaming preview route. The token and fixed endpoint
// stay in Electron main; renderers continue using their existing opaque custom-protocol URLs.
export async function createDesktopPreviewProxy(
  configRoot: string,
  expectedPid: number
): Promise<{
  fetch(request: Request): Promise<Response>
  dispose(): void
  port: number
}> {
  const state = z
    .object({ pid: z.literal(expectedPid), port: z.number().int().min(1).max(65535) })
    .parse(JSON.parse(await readFile(join(configRoot, 'web-service.json'), 'utf8')))
  const token = (await readFile(join(configRoot, 'web-token'), 'utf8')).trim()
  if (token.length < 32) throw new Error('Invalid backend preview authentication.')
  const lifetime = new AbortController()
  return {
    port: state.port,
    dispose: () => lifetime.abort(),
    fetch: async (request) => {
      lifetime.signal.throwIfAborted()
      const url = new URL(request.url)
      if (
        url.protocol !== 'open-science-preview:' ||
        !z.regexes.uuid4.test(url.hostname) ||
        url.pathname.includes('\\') ||
        url.username ||
        url.password ||
        url.port ||
        !['GET', 'HEAD'].includes(request.method)
      )
        throw new Error('Invalid managed preview request.')
      const prefix = '/preview/' + url.hostname
      const target = new URL(prefix + url.pathname + url.search, 'http://127.0.0.1:' + state.port)
      if (target.pathname !== prefix && !target.pathname.startsWith(prefix + '/'))
        throw new Error('Invalid managed preview request.')
      const headers = new Headers({ authorization: `Bearer ${token}` })
      const range = request.headers.get('range')
      if (range) headers.set('range', range)
      const response = await fetch(target, {
        method: request.method,
        headers,
        redirect: 'error',
        signal: AbortSignal.any([request.signal, lifetime.signal])
      })
      const outgoing = new Headers(response.headers)
      // Only the desktop protocol assigns each player a separate, unguessable origin.
      if (outgoing.get(scenePreviewHeader) === '1') {
        outgoing.set('content-security-policy', scenePlayerPolicy)
        outgoing.delete(scenePreviewHeader)
      }
      outgoing.delete('set-cookie')
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: outgoing
      })
    }
  }
}
