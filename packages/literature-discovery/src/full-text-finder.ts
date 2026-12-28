import { literatureFailure } from './provider-error.js'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { unzipSync } from 'fflate'
import { getFullTextFilename } from './contracts.js'
import type {
  LiteratureFullTextCandidate,
  LiteratureFullTextProgress,
  LiteratureFullTextTransfer,
  LiteratureFullTextRequest,
  LiteratureFullTextResult,
  DiscoveryReference
} from './contracts.js'
import {
  createLiteratureIdentifierUrl,
  normalizeLiteratureIdentifierKey,
  normalizeLiteratureIdentifierValue
} from '@aipoch/literature-citations/contracts'

import type { FullTextCatalog, FullTextContent } from './ports.js'
import {
  europePmcBulkPdfUrl,
  findPmcPdfs,
  findUnpaywallPdfs,
  readFullTextProvider
} from './full-text-sources.js'
const MAX_AUTO_EXTRACT_PDF_BYTES = 50 * 1024 * 1024
import {
  downloadFullText,
  europePmcPdfPmcid,
  FullTextRateLimitError,
  fullTextUrl
} from './full-text-download.js'

const MAX_ARCHIVE_PDF_ENTRIES = 4
const isPdfBytes = (bytes: Buffer): boolean => bytes.subarray(0, 5).toString('ascii') === '%PDF-'
// Both Europe PMC and the PMC open-access bucket name the article by its PMCID.
const candidatePmcid = (candidate: Candidate): string | undefined => {
  try {
    if (candidate.provider === 'europe-pmc') return europePmcPdfPmcid(new URL(candidate.url))
    if (candidate.provider === 'pmc')
      return /^\/(PMC\d+)\.\d+\//u.exec(new URL(candidate.url).pathname)?.[1]
    return undefined
  } catch {
    return undefined
  }
}
export const extractPdfFromArchive = (archive: Buffer, maxBytes: number): Buffer | undefined => {
  let remainingBytes = maxBytes
  let pdfEntries = 0
  // fflate calls the filter before decompressing, so a declared expansion cannot allocate
  // an unbounded buffer. Keep the post-decompression check as defense in depth.
  const files = unzipSync(archive, {
    filter: ({ name, originalSize }) => {
      if (!/\.pdf$/iu.test(name) || pdfEntries >= MAX_ARCHIVE_PDF_ENTRIES) return false
      if (!Number.isSafeInteger(originalSize) || originalSize < 0 || originalSize > remainingBytes)
        return false
      pdfEntries += 1
      remainingBytes -= originalSize
      return true
    }
  })
  for (const data of Object.values(files)) {
    const pdf = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
    if (pdf.length <= maxBytes && isPdfBytes(pdf)) return pdf
  }
  return undefined
}

const optionalText = z.string().nullish()
const europeRecord = z.object({
  id: optionalText,
  source: optionalText,
  pmcid: optionalText,
  doi: optionalText,
  fullTextUrlList: z
    .object({
      fullTextUrl: z
        .array(
          z.object({
            availabilityCode: optionalText,
            documentStyle: optionalText,
            site: optionalText,
            url: z.string()
          })
        )
        .default([])
    })
    .optional()
})
const location = z.object({
  is_oa: z.boolean().optional(),
  pdf_url: optionalText,
  landing_page_url: optionalText,
  license: optionalText,
  version: optionalText,
  source: z.object({ display_name: optionalText }).nullish()
})
const openAlexWork = z.object({
  doi: optionalText,
  best_oa_location: location.nullish(),
  locations: z.array(location).optional()
})
type SearchResult = Extract<LiteratureFullTextResult, { mode: 'search' }>
type Candidate = Omit<LiteratureFullTextCandidate, 'id'>
type Options<Item extends DiscoveryReference = DiscoveryReference> = {
  catalog: FullTextCatalog<Item>
  content: FullTextContent
  openAlexKey: () => Promise<string | undefined>
  contactEmail?: () => Promise<string | undefined>
  fetch?: typeof fetch
  download?: typeof downloadFullText
  pageCount: (path: string) => Promise<number>
}

class LiteratureFullTextFinder<Item extends DiscoveryReference = DiscoveryReference> {
  private readonly candidates = new Map<
    string,
    { candidate: Candidate; itemId: string; revision: number; expires: number }
  >()
  private readonly transfers = new Map<
    string,
    { snapshot: LiteratureFullTextTransfer; settledAt?: number }
  >()

  private pruneTransfers(): void {
    const settled = [...this.transfers]
      .filter(([, task]) => task.settledAt !== undefined)
      .sort((a, b) => a[1].settledAt! - b[1].settledAt!)
    for (const [index, [itemId, task]] of settled.entries()) {
      if (task.settledAt! < Date.now() - 15 * 60_000 || index < settled.length - 128)
        this.transfers.delete(itemId)
    }
  }
  constructor(private readonly options: Options<Item>) {}

  // Europe PMC's website answers scripted clients with a browser check, so a challenged
  // candidate falls back to the same open-access PDF from the official archives.
  private async downloadCandidate(
    candidate: Candidate,
    report: (progress: LiteratureFullTextProgress) => void
  ): Promise<Buffer> {
    const download = this.options.download ?? downloadFullText
    let failure: unknown
    try {
      const bytes = await download(candidate.url, MAX_AUTO_EXTRACT_PDF_BYTES, report)
      if (isPdfBytes(bytes)) return bytes
      failure = new Error('The full-text link did not return a PDF.')
    } catch (error) {
      if (error instanceof FullTextRateLimitError) throw error
      failure = error
    }
    const pmcid = candidatePmcid(candidate)
    if (!pmcid) throw failure
    for (const mirror of await this.europePmcMirrors(pmcid, candidate.url)) {
      try {
        const bytes = await download(
          mirror.url,
          MAX_AUTO_EXTRACT_PDF_BYTES,
          report,
          undefined,
          undefined,
          undefined,
          { accept: mirror.archive ? 'application/zip' : 'application/pdf' }
        )
        const pdf = mirror.archive
          ? extractPdfFromArchive(bytes, MAX_AUTO_EXTRACT_PDF_BYTES)
          : bytes
        if (pdf && isPdfBytes(pdf)) return pdf
      } catch (mirrorError) {
        if (mirrorError instanceof FullTextRateLimitError) throw mirrorError
      }
    }
    throw failure
  }

  private async europePmcMirrors(
    pmcid: string,
    currentUrl: string
  ): Promise<Array<{ url: string; archive: boolean }>> {
    const mirrors: Array<{ url: string; archive: boolean }> = []
    try {
      const openAccess = await findPmcPdfs({ pmcid }, this.options.fetch)
      for (const candidate of openAccess.candidates)
        if (candidate.url !== currentUrl) mirrors.push({ url: candidate.url, archive: false })
    } catch {
      // The bulk copy below does not depend on the PMC version listing.
    }
    mirrors.push({ url: europePmcBulkPdfUrl(pmcid), archive: true })
    return mirrors
  }

  async discover(item: DiscoveryReference['item']): Promise<SearchResult> {
    return this.search({
      id: randomUUID(),
      item,
      metadataRevision: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      attachments: [],
      collectionIds: [],
      projectIds: []
    })
  }

  async run(request: LiteratureFullTextRequest): Promise<LiteratureFullTextResult<Item>> {
    this.pruneTransfers()
    const task = this.transfers.get(request.itemId)?.snapshot
    if (request.mode === 'transfer') {
      if (task && request.acknowledgeId === task.id && task.status !== 'running') {
        this.transfers.delete(request.itemId)
        return { mode: 'transfer' }
      }
      const item =
        task?.status === 'succeeded'
          ? await this.options.catalog.get(request.itemId).catch(() => undefined)
          : undefined
      return {
        mode: 'transfer',
        transfer: task ? { ...task } : undefined,
        ...(item?.id === request.itemId ? { item } : {})
      }
    }
    if (request.mode === 'progress') {
      return {
        mode: 'progress',
        ...(task?.status === 'running' && task.candidate.id === request.candidateId
          ? { progress: task.progress }
          : {})
      }
    }
    const item = await this.options.catalog.get(request.itemId)
    if (!item || item.id !== request.itemId) throw new Error('Literature Item is unavailable.')
    return request.mode === 'search' ? this.search(item) : this.attach(item, request.candidateId)
  }

  private async json(url: string): Promise<unknown> {
    const raw = await readFullTextProvider(url, this.options.fetch)
    return raw === undefined ? undefined : JSON.parse(raw)
  }

  private async search(item: DiscoveryReference): Promise<SearchResult> {
    const identifiers = new Map(
      item.item.identifiers.map(({ scheme, value }) => [
        scheme,
        normalizeLiteratureIdentifierValue(scheme, value)
      ])
    )
    const doiValue = identifiers.get('doi')
    const doi = doiValue ? normalizeLiteratureIdentifierKey('doi', doiValue) : undefined
    const pmid = identifiers.get('pmid')
    const pmcid = identifiers.get('pmcid')
    const arxivPage = createLiteratureIdentifierUrl('arxiv', identifiers.get('arxiv') ?? '')
    if (!doi && !pmid && !pmcid && !arxivPage)
      return { mode: 'search', candidates: [], notices: ['missing-identifiers'] }
    const found: Candidate[] = []
    const notices: SearchResult['notices'] = []
    const failures: NonNullable<SearchResult['failures']> = []
    // Independent sources start together; append their results in a stable order below.
    const unpaywall = (async (): Promise<Candidate[]> => {
      if (!doi) return []
      try {
        const email = (await this.options.contactEmail?.())?.trim()
        if (!email || !z.string().email().safeParse(email).success) {
          notices.push('unpaywall-not-configured')
          return []
        }
        return await findUnpaywallPdfs(doi, email, this.options.fetch)
      } catch (error) {
        failures.push(literatureFailure(error, 'search', 'unpaywall'))
        notices.push('unpaywall-unavailable')
        return []
      }
    })()
    const pmc = findPmcPdfs({ doi, pmid, pmcid }, this.options.fetch)
      .then((result) => {
        if (result.noRecord && (doi || pmid || pmcid)) notices.push('pmc-no-record')
        return result.candidates
      })
      .catch((error: unknown) => {
        failures.push(literatureFailure(error, 'search', 'pmc'))
        notices.push('pmc-unavailable')
        return []
      })
    const add = (candidate: Candidate): void => {
      try {
        const url = fullTextUrl(candidate.url).href
        let sourceUrl = new URL(url).origin
        try {
          sourceUrl = fullTextUrl(candidate.sourceUrl ?? sourceUrl).href
        } catch {
          // An invalid landing page must not turn a valid PDF into an unsafe browser link.
        }
        if (!found.some((entry) => entry.url === url)) found.push({ ...candidate, url, sourceUrl })
      } catch {
        /* Ignore unsafe provider links; they are never download candidates. */
      }
    }
    const query =
      pmcid && /^PMC\d+$/iu.test(pmcid)
        ? `PMCID:${pmcid}`
        : pmid && /^\d+$/u.test(pmid)
          ? `EXT_ID:${pmid} AND SRC:MED`
          : doi
            ? `DOI:"${doi.replace(/["\\]/gu, '')}"`
            : undefined
    const europe = (async (): Promise<Candidate[]> => {
      const candidates: Candidate[] = []
      if (!query) return candidates
      try {
        const url = new URL('https://www.ebi.ac.uk/europepmc/webservices/rest/search')
        url.search = new URLSearchParams({
          query,
          format: 'json',
          resultType: 'core',
          pageSize: '5'
        }).toString()
        const result = z
          .object({ resultList: z.object({ result: z.array(europeRecord) }) })
          .parse(await this.json(url.href))
        for (const record of result.resultList.result) {
          const pairs = [
            [doi, record.doi ? normalizeLiteratureIdentifierKey('doi', record.doi) : undefined],
            [pmid, record.source === 'MED' ? record.id : undefined],
            [pmcid?.toUpperCase(), record.pmcid?.toUpperCase()]
          ]
          if (
            !pairs.some(([expected, actual]) => expected && expected === actual) ||
            pairs.some(([expected, actual]) => expected && actual && expected !== actual)
          )
            continue
          const links = record.fullTextUrlList?.fullTextUrl ?? []
          for (const link of links) {
            if (
              link.documentStyle?.toLowerCase() === 'pdf' &&
              ['OA', 'F'].includes(link.availabilityCode ?? '')
            ) {
              const page = links.find(
                (entry) =>
                  entry.documentStyle?.toLowerCase() === 'html' &&
                  entry.site &&
                  entry.site === link.site
              )
              const europeArticle =
                /^https:\/\/(?:www\.)?europepmc\.org\/articles\/(PMC\d+)(?:[/?#]|$)/iu.exec(
                  link.url
                )
              candidates.push({
                provider: 'europe-pmc',
                url: link.url,
                sourceUrl:
                  page?.url ??
                  (europeArticle
                    ? `https://europepmc.org/articles/${europeArticle[1]}`
                    : undefined),
                source: link.site?.replace(/_/gu, ' ') || 'Europe PMC'
              })
            }
          }
        }
      } catch (error) {
        failures.push(literatureFailure(error, 'search', 'europe-pmc'))
        notices.push('europe-pmc-unavailable')
      }
      return candidates
    })()
    const openAlex = (async (): Promise<Candidate[]> => {
      const candidates: Candidate[] = []
      const doiUrl = doi ? createLiteratureIdentifierUrl('doi', doi) : undefined
      if (!doiUrl) return candidates
      try {
        const key = await this.options.openAlexKey()
        if (!key) {
          notices.push('openalex-not-configured')
          return candidates
        }
        const url = new URL('https://api.openalex.org/works')
        url.search = new URLSearchParams({
          filter: `doi:${doiUrl}`,
          per_page: '5',
          select: 'doi,best_oa_location,locations',
          api_key: key
        }).toString()
        const result = z.object({ results: z.array(openAlexWork) }).parse(await this.json(url.href))
        for (const work of result.results) {
          if (!work.doi || normalizeLiteratureIdentifierKey('doi', work.doi) !== doi) continue
          for (const entry of [work.best_oa_location, ...(work.locations ?? [])]) {
            if (!entry?.is_oa || !entry.pdf_url) continue
            const version =
              entry.version === 'publishedVersion'
                ? 'published'
                : entry.version === 'acceptedVersion'
                  ? 'accepted'
                  : entry.version === 'submittedVersion'
                    ? 'submitted'
                    : undefined
            candidates.push({
              provider: 'openalex',
              url: entry.pdf_url,
              sourceUrl: entry.landing_page_url || doiUrl,
              source: entry.source?.display_name || 'OpenAlex',
              ...(version ? { version } : {}),
              ...(entry.license ? { license: entry.license } : {})
            })
          }
        }
      } catch (error) {
        failures.push(literatureFailure(error, 'search', 'openalex'))
        notices.push('openalex-unavailable')
      }
      return candidates
    })()
    for (const candidates of await Promise.all([europe, openAlex, unpaywall, pmc]))
      candidates.forEach(add)
    if (arxivPage)
      add({
        provider: 'arxiv',
        source: 'arXiv',
        sourceUrl: arxivPage,
        url: arxivPage.replace('/abs/', '/pdf/')
      })
    const shortlist = found.slice(0, 10)
    const arxivCandidate = found.find(({ url }) => url === arxivPage?.replace('/abs/', '/pdf/'))
    // Keep the identified arXiv PDF selectable even when other sources fill the result limit.
    if (arxivCandidate && !shortlist.includes(arxivCandidate)) shortlist[9] = arxivCandidate
    const now = Date.now()
    for (const [id, value] of this.candidates) if (value.expires < now) this.candidates.delete(id)
    const candidates = shortlist.map((candidate) => {
      const id = randomUUID()
      this.candidates.set(id, {
        candidate,
        itemId: item.id,
        revision: item.metadataRevision,
        expires: now + 15 * 60_000
      })
      return { id, ...candidate }
    })
    while (this.candidates.size > 128) this.candidates.delete(this.candidates.keys().next().value!)
    return { mode: 'search', candidates, notices, ...(failures.length ? { failures } : {}) }
  }

  private async attach(
    item: DiscoveryReference,
    candidateId: string
  ): Promise<LiteratureFullTextResult<Item>> {
    const selected = this.candidates.get(candidateId)
    if (
      !selected ||
      selected.itemId !== item.id ||
      selected.revision !== item.metadataRevision ||
      selected.expires < Date.now()
    )
      throw new Error('Full-text result expired or the reference changed. Search again.')
    if (this.transfers.get(item.id)?.snapshot.status === 'running')
      throw new Error('A full-text attachment is already being added.')
    const task: { snapshot: LiteratureFullTextTransfer; settledAt?: number } = {
      snapshot: {
        id: randomUUID(),
        itemId: item.id,
        candidate: { ...selected.candidate, id: candidateId },
        status: 'running',
        progress: { receivedBytes: 0, bytesPerSecond: 0, phase: 'downloading' }
      }
    }
    this.transfers.set(item.id, task)
    let directory: string | undefined
    try {
      const bytes = await this.downloadCandidate(selected.candidate, (value) => {
        task.snapshot.progress = value
      })
      task.snapshot.progress = {
        receivedBytes: bytes.length,
        totalBytes: bytes.length,
        bytesPerSecond: 0,
        phase: 'saving'
      }
      if (bytes.length > MAX_AUTO_EXTRACT_PDF_BYTES || !isPdfBytes(bytes))
        throw new Error('The full-text link did not return a PDF.')
      directory = await mkdtemp(join(tmpdir(), 'open-science-full-text-'))
      const path = join(directory, 'paper.pdf')
      await writeFile(path, bytes, { mode: 0o600 })
      const pageCount = await this.options.pageCount(path)
      const current = await this.options.catalog.get(item.id)
      if (!current || current.id !== item.id || current.metadataRevision !== selected.revision)
        throw new Error('The reference changed during download. Search again.')
      return await this.options.content.withPublishedContent(
        { sourcePath: path, contentType: 'application/pdf' },
        async (content) => {
          const filename = getFullTextFilename(selected.candidate.url, item.item.title)
          const receipt = await this.options.catalog.attachContent({
            itemId: item.id,
            expectedMetadataRevision: selected.revision,
            contentBlobId: content.id,
            filename,
            contentType: 'application/pdf',
            sizeBytes: Number(content.sizeBytes),
            checksum: content.checksum,
            pageCount,
            provenance: {
              provider: selected.candidate.provider,
              source: selected.candidate.source,
              sourceUrl: selected.candidate.sourceUrl ?? new URL(selected.candidate.url).origin,
              acquiredAt: Date.now(),
              version: selected.candidate.version,
              license: selected.candidate.license
            }
          })
          // The receipt is authoritative even if refreshing the item later fails.
          Object.assign(task.snapshot, receipt, { status: 'succeeded' })
          const updated = await this.options.catalog.get(item.id).catch(() => undefined)
          if (updated?.id !== item.id) return { mode: 'transfer', transfer: { ...task.snapshot } }
          return { mode: 'attach', item: updated, transferId: task.snapshot.id }
        }
      )
    } catch (error) {
      if (task.snapshot.status !== 'succeeded') task.snapshot.status = 'failed'
      if (error instanceof FullTextRateLimitError) task.snapshot.retryAt = error.retryAt
      if (error instanceof FullTextRateLimitError)
        return { mode: 'attach-error', reason: 'rate-limited', retryAt: error.retryAt }
      throw error
    } finally {
      task.settledAt = Date.now()
      this.pruneTransfers()
      if (directory) await rm(directory, { recursive: true, force: true })
    }
  }
}

export { LiteratureFullTextFinder }
export type { Options as LiteratureFullTextFinderOptions }
