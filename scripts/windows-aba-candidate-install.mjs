import { existsSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { findSetupInstaller, installAndProbe } from './windows-installer-smoke.mjs'

const root = await mkdtemp(join(process.env.RUNNER_TEMP, 'open-science-installer-smoke-updater-'))
const installDirectory = join(root, 'app')
const env = {
  ...process.env,
  OPEN_SCIENCE_USER_DATA: join(root, 'profile', 'electron-profile'),
  OPEN_SCIENCE_E2E_STORAGE_ROOT: join(root, 'profile', 'config')
}
async function inspectLayout() {
  const asar = await import('@electron/asar')
  const archive = join(installDirectory, 'resources', 'app.asar')
  const files = asar.listPackage(archive).map((file) => file.replaceAll('\\', '/'))
  const entry = asar.extractFile(archive, join('out', 'main', 'index.js')).toString('utf8')
  const layout = {
    desktopEntryRequiresSharp: /require\(\s*['"]sharp['"]\s*\)/.test(entry),
    sharpInAppAsar: files.includes('/node_modules/sharp/package.json'),
    sharpStagedInBackend: existsSync(
      join(installDirectory, 'resources/backend/node_modules/sharp/package.json')
    )
  }
  console.log('Candidate package layout', layout)
  await writeFile('candidate-package-layout.json', JSON.stringify(layout, null, 2))
}

try {
  await installAndProbe({
    installer: await findSetupInstaller('current'),
    installDirectory,
    phase: 'previous',
    env,
    legacyConfigRoots: [env.OPEN_SCIENCE_E2E_STORAGE_ROOT]
  })
} finally {
  await inspectLayout().catch((error) =>
    console.error('Package layout inspection failed:', error.message)
  )
}
