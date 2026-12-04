import { expect } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import { test } from '../fixtures/electron-app'
import { createProject } from './helpers'

const observationPath = process.env.OPEN_SCIENCE_SELF_UPDATE_ACCEPTANCE

test.use({ windowMode: 'normal' })
test.skip(!observationPath, 'Requires the isolated signed self-update acceptance workflow.')

test('invalid ZIP candidate leaves the original signed application and workspace usable', async ({
  app
}, testInfo) => {
  test.setTimeout(300_000)
  const sourceVersion = process.env.OPEN_SCIENCE_SELF_UPDATE_SOURCE_VERSION
  const targetVersion = process.env.OPEN_SCIENCE_SELF_UPDATE_TARGET_VERSION
  expect(sourceVersion).toBeTruthy()
  expect(targetVersion).toBeTruthy()
  expect(process.platform).toBe('darwin')
  expect(process.env.OPEN_SCIENCE_E2E_EXECUTABLE).toBeTruthy()
  const original = await app.captureBrandState()
  expect(original.packaged).toBe(true)
  await app.completeOnboarding()
  const projectName = 'Self-update acceptance workspace'
  const projectId = await createProject(app.page, projectName)

  const available = await app.page.evaluate(async () => {
    await window.api.update.setAutomaticDownloads(false)
    return window.api.update.check()
  })
  expect(available).toMatchObject({
    state: 'available',
    current: sourceVersion,
    latest: targetVersion,
    applyKind: 'restart'
  })

  const status = await app.page.evaluate(() => window.api.update.download())
  await writeFile(observationPath!, JSON.stringify({ status }))
  expect(status).toMatchObject({
    state: 'error',
    current: sourceVersion,
    latest: targetVersion,
    error: expect.stringMatching(/^sha512 checksum mismatch\b/)
  })
  expect(await app.page.evaluate(() => window.api.update.getInstaller())).toBeNull()
  const log = await app.captureMainLog('self-update-invalid-candidate.log')
  await testInfo.attach('rejected-candidate-main-log', { path: log, contentType: 'text/plain' })

  await app.restart()
  const relaunched = await app.captureBrandState()
  expect(relaunched).toMatchObject({
    packaged: true,
    resources: original.resources,
    profile: original.profile
  })
  expect((await app.page.evaluate(() => window.api.update.getAppInfo())).version).toBe(
    sourceVersion
  )
  await expect
    .poll(() => app.page.evaluate(() => window.api.projects.list()))
    .toContainEqual(expect.objectContaining({ id: projectId, name: projectName }))
  await expect(
    app.page.getByRole('region', { name: 'Projects' }).getByText(projectName, { exact: true })
  ).toBeVisible()

  await writeFile(
    observationPath!,
    JSON.stringify({
      status,
      completed: true,
      resources: relaunched.resources,
      backendReady: true,
      workspaceReady: true
    })
  )
})
