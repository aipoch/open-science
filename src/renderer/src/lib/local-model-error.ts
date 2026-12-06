import type { TFunction } from 'i18next'
import type { LocalModelSnapshot } from '../../../shared/local-models'

export function localModelErrorDescription(
  t: TFunction,
  error?: LocalModelSnapshot['error']
): string {
  switch (error) {
    case 'incompatible':
      return t('These model files belong to an unsupported version. Update the app to manage them.')
    case 'integrity':
      return t('Model verification failed. Retry to download a complete copy.')
    case 'storage':
      return t('Model files could not be accessed. Check the data folder and available space.')
    case 'download':
      return t('Model download failed. Retry to resume when supported by the server.')
    default:
      return t('Could not access local models. Open the local app and try again.')
  }
}
