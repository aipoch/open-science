import { parseConnectorTemplate } from '../../../../shared/connector-template'
import type { PackageAttachmentResourceStatus } from '../../../../shared/package-attachment'
import { i18next } from '@/i18n'
import { useSettingsStore } from '@/stores/settings-store'
import { localizeConnectorError } from '../settings/connector-error-message'
import { AttachmentImportConflict } from './attachment-import-conflict'

export async function importAttachedConnectors(
  file: File,
  signal: AbortSignal,
  items: PackageAttachmentResourceStatus['items']
): Promise<void> {
  signal.throwIfAborted()
  const parsed = parseConnectorTemplate(await file.text())
  const definitions = parsed.definitions ?? (parsed.definition ? [parsed.definition] : [])
  const diagnostic = parsed.diagnostics.find((item) => item.severity === 'error')
  if (diagnostic) throw new Error(localizeConnectorError(diagnostic.message, i18next.t))
  // The status service emits one item per validated definition, in file order.
  if (
    !parsed.ready ||
    definitions.length !== items.length ||
    definitions.some((definition, index) => definition.displayName !== items[index].name)
  ) {
    throw new Error(i18next.t('Could not validate the configuration.'))
  }

  let differentVersion: AttachmentImportConflict | undefined
  let requiresCredentials: AttachmentImportConflict | undefined
  for (const [index, definition] of definitions.entries()) {
    signal.throwIfAborted()
    const { status } = items[index]
    if (status === 'imported') continue
    if (status === 'different') {
      differentVersion ??= new AttachmentImportConflict(
        `${definition.displayName} · ${i18next.t('Different version installed')}`,
        { resource: 'connectors', view: { kind: 'detail', id: definition.name } }
      )
      continue
    }
    const { requiredSecrets, oauth, transport } = definition
    if (
      oauth ||
      requiredSecrets?.environment?.length ||
      requiredSecrets?.headers?.length ||
      requiredSecrets?.oauthClientSecret
    ) {
      requiresCredentials ??= new AttachmentImportConflict(
        `${definition.displayName} · ${i18next.t('Select or create a Credential for each name.')}`,
        {
          resource: 'connectors',
          view: {
            kind: 'add',
            transport: transport === 'stdio' ? 'local' : 'remote',
            template: definition
          }
        }
      )
      continue
    }
    const { name, displayName, description, command, args, url } = definition
    try {
      await useSettingsStore.getState().addCustomServer({
        name,
        displayName,
        description,
        transport,
        ...(transport === 'stdio' ? { command, args } : { url })
      })
    } catch (error) {
      throw new Error(
        error instanceof Error
          ? localizeConnectorError(error.message, i18next.t)
          : i18next.t('Failed to save connector.'),
        { cause: error }
      )
    }
  }
  if (requiresCredentials) throw requiresCredentials
  if (differentVersion) throw differentVersion
}
