import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => ({ home: '' }))
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => fixture.home
}))

import { connectToOpenScience } from './index.mjs'
import { parseCliArgs, runTaskCommand } from './cli.mjs'

beforeEach(async () => {
  fixture.home = await mkdtemp(join(tmpdir(), 'osci-discovery-'))
  for (const [index, name] of ['.open-science-project', '.open-science'].entries()) {
    const root = join(fixture.home, name)
    await mkdir(root)
    await writeFile(
      join(root, 'web-service.json'),
      JSON.stringify({ pid: process.pid, port: 44100 + index, startedAt: new Date().toISOString() })
    )
    await writeFile(join(root, 'web-token'), `fixture-token-${index}`)
  }
})
afterEach(async () => {
  await rm(fixture.home, { recursive: true, force: true })
})

const refused = (): TypeError =>
  new TypeError('fetch failed', {
    cause: Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })
  })

it.each([401, 403, 500])(
  'preserves HTTP %s over connection refusal in either candidate order',
  async (status) => {
    for (const reverse of [false, true]) {
      const fetch = vi.fn(async (url: string) => {
        if (url.includes(reverse ? ':44101/' : ':44100/')) return Response.json({}, { status })
        throw refused()
      })
      await expect(connectToOpenScience({ env: {}, fetch })).rejects.toMatchObject({ status })
      expect(fetch).toHaveBeenCalledTimes(2)
    }
  }
)

it('checks tracing capability on the selected host before opening a Run event stream', async () => {
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith('/api/bootstrap'))
      return Response.json({ taskCapabilities: ['durable-submissions'] })
    if (url.endsWith('/api/v1/projects')) return Response.json({ data: [{ id: 'p', name: 'p' }] })
    throw new Error(`Unexpected fixture request: ${url}`)
  })
  await expect(
    runTaskCommand(
      parseCliArgs([
        'run',
        '--project',
        'p',
        '--prompt',
        'Trace',
        '--otel-traces',
        '--wait',
        '--jsonl'
      ]),
      {
        connect: (options) => connectToOpenScience({ ...options, env: {}, fetch })
      }
    )
  ).rejects.toMatchObject({
    details: {
      code: 'unsupported_capability',
      message: expect.stringContaining('Update the service')
    }
  })
  expect(fetch).toHaveBeenCalledTimes(3)
})

it('reports a missing daemon when both candidates refuse connections', async () => {
  const log = vi.fn()
  const fetch = vi.fn().mockRejectedValue(refused())
  await expect(
    runTaskCommand(parseCliArgs(['doctor', '--json']), {
      connect: () => connectToOpenScience({ env: {}, fetch }),
      log
    })
  ).rejects.toMatchObject({
    details: {
      code: 'daemon_unavailable',
      owner: 'deployment',
      retryable: false,
      next: [
        {
          action: 'start_service',
          executable: process.execPath,
          argv: expect.arrayContaining(['start', '--no-open'])
        }
      ]
    }
  })
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(log).not.toHaveBeenCalled()
})

it('still connects to a healthy later candidate after an earlier HTTP rejection', async () => {
  const fetch = vi.fn(async (url: string) =>
    Response.json({}, { status: url.includes(':44100/') ? 401 : 200 })
  )
  const client = await connectToOpenScience({ env: {}, fetch })
  expect(client.baseUrl).toBe('http://127.0.0.1:44101')
  expect(fetch).toHaveBeenCalledTimes(2)
})
