export const providerPromptFailureCategories = ['auth', 'quota', 'service', 'unknown'] as const
export type ProviderPromptFailureCategory = (typeof providerPromptFailureCategories)[number]

export const providerPromptFailureIdPattern = /^[a-z0-9_.:-]{1,160}$/iu

export function isProviderPromptFailureCategory(
  value: unknown
): value is ProviderPromptFailureCategory {
  return (providerPromptFailureCategories as readonly unknown[]).includes(value)
}

export type ProviderPromptFailure = Readonly<{
  id: string
  revision: number
  category?: ProviderPromptFailureCategory
  httpStatus?: number
}>
