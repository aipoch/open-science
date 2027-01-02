import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveBootstrapConfigRoot } from '../../shared/config-root'
import { runHarnessAcp } from './entry'
import { flushHarnessHelperLogs, initHarnessHelperLogger } from './helper-log'

// Process entry of the built-in Agent (bundled as HARNESS_ENTRY_FILE). The installation-startup
// banner registers it as a helper of its owner before this runs; see scripts/build-backend.mjs.
// stdout carries the ACP protocol, so helper diagnostics go to a helper-owned log file only.
initHarnessHelperLogger(
  join(
    resolveBootstrapConfigRoot(
      process.env.OPEN_SCIENCE_HOST_HOME ?? homedir(),
      process.env.OPEN_SCIENCE_HOST_PACKAGED === '1'
    ),
    'logs'
  )
)
void runHarnessAcp(process.argv).catch(async (error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`
  )
  try {
    await flushHarnessHelperLogs()
  } finally {
    process.exit(1)
  }
})
