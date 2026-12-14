import { SKILL_IMPORT_LIMITS } from '@aipoch/skills/document'
import { SPECIALIST_PACKAGE_ARCHIVE_LIMITS } from '@aipoch/specialists'
import type { PackageResourceKind } from './package-attachment'
import { CONNECTOR_TEMPLATE_MAX_BYTES } from './settings-runtime'

// A single stored ZIP member can exceed the JSON byte limit by its headers and name.
export const CONNECTOR_TEMPLATE_ZIP_MAX_BYTES = CONNECTOR_TEMPLATE_MAX_BYTES + 2048

const inputLimits: Record<PackageResourceKind, Readonly<Record<string, number>>> = {
  skill: {
    '.md': SKILL_IMPORT_LIMITS.maxFileBytes,
    '.markdown': SKILL_IMPORT_LIMITS.maxFileBytes,
    '.skill': SKILL_IMPORT_LIMITS.maxBundleBytes,
    '.zip': SKILL_IMPORT_LIMITS.maxBundleBytes
  },
  connector: { '.json': CONNECTOR_TEMPLATE_MAX_BYTES, '.zip': CONNECTOR_TEMPLATE_ZIP_MAX_BYTES },
  specialist: { '.zip': SPECIALIST_PACKAGE_ARCHIVE_LIMITS.compressedBytes }
}

export const packageResourceAccept = (kind: PackageResourceKind): string =>
  Object.keys(inputLimits[kind]).join(',')

export function packageResourceInputLimit(
  kind: PackageResourceKind,
  fileName: string
): number | undefined {
  const extension = /\.[a-z]+$/i.exec(fileName)?.[0].toLowerCase()
  return extension ? inputLimits[kind][extension] : undefined
}
