import { create } from 'zustand'
import type { SecretSnapshot, SecretCommand } from '../../../shared/session-secrets'

export const useSessionSecrets = create<SecretSnapshot>(() => ({ pending: [], grants: [] }))

let revision = 0
export async function sendSecretCommand(command: SecretCommand): Promise<void> {
  const api = window.api.settings.sessionSecrets
  if (!api) return
  const id = ++revision
  const result = await api(command)
  if (id === revision) useSessionSecrets.setState(result)
}

export function bindSessionSecrets(): () => void {
  const refresh = (): void => {
    void sendSecretCommand({ action: 'list' }).catch(() => undefined)
  }
  const unsubscribe = window.api.settings.onSessionSecretsChanged?.(refresh)
  refresh()
  return () => {
    unsubscribe?.()
    revision++
    useSessionSecrets.setState({ pending: [], grants: [] })
  }
}
