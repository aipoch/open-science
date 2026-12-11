import { useSyncExternalStore } from 'react'
import {
  requestedDictationLanguage,
  rememberDictationLanguage,
  subscribeDictationLanguage
} from '../lib/dictation-language'
import { useTranslation } from 'react-i18next'
import { isDictationLanguage, type DictationLanguage } from '../../../shared/local-models'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { Button } from './ui/button'

export function DictationLanguageSelect({
  value,
  onChange,
  includeBase = false,
  disabled = false
}: {
  value: DictationLanguage
  onChange: (value: DictationLanguage) => void
  includeBase?: boolean
  disabled?: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(value) => {
        if (isDictationLanguage(value)) onChange(value)
      }}
    >
      <SelectTrigger className="h-7 w-auto text-xs" aria-label={t('Dictation language')}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {includeBase && <SelectItem value="auto">{t('Automatic')}</SelectItem>}
        <SelectItem value="fr">{t('French')}</SelectItem>
        <SelectItem value="es">{t('Spanish')}</SelectItem>
      </SelectContent>
    </Select>
  )
}

export function InstalledDictationLanguageSelect({
  disabled,
  extensionReady
}: {
  disabled: boolean
  extensionReady: boolean
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const value = useSyncExternalStore(subscribeDictationLanguage, requestedDictationLanguage)
  if (!extensionReady && value === 'auto') return null
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-sm">{t('Dictation language')}</span>
      {extensionReady ? (
        <DictationLanguageSelect
          value={value}
          onChange={rememberDictationLanguage}
          includeBase
          disabled={disabled}
        />
      ) : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={() => rememberDictationLanguage('auto')}
        >
          {t('Automatic')}
        </Button>
      )}
    </div>
  )
}
