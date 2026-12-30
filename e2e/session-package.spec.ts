import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import sharp from 'sharp'
import { createHash } from 'node:crypto'
import { copyFile, stat, writeFile, readFile, readdir, mkdir, rename } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { buildDeterministicSpecialistZip } from '@aipoch/specialists/node'
import type { PackageAttachmentIndex } from '../src/shared/package-attachment'
import { formatPackageBytes } from '../src/shared/session-package'
import { test, type ElectronApp } from './fixtures/electron-app'
import {
  packageAttachmentFeatures,
  readPackageArchive,
  writePackageArchive
} from '../src/main/session-package/archive'
import { findBrowserImportPort } from '../src/main/session-package/test-helpers/browser-import-port'
import type { Project } from '../src/shared/projects'
import { createProjectViaUi } from './fixtures/project'
import {
  clickImportedGuideAction,
  nativePackageDrag,
  submitPromptViaUi
} from './fixtures/conversation'

// Keep the macOS test window from taking focus while exercising visible controls on Windows.
test.use({ windowMode: process.platform === 'darwin' ? 'hidden' : 'normal' })

test.beforeEach(async ({ app }) => {
  // These presentation assertions use English copy even when no fake provider is configured.
  // Persist the choice so cold package launches use the same locale as the initial window.
  await app.page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
  await expect(app.page.locator('html')).toHaveAttribute('lang', 'en')
})

// CodeMirror only renders the viewport. Copy through a private DataTransfer so tests
// can assert the entire page without reading or changing the system clipboard.
async function selectedSource(editor: Locator): Promise<string> {
  return editor.evaluate((element) => {
    const clipboardData = new DataTransfer()
    element.dispatchEvent(
      new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true })
    )
    return clipboardData.getData('text/plain').replace(/\r\n/g, '\n')
  })
}
async function pageSource(editor: Locator): Promise<string> {
  await editor.press('ControlOrMeta+a')
  return selectedSource(editor)
}
function visibleSource(editor: Locator): Promise<string> {
  return editor
    .locator('.cm-line')
    .evaluateAll((lines) => lines.map((line) => line.textContent).join('\n'))
}
async function fillSource(editor: Locator, text: string): Promise<void> {
  await editor.press('ControlOrMeta+a')
  await editor.page().keyboard.insertText(text)
}

async function startFixtureExport(page: Page, projectId: string, sessionId: string): Promise<void> {
  await page.evaluate(
    async (identity) => {
      // restartWithSessionFixture writes the journal before the startup catalog is rebuilt.
      // Hydrate this Session just as opening it in the workspace would before exporting.
      const session = await window.api.sessions.loadOne(identity)
      if (session?.id !== identity.sessionId) throw new Error('Missing export fixture')
      void window.api.sessions.exportPackage(identity)
    },
    { projectId, sessionId }
  )
}

async function expectAlertSurface(
  page: Page,
  notice: Locator,
  level: 'warning' | 'error'
): Promise<void> {
  const root = page.locator('html')
  await expect(notice).toHaveAttribute('data-alert-level', level)
  await expect(notice).toHaveAttribute('data-alert-variant', 'card')
  const hue = level === 'warning' ? 78 : 15
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme })
    if (colorScheme === 'dark') await expect(root).toHaveClass(/\bdark\b/)
    else await expect(root).not.toHaveClass(/\bdark\b/)
    await expect(notice).toHaveCSS(
      'background-color',
      `oklch(${colorScheme === 'dark' ? '0.3 0.036' : '0.945 0.023'} ${hue})`
    )
  }
}

test('preserves transfer outcomes while showing pending temporary cleanup', async ({
  app
}, testInfo) => {
  const page = await app.completeOnboarding()
  for (const { kind, state } of [
    { kind: 'export', state: 'succeeded' },
    { kind: 'import', state: 'succeeded' },
    { kind: 'import', state: 'failed' },
    { kind: 'import', state: 'cancelled' }
  ] as const) {
    const status =
      state === 'succeeded'
        ? kind === 'export'
          ? 'Session package exported'
          : 'Session imported'
        : state === 'failed'
          ? 'Package operation failed'
          : 'Package operation cancelled'
    const operation = {
      id: `cleanup-${kind}-${state}`,
      kind,
      state,
      progress: { phase: kind === 'export' ? ('saving' as const) : ('importing' as const) },
      cleanupPending: true,
      result:
        state !== 'succeeded'
          ? undefined
          : kind === 'export'
            ? { filePath: '/tmp/research.science' }
            : { imported: { projectId: 'p', sessionId: 's' } }
    }
    const dialog = page.getByRole('dialog', {
      name: kind === 'export' ? 'Export Session package' : 'Import Session package',
      exact: true
    })
    await expect(async () => {
      await app.emitSessionPackageProgress({ ...operation, state: 'running' })
      await expect(dialog).toBeVisible({ timeout: 1000 })
    }).toPass({ timeout: 10000 })
    await app.emitSessionPackageProgress(operation)
    await expect(dialog.getByText(status, { exact: true })).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Retry cleanup', exact: true })).toBeVisible()
    if (state === 'succeeded')
      await expect(
        dialog.getByRole('button', {
          name: kind === 'export' ? 'Show in folder' : 'Open imported Session',
          exact: true
        })
      ).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath(`${kind}-${state}-cleanup-pending.png`) })
    await app.emitSessionPackageProgress({
      ...operation,
      state: 'running',
      progress: { phase: 'cleaning' }
    })
    await expect(dialog.getByRole('progressbar')).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath(`${kind}-${state}-cleanup-running.png`) })
    await app.emitSessionPackageProgress({ ...operation, cleanupPending: false })
    await expect(dialog.getByRole('button', { name: 'Retry cleanup', exact: true })).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(dialog).toHaveCount(0)
  }
})

test('distinguishes package checks from confirmed import progress without a measurable total', async ({
  app
}, testInfo) => {
  const page = await app.completeOnboarding()
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const operation = {
    id: 'import-progress-fixture',
    kind: 'import' as const,
    state: 'running' as const,
    ioBytesPerSecond: 12 * 1024 ** 2,
    transferBytesPerSecond: 16 * 1024 ** 2
  }
  const dialog = page.getByRole('dialog', { name: 'Import Session package', exact: true })
  const meter = dialog.getByRole('progressbar')
  // Startup may still be mounting the event subscriber. Acknowledge the idempotent fixture
  // before testing its presentation; production operations also have an owner snapshot.
  await expect(async () => {
    await app.emitSessionPackageProgress({ ...operation, progress: { phase: 'validating' } })
    await expect(dialog.getByText('Validating package…', { exact: true })).toBeVisible({
      timeout: 1000
    })
  }).toPass({ timeout: 10000 })
  await expect(dialog.getByRole('status')).toHaveText('Checking Session package…')
  await expect(
    dialog.getByText('Disk activity: 12.0 MiB/s', { exact: true }).filter({ visible: true })
  ).toBeVisible()
  await expect(meter).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('import-validating.png') })
  await dialog.getByRole('button', { name: 'Run in background' }).click()
  const background = page.getByRole('group', { name: 'Package progress', exact: true })
  await expect(background.getByRole('status')).toHaveText('Checking Session package…')
  await expect(background.getByRole('progressbar')).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('import-background.png') })
  await background.getByRole('button', { name: 'View progress' }).click()
  await app.emitSessionPackageProgress({
    ...operation,
    progress: { phase: 'importing', completedBytes: 40, totalBytes: 100 }
  })
  await expect(dialog.getByText('40%', { exact: true })).toBeVisible()
  await app.emitSessionPackageProgress({ ...operation, progress: { phase: 'importing' } })
  await expect(dialog.getByText('40%', { exact: true })).toHaveCount(0)
  // A screen-reader-only progress element is not a visual progress bar.
  await expect.poll(async () => (await meter.boundingBox())?.height ?? 0).toBeGreaterThan(3)
  await expect(meter).not.toHaveAttribute('aria-valuenow')
  await expect(meter).not.toHaveAttribute('value')
  const segment = meter.locator('[aria-hidden="true"]')
  await expect(segment).toHaveCSS('animation-name', 'install-progress-indeterminate')
  const initialTransform = await segment.evaluate((element) => getComputedStyle(element).transform)
  await expect
    .poll(() => segment.evaluate((element) => getComputedStyle(element).transform))
    .not.toBe(initialTransform)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(meter.locator('[aria-hidden="true"]')).toHaveCSS('animation-name', 'none')
  await page.screenshot({ path: testInfo.outputPath('import-reduced-motion.png') })
  await app.emitSessionPackageProgress({ ...operation, progress: { phase: 'confirming' } })
  await expect(dialog.getByText('Waiting for you', { exact: true })).toHaveCount(0)
  await expect(meter).toHaveCount(0)
})

test('shows redacted sensitive-content evidence after a failed export', async ({
  app
}, testInfo) => {
  const page = await app.completeOnboarding()
  const dialog = page.getByRole('dialog', { name: 'Export Session package', exact: true })
  const failedExport = {
    id: 'sensitive-evidence-fixture',
    kind: 'export' as const,
    state: 'failed' as const,
    error: 'Sensitive content detected at objects/result.json @42.',
    progress: { phase: 'validating' as const },
    sensitiveContent: [
      {
        location: 'objects/result.json @42',
        offset: 42,
        rule: 'assignment' as const,
        matchLength: 24,
        label: 'apiKey',
        leftBoundary: 'whitespace' as const,
        rightBoundary: 'punctuation' as const,
        context: 'apiKey=[redacted]',
        valueLength: 24,
        valueHash: 'a'.repeat(64),
        sourceStorageKey: 'objects/result.json'
      }
    ]
  }
  await expect(async () => {
    await app.emitSessionPackageProgress({
      ...failedExport,
      state: 'running',
      error: undefined,
      sensitiveContent: undefined
    })
    await expect(dialog).toBeVisible({ timeout: 1000 })
  }).toPass({ timeout: 10000 })
  await app.emitSessionPackageProgress(failedExport)
  await expect(
    dialog.getByText('Sensitive content detected at objects/result.json @42.')
  ).toBeVisible()
  await expect(dialog.getByText('Details', { exact: true })).toHaveCount(0)
  await expect(dialog.getByText('Sensitive-content evidence', { exact: true })).toBeVisible()
  await dialog.getByText('Sensitive-content evidence', { exact: true }).click()
  await expect(dialog.locator('pre')).toContainText('[redacted]')
  await testInfo.attach('sensitive-content-evidence', {
    body: await page.screenshot({ path: testInfo.outputPath('sensitive-content-evidence.png') }),
    contentType: 'image/png'
  })
})

test('reviews a pending MCP export in Desktop and publishes the exact candidate', async ({
  app
}, testInfo) => {
  const page = await app.completeOnboarding()
  await createProjectViaUi(page, 'Sensitive export fixture')
  const projectId = await page.evaluate(
    async () =>
      (await window.api.projects.list()).find(
        (project) => project.name === 'Sensitive export fixture'
      )!.id
  )
  const sessionId = 'mcp-sensitive-export'
  const workspace = await app.restartWithSessionFixture({
    id: sessionId,
    projectId,
    title: 'Sensitive export fixture',
    cwd: '',
    status: 'idle',
    messages: [
      {
        id: 'fixture-message',
        role: 'user',
        content: 'Authorization: Bearer synthetic-private-value',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      }
    ],
    createdAt: 1,
    updatedAt: 2
  })
  const nativeDialogs = await app.observeSensitiveExportDialog()
  const destinationPath = testInfo.outputPath('reviewed.science')
  // The fixture puts the profile beside its native-save destination.
  const profile = join(dirname(await app.configureSessionPackageDialogs()), 'storage')
  const client = new Client({ name: 'sensitive-export-e2e', version: '1' })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        resolve('packages/open-science/cli.mjs'),
        'mcp',
        '--group',
        'core',
        '--profile',
        profile
      ],
      stderr: 'pipe'
    })
  )
  try {
    const attempt = await client.callTool({
      name: 'export_session',
      arguments: { projectId, sessionId, destinationPath }
    })
    const { error } = attempt.structuredContent as { error: { operationId: string } }
    expect(attempt.isError).toBe(true)
    expect(error).toMatchObject({
      code: 'package_sensitive_content',
      completionStatus: 'pending',
      requiresUser: true
    })
    await expect(stat(destinationPath)).rejects.toMatchObject({ code: 'ENOENT' })
    const operation = workspace.getByRole('dialog', { name: 'Export Session package', exact: true })
    await expect(operation.getByText(destinationPath, { exact: true })).toBeVisible()
    await operation.getByText('Sensitive-content evidence', { exact: true }).click()
    await expect(operation.locator('pre')).toContainText('[redacted]')
    await expect(operation.locator('pre')).not.toContainText('synthetic-private-value')
    const publish = operation.getByRole('button', { name: 'Export anyway', exact: true })
    await expect(publish).toBeDisabled()
    await operation.getByRole('checkbox').check()
    await publish.click()
    await expect
      .poll(async () => {
        const response = await client.callTool({
          name: 'get_package_operation',
          arguments: { operationId: error.operationId }
        })
        return (response.structuredContent as { result?: unknown } | undefined)?.result
      })
      .toMatchObject({
        operationId: error.operationId,
        completionStatus: 'completed',
        delivery: { status: 'verified', file: { path: destinationPath } }
      })
    const sha256 = createHash('sha256')
      .update(await readFile(destinationPath))
      .digest('hex')
    expect(await nativeDialogs.jsonValue()).toEqual([
      expect.objectContaining({
        cancelId: 0,
        defaultId: 0,
        detail: expect.stringContaining(sha256)
      })
    ])
  } finally {
    await client.close()
    await nativeDialogs.dispose()
  }
})

test('presents waiting, measurable work and cleanup through native progress events', async ({
  app
}, testInfo) => {
  const page = await app.completeOnboarding()
  const operation = { id: 'progress-fixture', kind: 'export' as const, state: 'running' as const }
  const dialog = page.getByRole('dialog', { name: 'Export Session package', exact: true })
  await expect(async () => {
    await app.emitSessionPackageProgress({
      ...operation,
      progress: {
        phase: 'copying',
        completedBytes: 300 * 1024 ** 2,
        totalBytes: 800 * 1024 ** 2,
        completedFiles: 12,
        totalFiles: 36,
        currentFile: 'results/microscopy-analysis.csv'
      }
    })
    await expect(dialog.getByText('37%', { exact: true })).toBeVisible({ timeout: 1000 })
  }).toPass({ timeout: 10000 })
  await page.screenshot({
    path: testInfo.outputPath('transfer-working-fixture.png'),
    animations: 'disabled'
  })
  await dialog.getByText('Transfer details', { exact: true }).click()
  await expect(dialog.getByText('results/microscopy-analysis.csv', { exact: true })).toBeVisible()
  await page.screenshot({
    path: testInfo.outputPath('transfer-details.png'),
    animations: 'disabled'
  })
  await dialog.getByText('Transfer details', { exact: true }).click()
  await dialog.getByRole('button', { name: 'Run in background' }).click()
  const compactProgress = page.getByRole('button', {
    name: 'Export Session package: Copying files… View progress',
    exact: true
  })
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('group', { name: 'Package progress', exact: true })).toHaveCount(0)
  await expect(compactProgress).toBeVisible()
  await page.screenshot({
    path: testInfo.outputPath('transfer-background-fixture.png'),
    animations: 'disabled'
  })
  await compactProgress.click()
  await expect(dialog.getByText('37%', { exact: true })).toBeVisible()
  await app.emitSessionPackageProgress({ ...operation, progress: { phase: 'compressing' } })
  await expect(dialog.getByRole('progressbar')).not.toHaveAttribute('value')
  await page.screenshot({
    path: testInfo.outputPath('transfer-indeterminate-fixture.png'),
    animations: 'disabled'
  })
  await app.emitSessionPackageProgress({ ...operation, progress: { phase: 'choosing-location' } })
  await expect(dialog.getByText('Waiting for you', { exact: true })).toHaveCount(0)
  await expect(dialog.getByRole('progressbar')).toHaveCount(0)
  await page.screenshot({
    path: testInfo.outputPath('transfer-waiting-fixture.png'),
    animations: 'disabled'
  })
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  await page.setViewportSize({ width: 375, height: 800 })
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeInViewport()
  await page.screenshot({
    path: testInfo.outputPath('transfer-waiting-narrow-fixture.png'),
    animations: 'disabled'
  })
  await page.setViewportSize(viewport)
  await app.emitSessionPackageProgress({
    ...operation,
    state: 'cancelling',
    progress: { phase: 'copying', completedBytes: 300 * 1024 ** 2, totalBytes: 800 * 1024 ** 2 }
  })
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled()
  await expect(dialog.getByRole('progressbar')).toHaveCount(0)
  await page.screenshot({
    path: testInfo.outputPath('transfer-cleanup-fixture.png'),
    animations: 'disabled'
  })
  await app.emitSessionPackageProgress({
    ...operation,
    state: 'cancelled',
    progress: { phase: 'copying' }
  })
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
})

const fixturePrompt = 'Summarize the deterministic fixture.'

async function openUploadExport(page: Page, menuScreenshot?: string): Promise<Locator> {
  await submitPromptViaUi(page, fixturePrompt)
  // Session preparation on Windows is not a response-latency benchmark.
  await expect(
    page.getByText(`Deterministic reply: ${fixturePrompt}`, { exact: true })
  ).toBeVisible({
    timeout: 60_000
  })
  await expect
    .poll(() =>
      page.evaluate(async () => (await window.api.acp.getState()).promptInFlightSessionIds)
    )
    .toEqual([])
  await page.getByRole('button', { name: `Open actions for ${fixturePrompt}` }).click()
  await page.getByRole('menuitem', { name: 'Export', exact: true }).press('ArrowRight')
  const exportPackage = page.getByRole('menuitem', { name: 'Export Session package', exact: true })
  await expect(exportPackage).toBeEnabled()
  if (menuScreenshot) await page.screenshot({ path: menuScreenshot })
  await exportPackage.click()
  return page.getByRole('dialog', { name: 'Export Session package', exact: true })
}

test('preserves Unicode filenames when exporting uploads and pasting the package', async ({
  app
}, testInfo) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  const archive = await app.configureSessionPackageDialogs()
  await createProjectViaUi(page, '门诊随访')
  const names = ['转介明细.csv', '南区小结.csv']
  await page.locator('input[type="file"][multiple]').setInputFiles(
    names.map((name, index) => ({
      name,
      mimeType: 'text/csv',
      buffer: Buffer.from(`sample,value\nA,${index}\n`)
    }))
  )
  for (const name of names)
    await expect(page.getByRole('button', { name: `Remove attachment ${name}` })).toBeVisible()
  const exporting = await openUploadExport(page)
  await exporting.getByRole('radio', { name: 'Full export', exact: true }).check()
  await exporting.getByRole('button', { name: 'Customize contents' }).click()
  await expect(exporting.getByRole('checkbox')).toHaveCount(2)
  await exporting.screenshot({ path: testInfo.outputPath('unicode-export.png') })
  for (const name of names)
    await expect(exporting.getByRole('checkbox', { name, exact: true })).toBeChecked()
  await exporting.getByRole('button', { name: 'Choose save location…' }).click()
  await expect(exporting.getByText('Session package exported', { exact: true })).toBeVisible()
  await exporting.getByRole('button', { name: 'Close', exact: true }).click()
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await page.getByRole('textbox', { name: 'Ask anything' }).evaluate(
    (editor, base64) => {
      const clipboardData = new DataTransfer()
      clipboardData.items.add(
        new File(
          [Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))],
          'QA1216-全量验收.science'
        )
      )
      editor.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })
      )
    },
    (await readFile(archive)).toString('base64')
  )
  const importing = page.getByRole('dialog', { name: 'Import Session package', exact: true })
  const confirm = importing.getByRole('button', { name: 'Import', exact: true })
  await expect(confirm).toBeVisible()
  await importing.screenshot({ path: testInfo.outputPath('unicode-import.png') })
  await expect(importing.getByText('QA1216-全量验收.science', { exact: true })).toBeVisible()
  await confirm.click()
  await expect(
    importing.getByRole('button', { name: 'Open imported Session', exact: true })
  ).toBeVisible()
  const uploaded = await page.evaluate(async () => {
    const imported = (await window.api.sessions.loadAll()).sessions.find(
      (session) => session.packageOrigin
    )!
    const session = await window.api.sessions.loadOne({
      projectId: imported.projectId,
      sessionId: imported.id
    })
    return session?.messages.flatMap((message) => message.uploads?.map((file) => file.name) ?? [])
  })
  expect(uploaded?.sort()).toEqual(names.sort())
})

test('shows a recoverable disk-capacity error before copying an import', async ({
  app
}, testInfo) => {
  const page = await app.completeOnboarding()
  const archive = await app.configureSessionPackageDialogs({ availableBytes: 0 })
  await writeFile(
    archive,
    await readFile(
      resolve('src/main/session-package/fixtures/session-package-v0.31.1-minimal.science')
    )
  )
  await createProjectViaUi(page, 'Capacity test')
  await page.getByRole('button', { name: 'Capacity test', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Import Session package…', exact: true }).click()
  const operation = page.getByRole('dialog', { name: 'Import Session package', exact: true })
  await expect(operation.getByText(/Not enough disk space at/)).toBeVisible()
  await expect(operation.getByRole('button', { name: 'Try again', exact: true })).toBeEnabled()
  await page.screenshot({ path: testInfo.outputPath('session-package-capacity-error.png') })
  await operation.getByRole('button', { name: 'Close', exact: true }).click()
})

test('exports a Session package and opens the imported Session with inline actions and optional replay', async ({
  app
}, testInfo) => {
  // This journey validates the archive several times and performs two persistence restarts.
  test.setTimeout(240_000)
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  page.on('console', (message) => {
    if (message.type() === 'warning' || message.type() === 'error') console.log(message.text())
  })
  const archive = await app.configureSessionPackageDialogs()
  await page.evaluate(() => window.api.projects.create({ name: 'Portable research' }))
  await page.reload()
  await page
    .getByRole('region', { name: 'Projects', exact: true })
    .getByRole('button', { name: 'Portable research', exact: true })
    .click()
  await page.locator('input[type="file"][multiple]').setInputFiles([
    {
      name: 'research-notes.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from('# Research notes\nA portable summary.\n')
    },
    {
      name: 'raw-results.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('sample,value\n' + 'A,1\n'.repeat(300_000))
    }
  ])
  await expect(
    page.getByRole('button', { name: 'Remove attachment raw-results.csv' })
  ).toBeVisible()
  const prompt = fixturePrompt
  const operation = await openUploadExport(page, testInfo.outputPath('session-package-export.png'))
  await expect(operation.getByRole('button', { name: 'Choose save location…' })).toBeVisible()
  await expect(operation.getByRole('spinbutton')).toHaveCount(0)
  await expect(operation.getByRole('checkbox')).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('session-package-default.png') })
  await operation.getByRole('button', { name: 'About the size estimate' }).focus()
  await expect(page.getByRole('tooltip')).toContainText(
    'Uncompressed upper estimate. The final package may be smaller.'
  )
  await page.screenshot({ path: testInfo.outputPath('session-package-estimate-help.png') })
  await page.keyboard.press('Escape')
  await expect(operation).toBeVisible()
  await operation.getByRole('button', { name: 'Customize contents' }).click()
  const transferSettings = operation.getByRole('region', { name: 'Transfer settings' })
  const speed = transferSettings.getByRole('combobox', { name: 'Disk activity limit', exact: true })
  await expect(speed).toBeVisible()
  await speed.click()
  await page.getByRole('option', { name: '128.0 MiB/s', exact: true }).click()
  await expect(speed).toHaveText('128.0 MiB/s')
  await page.screenshot({ path: testInfo.outputPath('session-package-transfer-settings.png') })
  await speed.click()
  await page.getByRole('option', { name: '1.0 GiB/s', exact: true }).click()
  await expect(speed).toHaveText('1.0 GiB/s')
  await operation.getByRole('button', { name: 'Customize contents' }).click()
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  for (const width of [320, 375, 414, 768]) {
    await page.setViewportSize({ width, height: 800 })
    await expect(operation.getByRole('button', { name: 'Choose save location…' })).toBeInViewport()
    expect(await operation.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true
    )
  }
  await page.screenshot({ path: testInfo.outputPath('session-package-default-narrow.png') })
  await page.setViewportSize(viewport)
  await operation.getByRole('radio', { name: 'Full export', exact: true }).check()
  await operation.getByRole('button', { name: 'Customize contents' }).click()
  await expect(operation.getByText('raw-results.csv', { exact: true })).toBeVisible()
  await expect(page.getByText('Conversation storage needs attention', { exact: true })).toHaveCount(
    0
  )
  await expect(operation.getByRole('spinbutton')).not.toBeVisible()
  await operation.getByRole('button', { name: 'File filters', exact: true }).click()
  await expect(
    operation.getByText(
      'Optional files are sorted by size, largest first. Files larger than 32.0 GiB cannot be included.',
      { exact: true }
    )
  ).toBeVisible()
  await operation.getByRole('spinbutton').fill('1')
  await operation.getByRole('button', { name: 'Exclude large files' }).click()
  await expect(operation.getByText(/Optional files: 1 \/ 2 selected/)).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('session-package-selection.png') })
  for (const width of [320, 375, 414, 768]) {
    await page.setViewportSize({ width, height: 800 })
    await expect(operation.getByRole('button', { name: 'Choose save location…' })).toBeInViewport()
    expect(await operation.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true
    )
  }
  await page.screenshot({ path: testInfo.outputPath('session-package-selection-narrow.png') })
  await page.setViewportSize(viewport)
  await operation.getByRole('button', { name: 'Hide progress' }).click()
  await expect(page.getByRole('group', { name: 'Package progress', exact: true })).toBeVisible()
  await expect(
    page.getByTestId('conversation-header').getByRole('button', { name: 'Export Session package' })
  ).toHaveCount(0)
  await expect(page.getByTestId('composer-card-backdrop')).toBeHidden()
  await expect(page.getByRole('textbox', { name: 'Ask anything' })).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('session-package-background.png') })
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await submitPromptViaUi(page, 'Continue another Session during export.')
  // The installed fake Agent returns its configured fixed response for every Session.
  await expect(page.getByText(`Deterministic reply: ${prompt}`, { exact: true })).toBeVisible({
    timeout: 60_000
  })
  await expect(page.getByRole('button', { name: 'Cancel run', exact: true })).toHaveCount(0)
  await page
    .getByRole('navigation', { name: 'Sessions' })
    .getByRole('button', { name: new RegExp(`Session status:.*${prompt}`) })
    .click()
  await page
    .getByRole('group', { name: 'Package progress', exact: true })
    .getByRole('button', { name: /Continue setup$/ })
    .click()
  await expect(operation.getByText(/Optional files: 1 \/ 2 selected/)).toBeVisible()
  await operation.getByRole('button', { name: 'Customize contents' }).click()
  await operation.getByRole('button', { name: 'File filters', exact: true }).click()
  await expect(operation.getByRole('spinbutton')).toHaveValue('1')
  await operation.getByRole('button', { name: 'Choose save location…' }).click()
  await expect(operation.getByText('Session package exported', { exact: true })).toBeVisible({
    timeout: 60_000
  })
  await page.screenshot({ path: testInfo.outputPath('session-package-progress.png') })
  await expect(operation.getByRole('button', { name: 'Show in folder', exact: true })).toBeVisible()
  await operation.getByRole('button', { name: 'Close', exact: true }).click()
  expect((await stat(archive)).size).toBeGreaterThan(0)
  await testInfo.attach('selected-session-package', {
    path: archive,
    contentType: 'application/gzip'
  })
  await page.getByRole('button', { name: 'All projects', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Projects', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'More actions', exact: true })).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('session-package-home.png') })
  await page
    .getByRole('region', { name: 'Projects', exact: true })
    .getByRole('button', { name: 'Portable research', exact: true })
    .click()
  await page.getByRole('button', { name: 'Portable research', exact: true }).click()
  await page.screenshot({ path: testInfo.outputPath('session-package-project-menu.png') })
  await page.getByRole('menuitem', { name: 'Import Session package…', exact: true }).click()
  await expect(page.getByLabel('Destination project')).toHaveCount(0)
  const importing = page.getByRole('dialog', { name: 'Import Session package', exact: true })
  await expect(importing.getByRole('button', { name: 'Import', exact: true })).toBeVisible({
    timeout: 60_000
  })
  await page.screenshot({ path: testInfo.outputPath('session-package-import-progress.png') })
  await importing.getByRole('button', { name: 'Hide progress' }).click()
  await expect(importing).not.toBeVisible()
  const backgroundImport = page.getByRole('group', { name: 'Package progress', exact: true })
  await expect(backgroundImport.getByText('Waiting for import confirmation…')).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('session-package-import-background.png') })
  await backgroundImport.getByRole('button', { name: 'View progress' }).click()
  await importing.getByRole('button', { name: 'Import', exact: true }).click()
  await expect(importing.getByRole('status').filter({ hasText: /^Session imported$/ })).toBeVisible(
    {
      timeout: 60_000
    }
  )
  await expect(
    page.getByTestId('conversation-composer-dock').getByRole('button', { name: 'Fork to continue' })
  ).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('session-package-import-completed.png') })
  await importing.getByRole('button', { name: 'Open imported Session', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Session package guide' })).toHaveCount(0)
  await expect(page.locator('#left-panel')).toHaveJSProperty('clientWidth', 0)
  const previewPanel = page.locator('#right-panel-resizable')
  await expect(previewPanel).toHaveJSProperty('clientWidth', 0)
  const available = await page.locator('#main-content').evaluate((el) => el.clientWidth)
  await page
    .getByRole('region', { name: 'Imported research history', exact: true })
    .getByRole('button', { name: 'View replay', exact: true })
    .click()
  await expect(
    page.getByTestId('replay-panel').getByRole('button', { name: 'Play replay', exact: true })
  ).toBeVisible()
  await expect(previewPanel).toHaveJSProperty('clientWidth', Math.round(available * 0.4))
  const replay = page.getByTestId('replay-panel')
  const imported = page.getByRole('region', { name: 'Imported research history', exact: true })
  await expect(imported).toBeVisible()
  await expect(imported.getByText(/^Imported on /)).toHaveCount(0)
  await expect(imported.getByText('Package source', { exact: true })).toHaveCount(0)
  const origins = await page.evaluate(async () =>
    (await window.api.sessions.loadAll()).sessions
      .filter((session) => session.packageOrigin)
      .map((session) => session.packageOrigin)
  )
  expect(origins).toEqual([
    expect.objectContaining({
      excludedFiles: expect.arrayContaining([
        expect.objectContaining({ filename: 'raw-results.csv' })
      ])
    })
  ])
  await expect(imported.getByText(origins[0]!.sourceProjectId, { exact: true })).toHaveCount(0)
  await expect(imported.getByText(origins[0]!.sourceSessionId, { exact: true })).toHaveCount(0)
  await imported.getByText('Not included in this package', { exact: true }).click()
  await expect(imported.getByText('raw-results.csv', { exact: true })).toBeVisible()
  await replay.getByRole('slider', { name: 'Replay progress', exact: true }).focus()
  await page.keyboard.press('End')
  await expect(
    page
      .getByRole('region', { name: 'Conversation', exact: true })
      .getByText(`Deterministic reply: ${prompt}`, { exact: true })
  ).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Ask anything' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Expand sidebar panel' }).click()
  const sessionRow = page
    .getByRole('navigation', { name: 'Sessions', includeHidden: true })
    .locator('[data-session-id]')
    .filter({ hasText: prompt })
    .filter({ has: page.getByRole('img', { name: 'Read-only', exact: true, includeHidden: true }) })
  const readOnlyBadge = sessionRow.getByRole('img', {
    name: 'Read-only',
    exact: true,
    includeHidden: true
  })
  const sessionMenu = sessionRow.getByRole('button', { name: `Open actions for ${prompt}` })
  await imported.hover()
  await expect(readOnlyBadge).toHaveCSS('opacity', '1')
  await page
    .getByRole('navigation', { name: 'Sessions' })
    .screenshot({ path: testInfo.outputPath('session-package-sidebar.png') })
  await sessionRow.hover()
  await expect(readOnlyBadge).toHaveCSS('opacity', '0')
  await expect(sessionMenu).toHaveCSS('opacity', '1')
  await page
    .getByRole('navigation', { name: 'Sessions' })
    .screenshot({ path: testInfo.outputPath('session-package-sidebar-hover.png') })
  await sessionMenu.click()
  await expect(page.getByRole('menu', { name: `Open actions for ${prompt}` })).toBeVisible()
  await expect(readOnlyBadge).toHaveCSS('opacity', '0')
  await page.keyboard.press('Escape')
  await imported.getByText('Not included in this package', { exact: true }).click()
  await expect(readOnlyBadge).toHaveCSS('opacity', '1')
  await sessionRow.locator('[data-slot="session-open-button"]').focus()
  await page.keyboard.press('Tab')
  await expect(sessionMenu).toBeFocused()
  await expect(readOnlyBadge).toHaveCSS('opacity', '0')
  await expect(sessionMenu).toHaveCSS('opacity', '1')
  await imported.getByText('Not included in this package', { exact: true }).click()
  await expect(readOnlyBadge).toHaveCSS('opacity', '1')
  await page.screenshot({ path: testInfo.outputPath('session-package-imported.png') })
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await submitPromptViaUi(page, 'Continue in an ordinary Session.')
  await expect(
    page
      .getByRole('region', { name: 'Conversation', exact: true })
      .getByText(`Deterministic reply: ${prompt}`, { exact: true })
  ).toBeVisible()
  await expect(page.getByRole('button', { name: 'Stop generating' })).toHaveCount(0)
  await expect(page.getByText('Conversation storage needs attention', { exact: true })).toHaveCount(
    0
  )
  await app.restart()
  await expect(
    app.page
      .getByRole('region', { name: 'Projects', exact: true })
      .getByRole('button', { name: 'Portable research', exact: true })
  ).toHaveCount(1)
  await app.page
    .getByRole('region', { name: 'Projects', exact: true })
    .getByRole('button', { name: 'Portable research', exact: true })
    .first()
    .click()
  await app.page
    .getByRole('navigation', { name: 'Sessions' })
    .locator('[data-session-id]')
    .filter({
      has: app.page.getByRole('img', { name: 'Read-only', exact: true, includeHidden: true })
    })
    .getByRole('button', { name: new RegExp(`Session status:.*${prompt}`) })
    .click()
  await clickImportedGuideAction(app.page, 'View replay')
  await expect(app.page.getByTestId('replay-panel')).toBeVisible()
  await expect(
    app.page
      .getByRole('region', { name: 'Conversation', exact: true })
      .getByText(`Deterministic reply: ${prompt}`, { exact: true })
  ).toBeVisible()
  const identity = await app.page.evaluate(async () => {
    const session = (await window.api.sessions.loadAll()).sessions.find(
      (entry) => entry.packageOrigin
    )!
    return {
      projectId: session.projectId,
      sessionId: session.id,
      importId: session.packageOrigin!.importId
    }
  })
  await app.page
    .getByRole('navigation', { name: 'Sessions' })
    .locator(`[data-session-id="${identity.sessionId}"]`)
    .getByRole('button', { name: `Open actions for ${prompt}` })
    .click()
  await app.page.getByRole('menuitem', { name: 'Delete', exact: true }).click()
  const deleting = app.page.getByRole('alertdialog', { name: 'Delete Session?' })
  await expect(deleting.getByText(/the next time Open-Science starts/)).toBeVisible()
  await app.page.screenshot({ path: testInfo.outputPath('session-package-delete.png') })
  await deleting.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(deleting).toHaveCount(0)
  const cleanupJournal = join(
    dirname(archive),
    'storage',
    'session-package-cleanup',
    `${identity.importId}.json`
  )
  expect(JSON.parse(await readFile(cleanupJournal, 'utf8'))).toMatchObject(identity)
  await app.restart()
  expect(
    await app.page.evaluate(
      async (id) => (await window.api.sessions.loadAll()).sessions.some((entry) => entry.id === id),
      identity.sessionId
    )
  ).toBe(false)
  await expect(
    app.page
      .getByRole('region', { name: 'Projects', exact: true })
      .getByRole('button', { name: 'Portable research', exact: true })
  ).toBeVisible()
  // Other live research in this fixture has Notebook/sidecar evidence. Conservatively retain
  // this entire package rather than treating the SQLite catalog as a complete reference index.
  const retainedIntent = await readFile(cleanupJournal, 'utf8')
  await testInfo.attach('retained-package-cleanup', {
    body: retainedIntent,
    contentType: 'application/json'
  })
  expect(JSON.parse(retainedIntent).retentionReason).toContain('External references')
  expect((await stat(archive)).size).toBeGreaterThan(0)
})

async function scrollToRowEnd(page: Page, start: Locator, end: Locator): Promise<void> {
  await expect(start).toBeInViewport({ ratio: 0.99 })
  await expect(end).not.toBeInViewport({ ratio: 0.99 })
  await start.hover()
  await page.mouse.wheel(0, 500)
  await expect(end).toBeInViewport({ ratio: 0.99 })
}

test('previews imported resource ZIPs in the File Tab and read-only export dialog', async ({
  app
}, testInfo) => {
  const page = await app.completeOnboarding()
  await createProjectViaUi(page, 'Archive previews')
  const findProject = (): Promise<Project | undefined> =>
    page.evaluate(async () =>
      (await window.api.projects.list()).find(({ name }) => name === 'Archive previews')
    )
  await expect.poll(findProject).toBeDefined()
  const project = (await findProject())!
  const archive = await app.configureSessionPackageDialogs()
  const directory = testInfo.outputPath('source-package')
  const manifest = await readPackageArchive(
    'src/main/session-package/fixtures/session-package-v0.31.1-minimal.science',
    directory
  )
  const attachment = join(directory, 'attachment')
  await mkdir(attachment)
  const zip = (entries: Record<string, string>): Uint8Array =>
    buildDeterministicSpecialistZip(
      Object.fromEntries(Object.entries(entries).map(([path, value]) => [path, Buffer.from(value)]))
    )
  // Sort the hovered filename directly below notes.txt so its tooltip cannot block the next click.
  const longName = 'systematic-review-and-citations-2026-12-02.md'
  const skill =
    '---\nname: example-method\ndescription: Example method\n---\n# Evidence extraction\n\nRecord page numbers for each finding.'
  const files: PackageAttachmentIndex['files'] = []
  for (const [name, bytes, mimeType] of [
    ['introduction.md', Buffer.from('[Open extraction skill](./method.zip)'), 'text/markdown'],
    ['ordinary.zip', zip({ 'misc.txt': 'no resource manifest' }), 'application/zip'],
    [
      'method.zip',
      zip({
        'skill.md': skill,
        'references/notes.txt': 'Supplemental method.',
        ['references/' + longName]: '# Clinical evidence'
      }),
      'application/zip'
    ],
    [
      'connector.zip',
      zip({ 'connector.json': JSON.stringify({ mcpServers: { index: { command: 'node' } } }) }),
      'application/zip'
    ],
    [
      'specialist.zip',
      zip({
        'manifest.json': JSON.stringify({
          schema_version: 1,
          id: 'example-reviewer',
          version: '1.0.0',
          exported_with_app_version: '1.0.0'
        }),
        'specialist.json': JSON.stringify({
          name: 'example-reviewer',
          description: 'Example reviewer',
          system_prompt: 'Review all sources.',
          skill_ids: ['example-method'],
          connector_ids: []
        }),
        'skills/example-method/SKILL.md': skill
      }),
      'application/zip'
    ]
  ] as const) {
    await writeFile(join(attachment, name), bytes)
    files.push({
      id: 'att_' + files.length,
      name,
      originalName: name,
      categoryId: name === 'method.zip' ? 'cat_methods' : null,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      mimeType,
      addedAt: '2026-01-01T00:00:00Z'
    })
  }
  await writeFile(
    join(attachment, 'attachment.json'),
    JSON.stringify({
      projectId: manifest.source.projectId,
      sessionId: manifest.source.sessionId,
      schemaVersion: 1,
      revision: 1,
      categories: [{ id: 'cat_methods', name: 'Methods', createdAt: '2026-01-01T00:00:00Z' }],
      files
    })
  )
  await writeFile(
    join(directory, 'manifest.json'),
    JSON.stringify({ ...manifest, requiredFeatures: ['attachment'] })
  )
  await writePackageArchive(directory, archive)
  await page.evaluate((projectId) => {
    void window.api.sessions.importPackage({ projectId })
  }, project.id)
  const importing = page.getByRole('dialog', { name: 'Import Session package', exact: true })
  await expect(importing.locator('code')).toHaveText('introduction.md')
  await importing.screenshot({ path: testInfo.outputPath('md-import-preview.png') })
  await importing.getByRole('button', { name: 'Import', exact: true }).click()
  await importing.getByRole('button', { name: 'Open imported Session', exact: true }).click()

  const panel = page.locator('#main-content')
  const guide = page.getByRole('region', { name: 'Session package guide', exact: true })
  await expect(guide).toBeVisible()
  const note = panel.getByRole('tab', { name: 'introduction.md', exact: true })
  const link = panel.getByRole('link', { name: 'Open extraction skill' })
  await link.click()
  const tab = panel.getByRole('tab', { name: 'method.zip', exact: true })
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  const preview = panel.getByTestId('preview-file-root')
  const header = preview.getByTestId('preview-card-header')
  await expect(header.getByText('Session package attachment', { exact: true })).toBeVisible()
  await expect(header.getByText('Skill', { exact: true })).toBeVisible()
  await expect(header.getByRole('status')).toHaveText('Extracted')
  await expect(preview.getByRole('heading', { name: 'Evidence extraction' })).toBeVisible()
  const metadata = preview.getByText('Metadata', { exact: true })
  await metadata.click()
  await expect(preview.getByText(/name: example-method/)).toBeVisible()
  await metadata.click()
  const toggle = preview.getByRole('button', { name: 'Files in archive' })
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  await page.setViewportSize({ width: 900, height: 800 })
  await expect(toggle).toHaveAttribute('aria-haspopup', 'dialog')
  const archiveDialog = page.getByRole('dialog', { name: 'Files in archive' })
  await toggle.press('Enter')
  await expect(archiveDialog).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(archiveDialog.locator(':focus')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(archiveDialog).toBeHidden()
  await expect(toggle).toBeFocused()
  await toggle.click()
  const references = archiveDialog.locator('summary', { hasText: 'references' })
  const notes = archiveDialog.getByRole('button', {
    name: 'notes.txt',
    exact: true,
    includeHidden: true
  })
  await expect(notes).toHaveCount(0)
  await references.press('Enter')
  const longFile = archiveDialog.getByRole('button', { name: longName, exact: true })
  await expect(longFile.getByTestId('file-name-ellipsis')).toBeVisible()
  await expect(longFile.getByTestId('file-name-extension')).toHaveText('.md')
  await longFile.hover()
  await expect(page.getByRole('tooltip')).toHaveText('references/' + longName)
  await notes.click()
  await expect(archiveDialog).toBeHidden()
  await expect(preview.getByText('Supplemental method.', { exact: true })).toBeVisible()
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  await header.getByRole('button', { name: 'Close preview of method.zip' }).click()
  await note.click()
  await link.click()
  await expect(header.getByRole('status')).toHaveText('Reused extracted files')
  await expect(preview.getByRole('heading', { name: 'Evidence extraction' })).toBeVisible()
  await scrollToRowEnd(
    page,
    header.getByText('Session package attachment', { exact: true }),
    header.getByRole('status')
  )
  await page.setViewportSize(viewport)
  await panel.screenshot({ path: testInfo.outputPath('attachment-skill-zip.png') })

  const filesGroup = guide.getByRole('button', { name: 'Files', exact: true })
  if ((await filesGroup.getAttribute('aria-expanded')) === 'false') await filesGroup.click()
  for (const [name, kind, entry] of [
    ['connector.zip', 'Connector', /mcpServers/],
    ['specialist.zip', 'Specialist', /Review all sources/]
  ] as const) {
    await guide.getByRole('button', { name, exact: true }).click()
    await expect(panel.getByRole('tab', { name, exact: true })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    await expect(header.getByText(kind, { exact: true })).toBeVisible()
    await expect(preview.getByText(entry).first()).toBeVisible()
    await panel.screenshot({
      path: testInfo.outputPath(`attachment-${kind.toLowerCase()}-zip.png`)
    })
  }

  const importedId = await page.evaluate(async (projectId) => {
    const [group] = await window.api.packageAttachments.list({ projectId })
    return group.index.sessionId
  }, project.id)
  await startFixtureExport(page, project.id, importedId)
  const dialog = page.getByRole('dialog', { name: 'Export Session package', exact: true })
  await dialog.getByRole('button', { name: 'Attachments', exact: true }).click()
  await expect(dialog.getByRole('button', { name: 'Methods', exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'New category', exact: true })).toBeDisabled()
  await expect(dialog.getByRole('combobox', { name: 'Move to category' })).toHaveCount(0)
  const row = dialog.locator('[data-package-note-row]').filter({ hasText: 'method.zip' })
  await expect(row).toHaveAttribute('draggable', 'false')
  await expect(row.getByRole('button', { name: 'Remove attachment method.zip' })).toBeDisabled()
  const ordinary = dialog.locator('[data-package-note-row]').filter({ hasText: 'ordinary.zip' })
  const button = row.getByRole('button', { name: 'Preview', exact: true })
  await expect(button).toBeVisible()
  await dialog.getByRole('button', { name: 'Methods', exact: true }).focus()
  await page.keyboard.press('Tab')
  await expect(button).toBeFocused()
  await expect(row.locator('[data-slot="attachment-row-actions"]')).toHaveCSS('opacity', '1')
  await dialog.screenshot({ path: testInfo.outputPath('read-only.png') })
  await page.keyboard.press('Enter')
  const archivePreview = page.getByRole('dialog', { name: 'Preview method.zip' })
  await expect(archivePreview.getByRole('heading', { name: 'Evidence extraction' })).toBeVisible()
  await archivePreview.screenshot({ path: testInfo.outputPath('archive.png') })
  await archivePreview.getByRole('button', { name: 'Close preview of method.zip' }).click()
  await expect(button).toBeFocused()
  await expect(ordinary.locator('[aria-busy="true"]')).toHaveCount(0)
  await expect(ordinary.getByRole('button', { name: 'Preview', exact: true })).toHaveCount(0)
})

test('receives a package from cold launch arguments and a subsequent file-open event', async ({
  app
}, testInfo) => {
  await app.completeOnboarding()
  const archive = await app.configureSessionPackageDialogs()
  await writeFile(
    archive,
    await readFile(
      resolve('src/main/session-package/fixtures/session-package-v0.31.1-minimal.science')
    )
  )
  const page = await app.restartWithPackage(archive)
  const dialog = page.getByRole('dialog', { name: 'Import Session package', exact: true })
  await expect(dialog.getByText('research.science', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled()
  await page.screenshot({ path: testInfo.outputPath('file-open-cold.png') })
  await dialog.getByRole('button', { name: 'New project', exact: true }).click()
  await dialog.getByLabel('Project name', { exact: true }).fill('Opened research')
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click()
  const confirm = dialog.getByRole('button', { name: 'Import', exact: true })
  await expect(confirm).toBeVisible()
  const listProjects = (): Promise<Project[]> => page.evaluate(() => window.api.projects.list())
  expect((await listProjects()).some(({ name }) => name === 'Opened research')).toBe(false)
  await confirm.click()
  await expect(dialog.getByRole('status').filter({ hasText: /^Session imported$/ })).toBeVisible()
  const destination = (await listProjects()).find(({ name }) => name === 'Opened research')
  expect(destination).toBeDefined()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()

  await app.emitPackageFileOpen(archive)
  const existing = dialog.getByRole('radio', { name: 'Opened research', exact: true })
  await expect(existing).toBeVisible()
  await expect(existing).not.toBeChecked()
  await existing.check()
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click()
  await expect(confirm).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog.getByText('Package operation cancelled', { exact: true })).toBeVisible()
  const imports = await page.evaluate(async () =>
    (await window.api.sessions.loadAll()).sessions
      .filter(({ packageOrigin }) => packageOrigin)
      .map(({ projectId }) => projectId)
  )
  expect(imports).toEqual([destination!.id])
})

test('lets a local Web upload wait for the user to choose a project and confirm', async ({
  app,
  browser
}, testInfo) => {
  await app.completeOnboarding()
  const web = await browser.newPage()
  const archive = await readFile(
    'src/main/session-package/fixtures/session-package-v0.31.1-minimal.science'
  )
  try {
    await web.goto(await app.authenticatedWebUrl())
    const home = web.getByRole('main')
    await expect(home.getByRole('region', { name: 'Projects', exact: true })).toBeVisible()
    const importRequest = web.waitForRequest(
      (request) =>
        decodeURIComponent(new URL(request.url()).pathname) === '/rpc/sessions:import-package'
    )
    await home.evaluate((element, base64) => {
      const transfer = new DataTransfer()
      transfer.items.add(
        new File(
          [Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))],
          'Web-门诊随访.science'
        )
      )
      element.dispatchEvent(
        new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer })
      )
    }, archive.toString('base64'))
    const request = await importRequest
    const importing = web.getByRole('dialog', { name: 'Import Session package', exact: true })
    const newProject = importing.getByRole('button', { name: 'New project', exact: true })
    await expect(newProject).toBeVisible()
    await expect(importing.getByText('Web-门诊随访.science', { exact: true })).toBeVisible()
    await importing.screenshot({ path: testInfo.outputPath('unicode-web-import.png') })
    await delay(31_000)
    expect(request.failure()).toBeNull()
    await newProject.click()
    await importing.getByLabel('Project name', { exact: true }).fill('Local Web research')
    await importing.getByRole('button', { name: 'Continue', exact: true }).click()
    await importing.getByRole('button', { name: 'Import', exact: true }).click()
    await expect(
      importing.getByRole('status').filter({ hasText: /^Session imported$/ })
    ).toBeVisible()
    await importing.getByRole('button', { name: 'Open imported Session', exact: true }).click()
    await expect(web.getByRole('region', { name: 'Imported research history' })).toBeVisible()
    const result = await app.page.evaluate(async () => {
      const imported = (await window.api.sessions.loadAll()).sessions.find(
        ({ packageOrigin }) => packageOrigin
      )
      return imported ? window.api.projects.get(imported.projectId) : null
    })
    expect(result?.name).toBe('Local Web research')
  } finally {
    await web.close()
  }
})

// Start discovery on an isolated port on the first launch and retain it across restarts.
const importTest = test.extend<{ discoveryPort: number }>({
  discoveryPort: [
    // Playwright requires a destructured fixture argument.
    // eslint-disable-next-line no-empty-pattern
    async ({}, providePort) => {
      const port = await findBrowserImportPort()
      const previous = process.env.OPEN_SCIENCE_BROWSER_IMPORT_DISCOVERY_PORT
      process.env.OPEN_SCIENCE_BROWSER_IMPORT_DISCOVERY_PORT = String(port)
      try {
        await providePort(port)
      } finally {
        if (previous === undefined) delete process.env.OPEN_SCIENCE_BROWSER_IMPORT_DISCOVERY_PORT
        else process.env.OPEN_SCIENCE_BROWSER_IMPORT_DISCOVERY_PORT = previous
      }
    },
    { auto: true }
  ]
})

for (const launch of ['cold', 'warm'] as const) {
  const title = `imports a browser-held package over real browser HTTP after ${launch} protocol delivery`
  importTest(title, async ({ app, browser, discoveryPort }, testInfo) => {
    await app.completeOnboarding()
    const inspection = await app.createTestDirectory('browser-import-inspection')
    const storage = join(dirname(inspection), 'storage')
    const context = await browser.newContext()
    const website = await context.newPage()
    const source = await readFile('packages/open-science/browser-import.mjs', 'utf8')
    const archive = await readFile(
      'src/main/session-package/fixtures/session-package-v0.31.1-minimal.science'
    )
    const network: string[] = []
    website.on('request', (request) => network.push(request.url()))
    // HTTPS public-origin page, without disabling CORS or browser web security. OS protocol
    // dispatch is delivered through Electron's real argv/open-url boundaries in this source test.
    await context.grantPermissions(['local-network-access'], {
      origin: 'https://research.example'
    })
    await website.route('https://research.example/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (path === '/browser-import.mjs')
        await route.fulfill({ contentType: 'text/javascript', body: source })
      else if (path === '/study.science')
        await route.fulfill({ contentType: 'application/octet-stream', body: archive })
      else
        await route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><title>Research package</title><p>Browser import fixture</p>'
        })
    })
    try {
      await website.goto('https://research.example/')
      // Discovery precedes the website's only remote package fetch.
      expect(
        await website.evaluate(async (port) => {
          const sdkPath = '/browser-import.mjs'
          const { checkBrowserImportAvailability } = await import(/* @vite-ignore */ sdkPath)
          return checkBrowserImportAvailability({ port })
        }, discoveryPort)
      ).toEqual({ status: 'available' })
      const transferPort = await findBrowserImportPort()
      const url = await website.evaluate(async (port) => {
        const sdkPath = '/browser-import.mjs'
        const { prepareBrowserImport } = await import(/* @vite-ignore */ sdkPath)
        const blob = await (await fetch('/study.science')).blob()
        const transfer = prepareBrowserImport(blob, { filename: 'study.science', port })
        Object.assign(window, { browserPackageTransfer: transfer, browserPackageBlob: blob })
        return transfer.url as string
      }, transferPort)
      const page = launch === 'cold' ? await app.restartWithPackage(url) : app.page
      if (launch === 'warm') await app.emitBrowserImport(url)
      const result = await website.evaluate(async () => {
        const transfer = (
          window as unknown as {
            browserPackageTransfer: { send: () => Promise<{ received: true }> }
          }
        ).browserPackageTransfer
        return transfer.send()
      })
      expect(result).toEqual({ received: true })
      expect(network.filter((url) => url.endsWith('/study.science'))).toHaveLength(1)
      expect(network.some((url) => /^http:\/\/127\.0\.0\.1:\d+\/v1\/import\/chunk/.test(url))).toBe(
        true
      )
      const dialog = page.getByRole('dialog', { name: 'Import Session package', exact: true })
      await expect(dialog.getByTitle('study.science', { exact: true })).toBeVisible()
      await dialog.getByRole('button', { name: 'New project', exact: true }).click()
      await dialog.getByRole('textbox', { name: 'Project name' }).fill(`Browser ${launch}`)
      await dialog.getByRole('button', { name: 'Continue', exact: true }).click()
      await expect(dialog.getByRole('button', { name: 'Import', exact: true })).toBeVisible({
        timeout: 60_000
      })
      await page.screenshot({ path: testInfo.outputPath(`browser-${launch}-confirmation.png`) })
      await dialog.getByRole('button', { name: 'Import', exact: true }).click()
      await expect(
        dialog.getByRole('status').filter({ hasText: /^Session imported$/ })
      ).toBeVisible({
        timeout: 60_000
      })
      await page.screenshot({ path: testInfo.outputPath(`browser-${launch}-imported.png`) })
      await expect
        .poll(async () =>
          (await readdir(join(storage, 'browser-package-imports'))).filter((name) =>
            name.startsWith('transfer-')
          )
        )
        .toEqual([])
      await dialog.getByRole('button', { name: 'Open imported Session', exact: true }).click()
      const history = page.getByRole('region', { name: 'Imported research history', exact: true })
      await expect(history.getByRole('button', { name: 'Fork to continue' })).toBeVisible()
      await expect(page.getByRole('region', { name: 'Session package guide' })).toHaveCount(0)
      await page.getByRole('button', { name: 'All projects', exact: true }).click()
      await expect(page.getByRole('region', { name: 'Projects', exact: true })).toBeVisible()
      if (launch === 'warm') {
        const restarted = await app.restart()
        expect(
          await website.evaluate(async (port) => {
            const sdkPath = '/browser-import.mjs'
            const { checkBrowserImportAvailability } = await import(/* @vite-ignore */ sdkPath)
            return checkBrowserImportAvailability({ port })
          }, discoveryPort)
        ).toEqual({ status: 'available' })
        const nextUrl = await website.evaluate(async () => {
          const sdkPath = '/browser-import.mjs'
          const { prepareBrowserImport } = await import(/* @vite-ignore */ sdkPath)
          const blob = (window as unknown as { browserPackageBlob: Blob }).browserPackageBlob
          const transfer = prepareBrowserImport(blob, { filename: 'again.science' })
          Object.assign(window, { browserPackageTransfer: transfer })
          return transfer.url as string
        })
        await app.emitBrowserImport(nextUrl)
        expect(
          await website.evaluate(() =>
            (
              window as unknown as {
                browserPackageTransfer: { send: () => Promise<{ received: true }> }
              }
            ).browserPackageTransfer.send()
          )
        ).toEqual({ received: true })
        const repeated = restarted.getByRole('dialog', {
          name: 'Import Session package',
          exact: true
        })
        // Receipt can repeat, and every new import still requires a destination and consent.
        await expect(repeated.getByTitle('again.science', { exact: true })).toBeVisible()
        await expect(repeated.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled()
        await repeated.getByRole('button', { name: 'Cancel', exact: true }).click()
      }
    } finally {
      await context.close()
    }
  })
}

test('resizes the centered export dialog and retains the size while editing attachments', async ({
  app
}, testInfo) => {
  const first = await app.completeOnboarding()
  const projectId = await first.evaluate(
    async () => (await window.api.projects.create({ name: 'Resizable package export' })).id
  )
  const sessionId = 'resizable-export'
  const page = await app.restartWithSessionFixture({
    id: sessionId,
    projectId,
    title: 'Resizable package export',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 1
  })
  const archive = await app.configureSessionPackageDialogs()
  await page.setViewportSize({ width: 1200, height: 860 })
  await startFixtureExport(page, projectId, sessionId)

  const panel = page.getByRole('dialog', { name: 'Export Session package', exact: true })
  const edge = (side: string): Locator => panel.locator(`[data-dialog-resize-edge="${side}"]`)
  const attachments = panel.getByRole('button', { name: 'Attachments', exact: true })
  await expect(attachments).toBeVisible()
  await expect(panel.locator('[data-dialog-resize-edge]')).toHaveCount(4)
  const bounds = async (): Promise<{ width: number; height: number; x: number; y: number }> =>
    (await panel.boundingBox())!
  const root = page.locator('html')
  const readTitlebarHeight = (): Promise<number> =>
    root.evaluate((html) =>
      parseFloat(getComputedStyle(html).getPropertyValue('--windows-titlebar-height'))
    )
  const titlebarHeight = await readTitlebarHeight()
  const expectCentered = async (
    width: number,
    height: number,
    reservedHeight = titlebarHeight
  ): Promise<void> => {
    await expect
      .poll(async () => {
        const box = await bounds()
        return Math.max(
          Math.abs(box.x + box.width / 2 - width / 2),
          Math.abs(box.y + box.height / 2 - (height + reservedHeight) / 2)
        )
      })
      .toBeLessThanOrEqual(1)
  }
  const drag = async (side: string, dx: number, dy: number): Promise<void> => {
    const handle = edge(side)
    await handle.hover()
    const hit = (await handle.boundingBox())!
    const x = hit.x + hit.width / 2
    const y = hit.y + hit.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + dx, y + dy, { steps: 5 })
    await page.mouse.up()
  }

  await expectCentered(1200, 860)
  await expect(edge('right')).toHaveCSS('cursor', 'ew-resize')
  await expect(edge('bottom')).toHaveCSS('cursor', 'ns-resize')
  const stepper = page.getByRole('dialog', { name: 'Resize dialog from the bottom' })
  await edge('bottom').hover()
  await panel.evaluate(async (element) => {
    await Promise.allSettled(element.getAnimations().map((animation) => animation.finished))
  })
  const initialBounds = await bounds()
  const initialSizeStyle = await panel.evaluate(({ style }) => [style.width, style.height])
  await drag('bottom', 60, 0)
  expect(await bounds()).toEqual(initialBounds)
  expect(await panel.evaluate(({ style }) => [style.width, style.height])).toEqual(initialSizeStyle)
  await expect(stepper).toHaveCount(0)
  for (const [side, dx, dy, axis] of [
    ['right', 36, 0, 'width'],
    ['left', -28, 0, 'width'],
    ['bottom', 0, 36, 'height'],
    ['top', 24, -24, 'height']
  ] as const) {
    const before = (await bounds())[axis]
    await drag(side, dx, dy)
    await expect
      .poll(async () => (await bounds())[axis])
      .toBeCloseTo(before + 2 * Math.abs(axis === 'width' ? dx : dy), 0)
    await expectCentered(1200, 860)
  }

  // Releasing in the backdrop ends capture without closing the dialog or opening the stepper.
  await drag('right', -590, 0)
  await expect.poll(async () => (await bounds()).width).toBe(360)
  const dialogTitle = panel.getByRole('heading', { name: 'Export Session package' })
  await dialogTitle.hover()
  expect((await bounds()).width).toBe(360)
  await expect(page.getByRole('dialog', { name: 'Resize dialog from the right' })).toHaveCount(0)
  await edge('right').press('End')
  await edge('bottom').press('End')
  await expect.poll(async () => (await bounds()).width).toBe(1168)
  await expect.poll(async () => (await bounds()).height).toBe(828 - titlebarHeight)
  await page.setViewportSize({ width: 820, height: 640 })
  await expect.poll(async () => (await bounds()).width).toBe(788)
  await expect.poll(async () => (await bounds()).height).toBe(608 - titlebarHeight)
  await expectCentered(820, 640)

  // Exercise the Windows caption safe area even when Electron runs on a different host.
  const titlebarMode = await root.getAttribute('data-windows-titlebar')
  await root.evaluate((html) => html.setAttribute('data-windows-titlebar', 'visible'))
  const captionHeight = await readTitlebarHeight()
  expect(captionHeight).toBeGreaterThan(0)
  await edge('bottom').press('End')
  await expect.poll(async () => (await bounds()).height).toBe(608 - captionHeight)
  await expectCentered(820, 640, captionHeight)
  await root.evaluate((html, mode) => {
    if (mode === null) html.removeAttribute('data-windows-titlebar')
    else html.setAttribute('data-windows-titlebar', mode)
  }, titlebarMode)

  await edge('bottom').press('Home')
  await expect.poll(async () => (await bounds()).height).toBe(240)
  await page.setViewportSize({ width: 1200, height: 860 })

  await edge('bottom').click()
  await expect(stepper.getByRole('button', { name: 'Decrease dialog height' })).toBeFocused()
  await page.mouse.move(4, 440, { steps: 12 })
  await page.mouse.click(4, 440)
  await expect(stepper).toHaveCount(0)
  await expect(panel).toBeVisible()
  await expect(edge('bottom')).toBeFocused()
  await edge('bottom').click()
  await stepper.getByRole('button', { name: 'Increase dialog height' }).click()
  await page.keyboard.press('Escape')
  await expect(stepper).toHaveCount(0)
  await expect(panel).toBeVisible()
  for (let step = 0; step < 7; step += 1) await edge('bottom').press('ArrowDown')
  const manualHeight = (await bounds()).height
  await attachments.click()
  const editor = panel.getByRole('textbox', { name: 'introduction.md', exact: true })
  await fillSource(editor, 'Notes edited after resizing.')
  await expect.poll(async () => (await bounds()).height).toBeCloseTo(manualHeight, 0)
  await expectCentered(1200, 860)
  const body = panel.locator('[data-workflow-body]')
  const right = (await edge('right').boundingBox())!
  const bodyBounds = (await body.boundingBox())!
  expect(bodyBounds.x + bodyBounds.width).toBeLessThanOrEqual(right.x)
  await body.evaluate((element) => {
    element.scrollTop = element.scrollHeight
  })
  await expect(dialogTitle).toBeInViewport()
  await panel.getByRole('button', { name: 'Choose save location…', exact: true }).click()
  await expect(panel.getByText('Session package exported', { exact: true })).toBeVisible()
  await expect(panel.locator('[data-dialog-resize-edge]')).toHaveCount(0)
  await expect(panel).not.toHaveAttribute('data-dialog-manual-height')
  await page.mouse.click(4, 440)
  await expect(panel).toHaveCount(0)
  const unpacked = testInfo.outputPath('resized-export')
  await readPackageArchive(archive, unpacked)
  expect(await readFile(join(unpacked, 'attachment', 'introduction.md'), 'utf8')).toBe(
    'Notes edited after resizing.'
  )
})

async function openIntroductionExport(
  app: ElectronApp,
  title = 'Introduction formats',
  sessionId = 'introduction-formats',
  legacyHtml?: string
): Promise<{
  page: Page
  projectId: string
  dialog: Locator
  archive: string
  open: () => Promise<void>
}> {
  const first = await app.completeOnboarding()
  const projectId = await first.evaluate(
    async (name) => (await window.api.projects.create({ name })).id,
    title
  )
  const page = await app.restartWithSessionFixture({
    id: sessionId,
    projectId,
    title,
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 1
  })
  if (legacyHtml) {
    const dir = join(await app.isolatedDataRoot(), 'uploads/attachment', projectId, sessionId)
    await mkdir(dir, { recursive: true })
    const name = 'Introduction.HTML'
    await writeFile(join(dir, name), legacyHtml)
    const file = {
      id: 'att_legacy',
      name,
      originalName: name,
      categoryId: null,
      size: Buffer.byteLength(legacyHtml),
      sha256: createHash('sha256').update(legacyHtml).digest('hex'),
      mimeType: 'text/html',
      addedAt: new Date(0).toISOString()
    }
    await writeFile(
      join(dir, 'attachment.json'),
      JSON.stringify({
        schemaVersion: 1,
        projectId,
        sessionId,
        revision: 1,
        categories: [],
        files: [file]
      })
    )
  }
  const archive = await app.configureSessionPackageDialogs()
  const dialog = page.getByRole('dialog', { name: 'Export Session package', exact: true })
  const open = async (): Promise<void> => {
    await startFixtureExport(page, projectId, sessionId)
    await dialog.getByRole('button', { name: 'Attachments', exact: true }).click()
  }
  await open()
  return { page, projectId, dialog, archive, open }
}

async function checkGuestLayout(page: Page, guest: Page): Promise<void> {
  const view = page.locator('webview:visible')
  await expect(view).toBeVisible()
  const dimensions = async (): Promise<number> => {
    const width = await view.evaluate((el) => el.clientWidth)
    return Math.abs(width - (await guest.evaluate(() => window.innerWidth)))
  }
  await expect.poll(dimensions, { timeout: 5000 }).toBeLessThanOrEqual(1)
}

async function introductionGuest(page: Page): Promise<Page> {
  const find = (): Page | undefined =>
    page
      .context()
      .pages()
      .find((p) => /^open-science-preview:\/\/app-[0-9a-f]+\/introduction\.html/.test(p.url()))
  await expect.poll(() => !!find(), { timeout: 15000 }).toBe(true)
  return find()!
}

async function dropAttachmentFolder(files: Locator, folder: string): Promise<void> {
  const page = files.page()
  const cdp = await page.context().newCDPSession(page)
  try {
    await files.hover()
    const box = (await files.boundingBox())!
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    const data = { items: [], files: [folder], dragOperationsMask: 1 }
    for (const type of ['dragEnter', 'dragOver', 'drop'] as const)
      await cdp.send('Input.dispatchDragEvent', { type, ...point, data })
  } finally {
    await cdp.detach()
  }
}

test('imports a dropped resource folder with a nested introduction and separate business files', async ({
  app
}, testInfo) => {
  const { page, dialog, archive } = await openIntroductionExport(app)
  await page.setViewportSize({ width: 1200, height: 860 })
  const folder = testInfo.outputPath('Study')
  const entry = '<link rel="stylesheet" href="./styles/main.css"><a href="./data.csv">Data</a>'
  const css = 'a { color: #12665e }'
  await mkdir(join(folder, 'introduction/styles'), { recursive: true })
  await writeFile(join(folder, 'introduction/introduction.html'), entry)
  await writeFile(join(folder, 'introduction/styles/main.css'), css)
  await writeFile(join(folder, 'data.csv'), 'sample,value')
  const files = dialog.getByRole('tabpanel', { name: 'Files', exact: true })
  await dropAttachmentFolder(files, folder)
  await expect(files.getByTitle('data.csv', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('tab', { name: 'Files' })).toHaveAccessibleDescription('1')
  await expect
    .poll(() => visibleSource(dialog.getByRole('textbox', { name: 'introduction.html' })))
    .toBe(entry)
  await dialog.getByRole('radio', { name: 'Preview', exact: true }).click()
  const guide = await introductionGuest(page)
  await expect(guide.locator('a')).toHaveCSS('color', 'rgb(18, 102, 94)')
  await dialog.screenshot({ path: testInfo.outputPath('dropped-study.png') })
  await dialog.getByRole('button', { name: 'Choose save location…', exact: true }).click()
  await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible()
  const unpacked = testInfo.outputPath('study-export')
  await readPackageArchive(archive, unpacked)
  const root = join(unpacked, 'attachment')
  expect((await readdir(root)).sort()).toEqual(['attachment.json', 'data.csv', 'introduction'])
  expect(await readFile(join(root, 'introduction/introduction.html'), 'utf8')).toBe(entry)
  expect(await readFile(join(root, 'introduction/styles/main.css'), 'utf8')).toBe(css)
})

test('imports introductions from dropped folders and exports only the chosen format', async ({
  app
}, testInfo) => {
  const { page, dialog, archive } = await openIntroductionExport(app)
  await page.setViewportSize({ width: 1200, height: 800 })
  const files = dialog.getByRole('tabpanel', { name: 'Files', exact: true })
  const format = dialog.getByRole('combobox', { name: 'Introduction format' })
  const md = dialog.getByRole('textbox', { name: 'introduction.md', exact: true })
  const html = dialog.getByRole('textbox', { name: 'introduction.html', exact: true })
  await fillSource(md, '# Previous draft')
  const dropFolder = async (name: string, contents: Record<string, string>): Promise<void> => {
    const folder = testInfo.outputPath(name)
    await mkdir(folder)
    for (const [file, text] of Object.entries(contents)) await writeFile(join(folder, file), text)
    await dropAttachmentFolder(files, folder)
  }
  await dropFolder('Report', { 'introduction.html': '<h1>Results</h1>' })
  await expect.poll(() => visibleSource(html)).toBe('<h1>Results</h1>')
  await expect(format).toHaveText('html')
  await dialog.screenshot({ path: testInfo.outputPath('folder-html.png') })
  await dropFolder('Notes', { 'introduction.md': '# Notes' })
  await expect.poll(() => visibleSource(md)).toBe('# Notes')
  await expect(format).toHaveText('md')
  await dropFolder('Measurements', {
    'introduction.html': '<h1>Skipped</h1>',
    'introduction.md': '# Measurements',
    'data.csv': 'sample,value\nA,12'
  })
  await expect.poll(() => visibleSource(md)).toBe('# Measurements')
  await expect(files.getByRole('alert')).toHaveText(
    'Used introduction.md and skipped introduction.html.'
  )
  await expect(files.getByTitle('data.csv', { exact: true })).toBeVisible()
  await dialog.screenshot({ path: testInfo.outputPath('folder-both.png') })
  await dialog.getByRole('button', { name: 'Choose save location…', exact: true }).click()
  await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible()
  const unpacked = testInfo.outputPath('folder-export')
  await readPackageArchive(archive, unpacked)
  const root = join(unpacked, 'attachment')
  expect((await readdir(root)).sort()).toEqual(['attachment.json', 'data.csv', 'introduction.md'])
  expect(await readFile(join(root, 'introduction.md'), 'utf8')).toBe('# Measurements')
  expect(await readFile(join(root, 'data.csv'), 'utf8')).toBe('sample,value\nA,12')
})

test('copies attachment links for an agent from the introduction help', async ({
  app
}, testInfo) => {
  const { page, dialog } = await openIntroductionExport(app, '实验数据与分析方法')
  await page.setViewportSize({ width: 1200, height: 960 })
  const uploadedName = '实验数据 01.csv'
  const capturePrompt = async (format: 'md' | 'html', text: string): Promise<void> => {
    const field = page.getByRole('textbox', { name: 'introduction.' + format, exact: true })
    const editor = page.locator('.source-editor').filter({ has: field })
    await fillSource(field, text)
    await field.press('ControlOrMeta+Home')
    await editor.screenshot({
      path: testInfo.outputPath('attachment-prompt-examples-' + format + '.png'),
      animations: 'disabled'
    })
    await field.press('ControlOrMeta+End')
    await editor.screenshot({
      path: testInfo.outputPath('attachment-prompt-list-' + format + '.png'),
      animations: 'disabled'
    })
    await field.press('ControlOrMeta+a')
    await field.press('Backspace')
  }
  // Hold the second browser transfer after the first file has entered the draft.
  await page.evaluate(() => {
    const slice = File.prototype.slice
    File.prototype.slice = function (...args: Parameters<File['slice']>) {
      const blob = slice.apply(this, args)
      if (this.name !== 'methods.txt') return blob
      File.prototype.slice = slice
      const read = blob.arrayBuffer.bind(blob)
      const released = new Promise<void>((resolve) => {
        document.addEventListener('release-methods', () => resolve(), { once: true })
      })
      blob.arrayBuffer = async () => {
        await released
        return read()
      }
      return blob
    }
  })
  const picker = page.waitForEvent('filechooser')
  await dialog.getByRole('button', { name: 'Upload files', exact: true }).click()
  const batchHelp = dialog.getByRole('button', { name: 'Help for introduction.md' })
  const batchCopy = page.getByRole('button', { name: 'Copy prompt' })
  try {
    await (
      await picker
    ).setFiles([
      { name: uploadedName, mimeType: 'text/csv', buffer: Buffer.from('sample,value\nA,42') },
      { name: 'methods.txt', mimeType: 'text/plain', buffer: Buffer.from('Methods') }
    ])
    await expect(dialog.getByText(uploadedName, { exact: true })).toBeVisible()
    await expect(dialog.getByRole('progressbar', { name: 'Upload progress' })).toBeVisible()
    await batchHelp.click()
    await expect(batchCopy).toBeDisabled()
    await expect(
      page.getByText('Wait for the attachment list to finish updating before copying the prompt.')
    ).toBeVisible()
    await page.screenshot({
      path: testInfo.outputPath('attachment-prompt-updating.png'),
      animations: 'disabled'
    })
  } finally {
    await page.evaluate(() => document.dispatchEvent(new Event('release-methods')))
  }
  await expect(dialog.getByText('methods.txt', { exact: true })).toBeVisible()
  await expect(batchCopy).toBeEnabled()
  await batchCopy.click()
  await expect(page.getByRole('button', { name: 'Copied', exact: true })).toBeVisible()
  const batch = (await app.readClipboardText()).replaceAll('\r\n', '\n')
  const destination = './' + encodeURIComponent(uploadedName)
  expect(batch).toContain(destination)
  expect(batch).toContain('./methods.txt')
  await page.keyboard.press('Escape')
  await page.evaluate(() => window.api.locale.setPreference({ preference: 'zh-Hans' }))
  const upload = page.getByRole('button', { name: '上传文件', exact: true })
  const copy = page.getByRole('button', { name: '复制提示词', exact: true })
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(page.locator('html')).not.toHaveClass(/\bdark\b/)
  const help = page.getByRole('button', { name: 'introduction.md帮助', exact: true })
  const editor = page.getByRole('textbox', { name: 'introduction.md', exact: true })
  await editor.focus()
  const tip = page.getByRole('tooltip')
  const panel = page.getByRole('dialog', { name: 'introduction.md帮助', exact: true })
  await help.hover()
  await expect(panel).toBeVisible()
  await expect(editor).toBeFocused()
  await expect(tip).toBeHidden()
  await page.mouse.move(10, 10)
  await expect(panel).toBeHidden()
  await expect(editor).toBeFocused()
  await help.hover()
  await expect(panel).toContainText('输入 @')
  await expect(panel).toContainText('整理附件和说明文件')
  await expect(panel).toContainText('introduction.md 或 introduction.html')
  await copy.hover()
  await expect(copy).toBeVisible()
  await page.screenshot({
    path: testInfo.outputPath('attachment-prompt-light.png'),
    animations: 'disabled'
  })
  await copy.click()
  await expect(page.getByRole('button', { name: '已复制', exact: true })).toBeVisible()
  await expect(editor).toBeFocused()
  const prompt = (await app.readClipboardText()).replaceAll('\r\n', '\n')
  expect(prompt).toBe(batch)
  expect(prompt).not.toContain('A,42')
  await page.screenshot({
    path: testInfo.outputPath('attachment-prompt-copied.png'),
    animations: 'disabled'
  })
  await page.mouse.move(10, 10)
  await expect(panel).toBeHidden()
  await expect(editor).toBeFocused()
  await capturePrompt('md', prompt)
  await help.hover()
  await expect(panel).toBeVisible()
  await help.click()
  await page.mouse.move(10, 10)
  await expect(copy).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()
  await expect(help).toBeFocused()
  await expect(upload).toBeVisible()

  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(page.locator('html')).toHaveClass(/\bdark\b/)
  await page.getByRole('combobox', { name: '说明文件格式' }).click()
  await page.getByRole('option', { name: 'html', exact: true }).click()
  const htmlHelp = page.getByRole('button', { name: 'introduction.html帮助', exact: true })
  await htmlHelp.press('Enter')
  await expect(copy).toBeFocused()
  await page.screenshot({
    path: testInfo.outputPath('attachment-prompt-dark.png'),
    animations: 'disabled'
  })
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: '已复制', exact: true })).toBeVisible()
  const htmlPrompt = (await app.readClipboardText()).replaceAll('\r\n', '\n')
  expect(htmlPrompt).toContain('introduction/introduction.html')
  expect(htmlPrompt).toContain(destination)
  expect(htmlPrompt).toContain('./methods.txt')
  await htmlHelp.click()
  await expect(htmlHelp).toHaveAttribute('aria-expanded', 'false')
  await capturePrompt('html', htmlPrompt)
  await upload.hover()
  await expect(tip).toContainText('1000')
  await expect(copy).toBeHidden()
  const options = page.getByRole('button', { name: '上传选项', exact: true })
  await options.hover()
  await expect(tip).toContainText('四级目录')
  await expect(copy).toBeHidden()
  await options.click()
  await expect(page.getByRole('menuitem', { name: '上传文件夹' })).toBeVisible()
  await expect(copy).toBeHidden()
})

async function clickIntroductionLink(page: Page, target: Locator): Promise<void> {
  await target.scrollIntoViewIfNeeded()
  const position = await target.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    return {
      x: (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2,
      y: (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2
    }
  })
  const surface = page.locator('webview:visible')
  // In a hidden Electron window :hover can be false even after Chromium
  // dispatches a real pointer event. Check delivery on the intended element.
  const hit = await target.evaluateHandle((el) => {
    let received = false
    el.addEventListener(
      'pointermove',
      (e) => {
        if (e.isTrusted) received = true
      },
      { once: true }
    )
    return () => received
  })
  await expect
    .poll(
      async () => {
        await surface.hover({ position })
        return hit.evaluate((received) => received())
      },
      { timeout: 4000 }
    )
    .toBe(true)
  await hit.dispose()
  await surface.click({ position })
}

async function importImageAtlas(
  app: ElectronApp,
  testInfo: TestInfo,
  format: 'html' | 'md',
  source: string
): Promise<{ page: Page; open: Locator }> {
  const { page, projectId, dialog } = await openIntroductionExport(app, 'Image atlas')
  await page.setViewportSize({ width: 1200, height: 800 })
  const files = await Promise.all(
    Array.from({ length: 40 }, async (_, i) => {
      const path = testInfo.outputPath('chart-' + i + '.png')
      await sharp({
        create: {
          width: 600,
          height: 240,
          channels: 3,
          background: { r: 20, g: 100 + i * 3, b: 140 }
        }
      })
        .png()
        .toFile(path)
      return path
    })
  )
  const chooser = page.waitForEvent('filechooser')
  await dialog.getByRole('button', { name: 'Upload files', exact: true }).click()
  await (await chooser).setFiles(files)
  await expect(dialog.getByTitle('chart-39.png')).toBeVisible()
  if (format === 'html') {
    await dialog.getByRole('combobox', { name: 'Introduction format' }).click()
    await page.getByRole('option', { name: 'html', exact: true }).click()
  }
  await fillSource(dialog.getByRole('textbox', { name: 'introduction.' + format }), source)
  await dialog.getByRole('button', { name: 'Choose save location…' }).click()
  await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await page.evaluate(
    (projectId) => void window.api.sessions.importPackage({ projectId }),
    projectId
  )
  const importing = page.getByRole('dialog', { name: 'Import Session package', exact: true })
  await importing.getByRole('button', { name: 'Import', exact: true }).click()
  return {
    page,
    open: importing.getByRole('button', { name: 'Open imported Session', exact: true })
  }
}

test('keeps visible Markdown images stable and reloads released images', async ({
  app
}, testInfo) => {
  const markdown = Array.from(
    { length: 40 },
    (_, i) => `## Figure ${i}\n\n![Chart ${i}](./chart-${i}.png)`
  ).join('\n\n')
  const { page, open } = await importImageAtlas(app, testInfo, 'md', markdown)
  await open.click()
  const note = page.locator('#main-content [data-package-introduction]')
  const first = note.locator('img[alt="Chart 0"]')
  const last = note.locator('img[alt="Chart 39"]')
  await expect(first).toHaveJSProperty('naturalWidth', 600)
  await expect(last).toHaveCount(0)
  const src = await first.getAttribute('src')
  await page.screenshot({ path: testInfo.outputPath('markdown-start.png') })
  const spacing = (): Promise<number> =>
    note
      .locator('h2')
      .evaluateAll(([a, b]) => b.getBoundingClientRect().top - a.getBoundingClientRect().top)
  for (const width of [1600, 1200]) {
    const initial = await spacing()
    await note.getByRole('heading', { name: 'Figure 39' }).scrollIntoViewIfNeeded()
    await expect(first).toHaveCount(0)
    expect(await spacing()).toBeCloseTo(initial, 0)
    await page.setViewportSize({ width, height: 800 })
    await expect.poll(spacing).not.toBeCloseTo(initial, 0)
    const reserved = await spacing()
    await note.getByRole('heading', { name: 'Figure 0', exact: true }).scrollIntoViewIfNeeded()
    await expect(first).toHaveJSProperty('naturalWidth', 600)
    expect(await spacing()).toBeCloseTo(reserved, 0)
  }
  expect(await first.getAttribute('src')).not.toBe(src)
  // Once the first viewport settles, images near its edge must stop cycling.
  await expect(note.locator('img[alt="Chart 1"]')).toHaveJSProperty('naturalWidth', 600)
  const stable = await note.evaluate(async (root) => {
    let unchanged = 0
    let previous = ''
    for (let i = 0; i < 60; i++) {
      await new Promise(requestAnimationFrame)
      const sources = Array.from(root.querySelectorAll('img'), (img) => img.src).join()
      unchanged = sources === previous ? unchanged + 1 : 0
      if (unchanged === 12) return true
      previous = sources
    }
    return false
  })
  expect(stable).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('markdown-return.png') })
})

for (const fixed of [false, true]) {
  test(`keeps the reading position across delayed HTML images in ${fixed ? 'a fixed row' : 'inline flow'}`, async ({
    app
  }, testInfo) => {
    const figures = Array.from(
      { length: 40 },
      (_, i) =>
        `<h2>Figure ${i + 1}</h2><img ${i === 1 ? 'style="width:60%;aspect-ratio:2/1"' : ''} alt="Chart ${i || 1}" src="./chart-${i || 1}.png">`
    )
    const html = `<!doctype html><style>body{font:18px sans-serif}img{max-width:100%;height:auto}h2{margin:24px 0}</style>
      <script>
        const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
        URL.createObjectURL = blob => { const url = create(blob); console.log('created:'+url); return url };
        URL.revokeObjectURL = url => { console.log('revoked:'+url); revoke(url) };
      </script>
      <h1 style="height:200px">Image atlas</h1><h2>Overview</h2>
      <div style="min-height:${fixed ? 220 : 0}px"><img alt="Overview" style="width:80%" src="./chart-0.png"></div>
      ${figures.join('')}`
    const { page, open } = await importImageAtlas(app, testInfo, 'html', html)
    // Delay only the overview at the last host-to-guest boundary. The first
    // response arrives after scrolling away, with intentionally unusable bytes.
    const probe = await page.evaluateHandle(() => {
      const held: ((stale?: boolean) => void)[] = []
      const prototype = customElements.get('webview')!.prototype
      const execute = prototype.executeJavaScript
      prototype.executeJavaScript = function (code: string, ...args: unknown[]) {
        if (code.includes('"type":"image-chunk"') && code.includes('"id":"image-0"')) {
          held.push((stale) =>
            execute.call(
              this,
              stale ? code.replace(/"data":"[^"]+"/, '"data":"AA=="') : code,
              ...args
            )
          )
          return Promise.resolve()
        }
        return execute.call(this, code, ...args)
      }
      return { held }
    })
    await open.click()
    const panel = page.locator('#main-content')
    const frame = await introductionGuest(page)
    const images = frame.locator('img')
    const first = images.first()
    const anchor = images.nth(1)
    const held = (): Promise<number> => probe.evaluate(({ held }) => held.length)
    const height = (img: Locator): Promise<number> =>
      img.evaluate((el) => el.getBoundingClientRect().height)
    const bottom = (): Promise<void> =>
      first.evaluate(() => scrollTo(0, document.documentElement.scrollHeight))
    const back = (): Promise<void> =>
      first.evaluate((img, y) => scrollBy(0, img.getBoundingClientRect().top - y), fixed ? 40 : 165)
    await expect(images).toHaveCount(41)
    await expect(frame.locator('img[alt="Chart 1"]')).toHaveCount(2)
    await expect(anchor).toHaveJSProperty('naturalWidth', 600)
    await expect.poll(held).toBe(1)
    await expect(images.last()).not.toHaveAttribute('src', /blob:/)
    expect(await height(images.nth(20))).toBeGreaterThan(100)
    const estimate = await height(first)
    const authored = await height(images.nth(2))
    await bottom()
    await expect(images.last()).toHaveJSProperty('naturalWidth', 600)
    expect(await height(first)).toBe(estimate)
    await back()
    await expect.poll(held).toBe(2)
    await expect(anchor).toHaveJSProperty('naturalWidth', 600)
    expect(await height(images.nth(2))).toBe(authored)
    const samples = await anchor.evaluateHandle((img) => {
      const positions: number[] = []
      let frame: number
      const sample = (): void => {
        positions.push(img.getBoundingClientRect().top)
        frame = requestAnimationFrame(sample)
      }
      sample()
      return () => {
        cancelAnimationFrame(frame)
        return positions
      }
    })
    await writeFile(testInfo.outputPath('before-response.png'), await app.captureBrowserViewport())
    await probe.evaluate(({ held }) => {
      held.shift()!(true)
      held.shift()!()
    })
    await expect(first).toHaveJSProperty('naturalWidth', 600)
    await writeFile(testInfo.outputPath('after-response.png'), await app.captureBrowserViewport())
    const positions = await samples.evaluate((finish) => finish())
    expect(Math.max(...positions) - Math.min(...positions)).toBeLessThanOrEqual(1)
    expect(await first.evaluate((img) => img.style.width)).toBe('80%')
    const loaded = await height(first)
    await bottom()
    await expect(first).not.toHaveAttribute('src', /blob:/)
    expect(await height(first)).toBeCloseTo(loaded, 0)
    await back()
    await expect.poll(held).toBe(1)
    const top = (): Promise<number> => anchor.evaluate((img) => img.getBoundingClientRect().top)
    const before = await top()
    await probe.evaluate(({ held }) => held.shift()!())
    await expect(first).toHaveJSProperty('naturalWidth', 600)
    expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1)
    const urls = await images.evaluateAll((elements) =>
      elements.map((el) => (el as HTMLImageElement).src).filter((url) => url.startsWith('blob:'))
    )
    expect(urls.length).toBeGreaterThan(0)
    if (!fixed) {
      // Unload just the document and verify blob URLs are no longer usable.
      await page
        .locator('[data-browser-navigation]')
        .getByRole('button', { name: 'Reload', exact: true })
        .click()
      await expect(anchor).toHaveJSProperty('naturalWidth', 600)
      await expect
        .poll(() =>
          frame.evaluate(
            async (urls) =>
              (
                await Promise.all(
                  urls.map((url) =>
                    fetch(url).then(
                      () => 1,
                      () => 0
                    )
                  )
                )
              ).some(Boolean),
            urls
          )
        )
        .toBe(false)
    }
    await panel
      .getByRole('tabpanel', { name: 'introduction.html' })
      .getByRole('button', { name: 'Close preview of introduction.html' })
      .click()
    await expect.poll(() => frame.isClosed()).toBe(true)
  })
}

test('opens duplicate image names and a large linked image from the copied prompt after import', async ({
  app
}, testInfo) => {
  const { page, projectId, dialog } = await openIntroductionExport(app, 'Image links')
  await app.setMainWindowSize(1380, 940)
  const root = testInfo.outputPath('Figures')
  const widths = new Map<number, number>()
  for (const [folder, width, background] of [
    ['A', 120, 'teal'],
    ['B', 180, 'orange'],
    ['C', 2200, 'navy']
  ] as const) {
    await mkdir(join(root, folder), { recursive: true })
    const large = folder === 'C'
    const { size } = await sharp({
      create: { width, height: large ? 1400 : 64, channels: 3, background }
    })
      .png({ compressionLevel: 0 })
      .toFile(join(root, folder, large ? 'large.png' : '图表 #1.png'))
    if (large) expect(size).toBeGreaterThan(8 * 1024 * 1024)
    else widths.set(size, width)
  }
  await dialog.getByRole('combobox', { name: 'Introduction format' }).click()
  await page.getByRole('option', { name: 'html', exact: true }).click()
  await dialog
    .getByRole('tabpanel', { name: 'Files' })
    .locator('input[webkitdirectory]')
    .setInputFiles(root)
  await expect(dialog.getByTitle('large.png')).toBeVisible()
  const help = dialog.getByRole('button', { name: 'Help for introduction.html' })
  await help.click()
  await page.getByRole('button', { name: 'Copy prompt', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Copied', exact: true })).toBeVisible()
  const copied = await app.readClipboardText()
  expect(copied).not.toContain('图表')
  const entries = copied
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map(
      (line) =>
        JSON.parse(line) as {
          label?: string
          destination: string
          inlineImage: boolean
          sizeBytes: number
        }
    )
  const large = entries.find((entry) => entry.destination === './large.png')
  expect(large).toMatchObject({ inlineImage: true, sizeBytes: expect.any(Number) })
  expect(large!.sizeBytes).toBeGreaterThan(8 * 1024 * 1024)
  const images = entries.filter((entry) => entry.inlineImage && entry !== large)
  expect(images).toHaveLength(2)
  for (const image of images) {
    expect(image.label).toMatch(/^Image \d+$/)
    expect(image.destination).toContain(encodeURIComponent('图表 #1'))
  }
  expect(new Set(images.map((entry) => entry.label)).size).toBe(2)
  expect(new Set(images.map((entry) => entry.destination)).size).toBe(2)
  // Inline eligibility still allows the author to link to the full-resolution file.
  const html = entries
    .map(({ inlineImage, destination }, i) =>
      inlineImage && destination !== large!.destination
        ? '<img alt="Plot ' + i + '" src="' + destination + '">'
        : '<a href="' + destination + '">Full resolution</a>'
    )
    .join('<br>')
  await page.keyboard.press('Escape')
  await expect(help).toBeFocused()
  const editor = dialog.getByRole('textbox', { name: 'introduction.html' })
  await fillSource(editor, html)
  await expect.poll(() => visibleSource(editor)).toBe(html)
  await dialog.getByRole('button', { name: 'Choose save location…' }).click()
  await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await page.evaluate(
    (projectId) => void window.api.sessions.importPackage({ projectId }),
    projectId
  )
  const importing = page.getByRole('dialog', { name: 'Import Session package', exact: true })
  await importing.getByRole('button', { name: 'Import', exact: true }).click()
  await importing.getByRole('button', { name: 'Open imported Session', exact: true }).click()
  const panel = page.locator('#main-content')
  const note = panel.getByRole('tab', { name: 'introduction.html', exact: true })
  const frame = await introductionGuest(page)
  await expect(note).toHaveAttribute('aria-selected', 'true')
  await expect(frame.locator('img')).toHaveCount(2)
  for (const image of images) {
    const figure = frame.locator('img[alt="Plot ' + entries.indexOf(image) + '"]')
    const width = widths.get(image.sizeBytes)
    expect(width).toBeDefined()
    await expect(figure).toHaveJSProperty('naturalWidth', width)
    await clickIntroductionLink(page, figure)
    await expect(
      panel.getByRole('tabpanel').getByRole('img', { name: /图表 #1/ })
    ).toHaveJSProperty('naturalWidth', width)
    await note.click()
  }
  const link = frame.getByText('Full resolution', { exact: true })
  await expect(link).toBeVisible()
  await writeFile(
    testInfo.outputPath('attachment-prompt-import.png'),
    await app.captureBrowserViewport()
  )
  await clickIntroductionLink(page, link)
  await expect(panel.getByRole('img', { name: 'large.png', exact: true })).toHaveJSProperty(
    'naturalWidth',
    2200
  )
})

test('switches introduction formats and saves only the selected HTML draft', async ({
  app
}, testInfo) => {
  const { page, dialog, archive, open } = await openIntroductionExport(app)
  await page.setViewportSize({ width: 1200, height: 800 })
  const format = dialog.getByRole('combobox', { name: 'Introduction format' })
  const mdEditor = dialog.getByRole('textbox', { name: 'introduction.md', exact: true })
  const htmlEditor = dialog.getByRole('textbox', { name: 'introduction.html', exact: true })
  await expect(format).toHaveText('md')
  const mdHelp = dialog.getByRole('button', { name: 'Help for introduction.md' })
  // Clicking waits for the expanded pane to settle before opening the popover.
  await mdHelp.click()
  await expect(page.getByRole('dialog', { name: 'Help for introduction.md' })).toContainText(
    'Only the selected introduction file (introduction.md) is included in the exported package.'
  )
  await fillSource(mdEditor, '# Methods draft')
  await expect(page.getByRole('dialog', { name: 'Help for introduction.md' })).toBeHidden()
  await format.press('Enter')
  await expect(page.getByRole('option', { name: 'md', exact: true })).toBeFocused()
  await page.keyboard.press('End')
  await expect(page.getByRole('option', { name: 'html', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(format).toHaveText('html')
  await expect(format).toBeFocused()
  await dialog.getByRole('button', { name: 'Help for introduction.html' }).click()
  await expect(page.getByRole('dialog', { name: 'Help for introduction.html' })).toContainText(
    'The sandbox supports interactive charts, SVG, CSS, and JavaScript. Keep HTML within 8 MiB and add large assets as attachments.'
  )
  await page.screenshot({ path: testInfo.outputPath('html-help.png') })
  await page.keyboard.press('Escape')
  await expect.poll(() => visibleSource(htmlEditor)).toBe('')
  await expect(dialog.getByText(/without an introduction/)).toBeVisible()

  const uploadFiles = page.waitForEvent('filechooser')
  await dialog.getByRole('button', { name: 'Upload files', exact: true }).click()
  await (
    await uploadFiles
  ).setFiles({
    name: 'figure & chart.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4VZQEAAOoAZ81a14WAAAAAElFTkSuQmCC',
      'base64'
    )
  })
  await expect(dialog.getByText('figure & chart.png', { exact: true })).toBeVisible()

  const chooseHtml = page.waitForEvent('filechooser')
  await dialog
    .getByRole('button', {
      name: 'Choose a local .html file to replace the contents of introduction.html'
    })
    .click()
  const picker = await chooseHtml
  expect(await picker.element().getAttribute('accept')).toBe('.html')
  const htmlDraft = [
    '<h1>Methods for readers</h1>',
    '<svg aria-label="Figure" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>',
    '<button onclick="this.textContent=1+2">Calculate</button>',
    '<a href="attachment/missing.csv">Missing attachment</a>',
    '<a href="attachment/figure%20%26%20chart.png">Figure attachment</a>'
  ].join('')
  await picker.setFiles({
    name: 'methods.html',
    mimeType: 'text/html',
    buffer: Buffer.from(htmlDraft)
  })
  await expect.poll(() => visibleSource(htmlEditor)).toBe(htmlDraft)
  await htmlEditor.focus()
  await htmlEditor.press('ControlOrMeta+End')
  await htmlEditor.pressSequentially(' @fig')
  const image = dialog.getByRole('option', { name: /Insert attachment image/ })
  await expect(image).toBeVisible()
  await image.click()
  const withImage = `${htmlDraft} <img src="./figure%20%26%20chart.png" alt="figure &amp; chart.png">`
  await expect.poll(() => visibleSource(htmlEditor)).toBe(withImage)
  await dialog.getByRole('radio', { name: 'Preview', exact: true }).click()
  await expect(dialog.locator('[data-browser-navigation]')).toBeVisible()
  const previewFrame = await introductionGuest(page)
  await expect(previewFrame.getByRole('heading', { name: 'Methods for readers' })).toBeVisible()
  await previewFrame.getByRole('button', { name: 'Calculate' }).click()
  await expect(previewFrame.getByRole('button', { name: '3' })).toBeVisible()
  await expect(previewFrame.locator('svg circle')).toBeVisible()
  // The SVG can push the image below the preload margin. Its link role is set on decode.
  const figure = previewFrame.locator('img[alt="figure & chart.png"]')
  await figure.scrollIntoViewIfNeeded()
  const inlineImage = previewFrame.getByRole('link', { name: 'figure & chart.png', exact: true })
  await expect(inlineImage).toBeVisible()
  await expect(inlineImage).toHaveJSProperty('naturalWidth', 1)
  const missing = previewFrame.getByRole('link', { name: 'Missing attachment' })
  const message = 'The linked attachment could not be found in this package.'
  const warning = dialog.locator('[data-alert-level="warning"]').filter({ hasText: message })
  const preview = dialog.getByRole('region', { name: 'Preview' })
  await missing.click()
  await expect(warning.getByRole('alert')).toHaveText(message)
  await expect(preview.getByText(message)).toHaveCount(0)
  await expect
    .poll(async () => {
      const [alertBounds, previewBounds] = await Promise.all([
        warning.boundingBox(),
        preview.boundingBox()
      ])
      return Boolean(
        alertBounds && previewBounds && alertBounds.y + alertBounds.height <= previewBounds.y
      )
    })
    .toBe(true)
  await warning.getByRole('button', { name: 'Dismiss' }).press('Enter')
  await expect(warning).toHaveCount(0)
  await expect(preview).toBeFocused()
  await expect(previewFrame.getByRole('button', { name: '3' })).toBeVisible()
  // Dismissing the warning can resize the preview after the first scroll.
  await expect(async () => {
    await missing.scrollIntoViewIfNeeded()
    await expect(missing).toBeInViewport({ ratio: 1, timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  await missing.click()
  await expect(warning).toBeVisible()
  await dialog.getByRole('tab', { name: 'Skills' }).click()
  await inlineImage.click()
  await expect(warning).toHaveCount(0)
  await expect(dialog.getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true')
  await dialog.getByRole('button', { name: 'Choose save location…', exact: true }).click()
  await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible()
  const unpacked = testInfo.outputPath('html-introduction-export')
  const manifest = await readPackageArchive(archive, unpacked)
  expect(manifest.requiredFeatures).toContain('attachment-introduction-html-v1')
  const root = join(unpacked, 'attachment')
  const index = JSON.parse(
    await readFile(join(root, 'attachment.json'), 'utf8')
  ) as PackageAttachmentIndex
  expect(index.introductionFormat).toBe('html')
  expect(await readdir(root)).not.toContain('introduction.md')
  expect(await readFile(join(root, 'introduction.html'), 'utf8')).toBe(withImage)
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await open()
  await expect(format).toHaveText('html')
  await expect.poll(() => visibleSource(htmlEditor)).toBe(withImage)
  await dialog.getByRole('radio', { name: 'Preview', exact: true }).click()
  const reopened = await introductionGuest(page)
  await reopened.locator('img[alt="figure & chart.png"]').scrollIntoViewIfNeeded()
  await expect(
    reopened.getByRole('link', { name: 'figure & chart.png', exact: true })
  ).toHaveJSProperty('naturalWidth', 1)
  await expect(reopened.getByRole('button', { name: 'Calculate' })).toBeVisible()
})

// Use the small checked-in archive so reading a guide never depends on installing resources.
type GuideContents = 'html' | 'markdown' | 'empty' | 'resources' | 'files'
async function guideFixture(
  app: ElectronApp,
  testInfo: TestInfo,
  options: { page?: Page; newProject?: boolean } = {}
): Promise<{
  page: Page
  main: Locator
  right: Locator
  importStudy: (title: string, kind: GuideContents) => Promise<Locator>
  startImport: (title: string, kind: GuideContents) => Promise<Locator>
  widths: () => Promise<number[]>
}> {
  const page = options.page ?? (await app.completeOnboarding())
  let projectId: string | undefined
  if (!options.newProject) {
    await createProjectViaUi(page, 'Guide study')
    const project = (): Promise<string | undefined> =>
      page.evaluate(
        async () => (await window.api.projects.list()).find((p) => p.name === 'Guide study')?.id
      )
    await expect.poll(project).toBeTruthy()
    projectId = await project()
  }
  const archive = await app.configureSessionPackageDialogs()
  const main = page.locator('#main-content')
  const right = page.locator('#right-panel')
  const startImport = async (title: string, kind: GuideContents): Promise<Locator> => {
    const directory = testInfo.outputPath(title)
    const manifest = await readPackageArchive(
      'src/main/session-package/fixtures/session-package-v0.31.1-minimal.science',
      directory
    )
    const sessionPath = join(directory, 'session.json')
    const document = JSON.parse(await readFile(sessionPath, 'utf8'))
    document.session.title = title
    manifest.source.title = title
    const bytes = Buffer.from(JSON.stringify(document))
    await writeFile(sessionPath, bytes)
    const entry = manifest.inventory.find((entry) => entry.path === 'session.json')!
    entry.checksum = createHash('sha256').update(bytes).digest('hex')
    entry.sizeBytes = bytes.length
    if (kind !== 'empty') {
      const folder = join(directory, 'attachment')
      await mkdir(folder)
      const addedAt = '2026-01-01T00:00:00Z'
      const index: PackageAttachmentIndex = {
        schemaVersion: 1,
        revision: 1,
        projectId: manifest.source.projectId,
        sessionId: manifest.source.sessionId,
        categories: [{ id: 'cat_data', name: 'Data', createdAt: addedAt }],
        files: []
      }
      if (kind === 'html') index.introductionFormat = 'html'
      for (const [name, content] of [
        kind === 'html'
          ? ['introduction.html', '<h1>Study overview</h1>']
          : ['introduction.md', '[Read data](./measurements.txt)'],
        ['measurements.txt', 'Station measurements'],
        ['plain.txt', 'Notes'],
        ['extra.txt', 'More notes']
      ]) {
        if (kind === 'files' && name === 'introduction.md') continue
        await writeFile(join(folder, name), content)
        index.files.push({
          id: 'att_' + index.files.length,
          name,
          originalName: name,
          addedAt,
          categoryId: name === 'measurements.txt' ? 'cat_data' : null,
          size: Buffer.byteLength(content),
          sha256: createHash('sha256').update(content).digest('hex'),
          mimeType: name.endsWith('.html')
            ? 'text/html'
            : name.endsWith('.md')
              ? 'text/markdown'
              : 'text/plain'
        })
      }
      if (kind === 'resources')
        index.resourceReferences = [
          ...['Extraction', 'Analysis', 'Reporting'].map((name) => ({
            kind: 'skill' as const,
            name,
            id: name
          })),
          ...['PubMed', 'Literature'].map((name) => ({
            kind: 'connector' as const,
            name,
            id: name
          })),
          { kind: 'specialist', id: 'missing-specialist', name: 'Unavailable specialist' }
        ]
      manifest.requiredFeatures = packageAttachmentFeatures(index)
      await writeFile(join(folder, 'attachment.json'), JSON.stringify(index))
    }
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
    const path = testInfo.outputPath(title + '.science')
    await writePackageArchive(directory, path)
    await copyFile(path, archive)
    await page.evaluate(
      (projectId) => void window.api.sessions.importPackage(projectId ? { projectId } : {}),
      projectId
    )
    const dialog = page.getByRole('dialog', { name: 'Import Session package', exact: true })
    if (options.newProject) {
      await dialog.getByRole('button', { name: 'New project', exact: true }).click()
      await dialog.getByLabel('Project name', { exact: true }).fill('Guide study')
      await dialog.getByRole('button', { name: 'Continue', exact: true }).click()
    }
    await dialog.getByRole('button', { name: 'Import', exact: true }).click()
    return dialog
  }
  const importStudy = async (title: string, kind: GuideContents): Promise<Locator> => {
    const dialog = await startImport(title, kind)
    await dialog.getByRole('button', { name: 'Open imported Session', exact: true }).click()
    if (kind === 'empty') {
      return main
        .getByTestId('conversation-composer-dock')
        .getByRole('region', { name: 'Imported research history' })
    }
    const guide = right
      .getByRole('region', { name: 'Session package guide', exact: true })
      .filter({ has: page.getByRole('heading', { name: title, exact: true }) })
    await expect(guide).toBeVisible()
    return guide
  }
  const widths = (): Promise<number[]> =>
    page.evaluate(() =>
      ['left-panel', 'main-content', 'right-panel-resizable'].map(
        (id) => document.getElementById(id)!.getBoundingClientRect().width
      )
    )
  return { page, main, right, importStudy, startImport, widths }
}

async function expectFirstImportLayout(
  widths: () => Promise<number[]>
): Promise<{ available: number; preview: number }> {
  const available = (await widths()).reduce((sum, width) => sum + width, 0)
  const preview = available * 0.3 + 1
  await expect
    .poll(widths, { timeout: 5000 })
    .toEqual([0, expect.closeTo(available - preview, 1), expect.closeTo(preview, 1)])
  return { available, preview }
}

test('first package import from Home into a new project adjusts the workspace split', async ({
  app
}, testInfo) => {
  const { page, main, importStudy, widths } = await guideFixture(app, testInfo, {
    newProject: true
  })
  await app.setMainWindowSize(1250, 906)
  await importStudy('Station measurements', 'html')
  await expect(main.locator('[data-browser-surface]')).toBeVisible()
  const frame = await introductionGuest(page)
  await expect(frame.getByRole('heading', { name: 'Study overview' })).toBeVisible()
  await expectFirstImportLayout(widths)
  await checkGuestLayout(page, frame)
  await page.screenshot({ path: testInfo.outputPath('new-project-import.png'), scale: 'css' })
})

for (const decision of ['approve', 'approve-after-resize'] as const) {
  test(`sizes the first package guide only after accepting a deferred preview change (${decision})`, async ({
    app
  }, testInfo) => {
    await app.completeOnboarding()
    const { page, main, right, startImport, widths } = await guideFixture(app, testInfo, {
      page: await app.configureFakeAgent()
    })
    await app.setMainWindowSize(1440, 900)
    await page.locator('input[type="file"][multiple]').setInputFiles({
      name: 'notes.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from('# Research notes')
    })
    await expect(page.getByRole('button', { name: 'Remove attachment notes.md' })).toBeVisible()
    await submitPromptViaUi(page, 'Review these notes.')
    await expect(main.getByText('Deterministic reply:', { exact: false })).toBeVisible()
    await main.getByRole('button', { name: 'Preview uploaded attachment notes.md' }).click()
    await right.getByRole('button', { name: 'Edit notes.md', exact: true }).click()
    await right.getByRole('textbox', { name: 'Edit notes.md source' }).fill('Unsaved findings')

    const available = (await widths()).reduce((sum, width) => sum + width, 0)
    const width = async (): Promise<number> => (await widths())[2]
    await expect.poll(width).toBeCloseTo(available * 0.4, 0)
    const original = await width()
    const dialog = await startImport('Field report', 'files')
    const confirm = page.getByTestId('discard-preview-changes-confirmation')
    await expect(confirm).toBeVisible()
    await expect(page.locator('#left-panel')).toHaveJSProperty('clientWidth', 0)
    await expect.poll(width).toBeCloseTo(original, 0)
    const discard = confirm.getByRole('button', { name: 'Discard changes' })
    if (decision === 'approve') {
      await app.setMainWindowSize(1250, 900)
      await expect.poll(width).toBeLessThan(original - 1)
    }
    let userWidth = original
    if (decision === 'approve-after-resize') {
      await page.locator('[aria-label="Resize right panel"]').evaluate((element) => {
        element.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', bubbles: true })
        )
      })
      await expect.poll(width).toBeGreaterThan(original + 1)
      userWidth = await width()
    }
    await page.screenshot({ path: testInfo.outputPath('before-approval.png'), scale: 'css' })
    await discard.click()
    await expect(confirm).toBeHidden()
    if (await dialog.isVisible())
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(right.getByRole('heading', { name: 'Field report' })).toBeVisible()
    if (decision === 'approve') {
      await expectFirstImportLayout(widths)
    } else {
      await expect.poll(width, { timeout: 5000 }).toBeCloseTo(userWidth, 0)
    }
    await page.screenshot({ path: testInfo.outputPath(`after-${decision}.png`), scale: 'css' })
  })
}

test('package guide: first reading and inline actions without an attachment index', async ({
  app
}, testInfo) => {
  const { main, importStudy } = await guideFixture(app, testInfo)
  const guide = await importStudy('Field report', 'markdown')
  const title = guide.getByRole('heading', { name: 'Field report' })
  const messageButton = guide.getByRole('button', { name: 'Open conversation', exact: true })
  const readOnly = guide.getByText('Read-only Session', { exact: true })
  expect(await messageButton.evaluate((el) => el.getBoundingClientRect().right)).toBeLessThan(
    await readOnly.evaluate((el) => el.getBoundingClientRect().left)
  )
  expect(
    await readOnly.evaluate((el) => {
      const header = el.closest('header')!
      const right =
        header.getBoundingClientRect().right - parseFloat(getComputedStyle(header).paddingRight)
      return Math.abs(right - el.getBoundingClientRect().right)
    })
  ).toBeLessThan(1)
  expect(
    await messageButton.evaluate((el) => el.getBoundingClientRect().top)
  ).toBeGreaterThanOrEqual(await title.evaluate((el) => el.getBoundingClientRect().bottom))

  await expect(main.getByRole('tab', { name: 'introduction.md', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  await main.getByRole('link', { name: 'Read data' }).click()
  await expect(main.getByRole('tab', { name: 'measurements.txt', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  const empty = await importStudy('No introduction', 'empty')
  for (const name of ['Discuss', 'View replay', 'Generate research film', 'Fork to continue']) {
    await expect(empty.getByRole('button', { name, exact: true })).toBeVisible()
  }
  await expect(empty.getByRole('button', { name: 'Session package guide' })).toHaveCount(0)
  await expect(app.page.getByRole('tab', { name: /Session package guide/ })).toHaveCount(1)
  await expect(guide).toBeVisible()
  await expect(main.getByRole('tab', { name: 'No introduction', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  )
})

test('package guide: preserves the user split and source actions across two imports', async ({
  app
}, testInfo) => {
  const { page, main, right, importStudy, widths } = await guideFixture(app, testInfo)
  await app.setMainWindowSize(1440, 900)
  await expect(page.locator('#left-panel')).toBeVisible()
  const first = await importStudy('First study', 'files')
  const { available, preview } = await expectFirstImportLayout(widths)

  await page.screenshot({ path: testInfo.outputPath('first-import.png'), scale: 'css' })
  await page.getByRole('button', { name: 'Expand sidebar panel' }).click()
  await expect.poll(async () => (await widths())[0]).toBeCloseTo(available * 0.16, 1)
  await page.getByRole('separator', { name: 'Resize right panel' }).press('ArrowLeft')
  await expect.poll(async () => (await widths())[2]).toBeGreaterThan(preview + 1)
  const adjusted = await widths()
  const second = await importStudy('Second study', 'files')
  // Preview activation rounds the remembered width to a CSS pixel.
  await expect.poll(async () => (await widths()).map(Math.round)).toEqual(adjusted.map(Math.round))
  await page.screenshot({ path: testInfo.outputPath('second-import.png'), scale: 'css' })
  await right.getByRole('tab', { name: /Session package guide · First study/ }).click()
  await expect(main.getByRole('tab', { name: 'Second study', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  await first.getByRole('button', { name: 'Open conversation' }).click()
  await expect(main.getByRole('tab', { name: 'First study', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  await right.getByRole('tab', { name: /Session package guide · Second study/ }).click()
  await expect(second).toBeVisible()
  await main
    .getByRole('region', { name: 'Imported research history' })
    .getByRole('button', { name: 'Session package guide', exact: true })
    .click()
  await first.getByRole('button', { name: 'View replay', exact: true }).click()
  await expect(page.getByTestId('replay-information-trigger')).toContainText('First study')
  if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1')
    await page.screenshot({ path: testInfo.outputPath('guide-sources.png') })
})

test('package guide: waterfall, pinned headings and a visible last-row warning', async ({
  app
}, testInfo) => {
  const { page, importStudy } = await guideFixture(app, testInfo)
  const guide = await importStudy('Package resources', 'resources')
  const guideRows = guide.getByRole('list').first().locator(':scope > li')
  const rowOrder = ['Files', 'Skills', 'Connectors', 'Specialists']
  await expect(guideRows).toHaveCount(rowOrder.length)
  const files = guideRows.first()
  const toggle = files.getByRole('button', { name: 'Files', exact: true })
  const file = files.getByRole('button', { name: 'plain.txt' })
  await expect(file).toBeVisible()
  await toggle.click()
  await expect(file).toBeHidden()
  await toggle.click()
  await expect(file).toBeVisible()
  const guideFooter = guide.locator('footer')
  const guideHeader = guide.locator('header')
  const scrollport = guide.locator('[data-slot="scroll-area-viewport"]')
  await page.setViewportSize({ width: 1640, height: 980 })
  const resourceLayout = (): Promise<string> =>
    guideRows.evaluateAll((rows) => {
      const [skills, connectors, specialists] = rows
        .slice(1)
        .map((row) => row.getBoundingClientRect())
      if (skills.left === connectors.left && skills.left === specialists.left) return 'stacked'
      const shorter = skills.height < connectors.height ? skills : connectors
      if (
        skills.top !== connectors.top ||
        Math.abs(specialists.left - shorter.left) > 1 ||
        Math.abs(specialists.top - shorter.bottom - 12) > 1
      )
        return 'unsettled'
      return shorter === skills ? 'below skills' : 'below connectors'
    })
  await expect.poll(resourceLayout).toBe('below connectors')
  const skillsToggle = guide.getByRole('button', { name: 'Skills', exact: true })
  await skillsToggle.click()
  await expect.poll(resourceLayout).toBe('below skills')
  await skillsToggle.click()
  await expect.poll(resourceLayout).toBe('below connectors')
  const scrollIntoGroup = async (name: string, offset: number): Promise<void> => {
    await guideRows
      .filter({ has: page.getByRole('heading', { name, exact: true }) })
      .evaluate((row, pixels) => {
        const viewport = row.closest('[data-slot="scroll-area-viewport"]')!
        viewport.scrollTop +=
          row.getBoundingClientRect().top - viewport.getBoundingClientRect().top + pixels
      }, offset)
  }
  const headingOffset = (name: string): Promise<number> =>
    guide.getByRole('heading', { name, exact: true }).evaluate((heading) => {
      const viewport = heading.closest('[data-slot="scroll-area-viewport"]')!
      return Math.round(heading.getBoundingClientRect().top - viewport.getBoundingClientRect().top)
    })
  const checkStickyCorners = async (file: string, names: string[]): Promise<void> => {
    const screenshot = await page.screenshot({
      path: testInfo.outputPath(file),
      animations: 'disabled',
      scale: 'css'
    })
    const { data, info } = await sharp(screenshot)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    const y = Math.round((await scrollport.boundingBox())!.y) + 2
    const pixel = (x: number): Buffer => {
      const start = (y * info.width + Math.round(x)) * info.channels
      return data.subarray(start, start + info.channels)
    }
    for (const name of names) {
      const row = guideRows.filter({ has: page.getByRole('heading', { name, exact: true }) })
      const { x, width } = (await row.boundingBox())!
      const gutter = pixel(x - 4)
      expect(pixel(x + 16), name).not.toEqual(gutter)
      expect(pixel(Math.floor(x)), name).toEqual(gutter)
      expect(pixel(Math.ceil(x + width) - 1), name).toEqual(gutter)
    }
  }
  await page.setViewportSize({ width: 1640, height: 440 })
  await scrollIntoGroup('Skills', 48)
  expect(await headingOffset('Skills')).toBe(0)
  expect(await headingOffset('Connectors')).toBe(0)
  await checkStickyCorners('guide-sticky-columns.png', ['Skills', 'Connectors'])
  await page.setViewportSize({ width: 1640, height: 400 })
  await scrollIntoGroup('Skills', 96)
  expect(await headingOffset('Skills')).toBe(0)
  expect(await headingOffset('Connectors')).toBeLessThan(0)
  await page.setViewportSize({ width: 1040, height: 400 })
  await expect.poll(resourceLayout).toBe('stacked')
  for (const name of rowOrder) {
    await scrollIntoGroup(name, 20)
    expect(await headingOffset(name)).toBe(0)
  }
  await scrollport.evaluate((el) => (el.scrollTop = 0))
  await page.setViewportSize({ width: 1040, height: 520 })
  await expect
    .poll(() => scrollport.evaluate((el) => el.scrollHeight - el.clientHeight))
    .toBeGreaterThan(0)
  const introduction = guide.getByRole('button', { name: 'introduction.md', exact: true })
  await expect(introduction).toBeVisible()
  const introBounds = await introduction.boundingBox()
  const top = await guideHeader.boundingBox()
  const bottom = await guideFooter.boundingBox()
  await scrollIntoGroup('Files', 72)
  expect(await headingOffset('Files')).toBe(0)
  expect(await headingOffset('Data')).toBeLessThan(0)
  await checkStickyCorners('guide-sticky-files.png', ['Files'])
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(page.locator('html')).toHaveClass(/\bdark\b/)
  await checkStickyCorners('guide-sticky-files-dark.png', ['Files'])
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(page.locator('html')).not.toHaveClass(/\bdark\b/)
  await scrollIntoGroup('Skills', -30)
  expect(await headingOffset('Files')).toBeLessThan(0)
  expect(await headingOffset('Skills')).toBeGreaterThan(0)
  await scrollport.hover()
  await page.mouse.wheel(0, 900)
  await expect.poll(() => scrollport.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  await expect
    .poll(() => scrollport.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
    .toBeLessThanOrEqual(1)
  await expect(guideFooter).toBeInViewport({ ratio: 0.99 })
  expect(await introduction.boundingBox()).toEqual(introBounds)
  await expect(introduction).toBeInViewport({ ratio: 0.99 })
  expect(await guideHeader.boundingBox()).toEqual(top)
  expect(await guideFooter.boundingBox()).toEqual(bottom)
  const missing = guide.getByRole('button', { name: 'Unavailable specialist' })
  await missing.click()
  const warning = guide.getByText('Unavailable', { exact: true })
  await expect(warning).toBeInViewport({ ratio: 1 })
  await expect(guide.getByRole('button', { name: 'Retry' })).toBeInViewport({ ratio: 0.99 })
  await expect(guide.getByRole('heading', { name: 'Files', exact: true })).not.toBeInViewport()
  if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1')
    await page.screenshot({ path: testInfo.outputPath('guide-warning.png') })
  await guide.getByRole('button', { name: 'Dismiss error' }).click()
  await expect(warning).toHaveCount(0)
})

test('package guide: opens the imported HTML chart, reuses moved tabs and reopens closed files', async ({
  app
}, testInfo) => {
  const reportTitle = '研究肝囊肿生成和消散的影响因素与变化趋势'
  const fixture = resolve('e2e/fixtures/package-introduction')
  const html = await readFile(join(fixture, 'introduction.html'), 'utf8')
  const {
    page,
    projectId,
    dialog: editor
  } = await openIntroductionExport(app, reportTitle, 'legacy-report', html)
  const format = editor.getByRole('combobox', { name: 'Introduction format' })
  await expect(format).toHaveText('md')
  await expect
    .poll(() => visibleSource(editor.getByRole('textbox', { name: 'introduction.md' })))
    .toBe('')
  await format.click()
  await page.getByRole('option', { name: 'html', exact: true }).click()
  const source = editor.getByRole('textbox', { name: 'introduction.html' })
  await expect.poll(() => pageSource(source)).toBe(html)
  await source.press('ControlOrMeta+Home')
  await expect(editor.locator('iframe')).toHaveCount(0)
  const png = testInfo.outputPath('figure.png')
  await sharp(
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" rx="5" fill="#e9f2f2"/><path d="M6 33L22 29L38 21L54 18L73 7" fill="none" stroke="seagreen" stroke-width="3"/></svg>'
    )
  )
    .png()
    .toFile(png)
  const chooser = page.waitForEvent('filechooser')
  await editor.getByRole('button', { name: 'Upload files', exact: true }).click()
  await (await chooser).setFiles([join(fixture, 'example_data.csv'), png])
  await expect(editor.getByText('example_data.csv', { exact: true })).toBeVisible()
  await editor.getByRole('button', { name: 'Choose save location…' }).click()
  await expect(editor.getByText('Session package exported', { exact: true })).toBeVisible()
  await editor.getByRole('button', { name: 'Close', exact: true }).click()
  await page.evaluate(
    (projectId) => void window.api.sessions.importPackage({ projectId }),
    projectId
  )
  const importing = page.getByRole('dialog', { name: 'Import Session package', exact: true })
  await expect(importing.locator('code')).toHaveText('introduction.html')
  await importing.screenshot({ path: testInfo.outputPath('html-import-preview.png') })
  await importing.getByRole('button', { name: 'Import', exact: true }).click()
  await importing.getByRole('button', { name: 'Open imported Session', exact: true }).click()

  const panel = page.locator('#main-content')
  const right = page.locator('#right-panel')
  const guide = right.getByRole('region', { name: 'Session package guide' })
  await expect(guide).toBeVisible()
  const note = panel.getByRole('tab', { name: 'introduction.html', exact: true })
  await expect(note).toHaveAttribute('aria-selected', 'true')
  const title = guide.getByRole('heading', { name: reportTitle })
  await expect(title).toBeVisible()
  await expect(title).toHaveAttribute('title', reportTitle)
  expect(
    await title.evaluate(
      (el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight
    )
  ).toBe(true)
  const cardStyle = (card: Locator): Promise<Record<string, string | number>> =>
    card.evaluate((element) => {
      const { backgroundColor, borderRadius, boxShadow } = getComputedStyle(element)
      const host = element.parentElement!.getBoundingClientRect()
      const card = element.getBoundingClientRect()
      return {
        backgroundColor,
        borderRadius,
        boxShadow,
        left: Math.round(card.left - host.left),
        right: Math.round(host.right - card.right),
        bottom: Math.round(host.bottom - card.bottom)
      }
    })
  const introductionStyle = await cardStyle(panel.getByTestId('preview-card'))
  expect(introductionStyle.bottom).toBeGreaterThanOrEqual(1)
  expect(await cardStyle(right.getByRole('tabpanel', { name: 'Session package guide' }))).toEqual(
    introductionStyle
  )
  await expect(panel.locator('[data-browser-navigation]')).toBeVisible()
  const frame = await introductionGuest(page)
  await checkGuestLayout(page, frame)
  await expect(frame.locator('svg polyline')).toHaveCount(2)
  await expect(frame.locator('svg polyline').first()).toBeVisible()
  await expect(frame.locator('#reading')).toContainText('1.8 cm')
  if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1')
    await page.screenshot({ path: testInfo.outputPath('first-import-html.png'), scale: 'css' })
  await clickIntroductionLink(page, frame.getByRole('button', { name: 'Millimeters', exact: true }))
  await expect(frame.locator('#reading')).toContainText('18 mm')
  const figure = frame.locator('img[alt="Seedling height trend"][role="link"]')
  await expect(figure).toHaveJSProperty('naturalWidth', 80)
  await figure.evaluate((image: HTMLImageElement) => image.click())
  await checkGuestLayout(page, frame)
  const heading = await frame.locator('h1').boundingBox()
  expect(heading!.x + heading!.width).toBeLessThanOrEqual(await frame.evaluate(() => innerWidth))
  await frame.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  )
  await writeFile(
    testInfo.outputPath('workspace-introduction.png'),
    await app.captureBrowserViewport()
  )
  await expect(note).toHaveAttribute('aria-selected', 'true')
  await clickIntroductionLink(page, frame.locator('img[alt="View data"]'))
  const imageTab = panel.getByRole('tab', { name: 'figure.png', exact: true })
  await expect(panel.getByRole('tab', { name: 'example_data.csv', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  const table = panel.getByRole('tabpanel')
  await expect(table.getByText('natural_light_cm', { exact: true })).toBeVisible()
  await expect(table.getByText('5.6', { exact: true })).toBeVisible()
  await expect(table.getByText('3.8', { exact: true })).toBeVisible()
  await expect(imageTab).toHaveCount(0)
  await note.click()
  await clickIntroductionLink(page, figure)
  await expect(imageTab).toHaveAttribute('aria-selected', 'true')
  await expect(panel.getByRole('img', { name: 'figure.png', exact: true })).toHaveJSProperty(
    'naturalWidth',
    80
  )
  await note.click()
  await expect(note).toHaveAttribute('aria-selected', 'true')
  await expect(frame.getByRole('heading', { name: 'Seedling growth over six days' })).toBeVisible()
  await expect(frame.getByRole('button', { name: 'Millimeters' })).toBeVisible()
  // The authored page cannot initiate an import with script-created files.
  await frame.locator('body').evaluate((body) => {
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(new File(['untrusted'], 'synthetic.science'))
    for (const type of ['dragenter', 'dragover', 'drop']) {
      body.dispatchEvent(new DragEvent(type, { bubbles: true, dataTransfer }))
    }
  })
  await expect(page.getByTestId('workspace-package-overlay')).toBeHidden()
  await expect(importing).toBeHidden()
  // Start directly inside each document, without crossing the tab strip.
  const cdp = await page.context().newCDPSession(page)
  const drag = nativePackageDrag(cdp)
  for (const [name, target] of [
    ['introduction', page.locator('webview:visible')],
    ['guide', guide]
  ] as const) {
    // Raw CDP drag events skip Playwright's hit testing after a tab switch.
    await target.hover({ trial: true })
    await drag(target, 'dragEnter')
    await drag(target, 'dragOver')
    await expect(page.getByTestId('workspace-package-overlay')).toBeVisible({ timeout: 4000 })
    await writeFile(testInfo.outputPath(`${name}-package.png`), await app.captureBrowserViewport())
    if (name === 'introduction') {
      // CDP routes drag events to a single renderer until the next dragEnter.
      // Chromium enters the host once the guest stops accepting pointer events.
      await expect(target).toHaveCSS('pointer-events', 'none')
      await drag(target, 'dragEnter')
      await drag(target, 'dragOver')
    }
    await drag(target, 'drop')
    await expect(importing.getByRole('button', { name: 'Import', exact: true })).toBeVisible()
    await importing.getByRole('button', { name: 'Cancel', exact: true }).click()
    await importing.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(importing).toBeHidden()
  }
  await cdp.detach()
  await expect(guide).not.toContainText(/Center pane|Right pane/)
  const csv = { name: 'example_data.csv', exact: true }
  await guide.getByRole('button', csv).click()
  await panel.getByRole('tab', csv).dragTo(right.getByTestId('preview-tab-strip'))
  const moved = right.getByRole('tab', csv)
  await expect(moved).toHaveAttribute('aria-selected', 'true')
  await note.click()
  const guideTab = right.getByRole('tab', { name: 'Session package guide' })
  await guideTab.click()
  await guide.getByRole('button', csv).click()
  await expect(moved).toHaveAttribute('aria-selected', 'true')
  await expect(note).toHaveAttribute('aria-selected', 'true')
  await guideTab.click()
  await clickIntroductionLink(page, frame.locator('img[alt="View data"]'))
  await expect(moved).toHaveAttribute('aria-selected', 'true')
  await expect(note).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tab', csv)).toHaveCount(1)
  if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1')
    await page.screenshot({ path: testInfo.outputPath('moved-attachment.png') })
  await guideTab.click()
  await guide.getByRole('button', { name: 'Open conversation', exact: true }).click()
  await expect(panel.getByRole('region', { name: 'Imported research history' })).toBeVisible()

  // Moving the source or the guide must not change where a target belongs.
  await right.getByRole('button', { name: 'Close preview of example_data.csv' }).click()
  await note.dragTo(right.getByTestId('preview-tab-strip'))
  const rightNote = right.getByRole('tab', { name: 'introduction.html', exact: true })
  await expect(rightNote).toHaveAttribute('aria-selected', 'true')
  const movedDataLink = (await introductionGuest(page)).locator('img[alt="View data"]')
  await clickIntroductionLink(page, movedDataLink)
  await expect(panel.getByRole('tab', csv)).toHaveAttribute('aria-selected', 'true')
  await expect(rightNote).toHaveAttribute('aria-selected', 'true')
  await guideTab.dragTo(panel.getByTestId('conversation-tab-strip'))
  const centerGuide = panel.getByRole('region', { name: 'Session package guide' })
  await centerGuide.getByRole('button', { name: 'introduction.html' }).click()
  await expect(rightNote).toHaveAttribute('aria-selected', 'true')
  await centerGuide.getByRole('button', { name: 'Open conversation', exact: true }).click()
  await panel
    .getByRole('tab', { name: reportTitle, exact: true })
    .dragTo(right.getByTestId('preview-tab-strip'))
  await panel.getByRole('tab', { name: 'Session package guide' }).click()
  await rightNote.click()
  await centerGuide.getByRole('button', { name: 'Open conversation', exact: true }).click()
  await expect(right.getByRole('region', { name: 'Imported research history' })).toBeVisible()
  await expect(centerGuide).toBeVisible()
  expect(await cardStyle(panel.getByRole('tabpanel', { name: 'Session package guide' }))).toEqual(
    introductionStyle
  )
})

async function checkAttachmentPreview(
  button: Locator,
  filename: string,
  check: (dialog: Locator) => Promise<void>,
  close: 'button' | 'Escape' = 'button'
): Promise<void> {
  const page = button.page()
  const preview = page.getByRole('dialog', { name: `Preview ${filename}`, exact: true })
  await button.click()
  await check(preview)
  if (close === 'Escape') await page.keyboard.press('Escape')
  else await preview.getByRole('button', { name: `Close preview of ${filename}` }).click()
  await expect(preview).toBeHidden()
  await expect(button).toBeFocused()
}

async function expectAttachmentActions(
  actions: Locator,
  count: number,
  size: number,
  gap: number
): Promise<void> {
  const buttons = actions.locator('button')
  await expect(buttons).toHaveCount(count)
  await expect(actions).toHaveCSS('column-gap', gap + 'px')
  for (const button of await buttons.all()) {
    await expect(button).toHaveCSS('width', size + 'px')
    await expect(button).toHaveCSS('height', size + 'px')
  }
}

test('commits supplemental files and Markdown only after confirming the package selection', async ({
  app
}, testInfo) => {
  test.setTimeout(120000)
  const first = await app.completeOnboarding()
  const projectId = await first.evaluate(
    async () => (await window.api.projects.create({ name: 'Package attachments' })).id
  )
  const sessionId = 'attachment-example'
  const page = await app.restartWithSessionFixture({
    id: sessionId,
    projectId,
    title: 'Package attachments',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 1
  })
  const archive = await app.configureSessionPackageDialogs()
  await app.isolatedDataRoot()
  await page.setViewportSize({ width: 1200, height: 800 })
  await startFixtureExport(page, projectId, sessionId)
  const dialog = page.getByRole('dialog', { name: 'Export Session package', exact: true })
  await expect(dialog).toBeVisible()
  const attachments = dialog.getByRole('button', { name: 'Attachments', exact: true })
  const attachmentsHelp = dialog.getByRole('button', { name: 'Help for Attachments' })
  const attachmentsPurpose =
    'These supplemental files and resources were shared with the research package to help you review the methods and results.'
  const attachmentsWithNote = `${attachmentsPurpose} Open introduction.md for notes on what is included and how to use it.`
  await attachmentsHelp.hover({ timeout: 5000 })
  await expect(page.getByRole('tooltip')).toHaveText(attachmentsPurpose)
  await attachmentsHelp.click()
  const editor = dialog.getByRole('textbox', { name: 'introduction.md', exact: true })
  const upload = dialog.getByRole('button', { name: 'Upload files', exact: true })
  const source = dialog.getByRole('radio', { name: 'Source', exact: true })
  const preview = dialog.getByRole('radio', { name: 'Preview', exact: true })
  const resize = dialog.getByRole('separator', { name: 'Resize attachments panel' })
  await expect(attachments).toHaveAttribute('aria-expanded', 'false')
  await expect(editor).toBeHidden()
  await expect(resize).toBeHidden()
  const expectAttachmentsAtTop = async (): Promise<void> => {
    await expect
      .poll(() =>
        attachments.evaluate((button) => {
          const section = button.closest('section')!.getBoundingClientRect()
          const body = button.closest<HTMLElement>('[data-workflow-body]')!
          const panel = body.closest<HTMLElement>('[role="dialog"]')!
          const limit = parseFloat(getComputedStyle(panel).maxHeight)
          const { paddingBottom } = getComputedStyle(body)
          const bodyBounds = body.getBoundingClientRect()
          return Math.max(
            Math.abs(limit - panel.getBoundingClientRect().height),
            Math.abs(section.top - bodyBounds.top - 8),
            Math.abs(bodyBounds.bottom - parseFloat(paddingBottom) - section.bottom)
          )
        })
      )
      .toBeLessThanOrEqual(1)
  }
  await attachments.click()
  await expect(source).toBeChecked()
  await expectAttachmentsAtTop()
  const sectionBorder = await attachments.evaluate(
    (button) => getComputedStyle(button.closest('section')!).borderBottomColor
  )
  await expect(attachments).toHaveCSS('border-bottom-color', sectionBorder)
  await editor.hover()
  await expect(attachments).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await attachments.hover()
  await expect(attachments).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(attachments).toHaveCSS('background-clip', 'border-box')
  await expect(editor).toHaveCSS('border-top-width', '0px')
  const viewSwitch = dialog.getByRole('radiogroup', { name: 'introduction.md', exact: true })
  await expect(viewSwitch).toHaveCSS('border-top-width', '0px')
  const switchBounds = (await viewSwitch.boundingBox())!
  const sourceBounds = (await source.boundingBox())!
  const editorBounds = (await editor.boundingBox())!
  const uploadBounds = (await upload.boundingBox())!
  const previewBounds = (await preview.boundingBox())!
  expect(sourceBounds.x).toBe(switchBounds.x)
  expect(sourceBounds.y).toBe(switchBounds.y)
  expect(sourceBounds.height).toBe(switchBounds.height)
  expect(previewBounds.x + previewBounds.width).toBe(switchBounds.x + switchBounds.width)
  expect(uploadBounds.x).toBeGreaterThan(editorBounds.x + editorBounds.width)
  expect(previewBounds.y + previewBounds.height).toBeLessThan(editorBounds.y)
  const dragResizeHandle = async (distance: number): Promise<void> => {
    await resize.hover()
    const handleBounds = (await resize.boundingBox())!
    const x = handleBounds.x + handleBounds.width / 2
    const y = handleBounds.y + handleBounds.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x, y + distance, { steps: 7 })
  }
  await resize.scrollIntoViewIfNeeded()
  await dragResizeHandle(56)
  await page.mouse.up()
  await expect.poll(async () => (await editor.boundingBox())!.height).toBe(editorBounds.height + 56)
  await page.setViewportSize({ width: 1200, height: 620 })
  const scrollBody = dialog.locator('[data-workflow-body]')
  await scrollBody.evaluate((body) => {
    body.scrollTop = body.scrollHeight
  })
  await resize.scrollIntoViewIfNeeded()
  const scrollBeforeResize = await scrollBody.evaluate((body) => body.scrollTop)
  await dragResizeHandle(48)
  try {
    await expect
      .poll(() => scrollBody.evaluate((body) => body.scrollTop), { timeout: 5000 })
      .toBeGreaterThan(scrollBeforeResize)
  } finally {
    await page.mouse.up()
  }
  await page.setViewportSize({ width: 1200, height: 800 })
  await fillSource(editor, 'Methods draft')
  await attachments.click()
  await expect(editor).toBeHidden()
  await attachments.click()
  await expect.poll(() => visibleSource(editor)).toBe('Methods draft')
  await expectAttachmentsAtTop()
  await expect
    .poll(async () => Math.abs((await editor.boundingBox())!.height - editorBounds.height))
    .toBeLessThanOrEqual(1)
  const replaceNoteLabel = 'Choose a local .md file to replace the contents of introduction.md'
  const replaceNote = dialog.getByRole('button', { name: replaceNoteLabel, exact: true })
  await expect(replaceNote).toBeVisible({ timeout: 5000 })
  expect((await replaceNote.boundingBox())!.x).toBeGreaterThan((await preview.boundingBox())!.x)
  await replaceNote.hover()
  await expect(page.getByRole('tooltip')).toHaveText(replaceNoteLabel)
  const notePath = join(dirname(archive), 'author-notes.md')
  await writeFile(notePath, 'Supplemental methods')
  const noteChooserPromise = page.waitForEvent('filechooser')
  await replaceNote.click()
  const noteChooser = await noteChooserPromise
  expect(noteChooser.isMultiple()).toBe(false)
  expect(await noteChooser.element().getAttribute('accept')).toBe('.md')
  await noteChooser.setFiles(notePath)
  await expect.poll(() => visibleSource(editor)).toBe('Supplemental methods')
  if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1') {
    const invalidChooser = page.waitForEvent('filechooser')
    await replaceNote.click()
    await (
      await invalidChooser
    ).setFiles({
      name: 'invalid-note.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Not a Markdown file')
    })
    const noteAlert = dialog.getByRole('alert').filter({ hasText: replaceNoteLabel })
    await expect(noteAlert).toBeVisible()
    await expectAlertSurface(page, noteAlert.locator('xpath=ancestor::section[1]'), 'warning')
    await noteAlert.scrollIntoViewIfNeeded()
    const noticeBounds = (await noteAlert.boundingBox())!
    expect(noticeBounds.y + noticeBounds.height).toBeLessThan((await editor.boundingBox())!.y)
    await dialog.screenshot({ path: testInfo.outputPath('note-editor-error.png') })
    await attachments.click()
    await expect(editor).toBeHidden()
    await expect(noteAlert).toBeHidden()
    await dialog.screenshot({ path: testInfo.outputPath('note-editor-collapsed.png') })
    await attachments.click()
    await noteAlert.locator('..').getByRole('button', { name: 'Dismiss', exact: true }).click()

    await page.evaluate(() => {
      const slice = File.prototype.slice
      File.prototype.slice = function (...args: Parameters<File['slice']>) {
        if (this.name === 'unreadable-note.md') {
          File.prototype.slice = slice
          throw new Error('Fixture: unable to read the replacement note')
        }
        return slice.apply(this, args)
      }
    })
    await noteChooser.element().setInputFiles({
      name: 'unreadable-note.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from('Replacement text')
    })
    const uploadFailure = dialog
      .locator('[data-alert-level="error"]')
      .filter({ hasText: 'Check the selected files and try again.' })
    await expectAlertSurface(page, uploadFailure, 'error')
    await uploadFailure.scrollIntoViewIfNeeded()
    await expect.poll(() => visibleSource(editor)).toBe('Supplemental methods')
    await dialog.screenshot({ path: testInfo.outputPath('note-editor-upload-failure.png') })
    await uploadFailure.getByRole('button', { name: 'Dismiss', exact: true }).click()
  }
  await dialog.getByRole('button', { name: 'Help for introduction.md' }).click()
  const introductionHelp = page.getByRole('dialog', { name: 'Help for introduction.md' })
  await expect(introductionHelp).toContainText(
    'It opens automatically when readers open the imported conversation.'
  )
  await expect(introductionHelp).toContainText(
    'For images or resources outside the package, use a full HTTPS URL that readers can access.'
  )
  await page.keyboard.press('Escape')
  await expect(introductionHelp).toBeHidden()
  await attachmentsHelp.hover()
  await expect(page.getByRole('tooltip')).toHaveText(attachmentsWithNote)
  await preview.click()
  await expect(preview).toBeChecked()
  await expect(dialog.getByRole('region', { name: 'Preview' })).toContainText(
    'Supplemental methods'
  )
  await source.click()
  await expect(source).toBeChecked()
  await expect.poll(() => visibleSource(editor)).toBe('Supplemental methods')
  await upload.hover()
  await expect(page.getByRole('tooltip')).toContainText(
    'Add up to 1000 files to the package, including the introduction.'
  )
  await expect(page.getByRole('tooltip')).toContainText(
    'Upload or drop folders to keep up to four folder levels. Files in deeper folders appear directly in the fourth level.'
  )
  if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1')
    await page.screenshot({ path: testInfo.outputPath('files-limit-tip.png') })
  const newCategory = dialog.getByRole('button', { name: 'New category', exact: true })
  const filesPanel = dialog.getByRole('tabpanel', { name: 'Files', exact: true })
  const newCategoryInput = filesPanel.getByRole('textbox', { name: 'Category', exact: true })
  const confirmCategory = filesPanel.getByRole('button', { name: 'Confirm', exact: true })
  const cancelCategory = filesPanel.getByRole('button', { name: 'Cancel', exact: true })
  await newCategory.click()
  await expect(newCategoryInput).toBeFocused()
  await expect(confirmCategory).toBeDisabled()
  await expect(newCategoryInput).toHaveCSS('height', '28px', { timeout: 5000 })
  await expect(newCategoryInput).toHaveCSS('border-top-width', '1px')
  const categoryInputRadius = await newCategoryInput.evaluate(
    (element) => getComputedStyle(element).borderRadius
  )
  await newCategoryInput.press('Escape')
  await expect(newCategoryInput).toHaveCount(0)
  await expect(newCategory).toBeFocused()
  await newCategory.click()
  await newCategoryInput.fill('Discarded category')
  await expect(confirmCategory.locator('svg.lucide-check')).toBeVisible()
  await expect(cancelCategory.locator('svg.lucide-x')).toBeVisible()
  await expect(cancelCategory).toHaveAttribute('data-variant', 'secondary')
  await expect(cancelCategory.locator('..')).toHaveCSS('column-gap', '4px')
  const restingCancelBackground = await cancelCategory.evaluate(
    (button) => getComputedStyle(button).backgroundColor
  )
  await confirmCategory.hover()
  await expect(page.getByRole('tooltip')).toHaveText('Confirm')
  const cancelCategoryBounds = (await cancelCategory.boundingBox())!
  await page.mouse.move(
    cancelCategoryBounds.x + cancelCategoryBounds.width / 2,
    cancelCategoryBounds.y + cancelCategoryBounds.height / 2,
    { steps: 12 }
  )
  await expect(page.getByRole('tooltip')).toHaveText('Cancel')
  await expect(cancelCategory).not.toHaveCSS('background-color', restingCancelBackground)
  await cancelCategory.click()
  await expect(newCategoryInput).toHaveCount(0)
  await expect(newCategory).toBeFocused()
  await expect(filesPanel.getByRole('button', { name: 'Discarded category' })).toHaveCount(0)
  const createCategory = async (name: string): Promise<void> => {
    await newCategory.click()
    await expect(newCategoryInput).toHaveValue('')
    await newCategoryInput.fill(name)
    expect((await confirmCategory.boundingBox())!.x).toBeGreaterThan(
      (await newCategoryInput.boundingBox())!.x
    )
    await confirmCategory.click()
    await expect(newCategoryInput).toHaveCount(0)
  }
  await createCategory('Existing')
  await createCategory('Data')
  const categoryRows = filesPanel.locator('[data-attachment-category-id]')
  await expect(
    categoryRows.first().getByRole('button', { name: 'Data', exact: true })
  ).toBeVisible()
  const existingRow = categoryRows.filter({
    has: page.getByRole('button', { name: 'Existing', exact: true })
  })
  await existingRow.getByRole('button', { name: 'Delete category', exact: true }).click()
  await page
    .getByRole('dialog', { name: 'Delete “Existing”?', exact: true })
    .getByRole('button', { name: 'Delete', exact: true })
    .click()
  await expect(existingRow).toHaveCount(0)
  const dataCategory = categoryRows.first().getByRole('button', { name: 'Data', exact: true })
  const newSubcategory = categoryRows.first().getByRole('button', { name: 'New subcategory' })
  await dataCategory.hover()
  await newSubcategory.click()
  await newCategoryInput.fill('Discarded subcategory')
  await cancelCategory.click()
  await expect(newCategoryInput).toHaveCount(0)
  await expect(newSubcategory).toBeFocused()
  await expect(filesPanel.getByRole('button', { name: 'Discarded subcategory' })).toHaveCount(0)
  await newSubcategory.click()
  await expect(newCategoryInput).toHaveValue('')
  await newCategoryInput.press('Tab')
  await expect(cancelCategory).toBeFocused()
  await expect(page.getByRole('tooltip')).toHaveText('Cancel')
  await page.keyboard.press('Escape')
  await expect(newCategoryInput).toHaveCount(0)
  await expect(newSubcategory).toBeFocused()
  await expect(dialog).toBeVisible()
  const categoryActions = categoryRows.first().locator('[data-slot="attachment-row-actions"]')
  const categoryHeader = categoryActions.locator('..')
  await newCategory.focus()
  await newCategory.hover()
  await expect(categoryActions).toHaveCSS('opacity', '0')
  const restingCategoryBackground = await categoryHeader.evaluate(
    (header) => getComputedStyle(header).backgroundColor
  )
  await dataCategory.hover()
  await expect(categoryActions).toHaveCSS('opacity', '1')
  await expect(categoryHeader).not.toHaveCSS('background-color', restingCategoryBackground)
  await expectAttachmentActions(categoryActions, 4, 28, 4)
  await categoryHeader.screenshot({ path: testInfo.outputPath('category-row.png') })
  const headerBounds = (await categoryHeader.boundingBox())!
  const actionBounds = (await categoryActions.boundingBox())!
  expect(actionBounds.x + actionBounds.width).toBeLessThanOrEqual(
    headerBounds.x + headerBounds.width
  )
  const categoryEditor = dialog.getByRole('textbox', { name: 'Rename category' })
  const renameCategory = dialog.getByRole('button', { name: 'Rename category' })
  await expect(categoryEditor).toHaveCount(0)
  await renameCategory.click()
  await expect(categoryEditor).toBeFocused()
  await expect(categoryEditor).toHaveCSS('height', '28px')
  await expect(categoryEditor).toHaveCSS('border-top-width', '1px')
  await expect(categoryEditor).toHaveCSS('border-radius', categoryInputRadius)
  await expect(categoryEditor).toHaveCSS('box-shadow', /2px inset/, { timeout: 5000 })
  await page.emulateMedia({ forcedColors: 'active' })
  await expect(categoryEditor).toHaveCSS('outline-style', 'solid')
  await expect(categoryEditor).toHaveCSS('outline-offset', '-2px')
  await page.emulateMedia({ forcedColors: 'none' })
  await categoryEditor.fill('Discarded name')
  await categoryEditor.press('Escape')
  await expect(categoryEditor).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: 'Data', exact: true })).toBeVisible()
  await renameCategory.click()
  await categoryEditor.fill('Measurements')
  await categoryEditor.press('Enter')
  await expect(categoryEditor).toHaveCount(0)
  await newCategory.click()
  await expect(newCategoryInput).toHaveCSS('box-shadow', /2px inset/)
  await newCategoryInput.press('Escape')
  const category = dialog.getByRole('button', { name: 'Measurements', exact: true })
  await expect(category).toBeVisible()
  const attachmentPane = filesPanel
  const categoryGroup = category.locator('../..')
  const droppedFile = join(dirname(archive), 'dropped.txt')
  await writeFile(droppedFile, 'Dropped attachment')
  const cdp = await page.context().newCDPSession(page)
  try {
    const pane = (await attachmentPane.boundingBox())!
    const title = (await category.getByTitle('Measurements', { exact: true }).boundingBox())!
    const note = (await editor.boundingBox())!
    // Use the visible space below the category. The resized pane can extend behind the footer.
    const panePoint = { x: pane.x + pane.width / 2, y: title.y + title.height + 32 }
    const categoryPoint = { x: title.x + title.width / 2, y: title.y + title.height / 2 }
    const notePoint = { x: note.x + note.width / 2, y: note.y + 32 }
    const data = { items: [], files: [droppedFile], dragOperationsMask: 1 }

    // Use a native File drag so Electron delivers the same events as an OS file manager.
    await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', ...panePoint, data })
    await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...panePoint, data })
    await expect(attachmentPane).toHaveCSS('outline-style', 'dashed', { timeout: 5000 })
    await expect(categoryGroup).not.toHaveCSS('outline-style', 'dashed')

    await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...categoryPoint, data })
    await expect(attachmentPane).not.toHaveCSS('outline-style', 'dashed')
    await expect(categoryGroup).toHaveCSS('outline-style', 'dashed')
    await expect(attachmentPane.boundingBox()).resolves.toEqual(pane)

    await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...panePoint, data })
    await expect(categoryGroup).not.toHaveCSS('outline-style', 'dashed')
    await expect(attachmentPane).toHaveCSS('outline-style', 'dashed')
    await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...notePoint, data })
    await expect(attachmentPane).not.toHaveCSS('outline-style', 'dashed')

    await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...categoryPoint, data })
    await expect(categoryGroup).toHaveCSS('outline-style', 'dashed')
    await cdp.send('Input.dispatchDragEvent', { type: 'drop', ...categoryPoint, data })
    await expect(categoryGroup.getByTitle('dropped.txt', { exact: true })).toBeVisible()
    await expect(categoryGroup).not.toHaveCSS('outline-style', 'dashed')
    await expect(attachmentPane).not.toHaveCSS('outline-style', 'dashed')
  } finally {
    await cdp.detach()
  }
  await categoryGroup.getByRole('button', { name: 'Remove attachment dropped.txt' }).click()
  await page
    .getByRole('dialog', { name: 'Remove “dropped.txt”?' })
    .getByRole('button', { name: 'Remove', exact: true })
    .click()
  await expect(categoryGroup.getByTitle('dropped.txt', { exact: true })).toHaveCount(0)
  const deleteCategory = dialog.getByRole('button', { name: 'Delete category', exact: true })
  const destructiveColor = await deleteCategory.evaluate((button) => {
    const reference = document.createElement('span')
    reference.style.color = 'var(--destructive)'
    button.append(reference)
    const color = getComputedStyle(reference).color
    reference.remove()
    return color
  })
  await deleteCategory.hover()
  await expect(deleteCategory).toHaveCSS('color', destructiveColor)
  await expect(page.getByRole('tooltip')).toHaveText('Delete category')
  await deleteCategory.click()
  const deleteCategoryConfirmation = page.getByRole('dialog', { name: 'Delete “Measurements”?' })
  await deleteCategoryConfirmation.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(category).toBeVisible()

  // Growing the header should give space back to the scrollable body when dismissed.
  const header = dialog.getByRole('heading', { name: 'Export Session package' }).locator('../../..')
  const baselineHeader = (await header.boundingBox())!
  const baselineBody = (await scrollBody.boundingBox())!
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await header.evaluate((element) => {
    element.addEventListener('transitionrun', (event) => {
      if ((event as TransitionEvent).propertyName === 'grid-template-rows')
        element.dataset.sizeWarningAnimated = 'true'
    })
  })
  await dialog.locator('input[type=file][multiple]').setInputFiles({
    name: 'large-attachment.txt',
    mimeType: 'text/plain',
    buffer: Buffer.alloc(11 * 1024 ** 2)
  })
  const alert = header.getByRole('alert').filter({ hasText: 'Attachments total 11.0 MiB' })
  await expect(alert).toBeVisible({ timeout: 5000 })
  await expect(alert).toHaveText(
    'Attachments total 11.0 MiB. Large packages may be harder to share.',
    { timeout: 5000 }
  )
  const warning = header.locator('[data-alert-level="warning"]').filter({
    hasText: 'Attachments total 11.0 MiB'
  })
  await expect(warning).toHaveCSS('border-top-width', '0px')
  await expect(header).toHaveAttribute('data-size-warning-animated', 'true')
  await expect
    .poll(async () => (await header.boundingBox())!.height)
    .toBeGreaterThan(baselineHeader.height)
  await expect
    .poll(async () => (await scrollBody.boundingBox())!.height)
    .toBeLessThan(baselineBody.height)
  await warning.getByRole('button', { name: 'Dismiss attachment size warning' }).click()
  await expect(alert).toHaveCount(0)
  await expect.poll(async () => (await header.boundingBox())!.height).toBe(baselineHeader.height)
  await expect.poll(async () => (await scrollBody.boundingBox())!.height).toBe(baselineBody.height)
  await dialog.getByRole('button', { name: 'Remove attachment large-attachment.txt' }).click()
  await page
    .getByRole('dialog', { name: 'Remove “large-attachment.txt”?' })
    .getByRole('button', { name: 'Remove', exact: true })
    .click()
  await expect(dialog.getByTitle('large-attachment.txt', { exact: true })).toHaveCount(0)

  const chooserPromise = page.waitForEvent('filechooser')
  await upload.click()
  await (
    await chooserPromise
  ).setFiles([
    {
      name: 'measurements.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('value\n42')
    },
    {
      name: 'discard.unknown',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('value\n0')
    }
  ])
  const removeFile = dialog.getByRole('button', { name: 'Remove attachment discard.unknown' })
  await expect(removeFile).toBeEnabled()
  const unsupported = dialog
    .locator('[data-package-note-row]')
    .filter({ hasText: 'discard.unknown' })
  await expect(unsupported.getByRole('button', { name: 'Preview', exact: true })).toHaveCount(0)
  await removeFile.hover()
  await unsupported.screenshot({ path: testInfo.outputPath('unsupported.png') })
  await expect(dialog.locator('svg.lucide-file')).toBeVisible()
  await removeFile.click()
  const removeFileConfirmation = page.getByRole('dialog', { name: 'Remove “discard.unknown”?' })
  await expect(removeFileConfirmation).toBeVisible()
  await removeFileConfirmation.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(removeFile).toHaveCount(0)
  await expect(dialog.getByTitle('measurements.csv', { exact: true })).toHaveText(
    'measurements.csv'
  )
  const fileMetadata = dialog.getByText('8 B', { exact: true }).locator('..')
  await expect(fileMetadata).toHaveCSS('font-size', '11px')
  await expect(fileMetadata).toHaveCSS('column-gap', '3px')
  await expect(fileMetadata.locator('[aria-hidden="true"]')).toHaveCount(2)
  await expect(dialog.getByText('CSV', { exact: true })).toBeVisible()
  await expect(dialog.locator('svg.lucide-file-spreadsheet')).toBeVisible()
  await expect(dialog.getByText('Ready', { exact: true })).toBeVisible()
  await expect(dialog.getByText('Uncategorized', { exact: true })).toHaveCount(0)
  const moveCategory = dialog.getByRole('combobox', { name: 'Move to category', exact: true })
  await expect(moveCategory).toBeVisible()
  await page.evaluate(() => {
    const setDragImage = DataTransfer.prototype.setDragImage
    DataTransfer.prototype.setDragImage = function (image, x, y) {
      if (this.types.includes('application/x-package-attachment')) {
        document.documentElement.dataset.attachmentDragClip = getComputedStyle(image).clipPath
      }
      setDragImage.call(this, image, x, y)
    }
  })
  const fileName = dialog.getByTitle('measurements.csv', { exact: true })
  await fileName.locator('xpath=ancestor::*[@draggable="true"][1]').dragTo(category)
  await expect(page.locator('html')).toHaveAttribute(
    'data-attachment-drag-clip',
    /^inset\(0px round [1-9]/
  )
  const categoryFiles = dialog.locator(`[id="${await category.getAttribute('aria-controls')}"]`)
  await expect(categoryFiles.getByTitle('measurements.csv', { exact: true })).toBeVisible()
  await expect(moveCategory).toHaveText('')
  await expect(moveCategory.locator('svg.lucide-folder-input')).toBeVisible()
  await expect(moveCategory.locator('svg')).toHaveCount(1)
  const fileRow = fileName.locator('xpath=ancestor::*[@draggable="true"][1]')
  const fileActions = fileRow.locator('[data-slot="attachment-row-actions"]')
  await category.hover()
  await expect(fileActions).toHaveCSS('opacity', '0', { timeout: 5000 })
  const restingFileBackground = await fileRow.evaluate(
    (row) => getComputedStyle(row).backgroundColor
  )
  await moveCategory.focus()
  await expect(fileActions).toHaveCSS('opacity', '1')
  await category.focus()
  await expect(fileActions).toHaveCSS('opacity', '0')
  await fileName.hover()
  await expect(fileActions).toHaveCSS('opacity', '1')
  await expect(fileRow).not.toHaveCSS('background-color', restingFileBackground, { timeout: 5000 })
  const csvPreview = fileActions.getByRole('button', { name: 'Preview', exact: true })
  await expect(csvPreview).toBeEnabled()
  await expectAttachmentActions(fileActions, 3, 24, 0)
  await expect(moveCategory).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await moveCategory.hover()
  await expect(moveCategory).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(moveCategory).toHaveCSS('border-top-width', '0px')
  await fileRow.screenshot({ path: testInfo.outputPath('pending-file.png') })
  await csvPreview.hover()
  await dialog.screenshot({ path: testInfo.outputPath('categorized-csv.png') })
  await checkAttachmentPreview(csvPreview, 'measurements.csv', async (preview) => {
    await expect(preview.getByRole('cell', { name: '42', exact: true })).toBeVisible()
    await preview.screenshot({ path: testInfo.outputPath('csv-preview.png') })
  })
  const removeMeasurement = dialog.getByRole('button', {
    name: 'Remove attachment measurements.csv'
  })
  await removeMeasurement.hover()
  await expect(removeMeasurement).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(removeMeasurement).toHaveCSS('border-top-width', '0px')
  await expect(categoryFiles).toHaveCSS('border-inline-start-width', '1px')
  await category.click()
  await expect(moveCategory).toBeHidden()
  await category.click()
  await expect(moveCategory).toBeVisible()
  const exportBounds = (await dialog.boundingBox())!
  const categoryOptions = page.getByRole('listbox')
  const selectedCategory = categoryOptions.getByRole('option', {
    name: 'Measurements',
    exact: true,
    selected: true
  })
  const discardDraft = page.getByRole('alertdialog', { name: 'Discard changes?' })
  for (const x of [exportBounds.x + exportBounds.width * 0.7, exportBounds.x / 2]) {
    await moveCategory.click()
    await expect(selectedCategory).toBeFocused()
    await selectedCategory.hover()
    await page.mouse.click(x, exportBounds.y + exportBounds.height * 0.8)
    await expect(categoryOptions).toBeHidden()
    await expect(discardDraft).toBeHidden()
    await expect.poll(() => visibleSource(editor)).toBe('Supplemental methods')
  }
  await moveCategory.click()
  await expect(selectedCategory).toBeVisible()
  await page.getByRole('option', { name: 'Uncategorized', exact: true }).click()
  await expect(categoryFiles.getByTitle('measurements.csv', { exact: true })).toHaveCount(0)
  await expect(fileName).toBeVisible()
  await moveCategory.click()
  await expect(
    categoryOptions.getByRole('option', { name: 'Uncategorized', exact: true, selected: true })
  ).toBeFocused()
  await categoryOptions.getByRole('option', { name: 'Measurements', exact: true }).click()
  await expect(categoryFiles.getByTitle('measurements.csv', { exact: true })).toBeVisible()
  await moveCategory.click()
  await categoryOptions.getByRole('option', { name: 'Uncategorized', exact: true }).click()
  await expect(categoryFiles.getByTitle('measurements.csv', { exact: true })).toHaveCount(0)
  await deleteCategory.click()
  await deleteCategoryConfirmation.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(category).toHaveCount(0)
  await expect(moveCategory).toHaveCount(0)
  await dialog.locator('input[type=file][multiple]').setInputFiles([
    { name: 'measurements.csv', mimeType: 'text/csv', buffer: Buffer.from('value\n43') },
    ...[
      'renamed.csv',
      'station-measurements-morning.csv',
      'station-measurements-afternoon.csv',
      'station-measurements-evening.csv',
      'station-measurements-overnight.csv'
    ].map((name) => ({
      name,
      mimeType: 'text/csv',
      buffer: Buffer.from('value\n42')
    })),
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('first copy') },
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('second copy') }
  ])
  const fileNotice = dialog.locator('[data-slot="attachment-upload-error"]')
  const fileWarning = fileNotice.locator('[data-alert-level="warning"]')
  const duplicateAlert = fileWarning.getByRole('alert')
  await expect(duplicateAlert).toContainText('Skipped files already attached')
  for (const name of ['measurements.csv', 'notes.txt', 'renamed.csv'])
    await expect(duplicateAlert).toContainText(name)
  await expectAlertSurface(page, fileWarning, 'warning')
  await expect(page.getByRole('dialog', { name: 'These files already exist' })).toHaveCount(0)
  await expect(fileName).toHaveCount(1)
  await expect(dialog.getByTitle('notes.txt', { exact: true })).toHaveCount(1)
  await expect(dialog.getByTitle('renamed.csv', { exact: true })).toHaveCount(0)
  const dismissWarning = fileWarning.getByRole('button', { name: 'Dismiss error', exact: true })
  await expect(fileWarning).toHaveCSS('height', '112px')
  const firstLine = (await duplicateAlert.boundingBox())!.y + 12
  if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1')
    await dialog.screenshot({ path: testInfo.outputPath('duplicate-files.png') })
  await fileWarning.hover()
  await page.mouse.wheel(0, 600)
  await expect
    .poll(async () => (await duplicateAlert.boundingBox())!.y)
    .toBeLessThan(firstLine - 24)
  for (const control of [fileWarning.locator('svg').first(), dismissWarning]) {
    const box = (await control.boundingBox())!
    expect(box.y + box.height / 2).toBeCloseTo(firstLine, 0)
  }
  if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1')
    await dialog.screenshot({ path: testInfo.outputPath('duplicate-files-scrolled.png') })
  await dismissWarning.click()
  await expect(fileNotice).toHaveCSS('height', '0px')
  await expect(dialog.getByRole('tab', { name: 'Files', exact: true })).toBeFocused()
  await expect(
    page.evaluate((projectId) => window.api.packageAttachments.list({ projectId }), projectId)
  ).resolves.toEqual([])

  await page.setViewportSize({ width: 360, height: 760 })
  const cancelExport = dialog
    .locator('[data-package-footer]')
    .getByRole('button', { name: 'Cancel', exact: true })
  await cancelExport.click()
  await expect(discardDraft).toBeVisible()
  const keepEditing = discardDraft.getByRole('button', { name: 'Keep editing' })
  await expect(keepEditing).toBeFocused()
  const confirmDiscard = discardDraft.getByRole('button', { name: 'Discard changes' })
  const confirmation = (await discardDraft.boundingBox())!
  expect(confirmation.x + confirmation.width).toBeLessThanOrEqual(360)
  expect((await confirmDiscard.boundingBox())!.height).toBeLessThan(48)
  await keepEditing.click()
  await expect(discardDraft).toBeHidden()
  await expect(cancelExport).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(discardDraft).toBeVisible()
  await expect(keepEditing).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(discardDraft).toBeHidden()
  await expect(cancelExport).toBeFocused()
  await page.setViewportSize({ width: 1200, height: 800 })
  await expect(fileName).toBeVisible()
  await dialog.getByRole('button', { name: 'Choose save location…' }).click()
  await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible({
    timeout: 30000
  })
  const files = await page.evaluate(
    async (projectId) => (await window.api.packageAttachments.list({ projectId }))[0].index.files,
    projectId
  )
  expect(files.map((f) => f.name).sort()).toEqual([
    'introduction.md',
    'measurements.csv',
    'notes.txt'
  ])
  const note = await page.evaluate((ref) => window.api.packageAttachments.read(ref), {
    projectId,
    sessionId,
    attachmentId: files.find((f) => f.name === 'introduction.md')!.id
  })
  expect(note.content).toBe('Supplemental methods')
  const data = await page.evaluate((ref) => window.api.packageAttachments.read(ref), {
    projectId,
    sessionId,
    attachmentId: files.find((f) => f.name === 'measurements.csv')!.id
  })
  expect(data.content).toBe('value\n42')
  const newFile = await page.evaluate((ref) => window.api.packageAttachments.read(ref), {
    projectId,
    sessionId,
    attachmentId: files.find((f) => f.name === 'notes.txt')!.id
  })
  expect(newFile.content).toBe('first copy')

  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await page
    .getByRole('region', { name: 'Recent sessions', exact: true })
    .getByRole('button', { name: /Package attachments/ })
    .click()
  await page.setViewportSize({ width: 480, height: 800 })
  const composerDock = page.getByTestId('conversation-composer-dock')
  const ordinaryComposer = composerDock.getByTestId('ordinary-composer-form')
  await expect(ordinaryComposer).toBeVisible()
  await expect
    .poll(async () => {
      const [dock, form] = await Promise.all([
        composerDock.boundingBox(),
        ordinaryComposer.boundingBox()
      ])
      return Math.min(form!.x - dock!.x, dock!.x + dock!.width - form!.x - form!.width)
    })
    .toBeGreaterThanOrEqual(8)
  await page.setViewportSize({ width: 1200, height: 800 })
  await page.getByRole('button', { name: 'Files', exact: true }).click()
  await page.getByRole('button', { name: 'Filter project files' }).click()
  await page
    .getByRole('menu', { name: 'Filter project files' })
    .getByRole('menuitemradio', { name: /Science package attachments/ })
    .click()
  await page.getByRole('button', { name: 'notes.txt', exact: true }).click()
  const attachmentPreview = page.getByTestId('preview-file-content-region')
  await expect(attachmentPreview.getByText('first copy', { exact: true })).toBeVisible()
  await attachmentPreview.click({ button: 'right' })
  const attachmentMenu = page.getByTestId('preview-content-context-menu')
  await expect(attachmentMenu.getByRole('menuitem', { name: 'Download' })).toHaveCount(0)
  await attachmentMenu.getByRole('menuitem', { name: 'Add to chat' }).click()
  const removeDraftFile = page.getByRole('button', { name: 'Remove attachment notes.txt' })
  await expect(removeDraftFile).toBeVisible()
  await removeDraftFile.click()
  const composer = page.getByRole('textbox', { name: 'Ask anything' })
  await composer.pressSequentially('@notes')
  const attachmentMention = page.getByRole('option', {
    name: /notes\s*\.txt.*Science package attachments$/
  })
  await expect(attachmentMention).toBeVisible()
  await attachmentMention.click()
  await expect(removeDraftFile).toBeVisible()
  await expect(composer).toHaveText('')
  await removeDraftFile.click()

  const guide = page.getByRole('region', { name: 'Session package guide', exact: true })
  await expect(guide).toHaveCount(0)
  await page.evaluate((projectId) => {
    void window.api.sessions.importPackage({ projectId })
  }, projectId)
  const importing = page.getByRole('dialog', { name: 'Import Session package', exact: true })
  await importing.getByRole('button', { name: 'Import', exact: true }).click()
  await importing.getByRole('button', { name: 'Open imported Session', exact: true }).click()
  const center = page.locator('#main-content')
  await expect(center.getByText('Supplemental methods', { exact: true })).toBeVisible()
  const noteFile = guide.getByRole('button', { name: 'introduction.md', exact: true })
  await expect(noteFile).toHaveAttribute('aria-current', 'true')
  await expect(guide.getByText('Uncategorized', { exact: true })).toHaveCount(0)
  await expect(
    guide.getByRole('heading', { name: /^(Skills|Connectors|Specialists)$/ })
  ).toHaveCount(0)
  const dataFile = guide.getByRole('button', { name: 'measurements.csv', exact: true })
  await dataFile.click()
  await expect(center.getByRole('tab', { name: 'measurements.csv' })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  await expect(dataFile).toHaveAttribute('aria-current', 'true')
  await expect(noteFile).not.toHaveAttribute('aria-current', 'true')
  await noteFile.click()
  await expect(center.getByText('Supplemental methods', { exact: true })).toBeVisible()
  await guide.getByRole('button', { name: 'Open conversation', exact: true }).click()
  const importedActions = composerDock.getByRole('region', { name: 'Imported research history' })
  await expect(importedActions).toBeVisible()
  await expect(center.getByRole('region', { name: 'Session package guide' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Close preview of Session package guide' }).click()
  await expect(guide).toHaveCount(0)
  await importedActions.getByRole('button', { name: 'Session package guide' }).click()
  await expect(dataFile).toBeVisible()
  await expect(importedActions).toBeVisible()
  await guide.getByRole('button', { name: 'Fork to continue', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'Ask anything' })).toBeVisible()
  await expect(importedActions).toHaveCount(0)
  await expect(guide).toBeVisible()
})

test('closing an attachment preview preserves the export selection and draft', async ({
  app
}, testInfo) => {
  test.setTimeout(240_000)
  const title = 'Attachment preview'
  const { page, dialog, open, archive } = await openIntroductionExport(app, title)
  const save = dialog.getByRole('button', { name: 'Choose save location…' })
  const exported = dialog.getByText('Session package exported', { exact: true })
  const figure = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="60"><circle cx="50" cy="30" r="24" fill="teal"/></svg>'
  )
  await dialog.locator('input[type=file][multiple]').setInputFiles({
    name: 'figure.svg',
    mimeType: 'image/svg+xml',
    buffer: figure
  })
  const figureRow = dialog.locator('[data-package-note-row]').filter({ hasText: 'figure.svg' })
  const previewButton = figureRow.getByRole('button', { name: 'Preview', exact: true })
  await expect(figureRow).toBeVisible()
  await previewButton.hover()
  await expect(figureRow.locator('[data-slot="attachment-row-actions"]')).toHaveCSS('opacity', '1')
  await figureRow.screenshot({ path: testInfo.outputPath('pending-svg.png') })
  await checkAttachmentPreview(previewButton, 'figure.svg', async (preview) => {
    await expect(preview.locator('img')).toBeVisible()
    await preview.screenshot({ path: testInfo.outputPath('svg-preview.png') })
  })
  await save.click()
  await expect(exported).toBeVisible({ timeout: 60_000 })
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await page
    .getByRole('region', { name: 'Projects', exact: true })
    .getByRole('button', { name: title, exact: true })
    .click()
  await expect(page.getByRole('textbox', { name: 'Ask anything' })).toBeVisible()
  await open()
  const editor = dialog.getByRole('textbox', { name: 'introduction.md' })
  const note = 'Keep this draft after preview'
  const discard = page.getByRole('alertdialog', { name: 'Discard changes?' })
  const move = figureRow.getByRole('combobox', { name: 'Move to category' })
  await expect(move).toHaveCount(0)
  const actions = figureRow.locator('[data-slot="attachment-row-actions"]')
  await previewButton.hover()
  await expect(actions).toHaveCSS('opacity', '1')
  await expectAttachmentActions(actions, 2, 24, 0)
  await expect(previewButton).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await dialog.screenshot({ path: testInfo.outputPath('no-category.png') })
  const closePreview = async (method: 'button' | 'Escape'): Promise<void> => {
    await checkAttachmentPreview(
      previewButton,
      'figure.svg',
      async (preview) => {
        await expect(preview.locator('img')).toBeVisible()
        if (method !== 'Escape') return
        const content = preview.getByTestId('preview-file-content-region')
        const bounds = (await content.boundingBox())!
        await content.click({ button: 'right' })
        const menu = page.getByTestId('preview-content-context-menu')
        await expect(menu.getByRole('menuitem', { name: 'Close', exact: true })).toBeVisible()
        await expect(menu.getByRole('menuitem', { name: 'Add to chat' })).toHaveCount(0)
        await page.screenshot({ path: testInfo.outputPath('preview-menu.png') })
        // A modal context menu disables pointer events on the preview underneath it.
        await page.mouse.click(bounds.x + 32, bounds.y + 32)
        await expect(menu).toBeHidden()
        await page.screenshot({ path: testInfo.outputPath('after-menu-dismiss.png') })
        await expect(discard).toBeHidden()
        await expect(preview).toBeVisible()
        await content.click({ button: 'right' })
        await expect(menu).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(menu).toBeHidden()
        await expect(preview).toBeVisible()
      },
      method
    )
    await expect(save).toBeEnabled()
  }
  // Outside dismissal cancels a clean export and prompts to discard a dirty one.
  await closePreview('button')
  await dialog.getByRole('button', { name: 'New category', exact: true }).click()
  const input = dialog.getByRole('textbox', { name: 'Category', exact: true })
  await input.fill('Figures')
  await input.press('Enter')
  await move.hover()
  await expect(actions).toHaveCSS('opacity', '1')
  await expectAttachmentActions(actions, 3, 24, 0)
  await expect(move).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await dialog.screenshot({ path: testInfo.outputPath('with-category.png') })
  await move.click()
  await page.getByRole('option', { name: 'Figures', exact: true }).click()
  await fillSource(editor, note)
  await closePreview('button')
  await expect.poll(() => visibleSource(editor)).toBe(note)
  await dialog.screenshot({ path: testInfo.outputPath('export-after-preview.png') })
  await closePreview('Escape')
  // Outside clicks belong to the export again once the preview closes.
  const exportBounds = (await dialog.boundingBox())!
  await page.mouse.click(exportBounds.x / 2, exportBounds.y + exportBounds.height / 2)
  await expect(discard).toBeVisible()
  await discard.getByRole('button', { name: 'Keep editing' }).click()
  await expect(discard).toBeHidden()
  await save.click()
  await expect(exported).toBeVisible({ timeout: 60_000 })
  const unpacked = testInfo.outputPath('after-preview')
  await readPackageArchive(archive, unpacked)
  expect(await readFile(join(unpacked, 'attachment', 'introduction.md'), 'utf8')).toBe(note)
  expect(await readFile(join(unpacked, 'attachment', 'figure.svg'))).toEqual(figure)
})

test('permanently removes a saved attachment as soon as removal is confirmed', async ({
  app
}, testInfo) => {
  // This journey performs two exports, each allowed to take up to 60 seconds on Windows CI.
  test.setTimeout(600_000)
  const first = await app.completeOnboarding()
  const projectId = await first.evaluate(
    async () => (await window.api.projects.create({ name: 'Attachment deletion' })).id
  )
  const sessionId = 'attachment-deletion'
  const identity = { projectId, sessionId }
  const page = await app.restartWithSessionFixture({
    ...identity,
    id: sessionId,
    title: 'Attachment deletion',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 1
  })
  const archive = await app.configureSessionPackageDialogs()
  const dialog = page.getByRole('dialog', { name: 'Export Session package', exact: true })
  const openAttachments = async (): Promise<void> => {
    await startFixtureExport(page, projectId, sessionId)
    await dialog.getByRole('button', { name: 'Attachments', exact: true }).click()
  }
  const save = dialog.getByRole('button', { name: 'Choose save location…' })
  await openAttachments()
  await dialog.locator('input[type=file][multiple]').setInputFiles([
    { name: 'results.csv', mimeType: 'text/csv', buffer: Buffer.from('value\n42\n') },
    { name: 'keep.txt', mimeType: 'text/plain', buffer: Buffer.from('keep') }
  ])
  await expect(dialog.getByTitle('results.csv', { exact: true })).toBeVisible()
  await save.click()
  await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible({
    timeout: 60_000
  })
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()

  const { original, copy } = await page.evaluate(async (request) => {
    const [group] = await window.api.packageAttachments.list({ projectId: request.projectId })
    const original = group.index.files.find((file) => file.originalName === 'results.csv')!
    const staged = await window.api.packageAttachments.stageForChat({
      ...request,
      attachmentId: original.id,
      targetSessionId: request.sessionId
    })
    const [copy] = await window.api.uploads.finalizeSession({ ...request, attachments: [staged] })
    return { original, copy }
  }, identity)
  const diskPath = join(
    await app.isolatedDataRoot(),
    'uploads',
    'attachment',
    projectId,
    sessionId,
    original.name
  )
  await expect(readFile(diskPath, 'utf8')).resolves.toBe('value\n42\n')

  await openAttachments()
  await dialog.locator('input[type=file][multiple]').setInputFiles({
    name: 'new.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('new')
  })
  await expect(dialog.getByTitle('new.txt', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Remove attachment results.csv' }).click()
  await page.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(dialog.getByTitle('results.csv', { exact: true })).toHaveCount(0)
  await expect(dialog.getByTitle('keep.txt', { exact: true })).toBeVisible()
  await expect(dialog.getByTitle('new.txt', { exact: true })).toBeVisible()
  await expect(readFile(diskPath)).rejects.toMatchObject({ code: 'ENOENT' })

  const state = await page.evaluate(
    async ({ request, copy }) => {
      const [group] = await window.api.packageAttachments.list({ projectId: request.projectId })
      const uploaded = await window.api.uploads.readPreview({
        ...request,
        fileId: copy.id,
        versionId: copy.versionId,
        path: copy.path,
        encoding: 'utf8',
        maxBytes: 64
      })
      const uploads = await window.api.projectFiles.listFiles({
        projectId: request.projectId,
        collection: { kind: 'uploads' },
        limit: 10
      })
      return {
        files: group.index.files.map((file) => file.originalName),
        uploads: uploads.items.map((file) => file.name),
        copiedBytes: uploaded.content
      }
    },
    { request: identity, copy }
  )
  expect(state).toEqual({
    files: ['keep.txt'],
    uploads: ['results.csv'],
    copiedBytes: 'value\n42\n'
  })

  await save.click()
  await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible({
    timeout: 60_000
  })
  const unpacked = await app.createTestDirectory('after-attachment-removal')
  await readPackageArchive(archive, unpacked)
  expect((await readdir(join(unpacked, 'attachment'))).sort()).toEqual([
    'attachment.json',
    'keep.txt',
    'new.txt'
  ])

  if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1') {
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await openAttachments()
    await page.evaluate(async (request) => {
      const [group] = await window.api.packageAttachments.list({ projectId: request.projectId })
      const file = group.index.files.find(({ name }) => name === 'new.txt')!
      await window.api.packageAttachments.delete({
        ...request,
        attachmentId: file.id,
        expectedSha256: file.sha256
      })
    }, identity)
    await dialog.getByRole('button', { name: 'Remove attachment keep.txt' }).click()
    await page.getByRole('button', { name: 'Remove', exact: true }).click()
    const removalAlert = dialog
      .getByRole('alert')
      .filter({ hasText: 'Could not remove the attachment' })
    await expect(removalAlert).toBeVisible()
    await expect(dialog.getByTitle('keep.txt', { exact: true })).toBeVisible()
    await removalAlert.scrollIntoViewIfNeeded()
    await dialog.screenshot({ path: testInfo.outputPath('review-removal-error.png') })

    const snapshot = await page.evaluate(() => window.api.packagePresentation!.getState())
    if (!snapshot || snapshot.state !== 'awaiting-selection')
      throw new Error('Missing export selection')
    await app.emitSessionPackageProgress({ ...snapshot, id: 'fixture-expired-export' })
    await page.setViewportSize({ width: 900, height: 630 })
    const attachments = dialog.getByRole('button', { name: 'Attachments', exact: true })
    await expect(attachments).toHaveAttribute('aria-expanded', 'false')
    await attachments.click()
    const body = dialog.locator('[data-workflow-body]')
    await body.evaluate((element) => {
      element.scrollTop = element.scrollHeight
    })
    await save.click()
    const submissionCard = body.locator('[data-alert-level="warning"]').filter({
      hasText: 'The package operation is no longer active.'
    })
    await expectAlertSurface(page, submissionCard, 'warning')
    const submissionAlert = submissionCard.getByRole('alert')
    await expect(submissionAlert).not.toBeInViewport()
    await dialog.screenshot({ path: testInfo.outputPath('review-export-viewport.png') })
    await submissionAlert.scrollIntoViewIfNeeded()
    await dialog.screenshot({ path: testInfo.outputPath('review-export-error-at-top.png') })
  }
})

// Finish the reopened selection so Electron can quit without waiting for the export.
async function cancelReopenedExport(dialog: Locator): Promise<void> {
  await dialog
    .locator('[data-package-footer]')
    .getByRole('button', { name: 'Cancel', exact: true })
    .click()
  await expect(dialog.getByText('Package operation cancelled', { exact: true })).toBeVisible()
}

test('deletes a collapsed attachment folder and all descendants with one confirmation', async ({
  app
}, testInfo) => {
  const { page, projectId, dialog, archive, open } = await openIntroductionExport(
    app,
    'Lab records',
    'folder-deletion'
  )
  const save = async (): Promise<void> => {
    await dialog.getByRole('button', { name: 'Choose save location…' }).click()
    await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  }
  const source = testInfo.outputPath('Experiments')
  const raw = join(source, 'Raw data')
  await mkdir(join(raw, 'Batch A'), { recursive: true })
  await writeFile(join(raw, 'Batch A', 'samples.csv'), 'sample')
  await writeFile(join(raw, 'index.csv'), 'index')
  await writeFile(join(source, 'report.txt'), 'report')
  const panel = dialog.getByRole('tabpanel', { name: 'Files', exact: true })
  const uploadFolder = panel.locator('input[webkitdirectory]')
  await uploadFolder.setInputFiles(source)
  await expect(panel.getByTitle('samples.csv')).toBeVisible()
  await expect
    .poll(() =>
      page.evaluate(
        async () =>
          (await window.api.sessions.packageOperation({ action: 'snapshot' }))
            ?.packageAttachmentDraft?.files.length
      )
    )
    .toBe(3)
  await page.reload()
  await expect(dialog).toBeVisible()
  if (!(await panel.isVisible()))
    await dialog.getByRole('button', { name: 'Attachments', exact: true }).click()
  await expect(panel.getByTitle('samples.csv')).toBeVisible()
  const sampleRow = panel.locator('[data-package-note-row]').filter({ hasText: 'samples.csv' })
  const previewSample = sampleRow.getByRole('button', { name: 'Preview', exact: true })
  await previewSample.hover()
  await expect(sampleRow.locator('[data-slot="attachment-row-actions"]')).toHaveCSS('opacity', '1')
  await dialog.screenshot({ path: testInfo.outputPath('nested-folder.png') })
  await checkAttachmentPreview(
    previewSample,
    'samples.csv',
    async (preview) => {
      await expect(preview.getByRole('table')).toContainText('sample')
    },
    'Escape'
  )
  const root = panel.getByRole('button', { name: 'Experiments', exact: true })
  await root.locator('..').getByRole('button', { name: 'Delete category' }).click()
  const draftConfirmation = page.getByRole('dialog', { name: 'Delete folder “Experiments”?' })
  await expect(draftConfirmation).toHaveAttribute('data-popover-panel', '')
  await expect(draftConfirmation).toContainText('Subfolders: 2')
  await expect(draftConfirmation).toContainText('Files: 3')
  await draftConfirmation.getByRole('button', { name: 'Confirm deletion' }).click()
  await expect(root).toHaveCount(0)
  await expect(dialog.getByRole('tab', { name: 'Files' })).toHaveAccessibleDescription('0')
  await uploadFolder.setInputFiles(source)
  await expect(panel.getByTitle('samples.csv')).toBeVisible()
  await save()
  await open()
  const folder = panel.getByRole('button', { name: 'Raw data', exact: true })
  const row = folder.locator('..')
  await folder.hover()
  await row.getByRole('button', { name: 'Upload to Raw data' }).click()
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('menuitem', { name: 'Upload files' }).click()
  const picker = await chooser
  await picker.setFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes') })
  await expect(panel.getByTitle('notes.txt')).toBeVisible()
  await folder.click()
  const remove = row.getByRole('button', { name: 'Delete category' })
  await remove.hover()
  await dialog.screenshot({ path: testInfo.outputPath('folder-before.png') })
  await expect(remove).toBeEnabled()
  await remove.click()
  const confirmation = page.getByRole('dialog', { name: 'Delete folder “Raw data”?' })
  await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await expect(remove).toHaveAttribute('aria-expanded', 'true')
  await expect(confirmation).toHaveAttribute('data-popover-panel', '')
  await expect(confirmation).toContainText('Subfolders: 1')
  await expect(confirmation).toContainText('Files: 3')
  await page.keyboard.press('Escape')
  await expect(confirmation).toBeHidden()
  await expect(remove).toBeFocused()
  await remove.click()
  await expect(confirmation).toBeVisible()
  await panel.getByTitle('report.txt').click()
  await expect(confirmation).toBeHidden()
  await expect(dialog).toBeVisible()
  await folder.click()
  await expect(panel.getByTitle('samples.csv')).toBeVisible()
  await expect(panel.getByTitle('notes.txt')).toBeVisible()
  await folder.click()
  await remove.click()
  await expect(confirmation).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('folder-confirm.png') })
  await confirmation.getByRole('button', { name: 'Confirm deletion' }).click()
  await expect(confirmation).toBeHidden()
  await expect(folder).toHaveCount(0)
  await expect(dialog.getByRole('tab', { name: 'Files' })).toHaveAccessibleDescription('1')
  await expect(panel.getByTitle('report.txt')).toBeVisible()
  await dialog.screenshot({ path: testInfo.outputPath('folder-after.png') })
  const [group] = await page.evaluate(
    (id) => window.api.packageAttachments.list({ projectId: id }),
    projectId
  )
  expect(group.index.categories.map((c) => c.name)).toEqual(['Experiments'])
  expect(group.index.files.map((f) => f.name)).toEqual(['report.txt'])
  await expect(readFile(join(raw, 'index.csv'), 'utf8')).resolves.toBe('index')
  await save()
  const unpacked = testInfo.outputPath('after-folder-removal')
  await readPackageArchive(archive, unpacked)
  expect((await readdir(join(unpacked, 'attachment'))).sort()).toEqual([
    'attachment.json',
    'report.txt'
  ])
  await open()
  await expect(panel.getByTitle('report.txt')).toBeVisible()
  await expect(folder).toHaveCount(0)
  await cancelReopenedExport(dialog)
})

test('keeps a moved folder after deleting its old parent and discarding the export', async ({
  app
}, testInfo) => {
  const { page, dialog, open } = await openIntroductionExport(app, 'Moved folder', 'moved-folder')
  const panel = dialog.getByRole('tabpanel', { name: 'Files', exact: true })
  const folder = (name: string): Locator => panel.getByRole('button', { name, exact: true })
  const source = testInfo.outputPath('Research')
  const old = join(source, 'Archive')
  await mkdir(join(old, 'Samples'), { recursive: true })
  await writeFile(join(old, 'Samples', 'keep.csv'), 'keep')
  await writeFile(join(old, 'remove.txt'), 'remove')
  await panel.locator('input[webkitdirectory]').setInputFiles(source)
  await expect(panel.getByTitle('keep.csv')).toBeVisible()
  await dialog.getByRole('button', { name: 'Choose save location…' }).click()
  await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await open()
  await folder('Samples').hover()
  await page.mouse.down()
  const target = (await folder('Research').locator('../..').boundingBox())!
  await page.mouse.move(target.x + target.width * 0.75, target.y + 22)
  await expect(page.locator('[data-slot="category-drag-preview"]')).toContainText(
    'Release to add as a subcategory of “Research”'
  )
  await page.mouse.up()
  const archive = folder('Archive')
  await expect(archive.locator('../..').getByTitle('keep.csv')).toHaveCount(0)
  await archive.locator('..').getByRole('button', { name: 'Delete category' }).click()
  const confirmation = page.getByRole('dialog', { name: 'Delete folder “Archive”?' })
  await expect(confirmation).toContainText('Subfolders: 0')
  await expect(confirmation).toContainText('Files: 1')
  await confirmation.getByRole('button', { name: 'Confirm deletion' }).click()
  await expect(archive).toHaveCount(0)

  // An unrelated edit must still be discarded.
  await folder('New category').click()
  const input = panel.getByRole('textbox', { name: 'Category', exact: true })
  await input.fill('Scratch')
  await input.press('Enter')
  await expect(folder('Scratch')).toBeVisible()
  await dialog
    .locator('[data-package-footer]')
    .getByRole('button', { name: 'Cancel', exact: true })
    .click()
  await page.getByRole('button', { name: 'Discard changes' }).click()
  await expect(dialog.getByText('Package operation cancelled', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await open()
  await expect(panel.getByTitle('keep.csv')).toBeVisible()
  if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1')
    await dialog.screenshot({ path: testInfo.outputPath('reopen.png') })
  const research = folder('Research').locator('../..')
  await expect(
    research
      .getByRole('button', { name: 'Samples', exact: true })
      .locator('../..')
      .getByTitle('keep.csv')
  ).toBeVisible()
  await expect(archive).toHaveCount(0)
  await expect(folder('Scratch')).toHaveCount(0)
  await expect(panel.getByTitle('remove.txt')).toHaveCount(0)
  await cancelReopenedExport(dialog)
})

test('waits for native folder enumeration and preserves four logical attachment folder levels', async ({
  app
}, testInfo) => {
  const first = await app.completeOnboarding()
  const projectId = await first.evaluate(
    async () => (await window.api.projects.create({ name: 'Attachment folder drop' })).id
  )
  const sessionId = 'attachment-folder'
  const page = await app.restartWithSessionFixture({
    id: sessionId,
    projectId,
    title: 'Attachment folder drop',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 1
  })
  const archive = await app.configureSessionPackageDialogs()
  await startFixtureExport(page, projectId, sessionId)
  const dialog = page.getByRole('dialog', { name: 'Export Session package', exact: true })
  await dialog.getByRole('button', { name: 'Attachments', exact: true }).click()
  const filesPanel = dialog.getByRole('tabpanel', { name: 'Files', exact: true })
  const uploadOptions = filesPanel.getByRole('button', { name: 'Upload options', exact: true })
  const sampleFolder = testInfo.outputPath('sample-folder')
  await mkdir(sampleFolder, { recursive: true })
  await writeFile(join(sampleFolder, 'notes.txt'), 'notes')
  await uploadOptions.press('ArrowDown')
  const folderOption = page.getByRole('menuitem', { name: 'Upload folder', exact: true })
  await expect(folderOption).toBeVisible()
  await expect(folderOption).toHaveCSS('white-space', 'nowrap', { timeout: 3000 })
  await expect
    .poll(() => folderOption.evaluate((item) => item.scrollWidth - item.clientWidth))
    .toBe(0)
  await expect(page.getByRole('menuitem', { name: 'Upload files', exact: true })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(folderOption).toBeHidden()
  await expect(uploadOptions).toBeFocused()
  await uploadOptions.click()
  const folderChooserPromise = page.waitForEvent('filechooser')
  await folderOption.click()
  const folderChooser = await folderChooserPromise
  expect(await folderChooser.element().getAttribute('webkitdirectory')).toBe('')
  await folderChooser.setFiles(sampleFolder)
  await expect(dialog.getByText('notes.txt', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'New category', exact: true }).click()
  await page.getByRole('textbox', { name: 'Category', exact: true }).fill('Measurements')
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).click()
  const category = dialog.getByRole('button', { name: 'Measurements', exact: true })
  await category.click()
  const createChild = category
    .locator('..')
    .getByRole('button', { name: 'New subcategory', exact: true })
  await category.hover()
  await createChild.click()
  await expect(category).toHaveAttribute('aria-expanded', 'true')
  const childInput = dialog.getByRole('textbox', { name: 'Category', exact: true })
  await expect(childInput).toBeFocused()
  await childInput.fill('nested')
  await childInput.press('Enter')
  await expect(dialog.getByRole('button', { name: 'nested', exact: true })).toBeVisible()
  const childFolder = testInfo.outputPath('nested')
  const childResults = join(childFolder, 'runs', 'results')
  await mkdir(childResults, { recursive: true })
  await writeFile(join(childResults, 'second.txt'), 'second')
  await category.hover()
  const categoryUpload = category
    .locator('..')
    .getByRole('button', { name: 'Upload to Measurements', exact: true })
  await categoryUpload.click()
  const categoryFilesOption = page.getByRole('menuitem', { name: 'Upload files', exact: true })
  await expect(categoryFilesOption).toBeVisible()
  const dialogBounds = (await dialog.boundingBox())!
  const backdrop = { x: dialogBounds.x / 2, y: dialogBounds.y + dialogBounds.height / 2 }
  await page.mouse.move(backdrop.x, backdrop.y, { steps: 12 })
  await page.mouse.click(backdrop.x, backdrop.y)
  await expect(categoryFilesOption).toBeHidden()
  await expect(dialog).toBeVisible()
  await categoryUpload.click()
  const categoryChooserPromise = page.waitForEvent('filechooser')
  await folderOption.click()
  await (await categoryChooserPromise).setFiles(childFolder)
  const resultsRow = dialog.getByRole('button', { name: 'results', exact: true }).locator('../..')
  await expect(resultsRow.getByText('second.txt', { exact: true })).toBeVisible()
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  await page.setViewportSize({ width: 800, height: 800 })
  const runs = filesPanel.getByRole('button', { name: 'runs', exact: true })
  await runs.hover()
  const createFourthLevel = runs
    .locator('..')
    .getByRole('button', { name: 'New subcategory', exact: true })
  await createFourthLevel.click()
  await expect
    .poll(async () => (await childInput.boundingBox())?.width ?? 0)
    .toBeGreaterThanOrEqual(96)
  await dialog.screenshot({ path: testInfo.outputPath('fourth-level-category-input.png') })
  await filesPanel.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(childInput).toHaveCount(0)
  await expect(createFourthLevel).toBeFocused()
  await page.setViewportSize(viewport)
  const save = dialog.getByRole('button', { name: 'Choose save location…' })
  await expect(save).toBeEnabled()
  const folder = testInfo.outputPath('Original folder')
  const results = join(folder, 'nested', 'runs', 'results')
  await mkdir(join(results, 'deeper'), { recursive: true })
  const standalone = testInfo.outputPath('first.txt')
  await writeFile(standalone, 'first')
  await writeFile(join(results, 'deeper', 'second.txt'), 'same name, different contents')
  await writeFile(join(folder, '.DS_Store'), 'ignored')
  await page.evaluate(() => {
    document.addEventListener(
      'drop',
      (event) => {
        const entry = event.dataTransfer?.items[0]?.webkitGetAsEntry()
        if (!entry?.isDirectory) return
        const reader = (entry as FileSystemDirectoryEntry).createReader()
        const prototype = Object.getPrototypeOf(reader) as FileSystemDirectoryReader
        const readEntries = prototype.readEntries
        prototype.readEntries = function (read, reject) {
          prototype.readEntries = readEntries
          document.documentElement.dataset.attachmentEnumerating = 'true'
          document.addEventListener(
            'release-attachment-enumeration',
            () => {
              readEntries.call(this, read, reject)
            },
            { once: true }
          )
        }
      },
      { capture: true, once: true }
    )
  })
  const cdp = await page.context().newCDPSession(page)
  try {
    const box = (await category.boundingBox())!
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    const data = { items: [], files: [folder, standalone], dragOperationsMask: 1 }
    await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', ...point, data })
    await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...point, data })
    await cdp.send('Input.dispatchDragEvent', { type: 'drop', ...point, data })
    await expect(page.locator('html')).toHaveAttribute('data-attachment-enumerating', 'true')
    const uploadFeedback = filesPanel.locator('[data-slot="attachment-upload-error"]')
    await expect(uploadFeedback.getByRole('status')).toHaveText('Processing selected files…')
    await expect(uploadFeedback.getByRole('progressbar')).toBeVisible()
    await expect(uploadFeedback.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow')
    await expect(uploadFeedback.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible()
    await expect(save).toBeDisabled()
    if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1')
      await dialog.screenshot({ path: testInfo.outputPath('files-processing.png') })
    await page.evaluate(() => document.dispatchEvent(new Event('release-attachment-enumeration')))
    await expect(save).toBeEnabled()
    await expect(uploadFeedback.getByRole('alert')).toContainText('1 item was skipped')
    if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1')
      await dialog.screenshot({ path: testInfo.outputPath('files-skipped.png') })
    await expect(
      dialog
        .getByRole('button', { name: 'results', exact: true })
        .locator('..')
        .getByRole('button', { name: 'New subcategory', exact: true })
    ).toHaveCount(0)
    await save.click()
    await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible()
    const [group] = await page.evaluate(
      (projectId) => window.api.packageAttachments.list({ projectId }),
      projectId
    )
    const byName = new Map(group.index.categories.map((folder) => [folder.name, folder]))
    expect([...byName.keys()].sort()).toEqual([
      'Measurements',
      'nested',
      'results',
      'runs',
      'sample-folder'
    ])
    expect(byName.get('nested')?.parentId).toBe(byName.get('Measurements')?.id)
    expect(byName.get('runs')?.parentId).toBe(byName.get('nested')?.id)
    expect(byName.get('results')?.parentId).toBe(byName.get('runs')?.id)
    expect(
      group.index.files.map(({ originalName, categoryId }) => [originalName, categoryId]).sort()
    ).toEqual([
      ['first.txt', byName.get('Measurements')?.id],
      ['notes.txt', byName.get('sample-folder')?.id],
      ['second.txt', byName.get('results')?.id],
      ['second.txt', byName.get('results')?.id]
    ])
    const unpacked = testInfo.outputPath('folder-archive')
    const manifest = await readPackageArchive(archive, unpacked)
    expect(manifest.requiredFeatures).toContain('attachment-folders-v1')
    const distinctNames = group.index.files.filter(
      ({ originalName }) => originalName === 'second.txt'
    )
    expect(new Set(distinctNames.map(({ name }) => name)).size).toBe(2)
    const contents = await Promise.all(
      distinctNames.map(({ name }) => readFile(join(unpacked, 'attachment', name), 'utf8'))
    )
    expect(contents.sort()).toEqual(['same name, different contents', 'second'])
  } finally {
    await cdp.detach()
  }

  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await page.evaluate(
    (projectId) => void window.api.sessions.importPackage({ projectId }),
    projectId
  )
  const importing = page.getByRole('dialog', { name: 'Import Session package', exact: true })
  await importing.getByRole('button', { name: 'Import', exact: true }).click()
  await importing.getByRole('button', { name: 'Open imported Session', exact: true }).click()

  const guide = page.getByRole('region', { name: 'Session package guide', exact: true })
  const categoryHeading = guide.getByRole('button', { name: 'Measurements', exact: true })
  const file = guide.getByRole('button', { name: 'first.txt', exact: true })
  const selectedFolder = guide.getByRole('button', { name: 'sample-folder', exact: true })
  await expect(guide.getByRole('button', { name: 'notes.txt', exact: true })).toBeVisible()
  await selectedFolder.click()
  await expect(guide.getByRole('button', { name: 'notes.txt', exact: true })).toBeHidden()
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await expect(file).toBeVisible()
  await expect(file.locator('../..')).toHaveCSS('border-inline-start-width', '0px')
  await expect(guide.getByRole('separator')).toHaveCount(0)
  const categoryPanel = guide.locator(
    `[id="${await categoryHeading.getAttribute('aria-controls')}"]`
  )
  const fourthLevel = categoryPanel.getByRole('button', { name: 'results', exact: true })
  const fourthLevelPanel = categoryPanel.locator(
    `[id="${await fourthLevel.getAttribute('aria-controls')}"]`
  )
  await expect(
    fourthLevelPanel.getByRole('button', { name: 'second.txt', exact: true })
  ).toHaveCount(2)
  await expect(categoryPanel.getByRole('button', { name: 'deeper', exact: true })).toHaveCount(0)
  await expect(categoryPanel).toHaveCSS('transition-property', 'grid-template-rows')
  await expect(categoryPanel).toHaveCSS('transition-duration', '0.15s')
  await categoryHeading.click()
  await expect(categoryHeading).toHaveAttribute('aria-expanded', 'false')
  await expect(file).toBeHidden()
  await categoryHeading.press('Space')
  await expect(categoryHeading).toHaveAttribute('aria-expanded', 'true')
  await expect(file).toBeVisible()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(categoryPanel).toHaveCSS('transition-property', 'none')
  const importedSessionId = await page.evaluate(async (projectId) => {
    const groups = await window.api.packageAttachments.list({ projectId })
    return groups.find((group) => group.readOnly)!.index.sessionId
  }, projectId)
  const sessionOpenButton = (id: string): string =>
    `[data-session-id="${id}"] [data-slot="session-open-button"]`
  await page.getByRole('button', { name: 'Expand sidebar panel' }).click()
  await page.locator(sessionOpenButton(sessionId)).click()
  await expect(guide).toBeVisible()
  await expect(page.getByRole('region', { name: 'Imported research history' })).toHaveCount(0)
  await guide.getByRole('button', { name: 'Open conversation', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Imported research history' })).toBeVisible()
  await expect(selectedFolder).toHaveAttribute('aria-expanded', 'false')

  const reopened = await app.restart()
  await reopened
    .getByRole('region', { name: 'Projects', exact: true })
    .getByRole('button', { name: 'Attachment folder drop', exact: true })
    .click()
  await reopened.locator(sessionOpenButton(importedSessionId)).click()
  await reopened
    .getByRole('region', { name: 'Imported research history' })
    .getByRole('button', { name: 'Session package guide' })
    .click()
  const reopenedGuide = reopened.getByRole('region', { name: 'Session package guide' })
  await expect(reopenedGuide.getByRole('button', { name: 'first.txt' })).toBeVisible()
  await reopened.emulateMedia({ colorScheme: 'dark' })
  await expect(reopenedGuide.getByRole('button', { name: 'Measurements' })).toBeVisible()
  await reopened.screenshot({ path: testInfo.outputPath('guide-folders-dark.png') })
})

async function openResourceExport(app: ElectronApp): Promise<{
  page: Page
  dialog: Locator
  archive: string
  projectId: string
  sessionId: string
}> {
  const first = await app.completeOnboarding()
  const projectId = await first.evaluate(
    async () => (await window.api.projects.create({ name: 'Package resources' })).id
  )
  const sessionId = 'attachment-resources'
  const page = await app.restartWithSessionFixture({
    id: sessionId,
    projectId,
    title: 'Package resources',
    cwd: '',
    status: 'idle',
    messages: [
      {
        id: 'resource-prompt',
        role: 'user',
        content: 'Find references for the attachment fixture.',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      }
    ],
    activities: [
      {
        id: 'search',
        kind: 'tool',
        title: 'Search articles',
        status: 'completed',
        providerToolName: 'mcp.pubmed.search_articles',
        promptMessageId: 'resource-prompt',
        sortIndex: 0,
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      },
      ...['boltz', 'alphafold2'].map((skillId, index) => ({
        id: `loaded-${skillId}`,
        kind: 'tool' as const,
        title: `Loaded skill: ${skillId}`,
        status: 'completed' as const,
        promptMessageId: 'resource-prompt',
        sortIndex: index + 1,
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      }))
    ],
    createdAt: 1,
    updatedAt: 1
  })
  const archive = await app.configureSessionPackageDialogs()
  await startFixtureExport(page, projectId, sessionId)

  const dialog = page.getByRole('dialog', { name: 'Export Session package', exact: true })
  return { page, dialog, archive, projectId, sessionId }
}

test('scrolls long attachment lists in both directions during a category drag', async ({
  app
}, testInfo) => {
  const { page, dialog } = await openResourceExport(app)
  await dialog.getByRole('button', { name: 'Attachments', exact: true }).click()
  const panel = dialog.getByRole('tabpanel', { name: 'Files', exact: true })
  const path = testInfo.outputPath('Research')
  await mkdir(join(path, 'Data'), { recursive: true })
  await Promise.all(
    Array.from({ length: 24 }, (_, i) =>
      writeFile(join(path, 'Data', `sample-${i}.csv`), `sample,${i}`)
    )
  )
  await panel.locator('input[webkitdirectory]').setInputFiles(path)
  await expect(panel.getByTitle('sample-23.csv')).toBeVisible()
  await panel.getByRole('button', { name: 'New category' }).click()
  const input = panel.getByRole('textbox', { name: 'Category', exact: true })
  await input.fill('Reports')
  await input.press('Enter')
  const list = panel.locator('fieldset')
  const scrollTop = (): Promise<number> => list.evaluate((el) => el.scrollTop)
  // The outer dialog can clip the list behind its footer. Expose both edges before dragging.
  await list.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
  await panel.getByRole('button', { name: 'Reports', exact: true }).hover()
  await expect(list).toBeInViewport({ ratio: 0.99 })
  const box = (await list.boundingBox())!
  const inset = Math.min(36, box.height / 8)
  const x = box.x + box.width * 0.75
  const start = await scrollTop()
  await page.mouse.down()
  await page.mouse.move(x, box.y + box.height - inset)
  await expect.poll(scrollTop, { timeout: 5000 }).toBeGreaterThan(start + 40)
  await page.mouse.move(x, box.y + box.height + 8)
  const outside = await scrollTop()
  await expect.poll(scrollTop).toBeGreaterThan(outside + 80)
  const center = Math.floor(box.y + box.height / 2)
  await page.mouse.move(x, center)
  const preview = page.locator('[data-slot="category-drag-preview"]')
  const zones = list.locator('[data-slot="category-drop-zones"]')
  await expect(zones).toBeVisible()
  const middle = await scrollTop()
  expect(middle).toBeGreaterThan(outside + 80)
  const target = (await zones.boundingBox())!
  expect(target.y).toBeLessThan(center)
  expect(target.y + target.height).toBeGreaterThan(center)
  const tip = (await preview.boundingBox())!
  expect(center - (tip.y + tip.height)).toBeCloseTo(8, 0)
  if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1')
    await page.screenshot({ path: testInfo.outputPath('scroll.png'), scale: 'css' })
  await page.mouse.move(x, box.y + inset)
  await expect.poll(scrollTop).toBeLessThan(middle - 40)
  await page.mouse.move(x, box.y - 8)
  await expect.poll(scrollTop).toBe(0)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(preview).toHaveCount(0)
  await expect(list.locator('[data-category-trigger]').first()).toHaveText('Reports')
  await dialog.getByRole('button', { name: 'Choose save location…' }).click()
  await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible()
})

test('sorts, nests and flattens attachment categories before export', async ({ app }, testInfo) => {
  const { page, dialog, archive } = await openResourceExport(app)
  await dialog.getByRole('button', { name: 'Attachments', exact: true }).click()
  const panel = dialog.getByRole('tabpanel', { name: 'Files', exact: true })
  const folder = (name: string): Locator => panel.getByRole('button', { name, exact: true })
  const path = testInfo.outputPath('Experiment')
  await mkdir(join(path, 'Raw'), { recursive: true })
  await writeFile(join(path, 'summary.txt'), 'summary')
  await writeFile(join(path, 'Raw', 'data.csv'), 'sample')
  await panel.locator('input[webkitdirectory]').setInputFiles(path)
  await expect(panel.getByTitle('data.csv')).toBeVisible()
  await folder('Experiment').click()
  for (const name of ['Report', 'Appendix']) {
    await folder('New category').click()
    const input = panel.getByRole('textbox', { name: 'Category', exact: true })
    await input.fill(name)
    await input.press('Enter')
  }
  const preview = page.locator('[data-slot="category-drag-preview"]')
  const line = panel.locator('[data-slot="category-sort-line"]')
  const zones = panel.locator('[data-slot="category-drop-zones"]')
  const start = async (name: string): Promise<void> => {
    const title = folder(name)
    await title.hover()
    await page.mouse.down()
  }
  const capture = async (name: string): Promise<void> => {
    if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1')
      await page.screenshot({ path: testInfo.outputPath(name + '.png') })
  }
  await start('Experiment')
  const report = (await folder('Report').boundingBox())!
  const x = report.x + (await folder('Report').locator('../..').boundingBox())!.width * 0.75
  await page.mouse.move(x, report.y + 12)
  await expect(line).toHaveCSS('height', '4px')
  await expect(zones).toHaveCount(0)
  await expect(preview).toContainText('Release to move before')
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(preview).toHaveCount(0)
  await expect(dialog).toBeVisible()
  await expect(folder('Experiment')).toHaveAttribute('aria-expanded', 'false')
  await start('Experiment')
  await page.mouse.move(x, report.y + report.height / 2)
  await expect(zones).toBeVisible()
  await expect(line).toHaveCount(0)
  await expect(preview).toContainText('Release to add as a subcategory')
  await expect(folder('Experiment')).toHaveCSS('outline-style', 'none')
  await expect(panel).not.toHaveCSS('outline-style', 'dashed')
  await capture('nest')
  await page.mouse.up()
  const group = folder('Report').locator('../..')
  await expect(group.getByRole('button', { name: 'Experiment', exact: true })).toBeVisible()
  if ((await folder('Experiment').getAttribute('aria-expanded')) === 'true')
    await folder('Experiment').click()
  await page.emulateMedia({ colorScheme: 'dark' })
  await start('Appendix')
  const experiment = (await folder('Experiment').boundingBox())!
  const y = experiment.y + experiment.height
  await page.mouse.move(x, y)
  await expect(preview).toContainText('Level 1')
  await page.mouse.move(x + 32, y)
  await expect(preview).toContainText('Level 2')
  const icon = (await folder('Experiment').locator('[data-category-icon]').boundingBox())!
  expect((await line.boundingBox())!.x).toBeCloseTo(icon.x + icon.width / 2, 0)
  await capture('sort')
  await page.mouse.move(x, y)
  await expect(preview).toContainText('Level 1')
  await page.mouse.move(x + 32, y)
  await page.mouse.up()
  await expect(group.getByRole('button', { name: 'Appendix', exact: true })).toBeVisible()
  await page.emulateMedia({ colorScheme: 'light' })
  // Move the whole branch out again, then flatten it onto the expanded Report.
  await start('Experiment')
  const top = (await folder('Report').boundingBox())!
  await page.mouse.move(x, top.y + 5)
  await expect(preview).toContainText('Release to move before')
  await page.mouse.up()
  await expect(panel.locator('[data-category-trigger]').first()).toHaveText('Experiment')
  if ((await folder('Experiment').getAttribute('aria-expanded')) === 'true')
    await folder('Experiment').click()
  await start('Experiment')
  const target = (await folder('Report').boundingBox())!
  await page.mouse.move(target.x + 50, target.y + target.height / 2)
  await expect(preview).toContainText('Release to move all files')
  await expect(zones).toBeVisible()
  const zone = (await zones.boundingBox())!
  expect(zone.height).toBeCloseTo((await group.boundingBox())!.height, 0)
  await page.mouse.move(zone.x + zone.width / 4, zone.y + zone.height / 2)
  await expect(preview).toContainText('Release to move all files')
  await capture('flatten')
  await page.mouse.up()
  await expect(folder('Experiment')).toHaveCount(0)
  await expect(folder('Raw')).toHaveCount(0)
  await expect(group.getByTitle('data.csv')).toBeVisible()
  await expect(group.getByTitle('summary.txt')).toBeVisible()
  const fileIcon = (await group
    .locator('[data-package-note-row]')
    .first()
    .locator('svg')
    .first()
    .boundingBox())!
  const folderIcon = (await folder('Appendix').locator('[data-category-icon]').boundingBox())!
  expect(fileIcon.x + fileIcon.width / 2).toBeCloseTo(folderIcon.x + folderIcon.width / 2, 0)
  await capture('result')
  await dialog.getByRole('button', { name: 'Choose save location…' }).click()
  await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible()
  const unpacked = testInfo.outputPath('sorted')
  await readPackageArchive(archive, unpacked)
  const index: PackageAttachmentIndex = JSON.parse(
    await readFile(join(unpacked, 'attachment', 'attachment.json'), 'utf8')
  )
  expect(index.categories.map((c) => c.name)).toEqual(['Report', 'Appendix'])
  expect(index.categories[1].parentId).toBe(index.categories[0].id)
  expect(
    index.files
      .filter((f) => f.categoryId === index.categories[0].id)
      .map((f) => f.originalName)
      .sort()
  ).toEqual(['data.csv', 'summary.txt'])
})

test('keeps attachment tabs and rows visually consistent', async ({ app }) => {
  const { page, dialog } = await openResourceExport(app)
  const attachments = dialog.getByRole('button', { name: 'Attachments', exact: true })
  await attachments.click()
  const tabs = dialog.getByRole('tablist', { name: 'Attachments' })
  const filesTab = tabs.getByRole('tab', { name: 'Files', exact: true })
  const skillsTab = tabs.getByRole('tab', { name: 'Skills', exact: true })
  const height = async (control: Locator): Promise<number> =>
    control.evaluate((element) => element.getBoundingClientRect().height)
  const fileActionHeight = await height(
    dialog.getByRole('button', { name: 'Upload files', exact: true })
  )
  expect(await height(dialog.getByRole('button', { name: 'New category' }))).toBeCloseTo(
    fileActionHeight
  )
  // Opening Attachments scrolls and resizes the dialog. Compare both edges in one layout frame.
  const tabPanelGap = await tabs.evaluate((list) => {
    const panel = list.parentElement!.querySelector('[role="tabpanel"][data-state="active"]')!
    return panel.getBoundingClientRect().top - list.getBoundingClientRect().bottom
  })
  expect(tabPanelGap).toBeCloseTo(0)
  await expect(filesTab).toHaveAccessibleDescription('0')
  await expect(skillsTab).toHaveAccessibleDescription('2')
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(page.locator('html')).not.toHaveClass(/\bdark\b/)
  const filesPanel = dialog.getByRole('tabpanel', { name: 'Files', exact: true })
  await filesPanel.locator('input[type=file][multiple]').setInputFiles({
    name: 'row-reference.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('Example')
  })
  const referenceName = filesPanel.getByTitle('row-reference.md', { exact: true })
  const referenceRow = referenceName.locator('xpath=ancestor::*[@draggable="true"][1]')
  const rowHeight = (await referenceRow.boundingBox())!.height
  const nameSize = await referenceName.evaluate((element) => getComputedStyle(element).fontSize)
  await referenceRow.hover()
  const hoverBackground = await referenceRow.evaluate(
    (element) => getComputedStyle(element).backgroundColor
  )
  await referenceRow.getByRole('button', { name: 'Remove attachment row-reference.md' }).click()
  await page
    .getByRole('dialog', { name: 'Remove “row-reference.md”?' })
    .getByRole('button', { name: 'Remove', exact: true })
    .click()
  await expect(filesTab).toHaveAccessibleDescription('0')
  const expectSharedRowStyle = async (
    row: Locator,
    name: string,
    firstMetadata: string,
    dividers: number
  ): Promise<void> => {
    await expect(row.getByTitle(name, { exact: true })).toHaveCSS('font-size', nameSize)
    const metadata = row.getByText(firstMetadata, { exact: true }).locator('..')
    expect(await metadata.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeLessThan(
      parseFloat(nameSize)
    )
    await expect(metadata.locator(':scope > [aria-hidden="true"]')).toHaveCount(dividers)
    expect((await row.boundingBox())!.height).toBeCloseTo(rowHeight)
    await row.hover()
    await expect(row).toHaveCSS('background-color', hoverBackground)
  }
  for (const tab of await tabs.getByRole('tab').all()) {
    expect(await height(tab)).toBeCloseTo(await height(filesTab))
    await expect(tab).toHaveCSS('align-items', 'baseline')
    for (const property of ['font-size', 'line-height']) {
      await expect(tab.locator('span')).toHaveCSS(
        property,
        await tab.evaluate(
          (element, name) => getComputedStyle(element).getPropertyValue(name),
          property
        )
      )
    }
  }
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme })
    const root = page.locator('html')
    if (colorScheme === 'dark') await expect(root).toHaveClass(/\bdark\b/)
    else await expect(root).not.toHaveClass(/\bdark\b/)
    await expect(tabs.getByRole('tab', { selected: true })).toHaveAccessibleName('Files')
    expect(await filesTab.evaluate((tab) => getComputedStyle(tab).fontWeight)).toBe('500')
    const primary = await filesTab.evaluate((tab) => getComputedStyle(tab).color)
    expect(await filesTab.evaluate((tab) => getComputedStyle(tab).borderBottomWidth)).toBe('0px')
    const inactiveBackground = await skillsTab.evaluate(
      (tab) => getComputedStyle(tab).backgroundColor
    )
    await expect(filesTab).not.toHaveCSS('background-color', inactiveBackground)
    await expect(skillsTab).toHaveCSS('font-weight', '500')
    await expect(skillsTab).not.toHaveCSS('color', primary)
    const fileUpload = filesPanel.getByRole('button', { name: 'Upload files', exact: true })
    // Read the shared base color instead of a hover color left by the upload interaction.
    await filesTab.hover()
    const colors = await fileUpload.evaluate(async (element) => {
      await Promise.allSettled(element.getAnimations().map((animation) => animation.finished))
      const { backgroundColor, color } = getComputedStyle(element)
      return { backgroundColor, color }
    })
    await skillsTab.click()
    const skillPanel = dialog.getByRole('tabpanel', { name: 'Skills', exact: true })
    for (const name of ['Upload local file', 'Upload options']) {
      const segment = skillPanel.getByRole('button', { name, exact: true })
      await expect(segment).toHaveCSS('background-color', colors.backgroundColor)
      await expect(segment).toHaveCSS('color', colors.color)
    }
    await filesTab.click()
  }
  await filesTab.press('ArrowRight')
  await expect(skillsTab).toBeFocused()
  await expect(tabs.getByRole('tab', { selected: true })).toHaveAccessibleName('Skills')
  await expect(skillsTab).toHaveCSS('font-weight', '500')
  await expect(skillsTab).toHaveCSS('border-bottom-width', '0px')
  const skills = dialog.getByRole('tabpanel', { name: 'Skills', exact: true })
  const upload = skills.getByRole('button', { name: 'Upload local file' })
  const options = skills.getByRole('button', { name: 'Upload options' })
  // A transparent button border cuts a visible seam through the shared toolbar surface.
  for (const segment of [upload, options]) {
    await expect(segment).toHaveCSS('border-width', '0px')
    expect(await height(segment)).toBeCloseTo(fileActionHeight)
  }
  const boltz = skills.getByRole('checkbox', { name: 'Boltz', exact: true })
  await expectSharedRowStyle(
    skills.getByRole('listitem').filter({
      has: page.getByRole('checkbox', { name: 'Boltz', exact: true })
    }),
    'Boltz',
    'Reference only',
    1
  )
  const alphaFold = skills.getByRole('checkbox', { name: 'AlphaFold2', exact: true })
  await expect(boltz).toHaveAccessibleDescription('Reference only · From this session')
  await alphaFold.uncheck()
  await expect(alphaFold).toHaveAccessibleDescription('Reference only · From this session')
  await alphaFold.check()
  const connectorsTab = dialog.getByRole('tab', { name: 'Connectors', exact: true })
  await connectorsTab.click()
  const connectors = dialog.getByRole('tabpanel', { name: 'Connectors', exact: true })
  expect(await height(connectors.getByRole('button', { name: 'Upload local file' }))).toBeCloseTo(
    fileActionHeight
  )
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const pubmed = connectors.getByRole('checkbox', { name: /PubMed/i })
  const pubmedRow = connectors.getByRole('listitem').filter({ hasText: /PubMed/i })
  await expect(pubmed).toBeChecked()
  await connectorsTab.hover()
  const transparent = 'rgba(0, 0, 0, 0)'
  const pubmedName = (await pubmed.getAttribute('aria-label'))!
  await expectSharedRowStyle(pubmedRow, pubmedName, 'Reference only', 1)
  await connectorsTab.hover()
  await expect(pubmedRow).toHaveCSS('background-color', transparent)
  await pubmedRow.hover()
  await expect(pubmedRow).not.toHaveCSS('background-color', transparent)
  await pubmedRow.getByText(/PubMed/i).click()
  await expect(pubmed).not.toBeChecked()
  await expect(pubmed).toHaveCSS('border-width', '0px')
  const checkboxShadow = await pubmed.evaluate((element) => getComputedStyle(element).boxShadow)
  expect(checkboxShadow).toMatch(/0px 0px 0px 1px inset/)
  await expect(pubmedRow).not.toHaveCSS('background-color', transparent)
  await connectorsTab.hover()
  await expect(pubmedRow).toHaveCSS('background-color', transparent)
  await pubmed.press('Space')
  await expect(pubmed).toBeChecked()
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await dialog.getByRole('tab', { name: 'Specialists' }).click()
  expect(await height(dialog.getByRole('button', { name: 'Upload local file' }))).toBeCloseTo(
    fileActionHeight
  )
})

test('packages selected Skill, Connector and Specialist folders as resource ZIPs', async ({
  app
}, testInfo) => {
  test.setTimeout(120000)
  const { page, dialog, archive } = await openResourceExport(app)
  await dialog.getByRole('button', { name: 'Attachments', exact: true }).click()
  const folders = [
    {
      tab: 'Skills',
      kind: 'skill',
      folder: 'screening',
      name: 'screening',
      files: {
        '.gitignore': 'tmp/',
        '.github/workflows/check.yml': 'name: Check',
        'SKILL.md': '---\nname: screening\ndescription: Screen titles\n---\nReview the titles.',
        'references/criteria.md': 'Include controlled trials.'
      }
    },
    {
      tab: 'Connectors',
      kind: 'connector',
      folder: 'literature',
      name: 'literature-search',
      files: {
        'source.json': JSON.stringify({
          mcpServers: {
            'literature-search': {
              command: 'node',
              args: ['search.js'],
              env: { SEARCH_TOKEN: 'synthetic-folder-value' }
            }
          }
        })
      }
    },
    {
      tab: 'Specialists',
      kind: 'specialist',
      folder: 'reviewer',
      name: 'Study reviewer',
      files: {
        'manifest.json': JSON.stringify({
          schema_version: 1,
          id: 'study-reviewer',
          version: '1.0.0',
          exported_with_app_version: '1.0.0'
        }),
        'specialist.json': JSON.stringify({
          name: 'Study reviewer',
          description: 'Review selected studies.',
          system_prompt: 'Review these studies.',
          skill_ids: [],
          connector_ids: []
        })
      }
    }
  ] satisfies Array<{
    tab: string
    kind: string
    folder: string
    name: string
    files: Record<string, string>
  }>
  for (const { tab, folder, name, files } of folders) {
    const root = testInfo.outputPath('source', folder)
    for (const [relative, contents] of Object.entries(files)) {
      const file = join(root, relative)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, contents)
    }
    await dialog.getByRole('tab', { name: tab, exact: true }).click()
    const panel = dialog.getByRole('tabpanel', { name: tab, exact: true })
    await panel.getByRole('button', { name: 'Upload options' }).click()
    const chooser = page.waitForEvent('filechooser')
    await page.getByRole('menuitem', { name: 'Upload folder' }).click()
    await (await chooser).setFiles(root)
    const feedback = panel.locator('[data-slot="attachment-upload-error"]')
    await expect(feedback.getByRole('status')).toHaveText(`Folder packaged as ${folder}.zip.`)
    await expect(feedback.locator('[data-alert-level="success"]')).toBeInViewport({ ratio: 1 })
    if (tab === 'Skills' && process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1')
      await panel.screenshot({ path: testInfo.outputPath('folder-packaged.png') })
    await feedback.getByRole('button', { name: 'Dismiss', exact: true }).click()
    await expect(feedback.getByRole('status')).toBeHidden()
    await expect(panel.getByRole('checkbox', { name, exact: true })).toBeChecked()
  }
  await dialog.getByRole('button', { name: 'Choose save location…' }).click()
  await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible({
    timeout: 30000
  })
  const unpacked = testInfo.outputPath('unpacked')
  await readPackageArchive(archive, unpacked)
  const directory = join(unpacked, 'attachment')
  const index: PackageAttachmentIndex = JSON.parse(
    await readFile(join(directory, 'attachment.json'), 'utf8')
  )
  expect(index.files.filter((file) => file.resource)).toHaveLength(folders.length)
  for (const { folder, kind, name } of folders) {
    expect(index.files).toContainEqual(
      expect.objectContaining({
        name: `${folder}.zip`,
        resource: expect.objectContaining({ kind, name })
      })
    )
    expect((await stat(join(directory, `${folder}.zip`))).size).toBeGreaterThan(0)
  }
})

test('validates local resources and exports selected session resources flat', async ({
  app
}, testInfo) => {
  test.setTimeout(120000)
  const { page, dialog, archive, projectId, sessionId } = await openResourceExport(app)
  await dialog.getByRole('button', { name: 'Attachments', exact: true }).click()
  const filesTab = dialog.getByRole('tab', { name: 'Files', exact: true })
  const filesPanel = dialog.getByRole('tabpanel', { name: 'Files', exact: true })
  const skillsTab = dialog.getByRole('tab', { name: 'Skills', exact: true })
  const skills = dialog.getByRole('tabpanel', { name: 'Skills', exact: true })
  const connectorsTab = dialog.getByRole('tab', { name: 'Connectors', exact: true })
  const connectors = dialog.getByRole('tabpanel', { name: 'Connectors', exact: true })
  await connectorsTab.click()
  const connectorStatus = connectors.locator('[data-slot="attachment-upload-error"]')
  const uploadAlert = connectorStatus.getByRole('alert')
  if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1') {
    await page.evaluate(() => {
      const slice = File.prototype.slice
      File.prototype.slice = function (...args: Parameters<File['slice']>) {
        const blob = slice.apply(this, args)
        if (this.name !== 'invalid.json') return blob
        File.prototype.slice = slice
        const read = blob.arrayBuffer.bind(blob)
        blob.arrayBuffer = () =>
          new Promise((resolve, reject) => {
            document.addEventListener(
              'release-review-connector-upload',
              () => {
                void read().then(resolve, reject)
              },
              { once: true }
            )
          })
        return blob
      }
    })
  }
  await connectors.locator('input[type=file]:not([webkitdirectory])').setInputFiles({
    name: 'invalid.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{')
  })
  const invalidJson =
    'This file is not valid JSON. Correct it or choose another Connector configuration.'
  if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1') {
    const progress = connectorStatus.getByRole('progressbar', { name: 'Upload progress' })
    try {
      await expect(progress).toBeVisible()
      await expect(connectorStatus.getByRole('status')).toHaveText('Processing selected files…')
      await expect(connectorStatus.getByRole('button', { name: 'Cancel' })).toBeVisible()
      await expect(dialog.getByRole('progressbar', { name: 'Upload progress' })).toHaveCount(1)
      await progress.scrollIntoViewIfNeeded()
      await dialog.screenshot({ path: testInfo.outputPath('review-connector-progress.png') })
    } finally {
      await page.evaluate(() =>
        document.dispatchEvent(new Event('release-review-connector-upload'))
      )
    }
  }
  await expect(uploadAlert).toHaveText(invalidJson)
  if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1') {
    await uploadAlert.scrollIntoViewIfNeeded()
    await dialog.screenshot({ path: testInfo.outputPath('review-connector-error.png') })
  }
  const details = connectorStatus.locator('details')
  await expect(details.locator('pre')).toBeHidden()
  await details.locator('summary').press('Enter')
  await page.keyboard.press('Tab')
  const diagnostic = details.locator('pre')
  await expect(diagnostic).toBeFocused()
  await expect(diagnostic).toBeInViewport({ ratio: 0.9 })
  await expect(diagnostic).toContainText('CONNECTOR_JSON_INVALID')
  await expect(diagnostic).toContainText('The selected file is not valid JSON.')
  await skillsTab.click()
  await expect(uploadAlert).toBeHidden()
  await connectorsTab.click()
  await expect(uploadAlert).toHaveText(invalidJson)
  await expect(connectors.getByRole('checkbox')).toHaveCount(1)
  await connectors.locator('input[type=file]:not([webkitdirectory])').setInputFiles({
    name: 'incomplete.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{}')
  })
  await expect(uploadAlert).toHaveText(
    'This JSON does not describe a usable Connector. Choose a Connector configuration and try again.'
  )
  const connectorFile = {
    name: 'fixture-connector.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        mcpServers: {
          'fixture-connector': { command: 'node', args: ['fixture.js'] }
        }
      })
    )
  }
  await connectors.locator('input[type=file]:not([webkitdirectory])').setInputFiles(connectorFile)
  const uploadedConnectorName = 'fixture-connector'
  await expect(connectors.getByRole('checkbox', { name: uploadedConnectorName })).toBeChecked()
  await expect(uploadAlert).toBeHidden()
  await expect(connectorsTab).toHaveAccessibleDescription('2')
  type ResourceUpload = { name: string; mimeType: string; buffer: Buffer }
  const expectDuplicateSkipped = async (
    panel: Locator,
    name: string,
    file: ResourceUpload
  ): Promise<void> => {
    await panel.locator('input[type=file]:not([webkitdirectory])').setInputFiles({
      ...file,
      name: `duplicate-${file.name}`
    })
    const feedback = panel.locator('[data-slot="attachment-upload-error"]')
    const alert = feedback.getByRole('alert')
    await expect(alert).toContainText(`Skipped ${name} because it is already attached.`, {
      timeout: 5000
    })
    await expect(feedback.locator('[data-alert-level="warning"]')).toBeVisible()
    await expect(panel.getByRole('checkbox', { name, exact: true })).toHaveCount(1)
    await feedback.getByRole('button', { name: 'Dismiss error', exact: true }).click()
    await expect(alert).toBeHidden()
  }
  await expectDuplicateSkipped(connectors, uploadedConnectorName, connectorFile)
  const removeLocalResource = async (panel: Locator, name: string): Promise<void> => {
    const checkbox = panel.getByRole('checkbox', { name, exact: true })
    const remove = panel.getByRole('button', { name: `Remove ${name}`, exact: true })
    const confirmation = page.getByRole('dialog', { name: `Remove “${name}”?`, exact: true })
    await remove.click()
    await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(confirmation).toBeHidden()
    await expect(checkbox).toBeChecked()
    await remove.click()
    await confirmation.getByRole('button', { name: 'Remove', exact: true }).click()
    await expect(checkbox).toHaveCount(0)
  }
  await removeLocalResource(connectors, uploadedConnectorName)
  await expect(connectors.getByRole('checkbox', { name: /PubMed/i })).toHaveAccessibleDescription(
    'Reference only · From this session'
  )
  await connectors.locator('input[type=file]:not([webkitdirectory])').setInputFiles(connectorFile)
  await expect(connectors.getByRole('checkbox', { name: uploadedConnectorName })).toBeChecked()

  await dialog.getByRole('tab', { name: 'Specialists', exact: true }).click()
  const specialists = dialog.getByRole('tabpanel', { name: 'Specialists', exact: true })
  const resourceUpload = specialists.getByRole('button', { name: 'Upload local file' })
  await expect(resourceUpload).toBeVisible()
  const specialistEntries = {
    'manifest.json': Buffer.from(
      JSON.stringify({
        schema_version: 1,
        id: 'package-ui-fixture',
        version: '1.0.0',
        exported_with_app_version: '1.0.0'
      })
    ),
    'specialist.json': Buffer.from(
      JSON.stringify({
        name: 'Package UI fixture',
        description: 'Reviews the fixture results.',
        system_prompt: 'Review the fixture results for completeness.',
        skill_ids: ['omit-methods'],
        connector_ids: []
      })
    ),
    'skills/omit-methods/SKILL.md': Buffer.from(
      '---\nname: omit-methods\ndescription: Embedded Specialist skill\n---\nUse the Specialist method.'
    )
  }
  const specialistArchive = buildDeterministicSpecialistZip(specialistEntries)
  const specialistFile = {
    name: 'fixture-specialist.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from(specialistArchive)
  }
  await specialists.locator('input[type=file]:not([webkitdirectory])').setInputFiles(specialistFile)
  const specialist = specialists.getByRole('checkbox', { name: 'Package UI fixture' })
  await expect(specialist).toBeChecked()
  await removeLocalResource(specialists, 'Package UI fixture')
  await specialists.locator('input[type=file]:not([webkitdirectory])').setInputFiles(specialistFile)
  await expect(specialist).toBeChecked()
  await dialog.getByRole('tab', { name: 'Skills', exact: true }).click()
  const skillSource = (name: string): Buffer =>
    Buffer.from(`---\nname: ${name}\ndescription: Local attachment fixture\n---\n# Methods\n`)
  const skillFile = (name: string): ResourceUpload => ({
    name: `${name}.md`,
    mimeType: 'text/markdown',
    buffer: skillSource(name)
  })
  const skillArchive: ResourceUpload = {
    name: 'package-methods.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from(
      buildDeterministicSpecialistZip({
        'SKILL.md': skillSource('package-methods'),
        'references/method.txt': Buffer.from('Supplemental method.')
      })
    )
  }
  const repackedSkill = {
    ...skillArchive,
    buffer: Buffer.from(
      buildDeterministicSpecialistZip({
        'repacked-skill/SKILL.md': skillSource('package-methods'),
        'repacked-skill/references/method.txt': Buffer.from('Supplemental method.')
      })
    )
  }
  expect(repackedSkill.buffer).not.toEqual(skillArchive.buffer)
  const uploadedSkills = [
    { name: 'package-methods', file: skillArchive, format: 'ZIP' },
    { name: 'omit-methods', file: skillFile('omit-methods'), format: 'MD' }
  ]
  for (const { name, file, format } of uploadedSkills) {
    await skills.locator('input[type=file]:not([webkitdirectory])').setInputFiles(file)
    await expect(skills.getByRole('checkbox', { name })).toBeChecked()
    await expect(skills.getByRole('checkbox', { name })).toHaveAccessibleDescription(
      `${formatPackageBytes(file.buffer.byteLength)} · ${format} · Local upload`
    )
  }
  await removeLocalResource(skills, 'omit-methods')
  await skills
    .locator('input[type=file]:not([webkitdirectory])')
    .setInputFiles(skillFile('omit-methods'))
  await skills.getByRole('checkbox', { name: 'omit-methods' }).uncheck()
  const dataName = 'Data [A] (1)#%.csv'
  await dialog.locator('input[type=file][multiple]').setInputFiles({
    name: dataName,
    mimeType: 'text/csv',
    buffer: Buffer.from('value\n731')
  })
  await expect(filesTab).toHaveAccessibleDescription('1')

  const editor = dialog.getByRole('textbox', { name: 'introduction.md', exact: true })
  const picker = dialog.getByRole('listbox', { name: 'Insert attachment link' })
  await fillSource(editor, 'Data: @')
  await expect(picker.getByRole('option', { name: /omit-methods/ })).toHaveCount(0)
  await expect(picker.getByRole('option', { name: /Data \[A\]/ })).toBeVisible()
  await fillSource(editor, 'Data: !@')
  await editor.press('Escape')
  await expect(picker).toBeHidden()
  await expect(dialog).toBeVisible()
  await editor.pressSequentially('Data')
  await editor.press('Enter')
  const dataLink = 'Data: \\![Data \\[A\\] (1)#%.csv](./Data%20%5BA%5D%20%281%29%23%25.csv)'
  await expect.poll(() => visibleSource(editor)).toBe(dataLink)
  await fillSource(editor, dataLink + '\n\nSkill: @package-me')
  await picker.getByRole('option', { name: /package-methods/ }).click()
  await expect(editor).toBeFocused()
  await expect
    .poll(() => visibleSource(editor))
    .toMatch(/Skill: \[package-methods\]\(\.\/\.resources\/skill\/local-[\da-f-]+\)$/)
  await fillSource(editor, (await visibleSource(editor)) + '\n\nConnector: @pubmed')
  await editor.press('Enter')
  await expect
    .poll(() => visibleSource(editor))
    .toMatch(/Connector: \[PubMed\]\(\.\/\.resources\/connector\/pubmed\)$/i)
  const note =
    (await visibleSource(editor)) +
    '\n\n[Handwritten](Data%20%5BA%5D%20%281%29%23%25.csv)' +
    (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1'
      ? '\n\nThe attachment contains the original station measurements.'.repeat(48)
      : '') +
    '\n\n[Missing](../Data%20%5BA%5D%20%281%29%23%25.csv)'
  await fillSource(editor, note)

  await dialog.getByRole('radio', { name: 'Preview', exact: true }).click()
  const notePreview = dialog.getByRole('region', { name: 'Preview' })
  await expect(notePreview).toContainText('Data: !' + dataName)
  await connectorsTab.click()
  const linkedRows = [
    {
      name: dataName,
      controls: [
        filesPanel.getByRole('button', { name: 'Preview', exact: true }),
        filesPanel.getByRole('button', { name: `Remove attachment ${dataName}` })
      ]
    },
    {
      name: 'package-methods',
      controls: [skills.getByRole('checkbox', { name: 'package-methods' })]
    }
  ]
  for (const activation of ['pointer', 'keyboard']) {
    for (const { name, controls } of linkedRows) {
      const link = notePreview.getByRole('link', { name, exact: true })
      if (activation === 'pointer') await link.click()
      else await link.press('Enter')

      const row = dialog.locator('[data-package-note-row]').filter({ hasText: name })
      await expect(row).toBeFocused()
      for (const control of controls) {
        await page.keyboard.press('Tab')
        await expect(control).toBeFocused()
      }
    }
  }

  await dialog.getByRole('button', { name: 'Choose save location…' }).click()
  await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible({
    timeout: 30000
  })
  const unpacked = testInfo.outputPath('unpacked')
  const manifest = await readPackageArchive(archive, unpacked)
  expect(manifest.requiredFeatures).toContain('attachment-resources-v1')
  const attachment = join(unpacked, 'attachment')
  expect((await readdir(attachment)).sort()).toEqual([
    dataName,
    'attachment.json',
    'fixture-connector.json',
    'fixture-specialist.zip',
    'introduction.md',
    'package-methods.zip'
  ])
  const index = JSON.parse(await readFile(join(attachment, 'attachment.json'), 'utf8'))
  expect(index.resourceReferences).toEqual([
    { kind: 'skill', id: 'boltz', name: 'Boltz' },
    { kind: 'skill', id: 'alphafold2', name: 'AlphaFold2' },
    expect.objectContaining({ kind: 'connector', id: 'pubmed' })
  ])
  expect(index.files).toHaveLength(5)
  expect(await readFile(join(attachment, 'introduction.md'), 'utf8')).toBe(note)
  expect(index.files).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: 'package-methods.zip',
        resource: expect.objectContaining({ kind: 'skill', name: 'package-methods' }),
        resourceContentSha256: expect.stringMatching(/^[a-f0-9]{64}$/)
      }),
      expect.objectContaining({
        name: 'fixture-connector.json',
        resource: expect.objectContaining({ kind: 'connector', name: uploadedConnectorName })
      }),
      expect.objectContaining({
        name: 'fixture-specialist.zip',
        resource: expect.objectContaining({ kind: 'specialist', name: 'Package UI fixture' })
      })
    ])
  )
  expect(await readFile(join(attachment, 'package-methods.zip'))).toEqual(skillArchive.buffer)
  const connectorSize = (await stat(join(attachment, 'fixture-connector.json'))).size
  expect(await readFile(join(attachment, 'fixture-specialist.zip'))).toEqual(
    Buffer.from(specialistArchive)
  )

  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  const listSaved = (): Promise<PackageAttachmentIndex['files']> =>
    page.evaluate(
      async ({ projectId, sessionId }) =>
        (await window.api.packageAttachments.list({ projectId })).find(
          (group) => group.index.sessionId === sessionId
        )!.index.files,
      { projectId, sessionId }
    )
  const firstSaved = await listSaved()
  expect(firstSaved.map((file) => file.originalName).sort()).toEqual([
    dataName,
    'fixture-connector.json',
    'fixture-specialist.zip',
    'introduction.md',
    'omit-methods.md',
    'package-methods.zip'
  ])
  const beginExport = async (): Promise<void> => {
    await startFixtureExport(page, projectId, sessionId)
    await dialog.getByRole('button', { name: 'Attachments', exact: true }).click()
  }
  await app.configureSessionPackageDialogs({ cancelSave: true })
  await beginExport()
  await dialog.getByRole('tab', { name: 'Specialists', exact: true }).click()
  await specialist.uncheck()
  await dialog.getByRole('button', { name: 'Choose save location…' }).click()
  // Cancelling the native picker returns to selection with the unsaved draft intact.
  const attachments = dialog.getByRole('button', { name: 'Attachments', exact: true })
  await expect(attachments).toHaveAttribute('aria-expanded', 'false')
  await attachments.click()
  await dialog.getByRole('tab', { name: 'Specialists', exact: true }).click()
  await expect(specialist).not.toBeChecked()
  expect(await listSaved()).toEqual(firstSaved)
  await dialog.locator('[data-package-footer]').getByRole('button', { name: 'Cancel' }).click()
  await page
    .getByRole('alertdialog', { name: 'Discard changes?' })
    .getByRole('button', { name: 'Discard changes' })
    .click()
  await expect(dialog.getByText('Package operation cancelled', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()

  await app.configureSessionPackageDialogs()
  await beginExport()
  await connectorsTab.click()
  await expect(
    connectors.getByRole('checkbox', { name: uploadedConnectorName })
  ).toHaveAccessibleDescription(`${formatPackageBytes(connectorSize)} · JSON · Local upload`)
  await dialog.getByRole('tab', { name: 'Specialists', exact: true }).click()
  await expect(specialist).toBeChecked()
  await expect(specialist).toHaveAccessibleDescription(
    `${formatPackageBytes(specialistArchive.byteLength)} · ZIP · Local upload`
  )
  await dialog.getByRole('tab', { name: 'Skills', exact: true }).click()
  const savedSkill = skills.getByRole('checkbox', { name: 'omit-methods' })
  await expect(savedSkill).toBeChecked()
  await expect(savedSkill).toHaveAccessibleDescription(
    `${formatPackageBytes(skillSource('omit-methods').byteLength)} · MD · Local upload`
  )
  await expectDuplicateSkipped(skills, 'package-methods', repackedSkill)
  await savedSkill.uncheck()
  await filesTab.click()
  await expect.poll(() => visibleSource(editor)).toBe(note)
  await filesPanel.getByRole('button', { name: 'New category', exact: true }).click()
  await filesPanel.getByRole('textbox', { name: 'Category', exact: true }).fill('Data')
  await filesPanel.getByRole('button', { name: 'Confirm', exact: true }).click()
  await filesPanel.locator('input[type=file][multiple]').setInputFiles([
    { name: 'grouped.txt', mimeType: 'text/plain', buffer: Buffer.from('Grouped file') },
    { name: 'plain.txt', mimeType: 'text/plain', buffer: Buffer.from('Uncategorized file') }
  ])
  const groupedRow = filesPanel
    .getByTitle('grouped.txt', { exact: true })
    .locator('xpath=ancestor::*[@draggable="true"][1]')
  await groupedRow.getByRole('combobox', { name: 'Move to category' }).click()
  await page.getByRole('option', { name: 'Data', exact: true }).click()
  await dialog.getByRole('button', { name: 'Choose save location…' }).click()
  await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible()
  const repeated = testInfo.outputPath('repeated')
  await readPackageArchive(archive, repeated)
  expect((await readdir(join(repeated, 'attachment'))).sort()).toEqual(
    [...(await readdir(attachment)), 'grouped.txt', 'plain.txt'].sort()
  )
  expect(await readFile(join(repeated, 'attachment', 'fixture-specialist.zip'))).toEqual(
    Buffer.from(specialistArchive)
  )
  expect((await listSaved()).filter(({ resource }) => resource)).toEqual(
    firstSaved.filter(({ resource }) => resource)
  )

  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await page.evaluate((projectId) => {
    void window.api.sessions.importPackage({ projectId })
  }, projectId)
  const importing = page.getByRole('dialog', { name: 'Import Session package', exact: true })
  await importing.getByRole('button', { name: 'Import', exact: true }).click()
  await importing.getByRole('button', { name: 'Open imported Session', exact: true }).click()
  const guide = page.getByRole('region', { name: 'Session package guide', exact: true })
  for (const name of ['package-methods', uploadedConnectorName, 'Package UI fixture']) {
    await expect(guide.getByRole('button', { name, exact: true })).toBeAttached()
  }
  const detail = page.locator('#main-content [data-slot="resource-inline-detail"]')
  for (const name of ['Boltz', 'AlphaFold2', /PubMed/i]) {
    await guide.getByRole('button', { name, exact: true }).click()
    await expect(detail).toHaveAccessibleName(name)
    await expect(
      detail
        .locator('[data-slot="resource-detail-header"]')
        .getByRole('heading', { name, exact: true })
    ).toBeVisible()
  }
  const imported = await page.evaluate(
    async (projectId) =>
      (await window.api.packageAttachments.list({ projectId })).find((group) => group.readOnly)
        ?.index,
    projectId
  )
  expect(imported?.resourceReferences).toEqual(index.resourceReferences)
  expect(imported?.files.flatMap(({ resource }) => (resource ? [resource] : []))).toEqual(
    index.files.flatMap(({ resource }: { resource?: unknown }) => (resource ? [resource] : []))
  )

  const centerPanel = page.locator('#main-content')
  await guide.getByRole('button', { name: 'introduction.md', exact: true }).click()
  const noteTab = centerPanel.getByRole('tab', { name: 'introduction.md', exact: true })
  await centerPanel.getByRole('link', { name: dataName, exact: true }).click()
  await expect(centerPanel.getByRole('tabpanel').getByText('731', { exact: true })).toBeVisible()
  await noteTab.click()
  await centerPanel.getByRole('link', { name: 'package-methods', exact: true }).click()
  await expect(
    centerPanel.getByRole('tab', { name: 'package-methods.zip', exact: true })
  ).toHaveAttribute('aria-selected', 'true')
  const status = centerPanel.getByRole('button', { name: /This Skill has not been imported/ })
  await expect(status).toHaveAttribute('aria-expanded', 'false')
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  // Use a long translation to exercise the indexed attachment's separate action row.
  await page.setViewportSize({ width: 900, height: 800 })
  await page.evaluate(() => window.api.locale.setPreference({ preference: 'de' }))
  const actions = centerPanel.getByTestId('package-resource-import-status')
  const detailsButton = actions.getByRole('button', { name: /Importdetails/ })
  const chevron = detailsButton.locator('svg').last()
  await scrollToRowEnd(page, actions.getByRole('status'), chevron)
  await expect(actions.getByRole('button', { name: 'Importieren', exact: true })).toBeInViewport({
    ratio: 0.99
  })
  await centerPanel.screenshot({ path: testInfo.outputPath('attachment-actions-scrolled.png') })
  await chevron.click()
  await expect(detailsButton).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Escape')
  await expect(detailsButton).toHaveAttribute('aria-expanded', 'false')
  await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
  await page.setViewportSize(viewport)
  await expect(status).toBeVisible()
  const rightPanel = page.locator('#right-panel')
  const skillTab = { name: 'package-methods.zip', exact: true }
  await centerPanel.getByRole('tab', skillTab).dragTo(rightPanel.getByTestId('preview-tab-strip'))
  const movedIsland = rightPanel.getByTestId('package-resource-import-status')
  await expect(movedIsland.getByRole('button', { name: 'Import', exact: true })).toBeVisible()
  await expect(rightPanel.getByTestId('preview-card-header')).toContainText(skillTab.name)
  await expect(
    centerPanel.getByRole('button', { name: /This Skill has not been imported/ })
  ).toHaveCount(0)
  if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1') {
    await page.screenshot({ path: testInfo.outputPath('moved-attachment-status.png') })
  }
  await rightPanel
    .getByRole('tab', skillTab)
    .dragTo(centerPanel.getByTestId('conversation-tab-strip'))
  await expect(status).toBeVisible()
  const fileCard = centerPanel.getByTestId('preview-card')
  const before = await fileCard.boundingBox()
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const island = centerPanel.getByTestId('package-resource-import-status')
  const title = island.getByRole('status')
  await title.click()
  await expect(status).toHaveAttribute('aria-expanded', 'true')
  await title.click()
  await expect(status).toHaveAttribute('aria-expanded', 'false')
  // The inset above the text is part of the same disclosure control.
  await status.locator('..').click({ position: { x: 8, y: 2 } })
  await expect(status).toHaveAttribute('aria-expanded', 'true')
  const importDetails = page.getByRole('dialog', { name: 'Import details', exact: true })
  await expect(importDetails.getByText('Not imported', { exact: false })).toBeVisible()
  const bannerHeader = island.locator('[data-alert-variant="banner"]')
  await expect(bannerHeader).toHaveAttribute('data-alert-level', 'warning')
  const islandBox = await status.locator('..').boundingBox()
  expect(islandBox!.x).toBeCloseTo(before!.x)
  expect(islandBox!.width).toBeCloseTo(before!.width)
  expect(before!.y - islandBox!.y - islandBox!.height).toBeCloseTo(8)
  await expect
    .poll(async () => {
      const box = await importDetails.boundingBox()
      return box && [Math.abs(box.x - islandBox!.x) <= 0.5, box.width]
    })
    .toEqual([true, islandBox!.width])
  // Radix rounds its portal position to a device pixel.
  const detailsBox = (await importDetails.boundingBox())!
  expect(Math.abs(detailsBox.y - islandBox!.y - islandBox!.height)).toBeLessThanOrEqual(0.5)
  expect(await fileCard.boundingBox()).toEqual(before)
  await page.keyboard.press('Escape')
  await expect(importDetails).toBeHidden()
  expect(await fileCard.boundingBox()).toEqual(before)
  const importButton = island.getByRole('button', { name: 'Import', exact: true })
  await expect(importButton).toBeVisible()
  await expect(importButton).toHaveAttribute('data-variant', 'default')
  // The space beside the action and outside its rounded corner belongs to the trigger.
  const actionBox = (await importButton.boundingBox())!
  await page.mouse.click(actionBox.x + actionBox.width + 4, actionBox.y + actionBox.height / 2)
  await expect(status).toHaveAttribute('aria-expanded', 'true')
  // Hit the first CSS pixel of the rounded corner, even with fractional button bounds.
  await page.mouse.click(actionBox.x + 0.5, actionBox.y + 0.5)
  await expect(status).toHaveAttribute('aria-expanded', 'false')
  const captureIsland = async (name: string): Promise<void> => {
    if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS !== '1') return
    const panel = (await centerPanel.boundingBox())!
    const bar = (await island.boundingBox())!
    await page.screenshot({
      path: testInfo.outputPath(name),
      clip: {
        x: panel.x,
        y: panel.y,
        width: panel.width,
        height: bar.y + bar.height - panel.y + 48
      }
    })
  }
  const captureImportStatus = async (name: string, title: string): Promise<void> => {
    if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS !== '1') return
    await page.evaluate(() => window.api.locale.setPreference({ preference: 'zh-Hans' }))
    try {
      await expect(island.getByRole('status')).toHaveText(title)
      const titleText = island.getByRole('status')
      await titleText.click()
      const details = page.getByRole('dialog', { name: '导入详情', exact: true })
      await expect(details).toBeVisible()
      const panel = (await centerPanel.boundingBox())!
      await details.evaluate(async (element) => {
        await Promise.all(
          element.getAnimations({ subtree: true }).map((animation) => animation.finished)
        )
      })
      const expanded = (await details.boundingBox())!
      const clip = {
        x: panel.x,
        y: panel.y,
        width: panel.width,
        height: expanded.y + expanded.height - panel.y + 48
      }
      await page.screenshot({
        path: testInfo.outputPath(name.replace('.png', '-expanded.png')),
        clip
      })
      if (name.startsWith('resource-')) {
        await page.emulateMedia({ colorScheme: 'dark' })
        await expect(page.locator('html')).toHaveClass(/\bdark\b/)
        await page.screenshot({
          path: testInfo.outputPath(name.replace('.png', '-expanded-dark.png')),
          clip
        })
        await page.emulateMedia({ colorScheme: 'light' })
        await expect(page.locator('html')).not.toHaveClass(/\bdark\b/)
      }
      await titleText.click()
      await expect(details).toHaveCount(0)
      await captureIsland(name)
    } finally {
      await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
    }
  }
  await captureImportStatus('resource-before-import.png', '该技能未导入')
  // Make the indexed attachment genuinely unreadable for one attempt in this disposable profile.
  const skillPath = join(
    await app.isolatedDataRoot(),
    'uploads/attachment',
    imported!.projectId,
    imported!.sessionId,
    'package-methods.zip'
  )
  const unavailable = skillPath + '.unavailable'
  const disclosure = island.getByRole('button', { expanded: false })
  const attachmentDialog = page.getByRole('dialog', { name: /^(Import|导入)$/ })
  await page.evaluate(() => window.api.locale.setPreference({ preference: 'zh-Hans' }))
  await expect(title).toHaveText('该技能未导入')
  const restingHeight = (await island.boundingBox())!.height
  const retry = island.getByRole('button', { name: '重试', exact: true })
  await rename(skillPath, unavailable)
  try {
    await island.getByRole('button', { name: '导入', exact: true }).click()
    const error = island.getByRole('alert')
    await expect(error).toBeVisible()
    await expect(error).toContainText('此文件已不可用')
    await expect(retry).toBeEnabled()
    await expect(disclosure).toBeVisible()
    await expect(attachmentDialog).toHaveCount(0)
    const buttonBox = (await retry.boundingBox())!
    expect((await error.boundingBox())!.y).toBeGreaterThanOrEqual(buttonBox.y + buttonBox.height)
    expect((await island.boundingBox())!.height).toBeGreaterThan(restingHeight)
    await captureIsland('resource-import-error.png')
    await island.getByRole('button', { name: '关闭错误提示', exact: true }).click()
    await expect(error).toHaveCount(0)
    await expect(retry).toBeEnabled()
    await expect(disclosure).toBeVisible()
    expect((await island.boundingBox())!.height).toEqual(restingHeight)
    await captureIsland('resource-import-error-dismissed.png')
  } finally {
    await rename(unavailable, skillPath)
  }

  // Hold the real file read to observe the in-flight button, then let the normal import finish.
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer
    const released = new Promise<void>((resolve) => {
      document.addEventListener('release-skill-attachment-read', () => resolve(), { once: true })
    })
    File.prototype.arrayBuffer = async function () {
      if (this.name === 'package-methods.zip') {
        File.prototype.arrayBuffer = read
        await released
      }
      return read.call(this)
    }
  })
  try {
    await retry.click()
    const busyButton = island.getByRole('button', { name: '导入中…', exact: true })
    await expect(busyButton).toBeDisabled()
    const busyBox = (await busyButton.boundingBox())!
    await page.mouse.click(busyBox.x + busyBox.width / 2, busyBox.y + busyBox.height / 2)
    await expect(disclosure).toBeVisible()
    await expect(attachmentDialog).toHaveCount(0)
    await captureIsland('resource-importing.png')
  } finally {
    await page.evaluate(() => document.dispatchEvent(new Event('release-skill-attachment-read')))
  }
  await expect(title).toHaveText('该技能已导入')
  await expect(bannerHeader).toHaveAttribute('data-alert-level', 'success')
  // The title remains the only button so users can still open import details.
  await expect(island.getByRole('button')).toHaveCount(1)
  await page.evaluate(() => window.api.locale.setPreference({ preference: 'en' }))
  await captureImportStatus('resource-after-import.png', '该技能已导入')
  await page.evaluate(async () => {
    const installed = (await window.api.settings.listSkills()).find(
      (skill) => skill.name === 'package-methods' && skill.source === 'imported'
    )
    if (!installed) throw new Error('Imported fixture skill missing from the catalog.')
    await window.api.settings.deleteSkill({ id: installed.id, source: 'imported' })
  })
  await expect(title).toHaveText('This Skill has not been imported')
  await expect(importButton).toBeEnabled()
  await guide.getByRole('button', { name: uploadedConnectorName, exact: true }).click()
  await island.getByRole('button', { name: 'Trust and import', exact: true }).click()
  await expect(title).toHaveText('This Connector has been imported')
  await expect(island.getByRole('button')).toHaveCount(1)
  await expect(attachmentDialog).toHaveCount(0)
  await captureImportStatus('connector-after-import.png', '该连接器已导入')
  await guide.getByRole('button', { name: 'Package UI fixture', exact: true }).click()
  await importButton.click()
  await expect(title).toHaveText('This Specialist has been imported')
  await expect(island.getByRole('button')).toHaveCount(1)
  await expect(attachmentDialog).toHaveCount(0)
  await captureImportStatus('specialist-after-import.png', '该专家已导入')
  await noteTab.click()
  await expect(centerPanel.getByTestId('package-resource-import-status')).toHaveCount(0)
  await centerPanel.getByRole('link', { name: /^PubMed$/i }).click()
  await expect(
    centerPanel.getByRole('tabpanel').getByText('Resource ID', { exact: true })
  ).toBeVisible()
  await expect(centerPanel.getByRole('tabpanel').getByText('pubmed', { exact: true })).toBeVisible()
  await noteTab.click()
  await centerPanel.getByRole('link', { name: 'Handwritten' }).click()
  await expect(centerPanel.getByRole('tabpanel').getByText('731', { exact: true })).toBeVisible()
  await noteTab.click()
  await centerPanel.getByRole('link', { name: 'Missing' }).click()
  const missingQuote = centerPanel.getByRole('blockquote').filter({ hasText: 'Missing' })
  await expect(missingQuote.getByRole('alert')).toHaveText(
    'The linked attachment could not be found in this package.'
  )
  await expect(missingQuote).toBeInViewport({ ratio: 0.9 })
  await expect(noteTab).toHaveAttribute('aria-selected', 'true')
  if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1') {
    await centerPanel.screenshot({ path: testInfo.outputPath('note-link-quote.png') })
  }
})

async function captureIntroductionReview(page: Page, testInfo: TestInfo): Promise<void> {
  await page.emulateMedia({ colorScheme: 'light' })
  await page.evaluate(() => window.api.locale.setPreference({ preference: 'zh-Hans' }))
  const source = page.getByRole('textbox', { name: 'introduction.html' })
  await fillSource(
    source,
    [
      '<h1>海草床蓝碳储量调查</h1>',
      '<p>样点分布与采样记录</p>',
      '<img src="/Users/lin/plots/sites.png" alt="样点分布图">',
      '<a href="./samples.csv">采样数据</a>',
      '<h2>复核材料</h2>',
      '<a href="./protocol.pdf">野外调查手册</a>',
      '<p>请按手册中的方法复核原始记录。</p>',
      '<a href="./protocol.pdf">下载手册</a>'
    ].join('\n')
  )
  const banner = page.getByRole('button', { name: /2 个本地资源需检查/ })
  await expect(banner).toContainText('3 处引用可能失效')
  await page.screenshot({ path: testInfo.outputPath('zh-collapsed.png') })
  await banner.click()
  await expect(page.getByRole('button', { name: '第 8 行' })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('zh-details.png') })
  await page.getByRole('button', { name: '第 8 行' }).click()
  await expect.poll(() => selectedSource(source)).toBe('./protocol.pdf')
  await page.screenshot({ path: testInfo.outputPath('zh-selected.png') })
  await source.press('ControlOrMeta+End')
  await source.press('Enter')
  await Promise.all([
    source.pressSequentially('<p>Survey methods and results</p>', { delay: 100 }),
    (async (): Promise<void> => {
      await page.getByRole('status', { name: '正在检查本地附件链接' }).hover()
      await expect(page.getByRole('tooltip')).toHaveText('正在检查本地附件链接')
      await page.screenshot({ path: testInfo.outputPath('zh-checking.png') })
    })()
  ])
}

test.describe('attachment note picker', () => {
  test.beforeEach(async ({ app }) => {
    const first = await app.completeOnboarding()
    const projectId = await first.evaluate(
      async () => (await window.api.projects.create({ name: 'Note picker' })).id
    )
    const sessionId = 'attachment-note-picker'
    const page = await app.restartWithSessionFixture({
      id: sessionId,
      projectId,
      title: 'Note picker',
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 1
    })
    const dir = join(await app.isolatedDataRoot(), 'uploads', 'attachment', projectId, sessionId)
    await mkdir(dir, { recursive: true })
    const sha256 = createHash('sha256').update('data').digest('hex')
    const names = [
      ...Array.from({ length: 8 }, (_, index) => `before-${index}.txt`),
      ...Array.from({ length: 20 }, (_, index) => `keep${String(index).padStart(2, '0')}.txt`),
      'measurements-east.csv',
      'measurements-west.csv'
    ]
    const files = names.map((name, index) => ({
      id: `att_${index}`,
      name,
      originalName: name.startsWith('measurements-') ? 'measurements.csv' : name,
      categoryId: null,
      size: 4,
      sha256,
      mimeType: 'text/plain',
      addedAt: '2026-01-01T00:00:00Z'
    }))
    await Promise.all(names.map((name) => writeFile(join(dir, name), 'data')))
    await writeFile(
      join(dir, 'attachment.json'),
      JSON.stringify({ schemaVersion: 1, projectId, sessionId, revision: 1, categories: [], files })
    )
    await app.configureSessionPackageDialogs()
    await startFixtureExport(page, projectId, sessionId)
    await page.getByRole('button', { name: 'Attachments', exact: true }).click()
  })

  test('checks local introduction links and jumps from preview without blocking export', async ({
    app
  }, testInfo) => {
    const page = app.page
    const screenshots = process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1'
    const dialog = page.getByRole('dialog', { name: 'Export Session package', exact: true })
    const editor = dialog.getByRole('textbox', { name: 'introduction.md' })
    const status = dialog.getByRole('button', { name: /Local resources to check/ })
    const details = page.getByRole('dialog', { name: 'Local attachment links' })
    const note = [
      '# Sample measurements',
      '',
      '[Data](./samples.csv)',
      '[Figure](/tmp/figure.png)',
      '[Reference](https://example.org)',
      '[Data again](./samples.csv)'
    ].join('\n')
    await fillSource(editor, note)
    await expect(status).toHaveAttribute('aria-expanded', 'false')
    await expect(status).toContainText('Links that may fail (3)')
    await expect(dialog.getByRole('button', { name: 'Choose save location…' })).toBeEnabled()
    if (screenshots) await dialog.screenshot({ path: testInfo.outputPath('collapsed.png') })
    const before = await editor.boundingBox()
    await status.click()
    await expect(details.getByRole('button', { name: 'Line 6' })).toBeVisible()
    await expect(editor).toHaveCount(1)
    expect((await editor.boundingBox())!.y).toBeCloseTo(before!.y, 0)
    await expect(page.getByRole('tooltip')).toHaveCount(0)
    if (screenshots) await page.screenshot({ path: testInfo.outputPath('details.png') })
    await page.keyboard.press('Escape')
    await expect(status).toBeFocused()
    await dialog.getByRole('radio', { name: 'Preview' }).click()
    await status.click()
    await details.getByRole('button', { name: 'Line 4' }).click()
    await expect(editor).toBeFocused()
    await expect.poll(() => selectedSource(editor)).toBe('/tmp/figure.png')
    if (screenshots) await dialog.screenshot({ path: testInfo.outputPath('jump.png') })
    await editor.pressSequentially('@keep01')
    await editor.press('Enter')
    await expect
      .poll(() => visibleSource(editor))
      .toBe(note.replace('/tmp/figure.png', './keep01.txt'))
    await expect(status).toContainText('Links that may fail (2)')
    await dialog
      .locator('input[type=file][multiple]')
      .setInputFiles({ name: 'samples.csv', mimeType: 'text/csv', buffer: Buffer.from('a,b') })
    await expect(status).toHaveCount(0)
    if (screenshots) await dialog.screenshot({ path: testInfo.outputPath('resolved.png') })
    await page.emulateMedia({ colorScheme: 'dark' })
    await dialog.getByRole('combobox', { name: 'Introduction format' }).click()
    await page.getByRole('option', { name: 'html', exact: true }).click()
    const html = dialog.getByRole('textbox', { name: 'introduction.html' })
    await fillSource(
      html,
      '<h1>Methods</h1>\n<img src="./plot.png" alt="Figure">\n<a href="file:///tmp/raw.csv">Data</a>'
    )
    await expect(status).toContainText('Links that may fail (2)')
    await status.click()
    await expect(details.getByRole('button', { name: 'Line 2' })).toBeVisible()
    if (screenshots) await page.screenshot({ path: testInfo.outputPath('html-dark.png') })
    await details.getByRole('button', { name: 'Line 3' }).click()
    await expect.poll(() => selectedSource(html)).toBe('file:///tmp/raw.csv')
    await html.pressSequentially('@keep01')
    await html.press('Enter')
    await expect.poll(() => visibleSource(html)).toContain('<a href="./keep01.txt">Data</a>')
    if (screenshots) await captureIntroductionReview(page, testInfo)
  })

  test('undoes and redoes a mention as a single edit without losing earlier typing', async ({
    app
  }) => {
    const editor = app.page.getByRole('textbox', { name: 'introduction.md' })
    await editor.pressSequentially('Earlier text')
    await editor.press('ControlOrMeta+Home')
    await app.page.keyboard.insertText('!@keep01 ')
    await expect.poll(() => visibleSource(editor)).toBe('!@keep01 Earlier text')
    await editor.press('Enter')
    const inserted = String.raw`\![keep01.txt](./keep01.txt)`
    await expect.poll(() => visibleSource(editor)).toBe(inserted + 'Earlier text')
    await expect
      .poll(() =>
        editor.evaluate((field) => {
          const range = document.createRange()
          range.selectNodeContents(field)
          const selection = window.getSelection()!
          range.setEnd(selection.focusNode!, selection.focusOffset)
          return range.toString().length
        })
      )
      .toBe(inserted.length)

    await app.page.getByRole('radio', { name: 'Preview', exact: true }).click()
    await app.page.getByRole('radio', { name: 'Source', exact: true }).click()
    await editor.focus()
    await editor.press('ControlOrMeta+z')
    await expect.poll(() => visibleSource(editor)).toBe('!@keep01 Earlier text')
    await editor.press('ControlOrMeta+z')
    await expect.poll(() => visibleSource(editor)).toBe('Earlier text')
    const redo = process.platform === 'win32' ? 'Control+y' : 'ControlOrMeta+Shift+z'
    await editor.press(redo)
    await expect.poll(() => visibleSource(editor)).toBe('!@keep01 Earlier text')
    await editor.press(redo)
    await expect.poll(() => visibleSource(editor)).toBe(inserted + 'Earlier text')
  })

  test('keeps the active mention visible when it moves or the picker shrinks', async ({ app }) => {
    const editor = app.page.getByRole('textbox', { name: 'introduction.md' })
    const picker = app.page.getByRole('listbox', { name: 'Insert attachment link' })
    const selected = picker.getByRole('option', { selected: true })
    const fullyVisible = (): Promise<boolean> =>
      selected.evaluate((option) => {
        const list = option.parentElement!
        const bounds = list.getBoundingClientRect()
        const row = option.getBoundingClientRect()
        return row.top >= bounds.top - 1 && row.bottom <= bounds.bottom + 1
      })

    await editor.pressSequentially('@')
    for (let index = 0; index < 9; index++) await editor.press('ArrowDown')
    await expect(selected).toHaveAccessibleName('keep01.txt Files')
    await expect.poll(fullyVisible).toBe(true)
    await editor.pressSequentially('keep')
    await expect(selected).toHaveAccessibleName('keep01.txt Files')
    await expect.poll(fullyVisible).toBe(true)

    for (let index = 0; index < 3; index++) await editor.press('ArrowDown')
    await expect(selected).toHaveAccessibleName('keep04.txt Files')
    const height = (await picker.boundingBox())!.height
    await editor.evaluate((field) => {
      const host = field.closest<HTMLElement>('.source-editor')!.parentElement!
      host.style.flex = '0 0 90px'
    })
    await expect
      .poll(async () => (await picker.boundingBox())?.height ?? Infinity)
      .toBeLessThan(height)
    await expect.poll(fullyVisible).toBe(true)

    await picker.evaluate((list) => {
      list.scrollTop = list.scrollHeight
    })
    await expect.poll(fullyVisible).toBe(false)
    await editor.press('Enter')
    await expect.poll(() => visibleSource(editor)).toBe('@keep')
    await expect.poll(fullyVisible).toBe(true)
    await editor.press('Enter')
    await expect.poll(() => visibleSource(editor)).toBe('[keep04.txt](./keep04.txt)')
  })

  test('shows each same-name file target in the option and its accessible name', async ({
    app
  }) => {
    const editor = app.page.getByRole('textbox', { name: 'introduction.md' })
    const picker = app.page.getByRole('listbox', { name: 'Insert attachment link' })
    await editor.pressSequentially('@measurements')
    for (const direction of ['east', 'west']) {
      const fileName = `measurements-${direction}.csv`
      const option = picker.getByRole('option', { name: `measurements.csv ${fileName} Files` })
      await expect(option.getByText(fileName, { exact: true })).toBeVisible()
    }
    await picker.getByRole('option', { name: /measurements-west\.csv/ }).click()
    await expect
      .poll(() => visibleSource(editor))
      .toBe('[measurements.csv](./measurements-west.csv)')
    await expect(editor).toBeFocused()
    await editor.press('ControlOrMeta+z')
    await expect.poll(() => visibleSource(editor)).toBe('@measurements')
  })
})

test('shows large export notes literally across link and fence boundaries while preserving paged edits', async ({
  app
}, testInfo) => {
  const first = await app.completeOnboarding()
  await createProjectViaUi(first, 'Paged package notes')
  const projectId = await first.evaluate(
    async () => (await window.api.projects.list()).find((p) => p.name === 'Paged package notes')!.id
  )
  const sessionId = 'paged-note'
  const page = await app.restartWithSessionFixture({
    id: sessionId,
    projectId,
    title: 'Paged package notes',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 1
  })
  const archive = await app.configureSessionPackageDialogs()
  await app.isolatedDataRoot()
  await startFixtureExport(page, projectId, sessionId)
  const dialog = page.getByRole('dialog', { name: 'Export Session package', exact: true })
  await dialog.getByRole('button', { name: 'Attachments', exact: true }).click()
  const fileChooserPromise = page.waitForEvent('filechooser')
  await dialog.getByRole('button', { name: 'Upload files', exact: true }).click()
  const fileChooser = await fileChooserPromise
  expect(fileChooser.isMultiple()).toBe(true)
  await fileChooser.setFiles([
    { name: 'results.csv', mimeType: 'text/csv', buffer: Buffer.from('value\n42\n') },
    { name: 'appendix.txt', mimeType: 'text/plain', buffer: Buffer.from('Appendix') }
  ])
  for (const name of ['results.csv', 'appendix.txt']) {
    await expect(dialog.getByText(name, { exact: true })).toBeVisible()
  }

  const editor = dialog.getByRole('textbox', { name: 'introduction.md', exact: true })
  const preview = dialog.getByRole('region', { name: 'Preview', exact: true })
  const previewMode = dialog.getByRole('radio', { name: 'Preview', exact: true })
  const sourceMode = dialog.getByRole('radio', { name: 'Source', exact: true })
  await fillSource(editor, '[Results](./results.csv)')
  await previewMode.click()
  await expect(preview.getByRole('link', { name: 'Results' })).toBeVisible()
  await sourceMode.click()

  const pageBytes = 64 * 1024
  // The byte boundary lands inside a UTF-8 code point in the link label.
  const linkStart = '\n\n[Results 界'
  const firstPage = 'a'.repeat(pageBytes + 2 - Buffer.byteLength(linkStart)) + linkStart
  const secondPageStart = '](./results.csv)\n\n```md\n'
  const secondPage =
    secondPageStart + 'b'.repeat(pageBytes - Buffer.byteLength(secondPageStart) - 1) + '\n'
  const fencedExample = '[Fenced example](./results.csv)'
  const remainingPages = fencedExample + '\n```\n\n[Missing](./absent.txt)\n' + 'c'.repeat(600000)
  const noteChooserPromise = page.waitForEvent('filechooser')
  await dialog
    .getByRole('button', {
      name: 'Choose a local .md file to replace the contents of introduction.md'
    })
    .click()
  await (
    await noteChooserPromise
  ).setFiles({
    name: 'large-notes.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from(firstPage + secondPage + remainingPages)
  })
  const next = dialog.getByRole('button', { name: 'Next page' })
  const previous = dialog.getByRole('button', { name: 'Previous page' })
  await expect.poll(() => pageSource(editor)).toBe(firstPage)
  const status = dialog.getByRole('button', { name: /Local resources to check/ })
  await expect(status).toContainText('Links that may fail (1)')
  await status.click()
  await page.getByRole('button', { name: 'Line 10', exact: true }).click()
  await expect.poll(() => selectedSource(editor)).toBe('./absent.txt')
  await previous.click()
  await expect.poll(() => pageSource(editor)).toBe(secondPage)
  await previous.click()
  await expect.poll(() => pageSource(editor)).toBe(firstPage)
  await next.click()
  await expect.poll(() => pageSource(editor)).toBe(secondPage)
  await next.click()
  await expect.poll(() => pageSource(editor)).toBe(remainingPages.slice(0, pageBytes))
  await previewMode.click()
  await expect(preview).toBeVisible()
  await expect(preview.getByRole('link', { name: 'Fenced example' })).toHaveCount(0)
  await expect(preview).toContainText(fencedExample)
  await previous.click()
  await expect(preview).toContainText(secondPageStart)
  await previous.click()
  await expect(preview).toContainText(linkStart)
  await next.click()
  await sourceMode.click()
  await expect.poll(() => pageSource(editor)).toBe(secondPage)
  const editedPage = secondPageStart + 'Edited fence content\n'
  await fillSource(editor, editedPage)
  await dialog.getByRole('button', { name: 'Choose save location…' }).click()
  await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible({
    timeout: 30000
  })
  const result = await page.evaluate(
    async ({ projectId, sessionId }) => {
      const [{ index }] = await window.api.packageAttachments.list({ projectId })
      return window.api.packageAttachments.read({
        projectId,
        sessionId,
        attachmentId: index.files.find((file) => file.name === 'introduction.md')!.id,
        maxBytes: 1024 * 1024
      })
    },
    { projectId, sessionId }
  )
  const expected = firstPage + editedPage + remainingPages
  expect(result.content).toBe(expected)
  const unpacked = testInfo.outputPath('unpacked')
  await readPackageArchive(archive, unpacked)
  expect(await readFile(join(unpacked, 'attachment', 'introduction.md'))).toEqual(
    Buffer.from(expected)
  )
})

async function importWebArchive(web: Page, archive: string, name: string): Promise<void> {
  await web.getByRole('main').evaluate(
    (main, payload) => {
      const dataTransfer = new DataTransfer()
      dataTransfer.items.add(
        new File([Uint8Array.from(atob(payload), (c) => c.charCodeAt(0))], 'report.science')
      )
      main.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }))
    },
    (await readFile(archive)).toString('base64')
  )
  const importing = web.getByRole('dialog', { name: 'Import Session package', exact: true })
  await importing.getByRole('button', { name: 'New project', exact: true }).click()
  await importing.getByLabel('Project name', { exact: true }).fill(name)
  await importing.getByRole('button', { name: 'Continue', exact: true }).click()
  await importing.getByRole('button', { name: 'Import', exact: true }).click()
  await importing.getByRole('button', { name: 'Open imported Session', exact: true }).click()
  await expect(web.getByRole('region', { name: 'Imported research history' })).toBeVisible()
}

const browserJourney = test.extend({
  channel: process.env.OPEN_SCIENCE_E2E_BROWSER_CHANNEL
})
browserJourney(
  'S07 Web edits, exports and reimports a live HTML introduction with inline images and attachment links',
  async ({ app, browser }, info) => {
    test.setTimeout(200000)
    const initial = await app.completeOnboarding()
    const projectId = await initial.evaluate(
      async () => (await window.api.projects.create({ name: 'Water stations' })).id
    )
    const sessionId = 'measurement-reports'
    await app.restartWithSessionFixture({
      id: sessionId,
      projectId,
      title: 'Water report',
      cwd: '',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 1
    })
    const web = await browser.newPage({ viewport: { width: 1320, height: 920 } })
    try {
      await web.goto(await app.authenticatedWebUrl())
      await expect(web.getByRole('region', { name: 'Projects', exact: true })).toBeVisible()
      await web.evaluate(() =>
        Object.defineProperty(window, 'showSaveFilePicker', {
          value: undefined,
          configurable: true
        })
      )
      await startFixtureExport(web, projectId, sessionId)
      const dialog = web.getByRole('dialog', { name: 'Export Session package', exact: true })
      await dialog.getByRole('button', { name: 'Attachments', exact: true }).click()
      await dialog.getByRole('combobox', { name: 'Introduction format' }).click()
      await web.getByRole('option', { name: 'html', exact: true }).click()
      const editor = dialog.getByRole('textbox', { name: 'introduction.html', exact: true })
      const picker = web.waitForEvent('filechooser')
      await dialog.getByRole('button', { name: 'Upload files', exact: true }).click()
      const image = await sharp({
        create: { width: 90, height: 43, channels: 3, background: '#cc5b32' }
      })
        .png()
        .toBuffer()
      await (
        await picker
      ).setFiles([
        { name: 'water.png', mimeType: 'image/png', buffer: image },
        {
          name: 'observations.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('River depth: 2.3 metres.')
        }
      ])
      await expect(dialog.getByText('observations.txt', { exact: true })).toBeVisible()
      const html = `<!doctype html><meta charset="utf-8"><style>body{margin:0;font:17px system-ui}button,a{box-sizing:border-box;display:block;width:200px;height:48px;color:white;line-height:48px;background:#326}.ok{background:#2381dc}img{display:block}</style>
   <button onclick="this.style.background='#15ca43';this.textContent='230 cm'">2.3 m</button>
   <a href="./observations.txt">Open measurements</a><img alt="Water" src="./water.png" onload="if(this.naturalWidth===90)document.querySelector('button').className='ok'">
   <h2>River measurements</h2>`
      await editor.fill(html)
      await dialog.getByRole('radio', { name: 'Preview', exact: true }).click()
      const view = web.locator('[data-hosted-browser][data-ready=true]:visible')
      const pixel = (): Promise<number[]> =>
        view.evaluate((c: HTMLCanvasElement) =>
          Array.from(c.getContext('2d')!.getImageData(15, 15, 1, 1).data)
        )
      const expectLoadedImage = async (): Promise<void> => {
        await expect
          .poll(
            async () => {
              const [red, , blue] = await pixel()
              return red < 90 && blue > 185
            },
            { timeout: 20000 }
          )
          .toBe(true)
      }
      await expectLoadedImage()
      await view.click({ position: { x: 40, y: 25 } })
      await expect
        .poll(async () => {
          const [red, green] = await pixel()
          return red < 80 && green > 170
        })
        .toBe(true)

      await dialog.getByRole('button', { name: 'Choose save location…' }).click()
      await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible()
      const transfer = web.waitForEvent('download')
      await dialog.getByRole('button', { name: /^Download .*\.science/ }).click()
      const archive = info.outputPath('web-report.science')
      await (await transfer).saveAs(archive)
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
      const unpacked = info.outputPath('saved')
      await readPackageArchive(archive, unpacked)
      expect(await readFile(join(unpacked, 'attachment', 'introduction.html'), 'utf8')).toBe(html)
      expect(await readFile(join(unpacked, 'attachment', 'water.png'))).toEqual(image)
      await importWebArchive(web, archive, 'Water reimport')
      await expectLoadedImage()

      await view.click({ position: { x: 45, y: 74 } })
      await expect(web.getByText('River depth: 2.3 metres.', { exact: false }).last()).toBeVisible()
    } finally {
      await web.close()
    }
  }
)

for (const archiveKind of ['skill', 'web'] as const)
  browserJourney(
    'S03 S07 Desktop and Web run an indexed HTML member with adjacent assets in a reimported ZIP ' +
      archiveKind,
    async ({ app, browser }, info) => {
      test.setTimeout(180000)
      const desktop = await app.completeOnboarding()
      const projectId = await desktop.evaluate(
        async () => (await window.api.projects.create({ name: 'Notebook archive' })).id
      )
      const archive = await app.configureSessionPackageDialogs()
      const directory = info.outputPath('course-package')
      const manifest = await readPackageArchive(
        'src/main/session-package/fixtures/session-package-v0.31.1-minimal.science',
        directory
      )
      const attachments = join(directory, 'attachment')
      await mkdir(attachments)
      const zip = buildDeterministicSpecialistZip({
        ...(archiveKind === 'skill'
          ? {
              'skill.md': Buffer.from(
                '---\nname: example-method\ndescription: Example method\n---\n# Evidence extraction'
              )
            }
          : {}),
        'optics.html': Buffer.from(
          '<!doctype html><meta charset=utf-8><style>body{margin:0}button{background:black;color:white;display:block;width:220px;height:60px;border:0}</style><button id=plot>Optics</button><script src="assets/plot.js"></script>'
        ),
        'assets/plot.js': Buffer.from(
          "const b=document.querySelector('button');b.style.background='#2153dd';b.onclick=()=>{b.style.background='#15ca43';b.textContent='Refraction'}"
        )
      })
      const files: PackageAttachmentIndex['files'] = []
      for (const [name, data, mimeType] of [
        ['introduction.md', Buffer.from('[Open optics](./method.zip)'), 'text/markdown'],
        ['method.zip', zip, 'application/zip']
      ] as const) {
        await writeFile(join(attachments, name), data)
        files.push({
          id: 'att_' + files.length,
          name,
          originalName: name,
          categoryId: null,
          size: data.length,
          sha256: createHash('sha256').update(data).digest('hex'),
          mimeType,
          addedAt: '2026-01-01T00:00:00Z'
        })
      }
      await writeFile(
        join(attachments, 'attachment.json'),
        JSON.stringify({
          projectId: manifest.source.projectId,
          sessionId: manifest.source.sessionId,
          schemaVersion: 1,
          revision: 1,
          categories: [],
          files
        })
      )
      await writeFile(
        join(directory, 'manifest.json'),
        JSON.stringify({ ...manifest, requiredFeatures: ['attachment'] })
      )
      await writePackageArchive(directory, archive)
      const bytes = await readFile(archive)
      const web = await browser.newPage({ viewport: { width: 1400, height: 900 } })
      try {
        for (const [, page] of [
          ['Desktop', desktop],
          ['Web', web]
        ] as const) {
          if (page === desktop)
            await page.evaluate((id) => {
              void window.api.sessions.importPackage({ projectId: id })
            }, projectId)
          else {
            // Connect after the desktop import has settled. Its transient dialog
            // would otherwise also cover the other client's drop surface.
            await web.goto(await app.authenticatedWebUrl())
            await expect(web.getByRole('region', { name: 'Projects', exact: true })).toBeVisible()
            await expect(page.getByRole('main')).toBeVisible()
            await page.getByRole('main').evaluate((main, data) => {
              const dataTransfer = new DataTransfer()
              dataTransfer.items.add(
                new File([Uint8Array.from(atob(data), (x) => x.charCodeAt(0))], 'course.science')
              )
              main.dispatchEvent(
                new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer })
              )
            }, bytes.toString('base64'))
          }
          const dialog = page.getByRole('dialog', { name: 'Import Session package', exact: true })
          if (page === web) {
            await dialog.getByRole('button', { name: 'New project', exact: true }).click()
            await dialog.getByLabel('Project name', { exact: true }).fill('Web optics')
            await dialog.getByRole('button', { name: 'Continue', exact: true }).click()
          }
          await dialog.getByRole('button', { name: 'Import', exact: true }).click()
          await dialog.getByRole('button', { name: 'Open imported Session', exact: true }).click()
          await expect(dialog).toBeHidden()
          const introduction = page.getByRole('tabpanel', { name: 'introduction.md', exact: true })
          await introduction.getByRole('link', { name: 'Open optics' }).click()
          if (archiveKind === 'skill') {
            await expect(page.getByRole('heading', { name: 'Evidence extraction' })).toBeVisible()
            const open = page.getByRole('button', { name: 'optics.html', exact: true })
            if (!(await open.isVisible()))
              await page.getByRole('button', { name: 'Files in archive' }).click()
            await open.click()
          }
          const view = page.locator(
            'webview:visible,[data-hosted-browser][data-ready=true]:visible'
          )
          await expect(view).toBeVisible()
          const expectPlot = async (expected: number[]): Promise<void> => {
            // Hosted frames use JPEG. Check every channel with a small tolerance.
            await expect
              .poll(async () => {
                const measured =
                  page === desktop
                    ? await page
                        .context()
                        .pages()
                        .find((p) => p.url().startsWith('open-science-preview://app-'))
                        ?.locator('#plot')
                        .evaluate((el) =>
                          getComputedStyle(el).backgroundColor.match(/\d+/g)?.map(Number)
                        )
                    : await view.evaluate((canvas: HTMLCanvasElement) =>
                        Array.from(canvas.getContext('2d')!.getImageData(10, 10, 1, 1).data).slice(
                          0,
                          3
                        )
                      )
                if (!measured || measured.length !== 3) return Infinity
                return Math.max(...measured.map((v, i) => Math.abs(v - expected[i])))
              })
              .toBeLessThan(15)
          }
          await expectPlot([33, 83, 221])
          if (page === desktop)
            await checkGuestLayout(
              page,
              page
                .context()
                .pages()
                .find((p) => p.url().startsWith('open-science-preview://app-'))!
            )
          await view.click({ position: { x: 50, y: 20 } })
          await expectPlot([21, 202, 67])

          await page.getByRole('button', { name: 'Show HTML source' }).click()
          await expect(
            page
              .getByRole('textbox', { name: 'Source', exact: true })
              .filter({ hasText: 'assets/plot.js' })
              .first()
          ).toBeVisible()

          await page.getByRole('button', { name: 'Show rendered HTML' }).click()
          await expectPlot([21, 202, 67])
          expect((await readFile(archive)).equals(bytes)).toBe(true)
        }
      } finally {
        await web.close()
      }
    }
  )

browserJourney(
  'round trips an introduction folder with isolated assets and same-name business images',
  async ({ browser, app }, testInfo) => {
    test.setTimeout(120000)
    const { page, dialog, archive, projectId } = await openIntroductionExport(app, 'Growth study')
    await page.setViewportSize({ width: 1260, height: 860 })
    const folder = testInfo.outputPath('Study guide')
    const decoration = await sharp(
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36"><rect width="36" height="36" rx="8" fill="#12665e"/><path d="M18 28V15Q9 15 8 7Q18 6 18 15Q19 6 29 8Q28 17 18 17" fill="#d9f4bd" stroke="#d9f4bd" stroke-width="2"/></svg>'
      )
    )
      .png()
      .toBuffer()
    const chart = await sharp(
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="100"><rect width="320" height="100" rx="8" fill="#e8f4f1"/><path d="M10 80H310M10 50H310M10 20H310" stroke="#c4d9d6"/><path d="M10 80L60 66L110 68L160 54L210 47L260 28L310 16" stroke="#12665e" stroke-width="4" fill="none"/></svg>'
      )
    )
      .png()
      .toBuffer()
    const directory: Record<string, string | Buffer> = {
      'introduction.html': [
        '<!doctype html><link rel="stylesheet" href="./styles/main.css">',
        '<script defer src="./scripts/main.js"></script>',
        '<header><img alt="Study mark" src="./assets/logo.png"><h1>Growth study</h1></header>',
        '<main><img alt="Growth curve" src="./logo.png">',
        '<section><output></output><a href="./logo.png">Open chart</a></section></main>'
      ].join('\n'),
      'assets/logo.png': decoration,
      'styles/main.css': [
        'body{margin:12px;font:14px system-ui;color:#183832}',
        'header,main,section{display:flex;align-items:center;gap:12px;flex-wrap:wrap}',
        'h1{font:600 21px system-ui;margin:0;color:#12665e}',
        'main{margin-top:12px}main img{max-width:100%}',
        'section{flex-direction:column;align-items:start;background:url("../assets/logo.png") no-repeat right top;background-size:14px;padding-right:22px}',
        'a{color:#12665e}'
      ].join('\n'),
      'scripts/main.js':
        'if (self.origin !== "null") throw new Error("Expected a sandboxed introduction");' +
        'introduction.getAssetText("./data/sample.json").then(value => {document.querySelector("output").textContent = JSON.parse(value).summary; if (JSON.parse(value).summary === "7 measurements") document.body.style.borderTop="8px solid #12665e"})',
      'data/sample.json': '{"summary":"7 measurements"}'
    }
    for (const [relative, data] of Object.entries(directory)) {
      await mkdir(dirname(join(folder, relative)), { recursive: true })
      await writeFile(join(folder, relative), data)
    }
    await writeFile(join(folder, '.DS_Store'), 'metadata')
    await writeFile(join(folder, 'assets', 'Thumbs.db'), 'thumbnail cache')
    const business = testInfo.outputPath('logo.png')
    await writeFile(business, chart)
    const files = dialog.getByRole('tabpanel', { name: 'Files', exact: true })
    await files.locator('input[type=file][multiple]').setInputFiles(business)
    await expect(files.getByTitle('logo.png', { exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: 'Introduction options' }).click()
    const chooser = page.waitForEvent('filechooser')
    await page.getByRole('menuitem', { name: 'Upload introduction folder' }).click()
    await (await chooser).setFiles(folder)
    await expect
      .poll(() => visibleSource(dialog.getByRole('textbox', { name: 'introduction.html' })))
      .toBe(String(directory['introduction.html']))
    await expect(dialog.getByRole('tab', { name: 'Files' })).toHaveAccessibleDescription('1')
    directory['introduction.html'] += '<!-- edited after folder upload -->'
    await fillSource(
      dialog.getByRole('textbox', { name: 'introduction.html' }),
      String(directory['introduction.html'])
    )
    const checkGuide = async (): Promise<Page> => {
      const guide = await introductionGuest(page)
      await expect(guide.getByRole('heading', { name: 'Growth study' })).toHaveCSS(
        'color',
        'rgb(18, 102, 94)'
      )
      await expect(guide.locator('section')).toHaveCSS('background-image', /blob:/)
      await expect(guide.locator('output')).toHaveText('7 measurements')
      const mark = guide.getByRole('img', { name: 'Study mark' })
      await expect(mark).toHaveJSProperty('naturalWidth', 36)
      await expect(mark).toHaveJSProperty('tabIndex', -1)
      await expect(guide.getByRole('link', { name: 'Growth curve' })).toHaveJSProperty(
        'naturalWidth',
        320
      )
      return guide
    }
    await dialog.getByRole('radio', { name: 'Preview', exact: true }).click()
    const draftGuide = await checkGuide()
    await dialog.getByRole('tab', { name: 'Skills' }).click()
    await clickIntroductionLink(page, draftGuide.getByRole('img', { name: 'Study mark' }))
    await expect(dialog.getByRole('tab', { name: 'Skills' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    await clickIntroductionLink(page, draftGuide.getByRole('link', { name: 'Growth curve' }))
    await expect(dialog.getByRole('tab', { name: 'Files' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    await dialog.getByRole('button', { name: 'Choose save location…', exact: true }).click()
    await expect(dialog.getByText('Session package exported', { exact: true })).toBeVisible()
    await copyFile(archive, testInfo.outputPath('directory.science'))
    const unpacked = testInfo.outputPath('directory-export')
    const manifest = await readPackageArchive(archive, unpacked)
    expect(manifest.requiredFeatures).toEqual(
      expect.arrayContaining([
        'attachment-introduction-html-v1',
        'attachment-introduction-directory-v1'
      ])
    )
    const root = join(unpacked, 'attachment')
    const index = JSON.parse(await readFile(join(root, 'attachment.json'), 'utf8'))
    expect(index).toMatchObject({
      schemaVersion: 1,
      introductionFormat: 'html'
    })
    expect(index.files.map((file: { name: string }) => file.name).sort()).toEqual([
      'introduction.html',
      'logo.png'
    ])
    expect(Object.keys(index).sort()).toEqual([
      'categories',
      'files',
      'introductionFormat',
      'projectId',
      'revision',
      'schemaVersion',
      'sessionId'
    ])
    expect(await readdir(root)).not.toContain('introduction.html')
    expect(await readFile(join(root, 'logo.png'))).toEqual(chart)
    for (const [relative, data] of Object.entries(directory)) {
      const bytes = await readFile(join(root, 'introduction', relative))
      expect(bytes).toEqual(typeof data === 'string' ? Buffer.from(data) : data)
    }
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await page.evaluate(
      (projectId) => void window.api.sessions.importPackage({ projectId }),
      projectId
    )
    const importing = page.getByRole('dialog', { name: 'Import Session package', exact: true })
    await importing.getByRole('button', { name: 'Import', exact: true }).click()
    await importing.getByRole('button', { name: 'Open imported Session', exact: true }).click()
    const panel = page.locator('#main-content')
    const importedGuide = await checkGuide()
    if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1')
      await page.screenshot({ path: testInfo.outputPath('desktop-introduction.png') })
    await clickIntroductionLink(page, importedGuide.getByRole('link', { name: 'Open chart' }))
    await expect(panel.getByRole('img', { name: 'logo.png', exact: true })).toHaveJSProperty(
      'naturalWidth',
      320
    )
    const web = await browser.newPage({ viewport: { width: 1260, height: 860 } })
    try {
      await web.goto(await app.authenticatedWebUrl())
      await expect(web.getByRole('region', { name: 'Projects', exact: true })).toBeVisible()
      await importWebArchive(web, archive, 'Web growth')
      // The folder script paints the border only after verifying its opaque origin and reading JSON.
      const canvas = web.locator('[data-hosted-browser][data-ready=true]:visible')
      await expect
        .poll(
          () =>
            canvas.evaluate((view: HTMLCanvasElement) => {
              const [r, g, b] = view.getContext('2d')!.getImageData(40, 16, 1, 1).data
              return Math.max(Math.abs(r - 18), Math.abs(g - 102), Math.abs(b - 94))
            }),
          { timeout: 20000 }
        )
        .toBeLessThan(25)
      if (process.env.OPEN_SCIENCE_E2E_ATTACHMENT_SCREENSHOTS === '1')
        await web.screenshot({ path: testInfo.outputPath('web-introduction.png') })
    } finally {
      await web.close()
    }
  }
)
