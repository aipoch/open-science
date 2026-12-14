import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'

const playwright = vi.hoisted(() => ({
  launch: vi.fn(),
  close: vi.fn(),
  newContext: vi.fn(),
  route: vi.fn(),
  newPage: vi.fn(),
  goto: vi.fn(),
  evaluate: vi.fn()
}))

vi.mock('playwright-core', () => ({
  chromium: {
    launch: playwright.launch
  }
}))

import { checkFilmInChromium } from './chromium.js'

beforeEach(() => {
  vi.clearAllMocks()
  playwright.close.mockResolvedValue(undefined)
  playwright.route.mockResolvedValue(undefined)
  playwright.goto.mockResolvedValue(undefined)
  playwright.newPage.mockImplementation(async () => ({
    mainFrame: () => 'main',
    goto: playwright.goto,
    evaluate: playwright.evaluate
  }))
  playwright.newContext.mockImplementation(async () => ({
    route: playwright.route,
    newPage: playwright.newPage
  }))
  playwright.launch.mockImplementation(async () => ({
    newContext: playwright.newContext,
    close: playwright.close
  }))
})

it('closes a failed Chromium navigation and retries once in a fresh browser', async () => {
  const root = await mkdtemp(join(tmpdir(), 'film-chromium-retry-'))
  const htmlPath = join(root, 'player.html')
  playwright.goto
    .mockRejectedValueOnce(
      new Error(
        'page.goto: net::ERR_FAILED at https://research-video.invalid/player?render&ar=16x9'
      )
    )
    .mockImplementationOnce(async () => {
      expect(playwright.close).toHaveBeenCalledTimes(1)
      expect(playwright.launch).toHaveBeenCalledTimes(2)
    })
  playwright.evaluate
    .mockResolvedValueOnce({ W: 1920, H: 1080, duration: 2 })
    .mockResolvedValueOnce({
      issues: [{ scene: 'hook', message: 'test issue' }],
      frames: [{ scene: 'hook', time: 0 }]
    })
  try {
    await writeFile(htmlPath, '<meta name="open-science-research-video" content="1">')
    await expect(
      checkFilmInChromium(htmlPath, new AbortController().signal, true)
    ).resolves.toEqual([{ scene: 'hook', message: '16x9: test issue' }])
    expect(playwright.launch).toHaveBeenCalledTimes(2)
    expect(playwright.close).toHaveBeenCalledTimes(2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('stops after one retry when transient Chromium navigation errors persist', async () => {
  const root = await mkdtemp(join(tmpdir(), 'film-chromium-retry-fail-'))
  const htmlPath = join(root, 'player.html')
  const second = new Error('page.goto: net::ERR_ABORTED; maybe frame was detached?')
  playwright.goto
    .mockRejectedValueOnce(
      new Error('page.goto: net::ERR_FAILED at https://research-video.invalid/player')
    )
    .mockRejectedValueOnce(second)
  try {
    await writeFile(htmlPath, '<meta name="open-science-research-video" content="1">')
    await expect(checkFilmInChromium(htmlPath, new AbortController().signal, true)).rejects.toBe(
      second
    )
    expect(playwright.launch).toHaveBeenCalledTimes(2)
    expect(playwright.close).toHaveBeenCalledTimes(2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('does not retry non-load navigation errors or aborted checks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'film-chromium-no-retry-'))
  const htmlPath = join(root, 'player.html')
  const timeout = new Error('page.goto: Timeout 30000ms exceeded.')
  playwright.goto.mockRejectedValueOnce(timeout)
  try {
    await writeFile(htmlPath, '<meta name="open-science-research-video" content="1">')
    await expect(checkFilmInChromium(htmlPath, new AbortController().signal, true)).rejects.toBe(
      timeout
    )
    expect(playwright.launch).toHaveBeenCalledTimes(1)
    expect(playwright.close).toHaveBeenCalledTimes(1)

    vi.clearAllMocks()
    const controller = new AbortController()
    const reason = new Error('Cancelled')
    playwright.goto.mockImplementationOnce(async () => {
      controller.abort(reason)
      throw new Error('page.goto: net::ERR_ABORTED')
    })
    await expect(checkFilmInChromium(htmlPath, controller.signal, true)).rejects.toBe(reason)
    expect(playwright.launch).toHaveBeenCalledTimes(1)
    expect(playwright.close).toHaveBeenCalledTimes(2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
