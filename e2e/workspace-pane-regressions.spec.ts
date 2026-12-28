import { visibleSource, fillSource } from './fixtures/source-editor'
import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'
import { test } from './fixtures/electron-app'
import { createProjectViaUi } from './fixtures/project'
import { dragIntoTemporaryTabStrip, submitPromptViaUi } from './fixtures/conversation'

const reply = 'Deterministic reply: Summarize the deterministic fixture.'
const first = 'Review the initial findings'
const second = 'Prepare a follow-up'
const evidenceFile = 'workspace-evidence.md'
const editor = (pane: Locator): Locator => pane.getByRole('textbox', { name: 'Ask anything' })
async function capture(page: Page, info: TestInfo, label: string): Promise<void> {
  const path = info.outputPath(`${label}.png`)
  await page.screenshot({ path, animations: 'disabled' })
  await info.attach(label, { contentType: 'image/png', path })
}
async function upload(page: Page, names: string[]): Promise<void> {
  await page
    .locator('input[type="file"][multiple]')
    .setInputFiles(
      names.map((name) =>
        name.endsWith('.csv')
          ? { name, mimeType: 'text/csv', buffer: Buffer.from('Year,Count\n2026,42\n') }
          : { name, mimeType: 'text/markdown', buffer: Buffer.from(`# ${name}\n\nResearch notes.`) }
      )
    )
  for (const name of names)
    await expect(page.getByRole('button', { name: `Remove attachment ${name}` })).toBeVisible()
}
async function openPair(
  page: Page,
  files = [evidenceFile]
): Promise<{ left: Locator; right: Locator }> {
  const left = page.locator('#main-content'),
    right = page.locator('#right-panel-resizable')
  await createProjectViaUi(page, 'Paired conversations')
  await upload(page, files)
  await submitPromptViaUi(page, first)
  await expect(left.getByText(reply, { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await submitPromptViaUi(page, second)
  await expect(left.getByText(reply, { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Files', exact: true }).click()
  await left.getByRole('tab', { selected: true }).dragTo(right.getByRole('tablist'))
  await expect(right.getByText(second, { exact: true }).last()).toBeVisible()
  return { left, right }
}

async function openCsvPair(
  page: Page
): Promise<{ left: Locator; right: Locator; activeCsv: string }> {
  const files = ['data_table1_annual_counts.csv', 'data_table2_annual_counts.csv']
  const { left, right } = await openPair(page, files)
  for (const name of files)
    await left.getByRole('button', { name: `Preview uploaded attachment ${name}` }).click()
  for (const name of files) {
    await dragIntoTemporaryTabStrip(
      page,
      right.getByRole('tab', { name, exact: true }),
      left.getByRole('tablist')
    )
    await expect(left.getByRole('tab', { name, selected: true })).toBeVisible()
  }
  await right.getByRole('tab', { name: second, exact: true }).click()
  await expect(left.getByTestId('preview-card-header')).toContainText(files[1])
  await expect(left.getByRole('cell', { name: '42', exact: true })).toBeVisible()
  await expect(right.getByText(second, { exact: true }).last()).toBeVisible()
  return { left, right, activeCsv: files[1] }
}

test('keeps the sidebar collapsed beside a CSV preview and a conversation', async ({ app }) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await app.setMainWindowSize(1479, 928)
  const { left, right, activeCsv } = await openCsvPair(page)
  const sidebar = page.locator('#left-panel')
  const sidebarWidth = (): Promise<number> => sidebar.evaluate((node) => node.clientWidth)
  const openedWidth = await sidebarWidth()
  const collapseSidebar = sidebar.getByRole('button', { name: 'Collapse sidebar panel' })
  const restoreSidebar = left.getByRole('button', { name: 'Expand sidebar panel' })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await collapseSidebar.click()
  await expect(sidebar).toHaveJSProperty('clientWidth', 0)
  await expect(restoreSidebar).toBeInViewport()
  await expect(collapseSidebar).toHaveCount(0)
  await expect(left.getByTestId('preview-card-header')).toContainText(activeCsv)
  await expect(right.getByText(second, { exact: true }).last()).toBeVisible()

  await restoreSidebar.click()
  await expect.poll(sidebarWidth).toBeGreaterThanOrEqual(openedWidth - 1)
  await collapseSidebar.click()
  // Cross the responsive breakpoint while the desktop sidebar is closing.
  await app.setMainWindowZoomFactor(2)
  await expect(sidebar).toHaveCount(0)
  const mobilePreview = page.getByRole('dialog', { name: 'Preview' })
  const csv = mobilePreview.getByRole('tabpanel', { name: activeCsv })
  await expect(csv.getByRole('cell', { name: '42', exact: true })).toBeInViewport()
  await expect
    .poll(() =>
      left.evaluate((panel) => {
        const { left, right } = panel.getBoundingClientRect()
        return Math.max(Math.abs(left), Math.abs(innerWidth - right))
      })
    )
    .toBeLessThanOrEqual(1)
  expect(
    await csv.evaluate((element) => {
      const { left, right } = element.getBoundingClientRect()
      return left >= -1 && right <= innerWidth + 1
    })
  ).toBe(true)
  await app.setMainWindowZoomFactor(1)
  await expect(sidebar).toHaveJSProperty('clientWidth', 0, { timeout: 5000 })
  await expect(restoreSidebar).toBeInViewport()
  await expect(right.getByText(second, { exact: true }).last()).toBeVisible()

  await restoreSidebar.click()
  await expect(collapseSidebar).toBeInViewport()
  await expect(left.getByRole('tab', { name: activeCsv, selected: true })).toBeVisible()
})

test.describe(() => {
  // Hidden windows throttle animation frames on Windows, slowing clicks and layout samples.
  if (process.platform === 'win32') test.use({ windowMode: 'normal' })

  test('keeps the preview full width after collapsing conversation and sidebar with a CSV open', async ({
    app
  }) => {
    await app.completeOnboarding()
    const page = await app.configureFakeAgent()
    await app.setMainWindowSize(1479, 928)
    const { left, right, activeCsv } = await openCsvPair(page)
    const sidebar = page.locator('#left-panel')
    const sidebarToggle = sidebar.getByRole('button', { name: 'Collapse sidebar panel' })
    const restoreConversation = right.getByRole('button', { name: 'Expand conversation panel' })
    const widths = (): Promise<number[]> =>
      page.evaluate(() =>
        ['left-panel', 'main-content', 'right-panel-resizable'].map(
          (id) => document.getElementById(id)!.clientWidth
        )
      )

    for (const [width, reducedMotion] of [
      [1339, 'no-preference'],
      [1400, 'no-preference'],
      [1479, 'no-preference'],
      [1479, 'reduce']
    ] as const) {
      await test.step(`${width}px, reduced motion: ${reducedMotion}`, async () => {
        await page.emulateMedia({ reducedMotion })
        await app.setMainWindowSize(width, 928)
        await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
        const before = await widths()
        await left.getByRole('button', { name: 'Collapse conversation panel' }).click()
        await expect(left).toHaveJSProperty('clientWidth', 0)
        await expect(restoreConversation).toBeInViewport()
        await sidebarToggle.click()

        // A transient full-width frame is possible even when registration later resets the layout.
        const sample = await page.evaluate(
          () =>
            new Promise<{ final: number[]; rebound: number[] | null }>((resolve) => {
              const panels = ['left-panel', 'main-content', 'right-panel-resizable'].map((id) =>
                document.getElementById(id)!
              )
              const start = performance.now()
              let reachedFullWidth = false
              let rebound: number[] | null = null
              const observe = (): void => {
                const widths = panels.map((panel) => panel.clientWidth)
                const fullWidth = widths[0] === 0 && widths[1] === 0 && widths[2] === innerWidth
                if (fullWidth) reachedFullWidth = true
                else if (reachedFullWidth && !rebound) rebound = widths
                if (performance.now() - start >= 1000) resolve({ final: widths, rebound })
                else requestAnimationFrame(observe)
              }
              observe()
            })
        )
        expect(sample).toEqual({ final: [0, 0, width], rebound: null })
        await expect(right.getByRole('tab', { name: second, selected: true })).toBeVisible()
        await expect(right.getByText(second, { exact: true }).last()).toBeVisible()
        await expect(restoreConversation).toBeInViewport()

        await restoreConversation.click()
        await expect(sidebar).toHaveJSProperty('clientWidth', 0)
        await expect(left.getByRole('tab', { name: activeCsv, selected: true })).toBeInViewport()
        await expect
          .poll(async () => Math.abs((await widths())[1] - before[1]))
          .toBeLessThanOrEqual(1)
        await left.getByRole('button', { name: 'Expand sidebar panel' }).click()
        await expect(sidebarToggle).toBeInViewport()
        await expect
          .poll(async () =>
            (await widths()).map((size, i) => (Math.abs(size - before[i]) <= 1 ? before[i] : size))
          )
          .toEqual(before)
        await expect(left.getByTestId('preview-card-header')).toContainText(activeCsv)
        await expect(left.getByRole('cell', { name: '42', exact: true })).toBeVisible()
        await expect(right.getByRole('tab', { name: second, selected: true })).toBeVisible()
        await expect(right.getByText(second, { exact: true }).last()).toBeVisible()
      })
    }
  })
})

test('collapses the sidebar independently and restores conversation before sidebar', async ({
  app
}, info) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await app.setMainWindowSize(1400, 900)
  const { left, right } = await openPair(page)
  const sidebar = page.locator('#left-panel')
  const collapseSidebar = sidebar.getByRole('button', { name: 'Collapse sidebar panel' })
  const previewDivider = page.getByRole('separator', {
    name: 'Resize right panel',
    includeHidden: true
  })
  const restoreConversation = right
    .getByTestId('preview-panel-top-bar')
    .getByRole('button', { name: 'Expand conversation panel' })
  const restoreSidebar = page.getByRole('button', { name: 'Expand sidebar panel' })
  const viewportWidth = await page.evaluate(() => window.innerWidth)
  const widths = (): Promise<number[]> =>
    Promise.all([sidebar, left, right].map((panel) => panel.evaluate((node) => node.clientWidth)))
  const restorePanels = page.getByRole('button', { name: /^Expand (sidebar|conversation) panel$/ })
  const strip = left.getByTestId('conversation-tab-strip')
  const collapseConversation = left.getByRole('button', { name: 'Collapse conversation panel' })
  const stripInset = (): Promise<number> =>
    strip.evaluate(
      (strip) =>
        strip.getBoundingClientRect().left -
        strip.closest('#main-content')!.getBoundingClientRect().left
    )

  await sidebar.getByRole('button', { name: 'New', exact: true }).click()
  await expect(strip).toBeInViewport()
  const expandedInset = await stripInset()
  const [openedSidebar, openedConversation, openedPreview] = await widths()
  const contentWidth = openedConversation + openedPreview
  await collapseConversation.click()
  await expect(left).toHaveJSProperty('clientWidth', 0)
  await expect(collapseSidebar).toBeInViewport()
  await expect(previewDivider).toHaveCSS('opacity', '0', { timeout: 3000 })
  await expect(previewDivider).toHaveAttribute('aria-disabled', 'true')
  await expect(previewDivider).toHaveJSProperty('clientWidth', 1)
  await capture(page, info, 'sidebar-with-preview-session')
  await collapseSidebar.click()
  await expect.poll(widths).toEqual([0, 0, viewportWidth])
  await expect(previewDivider).toBeHidden()
  await expect(right.getByRole('tab', { name: second, selected: true })).toBeVisible()
  await capture(page, info, 'preview-session-only')

  await expect(restorePanels).toHaveCount(1)
  await expect(restorePanels).toHaveAccessibleName('Expand conversation panel')
  const restoreBox = (await restoreConversation.boundingBox())!
  const x = restoreBox.x + restoreBox.width / 2
  const y = restoreBox.y + restoreBox.height / 2
  await page.mouse.click(x, y)
  await expect(editor(left)).toBeInViewport()
  await expect(sidebar).toHaveJSProperty('clientWidth', 0)
  await expect(previewDivider).toBeVisible()
  await expect(restorePanels).toHaveCount(1)
  await expect(restorePanels).toHaveAccessibleName('Expand sidebar panel')
  const expandBox = (await restoreSidebar.boundingBox())!
  const stripBox = (await strip.boundingBox())!
  const collapseBox = (await collapseConversation.boundingBox())!
  const leftBox = (await left.boundingBox())!
  expect(expandBox.x + expandBox.width).toBeLessThanOrEqual(stripBox.x)
  expect(stripBox.x + stripBox.width).toBeLessThanOrEqual(collapseBox.x)
  expect(expandBox.y).toBeCloseTo(collapseBox.y, 0)
  expect(expandBox.x - leftBox.x).toBeCloseTo(
    leftBox.x + leftBox.width - collapseBox.x - collapseBox.width,
    0
  )
  await capture(page, info, 'sidebar-collapsed-in-tab-row')
  await page.mouse.click(x, y)
  await expect(collapseSidebar).toBeInViewport()
  await expect(restorePanels).toHaveCount(0)
  await expect.poll(stripInset).toBeCloseTo(expandedInset, 0)
  await collapseConversation.click()
  await expect(left).toHaveJSProperty('clientWidth', 0)
  await expect
    .poll(async () => {
      const [sidebarWidth, , previewWidth] = await widths()
      return Math.max(Math.abs(sidebarWidth - openedSidebar), Math.abs(previewWidth - contentWidth))
    })
    .toBeLessThanOrEqual(2)
  await restoreConversation.click()
  await expect(collapseSidebar).toBeInViewport()
  await expect(editor(left)).toBeInViewport()
  await expect(previewDivider).toHaveCSS('opacity', '1')
  await expect(previewDivider).not.toHaveAttribute('aria-disabled', 'true')

  await page.getByRole('button', { name: 'Collapse preview panel' }).click()
  await expect(right).toHaveJSProperty('clientWidth', 0)
  await expect
    .poll(async () => {
      const [sidebarWidth, conversationWidth] = await widths()
      return Math.max(
        Math.abs(sidebarWidth - openedSidebar),
        Math.abs(conversationWidth - contentWidth)
      )
    })
    .toBeLessThanOrEqual(2)
  await collapseSidebar.click()
  await expect(sidebar).toHaveJSProperty('clientWidth', 0)
  await left.getByRole('button', { name: 'Expand sidebar panel' }).click()
  await expect(collapseSidebar).toBeInViewport()
  await expect(right).toHaveJSProperty('clientWidth', 0)
  await page.getByRole('button', { name: 'Expand preview panel' }).click()
  await expect
    .poll(async () => {
      const [, conversation, preview] = await widths()
      return Math.max(
        Math.abs(conversation - openedConversation),
        Math.abs(preview - openedPreview)
      )
    })
    .toBeLessThanOrEqual(2)
  await expect(right.getByRole('tab', { name: second, selected: true })).toBeVisible()
})

test('collapses an emptied pane and accepts tabs in its empty state after reopening', async ({
  app
}, info) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await app.setMainWindowSize(1400, 900)
  const { left, right } = await openPair(page)
  const leftEmpty = left.getByTestId('workspace-pane-empty')
  const rightEmpty = right.getByTestId('workspace-pane-empty')
  const leftStrip = left.getByTestId('conversation-tab-strip')
  const rightStrip = right.getByTestId('preview-tab-strip')
  const title = (pane: Locator): Locator => pane.getByTestId('conversation-header').locator('h1')
  const startDrag = async (source: Locator): Promise<void> => {
    await source.hover({ position: { x: 8, y: 8 } })
    const bounds = (await source.boundingBox())!
    await page.mouse.down()
    await page.mouse.move(bounds.x + 8, bounds.y + 35, { steps: 5 })
  }
  const expectEmptyReceivingStrip = async (
    strip: Locator,
    pane: 'conversation' | 'preview',
    empty: Locator
  ): Promise<void> => {
    await expect(strip).toHaveAttribute('data-tab-drop-target', pane)
    await expect(strip).toHaveCSS('border-top-style', 'dashed')
    await expect(strip).not.toHaveAttribute('role', 'tablist')
    await expect(strip).not.toHaveAttribute('aria-label', /./)
    const stripBounds = (await strip.boundingBox())!
    const emptyBounds = (await empty.boundingBox())!
    expect(emptyBounds.y - stripBounds.y - stripBounds.height).toBeCloseTo(8, 0)
  }
  const dropOnStrip = async (strip: Locator): Promise<void> => {
    await strip.hover({ position: { x: 8, y: 8 } })
    await strip.hover({ position: { x: 12, y: 12 } })
    await expect(strip).toHaveCSS('border-top-style', 'solid')
    await page.mouse.up()
  }
  const expectEmptyPane = async (pane: Locator, empty: Locator): Promise<void> => {
    const heading = empty.getByRole('heading', { name: 'Empty pane' })
    const description = empty.getByText('Drag a tab from the other pane to open it here.')
    await expect(heading).toBeVisible()
    await expect(description).toBeVisible()
    await expect(empty).toBeInViewport()
    await expect(empty).toHaveCSS('border-top-style', 'dashed')
    await expect(editor(pane)).toBeHidden()
    await expect.poll(() => pane.evaluate((el) => el.clientWidth)).toBeGreaterThan(250)
    const panelBounds = (await pane.boundingBox())!
    const emptyBounds = (await empty.boundingBox())!
    const headingBounds = (await heading.boundingBox())!
    expect(panelBounds.width - emptyBounds.width).toBeLessThanOrEqual(20)
    expect(panelBounds.height - emptyBounds.height).toBeLessThanOrEqual(56)
    const verticalCenter =
      (headingBounds.y + headingBounds.height / 2 - panelBounds.y) / panelBounds.height
    expect(verticalCenter).toBeGreaterThan(0.2)
    expect(verticalCenter).toBeLessThan(0.5)
    const fontSize = (element: Locator): Promise<number> =>
      element.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))
    expect(await fontSize(heading)).toBeGreaterThan(await fontSize(description))
  }
  await title(left).dragTo(right.getByRole('tablist'))
  await expect(left).toHaveJSProperty('clientWidth', 0)
  await right.getByRole('button', { name: 'Expand conversation panel' }).click()
  await expectEmptyPane(left, leftEmpty)
  await capture(page, info, 'empty-conversation')

  const sidebar = page.locator('#left-panel')
  const collapseSidebar = sidebar.getByRole('button', { name: 'Collapse sidebar panel' })
  const expandSidebar = page.getByRole('button', { name: 'Expand sidebar panel' })
  const files = right.getByRole('tab', { name: 'Files', exact: true })
  await collapseSidebar.click()
  await expect(sidebar).toHaveJSProperty('clientWidth', 0)
  await startDrag(files)
  await expectEmptyReceivingStrip(leftStrip, 'conversation', leftEmpty)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(leftStrip).toHaveCount(0)
  await expandSidebar.click()
  await expect(collapseSidebar).toBeInViewport()
  await collapseSidebar.click()
  await expect(sidebar).toHaveJSProperty('clientWidth', 0)

  await startDrag(files)
  await expectEmptyReceivingStrip(leftStrip, 'conversation', leftEmpty)
  await dropOnStrip(leftStrip)
  const leftFiles = left.getByRole('tablist', { name: 'Sessions' }).getByRole('tab', {
    name: 'Files',
    selected: true
  })
  await expect(leftFiles).toBeVisible()
  await expect(left.getByTestId('files-view')).toBeVisible()
  await expect(
    left.getByRole('button', { name: `Preview uploaded file ${evidenceFile}` })
  ).toBeVisible()
  await expandSidebar.click()
  await leftFiles.dragTo(right.getByRole('tablist'))
  await expect(left).toHaveJSProperty('clientWidth', 0)
  await right.getByRole('button', { name: 'Expand conversation panel' }).click()

  await right.getByRole('tab', { name: second, exact: true }).dragTo(leftEmpty, {
    targetPosition: { x: 8, y: 8 }
  })
  await expect(left.getByText(second, { exact: true }).last()).toBeVisible()
  await expect(leftEmpty).toHaveCount(0)
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await right.getByRole('tab', { name: 'Files', exact: true }).dragTo(left.getByRole('tablist'))
  await expect(right.getByRole('tablist')).toHaveCount(0)
  await expect(right.getByText(first, { exact: true }).last()).toBeVisible()
  // Keep only Session tabs so reopening the empty preview cannot rely on registered preview items.
  await left.getByRole('tab', { name: 'Files', exact: true }).press('Delete')

  await title(right).dragTo(left.getByRole('tablist'))
  await expect(right).toHaveJSProperty('clientWidth', 0)
  await page.getByRole('button', { name: 'Expand preview panel' }).click()
  await expectEmptyPane(right, rightEmpty)
  await capture(page, info, 'empty-preview')

  const source = left.getByRole('tab', { name: first, exact: true })
  const idleBounds = (await rightEmpty.boundingBox())!
  const idleBackground = await rightEmpty.evaluate((el) => getComputedStyle(el).backgroundColor)
  const idleBorder = await rightEmpty.evaluate((el) => getComputedStyle(el).borderTopColor)
  await expect(rightStrip).toHaveCount(0)
  await startDrag(source)
  await expectEmptyReceivingStrip(rightStrip, 'preview', rightEmpty)
  await rightEmpty.hover({ position: { x: 8, y: 8 } })
  await rightEmpty.hover({ position: { x: 12, y: 12 } })
  await expect(rightEmpty).not.toHaveAttribute('data-tab-drop-target', 'preview')
  await expect(rightEmpty).toHaveCSS('background-color', idleBackground)
  await expect(rightEmpty).toHaveCSS('border-top-color', idleBorder)
  expect(await rightEmpty.boundingBox()).toEqual(idleBounds)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(rightStrip).toHaveCount(0)

  await startDrag(source)
  await dropOnStrip(rightStrip)
  await expect(right.getByText(first, { exact: true }).last()).toBeVisible()
  await expect(rightEmpty).toHaveCount(0)
})

test('reclaims the empty preview after restarting with a temporary right tab', async ({
  app
}, info) => {
  await app.completeOnboarding()
  let page = await app.configureFakeAgent()
  await app.setMainWindowSize(1400, 900)
  const { left, right, activeCsv } = await openCsvPair(page)
  await right.getByRole('tab', { name: second, exact: true }).dragTo(left.getByRole('tablist'))
  await expect(right.getByRole('tab', { name: 'Files', exact: true })).toBeVisible()

  page = await app.restart()
  await page
    .getByRole('region', { name: 'Recent sessions' })
    .getByRole('button', { name: new RegExp(first) })
    .click()
  const restoredLeft = page.locator('#main-content')
  const empty = page.locator('#right-panel-resizable').getByTestId('workspace-pane-empty')
  await expect(restoredLeft.getByRole('tab', { name: activeCsv, exact: true })).toBeVisible()
  await expect(page.locator('#right-panel-resizable')).toHaveJSProperty('clientWidth', 0)
  await expect
    .poll(() =>
      restoredLeft.evaluate((node) => Math.abs(node.getBoundingClientRect().right - innerWidth))
    )
    .toBeLessThanOrEqual(2)
  await expect(empty).toHaveCount(0)
  await capture(page, info, 'restored-full-width')
  await page.getByRole('button', { name: 'Expand preview panel' }).click()
  await expect(empty.getByRole('heading', { name: 'Empty pane' })).toBeVisible()
  await restoredLeft
    .getByRole('tab', { name: first, exact: true, selected: true })
    .dragTo(empty, { sourcePosition: { x: 8, y: 8 }, targetPosition: { x: 8, y: 8 } })
  await expect(
    page.locator('#right-panel-resizable').getByText(first, { exact: true }).last()
  ).toBeVisible()
  await expect(restoredLeft.getByRole('tab', { name: activeCsv, exact: true })).toBeVisible()
})

const closeModifier = process.platform === 'darwin' ? 'meta' : 'control'

test('restores a saved file and respects a manual collapse when closing the last conversation', async ({
  app
}, info) => {
  await app.completeOnboarding()
  let page = await app.configureFakeAgent()
  await app.setMainWindowSize(1400, 900)
  const name = 'Restore file'
  const file = 'study.csv'
  await createProjectViaUi(page, name)
  await upload(page, [file])
  await submitPromptViaUi(page, first)
  await expect(page.getByText(reply, { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Preview uploaded attachment ' + file }).click()
  const cell = (): Locator =>
    page.locator('#right-panel-resizable').getByRole('cell', { name: '42', exact: true })
  const restart = async (): Promise<void> => {
    page = await app.restart()
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.getByRole('region', { name: 'Projects' }).getByText(name, { exact: true }).click()
    await expect(
      page.locator('#main-content').getByRole('region', { name: 'Conversation' })
    ).toContainText(first)
  }
  await expect(cell()).toBeInViewport()
  await restart()
  await expect(cell()).toBeInViewport()
  await capture(page, info, 'restored-file')
  await page.getByRole('button', { name: 'Collapse preview panel' }).click()
  await expect(page.locator('#right-panel-resizable')).toHaveJSProperty('clientWidth', 0)
  await restart()
  const right = page.locator('#right-panel-resizable')
  const expand = page.getByRole('button', { name: 'Expand preview panel' })
  await expect(expand).toBeVisible()
  await expect(right).toHaveJSProperty('clientWidth', 0)
  const left = page.locator('#main-content')
  await left.getByText(reply, { exact: true }).click()
  await app.pressMainWindowShortcut('W', [closeModifier])
  await expect(left.getByRole('region', { name: 'Conversation' })).toHaveCount(0)
  await expect(editor(left)).toBeVisible()
  await expect(right).toHaveJSProperty('clientWidth', 0)
  await expand.click()
  await expect(cell()).toBeInViewport()
  await editor(left).click()
  await app.pressMainWindowShortcut('W', [closeModifier])
  await expect(left).toHaveJSProperty('clientWidth', 0)
  await expect(cell()).toBeInViewport()
  await capture(page, info, 'last-tab-closed')
})

test('closes the active conversation from the composer without touching the preview', async ({
  app
}, info) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await app.setMainWindowSize(1400, 900)
  await createProjectViaUi(page, 'Close tabs')
  const left = page.locator('#main-content')
  const right = page.locator('#right-panel-resizable')
  for (const prompt of [first, second]) {
    if (prompt === second) await page.getByRole('button', { name: 'New', exact: true }).click()
    await submitPromptViaUi(page, prompt)
    await expect(left.getByText(reply, { exact: true })).toBeVisible()
  }
  await page.getByRole('button', { name: 'Files', exact: true }).click()
  const files = right.getByRole('tab', { name: 'Files', exact: true })
  await expect(files).toBeVisible()
  await editor(left).fill('Keep my draft')
  await capture(page, info, 'composer-before-close')
  await app.pressMainWindowShortcut('W', [closeModifier])
  await expect(left.getByRole('region', { name: 'Conversation' })).toContainText(first)
  await expect(left.getByRole('tablist')).toHaveCount(0)
  await expect(files).toBeVisible()
  await capture(page, info, 'composer-after-close')
  await page.locator('#left-panel').getByText(second, { exact: true }).click()
  await expect(editor(left)).toHaveText('Keep my draft')
  await files.click()
  await app.pressMainWindowShortcut('W', [closeModifier])
  await expect(right).toHaveJSProperty('clientWidth', 0)
  await expect(editor(left)).toHaveText('Keep my draft')
  await editor(left).click()
  await app.pressMainWindowShortcut('W', [closeModifier])
  await expect(left.getByRole('region', { name: 'Conversation' })).toContainText(first)
  await app.pressMainWindowShortcut('W', [closeModifier])
  await expect(left.getByText(first, { exact: true })).toHaveCount(0)
  await expect(editor(left)).toBeVisible()
  await editor(left).fill('Unsent')
  await app.pressMainWindowShortcut('W', [closeModifier])
  await expect(editor(left)).toHaveText('Unsent')
})

test('routes close to a conversation moved to the right and a preview moved to the left', async ({
  app
}, info) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await app.setMainWindowSize(1400, 900)
  const { left, right, activeCsv } = await openCsvPair(page)
  await editor(right).click()
  await app.pressMainWindowShortcut('W', [closeModifier])
  await expect(right.getByTestId('files-view')).toBeVisible()
  const csv = left.getByRole('tab', { name: activeCsv, exact: true })
  await csv.click()
  await app.pressMainWindowShortcut('W', [closeModifier])
  await expect(csv).toHaveCount(0)
  await expect(left.getByRole('cell', { name: '42', exact: true })).toBeVisible()
  await expect(right.getByTestId('files-view')).toBeVisible()
  await capture(page, info, 'moved-tabs-after-close')
})

test('keeps the preview tabs and file header fixed at Markdown scroll boundaries', async ({
  app
}, info) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await app.setMainWindowSize(1400, 900)
  await createProjectViaUi(page, 'Markdown scrolling')
  const name = 'research-notes.md'
  const notes = Array.from({ length: 100 }, (_, i) => `Observation ${i + 1}.`).join('\n\n')
  await page.locator('input[type="file"][multiple]').setInputFiles({
    name,
    mimeType: 'text/markdown',
    buffer: Buffer.from(`# Research notes\n\n${notes}`)
  })
  await expect(page.getByRole('button', { name: `Remove attachment ${name}` })).toBeVisible()
  await submitPromptViaUi(page, 'Read the attached notes')
  await expect(page.getByText(reply, { exact: true })).toBeVisible()
  await page.getByRole('button', { name: `Preview uploaded attachment ${name}` }).click()
  const right = page.locator('#right-panel-resizable')
  const tabs = right.getByTestId('preview-panel-top-bar')
  const header = right.getByTestId('preview-card-header')
  const body = right
    .locator('[data-preview-text-annotation-surface] .overflow-auto')
    .filter({ hasText: 'Observation 100.' })
  await expect(body).toBeVisible()
  const top = (element: Locator): Promise<number> =>
    element.evaluate((node) => node.getBoundingClientRect().top)
  const positions = (): Promise<[number, number]> => Promise.all([top(tabs), top(header)])
  const initial = await positions()
  const offset = (): Promise<number> => body.evaluate((node) => node.scrollTop)
  const bottom = await body.evaluate((node) => node.scrollHeight - node.clientHeight)
  expect(bottom).toBeGreaterThan(500)
  await body.hover()
  await page.mouse.wheel(0, bottom + 500)
  await expect.poll(offset).toBeGreaterThanOrEqual(bottom - 1)
  await page.mouse.wheel(0, 500)
  await expect
    .poll(() =>
      right.evaluate(
        (node) => node.firstElementChild!.scrollHeight - node.firstElementChild!.clientHeight
      )
    )
    .toBe(0)
  expect(await positions()).toEqual(initial)
  await capture(page, info, '10-markdown-scroll-boundary')
  await page.mouse.wheel(0, -250)
  await expect.poll(offset).toBeLessThan(bottom - 100)
  await page.mouse.wheel(0, -bottom)
  await expect.poll(offset).toBe(0)
  expect(await positions()).toEqual(initial)
})

test('keeps an in-progress message edit when the opposite pane switches tabs', async ({
  app
}, info) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await app.setMainWindowSize(1400, 900)
  const { left, right } = await openPair(page)
  const switchPeer = async (
    editing: Locator,
    switching: Locator,
    session: string
  ): Promise<void> => {
    await editing.getByRole('button', { name: 'Edit message' }).click()
    const input = editing.getByRole('textbox', { name: 'Edit message' })
    await input.fill('Keep this unsaved edit')
    for (const name of ['Files', session, 'Files', session]) {
      const tab = switching.getByRole('tab', { name, exact: true })
      await tab.click()
      await expect(tab).toHaveAttribute('aria-selected', 'true')
      await expect(input).toHaveText('Keep this unsaved edit')
    }
  }
  await switchPeer(left, right, second)
  await left.getByRole('button', { name: 'Cancel', exact: true }).click()
  await dragIntoTemporaryTabStrip(
    page,
    right.getByRole('tab', { name: 'Files' }),
    left.getByRole('tablist')
  )
  await left.getByRole('tab', { name: first, exact: true }).click()
  await switchPeer(right, left, first)
  await capture(page, info, '09-peer-message-edit')
})

async function mentionUploadViaSearch(
  page: Page,
  composer: Locator,
  filename: string
): Promise<void> {
  await composer.click()
  await page.keyboard.press('ControlOrMeta+k')
  const search = page.getByRole('dialog', { name: 'Global search' })
  await search.getByRole('combobox').fill(filename)
  await search.locator('[data-category="uploads"]').click()
  await search.getByRole('option').hover()
  await search.getByRole('button', { name: `Mention ${filename}` }).click()
}

test('routes session and file mentions to the editing pane and preserves its peer on close', async ({
  app
}, info) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await app.setMainWindowSize(1400, 900)
  const { left, right } = await openPair(page)
  await editor(left).pressSequentially('#')
  const choices = page.getByRole('listbox')
  await expect(choices.getByRole('option', { name: new RegExp(second) })).toBeVisible()
  await expect(choices.getByRole('option', { name: new RegExp(first) })).toHaveCount(0)
  await capture(page, info, '06-session-mention')
  await page.keyboard.press('Escape')
  await left.getByRole('button', { name: 'Edit message' }).click()
  const edit = left.getByRole('textbox', { name: 'Edit message' })
  await edit.fill('')
  await edit.pressSequentially('#')
  await expect(choices.getByRole('option', { name: new RegExp(second) })).toBeVisible()
  await expect(choices.getByRole('option', { name: new RegExp(first) })).toHaveCount(0)
  await capture(page, info, '07-edit-history-mention')
  await page.keyboard.press('Escape')
  await left.getByRole('button', { name: 'Cancel', exact: true }).click()
  await editor(left).fill('Left draft remains here')
  await mentionUploadViaSearch(page, editor(right), evidenceFile)
  await expect(editor(right)).toContainText(evidenceFile)
  await expect(editor(left)).toHaveText('Left draft remains here')
  await capture(page, info, '05-search-mention')
  await right.getByRole('tab', { selected: true }).press('Delete')
  await expect(right.getByRole('tab', { name: 'Files', selected: true })).toBeVisible()
  await expect(left.getByRole('region', { name: 'Conversation' })).toContainText(first)
  await expect(editor(left)).toHaveText('Left draft remains here')
  await capture(page, info, '02-close-peer')
})

test('mentions a file in a focused session while its peer is an unsent draft', async ({
  app
}, info) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await app.setMainWindowSize(1400, 900)
  const { left, right } = await openPair(page)
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await editor(left).fill('Unsent peer draft')
  await mentionUploadViaSearch(page, editor(right), evidenceFile)
  await expect(editor(right)).toContainText(evidenceFile)
  await expect(editor(left)).toHaveText('Unsent peer draft')
  await capture(page, info, '08-search-with-unsent-peer')
})

test('restores messages into both visible conversations after restarting', async ({
  app
}, info) => {
  await app.completeOnboarding()
  let page = await app.configureFakeAgent()
  await app.setMainWindowSize(1400, 900)
  await openPair(page)
  page = await app.restart()
  await page
    .getByRole('region', { name: 'Recent sessions' })
    .getByRole('button', { name: new RegExp(second) })
    .click()
  for (const [id, prompt] of [
    ['main-content', first],
    ['right-panel-resizable', second]
  ]) {
    const log = page.locator(`#${id}`).getByRole('region', { name: 'Conversation' })
    await expect(log).toContainText(prompt)
    await expect(log).toContainText(reply)
  }
  await capture(page, info, '04-restart-histories')
})

test('keeps unsent agent controls with their draft through first send', async ({ app }, info) => {
  await app.completeOnboarding()
  let page = await app.configureFakeAgent()
  await createProjectViaUi(page, 'Draft settings')
  let controls = page.getByTestId('composer-controls-trigger')
  await controls.click()
  await page.getByRole('menuitem', { name: 'Auto-review', exact: true }).click()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await expect(controls).toHaveAttribute('aria-label', /auto-review Off/)
  await page.getByTestId('conversation-tab-strip').getByRole('tab').first().click()
  await expect(controls).toHaveAttribute('aria-label', /auto-review On/)
  await page.getByRole('textbox', { name: 'Ask anything' }).fill(first)
  page = await app.restart()
  await page.getByText('Draft settings', { exact: true }).first().click()
  await page.getByTestId('conversation-tab-strip').getByRole('tab').first().click()
  controls = page.getByTestId('composer-controls-trigger')
  await expect(page.getByRole('textbox', { name: 'Ask anything' })).toHaveText(first)
  await expect(controls).toHaveAttribute('aria-label', /auto-review On/)
  await controls.click()
  await capture(page, info, '03-draft-controls')
  await page.keyboard.press('Escape')
  await submitPromptViaUi(page, first)
  await expect
    .poll(() =>
      page.evaluate(async () =>
        (await window.api.sessions.loadAll()).sessions.some((s) => s.autoReviewEnabled === true)
      )
    )
    .toBe(true)
})

test('protects a dirty file in the other pane during a preview revision conflict', async ({
  app
}, info) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await app.setMainWindowSize(1400, 900)
  await createProjectViaUi(page, 'Concurrent preview edits')
  const peer = 'reference-notes.md'
  await upload(page, [evidenceFile, peer])
  await submitPromptViaUi(page, first)
  await expect(page.getByText(reply, { exact: true })).toBeVisible()
  const left = page.locator('#main-content'),
    right = page.locator('#right-panel-resizable')
  for (const name of [evidenceFile, peer])
    await left.getByRole('button', { name: `Preview uploaded attachment ${name}` }).click()
  await dragIntoTemporaryTabStrip(
    page,
    right.getByRole('tab', { name: evidenceFile }),
    left.getByRole('tablist')
  )
  await left.getByRole('button', { name: `Edit ${evidenceFile}`, exact: true }).click()
  const text = left.getByRole('textbox', { name: `Edit ${evidenceFile} source` })
  const draft = '# Unpublished findings\n\nKeep these edits.'
  await fillSource(text, draft)
  await app.pressMainWindowShortcut('W', [closeModifier])
  const confirm = page.getByTestId('discard-preview-changes-confirmation')
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect.poll(() => visibleSource(text)).toBe(draft)
  await right.getByRole('tab', { name: peer }).click()
  const projectId = await page.evaluate(
    async () => (await window.api.sessions.loadAll()).sessions[0].projectId
  )
  await expect
    .poll(() =>
      page.evaluate(
        async (id) => (await window.api.preview.load({ projectId: id }))?.state.items.length,
        projectId
      )
    )
    .toBe(2)
  await expect
    .poll(() =>
      page.evaluate(
        async ({ projectId, name, peer }) => {
          const saved = await window.api.preview.load({ projectId })
          if (
            !saved ||
            saved.state.items.find((item) => item.id === saved.state.activeItemId)?.name !== peer
          )
            return false
          return (
            (
              await window.api.preview.save({
                projectId,
                expectedRevision: saved.revision,
                state: {
                  ...saved.state,
                  items: saved.state.items.filter((item) => item.name !== name)
                }
              })
            ).status === 'saved'
          )
        },
        { projectId, name: evidenceFile, peer }
      )
    )
    .toBe(true)
  await page.getByTestId('workspace-preview-toggle').click()
  await expect(confirm).toBeVisible()
  await capture(page, info, '01-dirty-preview')
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect.poll(() => visibleSource(text)).toBe(draft)
  await left.getByRole('button', { name: 'Cancel', exact: true }).click()
  await confirm.getByRole('button', { name: 'Discard changes', exact: true }).click()
})
