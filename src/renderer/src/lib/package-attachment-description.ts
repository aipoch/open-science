import type { TFunction } from 'i18next'

export function packageAttachmentDescription(t: TFunction, hasMarkdown: boolean): string {
  const purpose = t(
    'These supplemental files and resources were shared with the research package to help you review the methods and results.'
  )
  return hasMarkdown
    ? `${purpose} ${t('Open introduction.md for notes on what is included and how to use it.')}`
    : purpose
}
