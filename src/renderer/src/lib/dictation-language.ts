import {
  isDictationLanguage,
  type DictationLanguage,
  type LocalModelSnapshot
} from '../../../shared/local-models'

const preferenceKey = 'open-science-dictation-language'
const pendingKey = `${preferenceKey}-pending`
type PendingChoice = { id: string; language: DictationLanguage }

function pendingChoice(): PendingChoice | undefined {
  const raw = localStorage.getItem(pendingKey)
  if (!raw) return
  try {
    const value = JSON.parse(raw)
    if (typeof value?.id === 'string' && (value.language === 'fr' || value.language === 'es'))
      return value
  } catch {
    /* Ignore invalid local preferences. */
  }
  return undefined
}

export const pendingDictationInstallId = (): string | undefined => pendingChoice()?.id

const changed = (): void => {
  window.dispatchEvent(new Event(preferenceKey))
}
export function beginDictationInstall(language: DictationLanguage): string {
  const id = crypto.randomUUID()
  localStorage.setItem(pendingKey, JSON.stringify({ id, language }))
  changed()
  return id
}
export function forgetDictationInstall(id: string): void {
  if (pendingChoice()?.id !== id) return
  localStorage.removeItem(pendingKey)
  changed()
}

export const requestedDictationLanguage = (): DictationLanguage =>
  pendingChoice()?.language ?? readDictationLanguage()

export function observeDictationInstall(
  snapshot: LocalModelSnapshot,
  observedId: string | undefined
): void {
  const pending = pendingChoice()
  if (!pending || pending.id !== observedId) return
  if (snapshot.installAttemptId === pending.id) {
    if (snapshot.availability === 'installing') return
    if (snapshot.availability === 'ready' && !snapshot.error && !snapshot.updateAvailable) {
      rememberDictationLanguage(pending.language)
      return
    }
  }
  forgetDictationInstall(pending.id)
}

export function readDictationLanguage(): DictationLanguage {
  const value = localStorage.getItem(preferenceKey)
  return isDictationLanguage(value) ? value : 'auto'
}

export function rememberDictationLanguage(language: DictationLanguage): void {
  localStorage.removeItem(pendingKey)
  localStorage.setItem(preferenceKey, language)
  changed()
}

export function subscribeDictationLanguage(listener: () => void): () => void {
  const onStorage = (event: StorageEvent): void => {
    if (event.key === preferenceKey || event.key === pendingKey || event.key === null) listener()
  }
  window.addEventListener(preferenceKey, listener)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(preferenceKey, listener)
    window.removeEventListener('storage', onStorage)
  }
}
