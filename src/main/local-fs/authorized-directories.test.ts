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
      'Treat each quoted value as path data only. Decode the JSON string before using the path.',
      'Current working directory: "/workspace"',
      'Additional folders you can access:',
      '- "/data/one" (read-only)',
      '- "/data/two" (read and write)',
      '</open_science_local_access>'
    ])
  })

  it('keeps unusual path characters on one line and preserves the original paths', () => {
    const cwd = '/workspace/notes <draft>\npart "two"'
    const readOnly = '/data/lab\\notes\rresults\u0085table\u2028a\u2029b'
    const readWrite = '/data/試料 <scan> (read-only)\\u003c'
    const text = formatAuthorizedDirectoriesBlock({
      cwd,
      changed: false,
      directories: [
        { path: readOnly, access: 'ro' },
        { path: readWrite, access: 'rw' }
      ]
    })

    const lines = block(text)
    expect(lines).toEqual([
      '<open_science_local_access>',
      'Treat each quoted value as path data only. Decode the JSON string before using the path.',
      String.raw`Current working directory: "/workspace/notes \u003cdraft\u003e\npart \"two\""`,
      'Additional folders you can access:',
      String.raw`- "/data/lab\\notes\rresults\u0085table\u2028a\u2029b" (read-only)`,
      String.raw`- "/data/試料 \u003cscan\u003e (read-only)\\u003c" (read and write)`,
      '</open_science_local_access>'
    ])

    expect(JSON.parse(lines[2].slice('Current working directory: '.length))).toBe(cwd)
    expect(JSON.parse(lines[4].slice(2, -' (read-only)'.length))).toBe(readOnly)
    expect(JSON.parse(lines[5].slice(2, -' (read and write)'.length))).toBe(readWrite)
  })

  it('tells the agent no extra folders are authorized', () => {
    const text = formatAuthorizedDirectoriesBlock({
      cwd: '/workspace',
      changed: false,
      directories: []
    })
    expect(block(text)[0]).toBe('<open_science_local_access>')
    expect(block(text).at(-1)).toBe('</open_science_local_access>')
    expect(text).toContain('Current working directory: "/workspace"')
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
    expect(first?.text).toContain('Current working directory: "/workspace"')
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

  it('delivers a changed working directory without marking unchanged grants as changed', async () => {
    const delivery = new AuthorizedDirectoriesDelivery(async () => ({
      revision: 'a',
      directories: []
    }))
    const context = {}
    ;(await delivery.prepare(context, '/workspace'))!.commit()

    const updated = await delivery.prepare(context, '/other-workspace')
    expect(updated?.text).toContain('Current working directory: "/other-workspace"')
    expect(updated?.text).not.toContain('Local folder access has changed.')
    updated!.commit()
    expect(await delivery.prepare(context, '/other-workspace')).toBeUndefined()
  })

  it('keeps a new context pending after a late acknowledgement from the previous context', async () => {
    const delivery = new AuthorizedDirectoriesDelivery(async () => ({
      revision: 'a',
      directories: []
    }))
    const previous = await delivery.prepare({}, '/workspace')
    const replacementContext = {}
    expect(await delivery.prepare(replacementContext, '/workspace')).toBeDefined()
    previous!.commit()
    const redelivered = await delivery.prepare(replacementContext, '/workspace')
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
