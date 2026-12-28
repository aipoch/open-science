import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { PdfTranslationResults, PdfTranslationFragment } from '@aipoch/pdf-translation/reader'
import {
  pdfReflowContentKinds,
  withoutListingEcho,
  preservePdfFigureSources,
  applyPdfContentFirstPolicy,
  isPdfTranslationResultExtension,
  getPdfTranslationLayoutSnapshot,
  extractPdfTranslationSource
} from '@aipoch/pdf-translation/reader'
import {
  pdfGenerationFailure,
  type PdfTranslationLayoutFailure
} from '@aipoch/pdf-translation/contracts'
import { pdfTranslationCheckpointRequestSchema } from '../../../../../../shared/pdf-translation'
import { pdfjsLib } from '../pdfjs'
import type { PdfTranslationDocumentState } from './pdf-translation-document-state'
import { includeJoinedPdfPages } from './pdf-translation-page-groups'
import {
  preparePdfTranslationStructure,
  type PdfTranslationStructureContext
} from './pdf-translation-structure'

const textKey = (text: string): string => text.normalize('NFC').replace(/\s/gu, '')
const sourceKey = (text: string): string =>
  text
    .normalize('NFC')
    .replace(/\u00ad/gu, '')
    .replace(/(\p{L})[-‐][\t ]*[\r\n]+\s*(?=\p{Ll})/gu, '$1')
    .replace(/\s/gu, '')

/** Owns content-first output independently of the fixed-layout PDF validator/cache. */
export function usePdfReflowDocument(
  original: PDFDocumentProxy | null,
  latestResults: PdfTranslationResults | undefined,
  resourceRequestKey: string,
  enabled: boolean,
  beforeReady?: () => void,
  translating = false,
  structureContext?: PdfTranslationStructureContext
): {
  state: PdfTranslationDocumentState
  ready: Extract<PdfTranslationDocumentState, { status: 'ready' }> | undefined
  updateAvailable: boolean
  isCurrent: boolean
  unchangedLayoutUnitIds: readonly string[]
  unfilledUnitIds: readonly string[]
  layoutFailures: Readonly<Record<string, PdfTranslationLayoutFailure>>
  refresh: (unitId?: string) => void
  retry: () => void
  registerDisposer: (dispose: () => void) => () => void
} {
  const [revision, setRevision] = useState(0)
  type Snapshot = {
    original: PDFDocumentProxy
    results: PdfTranslationResults
    structureContext?: PdfTranslationStructureContext
  }
  const [recovery, setRecovery] = useState<Snapshot & { revision: number; pages: Set<number> }>()
  const [selection, setSelection] = useState<Snapshot>()
  const [displayed, setDisplayed] = useState<
    Snapshot & {
      state: Extract<PdfTranslationDocumentState, { status: 'ready' }>
      failures: Record<string, PdfTranslationLayoutFailure>
      sourceIds: Map<string, string>
      preservedSourceIds: Set<string>
    }
  >()
  const [stored, setStored] = useState<{
    original: PDFDocumentProxy
    results: PdfTranslationResults
    structureContext?: PdfTranslationStructureContext
    state: PdfTranslationDocumentState
    failures: Record<string, PdfTranslationLayoutFailure>
  }>()
  const live = useRef<{ release: () => void } | undefined>(undefined)
  const disposers = useRef(new Set<() => void>())
  const registerDisposer = useCallback((dispose: () => void) => {
    disposers.current.add(dispose)
    return () => {
      disposers.current.delete(dispose)
    }
  }, [])
  const admitted = Boolean(
    enabled &&
    original &&
    latestResults &&
    (latestResults.units.length || latestResults.failedUnitIds?.length) &&
    latestResults.source.resourceRequestKey === resourceRequestKey &&
    latestResults.source.fingerprint === original.fingerprints[0]
  )
  const sameContext = (snapshot: Snapshot | undefined): boolean =>
    Boolean(
      admitted &&
      snapshot?.original === original &&
      snapshot.structureContext === structureContext &&
      latestResults &&
      snapshot.results.source === latestResults.source &&
      snapshot.results.checkpoint?.key === latestResults.checkpoint?.key
    )
  // Pin a generation snapshot. Progress only marks the preview as out of date;
  // completion or an explicit refresh selects the newest accepted paragraphs.
  const results = sameContext(selection) ? selection?.results : undefined
  if (admitted && original && latestResults && !translating && results !== latestResults)
    setSelection({ original, results: latestResults, structureContext })
  else if (!admitted && selection) setSelection(undefined)
  const canDisplay =
    sameContext(displayed) &&
    Boolean(
      displayed &&
      latestResults &&
      isPdfTranslationResultExtension(displayed.results, latestResults, true)
    )
  useEffect(() => () => live.current?.release(), [])
  useEffect(() => {
    if (!admitted || !original || !results) return
    const api = window.api?.pdfTranslation
    if (!api?.generatePdf) return
    let cancelled = false,
      released = false
    let task: ReturnType<typeof pdfjsLib.getDocument> | undefined
    let validating = false
    const id = crypto.randomUUID()
    const controller = new AbortController()
    const failures: Record<string, PdfTranslationLayoutFailure> = {}
    const publish = (state: PdfTranslationDocumentState): void => {
      if (!cancelled)
        setStored({ original, results, structureContext, state, failures: { ...failures } })
    }
    const release = (): void => {
      if (released) return
      released = true
      if (live.current?.release === release) {
        for (const dispose of disposers.current) {
          try {
            dispose()
          } catch {
            /* release remaining pages */
          }
        }
        disposers.current.clear()
        live.current = undefined
      }
      void task?.destroy().catch(() => undefined)
    }
    publish({ status: 'loading', phase: 'generating' })
    const timer = window.setTimeout(() => {
      void (async () => {
        const units = results.source.units
        const accepted = new Map(results.units.map((u) => [u.id, u]))
        const acceptedBySource = new Map<string, (typeof results.units)[number][]>()
        const currentCounts = new Map<string, number>()
        const currentIds = new Set(units.map((u) => u.id))
        for (const unit of units) {
          const key = sourceKey(unit.source)
          currentCounts.set(key, (currentCounts.get(key) ?? 0) + 1)
        }
        for (const result of results.units) {
          const key = sourceKey(result.translationSource)
          const matches = acceptedBySource.get(key)
          if (matches) matches.push(result)
          else acceptedBySource.set(key, [result])
        }
        // Structure-aware extraction may rebuild a source unit with a new ID while
        // preserving its text. Reuse an accepted translation only for a unique
        // source-text match; duplicate prose remains conservative and is not guessed.
        for (const unit of units) {
          if (accepted.has(unit.id)) continue
          const key = sourceKey(unit.source),
            matches = acceptedBySource.get(key)
          if (
            currentCounts.get(key) === 1 &&
            matches?.length === 1 &&
            !currentIds.has(matches[0].id)
          )
            accepted.set(unit.id, matches[0])
        }
        const coverage =
          getPdfTranslationLayoutSnapshot(results.source)?.coverage ??
          (
            await extractPdfTranslationSource({
              document: original,
              resourceRequestKey,
              signal: controller.signal
            })
          ).coverage
        const retainedPages = new Set(
          coverage.exclusions
            .filter((entry) => entry.reason === 'unsupported-orientation')
            .flatMap((entry) => entry.items.map((item) => item.pageNumber))
        )
        const recoveryPages =
          recovery?.original === original &&
          recovery.results === results &&
          recovery.structureContext === structureContext &&
          recovery.revision === revision
            ? recovery.pages
            : undefined
        for (const page of recoveryPages ?? []) retainedPages.add(page)
        includeJoinedPdfPages(retainedPages, units)
        // Verified native ownership can suppress historical table/figure label
        // translations without rewriting the edition's source IDs or saved text.
        const structure = await preparePdfTranslationStructure({
          document: original,
          nativeDocumentFactory: pdfjsLib.getDocument,
          extraction: { source: results.source, coverage },
          context: structureContext,
          preserveUnitIdentity: true,
          signal: controller.signal
        })
        if (cancelled) return
        for (const page of structure.retainedSourcePageNumbers ?? []) retainedPages.add(page)
        includeJoinedPdfPages(retainedPages, units)
        const structureRetained = new Set(structure.retainedUnitIds)
        const echoes = new Map<string, string>()
        // Geometric guesses remain advisory: only the verified IDs above can
        // override an accepted translation. Uncertain prose must still be emitted.
        const protectedSource = applyPdfContentFirstPolicy(
          (
            await preservePdfFigureSources({
              document: original,
              extraction: structure.extraction,
              operators: pdfjsLib.OPS,
              onReflowFigure: (ids) => ids.forEach((id) => structureRetained.add(id)),
              onListingEcho: (id, echo) => echoes.set(id, echo),
              signal: controller.signal
            })
          ).source
        )
        if (cancelled) return
        const kinds = pdfReflowContentKinds(protectedSource)
        const requestUnits = protectedSource.units.map((u) => {
          const result = accepted.get(u.id)
          // Recomputed visual ownership must not discard an already accepted translation,
          // including historical code, references or labels newly classified as source-only.
          const translation =
            !structureRetained.has(u.id) &&
            result &&
            sourceKey(result.translationSource) === sourceKey(u.source) &&
            result.translation.trim()
              ? withoutListingEcho(result.translation, echoes.get(u.id))
              : u.source
          const retain = u.fragments.some((fragment) => retainedPages.has(fragment.pageNumber))
          if (retain && translation !== u.source) {
            const recovered = u.fragments.some((f) => recoveryPages?.has(f.pageNumber))
            failures[u.id] = {
              code: recovered ? 'validation-failed' : 'unsupported-layout',
              phase: recovered ? 'verification' : 'planning',
              pageNumbers: [...new Set(u.fragments.map((fragment) => fragment.pageNumber))],
              fragmentCount: u.fragments.length
            }
          }
          return {
            source: u.source,
            kind: kinds.get(u.id),
            fragments: u.fragments,
            translation: retain ? u.source : translation
          }
        })
        if (import.meta.env.DEV)
          console.info('[pdf-translation:reflow] request', {
            sourceUnitCount: units.length,
            acceptedTranslationCount: units.filter((unit) => accepted.has(unit.id)).length,
            translatedRequestCount: requestUnits.filter((unit) => unit.translation !== unit.source)
              .length,
            retainedPageCount: retainedPages.size,
            structureRetainedUnitCount: structureRetained.size
          })
        const data = await original.getData()
        if (cancelled) return
        const output = await api.generatePdf({
          id,
          layout: 'reflow',
          allowLinkOmission: true,
          navigationPolicy: 'content-first-best-effort',
          originalRegions: protectedSource.originalRegions,
          data,
          pages: results.source.pages,
          units: requestUnits
        })
        if (cancelled) return
        if (!output || output instanceof Uint8Array || !output.reflow)
          throw new Error('Missing PDF reflow layout')
        if (import.meta.env.DEV)
          console.info('[pdf-translation:reflow] output', {
            pageCount: output.reflow.sourcePageNumbers.length,
            originalPageCount: output.reflow.originalPageNumbers?.length ?? 0,
            placementCount: output.reflow.units.length,
            layoutFailureCount: output.layoutFailures.length
          })
        validating = true
        publish({ status: 'loading', phase: 'validating' })
        task = pdfjsLib.getDocument({ data: output.data.slice() })
        const document = await task.promise
        if (cancelled) return
        if (document.numPages !== output.reflow.sourcePageNumbers.length)
          throw new Error('Invalid reflow page mapping')
        const placements = new Map(output.reflow.units.map((u) => [u.unitIndex, u.fragments]))
        if (placements.size !== output.reflow.units.length)
          throw new Error('Duplicate reflow units')
        const retained = new Set([
          ...Object.keys(failures),
          ...[...structureRetained].filter((id) => accepted.has(id))
        ])
        for (const { unitIndex, ...failure } of output.layoutFailures) {
          if (!units[unitIndex]) throw new Error('Invalid reflow failure')
          if (accepted.has(units[unitIndex].id)) {
            retained.add(units[unitIndex].id)
            failures[units[unitIndex].id] = failure
          }
        }
        const pages: { width: number; height: number; rotation: number }[] = []
        const pageText = new Map<
          number,
          { str: string; transform: number[]; width: number; height: number }[]
        >()
        for (let number = 1; number <= document.numPages; number++) {
          if (cancelled) return
          const page = await document.getPage(number)
          try {
            const viewport = page.getViewport({ scale: 1 })
            pages.push({
              width: viewport.width,
              height: viewport.height,
              rotation: viewport.rotation
            })
            const text = await page.getTextContent()
            pageText.set(
              number,
              text.items.flatMap((item) => ('str' in item ? [item] : []))
            )
          } finally {
            page.cleanup()
          }
        }
        const unitFragments: Record<string, readonly PdfTranslationFragment[]> = {}
        const invalidPages = new Set<number>()
        let validationDetail: string | undefined
        const rejectUnit = (index: number, detail: string): void => {
          validationDetail ??= detail
          for (const fragment of units[index].fragments) invalidPages.add(fragment.pageNumber)
        }
        for (const [index, fragments] of placements) {
          const unit = units[index]
          if (!unit) throw new Error('Unknown reflow unit')
          unitFragments[unit.id] = fragments.map((f) => ({
            pageNumber: f.pageNumber,
            rect: f.rect,
            items: []
          }))
          if (retained.has(unit.id)) continue
          if (!fragments.some((fragment) => fragment.text)) {
            if (requestUnits[index].translation !== unit.source)
              rejectUnit(index, 'Reflow translation missing')
            continue
          }
          if (
            textKey(fragments.map((f) => f.text).join('')) !==
            textKey(requestUnits[index].translation)
          )
            rejectUnit(index, 'Reflow translation incomplete')
          for (const fragment of fragments) {
            const geometry = pages[fragment.pageNumber - 1]
            if (!geometry) throw new Error('Invalid reflow placement')
            const target = fragment.rect
            const extracted = (pageText.get(fragment.pageNumber) ?? [])
              .filter((item) => {
                const x = (item.transform[4] + item.width / 2) / geometry.width
                const y = 1 - (item.transform[5] + item.height / 2) / geometry.height
                return (
                  x >= target.x - 0.001 &&
                  x <= target.x + target.width + 0.001 &&
                  y >= target.y - 0.001 &&
                  y <= target.y + target.height + 0.001
                )
              })
              .map((item) => item.str)
              .join('')
            if (textKey(extracted) !== textKey(fragment.text))
              rejectUnit(index, 'Reflow PDF text changed')
          }
        }
        for (const [index, unit] of units.entries()) {
          if (
            accepted.has(unit.id) &&
            requestUnits[index].translation !== unit.source &&
            !placements.has(index)
          )
            rejectUnit(index, 'Reflow translation missing')
        }
        if (cancelled) return
        if (validationDetail) {
          // Retry the snapshot once if a translated page can survive. A global
          // mapping error or a second failed verification never reaches display.
          includeJoinedPdfPages(invalidPages, units)
          if (
            !recoveryPages &&
            requestUnits.some(
              (u) =>
                u.translation !== u.source &&
                !u.fragments.some((f) => invalidPages.has(f.pageNumber))
            )
          ) {
            release()
            setRecovery({ original, results, structureContext, revision, pages: invalidPages })
            return
          }
          throw new Error(validationDetail)
        }
        if (retainedPages.size) {
          const copied = new Set(output.reflow.originalPageNumbers)
          for (const sourcePage of retainedPages) {
            const outputIndex = output.reflow.sourcePageNumbers.indexOf(sourcePage)
            if (!copied.has(outputIndex + 1)) throw new Error('Reflow original page missing')
            const page = await original.getPage(sourcePage)
            const viewport = page.getViewport({ scale: 1 })
            const targetPage = pages[outputIndex]
            if (
              viewport.width !== targetPage.width ||
              viewport.height !== targetPage.height ||
              viewport.rotation !== targetPage.rotation
            )
              throw new Error('Reflow original page geometry changed')
            const sourceText = await page.getTextContent()
            const items = sourceText.items.flatMap((item) => ('str' in item ? [item] : []))
            const target = pageText.get(outputIndex + 1)!
            if (
              items.length !== target.length ||
              items.some(
                (item, i) =>
                  item.str !== target[i].str ||
                  item.transform.some((v, j) => v !== target[i].transform[j])
              )
            )
              throw new Error('Reflow original page changed')
          }
        }
        if (cancelled) return
        const checkpoint = results.checkpoint
        // Only classify an intentional preservation once the writer has placed
        // the original content, and never mask a real layout failure.
        const preservedSourceIds = new Set(
          units.flatMap((unit, index) => {
            if (!structureRetained.has(unit.id) || failures[unit.id]) return []
            const fragments = placements.get(index)
            if (!fragments?.length || fragments.some((fragment) => !pages[fragment.pageNumber - 1]))
              return []
            return [unit.id]
          })
        )
        const sourceIds = new Map(
          units.flatMap((u) => {
            const match = accepted.get(u.id)
            return match ? [[match.id, u.id] as const] : []
          })
        )
        const sourceIndices = new Map(
          units.filter((u) => !u.sourceOnly).map((u, index) => [u.id, index])
        )
        if (checkpoint && results.units.length && api.recordLayout)
          void api
            .recordLayout({
              source: pdfTranslationCheckpointRequestSchema.parse(checkpoint.source),
              checkpointKey: checkpoint.key,
              generatedAt: Date.now(),
              units: results.units.flatMap((u) => {
                const id = sourceIds.get(u.id),
                  sourceIndex = id === undefined ? undefined : sourceIndices.get(id)
                return id === undefined || sourceIndex === undefined
                  ? []
                  : [
                      {
                        sourceIndex,
                        source: u.translationSource,
                        translation: u.translation,
                        ...(failures[id] ? { failure: failures[id] } : {})
                      }
                    ]
              })
            })
            .catch(() => console.warn('[pdf-translation] Could not save reflow layout diagnostics'))
        beforeReady?.()
        live.current?.release()
        live.current = { release }
        const ready: Extract<PdfTranslationDocumentState, { status: 'ready' }> = {
          status: 'ready',
          document,
          pages,
          retainedUnitIds: [...retained],
          navigationOmitted: Boolean(
            output.omittedLinks?.length || output.omittedNavigationTargets
          ),
          originalUnitCount:
            retained.size +
            (results.failedUnitIds?.length ?? 0) +
            protectedSource.units.filter(
              (unit, index) =>
                unit.figure &&
                requestUnits[index].translation === unit.source &&
                !retained.has(unit.id)
            ).length,
          sourcePageNumbers: output.reflow.sourcePageNumbers,
          sourcePages: output.reflow.sourcePages,
          originalPageNumbers: output.reflow.originalPageNumbers,
          unitFragments
        }
        setDisplayed({
          original,
          results,
          structureContext,
          state: ready,
          sourceIds,
          preservedSourceIds,
          failures: { ...failures }
        })
        publish(ready)
      })().catch((error) => {
        release()
        if (!cancelled)
          publish({
            status: 'error',
            failure: validating ? { code: 'validation-failed' } : pdfGenerationFailure(error),
            details: error instanceof Error ? error.message : undefined
          })
      })
    }, 500)
    return () => {
      cancelled = true
      controller.abort()
      window.clearTimeout(timer)
      void api.cancelPdf(id).catch(() => undefined)
      if (live.current?.release !== release) release()
    }
  }, [
    admitted,
    original,
    results,
    revision,
    recovery,
    beforeReady,
    resourceRequestKey,
    structureContext
  ])
  const current =
    admitted &&
    stored?.original === original &&
    stored.results === results &&
    stored.structureContext === structureContext
  if (!admitted && stored) setStored(undefined)
  useEffect(() => {
    if (!canDisplay) {
      live.current?.release()
    }
  }, [canDisplay])
  const state: PdfTranslationDocumentState = current ? stored.state : { status: 'idle' }
  const ready = canDisplay ? displayed?.state : undefined
  const refresh = useCallback(() => {
    if (!admitted || !original || !latestResults) return
    setSelection({ original, results: latestResults, structureContext })
    setRevision((value) => value + 1)
  }, [admitted, original, latestResults, structureContext])
  const unfilledUnitIds = useMemo(() => {
    const rendered = new Map((canDisplay ? displayed?.results.units : [])?.map((u) => [u.id, u]))
    const retained = new Set(ready?.retainedUnitIds)
    const unfilledUnitIds: string[] = []
    for (const unit of latestResults?.units ?? []) {
      const previous = rendered.get(unit.id)
      const id = displayed?.sourceIds.get(unit.id)
      if (
        id === undefined ||
        previous?.translation !== unit.translation ||
        previous?.translationSource !== unit.translationSource ||
        (retained.has(id) && !displayed?.preservedSourceIds.has(id))
      )
        unfilledUnitIds.push(unit.id)
    }
    return unfilledUnitIds
  }, [ready, latestResults, canDisplay, displayed])
  const isCurrent = Boolean(
    ready &&
    displayed &&
    latestResults &&
    displayed.results.units.length === latestResults.units.length &&
    isPdfTranslationResultExtension(displayed.results, latestResults) &&
    JSON.stringify(displayed.results.failedUnitIds ?? []) ===
      JSON.stringify(latestResults.failedUnitIds ?? [])
  )
  return {
    state,
    ready,
    updateAvailable: Boolean(admitted && latestResults && !isCurrent),
    isCurrent,
    unchangedLayoutUnitIds: [],
    unfilledUnitIds,
    layoutFailures: current ? stored.failures : {},
    refresh,
    retry: refresh,
    registerDisposer
  }
}
