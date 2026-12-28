import { expect, test } from '@playwright/test'
import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { buildSceneVideoPlayer } from '@aipoch/research-film'
import { join } from 'node:path'

type FrameResult = {
  kind: string
  observation?: string
  text?: string
  framing?: { panelLayoutIssue?: string }
}

const resources = join(__dirname, '../../packages/research-film/resources/scene')

test('the film scrolls from the first turn, eases the panel, and holds the final conversation in context', async ({
  page
}, testInfo) => {
  const question = 'How do the projected curves change?'
  const answer = 'Adjust the wave amplitude and compare the two projections. '.repeat(8).trim()
  const followup = 'Now compare the second projection.'
  const last = 'Both curves move together. '.repeat(100).trim()
  const pose = { eye: [1, 2, 3], aim: [0, 0, 0], fov: 40 }
  const tourPath = testInfo.outputPath('tour.json')
  const scenePath = testInfo.outputPath('tank.html')
  await writeFile(
    scenePath,
    `<canvas></canvas><script>
      function draw() { document.querySelector('canvas').getContext('2d').fillRect(5, 5, 10, 10) }
      addEventListener('message', ({data}) => {
        if (data?.kind === 'tour-frame') document.documentElement.dataset.panel = data.panelOpacity
      })
    </script>`
  )
  await writeFile(
    tourPath,
    JSON.stringify({
      title: 'Wave tank',
      titleLines: ['Wave tank'],
      series: '3D Studio',
      duration: 16,
      workspaceChat: 'session',
      narration: [{ at: 0.3, text: 'Explore the tank.' }],
      shots: [
        { at: 0, title: 'Wave tank', treatment: 'open', start: pose, finish: pose },
        {
          at: 8,
          title: 'Compare projections',
          exhibit: 'tank',
          demonstrate: true,
          actionSurface: 'panel',
          start: pose,
          finish: pose
        },
        { at: 12, title: 'Return', treatment: 'close', start: pose, finish: pose }
      ]
    })
  )
  const film = await buildSceneVideoPlayer({
    tourPath,
    scenePath,
    outputDirectory: testInfo.outputPath('film'),
    mix: await readFile(join(resources, 'audio/closing-voice.wav')),
    captions: [],
    session: {
      sessionTitle: 'Wave tank',
      project: 'Water study',
      provenance: { projectId: 'p', sessionId: 's', sourceClaimsIndependentlyVerified: false },
      messages: [
        { i: 0, id: 'q', role: 'user', md: question, artifactIds: [] },
        { i: 1, id: 'a', role: 'agent', md: answer, artifactIds: [] },
        {
          i: 2,
          id: 'hidden',
          role: 'user',
          workspaceVisible: false,
          md: 'Internal event',
          artifactIds: []
        },
        { i: 3, id: 'q2', role: 'user', md: followup, artifactIds: [] },
        { i: 4, id: 'a2', role: 'assistant', md: last, artifactIds: [] }
      ]
    }
  })
  await page.goto(pathToFileURL(film.playerPath).href + '?render=1')
  await page.evaluate(() => (window as typeof window & { __ready: Promise<unknown> }).__ready)
  const opening = page.frameLocator('#openingWorkspace')
  const closing = page.frameLocator('#workspace')
  for (const frame of [opening, closing]) {
    const rows = frame.locator('[data-film-role]')
    await expect(rows).toHaveText([question, answer, followup, last])
    expect(
      await rows.evaluateAll((elements) => elements.map((el) => el.getAttribute('data-message-id')))
    ).toEqual(['q', 'a', 'q2', 'a2'])
  }
  const chat = opening.locator('.scrollbar-message')
  const seek = (time: number): Promise<void> =>
    page.evaluate(
      (at) => (window as typeof window & { __seek(at: number): Promise<void> }).__seek(at),
      time
    )
  for (const [width, height, sourceWidth, questionSize] of [
    [1280, 720, 800, 15],
    [540, 304, 560, 14]
  ]) {
    await page.setViewportSize({ width, height })
    await expect(page.locator('#openingWorkspace')).toHaveCSS('width', sourceWidth + 'px')
    const body = opening.locator('[data-film-role="assistant"] > div').first()
    await expect(body).toHaveCSS('font-size', '13px')
    await expect(body).toHaveCSS('line-height', '20px')
    await expect(body).toHaveText(answer)
    await expect(opening.locator('[data-film-role="user"] > div').first()).toHaveCSS(
      'font-size',
      questionSize + 'px'
    )
    await seek(0)
    await expect.poll(() => chat.evaluate((el) => el.scrollTop)).toBe(0)
    await seek(6)
    await expect.poll(() => chat.evaluate((el) => el.scrollTop)).toBeGreaterThan(12)
    await seek(13)
    const closingChat = closing.locator('.scrollbar-message')
    const fromLast = await closingChat.evaluate((el) => {
      const rows = el.querySelectorAll('[data-film-role]')
      const view = el.getBoundingClientRect()
      return {
        lastStart: rows[rows.length - 1].getBoundingClientRect().top - view.top,
        previousBottom: rows[rows.length - 2].getBoundingClientRect().bottom - view.top,
        height: view.height,
        top: el.scrollTop
      }
    })
    expect(fromLast.lastStart).toBeGreaterThan(0)
    expect(fromLast.lastStart).toBeLessThan(fromLast.height)
    expect(fromLast.previousBottom).toBeGreaterThan(0)
    await seek(15)
    expect(await closingChat.evaluate((el) => el.scrollTop)).toBe(fromLast.top)
    await seek(0)
    await expect.poll(() => chat.evaluate((el) => el.scrollTop)).toBe(0)
  }
  const scene = closing.frameLocator('#world').locator('html')
  const weight = async (time: number): Promise<number> => {
    await seek(time)
    return Number(await scene.getAttribute('data-panel'))
  }
  const samples = []
  for (const time of [8, 8.4, 8.6, 8.8, 9, 11.2, 11.5, 11.8, 12]) samples.push(await weight(time))
  expect(samples[0]).toBe(0)
  expect(samples[1]).toBeGreaterThan(0)
  expect(samples[1]).toBeLessThan(samples[2])
  expect(samples[2]).toBeLessThan(samples[3])
  expect(samples[3]).toBeLessThan(1)
  expect(samples.slice(4, 6)).toEqual([1, 1])
  expect(samples[6]).toBeLessThan(1)
  expect(samples[6]).toBeGreaterThan(samples[7])
  expect(samples[8]).toBe(0)
  expect(await weight(8.6)).toBe(samples[2])
  await page.goto(pathToFileURL(film.playerPath).href)
  await page.getByRole('button', { name: 'Fullscreen', exact: true }).click()
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
  await page.getByRole('button', { name: 'Exit fullscreen' }).click()
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
})

test('action playback follows changing slider readouts while a reading shot still requires its passage', async ({
  page
}) => {
  await page.setContent(
    '<div id="panel"><div id="panel-body"><label for="mb-s">Position</label><input id="mb-s" type="range" min="0" max="100"><p id="mb-read">Position 50</p><canvas width="200" height="70"></canvas><p>Unrelated context</p></div></div>'
  )
  await page.addScriptTag({ path: join(resources, 'native-tour.js') })
  await page.evaluate(() => {
    const w = window as typeof window & {
      attachNativeFilmTour: (options: object) => void
    }
    Object.assign(w, {
      nativeFilmRoom: () => undefined,
      nativeFilmCamera: () => ({ calibrate: () => undefined, draw: () => ({}) }),
      waitForFilmCanvas: () => undefined
    })
    const input = document.querySelector<HTMLInputElement>('#mb-s')!
    input.oninput = () => {
      document.querySelector('#mb-read')!.textContent = 'Position ' + input.value
    }
    w.attachNativeFilmTour({
      scene: {},
      camera: {},
      renderer: { domElement: document.createElement('canvas') },
      stations: [{ id: 'modular' }],
      open: () => undefined,
      close: () => undefined
    })
  })
  const seek = (progress: number, demonstrate = true, action = 'mb-s'): Promise<FrameResult> =>
    page.evaluate(
      ({ progress, demonstrate, action }) =>
        new Promise<FrameResult>((resolve) => {
          const receive = (event: MessageEvent): void => {
            if (!['tour-painted', 'tour-error'].includes(event.data?.kind)) return
            window.removeEventListener('message', receive)
            resolve(event.data)
          }
          window.addEventListener('message', receive)
          window.postMessage(
            {
              kind: 'native-tour-frame',
              exhibit: 'modular',
              showPanel: true,
              panelOpacity: 1,
              viewport: { width: 1, height: 1 },
              action,
              demonstrate,
              actionProgress: progress,
              panelExcerpt: 'Position 50',
              cameraMove: { from: {}, to: {}, progress: 1 }
            },
            '*'
          )
        }),
      { progress, demonstrate, action }
    )
  for (const position of [0, 1, 0]) {
    expect(await seek(position)).toMatchObject({
      kind: 'tour-painted',
      observation: 'Position ' + position * 100
    })
  }
  await expect(page.locator('#panel canvas')).toBeVisible()
  await expect(page.getByText('Unrelated context')).toBeHidden()
  expect((await seek(1)).framing?.panelLayoutIssue).toBeUndefined()
  const clippedValue = await page.addStyleTag({
    content: '#mb-read { width:8px;white-space:nowrap;overflow:hidden }'
  })
  expect((await seek(1)).framing?.panelLayoutIssue).toContain('Clipped content')
  await clippedValue.evaluate((node) => {
    node.parentNode?.removeChild(node)
  })
  await page.addStyleTag({ content: '#panel-body { max-height:24px; overflow:hidden }' })
  expect((await seek(1)).framing?.panelLayoutIssue).toContain('Clipped')
  expect(await seek(0, false)).toMatchObject({
    kind: 'tour-error',
    text: expect.stringContaining('passage is unavailable')
  })
  expect(await seek(0, true, 'missing')).toMatchObject({
    kind: 'tour-error',
    text: expect.stringContaining('control is missing')
  })
})
