import { expect, test, type Locator } from '@playwright/test'
import { pageSource } from '../fixtures/source-editor'

async function rawCopy(body: Locator): Promise<string> {
  return body.evaluate((element) => {
    const clipboardData = new DataTransfer()
    element.dispatchEvent(
      new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true })
    )
    return clipboardData.getData('text/plain')
  })
}

test('isolates patch sides and hunks in both themes and copies only source', async ({ page }) => {
  await page.goto('/source-diff.html')
  const git = page.getByRole('textbox', { name: 'metrics.ts' })
  await expect(git).toHaveCount(0)
  await page.locator('summary').click()
  const keyword = git.locator('[data-diff-kind=added] .cm-source-token').first()
  await expect(keyword).toHaveText('const')
  const color = (token: Locator): Promise<string> =>
    token.evaluate((el) => getComputedStyle(el).color)
  const addedColor = await color(keyword)
  expect(await color(git.locator('[data-diff-kind=removed] .cm-source-token').first())).not.toBe(
    addedColor
  )
  expect(
    await color(
      git.locator('[data-diff-kind=removed][data-diff-line="30"] .cm-source-token').first()
    )
  ).toBe(addedColor)
  await expect(git.locator('[data-diff-omitted]')).toHaveCount(2)
  await expect(git.locator('[data-diff-newline-notice]')).toHaveText('No newline at end of file')
  await page.locator('main').screenshot({ path: test.info().outputPath('diff-light.png') })
  await page.locator('html').evaluate((el) => el.classList.add('dark'))
  await expect.poll(() => color(keyword)).not.toBe(addedColor)
  await page.locator('main').screenshot({ path: test.info().outputPath('diff-dark.png') })
  expect(await pageSource(git)).toBe(
    '/* obsolete\nconst count = values.length\nexport const size = count\nconst precision = 1\nconst precision = 2'
  )
  await page.locator('summary').click()
  await expect(git).toHaveCount(0)
})

test('tool edits preserve endings on copy and submit annotations with model offsets', async ({
  page
}) => {
  await page.goto('/source-diff.html')
  const tool = page.getByRole('textbox', { name: 'sampling.ts' })
  await expect(tool.locator('.cm-source-token').first()).toBeVisible()
  await tool.press('ControlOrMeta+a')
  expect(await rawCopy(tool)).toBe(
    'const rate = 10\nconst rate = 20\r\n\r\nexport const unit = "ms"\r\n'
  )
  await tool.press('ArrowRight')
  await tool.press('Shift+ArrowLeft')
  await tool.press('Shift+ArrowLeft')
  expect(await rawCopy(tool)).toBe('s"')
  await tool.locator('[data-diff-kind=added]').first().getByText('20', { exact: true }).dblclick()
  await page.getByRole('button', { name: 'Annotate', exact: true }).click()
  await page
    .locator('.annotation-popover')
    .getByRole('button', { name: 'Annotate', exact: true })
    .click()
  await expect(page.locator('output')).toHaveText(
    JSON.stringify({ quote: '20', position: { start: 29, end: 31 } })
  )
  await page.screenshot({ path: test.info().outputPath('tool-annotation.png') })
})

test('large tool diffs bound rendered rows and chain scrolling at the edge', async ({ page }) => {
  await page.goto('/source-diff.html?long')
  const tool = page.getByRole('textbox', { name: 'sampling.ts' })
  await expect(tool).toBeVisible()
  const scroller = page.locator('.cm-scroller')
  const metrics = await scroller.evaluate((el) => ({
    height: el.clientHeight,
    lines: el.querySelectorAll('.cm-line').length,
    ms: performance.now()
  }))
  console.log('diff first visible', metrics)
  expect(metrics.height).toBeGreaterThan(100)
  expect(metrics.height).toBeLessThanOrEqual(320)
  expect(metrics.lines).toBeLessThan(150)
  await expect(tool.locator('.cm-source-token')).toHaveCount(0)
  expect((await pageSource(tool)).split('\n')).toHaveLength(10003)
  await tool.press('ArrowRight')
  await expect(tool.locator('.cm-line').last()).toContainText(' end')
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollWidth - el.clientWidth))
    .toBeGreaterThan(300)
  await scroller.evaluate((el) => {
    el.scrollTop = el.scrollHeight
    el.scrollLeft = el.scrollWidth
  })
  await expect.poll(() => scroller.evaluate((el) => el.scrollLeft)).toBeGreaterThan(300)
  await expect
    .poll(() => scroller.evaluate((el) => getComputedStyle(el).overscrollBehaviorY))
    .toBe('auto')
  const outer = page.locator('main')
  expect(await outer.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(700)
  await scroller.hover()
  await page.mouse.wheel(0, 700)
  await expect.poll(() => outer.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
})

test('a failed editor download keeps the original patch and both tool excerpts readable', async ({
  page
}) => {
  await page.route(/\/SourceEditor-[^/]+\.js$/, (route) => route.abort())
  await page.goto('/source-diff.html')
  await page.locator('summary').click()
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(2)
  await expect(page.getByRole('region', { name: 'metrics.ts' }).locator('pre')).toContainText(
    '@@ -30,1 +30,1 @@'
  )
  const tool = page.getByTestId('tool-diff-block')
  await expect(tool.locator('pre')).toContainText('const rate = 10')
  await expect(tool.locator('pre')).toContainText('export const unit = "ms"')
  await expect(page.locator('.cm-content')).toHaveCount(0)
})

test('window find reaches offscreen changes and preserves the diff viewport', async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      api: {
        window: {
          onShowWindowFind: (cb: () => void) => window.addEventListener('test-show', cb),
          onHideWindowFind: (cb: () => void) => window.addEventListener('test-hide', cb)
        }
      }
    })
  })
  await page.goto('/source-diff.html?long')
  const scroller = page.locator('.cm-scroller')
  await expect(scroller).toBeVisible()
  await scroller.evaluate((el) => {
    el.scrollTop = 800
  })
  const top = await scroller.evaluate((el) => el.scrollTop)
  expect(top).toBeGreaterThan(0)
  await expect(page.locator('.cm-content')).not.toContainText('sample9999')
  expect(
    await page.evaluate(() => {
      window.dispatchEvent(new Event('test-show'))
      return (window as unknown as { find: (value: string) => boolean }).find('sample9999')
    })
  ).toBe(true)
  const rows = page.getByTestId('tool-diff-block').locator('pre')
  await expect(rows).toContainText('−')
  await expect(rows).toContainText('+')
  await page.evaluate(() => {
    window.getSelection()?.removeAllRanges()
    window.dispatchEvent(new Event('test-hide'))
  })
  await expect(scroller).toBeVisible()
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBe(top)
})
