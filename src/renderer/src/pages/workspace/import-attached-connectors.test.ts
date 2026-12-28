import { beforeEach, describe, expect, it, vi } from 'vitest'
import { importAttachedConnectors } from './import-attached-connectors'

const addCustomServer = vi.hoisted(() => vi.fn())
vi.mock('@/stores/settings-store', () => ({
  useSettingsStore: { getState: () => ({ addCustomServer }) }
}))
vi.mock('@/i18n', () => ({ i18next: { t: (key: string) => key } }))

const configuration = (mcpServers: Record<string, unknown>): File =>
  new File([JSON.stringify({ mcpServers })], 'connectors.json')
const signal = (): AbortSignal => new AbortController().signal

describe('importing attached Connectors', () => {
  beforeEach(() => addCustomServer.mockReset())

  it('adds missing servers while keeping existing settings and linking to a different version', async () => {
    const file = configuration({
      identical: { command: 'node' },
      conflict: { command: 'node' },
      missing: { command: 'npx', args: ['lookup'] }
    })
    await expect(
      importAttachedConnectors(file, signal(), [
        { name: 'identical', status: 'imported' },
        { name: 'conflict', status: 'different' },
        { name: 'missing', status: 'missing' }
      ])
    ).rejects.toMatchObject({
      intent: { resource: 'connectors', view: { kind: 'detail', id: 'conflict' } }
    })
    expect(addCustomServer).toHaveBeenCalledExactlyOnceWith({
      name: 'missing',
      displayName: 'missing',
      transport: 'stdio',
      command: 'npx',
      args: ['lookup']
    })
  })

  it('opens credential setup with names only and imports other ready servers', async () => {
    const file = configuration({
      existing: { command: 'node' },
      secured: { url: 'https://example.com/mcp', headers: { Authorization: 'omitted-value' } },
      ready: { url: 'https://example.org/mcp' }
    })
    const result = importAttachedConnectors(file, signal(), [
      { name: 'existing', status: 'different' },
      { name: 'secured', status: 'missing' },
      { name: 'ready', status: 'missing' }
    ])
    await expect(result).rejects.toMatchObject({
      intent: {
        view: {
          kind: 'add',
          transport: 'remote',
          template: {
            name: 'secured',
            requiredSecrets: { headers: ['Authorization'] }
          }
        }
      }
    })
    const failure = await result.catch((error: unknown) => error)
    expect(JSON.stringify(failure)).not.toContain('omitted-value')
    expect(addCustomServer).toHaveBeenCalledExactlyOnceWith({
      name: 'ready',
      displayName: 'ready',
      transport: 'streamable_http',
      url: 'https://example.org/mcp'
    })
  })

  it('rejects a partially invalid attachment before any writes', async () => {
    const file = configuration({ ready: { command: 'npx' }, broken: {} })
    await expect(
      importAttachedConnectors(file, signal(), [{ name: 'ready', status: 'missing' }])
    ).rejects.toThrow()
    expect(addCustomServer).not.toHaveBeenCalled()
  })

  it('stops between servers after leaving the attachment', async () => {
    const controller = new AbortController()
    addCustomServer.mockImplementationOnce(() => controller.abort())
    const file = configuration({ first: { command: 'node' }, second: { command: 'npx' } })
    await expect(
      importAttachedConnectors(file, controller.signal, [
        { name: 'first', status: 'missing' },
        { name: 'second', status: 'missing' }
      ])
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(addCustomServer).toHaveBeenCalledTimes(1)
  })
})
