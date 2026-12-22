import { publicDownloadUrl } from '@aipoch/resilient-download'

export function parseSafeExternalHttpsUrl(input: string): URL | null {
  try {
    return publicDownloadUrl(input)
  } catch {
    return null
  }
}
