import { resolve } from 'node:path'
import { expect } from '@playwright/test'
import type { CDPSession, Locator, Page } from 'playwright'

export function nativePackageDrag(cdp: CDPSession) {
  const data = {
    items: [],
    files: [resolve('src/main/session-package/fixtures/session-package-v0.31.1-minimal.science')],
    dragOperationsMask: 1
  }
  return async (
    target: Locator,
    type: 'dragEnter' | 'dragOver' | 'drop' | 'dragCancel'
  ): Promise<void> => {
    const box = (await target.boundingBox())!
    await cdp.send('Input.dispatchDragEvent', {
      type,
      x: box.x + box.width / 2,
      y: box.y + box.height / 2,
      data
    })
  }
}

// Only use the active import's own controls, even when another guide is visible.
export const clickImportedGuideAction = async (
  page: Page,
  name: 'Discuss' | 'View replay' | 'Fork to continue'
): Promise<void> => {
  const history = page.getByRole('region', { name: 'Imported research history', exact: true })
  const guideButton = history.getByRole('button', { name: 'Session package guide', exact: true })
  const inline = history.getByRole('button', { name, exact: true })
  await expect(guideButton.or(inline)).toBeVisible()
  if (await inline.isVisible()) return inline.click()
  const source = page.getByTestId('workspace-file-drop-zone').filter({ has: history })
  const sessionId = await source.getAttribute('data-session-id')
  expect(sessionId).toBeTruthy()
  await guideButton.click()
  await page
    .getByRole('region', { name: 'Session package guide', exact: true })
    .and(page.locator(`[data-session-id="${sessionId}"]`))
    .getByRole('button', { name, exact: true })
    .click()
}

// Submission only; reply, streaming and failure expectations belong to the caller.
export const submitPromptViaUi = async (page: Page, prompt: string): Promise<void> => {
  await page.getByRole('textbox', { name: 'Ask anything' }).fill(prompt)
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
}

// Visible sessions stay warm. Leave the conversation before waiting for the idle timer.
export const waitForBackgroundRelease = async (page: Page): Promise<Locator> => {
  const sessionId = await page
    .getByTestId('workspace-file-drop-zone')
    .getAttribute('data-session-id')
  expect(sessionId).toBeTruthy()
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible()
  await expect
    .poll(() => page.evaluate(async () => (await window.api.acp.getState()).sessionIds), {
      timeout: 90_000
    })
    .toEqual([])
  return page
    .getByRole('navigation', { name: 'Sessions' })
    .locator(`[data-session-id="${sessionId}"] [data-slot="session-open-button"]`)
}

// Start the native drag before locating a tab strip that only appears during a drag.
export const dragIntoTemporaryTabStrip = async (
  page: Page,
  tab: Locator,
  strip: Locator
): Promise<void> => {
  await tab.hover({ position: { x: 8, y: 8 } })
  const source = await tab.boundingBox()
  if (!source) throw new Error('Expected a visible source tab')
  await page.mouse.down()
  await page.mouse.move(source.x - 12, source.y + 8, { steps: 4 })
  await page.mouse.move(source.x - 20, source.y + 8)
  await strip.hover({ position: { x: 20, y: 12 } })
  await strip.hover({ position: { x: 22, y: 12 } })
  await page.mouse.up()
}

// These permission scenarios test state transitions. DOM activation preserves the existing Windows
// conflict-toast workaround; pointer hit testing must continue using real Playwright clicks.
export const activatePermissionDecisionViaDom = async (
  page: Page,
  decision: 'allow' | 'deny'
): Promise<void> => {
  const button = page
    .getByTestId('permission-actions')
    .getByTestId(decision === 'allow' ? 'allow-primary' : 'deny-button')
  await expect(button).toBeEnabled()
  await button.evaluate((element: HTMLButtonElement) => {
    element.click()
  })
}

// Match durable assistant output rather than the submitted user prompt or an in-flight chunk.
export const expectCompletedAssistant = async (
  page: Page,
  marker: string,
  options: { projectId?: string; timeout?: number } = {}
): Promise<string> => {
  let answer = ''
  await expect
    .poll(
      async () => {
        const sessions = (await page.evaluate(() => window.api.sessions.loadAll())).sessions
        answer =
          sessions
            .filter((session) => !options.projectId || session.projectId === options.projectId)
            .flatMap((session) => session.messages)
            .filter((message) => message.role === 'agent' && message.status === 'complete')
            .map((message) => message.content)
            .find((content) => content.includes(marker)) ?? ''
        return answer.length > 0
      },
      { timeout: options.timeout ?? 30_000 }
    )
    .toBe(true)
  return answer
}
