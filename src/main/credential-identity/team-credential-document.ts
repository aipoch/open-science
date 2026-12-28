import { isRecord } from '../value-guards'

export const TEAM_CREDENTIALS_FILE = 'team-credentials.json'
export const teamCredentialDocumentMaxBytes = 1024 * 1024

export type TeamPreviousSelection = Readonly<{ providerId: string; model?: string }>

export type TeamCredentialDocument = Readonly<{
  version: 1
  serverUrl?: string
  installationId?: string
  previousSelection?: TeamPreviousSelection
  credentialRef?: string
  updatedAt: number
}>

export const decodeTeamCredentialDocument = (contents: string): TeamCredentialDocument => {
  const value: unknown = JSON.parse(contents)
  if (!isRecord(value) || value.version !== 1)
    throw new Error('team credential document is corrupt.')
  const previous = value.previousSelection
  return Object.freeze({
    version: 1,
    ...(typeof value.serverUrl === 'string' && value.serverUrl
      ? { serverUrl: value.serverUrl }
      : {}),
    ...(typeof value.installationId === 'string' && value.installationId
      ? { installationId: value.installationId }
      : {}),
    ...(isRecord(previous) && typeof previous.providerId === 'string' && previous.providerId
      ? {
          previousSelection: Object.freeze({
            providerId: previous.providerId,
            ...(typeof previous.model === 'string' && previous.model
              ? { model: previous.model }
              : {})
          })
        }
      : {}),
    ...(typeof value.credentialRef === 'string' && value.credentialRef
      ? { credentialRef: value.credentialRef }
      : {}),
    updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0
  })
}
