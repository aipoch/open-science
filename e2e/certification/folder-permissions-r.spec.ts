import { expect, type Page } from '@playwright/test'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { test } from '../fixtures/electron-app'
import { kernelRecoveryRequest } from '../fixtures/kernel-fence.mjs'
import { createProject, sendPrompt } from './helpers'

const interpreter = process.env.OPEN_SCIENCE_TEST_R
test.skip(
  process.platform !== 'win32' ||
    process.env.OPEN_SCIENCE_E2E_FOLDER_PERMISSIONS !== 'standard' ||
    !interpreter,
  'Requires Windows standard mode and OPEN_SCIENCE_TEST_R pointing to Rscript with jsonlite.'
)

const openFiles = async (page: Page): Promise<void> => {
  const filter = page.getByRole('button', { name: 'Filter project files' })
  if (!(await filter.isVisible()))
    await page.getByRole('button', { name: 'Files', exact: true }).click()
  await filter.click()
  await expect(page.getByTestId('add-local-folder')).toBeVisible()
}

const grant = async (page: Page, path: string): Promise<string> => {
  await openFiles(page)
  await page.getByTestId('add-local-folder').click()
  const crumb = page.getByTestId('grant-access-crumb-current')
  await expect(page.getByText("Your home folder itself can't be granted")).toBeVisible({
    timeout: 60_000
  })
  await crumb.click()
  const input = page.getByRole('textbox', { name: 'Folder path' })
  await input.fill(path)
  await input.press('Enter')
  await expect(crumb).toHaveText(basename(path))
  await page.getByRole('radio', { name: 'Read & write' }).click()
  await page.getByTestId('grant-access-grant').click()
  await expect(page.getByTestId('grant-folder-access-dialog')).toBeHidden()
  const roots = await page.evaluate(() => window.api.localFs.listGrantedRoots())
  expect(roots).toMatchObject([{ path, access: 'rw' }])
  return roots[0].id
}

test('preserves a live R Notebook and its variables across shared folder changes in standard mode', async ({
  app
}, info) => {
  test.setTimeout(300_000)
  const rscript = await realpath(interpreter!)
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  const runtimeId = await page.evaluate(async (path) => {
    await window.api.runtime.registerInterpreter('r', path)
    const runtime = (await window.api.runtime.listEnvironments()).r.find(
      (entry) => entry.interpreterPath === path || entry.envId === path
    )
    if (!runtime) throw new Error('Missing registered R runtime')
    await window.api.runtime.setEnvironmentEnabled('r', runtime.envId, true)
    await window.api.settings.setDefaultPermissionProfile({ profile: 'auto' })
    return runtime.envId
  }, rscript)
  await createProject(page, 'R folder permissions')
  const x = await app.createTestDirectory('pathways')
  const y = await app.createTestDirectory('reports')
  const before = join(x, '进程.csv')
  const after = join(y, '结果.csv')
  const id = await grant(page, x)
  await sendPrompt(
    page,
    `Prepare R.\n${kernelRecoveryRequest}${JSON.stringify({ language: 'r', runtimeId })}`,
    'Windows Notebook prepared.',
    90_000
  )
  const cell = async (stage: string, code: string): Promise<void> =>
    sendPrompt(
      page,
      `Check R.\n${kernelRecoveryRequest}${JSON.stringify({ language: 'r', stage, code })}`,
      `Windows Notebook ${stage}:`,
      90_000
    )
  await cell(
    'r-before',
    `identity <- Sys.getpid()\nvalue <- 41L\ncat(identity, file=${JSON.stringify(before)})`
  )
  const pid = await readFile(before, 'utf8')
  expect(pid).toMatch(/^\d+$/u)
  const progress = join(x, 'progress.txt')
  const resume = join(x, 'resume.txt')
  const running = cell(
    'r-running',
    `cat(identity, file=${JSON.stringify(progress)})
for (i in 1:600) {
  if (file.exists(${JSON.stringify(resume)})) break
  Sys.sleep(0.1)
}
stopifnot(file.exists(${JSON.stringify(resume)}))
value <- value + 1L
cat(value, file=${JSON.stringify(progress)})`
  )
  await expect.poll(() => readFile(progress, 'utf8').catch(() => ''), { timeout: 30_000 }).toBe(pid)
  await openFiles(page)
  await page
    .getByTestId(`granted-root-${id}`)
    .getByLabel(`Manage access for ${basename(x)}`)
    .click()
  await page.getByTestId(`granted-root-remove-${id}`).click()
  await expect(page.getByTestId(`granted-root-${id}`)).toHaveCount(0)
  expect(await page.evaluate(() => window.api.localFs.listGrantedRoots())).toEqual([])
  await expect(
    page.getByText('In standard mode, your system account may still allow reading and writing.')
  ).toBeVisible()
  await page.screenshot({ path: info.outputPath('r-revoked.png') })
  expect(await readFile(progress, 'utf8')).toBe(pid)
  await writeFile(resume, 'continue')
  await running
  expect(await readFile(progress, 'utf8')).toBe('42')
  for (let depth = 0; depth < 4 && (await page.getByRole('menu').count()); depth++) {
    await page.keyboard.press('Escape')
  }
  await expect(page.getByRole('menu')).toHaveCount(0)
  const newId = await grant(page, y)
  expect(newId).not.toBe(id)
  // In standard mode file I/O uses the Windows account. Check shared grants separately above.
  await cell(
    'r-after',
    `stopifnot(identical(Sys.getpid(), identity), identical(value, 42L))\ncat(identity, value, sep=":", file=${JSON.stringify(after)})`
  )
  expect(await readFile(after, 'utf8')).toBe(`${pid}:42`)
  expect(await readFile(before, 'utf8')).toBe(pid)
  await writeFile(
    info.outputPath('r-notebook.json'),
    JSON.stringify({ pid, value: 42, removed: id, added: newId })
  )
})
