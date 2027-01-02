import { flushLogs, initLogger } from '@aipoch/diagnostics/node'
import { readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'

const helperLog = /^harness-(\d{1,10})-(\d{13})\.log$/
const retentionCount = 50
const maxBytes = 1024 * 1024

// Each built-in Agent helper gets its own rotating log file so concurrent helpers never race on
// the host's shared main.log. Diagnostics discovery exports the newest harness-*.log files.
export function initHarnessHelperLogger(logDir: string): void {
  const fileName = `harness-${process.pid}-${Date.now()}.log`
  void pruneHarnessHelperLogs(logDir, fileName).catch(() => undefined)
  initLogger({ logDir, fileName, maxBytes, maxFiles: 1, mirrorToConsole: false })
}

// A forced exit terminates pending asynchronous appends, so terminal helper paths drain the
// logger first. Loss of a diagnostic record must never mask the original failure.
export async function flushHarnessHelperLogs(): Promise<void> {
  await flushLogs().catch(() => undefined)
}

const isProcessAlive = (pid: number): boolean => {
  if (pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export async function pruneHarnessHelperLogs(logDir: string, current: string): Promise<void> {
  const entries = await readdir(logDir, { withFileTypes: true }).catch(() => [])
  const files = entries
    .flatMap((entry) => {
      const match = entry.isFile() && helperLog.exec(entry.name)
      return match ? [{ name: entry.name, pid: Number(match[1]), timestamp: Number(match[2]) }] : []
    })
    .sort((a, b) => b.timestamp - a.timestamp || b.name.localeCompare(a.name))
  for (const file of files.slice(retentionCount)) {
    if (file.name === current || isProcessAlive(file.pid)) continue
    await unlink(join(logDir, file.name)).catch(() => undefined)
  }
}
