import { it, expect, vi, onTestFinished } from 'vitest'
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { applicationFiles } from './browser-resources'
import { createDesktopPreviewProxy } from './desktop-preview-proxy'

async function fixture(): Promise<{
  root: string
  index: string
  open: () => ReturnType<typeof applicationFiles>
}> {
  const root = await mkdtemp(join(tmpdir(), 'browser-id-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'index.html')
  await writeFile(path, 'hello')
  const open = (): ReturnType<typeof applicationFiles> =>
    applicationFiles({ source: 'local', path }, path, undefined, {
      browserIdentityRoot: root,
      resolvePath: async () => path
    })
  return { root, open, index: join(root, 'browser-file-identities.json') }
}
it.each(['null', '{}', '[{}]', 'bad'])(
  'recovers a malformed identity index %s without persisting bad rows',
  async (raw) => {
    const { index, open } = await fixture()
    await writeFile(index, raw)
    const first = await open()
    expect(JSON.parse(await readFile(index, 'utf8'))).toHaveLength(1)
    expect((await open()).application.id).toEqual(first.application.id)
  }
)
it('propagates filesystem errors while opening identities', async () => {
  const { index, open } = await fixture()
  await mkdir(index)
  await expect(open()).rejects.toMatchObject({ code: 'EISDIR' })
})
it('allows only resource IDs in the desktop preview transport', async () => {
  const { root } = await fixture()
  await writeFile(join(root, 'web-service.json'), JSON.stringify({ pid: 10, port: 1234 }))
  await writeFile(join(root, 'web-token'), 'x'.repeat(32))
  const proxy = await createDesktopPreviewProxy(root, 10)
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('ok'))
  try {
    await expect(proxy.fetch(new Request('open-science-preview://./file'))).rejects.toThrow(
      'Invalid managed preview request'
    )
    expect(send).not.toHaveBeenCalled()
    const id = crypto.randomUUID()
    await proxy.fetch(new Request('open-science-preview://' + id + '/main?x=1'))
    expect(String(send.mock.calls[0][0])).toBe('http://127.0.0.1:1234/preview/' + id + '/main?x=1')
  } finally {
    send.mockRestore()
    proxy.dispose()
  }
})
