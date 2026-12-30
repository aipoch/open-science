import { expect } from '@playwright/test'
import { test } from './fixtures/electron-app'
import {
  MAX_MOUNTED_RUNS,
  geometry,
  openHistory,
  prepareHistory,
  type ViewportSample
} from './fixtures/notebook-history'

test.use({ windowMode: 'normal', trace: 'off', video: 'off' })

// Behaviour of the virtualized Notebook run list that needs real layout: reading anchors across
// history pages and appends, window find over unmounted rows, and focus/selection pins.
test('keeps a long Notebook history bounded, anchored and interactive', async ({ app }) => {
  test.setTimeout(600_000)
  test.skip(
    !process.env.OPEN_SCIENCE_TEST_PYTHON,
    'Requires a Python with ipykernel via OPEN_SCIENCE_TEST_PYTHON'
  )
  const { page, environment } = await prepareHistory(app, 1000, 'scalar')
  const viewport = page.getByTestId('notebook-cells')
  const readers = viewport.locator('.source-editor .cm-editor')
  const rows = viewport.locator('[data-run-id]')
  const expectBounded = async (): Promise<void> => {
    const mounted = await rows.count()
    expect(mounted).toBeGreaterThan(0)
    expect(mounted).toBeLessThanOrEqual(MAX_MOUNTED_RUNS)
  }
  // Wheel scrolling animates; sample once the offset stops changing.
  const settled = async (): Promise<ViewportSample> => {
    let last = Number.NaN
    await expect
      .poll(async () => {
        const top = (await geometry(viewport)).top
        const still = top === last
        last = top
        return still
      })
      .toBe(true)
    return geometry(viewport)
  }
  await openHistory(page)
  await expect(readers.first()).toBeVisible()
  expect(await readers.count()).toBeLessThanOrEqual(MAX_MOUNTED_RUNS)
  const input = page.getByTestId('kernel-terminal-input')
  await expect(input).toBeEditable()
  await expectBounded()

  // Loading earlier runs inserts rows above the reader; the row they were reading must not move.
  const earlier = viewport.getByRole('button', { name: 'Load earlier runs', exact: true })
  let loadedPages = 0
  while (await earlier.count()) {
    expect(loadedPages++).toBeLessThan(12)
    await earlier.scrollIntoViewIfNeeded()
    await expect.poll(async () => (await geometry(viewport)).anchor).toBeTruthy()
    const before = await geometry(viewport)
    const anchor = viewport.locator('[data-run-id="' + before.anchor + '"]')
    await earlier.click()
    await expect
      .poll(() => anchor.getAttribute('data-index').then(Number))
      .toBeGreaterThan(before.anchorIndex!)
    await expect
      .poll(
        () =>
          anchor.evaluate(
            (row, offset) =>
              Math.abs(
                row.getBoundingClientRect().top -
                  row.closest('[data-testid="notebook-cells"]')!.getBoundingClientRect().top -
                  offset
              ),
            before.offset!
          ),
        { message: 'Prepend before ' + before.anchor }
      )
      .toBeLessThanOrEqual(2)
    await expectBounded()
  }

  // Appending a run while reading older history keeps the reading position.
  await viewport.hover()
  await page.mouse.wheel(0, 1_000_000)
  await expect.poll(async () => (await geometry(viewport)).remaining).toBeLessThanOrEqual(2)
  await expectBounded()
  await page.mouse.wheel(0, -3000)
  await expect
    .poll(async () => {
      const view = await geometry(viewport)
      return view.remaining > view.height
    })
    .toBe(true)
  const beforeAppend = await settled()
  await input.fill('print("history-anchor-check")')
  await input.press('Enter')
  await expect(input).toHaveValue('')
  await expect(input).toBeEditable()
  const afterAppend = await geometry(viewport)
  expect(afterAppend.anchor).toBe(beforeAppend.anchor)
  expect(Math.abs(afterAppend.offset! - beforeAppend.offset!)).toBeLessThanOrEqual(2)

  // At the bottom, a new run is followed.
  await viewport.evaluate((element) => {
    element.scrollTop = element.scrollHeight
  })
  await input.fill('print("follow-tail-check")')
  await input.press('Enter')
  await expect(input).toHaveValue('')
  await expect(viewport.getByTestId('notebook-text-output').last()).toContainText(
    'follow-tail-check'
  )
  await expect.poll(async () => (await geometry(viewport)).remaining).toBeLessThanOrEqual(2)

  // A single huge output in its own environment stays collapsible.
  await page.getByTestId('env-option-large-output-control').click()
  const largeOutput = viewport
    .locator('[data-run-id="single-large"]')
    .getByTestId('notebook-text-output')
  await expect(largeOutput).toContainText('single-large-output')
  await expect(rows).toHaveCount(1)
  await largeOutput.locator('summary').click()
  await expect(largeOutput).not.toHaveAttribute('open')
  await largeOutput.locator('summary').click()
  await expect(largeOutput).toHaveAttribute('open', '')

  // Window find reaches unmounted rows, then the list returns to its bounded window.
  await page.getByTestId('env-option-' + environment).click()
  const match = viewport.locator('[data-run-id="baseline-701"]')
  const findMatch = async (): Promise<void> => {
    await app.pressMainWindowShortcut('F', [process.platform === 'darwin' ? 'meta' : 'control'])
    await expect.poll(() => app.findOverlayIsVisible()).toBe(true)
    await expect(readers).toHaveCount(0)
    const overlay = page
      .context()
      .pages()
      .find((p) => p.url().includes('/find-overlay/'))!
    await overlay.getByRole('textbox').fill('')
    await overlay.getByRole('textbox').fill('value_0 = 701')
    await expect(match).toBeInViewport()
    await overlay.getByRole('button', { name: 'Close find' }).click()
    await expect.poll(() => app.findOverlayIsVisible()).toBe(false)
    await expect.poll(() => rows.count()).toBeLessThanOrEqual(MAX_MOUNTED_RUNS)
    await expect(match).toBeInViewport()
  }
  await findMatch()

  // Disclosure state survives the row unmounting and mounting again.
  const details = match.getByTestId('notebook-text-output')
  await details.locator('summary').click()
  await expect(details).not.toHaveAttribute('open')
  const evidencePanel = match.getByTestId('notebook-run-evidence')
  await evidencePanel.locator('summary').click()
  await expect(evidencePanel).toHaveAttribute('open', '')

  // A focused row stays mounted (and focused) while scrolled far away.
  await details.locator('summary').focus()
  await app.setMainWindowSizeAndViewport(1280, 800)
  await viewport.hover()
  await page.mouse.wheel(0, 80000)
  await expect(match).not.toBeInViewport()
  await expect(match).toHaveCount(1)
  await expect(details.locator('summary')).toBeFocused()
  await input.focus()
  await expect(match).toHaveCount(0)
  await findMatch()
  await expect(details).not.toHaveAttribute('open')
  await expect(evidencePanel).toHaveAttribute('open', '')
  await details.locator('summary').click()
  await expect(details).toHaveAttribute('open', '')

  // A text selection keeps every row it spans mounted.
  const selected = await match.evaluate((row) => {
    const next = row.nextElementSibling!
    const range = document.createRange()
    range.setStartBefore(row.querySelector('summary')!)
    range.setEndBefore(next.querySelector('[data-testid="notebook-text-output"]')!)
    const selection = document.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    return selection.toString()
  })
  expect(selected.length).toBeGreaterThan(0)
  await viewport.hover()
  await page.mouse.wheel(0, 80000)
  await expect(match).not.toBeInViewport()
  await expect(match).toHaveCount(1)
  expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(selected)
})
