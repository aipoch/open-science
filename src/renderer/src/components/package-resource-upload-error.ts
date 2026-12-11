import type { TFunction } from 'i18next'
import { parseApplicationCommandError } from '../../../shared/application-command-contract'
import type {
  PackageResourceKind,
  PackageResourceProblem
} from '../../../shared/package-attachment'
import { formatPackageBytes } from '../../../shared/session-package'

export type ResourceUploadErrorCode = PackageResourceProblem['code'] | 'RESOURCE_CHECK_FAILED'
// Running older backends report these validation outcomes as plain text.
const legacyResourceErrors: ReadonlyArray<readonly [PackageResourceProblem['code'], string]> = [
  ['SKILL_NOT_FOUND', 'No Skills found in the bundle.'],
  ['SKILL_NOT_FOUND', 'no SKILL.md found'],
  ['SKILL_NAME_MISSING', 'SKILL.md needs a name in its YAML frontmatter.'],
  ['SKILL_NAME_MISSING', 'SKILL.md has no name'],
  ['ZIP_UNREADABLE', 'Not a valid ZIP archive.'],
  ['ZIP_UNREADABLE', 'The selected file is not a readable ZIP package.'],
  ['CONNECTOR_JSON_INVALID', 'The selected file is not valid JSON.']
]
export function packageResourceUploadError(
  t: TFunction,
  kind: PackageResourceKind,
  limit: number | undefined,
  code: ResourceUploadErrorCode,
  technicalInfo?: string
): { message: string; details: string } {
  const formatError = {
    skill: t(
      'This file does not meet the Skill format requirements. Choose another file and try again.'
    ),
    connector: t(
      'This file does not meet the Connector format requirements. Choose another file and try again.'
    ),
    specialist: t(
      'This file does not meet the Specialist format requirements. Choose another file and try again.'
    )
  }[kind]
  const messages: Partial<Record<ResourceUploadErrorCode, string>> = {
    SKILL_NOT_FOUND: t(
      'This ZIP does not contain a Skill. Choose a ZIP containing a SKILL.md file.'
    ),
    SKILL_NAME_MISSING: t('SKILL.md is missing a Skill name. Add a name or choose another file.'),
    ZIP_UNREADABLE: t('This ZIP could not be opened. Create it again or choose another ZIP.'),
    CONNECTOR_JSON_INVALID: t(
      'This file is not valid JSON. Correct it or choose another Connector configuration.'
    ),
    CONNECTOR_CONFIG_INVALID: t(
      'This JSON does not describe a usable Connector. Choose a Connector configuration and try again.'
    ),
    SPECIALIST_PACKAGE_INCOMPLETE: t(
      'This ZIP does not contain a complete Specialist package. Export it again from Specialists and retry.'
    ),
    RESOURCE_CHECK_FAILED: t('Could not check this file. Reopen the export dialog and try again.'),
    RESOURCE_TOO_LARGE: t('Choose a smaller file. The per-file limit is {{limit}}.', {
      limit: formatPackageBytes(limit ?? 0)
    })
  }
  return {
    message: messages[code] ?? formatError,
    details: technicalInfo ? `${code}\n${technicalInfo}` : code
  }
}

export function packageResourceCommandProblem(error: unknown): {
  code: ResourceUploadErrorCode
  technicalInfo: string
} {
  const command = parseApplicationCommandError(error)
  const message = command?.message ?? (error instanceof Error ? error.message : String(error))
  const code = legacyResourceErrors.find(([, reason]) => message.trim().endsWith(reason))?.[0]
  return {
    code: code ?? 'RESOURCE_CHECK_FAILED',
    technicalInfo: command ? `${command.code}: ${message}` : message
  }
}
