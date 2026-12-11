import { TEAM_PROVIDER_TYPE } from '../../../shared/team'
import type { TFunction } from 'i18next'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { useSettingsStore } from '@/stores/settings-store'
import type { ProviderView } from '../../../shared/settings'

export const providerDisplayName = (
  provider: Pick<ProviderView, 'type' | 'name'>,
  t: TFunction
): string => (provider.type === TEAM_PROVIDER_TYPE ? t('team') : provider.name)

export const useLocalizedProviders = (): ProviderView[] => {
  const { t } = useTranslation()
  const providers = useSettingsStore((state) => state.providers)
  return useMemo(
    () =>
      providers.map((provider) =>
        provider.type === TEAM_PROVIDER_TYPE
          ? { ...provider, name: providerDisplayName(provider, t) }
          : provider
      ),
    [providers, t]
  )
}
