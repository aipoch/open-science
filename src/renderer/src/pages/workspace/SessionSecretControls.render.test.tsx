// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useSessionSecrets, bindSessionSecrets } from '@/stores/session-secrets'
import { useSessionPendingInteractions } from '@/hooks/useSessionPendingInteractions'
import { SessionSecretControls, SessionSecretGrants } from './SessionSecretControls'
import type { SecretCommand, SecretSnapshot } from '../../../../shared/session-secrets'

it('replays pending requests, keeps input masked and sends the value only through desktop IPC', async () => {
  const request = {
    projectId: 'project',
    sessionId: 'session',
    envVar: 'DEMO_API_TOKEN',
    purpose: 'Read test data',
    hostHint: 'example.test',
    id: 'id',
    sourceMessageId: 'prompt',
    persistent: false
  }
  const grant = {
    projectId: request.projectId,
    sessionId: request.sessionId,
    envVar: request.envVar
  }
  const commands = vi.fn(async (command: SecretCommand): Promise<SecretSnapshot> => ({
    pending: command.action === 'list' ? [request] : [],
    grants: command.action === 'respond' ? [grant] : []
  }))
  window.api = { settings: { sessionSecrets: commands } } as unknown as Window['api']
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const Panel = (): React.JSX.Element => {
    const pending = useSessionPendingInteractions().get(request.sessionId)?.credentialPending
    return pending ? (
      <SessionSecretControls request={request} sessionTitle="Session title" />
    ) : (
      <SessionSecretGrants {...grant} />
    )
  }
  const unbind = bindSessionSecrets()
  try {
    await act(async () => {
      root.render(<Panel />)
    })
    expect(container.textContent).toContain('Session credential request')
    expect(container.textContent).toContain('Session title')
    expect(container.textContent).toContain(request.hostHint)
    expect(container.textContent).toContain('Kept in memory only')
    const input = container.querySelector('input')!
    const value = '  test-only-value  '
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', { value: { getData: () => value } })
    act(() => {
      input.dispatchEvent(paste)
    })
    expect(input.value).toBe('•'.repeat(value.length))
    expect(JSON.stringify(useSessionSecrets.getState())).not.toContain(value)
    const click = async (label: string): Promise<void> => {
      await act(async () => {
        Array.from(document.body.querySelectorAll('button'))
          .find((b) => b.textContent === label)!
          .click()
      })
    }
    await click('Allow')
    expect(commands).toHaveBeenLastCalledWith({
      action: 'respond',
      id: request.id,
      value: value.trim()
    })
    expect(container.querySelector('input')).toBeNull()
    await click('Session credentials')
    expect(document.body.textContent).toContain(request.envVar)
    expect(document.body.textContent).not.toContain(value)
    await click('Revoke')
    expect(commands).toHaveBeenLastCalledWith({ action: 'revoke', ...grant })
    expect(useSessionSecrets.getState().grants).toEqual([])
  } finally {
    act(() => root.unmount())
    unbind()
    container.remove()
  }
})
