import { createHash } from 'node:crypto'

export const opencodeTransportProviderId = (providerId: string, model: string): string =>
  `open-science-${createHash('sha256')
    .update(JSON.stringify([providerId, model]))
    .digest('hex')
    .slice(0, 16)}`
