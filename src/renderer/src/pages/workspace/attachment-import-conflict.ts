import type { ResourceCenterIntent } from '@/lib/settings-navigation'

export class AttachmentImportConflict extends Error {
  constructor(
    message: string,
    readonly intent: ResourceCenterIntent
  ) {
    super(message)
  }
}
