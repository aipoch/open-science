import {
  checkResearchVideoHtml,
  renderResearchVideoMp4,
  readResearchVideoExportProgress
} from './research-video/export-electron'
import { renderReviewerDesktopResource } from './reviewer/paged-preview-electron'
import {
  createOfficePreviewFrameProcessResolver,
  createOfficePreviewProcessMemoryReader
} from './office-preview/office-preview-electron'
import { app, BrowserWindow, dialog, shell } from 'electron'
import type { SaveDialogOptions, WebContents } from 'electron'
import { access, stat, writeFile, rm } from 'node:fs/promises'
import { constants } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { DesktopNativeHandler } from './desktop-native-contract'
import { desktopNativeRequestSchema } from './desktop-native-contract'
import { printConversationPdf } from './session-persistence/conversation-pdf-electron'

async function isWritableDirectory(path: string): Promise<boolean> {
  try {
    if (!isAbsolute(path) || !(await stat(path)).isDirectory()) return false
    await access(path, constants.W_OK | constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function macSaveOptions(options: SaveDialogOptions): Promise<SaveDialogOptions> {
  const suggestion = options.defaultPath
  const properties = [
    ...new Set<NonNullable<SaveDialogOptions['properties']>[number]>([
      ...(options.properties ?? []),
      'createDirectory'
    ])
  ]
  if (suggestion && isAbsolute(suggestion)) {
    const directory = await stat(suggestion).then(
      (info) => info.isDirectory(),
      () => false
    )
    if (await isWritableDirectory(directory ? suggestion : dirname(suggestion)))
      return { ...options, properties }
  }
  const downloads = app.getPath('downloads')
  const home = (await isWritableDirectory(downloads)) ? downloads : app.getPath('home')
  const name = suggestion && basename(suggestion)
  const defaultPath = (await isWritableDirectory(home))
    ? name && name !== '.' && name !== '..'
      ? join(home, name)
      : home
    : undefined
  return { ...options, defaultPath, properties }
}

// Only the authenticated main-process connection reaches this handler. No renderer-facing native
// RPC is installed. A caller identity must still resolve to the current application document.
export function createDesktopNativeHandler(
  documentFor: (clientId: string) => WebContents | undefined,
  isApplicationWindow: (sender: WebContents) => boolean
): DesktopNativeHandler {
  const fileDialogs = new Set<BrowserWindow>()
  const runFileDialog = async <T>(
    window: BrowserWindow,
    open: (parent?: BrowserWindow) => Promise<T>
  ): Promise<T> => {
    const macOS = process.platform === 'darwin'
    if (fileDialogs.has(window) || (macOS && fileDialogs.size > 0))
      throw new Error('A file dialog is already open.')
    fileDialogs.add(window)
    try {
      // App-modal panels avoid binding the panel service to a window's sheet lifecycle.
      if (macOS && window.isVisible() && !app.isActive()) app.focus({ steal: true })
      return await open(macOS ? undefined : window)
    } finally {
      fileDialogs.delete(window)
    }
  }
  return async (raw, signal) => {
    const { clientId, request } = desktopNativeRequestSchema.parse(raw)
    if (request.operation === 'reviewer-render') {
      signal.throwIfAborted()
      return renderReviewerDesktopResource({ ...request.input, signal })
    }
    if (request.operation === 'research-video-check') return checkResearchVideoHtml(request, signal)
    const windowFor = (): BrowserWindow | undefined => {
      signal.throwIfAborted()
      const sender =
        clientId === undefined
          ? BrowserWindow.getAllWindows().find(
              (window) => !window.isDestroyed() && isApplicationWindow(window.webContents)
            )?.webContents
          : documentFor(clientId)
      if (!sender || sender.isDestroyed() || !isApplicationWindow(sender))
        throw new Error('Desktop command window is no longer available.')
      const parent = BrowserWindow.fromWebContents(sender)
      if (!parent || parent.isDestroyed())
        throw new Error('Desktop command window is no longer available.')
      return parent
    }
    const parent = windowFor()!
    let result: unknown
    switch (request.operation) {
      case 'office-frame':
        result =
          createOfficePreviewFrameProcessResolver({
            fromId: (id) => (id === parent.webContents.id ? parent.webContents : undefined)
          })(parent.webContents.id, request.runtimeUrl) ?? null
        break
      case 'process-memory':
        result = createOfficePreviewProcessMemoryReader(app)(request.processId)
        break
      case 'open-path':
        result = await shell.openPath(request.path)
        break
      case 'reveal-path':
        shell.showItemInFolder(request.path)
        result = null
        break
      case 'open-external':
        await shell.openExternal(request.url)
        result = null
        break
      case 'open-dialog': {
        const selected = await runFileDialog(parent, (owner) =>
          owner
            ? dialog.showOpenDialog(owner, request.options)
            : dialog.showOpenDialog(request.options)
        )
        result = { canceled: selected.canceled, filePaths: selected.filePaths }
        break
      }
      case 'save-dialog': {
        const selected = await runFileDialog(parent, async (owner) => {
          if (owner) return dialog.showSaveDialog(owner, request.options)
          const options = await macSaveOptions(request.options)
          windowFor()
          return dialog.showSaveDialog(options)
        })
        result = {
          canceled: selected.canceled,
          ...(selected.filePath ? { filePath: selected.filePath } : {})
        }
        break
      }
      case 'message-box': {
        const selected = await dialog.showMessageBox(parent, { ...request.options, signal })
        result = { response: selected.response }
        break
      }
      case 'research-video-progress':
        result = readResearchVideoExportProgress(request)
        break
      case 'research-video-mp4': {
        result = await renderResearchVideoMp4(request, signal)
        break
      }
      case 'conversation-pdf': {
        const pdf = await printConversationPdf(request, undefined, signal)
        windowFor()
        const output = `${request.htmlPath}.pdf`
        await writeFile(output, pdf, { flag: 'wx', mode: 0o600 })
        try {
          windowFor()
        } catch (error) {
          await rm(output, { force: true })
          throw error
        }
        result = output
        break
      }
      default:
        throw new Error('Unsupported native file operation.')
    }
    // Native open/save dialogs cannot be dismissed programmatically on every platform. Discard any
    // late selection after navigation, document release or transport loss; never publish with it.
    windowFor()
    return result
  }
}
