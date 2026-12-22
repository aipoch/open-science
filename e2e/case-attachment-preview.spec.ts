import { expect, type Locator, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import sharp from 'sharp'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test as base } from './fixtures/electron-app'
import { createManagedPreviewProtocolHandler } from '../src/main/managed-preview-handler'
import { ManagedPreviewResources } from '../src/main/managed-preview-resources'
import { readPackageArchive, writePackageArchive } from '../src/main/session-package/archive'

const title = 'Rainfall and river discharge'
const noteHeading = 'Monitoring stations'
const dataName =
  'station-observations-repeated-measurements-across-the-floodplain-and-all-downstream-stations.txt'
const observations = 'Station A: 18 mm rain, 42 cubic metres per second.'
const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

async function makeArchive(gate: string, introductionFormat: 'md' | 'html'): Promise<Buffer> {
  const directory = join(dirname(gate), 'package')
  const manifest = await readPackageArchive(
    'src/main/session-package/fixtures/session-package-v0.31.1-minimal.science',
    directory
  )
  const attachments = join(directory, 'attachment')
  await mkdir(attachments)
  const plot = await sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
    <rect width="640" height="360" fill="#e9f2f2"/>
    <g font-family="sans-serif" fill="#183b47"><text x="42" y="55" font-size="27">River discharge</text><text x="43" y="82" font-size="15">Daily observations · m³/s</text></g>
    <path d="M46 270H600 M46 210H600 M46 150H600" fill="none" stroke="#c4d9d9"/>
    <path d="M46 264 L105 245 L161 249 L215 226 L269 179 L325 123 L380 147 L435 194 L488 211 L544 220 L600 245 L600 288 H46Z" fill="#8bc7bd"/>
    <path d="M46 264 L105 245 L161 249 L215 226 L269 179 L325 123 L380 147 L435 194 L488 211 L544 220 L600 245" fill="none" stroke="#176b66" stroke-width="4"/>
    <g font-family="sans-serif" fill="#31595d" font-size="14"><text x="46" y="315">Day 1</text><text x="302" y="315">Day 6</text><text x="551" y="315">Day 11</text></g>
  </svg>`)
  )
    .png()
    .toBuffer()
  await writeFile(gate + '.png', plot)
  const markdown = Buffer.from(
    `# ${noteHeading}

The field team measured rainfall and river discharge at three stations.

![River discharge in the introduction](./attachment/river-discharge.png)

[Read the station observations](./${dataName})
`
  )
  const html = Buffer.from(`<!doctype html>
    <html>
      <head>
        <style>
          .observations { color: rgb(23, 107, 102); background-image: url(https://preview-fixture.invalid/stylesheet); }
        </style>
        <script src="https://preview-fixture.invalid/external.js"></script>
        <link rel="stylesheet" href="https://preview-fixture.invalid/style.css">
      </head>
      <body>
        <style>body { font: 16px system-ui; color:#183b47; margin:1rem } img { display:block; max-width:100% } button { padding:0.4rem } </style>
        <h1>${noteHeading}</h1>
        <button style="width:94px;height:36px" onclick="this.textContent='18 mm';this.style.background='#14cc44'">1.8 cm</button>
        <a href="#summary">Jump to measurement summary</a>
        <table tabindex="-1" id="summary" class="observations">
          <caption>Measurement summary</caption><tr><th>Station</th><td>A</td></tr>
        </table>
        <img onload="if(this.naturalWidth===640)document.querySelector('button').style.background='#2360cb'" alt="River discharge in the introduction" src="attachment/river-discharge.png"
          srcset="https://preview-fixture.invalid/srcset 2x">
        <img hidden alt="External image" src="https://preview-fixture.invalid/external.png">
        <a href="./attachment/${encodeURIComponent(dataName)}">Read the station observations</a>
      </body>
    </html>`)
  const sources = [
    introductionFormat === 'html'
      ? { name: 'introduction.html', mimeType: 'text/html', bytes: html }
      : { name: 'introduction.md', mimeType: 'text/markdown', bytes: markdown },
    { name: dataName, mimeType: 'text/plain', bytes: Buffer.from(observations) },
    { name: 'river-discharge.png', mimeType: 'image/png', bytes: plot }
  ]
  const files = []
  for (const { name, mimeType, bytes } of sources) {
    await writeFile(join(attachments, name), bytes)
    files.push({
      id: 'att_' + files.length,
      name,
      originalName: name,
      categoryId: null,
      mimeType,
      size: bytes.length,
      sha256: sha256(bytes),
      addedAt: '2026-01-01T00:00:00Z'
    })
  }
  await writeFile(
    join(attachments, 'attachment.json'),
    JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      projectId: manifest.source.projectId,
      sessionId: manifest.source.sessionId,
      categories: [],
      ...(introductionFormat === 'html' ? { introductionFormat } : {}),
      files
    })
  )
  await writeFile(
    join(directory, 'manifest.json'),
    JSON.stringify({
      ...manifest,
      requiredFeatures:
        introductionFormat === 'html'
          ? ['attachment', 'attachment-introduction-html-v1']
          : ['attachment']
    })
  )
  const archive = gate + '.science'
  await writePackageArchive(directory, archive)
  return readFile(archive)
}

const test = base.extend<{
  introductionFormat: 'md' | 'html'
  catalog: { gate: string; bytes: Buffer }
}>({
  introductionFormat: ['html', { option: true }],
  catalog: [
    async ({ introductionFormat }, runFixture, info) => {
      const gate = info.outputPath('catalog')
      await mkdir(dirname(gate), { recursive: true })
      const bytes = await makeArchive(gate, introductionFormat)
      await writeFile(gate, '')
      const old = process.env.OPEN_SCIENCE_E2E_USE_CASE_GATE
      process.env.OPEN_SCIENCE_E2E_USE_CASE_GATE = gate
      try {
        await runFixture({ gate, bytes })
      } finally {
        if (old === undefined) delete process.env.OPEN_SCIENCE_E2E_USE_CASE_GATE
        else process.env.OPEN_SCIENCE_E2E_USE_CASE_GATE = old
      }
    },
    { auto: true }
  ]
})
base.use({ channel: process.env.OPEN_SCIENCE_E2E_BROWSER_CHANNEL })
test.use({ windowMode: 'normal', channel: process.env.OPEN_SCIENCE_E2E_BROWSER_CHANNEL })

// Exercise the managed response without relying on Electron's navigation guard or the app's CSP.
base('blocks script and meta refresh navigation inside HTML introductions', async ({ page }) => {
  const resources = new ManagedPreviewResources({ resolvePath: async () => '' })
  const frame = await resources.acquire(1, { source: 'html-draft-frame', path: 'draft.html' })
  const response = await createManagedPreviewProtocolHandler(resources)(new Request(frame.url))
  const body = await response.text()
  resources.releaseOwner(1)
  const requests: string[] = []
  await page.route('**/*', (route) => {
    if (route.request().url() === 'https://preview.invalid/')
      return route.fulfill({ headers: Object.fromEntries(response.headers), body })
    requests.push(route.request().url())
    return route.abort()
  })
  const blocked = new Set<string>()
  page.on('console', (message) => {
    const target = message.text().match(/https:\/\/(script|refresh)\.invalid/)
    if (target && message.text().includes('frame-src')) blocked.add(target[1])
  })
  for (const html of [
    `<script>location.replace('https://script.invalid/')</script>`,
    '<meta http-equiv="refresh" content="0;url=https://refresh.invalid/">'
  ]) {
    await page.evaluate((html) => {
      const iframe = document.createElement('iframe')
      iframe.sandbox.add('allow-scripts')
      iframe.src = 'https://preview.invalid/#test'
      window.addEventListener('message', (event) => {
        if (event.source === iframe.contentWindow && event.data?.htmlDraftFrame === 'test')
          event.ports[0].postMessage({ parts: [html] })
      })
      document.body.append(iframe)
    }, html)
  }
  await expect.poll(() => blocked.size + requests.length).toBe(2)
  expect(requests).toEqual([])
})

async function serveTeam(
  bytes: Buffer,
  features = ['attachment']
): Promise<{ origin: string; downloads: () => number; close: () => Promise<void> }> {
  const item = {
    id: 'case-river',
    name: title,
    code: 'RIVER',
    description: 'Daily measurements from three river monitoring stations.',
    created_at: '2026-01-01T00:00:00Z',
    size_bytes: bytes.length,
    sha256: sha256(bytes),
    owner: { id: 'field-team', display_name: 'Field research team' },
    summary: {
      schema_version: 1,
      features,
      file_count: 3,
      total_bytes: bytes.length,
      excluded_files: 0,
      omission_count: 0,
      omissions: []
    }
  }
  let downloads = 0
  const server = createServer((req, res) => {
    const path = req.url!.split('?')[0]
    if (path === '/download.science' && !req.headers.authorization) {
      downloads++
      res.writeHead(200, { 'content-length': bytes.length }).end(bytes)
      return
    }
    if (req.headers.authorization !== 'Bearer fixture-access') {
      res.writeHead(401).end()
      return
    }
    const responses: Record<string, unknown> = {
      '/api/me/bootstrap': {
        user: { id: 'reader', display_name: 'Case reader', org_id: 'field-team' },
        device: { id: 'e2e' },
        models: []
      },
      '/api/me/usage': {
        scale: 1,
        org_wallet: { balance_mp: 100 },
        member_allowance: { unlimited: true, limit_mp: null, remaining_mp: null },
        effective: { remaining_mp: 100 }
      },
      '/api/cases': { items: [item], total: 1, page: 1, page_size: 20 },
      '/api/cases/case-river': { case: item },
      '/api/cases/case-river/download': {
        ...item,
        url: origin + '/download.science',
        expires_at: new Date(Date.now() + 60000).toISOString()
      }
    }
    if (!(path in responses)) {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(responses[path]))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('Missing Team fixture port')
  const origin = 'http://127.0.0.1:' + address.port
  return {
    origin,
    downloads: () => downloads,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((e) => (e ? reject(e) : resolve()))
        server.closeAllConnections()
      })
  }
}

const existingRecords = (page: Page): Promise<{ projects: string[]; sessions: string[] }> =>
  page.evaluate(async () => ({
    projects: (await window.api.projects.list()).map(({ id }) => id).sort(),
    sessions: (await window.api.sessions.list()).sessions.map(({ id }) => id).sort()
  }))

for (const source of ['official', 'team'] as const) {
  const scenario = source === 'team' ? test.extend({ introductionFormat: 'md' }) : test
  scenario(
    source === 'official'
      ? 'official case attachments open, switch and collapse in the marketplace dialog'
      : 'team case attachments load once and return focus to the marketplace card',
    async ({ app, catalog, introductionFormat }, testInfo) => {
      const team = source === 'team' ? await serveTeam(catalog.bytes) : undefined
      try {
        await app.completeOnboarding()
        if (team) await app.restoreTeamFixtureSession(team.origin)
        const page = app.page
        await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
        await app.isolatedDataRoot()
        const before = await existingRecords(page)
        await page.route('**/example-1/cover.png', (route) =>
          route.fulfill({ path: catalog.gate + '.png', contentType: 'image/png' })
        )
        await app.setMainWindowSizeAndViewport(1440, 720)
        await page.getByRole('button', { name: 'Browse all examples' }).click()
        if (team) await page.getByRole('tab', { name: 'team', exact: true }).click()
        const card = page.getByRole('article', { name: title, exact: true })
        const opener = card.getByRole('button', { name: team ? 'Details' : title, exact: true })
        await expect(opener).toBeVisible()
        await opener.click()
        const dialog = page.getByRole('dialog', {
          name: team ? title : 'Case details',
          exact: true
        })
        const banner = dialog.getByRole('button', {
          name: /^(science|session) package attachments?$/i
        })
        await expect(banner).toHaveAttribute('aria-expanded', 'false')
        const bounds = (): Promise<{ width: number; height: number }> =>
          dialog.evaluate((node) => ({ width: node.clientWidth, height: node.clientHeight }))
        const initial = await bounds()
        if (team) expect(team.downloads()).toBe(0)
        await banner.click()
        const guest = (): Page | undefined =>
          page
            .context()
            .pages()
            .find(
              (p) =>
                p.url().startsWith('open-science-preview://app-') &&
                p.url().includes('/introduction.html')
            )
        if (introductionFormat === 'html')
          await expect.poll(() => !!guest(), { timeout: 15000 }).toBe(true)
        const frame = guest()!
        const report = introductionFormat === 'html' ? frame : dialog
        const note = report.getByRole('heading', { name: noteHeading, exact: true })
        const noteName = 'introduction.' + introductionFormat
        const noteTab = dialog.getByRole('tab', { name: noteName, exact: true })
        const dataTab = dialog.getByRole('tab', { name: dataName, exact: true })
        const inlineImage = report.locator('img[alt="River discharge in the introduction"]')
        const expectInlineImage = async (): Promise<void> => {
          await expect
            .poll(() => inlineImage.evaluate((image: HTMLImageElement) => image.naturalWidth))
            .toBe(640)
          await inlineImage.click()
          await expect(
            dialog.getByRole('tab', { name: 'river-discharge.png', exact: true })
          ).toHaveAttribute('aria-selected', 'true')
          await expect(
            dialog.getByRole('img', { name: 'river-discharge.png', exact: true })
          ).toHaveJSProperty('naturalWidth', 640)
          await page.screenshot({ path: testInfo.outputPath(source + '-image.png') })
          await noteTab.click()
          await expect(note).toBeVisible()
        }
        const dataRow = dialog.getByRole('button', { name: dataName, exact: true })
        const dataPreview = dialog.getByText(observations, { exact: false }).last()
        const closeDetails = async (): Promise<void> => {
          await dialog.getByRole('button', { name: 'Close', exact: true }).first().click()
          await expect(dialog).toHaveCount(0)
          await expect(opener).toBeFocused()
          expect(await existingRecords(page)).toEqual(before)
        }
        if (team) {
          await expect(note).toBeVisible()
          await expectInlineImage()
          await report.getByRole('link', { name: 'Read the station observations' }).click()
          await expect(dataTab).toHaveAttribute('aria-selected', 'true')
          await expect(dataPreview).toBeVisible()
          await noteTab.click()
          await expect(note).toBeVisible()
          expect(team.downloads()).toBe(1)
          await closeDetails()
          return
        }
        const downloads = async (): Promise<number> =>
          (await readFile(catalog.gate + '.package-requests', 'utf8').catch(() => ''))
            .trim()
            .split('\n')
            .filter(Boolean).length
        const caseTitle = dialog.getByRole('heading', { name: title, exact: true })
        const header = dialog.locator('[data-case-dialog-header]')
        const expectTitleAboveBanner = async (): Promise<void> => {
          await dialog.evaluate(async (element) => {
            await Promise.allSettled(element.getAnimations().map((animation) => animation.finished))
          })
          await expect
            .poll(async () => {
              const heading = (await caseTitle.boundingBox())!
              return (await banner.boundingBox())!.y - heading.y - heading.height
            })
            .toBeGreaterThanOrEqual(-1)
          await expect(header.getByRole('heading', { name: title, exact: true })).toBeVisible()
          await expect(header).toHaveCSS('border-bottom-width', '0px')
          await expect(header).not.toHaveCSS('box-shadow', 'none')
        }
        await expect(note).toBeVisible()
        await expect.poll(async () => (await bounds()).width).toBeGreaterThan(initial.width + 100)
        await expect.poll(async () => (await bounds()).height).toBeGreaterThan(initial.height)
        expect(
          (await dialog.locator('[data-browser-navigation]').boundingBox())!.x
        ).toBeGreaterThan((await banner.boundingBox())!.x + (await banner.boundingBox())!.width - 2)
        await expect(dialog).toHaveCSS('transition-duration', '0.18s')
        await expectTitleAboveBanner()
        const topBar = (await header.boundingBox())!
        const previewPanel = dialog.getByRole('region', { name: noteName, exact: true })
        const preview = (await previewPanel.boundingBox())!
        expect(preview.y).toBeGreaterThanOrEqual(topBar.y + topBar.height - 1)
        expect(preview.x + preview.width).toBeLessThanOrEqual(topBar.x + topBar.width + 1)
        const listResize = dialog.getByRole('separator', { name: 'Resize attachments panel' })
        await expect(listResize).toBeVisible({ timeout: 3000 })
        expect(preview.width / topBar.width).toBeCloseTo(0.4, 2)
        const resize = dialog.getByRole('separator', { name: 'Resize right panel' })
        await expect(resize).toHaveAttribute('aria-orientation', 'vertical', { timeout: 3000 })
        await expect(resize).toHaveCSS('cursor', 'grab')
        const dragHandle = async (locator: Locator, dx: number, dy: number): Promise<void> => {
          await locator.hover()
          const handle = (await locator.boundingBox())!
          const x = handle.x + handle.width / 2
          const y = handle.y + handle.height / 2
          await page.mouse.move(x, y)
          await page.mouse.down()
          await page.mouse.move(x + dx, y + dy, { steps: 6 })
          await page.mouse.up()
        }
        const attachmentList = dialog.locator(
          `[id="${await listResize.getAttribute('aria-controls')}"]`
        )
        const listHeight = async (): Promise<number> =>
          attachmentList.evaluate((list) => list.clientHeight)
        const initialListHeight = await listHeight()
        await dragHandle(listResize, 0, -48)
        await expect.poll(listHeight).toBeLessThan(initialListHeight)
        const reducedListHeight = await listHeight()
        await listResize.press('ArrowDown')
        await expect.poll(listHeight).toBeGreaterThan(reducedListHeight)
        await listResize.press('ArrowDown')
        await dragHandle(resize, -280, 0)
        const previewWidth = async (): Promise<number> => (await previewPanel.boundingBox())!.width
        await expect.poll(previewWidth).toBeGreaterThan(preview.width + 200)
        const draggedWidth = await previewWidth()
        await resize.press('ArrowRight')
        await expect.poll(previewWidth).toBeLessThan(draggedWidth)
        await expect(note).toBeVisible()
        await expect(dataRow).toHaveAttribute('title', dataName)
        const dataSize = `${Buffer.byteLength(observations)} B`
        await expect(dataRow).toHaveAccessibleDescription(dataSize)
        const fileName = dataRow.getByTestId('file-name-root')
        await expect(fileName.getByTestId('file-name-ellipsis')).toBeVisible()
        await expect(fileName.getByTestId('file-name-tail')).toBeVisible()
        await expect(fileName.getByTestId('file-name-extension')).toHaveText('.txt')
        expect(
          (await dataRow.getByText(dataSize, { exact: true }).boundingBox())!.y
        ).toBeGreaterThan((await fileName.boundingBox())!.y)
        const units = frame.getByRole('button', { name: '1.8 cm' })
        await units.click()
        const reading = frame.getByRole('button', { name: '18 mm' })
        await expect(reading).toBeVisible()
        const stationLink = frame.getByRole('link', { name: 'Read the station observations' })
        await stationLink.evaluate((link: HTMLElement) => link.click())
        await expect(dialog.getByRole('tab')).toHaveCount(1)
        await page.screenshot({ path: testInfo.outputPath('official-introduction.png') })
        await expectInlineImage()
        await expect(reading).toBeVisible()
        const table = frame.getByRole('table', { name: 'Measurement summary' })
        await expect(table).toHaveCSS('color', 'rgb(23, 107, 102)')
        await frame.getByRole('link', { name: 'Jump to measurement summary' }).click()
        await expect(table).toBeFocused()
        const external = await frame.evaluate(() =>
          performance
            .getEntriesByType('resource')
            .map((e) => e.name)
            .filter((n) => n.startsWith('https://preview-fixture.invalid/'))
            .map((url) => new URL(url).pathname)
        )
        expect(new Set(external)).toEqual(
          new Set(['/external.js', '/style.css', '/stylesheet', '/external.png'])
        )
        await dataRow.click()
        await expect(dataPreview).toBeVisible()
        await expect(dataTab).toHaveAttribute('aria-selected', 'true')
        await expect(noteTab).toHaveAttribute('aria-selected', 'false')
        await expect(dialog.getByRole('tab')).toHaveCount(2)
        await expect(dialog.getByRole('tab', { name: 'river-discharge.png' })).toHaveCount(0)
        expect(await downloads()).toBe(1)
        await noteTab.click()
        await expect(reading).toBeVisible()
        await dialog.locator('webview:visible').focus()
        await stationLink.focus()
        await expect(stationLink).toBeFocused()
        await app.pressSourcePreviewShortcut(frame.url(), 'Enter')
        await expect(dataPreview).toBeVisible()
        await expect(dataTab).toHaveCount(1)
        await dialog.getByRole('button', { name: 'river-discharge.png', exact: true }).click()
        await expect(dataTab).toHaveCount(0)
        await expect(dialog.getByRole('tab')).toHaveCount(2)
        const plot = dialog.getByRole('img', { name: 'river-discharge.png', exact: true })
        await expect
          .poll(() => plot.evaluate((image: HTMLImageElement) => image.naturalWidth))
          .toBe(640)
        await banner.click()
        await expect.poll(bounds).toEqual(initial)
        await expect(dialog.getByText(observations, { exact: false })).toHaveCount(0)
        await expect(banner).toBeFocused()
        await page.keyboard.press('Enter')
        await expect.poll(() => !!guest()).toBe(true)
        await expect(guest()!.getByRole('heading', { name: noteHeading })).toBeVisible()
        await page.setViewportSize({ width: 900, height: 850 })
        await expect(resize).toHaveCount(0)
        await expect(listResize).toBeVisible()
        const attachmentRegion = dialog.getByRole('region', {
          name: /^(science|session) package attachments?$/i
        })
        await expect
          .poll(async () => {
            const [listBounds, panelBounds] = await Promise.all([
              attachmentRegion.boundingBox(),
              attachmentRegion.locator('..').boundingBox()
            ])
            return listBounds!.height / panelBounds!.height
          })
          .toBeLessThanOrEqual(0.61)
        await expect(previewPanel.locator('..')).toHaveCSS('touch-action', 'auto')
        await expect
          .poll(async () => (await previewPanel.boundingBox())!.y - (await banner.boundingBox())!.y)
          .toBeGreaterThan(0)
        await closeDetails()
      } finally {
        await team?.close()
      }
    }
  )
}

test('marketplace hides unavailable official and team attachments without downloading packages', async ({
  app,
  catalog
}, testInfo) => {
  const team = await serveTeam(
    await readFile('src/main/session-package/fixtures/session-package-v0.31.1-minimal.science'),
    []
  )
  try {
    await app.completeOnboarding()
    await app.restoreTeamFixtureSession(team.origin)
    const page = app.page
    await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
    await app.setMainWindowSizeAndViewport(1440, 960)
    await page.route('**/usecases/**/cover.png', (route) =>
      route.fulfill({ path: catalog.gate + '.png', contentType: 'image/png' })
    )
    await page.getByRole('button', { name: 'Browse all examples' }).click()
    const dialog = page.getByRole('dialog')
    const banner = dialog.getByRole('button', { name: /^(science|session) package attachments?$/i })
    await page
      .getByRole('article', { name: 'Example 2', exact: true })
      .getByRole('button', { name: 'Example 2', exact: true })
      .click()
    await expect(dialog.getByRole('button', { name: 'Import', exact: true })).toBeEnabled()
    await expect(dialog).toHaveAttribute('data-attachment-check', 'unavailable')
    expect(await readFile(catalog.gate + '.probes', 'utf8')).toContain(
      'example-2/attachment/attachment.json'
    )
    await expect(banner).toHaveCount(0)
    await page.screenshot({
      path: testInfo.outputPath('official-no-attachments.png'),
      animations: 'disabled'
    })
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await page.getByRole('tab', { name: 'team', exact: true }).click()
    await page
      .getByRole('article', { name: title, exact: true })
      .getByRole('button', { name: 'Details', exact: true })
      .click()
    await expect(dialog.getByRole('button', { name: 'Import', exact: true })).toBeEnabled()
    await expect(banner).toHaveCount(0)
    await page.screenshot({
      path: testInfo.outputPath('team-no-attachments.png'),
      animations: 'disabled'
    })
    expect(team.downloads()).toBe(0)
    expect(await readFile(catalog.gate + '.package-requests', 'utf8').catch(() => '')).toBe('')
  } finally {
    await team.close()
  }
})

test('local Web reads case attachments, cancels a pending download and hides unavailable attachments', async ({
  app,
  browser,
  catalog
}, testInfo) => {
  await app.completeOnboarding()
  const before = await existingRecords(app.page)
  const web = await browser.newPage({ viewport: { width: 1440, height: 960 } })
  try {
    await web.route('https://statics.aipoch.com/open-science/usecases/**/cover.png', (route) =>
      route.fulfill({ path: catalog.gate + '.png', contentType: 'image/png' })
    )
    await web.goto(await app.authenticatedWebUrl())
    await web.getByRole('button', { name: 'Browse all examples' }).click()
    await web
      .getByRole('article', { name: title, exact: true })
      .getByRole('button', { name: title, exact: true })
      .click()
    const dialog = web.getByRole('dialog', { name: 'Case details', exact: true })
    const banner = dialog.getByRole('button', { name: /^(science|session) package attachments?$/i })
    await rm(catalog.gate)
    await banner.click()
    await expect
      .poll(() => readFile(catalog.gate + '.package-requests', 'utf8').catch(() => ''))
      .toContain('request')
    await banner.click()
    await expect(banner).toHaveAttribute('aria-expanded', 'false')
    await writeFile(catalog.gate, '')
    await writeFile(catalog.gate + '.fail', '')
    await banner.click()
    await expect(dialog.getByText('Could not load case attachments.')).toBeVisible()
    await rm(catalog.gate + '.fail')
    await dialog.getByRole('button', { name: 'Try again' }).click()
    const report = dialog.locator('[data-hosted-browser][data-ready=true]')
    await expect(report).toBeVisible({ timeout: 20000 })
    // The fixture switches the button to blue only after the indexed image decodes at 640px.
    const color = async (channel: number): Promise<number> =>
      report.evaluate((canvas: HTMLCanvasElement, channel) => {
        const { width, height } = canvas
        const bytes = canvas.getContext('2d')!.getImageData(0, 0, width, height).data
        let count = 0
        for (let y = 0; y < Math.min(180, height); y++)
          for (let x = 0; x < Math.min(width, 120); x++) {
            const i = 4 * (y * width + x)
            if (
              bytes[i + channel] > 160 &&
              bytes[i + channel] - bytes[i + 3 - channel] > 65 &&
              bytes[i] < 90
            )
              count++
          }
        return count
      }, channel)
    await expect.poll(() => color(2)).toBeGreaterThan(500)
    await report.click({ position: { x: 45, y: 98 } })
    await expect.poll(() => color(1)).toBeGreaterThan(500)
    await web.screenshot({ path: testInfo.outputPath('local-web-introduction.png') })
    await dialog.getByRole('button', { name: 'river-discharge.png', exact: true }).click()
    await expect
      .poll(() =>
        dialog
          .getByRole('img', { name: 'river-discharge.png' })
          .evaluate((img: HTMLImageElement) => img.naturalWidth)
      )
      .toBe(640)
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await web
      .getByRole('article', { name: 'Example 2', exact: true })
      .getByRole('button', { name: 'Example 2', exact: true })
      .click()
    await expect(dialog.getByRole('button', { name: 'Import', exact: true })).toBeEnabled()
    await expect(dialog).toHaveAttribute('data-attachment-check', 'unavailable')
    expect(await readFile(catalog.gate + '.probes', 'utf8')).toContain(
      'example-2/attachment/attachment.json'
    )
    await expect(banner).toHaveCount(0)
    await web.screenshot({
      path: testInfo.outputPath('local-web-no-attachments.png'),
      animations: 'disabled'
    })
    expect(await existingRecords(app.page)).toEqual(before)
  } finally {
    await web.close()
  }
})
