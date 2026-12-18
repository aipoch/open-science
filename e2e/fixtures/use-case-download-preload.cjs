'use strict'
/* eslint-disable @typescript-eslint/no-require-imports -- Isolated Node network fixture for the real Electron journey. */
// Replace only public catalog HTTP responses; the preload bridge, downloader, filesystem and importer stay real.
if (!process.versions.electron && process.env.OPEN_SCIENCE_E2E_USE_CASE_GATE) {
  const { readFileSync, existsSync, appendFileSync } = require('node:fs')
  const { join } = require('node:path')
  const { createHash } = require('node:crypto')
  const gate = process.env.OPEN_SCIENCE_E2E_USE_CASE_GATE
  const attachmentCase = existsSync(`${gate}.science`)
  const legacy = readFileSync(
    join(
      __dirname,
      '../../src/main/session-package/fixtures/session-package-v0.31.1-minimal.science'
    )
  )
  const sample = attachmentCase ? readFileSync(gate + '.science') : legacy
  const packages = [sample, ...Array(6).fill(legacy)]
  const manifest = packages.map((bytes, index) => {
    return {
      name: `example-${index + 1}`,
      title:
        attachmentCase && index === 0 ? 'Rainfall and river discharge' : `Example ${index + 1}`,
      ...(attachmentCase && index === 0 ? { introduction: { file_name: 'introduction.md' } } : {}),
      cover: { file_name: 'cover.png' },
      case: {
        file_name: 'example.science',
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex')
      }
    }
  })
  const original = globalThis.fetch
  const catalogRoot = new URL('https://statics.aipoch.com/open-science/usecases/')
  globalThis.fetch = async (input, options) => {
    const request = input instanceof Request ? input : undefined
    const url = URL.parse(request?.url ?? String(input))
    if (url?.origin !== catalogRoot.origin || !url.pathname.startsWith(catalogRoot.pathname))
      return original(input, options)
    const resource = url.pathname.slice(catalogRoot.pathname.length) + url.search
    if (resource === 'manifest.json') {
      appendFileSync(`${gate}.catalog-requests`, 'request\n')
      if (existsSync(`${gate}.catalog-offline`)) throw new Error('Catalog offline')
      return Response.json(manifest)
    }
    if (attachmentCase && resource === 'example-1/introduction.md') {
      return new Response(
        '## Field observations\n\nCompare rainfall and river discharge across the field monitoring stations.'
      )
    }
    if (options?.method === 'HEAD' && resource.endsWith('/attachment/attachment.json')) {
      appendFileSync(gate + '.probes', resource + '\n')
      const present = attachmentCase && resource === 'example-1/attachment/attachment.json'
      return new Response(null, { status: present ? 200 : 403 })
    }
    const archive = /^example-([1-9]\d*)\/example\.science$/.exec(resource)
    const bytes = archive && packages[Number(archive[1]) - 1]
    if (!bytes) throw new Error(`Unexpected Use Case fixture request for ${resource}`)
    if (attachmentCase) appendFileSync(`${gate}.package-requests`, 'request\n')
    if (existsSync(`${gate}.fail`)) return new Response(null, { status: 503 })
    const signal = options?.signal ?? request?.signal
    let offset = 0
    return new Response(
      new ReadableStream({
        async pull(controller) {
          if (offset > 0) {
            while (!existsSync(gate)) {
              signal?.throwIfAborted()
              await new Promise((resolve) => setTimeout(resolve, 50))
            }
          }
          signal?.throwIfAborted()
          const end = offset === 0 ? Math.floor(bytes.length / 4) : bytes.length
          controller.enqueue(bytes.subarray(offset, end))
          offset = end
          if (offset === bytes.length) controller.close()
        }
      })
    )
  }
}
