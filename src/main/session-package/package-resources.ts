import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { zipSync } from 'fflate'
import { readPackageConnectorTemplate } from './package-connector-template'
import { redactSensitiveText } from '@aipoch/diagnostics'
import { parseSkillDocument } from '@aipoch/skills/document'
import { InvalidSkillZipError } from '@aipoch/skills/sources'
import type { SpecialistPackageService } from '@aipoch/specialists/node'
import {
  PACKAGE_ATTACHMENT_LIMIT,
  isLocalPackageResourceId,
  packageResourceKey,
  type PackageAttachmentDraft,
  type PackageAttachmentIndex,
  type PackageAttachmentResourceStatus,
  type PackageResource,
  type PackageResourceCandidate,
  type PackageResourceKind,
  type PackageResourceProblem,
  type PackageResourceUpload
} from '../../shared/package-attachment'
import type { PersistedChatSession } from '../../shared/session-persistence'
import type { NotebookRunDocument } from '../../shared/notebook'
import { CONNECTOR_TEMPLATE_MAX_BYTES } from '../../shared/settings-runtime'
import { packageResourceInputLimit } from '../../shared/package-resource-input'
import { customConnectorSkillName } from '../../shared/custom-connector'
import type { SpecialistListItem } from '../../shared/specialist'
import { resolveCanonicalMcpToolIdentity } from '../agent-framework/app-mcp-names'
import { mcpClientJson, parseConnectorTemplate, templateJson } from '../settings/connector-template'
import type { SettingsService } from '../settings/service'
import { matchPackageResource } from './package-resource-status'
import { pendingPackageAttachment } from '../uploads/package-attachment-pending'
import type { PreparedPackageResource } from './package-attachment-store'

type Archive = NonNullable<PreparedPackageResource['archive']>
type CatalogResource = PackageResource & {
  aliases: string[]
  archive?: () => Promise<Archive | null>
}
type PreparedResourceFile = PackageResource & Archive
class PackageResourceValidationError extends Error {
  constructor(
    readonly code: PackageResourceProblem['code'],
    message: string
  ) {
    super(message)
  }
}

const resourceDiagnosticCodes: Partial<Record<string, PackageResourceProblem['code']>> = {
  'connector-template.invalid-json': 'CONNECTOR_JSON_INVALID',
  'package.archive-invalid': 'ZIP_UNREADABLE',
  'package.archive-layout-invalid': 'SPECIALIST_PACKAGE_INCOMPLETE',
  'package.required-file-missing': 'SPECIALIST_PACKAGE_INCOMPLETE'
}
const resourceFromCatalog = ({ kind, id, name }: CatalogResource): PackageResource => ({
  kind,
  id,
  name: (name.trim() || id).slice(0, 512)
})

export function legacySpecialistResources(index: PackageAttachmentIndex | null): PackageResource[] {
  return (index?.files ?? []).flatMap(({ resource, wholeSpecialistPackage }) =>
    resource?.kind === 'specialist' &&
    !wholeSpecialistPackage &&
    !isLocalPackageResourceId(resource.id)
      ? [resource]
      : []
  )
}

// Historical providers differ in what they retain. Match structured mentions, tool identities,
// and recorded delegate targets without inferring usage from which resources are enabled.
function sessionPackageResourceEvidence(
  session: Pick<
    PersistedChatSession,
    'messages' | 'activities' | 'conversationGraph' | 'runtimeContext'
  >
): Record<PackageResourceKind, Set<string>> {
  const resources = {
    skill: new Set<string>(),
    connector: new Set<string>(),
    specialist: new Set<string>()
  }
  for (const message of session.conversationGraph?.messages ?? session.messages) {
    if (message.role !== 'user' || message.status !== 'complete') continue
    if (message.attribution?.feature === 'reviewer') resources.specialist.add('reviewer')
    for (const part of message.parts ?? []) if (part.type === 'skill') resources.skill.add(part.id)
  }
  const activities = new Map(
    [...(session.activities ?? []), ...(session.conversationGraph?.activities ?? [])].map(
      (activity) => [activity.id, activity]
    )
  )
  for (const activity of activities.values()) {
    if (activity.status !== 'completed' || activity.toolDisposition) continue
    const skill = /^Loaded skill: ([^\r\n]+)$/.exec(activity.title)?.[1]
    if (skill) resources.skill.add(skill)
    resources.connector.add(activity.providerToolName ?? activity.title)
  }
  for (const { attempts } of session.runtimeContext?.delegatedWork?.records ?? []) {
    for (const { resolvedAgent, runtimeSegmentIds, status } of attempts) {
      if (
        resolvedAgent.kind === 'specialist' &&
        (runtimeSegmentIds.length || status === 'completed')
      )
        resources.specialist.add(resolvedAgent.profileId)
    }
  }
  return resources
}

export class SessionPackageResources {
  constructor(
    private readonly settings: Pick<
      SettingsService,
      | 'listSkills'
      | 'listConnectors'
      | 'buildSkillExport'
      | 'buildCustomServerTemplateExport'
      | 'previewSkillArchive'
    >,
    private readonly specialists: () => Promise<SpecialistListItem[]>,
    private readonly specialistPackages: () => Pick<
      SpecialistPackageService,
      'previewExport' | 'export' | 'validateAttachment' | 'attachmentImportStatus'
    >
  ) {}

  matchAttachment(
    kind: PackageResourceKind,
    fileName: string,
    bytes: Buffer
  ): Promise<PackageAttachmentResourceStatus['items']> {
    return matchPackageResource(kind, fileName, bytes, this.settings, this.specialistPackages)
  }

  private async catalog(): Promise<CatalogResource[]> {
    const [skills, connectors, specialists] = await Promise.all([
      this.settings.listSkills(),
      this.settings.listConnectors(),
      this.specialists()
    ])
    const exportableSkills = new Set(
      skills
        .filter((skill) => skill.available !== false && skill.source !== 'featured')
        .map((skill) => skill.id)
    )
    return [
      ...skills
        .filter((skill) => skill.available !== false)
        .map((skill): CatalogResource => ({
          kind: 'skill',
          id: skill.id,
          name: skill.displayName || skill.name,
          aliases: [skill.name],
          archive:
            skill.source === 'featured'
              ? undefined
              : async () => {
                  const result = await this.settings.buildSkillExport(skill.id)
                  return { fileName: result.fileName, bytes: result.archiveBytes }
                }
        })),
      ...connectors.connectors.map((connector): CatalogResource => ({
        kind: 'connector',
        id: connector.id,
        name: connector.displayName,
        aliases: [connector.name]
      })),
      ...connectors.customServers.map((connector): CatalogResource => ({
        kind: 'connector',
        id: connector.id,
        name: connector.displayName,
        aliases: [connector.name],
        archive: async () => {
          const result = await this.settings.buildCustomServerTemplateExport(connector.id)
          if (!result.contents || !result.preview.suggestedFileName) return null
          return { fileName: result.preview.suggestedFileName, bytes: Buffer.from(result.contents) }
        }
      })),
      ...specialists.map((specialist): CatalogResource => ({
        kind: 'specialist',
        id: specialist.id,
        name:
          specialist.kind === 'reviewer' ? 'Reviewer' : specialist.displayName || specialist.name,
        aliases: [],
        archive:
          specialist.kind !== 'custom'
            ? undefined
            : async () => {
                const service = this.specialistPackages()
                const preview = await service.previewExport(specialist.id, [])
                if (!preview.canExport) return null
                const result = await service.export({
                  specialistId: specialist.id,
                  expectedRevision: preview.expectedRevision,
                  includedSkillIds: preview.skills
                    .filter((skill) => skill.selectable && exportableSkills.has(skill.id))
                    .map((skill) => skill.id)
                })
                return { fileName: result.fileName, bytes: result.archiveBytes }
              }
      }))
    ]
  }

  async list(
    session: PersistedChatSession,
    notebooks: readonly NotebookRunDocument[] = []
  ): Promise<PackageResourceCandidate[]> {
    const used = sessionPackageResourceEvidence(session)
    const notebookConnectors = new Set<string>()
    for (const { runs } of notebooks) {
      for (const { connectorAttempts } of runs) {
        for (const id of connectorAttempts ?? []) notebookConnectors.add(id)
      }
    }
    if (!notebookConnectors.size && !Object.values(used).some((ids) => ids.size)) return []
    const catalog = await this.catalog()
    const matches = new Map<string, CatalogResource>()
    for (const kind of ['skill', 'connector', 'specialist'] as const) {
      const candidates = catalog.filter((resource) => resource.kind === kind)
      const connectorNames =
        kind === 'connector' ? candidates.flatMap((resource) => resource.aliases) : []
      for (const evidence of used[kind]) {
        const identity =
          kind === 'connector'
            ? (evidence.includes('/')
                ? evidence
                : resolveCanonicalMcpToolIdentity(evidence, connectorNames)
              )?.split('/')[0]
            : evidence
        if (!identity) continue
        const exact = candidates.find((resource) => resource.id === identity)
        const aliases = candidates.filter((resource) => resource.aliases.includes(identity))
        const resource = exact ?? (aliases.length === 1 ? aliases[0] : undefined)
        if (resource) matches.set(packageResourceKey(resource), resource)
      }
      if (kind === 'connector') {
        for (const connector of candidates) {
          if (
            notebookConnectors.has(connector.id) ||
            connector.aliases.some((name) => used.skill.has(customConnectorSkillName(name)))
          )
            matches.set(packageResourceKey(connector), connector)
        }
      }
    }
    return [...matches.values()]
      .slice(0, 2 * PACKAGE_ATTACHMENT_LIMIT)
      .map((resource): PackageResourceCandidate => ({
        ...resourceFromCatalog(resource),
        ...(resource.archive
          ? { archiveFormat: resource.kind === 'connector' ? 'JSON' : 'ZIP' }
          : { referenceOnly: true })
      }))
  }

  async inspect(
    operationId: string,
    kind: PackageResourceKind,
    pendingId: string
  ): Promise<(PackageResourceUpload & { sha256: string }) | PackageResourceProblem> {
    let result
    try {
      result = await this.validateUpload(operationId, kind, pendingId)
    } catch (error) {
      if (
        error instanceof PackageResourceValidationError ||
        error instanceof InvalidSkillZipError
      ) {
        return {
          code: error instanceof InvalidSkillZipError ? 'ZIP_UNREADABLE' : error.code,
          technicalInfo: redactSensitiveText(error.message).slice(0, 2048)
        }
      }
      throw error
    }
    return {
      kind,
      pendingId,
      id: result.id,
      name: result.name,
      size: result.bytes.byteLength,
      sha256: createHash('sha256').update(result.bytes).digest('hex'),
      ...(result.contentSha256 ? { contentSha256: result.contentSha256 } : {}),
      fileName: result.fileName
    }
  }

  private async validateUpload(
    operationId: string,
    kind: PackageResourceKind,
    pendingId: string
  ): Promise<PreparedResourceFile> {
    const upload = await pendingPackageAttachment(operationId, pendingId)
    const extension = upload.originalName.toLowerCase().split('.').at(-1)
    const markdown = extension === 'md' || extension === 'markdown'
    const limit = packageResourceInputLimit(kind, upload.originalName)
    if (limit === undefined)
      throw new PackageResourceValidationError(
        'RESOURCE_TYPE_UNSUPPORTED',
        'This file format is not supported for this resource.'
      )
    if (upload.size > limit)
      throw new PackageResourceValidationError(
        'RESOURCE_TOO_LARGE',
        `Selected file size ${upload.size} bytes exceeds the ${limit}-byte limit.`
      )
    const bytes = await readFile(upload.path)
    if (
      bytes.byteLength !== upload.size ||
      createHash('sha256').update(bytes).digest('hex') !== upload.checksum
    )
      throw new Error('Pending package attachment changed.')
    const item = { kind, id: `local-${pendingId}`, fileName: upload.originalName, bytes }
    if (kind === 'connector') {
      let template
      try {
        template = readPackageConnectorTemplate(item.fileName, bytes)
      } catch (cause) {
        throw new PackageResourceValidationError('RESOURCE_FORMAT_INVALID', String(cause))
      }
      const preview = parseConnectorTemplate(template.contents)
      const diagnostic = preview.diagnostics.find((entry) => entry.severity === 'error')
      if (!preview.ready || !preview.definition || diagnostic)
        throw new PackageResourceValidationError(
          resourceDiagnosticCodes[diagnostic?.code ?? ''] ?? 'CONNECTOR_CONFIG_INVALID',
          diagnostic
            ? `${diagnostic.code}: ${diagnostic.message}`
            : 'Could not validate the configuration.'
        )
      const definitions = preview.definitions ?? [preview.definition]
      // Re-encode the validated model so original environment and header values never travel.
      let contents =
        preview.sourceFormat === 'mcp-client'
          ? JSON.stringify(
              {
                mcpServers: Object.assign(
                  {},
                  ...definitions.map((item) => JSON.parse(mcpClientJson(item)).mcpServers)
                )
              },
              null,
              2
            )
          : templateJson(preview.definition)
      if (Buffer.byteLength(contents) > CONNECTOR_TEMPLATE_MAX_BYTES) {
        contents = JSON.stringify(JSON.parse(contents))
        if (Buffer.byteLength(contents) > CONNECTOR_TEMPLATE_MAX_BYTES)
          throw new PackageResourceValidationError(
            'RESOURCE_TOO_LARGE',
            'The sanitized Connector template exceeds its size limit.'
          )
      }
      return {
        ...item,
        name: definitions
          .map((item) => item.displayName)
          .join(', ')
          .slice(0, 512),
        contentSha256: createHash('sha256').update(contents).digest('hex'),
        bytes:
          extension === 'zip'
            ? Buffer.from(
                zipSync(
                  { [template.fileName]: Buffer.from(contents) },
                  { level: 6, mtime: new Date(2000, 0, 1) }
                )
              )
            : Buffer.from(contents)
      }
    }
    if (kind === 'specialist') {
      const preview = await this.specialistPackages().validateAttachment(bytes)
      const diagnostic = preview.diagnostics.find((entry) => entry.severity === 'error')
      if (!preview.summary || diagnostic)
        throw new PackageResourceValidationError(
          resourceDiagnosticCodes[diagnostic?.code ?? ''] ?? 'RESOURCE_FORMAT_INVALID',
          diagnostic ? `${diagnostic.code}: ${diagnostic.message}` : 'Invalid Specialist package.'
        )
      return {
        ...item,
        name: preview.summary.name.slice(0, 512),
        contentSha256: preview.contentSha256
      }
    }
    if (markdown) {
      const skill = parseSkillDocument(bytes.toString('utf8'))
      if (!skill.name?.trim())
        throw new PackageResourceValidationError(
          'SKILL_NAME_MISSING',
          'SKILL.md needs a name in its YAML frontmatter.'
        )
      return { ...item, name: skill.name.trim().slice(0, 512) }
    }
    const { previews, skipped, contentSha256 } = await this.settings.previewSkillArchive(bytes)
    if (!previews.length || skipped.length) {
      const reason = skipped[0]?.reason
      const hasNoSkill = !previews.length && (!reason || reason === 'no SKILL.md found')
      const code =
        reason === 'SKILL.md has no name'
          ? 'SKILL_NAME_MISSING'
          : hasNoSkill
            ? 'SKILL_NOT_FOUND'
            : 'RESOURCE_FORMAT_INVALID'
      throw new PackageResourceValidationError(code, reason ?? 'No Skills found in the bundle.')
    }
    return {
      ...item,
      contentSha256,
      name: previews
        .map((skill) => skill.name)
        .join(', ')
        .slice(0, 512)
    }
  }

  async *prepare(
    operationId: string,
    resources: readonly PackageResource[],
    index: PackageAttachmentIndex | null,
    draft: PackageAttachmentDraft,
    signal: AbortSignal
  ): AsyncGenerator<PreparedPackageResource> {
    const excluded = new Set(draft.excludedResourceKeys)
    const deleted = new Set(draft.files.filter((file) => file.deleted).map((file) => file.id))
    const legacy = legacySpecialistResources(index)
    const legacyKeys = new Set(legacy.map(packageResourceKey))
    const known = new Set([
      ...(index?.resourceReferences ?? []).map(packageResourceKey),
      ...(index?.files ?? []).flatMap(({ resource, id }) =>
        resource && (deleted.has(id) || !legacyKeys.has(packageResourceKey(resource)))
          ? [packageResourceKey(resource)]
          : []
      )
    ])
    const selected = [
      ...new Map(
        [...legacy, ...resources].map((resource) => [packageResourceKey(resource), resource])
      )
    ].filter(([key]) => !known.has(key) && !excluded.has(key))
    const catalog = new Map(
      (selected.length ? await this.catalog() : []).map((item) => [packageResourceKey(item), item])
    )
    // Stream resource archives into the attachment transaction one at a time.
    for (const [key, { kind, id, name }] of selected) {
      const resource = { kind, id, name }
      signal.throwIfAborted()
      const entry = catalog.get(key)
      if (!entry)
        throw new Error(
          `Resource is no longer available: ${resource.name}. Uncheck it and try again.`
        )
      const archive = await entry.archive?.()
      signal.throwIfAborted()
      yield archive
        ? {
            ...resource,
            archive,
            ...(resource.kind === 'specialist' ? { wholeSpecialistPackage: true } : {})
          }
        : resource
    }
    for (const upload of draft.resourceUploads ?? []) {
      signal.throwIfAborted()
      if (known.has(packageResourceKey(upload))) continue
      const { fileName, bytes, contentSha256, ...resource } = await this.validateUpload(
        operationId,
        upload.kind,
        upload.pendingId
      )
      signal.throwIfAborted()
      yield { ...resource, archive: { fileName, bytes, contentSha256 } }
    }
  }
}
