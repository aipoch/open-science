import {
  buildContributionTemplateZip,
  CONTRIBUTION_TEMPLATE_FILENAME
} from '@aipoch/specialists/contribution-template'
import readme from '../../../../resources/specialists/template/v1/README.txt?raw'
import type { SaveBlobFileResult } from '../../../shared/file-save'

export const downloadSpecialistTemplate = async (): Promise<SaveBlobFileResult> => {
  const { version } = await window.api.update.getAppInfo()
  const archive = buildContributionTemplateZip({ appVersion: version, readme })
  return window.api.saveBlobFile({
    suggestedName: CONTRIBUTION_TEMPLATE_FILENAME,
    mimeType: 'application/zip',
    data: new Uint8Array(archive).buffer
  })
}
