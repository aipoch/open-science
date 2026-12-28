import { zipSync } from 'fflate'
import { skillArchiveFingerprints } from '@aipoch/skills/sources'
import type { SpecialistPackageService } from '@aipoch/specialists/node'
import type {
  PackageAttachmentResourceStatus,
  PackageResourceKind
} from '../../shared/package-attachment'
import type { ConnectorTemplateDefinition } from '../../shared/settings'
import { parseConnectorTemplate, templateJson } from '../settings/connector-template'
import type { SettingsService } from '../settings/service'
import { readPackageConnectorTemplate } from './package-connector-template'

type Items = PackageAttachmentResourceStatus['items']
type Settings = Pick<
  SettingsService,
  | 'listSkills'
  | 'buildSkillExport'
  | 'previewSkillArchive'
  | 'listConnectors'
  | 'buildCustomServerTemplateExport'
>

function comparableTemplate(definition: ConnectorTemplateDefinition): string {
  const { environment, headers, oauthClientSecret } = definition.requiredSecrets ?? {}
  return templateJson({
    ...definition,
    args: definition.args?.length ? definition.args : undefined,
    requiredSecrets:
      environment?.length || headers?.length || oauthClientSecret
        ? {
            environment: environment?.length ? [...environment].sort() : undefined,
            headers: headers?.length ? [...headers].sort() : undefined,
            oauthClientSecret
          }
        : undefined,
    oauth: definition.oauth && {
      ...definition.oauth,
      scopes: definition.oauth.scopes?.slice().sort()
    }
  })
}

export async function matchPackageResource(
  kind: PackageResourceKind,
  fileName: string,
  bytes: Buffer,
  settings: Settings,
  specialistPackages: () => Pick<SpecialistPackageService, 'attachmentImportStatus'>
): Promise<Items> {
  if (kind === 'specialist') return [await specialistPackages().attachmentImportStatus(bytes)]
  if (kind === 'skill') {
    const archive = /\.m(?:d|arkdown)$/i.test(fileName)
      ? Buffer.from(zipSync({ 'SKILL.md': bytes }, { level: 0 }))
      : bytes
    const { previews, skipped } = await settings.previewSkillArchive(archive)
    if (!previews.length || skipped.length) throw new Error('Incomplete Skill archive.')
    const items: Items = previews.map((item) => ({
      name: item.name,
      status: item.alreadyImported ? 'imported' : item.replaceableId ? 'different' : 'missing'
    }))
    if (items.every((item) => item.status === 'imported')) return items
    const catalog = await settings.listSkills()
    // Locally authored and edited Skills may have no matching import receipt.
    let fingerprints: ReturnType<typeof skillArchiveFingerprints> | undefined
    for (const [index, item] of items.entries()) {
      if (item.status === 'imported') continue
      for (const candidate of catalog.filter(
        (entry) => entry.available !== false && entry.name === item.name
      )) {
        item.status = 'different'
        if (candidate.source === 'featured') continue
        fingerprints ??= skillArchiveFingerprints(archive)
        const expected = fingerprints[index].sha256
        const local = await settings.buildSkillExport(candidate.id)
        if (
          skillArchiveFingerprints(Buffer.from(local.archiveBytes)).some(
            (entry) => entry.name === item.name && entry.sha256 === expected
          )
        ) {
          item.status = 'imported'
          break
        }
      }
    }
    return items
  }

  const parsed = parseConnectorTemplate(readPackageConnectorTemplate(fileName, bytes).contents)
  if (
    !parsed.ready ||
    !parsed.definition ||
    parsed.diagnostics.some((entry) => entry.severity === 'error')
  )
    throw new Error('Invalid Connector template.')
  const catalog = await settings.listConnectors()
  const items: Items = []
  for (const definition of parsed.definitions ?? [parsed.definition]) {
    const local = catalog.customServers.find((item) => item.name === definition.name)
    const name = definition.displayName
    if (!local) {
      items.push({
        name,
        status: catalog.connectors.some((item) => item.name === definition.name)
          ? 'different'
          : 'missing'
      })
      continue
    }
    const exported = await settings.buildCustomServerTemplateExport(local.id)
    const portable =
      parsed.sourceFormat === 'mcp-client' ? exported.mcpClientContents : exported.contents
    const localDefinition = portable && parseConnectorTemplate(portable).definition
    if (!localDefinition) throw new Error('Local Connector template unavailable.')
    const same = comparableTemplate(definition) === comparableTemplate(localDefinition)
    items.push({ name, status: same ? 'imported' : 'different' })
  }
  return items
}
