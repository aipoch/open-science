import type { WebContents } from 'electron'
import { selectDictationEngines } from './models'

const windows = new WeakSet<WebContents>()

export function registerDictationWindow(contents: WebContents): void {
  if (selectDictationEngines().recommended) windows.add(contents)
}

export function isDictationWindow(contents: WebContents | null): contents is WebContents {
  return Boolean(contents && windows.has(contents) && !contents.isDestroyed())
}
