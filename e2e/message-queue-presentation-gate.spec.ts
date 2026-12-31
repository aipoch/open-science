import { expect } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { test } from './fixtures/electron-app'
import { createProjectViaUi } from './fixtures/project'
import { submitPromptViaUi } from './fixtures/conversation'

// Pacing must actually run: hidden windows emulate reduced motion (instant commits), so this
// journey needs a normal window with live animation frames.
test.use({ windowMode: 'normal' })

const PROJECT_NAME = 'Queue presentation gate project'
const WARMUP_PROMPT = 'Summarize the deterministic fixture.'
const GATE_PROMPT = 'Hold the queue until the reveal finishes.'
const FOLLOW_UP = 'Follow-up after the reveal.'
// The fake agent replies with this fixed text for any prompt without a journey route.
const AGENT_REPLY = 'Deterministic reply: Summarize the deterministic fixture.'

test('follows the expanding edge of a large reply before releasing the queued message', async ({
  app
}, testInfo) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()

  await createProjectViaUi(page, PROJECT_NAME)
  await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible()

  const conversation = page.getByRole('region', { name: 'Conversation' })
  const textbox = page.getByRole('textbox', { name: 'Ask anything' })
  const sendButton = page.getByRole('button', { name: 'Send message' })

  // Warm-up turn: queueing during a brand-new conversation's first turn is a separate flow;
  // the presentation race this spec covers happens on an established session.
  await textbox.fill(WARMUP_PROMPT)
  await expect(sendButton).toBeEnabled()
  await sendButton.click()
  await expect(conversation.getByText(AGENT_REPLY, { exact: true })).toHaveCount(1)

  const releaseFile = join(await app.createTestDirectory('queue-stream'), 'release')
  await textbox.fill(`${GATE_PROMPT} Release file: ${JSON.stringify(releaseFile)}`)
  await expect(sendButton).toBeEnabled()
  const idleSendBounds = await sendButton.boundingBox()
  const idleMenuBounds = await page.getByTestId('branch-send-menu-trigger').boundingBox()
  // Subscribe before sending to catch even a short expansion.
  const sawMask = conversation.evaluate(
    (region) =>
      new Promise<boolean>((resolve) => {
        const observe = (event: Event): void => {
          if (
            !(event instanceof TransitionEvent) ||
            event.propertyName !== 'height' ||
            !(event.target instanceof HTMLElement) ||
            !event.target.matches('[data-agent-markdown-presentation]')
          )
            return
          const mask = event.target.querySelector('[data-agent-markdown-presentation-mask]')
          region.removeEventListener('transitionstart', observe)
          resolve(!!mask && mask.getBoundingClientRect().height > 0)
        }
        region.addEventListener('transitionstart', observe)
        setTimeout(() => resolve(false), 10000)
      })
  )
  await sendButton.click()

  // Queue a follow-up while the gated turn is still streaming.
  const queueSubmit = page.getByTestId('composer-queue-submit')
  const stop = page.getByRole('button', { name: 'Cancel run', exact: true })
  const options = page.getByTestId('running-side-chat-menu-trigger')
  await expect(stop).toBeVisible()
  await expect(sendButton).toHaveCount(0)
  await expect(queueSubmit).toHaveCount(0)
  const stopBounds = await stop.boundingBox()
  const runningMenuBounds = await options.boundingBox()
  expect(stopBounds!.x).toBeCloseTo(idleSendBounds!.x, 0)
  expect(stopBounds!.width).toBe(idleSendBounds!.width)
  expect(runningMenuBounds!.x).toBeCloseTo(idleMenuBounds!.x, 0)
  await page.screenshot({ path: testInfo.outputPath('running-primary-control.png') })
  await textbox.fill(FOLLOW_UP)
  await expect(queueSubmit).toBeVisible()
  await expect(stop).toHaveCount(0)
  const queueBounds = await queueSubmit.boundingBox()
  expect(queueBounds!.x).toBeCloseTo(stopBounds!.x, 0)
  expect(queueBounds!.width).toBe(stopBounds!.width)
  await textbox.fill('   ')
  await expect(stop).toBeVisible()
  await expect(queueSubmit).toHaveCount(0)
  await textbox.fill(FOLLOW_UP)
  await options.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('menuitem', { name: 'Cancel run', exact: true })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('running-draft-stop-menu.png') })
  await page.keyboard.press('Escape')
  await expect(options).toBeFocused()
  await queueSubmit.click()
  await expect(stop).toBeVisible()
  await expect(queueSubmit).toHaveCount(0)
  const queueTrigger = page.getByTestId('composer-queue-trigger')
  await expect(queueTrigger).toBeVisible()
  await expect(conversation.getByText(FOLLOW_UP)).toHaveCount(0)
  const presentationShell = conversation.locator(
    '[data-agent-markdown-presentation=""][data-active="true"]'
  )
  await expect(presentationShell).toHaveCount(1)
  await expect(presentationShell).toContainText('Queue gate lead-in chunk 3.')
  expect(await sawMask).toBe(true)
  // The source remains open until we write the release file.
  await expect(presentationShell.locator('[data-agent-markdown-presentation-mask]')).toBeHidden()
  await expect(presentationShell).toBeVisible()
  await expect(stop).toBeVisible()
  // Thinking and the completed turn's actions occupy the same line below the text.
  const footerGap = await conversation.evaluate((region) => {
    const previous = region.querySelector(
      '[data-agent-markdown-presentation][data-active="false"]'
    )!
    const footer = region.querySelector('[data-slot="assistant-message-footer"]')!
    return footer.getBoundingClientRect().top - previous.getBoundingClientRect().bottom
  })
  const thinkingGap = (): Promise<number | null | undefined> =>
    presentationShell.evaluate((shell) => {
      const indicator = shell
        .closest('[data-slot="message-scroller-viewport"]')!
        .querySelector('[data-testid="open-science-thinking-indicator"]')
        ?.closest('[role="status"]')
      return (
        indicator && indicator.getBoundingClientRect().top - shell.getBoundingClientRect().bottom
      )
    })
  expect(await thinkingGap()).toBeCloseTo(footerGap, 0)
  await page.screenshot({ path: testInfo.outputPath('queued-during-reveal.png') })

  // The final burst arrives in a single event. Check the DOM at queue release
  // as well as during the reveal so a premature dispatch cannot pass.
  await conversation.evaluate((element, followUp) => {
    const state = { previousReplyComplete: false, observed: false }
    Object.assign(window, { __queueReleaseEvidence: state })
    const observer = new MutationObserver(() => {
      const text = element.textContent ?? ''
      if (!text.includes(followUp)) return
      state.observed = true
      state.previousReplyComplete = text.split('Queue gate backlog paragraph:').length - 1 === 200
      observer.disconnect()
    })
    observer.observe(element, { childList: true, characterData: true, subtree: true })
  }, FOLLOW_UP)
  await writeFile(releaseFile, '')

  // While the burst is taller than the viewport, its unrevealed tail must
  // stay clipped and the visible edge must not outrun the scroll position.
  await expect
    .poll(
      () =>
        presentationShell.evaluate((shell) => {
          const viewport = shell.closest('[data-slot="message-scroller-viewport"]')!
          const visible = shell.getBoundingClientRect().height
          return (
            visible > viewport.clientHeight &&
            shell.firstElementChild!.getBoundingClientRect().height > visible + 100 &&
            viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 20
          )
        }),
      { timeout: 15000 }
    )
    .toBe(true)
  await expect(conversation.getByText(FOLLOW_UP)).toHaveCount(0)
  expect(await thinkingGap()).toBeCloseTo(footerGap, 0)
  await page.screenshot({ path: testInfo.outputPath('burst-during-reveal.png') })

  await expect(conversation.getByText(FOLLOW_UP)).toBeVisible({ timeout: 30000 })
  expect(
    await page.evaluate(
      () =>
        (
          window as unknown as {
            __queueReleaseEvidence: { previousReplyComplete: boolean; observed: boolean }
          }
        ).__queueReleaseEvidence
    )
  ).toEqual({ previousReplyComplete: true, observed: true })
  await expect(queueTrigger).toHaveCount(0)
  await expect(conversation.getByText(AGENT_REPLY, { exact: true }).last()).toBeVisible()
})

test('Send now defers to the main queue while a Side chat is running and injection is unavailable', async ({
  app
}, testInfo) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await app.setMainWindowSize(1400, 1000)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await createProjectViaUi(page, 'Send now lifecycle project')
  const textbox = page.getByRole('textbox', { name: 'Ask anything' })
  const send = page.getByRole('button', { name: 'Send message' })
  const conversation = page.getByRole('region', { name: 'Conversation' })
  await textbox.fill(WARMUP_PROMPT)
  await send.click()
  await expect(conversation.getByText(AGENT_REPLY, { exact: true })).toHaveCount(1)

  await page.getByTestId('branch-send-menu-trigger').click()
  await page.getByTestId('menu-side-chat').click()
  const sidePanel = page.getByTestId('side-chat-panel')
  // This fixture streams a reply and holds its turn until explicitly cancelled.
  await sidePanel
    .getByPlaceholder('Follow up…')
    .fill('Run the framework Resume acceptance journey.')
  await sidePanel.getByRole('button', { name: 'Send Side chat follow up' }).click()
  await expect(
    sidePanel.getByText('Framework execution ready for Stop.', { exact: true })
  ).toBeVisible()

  const releaseFile = join(await app.createTestDirectory('send-now'), 'release')
  await textbox.fill(`${GATE_PROMPT} Release file: ${JSON.stringify(releaseFile)}`)
  await expect(send).toBeEnabled()
  await send.click()
  const queueSubmit = page.getByTestId('composer-queue-submit')
  await expect(page.getByRole('button', { name: 'Cancel run', exact: true })).toBeVisible()
  await textbox.fill(FOLLOW_UP)
  await queueSubmit.click()
  await page.getByTestId('composer-queue-trigger').click()
  const sendNow = page.getByRole('button', { name: 'Send now', exact: true })
  await expect(sendNow).toBeVisible()
  // The deterministic provider deliberately has no mid-turn injection capability.
  // Each click must settle without interrupting the current turn or losing the queued text.
  await sendNow.click()
  await expect(
    page
      .getByRole('region', { name: 'Message queue' })
      .getByText('Sends after this run', { exact: true })
  ).toBeVisible()
  await expect(sendNow).toBeEnabled()
  await sendNow.click()
  await expect(sendNow).toBeEnabled()
  await expect(conversation.getByText(FOLLOW_UP, { exact: true })).toHaveCount(0)

  await writeFile(releaseFile, '')
  await expect(conversation.getByText(FOLLOW_UP, { exact: true })).toHaveCount(1, {
    timeout: 30000
  })
  await expect(page.getByTestId('composer-queue-trigger')).toHaveCount(0)
  const cancelSideChat = sidePanel.getByRole('button', { name: 'Cancel Side chat response' })
  await expect(cancelSideChat).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('main-queue-during-side-chat.png') })
  await cancelSideChat.click()
  await textbox.fill('Next message after Send now')
  await expect(send).toBeEnabled()
  await send.click()
  await expect(conversation.getByText('Next message after Send now', { exact: true })).toHaveCount(
    1
  )
})

test('renders expensive streamed output through the native parser Worker and completes the reply', async ({
  app
}) => {
  test.setTimeout(180_000)
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await page.evaluate(() => {
    let parsedSnapshots = 0
    Object.assign(window, { __nativeMarkdownParses: () => parsedSnapshots })
    window.Worker = new Proxy(window.Worker, {
      construct(Target, args: ConstructorParameters<typeof Worker>) {
        const worker = new Target(...args)
        if (String(args[0]).includes('markdown-parser')) {
          worker.addEventListener('message', (event: MessageEvent) => {
            // An empty warmup alone is not evidence that streamed content used the Worker.
            if (event.data.tree?.children?.length > 0) parsedSnapshots++
          })
        }
        return worker
      }
    })
  })
  await createProjectViaUi(page, 'Native Markdown streaming')
  const conversation = page.getByRole('region', { name: 'Conversation' })
  // Match the browser Worker journey: exercise the measured-cost boundary on fast hosts too.
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  const releaseFile = join(await app.createTestDirectory('markdown-parser'), 'release')
  await submitPromptViaUi(
    page,
    `Run the native Markdown parser journey. Release file: ${JSON.stringify(releaseFile)}`
  )
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          (window as unknown as { __nativeMarkdownParses: () => number }).__nativeMarkdownParses()
        ),
      { timeout: 30000 }
    )
    .toBeGreaterThan(0)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
  await writeFile(releaseFile, '')
  await expect(
    conversation.getByText('Native Markdown parser journey complete.', { exact: false })
  ).toBeVisible({ timeout: 60000 })
  await page.getByRole('textbox', { name: 'Ask anything' }).fill('Next message after streaming')
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled()
  await cdp.detach()
})
