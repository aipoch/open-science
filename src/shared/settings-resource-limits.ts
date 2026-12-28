export const SETTINGS_RESOURCE_LIMITS = Object.freeze({
  credentialBytes: 16 * 1024,
  documentBytes: 128 * 1024 * 1024
})

export const CONNECTOR_RESOURCE_LIMITS = Object.freeze({
  customServers: 64,
  nameCharacters: 64,
  displayNameCharacters: 128,
  descriptionCharacters: 2_000,
  commandCharacters: 1_024,
  urlCharacters: 2_048,
  arguments: 128,
  argumentCharacters: 2_048,
  oauthScopes: 32,
  oauthScopeCharacters: 128,
  secretEntries: 64,
  secretNameCharacters: 128,
  secretValueBytes: SETTINGS_RESOURCE_LIMITS.credentialBytes,
  secretRecordBytes: 256 * 1024,
  credentialIdCharacters: 128,
  credentialBindingRecordBytes: 16 * 1024
})
