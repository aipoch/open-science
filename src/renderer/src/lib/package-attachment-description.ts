import type { TFunction } from 'i18next'
import type { PackageIntroductionFormat } from '../../../shared/package-attachment'

export function packageAttachmentDescription(
  t: TFunction,
  format?: PackageIntroductionFormat
): string {
  const purpose = t(
    'These supplemental files and resources were shared with the research package to help you review the methods and results.'
  )
  const introduction =
    format === 'html'
      ? t('Open introduction.html for notes on what is included and how to use it.')
      : format === 'md'
        ? t('Open introduction.md for notes on what is included and how to use it.')
        : undefined
  return introduction ? `${purpose} ${introduction}` : purpose
}
