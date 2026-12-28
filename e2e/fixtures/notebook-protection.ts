import { join } from 'node:path'
import { expect, type Page } from '@playwright/test'
import { runWithCleanup, type ElectronApp } from './electron-app'

// A protected Windows kernel inherits PATH grants recursively. Relaunch the fixture with
// only system tools on PATH; the Notebook and Agent runtimes use absolute executables.
export async function withNotebookProtection(
  app: ElectronApp,
  launch: () => Promise<Page>,
  run: (page: Page) => Promise<void>
): Promise<void> {
  if (process.platform !== 'win32') return run(await launch())
  const previousPath = process.env.PATH
  let attempted = false
  await runWithCleanup(
    async () => {
      const system32 = join(process.env.SystemRoot!, 'System32')
      process.env.PATH = [
        system32,
        join(system32, 'Wbem'),
        join(system32, 'WindowsPowerShell', 'v1.0')
      ].join(';')
      const page = await launch()
      attempted = true
      expect(await page.evaluate(() => window.api.settings.installNotebookNetwork())).toMatchObject(
        { kind: 'ready' }
      )
      await run(page)
    },
    async () => {
      try {
        if (attempted)
          expect(
            await app.page.evaluate(() => window.api.settings.removeNotebookNetwork())
          ).toMatchObject({ kind: 'setupRequired' })
      } finally {
        if (previousPath === undefined) delete process.env.PATH
        else process.env.PATH = previousPath
      }
    }
  )
}
