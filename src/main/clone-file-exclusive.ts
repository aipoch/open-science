import { copyFile } from 'node:fs/promises'

// Node 24 does not implement FICLONE_FORCE on Darwin. The native operation has the same
// exclusive-create contract; each caller already owns its fallback when cloning is unavailable.
export async function cloneFileExclusive(
  source: string,
  destination: string,
  flags: number
): Promise<void> {
  if (process.platform === 'darwin') {
    const { default: native } = await import('@aipoch/safe-file-publisher-native')
    return native.cloneRegularFile(source, destination)
  }
  return copyFile(source, destination, flags)
}
