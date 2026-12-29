import type { Locator } from '@playwright/test'
// CodeMirror only renders the viewport. Copy through a private DataTransfer so tests
// can assert the entire page without reading or changing the system clipboard.
export async function selectedSource(editor: Locator): Promise<string> {
  return editor.evaluate((element) => {
    const clipboardData = new DataTransfer()
    element.dispatchEvent(
      new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true })
    )
    return clipboardData.getData('text/plain').replace(/\r\n/g, '\n')
  })
}
export async function pageSource(editor: Locator): Promise<string> {
  await editor.press('ControlOrMeta+a')
  return selectedSource(editor)
}
export function visibleSource(editor: Locator): Promise<string> {
  return editor
    .locator('.cm-line')
    .evaluateAll((lines) => lines.map((line) => line.textContent).join('\n'))
}
export async function fillSource(editor: Locator, text: string): Promise<void> {
  await editor.press('ControlOrMeta+a')
  await editor.page().keyboard.insertText(text)
}

export async function redoSource(editor: Locator): Promise<void> {
  await editor.press(process.platform === 'win32' ? 'Control+y' : 'ControlOrMeta+Shift+z')
}
