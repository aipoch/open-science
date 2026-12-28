import { join } from 'node:path'
import { expect, it } from 'vitest'
import { harnessEntryPath } from './config'

it('launches the bundled built-in Agent from its own entry beside the backend', () => {
  expect(harnessEntryPath(join('/app', 'out', 'backend', 'index.cjs'))).toBe(
    join('/app', 'out', 'backend', 'internal-agent.cjs')
  )
  // Source and test entries dispatch the Agent as an ordinary runtime helper.
  expect(harnessEntryPath(join('/app', 'src', 'main', 'node-entry.ts'))).toBe(
    join('/app', 'src', 'main', 'node-entry.ts')
  )
})
