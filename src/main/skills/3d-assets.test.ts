import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import * as tar from 'tar'
import { expect, it } from 'vitest'

const load = createRequire(import.meta.url)
const scripts = join(process.cwd(), 'resources', 'skills', '3d-assets', 'scripts')

it('builds an offline reader with scoped content and rejects stale station links', () => {
  const { assemble } = load(join(scripts, 'scene.mjs'))
  const plan = {
    labId: 'lab',
    sources: [{ id: 'mesh', versionId: 'v6', locator: 'Table 1' }],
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
        sourceId: 'mesh',
        title: 'Deflection',
        text: '</script><script>bad()</script>',
        privatePath: '/private/input'
      }
    ]
  }
  const html = '<body><canvas></canvas><script>draw()</script><!-- science:reader --></body>'
  const { entry } = assemble({ html, plan })
  for (const tag of ['<script>', '<script type="module">']) {
    const truncated = html.replace('<script>draw()', tag + 'const caption = "</script>"')
    expect(() => assemble({ html: truncated, plan })).toThrow('Invalid inline scene script')
  }
  const dynamic = assemble({
    html:
      '<!doctype html><html><head><script>fetch("https://example.invalid/")</script></head>' +
      html +
      '</html>',
    plan
  }).entry
  expect(dynamic).toContain('<head><meta http-equiv="Content-Security-Policy"')
  expect(dynamic.indexOf("connect-src 'none'")).toBeGreaterThan(0)
  expect(dynamic.indexOf("connect-src 'none'")).toBeLessThan(dynamic.indexOf('fetch('))
  expect(assemble({ html: entry, plan }).entry).toBe(entry)
  expect(() => assemble({ html: entry.replace('Deflection', 'Manual change'), plan })).toThrow(
    'Preserve local reader edits'
  )
  expect(() => assemble({ html: html.replace('<canvas></canvas>', ''), plan })).toThrow('canvas')
  expect(() => assemble({ html: '<img src="https://example.org/image">' + html, plan })).toThrow(
    'External resource'
  )
  for (const resource of [
    '<img src="#fragment">',
    '<svg><image xlink:href="https://example.org/image" href="#local"/></svg>',
    '<template><template><img src="https://example.org/image"></template></template>'
  ]) {
    expect(() => assemble({ html: resource + html, plan })).toThrow('External resource')
  }
  expect(() =>
    assemble({ html: '<script src="data:text/javascript,draw()"></script>' + html, plan })
  ).toThrow('Inline scene scripts')
  expect(() => assemble({ html, plan, previous: { ...plan, labId: 'other' } })).toThrow(
    'Different lab identity'
  )
  const previous = { ...plan, sources: [{ ...plan.sources[0], versionId: 'v5' }] }
  expect(() => assemble({ html, plan, previous })).toThrow('Unexplained evidence')
  expect(
    assemble({
      html,
      plan: { ...plan, corrections: { evidence: { sample: 'Use corrected table' } } },
      previous
    }).entry
  ).toBe(entry)
  expect(entry).not.toContain('/private/input')
  expect(entry).not.toContain('<script>bad()')
  const data = entry.match(/id="science-evidence" type="application\/json">([^<]+)</)?.[1]
  expect(JSON.parse(data!).evidence[0].text).toBe(plan.evidence[0].text)
  expect(() => assemble({ html, plan: { ...plan, evidence: [] } })).toThrow('Unresolved station')
})

it('rejects a bundle that can terminate the inline script early', async () => {
  const { bundleScene } = load(join(scripts, 'scene.mjs'))
  const text = 'window.caption = "</ScRiPt >"'
  const bundler = { build: async () => ({ outputFiles: [{ text }] }) }
  await expect(bundleScene(bundler, 'scene.js')).rejects.toThrow('Unsafe closing script tag')
})

it('keeps display precision and multiline fields without importing active notebook output', () => {
  const { delimited, notebookPages } = load(join(scripts, 'evidence.mjs'))
  expect(delimited('\uFEFFid,note,value\r\n0012,"a,\r\nb",1.00\r\n')[1]).toEqual([
    '0012',
    'a,\r\nb',
    '1.00'
  ])
  const cells = [
    {
      cell_type: 'code',
      source: ['x'],
      outputs: [{ data: { 'text/html': '<script>run()</script>', 'text/plain': '42' } }]
    }
  ]
  expect(notebookPages({ cells }, [0]).map((p: { code: string }) => p.code)).toEqual(['x', '42'])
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
    return gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024)]))
  }
  expect((await inspectScience(archive(files['session.json']), tar)).session.id).toBe('s1')
  await expect(
    inspectScience(archive(files['session.json'].replace('s1', 's2')), tar)
  ).rejects.toThrow('checksum mismatch')
})
