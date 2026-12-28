// @vitest-environment jsdom
import { resolve } from 'node:path'
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PdfTranslationWriter } from '@aipoch/pdf-translation/writer'
import {
  createPdfTranslationSource,
  extractPdfTranslationSource,
  rememberPdfTranslationExtraction,
  preservePdfFigureSources,
  applyPdfContentFirstPolicy,
  type PdfTranslationFragment
} from '@aipoch/pdf-translation/reader'
import { usePdfTranslationDocument } from './use-pdf-translation-document'
import * as structurePreparation from './pdf-translation-structure'

vi.mock('../pdfjs', async () => {
  const core = await import('pdfjs-dist/legacy/build/pdf.mjs')
  return { pdfjsLib: { getDocument: core.getDocument, OPS: core.OPS } }
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each([false, true])(
  'regenerates a historical edition without loose verified table labels (confirmed=%s)',
  async (confirmed) => {
    vi.stubGlobal('Uint8Array', Object.getPrototypeOf(Buffer.prototype).constructor)
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([400, 500])
    page.drawText('Body paragraph.', { font, x: 40, y: 440, size: 12 })
    page.drawRectangle({ x: 40, y: 200, width: 250, height: 150, color: rgb(0.8, 0.8, 0.8) })
    page.drawText('Age, %', { font, x: 50, y: 300, size: 12 })
    const originalTask = getDocument({ data: await pdf.save() }),
      original = await originalTask.promise,
      source = createPdfTranslationSource({
        resourceRequestKey: 'structure-reflow',
        fingerprint: original.fingerprints[0]!,
        pages: [{ width: 400, height: 500 }],
        units: [
          {
            id: 'body',
            source: 'Body paragraph.',
            fragments: [
              { pageNumber: 1, rect: { x: 0.1, y: 0.08, width: 0.6, height: 0.04 }, items: [] }
            ]
          },
          {
            id: 'label',
            source: 'Age, %',
            fragments: [
              { pageNumber: 1, rect: { x: 0.125, y: 0.37, width: 0.2, height: 0.04 }, items: [] }
            ]
          }
        ]
      }),
      results = {
        source,
        checkpoint: { key: 'historical', source: 'attachment' },
        units: [
          { id: 'body', translationSource: 'Body paragraph.', translation: '必须保留的正文译文。' },
          { id: 'label', translationSource: 'Age, %', translation: '散排的表内标签。' }
        ]
      },
      context = {
        source: { attachmentVersionId: 'attachment' },
        identity: { sourceChecksum: 'a'.repeat(64), sourceSizeBytes: 100 }
      },
      saved = JSON.stringify(results)
    // This exercises generation's verified-ownership boundary. Native ownership
    // validation and cache identity are covered by the reader and loader suites.
    const prepare = vi
      .spyOn(structurePreparation, 'preparePdfTranslationStructure')
      .mockImplementation(async ({ extraction }) => ({
        extraction: confirmed
          ? {
              ...extraction,
              source: createPdfTranslationSource({
                ...extraction.source,
                originalRegions: [
                  { pageNumber: 1, rect: { x: 0.1, y: 0.3, width: 0.625, height: 0.3 } }
                ],
                units: extraction.source.units.map((unit) =>
                  unit.id === 'label' ? { ...unit, sourceOnly: true } : unit
                )
              })
            }
          : extraction,
        retainedUnitIds: confirmed ? ['label'] : []
      }))
    const writer = new PdfTranslationWriter(() =>
        resolve('packages/pdf-translation/resources/worker.mjs')
      ),
      generatePdf = vi.fn(
        async (request: Parameters<PdfTranslationWriter['generateDetailed']>[0]) =>
          writer.generateDetailed(
            { ...request, data: new Uint8Array(request.data) },
            {
              leaseId: 'structure-reflow',
              generation: 1,
              signal: new AbortController().signal,
              isCurrent: () => true
            }
          )
      ),
      recordLayout = vi.fn(async () => {})
    vi.stubGlobal('api', {
      pdfTranslation: { generatePdf, recordLayout, cancelPdf: vi.fn(async () => {}) }
    })
    const hook = renderHook(() =>
      usePdfTranslationDocument(
        original,
        results,
        undefined,
        'structure-reflow',
        undefined,
        'reflow',
        false,
        context
      )
    )
    try {
      await waitFor(() => expect(hook.result.current.ready).toBeDefined(), { timeout: 15000 })
      expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ context }))
      const ready = hook.result.current.ready!,
        texts: string[] = []
      for (let n = 1; n <= ready.document.numPages; n++)
        texts.push(
          (await (await ready.document.getPage(n)).getTextContent()).items
            .map((item) => ('str' in item ? item.str : ''))
            .join('')
        )
      expect(texts.join('')).toContain('必须保留的正文译文。')
      expect(texts.join('').includes('散排的表内标签。')).toBe(!confirmed)
      expect(ready.retainedUnitIds).toEqual(confirmed ? ['label'] : [])
      expect(hook.result.current.unfilledUnitIds).toEqual([])
      expect(ready.originalPageNumbers).toEqual([])
      expect(hook.result.current.layoutFailures).toEqual({})
      expect(generatePdf.mock.calls[0][0].units.map((unit) => unit.source)).toEqual(
        source.units.map((unit) => unit.source)
      )
      expect(recordLayout).toHaveBeenCalledWith(
        expect.objectContaining({
          units: [
            { sourceIndex: 0, source: 'Body paragraph.', translation: '必须保留的正文译文。' },
            { sourceIndex: 1, source: 'Age, %', translation: '散排的表内标签。' }
          ]
        })
      )
      expect(JSON.stringify(results)).toBe(saved)
    } finally {
      hook.unmount()
      await originalTask.destroy()
    }
  },
  20000
)

it.each(['unique', 'duplicate-current', 'duplicate-saved'] as const)(
  'reuses changed IDs only for a one-to-one source match: %s',
  async (mode) => {
    vi.stubGlobal('Uint8Array', Object.getPrototypeOf(Buffer.prototype).constructor)
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([400, 500])
    page.drawText('Body paragraph.', { font, x: 40, y: 440, size: 12 })
    const originalTask = getDocument({ data: await pdf.save() }),
      original = await originalTask.promise,
      source = createPdfTranslationSource({
        resourceRequestKey: 'reflow-id-remap',
        fingerprint: original.fingerprints[0]!,
        pages: [{ width: 400, height: 500 }],
        units: [
          {
            id: 'new-body-id',
            source: 'Body paragraph.',
            fragments: [
              { pageNumber: 1, rect: { x: 0.1, y: 0.08, width: 0.6, height: 0.04 }, items: [] }
            ]
          },
          ...(mode === 'duplicate-current'
            ? [
                {
                  id: 'second-current',
                  source: 'Body  paragraph.',
                  fragments: [
                    { pageNumber: 1, rect: { x: 0.1, y: 0.4, width: 0.6, height: 0.04 }, items: [] }
                  ]
                }
              ]
            : [])
        ]
      }),
      results = {
        source,
        units: [
          {
            id: 'old-body-id',
            translationSource: 'Body paragraph.',
            translation: '正文译文。'
          },
          ...(mode === 'duplicate-saved'
            ? [
                {
                  id: 'second-saved',
                  translationSource: 'Body paragraph.',
                  translation: '另一段译文。'
                }
              ]
            : [])
        ]
      }
    const writer = new PdfTranslationWriter(() =>
        resolve('packages/pdf-translation/resources/worker.mjs')
      ),
      generatePdf = vi.fn(
        async (request: Parameters<PdfTranslationWriter['generateDetailed']>[0]) =>
          writer.generateDetailed(
            { ...request, data: new Uint8Array(request.data) },
            {
              leaseId: 'reflow-id-remap',
              generation: 1,
              signal: new AbortController().signal,
              isCurrent: () => true
            }
          )
      )
    vi.stubGlobal('api', { pdfTranslation: { generatePdf, cancelPdf: vi.fn(async () => {}) } })
    const hook = renderHook(() =>
      usePdfTranslationDocument(
        original,
        results,
        undefined,
        'reflow-id-remap',
        undefined,
        'reflow'
      )
    )
    try {
      await waitFor(() => expect(hook.result.current.ready).toBeDefined(), { timeout: 15000 })
      if (mode !== 'unique') {
        expect(generatePdf.mock.calls[0][0].units.every((u) => u.source === u.translation)).toBe(
          true
        )
        expect(hook.result.current.unfilledUnitIds).toEqual(results.units.map((u) => u.id))
        return
      }
      expect(generatePdf.mock.calls[0][0].units[0].translation).toBe('正文译文。')
      const text = (
        await (await hook.result.current.ready!.document.getPage(1)).getTextContent()
      ).items
        .map((item) => ('str' in item ? item.str : ''))
        .join('')
      expect(text).toContain('正文译文。')
    } finally {
      hook.unmount()
      await originalTask.destroy()
    }
  },
  20000
)

it('matches accepted translations across line-end hyphenation changes', async () => {
  vi.stubGlobal('Uint8Array', Object.getPrototypeOf(Buffer.prototype).constructor)
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    page = pdf.addPage([400, 500])
  page.drawText('trans-lation', { font, x: 40, y: 440, size: 12 })
  const originalTask = getDocument({ data: await pdf.save() }),
    original = await originalTask.promise,
    source = createPdfTranslationSource({
      resourceRequestKey: 'reflow-hyphenation',
      fingerprint: original.fingerprints[0]!,
      pages: [{ width: 400, height: 500 }],
      units: [
        {
          id: 'new-hyphenated-id',
          source: 'trans-\nlation',
          fragments: [
            { pageNumber: 1, rect: { x: 0.1, y: 0.08, width: 0.6, height: 0.04 }, items: [] }
          ]
        }
      ]
    }),
    results = {
      source,
      units: [
        {
          id: 'old-hyphenated-id',
          translationSource: 'translation',
          translation: '断词译文。'
        }
      ]
    }
  const writer = new PdfTranslationWriter(() =>
      resolve('packages/pdf-translation/resources/worker.mjs')
    ),
    generatePdf = vi.fn(async (request: Parameters<PdfTranslationWriter['generateDetailed']>[0]) =>
      writer.generateDetailed(
        { ...request, data: new Uint8Array(request.data) },
        {
          leaseId: 'reflow-hyphenation',
          generation: 1,
          signal: new AbortController().signal,
          isCurrent: () => true
        }
      )
    )
  vi.stubGlobal('api', { pdfTranslation: { generatePdf, cancelPdf: vi.fn(async () => {}) } })
  const hook = renderHook(() =>
    usePdfTranslationDocument(
      original,
      results,
      undefined,
      'reflow-hyphenation',
      undefined,
      'reflow'
    )
  )
  try {
    await waitFor(() => expect(hook.result.current.ready).toBeDefined(), { timeout: 15000 })
    expect(generatePdf.mock.calls[0][0].units[0].translation).toBe('断词译文。')
  } finally {
    hook.unmount()
    await originalTask.destroy()
  }
}, 20000)

it.each([false, true])(
  'retains proved unsupported table pages and their joined paragraphs (corrupted=%s)',
  async (corrupted) => {
    vi.stubGlobal('Uint8Array', Object.getPrototypeOf(Buffer.prototype).constructor)
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    const labels = [
      'Table value 7',
      'Joined body starts.',
      'The same body continues.',
      'Healthy body.'
    ]
    const first = pdf.addPage([400, 500])
    first.drawText(labels[0], { font, x: 40, y: 440, size: 12 })
    first.drawText(labels[1], { font, x: 40, y: 400, size: 12 })
    pdf.addPage([400, 500]).drawText(labels[2], { font, x: 40, y: 440, size: 12 })
    pdf.addPage([400, 500]).drawText(labels[3], { font, x: 40, y: 440, size: 12 })
    const originalTask = getDocument({ data: await pdf.save() }),
      original = await originalTask.promise,
      fragment = (pageNumber: number, y = 0.08): PdfTranslationFragment => ({
        pageNumber,
        rect: { x: 0.1, y, width: 0.8, height: 0.04 },
        items: []
      }),
      source = createPdfTranslationSource({
        resourceRequestKey: 'unsupported-table-reflow',
        fingerprint: original.fingerprints[0]!,
        pages: pdf.getPages().map(() => ({ width: 400, height: 500 })),
        units: [
          { id: 'table', source: labels[0], fragments: [fragment(1)] },
          {
            id: 'joined',
            source: labels.slice(1, 3).join(' '),
            fragments: [fragment(1, 0.16), fragment(2)]
          },
          { id: 'healthy', source: labels[3], fragments: [fragment(3)] }
        ]
      }),
      results = {
        source,
        units: source.units.map((unit, i) => ({
          id: unit.id,
          translationSource: unit.source,
          translation: ['不可散排的表格译文。', '必须整段保留的译文。', '独立页面的正常译文。'][i]
        }))
      },
      saved = JSON.stringify(results)
    let retainTable = true
    vi.spyOn(structurePreparation, 'preparePdfTranslationStructure').mockImplementation(
      async ({ extraction }) => ({
        extraction,
        retainedUnitIds: [],
        retainedSourcePageNumbers: retainTable ? [1] : []
      })
    )
    const writer = new PdfTranslationWriter(() =>
        resolve('packages/pdf-translation/resources/worker.mjs')
      ),
      generatePdf = vi.fn(
        async (request: Parameters<PdfTranslationWriter['generateDetailed']>[0]) => {
          const output = await writer.generateDetailed(
            { ...request, data: new Uint8Array(request.data) },
            {
              leaseId: 'unsupported-table-reflow',
              generation: 1,
              signal: new AbortController().signal,
              isCurrent: () => true
            }
          )
          if (!corrupted || !output) return output
          const changed = await PDFDocument.load(output.data),
            extra = await changed.embedFont(StandardFonts.Helvetica)
          changed.getPage(0).drawText('CORRUPTED', { font: extra, size: 10, x: 40, y: 460 })
          return { ...output, data: await changed.save() }
        }
      )
    vi.stubGlobal('api', { pdfTranslation: { generatePdf, cancelPdf: vi.fn(async () => {}) } })
    const hook = renderHook(() =>
      usePdfTranslationDocument(
        original,
        results,
        undefined,
        'unsupported-table-reflow',
        undefined,
        'reflow'
      )
    )
    try {
      await waitFor(() => expect(['ready', 'error']).toContain(hook.result.current.state.status), {
        timeout: 15000
      })
      const request = generatePdf.mock.calls[0][0]
      expect(request.units.map((unit) => unit.translation)).toEqual([
        source.units[0].source,
        source.units[1].source,
        results.units[2].translation
      ])
      expect(request.originalRegions ?? []).toEqual([])
      if (corrupted) {
        expect(hook.result.current.state.status).toBe('error')
        expect(hook.result.current.ready).toBeUndefined()
        return
      }
      expect(hook.result.current.ready?.originalPageNumbers).toEqual([1, 2])
      for (const id of ['table', 'joined'])
        expect(hook.result.current.layoutFailures[id]).toMatchObject({
          code: 'unsupported-layout',
          phase: 'planning'
        })
      expect(hook.result.current.ready?.unitFragments?.healthy.length).toBeGreaterThan(0)
      retainTable = false
      act(() => hook.result.current.refresh())
      await waitFor(() => expect(generatePdf).toHaveBeenCalledTimes(2), { timeout: 15000 })
      await waitFor(() => expect(hook.result.current.ready?.originalPageNumbers).toEqual([]), {
        timeout: 15000
      })
      expect(generatePdf.mock.calls[1][0].units.map((unit) => unit.translation)).toEqual(
        results.units.map((unit) => unit.translation)
      )
      expect(JSON.stringify(results)).toBe(saved)
    } finally {
      hook.unmount()
      await originalTask.destroy()
    }
  },
  20000
)

it('does not start a reflow writer when closed while original bytes are pending', async () => {
  vi.stubGlobal('Uint8Array', Object.getPrototypeOf(Buffer.prototype).constructor)
  const pdf = await PDFDocument.create()
  for (const text of ['First paragraph.', 'Second paragraph.'])
    pdf.addPage([400, 500]).drawText(text, { x: 40, y: 440, size: 12 })
  const bytes = await pdf.save(),
    task = getDocument({ data: bytes.slice() }),
    original = await task.promise
  try {
    const extraction = await extractPdfTranslationSource({
      document: original,
      resourceRequestKey: 'cancel-reflow',
      signal: new AbortController().signal
    })
    rememberPdfTranslationExtraction(extraction)
    const pending = Promise.withResolvers<Uint8Array>(),
      getData = vi.spyOn(original, 'getData').mockReturnValue(pending.promise)
    const generatePdf = vi.fn(),
      cancelPdf = vi.fn(async () => {})
    vi.stubGlobal('api', { pdfTranslation: { generatePdf, cancelPdf } })
    const results = {
      source: extraction.source,
      units: extraction.source.units.map((u) => ({
        id: u.id,
        translationSource: u.source,
        translation: 'Translated paragraph.'
      }))
    }
    const hook = renderHook(() =>
      usePdfTranslationDocument(original, results, undefined, 'cancel-reflow', undefined, 'reflow')
    )
    await waitFor(() => expect(getData).toHaveBeenCalled())
    hook.unmount()
    await act(async () => pending.resolve(bytes))
    expect(cancelPdf).toHaveBeenCalled()
    expect(generatePdf).not.toHaveBeenCalled()
  } finally {
    await task.destroy()
  }
})

it('ignores late cache evidence after switching document identity', async () => {
  vi.stubGlobal('Uint8Array', Object.getPrototypeOf(Buffer.prototype).constructor)
  const pdf = await PDFDocument.create()
  pdf.addPage([400, 500]).drawText('Original.', { x: 40, y: 440, size: 12 })
  const task = getDocument({ data: await pdf.save() }),
    original = await task.promise
  const source = createPdfTranslationSource({
    resourceRequestKey: 'context-switch',
    fingerprint: original.fingerprints[0]!,
    pages: [{ width: 400, height: 500 }],
    units: [
      {
        id: 'a',
        source: 'Original.',
        fragments: [
          { pageNumber: 1, rect: { x: 0.1, y: 0.08, width: 0.4, height: 0.05 }, items: [] }
        ]
      }
    ]
  })
  const results = {
    source,
    units: [{ id: 'a', translationSource: 'Original.', translation: 'Translated.' }]
  }
  type Prepared = Awaited<ReturnType<typeof structurePreparation.preparePdfTranslationStructure>>
  const pending: { signal: AbortSignal; finish: () => void }[] = []
  vi.spyOn(structurePreparation, 'preparePdfTranslationStructure').mockImplementation(
    ({ extraction, signal }) =>
      new Promise<Prepared>((resolve) => {
        pending.push({ signal, finish: () => resolve({ extraction, retainedUnitIds: [] }) })
      })
  )
  const generatePdf = vi.fn(async () => null)
  vi.stubGlobal('api', { pdfTranslation: { generatePdf, cancelPdf: vi.fn(async () => {}) } })
  const context = {
    source: { attachmentVersionId: 'attachment' },
    identity: { sourceChecksum: 'a'.repeat(64), sourceSizeBytes: 100 }
  }
  const hook = renderHook(
    ({ context }) =>
      usePdfTranslationDocument(
        original,
        results,
        undefined,
        'context-switch',
        undefined,
        'reflow',
        false,
        context
      ),
    { initialProps: { context } }
  )
  try {
    await waitFor(() => expect(pending).toHaveLength(1))
    hook.rerender({
      context: { ...context, identity: { ...context.identity, sourceChecksum: 'b'.repeat(64) } }
    })
    await waitFor(() => expect(pending).toHaveLength(2))
    expect(pending[0].signal.aborted).toBe(true)
    await act(async () => pending[0].finish())
    expect(generatePdf).not.toHaveBeenCalled()
    expect(hook.result.current.ready).toBeUndefined()
    await act(async () => pending[1].finish())
    await waitFor(() => expect(generatePdf).toHaveBeenCalledTimes(1))
  } finally {
    hook.unmount()
    await task.destroy()
  }
})

it.each(['figure', 'reference', 'code', 'literal', 'missing', 'mismatched', 'empty'] as const)(
  'keeps valid accepted translations ahead of derived protection: %s',
  async (kind) => {
    vi.stubGlobal('Uint8Array', Object.getPrototypeOf(Buffer.prototype).constructor)
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([400, 500]),
      figure = !['reference', 'code', 'literal'].includes(kind),
      valid = !['missing', 'mismatched', 'empty'].includes(kind),
      text =
        kind === 'code'
          ? 'npm install library'
          : kind === 'literal'
            ? 'https://example.org'
            : 'Original label.'
    if (figure)
      page.drawRectangle({ x: 40, y: 300, width: 240, height: 100, color: rgb(0.8, 0.8, 0.8) })
    page.drawText(text, { font, x: 50, y: 340, size: 12 })
    page.drawText('Figure 1. Caption.', { font, x: 40, y: 280, size: 12 })
    const originalTask = getDocument({ data: await pdf.save() }),
      original = await originalTask.promise,
      source = createPdfTranslationSource({
        resourceRequestKey: 'accepted-reflow',
        fingerprint: original.fingerprints[0]!,
        pages: [{ width: 400, height: 500 }],
        units: [
          {
            id: 'accepted',
            source: text,
            ...(kind === 'reference' ? { preserve: 'reference' as const } : {}),
            fragments: [
              { pageNumber: 1, rect: { x: 0.125, y: 0.29, width: 0.5, height: 0.04 }, items: [] }
            ]
          },
          {
            id: 'caption',
            source: 'Figure 1. Caption.',
            fragments: [
              { pageNumber: 1, rect: { x: 0.1, y: 0.42, width: 0.7, height: 0.04 }, items: [] }
            ]
          }
        ]
      })
    const protectedSource = applyPdfContentFirstPolicy(
      (
        await preservePdfFigureSources({
          document: original,
          extraction: { source },
          operators: (await import('pdfjs-dist/legacy/build/pdf.mjs')).OPS,
          signal: new AbortController().signal
        })
      ).source
    )
    expect(protectedSource.units[0].sourceOnly).toBe(true)
    expect(Boolean(protectedSource.units[0].figure)).toBe(figure)
    const writer = new PdfTranslationWriter(() =>
        resolve('packages/pdf-translation/resources/worker.mjs')
      ),
      generatePdf = vi.fn(async (request) =>
        writer.generateDetailed(
          { ...request, data: new Uint8Array(request.data) },
          {
            leaseId: 'accepted-reflow',
            generation: 1,
            signal: new AbortController().signal,
            isCurrent: () => true
          }
        )
      ),
      recordLayout = vi.fn(async () => {})
    vi.stubGlobal('api', {
      pdfTranslation: { generatePdf, recordLayout, cancelPdf: vi.fn(async () => {}) }
    })
    const results = {
      source,
      checkpoint: { key: 'edition', source: 'attachment' },
      units: [
        ...(kind === 'missing'
          ? []
          : [
              {
                id: 'accepted',
                translationSource: kind === 'mismatched' ? 'Different source.' : text,
                translation: kind === 'empty' ? '  ' : 'Accepted translation.'
              }
            ]),
        {
          id: 'caption',
          translationSource: 'Figure 1. Caption.',
          translation: 'Figure 1. Translated caption.'
        }
      ]
    }
    const hook = renderHook(() =>
      usePdfTranslationDocument(
        original,
        results,
        undefined,
        'accepted-reflow',
        undefined,
        'reflow'
      )
    )
    try {
      await waitFor(() => expect(generatePdf).toHaveBeenCalledOnce(), { timeout: 15000 })
      expect(generatePdf.mock.calls[0][0].units[0].translation).toBe(
        valid ? 'Accepted translation.' : text
      )
      await waitFor(() => expect(hook.result.current.state.status).toBe('ready'), {
        timeout: 15000
      })
      const ready = hook.result.current.ready!
      expect(ready.originalUnitCount).toBe(figure && !valid ? 1 : 0)
      expect(ready.retainedUnitIds).toEqual([])
      expect(hook.result.current.unfilledUnitIds).toEqual([])
      const outputText: string[] = []
      for (let number = 1; number <= ready.document.numPages; number++) {
        const content = await (await ready.document.getPage(number)).getTextContent()
        outputText.push(content.items.map((item) => ('str' in item ? item.str : '')).join(' '))
      }
      expect(outputText.join(' ').includes('Accepted translation.')).toBe(valid)
      if (valid)
        expect(recordLayout).toHaveBeenCalledWith(
          expect.objectContaining({
            units: [
              { sourceIndex: 0, source: text, translation: 'Accepted translation.' },
              {
                sourceIndex: 1,
                source: 'Figure 1. Caption.',
                translation: 'Figure 1. Translated caption.'
              }
            ]
          })
        )
      expect(source.units[0].sourceOnly).toBeUndefined()
      expect(results.units.find((unit) => unit.id === 'accepted')?.translation).toBe(
        kind === 'missing' ? undefined : kind === 'empty' ? '  ' : 'Accepted translation.'
      )
    } finally {
      hook.unmount()
      await originalTask.destroy()
    }
  },
  20000
)

it.each([
  { corrupted: false, retained: false },
  { corrupted: true, retained: false },
  { corrupted: false, retained: true },
  { corrupted: true, retained: false, mixed: true }
])(
  'checks reflowed text and explicitly retained originals before display (%j)',
  async ({ corrupted, retained, mixed }) => {
    vi.stubGlobal('Uint8Array', Object.getPrototypeOf(Buffer.prototype).constructor)
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    const page = pdf.addPage([400, 500])
    page.drawText('Original.', { font, x: 40, y: 440, size: 12 })
    if (mixed) pdf.addPage([400, 500]).drawText('Healthy.', { font, x: 40, y: 440, size: 12 })
    if (retained) page.setRotation(degrees(90))
    const bytes = await pdf.save(),
      originalTask = getDocument({ data: bytes.slice() }),
      original = await originalTask.promise
    const source = createPdfTranslationSource({
      resourceRequestKey: 'reflow',
      fingerprint: original.fingerprints[0]!,
      pages: pdf.getPages().map(() => ({ width: 400, height: 500 })),
      units: [
        {
          id: 'a',
          source: 'Original.',
          fragments: [
            { pageNumber: 1, rect: { x: 0.1, y: 0.08, width: 0.8, height: 0.05 }, items: [] }
          ]
        },
        ...(mixed
          ? [
              {
                id: 'b',
                source: 'Healthy.',
                fragments: [
                  { pageNumber: 2, rect: { x: 0.1, y: 0.08, width: 0.8, height: 0.05 }, items: [] }
                ]
              }
            ]
          : [])
      ]
    })
    const writer = new PdfTranslationWriter(() =>
      resolve('packages/pdf-translation/resources/worker.mjs')
    )
    const generatePdf = vi.fn(async (request) => {
      const output = await writer.generateDetailed(
        { ...request, data: new Uint8Array(request.data) },
        {
          leaseId: 'reflow-test',
          generation: 1,
          signal: new AbortController().signal,
          isCurrent: () => true
        }
      )
      if (corrupted && output && request.units[0].translation !== request.units[0].source) {
        const changed = await PDFDocument.load(output.data),
          font = await changed.embedFont(StandardFonts.Helvetica)
        changed.getPage(0).drawText('CORRUPTED', { font, size: 10, x: 45, y: 790 })
        return { ...output, data: await changed.save() }
      }
      return output
    })
    vi.stubGlobal('api', { pdfTranslation: { generatePdf, cancelPdf: vi.fn(async () => {}) } })
    const results = {
      source,
      units: [
        {
          id: 'a',
          translationSource: 'Original.',
          translation: '译文应完整排入 PDF。'.repeat(500)
        },
        ...(mixed ? [{ id: 'b', translationSource: 'Healthy.', translation: '正常译文。' }] : [])
      ]
    }
    const hook = renderHook(() =>
      usePdfTranslationDocument(original, results, undefined, 'reflow', undefined, 'reflow')
    )
    try {
      await waitFor(() => expect(['ready', 'error']).toContain(hook.result.current.state.status), {
        timeout: 15000
      })
      if (mixed) {
        expect(hook.result.current.ready?.retainedUnitIds).toEqual(['a'])
        expect(hook.result.current.layoutFailures.a).toMatchObject({
          code: 'validation-failed',
          phase: 'verification',
          pageNumbers: [1]
        })
        expect(hook.result.current.ready?.unitFragments?.b.length).toBeGreaterThan(0)
        expect(generatePdf).toHaveBeenCalledTimes(2)
        return
      }
      if (corrupted) {
        expect(hook.result.current.state.status).toBe('error')
        expect(hook.result.current.ready).toBeUndefined()
      } else if (retained) {
        expect(hook.result.current.state.status).toBe('ready')
        expect(hook.result.current.ready!.document.numPages).toBe(1)
        expect(hook.result.current.ready!.retainedUnitIds).toEqual(['a'])
        expect(hook.result.current.layoutFailures.a).toMatchObject({
          code: 'unsupported-layout',
          pageNumbers: [1]
        })
        expect(hook.result.current.unfilledUnitIds).toEqual(['a'])
      } else {
        expect(hook.result.current.state.status).toBe('ready')
        expect(hook.result.current.ready!.document.numPages).toBeGreaterThan(1)
        expect(hook.result.current.unfilledUnitIds).toEqual([])
        expect(hook.result.current.ready!.unitFragments?.a.length).toBeGreaterThan(1)
      }
      expect(generatePdf).toHaveBeenCalledTimes(1)
      const previous = hook.result.current.ready
      act(() => hook.result.current.refresh())
      expect(hook.result.current.ready).toBe(previous)
      await waitFor(() => expect(generatePdf).toHaveBeenCalledTimes(2), { timeout: 15000 })
      await waitFor(
        () => expect(hook.result.current.state.status).toBe(corrupted ? 'error' : 'ready'),
        {
          timeout: 15000
        }
      )
      expect(generatePdf.mock.calls[1][0].units).toEqual(generatePdf.mock.calls[0][0].units)
      if (!corrupted) expect(hook.result.current.ready!.document).not.toBe(previous!.document)
    } finally {
      hook.unmount()
      await originalTask.destroy()
    }
  },
  20000
)

it.each(['rotated-page', 'tilted-text', 'historical-source'])(
  'retains unsafe original content and records fallback without replacing accepted translations: %s',
  async (kind) => {
    vi.stubGlobal('Uint8Array', Object.getPrototypeOf(Buffer.prototype).constructor)
    const pdf = await PDFDocument.create()
    const font = await pdf.embedFont(StandardFonts.Helvetica)
    const page = pdf.addPage([400, 500])
    page.drawText('Original.', { font, x: 40, y: 440, size: 12 })
    if (kind === 'rotated-page') page.setRotation(degrees(90))
    else
      page.drawText('IMPORTANT EXCLUDED EVIDENCE', {
        font,
        x: 50,
        // This ink intersects the accepted body fragment. An isolated tilted
        // label can now remain in a safe original crop instead of retaining the page.
        y: 360,
        size: 12,
        rotate: degrees(30)
      })
    const originalTask = getDocument({ data: await pdf.save() })
    const original = await originalTask.promise
    const source = createPdfTranslationSource({
      resourceRequestKey: 'unsafe-reflow',
      fingerprint: original.fingerprints[0]!,
      pages: [
        { width: kind === 'rotated-page' ? 500 : 400, height: kind === 'rotated-page' ? 400 : 500 }
      ],
      units: [
        {
          id: 'a',
          source: 'Original.',
          fragments: [
            { pageNumber: 1, rect: { x: 0.1, y: 0.08, width: 0.8, height: 0.05 }, items: [] }
          ]
        }
      ]
    })
    if (kind !== 'historical-source') {
      const extraction = await extractPdfTranslationSource({
        document: original,
        resourceRequestKey: 'unsafe-reflow',
        signal: new AbortController().signal
      })
      if (kind === 'tilted-text')
        expect(extraction.source.units).toContainEqual(
          expect.objectContaining({ source: 'IMPORTANT EXCLUDED EVIDENCE', sourceOnly: true })
        )
      rememberPdfTranslationExtraction({ source, coverage: extraction.coverage })
    }
    const writer = new PdfTranslationWriter(() =>
      resolve('packages/pdf-translation/resources/worker.mjs')
    )
    const generatePdf = vi.fn(async (request) =>
      writer.generateDetailed(
        { ...request, data: new Uint8Array(request.data) },
        {
          leaseId: 'unsafe-reflow',
          generation: 1,
          signal: new AbortController().signal,
          isCurrent: () => true
        }
      )
    )
    const recordLayout = vi.fn(async () => {})
    vi.stubGlobal('api', {
      pdfTranslation: { generatePdf, recordLayout, cancelPdf: vi.fn(async () => {}) }
    })
    const results = {
      source,
      checkpoint: { key: 'edition', source: 'attachment' },
      units: [{ id: 'a', translationSource: 'Original.', translation: 'Translated body.' }]
    }
    const hook = renderHook(() =>
      usePdfTranslationDocument(original, results, undefined, 'unsafe-reflow', undefined, 'reflow')
    )
    try {
      await waitFor(() => expect(hook.result.current.state.status).toBe('ready'), {
        timeout: 15000
      })
      expect(hook.result.current.ready!.originalPageNumbers).toEqual([1])
      expect(hook.result.current.unfilledUnitIds).toEqual(['a'])
      expect(hook.result.current.layoutFailures.a).toEqual({
        code: 'unsupported-layout',
        phase: 'planning',
        pageNumbers: [1],
        fragmentCount: 1
      })
      const outputPage = await hook.result.current.ready!.document.getPage(1)
      const text = (await outputPage.getTextContent()).items
        .map((i) => ('str' in i ? i.str : ''))
        .join('')
      expect(text).toContain('Original.')
      if (kind !== 'rotated-page') expect(text).toContain('IMPORTANT EXCLUDED EVIDENCE')
      expect(text).not.toContain('Translated body.')
      expect(recordLayout).toHaveBeenCalledWith(
        expect.objectContaining({
          units: [
            {
              sourceIndex: 0,
              source: 'Original.',
              translation: 'Translated body.',
              failure: hook.result.current.layoutFailures.a
            }
          ]
        })
      )
      expect(results.units[0].translation).toBe('Translated body.')
    } finally {
      hook.unmount()
      await originalTask.destroy()
    }
  },
  20000
)
