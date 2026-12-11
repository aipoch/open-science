import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect } from '@playwright/test'
import { test } from './fixtures/electron-app'
import { createProjectViaUi } from './fixtures/project'
import { expectCompletedAssistant, submitPromptViaUi } from './fixtures/conversation'
import { setTheme } from './fixtures/settings-preferences'

test.use({ windowMode: 'normal' })
test('monitors real owned kernels through Compute and delivers stop feedback to the session agent', async ({
  app
}, testInfo) => {
  test.setTimeout(240_000)
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  for (const [language, path] of [
    ['python', process.env.OPEN_SCIENCE_TEST_PYTHON],
    ['r', process.env.OPEN_SCIENCE_TEST_R]
  ] as const) {
    if (!path) continue
    await page.evaluate(
      async ({ language, path, runtimeRoot }) => {
        await window.api.localFs.grantRoot({ path: runtimeRoot, access: 'ro' })
        await window.api.runtime.registerInterpreter(language, path)
        const runtimes = await window.api.runtime.listEnvironments()
        const runtime = runtimes[language].find(
          (row) => row.interpreterPath === path || row.envId === path
        )
        if (!runtime) throw new Error(`Missing ${language} runtime`)
        await window.api.runtime.setEnvironmentEnabled(language, runtime.envId, true)
      },
      { language, path, runtimeRoot: dirname(dirname(path)) }
    )
  }
  await page.evaluate(() => window.api.settings.setDefaultPermissionProfile({ profile: 'auto' }))
  await page.reload({ waitUntil: 'domcontentloaded' })
  await createProjectViaUi(page, 'Compute monitor acceptance')
  await submitPromptViaUi(page, 'Start Compute monitor kernels.')
  await expect(page.getByText('Compute kernels ready.', { exact: true })).toBeVisible({
    timeout: 120_000
  })
  await page.getByRole('button', { name: 'Compute', exact: true }).click()
  const monitor = page.getByRole('region', { name: 'Local process monitor', exact: true })
  await expect(monitor).toBeVisible()
  const expectedKinds = [
    'repl',
    'shell',
    ...(process.env.OPEN_SCIENCE_TEST_PYTHON ? ['python'] : []),
    ...(process.env.OPEN_SCIENCE_TEST_R ? ['r'] : [])
  ]
  const snapshot = await page.evaluate(() => window.api.notebook.getProcessMonitor())
  expect(snapshot.instances.map((item) => item.kind).sort()).toEqual(expectedKinds.sort())
  expect(snapshot.instances.every((item) => item.pid && item.memoryBytes! > 0)).toBe(true)
  expect(snapshot.instances.every((item) => item.lastCell === undefined)).toBe(true)
  await expect(monitor.locator('pre')).toHaveCount(0)
  await expect(monitor.locator('details[data-kernel-details]')).toHaveCount(0)
  await monitor.locator('button[aria-controls]').first().click()
  const sessionHeader = monitor
    .locator('header')
    .filter({ has: page.locator('button[aria-controls]') })
  await expect(sessionHeader.getByTitle('Process memory', { exact: true })).toBeVisible()
  await expect(sessionHeader.getByTitle('CPU cores', { exact: true })).toBeVisible()
  await sessionHeader.getByRole('button', { name: 'Open session', exact: true }).hover()
  await expect(page.getByRole('tooltip', { name: 'Open session', exact: true })).toBeVisible()
  const row = monitor.locator('details').filter({
    has: page.getByRole('img', {
      name: process.env.OPEN_SCIENCE_TEST_R ? 'R' : 'JavaScript REPL',
      exact: true
    })
  })
  await row.locator('summary').click()
  await expect(row.getByRole('region', { name: 'Last cell', exact: true })).toContainText(
    process.env.OPEN_SCIENCE_TEST_R ? 'monitor_values <-' : 'var monitorValues'
  )
  await expect(row.getByText('Process ID', { exact: true })).toBeVisible()
  const preview = row.getByRole('region', { name: 'Last cell', exact: true })
  await expect(preview.locator('code span').first()).toBeVisible()
  const observation = await preview.evaluateHandle((element) => {
    element.scrollTop = 100
    const state = {
      mutations: 0,
      scrollTop: element.scrollTop,
      observer: undefined as MutationObserver | undefined
    }
    state.observer = new MutationObserver((records) => {
      state.mutations += records.length
    })
    state.observer.observe(element, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true
    })
    return state
  })
  // Two automatic metric polls must leave highlighted DOM and source scrolling untouched.
  const initialSample = snapshot.sampledAt
  await expect
    .poll(
      async () => (await page.evaluate(() => window.api.notebook.getProcessMonitor())).sampledAt,
      { intervals: [3000], timeout: 15_000 }
    )
    .toBeGreaterThan(initialSample + 4000)
  expect(await observation.evaluate((state) => state.mutations)).toBe(0)
  expect(await preview.evaluate((element) => element.scrollTop)).toBe(
    await observation.evaluate((state) => state.scrollTop)
  )
  await observation.evaluate((state) => state.observer?.disconnect())
  await monitor
    .getByRole('heading', { name: 'Local computer', exact: true })
    .scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath('compute-light.png') })
  await setTheme(page, 'Dark')
  await page.screenshot({ path: testInfo.outputPath('compute-dark.png') })
  await app.setMainWindowSize(650, 820)
  await page.screenshot({ path: testInfo.outputPath('compute-narrow.png') })
  await app.setMainWindowSize(1200, 900)
  const stopSession = monitor.getByRole('button', { name: 'Stop all', exact: true })
  await stopSession.hover()
  await expect(page.getByRole('tooltip', { name: 'Stop all', exact: true })).toBeVisible()
  await stopSession.click()
  const form = page.getByRole('alertdialog', { name: 'Stop all Notebook resources?', exact: true })
  await form.getByRole('textbox').fill('Use smaller batches')
  await form.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(stopSession).toBeFocused()
  expect(
    (await page.evaluate(() => window.api.notebook.getProcessMonitor())).instances
  ).toHaveLength(expectedKinds.length)
  await stopSession.click()
  await form.getByRole('textbox').fill('Use smaller batches')
  await form.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(form).toBeHidden()
  await expect(monitor.getByText('0 processes', { exact: true })).toBeVisible()
  await expect(
    monitor.getByRole('status').filter({ hasText: 'Notebook resources released' })
  ).toBeVisible()
  await page.getByRole('button', { name: 'Compute', exact: true }).click()
  await submitPromptViaUi(page, 'Read Compute stop feedback.')
  await expect(
    page.getByText('Compute stop feedback received: Use smaller batches; stopped.', { exact: true })
  ).toBeVisible()
})

test('delivers the reason in the interrupted running kernel tool response', async ({ app }) => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await page.evaluate(() => window.api.settings.setDefaultPermissionProfile({ profile: 'auto' }))
  await createProjectViaUi(page, 'Compute running stop acceptance')
  await submitPromptViaUi(page, 'Start busy Compute kernel.')
  await page.getByRole('button', { name: 'Compute', exact: true }).click()
  const monitor = page.getByRole('region', { name: 'Local process monitor', exact: true })
  await monitor.locator('button[aria-controls]').first().click()
  await expect(monitor.getByRole('img', { name: 'Shell', exact: true })).toBeVisible()
  await expect(monitor.locator('[data-kernel-details] summary')).toContainText('Running')
  const stopProcess = monitor
    .locator('[data-kernel-details]')
    .getByRole('button', { name: 'Stop', exact: true })
  await stopProcess.hover()
  await expect(page.getByRole('tooltip', { name: 'Stop', exact: true })).toBeVisible()
  await stopProcess.click()
  const form = monitor.getByRole('form', { name: 'Stop this kernel?', exact: true })
  await form.getByRole('textbox').fill('Use smaller batches')
  await form.getByRole('button', { name: 'Terminate', exact: true }).click()
  await expect(monitor.getByText('0 processes', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Compute', exact: true }).click()
  await expect(
    page.getByText('Compute running stop feedback received.', { exact: true })
  ).toBeVisible()
})

const liveKey = process.env.OPEN_SCIENCE_NOTEBOOK_E2E_DEEPSEEK_KEY
const manual = process.env.OPEN_SCIENCE_E2E_MANUAL_STOP === '1'

// Provider setup passes a temporary credential through Playwright's evaluate call.
test.describe('Notebook Shell stop recovery', () => {
  test.use({ windowMode: manual ? 'normal' : 'hidden', ...(liveKey ? { trace: 'off' } : {}) })

  test('recovers a real Notebook Shell stop after Windows releases a locked temporary file', async ({
    app
  }, testInfo) => {
    test.skip(process.platform !== 'win32', 'Uses a Windows file handle that denies deletion.')
    test.setTimeout(manual ? 0 : 180_000)
    await app.completeOnboarding()
    let page = liveKey ? app.page : await app.configureFakeAgent()
    if (!liveKey && !process.env.OPEN_SCIENCE_E2E_EXECUTABLE)
      await app.setNotebookMemorySample('healthy')
    if (liveKey) {
      await page.evaluate(async (key) => {
        const model = 'deepseek-v4-flash'
        const settings = await window.api.settings.upsertProvider({
          name: 'DeepSeek Flash E2E',
          type: 'custom',
          baseUrl: 'https://api.deepseek.com/v1',
          apiEndpoints: ['chat-completions'],
          model,
          key
        })
        const provider = settings.providers.find((item) => item.name === 'DeepSeek Flash E2E')
        if (!provider) throw new Error('DeepSeek provider was not configured')
        await window.api.settings.setActiveProvider({ id: provider.id, model })
        await window.api.settings.setAgentFramework({ id: 'open-science-agent' })
      }, liveKey)
    }
    await createProjectViaUi(page, 'Notebook stop recovery')
    const sandboxRoot = join(
      dirname((await app.captureBrandState()).profile),
      'storage',
      'notebook-command-temp'
    )
    await mkdir(sandboxRoot, { recursive: true })
    const priorCommands = new Set(await readdir(sandboxRoot))
    const waitSeconds = manual ? 1_800 : 120
    const command = `Set-Content -LiteralPath (Join-Path $env:TEMP 'e2e-held-file.txt') -Value 'Notebook stop E2E'; Start-Sleep -Seconds ${waitSeconds}`
    await submitPromptViaUi(
      page,
      liveKey
        ? `Call the Notebook bash_execute tool once in foreground with timeoutMs: ${waitSeconds * 1000} and exactly this Windows PowerShell command: ${command}. Do not substitute another tool or command.`
        : 'Hold the Notebook Shell stop fixture.'
    )
    let path = ''
    await expect
      .poll(
        async () => {
          const entries = await readdir(sandboxRoot, { withFileTypes: true })
          for (const entry of entries) {
            if (
              !entry.isDirectory() ||
              priorCommands.has(entry.name) ||
              !/^command-[a-f0-9-]+$/i.test(entry.name)
            )
              continue
            const candidate = join(sandboxRoot, entry.name, 'e2e-held-file.txt')
            if (!(await stat(candidate).catch(() => undefined))?.isFile()) continue
            path = candidate
            return true
          }
          return false
        },
        { timeout: 90_000 }
      )
      .toBe(true)
    const holder = spawn(
      join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
      ),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$file = [IO.File]::Open($env:OS_E2E_HELD_NOTEBOOK_FILE, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite); try { [Console]::WriteLine("locked"); [Console]::In.ReadLine() | Out-Null } finally { $file.Dispose() }'
      ],
      { env: { ...process.env, OS_E2E_HELD_NOTEBOOK_FILE: path }, windowsHide: true }
    )
    const released = once(holder, 'close')
    void released.catch(() => undefined)
    try {
      expect(
        String(
          await Promise.race([
            once(holder.stdout, 'data').then(([chunk]) => chunk),
            released.then(() => '')
          ])
        )
      ).toContain('locked')
      await expect
        .poll(async () =>
          page.evaluate(async () => {
            const { instances } = await window.api.notebook.getProcessMonitor()
            return instances.some((item) => item.kind === 'shell' && item.status === 'running')
          })
        )
        .toBe(true)
      const stop = page.getByRole('button', { name: 'Cancel run', exact: true })
      if (manual)
        process.stdout.write('Ready for manual acceptance: click Cancel run in Open-Science.\n')
      else await stop.click()
      await expect(page.getByText('Stopping…', { exact: true }).last()).toBeVisible({
        timeout: manual ? 1_700_000 : 10_000
      })
      await page.screenshot({ path: testInfo.outputPath('stopping.png') })
      const failureTitle = 'Could not delete Notebook temporary files.'
      let failed = page.getByText(failureTitle, { exact: true })
      await expect(failed).toBeVisible({ timeout: 35_000 })
      await expect(page.getByText(path, { exact: true })).toBeVisible()
      await page.screenshot({ path: testInfo.outputPath('cleanup-failure.png') })
      if (!liveKey && !manual) {
        await expect
          .poll(() =>
            page.evaluate(async () => {
              const { sessions } = await window.api.sessions.loadAll()
              return sessions.some((session) =>
                session.messages.some(
                  (message) =>
                    message.turnOutcome?.kind === 'failed' &&
                    message.turnOutcome.failure?.diagnostics.code === 'notebook-stop-files'
                )
              )
            })
          )
          .toBe(true)
        page = await app.restartAfterCrash({ force: true })
        await page
          .getByRole('region', { name: 'Recent sessions', exact: true })
          .getByRole('button', { name: /^Hold the Notebook Shell stop fixture/ })
          .click()
        failed = page.getByText(failureTitle, { exact: true })
        await expect(failed).toBeVisible()
        await expect(page.getByText(path, { exact: true })).toBeVisible()
        expect(
          (await page.evaluate(() => window.api.notebook.getProcessMonitor())).instances
        ).toEqual([])
        expect((await stat(path)).isFile()).toBe(true)
      }
      holder.stdin.end('\n')
      await released
      const retry = page.getByRole('button', { name: 'Retry stop', exact: true })
      if (manual) process.stdout.write('File released: click Retry stop in Open-Science.\n')
      else await retry.click()
      await expect(failed).toHaveCount(0, { timeout: manual ? 1_700_000 : 20_000 })
      await expect(page.getByText('Stopped', { exact: true }).last()).toBeVisible()
      await expect(stat(dirname(path))).rejects.toMatchObject({ code: 'ENOENT' })
      await page.screenshot({ path: testInfo.outputPath('stopped.png') })
      if (!liveKey && !manual) {
        page = await app.restartAfterCrash({ force: true })
        await page
          .getByRole('region', { name: 'Recent sessions', exact: true })
          .getByRole('button', { name: /^Hold the Notebook Shell stop fixture/ })
          .click()
        await expect(page.getByText('Stopped', { exact: true }).last()).toBeVisible()
        await expect(page.getByText(failureTitle, { exact: true })).toHaveCount(0)
        await page.screenshot({ path: testInfo.outputPath('stopped-after-restart.png') })
      }
      const session = await page.evaluate(
        async () => (await window.api.sessions.loadAll()).sessions[0]
      )
      expect(session).toBeDefined()
      await submitPromptViaUi(
        page,
        liveKey
          ? "Use the Notebook bash_execute tool in foreground with exactly Write-Output 'NOTEBOOK_SHELL_RECOVERED'. After the tool succeeds, reply exactly NOTEBOOK_SHELL_RECOVERED."
          : 'Check the Notebook Shell recovered.'
      )
      await expect
        .poll(
          async () =>
            (await app.readNotebookFixtureRuns(session.projectId, session.id)).some(
              (run) =>
                run.kernelKind === 'bash' &&
                run.status === 'completed' &&
                run.exitCode === 0 &&
                run.text.stdout.trim() === 'NOTEBOOK_SHELL_RECOVERED'
            ),
          { timeout: 90_000 }
        )
        .toBe(true)
      await expectCompletedAssistant(page, 'NOTEBOOK_SHELL_RECOVERED', {
        projectId: session.projectId,
        timeout: 90_000
      })
      await expect(page.getByText('NOTEBOOK_SHELL_RECOVERED', { exact: true }).last()).toBeVisible()
      await page.screenshot({ path: testInfo.outputPath('notebook-recovered.png') })
    } finally {
      if (!holder.stdin.destroyed) holder.stdin.end()
      await released
    }
  })
})
