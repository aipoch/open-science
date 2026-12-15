import { defineConfig } from 'vitest/config'
import { availableParallelism } from 'node:os'
import { fileURLToPath } from 'node:url'

const portablePackageShard =
  process.env.VITEST_PORTABLE_CI === '1' &&
  process.env.OPEN_SCIENCE_CI_PORTABLE_SCOPE === 'packages'

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  test: {
    name: 'pdf-translation',
    include: ['test/**/*.test.ts'],
    testTimeout: 15000,
    hookTimeout: 30000,
    // PDF generation starts its own worker. Leave a CPU free on larger package runners.
    maxWorkers: portablePackageShard && availableParallelism() >= 4 ? 3 : 2
  }
})
