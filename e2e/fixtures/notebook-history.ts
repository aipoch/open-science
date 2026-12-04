import { expect } from '@playwright/test'
import { dirname } from 'node:path'
import { readFile, realpath } from 'node:fs/promises'
import type { Locator, Page } from 'playwright'
import type { NotebookRunRecord } from '../../src/shared/notebook'
import type { ElectronApp } from './electron-app'
import { createProject, openRecentSession, sendPrompt } from '../certification/helpers'
import { measureClickToVisible, type SessionUiOpenTiming } from './session-ui-performance'

// Loose ceiling for a virtualized Notebook at 1440×900: visible rows, overscan on both sides
// and pinned focus/selection rows. A full 1000-run history mounts every row.
export const MAX_MOUNTED_RUNS = 32

export const NOTEBOOK_WARM_PROMPT = 'Warm the Notebook benchmark kernel.'

const fixtureRun = (i: number, environment: string | undefined, png: string): NotebookRunRecord => {
  const mixed = i < 900
  const lines = mixed && i % 20 === 0 ? 28 : 2
  const stdout = mixed && i % 10 === 0 ? 'observation\n'.repeat(80) : '42\n'
  return {
    runId: 'baseline-' + i,
    cellId: 'cell-' + i,
    source: 'user',
    kernelKind: 'python',
    environment,
    startedAt: i + 1,
    endedAt: i + 1,
    status: 'completed',
    script: Array.from({ length: lines }, (_, n) => 'value_' + n + ' = ' + (i + n)).join('\n'),
    text: { stdout, stderr: '', traceback: '', plain: [] },
    outputs:
      mixed && i % 25 === 0
        ? [
            { type: 'stream', name: 'stdout', text: stdout },
            { type: 'display', data: { 'image/png': png } }
          ]
        : [],
    workingFiles: [],
    artifacts: []
  }
}

export type ViewportSample = {
  mounted: number
  descendants: number
  top: number
  height: number
  width: number
  remaining: number
  anchor?: string
  anchorIndex?: number
  offset?: number
}

export async function geometry(viewport: Locator): Promise<ViewportSample> {
  return viewport.evaluate((element) => {
    const bounds = element.getBoundingClientRect()
    const rows = [...element.querySelectorAll<HTMLElement>('[data-run-id]')]
    const anchor = rows.find((row) => {
      const rect = row.getBoundingClientRect()
      return rect.bottom > bounds.top && rect.top < bounds.bottom
    })
    return {
      mounted: rows.length,
      descendants: element.querySelectorAll('*').length,
      top: element.scrollTop,
      height: element.clientHeight,
      width: element.clientWidth,
      remaining: element.scrollHeight - element.clientHeight - element.scrollTop,
      anchor: anchor?.dataset.runId,
      anchorIndex: anchor ? Number(anchor.dataset.index) : undefined,
      offset: anchor && anchor.getBoundingClientRect().top - bounds.top
    }
  })
}

export type NotebookHistory = {
  page: Page
  sessionId: string
  environment?: string
  projectId: string
  sample: NotebookRunRecord[]
  singleOutputBytes: number
}

// Persists `size` runs (plus one giant-output run in its own environment) behind a live kernel.
// Needs OPEN_SCIENCE_TEST_PYTHON pointing at a Python with ipykernel.
export const prepareHistory = async (
  app: ElectronApp,
  size: number,
  kind: 'scalar' | 'science'
): Promise<NotebookHistory> => {
  const interpreter = process.env.OPEN_SCIENCE_TEST_PYTHON
  if (!interpreter) throw new Error('Set OPEN_SCIENCE_TEST_PYTHON to a Python with ipykernel.')
  const python = await realpath(interpreter)
  const png = (await readFile('e2e/fixtures/sanitized-performance.png')).toString('base64')
  await app.completeOnboarding()
  let page = await app.configureFakeAgent()
  await page.evaluate(async (path) => {
    await window.api.runtime.registerInterpreter('python', path)
    await window.api.runtime.setEnvironmentEnabled('python', path, true)
    await window.api.settings.setDefaultPermissionProfile({ profile: 'auto' })
  }, python)
  await page.reload({ waitUntil: 'domcontentloaded' })
  const projectId = await createProject(page, 'Notebook panel performance')
  await page.evaluate(
    ({ projectId, path }) => window.api.localFs.grantRoot({ projectId, path, access: 'ro' }),
    { projectId, path: dirname(dirname(python)) }
  )
  await sendPrompt(page, NOTEBOOK_WARM_PROMPT, 'Notebook benchmark kernel ready.', 120_000)
  const session = await page.evaluate(async (projectId) => {
    const session = (await window.api.sessions.loadAll()).sessions.find(
      (s) => s.projectId === projectId
    )
    if (!session) throw new Error('Benchmark session missing')
    return session
  }, projectId)
  const kernel = (await app.readNotebookFixtureRuns(projectId, session.id)).find(
    (run) => run.kernelKind === 'python'
  )
  expect(kernel?.status).toBe('completed')
  const sample = Array.from({ length: size - 2 }, (_, i) => {
    const run = fixtureRun(i, kernel?.environment, png)
    if (kind === 'science') {
      run.kernelEpochId = 'phase3-science'
      run.script = [
        'import pandas as pd',
        "frame = pd.DataFrame({'value': [1, 2]})",
        "values = frame['value']",
        'total = values.sum()'
      ][i % 4]
    }
    return run
  })
  const giant = fixtureRun(1, 'large-output-control', png)
  giant.runId = 'single-large'
  giant.cellId = 'cell-large'
  giant.text.stdout = 'single-large-output\n'.repeat(8192)
  page = await app.restartWithSessionFixture(session, [...sample, giant])
  await openRecentSession(page, NOTEBOOK_WARM_PROMPT)
  await sendPrompt(page, NOTEBOOK_WARM_PROMPT, 'Notebook benchmark kernel ready.', 120_000)
  await app.setMainWindowSizeAndViewport(1440, 900)
  await app.setMainWindowZoomFactor(1)
  await page.bringToFront()
  return {
    page,
    sessionId: session.id,
    environment: kernel?.environment,
    projectId,
    singleOutputBytes: Buffer.byteLength(giant.text.stdout),
    sample
  }
}

export const openHistory = (page: Page): Promise<SessionUiOpenTiming> =>
  measureClickToVisible(page, page.getByRole('button', { name: 'Open notebook', exact: true }), {
    selector: '[data-testid="notebook-cells"] [data-run-id]',
    timeoutMs: 120_000
  })
