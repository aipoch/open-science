import { SETTINGS_RESOURCE_LIMITS } from '../../shared/settings-resource-limits'

const characterCount = (value: string): number => Array.from(value).length

const assertCharacterLimit = (value: string | undefined, limit: number, label: string): void => {
  if (value !== undefined && characterCount(value) > limit) {
    throw new Error(`${label} must not exceed ${limit} characters.`)
  }
}

export { SETTINGS_RESOURCE_LIMITS, assertCharacterLimit, characterCount }
