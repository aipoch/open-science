import { describe, expect, it } from 'vitest'

import { PermissionApprovalPresence } from './permission-approval-presence'

describe('PermissionApprovalPresence', () => {
  it('tracks approval clients with idempotent releases', () => {
    const presence = new PermissionApprovalPresence()
    const releaseFirst = presence.acquire()
    const releaseSecond = presence.acquire(false, true)

    expect(presence.isAvailable()).toBe(true)
    expect(presence.hasLocalCredentialClient()).toBe(true)
    releaseSecond()
    releaseSecond()
    expect(presence.hasLocalCredentialClient()).toBe(false)
    expect(presence.isAvailable()).toBe(true)
    releaseFirst()
    expect(presence.isAvailable()).toBe(false)
  })
})
