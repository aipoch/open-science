import type { TFunction } from 'i18next'

export function filmLanguageName(lang: string, t: TFunction): string {
  switch (lang) {
    case 'en':
      return t('English', { context: 'language' })
    case 'zh':
      return t('Chinese')
    case 'ja':
      return t('Japanese')
    case 'fr':
      return t('French')
    case 'es':
      return t('Spanish')
    case 'de':
      return t('German')
    case 'ko':
      return t('Korean')
    case 'ru':
      return t('Russian')
    default:
      return t('Unavailable')
  }
}
