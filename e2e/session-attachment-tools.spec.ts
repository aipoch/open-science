import { expect } from '@playwright/test'
import { test } from './fixtures/electron-app'
import { createProject } from './certification/helpers'
import { submitPromptViaUi } from './fixtures/conversation'

for (const surface of ['desktop', 'web']) {
  test(`Session attachment consent and metadata on ${surface}`, async ({
    app,
    browser
  }, testInfo) => {
    test.setTimeout(150_000)
    await app.completeOnboarding()
    const desktop = await app.configureFakeAgent()
    const page = surface === 'desktop' ? desktop : await browser.newPage()
    if (page !== desktop) await page.goto(await app.authenticatedWebUrl())
    await createProject(page, 'Lab attachments')
    const capture = async (name: string): Promise<void> => {
      const path = testInfo.outputPath(surface + '-' + name + '.png')
      await page.screenshot({ path })
      await testInfo.attach(name, { path, contentType: 'image/png' })
    }
    for (const accept of [false, true]) {
      await submitPromptViaUi(page, 'Add the lab report to this Session package.')
      const card = page.getByTestId('permission-card')
      await expect(
        card.getByTestId('session-attachment-review').or(page.getByText(/^E2E fixture failure:/))
      ).toBeVisible({ timeout: 30000 })
      await expect(card).toContainText('lab-report.txt')
      await expect(card.getByTestId('scope-chevron')).toHaveCount(0)
      if (accept) await capture('approval')
      await card.getByTestId(accept ? 'allow-primary' : 'deny-button').click()
      await expect(
        page
          .getByText(
            accept
              ? 'Attachment result saved. File count 1.'
              : 'Attachment result declined. File count 0.',
            { exact: false }
          )
          .first()
      ).toBeVisible({ timeout: 30000 })
      if (!accept) await capture('declined')
    }
    await page.getByRole('button', { name: 'Files', exact: true }).click()
    await page.getByRole('button', { name: 'Filter project files' }).click()
    await page.getByRole('menuitemradio', { name: /Science package attachments/ }).click()
    await page.getByRole('button', { name: 'lab-report.txt', exact: true }).click()
    await expect(page.getByTestId('preview-file-content-region')).toContainText(
      'Confirmed results only'
    )
    await capture('saved')
    if (page === desktop) {
      await page.getByTestId('preview-file-content-region').click({ button: 'right' })
      await page
        .getByTestId('preview-content-context-menu')
        .getByRole('menuitem', { name: 'Add to chat' })
        .click()
      await expect(
        page.getByRole('button', { name: 'Remove attachment lab-report.txt' })
      ).toBeVisible()
      await submitPromptViaUi(page, 'Read the lab file I attached.')
      await expect(page.getByText('Received the report text from chat.').first()).toBeVisible({
        timeout: 30000
      })
      await expect(page.getByRole('button', { name: 'Cancel run', exact: true })).toHaveCount(0)
      await page
        .getByRole('button', {
          name: 'Open actions for Add the lab report to this Session package.'
        })
        .click()
      await page.getByRole('menuitem', { name: 'Fork', exact: true }).click()
      await expect(page.getByRole('button', { name: /^Continued from chat #\d+$/ })).toBeVisible()
      await submitPromptViaUi(page, 'Inspect the saved lab attachment list.')
      await expect(page.getByText('Fork has one saved attachment.').first()).toBeVisible({
        timeout: 30000
      })
      await capture('fork')
    } else await page.close()
  })
}
