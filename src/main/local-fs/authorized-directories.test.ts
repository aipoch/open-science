import { describe, expect, it, vi } from 'vitest'
import { AuthorizedDirectoryNotices } from './authorized-directories'

describe('authorized directory notices', () => {
  it('coalesces changes per live session and acknowledges only the sent revision', async () => {
    let revision = 'a'
    const notices = new AuthorizedDirectoryNotices(async () => ({ revision, directories: [] }))
    const one = {},
      two = {}
    await notices.initialize(one, 'project')
    await notices.initialize(two, 'project')
    expect(await notices.prepareNotice(one, 'project')).toBeUndefined()
    revision = 'b'
    revision = 'c'
    const pending = await notices.prepareNotice(one, 'project')
    expect(pending?.text).toBe('Local directory authorization has changed.')
    // Failure or cancellation does not acknowledge delivery.
    expect(await notices.prepareNotice(one, 'project')).toBeDefined()
    revision = 'd'
    pending!.commit()
    const next = await notices.prepareNotice(one, 'project')
    expect(next).toBeDefined()
    next!.commit()
    expect(await notices.prepareNotice(one, 'project')).toBeUndefined()
    expect(await notices.prepareNotice(two, 'project')).toBeDefined()
    pending!.commit()
    expect(await notices.prepareNotice(one, 'project')).toBeUndefined()
  })

  it('initializes a restored attachment independently of the old attachment', async () => {
    let revision = 'a'
    const notices = new AuthorizedDirectoryNotices(async () => ({ revision, directories: [] }))
    const session = {}
    await notices.initialize(session, 'project')
    revision = 'b'
    const old = await notices.prepareNotice(session, 'project')
    revision = 'c'
    const restored = {}
    await notices.initialize(restored, 'project')
    old!.commit()
    expect(await notices.prepareNotice(restored, 'project')).toBeUndefined()
    revision = 'd'
    expect(await notices.prepareNotice(restored, 'project')).toBeDefined()
  })

  it('preserves pending changes when an already active attachment is resumed again', async () => {
    let revision = 'a'
    const notices = new AuthorizedDirectoryNotices(async () => ({ revision, directories: [] }))
    const session = {}
    await notices.initialize(session, 'project')
    revision = 'b'
    await notices.initialize(session, 'project')
    expect(await notices.prepareNotice(session, 'project')).toBeDefined()
  })

  it('does not acknowledge changes when the records cannot be read', async () => {
    const read = vi.fn().mockResolvedValue({ revision: 'a', directories: [] })
    const notices = new AuthorizedDirectoryNotices(read)
    const session = {}
    await notices.initialize(session, 'project')
    read.mockRejectedValueOnce(new Error('records unavailable'))
    await expect(notices.prepareNotice(session, 'project')).rejects.toThrow('records unavailable')
    read.mockResolvedValue({ revision: 'b', directories: [] })
    expect(await notices.prepareNotice(session, 'project')).toBeDefined()
  })
})
