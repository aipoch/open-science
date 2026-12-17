import { processBirthIdentity } from '../../src/main/process-birth-identity'
import { expect, type Page } from '@playwright/test'
import { mkdir, readdir, realpath, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type ElectronApp } from '../fixtures/electron-app'
import { submitPromptViaUi } from '../fixtures/conversation'
import { kernelRecoveryRequest } from '../fixtures/kernel-fence.mjs'
import {
  choose,
  dismissMenus,
  manageFiles,
  openFiles,
  roots,
  submit
} from './folder-access-helpers'
import { createProject, sendPrompt, sendReviewedPrompt } from './helpers'

const interpreter = process.env.OPEN_SCIENCE_TEST_PYTHON
test.skip(
  !['darwin', 'linux'].includes(process.platform) ||
    process.env.OPEN_SCIENCE_E2E_FOLDER_PERMISSIONS !== 'restricted' ||
    !interpreter,
  'Opt in with restricted folder permissions and a Python interpreter.'
)
test.setTimeout(300_000)

async function prepare(app: ElectronApp): Promise<{
  page: Page
  projectId: string
  runtimeId: string
  folder: string
  csv: string
  id: string
  grant: () => Promise<string>
  idle: () => Promise<void>
  cell: (stage: string, code: string) => Promise<void>
  bind: () => Promise<void>
}> {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  const runtimeId = await page.evaluate(
    async (path) => {
      await window.api.runtime.registerInterpreter('python', path)
      const runtime = (await window.api.runtime.listEnvironments()).python.find(
        (entry) => entry.interpreterPath === path || entry.envId === path
      )
      if (!runtime) throw new Error('Missing registered Python interpreter')
      await window.api.runtime.setEnvironmentEnabled('python', runtime.envId, true)
      await window.api.settings.setDefaultPermissionProfile({ profile: 'auto' })
      return runtime.envId
    },
    await realpath(interpreter!)
  )
  const projectId = await createProject(page, 'Folder permissions')
  const folder = await realpath(await app.createTestDirectory('dataset'))
  const csv = join(folder, '结果.csv')

  await writeFile(csv, 'seed')
  const grant = async (): Promise<string> => {
    await choose(page, folder, 'files')
    await page.getByRole('radio', { name: 'Read & write' }).click()
    await submit(page)
    await dismissMenus(page)
    const grants = await roots(page)
    expect(grants).toMatchObject([{ path: folder, access: 'rw' }])
    return grants[0].id
  }
  const id = await grant()
  const idle = async (): Promise<void> => {
    await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeVisible({
      timeout: 60_000
    })
  }
  const bind = async (): Promise<void> => {
    await sendPrompt(
      page,
      `Prepare.\n${kernelRecoveryRequest}${JSON.stringify({ runtimeId })}`,
      'Windows Notebook prepared.',
      60_000
    )
    await idle()
  }
  const cell = async (stage: string, code: string): Promise<void> => {
    await sendPrompt(
      page,
      `Check.\n${kernelRecoveryRequest}${JSON.stringify({ stage, code })}`,
      `Windows Notebook ${stage}:`,
      60000
    )
    await idle()
  }
  return { page, projectId, runtimeId, folder, csv, id, grant, idle, bind, cell }
}

async function restartCurrent(page: Page): Promise<void> {
  if (!(await page.getByTestId('notebook-cells').filter({ visible: true }).count()))
    await page.getByRole('button', { name: 'Open notebook', exact: true }).click()
  const differences = page.getByTestId('notebook-folder-differences').filter({ visible: true })
  await expect(differences).toBeVisible()
  if ((await differences.getAttribute('aria-expanded')) !== 'true') await differences.click()
  await page.getByRole('button', { name: 'Restart this Notebook…' }).click()
  await page.getByRole('button', { name: 'Restart this Notebook', exact: true }).click()
  await expect(differences).toBeHidden({ timeout: 30000 })
}

test('applies a read-only grant to new and individually restarted Notebooks', async ({
  app
}, info) => {
  const { page, projectId, folder, csv, id, bind, cell, idle } = await prepare(app)
  const session = page.getByTestId('workspace-file-drop-zone')
  const matrix = async (name: string, writable: boolean): Promise<void> => {
    const dir = join(folder, name)
    await mkdir(dir)
    const files = ['append', 'overwrite', 'delete', 'rename', 'target', 'temporary']
    for (const file of files) await writeFile(join(dir, file), file)
    const code = `from pathlib import Path
d = Path(${JSON.stringify(dir)})
assert (d/'target').read_text() == 'target'
operations = [lambda: (d/'append').open('a').close(),
              lambda: (d/'created').write_text('new'),
              lambda: (d/'overwrite').write_text('changed'),
              lambda: (d/'delete').unlink(),
              lambda: (d/'rename').rename(d/'renamed'),
              lambda: (d/'temporary').replace(d/'target')]
for operation in operations:
    try: operation()
    except OSError as e:
        assert e.errno in (1, 13, 30), e
        allowed = False
    else: allowed = True
    assert allowed == ${writable ? 'True' : 'False'}
print('checked')`
    await sendReviewedPrompt(
      page,
      `Matrix.\n${kernelRecoveryRequest}${JSON.stringify({ stage: name, code })}`,
      `Windows Notebook ${name}:`,
      [code],
      60000
    )
    await idle()
    const actual: Record<string, string> = {}
    for (const file of await readdir(dir)) actual[file] = await readFile(join(dir, file), 'utf8')
    expect(actual).toEqual(
      writable
        ? {
            append: 'append',
            created: 'new',
            overwrite: 'changed',
            renamed: 'rename',
            target: 'temporary'
          }
        : Object.fromEntries(files.map((file) => [file, file]))
    )
    await writeFile(info.outputPath(`${name}.json`), JSON.stringify(actual))
  }
  // Linux PID namespaces can reuse the same PID. Include starttime (proc stat field 22).
  const init = `from pathlib import Path
import os, sys
def process_identity():
    if sys.platform == 'linux':
        return os.getpid(), Path('/proc/self/stat').read_text().rsplit(')', 1)[1].split()[19]
    return os.getpid()
p = Path(${JSON.stringify(csv)})`
  await bind()
  await cell(
    'original',
    `${init}
identity = process_identity()
value = 41
handle = p.open('a')
print(identity)`
  )
  const original = (await session.getAttribute('data-session-id'))!
  await openFiles(page)
  await manageFiles(page, id, folder)
  const notice = 'Existing Notebooks may still write files.'
  await page.getByLabel('Help for Read-only').hover()
  await expect(
    page
      .getByRole('tooltip')
      .filter({ hasText: 'Existing Notebooks may still create, modify or delete files.' })
  ).toBeVisible()
  await dismissMenus(page)
  expect(await roots(page)).toMatchObject([{ id, access: 'rw' }])
  await openFiles(page)
  await manageFiles(page, id, folder)
  await page.getByTestId(`granted-root-make-read-only-${id}`).click()
  const details = page.getByTestId(`folder-access-details-${id}`)
  await expect(details).toHaveAttribute('aria-expanded', 'false')
  await details.click()
  await expect(page.getByRole('status').filter({ hasText: notice })).toBeVisible()
  expect(await roots(page)).toMatchObject([{ id, access: 'ro' }])
  await page.screenshot({ path: info.outputPath('retained-writer.png') })
  await dismissMenus(page)
  await cell(
    'retained',
    `assert identity == process_identity() and value + 1 == 42
handle.write('-open')
handle.close()
with p.open('a') as f: f.write('-reopened')
print(value+1)`
  )
  expect(await readFile(csv, 'utf8')).toBe('seed-open-reopened')
  await matrix('oldwriter', true)
  const check = `${init}
assert 'value' not in globals()
assert p.read_text() == 'seed-open-reopened'
for target in [p, p.with_name('new.csv')]:
    try: target.open('a').close()
    except OSError as e: assert e.errno in (1, 13, 30), e
    else: raise AssertionError('Unexpected write access')
print(process_identity())`
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible()
  await bind()
  await cell('fresh', check)
  await matrix('newreader', false)
  await page.locator(`[data-session-id="${original}"] [data-slot="session-open-button"]`).click()
  await expect(session).toHaveAttribute('data-session-id', original)
  await restartCurrent(page)
  await cell('restarted', check)
  await matrix('restartedreader', false)
  const history = await app.readNotebookFixtureRuns(projectId, original)
  const output = (stage: string): string =>
    history.find((run) => run.cellId === stage)!.text.stdout.trim()
  expect(output('retained')).toBe('42')
  expect(output('restarted')).not.toBe(output('original'))
  expect(await readFile(csv, 'utf8')).toBe('seed-open-reopened')
  await openFiles(page)
  await expect(page.getByTestId(`granted-root-${id}`)).toBeVisible()
  await expect(details).toHaveCount(0)
  await expect(page.getByText(notice, { exact: false })).toHaveCount(0)
})

for (const reuse of [true, false]) {
  test(`applies revocation to queued work with a ${reuse ? 'retained' : 'fresh'} Python kernel`, async ({
    app
  }, info) => {
    const { page, runtimeId, folder, csv, id, grant, idle, bind } = await prepare(app)
    const release = join(await app.createTestDirectory('queue'), 'release')
    await bind()
    const init = `from pathlib import Path\nimport os\np = Path(${JSON.stringify(csv)})`
    // A gated bind keeps the conversation busy without starting the fresh interpreter.
    const queued = reuse
      ? `assert identity==os.getpid() and value+1==42\nprint(42)`
      : `${init}
for mode in ['r','a']:
    try: p.open(mode).close()
    except OSError as err: assert err.errno in (1,2,13), err
    else: raise AssertionError('Revoked path still accessible')
print('denied')`
    if (reuse) {
      const first = {
        stage: 'before',
        code: `${init}\nassert p.read_text() == 'seed'\nidentity = os.getpid()\nvalue = 41`
      }
      await sendPrompt(
        page,
        `Warm up.\n${kernelRecoveryRequest}${JSON.stringify(first)}`,
        'Windows Notebook before:',
        60_000
      )
      await idle()
    }
    await submitPromptViaUi(
      page,
      `Release Notebook call: ${JSON.stringify(release)}\n${kernelRecoveryRequest}${JSON.stringify({ runtimeId })}`
    )
    await expect(page.getByRole('button', { name: 'Cancel run', exact: true })).toBeVisible()
    await page
      .getByRole('textbox', { name: 'Ask anything' })
      .fill(`Queued.\n${kernelRecoveryRequest}${JSON.stringify({ stage: 'queued', code: queued })}`)
    await page.getByTestId('composer-queue-submit').click()
    await expect(page.getByTestId('composer-queue-trigger')).toBeVisible()
    await openFiles(page)
    await manageFiles(page, id, folder)
    await page.getByTestId(`granted-root-remove-${id}`).click()
    await expect(page.getByTestId(`granted-root-${id}`)).toHaveCount(0)
    await dismissMenus(page)
    expect(await roots(page)).toEqual([])
    await page.screenshot({ path: info.outputPath('revoked-while-queued.png') })
    await writeFile(release, 'go')
    await expect(page.getByText('Windows Notebook queued:')).toBeVisible({ timeout: 90_000 })
    await idle()
    expect(await readFile(csv, 'utf8')).toBe('seed')
    const replacement = await grant()
    expect(replacement).not.toBe(id)
    await page.getByRole('button', { name: 'New', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible()
    await bind()
    const code = `${init}\np.write_text(p.read_text()+'-saved')`
    await sendPrompt(
      page,
      `Write.\n${kernelRecoveryRequest}${JSON.stringify({ stage: 'replacement', code })}`,
      'Windows Notebook replacement:',
      60_000
    )
    expect(await readFile(csv, 'utf8')).toBe('seed-saved')
    expect(await roots(await app.restart())).toMatchObject([{ id: replacement, access: 'rw' }])
  })
}

test('reports the old parent writer on a read-only child after the parent is revoked', async ({
  app
}) => {
  const { page, folder, id, bind, cell } = await prepare(app)
  const child = join(folder, 'results')
  await mkdir(child)
  await bind()
  await cell('parent', 'from pathlib import Path')
  const sessionId = await page
    .getByTestId('workspace-file-drop-zone')
    .getAttribute('data-session-id')
  await choose(page, child, 'files')
  await submit(page)
  await dismissMenus(page)
  await openFiles(page)
  await manageFiles(page, id, folder)
  await page.getByTestId(`granted-root-remove-${id}`).click()
  await expect
    .poll(() => roots(page))
    .toMatchObject([
      {
        path: child,
        access: 'ro',
        writeRestriction: { unverifiedSessionIds: [sessionId] }
      }
    ])
  await dismissMenus(page)
  const target = join(child, 'retained.txt')
  await cell('retained', `Path(${JSON.stringify(target)}).write_text('retained')`)
  expect(await readFile(target, 'utf8')).toBe('retained')
  await openFiles(page)
  const [root] = await roots(page)
  const details = page.getByTestId(`folder-access-details-${root.id}`)
  await details.click()
  await expect(page.getByRole('menuitem', { name: 'View affected sessions (1)' })).toBeVisible()
  await dismissMenus(page)
  await restartCurrent(page)
  await expect.poll(async () => (await roots(page))[0].writeRestriction).toBeUndefined()
  await openFiles(page)
  await expect(page.getByTestId(`granted-root-${root.id}`)).toBeVisible()
  await expect(details).toHaveCount(0)
})

test('tracks each old writer until its individual restart', async ({ app }, info) => {
  const { page, folder, csv, id, bind, cell } = await prepare(app)
  const session = page.getByTestId('workspace-file-drop-zone')
  const writer = async (name: string): Promise<string> => {
    await bind()
    await cell(
      name,
      `from pathlib import Path
p = Path(${JSON.stringify(csv)})
value = '${name}'
with p.open('a') as f: f.write(value)`
    )
    return (await session.getAttribute('data-session-id'))!
  }
  const a = await writer('first')
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible()
  const b = await writer('second')
  expect(a).not.toBe(b)
  await openFiles(page)
  await manageFiles(page, id, folder)
  await page.getByTestId(`granted-root-make-read-only-${id}`).click()
  const warning = page
    .getByRole('status')
    .filter({ hasText: 'Existing Notebooks may still write files.' })
  const writers = async (): Promise<string[]> =>
    (await roots(page))[0].writeRestriction?.unverifiedSessionIds.sort() ?? []
  const details = page.getByTestId(`folder-access-details-${id}`)
  await expect(details).toHaveAttribute('aria-expanded', 'false')
  await expect(warning).toBeHidden()
  await details.click()
  await expect(warning).toBeVisible()
  await expect.poll(writers).toEqual([a, b].sort())
  const row = page.getByTestId(`granted-root-${id}`)
  const sessions = row.getByRole('menuitem', { name: /View affected sessions/ })
  await expect(sessions).toHaveText('View affected sessions (2)')
  await expect(sessions).toHaveAttribute('aria-expanded', 'false')
  await sessions.click()
  await expect(row.getByRole('listitem')).toHaveCount(2)
  await dismissMenus(page)
  await restartCurrent(page)
  await expect.poll(writers).toEqual([a])
  await page.locator(`[data-session-id="${a}"] [data-slot="session-open-button"]`).click()
  await expect(session).toHaveAttribute('data-session-id', a)
  await cell(
    'unchanged',
    `assert value == 'first'
with p.open('a') as f: f.write('-still-live')`
  )
  expect(await readFile(csv, 'utf8')).toBe('seedfirstsecond-still-live')
  await openFiles(page)
  await expect(details).toHaveAttribute('aria-expanded', 'false')
  await details.press('Enter')
  await expect(warning).toBeVisible()
  await expect(sessions).toHaveText('View affected sessions (1)')
  await expect(sessions).toHaveAttribute('aria-expanded', 'false')
  await sessions.press('Enter')
  await expect(row.getByRole('listitem')).toHaveCount(1)
  await page.screenshot({ path: info.outputPath('one-writer.png') })
  await dismissMenus(page)
  await restartCurrent(page)
  await expect.poll(writers).toEqual([])
  await openFiles(page)
  await expect(page.getByTestId(`granted-root-${id}`)).toBeVisible()
  await expect(details).toHaveCount(0)
  await expect(warning).toHaveCount(0)
})

test('distinguishes Notebook workspace writes from the conversation directory', async ({
  app
}, info) => {
  const { page, projectId, bind, cell } = await prepare(app)
  await bind()
  await cell('init', 'from pathlib import Path')
  const { cwd, notebook } = await page.evaluate(async (projectId) => {
    const session = (await window.api.sessions.loadAll()).sessions.find(
      (s) => s.projectId === projectId
    )!
    const ref = await window.api.notebook.getReference({
      projectId,
      sessionId: session.id,
      workspaceCwd: session.cwd
    })
    return { cwd: session.cwd, notebook: ref!.notebookSessionRoot }
  }, projectId)
  for (const base of [cwd, notebook]) {
    const independent = base === notebook
    const folder = join(await realpath(base), 'workspace-data')
    await mkdir(folder)
    await choose(page, folder, 'files')
    await page.getByRole('radio', { name: 'Read & write' }).click()
    await submit(page)
    await dismissMenus(page)
    const id = (await roots(page)).find((entry) => entry.path === folder)!.id
    for (const action of ['make-read-only', 'remove']) {
      await openFiles(page)
      await manageFiles(page, id, folder)
      await page.getByTestId(`granted-root-${action}-${id}`).click()
      await expect
        .poll(async () => (await roots(page)).find((entry) => entry.id === id)?.access)
        .toBe(action === 'remove' ? undefined : 'ro')
      if (action === 'make-read-only' && independent)
        await page.getByTestId(`folder-access-details-${id}`).click()
      const notice = page
        .getByText('The current workspace still allows reading and writing.')
        .first()
      if (independent) await expect(notice).toBeVisible()
      else await expect(notice).toBeHidden()
      const stage = `${independent ? 'notebook' : 'conversation'}-${action}`
      await page.screenshot({ path: info.outputPath(`${stage}.png`) })
      await dismissMenus(page)
      const target = join(folder, action)
      await cell(
        stage,
        `target = Path(${JSON.stringify(target)})
try: target.write_text('workspace')
except OSError as e: assert e.errno in (1,2,13,30), e`
      )
      if (independent) expect(await readFile(target, 'utf8')).toBe('workspace')
      else expect(await readdir(folder)).toEqual([])
    }
  }
})

test('keeps a replacement grant after a delayed downgrade reply and a crash', async ({ app }) => {
  const { page, folder, id, csv, bind, cell } = await prepare(app)
  await bind()
  await cell('before', `import os\nidentity = os.getpid()\nvalue = 41`)
  const other = await app.openAdditionalRenderer()
  await createProject(other, 'Replacement grant')
  await openFiles(page)
  await manageFiles(page, id, folder)
  const gate = await app.interceptNextFolderRequest('delay-downgrade-reply')
  try {
    await page.getByTestId(`granted-root-make-read-only-${id}`).click()
    await expect.poll(() => gate.evaluate((state) => state.reached)).toBe(true)
    expect(await roots(other)).toMatchObject([{ id, access: 'ro' }])
    await openFiles(other)
    await manageFiles(other, id, folder)
    await other.getByTestId(`granted-root-remove-${id}`).click()
    await expect(other.getByTestId(`granted-root-${id}`)).toHaveCount(0)
    await dismissMenus(other)
    await choose(other, folder, 'files')
    await other.getByRole('radio', { name: 'Read & write' }).click()
    await submit(other)
  } finally {
    await gate.evaluate((state) => state.release())
  }
  const [replacement] = await roots(other)
  expect(replacement.id).not.toBe(id)
  expect(replacement.access).toBe('rw')
  await dismissMenus(page)
  await openFiles(page)
  await expect(page.getByTestId(`granted-root-${replacement.id}`)).toContainText('Read & write')
  await dismissMenus(page)
  await cell(
    'after',
    `assert identity == os.getpid() and value+1 == 42\nwith open(${JSON.stringify(csv)},'a') as f: f.write('-live')`
  )
  expect(await readFile(csv, 'utf8')).toBe('seed-live')
  expect(await roots(await app.restartAfterCrash({ force: true }))).toMatchObject([
    { id: replacement.id, access: 'rw' }
  ])
})

test('recovers read-only access after a backend-only crash before acknowledgement', async ({
  app
}, info) => {
  const { page, folder, csv, id, bind, cell } = await prepare(app)
  await bind()
  await cell(
    'writer',
    `from pathlib import Path\np=Path(${JSON.stringify(csv)})\np.write_text('before')\nhandle=p.open('a')`
  )
  expect(await readFile(csv, 'utf8')).toBe('before')
  const receipts = join(await app.isolatedDataRoot(), 'runtime', 'kernel-processes')
  const active = async (): Promise<string[]> =>
    (await readdir(receipts)).filter((name) => name.includes('.active.'))
  const records = await active()
  expect(records).toHaveLength(1)
  const { pid } = JSON.parse(await readFile(join(receipts, records[0]), 'utf8'))
  const birth = processBirthIdentity(pid)
  expect(birth).toBeTruthy()
  const backend = await app.captureBackend()
  if (!backend) throw new Error('Missing fixture backend')
  const other = await app.openAdditionalRenderer()
  await createProject(other, 'New grant')
  const backendBirth = processBirthIdentity(backend.pid)
  if (!backendBirth) throw new Error('Missing backend process identity')
  if (!backend.verified && process.platform === 'darwin') {
    const desktop = await app.captureProcessState()
    const { getDarwinProcess } = await import('@aipoch/process-tree-native')
    const child = getDarwinProcess(backend.pid)
    expect(child?.ppid).toBe(desktop.pid)
    expect(child?.parentUniqueId).toBe(getDarwinProcess(desktop.pid)?.uniqueId)
  } else expect(backend.verified?.birthToken).toBe(backendBirth)
  let replacementId: string | undefined
  await openFiles(page)
  await manageFiles(page, id, folder)
  const gate = await app.interceptNextFolderRequest('delay-downgrade-reply')
  try {
    await page.getByTestId(`granted-root-make-read-only-${id}`).click()
    await expect.poll(() => gate.evaluate((s) => s.reached)).toBe(true)
    expect(await roots(page)).toMatchObject([{ id, access: 'ro' }])
    expect(processBirthIdentity(pid)).toBe(birth)
    expect(processBirthIdentity(backend.pid)).toBe(backendBirth)
    process.kill(backend.pid, 'SIGKILL')
    await expect.poll(() => processBirthIdentity(backend.pid)).not.toBe(backendBirth)
    const aliveAtExit = processBirthIdentity(pid) === birth
    await expect
      .poll(
        async () => {
          const next = await app.captureBackend()
          return (
            next &&
            next.generation !== backend.generation &&
            (await page.evaluate(() => window.api.desktopRuntime!.getState())).phase === 'connected'
          )
        },
        { timeout: 60000 }
      )
      .toBe(true)
    const aliveAtReconnect = processBirthIdentity(pid) === birth
    await writeFile(
      info.outputPath('recovery.json'),
      JSON.stringify({
        pid,
        aliveAtExit,
        aliveAtReconnect,
        backend: backend.pid,
        next: (await app.captureBackend())?.pid
      })
    )
    expect(await roots(page)).toMatchObject([{ id, access: 'ro' }])
    await expect.poll(active, { timeout: 30000 }).toEqual([])
    expect(processBirthIdentity(pid)).not.toBe(birth)
    await dismissMenus(page)
    await page.getByRole('button', { name: 'New', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible()
    await bind()
    await cell(
      'reader',
      `from pathlib import Path
p=Path(${JSON.stringify(csv)})
assert p.read_text()=='before'
try: p.open('a').close()
except OSError as e: assert e.errno in (1,13,30),e
else: raise AssertionError('Unexpected write access')`
    )
    await openFiles(other)
    await manageFiles(other, id, folder)
    await other.getByTestId(`granted-root-remove-${id}`).click()
    await expect(other.getByTestId(`granted-root-${id}`)).toHaveCount(0)
    await dismissMenus(other)
    await choose(other, folder, 'files')
    await other.getByRole('radio', { name: 'Read & write' }).click()
    await submit(other)
    replacementId = (await roots(other))[0].id
    expect(replacementId).not.toBe(id)
  } finally {
    await gate.evaluate((s) => s.release())
  }
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible()
  await bind()
  await cell(
    'replacement',
    `from pathlib import Path\np=Path(${JSON.stringify(csv)})\np.write_text(p.read_text()+'-after')`
  )
  expect(await readFile(csv, 'utf8')).toBe('before-after')
  expect(await roots(await app.restart())).toMatchObject([
    { id: replacementId, access: 'rw', path: folder }
  ])
})
