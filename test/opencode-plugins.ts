import { cp } from 'node:fs/promises'
import { join } from 'node:path'

// Copy only the locked plugin tree into the fixture's isolated XDG config.
export async function stageOpenCodePlugins(storageRoot: string): Promise<void> {
  const source = process.env.OPENCODE_TEST_PLUGIN_DEPENDENCIES
  if (!source) return
  const target = join(storageRoot, 'opencode', 'config', 'opencode')
  for (const entry of ['package.json', 'package-lock.json', 'node_modules']) {
    await cp(join(source, entry), join(target, entry), { recursive: true })
  }
}
