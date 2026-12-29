import {
  previewTlsCertificate,
  sourceScroll,
  browserSurface,
  guestPage,
  clickBrowserRow
} from './fixtures/preview-source'
import { createServer as createTlsServer } from 'node:tls'
import { connect } from 'node:net'
import { expect, type Locator, type Page } from '@playwright/test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dragIntoTemporaryTabStrip } from './fixtures/conversation'
import { createProjectViaUi } from './fixtures/project'
import { join, resolve } from 'node:path'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { test, launchEnvironment, type ElectronApp } from './fixtures/electron-app'
import { createProject, sendPrompt, openProjectSession } from './certification/helpers'

test.use({ channel: process.env.OPEN_SCIENCE_E2E_BROWSER_CHANNEL })
// Windows needs a presented host for native input to reach the active guest.
if (process.platform === 'win32') test.use({ windowMode: 'normal' })

async function browserDataAction(page: Page, owner: Locator, name: string): Promise<void> {
  await owner.getByRole('button', { name: 'More actions', exact: true }).click()
  await page.getByRole('menuitem', { name, exact: true }).click()
}

async function listenLocal(server: import('node:http').Server): Promise<string> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('Fixture listener unavailable')
  return 'http://127.0.0.1:' + addr.port
}

async function enterWeb(
  app: ElectronApp,
  web: Page,
  project: string,
  prompt: string
): Promise<void> {
  await web.goto(await app.authenticatedWebUrl())
  await openProjectSession(web, project, prompt)
}
async function restartSession(
  app: ElectronApp,
  web: Page | undefined,
  project: string,
  prompt: string,
  existingHost?: Page
): Promise<{ desktop: Page; page: Page }> {
  if (web) await web.goto('about:blank')
  const desktop = web && existingHost ? existingHost : await app.restart()
  if (web) await enterWeb(app, web, project, prompt)
  else await openProjectSession(desktop, project, prompt)
  return { desktop, page: web ?? desktop }
}
async function startProject(app: ElectronApp, project: string): Promise<Page> {
  const desktop = await readyAgent(app)
  await createProject(desktop, project)
  return desktop
}
async function attachHtml(page: Page, name: string, buffer: Buffer): Promise<void> {
  await page
    .locator('input[type=file][multiple]')
    .setInputFiles({ name, mimeType: 'text/html', buffer })
  await expect(page.getByRole('button', { name: 'Remove attachment ' + name })).toBeVisible()
}
async function useDownloadFallback(page: Page): Promise<void> {
  await page.evaluate(() => {
    Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: undefined })
  })
}
async function saveWebDownload(
  page: Page,
  path: string,
  trigger: () => Promise<void>,
  timeout: number
): Promise<string> {
  const pending = page.waitForEvent('download', { timeout })
  await trigger()
  const result = await pending
  await result.saveAs(path)
  return result.suggestedFilename()
}

async function pairedSession(
  app: ElectronApp,
  desktop: Page,
  web: Page,
  project: string,
  prompt: string
): Promise<['Desktop' | 'Web', Page][]> {
  await enterWeb(app, web, project, prompt)
  return [
    ['Desktop', desktop],
    ['Web', web]
  ]
}

async function readyAgent(app: ElectronApp): Promise<Page> {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await expect
    .poll(() => page.evaluate(() => window.api.settings.getPreflight()))
    .toMatchObject({
      agentFrameworkId: 'opencode',
      agentReady: true
    })
  return page
}

const lesson = (origin: string): string => `<!doctype html>
<meta charset="utf-8"><title>统计学 · 置信区间</title>
<style>body{font:15px/1.7 system-ui;color:#21334c;margin:6%}h1{font-size:23px}output{display:block}button,textarea{font:inherit;padding:5px 10px}textarea{width:88%}iframe{border:0;height:35px}</style>
<h1>统计学 · 置信区间</h1><label>笔记<textarea id="note"></textarea></label>
<p><button id="popup">打开练习</button> <button id="save">导出 JSON</button></p>
<output id="store">存储检查中</output><output id="db"></output>
<output id="chart">网络图表未加载</output><output id="asset">单文件课件</output>
<output id="child">练习未打开</output><output id="nested">Blob 未加载</output>
<a href="${origin}/article.html">论文摘要</a> <a href="chapter.html">下一章</a><br>
<script>
const byId=id=>document.getElementById(id)
try {localStorage.setItem('course','笔记');byId('store').textContent=localStorage.course==='笔记'?'localStorage OK':'读取失败'}catch(e){byId('store').textContent='localStorage '+e.name}
try {const request=indexedDB.open('course',1);request.onupgradeneeded=()=>request.result.createObjectStore('notes');request.onsuccess=()=>{const db=request.result;const tx=db.transaction('notes','readwrite');tx.objectStore('notes').put('中文',1);tx.oncomplete=()=>{db.close();byId('db').textContent='IndexedDB OK'}}}catch(e){byId('db').textContent='IndexedDB '+e.name}
byId('popup').onclick=()=>{const child=window.open('','practice');if(child){child.document.write('<h2>练习</h2>');child.document.close();byId('child').textContent=child.document.body.innerText;child.close()}}
byId('save').onclick=()=>{const link=document.createElement('a');link.download='笔记.json';link.href=URL.createObjectURL(new Blob([JSON.stringify({note:byId('note').value})],{type:'application/json'}));link.click()}
const iframe=document.createElement('iframe');iframe.src=URL.createObjectURL(new Blob(['<script>parent.postMessage("blob-ready","*")<\\/script>'],{type:'text/html'}));window.onmessage=e=>{if(e.source===iframe.contentWindow&&e.data==='blob-ready')byId('nested').textContent='Blob OK'};document.body.append(iframe)
</script><script src="${origin}/chart.js"></script>`

test('S01 S02 S03 S04 S05 preserve interactive HTML across source view', async ({
  app,
  browser
}, info) => {
  test.setTimeout(150_000)
  const root = process.env.EB_EVIDENCE || info.outputDir
  let charts = 0
  const server = createServer((req, res) => {
    if (req.url === '/chart-loaded') {
      charts++
      res.end('ok')
      return
    }
    if (req.url === '/online-chart') {
      res
        .writeHead(200, { 'Content-Type': 'text/html;charset=utf-8', 'X-Frame-Options': 'DENY' })
        .end('<h1>Online course</h1><div id=chart></div><script src="/chart.js"></script>')
      return
    }
    if (req.url === '/chart.js')
      res
        .writeHead(200, { 'Content-Type': 'text/javascript' })
        .end(
          "document.getElementById('chart').textContent='Chart OK ▂▃▅▆';if(location.pathname==='/online-chart')fetch('/chart-loaded')"
        )
    else
      res
        .writeHead(200, { 'Content-Type': 'text/html', 'X-Frame-Options': 'DENY' })
        .end('<h1>Article</h1>')
  })
  const origin = await listenLocal(server)
  const name = 'course.html'
  const prompt = 'Study confidence intervals'
  const project = 'Statistics'
  const web = await browser.newPage({ viewport: { width: 1380, height: 900 } })
  try {
    console.log({ origin, chromium: browser.version() })
    const desktop = await startProject(app, project)
    await attachHtml(
      desktop,
      name,
      Buffer.from(
        lesson(origin)
          .replace(
            '<script src=',
            `<script onerror="document.getElementById('chart').textContent='Loopback blocked'" src=`
          )
          .replace(
            '</style>',
            'body{margin:10px}textarea,button{box-sizing:border-box;display:block;position:absolute;left:12px;top:10px;height:42px;width:240px}#popup{top:58px}#save{top:106px}h1{margin-top:160px}</style>'
          )
          .replace(
            "note:byId('note').value",
            "note:byId('note').value,results:[...document.querySelectorAll('output')].map(o=>o.textContent)"
          )
      )
    )
    await sendPrompt(desktop, prompt, 'Deterministic reply:')
    const url = await app.authenticatedWebUrl()
    console.log('Service', new URL(url).origin)
    await web.goto(url)
    await openProjectSession(web, project, prompt)
    for (const [platform, page] of [
      ['Desktop', desktop],
      ['Web', web]
    ] as const) {
      await page.getByRole('button', { name: 'Files', exact: true }).click()
      const start = Date.now()
      await page.getByRole('button', { name: 'Preview uploaded file ' + name }).click()
      const surface = browserSurface(page)
      await expect(surface).toBeVisible({ timeout: 15000 })
      const guest = (): Page | undefined => guestPage(page)
      if (platform === 'Desktop') {
        await expect.poll(() => !!guest()).toBe(true)
        await expect(guest()!.locator('#nested')).toHaveText('Blob OK')
      }
      const elapsed = Date.now() - start
      const click = clickBrowserRow(surface, 65)
      await click(32)
      if (platform === 'Desktop') await guest()!.keyboard.insertText('未保存的中文笔记')
      else await page.keyboard.insertText('未保存的中文笔记')
      await click(76)
      await page.screenshot({ path: join(root, platform + '.png') })
      await page.getByRole('button', { name: 'Show HTML source' }).click()
      const source = page.getByRole('textbox', { name: 'Source', exact: true })
      await expect(source).toHaveAttribute('aria-readonly', 'true')
      await expect(source).toHaveAttribute('contenteditable', 'false')
      const switching = Date.now()
      await page.getByRole('button', { name: 'Show rendered HTML' }).click()
      await expect(surface).toBeVisible()
      const switchMs = Date.now() - switching
      const destination = await app.createTestDirectory('downloads-' + platform.toLowerCase())
      const path = join(destination, '笔记.json')
      if (platform === 'Desktop') {
        await expect(guest()!.locator('#child')).toHaveText('练习', { timeout: 3000 })
        await app.captureGuestDownload(guest()!.url(), destination)
        await click(125)
      } else {
        expect(await saveWebDownload(page, path, () => click(125), 8000)).toBe('笔记.json')
      }
      await expect
        .poll(() => readFile(path, 'utf8').catch(() => ''), { timeout: 7000 })
        .toContain('未保存的中文笔记')
      const payload = JSON.parse(await readFile(path, 'utf8'))
      console.log({ platform, elapsed, switchMs, payload })
      expect(payload).toEqual({
        note: '未保存的中文笔记',
        results: [
          'localStorage OK',
          'IndexedDB OK',
          // Chromium may deny loopback subresources from a public address
          // space. An unfinished script must still fail. Exercise the same
          // chart over its actual network origin below, on both engines.
          platform === 'Web'
            ? expect.stringMatching(/^(Chart OK ▂▃▅▆|Loopback blocked)$/)
            : 'Chart OK ▂▃▅▆',
          '单文件课件',
          '练习',
          'Blob OK'
        ]
      })
      await page.screenshot({ path: join(root, platform + '-return.png') })
      const address = page.locator('[data-browser-navigation]:visible').getByRole('textbox')
      const priorCharts = charts
      await address.fill(origin + '/online-chart')
      await address.press('Enter')
      await expect.poll(() => charts).toBe(priorCharts + 1)
      await expect(address).toHaveValue(origin + '/online-chart')
      await expect(page.locator('[data-browser-file-tools]')).toHaveCount(0)
      await page.screenshot({ path: join(root, platform + '-online-chart.png') })
      await page.getByRole('button', { name: 'Back to course.html' }).click()
      await expect(page.getByRole('button', { name: 'Show HTML source' })).toBeVisible()
    }
  } finally {
    await web.close()
    server.close()
  }
})

test('S01 S10 S11 S12 Desktop keeps a live document across independent native histories', async ({
  app
}, info) => {
  test.setTimeout(120000)
  const root = process.env.EB_EVIDENCE || info.outputDir
  const site = createServer((request, response) => {
    if (request.url === '/chart.js')
      response
        .writeHead(200, { 'Content-Type': 'text/javascript' })
        .end("document.getElementById('chart').textContent='Chart OK'")
    else if (request.url === '/next')
      response.writeHead(200, { 'Content-Type': 'text/html' }).end('<h2>Second page</h2>')
    else
      response
        .writeHead(200, { 'Content-Type': 'text/html', 'X-Frame-Options': 'DENY' })
        .end('<title>Article</title><h1>Article</h1><a href="/next">Next</a>')
  })
  const origin = await listenLocal(site)
  const name = 'course.html'
  try {
    const page = await startProject(app, 'Browser navigation')
    await attachHtml(page, name, Buffer.from(lesson(origin)))
    await sendPrompt(page, 'Check navigation', 'Deterministic reply:')
    await page.getByRole('button', { name: 'Files', exact: true }).click()
    await page.getByRole('button', { name: 'Preview uploaded file ' + name }).click()
    const guest = (prefix: string): typeof page | undefined =>
      page
        .context()
        .pages()
        .find((p) => p.url().startsWith(prefix))
    const scheme = 'open-science-preview://app-'
    await expect.poll(() => Boolean(guest(scheme)), { timeout: 10000 }).toBe(true)
    const file = guest(scheme)!
    await expect(file.locator('#store')).toHaveText('localStorage OK')
    await expect(file.locator('#db')).toHaveText('IndexedDB OK')
    await expect(file.locator('#nested')).toHaveText('Blob OK')
    await expect(file.locator('#chart')).toHaveText('Chart OK')
    expect(
      await file.evaluate(() => [
        typeof window.api,
        typeof window.require,
        typeof window.process,
        location.search
      ])
    ).toEqual(['undefined', 'undefined', 'undefined', ''])
    await file.locator('#note').click()
    console.log(
      'focus',
      await file.evaluate(() => [document.hasFocus(), document.activeElement?.tagName]),
      await page.evaluate(() => document.activeElement?.tagName)
    )
    await file.keyboard.insertText('未保存的笔记')
    await expect(file.locator('#note')).toHaveValue('未保存的笔记', { timeout: 2500 })
    await page.waitForTimeout(120)
    await page.screenshot({ path: join(root, 'Desktop-file.png') })
    await page.getByRole('button', { name: 'Show HTML source' }).click()
    await expect(
      page
        .getByRole('textbox', { name: 'Source', exact: true })
        .filter({ hasText: 'localStorage' })
        .first()
    ).toBeVisible({ timeout: 4500 })
    await page.getByRole('button', { name: 'Show rendered HTML' }).click()
    await expect(file.locator('#note')).toHaveValue('未保存的笔记', { timeout: 2500 })
    await file.getByRole('link', { name: '论文摘要' }).click()
    await expect.poll(() => Boolean(guest(origin))).toBe(true)
    const article = guest(origin)!
    await expect(article.locator('h1')).toHaveText('Article')
    await expect(page.getByRole('button', { name: 'Show HTML source' })).toHaveCount(0)
    await article.evaluate(() => (localStorage.remember = 'same-profile'))
    await page.screenshot({ path: join(root, 'Desktop-online.png') })
    await article.getByText('Next').click()
    await expect(article.locator('h2')).toHaveText('Second page')
    const bar = page.locator('[data-browser-navigation]:visible')
    await app.pressSourcePreviewShortcut(article.url(), '[', ['meta'])
    await expect(article.locator('h1')).toHaveText('Article')
    await bar.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Show HTML source' })).toBeVisible()
    await expect(file.locator('#note')).toHaveValue('未保存的笔记', { timeout: 2500 })
    await expect(bar.getByRole('button', { name: 'Reload', exact: true })).toBeVisible({
      timeout: 2500
    })
    await page.screenshot({ path: join(root, 'Desktop-return.png') })
    await bar.getByRole('button', { name: 'Forward', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Show HTML source' })).toHaveCount(0)
    expect(await article.evaluate(() => localStorage.remember)).toBe('same-profile')
    await bar.getByRole('button', { name: 'Forward', exact: true }).click()
    await expect(article.locator('h2')).toHaveText('Second page')
    await app.crashBrowserGuest(article.url())
    await expect(
      page.getByRole('alert').filter({ hasText: 'Could not load this source' })
    ).toBeVisible({ timeout: 5000 })
    await page.screenshot({ path: join(root, 'Desktop-retry.png') })
    await page.getByRole('button', { name: 'Try again' }).click()
    await expect
      .poll(() =>
        page
          .context()
          .pages()
          .some((p) => p !== article && p.url() === origin + '/next')
      )
      .toBe(true)
    await bar.getByRole('button', { name: 'Back to course.html' }).click()
    await expect(page.getByRole('button', { name: 'Show HTML source' })).toBeVisible()
    await file.evaluate(() => localStorage.setItem('recovery', 'persisted'))
    const before = await page.evaluate(() => window.api.desktopRuntime!.getState())
    await app.disconnectDesktopRuntime()
    await expect
      .poll(async () => {
        const runtime = await page.evaluate(() => window.api.desktopRuntime!.getState())
        return runtime.phase === 'connected' && runtime.epoch > before.epoch
      })
      .toBe(true)
    await expect.poll(() => Boolean(guest(scheme) && guest(scheme) !== file)).toBe(true)
    const restored = guest(scheme)!
    await expect(restored.locator('#store')).toHaveText('localStorage OK')
    expect(await restored.evaluate(() => localStorage.recovery)).toBe('persisted')
    await expect(restored.locator('#note')).toHaveValue('')
    await page.screenshot({ path: join(root, 'Desktop-reconnected.png') })
    await page.getByRole('button', { name: 'Close preview of course.html' }).click()
    await expect
      .poll(
        () =>
          page
            .context()
            .pages()
            .filter((p) => p.url().startsWith(origin) || p.url().startsWith(scheme)).length
      )
      .toBe(0)
  } finally {
    site.close()
  }
})

// Exercise real pairing, session cookies, HTTP and WebSocket upgrades. Only the
// provider's encrypted forwarding hop is local to this fixture.
async function forwardRemote(
  port: number
): Promise<{ server: import('node:tls').Server; url: string }> {
  const server = createTlsServer(await previewTlsCertificate(), (socket) => {
    const upstream = connect(port, '127.0.0.1')
    socket.on('error', () => upstream.destroy())
    upstream.on('error', () => socket.destroy())
    socket.on('close', () => upstream.destroy())
    upstream.on('close', () => socket.destroy())
    socket.pipe(upstream).pipe(socket)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const local = server.address()
  if (!local || typeof local === 'string') throw Error('No TLS port')
  return { server, url: 'https://electron-e2e.r3proxy.com:' + local.port + '/' }
}

test.use({
  launchOptions: {
    args: ['--host-resolver-rules=MAP electron-e2e.r3proxy.com 127.0.0.1', '--no-proxy-server']
  }
})
function tone(seconds = 1, frequency = 350, amplitude = 4600): Buffer {
  const samples = Math.round(24000 * seconds)
  const data = Buffer.alloc(44 + samples * 2)
  data.write('RIFF')
  data.writeUInt32LE(data.length - 8, 4)
  data.write('WAVEfmt ', 8)
  data.writeUInt32LE(16, 16)
  data.writeUInt16LE(1, 20)
  data.writeUInt16LE(1, 22)
  data.writeUInt32LE(24000, 24)
  data.writeUInt32LE(48000, 28)
  data.writeUInt16LE(2, 32)
  data.writeUInt16LE(16, 34)
  data.write('data', 36)
  data.writeUInt32LE(data.length - 44, 40)
  for (let i = 0; i < samples; i++)
    data.writeInt16LE(
      Math.round(amplitude * Math.sin((i * 2 * Math.PI * frequency) / 24000)),
      44 + i * 2
    )
  return data
}

for (const route of ['local', 'lan', 'remoteit'] as const)
  test(
    'S04 S05 S09 S12 Web hosts a course and frame-denied site without navigating the workbench ' +
      route,
    async ({ app, browser }, info) => {
      test.setTimeout(120000)
      const root = join(process.env.EB_EVIDENCE || info.outputDir, route)
      await mkdir(root, { recursive: true })
      const requests: string[] = []
      const movie = await readFile(join(__dirname, 'fixtures', 'video-preview', 'landscape.mp4'))
      const site = createServer((request, response) => {
        requests.push(request.url!)
        if (request.url === '/tone.wav')
          return response.writeHead(200, { 'Content-Type': 'audio/wav' }).end(tone())
        if (request.url === '/movie.mp4')
          return response
            .writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': movie.length })
            .end(movie)
        if (request.url === '/report')
          return response
            .writeHead(200, { 'Content-Disposition': 'attachment; filename=report.csv' })
            .end('id,result\n1,研究')
        response.writeHead(200, {
          'Content-Type': 'text/html;charset=utf-8',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': "frame-ancestors 'none'"
        })
        return response.end(
          `<title>Research</title><style>body{font:18px system-ui;padding:16px}a{display:block;line-height:48px}</style><a href="/second.html">Research article</a><h2>${request.url === '/second.html' ? 'Findings' : 'Journal'}</h2>
          <style>input,button,#csv,video{position:absolute;left:24px;font:inherit;height:42px}input{top:170px}button{top:220px}#csv{top:270px}video{top:330px;width:256px;height:144px}</style>
          <input type=file id="pick"><button onclick="sound.play();movie.play()">Play</button>
          <a id="csv" href="/report">Download</a><video id="movie" muted src="/movie.mp4"></video><audio id="sound" src="/tone.wav"></audio>
          <script>
          if(location.pathname.endsWith('.html')){fetch('/prior-'+(localStorage.article||'empty'));localStorage.article='stored'}
          pick.onchange=async()=>fetch('/upload-'+encodeURIComponent(await pick.files[0].text()))
          movie.ontimeupdate=()=>{if(movie.currentTime>0.15){movie.ontimeupdate=null;fetch('/playing')}}
          </script>`
        )
      })
      const origin = await listenLocal(site)
      const name = 'statistics.html'
      const html = `<!doctype html><meta charset=utf-8><title>Confidence</title>
 <style>body{font:18px system-ui;color:#1b3546;margin:20px}button,a,textarea{display:block;box-sizing:border-box;height:56px;width:300px;line-height:50px;font:inherit;margin:0}a{line-height:56px}</style>
 <textarea id=note></textarea><button id=save>导出笔记</button><a href="${origin}/journal.html">阅读期刊</a><h1>Confidence intervals</h1><p id=out></p>
 <script>localStorage.progress='第一章';out.textContent=localStorage.progress;save.onclick=()=>{const a=document.createElement('a');a.download='笔记.json';a.href=URL.createObjectURL(new Blob([JSON.stringify({text:note.value,progress:localStorage.progress})]));a.click()}</script>`
      let forward: Awaited<ReturnType<typeof forwardRemote>> | undefined
      const web = await browser.newPage({
        ignoreHTTPSErrors: route === 'remoteit',
        viewport: { width: 1340, height: 880 }
      })
      let desktop = await readyAgent(app)
      try {
        await createProject(desktop, 'Web Course')
        await attachHtml(desktop, name, Buffer.from(html))
        await sendPrompt(desktop, 'Study statistics', 'Deterministic reply:')
        let found = false,
          audio = false,
          copies = 0,
          controlReleased = false,
          attaches = 0
        await web.addInitScript(() => {
          const Native = window.WebSocket
          window.WebSocket = class extends Native {
            constructor(url: string | URL, protocols?: string | string[]) {
              super(url, protocols)
              if (String(url).includes('/browser?'))
                window.addEventListener('drop-browser', () => this.close(), { once: true })
            }
          }
        })
        web.on('websocket', (socket) => {
          if (!socket.url().includes('/browser?')) return
          socket.on('framesent', ({ payload }) => {
            if (typeof payload !== 'string' || payload.length > 120) return
            const command = JSON.parse(payload)
            if (command.type === 'key' && command.key === 'Control') controlReleased = !command.down
          })
          socket.on('framereceived', ({ payload }) => {
            if (typeof payload === 'string') {
              const event = JSON.parse(payload)
              if (event.type === 'history') attaches++
              if (event.type === 'audio') {
                if (Buffer.from(event.data, 'base64').some((b) => b !== 0)) audio = true
                return
              }
              if (event.type === 'found') found = event.found
              if (event.type === 'selection' && event.text === 'Findings') copies++
            }
          })
        })
        if (route === 'local') await web.goto(await app.authenticatedWebUrl())
        else {
          if (route === 'remoteit') {
            desktop = await app.enableFakeRemoteIt()
            const detected = await desktop.evaluate(() => window.api.remoteAccess.detect())
            expect(detected.remoteIt.deviceId).toBe('electron-e2e-device')
            if (process.platform !== 'win32')
              expect(detected.remoteIt.binaryPath).toMatch(/\/fake-remoteit\/remoteit$/)
          }
          const enabled = await desktop.evaluate(
            (mode) => window.api.remoteAccess.setMode({ mode }),
            route
          )
          expect(enabled.lifecycle).toBe('running')
          if (route === 'lan') {
            if (!enabled.offer) throw Error('Missing LAN offer')
            await web.goto(enabled.offer.url)
          } else {
            if (!enabled.remoteIt.service) throw Error('Missing port')
            forward = await forwardRemote(enabled.remoteIt.service.port)
            await web.goto(forward.url)
            await desktop.evaluate(async () => {
              const { pendingRequests } = await window.api.remoteAccess.getSnapshot()
              if (pendingRequests.length !== 1) throw Error('Unexpected pairings')
              await window.api.remoteAccess.approve({
                requestId: pendingRequests[0].id,
                decision: 'once'
              })
            })
          }
        }
        await openProjectSession(web, 'Web Course', 'Study statistics')
        const home = web.url()
        await web.getByRole('button', { name: 'Files', exact: true }).click()
        await web.getByRole('button', { name: 'Preview uploaded file ' + name }).click()
        const surface = web.locator('[data-hosted-browser][data-ready=true]:visible')
        await expect(surface).toBeVisible({ timeout: 15000 })
        await surface.click({ position: { x: 68, y: 42 } })
        const ime = await web.context().newCDPSession(web)
        await ime.send('Input.imeSetComposition', {
          text: '统计笔记',
          selectionStart: 4,
          selectionEnd: 4
        })
        await ime.send('Input.insertText', { text: '统计笔记' })
        if (route === 'local') {
          const count = attaches
          await web.evaluate(() => window.dispatchEvent(new Event('drop-browser')))
          await expect.poll(() => attaches).toBeGreaterThan(count)
        }
        const download = web.waitForEvent('download', { timeout: 10000 })
        await surface.click({ position: { x: 85, y: 100 } })
        const file = await download
        expect(file.suggestedFilename()).toBe('笔记.json')
        const path = join(root, 'notes.json')
        await file.saveAs(path)
        expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
          text: '统计笔记',
          progress: '第一章'
        })
        await expect(web.getByRole('alert')).toHaveCount(0)
        await web.screenshot({ path: join(root, 'Web-course.png') })
        // Capture the actual browser download even on hosts with a native picker.
        await useDownloadFallback(web)
        expect(
          await saveWebDownload(
            web,
            join(root, name),
            () => web.getByRole('button', { name: 'Download original', exact: true }).click(),
            15000
          )
        ).toBe(name)
        expect(await readFile(join(root, name), 'utf8')).toBe(html)
        console.log(route, name, Buffer.byteLength(html), 'original bytes match')
        await surface.click({ position: { x: 64, y: 160 } })
        const bar = web.locator('[data-browser-navigation]:visible')
        await expect(bar.getByRole('textbox')).toHaveValue(origin + '/journal.html')
        await expect(web.getByRole('button', { name: 'Show HTML source' })).toHaveCount(0)
        await surface.click({ position: { x: 70, y: 48 } })
        await expect(bar.getByRole('textbox')).toHaveValue(origin + '/second.html')
        if (route !== 'lan') {
          const other = await browser.newPage({ viewport: { width: 1260, height: 840 } })
          try {
            await enterWeb(app, other, 'Web Course', 'Study statistics')
            const otherHome = other.url()
            await other.getByRole('button', { name: 'Files', exact: true }).click()
            await other.getByRole('button', { name: 'Preview uploaded file ' + name }).click()
            const secondary = other.locator('[data-hosted-browser][data-ready=true]:visible')
            await expect(secondary).toBeVisible()
            const secondBar = other.locator('[data-browser-navigation]:visible')
            const prior = route === 'remoteit' ? '/prior-empty' : '/prior-stored'
            const before = requests.filter((r) => r === prior).length
            await secondary.click({ position: { x: 64, y: 160 } })
            await expect(secondBar.getByRole('textbox')).toHaveValue(origin + '/journal.html')
            await expect
              .poll(() => requests.filter((r) => r === prior).length)
              .toBeGreaterThan(before)
            await expect(bar.getByRole('textbox')).toHaveValue(origin + '/second.html')
            await secondBar.getByRole('button', { name: 'Back', exact: true }).click()
            await expect(other.getByRole('button', { name: 'Show HTML source' })).toBeVisible()
            await expect(bar.getByRole('textbox')).toHaveValue(origin + '/second.html')
            expect(other.url()).toBe(otherHome)
            await other.screenshot({ path: join(root, 'Web-other.png') })
          } finally {
            await other.close()
          }
          await web.bringToFront()
        }
        if (route !== 'remoteit') {
          if (route === 'local')
            await web.context().grantPermissions(['clipboard-read', 'clipboard-write'])
          await surface.click({ position: { x: 390, y: 96 } })
          await web.keyboard.press('Control+f')
          const find = web.getByRole('textbox', { name: 'Find', exact: true })
          await expect.poll(() => controlReleased).toBe(true)
          await find.fill('x'.repeat(513))
          await expect(find).toHaveValue('x'.repeat(512))
          await find.fill('Findings')
          await find.press('Enter')
          await expect.poll(() => found).toBe(true)
          await find.press('Escape')
          await web.locator('textarea:visible').last().focus()
          if (route === 'local') {
            await web
              .locator('textarea:visible')
              .last()
              .evaluate((el: HTMLTextAreaElement) => {
                el.value = 'a'.repeat(1024 * 1024 + 1)
                el.dispatchEvent(
                  new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' })
                )
              })
            await expect(web.getByText('Paste a shorter selection.')).toBeVisible()
          }
          await web.keyboard.press('Control+c')
          await expect.poll(() => copies).toBe(1)
          const address = bar.getByRole('textbox', { name: 'URL' })
          await address.focus()
          await address.press('ControlOrMeta+v')
          await expect(address).toHaveValue('Findings')
          await address.press('Escape')
          for (const [button, path] of [
            [3, '/journal.html'],
            [4, '/second.html']
          ] as const) {
            await surface.dispatchEvent('mousedown', { button })
            await surface.dispatchEvent('mouseup', { button })
            await expect(address).toHaveValue(origin + path)
          }
          await expect(web.locator('[data-source-preview-error]')).toHaveCount(0)
        }
        if (route === 'local') {
          const chooser = web.waitForEvent('filechooser', { timeout: 8000 })
          await surface.click({ position: { x: 45, y: 182 } })
          await (
            await chooser
          ).setFiles({ name: '练习.txt', mimeType: 'text/plain', buffer: Buffer.from('exercise') })
          await expect.poll(() => requests.includes('/upload-exercise')).toBe(true)
          const csv = web.waitForEvent('download', { timeout: 8000 })
          await surface.click({ position: { x: 50, y: 290 } })
          const report = await csv
          expect(report.suggestedFilename()).toBe('report.csv')
          await report.saveAs(join(root, 'report.csv'))
          expect(await readFile(join(root, 'report.csv'), 'utf8')).toBe('id,result\n1,研究')
          await surface.click({ position: { x: 50, y: 242 } })
          await expect.poll(() => requests.includes('/playing')).toBe(true)
          await expect.poll(() => audio, { timeout: 5000 }).toBe(true)
        }
        await web.screenshot({ path: join(root, 'Web-online.png') })
        if (route === 'local') {
          const count = requests.filter((r) => r === '/prior-empty').length
          const openMenu = (): Promise<void> =>
            bar.getByRole('button', { name: 'More browser actions' }).click()
          await openMenu()
          const clear = web.getByRole('menuitem', { name: 'Clear site data' })
          await clear.click({ timeout: 3500 })
          const confirm = web.getByRole('alertdialog')
          await confirm.getByRole('button', { name: 'Cancel' }).click()
          expect(requests.filter((r) => r === '/prior-empty')).toHaveLength(count)
          await openMenu()
          await clear.click()
          await expect(confirm).toHaveCSS('opacity', '1')
          await web.screenshot({ path: join(root, 'Web-confirm.png') })
          await confirm.getByRole('button', { name: 'Clear site data' }).click()
          await expect
            .poll(() => requests.filter((r) => r === '/prior-empty').length)
            .toBeGreaterThan(count)
        }
        await bar.getByRole('button', { name: 'Back', exact: true }).click()
        await expect(bar.getByRole('textbox')).toHaveValue(origin + '/journal.html')
        await bar.getByRole('button', { name: 'Back', exact: true }).click()
        await expect(web.getByRole('button', { name: 'Show HTML source' })).toBeVisible()
        const again = web.waitForEvent('download', { timeout: 10000 })
        await surface.click({ position: { x: 85, y: 100 } })
        await (await again).saveAs(join(root, 'notes-return.json'))
        expect(await readFile(join(root, 'notes-return.json'), 'utf8')).toBe(
          await readFile(path, 'utf8')
        )
        expect(requests).toEqual(expect.arrayContaining(['/journal.html', '/second.html']))
        expect(web.url()).toBe(home)
        await web.screenshot({ path: join(root, 'Web-return.png') })
      } finally {
        await web.close()
        forward?.server.close()
        site.close()
        if (route !== 'local')
          await desktop.evaluate(() => window.api.remoteAccess.setMode({ mode: 'off' }))
      }
    }
  )

test('Web service renders an interactive document without a desktop process', async ({
  page
}, info) => {
  test.setTimeout(120000)
  const root = await mkdtemp(join(tmpdir(), 'open-science-browser-'))
  const storage = join(root, 'storage')
  const env = launchEnvironment(storage)
  if (process.platform === 'darwin')
    env.NODE_OPTIONS =
      '--require=' + JSON.stringify(resolve('e2e/fixtures/mock-node-credentials.cjs'))
  await mkdir(storage)
  await mkdir(env.HOME, { recursive: true })
  const server = spawn(
    process.execPath,
    [resolve('out/backend/index.cjs'), '--development', '--serve=0'],
    { env, stdio: 'ignore' }
  )
  try {
    await expect
      .poll(
        async () => {
          if (server.exitCode !== null) throw Error('Standalone server exited')
          return readFile(join(storage, 'web-service.json'), 'utf8').then(
            () => true,
            () => false
          )
        },
        { timeout: 25000 }
      )
      .toBe(true)
    expect(JSON.parse(await readFile(join(storage, 'runtime-owner.json'), 'utf8')).pid).toBe(
      server.pid
    )
    const { port } = JSON.parse(await readFile(join(storage, 'web-service.json'), 'utf8'))
    const token = (await readFile(join(storage, 'web-token'), 'utf8')).trim()
    await page.goto('http://127.0.0.1:' + port + '/?token=' + encodeURIComponent(token))
    await page.waitForFunction(() => Boolean(window.api?.settings))
    await page.evaluate(() => window.api.settings.markOnboardingComplete())
    await page.reload({ waitUntil: 'domcontentloaded' })
    await createProjectViaUi(page, 'Standalone course')
    await expect(page.getByRole('textbox', { name: 'Ask anything' })).toBeVisible()
    await page.evaluate(async () => {
      const project = (await window.api.projects.list()).find(
        (entry) => entry.name === 'Standalone course'
      )!
      const sessionId = 'preview-recovery-session'
      await window.api.sessions.saveSession({
        id: sessionId,
        projectId: project.id,
        cwd: (await window.api.storage.getInfo()).dataRoot,
        title: 'Preview fixture',
        status: 'idle',
        createdAt: 1,
        updatedAt: 1,
        messages: []
      })
      const chunk = new TextEncoder().encode(
        '<meta charset=utf-8><title>Standalone</title><h1>Course notes</h1><a style="display:block;height:52px;line-height:52px" download="课件.txt" href="data:text/plain,Standalone">Save notes</a>'
      )
      const transferId = crypto.randomUUID()
      await window.api.uploads.beginTransfer({
        transferId,
        name: 'course.html',
        mimeType: 'text/html',
        size: chunk.length
      })
      await window.api.uploads.appendTransfer({ transferId, offset: 0, chunk })
      const attachment = await window.api.uploads.finishTransfer({ transferId })
      await window.api.uploads.finalizeSession({
        projectId: project.id,
        sessionId,
        attachments: [attachment]
      })
    })
    await page.getByRole('button', { name: 'Files', exact: true }).click()
    await page.getByRole('button', { name: 'Preview uploaded file course.html' }).click()
    const canvas = page.locator('[data-hosted-browser][data-ready=true]:visible')
    await expect(canvas).toBeVisible({ timeout: 20000 })
    await page.screenshot({
      path: join(process.env.EB_EVIDENCE || info.outputDir, 'Web-standalone.png')
    })
    const downloaded = page.waitForEvent('download', { timeout: 10000 })
    await canvas.click({ position: { x: 35, y: 100 } })
    const file = await downloaded
    expect(file.suggestedFilename()).toBe('课件.txt')
    expect(await readFile(await file.path(), 'utf8')).toBe('Standalone')
  } finally {
    await page.close()
    if (server.exitCode === null && server.signalCode === null) {
      const closed = once(server, 'exit')
      server.kill()
      await closed
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('S15 S16 S17 browser actions follow the committed document on Desktop and Web', async ({
  app,
  browser
}, info) => {
  test.setTimeout(150000)
  const root = process.env.EB_EVIDENCE || info.outputDir
  const site = createServer((request, response) => {
    if (request.url === '/offline' && !retry) {
      request.socket.destroy()
      return
    }
    response.writeHead(200, {
      'Content-Type': 'text/html;charset=utf-8',
      'X-Frame-Options': 'DENY'
    })
    response.end(
      '<title>Journal archive</title><h2>Journal archive</h2><a href="/next.html">Read</a>'
    )
  })
  let retry = false
  const origin = await listenLocal(site)
  const name = 'study.html'
  const web = await browser.newPage({ viewport: { width: 1240, height: 840 } })
  try {
    const desktop = await startProject(app, 'Browser tools')
    const studySource =
      '<h1>Study</h1><textarea>Draft</textarea>\n' +
      Array.from({ length: 250 }, (_, i) => '<p>Lesson ' + i + '</p>').join('\n')
    await desktop.locator('input[type=file][multiple]').setInputFiles({
      name,
      mimeType: 'text/html',
      buffer: Buffer.from(studySource)
    })
    await expect(desktop.getByRole('button', { name: 'Remove attachment ' + name })).toBeVisible()
    const prompt = 'Review these pages: ' + origin + '/journal.html'
    await sendPrompt(desktop, prompt, 'Reading list:')
    for (const [label, page] of await pairedSession(app, desktop, web, 'Browser tools', prompt)) {
      await page.getByRole('button', { name: 'Files', exact: true }).click()
      await expect(page.getByRole('button', { name: 'Collapse conversation panel' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Collapse preview panel' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'New web page', exact: true })).toHaveCount(0)
      await page.getByRole('button', { name: 'Preview uploaded file ' + name }).click()
      const bar = page.locator('[data-browser-navigation]:visible')
      const url = bar.getByRole('textbox')
      const toolbar = page.locator('[data-browser-file-tools]:visible')
      const source = page.getByRole('button', { name: 'Show HTML source' })
      await expect(source).toBeVisible()
      await expect(source).toHaveText('')
      await expect(source).toHaveAttribute('title', 'Show HTML source')
      await expect(toolbar).toBeVisible({ timeout: 3500 })
      await expect(page.getByTestId('preview-card-header')).toHaveCount(0)
      await expect(bar.getByRole('button', { name: 'Back', exact: true })).toBeDisabled()
      await expect(toolbar.getByRole('button', { name: 'Versions' })).toHaveCount(0)
      await toolbar.getByRole('button', { name: 'Mention ' + name }).click()
      await expect(page.locator(`[data-mention-filename="${name}"]`)).toBeVisible()
      await expect(url).toHaveValue(name)
      await expect(toolbar).toBeVisible()
      await page.screenshot({ path: join(root, label + '-mention.png'), animations: 'disabled' })
      await source.click()
      if (page === web) await web.context().grantPermissions(['clipboard-read', 'clipboard-write'])
      await toolbar.getByRole('button', { name: 'Copy source' }).click()
      await expect
        .poll(async () => {
          const text =
            page === web
              ? await web.evaluate(() => navigator.clipboard.readText())
              : await app.readClipboardText()
          return text.replaceAll('\r\n', '\n')
        })
        .toBe(studySource)
      const code = page.getByRole('textbox', { name: 'Source', exact: true }).first()
      await expect(code).toBeVisible()
      const scroll = (distance: number): Promise<number> => sourceScroll(code, distance)
      const pos = await scroll(450)
      expect(pos).toBeGreaterThan(0)
      await url.fill(origin + '/journal.html')
      await url.press('Escape')
      await expect(url).toHaveValue(name)
      await expect(source).toHaveAttribute('aria-pressed', 'true')
      await page.screenshot({ path: join(root, label + '-tools.png') })
      await url.fill(origin + '/journal.html')
      await url.press('Enter')
      await expect(url).toHaveValue(origin + '/journal.html')
      await expect(page.locator('[data-browser-file-tools]')).toHaveCount(0)
      await expect(
        page.getByRole('button', { name: /Download .*study|Mention .*study|Copy source/ })
      ).toHaveCount(0)
      const home = bar.getByRole('button', { name: 'Back to study.html' })
      await expect(home).toBeVisible()
      await expect(home).toHaveText('')
      await expect(home).toHaveAttribute('title', 'Back to original file')
      await expect(browserSurface(page)).toBeVisible()
      await page.screenshot({ path: join(root, label + '-journal.png') })
      await bar.getByRole('button', { name: 'Back', exact: true }).click()
      await expect(source).toHaveAttribute('aria-pressed', 'true')
      expect(await scroll(0)).toBe(pos)
      await page.getByRole('button', { name: 'Show rendered HTML' }).click()
      await page.getByRole('button', { name: 'Close preview of study.html' }).click()
      await page.getByRole('link', { name: 'Read /journal.html' }).click()
      await expect(url).toHaveValue(origin + '/journal.html')
      await expect(browserSurface(page)).toBeVisible()
      await expect(bar.getByRole('button', { name: 'Back', exact: true })).toBeDisabled()
      await expect(bar.getByRole('button', { name: /Back to / })).toHaveCount(0)
      await expect(page.locator('[data-browser-file-tools]')).toHaveCount(0)
      await bar.getByRole('button', { name: 'More browser actions' }).click()
      await page.getByRole('menuitem', { name: 'Zoom in' }).click()
      await expect(page.getByText('110%', { exact: true })).toBeVisible()
      await page.screenshot({ path: join(root, label + '-direct.png') })
      retry = false
      await url.fill(origin + '/offline')
      await url.press('Enter')
      const again = page.getByRole('button', { name: 'Try again', exact: true })
      await expect(again).toBeVisible({ timeout: 8000 })
      const failure = page.getByText('Could not load this source', { exact: true })
      await page.screenshot({ path: join(root, label + '-navigation-error.png') })
      await expect(failure).toHaveCount(1)
      const card = page.locator('[data-source-preview-error]')
      await expect(card).toContainText('Could not load this source')
      if (label === 'Desktop') await expect(card).toContainText('Diagnostics')
      await expect(toolbar).toHaveCount(0)
      retry = true
      await again.click()
      await expect(again).toBeHidden()
      await expect(url).toHaveValue(origin + '/offline')
      await expect(failure).toHaveCount(0)
      const back = bar.getByRole('button', { name: 'Back', exact: true })
      await back.press('ArrowDown')
      await expect(page.getByRole('menuitem').first()).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(back).toBeFocused()
      await back.click({ button: 'right' })
      await expect(page.getByRole('menuitem').first()).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(back).toBeFocused()
      await page.keyboard.press('Alt+ArrowLeft')
      await expect(url).toHaveValue(origin + '/journal.html')
      await bar.getByRole('button', { name: 'Forward', exact: true }).click()
      await expect(url).toHaveValue(origin + '/offline')
    }
  } finally {
    await web.close()
    site.close()
  }
})

test('S14 file versions stay independent of web history on Desktop and Web', async ({
  app,
  browser
}, info) => {
  test.setTimeout(150000)
  const root = process.env.EB_EVIDENCE || info.outputDir
  const web = await browser.newPage({ viewport: { width: 900, height: 720 } })
  try {
    const desktop = await startProject(app, 'Browser editions')
    const prompt = 'Create a provenance artifact. HTML browser course Without execution evidence'
    for (const i of [1, 2]) {
      await sendPrompt(desktop, prompt + ' ' + i, 'Artifact provenance verified for session', 60000)
      await expect(desktop.getByText(/^Artifact provenance verified for session /)).toHaveCount(i)
    }
    await app.setMainWindowSize(920, 740)
    for (const [label, page] of await pairedSession(
      app,
      desktop,
      web,
      'Browser editions',
      'Create a provenance artifact.'
    )) {
      await page.getByRole('button', { name: 'Files', exact: true }).click()
      await page
        .getByRole('tabpanel', { name: 'Files' })
        .getByRole('button', { name: 'Preview generated file course.html', exact: true })
        .click()
      const bar = page.locator('[data-browser-navigation]:visible')
      const tools = page.locator('[data-browser-file-tools]:visible')
      const versions = tools.getByRole('button', { name: 'Versions', exact: true })
      await expect(versions).toHaveAttribute('title', 'Versions · v2')
      await tools.getByRole('button', { name: 'Show HTML source' }).click()
      const code = page.getByRole('textbox', { name: 'Source', exact: true }).first()
      await expect(code).toContainText('Course edition')
      const latest = await code.innerText()
      await page.evaluate(() => document.documentElement.classList.add('dark'))
      await versions.click()
      const previous = page.getByRole('menuitem', { name: 'Previous file version' })
      await expect(previous).toBeEnabled()
      await page.screenshot({ path: join(root, label + '-versions.png') })
      await previous.click()
      await expect(versions).toHaveAttribute('title', 'Versions · v1')
      await tools.getByRole('button', { name: 'Show HTML source' }).click()
      await expect(code).toContainText('Course edition')
      await expect(code).not.toHaveText(latest)
      await expect(bar.getByRole('button', { name: 'Back', exact: true })).toBeDisabled()
      for (const row of [bar, tools])
        expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
      await page.screenshot({ path: join(root, label + '-earlier.png') })
      const original = (await code.innerText()).match(/<h1>Course edition [0-9]+<\/h1>/)?.[0]
      if (!original) throw Error('Missing published source')
      const path = join(
        await app.createTestDirectory('version-' + label.toLowerCase()),
        'course.html'
      )
      const download = tools.getByRole('button', { name: 'Download original' })
      if (label === 'Desktop') {
        await app.captureSaveAs(path)
        await download.click()
      } else {
        // Exercise cancellation separately, then Chrome's anchor download
        // fallback so Playwright can check the bytes on the access device.
        await page.evaluate(() => {
          Object.defineProperty(window, 'showSaveFilePicker', {
            configurable: true,
            value: async () => {
              document.body.dataset.pickerCancelled = 'true'
              throw new DOMException('Cancelled', 'AbortError')
            }
          })
        })
        await download.click()
        await expect(page.locator('body')).toHaveAttribute('data-picker-cancelled', 'true')
        await expect(download).toBeEnabled()
        await expect(page.getByRole('alert')).toHaveCount(0)
        await useDownloadFallback(page)
        expect(await saveWebDownload(page, path, () => download.click(), 15000)).toMatch(
          /course.*\.html$/
        )
      }
      await expect
        .poll(() => readFile(path, 'utf8').catch(() => ''), { timeout: 8000 })
        .toBe(original)
      await writeFile(join(root, label + '-v1.html'), await readFile(path))
      await expect(versions).toHaveAttribute('title', 'Versions · v1')
      await expect(bar.getByRole('button', { name: 'Back', exact: true })).toBeDisabled()
    }
  } finally {
    await web.close()
  }
})

test('S01 S04 S05 S12 S13 browser windows retain opener, POST and independent tabs', async ({
  app,
  browser
}, info) => {
  test.setTimeout(180000)
  const root = process.env.EB_EVIDENCE || info.outputDir
  const web = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  const log: string[] = []
  const csv = '编号,名称\r\n1,置信区间\r\n'
  const site = createServer(async (req, res) => {
    let body = ''
    for await (const bytes of req) body += bytes
    const path = req.url!
    if (path !== '/favicon.ico') log.push(req.method + ' ' + path + ' ' + body)
    if (path === '/attachment') {
      res
        .writeHead(200, {
          'Content-Type': 'text/csv;charset=utf-8',
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent('统计.csv')
        })
        .end(csv)
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/html;charset=utf-8',
      'X-Frame-Options': 'DENY',
      'Cache-Control': 'no-store'
    })
    if (path === '/start')
      res.end(`<!doctype html><title>Reading room</title><style>body{margin:12px;font:16px system-ui}a,input,button{display:block;font:inherit;width:230px;line-height:46px;height:48px;box-sizing:border-box;margin:0;padding:0}</style>
    <input id=note><button onclick="open('/auth','signIn','width=400,height=340')">Sign in</button>
    <form method=post target=answer action=/submit><input type=hidden name=exercise value=42><button>Submit exercise</button></form>
    <a target=_blank rel=noopener href=/paper>New paper</a>
    <a href=/attachment>Save CSV</a><a href=/paper>Paper</a>
    <button onclick="history.pushState({},'', '#one')">Anchor</button>
    <output id=out></output><script>window.onmessage=e=>{if(e.origin===location.origin){out.textContent=e.data;fetch('/received-'+e.data+'-'+encodeURIComponent(note.value))}}</script>`)
    else if (path === '/submit' || path === '/auth')
      res.end(
        `<title>Callback</title><script>if(opener){opener.postMessage('${path.slice(1)}',location.origin);setTimeout(()=>close(),180)}</script>`
      )
    else if (path === '/paper')
      res.end(
        `<title>Companion</title><a href="/other">Next</a><script>fetch('/paper-opener-'+!!opener)</script>`
      )
    else res.end('OK')
  })
  const origin = await listenLocal(site)
  try {
    const desktop = await startProject(app, 'Windows')
    const prompt = 'Review these pages: ' + origin + '/start'
    await sendPrompt(desktop, prompt, 'Reading list:')
    for (const [label, page] of await pairedSession(app, desktop, web, 'Windows', prompt)) {
      log.length = 0
      await page.getByRole('link', { name: 'Read /start' }).click()
      const bar = page.locator('[data-browser-navigation]:visible').last()
      const address = bar.getByRole('textbox')
      const surface = browserSurface(page).last()
      const click = clickBrowserRow(surface, 62)
      const ready = async (): Promise<void> => {
        await expect(address).toHaveValue(origin + '/start', { timeout: 9000 })
        await expect(surface).toBeVisible()
      }
      await ready()
      await expect.poll(() => log.includes('GET /start ')).toBe(true)
      if (label === 'Desktop') {
        await expect
          .poll(() =>
            page
              .context()
              .pages()
              .some((p) => p.url() === origin + '/start')
          )
          .toBe(true)
        const start = page
          .context()
          .pages()
          .find((p) => p.url() === origin + '/start')!
        await start.locator('#note').click()
        await start.keyboard.insertText('note')
        await expect(start.locator('#note')).toHaveValue('note')
      } else {
        await click(35)
        await page.keyboard.insertText('note')
      }
      await click(84)
      await expect
        .poll(() => log.includes('GET /received-auth-note '), { timeout: 7000 })
        .toBe(true)
      await ready()
      await expect(page.locator('[data-browser-surface]')).toHaveCount(1)
      await click(132)
      await expect
        .poll(() => log.includes('GET /received-submit-note '), { timeout: 7000 })
        .toBe(true)
      await expect(page.locator('[data-browser-surface]')).toHaveCount(1)
      expect(log.filter((i) => i.includes('/submit '))).toEqual(['POST /submit exercise=42'])
      await ready()
      await click(178)
      await expect(address).toHaveValue(origin + '/paper', { timeout: 7000 })
      await expect.poll(() => log.includes('GET /paper-opener-false ')).toBe(true)
      await expect(page.locator('[data-browser-surface]')).toHaveCount(2)
      await expect(surface).toBeVisible()
      if (label === 'Web')
        await expect
          .poll(() =>
            surface.evaluate((el) => {
              const c = el as HTMLCanvasElement
              const data = c.getContext('2d')!.getImageData(0, 0, 75, 48).data
              return data.some((r, i) => i % 4 === 0 && r < 100 && data[i + 2] > 120)
            })
          )
          .toBe(true)
      if (label === 'Web')
        await expect(bar.getByRole('button', { name: 'Bookmark', exact: true })).toBeEnabled()
      await page.screenshot({ path: join(root, label + '-child.png') })
      await bar.getByRole('button', { name: /Close preview/ }).click()
      await ready()
      await expect(page.locator('[data-browser-surface]')).toHaveCount(1)
      expect(log.filter((i) => i === 'GET /start ')).toHaveLength(1)
      expect(log.filter((i) => i === 'GET /paper ')).toHaveLength(1)
      const dir = await app.createTestDirectory('csv-' + label.toLowerCase())
      const path = join(dir, '统计.csv')
      if (label === 'Desktop') {
        await app.captureGuestDownload(origin + '/start', null)
        await click(228)
        await expect.poll(() => log.filter((i) => i === 'GET /attachment ').length).toBe(1)
        await expect(page.getByRole('alert')).toHaveCount(0)
        await app.captureGuestDownload(origin + '/start', dir)
        await click(228)
      } else {
        expect(await saveWebDownload(page, path, () => click(228), 10000)).toBe('统计.csv')
      }
      await expect.poll(() => readFile(path, 'utf8').catch(() => ''), { timeout: 8000 }).toBe(csv)
      await ready()
      await expect(bar.getByRole('button', { name: 'Back', exact: true })).toBeDisabled()
      await page.screenshot({ path: join(root, label + '-opener.png') })
      const tabs = page.locator('[data-browser-surface]')
      await surface.click({ position: { x: 70, y: 270 }, button: 'middle' })
      await expect(tabs).toHaveCount(2, { timeout: 5500 })
      await expect(address).toHaveValue(origin + '/start')
      await page.getByRole('tab', { name: 'Companion' }).click()
      await expect(address).toHaveValue(origin + '/paper')
      await bar.getByRole('button', { name: /Close preview/ }).click()
      await ready()
      await surface.click({ position: { x: 70, y: 270 }, modifiers: ['ControlOrMeta'] })
      await expect(tabs).toHaveCount(2, { timeout: 5500 })
      await expect(address).toHaveValue(origin + '/start')
      await page.getByRole('tab', { name: 'Companion' }).click()
      await bar.getByRole('button', { name: /Close preview/ }).click()
      await ready()
      await surface.click({ position: { x: 70, y: 270 }, modifiers: ['ControlOrMeta', 'Shift'] })
      await expect(tabs).toHaveCount(2, { timeout: 5500 })
      await expect(address).toHaveValue(origin + '/paper')
      await expect.poll(() => log.filter((i) => i === 'GET /paper ').length).toBe(4)
      await expect.poll(() => log.filter((i) => i === 'GET /paper-opener-false ').length).toBe(4)
      console.log(label, log)
    }
  } finally {
    console.log('Requests', log)
    site.close()
    await web.close()
  }
})

test('S01 S10 S11 S12 course survives split movement, collapse, background reading and branches', async ({
  app,
  browser
}, info) => {
  test.setTimeout(180000)
  const root = process.env.EB_EVIDENCE || info.outputDir
  const web = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  const paperRequests: string[] = []
  const site = createServer((req, res) => {
    if (req.url !== '/favicon.ico') paperRequests.push(req.url!)
    if (req.url === '/offline-branch') return void res.destroy()
    if (req.url === '/hold') return
    res
      .writeHead(200, { 'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': 'no-store' })
      .end(
        '<title>Journal ' +
          req.url +
          '</title><a href="/publisher" style="display:block;width:200px;height:80px">Publisher</a>'
      )
  })
  const origin = await listenLocal(site)
  const name = 'practice.html'
  const html = `<!doctype html><meta charset=utf-8><style>body{font:16px system-ui;margin:10px}input,button,a{display:block;box-sizing:border-box;width:200px;height:50px;margin:0;font:inherit;line-height:45px}</style><input id=note><button onclick="history.pushState({},'','#unit2')">Chapter 2</button><a href="${origin}/article">Read the article</a><a href="${origin}/other">Another article</a><button id=save>Download</button><p id=marker></p><script>marker.textContent=crypto.randomUUID();save.onclick=()=>{const a=document.createElement('a');a.download='practice.txt';a.href=URL.createObjectURL(new Blob([note.value+' '+marker.textContent]));a.click()}</script>`
  try {
    const desktop = await startProject(app, 'Browser continuity')
    await attachHtml(desktop, name, Buffer.from(html))
    await sendPrompt(desktop, 'Course notes', 'Deterministic reply:')
    for (const [label, page] of await pairedSession(
      app,
      desktop,
      web,
      'Browser continuity',
      'Course notes'
    )) {
      paperRequests.length = 0
      await page.getByRole('button', { name: 'Preview uploaded attachment ' + name }).click()
      const area = browserSurface(page)
      const bar = page.locator('[data-browser-navigation]:visible')
      const url = bar.getByRole('textbox')
      const fileTab = page.getByRole('tab', { name, exact: true })
      const click = clickBrowserRow(area, 64)
      const record = async (seq: number): Promise<string> => {
        const dir = await app.createTestDirectory('reading-' + label.toLowerCase() + seq)
        const path = join(dir, 'practice.txt')
        if (label === 'Desktop') {
          const guest = guestPage(page)!
          await app.captureGuestDownload(guest.url(), dir)
          await click(235)
        } else {
          await saveWebDownload(page, path, () => click(235), 10000)
        }
        await expect
          .poll(() => readFile(path, 'utf8').catch(() => ''))
          .toMatch(/^retained [a-f0-9-]{36}$/)
        return readFile(path, 'utf8')
      }
      await expect(fileTab).toBeVisible({ timeout: 8000 })
      await expect(area).toBeVisible()
      if (label === 'Desktop') {
        await expect
          .poll(() =>
            page
              .context()
              .pages()
              .some((p) => p.url().startsWith('open-science-preview://app-'))
          )
          .toBe(true)
        const guest = guestPage(page)!
        await guest.locator('#note').click()
        await guest.keyboard.insertText('retained')
        await expect(guest.locator('#note')).toHaveValue('retained')
      } else {
        await click(35)
        await page.keyboard.insertText('retained')
      }
      const first = await record(1)
      await expect(area).toBeVisible()
      await page.getByRole('button', { name: 'Files', exact: true }).click()
      await expect(area).toBeHidden()
      await fileTab.click()
      await expect(area).toBeVisible()
      await page.getByRole('button', { name: 'Collapse preview panel' }).click()
      await page.getByRole('button', { name: 'Expand preview panel' }).click()
      await expect(area).toBeVisible()
      const left = page.locator('#main-content')
      const right = page.locator('#right-panel-resizable')
      await dragIntoTemporaryTabStrip(page, fileTab, left.getByRole('tablist'))
      await expect(left.locator('[data-browser-file-tools]')).toBeVisible({ timeout: 6000 })
      await expect(area).toBeVisible()
      await page.screenshot({ path: join(root, label + '-moved.png') })
      await fileTab.dragTo(right.getByRole('tablist'))
      await expect(right.locator('[data-browser-file-tools]')).toBeVisible()
      await expect(area).toBeVisible()
      expect(await record(2)).toBe(first)
      await area.click({ position: { x: 64, y: 134 }, button: 'right' })
      await page.getByRole('menuitem', { name: 'Open in new tab' }).click({ timeout: 4000 })
      await expect(fileTab).toHaveAttribute('aria-selected', 'true')
      await expect.poll(() => paperRequests.length).toBe(1)
      const journal = page.getByRole('tab', { name: 'Journal /article' })
      await journal.click()
      await expect(url).toHaveValue(origin + '/article')
      await fileTab.click()
      expect(await record(3)).toBe(first)
      await click(84)
      await expect(url).toHaveValue(name + '#unit2')
      await click(135)
      await expect(url).toHaveValue(origin + '/article')
      await click(40)
      await expect(url).toHaveValue(origin + '/publisher')
      await bar.getByRole('button', { name: 'Back to ' + name }).click()
      await expect(url).toHaveValue(name)
      expect(await record(4)).toBe(first)
      await url.fill(origin + '/offline-branch')
      await url.press('Enter')
      await expect(page.getByRole('button', { name: 'Try again', exact: true })).toBeVisible()
      await bar.getByRole('button', { name: 'Back', exact: true }).click()
      await expect(url).toHaveValue(name)
      await expect(bar.getByRole('button', { name: 'Forward', exact: true })).toBeEnabled()
      await url.fill(origin + '/hold')
      await url.press('Enter')
      await expect.poll(() => paperRequests.includes('/hold')).toBe(true)
      await bar.getByRole('button', { name: 'Stop', exact: true }).click()
      await expect(url).toHaveValue(name)
      const forward = bar.getByRole('button', { name: 'Forward', exact: true })
      await forward.click()
      await expect(url).toHaveValue(name + '#unit2')
      await forward.click()
      await expect(url).toHaveValue(origin + '/article')
      await bar.getByRole('button', { name: 'Back', exact: true }).click()
      await expect(url).toHaveValue(name + '#unit2')
      await bar.getByRole('button', { name: 'Back', exact: true }).click()
      await expect(url).toHaveValue(name)
      await click(84)
      await expect(url).toHaveValue(name + '#unit2')
      await expect(forward).toBeDisabled()
      await click(185)
      await expect(url).toHaveValue(origin + '/other')
      await expect(forward).toBeDisabled()
      await expect(page.locator('[data-browser-surface]')).toHaveCount(2)
      await page.screenshot({ path: join(root, label + '-branch.png') })
      await url.fill(origin + '/article')
      const suggestion = page
        .getByRole('listbox', { name: 'URL' })
        .getByRole('option')
        .filter({ hasText: origin + '/article' })
      await expect(suggestion).toHaveCount(1)
      await suggestion.click()
      await expect(url).toHaveValue(origin + '/article')
      await expect(page.locator('[data-browser-surface]')).toHaveCount(2)
      await expect
        .poll(() => paperRequests.filter((x) => x === '/article').length)
        .toBeGreaterThan(2)
      console.log(label, paperRequests, first)
    }
  } finally {
    await web.close()
    site.close()
  }
})

for (const platform of ['Desktop', 'Web'] as const) {
  test(
    'S01 S02 S06 S14 ' + platform + ' checks stored notes after reload, reopen and process restart',
    async ({ app, browser }, info) => {
      test.setTimeout(210000)
      const root = process.env.EB_EVIDENCE || info.outputDir
      const project = 'Durable course'
      const prompt = 'Remember this exercise'
      const name = 'durable.html'
      const lesson = `<!doctype html><meta charset=utf-8><title>Saved answers</title>
 <style>body{font:16px system-ui;margin:10px}button{display:block;width:220px;height:52px;font:inherit}output{display:block;margin-top:18px;overflow-wrap:anywhere;white-space:pre-wrap}</style>
 <button id=write>Write answer</button><button id=download>Read saved progress</button>
 <output id=statusText></output>
 <script>
 const token=crypto.randomUUID()
 const session=sessionStorage.stamp??=crypto.randomUUID()
 const db=new Promise((resolve,reject)=>{
 const request=indexedDB.open('exercise',1)
 request.onupgradeneeded=()=>request.result.createObjectStore('notebook',{autoIncrement:true})
 request.onsuccess=()=>resolve(request.result)
 request.onerror=reject
 })
 let saved=Promise.resolve()
 async function snapshot(){
 await saved
 const handle=await db
 const answer=await new Promise((resolve,reject)=>{
 const read=handle.transaction('notebook').objectStore('notebook').get('answer')
 read.onsuccess=()=>resolve(read.result??null)
 read.onerror=reject
 })
 const state={note:localStorage.note??null,answer,session,token}
 statusText.textContent=JSON.stringify(state,null,2)
 return state
 }
 write.onclick=()=>{
 localStorage.note='第十二章'
 saved=db.then(handle=>new Promise((resolve,reject)=>{
 const tx=handle.transaction('notebook','readwrite')
 tx.oncomplete=resolve;tx.onerror=reject
 const store=tx.objectStore('notebook')
 store.add('removed').onsuccess=e=>store.delete(e.target.result)
 store.put({score:97,text:'置信区间'},'answer')
 }))
 snapshot()
 }
 download.onclick=async()=>{
 const a=document.createElement('a');a.download='state.json'
 a.href=URL.createObjectURL(new Blob([JSON.stringify(await snapshot())],{type:'application/json'}))
 a.click()
 }
 snapshot()
 </script>`
      let desktop = await startProject(app, project)
      await attachHtml(desktop, name, Buffer.from(lesson))
      await sendPrompt(desktop, prompt, 'Deterministic reply:')
      const web =
        platform === 'Web'
          ? await browser.newPage({ viewport: { width: 1380, height: 900 } })
          : undefined
      let page = web ?? desktop
      const openFile = async (): Promise<void> => {
        await page.getByRole('button', { name: 'Preview uploaded attachment ' + name }).click()
        await expect(page.locator('[data-browser-file-tools]:visible')).toBeVisible()
      }
      const frame = (): Locator => browserSurface(page)
      const bar = (): Locator => page.locator('[data-browser-navigation]:visible')
      const read = async (
        stage: string
      ): Promise<{ token: string; session: string; note: string | null; answer: unknown }> => {
        await expect(frame()).toBeVisible({ timeout: 18000 })
        const dir = await app.createTestDirectory('state-' + stage)
        const path = join(dir, 'state.json')
        const button = async (): Promise<void> => frame().click({ position: { x: 75, y: 88 } })
        if (web) {
          await saveWebDownload(web, path, button, 12000)
        } else {
          // The storage probe shares the app origin and can still be detaching.
          // Bind the assertion and download to the actual visible document.
          await expect(frame()).toHaveAttribute('src', /^open-science-preview:\/\/app-/)
          const url = (await frame().getAttribute('src'))!.split('?launch=')[0]
          await expect
            .poll(async () => {
              const guest = page
                .context()
                .pages()
                .find((p) => p.url() === url && !p.isClosed())
              return guest
                ?.locator('#download')
                .isVisible()
                .catch(() => false)
            })
            .toBe(true)
          await app.captureGuestDownload(url!, dir)
          await button()
        }
        await expect
          .poll(() => readFile(path, 'utf8').catch(() => ''), { timeout: 10000 })
          .toContain('answer')
        const payload = await readFile(path, 'utf8')
        await writeFile(join(root, platform + '-' + stage + '.json'), payload)
        console.log(platform, stage, payload)
        await page.screenshot({
          animations: 'disabled',
          path: join(root, platform + '-' + stage + '.png')
        })
        return JSON.parse(payload)
      }
      const durable = { note: '第十二章', answer: { score: 97, text: '置信区间' } }
      try {
        if (web) {
          await enterWeb(app, web, project, prompt)
        }
        await openFile()
        expect(await read('clean')).toMatchObject({ note: null, answer: null })
        await frame().click({ position: { x: 75, y: 35 } })
        const saved = await read('saved')
        expect(saved).toMatchObject(durable)
        await bar().getByRole('button', { name: 'Bookmark', exact: true }).click()
        await expect(bar().getByRole('button', { name: 'Bookmark', exact: true })).toHaveAttribute(
          'aria-pressed',
          'true'
        )
        await bar().getByRole('button', { name: 'Reload', exact: true }).click()
        await expect(bar().getByRole('button', { name: 'Reload', exact: true })).toBeVisible()
        const reloaded = await read('reload')
        expect(reloaded).toMatchObject({ ...durable, session: saved.session })
        expect(reloaded.token).not.toBe(saved.token)
        await bar()
          .getByRole('button', { name: /Close preview/ })
          .click()
        await expect(frame()).toHaveCount(0)
        await openFile()
        await expect(bar().getByRole('textbox')).toHaveValue(name)
        const reopened = await read('reopened')
        expect(reopened).toMatchObject(durable)
        expect(reopened.session).not.toBe(saved.session)
        await expect(bar().getByRole('button', { name: 'Bookmark', exact: true })).toHaveAttribute(
          'aria-pressed',
          'true'
        )
        const session = await restartSession(app, web, project, prompt)
        desktop = session.desktop
        page = session.page
        await openFile()
        await expect(page.getByRole('tab', { name, exact: true })).toHaveCount(1)
        const restarted = await read('restarted')
        expect(restarted).toMatchObject(durable)
        expect(restarted.session).not.toBe(reopened.session)
        expect(restarted.token).not.toBe(reopened.token)
        const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
        const dialog = page.getByRole('alertdialog')
        const showData = async (): Promise<void> => {
          await bar().getByRole('button', { name: 'More browser actions' }).click()
          await page.getByRole('menuitem', { name: 'Built-in browser' }).click()
          await expect(settings).toBeVisible()
          await expect(settings.locator('[data-current-browser-page=true]')).toContainText(name)
        }
        const closeData = async (): Promise<void> => {
          await settings.getByRole('button', { name: 'Close settings' }).click()
          await expect(settings).toBeHidden()
        }
        const resume = async (): Promise<void> => {
          await page.getByRole('button', { name: 'Reload', exact: true }).last().click()
          await expect(frame()).toBeVisible({ timeout: 16000 })
        }
        await showData()
        const current = settings.locator('[data-current-browser-page=true]')
        await expect(current).toContainText('Open', { timeout: 16000 })
        await page.screenshot({
          animations: 'disabled',
          path: join(root, platform + '-application-data.png')
        })
        const rowActions = current.locator('[data-browser-row-actions]')
        const remove = rowActions.getByRole('button', { name: 'Delete', exact: true })
        await expect(current.getByRole('button', { name: 'More actions' })).toHaveCount(0)
        await expect(settings.locator('input[type=file][accept=".json"]')).toHaveCount(0)
        await settings.getByRole('button', { name: 'Refresh' }).hover()
        await expect(rowActions).toHaveCSS('position', 'absolute')
        await expect(rowActions).toHaveCSS('opacity', '0')
        await current.hover()
        await expect(rowActions).toHaveCSS('opacity', '1')
        await rowActions.getByRole('button', { name: 'Select', exact: true }).hover()
        await expect(page.getByRole('tooltip')).toHaveText('Select')
        await remove.hover()
        await expect(page.getByRole('tooltip')).toHaveText('Delete')
        await page.screenshot({
          animations: 'disabled',
          path: join(root, platform + '-app-hover.png')
        })
        const clearSelected = settings.getByRole('button', { name: 'Clear selected' })
        await expect(clearSelected).toHaveCount(0)
        await rowActions.getByRole('button', { name: 'Select', exact: true }).click()
        await clearSelected.hover()
        await expect(page.getByRole('tooltip')).toHaveText('Clear selected')
        await expect(rowActions).toHaveCSS('opacity', '1')
        await rowActions.getByRole('button', { pressed: true }).click()
        await expect(clearSelected).toHaveCount(0)
        await settings.getByRole('button', { name: 'Preferences', exact: true }).click()
        await settings.getByRole('combobox', { name: 'Default zoom' }).click()
        await page.getByRole('option', { name: '110%' }).click()
        await browserDataAction(
          page,
          settings.locator('[data-browser-section-actions]'),
          'Clear cache'
        )
        await dialog.getByRole('button', { name: 'Clear cache', exact: true }).click()
        await expect(settings.getByText('Done', { exact: true })).toBeVisible({ timeout: 20000 })
        await closeData()
        expect(await read('cached')).toMatchObject(durable)
        await showData()
        await current.hover()
        await remove.click()
        const deletePopover = page.getByRole('dialog', { name: 'Delete', exact: true })
        await expect(deletePopover).toContainText(name)
        await page.screenshot({
          animations: 'disabled',
          path: join(root, platform + '-confirm.png')
        })
        await deletePopover.getByRole('button', { name: 'Cancel', exact: true }).click()
        await closeData()
        expect(await read('cancelled')).toMatchObject(durable)
        await showData()
        await current.hover()
        await remove.click()
        await deletePopover.getByRole('button', { name: 'Delete', exact: true }).click()
        await expect(settings.getByText('Done', { exact: true })).toBeVisible({ timeout: 16000 })
        await expect(current).toHaveCount(0)
        await closeData()
        await resume()
        expect(await read('erased')).toMatchObject({ note: null, answer: null })
        await frame().click({ position: { x: 75, y: 35 } })
        expect(await read('rewritten')).toMatchObject(durable)
        await showData()
        await current.hover()
        await rowActions.getByRole('button', { name: 'Select', exact: true }).click()
        await clearSelected.click()
        const selectedPopover = page.getByRole('dialog', { name: 'Clear selected', exact: true })
        await selectedPopover.getByRole('button', { name: 'Clear selected', exact: true }).click()
        await expect(settings.getByText('Done', { exact: true })).toBeVisible({ timeout: 16000 })
        await expect(current).toHaveCount(0)
        await closeData()
        await resume()
        expect(await read('erased-again')).toMatchObject({ note: null, answer: null })
        await page.getByRole('button', { name: 'All projects', exact: true }).click()
        await createProject(desktop, 'Separate course')
        await attachHtml(desktop, name, Buffer.from(lesson))
        await sendPrompt(desktop, prompt, 'Deterministic reply:')
        if (web) {
          await web.reload()
          await openProjectSession(web, 'Separate course', prompt)
        }
        await openFile()
        expect(await read('isolated')).toMatchObject({ note: null, answer: null })
        await expect(bar().getByRole('button', { name: 'Bookmark', exact: true })).toHaveAttribute(
          'aria-pressed',
          'false'
        )
      } finally {
        await web?.close()
      }
    }
  )
}

for (const platform of ['Desktop', 'Web'] as const) {
  test(
    'S02 S14 ' + platform + ' restarts on the committed GET without repeating a form or download',
    async ({ app, browser }, info) => {
      test.setTimeout(160000)
      const root = process.env.EB_EVIDENCE || info.outputDir
      const calls: string[] = []
      const site = createServer((req, res) => {
        if (req.url !== '/favicon.ico') calls.push(req.method + ' ' + req.url)
        if (req.url === '/export-data') {
          res
            .writeHead(200, {
              'Content-Type': 'text/csv',
              'Content-Disposition': 'attachment; filename=study.csv'
            })
            .end('x,y')
          return
        }
        res.writeHead(200, {
          'Content-Type': 'text/html;charset=utf-8',
          'Cache-Control': 'no-store'
        })
        if (req.url === '/exercise')
          res.end(
            '<title>Exercise form</title><form method=post action="/result"><input type=hidden name=answer value=42><button style="width:150px;height:60px">Submit</button></form>'
          )
        else if (req.url === '/result')
          res.end(
            '<title>Submitted once</title><a style="display:block;width:160px;height:58px" href="/export-data">Save result</a><a href="#details" style="display:block;width:160px;height:58px">Details</a>'
          )
        else
          res.end(
            '<title>Review study</title><a href="/export-data" style="display:block;width:160px;height:58px">Save study</a><h1>Study results</h1>'
          )
      })
      const base = await listenLocal(site)
      const project = 'No replays'
      const prompt = `Review these pages: ${base}/exercise ${base}/review`
      const web =
        platform === 'Web'
          ? await browser.newPage({ viewport: { width: 1390, height: 900 } })
          : undefined
      try {
        const desktop = await startProject(app, project)
        await sendPrompt(desktop, prompt, 'Reading list:')
        let page = web ?? desktop
        if (web) {
          await enterWeb(app, web, project, prompt)
        }
        const bar = (): Locator => page.locator('[data-browser-navigation]:visible')
        const open = async (path: string): Promise<void> => {
          await page.getByRole('link', { name: 'Read ' + path }).click()
          await expect(bar().getByRole('textbox')).toHaveValue(base + path)
          await expect(bar().getByRole('button', { name: 'Bookmark', exact: true })).toBeEnabled({
            timeout: 11000
          })
          await expect(browserSurface(page)).toBeVisible()
        }
        await open('/exercise')
        await browserSurface(page).click({ position: { x: 65, y: 32 } })
        await expect(bar().getByRole('textbox')).toHaveValue(base + '/result')
        await expect(bar().getByRole('button', { name: 'Bookmark', exact: true })).toBeDisabled()
        const dir = await app.createTestDirectory('replay-download')
        const download = web?.waitForEvent('download', { timeout: 12000 })
        if (!web) await app.captureGuestDownload(base + '/result', dir)
        await browserSurface(page).click({ position: { x: 55, y: 20 } })
        if (download) await (await download).saveAs(join(dir, 'study.csv'))
        await expect
          .poll(() => readFile(join(dir, 'study.csv'), 'utf8').catch(() => ''))
          .toBe('x,y')
        await browserSurface(page).click({ position: { x: 55, y: 85 } })
        await expect(bar().getByRole('textbox')).toHaveValue(base + '/result#details')
        await expect(bar().getByRole('button', { name: 'Bookmark', exact: true })).toBeDisabled()
        await expect.poll(() => calls.filter((v) => v === 'POST /result').length).toBe(1)
        await open('/review')
        const state = await page.evaluate(() =>
          Object.keys(localStorage)
            .filter((k) => k.startsWith('open-science-browser-library-v1'))
            .map((k) => localStorage.getItem(k))
            .join('')
        )
        expect(state).toContain('/review')
        expect(state).not.toContain('/result')
        expect(state).not.toContain('/export-data')
        await page.screenshot({
          animations: 'disabled',
          path: join(root, platform + '-before-replay.png')
        })
        page = (await restartSession(app, web, project, prompt, desktop)).page
        await expect(page.getByRole('tab', { name: 'Review study', exact: true })).toBeVisible({
          timeout: 10000
        })
        await expect(bar().getByRole('textbox')).toHaveValue(base + '/review')
        await expect.poll(() => calls.filter((v) => v === 'GET /review').length).toBe(2)
        await expect(page.getByRole('tab', { name: 'Submitted once' })).toHaveCount(0)
        expect(calls.filter((v) => v.endsWith('/result'))).toEqual(['POST /result'])
        expect(calls.filter((v) => v.endsWith('/export-data'))).toEqual(['GET /export-data'])
        await expect(bar().getByRole('button', { name: 'Reload', exact: true })).toBeVisible()
        if (web) {
          await expect
            .poll(() =>
              web.locator('[data-hosted-browser][data-ready=true]:visible').evaluateAll((nodes) =>
                nodes.some((el) => {
                  const c = el as HTMLCanvasElement
                  return c
                    .getContext('2d')!
                    .getImageData(0, 0, 145, 45)
                    .data.some((r, i, a) => i % 4 === 0 && r < 100 && a[i + 2] > 120)
                })
              )
            )
            .toBe(true)
        } else {
          const study = page
            .context()
            .pages()
            .find((p) => p.url() === base + '/review')
          await expect(study!.getByRole('heading', { name: 'Study results' })).toBeVisible()
        }
        await page.screenshot({
          animations: 'disabled',
          path: join(root, platform + '-after-replay.png')
        })
      } finally {
        console.log(platform, calls)
        site.close()
        await web?.close()
      }
    }
  )
}

async function makeFilm(directory: string): Promise<{ playerPath: string; duration: number }> {
  const { buildResearchVideoPlayer, researchFilmResources } = await import('@aipoch/research-film')
  const voiceDirectory = join(directory, 'voice')
  await mkdir(voiceDirectory)
  const specPath = join(directory, 'video.json')
  await writeFile(
    specPath,
    JSON.stringify({
      title: 'River observations',
      session: 'session.json',
      scenes: [{ id: 'river', msg: 0, lines: [{ caption: 'Discharge.' }], panels: [] }]
    })
  )
  await writeFile(
    join(directory, 'session.json'),
    JSON.stringify({ messages: [{ md: 'The river discharge peaked on day four.' }] })
  )
  await writeFile(
    join(voiceDirectory, 'timings.json'),
    JSON.stringify({ say: { river_0: 'Discharge.' }, lines: { river_0: 1 } })
  )
  await writeFile(join(voiceDirectory, 'word-times.json'), JSON.stringify({ river_0: [[0, 1]] }))
  await writeFile(join(voiceDirectory, 'river_0.wav'), tone(1, 440, 500))
  await writeFile(join(directory, 'mix.wav'), tone(3.3, 440, 500))
  return buildResearchVideoPlayer({
    specPath,
    voiceDirectory,
    engineDirectory: researchFilmResources().stageDirectory,
    outputDirectory: join(directory, 'output')
  })
}

test.describe('Film', () => {
  // Native fullscreen transitions require a visible macOS window.
  if (process.platform === 'darwin') test.use({ windowMode: 'normal' })
  for (const platform of ['Desktop', 'Web'] as const)
    for (const render of [false, true])
      test(
        'S08 ' +
          platform +
          (render
            ? ' exports Film to MP4 and decodes video and audio'
            : ' plays and shares Film and preserves playback'),
        async ({ app, browser }, info) => {
          test.skip(
            render && process.env.OPEN_SCIENCE_E2E_FILM_ENCODERS !== '1',
            'Requires FFmpeg and ffprobe'
          )
          test.setTimeout(240000)
          const { execFileSync } = await import('node:child_process')
          const root = process.env.EB_EVIDENCE || info.outputDir
          const dir = await app.createTestDirectory('films')
          const { playerPath, duration } = await makeFilm(dir)
          const original = await readFile(playerPath)
          const desktop = await readyAgent(app)
          const project = 'Water'
          const prompt = 'Check the flow'
          const name = 'river.html'
          await createProject(desktop, project)
          await attachHtml(desktop, name, original)
          await sendPrompt(desktop, prompt, 'Deterministic reply:')
          const web =
            platform === 'Web'
              ? await browser.newPage({ viewport: { width: 1500, height: 1024 } })
              : undefined
          const page = web ?? desktop
          let audio = 0
          try {
            if (web) {
              web.on('websocket', (ws) =>
                ws.on('framereceived', ({ payload }) => {
                  if (typeof payload !== 'string' || !payload.includes('"type":"audio"')) return
                  const bytes = Buffer.from(JSON.parse(payload).data, 'base64')
                  if (bytes.some((x) => x !== 0)) audio++
                })
              )
              await enterWeb(app, web, project, prompt)
              await useDownloadFallback(web)
            }
            await page.getByRole('button', { name: 'Files', exact: true }).click()
            const open = page.getByRole('button', { name: 'Preview uploaded file ' + name })
            await open.click()
            const share = page.getByRole('button', { name: 'Save shareable HTML' })
            const surface = browserSurface(page)
            await expect(surface).toBeVisible({ timeout: 20000 })
            await expect(share).toBeVisible({ timeout: 15000 })
            const closePreview = async (): Promise<void> => {
              await page.getByRole('button', { name: 'Close preview of ' + name }).click()
              await expect(share).toHaveCount(0)
              await expect(surface).toHaveCount(0)
            }
            const guest = guestPage(page)
            if (!render) {
              if (web) {
                await surface.click({ position: { x: 25, y: 25 } })
                await web.keyboard.press('Space')
                await expect.poll(() => audio, { timeout: 8000 }).toBeGreaterThan(1)
              } else {
                await guest!.getByRole('button', { name: 'Play', exact: true }).click()
                await expect
                  .poll(() =>
                    guest!.locator('#controls input[type=range]').inputValue().then(Number)
                  )
                  .toBeGreaterThan(0.05)
              }
              await page.screenshot({
                animations: 'disabled',
                path: join(root, platform + '-film.png')
              })
              await page.getByRole('button', { name: 'More browser actions' }).click()
              await page.getByRole('menuitem', { name: 'Full screen', exact: true }).click()
              await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
              await page.screenshot({
                animations: 'disabled',
                path: join(root, platform + '-film-full.png')
              })
              if (!web) {
                // Playback must continue while the guest is fullscreen.
                await expect
                  .poll(() =>
                    guest!.locator('#controls input[type=range]').inputValue().then(Number)
                  )
                  .toBeGreaterThan(duration - 0.06)
              }
              await page.keyboard.press('Escape')
              await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
              await expect(share).toBeVisible({ timeout: 5000 })
              await page.screenshot({
                animations: 'disabled',
                path: join(root, platform + '-film-return.png')
              })
              const saved = join(dir, 'shared.html')
              if (web) {
                await saveWebDownload(web, saved, () => share.click(), 12000)
              } else {
                await app.captureSaveAs(saved)
                await share.click({ timeout: 6000 })
              }
              await expect
                .poll(() =>
                  readFile(saved, 'utf8')
                    .then((x) => x.includes('open-science-research-video'))
                    .catch(() => false)
                )
                .toBe(true)
              await page.getByRole('button', { name: 'Show HTML source' }).click()
              await expect(surface).toHaveCount(0)
              await page.screenshot({
                animations: 'disabled',
                path: join(root, platform + '-film-source.png')
              })
              await page.getByRole('button', { name: 'Show rendered HTML' }).click()
              await expect(surface).toBeVisible()
              if (guest) expect(page.context().pages()).toContain(guest)
              await closePreview()
              return
            }
            const path = join(dir, platform + '-film.mp4')
            if (!web) await app.captureSaveAs(path)
            const download = web?.waitForEvent('download', { timeout: 120000 })
            await page.getByRole('button', { name: 'Render video (MP4)' }).click()
            await page.getByRole('menuitem', { name: /720p/ }).click()
            await expect(page.locator('[data-research-video-export-status]')).toBeVisible()
            await page.getByRole('button', { name: 'Show HTML source' }).click()
            await expect(page.locator('[data-research-video-export-status]')).toBeVisible()
            await page.screenshot({
              animations: 'disabled',
              path: join(root, platform + '-film-encoding.png')
            })
            await closePreview()
            await open.click()
            await expect(share).toBeVisible()
            if (download) await (await download).saveAs(path)
            await expect
              .poll(
                () =>
                  readFile(path)
                    .then((data) => data.length)
                    .catch(() => 0),
                { timeout: 120000 }
              )
              .toBeGreaterThan(1000)
            const metadata = JSON.parse(
              execFileSync(
                'ffprobe',
                ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', path],
                { encoding: 'utf8' }
              ).toString()
            )
            console.log(
              platform,
              'Film',
              duration,
              'seconds',
              metadata.format.duration,
              'actual seconds, audio blocks',
              audio
            )
            expect(
              metadata.streams.map((s: { codec_name: string }) => s.codec_name).sort()
            ).toEqual(['aac', 'h264'])
            expect(Number(metadata.format.duration)).toBeCloseTo(duration, 1)
            execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', path, '-f', 'null', '-'])
            await writeFile(join(root, platform + '-film.mp4'), await readFile(path))
            expect((await readFile(playerPath)).equals(original)).toBe(true)
            await closePreview()
          } finally {
            await web?.close()
          }
        }
      )
})

test('S03 loads a selected course tree with adjacent assets and shared chapter storage', async ({
  app,
  browser
}, info) => {
  test.setTimeout(160000)
  const { zipSync } = await import('fflate')
  const root = process.env.EB_EVIDENCE || info.outputDir
  const project = 'Optics'
  const prompt = 'Load the optics course'
  const name = 'optics.html'
  const html = `<!doctype html><meta charset="utf-8"><title>Optics</title>
 <style>body{margin:0;font:18px system-ui;background:#fff;color:#173152}a{display:block;box-sizing:border-box;padding:14px;width:180px;height:60px;color:white;background:#455}</style>
 <a href="next.html">Next chapter</a><a href="next.html?copy=1#note" target="_blank">Compare</a><h1>Wave optics</h1>
 <p id="summary">Choose the course resources to begin.</p>
 <script type="module" src="../assets/start.js"></script>`
  const files: Record<string, Uint8Array> = {
    'pages/optics.html': Buffer.from('This must not replace the original HTML.'),
    'assets/theme.css': Buffer.from(
      '@font-face{font-family:course;src:url("./Inter.woff2")}body{font-family:course}.ready{background:#16ba62}'
    ),
    'assets/Inter.woff2': await readFile(
      'packages/research-film/resources/scene/brand/Inter.woff2'
    ),
    'assets/sound.wav': await readFile(
      'packages/research-film/resources/scene/audio/production-credit.wav'
    ),
    'assets/experiment.mp4': await readFile('e2e/fixtures/video-preview/landscape.mp4'),
    'assets/diagram.svg': Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><circle cx="40" cy="40" r="36" fill="#2093ce"/></svg>'
    ),
    'assets/数据 1.json': Buffer.from('{"angle":37}'),
    'assets/start.js': Buffer.from(`
    const load=(tag,src,event)=>new Promise((resolve,reject)=>{
      const el=document.createElement(tag)
      el.addEventListener(event,()=>resolve(el));el.onerror=reject
      if(tag==='link'){el.rel='stylesheet';el.href=src}else el.src=src
      if(tag==='video'||tag==='audio')el.controls=true
      document.body.append(el)
    })
    const [data,clip,sound,image]=await Promise.all([
      fetch('../assets/数据 1.json?q=2').then(r=>r.json()),
      load('video','../assets/experiment.mp4','loadedmetadata'),
      load('audio','../assets/sound.wav','loadedmetadata'),
      load('img','../assets/diagram.svg','load'),
      load('link','../assets/theme.css','load')
    ])
    const fonts=await document.fonts.load('16px course')
    if(data.angle===37 && fonts.length && clip.duration>0 && sound.duration>0 && image.naturalWidth===80){
      localStorage.angle=String(data.angle)
      document.getElementById('summary').textContent='Experiment 01 · Angle '+data.angle+'°'
      document.querySelector('a').className='ready'
    }`),
    'pages/next.html':
      Buffer.from(`<!doctype html><meta charset="utf-8"><style>body{margin:0;font:18px system-ui}h1{margin:0;height:60px;padding:12px;color:white}</style><h1>Refraction</h1><script>
     if(localStorage.angle==='37'){document.querySelector('h1').style.background='#1642df';document.body.append('Saved angle: 37°')}
   </script><button style="position:absolute;left:0;top:100px;width:180px;height:60px" onclick="window.open('lab.html?angle=37#experiment')">Open lab</button>`),
    'pages/lab.html':
      Buffer.from(`<!doctype html><meta charset="utf-8"><title>Lab</title><style>body{margin:0;font:18px system-ui}h1{margin:0;padding:12px;color:white}</style><h1>Optics lab</h1><script>
      fetch('../assets/数据 1.json').then(r=>r.json()).then(data=>{
        if(window.opener && localStorage.angle==='37' && data.angle===37 && location.search==='?angle=37' && location.hash==='#experiment'){
          document.querySelector('h1').style.background=sessionStorage.reloaded?'#1642df':'#16ba62'
          document.body.append('Saved angle: 37° — experiment loaded')
          sessionStorage.reloaded='yes'
        }
      })
    </script>`)
  }
  const dir = await app.createTestDirectory('optics')
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(dir, name, '..'), { recursive: true })
    await writeFile(join(dir, name), content)
  }
  const desktop = await startProject(app, project)
  await attachHtml(desktop, name, Buffer.from(html))
  await sendPrompt(desktop, prompt, 'Deterministic reply:')
  const web = await browser.newPage({ viewport: { width: 1380, height: 900 } })
  try {
    for (const [platform, page] of await pairedSession(app, desktop, web, project, prompt)) {
      await page.getByRole('button', { name: 'Files', exact: true }).click()
      await page.getByRole('button', { name: 'Preview uploaded file ' + name }).click()
      const bar = page.locator('[data-browser-navigation]:visible')
      await expect(
        page.getByText('Missing resource: assets/start.js').filter({ visible: true })
      ).toBeVisible({
        timeout: 15000
      })
      await page.screenshot({ animations: 'disabled', path: join(root, platform + '-missing.png') })
      const picker = page.waitForEvent('filechooser')
      await page
        .getByRole('button', {
          name: platform === 'Desktop' ? 'Add resource folder…' : 'Add resource ZIP…'
        })
        .click()
      await (
        await picker
      ).setFiles(
        platform === 'Desktop'
          ? dir
          : { name: 'assets.zip', mimeType: 'application/zip', buffer: Buffer.from(zipSync(files)) }
      )
      await page.getByRole('alertdialog').getByRole('button', { name: 'Reload' }).click()
      const color = async (): Promise<number> => {
        if (platform === 'Desktop') {
          // Several tabs can have the same URL. Read only the visible guest.
          return page
            .locator('webview:visible')
            .evaluate((element) =>
              (element as Electron.WebviewTag).executeJavaScript(
                "document.querySelector('a.ready') ? 1 : document.body.innerText.includes('Saved angle') ? 2 : 0"
              )
            )
            .catch(() => 0)
        }
        return page
          .locator('[data-hosted-browser][data-ready=true]:visible')
          .evaluateAll((nodes) => {
            const context = (nodes[0] as HTMLCanvasElement | undefined)?.getContext('2d')
            if (!context) return 0
            const [r, g, b] = context.getImageData(8, 8, 1, 1).data
            return g > 150 && r < 70 ? 1 : b > 180 && g < 100 ? 2 : 0
          })
      }
      await expect.poll(color, { timeout: 16000 }).toBe(1)
      await expect(page.getByRole('textbox', { name: 'URL' })).toHaveValue('pages/optics.html')
      await page.screenshot({
        animations: 'disabled',
        path: join(root, platform + '-resources.png')
      })
      await page
        .locator('webview:visible,[data-hosted-browser]:visible')
        .click({ position: { x: 65, y: 30 } })
      await expect.poll(color).toBe(2)
      await expect(page.locator('[data-browser-file-tools]:visible')).toHaveCount(0)
      await page.screenshot({ animations: 'disabled', path: join(root, platform + '-chapter.png') })
      await bar.getByRole('button', { name: 'Back', exact: true }).click()
      await expect.poll(color).toBe(1)
      await bar.getByRole('button', { name: 'Forward', exact: true }).click()
      await expect.poll(color).toBe(2)
      const surfaces = page.locator('[data-browser-surface]')
      const count = await surfaces.count()
      const address = bar.getByRole('textbox', { name: 'URL' })
      await bar.getByRole('button', { name: 'More browser actions' }).click()
      await page.getByRole('menuitem', { name: 'Open in new tab' }).click()
      await expect(surfaces).toHaveCount(count + 1)
      if (platform === 'Desktop') {
        await expect
          .poll(
            () =>
              page
                .context()
                .pages()
                .filter((p) => p.url().endsWith('/pages/next.html')).length
          )
          .toBe(2)
        for (const chapter of page
          .context()
          .pages()
          .filter((p) => p.url().endsWith('/pages/next.html'))) {
          expect(
            await chapter.evaluate(() => fetch('../assets/数据 1.json').then((r) => r.json()))
          ).toEqual({ angle: 37 })
        }
      }
      await page.getByRole('button', { name: 'Close preview of ' + name }).click()
      await expect(address).toHaveValue('pages/next.html')
      await expect.poll(color).toBe(2)
      await bar.getByRole('button', { name: 'Back to ' + name }).click()
      await expect(address).toHaveValue('pages/optics.html')
      const frame = browserSurface(page)
      await expect.poll(color).toBe(1)
      await frame.click({ position: { x: 60, y: 90 } })
      await expect(address).toHaveValue('pages/next.html?copy=1#note')
      await expect.poll(color).toBe(2)
      await page.screenshot({ path: join(root, platform + '-compare.png') })
      await bar.getByRole('button', { name: 'Back to ' + name }).click()
      await expect(address).toHaveValue('pages/optics.html')
      await expect.poll(color).toBe(1)
      const tabs = page.getByRole('tab').filter({ hasText: 'optics' })
      const before = await tabs.count()
      await frame.click({ position: { x: 60, y: 30 }, modifiers: ['ControlOrMeta'] })
      await expect(tabs).toHaveCount(before + 1)
      await expect(address).toHaveValue('pages/optics.html')
      await tabs.last().click()
      await expect(address).toHaveValue('pages/next.html')
      await expect.poll(color).toBe(2)
      if (platform === 'Web') {
        const tabCount = await page.getByRole('tab').count()
        await frame.click({ position: { x: 70, y: 125 } })
        await expect(page.getByRole('tab')).toHaveCount(tabCount + 1)
        await expect.poll(color).toBe(1)
        await page.screenshot({ path: join(root, 'Web-application-popup.png') })
        await bar.getByRole('button', { name: 'Reload', exact: true }).click()
        await expect.poll(color).toBe(2)
      }
    }
  } finally {
    await web.close()
  }
})

for (const platform of ['Desktop', 'Web'] as const)
  test(
    'S06 S09 ' +
      platform +
      ' manages a frame-denied journal and verifies storage separately from cookies',
    async ({ app, browser }, info) => {
      test.setTimeout(175000)
      const root = process.env.EB_EVIDENCE || info.outputDir
      const states: string[] = []
      const site = createServer((req, res) => {
        if (req.url === '/data') {
          res.writeHead(200, {
            'Content-Type': 'text/csv',
            'Content-Disposition': 'attachment; filename=readings.csv'
          })
          res.end('angle,reading\n1,37')
          return
        }
        if (req.url?.startsWith('/probe?')) {
          states.push(req.url.slice(7))
          res.end('ok')
          return
        }
        res.writeHead(200, {
          'Content-Type': 'text/html;charset=utf-8',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': "frame-ancestors 'none'"
        })
        const start = req.url === '/start'
        res.end(`<!doctype html><title>Optics journal</title><style>body{font:18px system-ui;margin:0}a,button{display:block;width:200px;height:60px;line-height:60px;color:white;background:#176351}</style>
     <a href="${start ? '/article' : '/data'}">${start ? 'Read findings' : 'Export CSV'}</a>
     <button onclick="check()">Verify</button><h1>Optical refraction</h1>
     <script>
       function check(){fetch('/probe?'+(localStorage.getItem('reading')||'empty')+'-'+Number(document.cookie.includes('subscriber=yes')))}
       ${start ? "localStorage.reading='saved';document.cookie='subscriber=yes;Path=/;SameSite=Lax'" : ''}
       check()
     </script>`)
      })
      const origin = await listenLocal(site)
      const project = 'Optical measurements',
        prompt = 'Review these pages: ' + origin + '/start'
      const context =
        platform === 'Web'
          ? await browser.newContext({ viewport: { width: 1380, height: 920 } })
          : undefined
      const web = await context?.newPage()
      try {
        const desktop = await startProject(app, project)
        await sendPrompt(desktop, prompt, 'Reading list:')
        const page = web ?? desktop
        if (web) {
          await enterWeb(app, web, project, prompt)
        }
        await page.evaluate((origin) => {
          const key = 'open-science-browser-library-v1'
          const lib = JSON.parse(localStorage.getItem(key) || '{}')
          lib.sites = [{ key: origin, url: origin + '/', title: origin, time: Date.now() }]
          localStorage.setItem(key, JSON.stringify(lib))
          window.dispatchEvent(new StorageEvent('storage', { key }))
        }, origin)
        const other = web ? await web.context().newPage() : await app.openAdditionalRenderer()
        if (web) await other.goto(await app.authenticatedWebUrl())
        const { openGeneralSettings } = await import('./fixtures/settings-preferences')
        const panel = await openGeneralSettings(other)
        await panel.getByRole('combobox', { name: 'Search settings' }).fill('Built-in browser')
        await panel.getByRole('option').filter({ hasText: 'Built-in browser' }).first().click()
        await panel.getByRole('button', { name: 'Website data', exact: true }).click()
        const rowBefore = panel
          .locator('[data-browser-row-actions]')
          .locator('..')
          .filter({ hasText: origin })
        await expect(rowBefore).toContainText('Cookies: 0')
        await page.bringToFront()
        await page.getByRole('link', { name: 'Read /start' }).click()
        const bar = page.locator('[data-browser-navigation]:visible')
        const field = bar.getByRole('textbox')
        const view = browserSurface(page)
        await expect(field).toHaveValue(origin + '/start')
        await expect(view).toBeVisible({ timeout: 18000 })
        await expect(bar.getByRole('button', { name: 'Bookmark', exact: true })).toBeEnabled()
        await expect.poll(() => states.at(-1)).toBe('saved-1')
        await view.click({ position: { x: 50, y: 28 } })
        await expect(field).toHaveValue(origin + '/article')
        await expect.poll(() => states.length).toBeGreaterThan(1)
        await other.bringToFront()
        await rowBefore.hover()
        await rowBefore.getByRole('button', { name: 'Clear site data' }).click()
        const warning = other.getByRole('dialog', { name: 'Clear site data', exact: true })
        await expect(warning).toContainText('Optics journal', { timeout: 5500 })
        await other.screenshot({
          animations: 'disabled',
          path: join(root, platform + '-fresh-inspection.png')
        })
        await warning.getByRole('button', { name: 'Cancel' }).click()
        await expect(view).toBeVisible()
        await expect(field).toHaveValue(origin + '/article')
        if (web) await other.close()
        else await other.keyboard.press('Escape')
        await page.bringToFront()
        const menu = async (name: string): Promise<void> => {
          await bar.getByRole('button', { name: 'More browser actions' }).click()
          await page.getByRole('menuitem', { name, exact: true }).click()
        }
        await menu('Find')
        const find = page.getByRole('textbox', { name: 'Find', exact: true })
        await find.fill('refraction')
        await find.press('Enter')
        await page.screenshot({ animations: 'disabled', path: join(root, platform + '-find.png') })
        await find.press('Escape')
        const dir = await app.createTestDirectory('journal')
        const csv = join(dir, 'readings.csv')
        const transfer = web?.waitForEvent('download', { timeout: 15000 })
        if (!web) await app.captureGuestDownload(origin + '/article', dir)
        await view.click({ position: { x: 55, y: 32 } })
        if (transfer) await (await transfer).saveAs(csv)
        await expect
          .poll(() => readFile(csv, 'utf8').catch(() => ''), { timeout: 12000 })
          .toContain('1,37')
        await bar.getByRole('button', { name: 'Bookmark', exact: true }).click()
        const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
        const row = settings.locator('[data-current-browser-page=true]')
        for (const [operation, state] of [
          ['Clear cache', 'saved-1'],
          ['Clear', 'empty-1'],
          ['Clear cookies', 'empty-0']
        ] as const) {
          await menu('Built-in browser')
          await expect(row).toContainText('Cookies: 1', { timeout: 14000 })
          if (operation !== 'Clear cookies') await expect(row).toContainText('24 B')
          await expect(row.getByText(origin, { exact: true })).toBeVisible()
          const label = operation === 'Clear' ? 'Clear site data' : operation
          const button = row.getByRole('button', { name: label, exact: true })
          if (operation !== 'Clear cache') {
            await row.hover()
            await button.hover()
            await expect(page.getByRole('tooltip')).toHaveText(label)
          }
          await page.screenshot({
            animations: 'disabled',
            path: join(root, platform + '-site-' + operation.replaceAll(' ', '-') + '.png')
          })
          if (operation === 'Clear cache') {
            await browserDataAction(
              page,
              settings.locator('[data-browser-section-actions]'),
              operation
            )
          } else {
            await button.click()
          }
          const confirm =
            operation === 'Clear cache'
              ? page.getByRole('alertdialog')
              : page.getByRole('dialog', { name: label, exact: true })
          await confirm.getByRole('button', { name: label, exact: true }).click()
          await expect(settings.getByText('Done', { exact: true })).toBeVisible({ timeout: 18000 })
          if (operation === 'Clear cookies') {
            await expect(row).toContainText('Cookies: 0')
            await page.screenshot({
              animations: 'disabled',
              path: join(root, platform + '-signed-out.png')
            })
            await settings.getByRole('button', { name: 'Browsing history', exact: true }).click()
            await browserDataAction(
              page,
              settings.locator('[data-browser-section-actions]'),
              'Clear browsing history'
            )
            await confirm.getByRole('button', { name: 'Clear browsing history' }).click()
            await settings.getByRole('button', { name: 'Bookmarks', exact: true }).click()
            await expect(settings.getByText(origin + '/article', { exact: false })).toBeVisible()
            await page.screenshot({
              animations: 'disabled',
              path: join(root, platform + '-bookmark.png')
            })
          }
          await settings.getByRole('button', { name: 'Close settings' }).click()
          const before = states.length
          if (operation === 'Clear cache') await view.click({ position: { x: 50, y: 85 } })
          else await page.getByRole('button', { name: 'Reload', exact: true }).last().click()
          await expect.poll(() => states.length, { timeout: 12000 }).toBeGreaterThan(before)
          console.log(platform, operation, states)
          expect(states.at(-1)).toBe(state)
          expect(await readFile(csv, 'utf8')).toContain('1,37')
        }
      } finally {
        await context?.close()
        site.close()
      }
    }
  )

test('S14 settings search synchronizes browser preferences between windows on the same device', async ({
  app,
  browser
}, info) => {
  test.setTimeout(150000)
  const root = process.env.EB_EVIDENCE || info.outputDir
  const { openGeneralSettings } = await import('./fixtures/settings-preferences')
  const desktop = await app.completeOnboarding()
  await desktop.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
  const context = await browser.newContext({ viewport: { width: 1200, height: 820 } })
  try {
    const web = await context.newPage()
    await web.goto(await app.authenticatedWebUrl())
    const webOther = await context.newPage()
    await webOther.goto(await app.authenticatedWebUrl())
    for (const [platform, first, second] of [
      ['Desktop', desktop, await app.openAdditionalRenderer()],
      ['Web', web, webOther]
    ] as const) {
      const panels: Locator[] = []
      for (const page of [first, second]) {
        const settings = await openGeneralSettings(page)
        const search = settings.getByRole('combobox', { name: 'Search settings' })
        await search.fill('Built-in browser')
        await settings.getByRole('option').filter({ hasText: 'Built-in browser' }).first().click()
        await expect(settings.getByRole('combobox', { name: 'Default zoom' })).toBeVisible()
        panels.push(settings)
      }
      const [a, b] = panels
      await expect(b.getByRole('combobox', { name: 'Default zoom' })).toHaveText('100%')
      for (const [name, value] of [
        ['Default zoom', '125%'],
        ['Open chat and terminal links in', 'System browser'],
        ['Downloads', platform === 'Web' ? 'Always ask' : 'Downloads folder']
      ]) {
        await a.getByRole('combobox', { name, exact: true }).click()
        await first.getByRole('option', { name: value, exact: true }).click()
        await expect(b.getByRole('combobox', { name, exact: true })).toHaveText(value)
      }
      const restore = a.getByRole('switch', { name: 'Restore tabs on startup' })
      await restore.hover()
      await expect(first.getByRole('tooltip')).toHaveText('Restore tabs on startup')
      await expect(restore).toHaveAttribute('data-state', 'checked')
      await restore.click()
      const synced = b.getByRole('switch', { name: 'Restore tabs on startup' })
      await expect(synced).not.toBeChecked()
      await expect(synced).toHaveAttribute('data-state', 'unchecked')
      await second.screenshot({
        animations: 'disabled',
        path: join(root, platform + '-preferences.png')
      })
      await first.evaluate(() => {
        const key = 'open-science-browser-library-v1'
        const library = JSON.parse(localStorage.getItem(key)!)
        library.history = Array.from({ length: 40 }, (_, i) => ({
          key: String(i),
          title: `Article ${i}`,
          url: `https://journal.example/${i}`,
          time: Date.now() - i * 1000
        }))
        localStorage.setItem(key, JSON.stringify(library))
      })
      const history = b.getByRole('button', { name: 'Browsing history', exact: true })
      await history.click()
      const search = b.getByRole('searchbox', { name: 'Search', exact: true })
      const initial = await search.boundingBox()
      await b.getByText('Article 0', { exact: true }).hover()
      await second.mouse.wheel(0, 4000)
      await expect(b.getByText('Article 19', { exact: true })).toBeInViewport()
      await expect(history).toBeInViewport()
      expect(await search.boundingBox()).toEqual(initial)
      const next = b.getByRole('button', { name: 'Next page', exact: true })
      await expect(b.getByText('Article 20', { exact: true })).toHaveCount(0)
      await next.click()
      await expect(b.getByText('Article 20', { exact: true })).toBeInViewport()
      await expect(next).toBeDisabled()
      await search.fill('Article 39')
      await expect(next).toHaveCount(0)
      await expect(b.getByText('Article 39', { exact: true })).toBeInViewport()
    }
  } finally {
    await context.close()
  }
})

test('S01 S10 S12 S13 S16 chat reuse follows the actual document across two independent histories', async ({
  app,
  browser
}, info) => {
  test.setTimeout(180000)
  const root = process.env.EB_EVIDENCE || info.outputDir
  const web = await browser.newPage({ viewport: { width: 1370, height: 900 } })
  const log: string[] = []
  const site = createServer((req, res) => {
    if (req.url === '/tone') {
      res.writeHead(200, { 'Content-Type': 'audio/wav' }).end(tone())
      return
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/publisher.html' }).end()
      return
    }
    if (req.url !== '/favicon.ico') log.push(req.url!)
    if (req.url === '/waiting') return
    const title =
      req.url === '/journal.html'
        ? 'Journal article'
        : req.url === '/publisher.html'
          ? 'Publisher'
          : 'Recovered'
    res.writeHead(200, {
      'Content-Type': 'text/html;charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY'
    }).end(`<!doctype html><title>${title}</title>
      <style>body{margin:0}button,a{display:block;width:200px;height:55px;line-height:55px;box-sizing:border-box}</style>
      <a href="#abstract">Abstract</a>
      <button onclick="history.pushState({},'', '#section')">Section</button>
      <button onclick="history.replaceState({},'', '#revised')">Revised</button>
      <a href="/redirect">Publisher</a><button onclick="player.play()">Listen</button><audio loop id=player src="/tone" onplaying="fetch('/playing')" onpause="fetch('/paused')"></audio><h1>${title}</h1>
      <script>
        document.addEventListener('click',event=>fetch('/clicked/'+event.target.textContent.slice(0,9)+'/'+event.ctrlKey+'/'+event.metaKey))
        window.addEventListener('hashchange',()=>fetch('/hash/'+location.hash.slice(1)))
        window.addEventListener('load',()=>fetch('/ready'))
      </script>`)
  })
  const origin = await listenLocal(site)
  const article = origin + '/journal.html'
  const prompt = 'Cite the journal at ' + article
  try {
    const desktop = await startProject(app, 'Peer review')
    await sendPrompt(desktop, prompt, 'Review the evidence')
    for (const [label, page] of await pairedSession(app, desktop, web, 'Peer review', prompt)) {
      log.length = 0
      const shell = page.url()
      const bar = page.locator('[data-browser-navigation]:visible')
      const field = bar.getByRole('textbox', { name: 'URL' })
      const surface = browserSurface(page)
      const tabs = page.locator('[data-browser-surface]')
      const link = page.getByRole('link', { name: 'Journal article', exact: true })
      const visit = async (expected: string): Promise<void> => {
        await expect(field).toHaveValue(expected)
        await expect(surface).toBeVisible()
        await expect(page.locator('[data-browser-file-tools]')).toHaveCount(0)
        await expect(bar.getByRole('button', { name: /Back to / })).toHaveCount(0)
        expect(page.url()).toBe(shell)
      }
      const click = clickBrowserRow(surface, 60)
      const back = bar.getByRole('button', { name: 'Back', exact: true })
      const forward = bar.getByRole('button', { name: 'Forward', exact: true })
      await link.click()
      await visit(article)
      await expect.poll(() => log.filter((x) => x === '/journal.html').length).toBe(1)
      await bar.getByRole('button', { name: 'Bookmark', exact: true }).click()
      await link.click()
      await expect(tabs).toHaveCount(1)
      await expect(back).toBeDisabled()
      await click(245)
      await expect.poll(() => log.includes('/playing')).toBe(true)
      await link.click({ modifiers: ['ControlOrMeta', 'Shift'] })
      await expect(tabs).toHaveCount(2)
      await expect.poll(() => log.filter((x) => x === '/journal.html').length).toBe(2)
      await visit(article)
      const articles = page.getByRole('tab', { name: 'Journal article', exact: true })
      await expect(articles).toHaveCount(2)
      await expect.poll(() => log.includes('/paused'), { timeout: 4000 }).toBe(true)
      await expect.poll(() => log.filter((x) => x === '/ready').length).toBe(2)
      await click(26)
      await expect.poll(() => log.includes('/hash/abstract')).toBe(true)
      await visit(article + '#abstract')
      await click(79)
      await visit(article + '#section')
      await click(135)
      await visit(article + '#revised')
      await link.click()
      await visit(article)
      await expect(tabs).toHaveCount(2)
      await expect(back).toBeDisabled()
      await click(196)
      await visit(origin + '/publisher.html')
      await expect(page.getByRole('tab', { name: 'Publisher', exact: true })).toBeVisible()
      await page.getByRole('tab', { name: 'Journal article', exact: true }).click()
      await visit(article + '#revised')
      await back.click()
      await visit(article + '#abstract')
      await back.click()
      await visit(article)
      await expect(back).toBeDisabled()
      await forward.click()
      await visit(article + '#abstract')
      await forward.click()
      await visit(article + '#revised')
      await expect(forward).toBeDisabled()
      await page.getByRole('tab', { name: 'Publisher', exact: true }).click()
      await visit(origin + '/publisher.html')
      await bar.getByRole('button', { name: 'Reload', exact: true }).click()
      await expect.poll(() => log.filter((x) => x === '/publisher.html').length).toBe(2)
      await back.click()
      await visit(article)
      await expect(back).toBeDisabled()
      await forward.click()
      await visit(origin + '/publisher.html')
      await page.screenshot({
        animations: 'disabled',
        path: join(root, label + '-independent.png')
      })
      await link.click()
      await expect(tabs).toHaveCount(3)
      await visit(article)
      await expect(back).toBeDisabled()
      await bar.getByRole('button', { name: /Close preview/ }).click()
      await expect(tabs).toHaveCount(2)
      await field.fill('journal.html')
      const suggestions = page.getByRole('listbox', { name: 'URL' })
      const addresses = await suggestions.getByRole('option').allTextContents()
      expect(addresses.filter((label) => label.endsWith(' · ' + article))).toHaveLength(1)
      expect(addresses.length).toBeLessThanOrEqual(6)
      await field.press('ArrowDown')
      await expect(suggestions.getByRole('option', { selected: true })).toContainText(article)
      await expect(field).toBeFocused()
      await field.press('Escape')
      await expect(suggestions).toBeHidden()
      await field.fill('journal.html')
      await field.press('ArrowDown')
      await field.press('Enter')
      await visit(article)
      await page.screenshot({ animations: 'disabled', path: join(root, label + '-suggestion.png') })
      await field.fill(origin + '/waiting')
      await field.press('Enter')
      await expect.poll(() => log.includes('/waiting')).toBe(true)
      const stop = bar.getByRole('button', { name: 'Stop', exact: true })
      await expect(stop).toBeVisible({ timeout: 4000 })
      await stop.click()
      await expect(bar.getByRole('button', { name: 'Reload', exact: true })).toBeVisible({
        timeout: 4000
      })
      await visit(article)
      await expect(page.getByRole('button', { name: 'Try again', exact: true })).toHaveCount(0)
      console.log(label, 'actual URL reuse and traversal', log)
    }
  } finally {
    await web.close()
    site.close()
  }
})

test('S01 S12 large course traverses a long chain and closes three tabs @capacity', async ({
  app,
  browser
}, info) => {
  test.setTimeout(180000)
  const root = process.env.EB_EVIDENCE || info.outputDir
  const { execFileSync } = await import('node:child_process')
  const sample = (): { rssKiB: number | null; children: number | null } => {
    if (process.platform === 'win32') return { rssKiB: null, children: null }
    const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .map((line) => line.trim().split(/\s+/).map(Number))
    const tree = new Set([process.pid])
    for (let i = 0; i < 8; i++) for (const [pid, ppid] of rows) if (tree.has(ppid)) tree.add(pid)
    return {
      rssKiB: rows.filter(([pid]) => tree.has(pid)).reduce((sum, row) => sum + row[2], 0),
      children: tree.size - 1
    }
  }
  const web = await browser.newPage({ viewport: { width: 1150, height: 810 } })
  const requests: string[] = []
  let hoveredPath = ''
  const server = createServer((req, res) => {
    const path = req.url || '/'
    if (path.startsWith('/hover/read/')) {
      hoveredPath = path.slice('/hover'.length)
      res.writeHead(204).end()
      return
    }
    if (path === '/chart.js') {
      res
        .writeHead(200, { 'Content-Type': 'text/javascript' })
        .end("document.getElementById('chart').textContent='Chart ready'")
      return
    }
    if (path.startsWith('/read/')) requests.push(path)
    const next = Number(path.split('/').pop()) + 1
    res
      .writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
      .end(
        '<title>Paper ' +
          path +
          `</title><a style="display:block;padding:50px" onpointerenter="fetch('/hover'+location.pathname)" href="/read/` +
          next +
          '">Read next</a>'
      )
  })
  const origin = await listenLocal(server)
  const name = 'course.html'
  const content = Buffer.from(lesson(origin) + '<!--' + 'x'.repeat(18 * 1024 * 1024) + '-->')
  let sockets = 0
  web.on('websocket', (socket) => {
    if (new URL(socket.url()).pathname !== '/browser') return
    sockets++
    socket.on('close', () => sockets--)
  })
  try {
    const desktop = await readyAgent(app)
    await app.setMainWindowSize(1150, 810)
    await createProject(desktop, 'Statistics')
    await attachHtml(desktop, name, content)
    const prompt = `Review these pages: ${origin}/read/0 ${origin}/read/1`
    await sendPrompt(desktop, prompt, 'Reading list:')
    for (const [label, page] of await pairedSession(app, desktop, web, 'Statistics', prompt)) {
      const bar = page.locator('[data-browser-navigation]:visible')
      const field = bar.getByRole('textbox')
      const surface = browserSurface(page)
      const all = page.locator('webview,[data-hosted-browser]')
      const connections = (): number =>
        page === web
          ? sockets
          : page
              .context()
              .pages()
              .filter(
                (p) =>
                  p.url().startsWith('open-science-preview://app-') ||
                  p.url().startsWith(origin + '/read/')
              ).length
      const initial = sample()
      let peakKiB = initial.rssKiB
      const timer = setInterval(() => {
        const value = sample().rssKiB
        if (value) peakKiB = Math.max(peakKiB || 0, value)
      }, 400)
      try {
        const started = Date.now()
        await page.getByRole('button', { name: 'Preview uploaded attachment ' + name }).click()
        await expect(surface).toBeVisible({ timeout: 20000 })
        await expect.poll(connections).toBe(1)
        if (page === desktop)
          await expect(guestPage(page)!.locator('h1')).toHaveText('统计学 · 置信区间')
        const startupMs = Date.now() - started
        const loaded = sample()
        const file = page.getByRole('tab', { name, exact: true })
        for (const colorScheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme })
          await expect
            .poll(() => page.locator('html').evaluate((n) => n.classList.contains('dark')))
            .toBe(colorScheme === 'dark')
          await expect(page.locator('[data-browser-file-tools]:visible')).toBeVisible()
          expect(await bar.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
          const path = join(root, label + '-large-' + colorScheme + '.png')
          await page.getByRole('button', { name: 'Show HTML source' }).waitFor()
          await page.evaluate(async () => {
            await Promise.all(
              document
                .getAnimations()
                .filter((a) => a instanceof CSSTransition)
                .map((a) => a.finished.catch(() => {}))
            )
          })
          if (page === desktop) await writeFile(path, await app.captureBrowserViewport())
          else await page.screenshot({ path, animations: 'disabled' })
        }
        requests.length = 0
        hoveredPath = ''
        for (const index of [0, 1]) {
          await page.getByRole('link', { name: 'Read /read/' + index }).click()
          await expect(
            page.getByRole('tab', { name: 'Paper /read/' + index, exact: true })
          ).toBeVisible({ timeout: 15000 })
          await expect(surface).toBeVisible()
        }
        await expect(all).toHaveCount(3)
        await expect.poll(connections).toBe(3)
        const multiple = sample()
        const begin = Date.now()
        const position = { x: 50, y: 50 }
        for (let i = 2; i <= 16; i++) {
          // A committed URL can precede the guest's first interactive frame.
          await expect
            .poll(async () => {
              await surface.hover({ position })
              return hoveredPath
            })
            .toBe('/read/' + (i - 1))
          await surface.click({ position })
          await expect(field).toHaveValue(origin + '/read/' + i)
        }
        const chainMs = Date.now() - begin
        expect(requests).toEqual(Array.from({ length: 17 }, (_, i) => '/read/' + i))
        await expect(all).toHaveCount(3)
        await expect.poll(connections).toBe(3)
        const chain = sample()
        const switched = Date.now()
        await file.click()
        await expect(field).toHaveValue(name)
        await expect(surface).toBeVisible()
        const returnMs = Date.now() - switched
        await page.screenshot({ path: join(root, label + '-large-return.png') })
        for (let count = 2; count >= 0; count--) {
          await bar.getByRole('button', { name: /Close preview/ }).click()
          await expect(all).toHaveCount(count)
          await expect.poll(connections).toBe(count)
        }
        const closed = sample()
        // Sample RSS after closing the UI. Server page lifetime is tested separately.
        await new Promise((resolve) => setTimeout(resolve, 2500))
        const settled = sample()
        const data = {
          label,
          bytes: content.length,
          initial,
          loaded,
          multiple,
          chain,
          closed,
          settled,
          peakKiB,
          startupMs,
          chainMs,
          returnMs,
          connections: connections(),
          requests
        }
        console.log(data)
        await writeFile(join(root, label + '-resources.json'), JSON.stringify(data, null, 2))
      } finally {
        clearInterval(timer)
      }
    }
  } finally {
    await web.close()
    server.close()
  }
})
