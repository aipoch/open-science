import { generateKeyPairSync, sign } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { Readable } from 'node:stream'
import { requestPublicHttps } from '@aipoch/resilient-download'
import { netFetchWithManualRedirect } from '../network-fetch'
import { strToU8, zipSync } from 'fflate'
import { describe, expect, it, vi } from 'vitest'
import {
  AdapterIntegrityError,
  AdapterValidationError,
  assertSafeExternalHttpsUrl,
  downloadSubscribedSourcePackage,
  evictSourceAdapterCaches,
  fetchMarketplaceSource,
  inspectExternalSkillSource,
  loadSubscribedSourceCatalog,
  loadSubscribedSourceDetail,
  marketplaceProxyRoute,
  safeMarketplaceFetch
} from './adapters'
import { marketplaceEntry } from '../../shared/__fixtures__/skill-marketplace'
import { marketplaceContentDigest } from './package'
import { sha256 } from './protocol'
import type { StoredSkillMarketplaceSource } from './source-repository'

const resolveProxy = vi.hoisted(() => vi.fn<(url: string) => Promise<string>>())
vi.mock('../runtime-network', () => ({ runtimeNetwork: () => ({ resolveProxy }) }))
vi.mock('../network-fetch', () => ({ netFetchWithManualRedirect: vi.fn() }))
vi.mock('@aipoch/resilient-download', async (original) => ({
  ...(await original<typeof import('@aipoch/resilient-download')>()),
  requestPublicHttps: vi.fn()
}))

function downloadResponse(
  body: string,
  statusCode = 200,
  headers: IncomingMessage['headers'] = {}
): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(body)]), {
    statusCode,
    headers
  }) as IncomingMessage
}

function signedEnvelope(payload: Buffer): {
  publicKey: string
  signatureJson: Buffer
  fingerprint: string
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spkiBase64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const signature = sign(null, payload, privateKey).toString('base64')
  return {
    publicKey: spkiBase64,
    fingerprint: sha256(Buffer.from(spkiBase64, 'base64')),
    signatureJson: Buffer.from(
      JSON.stringify({
        schema_version: 1,
        algorithm: 'ed25519',
        key_id: 'publisher-key-1',
        public_key: spkiBase64,
        signature
      })
    )
  }
}

describe('skill marketplace source adapters', () => {
  it('honors the first host proxy directive and fails closed for unknown routes', () => {
    expect(marketplaceProxyRoute('DIRECT')).toBeUndefined()
    expect(marketplaceProxyRoute('PROXY proxy.example.com:8080; DIRECT')).toBe(
      'http://proxy.example.com:8080'
    )
    expect(marketplaceProxyRoute('SOCKS5 [::1]:1080')).toBe('socks5://[::1]:1080')
    expect(() => marketplaceProxyRoute('INVALID route; DIRECT')).toThrow()
  })

  it('uses shared public HTTPS with the host proxy on every anonymous hop', async () => {
    const url = 'https://example.com/index.json'
    const cdn = 'https://cdn.example.com/next.json'
    const redirect = downloadResponse('', 302, { location: cdn })
    resolveProxy
      .mockResolvedValueOnce('PROXY proxy.example.com:8080; DIRECT')
      .mockResolvedValueOnce('DIRECT')
    const routes: (string | undefined)[] = []
    const download = vi
      .mocked(requestPublicHttps)
      .mockImplementation(async (target, signal, options) => {
        expect(signal.aborted).toBe(false)
        expect(options).toMatchObject({
          accept: 'application/json',
          allowProxyHostnameResolution: true,
          tunnel: expect.any(Function)
        })
        routes.push(await options?.resolveProxy?.(target))
        return target === url ? redirect : downloadResponse('ok')
      })
    const result = await safeMarketplaceFetch(fetchMarketplaceSource, url, {
      headers: { Accept: 'application/json' }
    })
    expect(result.finalUrl).toBe(cdn)
    expect(Buffer.from(result.bytes).toString()).toBe('ok')
    expect(redirect.destroyed).toBe(true)
    expect(routes).toEqual(['http://proxy.example.com:8080', undefined])
    expect(resolveProxy.mock.calls).toEqual([[url], [cdn]])
    expect(download).toHaveBeenCalledTimes(2)
    expect(netFetchWithManualRedirect).not.toHaveBeenCalled()
  })

  it('does not retry an address rejected by public HTTPS through the credentialed transport', async () => {
    vi.mocked(requestPublicHttps).mockRejectedValueOnce(
      new Error('Download host did not resolve to a public address.')
    )
    await expect(
      safeMarketplaceFetch(fetchMarketplaceSource, 'https://example.com/index.json')
    ).rejects.toThrow('public address')
    expect(netFetchWithManualRedirect).not.toHaveBeenCalled()
  })

  it('cancels a pending proxy lookup when the subscription is removed', async () => {
    const controller = new AbortController()
    const lookup = Promise.withResolvers<string>()
    resolveProxy.mockReturnValueOnce(lookup.promise)
    vi.mocked(requestPublicHttps).mockImplementationOnce(async (url, _signal, options) => {
      await options?.resolveProxy?.(url)
      return downloadResponse('unexpected')
    })
    const pending = safeMarketplaceFetch(fetchMarketplaceSource, 'https://example.com/index.json', {
      signal: controller.signal
    })
    controller.abort(new Error('Source removed'))
    await expect(pending).rejects.toThrow('Source removed')
    lookup.resolve('DIRECT')
  })

  it('closes public streams exceeding the declared or actual size limit', async () => {
    for (const headers of [{ 'content-length': '4' }, {}]) {
      const response = downloadResponse('data', 200, headers)
      vi.mocked(requestPublicHttps).mockResolvedValueOnce(response)
      await expect(
        safeMarketplaceFetch(fetchMarketplaceSource, 'https://example.com/file', { maxBytes: 3 })
      ).rejects.toThrow(AdapterIntegrityError)
      expect(response.destroyed).toBe(true)
    }
  })

  it.each(['Authorization', 'X-API-Key'])(
    'keeps %s on the authenticated host and switches to public HTTPS for the CDN',
    async (header) => {
      const url = 'https://example.com/archive'
      const cdn = 'https://cdn.example.com/archive.zip'
      const authenticated = vi
        .mocked(netFetchWithManualRedirect)
        .mockClear()
        .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: cdn } }))
      const download = vi
        .mocked(requestPublicHttps)
        .mockClear()
        .mockResolvedValueOnce(downloadResponse('zip'))
      const result = await safeMarketplaceFetch(fetchMarketplaceSource, url, {
        headers: { [header]: 'secret', Accept: 'application/zip' }
      })
      expect(result.finalUrl).toBe(cdn)
      expect(authenticated).toHaveBeenCalledExactlyOnceWith(
        url,
        expect.objectContaining({
          headers: expect.objectContaining({ [header]: 'secret' }),
          redirect: 'manual',
          credentials: 'omit'
        })
      )
      expect(download).toHaveBeenCalledExactlyOnceWith(
        cdn,
        expect.any(AbortSignal),
        expect.objectContaining({ accept: 'application/zip' })
      )
      expect(JSON.stringify(download.mock.calls)).not.toContain('secret')
    }
  )

  it('rejects query credentials on source URLs and on resolved manifests', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    const dependencies = { fetch: fetchMock, getGitHubFetch: async () => fetchMock }
    const url = 'https://example.com/marketplace.json'
    await expect(
      inspectExternalSkillSource({ url: url + '?key=secret' }, dependencies)
    ).rejects.toThrow(AdapterValidationError)
    expect(fetchMock).not.toHaveBeenCalled()
    fetchMock
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: url + '?key=secret' } })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 0, data: { total: 0, skills: [] } }))
      )
    await expect(inspectExternalSkillSource({ url }, dependencies)).rejects.toThrow(
      AdapterValidationError
    )
  })

  it('prevents credentialed redirects from establishing a new source origin during inspect or refresh', async () => {
    const url = 'https://catalog.example.com/marketplace.json'
    const fetchMock = vi.fn<typeof fetch>(
      async (target) =>
        new Response(null, {
          status: 302,
          headers: {
            location:
              String(target) === url
                ? '/same-origin.json'
                : 'https://other.example.org/marketplace.json'
          }
        })
    )
    const deps = {
      fetch: fetchMock,
      getGitHubFetch: async () => fetchMock,
      encryptToken: () => 'encrypted',
      decryptToken: () => 'token'
    }
    await expect(inspectExternalSkillSource({ url, authToken: 'token' }, deps)).rejects.toThrow(
      'different origin'
    )
    const stored: StoredSkillMarketplaceSource = {
      id: 'source',
      kind: 'openscience-skill-json',
      url,
      name: 'Catalog',
      trust: 'user-approved',
      authTokenRef: 'encrypted',
      createdAt: new Date().toISOString()
    }
    await expect(
      loadSubscribedSourceCatalog(stored, { sourceId: stored.id }, deps)
    ).rejects.toThrow('different origin')
    expect(fetchMock).toHaveBeenCalledTimes(4)
    for (const [target, init] of fetchMock.mock.calls) {
      expect(new URL(String(target)).origin).toBe(new URL(url).origin)
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer token')
    }
  })

  it('rejects signature files redirected to a different origin', async () => {
    const url = 'https://catalog.example.com/marketplace.json'
    const manifest = JSON.stringify({
      schema_version: 1,
      protocol: 'openscience-skill-marketplace',
      marketplace: { id: 'catalog', name: 'Catalog' },
      skills: []
    })
    const fetchMock = vi.fn<typeof fetch>(async (target) =>
      String(target) === url
        ? new Response(manifest)
        : new Response(null, {
            status: 302,
            headers: { location: 'https://attacker.example.org/marketplace.json.sig' }
          })
    )
    await expect(
      inspectExternalSkillSource(
        { url },
        { fetch: fetchMock, getGitHubFetch: async () => fetchMock }
      )
    ).rejects.toThrow('different origin')
  })

  it('enforces public HTTPS URLs and strips auth headers on cross-origin redirects', async () => {
    expect(() => assertSafeExternalHttpsUrl('http://example.com/a.json')).toThrow(
      AdapterValidationError
    )
    expect(() => assertSafeExternalHttpsUrl('https://localhost/a.json')).toThrow(
      AdapterValidationError
    )
    expect(() => assertSafeExternalHttpsUrl('https://127.0.0.1/a.json')).toThrow(
      AdapterValidationError
    )
    expect(() => assertSafeExternalHttpsUrl('https://169.254.169.254/latest')).toThrow(
      AdapterValidationError
    )
    expect(() => assertSafeExternalHttpsUrl('https://[::1]/a.json')).toThrow(AdapterValidationError)
    expect(() => assertSafeExternalHttpsUrl('https://user:pass@example.com/a.json')).toThrow(
      AdapterValidationError
    )

    const seenHeaders: Array<{ url: string; headers: HeadersInit | undefined }> = []
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      seenHeaders.push({ url: String(url), headers: init?.headers })
      if (String(url) === 'https://api.skillhub.cn/start') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://cdn.example.net/bundle.zip' }
        })
      }
      return new Response('ok', { status: 200 })
    })

    const res = await safeMarketplaceFetch(fetchMock, 'https://api.skillhub.cn/start', {
      headers: { Authorization: 'Bearer secret', 'X-API-Key': 'key-1', Accept: 'application/zip' }
    })
    expect(Buffer.from(res.bytes).toString()).toBe('ok')
    expect(seenHeaders[0]?.headers).toMatchObject({
      Authorization: 'Bearer secret',
      'X-API-Key': 'key-1'
    })
    expect(seenHeaders[1]?.headers).toEqual({ Accept: 'application/zip' })
  })

  it('binds a verified catalog to the exact artifact and extracted contents', async () => {
    const url = 'https://example.com/marketplace.json'
    const content = Buffer.from('---\nname: example\ndescription: Example\n---\nBody\n')
    const bytes = Buffer.from(zipSync({ 'SKILL.md': content }))
    const listing = {
      id: 'example',
      version: '1.0.0',
      display_name: 'Example',
      source: { repository: 'https://github.com/org/repo' },
      publisher: { name: 'Example' },
      artifact: { path: 'example.zip', sha256: sha256(bytes) },
      content_sha256: marketplaceContentDigest([{ relativePath: 'SKILL.md', content }])
    }
    const makeSource = (
      skill: unknown
    ): {
      fetch: ReturnType<typeof vi.fn<typeof fetch>>
      getGitHubFetch: () => Promise<typeof fetch>
    } => {
      const manifest = Buffer.from(
        JSON.stringify({
          schema_version: 1,
          protocol: 'openscience-skill-marketplace',
          marketplace: { id: 'catalog', name: 'Catalog' },
          skills: [skill]
        })
      )
      const envelope = signedEnvelope(manifest)
      const fetchMock = vi.fn<typeof fetch>(async (target) => {
        if (String(target) === url) return new Response(manifest)
        if (String(target) === url + '.sig')
          return new Response(new Uint8Array(envelope.signatureJson))
        return new Response(bytes)
      })
      return { fetch: fetchMock, getGitHubFetch: async () => fetchMock }
    }
    for (const skill of [
      { ...listing, artifact: { path: 'example.zip' } },
      { ...listing, content_sha256: undefined },
      { ...listing, release: { path: 'release.json' } }
    ]) {
      await expect(inspectExternalSkillSource({ url }, makeSource(skill))).rejects.toThrow(
        'missing required SHA-256'
      )
    }
    const deps = makeSource(listing)
    const { source } = await inspectExternalSkillSource({ url }, deps)
    const stored = { ...source, createdAt: new Date().toISOString() }
    const catalog = await loadSubscribedSourceCatalog(stored, { sourceId: stored.id }, deps)
    const download = (): ReturnType<typeof downloadSubscribedSourcePackage> =>
      downloadSubscribedSourcePackage(
        stored,
        catalog.entries[0],
        catalog.entryContexts.get('example'),
        deps
      )
    expect((await download()).receipt.contentSha256).toBe(listing.content_sha256)
    deps.fetch.mockResolvedValueOnce(new Response('changed'))
    await expect(download()).rejects.toThrow('artifact SHA-256 mismatch')
  })

  it('inspects, loads, details, and downloads an Open-Science Specialist Marketplace JSON source', async () => {
    const skillMd = '---\nname: bio-aligner\ndescription: Align sequences.\n---\n\nDetails\n'
    const zipBytes = Buffer.from(
      zipSync({
        'skills/bio-aligner/SKILL.md': strToU8(skillMd),
        'skills/bio-aligner/ref.txt': strToU8('reference')
      })
    )
    const releaseBytes = Buffer.from(
      JSON.stringify({
        schema_version: 1,
        specialist_id: 'bio-specialist',
        version: '2.1.0',
        source: {
          repository: 'https://github.com/aipoch/specialists',
          commit: 'a'.repeat(40),
          license: 'Apache-2.0'
        },
        artifact: {
          path: 'artifacts/bio-specialist.zip',
          sha256: sha256(zipBytes)
        },
        skills: [
          {
            id: 'bio-aligner',
            name: 'bio-aligner',
            display_name: 'Bio Aligner',
            description: 'Align biological sequences',
            path: 'skills/bio-aligner'
          }
        ]
      })
    )
    const rootBytes = Buffer.from(
      JSON.stringify({
        schema_version: 1,
        revision: 'rev-spec-1',
        marketplace: { id: 'aipoch-specialists', name: 'Open-Science Specialists' },
        specialists: [
          {
            id: 'bio-specialist',
            display_name: 'Bio Specialist',
            summary: 'Specialist bundle',
            publisher: { id: 'aipoch', name: 'AIPOCH', url: 'https://aipoch.com' },
            latest: {
              version: '2.1.0',
              release: { path: 'releases/bio-specialist.json', sha256: sha256(releaseBytes) }
            }
          }
        ]
      })
    )
    const sig = signedEnvelope(rootBytes)
    const base = 'https://statics.aipoch.com/open-science/specialist-marketplace/v1/'
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const target = String(url)
      if (target === `${base}marketplace.json`) return new Response(rootBytes)
      if (target === `${base}marketplace.json.sig`)
        return new Response(new Uint8Array(sig.signatureJson))
      if (target === `${base}releases/bio-specialist.json`) return new Response(releaseBytes)
      if (target === `${base}artifacts/bio-specialist.zip`) return new Response(zipBytes)
      return new Response('', { status: 404 })
    })

    const inspected = await inspectExternalSkillSource(
      { url: `${base}marketplace.json` },
      { fetch: fetchMock, getGitHubFetch: async () => fetchMock }
    )
    expect(inspected.candidate).toMatchObject({
      kind: 'openscience-specialist-json',
      name: 'Open-Science Specialists',
      trust: 'verified',
      keyFingerprint: sig.fingerprint,
      skillCount: 1
    })

    const stored: StoredSkillMarketplaceSource = {
      ...inspected.source,
      createdAt: '2026-12-01T00:00:00.000Z'
    }
    const loaded = await loadSubscribedSourceCatalog(
      stored,
      { sourceId: stored.id },
      { fetch: fetchMock, getGitHubFetch: async () => fetchMock }
    )
    expect(loaded.entries).toHaveLength(1)
    expect(loaded.entries[0]).toMatchObject({
      id: 'bio-aligner',
      skillName: 'bio-aligner',
      version: '2.1.0',
      providedBySpecialist: {
        id: 'bio-specialist',
        displayName: 'Bio Specialist',
        version: '2.1.0'
      }
    })

    const pkg = await downloadSubscribedSourcePackage(
      stored,
      loaded.entries[0],
      loaded.entryContexts.get('bio-aligner'),
      { fetch: fetchMock, getGitHubFetch: async () => fetchMock }
    )
    expect(pkg.files.map((f) => f.relativePath)).toEqual(['SKILL.md', 'ref.txt'])
    expect(pkg.receipt).toMatchObject({
      sourceId: stored.id,
      remoteId: 'bio-aligner',
      id: 'bio-aligner',
      version: '2.1.0'
    })

    const duplicateRelease = JSON.parse(releaseBytes.toString())
    duplicateRelease.skills.push({
      ...duplicateRelease.skills[0],
      name: 'another-name',
      path: 'skills/another-name'
    })
    const duplicateBytes = Buffer.from(JSON.stringify(duplicateRelease))
    const duplicateRoot = JSON.parse(rootBytes.toString())
    duplicateRoot.specialists[0].latest.release.sha256 = sha256(duplicateBytes)
    fetchMock.mockImplementation(async (url) => {
      if (String(url).endsWith('.sig')) return new Response(null, { status: 404 })
      if (String(url).endsWith('marketplace.json'))
        return new Response(JSON.stringify(duplicateRoot))
      return new Response(duplicateBytes)
    })
    const duplicateInspection = await inspectExternalSkillSource(
      { url: stored.url },
      { fetch: fetchMock, getGitHubFetch: async () => fetchMock }
    )
    expect(duplicateInspection.candidate).toMatchObject({ skillCount: 2 })
    const duplicateCatalog = await loadSubscribedSourceCatalog(
      { ...duplicateInspection.source, createdAt: '2026-12-01T00:00:00.000Z' },
      { sourceId: duplicateInspection.source.id },
      { fetch: fetchMock, getGitHubFetch: async () => fetchMock }
    )
    expect(duplicateCatalog.entries).toHaveLength(1)
    expect(duplicateCatalog.entryContexts).toHaveLength(1)

    // Key pinning rejects a key swap on subsequent refresh.
    const attacker = signedEnvelope(rootBytes)
    fetchMock.mockImplementation(async (url) => {
      if (String(url).endsWith('.sig')) return new Response(new Uint8Array(attacker.signatureJson))
      if (String(url).endsWith('marketplace.json')) return new Response(rootBytes)
      return new Response(releaseBytes)
    })
    await expect(
      loadSubscribedSourceCatalog(
        stored,
        { sourceId: stored.id },
        { fetch: fetchMock, getGitHubFetch: async () => fetchMock }
      )
    ).rejects.toThrow(AdapterIntegrityError)
  })

  it('supports GitHub repositories containing SKILL.md directories and root marketplace.json', async () => {
    const commitSha = 'b'.repeat(40)
    const skillMd = '---\nname: paper-notes\ndescription: Take structured notes.\n---\n\nBody\n'
    const githubFetch = vi.fn<typeof fetch>(async (url) => {
      const target = String(url)
      if (target === 'https://api.github.com/repos/octo/skills') {
        return new Response(JSON.stringify({ default_branch: 'main' }))
      }
      if (target === 'https://api.github.com/repos/octo/skills/commits/main') {
        return new Response(JSON.stringify({ sha: commitSha }))
      }
      if (target.includes('/git/trees/')) {
        return new Response(
          JSON.stringify({
            truncated: false,
            tree: [
              { path: 'skills/paper-notes/SKILL.md', type: 'blob', size: skillMd.length },
              { path: 'skills/paper-notes/helper.txt', type: 'blob', size: 4 }
            ]
          })
        )
      }
      if (
        target.startsWith('https://api.github.com/repos/octo/skills/contents/skills/paper-notes')
      ) {
        return new Response(
          JSON.stringify([
            {
              name: 'SKILL.md',
              path: 'skills/paper-notes/SKILL.md',
              type: 'file',
              size: skillMd.length,
              download_url: `https://raw.githubusercontent.com/octo/skills/${commitSha}/skills/paper-notes/SKILL.md`
            },
            {
              name: 'helper.txt',
              path: 'skills/paper-notes/helper.txt',
              type: 'file',
              size: 4,
              download_url: `https://raw.githubusercontent.com/octo/skills/${commitSha}/skills/paper-notes/helper.txt`
            }
          ])
        )
      }
      if (
        target ===
        `https://raw.githubusercontent.com/octo/skills/${commitSha}/skills/paper-notes/SKILL.md`
      ) {
        return new Response(skillMd)
      }
      if (
        target ===
        `https://raw.githubusercontent.com/octo/skills/${commitSha}/skills/paper-notes/helper.txt`
      ) {
        return new Response('help')
      }
      return new Response('', { status: 404 })
    })
    const plainFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith('/SKILL.md')) return new Response(skillMd)
      return new Response('', { status: 404 })
    })

    const inspected = await inspectExternalSkillSource(
      { url: 'octo/skills' },
      { fetch: plainFetch, getGitHubFetch: async () => githubFetch }
    )
    expect(inspected.candidate).toMatchObject({
      kind: 'github',
      url: 'https://github.com/octo/skills',
      ref: 'main',
      skillCount: 1,
      trust: 'user-approved'
    })

    const blobInspected = await inspectExternalSkillSource(
      { url: 'https://github.com/octo/skills/blob/main/skills/paper-notes/SKILL.md' },
      { fetch: plainFetch, getGitHubFetch: async () => githubFetch }
    )
    expect(blobInspected.candidate).toMatchObject({
      kind: 'github',
      subpath: 'skills/paper-notes',
      skillCount: 1
    })

    const jsonBlobFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith('/marketplace.json')) {
        return Response.json({
          schema_version: 1,
          protocol: 'openscience-skill-marketplace',
          marketplace: { id: 'hosted', name: 'Hosted Marketplace' },
          skills: [
            {
              id: 'hosted-skill',
              version: '1.0.0',
              display_name: 'Hosted Skill',
              source: { repository: 'https://github.com/octo/skills' },
              publisher: { name: 'Octo' },
              artifact: { path: 'skills/hosted-skill.zip' }
            }
          ]
        })
      }
      return new Response('', { status: 404 })
    })
    const jsonBlob = await inspectExternalSkillSource(
      { url: 'https://github.com/octo/skills/blob/main/marketplace.json' },
      { fetch: jsonBlobFetch, getGitHubFetch: async () => githubFetch }
    )
    expect(jsonBlob.candidate.kind).toBe('openscience-skill-json')

    const stored: StoredSkillMarketplaceSource = {
      ...inspected.source,
      createdAt: '2026-12-01T00:00:00.000Z'
    }
    const catalog = await loadSubscribedSourceCatalog(
      stored,
      { sourceId: stored.id },
      { fetch: plainFetch, getGitHubFetch: async () => githubFetch }
    )
    expect(catalog.entries[0]).toMatchObject({
      id: 'skills/paper-notes',
      skillName: 'paper-notes',
      displayName: 'paper-notes',
      summary: 'Take structured notes.',
      installable: true
    })

    const detail = await loadSubscribedSourceDetail(
      stored,
      catalog.entries[0],
      catalog.entryContexts.get('skills/paper-notes'),
      { fetch: plainFetch, getGitHubFetch: async () => githubFetch }
    )
    expect(detail.readmeMarkdown).toContain('Body')
    expect(detail.files).toEqual(['SKILL.md', 'helper.txt'])

    const pkg = await downloadSubscribedSourcePackage(
      stored,
      catalog.entries[0],
      catalog.entryContexts.get('skills/paper-notes'),
      { fetch: plainFetch, getGitHubFetch: async () => githubFetch }
    )
    expect(pkg.files.map((f) => f.relativePath)).toEqual(['SKILL.md', 'helper.txt'])
  })

  it('supports SkillHub browse, detail with securityReports, and ZIP download via GET', async () => {
    const zipBytes = Buffer.from(
      zipSync({
        'SKILL.md': strToU8('---\nname: hub-skill\ndescription: Hub\n---\nInstructions\n'),
        'references/a.md': strToU8('Ref A')
      })
    )
    const methods: string[] = []
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      methods.push(init?.method ?? 'GET')
      const target = String(url)
      if (target.startsWith('https://api.skillhub.cn/api/skills?')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              total: 2,
              skills: [
                {
                  slug: 'hub-skill',
                  category: 'dev-tools',
                  name: 'Hub Skill',
                  description: 'English desc',
                  description_zh: '中文简介',
                  version: '1.2.3',
                  downloads: 500,
                  stars: 25
                },
                {
                  slug: 'hub-skill',
                  category: 'other',
                  name: 'Duplicate Hub Skill',
                  description: 'Duplicate',
                  version: '9.9.9'
                }
              ]
            }
          })
        )
      }
      if (target === 'https://api.skillhub.cn/api/v1/categories') {
        return new Response(
          JSON.stringify({ items: [{ key: 'dev-tools', name: '开发工具', nameEn: 'Dev Tools' }] })
        )
      }
      if (target === 'https://api.skillhub.cn/api/v1/skills/hub-skill') {
        return new Response(
          JSON.stringify({
            skill: {
              slug: 'hub-skill',
              displayName: 'Hub Skill',
              overviewMd: '# Overview',
              sourceUrl: 'https://github.com/Tencent/skillhub'
            },
            latestVersion: { version: '1.2.3' },
            securityReports: {
              keen: { status: 'benign', statusText: 'Passed static checks' }
            }
          })
        )
      }
      if (target === 'https://api.skillhub.cn/api/v1/skills/hub-skill/files') {
        return new Response(
          JSON.stringify({ files: [{ path: 'SKILL.md' }, { path: 'references/a.md' }] })
        )
      }
      if (target.startsWith('https://api.skillhub.cn/api/v1/download?')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://cos.ap-guangzhou.myqcloud.com/hub-skill.zip' }
        })
      }
      if (target === 'https://cos.ap-guangzhou.myqcloud.com/hub-skill.zip') {
        expect(init?.headers).not.toHaveProperty('X-API-Key')
        return new Response(zipBytes)
      }
      return new Response('', { status: 404 })
    })

    const inspected = await inspectExternalSkillSource(
      { url: 'https://skillhub.cn', authToken: 'api-secret' },
      { fetch: fetchMock, getGitHubFetch: async () => fetchMock, encryptToken: (s) => `enc:${s}` }
    )
    expect(inspected.candidate).toMatchObject({
      kind: 'skillhub',
      url: 'https://api.skillhub.cn',
      hasAuthToken: true
    })

    const stored: StoredSkillMarketplaceSource = {
      ...inspected.source,
      createdAt: '2026-12-01T00:00:00.000Z'
    }
    const catalog = await loadSubscribedSourceCatalog(
      stored,
      { sourceId: stored.id, locale: 'zh-Hans' },
      {
        fetch: fetchMock,
        getGitHubFetch: async () => fetchMock,
        decryptToken: (s) => s.replace(/^enc:/, '')
      }
    )
    expect(catalog.entries).toHaveLength(1)
    expect(catalog.entryContexts).toHaveLength(1)
    expect(catalog.entries[0]).toMatchObject({
      id: 'hub-skill',
      summary: '中文简介',
      categoryLabel: '开发工具',
      stats: { downloads: 500, stars: 25 }
    })

    const detail = await loadSubscribedSourceDetail(
      stored,
      catalog.entries[0],
      catalog.entryContexts.get('hub-skill'),
      {
        fetch: fetchMock,
        getGitHubFetch: async () => fetchMock,
        decryptToken: (s) => s.replace(/^enc:/, '')
      }
    )
    expect(detail.readmeMarkdown).toBe('# Overview')
    expect(detail.files).toEqual(['SKILL.md', 'references/a.md'])
    expect(detail.securityAudits).toEqual([
      { provider: 'keen', status: 'pass', summary: 'Passed static checks' }
    ])

    const pkg = await downloadSubscribedSourcePackage(
      stored,
      catalog.entries[0],
      catalog.entryContexts.get('hub-skill'),
      {
        fetch: fetchMock,
        getGitHubFetch: async () => fetchMock,
        decryptToken: (s) => s.replace(/^enc:/, '')
      }
    )
    expect(methods.every((m) => m === 'GET')).toBe(true)
    expect(pkg.receipt.contentSha256).toBe(marketplaceContentDigest(pkg.files))
  })

  it('supports skills.sh public leaderboard, raw GitHub SKILL.md fallback, and authenticated v1 snapshots', async () => {
    const rawSkillMd = '---\nname: find-skills\ndescription: Discover skills.\n---\n\nRun find\n'
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const target = String(url)
      if (target === 'https://skills.sh/api/skills/all-time/0') {
        return new Response(
          JSON.stringify({
            total: 3,
            hasMore: true,
            skills: [
              {
                source: 'vercel-labs/skills',
                skillId: 'find-skills',
                name: 'find-skills',
                installs: 9000
              },
              {
                source: 'docs.example.org',
                skillId: 'web-helper',
                name: 'web-helper',
                installs: 40
              },
              {
                source: 'other.example.org',
                skillId: 'web-helper',
                name: 'web-helper',
                installs: 20
              }
            ]
          })
        )
      }
      if (
        target ===
        'https://raw.githubusercontent.com/vercel-labs/skills/HEAD/skills/find-skills/SKILL.md'
      ) {
        return new Response(rawSkillMd)
      }
      if (target === 'https://docs.example.org/.well-known/skills/index.json') {
        return new Response(
          JSON.stringify({ skills: [{ name: 'web-helper', files: ['SKILL.md'] }] })
        )
      }
      if (target === 'https://docs.example.org/.well-known/skills/web-helper/SKILL.md') {
        return new Response('---\nname: web-helper\ndescription: Web helper.\n---\nHi\n')
      }
      if (target === 'https://skills.sh/api/v1/skills?per_page=1') {
        expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer oidc-tok')
        return new Response(JSON.stringify({ data: [], pagination: { total: 1 } }))
      }
      if (target === 'https://skills.sh/api/v1/skills/vercel-labs/skills/find-skills') {
        return new Response(
          JSON.stringify({
            id: 'vercel-labs/skills/find-skills',
            source: 'vercel-labs/skills',
            slug: 'find-skills',
            hash: 'c'.repeat(64),
            files: [{ path: 'SKILL.md', contents: rawSkillMd }]
          })
        )
      }
      return new Response('', { status: 404 })
    })

    // Unauthenticated mode
    const publicInspected = await inspectExternalSkillSource(
      { url: 'https://www.skills.sh/docs/api' },
      { fetch: fetchMock, getGitHubFetch: async () => fetchMock }
    )
    expect(publicInspected.candidate).toMatchObject({
      kind: 'skills-sh',
      url: 'https://skills.sh',
      skillCount: 3
    })
    const publicStored: StoredSkillMarketplaceSource = {
      ...publicInspected.source,
      createdAt: '2026-12-01T00:00:00.000Z'
    }
    const catalog = await loadSubscribedSourceCatalog(
      publicStored,
      { sourceId: publicStored.id },
      { fetch: fetchMock, getGitHubFetch: async () => fetchMock }
    )
    expect(catalog.entries).toHaveLength(3)
    expect(catalog.entries[1].skillName).not.toBe(catalog.entries[2].skillName)
    expect(catalog.pagination?.hasMore).toBe(true)

    const detailGitHub = await loadSubscribedSourceDetail(
      publicStored,
      catalog.entries[0],
      catalog.entryContexts.get(catalog.entries[0].id),
      { fetch: fetchMock, getGitHubFetch: async () => fetchMock }
    )
    expect(detailGitHub.readmeMarkdown).toContain('Run find')

    const pkgWellKnown = await downloadSubscribedSourcePackage(
      publicStored,
      catalog.entries[1],
      catalog.entryContexts.get(catalog.entries[1].id),
      { fetch: fetchMock, getGitHubFetch: async () => fetchMock }
    )
    expect(pkgWellKnown.receipt.version).toBe(
      `sha256-${marketplaceContentDigest(pkgWellKnown.files)}`
    )
    expect(pkgWellKnown.files.map((f) => f.relativePath)).toEqual(['SKILL.md'])

    // Authenticated v1 API mode
    const authedInspected = await inspectExternalSkillSource(
      { url: 'skills.sh', authToken: 'oidc-tok' },
      { fetch: fetchMock, getGitHubFetch: async () => fetchMock, encryptToken: (s) => s }
    )
    const authedPkg = await downloadSubscribedSourcePackage(
      { ...authedInspected.source, createdAt: '2026-12-01T00:00:00.000Z' },
      catalog.entries[0],
      catalog.entryContexts.get(catalog.entries[0].id),
      { fetch: fetchMock, getGitHubFetch: async () => fetchMock, decryptToken: (s) => s }
    )
    expect(authedPkg.receipt.version).toBe('c'.repeat(12))
  })

  it('supports .claude-plugin/marketplace.json repos (anthropics/skills) and URL variants under GitHub API rate limits', async () => {
    const commitSha = 'd'.repeat(40)
    const pktLine = (payload: string): Buffer => {
      const body = Buffer.from(`${payload}\n`, 'utf8')
      const header = Buffer.from((body.length + 4).toString(16).padStart(4, '0'), 'ascii')
      return Buffer.concat([header, body])
    }
    const smartRefs = Buffer.concat([
      pktLine('# service=git-upload-pack'),
      Buffer.from('0000', 'ascii'),
      pktLine(`${commitSha} HEAD\0symref=HEAD:refs/heads/main agent=git/github`),
      pktLine(`${commitSha} refs/heads/main`),
      Buffer.from('0000', 'ascii')
    ])
    const pluginMarketplace = {
      name: 'anthropic-agent-skills',
      owner: { name: 'Keith Lazuka' },
      plugins: [
        { name: 'document-skills', source: './', skills: ['./skills/xlsx'] },
        { name: 'example-skills', source: './', skills: ['./skills/pdf'] }
      ]
    }
    const xlsxSkillMd =
      '---\nname: xlsx\ndescription: Edit spreadsheets.\nlicense: Complete terms in LICENSE.txt\n---\n\n# XLSX Guide\n'
    const pdfSkillMd = '---\nname: pdf\ndescription: Read PDFs.\n---\n\n# PDF Guide\n'
    const repoZip = Buffer.from(
      zipSync({
        [`skills-${commitSha}/skills/xlsx/SKILL.md`]: strToU8(xlsxSkillMd),
        [`skills-${commitSha}/skills/xlsx/scripts/recalc.py`]: strToU8('print("ok")'),
        [`skills-${commitSha}/skills/pdf/SKILL.md`]: strToU8(pdfSkillMd),
        [`skills-${commitSha}/template/SKILL.md`]: strToU8(
          '---\nname: template-skill\ndescription: Template\n---\nTemplate\n'
        )
      })
    )

    const rateLimitedGitHubFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
          status: 403,
          headers: { 'x-ratelimit-remaining': '0' }
        })
    )
    let zipDownloads = 0
    const plainFetch = vi.fn<typeof fetch>(async (url) => {
      const target = String(url)
      if (target === 'https://github.com/anthropics/skills.git/info/refs?service=git-upload-pack') {
        return new Response(new Uint8Array(smartRefs))
      }
      if (
        target ===
          `https://raw.githubusercontent.com/anthropics/skills/${commitSha}/.claude-plugin/marketplace.json` ||
        target ===
          'https://raw.githubusercontent.com/anthropics/skills/main/.claude-plugin/marketplace.json'
      ) {
        return new Response(JSON.stringify(pluginMarketplace))
      }
      if (
        target ===
        `https://raw.githubusercontent.com/anthropics/skills/${commitSha}/skills/xlsx/SKILL.md`
      ) {
        return new Response(xlsxSkillMd)
      }
      if (
        target ===
        `https://raw.githubusercontent.com/anthropics/skills/${commitSha}/skills/pdf/SKILL.md`
      ) {
        return new Response(pdfSkillMd)
      }
      if (target === `https://codeload.github.com/anthropics/skills/zip/${commitSha}`) {
        zipDownloads += 1
        return new Response(new Uint8Array(repoZip))
      }
      return new Response('', { status: 404 })
    })

    for (const candidateUrl of [
      'https://github.com/anthropics/skills',
      'https://www.github.com/anthropics/skills',
      'github.com/anthropics/skills',
      'https://github.com/anthropics/skills/blob/main/.claude-plugin/marketplace.json'
    ]) {
      const inspected = await inspectExternalSkillSource(
        { url: candidateUrl },
        { fetch: plainFetch, getGitHubFetch: async () => rateLimitedGitHubFetch }
      )
      expect(inspected.candidate).toMatchObject({
        kind: 'github',
        name: 'anthropic-agent-skills',
        url: 'https://github.com/anthropics/skills',
        ref: 'main',
        skillCount: 2,
        trust: 'user-approved'
      })
    }

    const stored: StoredSkillMarketplaceSource = {
      ...(
        await inspectExternalSkillSource(
          { url: 'https://github.com/anthropics/skills' },
          { fetch: plainFetch, getGitHubFetch: async () => rateLimitedGitHubFetch }
        )
      ).source,
      createdAt: '2026-12-01T00:00:00.000Z'
    }
    const catalog = await loadSubscribedSourceCatalog(
      stored,
      { sourceId: stored.id },
      { fetch: plainFetch, getGitHubFetch: async () => rateLimitedGitHubFetch }
    )
    expect(catalog.entries.map((e) => e.id)).toEqual(['skills/xlsx', 'skills/pdf'])
    expect(catalog.entries[0]).toMatchObject({
      skillName: 'xlsx',
      category: 'document-skills',
      publisher: { name: 'Keith Lazuka' },
      license: 'Complete terms in LICENSE.txt'
    })
    expect(catalog.categories).toEqual([
      { id: 'document-skills', label: 'document-skills' },
      { id: 'example-skills', label: 'example-skills' }
    ])

    const detail = await loadSubscribedSourceDetail(
      stored,
      catalog.entries[0],
      catalog.entryContexts.get('skills/xlsx'),
      { fetch: plainFetch, getGitHubFetch: async () => rateLimitedGitHubFetch }
    )
    expect(detail.readmeMarkdown).toContain('# XLSX Guide')
    expect(detail.files).toEqual(['SKILL.md', 'scripts/recalc.py'])

    const pkg = await downloadSubscribedSourcePackage(
      stored,
      catalog.entries[0],
      catalog.entryContexts.get('skills/xlsx'),
      { fetch: plainFetch, getGitHubFetch: async () => rateLimitedGitHubFetch }
    )
    expect(pkg.files.map((f) => f.relativePath)).toEqual(['SKILL.md', 'scripts/recalc.py'])
    expect(zipDownloads).toBe(1)
  })

  it.each(['cancel', 'evict', 'shared'])(
    'handles GitHub ZIP cancellation without stale cache writes (%s)',
    async (mode) => {
      const source: StoredSkillMarketplaceSource = {
        id: 'zip-' + mode,
        kind: 'github',
        name: 'Tools',
        url: 'https://github.com/acme/tools',
        trust: 'user-approved',
        createdAt: new Date().toISOString()
      }
      const context = { owner: 'acme', repo: 'tools', commitSha: 'b'.repeat(40), path: 'demo' }
      const zip = zipSync({
        'tools-main/demo/SKILL.md': strToU8('---\nname: demo\ndescription: Demo\n---\n# Demo')
      })
      const pending = Promise.withResolvers<void>()
      const archiveFetch = vi.fn<typeof fetch>(async () => {
        await pending.promise // Simulate a response that arrives even after cancellation.
        return new Response(new Uint8Array(zip))
      })
      const githubFetch = vi.fn<typeof fetch>(async () => new Response('', { status: 429 }))
      const download = (signal?: AbortSignal): ReturnType<typeof downloadSubscribedSourcePackage> =>
        downloadSubscribedSourcePackage(
          source,
          { ...marketplaceEntry, id: 'demo', skillName: 'demo' },
          context,
          { fetch: archiveFetch, getGitHubFetch: async () => githubFetch },
          signal
        )
      const controller = new AbortController()
      const first = download(controller.signal)
      const second = mode === 'shared' ? download() : undefined
      await vi.waitFor(() => expect(archiveFetch).toHaveBeenCalledOnce())
      const requestSignal = archiveFetch.mock.calls[0][1]?.signal
      const rejected = expect(first).rejects.toThrow()
      if (mode === 'evict') evictSourceAdapterCaches(source.id)
      else controller.abort()
      expect(requestSignal?.aborted).toBe(mode !== 'shared')
      pending.resolve()
      await rejected
      if (second) await expect(second).resolves.toMatchObject({ receipt: { id: 'demo' } })
      await new Promise<void>((resolve) => setImmediate(resolve))
      await expect(download()).resolves.toMatchObject({ receipt: { id: 'demo' } })
      expect(archiveFetch).toHaveBeenCalledTimes(mode === 'shared' ? 1 : 2)
    }
  )

  it('aborts subscribed downloads when the source lifetime expires', async () => {
    const source: StoredSkillMarketplaceSource = {
      id: 'expired-source',
      kind: 'github',
      name: 'Tools',
      url: 'https://github.com/acme/tools',
      trust: 'user-approved',
      createdAt: new Date().toISOString()
    }
    const sourceController = new AbortController()
    sourceController.abort()
    const fetchMock = vi.fn<typeof fetch>()
    await expect(
      downloadSubscribedSourcePackage(
        source,
        { ...marketplaceEntry, id: 'demo', skillName: 'demo' },
        { owner: 'acme', repo: 'tools', commitSha: 'b'.repeat(40), path: 'demo' },
        {
          fetch: fetchMock,
          getGitHubFetch: async () => fetchMock,
          sourceSignal: sourceController.signal
        }
      )
    ).rejects.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('falls back to codeload ZIP for standard SKILL.md repos on rate limit and honors per-source GitHub authToken', async () => {
    const commitSha = 'e'.repeat(40)
    const pktLine = (payload: string): Buffer => {
      const body = Buffer.from(`${payload}\n`, 'utf8')
      const header = Buffer.from((body.length + 4).toString(16).padStart(4, '0'), 'ascii')
      return Buffer.concat([header, body])
    }
    const smartRefs = Buffer.concat([
      pktLine('# service=git-upload-pack'),
      Buffer.from('0000', 'ascii'),
      pktLine(`${commitSha} HEAD\0symref=HEAD:refs/heads/main`),
      pktLine(`${commitSha} refs/heads/main`),
      Buffer.from('0000', 'ascii')
    ])
    const skillMd = '---\nname: plain-tool\ndescription: Plain repo tool.\n---\n\nUsage docs\n'
    const repoZip = Buffer.from(
      zipSync({
        [`plain-repo-${commitSha}/tools/plain-tool/SKILL.md`]: strToU8(skillMd),
        [`plain-repo-${commitSha}/tools/plain-tool/helper.py`]: strToU8('print(42)')
      })
    )

    const rateLimitedGitHubFetch = vi.fn<typeof fetch>(
      async () => new Response('', { status: 429 })
    )
    const plainFetch = vi.fn<typeof fetch>(async (url) => {
      const target = String(url)
      if (target === 'https://github.com/acme/plain-repo.git/info/refs?service=git-upload-pack') {
        return new Response(new Uint8Array(smartRefs))
      }
      if (target === `https://codeload.github.com/acme/plain-repo/zip/${commitSha}`) {
        return new Response(new Uint8Array(repoZip))
      }
      if (
        target ===
        `https://raw.githubusercontent.com/acme/plain-repo/${commitSha}/tools/plain-tool/SKILL.md`
      ) {
        return new Response(skillMd)
      }
      return new Response('', { status: 404 })
    })

    const inspected = await inspectExternalSkillSource(
      { url: 'https://github.com/acme/plain-repo' },
      { fetch: plainFetch, getGitHubFetch: async () => rateLimitedGitHubFetch }
    )
    expect(inspected.candidate).toMatchObject({ kind: 'github', skillCount: 1 })
    const stored: StoredSkillMarketplaceSource = {
      ...inspected.source,
      createdAt: '2026-12-01T00:00:00.000Z'
    }
    const catalog = await loadSubscribedSourceCatalog(
      stored,
      { sourceId: stored.id },
      { fetch: plainFetch, getGitHubFetch: async () => rateLimitedGitHubFetch }
    )
    expect(catalog.entries[0]).toMatchObject({ id: 'tools/plain-tool', skillName: 'plain-tool' })
    const detail = await loadSubscribedSourceDetail(
      stored,
      catalog.entries[0],
      catalog.entryContexts.get('tools/plain-tool'),
      { fetch: plainFetch, getGitHubFetch: async () => rateLimitedGitHubFetch }
    )
    expect(detail.files).toEqual(['SKILL.md', 'helper.py'])

    // Per-source token is encrypted into authTokenRef and attached on GitHub API calls.
    const authedGitHubFetch = vi.fn<typeof fetch>(async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      expect(headers.Authorization).toBe('Bearer ghp_priv_tok')
      const target = String(url)
      if (target === 'https://api.github.com/repos/priv/skills') {
        return new Response(JSON.stringify({ default_branch: 'main' }))
      }
      if (target === 'https://api.github.com/repos/priv/skills/commits/main') {
        return new Response(JSON.stringify({ sha: 'f'.repeat(40) }))
      }
      if (target.includes('/git/trees/')) {
        return new Response(
          JSON.stringify({
            truncated: false,
            tree: [{ path: 'private-skill/SKILL.md', type: 'blob' }]
          })
        )
      }
      return new Response('', { status: 404 })
    })
    const authedInspected = await inspectExternalSkillSource(
      { url: 'https://github.com/priv/skills', authToken: 'ghp_priv_tok' },
      {
        fetch: async () => new Response('', { status: 404 }),
        getGitHubFetch: async () => authedGitHubFetch,
        encryptToken: (v) => `enc:${v}`
      }
    )
    expect(authedInspected.candidate.hasAuthToken).toBe(true)
    expect(authedInspected.source.authTokenRef).toBe('enc:ghp_priv_tok')
  })
})
