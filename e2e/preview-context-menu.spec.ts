import { sourceScroll } from './fixtures/preview-source'
import { expect } from '@playwright/test'
import { PDFDocument } from 'pdf-lib'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { sendPrompt, openProjectSession } from './certification/helpers'
import { realpath, readFile, writeFile } from 'node:fs/promises'
import type { Locator, Page } from 'playwright'

import { test } from './fixtures/electron-app'
import { createProjectViaUi } from './fixtures/project'
import { submitPromptViaUi } from './fixtures/conversation'

if (process.platform === 'win32') test.use({ windowMode: 'normal' })

const PROJECT_NAME = 'Preview context menu journey'
const TEXT_FILE_NAME = 'context-menu.txt'
const HTML_FILE_NAME = 'context-menu.html'
const PDF_FILE_NAME = 'context-menu.pdf'

// Playwright reports guest positions relative to their own viewport. The menu
// is drawn by the host, so compare with the actual visible webview offset.
const htmlGuest = async (page: Page): Promise<Page> => {
  const view = page.locator(`webview[title="Preview of ${HTML_FILE_NAME}"]:visible`)
  await expect(view).toBeVisible()
  const url = (await view.getAttribute('src'))!.split('?launch=')[0]
  await expect
    .poll(() =>
      page
        .context()
        .pages()
        .some((candidate) => candidate.url() === url)
    )
    .toBe(true)
  return page
    .context()
    .pages()
    .find((candidate) => candidate.url() === url)!
}

const blankPdf = async (): Promise<Buffer> => {
  const pdf = await PDFDocument.create()
  pdf.addPage([300, 400])
  pdf.addPage([300, 400])
  return Buffer.from(await pdf.save())
}

const createProject = async (page: Page): Promise<void> => {
  await createProjectViaUi(page, PROJECT_NAME)
  await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible()
}

const openLocalBrowserAt = async (page: Page, directory: string): Promise<void> => {
  const canonicalDirectory = await realpath(directory)
  await page.getByRole('button', { name: 'Files', exact: true }).click()
  await page.getByRole('button', { name: 'Filter project files' }).click()
  // The machine row uses the host name as its accessible label; it follows the fixed Artifact rows
  // and is the final radio option in a fresh isolated E2E profile.
  await page
    .getByRole('menu', { name: 'Filter project files' })
    .getByRole('menuitemradio')
    .last()
    .click()
  const browser = page.getByLabel('Local file browser')
  await expect(browser).toBeVisible()
  const contents = browser.getByRole('list', { name: 'Directory contents' })
  await expect(contents).toBeVisible()
  const address = browser.getByLabel('Directory path')
  await address.fill(canonicalDirectory)
  await address.press('Enter')
  await expect(address).toHaveValue(canonicalDirectory)
  await expect(contents).toBeVisible()
}

const openLocalFile = async (page: Page, name: string): Promise<void> => {
  await page
    .getByRole('list', { name: 'Directory contents' })
    .getByRole('button')
    .filter({ hasText: name })
    .click()
  await expect(page.getByRole('tab', { name, exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  )
}

const expectContentMenu = async (page: Page, expectedActions: readonly string[]): Promise<void> => {
  const menu = page.getByTestId('preview-content-context-menu')
  await expect(menu).toBeVisible()
  for (const action of expectedActions)
    await expect(menu.getByText(action, { exact: true })).toBeVisible()
}

test('opens positioned shared preview actions from DOM, HTML, PDF, and Office content', async ({
  app
}) => {
  const localRoot = await app.createTestDirectory('preview-context-menu-files')
  await writeFile(`${localRoot}/${TEXT_FILE_NAME}`, 'Local context menu fixture.', 'utf8')
  await writeFile(
    `${localRoot}/${HTML_FILE_NAME}`,
    '<!doctype html><html><body><main style="position:fixed;inset:0"><h1>Local HTML context menu fixture</h1><p data-preview-context-menu-passthrough>Local native context area</p></main></body></html>',
    'utf8'
  )
  await writeFile(`${localRoot}/${PDF_FILE_NAME}`, await blankPdf())

  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProject(page)
  await openLocalBrowserAt(page, localRoot)

  await openLocalFile(page, TEXT_FILE_NAME)
  const contentRegion = page.getByTestId('preview-file-content-region')
  await contentRegion.click({ button: 'right', position: { x: 80, y: 80 } })
  await expectContentMenu(page, ['Copy path', 'Download', 'Save as artifact'])
  await page.getByTestId('preview-content-context-menu').getByText('Copy path').click()
  await page.getByRole('button', { name: 'More actions' }).click()
  await expect(page.getByRole('menu').getByText('Copied', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')

  const localTab = page.getByRole('tab', { name: TEXT_FILE_NAME, exact: true })
  await localTab.click({ button: 'right' })
  const tabMenu = page.getByTestId('preview-tab-context-menu')
  await expect(tabMenu.getByText('Close', { exact: true })).toBeVisible()
  await expect(tabMenu.getByText('Copy path', { exact: true })).toBeVisible()
  await expect(tabMenu.getByText('Download', { exact: true })).toBeVisible()
  await expect(tabMenu.getByText('Save as artifact', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')

  const previewResizeHandle = page.getByRole('separator', { name: 'Resize right panel' })
  const previewResizeHandleBounds = await previewResizeHandle.boundingBox()
  expect(previewResizeHandleBounds).not.toBeNull()
  await page.mouse.move(
    previewResizeHandleBounds!.x + previewResizeHandleBounds!.width / 2,
    previewResizeHandleBounds!.y + previewResizeHandleBounds!.height / 2
  )
  await page.mouse.down()
  await page.mouse.move(previewResizeHandleBounds!.x - 400, previewResizeHandleBounds!.y + 20)
  await page.mouse.up()

  await page.getByRole('tab', { name: 'Files' }).click()
  await openLocalFile(page, HTML_FILE_NAME)
  const tools = page.locator('[data-browser-file-tools]:visible')
  await expect(tools.getByRole('button', { name: 'Versions' })).toHaveCount(0)
  await tools.getByRole('button', { name: 'Show HTML source' }).click()
  await expect(page.getByRole('textbox', { name: 'Source', exact: true }).first()).toContainText(
    'Local HTML context menu fixture'
  )
  if (process.env.EB_EVIDENCE)
    await page.screenshot({ path: process.env.EB_EVIDENCE + '/Desktop-local-source.png' })
  await tools.getByRole('button', { name: 'Show rendered HTML' }).click()
  await app.setMainWindowZoomFactor(1.25)
  try {
    const localHtmlFrame = await htmlGuest(page)
    await expect(
      localHtmlFrame.getByRole('heading', { name: 'Local HTML context menu fixture' })
    ).toBeVisible()
    await localHtmlFrame
      .getByText('Local native context area', { exact: true })
      .click({ button: 'right' })
    await page.waitForTimeout(300)
    await expect(page.getByTestId('preview-content-context-menu')).toBeHidden()

    const localHtmlHeading = localHtmlFrame.getByRole('heading', {
      name: 'Local HTML context menu fixture'
    })
    const frameClick = { x: 8, y: 10 }
    const localHtmlHeadingBounds = await localHtmlHeading.boundingBox()
    const hostBounds = await page.locator('webview:visible').boundingBox()
    expect(hostBounds).not.toBeNull()
    expect(localHtmlHeadingBounds).not.toBeNull()
    await localHtmlHeading.click({ button: 'right', position: frameClick })
    await expectContentMenu(page, ['Copy path', 'Download', 'Save as artifact'])
    const menuBounds = await page.getByTestId('preview-content-context-menu').boundingBox()
    expect(menuBounds).not.toBeNull()
    expect(
      Math.abs(menuBounds!.x - (hostBounds!.x + localHtmlHeadingBounds!.x + frameClick.x))
    ).toBeLessThanOrEqual(1)
    expect(
      Math.abs(menuBounds!.y - (hostBounds!.y + localHtmlHeadingBounds!.y + frameClick.y))
    ).toBeLessThanOrEqual(1)
    await page.keyboard.press('Escape')

    await localHtmlFrame.locator('body').evaluate(() => {
      window.location.hash = 'results'
    })
    await expect
      .poll(() => localHtmlFrame.locator('body').evaluate(() => location.hash))
      .toBe('#results')
    await localHtmlHeading.click({ button: 'right', position: frameClick })
    await expectContentMenu(page, ['Copy path', 'Download', 'Save as artifact'])
    await page.keyboard.press('Escape')
  } finally {
    await app.setMainWindowZoomFactor(1)
  }

  await page.getByRole('tab', { name: 'Files' }).click()
  await openLocalFile(page, PDF_FILE_NAME)
  const pdfRegion = page.getByRole('region', { name: `${PDF_FILE_NAME} scrollable preview` })
  const pdfPageClick = { x: 200, y: 160 }
  await expect(pdfRegion).toBeVisible()
  await pdfRegion.click({ button: 'right', position: pdfPageClick })
  const pdfMenu = page.getByTestId('preview-content-context-menu')
  await expect(pdfMenu.getByRole('menuitem')).toHaveText([
    'Copy path',
    'Save as artifact',
    'Open full screen preview',
    'Download',
    'Close'
  ])
  await pdfMenu.getByText('Open full screen preview', { exact: true }).click()
  await expect(page.getByRole('dialog', { name: `Preview ${PDF_FILE_NAME}` })).toBeVisible()

  await pdfRegion.click({ button: 'right', position: pdfPageClick })
  await expect(page.getByTestId('preview-content-context-menu')).not.toContainText(
    'Open full screen preview'
  )
  await page.getByTestId('preview-content-context-menu').getByText('Close', { exact: true }).click()
  await expect(page.getByRole('dialog', { name: `Preview ${PDF_FILE_NAME}` })).toBeHidden()
  await expect(page.getByRole('tab', { name: PDF_FILE_NAME, exact: true })).toBeVisible()

  await pdfRegion.click({ button: 'right', position: pdfPageClick })
  await page.getByTestId('preview-content-context-menu').getByText('Close', { exact: true }).click()
  await expect(page.getByRole('tab', { name: PDF_FILE_NAME, exact: true })).toBeHidden()

  // The 400px drag can collapse the conversation on smaller desktop windows.
  const restore = page.getByRole('button', { name: 'Expand conversation panel' })
  if (await restore.isVisible()) await restore.click()
  await submitPromptViaUi(page, 'Create preview context menu artifacts.')
  await expect(
    page.getByText('Preview context menu artifacts created.', { exact: true })
  ).toBeVisible({
    timeout: 90_000
  })

  await page.getByRole('button', { name: `Preview generated file ${HTML_FILE_NAME}` }).click()
  const managedHtmlFrame = await htmlGuest(page)
  await expect(
    managedHtmlFrame.getByRole('heading', { name: 'HTML context menu fixture' })
  ).toBeVisible()
  const managedPassthrough = managedHtmlFrame.getByText('Managed native context area', {
    exact: true
  })
  await expect(managedPassthrough).toHaveAttribute('data-preview-context-menu-passthrough', '')
  await managedPassthrough.click({
    button: 'right'
  })
  await page.waitForTimeout(300)
  await expect(page.getByTestId('preview-content-context-menu')).toBeHidden()
  await managedHtmlFrame
    .getByRole('heading', { name: 'HTML context menu fixture' })
    .click({ button: 'right' })
  await expectContentMenu(page, ['Provenance', 'View in context'])
  await page.keyboard.press('Escape')

  await page.getByRole('button', { name: 'Preview generated file context-menu.docx' }).click()
  const officeHost = page.locator('[data-office-preview-state="ready"]')
  await expect(officeHost).toBeVisible({ timeout: 90_000 })
  const officeFrame = page.frameLocator('iframe[data-office-preview-frame]')
  await expect(officeFrame.locator('.docx-review-counter')).toHaveText('1 / 1')
  const docxToolbar = officeFrame.locator('.docx-review-toolbar')
  const docxZoom = officeFrame.locator('.docx-review-zoom')
  const docxToolbarBounds = await docxToolbar.boundingBox()
  const docxZoomBounds = await docxZoom.boundingBox()
  expect(docxToolbarBounds).not.toBeNull()
  expect(docxZoomBounds).not.toBeNull()
  expect(
    docxToolbarBounds!.x + docxToolbarBounds!.width - docxZoomBounds!.x - docxZoomBounds!.width
  ).toBeLessThan(20)
  await docxToolbar.evaluate((element) => {
    element.style.width = '480px'
  })
  const narrowToolbarBounds = await docxToolbar.boundingBox()
  const narrowZoomBounds = await docxZoom.boundingBox()
  expect(narrowToolbarBounds).not.toBeNull()
  expect(narrowZoomBounds).not.toBeNull()
  expect(
    narrowToolbarBounds!.x +
      narrowToolbarBounds!.width -
      narrowZoomBounds!.x -
      narrowZoomBounds!.width
  ).toBeLessThan(20)
  await docxToolbar.evaluate((element) => {
    element.style.width = ''
  })
  await officeFrame.getByRole('button', { name: 'Zoom in' }).focus()
  await page.keyboard.press('Enter')
  await expect(officeFrame.getByRole('button', { name: 'Reset zoom' })).toHaveText('125%')
  await officeFrame.getByRole('button', { name: 'Reset zoom' }).click()
  const officePassthrough = officeFrame.getByText('Office native context area', { exact: true })
  await officeFrame.locator('body').evaluate((body) => {
    const target = document.createElement('div')
    target.dataset.previewContextMenuPassthrough = ''
    target.textContent = 'Office native context area'
    body.prepend(target)
  })
  await officePassthrough.click({ button: 'right' })
  await page.waitForTimeout(300)
  await expect(page.getByTestId('preview-content-context-menu')).toBeHidden()
  await officePassthrough.evaluate((target) => target.remove())
  await officeFrame.locator('body').click({ button: 'right', position: { x: 40, y: 40 } })
  await expectContentMenu(page, ['Provenance', 'View in context'])
  await page.keyboard.press('Escape')

  await page.getByRole('button', { name: 'Preview generated file context-menu.xlsx' }).click()
  const spreadsheetHost = page.locator('[data-office-preview-state="ready"]')
  await expect(spreadsheetHost).toBeVisible({ timeout: 90_000 })
  const spreadsheetFrame = page.frameLocator('iframe[data-office-preview-frame]')
  const spreadsheet = spreadsheetFrame.locator('.excel-wrapper')
  await expect(spreadsheet).toBeVisible({ timeout: 90_000 })
  await expect(spreadsheet.locator('.table-wrapper')).toBeVisible()
  await expect(spreadsheetFrame.getByRole('button', { name: 'Reset zoom' })).toHaveText('100%')
  await spreadsheetFrame.getByRole('button', { name: 'Zoom in' }).click()
  await expect(spreadsheetFrame.getByRole('button', { name: 'Reset zoom' })).toHaveText('110%')
  await spreadsheetFrame.getByRole('button', { name: 'Reset zoom' }).click()
  const spreadsheetBounds = await spreadsheet.boundingBox()
  expect(spreadsheetBounds).not.toBeNull()
  const spreadsheetClick = { x: 140, y: 90 }
  await spreadsheet.click({ button: 'right', position: spreadsheetClick })
  await expectContentMenu(page, ['Provenance', 'View in context'])
  const spreadsheetMenuBounds = await page.getByTestId('preview-content-context-menu').boundingBox()
  expect(spreadsheetMenuBounds).not.toBeNull()
  expect(
    Math.abs(spreadsheetMenuBounds!.x - (spreadsheetBounds!.x + spreadsheetClick.x))
  ).toBeLessThanOrEqual(2)
  expect(
    Math.abs(spreadsheetMenuBounds!.y - (spreadsheetBounds!.y + spreadsheetClick.y))
  ).toBeLessThanOrEqual(2)
})

test('S01 S15 S17 host-local HTML and a project attachment retain different views across online navigation', async ({
  app,
  browser
}, info) => {
  test.setTimeout(150000)
  const root = process.env.EB_EVIDENCE || info.outputDir
  const web = await browser.newPage({ viewport: { width: 1240, height: 840 } })
  const pages: string[] = []
  const server = createServer((req, res) => {
    pages.push(req.url || '')
    res
      .writeHead(200, { 'Content-Type': 'text/html;charset=utf-8', 'X-Frame-Options': 'DENY' })
      .end(
        '<title>Review</title><style>body{margin:0;font:16px system-ui}h1{margin:0;padding:32px;background:#164369;color:white}</style><h1>Review</h1><p>Reading position confirmed</p>'
      )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address()
  if (!port || typeof port === 'string') throw Error()
  const article = 'http://127.0.0.1:' + port.port + '/review.html'
  const directory = await app.createTestDirectory('local-handbook')
  const local = 'local-handbook.htm'
  const managed = 'appendix.html'
  const html =
    '<!doctype html><title>Handbook</title><style>body{margin:0}button{display:block;width:200px;height:50px}</style>' +
    '<button onclick="document.querySelector(\'input\').checked=true;window.scrollTo(0,500)">Remember</button><input type="checkbox"><div style="height:450px"></div>\n' +
    '<button style="position:fixed;top:80px" onclick="location.href=\'' +
    article +
    "?y='+scrollY+'&amp;value='+document.querySelector('input').checked\">Read review</button>\n" +
    '<script>window.addEventListener("load",()=>document.getElementById("result").textContent="Ready")</script>\n' +
    '<output id="result"></output>\n' +
    Array.from({ length: 320 }, (_, i) => '<p>Reference ' + i + '</p>').join('\n')
  try {
    await writeFile(join(directory, local), html)
    await app.completeOnboarding()
    const desktop = await app.configureFakeAgent()
    await createProjectViaUi(desktop, 'Handbook')
    await desktop.locator('input[type=file][multiple]').setInputFiles({
      name: managed,
      mimeType: 'text/html',
      buffer: Buffer.from('<h1>Appendix</h1>')
    })
    await expect(
      desktop.getByRole('button', { name: 'Remove attachment ' + managed })
    ).toBeVisible()
    await sendPrompt(desktop, 'Review the appendix', 'Deterministic reply:')
    await web.goto(await app.authenticatedWebUrl())
    await openProjectSession(web, 'Handbook', 'Review the appendix')
    for (const [label, page] of [
      ['Desktop', desktop],
      ['Web', web]
    ] as const) {
      pages.length = 0
      await page.getByRole('button', { name: 'Preview uploaded attachment ' + managed }).click()
      const bar = page.locator('[data-browser-navigation]:visible')
      const field = bar.getByRole('textbox')
      const tools = page.locator('[data-browser-file-tools]:visible')
      const source = tools.getByRole('button', { name: 'Show HTML source' })
      const render = tools.getByRole('button', { name: 'Show rendered HTML' })
      const surface = page.locator('webview:visible,[data-hosted-browser][data-ready=true]:visible')
      await expect(render).toHaveAttribute('aria-pressed', 'true')
      await openLocalBrowserAt(page, directory)
      await openLocalFile(page, local)
      const file = page.getByRole('tab', { name: local, exact: true })
      const project = page.getByRole('tab', { name: managed, exact: true })
      await expect(field).toHaveValue(new RegExp(local + '$'))
      await expect(surface).toBeVisible()
      await expect(tools.getByRole('button', { name: 'Versions' })).toHaveCount(0)
      await expect(tools.getByRole('button', { name: /File actions for/ })).toHaveCount(0)
      const more = bar.getByRole('button', { name: 'More browser actions' })
      const menu = page.getByRole('menu')
      const command = (name: string): Locator => menu.getByRole('menuitem', { name, exact: true })
      await more.click()
      await expect(command('Copy path')).toBeVisible()
      await expect(command('Find')).toBeVisible()
      await expect(
        menu.getByRole('menuitem', { name: /Reopen closed tab|Add resource|History/ })
      ).toHaveCount(0)
      const zoom = ['Zoom out', 'Reset zoom', 'Zoom in'].map(command)
      const bounds = await Promise.all(zoom.map((item) => item.boundingBox()))
      expect(bounds[0]!.height).toBeLessThanOrEqual((await command('Find').boundingBox())!.height)
      expect(bounds[0]!.x).toBeLessThan(bounds[1]!.x)
      expect(bounds[1]!.x).toBeLessThan(bounds[2]!.x)
      expect(new Set(bounds.map((box) => box!.y)).size).toBe(1)
      await page.screenshot({ path: join(root, label + '-menu.png'), animations: 'disabled' })
      await page.keyboard.press('Escape')
      await surface.click({ button: 'right', position: { x: 245, y: 150 } })
      await expect(command('Copy path')).toBeVisible()
      await expect(command('Built-in browser')).toBeVisible()
      await page.screenshot({ path: join(root, label + '-context.png'), animations: 'disabled' })
      await command('Zoom in').click()
      await more.click()
      await expect(command('Reset zoom')).toContainText('110%')
      await command('Reset zoom').click()
      if (page === desktop) {
        await expect
          .poll(() =>
            page
              .context()
              .pages()
              .some((p) => p.url().includes('local-handbook.htm'))
          )
          .toBe(true)
        const guest = page
          .context()
          .pages()
          .find((p) => p.url().includes('local-handbook.htm'))!
        await expect(guest.locator('#result')).toHaveText('Ready')
      }
      await surface.click({ position: { x: 45, y: 30 } })
      await source.click()
      const code = page.getByRole('textbox', { name: 'Source', exact: true }).first()
      await expect(code).toContainText('Remember')
      const position = (amount = 0): Promise<number> => sourceScroll(code, amount)
      const y = await position(405)
      expect(y).toBeGreaterThan(0)
      await field.fill(article)
      await expect(source).toHaveAttribute('aria-pressed', 'true')
      await field.press('Escape')
      await expect(field).toHaveValue(new RegExp(local + '$'))
      await project.click()
      await expect(render).toHaveAttribute('aria-pressed', 'true')
      await expect(field).toHaveValue(managed)
      await file.click()
      await expect(source).toHaveAttribute('aria-pressed', 'true')
      expect(await position()).toBe(y)
      await page.screenshot({
        path: join(root, label + '-disk-source.png'),
        animations: 'disabled'
      })
      await field.fill(article)
      await field.press('Enter')
      await expect(field).toHaveValue(article)
      await expect(surface).toBeVisible()
      await expect(
        page.locator('[data-browser-surface]:visible [data-browser-file-tools]')
      ).toHaveCount(0)
      const gap = async (): Promise<number> => {
        const box = await surface.boundingBox()
        const top = await bar.boundingBox()
        return Math.abs(box!.y - top!.y - top!.height)
      }
      await expect.poll(gap).toBeLessThanOrEqual(1)
      await surface.click({ button: 'right', position: { x: 75, y: 45 } })
      await expect(command('Copy link')).toBeVisible()
      await expect(command('Copy path')).toHaveCount(0)
      await expect(command('Download')).toHaveCount(0)
      await expect(command('Find')).toBeVisible()
      await page.keyboard.press('Escape')
      await project.click()
      await expect(render).toHaveAttribute('aria-pressed', 'true')
      await page.getByRole('tab', { name: 'Review', exact: true }).click()
      await expect(field).toHaveValue(article)
      await bar.getByRole('button', { name: 'Back', exact: true }).click()
      await expect(source).toHaveAttribute('aria-pressed', 'true')
      expect(await position()).toBe(y)
      await render.click()
      await expect(surface).toBeVisible()
      await surface.click({ position: { x: 45, y: 100 } })
      await expect.poll(() => pages).toContain('/review.html?y=500&value=true')
      await expect(field).toHaveValue(article + '?y=500&value=true')
      if (page === web)
        await expect
          .poll(() =>
            surface.evaluate(
              (canvas: HTMLCanvasElement) =>
                canvas.getContext('2d')!.getImageData(10, 10, 1, 1).data[0]
            )
          )
          .toBeLessThan(40)
      else
        await expect
          .poll(() =>
            page
              .context()
              .pages()
              .some((p) => p.url() === article + '?y=500&value=true')
          )
          .toBe(true)
      await page.screenshot({
        path: join(root, label + '-disk-review.png'),
        animations: 'disabled'
      })
      expect(await readFile(join(directory, local), 'utf8')).toBe(html)
      console.log(label, 'source position', y, 'reading state', pages)
    }
  } finally {
    await web.close()
    server.close()
  }
})
