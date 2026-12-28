import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { promisify } from 'node:util'
import { resolveWindowsPowerShellExecutable } from '../windows-powershell'

import type { LocalDrive } from '../../shared/local-fs'

const isWindowsPlatform = (platform: NodeJS.Platform): boolean => platform === 'win32'

// Accessing each mapped drive can occupy every filesystem worker during a network outage.
// Ask Windows for the assigned letters and let navigation check the selected path.
const readDrives = async (): Promise<LocalDrive[]> => {
  const { stdout } = await promisify(execFile)(
    resolveWindowsPowerShellExecutable(),
    ['-NoProfile', '-NonInteractive', '-Command', '[Environment]::GetLogicalDrives()'],
    { windowsHide: true, timeout: 3000, encoding: 'utf8' }
  ).catch(() => ({ stdout: win32.parse(process.execPath).root }))
  return stdout
    .split(/\r?\n/)
    .filter((path) => /^[A-Z]:\\$/i.test(path))
    .map((path) => ({ path, label: path.slice(0, 2) }))
}

let pending: Promise<LocalDrive[]> | undefined
const listWindowsDrives = (): Promise<LocalDrive[]> => {
  pending ??= readDrives().finally(() => {
    pending = undefined
  })
  return pending
}

export { isWindowsPlatform, listWindowsDrives }
