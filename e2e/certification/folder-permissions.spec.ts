import { expect } from '@playwright/test'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { createProjectDbClient } from '../../src/main/projects/prisma-client'
import { KernelProcessLifecycleOwner } from '../../src/main/notebook/kernel-process-lifecycle.windows-posix'
import { createRootNotebookLane, notebookLaneKey } from '../../src/main/notebook/lane-identity'
import { test } from '../fixtures/electron-app'
import { submitPromptViaUi } from '../fixtures/conversation'
import { kernelRecoveryRequest } from '../fixtures/kernel-fence.mjs'
import {
  choose,
  dismissMenus,
  manageFiles,
  openComposer,
  openFiles,
  roots,
  submit
} from './folder-access-helpers'
import { createProject, sendPrompt } from './helpers'

const mode = process.env.OPEN_SCIENCE_E2E_FOLDER_PERMISSIONS
test.skip(process.platform !== 'win32' || !mode, 'Opt-in Windows folder permission certification.')
test.setTimeout(300_000)

test('deduplicates a Windows path alias and keeps help separate from revoke', async ({
  app
}, info) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProject(page, 'Folder aliases')
  const path = await app.createTestDirectory('alias-folder')
  await writeFile(join(path, '结果.csv'), 'value\n42\n')
  await choose(page, path, 'files')
  await page.getByRole('radio', { name: 'Read & write' }).click()
  await page.getByTestId('grant-access-grant').dblclick()
  await expect(page.getByTestId('grant-folder-access-dialog')).toBeHidden()
  const grants = await roots(page)
  expect(grants).toMatchObject([{ path, access: 'rw' }])
  await dismissMenus(page)
  const alias = `${path[0].toLowerCase()}${path.slice(1)}\\.\\..\\${basename(path)}`
  await choose(page, alias, 'composer')
  await expect(page.getByTestId('grant-access-grant')).toHaveText('Use this folder')
  await submit(page)
  await dismissMenus(page)
  await openFiles(page)
  await manageFiles(page, grants[0].id, path)
  const help = page.getByLabel('Help for Revoke access')
  const text = page
    .getByRole('tooltip')
    .filter({ hasText: 'Removes this grant from all sessions.' })
  await help.press('Enter')
  await expect(text).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(text).toBeHidden()
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    const bounds = (await help.boundingBox())!
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }]
    })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect(text).toBeVisible()
    expect(await roots(page)).toEqual(grants)
    await page.keyboard.press('Escape')
    await expect(text).toBeHidden()
  } finally {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false })
    await cdp.detach()
  }
  await help.click()
  await expect(text).toBeVisible()
  await page.screenshot({ path: info.outputPath('revoke-help.png') })
  expect(await roots(page)).toEqual(grants)
  await dismissMenus(page)
  await openComposer(page)
  const id = grants[0].id
  const toggle = page.getByTestId(`your-files-root-toggle-${id}`)
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
  const entry = page.getByTestId(`your-files-file-${id}-结果.csv`)
  await expect(entry).toBeVisible()
  await page.getByTestId(`your-files-manage-${id}`).hover()
  await expect(page.getByTestId(`granted-root-remove-${id}`)).toBeVisible()
  await expect(entry).toBeVisible()
  await page.screenshot({ path: info.outputPath('composer-listing.png') })
  await dismissMenus(page)
})

test('retries the composer folder listing after a transient disconnect', async ({ app }, info) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProject(page, 'Listing recovery')
  const path = await app.createTestDirectory('listing-recovery')
  await writeFile(join(path, '结果.csv'), 'value\n42\n')
  await choose(page, path, 'files')
  await submit(page)
  const grants = await roots(page)
  expect(grants).toMatchObject([{ path, access: 'ro' }])
  const id = grants[0].id
  await openComposer(page)
  const toggle = page.getByTestId(`your-files-root-toggle-${id}`)
  const row = page.getByTestId(`your-files-root-${id}`)
  const probe = await app.interceptNextFolderRequest('disconnect-listing')
  await toggle.click()
  await expect(row).toContainText('Local service connection lost')
  expect(await probe.evaluate((state) => state.reached)).toBe(true)
  await expect(row).not.toContainText('DesktopRuntimeWriteNotSubmittedError')
  await page.screenshot({ path: info.outputPath('listing-disconnected.png') })
  await toggle.click()
  await toggle.click()
  await expect(page.getByTestId(`your-files-file-${id}-结果.csv`)).toBeVisible()
  await expect(row).not.toContainText('Local service connection lost')
  expect(await roots(page)).toEqual(grants)
  await page.screenshot({ path: info.outputPath('listing-recovered.png') })
  await dismissMenus(page)
})

test('reads back a committed revoke when the acknowledgement is lost', async ({ app }, info) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProject(page, 'Lost reply')
  const parent = await app.createTestDirectory('switch-folder')
  const path = join(parent, 'target')
  await mkdir(path)
  await choose(page, parent, 'files')
  await page.getByRole('radio', { name: 'Read & write' }).click()
  await page.getByTestId('grant-access-folder-target').click()
  await expect(page.getByTestId('grant-access-crumb-current')).toHaveText('target')
  await expect(page.getByTestId('grant-access-grant')).toHaveText('Grant read-only access')
  await submit(page)
  const [root] = await roots(page)
  expect(root).toMatchObject({ path, access: 'ro' })
  await openFiles(page)
  await manageFiles(page, root.id, path)
  const probe = await app.interceptNextFolderRequest('lose-revoke-reply')
  await page.getByTestId(`granted-root-remove-${root.id}`).click()
  await expect(page.getByText('Removed shared access to target.')).toBeVisible()
  expect(await probe.evaluate((state) => state.reached)).toBe(true)
  await expect(page.getByTestId('granted-root-error-toast')).toHaveCount(0)
  await expect(page.getByTestId(`granted-root-${root.id}`)).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('lost-reply.png') })
  await dismissMenus(page)
  expect(await roots(await app.restart())).toEqual([])
})

for (const access of ['ro', 'rw'] as const) {
  test(`preserves the first read-only grant when another window submits ${access}`, async ({
    app
  }) => {
    await app.completeOnboarding()
    const a = await app.configureFakeAgent()
    await createProject(a, 'Pending first grant')
    const b = await app.openAdditionalRenderer()
    await createProject(b, 'First grant')
    const path = await app.createTestDirectory('first-grant')
    await writeFile(join(path, '结果.csv'), '42')
    await choose(a, path, 'files')
    if (access === 'rw') await a.getByRole('radio', { name: 'Read & write' }).click()
    await choose(b, path, 'files')
    await submit(b)
    const original = await roots(b)
    expect(original).toMatchObject([{ path, access: 'ro' }])
    await expect(b.getByTestId('files-view').getByText('结果.csv')).toBeVisible()
    if (access === 'rw') {
      await a.getByTestId('grant-access-grant').click()
      await expect(
        a.getByText('Folder permissions changed. Review the current settings.')
      ).toBeVisible()
    } else {
      await submit(a)
      await expect(a.getByTestId('files-view').getByText('结果.csv')).toBeVisible()
    }
    expect(await roots(a)).toEqual(original)
    expect(await roots(b)).toEqual(original)
    expect(await roots(await app.restart())).toEqual(original)
  })
}

for (const action of ['upgrade', 'revoke'] as const) {
  test(`rejects a delayed menu ${action} after another window revokes and regrants`, async ({
    app
  }, info) => {
    await app.completeOnboarding()
    const a = await app.configureFakeAgent()
    await createProject(a, 'Delayed menu')
    const path = await app.createTestDirectory('shared')
    await choose(a, path, 'files')
    await submit(a)
    const [original] = await roots(a)
    const b = await app.openAdditionalRenderer()
    await createProject(b, 'Replacement grant')
    await openFiles(a)
    await manageFiles(a, original.id, path)
    const gate = await app.interceptNextFolderRequest(`delay-${action}`)
    try {
      const item = action === 'revoke' ? 'remove' : 'allow-writes'
      await a.getByTestId(`granted-root-${item}-${original.id}`).click()
      await expect.poll(() => gate.evaluate((state) => state.reached)).toBe(true)
      await openFiles(b)
      await manageFiles(b, original.id, path)
      await b.getByTestId(`granted-root-remove-${original.id}`).click()
      await expect(b.getByTestId(`granted-root-${original.id}`)).toHaveCount(0)
      expect(await roots(b)).toEqual([])
      await dismissMenus(b)
      await choose(b, path, 'files')
      await submit(b)
    } finally {
      await gate.evaluate((state) => state.release())
    }
    const replacement = await roots(b)
    expect(replacement).toMatchObject([
      { id: expect.not.stringMatching(original.id), path, access: 'ro' }
    ])
    await expect(
      a.getByText('Folder permissions changed. Review the current settings.')
    ).toBeVisible()
    await expect(a.getByTestId(`granted-root-${replacement[0].id}`)).toContainText('Read-only')
    await a.screenshot({ path: info.outputPath(`late-menu-${action}.png`) })
    expect(await roots(a)).toEqual(replacement)
  })
}

test('retains the grant when saving fails and removes it on retry', async ({ app }, info) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProject(page, 'Save failure')
  const path = await app.createTestDirectory('retry')
  await choose(page, path, 'files')
  await submit(page)
  const [original] = await roots(page)
  const db = createProjectDbClient(dirname(await app.isolatedDataRoot()))
  const error = page.getByTestId('granted-root-error-toast')
  try {
    expect(await db.grantedLocalRoot.count({ where: { id: original.id } })).toBe(1)
    await db.$executeRawUnsafe(
      "CREATE TRIGGER reject_test_revoke BEFORE DELETE ON GrantedLocalRoot BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END"
    )
    await openFiles(page)
    await manageFiles(page, original.id, path)
    await page.getByTestId(`granted-root-remove-${original.id}`).click()
    await expect(error).toContainText('Could not remove folder access.')
    expect(await roots(page)).toEqual([original])
    await page.screenshot({ path: info.outputPath('save-failed.png') })
  } finally {
    await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS reject_test_revoke')
    await db.$disconnect()
  }
  await error.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByTestId(`granted-root-${original.id}`)).toHaveCount(0)
  expect(await roots(await app.restart())).toEqual([])
})

test('rejects a pending upgrade when another window revokes the grant', async ({ app }, info) => {
  await app.completeOnboarding()
  const a = await app.configureFakeAgent()
  await createProject(a, 'First window')
  const path = await app.createTestDirectory('shared')
  await choose(a, path, 'files')
  await submit(a)
  const [original] = await roots(a)
  const b = await app.openAdditionalRenderer()
  await createProject(b, 'Second window')
  await choose(a, path, 'files')
  await a.getByRole('radio', { name: 'Read & write' }).click()
  await expect(a.getByTestId('grant-access-grant')).toHaveText('Change to read & write')
  await openFiles(b)
  await manageFiles(b, original.id, path)
  await b.getByTestId(`granted-root-remove-${original.id}`).click()
  await expect(b.getByTestId(`granted-root-${original.id}`)).toHaveCount(0)
  expect(await roots(b)).toEqual([])
  await a.getByTestId('grant-access-grant').click()
  await expect(
    a.getByText('Folder permissions changed. Review the current settings.')
  ).toBeVisible()
  await a.screenshot({ path: info.outputPath('obsolete-upgrade.png') })
  expect(await roots(a)).toEqual([])
  expect(await roots(b)).toEqual([])
})

test('shows inherited access when a child grant is narrowed or removed', async ({ app }, info) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await createProject(page, 'Nested grants')
  const parent = await app.createTestDirectory('parent')
  const child = join(parent, '数据')
  await mkdir(child)
  for (const folder of [parent, child]) {
    await choose(page, folder, 'files')
    await page.getByRole('radio', { name: 'Read & write' }).click()
    await submit(page)
    await dismissMenus(page)
  }
  const grants = await roots(page)
  expect(grants).toHaveLength(2)
  const parentId = grants.find((root) => root.path === parent)!.id
  const childId = grants.find((root) => root.path === child)!.id
  for (const action of ['make-read-only', 'remove']) {
    await openFiles(page)
    await manageFiles(page, childId, child)
    await page.getByTestId(`granted-root-${action}-${childId}`).click()
    if (action === 'make-read-only')
      await page.getByTestId(`folder-access-details-${childId}`).click()
    await expect(
      page.getByText(`Access through ${basename(parent)}: Read & write.`).first()
    ).toBeVisible()
    await page.screenshot({ path: info.outputPath(`${action}-child.png`) })
    await dismissMenus(page)
  }
  expect(await roots(page)).toMatchObject([{ id: parentId, access: 'rw' }])
  await openFiles(page)
  await manageFiles(page, parentId, parent)
  await page.getByTestId(`granted-root-make-read-only-${parentId}`).click()
  await expect(page.getByTestId(`granted-root-${parentId}`)).toContainText('Read-only')
  await dismissMenus(page)
  await choose(page, child, 'composer')
  await page.getByRole('radio', { name: 'Read & write' }).click()
  await submit(page)
  const reopened = await app.restart()
  expect(await roots(reopened)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: parentId, access: 'ro' }),
      expect.objectContaining({ path: child, access: 'rw', id: expect.not.stringMatching(childId) })
    ])
  )
})

test('keeps a live Notebook running after revocation in Windows standard mode', async ({
  app
}, info) => {
  test.skip(mode !== 'standard')
  const python = await realpath(
    execFileSync(
      process.env.OPEN_SCIENCE_TEST_PYTHON ?? 'python',
      ['-I', '-c', 'import sys; print(sys.executable)'],
      { encoding: 'utf8', windowsHide: true }
    ).trim()
  )
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  const wsl = await page.evaluate(() => window.api.settings.getWsl2BashPreviewStatus())
  const protection = await page.evaluate(() => window.api.settings.getNotebookNetworkStatus())
  await writeFile(info.outputPath('runtime-status.json'), JSON.stringify({ wsl, protection }))
  const runtimeId = await page.evaluate(async (path) => {
    await window.api.runtime.registerInterpreter('python', path)
    const runtime = (await window.api.runtime.listEnvironments()).python.find(
      (entry) => entry.interpreterPath === path || entry.envId === path
    )
    if (!runtime) throw new Error('Missing Python runtime')
    await window.api.runtime.setEnvironmentEnabled('python', runtime.envId, true)
    await window.api.settings.setDefaultPermissionProfile({ profile: 'auto' })
    return runtime.envId
  }, python)
  const projectId = await createProject(page, 'Live folder permissions')
  const path = await app.createTestDirectory('shared-folder')
  const csv = join(path, '结果.csv')
  await choose(page, path, 'files')
  await page.getByRole('radio', { name: 'Read & write' }).click()
  await submit(page)
  const [root] = await roots(page)
  expect(root).toMatchObject({ path, access: 'rw' })
  const bind = async (): Promise<void> =>
    sendPrompt(
      page,
      `Prepare Notebook.\n${kernelRecoveryRequest}${JSON.stringify({ runtimeId })}`,
      'Windows Notebook prepared.',
      90_000
    )
  const cell = async (stage: string, code: string): Promise<void> =>
    sendPrompt(
      page,
      `Check file.\n${kernelRecoveryRequest}${JSON.stringify({ stage, code })}`,
      `Windows Notebook ${stage}:`,
      90_000
    )
  await bind()
  await cell(
    'before',
    `from pathlib import Path\nimport os\np = Path(${JSON.stringify(csv)})\nvalue = 41\np.write_text(str(os.getpid()))\nprint(value)`
  )
  const pid = await readFile(csv, 'utf8')
  expect(pid).toMatch(/^\d+$/u)
  const session = page.getByTestId('workspace-file-drop-zone')
  const firstSession = (await session.getAttribute('data-session-id'))!
  await openFiles(page)
  await manageFiles(page, root.id, path)
  await page.getByTestId(`granted-root-remove-${root.id}`).click()
  await expect(page.getByTestId(`granted-root-${root.id}`)).toHaveCount(0)
  expect(await roots(page)).toEqual([])
  await expect(
    page.getByText('In standard mode, your system account may still allow reading and writing.')
  ).toBeVisible()
  await dismissMenus(page)
  await page.getByRole('button', { name: 'Open notebook', exact: true }).click()
  const differences = page.getByTestId('notebook-folder-differences').filter({ visible: true })
  await differences.click({ timeout: 15_000 })
  const panel = page.getByRole('dialog', {
    name: 'This Notebook uses previous folder permissions.'
  })
  await expect(panel).toContainText('Shared access is now No access.')
  const restart = panel.getByRole('button', { name: 'Restart this Notebook…' })
  await restart.click()
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  // Let a real execution begin between opening the dialog and confirming the restart.
  const release = join(path, 'start-cell')
  const finish = join(path, 'finish-cell')
  const code = `import time
assert p.read_text() == str(os.getpid())
p.write_text(f'{os.getpid()}:running')
for _ in range(600):
    if Path(${JSON.stringify(finish)}).exists():
        break
    time.sleep(0.1)
else:
    raise TimeoutError('Restart check timed out')
value += 1
p.write_text(f'{os.getpid()}:{value}')
print(value)`
  await submitPromptViaUi(
    page,
    `Release Notebook call: ${JSON.stringify(release)}\n${kernelRecoveryRequest}${JSON.stringify({ stage: 'after', code })}`
  )
  await differences.click()
  await restart.click()
  const confirm = page.getByRole('button', { name: 'Restart this Notebook', exact: true })
  await expect(confirm).toBeVisible()
  await writeFile(release, 'start')
  try {
    await expect.poll(() => readFile(csv, 'utf8'), { timeout: 30_000 }).toBe(`${pid}:running`)
    await confirm.click()
    await expect(page.getByText('The Notebook has changed or is no longer idle.')).toBeVisible()
    await differences.click()
    await expect(panel).toContainText('You can restart after the calculation finishes.')
    await page.screenshot({ path: info.outputPath('restart-blocked.png') })
  } finally {
    await writeFile(finish, 'continue')
  }
  await expect(page.getByText('Windows Notebook after:')).toBeVisible({ timeout: 90_000 })
  expect(await readFile(csv, 'utf8')).toBe(`${pid}:42`)
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await bind()
  await cell(
    'fresh',
    `from pathlib import Path\nimport os\np = Path(${JSON.stringify(csv)})\nassert p.read_text().endswith(':42')\np.write_text(str(os.getpid()))\nprint(os.getpid())`
  )
  const freshPid = await readFile(csv, 'utf8')
  expect(freshPid).toMatch(/^\d+$/u)
  expect(freshPid).not.toBe(pid)
  const secondSession = (await session.getAttribute('data-session-id'))!
  const switchTo = async (id: string): Promise<void> => {
    await page.locator(`[data-session-id="${id}"] [data-slot="session-open-button"]`).click()
    await expect(session).toHaveAttribute('data-session-id', id)
  }
  await switchTo(firstSession)
  if (!(await page.getByTestId('notebook-cells').filter({ visible: true }).count()))
    await page.getByRole('button', { name: 'Open notebook', exact: true }).click()
  await expect(differences).toBeVisible()
  if (!(await restart.isVisible())) await differences.click()
  await restart.click()
  await page.screenshot({ path: info.outputPath('restart-confirmation.png') })
  await page.getByRole('button', { name: 'Restart this Notebook', exact: true }).click()
  await expect(differences).toBeHidden({ timeout: 30_000 })
  await cell('restarted', `import os\nassert 'value' not in globals()\nprint(os.getpid())`)
  const history = await app.readNotebookFixtureRuns(projectId, firstSession)
  expect(history.find((run) => run.cellId === 'after')?.text.stdout.trim()).toBe('42')
  const replacement = history.find((run) => run.cellId === 'restarted')?.text.stdout.trim()
  expect(replacement).toMatch(/^\d+$/u)
  expect(replacement).not.toBe(pid)
  await switchTo(secondSession)
  await cell('untouched', `assert p.read_text() == str(os.getpid())\nprint(os.getpid())`)
  expect(await readFile(csv, 'utf8')).toBe(freshPid)
  await writeFile(
    info.outputPath('notebook.json'),
    JSON.stringify({ pid, freshPid, replacement, value: 42 })
  )

  const receipts = join(await app.isolatedDataRoot(), 'runtime', 'kernel-processes')
  const countReceipts = async (): Promise<number> =>
    (await readdir(receipts)).filter((name) => name.includes('.active.')).length
  const beforeCrash = await countReceipts()
  expect(beforeCrash).toBeGreaterThanOrEqual(2)
  const restarted = await app.restartAfterCrash({ force: true })
  await createProject(restarted, 'After unexpected exit')
  const next = join(await app.createTestDirectory('outside'), '异常重启后的通路包')
  await mkdir(next)
  await choose(restarted, next, 'files')
  await submit(restarted)
  const [added] = await roots(restarted)
  expect(added).toMatchObject({ path: next, access: 'ro' })
  await openFiles(restarted)
  await manageFiles(restarted, added.id, next)
  const afterCrash = await countReceipts()
  const started = performance.now()
  await restarted.getByTestId(`granted-root-remove-${added.id}`).click()
  await expect(restarted.getByTestId(`granted-root-${added.id}`)).toHaveCount(0)
  expect(await roots(restarted)).toEqual([])
  const elapsedMs = Math.round(performance.now() - started)
  await writeFile(
    info.outputPath('crash.json'),
    JSON.stringify({ beforeCrash, afterCrash, elapsedMs })
  )
  expect(elapsedMs).toBeLessThan(10_000)
})

for (const inject of [false, true]) {
  test(`revokes the first read-only grant ${inject ? 'with two injected unresolved receipts' : 'and synchronizes the composer across restart'}`, async ({
    app
  }, info) => {
    await app.completeOnboarding()
    let page = await app.configureFakeAgent()
    const brand = await app.captureBrandState()
    if (process.env.OPEN_SCIENCE_E2E_EXECUTABLE) expect(brand.packaged).toBe(true)
    const path = join(
      await app.createTestDirectory('outside'),
      '通路包-中文目录-一百条信号学习资料-平铺版'
    )
    await mkdir(path)
    const pending = []
    if (inject) {
      const storageRoot = await app.isolatedDataRoot()
      await app.close()
      const owner = new KernelProcessLifecycleOwner({ storageRoot })
      for (const processKey of ['python:default-python', 'repl']) {
        const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
          stdio: 'ignore',
          windowsHide: true
        })
        await once(child, 'exit')
        const token = owner.createOwnerToken()
        const proofPath = join(storageRoot, `.open-science-process-tree-terminated-${token}.proof`)
        const proof = { path: proofPath, requestPath: `${proofPath}.request`, token }
        await writeFile(
          proofPath,
          JSON.stringify({ version: 1, token, processState: 'termination-unknown' })
        )
        const intent = owner.beginSpawn(
          {
            laneKey: notebookLaneKey(
              createRootNotebookLane('test-project', 'test-session', 'test-frame')
            ),
            kernelEpochId: `legacy-${token}`,
            processKey
          },
          undefined,
          proof
        )
        pending.push({ receipt: owner.recordSpawned(intent, { pid: child.pid! }), proof })
      }
      page = await app.restart()
      // A dead supervisor cannot answer a termination request. Wait for both recovery decisions.
      const receiptIds = pending.map(({ receipt }) => receipt.receiptId)
      await expect
        .poll(async () => {
          const log = await app.captureMainLog('folder-kernel-recovery.log')
          const lines = (await readFile(log, 'utf8')).split(/\r?\n/u)
          return receiptIds.every((id) =>
            lines.some((line) => line.includes(id) && line.includes('unverified-process'))
          )
        })
        .toBe(true)
      for (const { proof } of pending) {
        await expect(readFile(proof.requestPath)).rejects.toMatchObject({ code: 'ENOENT' })
      }
    }
    await createProject(page, 'Folder access')
    const result = join(path, '结果.csv')
    await writeFile(result, 'original')
    expect(await roots(page)).toEqual([])
    await choose(page, path, 'files')
    await expect(page.getByTestId('grant-access-grant')).toHaveText('Grant read-only access')
    await submit(page)
    const granted = await roots(page)
    expect(granted).toMatchObject([{ path, access: 'ro' }])
    const { id } = granted[0]
    await openFiles(page)
    const row = page.getByTestId(`granted-root-${id}`)
    await expect(row).toContainText('Read-only')
    await manageFiles(page, id, path)
    const remove = page.getByTestId(`granted-root-remove-${id}`)
    await expect(remove).toBeVisible()
    const start = performance.now()
    await remove.click()
    await expect(row).toHaveCount(0)
    expect(await roots(page)).toEqual([])
    const elapsedMs = Math.round(performance.now() - start)
    const evidence = { packaged: brand.packaged, id, elapsedMs, injectedReceipts: pending.length }
    await writeFile(info.outputPath('first-revocation.json'), JSON.stringify(evidence))
    expect(elapsedMs).toBeLessThan(10_000)
    await expect(page.getByTestId('add-local-folder')).toBeVisible()
    await page.screenshot({ path: info.outputPath('revoked.png') })
    await dismissMenus(page)
    await openComposer(page)
    await expect(page.getByText('No folders granted yet.')).toBeVisible()
    await dismissMenus(page)
    expect(await readFile(result, 'utf8')).toBe('original')
    page = await app.restart()
    expect(await roots(page)).toEqual([])
    await createProject(page, 'Regrant')
    await choose(page, path, 'composer')
    await page.getByRole('radio', { name: 'Read & write' }).click()
    await submit(page)
    await dismissMenus(page)
    const regranted = await roots(page)
    expect(regranted).toMatchObject([{ path, access: 'rw' }])
    const newId = regranted[0].id
    expect(newId).not.toBe(id)
    await choose(page, path, 'files')
    await expect(page.getByTestId('grant-access-grant')).toHaveText('Use this folder')
    if (inject) await submit(page)
    else await page.getByTestId('grant-access-cancel').click()
    await dismissMenus(page)
    expect(await roots(page)).toEqual(regranted)
    await openComposer(page)
    await page.getByTestId(`your-files-manage-${newId}`).hover()
    await page.getByLabel('Help for Revoke access').hover()
    const help = page
      .getByRole('tooltip')
      .filter({ hasText: 'Removes this grant from all sessions.' })
    await expect(help).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(help).toBeHidden()
    await expect(page.getByTestId(`granted-root-remove-${newId}`)).toBeVisible()
    expect(await roots(page)).toEqual(regranted)
    await page.getByTestId(`granted-root-make-read-only-${newId}`).click()
    await expect(page.getByTestId(`your-files-root-${newId}`)).toContainText('Read-only')
    expect(await roots(page)).toMatchObject([{ id: newId, access: 'ro' }])
    await dismissMenus(page)
    if (inject) {
      const warning =
        'Shared access is read-only. Existing Notebooks may still create or modify files.'
      await openFiles(page)
      await page.getByTestId(`folder-access-details-${newId}`).click()
      await expect(page.getByText(warning).first()).toBeVisible()
      const sessions = page.getByRole('menuitem', { name: 'View affected sessions (1)' })
      await expect(sessions).toHaveAttribute('aria-expanded', 'false')
      await sessions.click()
      await expect(page.getByTestId(`granted-root-${newId}`)).toContainText('Untitled conversation')
      await expect(page.getByText('test-session', { exact: false })).toHaveCount(0)
      await page.screenshot({ path: info.outputPath('unverified-writer.png') })
      await dismissMenus(page)
      // A normal quit may still be waiting for both simulated exit checks and backend teardown.
      const quitStarted = performance.now()
      page = await app.restart({ gracefulTimeoutMs: 60_000 })
      await writeFile(
        info.outputPath('restart-ms.json'),
        JSON.stringify(Math.round(performance.now() - quitStarted))
      )
      await expect
        .poll(async () => (await roots(page))[0]?.writeRestriction?.unverifiedSessionIds)
        .toEqual(['test-session'])
      await createProject(page, 'Recover pending restriction')
      await openComposer(page)
      await page.getByTestId(`folder-access-details-${newId}`).click()
      await expect(page.getByText(warning).first()).toBeVisible()
      await dismissMenus(page)
    }
    await openFiles(page)
    await manageFiles(page, newId, path)
    await page.getByTestId(`granted-root-allow-writes-${newId}`).click()
    await expect(page.getByTestId(`granted-root-${newId}`)).toContainText('Read & write')
    expect(await roots(page)).toMatchObject([{ id: newId, access: 'rw' }])
    for (const { receipt, proof } of pending) {
      expect(JSON.parse(await readFile(receipt.path, 'utf8')).receiptId).toBe(receipt.receiptId)
      await writeFile(
        proof.path,
        JSON.stringify({ version: 1, token: proof.token, processState: 'started-and-reaped' })
      )
    }
    if (inject) {
      page = await app.restart()
      expect(await roots(page)).toMatchObject([{ id: newId, access: 'rw' }])
      const receipts = dirname(pending[0].receipt.path)
      await expect
        .poll(async () => (await readdir(receipts)).filter((name) => name.includes('.active.')))
        .toEqual([])
    }
  })
}
