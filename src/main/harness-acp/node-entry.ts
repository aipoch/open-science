import { runHarnessAcp } from './entry'

// Process entry of the built-in Agent (bundled as HARNESS_ENTRY_FILE). The installation-startup
// banner registers it as a helper of its owner before this runs; see scripts/build-backend.mjs.
void runHarnessAcp(process.argv).catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`
  )
  process.exit(1)
})
