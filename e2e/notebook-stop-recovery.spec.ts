import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect } from '@playwright/test'
import { test } from './fixtures/electron-app'
import { createProjectViaUi } from './fixtures/project'
import { expectCompletedAssistant, submitPromptViaUi } from './fixtures/conversation'

const liveKey = process.env.OPEN_SCIENCE_NOTEBOOK_E2E_DEEPSEEK_KEY
const manual = process.env.OPEN_SCIENCE_E2E_MANUAL_STOP === '1'

// Provider setup passes a temporary credential through Playwright's evaluate call.
test.use({ windowMode: manual ? 'normal' : 'hidden', ...(liveKey ? { trace: 'off' } : {}) })

test('recovers a real Notebook Shell stop after Windows releases a locked temporary file', async ({
  app
}, testInfo) => {
  test.skip(process.platform !== 'win32', 'Uses a Windows file handle that denies deletion.')
  test.setTimeout(manual ? 0 : 180_000)
  await app.completeOnboarding()
  const page = liveKey ? app.page : await app.configureFakeAgent()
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
    const failed = page.getByText('Could not delete Notebook temporary files.', { exact: true })
    await expect(failed).toBeVisible({ timeout: 35_000 })
    await expect(page.getByText(path, { exact: true })).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('cleanup-failure.png') })
    holder.stdin.end('\n')
    await released
    const retry = page.getByRole('button', { name: 'Retry stop', exact: true })
    if (manual) process.stdout.write('File released: click Retry stop in Open-Science.\n')
    else await retry.click()
    await expect(failed).toHaveCount(0, { timeout: manual ? 1_700_000 : 20_000 })
    await expect(page.getByText('Stopped', { exact: true }).last()).toBeVisible()
    await expect(stat(dirname(path))).rejects.toMatchObject({ code: 'ENOENT' })
    await page.screenshot({ path: testInfo.outputPath('stopped.png') })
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
