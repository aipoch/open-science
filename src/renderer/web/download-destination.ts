import {
  type SaveManagedFileRequest,
  WEB_MANAGED_FILE_SIZE_LIMIT_ERROR_NAME
} from '../../shared/file-save'

// The browser consumes the signal locally. Only the managed file identity goes to the host.
export type BrowserSaveManagedFileRequest = SaveManagedFileRequest & { signal?: AbortSignal }

export const WEB_BLOB_DOWNLOAD_MAX_BYTES = 512 * 1024 * 1024

export const downloadBlob = (blob: Blob, name: string): void => {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  anchor.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 0)
}

type BrowserSaveFileHandle = {
  createWritable: () => Promise<WritableStream<Uint8Array>>
}

type BrowserSaveFilePicker = (options: { suggestedName: string }) => Promise<BrowserSaveFileHandle>

export const webManagedFileSizeLimitError = (): Error =>
  Object.assign(new Error('Managed file exceeds the Web Blob download limit.'), {
    name: WEB_MANAGED_FILE_SIZE_LIMIT_ERROR_NAME
  })

export const chooseDownloadStream = async (
  suggestedName: string
): Promise<WritableStream<Uint8Array> | null | undefined> => {
  const showSaveFilePicker = (window as unknown as { showSaveFilePicker?: BrowserSaveFilePicker })
    .showSaveFilePicker
  if (!showSaveFilePicker) return undefined
  let handle: BrowserSaveFileHandle
  try {
    handle = await showSaveFilePicker.call(window, { suggestedName })
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') return null
    if (error instanceof Error && ['NotAllowedError', 'SecurityError'].includes(error.name))
      return undefined
    throw error
  }
  return handle.createWritable()
}
