import { readFile } from 'node:fs/promises'

import { zipSync } from 'fflate'
import { describe, expect, it, vi } from 'vitest'

import {
  discoveryRecordSchema,
  getFullTextFilename,
  type DiscoveryReference
} from '../src/contracts.js'

import {
  extractPdfFromArchive,
  LiteratureFullTextFinder,
  type LiteratureFullTextFinderOptions
} from '../src/full-text-finder.js'

import { FullTextRateLimitError } from '../src/full-text-download.js'

const setup = (): {
  finder: LiteratureFullTextFinder
  options: LiteratureFullTextFinderOptions
  item: DiscoveryReference
} => {
  const item: DiscoveryReference = {
    id: 'item-1',
    metadataRevision: 1,
    createdAt: 1,
    updatedAt: 1,
    attachments: [],
    projectIds: [],
    collectionIds: [],
    item: discoveryRecordSchema.parse({
      title: 'Example paper',
      itemType: 'journalArticle',
      identifiers: [{ scheme: 'doi', value: '10.1000/example' }]
    })
  }
  const options: LiteratureFullTextFinderOptions = {
    catalog: {
      get: vi.fn(async () => item),
      attachContent: vi.fn(async () => ({ attachmentId: 'attachment-1', versionId: 'version-1' }))
    },
    content: {
      withPublishedContent: vi.fn(async ({ sourcePath }, acquire) => {
        const bytes = await readFile(sourcePath)
        return acquire({
          id: 'blob-1',
          path: sourcePath,
          storageKey: 'blob-1',
          sizeBytes: BigInt(bytes.length),
          checksum: 'a'.repeat(64),
          contentType: 'application/pdf'
        })
      })
    },
    openAlexKey: vi.fn(async () => undefined),
    fetch: vi.fn(async (input) =>
      new URL(String(input)).hostname === 'pmc.ncbi.nlm.nih.gov'
        ? Response.json({ records: [] })
        : Response.json({
            resultList: {
              result: [
                {
                  doi: '10.1000/example',
                  fullTextUrlList: {
                    fullTextUrl: [
                      {
                        availabilityCode: 'OA',
                        documentStyle: 'pdf',
                        site: 'Example journal',
                        url: 'https://journal.example/paper.pdf'
                      },
                      {
                        availabilityCode: 'S',
                        documentStyle: 'pdf',
                        site: 'Subscription',
                        url: 'https://journal.example/paid.pdf'
                      },
                      {
                        availabilityCode: 'OA',
                        documentStyle: 'html',
                        url: 'https://journal.example/paper'
                      }
                    ]
                  }
                },
                {
                  doi: '10.1000/other',
                  fullTextUrlList: {
                    fullTextUrl: [
                      {
                        availabilityCode: 'OA',
                        documentStyle: 'pdf',
                        url: 'https://journal.example/other.pdf'
                      }
                    ]
                  }
                }
              ]
            }
          })
    ),
    download: vi.fn(async () => Buffer.from('%PDF-1.7\nexample')),
    pageCount: vi.fn(async () => 8)
  }
  return { finder: new LiteratureFullTextFinder(options), options, item }
}

describe('Literature full-text discovery and attachment', () => {
  it.each([
    ['10.1000/example', '10.1000/example'],
    ['https://doi.org/10.1000/EXAMPLE', '10.1000/example'],
    ['10.1000/example', 'https://doi.org/10.1000/EXAMPLE']
  ])(
    'matches DOI %s against %s across all providers and attaches only the selected candidate',
    async (inputDoi, providerDoi) => {
      const { finder, options, item } = setup()
      item.item.identifiers = [{ scheme: 'doi', value: inputDoi, isPrimary: false }]
      options.openAlexKey = vi.fn(async () => 'test-key')
      options.contactEmail = vi.fn(async () => 'research@lab.org')
      const originalFetch = options.fetch!
      options.fetch = vi.fn(async (input, init) => {
        const url = new URL(String(input))
        if (url.hostname === 'api.unpaywall.org')
          return Response.json({
            doi: providerDoi,
            oa_locations: [
              { url_for_pdf: 'https://journal.example/paper.pdf' },
              {
                url_for_pdf: 'https://repository.example/manuscript.pdf',
                url_for_landing_page: 'https://repository.example/article'
              }
            ]
          })
        if (url.hostname === 'api.openalex.org')
          return Response.json({
            results: [
              {
                doi: providerDoi,
                best_oa_location: {
                  is_oa: true,
                  pdf_url: 'https://repository.example/openalex.pdf'
                }
              }
            ]
          })
        if (url.hostname === 'pmc.ncbi.nlm.nih.gov')
          return Response.json({ records: [{ doi: providerDoi, pmcid: 'PMC12345' }] })
        if (url.hostname === 'pmc-oa-opendata.s3.amazonaws.com')
          return url.searchParams.has('list-type')
            ? new Response(
                '<ListBucketResult><IsTruncated>false</IsTruncated><CommonPrefixes><Prefix>PMC12345.1/</Prefix></CommonPrefixes></ListBucketResult>'
              )
            : Response.json({
                pmcid: 'PMC12345',
                doi: providerDoi,
                version: 1,
                pdf_url: 's3://pmc-oa-opendata/PMC12345.1/paper.pdf'
              })
        const response = await originalFetch(input, init)
        const body = await response.json()
        body.resultList.result[0].doi = providerDoi
        return Response.json(body)
      })
      const result = await finder.run({ mode: 'search', itemId: item.id })
      if (result.mode !== 'search') throw new Error('Expected search')
      expect(result.candidates.map(({ provider }) => provider)).toEqual([
        'europe-pmc',
        'openalex',
        'unpaywall',
        'pmc'
      ])
      const requests = vi.mocked(options.fetch!).mock.calls.map(([input]) => new URL(String(input)))
      expect(requests.find((url) => url.hostname === 'api.unpaywall.org')?.pathname).toBe(
        '/v2/10.1000%2Fexample'
      )
      expect(
        requests.find((url) => url.hostname === 'pmc.ncbi.nlm.nih.gov')?.searchParams.get('ids')
      ).toBe('10.1000/example')
      expect(
        requests.find((url) => url.hostname === 'api.openalex.org')?.searchParams.get('filter')
      ).toBe('doi:https://doi.org/10.1000/example')
      expect(
        requests.find((url) => url.hostname === 'www.ebi.ac.uk')?.searchParams.get('query')
      ).toBe('DOI:"10.1000/example"')
      expect(options.download).not.toHaveBeenCalled()
      expect(JSON.stringify(result)).not.toContain('research@lab.org')
      await finder.run({ mode: 'attach', itemId: item.id, candidateId: result.candidates[3].id })
      expect(options.download).toHaveBeenCalledWith(
        'https://pmc-oa-opendata.s3.amazonaws.com/PMC12345.1/paper.pdf',
        expect.any(Number),
        expect.any(Function)
      )
      expect(options.catalog.attachContent).toHaveBeenCalledTimes(1)
    }
  )
  it('exposes progress only for the matching active transfer and clears it after completion', async () => {
    const { finder, options, item } = setup()
    const result = await finder.run({ mode: 'search', itemId: item.id })
    if (result.mode !== 'search') throw new Error('Expected search')
    const candidateId = result.candidates[0].id
    let release!: (bytes: Buffer) => void
    options.download = async (_url, _limit, report) => {
      report?.({ receivedBytes: 5, totalBytes: 10, bytesPerSecond: 2, phase: 'downloading' })
      return new Promise((resolve) => {
        release = resolve
      })
    }
    const attaching = finder.run({ mode: 'attach', itemId: item.id, candidateId })
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    await expect(
      finder.run({ mode: 'progress', itemId: item.id, candidateId })
    ).resolves.toMatchObject({ progress: { receivedBytes: 5, bytesPerSecond: 2 } })
    await expect(finder.run({ mode: 'progress', itemId: 'other', candidateId })).resolves.toEqual({
      mode: 'progress'
    })
    release(Buffer.from('%PDF-1.7\nexample'))
    await attaching
    await expect(finder.run({ mode: 'progress', itemId: item.id, candidateId })).resolves.toEqual({
      mode: 'progress'
    })
  })
  it.each(['challenge', 'html page'])(
    'falls back to the PMC open-access copy when Europe PMC blocks scripted downloads: %s',
    async (mode) => {
      const { finder, options, item } = setup()
      const challenged = 'https://europepmc.org/articles/PMC12345?pdf=render'
      options.fetch = vi.fn(async (input) => {
        const url = new URL(String(input))
        if (url.hostname === 'pmc.ncbi.nlm.nih.gov') return Response.json({ records: [] })
        if (url.hostname === 'pmc-oa-opendata.s3.amazonaws.com')
          return url.searchParams.has('list-type')
            ? new Response(
                '<ListBucketResult><IsTruncated>false</IsTruncated><CommonPrefixes><Prefix>PMC12345.1/</Prefix></CommonPrefixes></ListBucketResult>'
              )
            : Response.json({
                pmcid: 'PMC12345',
                version: 1,
                doi: '10.1000/example',
                pdf_url: 's3://pmc-oa-opendata/PMC12345.1/paper.pdf'
              })
        return Response.json({
          resultList: {
            result: [
              {
                doi: '10.1000/example',
                fullTextUrlList: {
                  fullTextUrl: [
                    {
                      availabilityCode: 'OA',
                      documentStyle: 'pdf',
                      site: 'Europe_PMC',
                      url: challenged
                    }
                  ]
                }
              }
            ]
          }
        })
      })
      options.download = vi.fn(async (url) => {
        if (url === challenged) {
          if (mode === 'html page') return Buffer.from('<html>Just a moment...</html>')
          throw new Error('Full-text provider request failed with HTTP 403.')
        }
        return Buffer.from('%PDF-1.7\nexample')
      })
      const result = await finder.run({ mode: 'search', itemId: item.id })
      if (result.mode !== 'search') throw new Error('Expected search')
      const candidate = result.candidates.find(({ provider }) => provider === 'europe-pmc')
      if (!candidate) throw new Error('Expected a Europe PMC candidate')
      await expect(
        finder.run({ mode: 'attach', itemId: item.id, candidateId: candidate.id })
      ).resolves.toMatchObject({ mode: 'attach' })
      expect(options.download).toHaveBeenNthCalledWith(
        2,
        'https://pmc-oa-opendata.s3.amazonaws.com/PMC12345.1/paper.pdf',
        expect.any(Number),
        expect.any(Function),
        undefined,
        undefined,
        undefined,
        { accept: 'application/pdf' }
      )
      expect(options.catalog.attachContent).toHaveBeenCalledWith(
        expect.objectContaining({
          filename: 'Example paper.pdf',
          provenance: expect.objectContaining({ provider: 'europe-pmc' })
        })
      )
    }
  )
  it('bounds archive expansion before decompressing PDF entries', () => {
    const pdf = Buffer.from('%PDF-1.7\nok')
    expect(
      extractPdfFromArchive(Buffer.from(zipSync({ 'paper.pdf': new Uint8Array(pdf) })), 1024)
    ).toEqual(pdf)
    expect(
      extractPdfFromArchive(Buffer.from(zipSync({ 'oversized.pdf': new Uint8Array(2048) })), 1024)
    ).toBeUndefined()
    const valid = new Uint8Array(600)
    valid.set(Buffer.from('%PDF-1.7\n'))
    const cumulative = zipSync({ 'first.pdf': new Uint8Array(600), 'second.pdf': valid })
    expect(extractPdfFromArchive(Buffer.from(cumulative), 1024)).toBeUndefined()
  })
  it('falls back to the Europe PMC bulk archive when the PMC open-access copy is unavailable', async () => {
    const { finder, options, item } = setup()
    const s3 = 'https://pmc-oa-opendata.s3.amazonaws.com/PMC12345.1/paper.pdf'
    options.fetch = vi.fn(async (input) => {
      const url = new URL(String(input))
      if (url.hostname === 'pmc.ncbi.nlm.nih.gov')
        return Response.json({ records: [{ doi: '10.1000/example', pmcid: 'PMC12345' }] })
      if (url.hostname === 'pmc-oa-opendata.s3.amazonaws.com')
        return url.searchParams.has('list-type')
          ? new Response(
              '<ListBucketResult><IsTruncated>false</IsTruncated><CommonPrefixes><Prefix>PMC12345.1/</Prefix></CommonPrefixes></ListBucketResult>'
            )
          : Response.json({
              pmcid: 'PMC12345',
              version: 1,
              doi: '10.1000/example',
              pdf_url: 's3://pmc-oa-opendata/PMC12345.1/paper.pdf'
            })
      return Response.json({ resultList: { result: [] } })
    })
    const archiveUrl = 'https://ftp.ebi.ac.uk/pub/databases/pmc/pdf/OA/PMCxxxx002/PMC12345.zip'
    options.download = vi.fn(async (url) => {
      if (url === s3) throw new Error('Full-text provider request failed with HTTP 403.')
      if (url !== archiveUrl) throw new Error('Unexpected download URL')
      return Buffer.from(
        zipSync({ 'PMC12345.pdf': new Uint8Array(Buffer.from('%PDF-1.7\nbulk copy')) })
      )
    })
    const result = await finder.run({ mode: 'search', itemId: item.id })
    if (result.mode !== 'search') throw new Error('Expected search')
    const candidate = result.candidates.find(({ provider }) => provider === 'pmc')
    if (!candidate) throw new Error('Expected a PMC candidate')
    await expect(
      finder.run({ mode: 'attach', itemId: item.id, candidateId: candidate.id })
    ).resolves.toMatchObject({ mode: 'attach' })
    expect(options.download).toHaveBeenLastCalledWith(
      archiveUrl,
      expect.any(Number),
      expect.any(Function),
      undefined,
      undefined,
      undefined,
      { accept: 'application/zip' }
    )
    expect(options.catalog.attachContent).toHaveBeenCalledTimes(1)
  })
  it('returns a source cooldown without publishing an attachment and clears its progress', async () => {
    const { finder, options, item } = setup()
    const result = await finder.run({ mode: 'search', itemId: item.id })
    if (result.mode !== 'search') throw new Error('Expected search')
    const candidateId = result.candidates[0].id
    const retryAt = Date.now() + 60_000
    options.download = vi.fn().mockRejectedValue(new FullTextRateLimitError(retryAt))
    await expect(finder.run({ mode: 'attach', itemId: item.id, candidateId })).resolves.toEqual({
      mode: 'attach-error',
      reason: 'rate-limited',
      retryAt
    })
    expect(options.content.withPublishedContent).not.toHaveBeenCalled()
    await expect(finder.run({ mode: 'progress', itemId: item.id, candidateId })).resolves.toEqual({
      mode: 'progress'
    })
  })
  it('only offers matching free PDFs and writes nothing until the selected candidate is confirmed', async () => {
    const { finder, options, item } = setup()
    const result = await finder.run({ mode: 'search', itemId: item.id })
    if (result.mode !== 'search') throw new Error('Expected search')
    expect(result.candidates).toHaveLength(1)
    expect(result.notices.toSorted()).toEqual([
      'openalex-not-configured',
      'pmc-no-record',
      'unpaywall-not-configured'
    ])
    expect(options.download).not.toHaveBeenCalled()
    expect(options.catalog.attachContent).not.toHaveBeenCalled()
    await expect(
      finder.run({ mode: 'attach', itemId: item.id, candidateId: result.candidates[0].id })
    ).resolves.toMatchObject({ mode: 'attach', item, transferId: expect.any(String) })
    expect(options.catalog.attachContent).toHaveBeenCalledWith(
      expect.objectContaining({
        itemId: item.id,
        pageCount: 8,
        filename: 'paper.pdf',
        checksum: 'a'.repeat(64)
      })
    )
    const path = vi.mocked(options.content.withPublishedContent).mock.calls[0][0].sourcePath
    await expect(readFile(path)).rejects.toThrow()
  })
  it.each([
    ['https://europepmc.org/articles/PMC3077217', 'https://europepmc.org/articles/PMC3077217'],
    [undefined, 'https://europepmc.org/articles/PMC3077217'],
    ['javascript:alert(1)', 'https://europepmc.org']
  ])(
    'uses the official Europe PMC article page independently of the download URL: %s',
    async (page, expected) => {
      const { finder, options, item } = setup()
      const pdf = 'https://europepmc.org/articles/PMC3077217?pdf=render'
      vi.mocked(options.fetch!).mockImplementation(async (input) =>
        new URL(String(input)).hostname === 'pmc.ncbi.nlm.nih.gov'
          ? Response.json({ records: [] })
          : Response.json({
              resultList: {
                result: [
                  {
                    doi: '10.1000/example',
                    fullTextUrlList: {
                      fullTextUrl: [
                        {
                          availabilityCode: 'F',
                          documentStyle: 'pdf',
                          site: 'Europe_PMC',
                          url: pdf
                        },
                        ...(page
                          ? [
                              {
                                availabilityCode: 'F',
                                documentStyle: 'html',
                                site: 'Europe_PMC',
                                url: page
                              }
                            ]
                          : [])
                      ]
                    }
                  }
                ]
              }
            })
      )
      const result = await finder.run({ mode: 'search', itemId: item.id })
      if (result.mode !== 'search') throw new Error('Expected search')
      expect(result.candidates[0]).toMatchObject({ url: pdf, sourceUrl: expected })
      await finder.run({ mode: 'attach', itemId: item.id, candidateId: result.candidates[0].id })
      expect(options.download).toHaveBeenCalledWith(pdf, expect.any(Number), expect.any(Function))
    }
  )

  it('rejects foreign, expired, and stale results without downloading', async () => {
    const { finder, options, item } = setup()
    const result = await finder.run({ mode: 'search', itemId: item.id })
    if (result.mode !== 'search') throw new Error('Expected search')
    await expect(
      finder.run({ mode: 'attach', itemId: item.id, candidateId: 'invented-token' })
    ).rejects.toThrow('expired')
    vi.mocked(options.catalog.get).mockResolvedValue({ ...item, id: 'item-2' })
    await expect(
      finder.run({ mode: 'attach', itemId: 'item-2', candidateId: result.candidates[0].id })
    ).rejects.toThrow('expired')
    vi.mocked(options.catalog.get).mockResolvedValue({ ...item, metadataRevision: 2 })
    await expect(
      finder.run({ mode: 'attach', itemId: item.id, candidateId: result.candidates[0].id })
    ).rejects.toThrow('reference changed')
    vi.mocked(options.catalog.get).mockResolvedValue(item)
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000)
    try {
      await expect(
        finder.run({ mode: 'attach', itemId: item.id, candidateId: result.candidates[0].id })
      ).rejects.toThrow('expired')
    } finally {
      now.mockRestore()
    }
    expect(options.download).not.toHaveBeenCalled()
  })

  it('leaves attachments unchanged for HTML, malformed PDFs, and references edited during download', async () => {
    const { finder, options, item } = setup()
    const result = await finder.run({ mode: 'search', itemId: item.id })
    if (result.mode !== 'search') throw new Error('Expected search')
    const request = {
      mode: 'attach' as const,
      itemId: item.id,
      candidateId: result.candidates[0].id
    }
    vi.mocked(options.download!).mockResolvedValueOnce(Buffer.from('<html>Sign in</html>'))
    await expect(finder.run(request)).rejects.toThrow('did not return a PDF')
    vi.mocked(options.pageCount!).mockRejectedValueOnce(new Error('Invalid PDF'))
    await expect(finder.run(request)).rejects.toThrow('Invalid PDF')
    vi.mocked(options.download!).mockImplementationOnce(async () => {
      vi.mocked(options.catalog.get).mockResolvedValue({ ...item, metadataRevision: 2 })
      return Buffer.from('%PDF-1.7\nexample')
    })
    await expect(finder.run(request)).rejects.toThrow('changed during download')
    expect(options.content.withPublishedContent).not.toHaveBeenCalled()
    expect(options.catalog.attachContent).not.toHaveBeenCalled()
  })

  it('uses configured OpenAlex credentials only for its API and keeps results when another provider fails', async () => {
    const { finder, options, item } = setup()
    vi.mocked(options.openAlexKey).mockResolvedValue('test-api-key')
    vi.mocked(options.fetch!).mockImplementation(async (input) => {
      const url = new URL(String(input))
      if (url.hostname !== 'api.openalex.org') return new Response('', { status: 503 })
      expect(url.searchParams.get('api_key')).toBe('test-api-key')
      return Response.json({
        results: [
          {
            doi: 'https://doi.org/10.1000/example',
            best_oa_location: {
              is_oa: true,
              pdf_url: 'https://journal.example/paper.pdf',
              landing_page_url: 'https://journal.example/articles/paper',
              license: 'cc-by',
              version: 'acceptedVersion'
            },
            locations: [
              { is_oa: true, pdf_url: 'https://journal.example/paper.pdf' },
              { is_oa: false, pdf_url: 'https://journal.example/paid.pdf' }
            ]
          },
          {
            doi: '10.1000/wrong',
            locations: [{ is_oa: true, pdf_url: 'https://journal.example/wrong.pdf' }]
          }
        ]
      })
    })
    const result = await finder.run({ mode: 'search', itemId: item.id })
    expect(result).toEqual({
      mode: 'search',
      failures: expect.arrayContaining([
        expect.objectContaining({ code: 'network', source: 'europe-pmc', retryable: true }),
        expect.objectContaining({ code: 'network', source: 'pmc', retryable: true })
      ]),
      notices: expect.arrayContaining([
        'europe-pmc-unavailable',
        'pmc-unavailable',
        'unpaywall-not-configured'
      ]),
      candidates: [
        expect.objectContaining({
          provider: 'openalex',
          version: 'accepted',
          license: 'cc-by',
          url: 'https://journal.example/paper.pdf',
          sourceUrl: 'https://journal.example/articles/paper'
        })
      ]
    })
    expect(options.fetch).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ redirect: 'error' })
    )
    expect(JSON.stringify(result)).not.toContain('test-api-key')
  })

  it('requires an identifier and rejects conflicting PubMed matches', async () => {
    const { finder, options, item } = setup()
    vi.mocked(options.catalog.get).mockResolvedValueOnce({
      ...item,
      item: { ...item.item, identifiers: [] }
    })
    expect(await finder.run({ mode: 'search', itemId: item.id })).toEqual({
      mode: 'search',
      candidates: [],
      notices: ['missing-identifiers']
    })
    expect(options.fetch).not.toHaveBeenCalled()
    item.item.identifiers.push({ scheme: 'pmid', value: '12345', isPrimary: false })
    vi.mocked(options.fetch!).mockImplementation(async (input) =>
      new URL(String(input)).hostname === 'pmc.ncbi.nlm.nih.gov'
        ? Response.json({ records: [] })
        : Response.json({
            resultList: {
              result: [
                {
                  id: '99999',
                  source: 'MED',
                  doi: '10.1000/example',
                  fullTextUrlList: {
                    fullTextUrl: [
                      {
                        availabilityCode: 'OA',
                        documentStyle: 'pdf',
                        url: 'https://journal.example/wrong.pdf'
                      }
                    ]
                  }
                }
              ]
            }
          })
    )
    expect(await finder.run({ mode: 'search', itemId: item.id })).toMatchObject({ candidates: [] })
  })
})

it.each([
  ['2401.12345', '2401.12345'],
  ['arXiv:0706.0001v2', '0706.0001'],
  ['https://arxiv.org/pdf/hep-th/9901001v3.pdf', 'hep-th/9901001'],
  ['math.GT/0309136', 'math.GT/0309136']
])(
  'discovers and attaches the latest arXiv PDF for %s without provider credentials',
  async (value, id) => {
    const { finder, options, item } = setup()
    item.item.identifiers = [{ scheme: 'arxiv', value, isPrimary: true }]
    const result = await finder.run({ mode: 'search', itemId: item.id })
    if (result.mode !== 'search') throw new Error('Expected search')
    expect(result.notices).toEqual([])
    expect(result.candidates).toEqual([
      {
        id: expect.any(String),
        provider: 'arxiv',
        source: 'arXiv',
        url: `https://arxiv.org/pdf/${id}`,
        sourceUrl: `https://arxiv.org/abs/${id}`
      }
    ])
    expect(options.fetch).not.toHaveBeenCalled()
    expect(options.openAlexKey).not.toHaveBeenCalled()
    expect(options.download).not.toHaveBeenCalled()
    await finder.run({ mode: 'attach', itemId: item.id, candidateId: result.candidates[0].id })
    expect(options.download).toHaveBeenCalledWith(
      `https://arxiv.org/pdf/${id}`,
      expect.any(Number),
      expect.any(Function)
    )
    expect(options.catalog.attachContent).toHaveBeenCalledTimes(1)
  }
)

it.each([
  '',
  'not-an-id',
  '../../private',
  'https://evil.example/abs/2401.12345',
  '2401.12345/extra'
])('rejects invalid arXiv identifier %s without requests', async (value) => {
  const { finder, options, item } = setup()
  item.item.identifiers = [{ scheme: 'arxiv', value, isPrimary: true }]
  await expect(finder.discover(item.item)).resolves.toEqual({
    mode: 'search',
    candidates: [],
    notices: ['missing-identifiers']
  })
  expect(options.fetch).not.toHaveBeenCalled()
})

it('starts every metadata source before any responds and preserves precedence despite completion order', async () => {
  const { finder, options, item } = setup()
  item.item.identifiers.push({ scheme: 'arxiv', value: '2401.12345', isPrimary: false })
  options.openAlexKey = async () => 'test-key'
  options.contactEmail = async () => 'research@lab.org'
  const pending = new Map<string, (response: Response) => void>()
  options.fetch = vi.fn(
    async (input) =>
      new Promise<Response>((resolve) => pending.set(new URL(String(input)).hostname, resolve))
  )
  const searching = finder.run({ mode: 'search', itemId: item.id })
  await vi.waitFor(() =>
    expect([...pending.keys()].sort()).toEqual([
      'api.openalex.org',
      'api.unpaywall.org',
      'pmc.ncbi.nlm.nih.gov',
      'www.ebi.ac.uk'
    ])
  )
  pending.get('api.unpaywall.org')!(
    Response.json({
      doi: '10.1000/example',
      oa_locations: [
        { url_for_pdf: 'https://journal.example/shared.pdf' },
        { url_for_pdf: 'https://journal.example/unpaywall.pdf' }
      ]
    })
  )
  pending.get('api.openalex.org')!(
    Response.json({
      results: [
        {
          doi: '10.1000/example',
          locations: [
            { is_oa: true, pdf_url: 'https://journal.example/shared.pdf' },
            { is_oa: true, pdf_url: 'https://journal.example/openalex.pdf' }
          ]
        }
      ]
    })
  )
  pending.get('pmc.ncbi.nlm.nih.gov')!(Response.json({ records: [] }))
  pending.get('www.ebi.ac.uk')!(
    Response.json({
      resultList: {
        result: [
          {
            doi: '10.1000/example',
            fullTextUrlList: {
              fullTextUrl: [
                {
                  availabilityCode: 'OA',
                  documentStyle: 'pdf',
                  url: 'https://journal.example/shared.pdf'
                }
              ]
            }
          }
        ]
      }
    })
  )
  const result = await searching
  if (result.mode !== 'search') throw new Error('Expected search')
  expect(result.candidates.map(({ provider }) => provider)).toEqual([
    'europe-pmc',
    'openalex',
    'unpaywall',
    'arxiv'
  ])
  expect(result.candidates.map(({ url }) => url)).toEqual([
    'https://journal.example/shared.pdf',
    'https://journal.example/openalex.pdf',
    'https://journal.example/unpaywall.pdf',
    'https://arxiv.org/pdf/2401.12345'
  ])
})

it('retains arXiv and other results when OpenAlex credential lookup fails', async () => {
  const { finder, options, item } = setup()
  item.item.identifiers.push({ scheme: 'arxiv', value: '2401.12345', isPrimary: false })
  options.openAlexKey = async () => {
    throw new Error('Credential store unavailable')
  }
  const result = await finder.discover(item.item)
  expect(result.notices).toContain('openalex-unavailable')
  expect(result.candidates.map(({ provider }) => provider)).toEqual(['europe-pmc', 'arxiv'])
})

it.each([
  { count: 9, arxivIndex: -1, hasIdentifier: true },
  { count: 10, arxivIndex: -1, hasIdentifier: true },
  { count: 12, arxivIndex: -1, hasIdentifier: true },
  { count: 12, arxivIndex: 0, hasIdentifier: true },
  { count: 12, arxivIndex: 9, hasIdentifier: true },
  { count: 12, arxivIndex: 11, hasIdentifier: true },
  { count: 12, arxivIndex: -1, hasIdentifier: false }
])(
  'reserves one bounded result for arXiv without duplicating provider URLs: %j',
  async ({ count, arxivIndex, hasIdentifier }) => {
    const { finder, options, item } = setup()
    const arxivUrl = 'https://arxiv.org/pdf/2401.12345'
    if (hasIdentifier)
      item.item.identifiers.push({ scheme: 'arxiv', value: '2401.12345', isPrimary: false })
    const urls = Array.from({ length: count }, (_, index) =>
      index === arxivIndex ? arxivUrl : `https://journal.example/paper-${index}.pdf`
    )
    options.openAlexKey = async () => 'test-key'
    options.fetch = vi.fn(async (input) => {
      const host = new URL(String(input)).hostname
      if (host === 'api.openalex.org')
        return Response.json({
          results: [
            {
              doi: '10.1000/example',
              locations: urls.map((url) => ({ is_oa: true, pdf_url: url }))
            }
          ]
        })
      if (host === 'pmc.ncbi.nlm.nih.gov') return Response.json({ records: [] })
      return Response.json({ resultList: { result: [] } })
    })
    const result = await finder.run({ mode: 'search', itemId: item.id })
    if (result.mode !== 'search') throw new Error('Expected search')
    const selectedUrls = result.candidates.map(({ url }) => url)
    expect(selectedUrls).toHaveLength(10)
    expect(new Set(selectedUrls).size).toBe(10)
    if (!hasIdentifier || (arxivIndex >= 0 && arxivIndex < 10)) {
      expect(selectedUrls).toEqual(urls.slice(0, 10))
    } else {
      expect(selectedUrls).toEqual([...urls.slice(0, 9), arxivUrl])
    }
    expect(options.download).not.toHaveBeenCalled()
    if (hasIdentifier) {
      const selected = result.candidates.find(({ url }) => url === arxivUrl)!
      // Retain the first provider's attribution when it already discovered the same PDF.
      expect(selected.provider).toBe(arxivIndex >= 0 ? 'openalex' : 'arxiv')
      await finder.run({ mode: 'attach', itemId: item.id, candidateId: selected.id })
      expect(options.download).toHaveBeenCalledWith(
        arxivUrl,
        expect.any(Number),
        expect.any(Function)
      )
    }
  }
)

it('recovers a transfer by item identity across searches and retains its result until acknowledged', async () => {
  const { finder, options, item } = setup()
  const first = await finder.run({ mode: 'search', itemId: item.id })
  if (first.mode !== 'search') throw new Error('Expected search')
  let release!: (bytes: Buffer) => void
  options.download = async (_url, _limit, report) => {
    report?.({ phase: 'downloading', receivedBytes: 5, bytesPerSecond: 2 })
    return new Promise((resolve) => {
      release = resolve
    })
  }
  const attaching = finder.run({
    mode: 'attach',
    itemId: item.id,
    candidateId: first.candidates[0].id
  })
  await vi.waitFor(() => expect(release).toBeTypeOf('function'))
  try {
    const second = await finder.run({ mode: 'search', itemId: item.id })
    expect(second.mode).toBe('search')
    const recovered = await finder.run({ mode: 'transfer', itemId: item.id })
    if (recovered.mode !== 'transfer' || !recovered.transfer) throw new Error('Expected transfer')
    expect(recovered.transfer).toMatchObject({
      status: 'running',
      candidate: first.candidates[0],
      progress: { receivedBytes: 5 }
    })
    await finder.run({ mode: 'transfer', itemId: item.id, acknowledgeId: recovered.transfer.id })
    await expect(finder.run({ mode: 'transfer', itemId: 'other' })).resolves.toEqual({
      mode: 'transfer',
      transfer: undefined
    })
    release(Buffer.from('%PDF-1.7\nexample'))
    await attaching
    const current = { ...item, item: { ...item.item, title: 'Edited after download' } }
    vi.mocked(options.catalog.get).mockResolvedValue(current)
    await expect(finder.run({ mode: 'transfer', itemId: item.id })).resolves.toMatchObject({
      transfer: {
        id: recovered.transfer.id,
        status: 'succeeded',
        attachmentId: 'attachment-1',
        versionId: 'version-1'
      },
      item: current
    })
    expect(options.catalog.attachContent).toHaveBeenCalledTimes(1)
    await finder.run({ mode: 'transfer', itemId: item.id, acknowledgeId: 'old-task' })
    await expect(finder.run({ mode: 'transfer', itemId: item.id })).resolves.toMatchObject({
      transfer: { status: 'succeeded' }
    })
    await finder.run({ mode: 'transfer', itemId: item.id, acknowledgeId: recovered.transfer.id })
    await expect(finder.run({ mode: 'transfer', itemId: item.id })).resolves.toMatchObject({
      transfer: undefined
    })
  } finally {
    release(Buffer.from('%PDF-1.7\nexample'))
    await attaching
  }
})

it('keeps a failed transfer and its rate limit available when the original caller is gone', async () => {
  const { finder, options, item } = setup()
  const found = await finder.run({ mode: 'search', itemId: item.id })
  if (found.mode !== 'search') throw new Error('Expected search')
  const retryAt = Date.now() + 60_000
  options.download = async () => {
    throw new FullTextRateLimitError(retryAt)
  }
  await finder.run({ mode: 'attach', itemId: item.id, candidateId: found.candidates[0].id })
  await expect(finder.run({ mode: 'transfer', itemId: item.id })).resolves.toMatchObject({
    transfer: { status: 'failed', retryAt, candidate: found.candidates[0] }
  })
})

it('returns the committed transfer even while the refreshed item cannot be read', async () => {
  const { finder, options, item } = setup()
  const found = await finder.run({ mode: 'search', itemId: item.id })
  if (found.mode !== 'search') throw new Error('Expected search')
  vi.mocked(options.catalog.attachContent).mockImplementationOnce(async () => {
    vi.mocked(options.catalog.get).mockRejectedValue(new Error('Temporary catalog read failure'))
    return { attachmentId: 'attachment-1', versionId: 'version-1' }
  })
  await expect(
    finder.run({ mode: 'attach', itemId: item.id, candidateId: found.candidates[0].id })
  ).resolves.toMatchObject({
    mode: 'transfer',
    transfer: { status: 'succeeded', attachmentId: 'attachment-1', versionId: 'version-1' }
  })
  await expect(finder.run({ mode: 'transfer', itemId: item.id })).resolves.toMatchObject({
    mode: 'transfer',
    transfer: { status: 'succeeded' }
  })
  vi.mocked(options.catalog.get).mockResolvedValue(item)
  await expect(finder.run({ mode: 'transfer', itemId: item.id })).resolves.toMatchObject({
    transfer: { status: 'succeeded' },
    item
  })
  expect(options.catalog.attachContent).toHaveBeenCalledTimes(1)
  expect(options.download).toHaveBeenCalledTimes(1)
})

it('keeps authentication and rate-limit diagnostics separate from provider responses', async () => {
  const { finder, options, item } = setup()
  vi.mocked(options.openAlexKey).mockResolvedValue('private-api-key')
  vi.mocked(options.fetch!).mockImplementation(
    async (input) =>
      new Response('secret provider body', {
        status: new URL(String(input)).hostname === 'api.openalex.org' ? 401 : 429
      })
  )
  const result = await finder.run({ mode: 'search', itemId: item.id })
  expect(result).toMatchObject({
    mode: 'search',
    candidates: [],
    failures: expect.arrayContaining([
      { code: 'authentication', phase: 'search', source: 'openalex', retryable: false },
      { code: 'rate-limit', phase: 'search', source: 'europe-pmc', retryable: true }
    ])
  })
  expect(JSON.stringify(result)).not.toMatch(/private-api-key|secret provider body/)
})

describe('getFullTextFilename', () => {
  it.each([
    ['https://example.org/paper%20final.pdf', 'Title', 'paper final.pdf'],
    ['https://example.org/download?filename=original.pdf', 'Title', 'original.pdf'],
    ['https://example.org/download?file=original.pdf', 'Title', 'original.pdf'],
    ['https://example.org/articles/PMC1?pdf=render', 'Example paper', 'Example paper.pdf'],
    ['https://example.org/%ZZ.pdf', 'Example paper', 'Example paper.pdf'],
    ['https://example.org/download', 'Title.pdf', 'Title.pdf'],
    ['https://example.org/download', '', 'paper.pdf'],
    [`https://example.org/${'-'.repeat(100_000)}`, 'Title', 'Title.pdf'],
    ['https://example.org/.pdf', 'Title', 'Title.pdf'],
    ['https://example.org/a%3Ab.pdf', 'Title', 'a b.pdf']
  ])('names %s consistently for display and storage', (url, title, expected) => {
    expect(getFullTextFilename(url, title)).toBe(expected)
  })
})

describe('opaque DOI discovery', () => {
  it.each([
    ['10.1000/term.#', 'https://doi.org/10.1000/term.%23'],
    ['10.1000/term.%23', 'https://doi.org/10.1000/term.%2523']
  ])(
    'encodes opaque DOI suffixes in OpenAlex filters and fallback source links: %s',
    async (doi, resolverUrl) => {
      const { finder, options, item } = setup()
      item.item.identifiers = [{ scheme: 'doi', value: doi, isPrimary: true }]
      options.openAlexKey = vi.fn(async () => 'test-key')
      const originalFetch = options.fetch!
      options.fetch = vi.fn(async (input, init) => {
        const url = new URL(String(input))
        if (url.hostname === 'api.openalex.org') {
          expect(url.searchParams.get('filter')).toBe(`doi:${resolverUrl}`)
          return Response.json({
            results: [
              {
                doi: resolverUrl,
                best_oa_location: { is_oa: true, pdf_url: 'https://repository.example/opaque.pdf' }
              }
            ]
          })
        }
        return originalFetch(input, init)
      })
      const result = await finder.run({ mode: 'search', itemId: item.id })
      if (result.mode !== 'search') throw new Error('Expected search')
      expect(result.candidates.find(({ provider }) => provider === 'openalex')).toMatchObject({
        sourceUrl: resolverUrl
      })
      expect(options.fetch).toHaveBeenCalledWith(
        expect.stringContaining('api.openalex.org'),
        expect.anything()
      )
    }
  )
})
