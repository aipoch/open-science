import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import * as tar from 'tar'
import { expect, it } from 'vitest'

const load = createRequire(import.meta.url)
const scripts = join(process.cwd(), 'resources', 'skills', '3d-assets', 'scripts')

it('builds an offline reader with scoped content and rejects stale station links', () => {
  const { assemble } = load(join(scripts, 'scene.mjs'))
  const plan = {
    subject: 'beam',
    entrance: 'side',
    objects: [{ id: 'beam' }],
    views: [{ id: 'side', targets: ['beam'] }],
    stations: [{ id: 'probe', view: 'side', object: 'beam', evidence: 'sample' }],
    evidence: [
      {
        id: 'sample',
        section: 'figure',
        source: 'v6',
        title: 'Deflection',
        text: '</script><script>bad()</script>',
        privatePath: '/private/input'
      }
    ]
  }
  const html = '<body><!-- science:reader --></body>'
  const { entry } = assemble({ html, plan })
  expect(entry).not.toContain('/private/input')
  expect(entry).not.toContain('<script>bad()')
  const data = entry.match(/id="science-evidence" type="application\/json">([^<]+)</)?.[1]
  expect(JSON.parse(data!).evidence[0].text).toBe(plan.evidence[0].text)
  expect(() => assemble({ html, plan: { ...plan, evidence: [] } })).toThrow('Unresolved station')
})

it('checks native session content before exposing evidence', async () => {
  const { inspectScience } = load(join(scripts, 'science.mjs'))
  const files = { 'session.json': '{"session":{"id":"s1"}}', 'records.json': '{}' }
  const manifest = JSON.stringify({
    format: 'open-science-session',
    schemaVersion: 1,
    requiredFeatures: ['scene-video-film'],
    inventory: Object.entries(files).map(([path, body]) => ({
      path,
      sizeBytes: Buffer.byteLength(body),
      checksum: createHash('sha256').update(body).digest('hex')
    }))
  })
  function archive(session: string): Buffer {
    const chunks: Buffer[] = []
    for (const [path, body] of Object.entries({
      ...files,
      'session.json': session,
      'manifest.json': manifest
    })) {
      const header = new tar.Header({ path, type: 'File', size: Buffer.byteLength(body) })
      header.encode()
      chunks.push(
        Buffer.from(header.block!),
        Buffer.from(body),
        Buffer.alloc(512 - Buffer.byteLength(body))
      )
    }
    return Buffer.concat([...chunks, Buffer.alloc(1024)])
  }
  expect((await inspectScience(archive(files['session.json']), tar)).session.id).toBe('s1')
  await expect(
    inspectScience(archive(files['session.json'].replace('s1', 's2')), tar)
  ).rejects.toThrow('checksum mismatch')
})
