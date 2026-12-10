import { describe, expect, it, vi } from 'vitest'
import {
  AUTHORIZED_DIRECTORIES_DESCRIPTION,
  AuthorizedDirectoriesDelivery,
  formatAuthorizedDirectoriesBlock
} from './authorized-directories'

const block = (text: string): string[] => text.split('\n')

describe('local access block formatting', () => {
  it('lists grants with their access level and the working directory', () => {
    const text = formatAuthorizedDirectoriesBlock({
      cwd: '/workspace',
      changed: false,
      directories: [
        { path: '/data/one', access: 'ro' },
        { path: '/data/two', access: 'rw' }
      ]
    })
    expect(block(text)).toEqual([
      '<open_science_local_access>',
      'Current working directory: /workspace',
      'Additional folders you can access:',
      '- /data/one (read-only)',
      '- /data/two (read and write)',
      '</open_science_local_access>'
    ])
  })

  it('tells the agent no extra folders are authorized', () => {
    const text = formatAuthorizedDirectoriesBlock({
      cwd: '/workspace',
      changed: false,
      directories: []
    })
    expect(block(text)[0]).toBe('<open_science_local_access>')
    expect(block(text).at(-1)).toBe('</open_science_local_access>')
    expect(text).toContain('Current working directory: /workspace')
    expect(text).toContain('No additional folders are authorized.')
    expect(text).not.toContain('Additional folders you can access:')
  })

  it('leads with the change line only when the grant set changed', () => {
    const directories = [{ path: '/data/one', access: 'ro' as const }]
    expect(
      block(formatAuthorizedDirectoriesBlock({ cwd: '/w', directories, changed: true }))[1]
    ).toBe('Local folder access has changed.')
    expect(
      formatAuthorizedDirectoriesBlock({ cwd: '/w', directories, changed: false })
    ).not.toContain('Local folder access has changed.')
  })

  it('keeps the tool description free of internal delivery mechanics', () => {
    expect(AUTHORIZED_DIRECTORIES_DESCRIPTION).toContain('do not poll for them')
    expect(AUTHORIZED_DIRECTORIES_DESCRIPTION).not.toContain('authorization-change notice')
    expect(AUTHORIZED_DIRECTORIES_DESCRIPTION).not.toContain('per turn')
  })
})

describe('authorized directory delivery', () => {
  it('delivers once per provider context and again after a revision change', async () => {
    let revision = 'a'
    const delivery = new AuthorizedDirectoriesDelivery(async () => ({ revision, directories: [] }))
    const session = {}
    const first = await delivery.prepare(session, '/workspace')
    expect(first?.text).toContain('Current working directory: /workspace')
    // An unsent prompt does not acknowledge anything.
    expect(await delivery.prepare(session, '/workspace')).toBeDefined()
    first!.commit()
    expect(await delivery.prepare(session, '/workspace')).toBeUndefined()
    revision = 'b'
    const changed = await delivery.prepare(session, '/workspace')
    expect(changed?.text).toContain('Local folder access has changed.')
    changed!.commit()
    expect(await delivery.prepare(session, '/workspace')).toBeUndefined()
  })

  it('re-delivers with the original framing after the provider context is reset', async () => {
    const revision = 'a'
    const delivery = new AuthorizedDirectoriesDelivery(async () => ({ revision, directories: [] }))
    const session = {}
    const first = await delivery.prepare(session, '/workspace')
    first!.commit()
    delivery.initialize(session)
    const redelivered = await delivery.prepare(session, '/workspace')
    expect(redelivered).toBeDefined()
    expect(redelivered!.text).not.toContain('Local folder access has changed.')
  })

  it('keeps per-session delivery state independent', async () => {
    const delivery = new AuthorizedDirectoriesDelivery(async () => ({
      revision: 'a',
      directories: []
    }))
    const one = {}
    const two = {}
    ;(await delivery.prepare(one, '/workspace'))!.commit()
    expect(await delivery.prepare(one, '/workspace')).toBeUndefined()
    expect(await delivery.prepare(two, '/workspace')).toBeDefined()
  })

  it('does not acknowledge a revision when the records cannot be read', async () => {
    const read = vi.fn().mockResolvedValue({ revision: 'a', directories: [] })
    const delivery = new AuthorizedDirectoriesDelivery(read)
    const session = {}
    ;(await delivery.prepare(session, '/workspace'))!.commit()
    read.mockRejectedValueOnce(new Error('records unavailable'))
    await expect(delivery.prepare(session, '/workspace')).rejects.toThrow('records unavailable')
    read.mockResolvedValue({ revision: 'b', directories: [] })
    expect(await delivery.prepare(session, '/workspace')).toBeDefined()
  })
})
