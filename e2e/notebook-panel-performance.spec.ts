import { createHash } from 'node:crypto'
import { expect } from '@playwright/test'
import { join } from 'node:path'
import { readFile, rm, stat, writeFile } from 'node:fs/promises'
import type { Locator, Page } from 'playwright'
import { getNotebookSessionRoot } from '../src/main/notebook/repository'
import { test } from './fixtures/electron-app'
import { openRecentSession } from './certification/helpers'
import {
  NOTEBOOK_WARM_PROMPT,
  geometry,
  openHistory,
  prepareHistory,
  type ViewportSample
} from './fixtures/notebook-history'
import {
  measureClickToVisible,
  measureInputPresentation,
  startSessionUiProbe,
  stopSessionUiProbe,
  type SessionUiProbeResult
} from './fixtures/session-ui-performance'

// Measurement only. Correctness of the run list lives in notebook-run-list.spec.ts and unit tests.
test.use({ windowMode: 'normal', trace: 'off', video: 'off' })
test.skip(!process.env.OPEN_SCIENCE_NOTEBOOK_PANEL_BENCH, 'Opt-in foreground Electron benchmark')

async function scrollSample(
  page: Page,
  viewport: Locator,
  sessionId: string,
  label: string
): Promise<{ before: ViewportSample; after: ViewportSample; probe: SessionUiProbeResult }> {
  await viewport.hover()
  const before = await geometry(viewport)
  await startSessionUiProbe(page, { sessionId, label })
  for (let i = 0; i < 24; i++) {
    await page.mouse.wheel(0, -140)
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    )
  }
  const probe = await stopSessionUiProbe(page)
  expect(probe.invalidReasons).toEqual([])
  const after = await geometry(viewport)
  expect(after.top).toBeLessThan(before.top)
  return { before, after, probe }
}

test('measures the live Notebook panel as persisted history grows', async ({ app }, testInfo) => {
  test.setTimeout(600_000)
  test.skip(process.env.OPEN_SCIENCE_NOTEBOOK_PANEL_BENCH === 'open-scan')
  const { page, sessionId, projectId, singleOutputBytes } = await prepareHistory(
    app,
    1000,
    'scalar'
  )
  const viewport = page.getByTestId('notebook-cells')
  await viewport.page().evaluate(() => {
    const sample = (): void => {
      const count = document.querySelectorAll('[data-testid="notebook-cells"] .cm-editor').length
      Reflect.set(
        window,
        '__peakNotebookViews',
        Math.max(count, Reflect.get(window, '__peakNotebookViews') ?? 0)
      )
    }
    new MutationObserver(sample).observe(document.body, { childList: true, subtree: true })
  })
  const open = await openHistory(page)
  const input = page.getByTestId('kernel-terminal-input')
  await expect(input).toBeEditable()
  const initial = await geometry(viewport)
  await testInfo.attach('initial-viewport', {
    body: JSON.stringify(initial),
    contentType: 'application/json'
  })
  const shortInput = await measureInputPresentation(page, input, 'value = 1234567890 + 42')
  await input.fill('')
  const shortScroll = await scrollSample(page, viewport, sessionId, 'initial-page')
  const earlier = viewport.getByRole('button', { name: 'Load earlier runs', exact: true })
  const pages = []
  while (await earlier.count()) {
    expect(pages.length).toBeLessThan(12)
    await earlier.scrollIntoViewIfNeeded()
    await expect.poll(async () => (await geometry(viewport)).anchor).toBeTruthy()
    const before = await geometry(viewport)
    expect(before.anchor).toBeTruthy()
    const anchor = viewport.locator('[data-run-id="' + before.anchor + '"]')
    // Measure from actual user input to the old row receiving its new index plus two
    // animation frames. Playwright's assertion polling is outside the clock.
    await earlier.evaluate((button, id) => {
      const container = button.closest('[data-testid="notebook-cells"]')!
      const index = (): string | undefined =>
        container.querySelector<HTMLElement>('[data-run-id="' + id + '"]')?.dataset.index
      const initial = index()
      if (!initial) throw new Error('Missing prepend anchor row')
      Reflect.deleteProperty(window, '__notebookPrependMs')
      button.addEventListener(
        'click',
        (event) => {
          const observer = new MutationObserver(() => {
            const current = index()
            if (!current || current === initial) return
            observer.disconnect()
            requestAnimationFrame(() =>
              requestAnimationFrame(() =>
                Reflect.set(window, '__notebookPrependMs', performance.now() - event.timeStamp)
              )
            )
          })
          observer.observe(container, { subtree: true, childList: true, attributes: true })
        },
        { once: true, capture: true }
      )
    }, before.anchor!)
    await earlier.click()
    await page.waitForFunction(() => typeof Reflect.get(window, '__notebookPrependMs') === 'number')
    const elapsed = await page.evaluate(() => Reflect.get(window, '__notebookPrependMs') as number)
    const after = await geometry(viewport)
    const anchorOffset = await anchor.evaluate(
      (row) =>
        row.getBoundingClientRect().top -
        row.closest('[data-testid="notebook-cells"]')!.getBoundingClientRect().top
    )
    pages.push({ before, after, elapsed, anchorDrift: anchorOffset - before.offset! })
  }

  await viewport.hover()
  await page.mouse.wheel(0, 1_000_000)
  await expect
    .poll(async () => {
      const view = await geometry(viewport)
      return !!view.anchor && view.remaining <= 2
    })
    .toBe(true)
  const full = await geometry(viewport)
  const longInput = await measureInputPresentation(page, input, 'value = 1234567890 + 42')
  await input.fill('')
  const longScroll = await scrollSample(page, viewport, sessionId, 'all-pages')
  const singleOpen = await measureClickToVisible(
    page,
    page.getByTestId('env-option-large-output-control'),
    {
      selector: '[data-run-id="single-large"] [data-testid="notebook-text-output"]'
    }
  )
  const large = await geometry(viewport)
  const dataRoot = await page.evaluate(async () => (await window.api.storage.getInfo()).dataRoot)
  const analysisCache = join(
    getNotebookSessionRoot(dataRoot, projectId, sessionId),
    'cache',
    'dependency-analysis.json'
  )
  const evidence = {
    peakViews: await page.evaluate(() => Reflect.get(window, '__peakNotebookViews')),
    analysisCacheBytes: (await stat(analysisCache)).size,
    open,
    initial,
    shortInput,
    shortScroll,
    pages,
    full,
    longInput,
    longScroll,
    large,
    singleOpen,
    fixture: {
      mainRuns: 1000,
      singleOutputBytes,
      zoom: 1,
      window: await page.evaluate(() => ({
        width: innerWidth,
        height: innerHeight,
        dpr: devicePixelRatio,
        userAgent: navigator.userAgent
      }))
    }
  }
  await writeFile(testInfo.outputPath('notebook-baseline.json'), JSON.stringify(evidence, null, 2))
  expect(pages.length).toBeGreaterThan(0)
})

test.describe('Notebook opening performance', () => {
  test.skip(
    process.env.OPEN_SCIENCE_NOTEBOOK_PANEL_BENCH !== 'open-scan',
    'Opt-in cold and warm opening matrix'
  )
  for (const [size, kind] of [
    [100, 'scalar'],
    [1000, 'scalar'],
    [3000, 'scalar'],
    [1000, 'science']
  ] as const) {
    test('opens cold and warm history for ' + size + ' ' + kind, async ({ app }, testInfo) => {
      test.setTimeout(600_000)
      const { page, projectId, sessionId, sample } = await prepareHistory(app, size, kind)
      const dataRoot = await page.evaluate(
        async () => (await window.api.storage.getInfo()).dataRoot
      )
      const path = join(
        getNotebookSessionRoot(dataRoot, projectId, sessionId),
        'cache',
        'dependency-analysis.json'
      )
      const readCache = async (): Promise<Record<string, unknown>> => {
        try {
          return JSON.parse(await readFile(path, 'utf8')).runs
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
          throw error
        }
      }
      const fixtureCount = (records: Record<string, unknown>): number =>
        Object.keys(records).filter((key) => key.startsWith('baseline-')).length
      // A completed execution may still be analyzing history. Stop the isolated app first
      // so that only the measured opening can rebuild this fixture's derived cache.
      for (let round = 1; round <= 3; round++) {
        await app.close()
        await rm(path, { force: true })
        const fresh = await app.restart()
        await openRecentSession(fresh, NOTEBOOK_WARM_PROMPT)
        await app.setMainWindowSizeAndViewport(1440, 900)
        await app.setMainWindowZoomFactor(1)
        await fresh.bringToFront()
        expect(fixtureCount(await readCache())).toBe(0)
        const cold = await openHistory(fresh)
        const records = await readCache()
        expect(fixtureCount(records)).toBe(sample.length)
        // The digest compares the entire per-run analysis record across builds.
        const hash = createHash('sha256')
        for (const run of sample) hash.update(JSON.stringify(records[run.runId]))
        const close = fresh.getByRole('button', { name: 'Close preview of Notebook', exact: true })
        await close.click()
        await expect(fresh.getByTestId('notebook-cells')).toHaveCount(0)
        const warm = await openHistory(fresh)
        await close.click()
        await expect(fresh.getByTestId('notebook-cells')).toHaveCount(0)
        await writeFile(
          testInfo.outputPath('open-' + round + '.json'),
          JSON.stringify({
            size,
            kind,
            round,
            cold: cold.clickToPresentationOpportunityMs,
            warm: warm.clickToPresentationOpportunityMs,
            digest: hash.digest('hex')
          })
        )
      }
    })
  }
})
