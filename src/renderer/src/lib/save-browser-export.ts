import type { SaveBlobFileResult } from '../../../shared/file-save'

export const saveBrowserExport = async (result: {
  dataBase64?: string
  suggestedName?: string
  mimeType?: string
}): Promise<SaveBlobFileResult> => {
  if (result.dataBase64 === undefined || !result.suggestedName || !result.mimeType)
    return { saved: false }
  const binary = atob(result.dataBase64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return window.api.saveBlobFile({
    suggestedName: result.suggestedName,
    mimeType: result.mimeType,
    data: bytes.buffer
  })
}
