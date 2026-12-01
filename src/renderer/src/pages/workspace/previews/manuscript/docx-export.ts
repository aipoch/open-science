import type { SaveBlobFileRequest, SaveBlobFileResult } from '../../../../../../shared/file-save'
import { markdownToDocx } from './markdown-to-docx'

export const DOCX_MIME_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

export const docxCopyName = (name: string): string => {
  const stem = name.replace(/\.docx$/iu, '').trim()
  return `${stem || 'document'}-edited.docx`
}

/**
 * Exports the current editor content as a new DOCX. The original Word package is never touched:
 * the caller opens the platform Save As dialog and writes a separate file.
 */
export const saveMarkdownAsDocx = async ({
  markdown,
  name,
  save
}: {
  markdown: string
  name: string
  save: (request: SaveBlobFileRequest) => Promise<SaveBlobFileResult>
}): Promise<boolean> => {
  const data = await markdownToDocx(markdown, name.replace(/\.docx$/iu, ''))
  const result = await save({
    data,
    mimeType: DOCX_MIME_TYPE,
    suggestedName: docxCopyName(name)
  })
  return result.saved
}
