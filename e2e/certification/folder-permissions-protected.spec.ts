import { expect, type Page } from '@playwright/test'
import { zipSync } from 'fflate'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runWithCleanup, test } from '../fixtures/electron-app'
import { kernelRecoveryRequest } from '../fixtures/kernel-fence.mjs'
import { createProject, sendPrompt } from './helpers'

test.skip(
  process.env.OPEN_SCIENCE_E2E_FOLDER_PERMISSIONS !== 'protected',
  'Opt in to packaged Windows protection setup and removal.'
)

const files = async (page: Page): Promise<void> => {
  const filter = page.getByRole('button', { name: 'Filter project files' })
  if (!(await filter.isVisible()))
    await page.getByRole('button', { name: 'Files', exact: true }).click()
  await filter.click()
  await expect(page.getByTestId('add-local-folder')).toBeVisible()
}

const grant = async (page: Page, folder: string, access: 'ro' | 'rw' = 'rw'): Promise<string> => {
  await files(page)
  await page.getByTestId('add-local-folder').click()
  const crumb = page.getByTestId('grant-access-crumb-current')
  await expect(
    page.getByText("Your home folder itself can't be granted", { exact: false })
  ).toBeVisible({ timeout: 60_000 })
  await crumb.click()
  const input = page.getByRole('textbox', { name: 'Folder path' })
  await input.fill(folder)
  await input.press('Enter')
  await expect(crumb).toHaveText(basename(folder))
  if (access === 'rw') await page.getByRole('radio', { name: 'Read & write' }).click()
  await page.getByTestId('grant-access-grant').click()
  await expect(page.getByTestId('grant-folder-access-dialog')).toBeHidden({ timeout: 90_000 })
  const roots = await page.evaluate(() => window.api.localFs.listGrantedRoots())
  const matches = roots.filter((root) => root.path === folder)
  expect(matches).toMatchObject([{ access }])
  return matches[0].id
}

const localWheel = async (folder: string): Promise<{ name: string; path: string }> => {
  const name = `folderprobe${randomUUID().replaceAll('-', '')}`
  const path = join(folder, `${name}-1.0-py3-none-any.whl`)
  const metadata = `${name}-1.0.dist-info`
  const payload: Record<string, Uint8Array> = {
    [`${name}.py`]: Buffer.from('VALUE = 42\n'),
    [`${metadata}/METADATA`]: Buffer.from(`Metadata-Version: 2.1\nName: ${name}\nVersion: 1.0\n`),
    [`${metadata}/WHEEL`]: Buffer.from(
      'Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n'
    )
  }
  const record = `${metadata}/RECORD`
  payload[record] = Buffer.from(
    [...Object.keys(payload), record].map((file) => `${file},,\n`).join('')
  )
  await writeFile(path, zipSync(payload))
  return { name, path }
}

// The Windows CRT can return EACCES without winerror. Prove concurrent opening works before
// downgrade, then repeat on an unopened target and after closing the original handle.
const probe = (csv: string): string => `from pathlib import Path
import errno, os
p = Path(${JSON.stringify(csv)})
identity = os.getpid()
def denied(operation):
    try:
        operation()
    except PermissionError as error:
        assert error.errno == errno.EACCES and getattr(error, 'winerror', None) in (None, 5), repr(error)
    else:
        raise AssertionError('Unexpected folder access')
def witness(stage):
    assert identity == os.getpid()
    control = Path('control-' + stage + '.txt')
    control.write_text(stage)
    assert control.read_text() == stage
    print(stage, identity)
def check_read_only():
    assert p.read_bytes() == b'AB'
    denied(lambda: p.open('ab').close())
    denied(lambda: (p.parent / 'new.csv').write_bytes(b'new'))
    denied(lambda: p.write_bytes(b'overwrite'))
    target = p.with_name('target.csv')
    replacement = p.with_name('replacement.tmp')
    denied(lambda: target.rename(p.with_name('renamed.csv')))
    denied(lambda: replacement.replace(target))
    denied(lambda: target.unlink())
    assert target.read_bytes() == b'target' and replacement.read_bytes() == b'replacement'`

const testName =
  'retains the original writer handle while applying read-only and revoke to protected Notebooks'

test(testName, async ({ app }, info) => {
  test.setTimeout(1_500_000)
  expect(process.platform).toBe('win32')
  expect(process.arch).toBe('x64')
  expect(process.env.OPEN_SCIENCE_E2E_EXECUTABLE).toBeTruthy()
  const brand = await app.captureBrandState()
  expect(brand.packaged).toBe(true)
  const python = await realpath(
    execFileSync(
      process.env.OPEN_SCIENCE_TEST_PYTHON ?? 'python',
      ['-I', '-c', 'import sys; print(sys.executable)'],
      { encoding: 'utf8', windowsHide: true }
    ).trim()
  )
  const folder = join(await app.createTestDirectory('outside'), '受保护的通路包')
  await mkdir(folder)
  const csv = join(folder, '结果.csv')
  const witness = join(dirname(folder), 'ungranted.csv')
  await writeFile(witness, 'outside')
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  const runtimeId = await page.evaluate(async (path) => {
    await window.api.runtime.registerInterpreter('python', path)
    const runtime = (await window.api.runtime.listEnvironments()).python.find(
      (entry) => entry.interpreterPath === path || entry.envId === path
    )
    if (!runtime) throw new Error('Missing registered Python interpreter')
    await window.api.runtime.setEnvironmentEnabled('python', runtime.envId, true)
    await window.api.settings.setDefaultPermissionProfile({ profile: 'auto' })
    return runtime.envId
  }, python)

  let installed = false
  await runWithCleanup(
    async () => {
      const setup = await page.evaluate(() => window.api.settings.installNotebookNetwork())
      await info.attach('protection-setup', {
        body: JSON.stringify(setup),
        contentType: 'application/json'
      })
      expect(setup).toMatchObject({ kind: 'ready' })
      installed = true
      const projectId = await createProject(page, 'Protected folder access')
      let id = await grant(page, folder)
      const bind = async (label: string): Promise<string> => {
        await sendPrompt(
          page,
          `Notebook ${label}.\n${kernelRecoveryRequest}${JSON.stringify({ runtimeId })}`,
          'Windows Notebook prepared.',
          180_000
        )
        const section = page.getByTestId('workspace-file-drop-zone')
        await expect(section).toHaveAttribute('data-session-id', /.+/u)
        return (await section.getAttribute('data-session-id'))!
      }
      const cell = async (session: string, stage: string, code: string): Promise<number> => {
        const review = page.getByRole('group', {
          name: 'Permission request: Review potentially destructive code',
          exact: true
        })
        const script = `${code}\nwitness('${stage}')`
        await page.addLocatorHandler(review, async () => {
          await expect(review.getByTestId('tool-code-block')).toContainText(script)
          await review.getByRole('button', { name: 'Allow', exact: true }).click()
        })
        await sendPrompt(
          page,
          `Check ${stage}.\n${kernelRecoveryRequest}${JSON.stringify({ stage, code: script, protected: true })}`,
          `Windows Notebook ${stage}:`,
          270_000
        )
        await page.removeLocatorHandler(review)
        const runs = await app.readNotebookFixtureRuns(projectId, session)
        const run = runs.find((entry) => entry.cellId === stage)
        expect(run).toMatchObject({ status: 'completed', kernelKind: 'python', runtimeId })
        const pid = Number(run!.text.stdout.trim().split(/\s+/u).at(-1))
        expect(pid).toBeGreaterThan(0)
        await info.attach(stage, {
          body: JSON.stringify({
            session,
            pid,
            epoch: run!.kernelEpochId,
            stdout: run!.text.stdout,
            disk: await readFile(csv, 'utf8')
          }),
          contentType: 'application/json'
        })
        return pid
      }
      const change = async (action: 'make-read-only' | 'remove'): Promise<void> => {
        await files(page)
        const row = page.getByTestId(`granted-root-${id}`)
        await row.getByLabel(`Manage access for ${basename(folder)}`).click()
        await page.getByTestId(`granted-root-${action}-${id}`).click()
        if (action === 'make-read-only') {
          await expect(row).toContainText('Read-only', { timeout: 90_000 })
          const roots = await page.evaluate(() => window.api.localFs.listGrantedRoots())
          expect(roots).toMatchObject([{ id, access: 'ro' }])
          expect(roots[0].writeRestriction?.unverifiedSessionIds ?? []).toEqual([])
        } else {
          await expect(row).toHaveCount(0)
          expect(await page.evaluate(() => window.api.localFs.listGrantedRoots())).toEqual([])
          await expect(
            page.getByText(`Removed shared access to ${basename(folder)}.`)
          ).toBeVisible()
        }
        await page.screenshot({ path: info.outputPath(`${action}.png`) })
        for (let i = 0; i < 4 && (await page.getByRole('menu').count()); i++)
          await page.keyboard.press('Escape')
        await expect(page.getByRole('menu')).toHaveCount(0)
      }
      const fresh = async (label: string): Promise<string> => {
        await page.getByRole('button', { name: 'New', exact: true }).click()
        await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible()
        return bind(label)
      }
      const checkPackages = async (): Promise<void> => {
        expect(process.env.OPEN_SCIENCE_E2E_DISPOSABLE_PYTHON).toBe(python)
        await fresh('PowerShell and packages')
        await page.evaluate(
          (runtime) => window.api.runtime.setInstallAuthorized('python', runtime, true),
          runtimeId
        )
        const shell = async (stage: string, marker: string): Promise<void> => {
          const command = `try { [IO.File]::ReadAllText('${csv.replaceAll("'", "''")}') } catch [UnauthorizedAccessException] { Write-Output 'denied' }`
          await sendPrompt(
            page,
            `Shell ${stage}.\n${kernelRecoveryRequest}${JSON.stringify({ protected: true, stage, command, marker })}`,
            `Shell verified ${stage}.`,
            270_000
          )
        }
        const install = async (stage: string, expectFailure: boolean): Promise<void> => {
          const wheel = await localWheel(folder)
          const requirement = `${wheel.name} @ ${pathToFileURL(wheel.path).href}`
          await sendPrompt(
            page,
            `Install ${stage}.\n${kernelRecoveryRequest}${JSON.stringify({ protected: true, stage, wheel: requirement, expectFailure })}`,
            `Local installation verified ${stage}.`,
            270_000
          )
          const module = join(dirname(python), 'Lib', 'site-packages', `${wheel.name}.py`)
          if (expectFailure)
            await expect(readFile(module)).rejects.toMatchObject({ code: 'ENOENT' })
          else expect(await readFile(module, 'utf8')).toBe('VALUE = 42\n')
          await info.attach(stage, {
            body: JSON.stringify({ wheel: basename(wheel.path), expectFailure }),
            contentType: 'application/json'
          })
        }
        await shell('before', 'ABC')
        await install('authorized', false)
        await change('remove')
        await shell('after', 'denied')
        await install('revoked-package', true)
      }
      const a = await bind('A')
      const aPid = await cell(
        a,
        'open',
        `${probe(csv)}
denied(lambda: Path(${JSON.stringify(witness)}).read_bytes())
counter = 41
writer = p.open('wb')
writer.write(b'A')
writer.flush()
p.open('ab').close()
target = p.with_name('target.csv')
target.write_bytes(b'initial')
target.rename(p.with_name('renamed.csv')).unlink()
target.write_bytes(b'target')
p.with_name('replacement.tmp').write_bytes(b'replacement')`
      )
      expect(await readFile(csv, 'utf8')).toBe('A')
      await change('make-read-only')
      expect(
        await cell(
          a,
          'downgrade',
          `counter += 1
writer.write(b'B')
writer.flush()
check_read_only()`
        )
      ).toBe(aPid)
      expect(await readFile(csv, 'utf8')).toBe('AB')
      const b = await fresh('B')
      const bPid = await cell(b, 'reader', `${probe(csv)}\ncheck_read_only()`)
      expect(bPid).not.toBe(aPid)
      await change('remove')
      expect(await cell(b, 'retained', 'check_read_only()')).toBe(bPid)
      const reports = await app.createTestDirectory('reports')
      const report = join(reports, '实验报告.csv')
      await writeFile(report, 'original')
      const reportsId = await grant(page, reports)
      const oldAccess = `check_read_only()
report = Path(${JSON.stringify(report)})
denied(lambda: report.read_bytes())
denied(lambda: report.open('ab').close())`
      expect(await cell(b, 'before-regrant', oldAccess)).toBe(bPid)
      const rscript = process.env.OPEN_SCIENCE_TEST_R
      if (rscript) {
        const rId = await page.evaluate(
          async (path) => {
            await window.api.runtime.registerInterpreter('r', path)
            const runtime = (await window.api.runtime.listEnvironments()).r.find(
              (entry) => entry.interpreterPath === path || entry.envId === path
            )
            if (!runtime) throw new Error('Missing registered R runtime')
            await window.api.runtime.setEnvironmentEnabled('r', runtime.envId, true)
            return runtime.envId
          },
          await realpath(rscript)
        )
        await sendPrompt(
          page,
          `Prepare R.\n${kernelRecoveryRequest}${JSON.stringify({ language: 'r', runtimeId: rId })}`,
          'Windows Notebook prepared.',
          180_000
        )
        const code = `x <- ${JSON.stringify(csv)}
y <- ${JSON.stringify(report)}
for (mode in c('rb', 'ab')) {
  opened <- suppressWarnings(try(file(x, open=mode), silent=TRUE))
  stopifnot(inherits(opened, 'try-error'))
}
stopifnot(identical(readLines(y, warn=FALSE), 'original'))
cat(Sys.getpid(), file=y)`
        await sendPrompt(
          page,
          `New R environment.\n${kernelRecoveryRequest}${JSON.stringify({ language: 'r', stage: 'new-r', protected: true, code })}`,
          'Windows Notebook new-r:',
          270_000
        )
        const rPid = Number(await readFile(report, 'utf8'))
        expect(rPid).toBeGreaterThan(0)
        expect([aPid, bPid]).not.toContain(rPid)
        const runs = await app.readNotebookFixtureRuns(projectId, b)
        expect(runs.find((run) => run.cellId === 'new-r')).toMatchObject({
          runtimeId: rId,
          status: 'completed'
        })
        expect(await cell(b, 'after-r', oldAccess)).toBe(bPid)
        await info.attach('same-session-r', {
          body: JSON.stringify({ rPid, bPid }),
          contentType: 'application/json'
        })
        await writeFile(report, 'original')
      }
      // Check A before C can take the fourth data slot and evict the oldest idle interpreter.
      const returnToA = async (): Promise<void> => {
        await page.locator(`[data-session-id="${a}"] [data-slot="session-open-button"]`).click()
        await expect(page.getByTestId('workspace-file-drop-zone')).toHaveAttribute(
          'data-session-id',
          a
        )
      }
      await returnToA()
      expect(await cell(a, 'reopen', `assert counter == 42\nwriter.close()\n${oldAccess}`)).toBe(
        aPid
      )
      const c = await fresh('C')
      const cPid = await cell(
        c,
        'revoked',
        `${probe(csv)}
denied(lambda: p.read_bytes())
denied(lambda: p.open('ab').close())
denied(lambda: (p.parent / 'new.csv').write_bytes(b'new'))
report = Path(${JSON.stringify(report)})
assert report.read_text() == 'original'
report.write_text('from C')`
      )
      expect(await readFile(report, 'utf8')).toBe('from C')
      expect(new Set([aPid, bPid, cPid]).size).toBe(3)
      await returnToA()
      expect(await readFile(csv, 'utf8')).toBe('AB')
      expect((await readdir(folder)).sort()).toEqual(['replacement.tmp', 'target.csv', '结果.csv'])
      expect(await readFile(witness, 'utf8')).toBe('outside')

      // A retained read-only Notebook can restore the shared grant, then explicitly upgrade it.
      const previousId = id
      id = await grant(page, folder, 'ro')
      expect(id).not.toBe(previousId)
      expect(await cell(a, 'regranted', `assert counter == 42\n${oldAccess}`)).toBe(aPid)
      await expect(page.getByRole('button', { name: 'Stop generating' })).toHaveCount(0)
      if (!(await page.getByTestId('notebook-cells').filter({ visible: true }).count()))
        await page.getByRole('button', { name: 'Open notebook', exact: true }).click()
      const differences = page.getByTestId('notebook-folder-differences').filter({ visible: true })
      await differences.click()
      const panel = page.getByRole('dialog', {
        name: 'This Notebook uses previous folder permissions.'
      })
      await expect(panel.locator('li')).toHaveCount(1)
      await expect(panel.locator('li')).toContainText(basename(reports))
      await page.screenshot({ path: info.outputPath('regrant-differences.png') })
      await files(page)
      await page
        .getByTestId(`granted-root-${reportsId}`)
        .getByLabel(`Manage access for ${basename(reports)}`)
        .click()
      await page.getByTestId(`granted-root-remove-${reportsId}`).click()
      await expect(page.getByTestId(`granted-root-${reportsId}`)).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(differences).toBeHidden()
      const failed = {
        stage: 'save',
        protected: true,
        expectFailure: true,
        code: "p.open('ab').close()"
      }
      await sendPrompt(
        page,
        `Save file.\n${kernelRecoveryRequest}${JSON.stringify(failed)}`,
        'Windows Notebook save:',
        270_000
      )
      await expect(page.getByRole('button', { name: 'Stop generating' })).toHaveCount(0)
      if (!(await page.getByTestId('notebook-cells').filter({ visible: true }).count()))
        await page.getByRole('button', { name: 'Open notebook', exact: true }).click()
      const notice = page
        .getByTestId('notebook-folder-access-notice')
        .filter({ visible: true })
        .first()
      await expect(notice).toContainText('结果.csv')
      await notice.getByRole('button', { name: 'Grant folder access' }).click()
      await expect(page.getByTestId('grant-access-crumb-current')).toHaveText(basename(folder))
      await page.getByRole('radio', { name: 'Read & write' }).click()
      await page.getByTestId('grant-access-grant').click()
      await expect(notice).toContainText('Shared access now allows reading and writing.')
      await page.screenshot({ path: info.outputPath('upgrade.png') })
      expect(await page.evaluate(() => window.api.localFs.listGrantedRoots())).toMatchObject([
        { id, access: 'rw' }
      ])
      expect(await cell(a, 'unchanged', 'check_read_only()')).toBe(aPid)
      const saves = (await app.readNotebookFixtureRuns(projectId, a)).filter(
        (entry) => entry.cellId === 'save'
      )
      expect(saves).toMatchObject([{ status: 'failed' }])
      const d = await fresh('D')
      const dPid = await cell(
        d,
        'writable',
        `${probe(csv)}\nassert p.read_bytes() == b'AB'\np.write_bytes(b'ABC')`
      )
      expect([aPid, bPid, cPid]).not.toContain(dPid)
      expect(await readFile(csv, 'utf8')).toBe('ABC')
      const parent = dirname(folder)
      const sibling = join(parent, '同级目录')
      await mkdir(sibling)
      const siblingFile = join(sibling, '同级.csv')
      await writeFile(siblingFile, 'sibling')
      const parentId = await grant(page, parent, 'ro')
      const nested = await fresh('Parent and child')
      await cell(
        nested,
        'nested',
        `${probe(csv)}
other = Path(${JSON.stringify(siblingFile)})
assert other.read_bytes() == b'sibling'
denied(lambda: other.write_bytes(b'changed'))
denied(lambda: (other.parent / 'new.csv').write_bytes(b'new'))
denied(lambda: Path(${JSON.stringify(witness)}).write_bytes(b'changed'))
assert p.read_bytes() == b'ABC'
p.write_bytes(b'child')`
      )
      expect(await readFile(csv, 'utf8')).toBe('child')
      expect(await readFile(siblingFile, 'utf8')).toBe('sibling')
      expect(await readFile(witness, 'utf8')).toBe('outside')
      await files(page)
      await page
        .getByTestId(`granted-root-${parentId}`)
        .getByLabel(`Manage access for ${basename(parent)}`)
        .click()
      await page.getByTestId(`granted-root-remove-${parentId}`).click()
      await expect(page.getByTestId(`granted-root-${parentId}`)).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(page.getByRole('menu')).toHaveCount(0)
      if (process.env.OPEN_SCIENCE_E2E_DISPOSABLE_PYTHON) {
        await writeFile(csv, 'ABC')
        await checkPackages()
      }
    },
    async () => {
      if (!installed) return
      // Stop only this isolated application and verify its owned ACL state before uninstalling.
      const restarted = await app.restart()
      const sandbox = join(dirname(brand.profile), 'storage', 'notebook-sandbox')
      const installations = await readdir(sandbox)
      expect(installations).toHaveLength(1)
      const root = join(sandbox, installations[0])
      expect(JSON.parse(await readFile(join(root, 'receipt.json'), 'utf8'))).toMatchObject({
        state: 'owned'
      })
      const state = await readdir(root)
      await info.attach('after-restart', {
        body: JSON.stringify({
          pendingAclRecovery: state.includes('acl-state.json'),
          leases: state.includes('acl-leases')
            ? (await readdir(join(root, 'acl-leases'))).length
            : 0
        }),
        contentType: 'application/json'
      })
      expect(
        await restarted.evaluate(() => window.api.settings.removeNotebookNetwork())
      ).toMatchObject({ kind: 'setupRequired' })
      // The fixture independently checks receipts, snapshots and leases after removal.
    }
  )
})
