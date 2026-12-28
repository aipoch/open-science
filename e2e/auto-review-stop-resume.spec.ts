import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { expect, type Page } from '@playwright/test'
import type { PersistedChatSession } from '../src/shared/session-persistence'
import type { ReviewWithChecks } from '../src/shared/reviewer'
import { test } from './fixtures/electron-app'
import { createProjectViaUi } from './fixtures/project'
import { clickImportedGuideAction, submitPromptViaUi } from './fixtures/conversation'

async function snapshot(
  page: Page
): Promise<{ session: PersistedChatSession; reviews: ReviewWithChecks[] }> {
  return page.evaluate(async () => {
    const session = (await window.api.sessions.loadAll()).sessions[0]
    const reviews = session
      ? await window.api.reviewer.getForSession({
          projectId: session.projectId,
          appSessionId: session.id
        })
      : []
    return { session, reviews }
  })
}

test('an incomplete review can be rerun from the original conversation or an imported fork', async ({
  app
}, testInfo) => {
  test.setTimeout(180_000)
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProjectViaUi(page, 'Review retry')
  await mkdir(testInfo.outputDir, { recursive: true })
  const marker = testInfo.outputPath('reviewer-retry')
  await submitPromptViaUi(page, `Reviewer retry fixture: ${JSON.stringify(marker)}`)

  const actions = page.getByTestId('composer-plus-trigger')
  await expect(
    page.getByText('Deterministic reply: Summarize the deterministic fixture.', { exact: true })
  ).toBeVisible()
  await actions.click()
  await page.getByRole('menuitem', { name: 'Request review', exact: true }).click()
  await expect.poll(() => existsSync(`${marker}-recovery`)).toBe(true)
  await expect(page.getByTestId('reviewer-running-state')).toBeVisible()
  await writeFile(`${marker}-release`, 'end recovery without a submission')

  const incomplete = page.getByText('This reply has no review result yet.', { exact: true })
  await expect(incomplete).toBeVisible()
  await expect(page.getByTestId('reviewer-running-state')).toHaveCount(0)
  const { session, reviews } = await snapshot(page)
  expect(reviews).toHaveLength(1)
  expect(reviews[0].lifecycle).toBe('error')

  const replay = page.getByTestId('replay-panel').filter({ visible: true })
  const returnFromIncompleteReplay = async (): Promise<void> => {
    const progress = replay.getByRole('slider', { name: 'Replay progress' })
    await progress.focus()
    await progress.press('End')
    await replay.locator('[data-replay-review]').getByTestId('tool-group-header').click()
    await expect(
      replay.getByText('This reply has no review result yet.', { exact: true })
    ).toBeVisible()
    await expect(replay.getByRole('button', { name: 'Re-run review', exact: true })).toHaveCount(0)
    await replay.getByRole('button', { name: 'Back to conversation', exact: true }).click()
    await expect(replay).toHaveCount(0)
  }
  const row = page.locator(`[data-session-preview][data-session-id="${session.id}"]`)
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'View replay', exact: true }).click()
  await returnFromIncompleteReplay()

  await app.configureSessionPackageDialogs()
  await page.evaluate(
    ({ projectId, sessionId }) => {
      void window.api.sessions.exportPackage({ projectId, sessionId })
    },
    { projectId: session.projectId, sessionId: session.id }
  )
  const exporting = page.getByRole('dialog', { name: 'Export Session package', exact: true })
  await exporting.getByRole('button', { name: 'Choose save location…', exact: true }).click()
  await expect(exporting.getByText('Session package exported', { exact: true })).toBeVisible()
  await exporting.getByRole('button', { name: 'Close', exact: true }).click()

  await writeFile(`${marker}-submit`, 'submit a valid empty review on the manual rerun')
  await page.getByRole('button', { name: 'Re-run review', exact: true }).click()
  await expect
    .poll(
      async () =>
        (await snapshot(page)).reviews.find((review) => review.id !== reviews[0].id)?.lifecycle
    )
    .toBe('complete')
  const updatedReviews = (await snapshot(page)).reviews
  const rerun = updatedReviews.find((review) => review.id !== reviews[0].id)
  expect(rerun).toMatchObject({
    turnMessageId: reviews[0].turnMessageId,
    scope: { turnMessageId: reviews[0].scope.turnMessageId },
    checks: []
  })
  await expect(page.getByText('No checkable claims', { exact: true })).toBeVisible()
  await expect(page.locator(`[data-review-id="${reviews[0].id}"]`)).toHaveCount(0)
  expect(updatedReviews.find((review) => review.id === reviews[0].id)?.lifecycle).toBe('error')

  await page.evaluate((projectId) => {
    void window.api.sessions.importPackage({ projectId })
  }, session.projectId)
  const importing = page.getByRole('dialog', { name: 'Import Session package', exact: true })
  await importing.getByRole('button', { name: 'Import', exact: true }).click()
  await importing.getByRole('button', { name: 'Open imported Session', exact: true }).click()
  const importedHistory = page.getByRole('region', {
    name: 'Imported research history',
    exact: true
  })
  await page
    .getByRole('region', { name: 'Imported research history' })
    .getByRole('button', { name: 'View replay', exact: true })
    .click()
  await returnFromIncompleteReplay()
  await clickImportedGuideAction(page, 'Fork to continue')
  await expect(page.getByRole('textbox', { name: 'Ask anything', exact: true })).toBeVisible()
  await expect(importedHistory).toHaveCount(0)
  await page.getByRole('button', { name: 'Re-run review', exact: true }).click()
  await expect
    .poll(async () =>
      page.evaluate(async (projectId) => {
        const { sessions } = await window.api.sessions.loadAll()
        const fork = sessions.find(
          (candidate) => candidate.projectId === projectId && candidate.forkOrigin
        )
        if (!fork) return undefined
        const results = await window.api.reviewer.getForSession({
          projectId,
          appSessionId: fork.id
        })
        return results.find((review) => review.lifecycle === 'complete')?.outcome
      }, session.projectId)
    )
    .toBe('pass')
})

for (const scenario of [
  'ordinary stop',
  'correction stop',
  'correction complete',
  'correction repeat stop',
  'correction disabled stop',
  'correction reflag stop',
  'correction restart stop'
]) {
  test(`auto-review regression: ${scenario}`, async ({ app }, testInfo) => {
    test.setTimeout(180_000)
    await app.completeOnboarding()
    let page = await app.configureFakeAgent()
    await createProjectViaUi(page, `Review diagnostic ${scenario}`)
    await page.getByTestId('composer-controls-trigger').click()
    await page.getByRole('menuitem', { name: 'Auto-review', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('composer-controls-trigger')).toHaveAttribute(
      'aria-label',
      /auto-review On/
    )
    await submitPromptViaUi(
      page,
      `Run auto review ${scenario === 'correction restart stop' ? 'correction stop' : scenario} scenario.`
    )

    if (scenario.endsWith('stop')) {
      await expect(
        page.getByText(
          scenario === 'ordinary stop'
            ? 'Ordinary execution is running; ready for Stop.'
            : 'Correction is running; ready for Stop.',
          { exact: false }
        )
      ).toBeVisible({ timeout: 90_000 })
      const beforeStop = await snapshot(page)
      await writeFile(testInfo.outputPath('before-stop.json'), JSON.stringify(beforeStop, null, 2))
      await testInfo.attach('before-stop', {
        body: JSON.stringify(beforeStop, null, 2),
        contentType: 'application/json'
      })
      await page.getByRole('button', { name: 'Cancel run', exact: true }).click()
      await expect(page.getByRole('button', { name: 'Resume session', exact: true })).toBeVisible()
      const stopped = await snapshot(page)
      await writeFile(testInfo.outputPath('stopped.json'), JSON.stringify(stopped, null, 2))
      await testInfo.attach('stopped', {
        body: JSON.stringify(stopped, null, 2),
        contentType: 'application/json'
      })
      expect(stopped.session.autoReviewEnabled).toBe(true)
      expect(stopped.session.resumeRecovery?.cause).toBe('cancelled')
      if (scenario === 'correction restart stop') {
        page = await app.restart()
        await page
          .getByRole('region', { name: 'Recent sessions' })
          .getByRole('button', { name: /Run auto review correction stop scenario/ })
          .click()
        await expect(
          page.getByRole('button', { name: 'Resume session', exact: true })
        ).toBeVisible()
      }
      if (scenario === 'correction disabled stop') {
        await page.getByTestId('composer-controls-trigger').click()
        const toggle = page.getByRole('menuitem', { name: 'Auto-review', exact: true })
        await expect(toggle).toHaveAttribute('aria-disabled', 'false')
        await toggle.click()
        await page.keyboard.press('Escape')
        await expect(page.getByTestId('composer-controls-trigger')).toHaveAttribute(
          'aria-label',
          /auto-review Off/
        )
      }
      await page.getByRole('button', { name: 'Resume session', exact: true }).click()
      if (scenario === 'correction repeat stop') {
        await expect(
          page.getByText('Recovered correction is running; ready for Stop.', { exact: false })
        ).toBeVisible()
        await page.getByRole('button', { name: 'Cancel run', exact: true }).click()
        await expect(
          page.getByRole('button', { name: 'Resume session', exact: true })
        ).toBeVisible()
        await page.getByRole('button', { name: 'Resume session', exact: true }).click()
      }
      await expect(
        page.getByText(
          scenario === 'correction reflag stop'
            ? 'Recovered execution still needs correction.'
            : 'Recovered execution completed successfully.',
          { exact: false }
        )
      ).toBeVisible()
    }
    await expect.poll(async () => (await snapshot(page)).session?.status).toBe('idle')
    if (scenario === 'correction disabled stop') {
      await page.waitForTimeout(1500)
      expect((await snapshot(page)).reviews).toHaveLength(1)
    } else if (scenario.startsWith('correction')) {
      await expect
        .poll(async () => (await snapshot(page)).reviews.length, { timeout: 90_000 })
        .toBe(scenario === 'correction reflag stop' ? 3 : 2)
      await expect
        .poll(
          async () => {
            const state = await snapshot(page)
            return state.reviews.some((review) =>
              review.checks.some((check) => check.resolution === 'resolved')
            )
          },
          { timeout: 90_000 }
        )
        .toBe(true)
      expect(
        (await snapshot(page)).reviews.every((review) => review.lifecycle === 'complete')
      ).toBe(true)
    } else if (scenario === 'ordinary stop') {
      await expect
        .poll(
          async () =>
            (await snapshot(page)).reviews.filter((r) => r.lifecycle === 'complete').length,
          { timeout: 90_000 }
        )
        .toBe(1)
    }
    const final = await snapshot(page)
    await writeFile(
      testInfo.outputPath('final-session-and-reviews.json'),
      JSON.stringify(final, null, 2)
    )
    await writeFile(
      testInfo.outputPath('provider-prompts.json'),
      JSON.stringify(await app.readFakeAgentPrompts(), null, 2)
    )
    await testInfo.attach('final-session-and-reviews', {
      body: JSON.stringify(final, null, 2),
      contentType: 'application/json'
    })
    await testInfo.attach('provider-prompts', {
      body: JSON.stringify(await app.readFakeAgentPrompts(), null, 2),
      contentType: 'application/json'
    })
    await app.captureMainLog(`auto-review-${scenario.replaceAll(' ', '-')}.log`)
    await page.screenshot({ path: testInfo.outputPath('final.png'), fullPage: true })
    expect(final.session.autoReviewEnabled).toBe(scenario !== 'correction disabled stop')
    if (scenario === 'correction stop' || scenario === 'correction repeat stop') {
      const promptId = final.session.runtimeTranscriptLastRun?.promptMessageId
      expect(final.session.messages.find((m) => m.id === promptId)?.attribution).toMatchObject({
        feature: 'reviewer',
        purpose: 'correction'
      })
      expect(
        final.reviews.some((review) =>
          review.checks.some((check) => check.resolution === 'resolved')
        )
      ).toBe(true)
      expect(
        final.session.messages.filter(
          (message) => message.attribution?.feature === 'reviewer' && message.role === 'user'
        )
      ).toHaveLength(1)
    }
  })
}
