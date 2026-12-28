import { scanSpecialistArchive } from '@aipoch/specialists/node'
import { CONNECTOR_TEMPLATE_MAX_BYTES } from '../../shared/settings-runtime'
import { CONNECTOR_TEMPLATE_ZIP_MAX_BYTES } from '../../shared/package-resource-input'

export const CONNECTOR_ARCHIVE_LIMITS = {
  compressedBytes: CONNECTOR_TEMPLATE_ZIP_MAX_BYTES,
  fileCount: 1,
  fileBytes: CONNECTOR_TEMPLATE_MAX_BYTES,
  uncompressedBytes: CONNECTOR_TEMPLATE_MAX_BYTES,
  pathDepth: 1,
  compressionRatio: 1000
}

export function connectorArchiveEntry(entries: Record<string, Uint8Array>): string | undefined {
  const names = Object.keys(entries)
  return names.length === 1 && /^[^/\\:\0]+\.json$/i.test(names[0]) ? names[0] : undefined
}

export function readPackageConnectorTemplate(
  fileName: string,
  bytes: Buffer
): { fileName: string; contents: string } {
  if (!/\.zip$/i.test(fileName)) {
    if (bytes.length > CONNECTOR_TEMPLATE_MAX_BYTES)
      throw new Error('Connector template is too large.')
    return { fileName, contents: bytes.toString('utf8') }
  }
  const archive = scanSpecialistArchive(bytes, CONNECTOR_ARCHIVE_LIMITS)
  const problem = archive.diagnostics.find((entry) => entry.severity === 'error')
  if (problem) throw new Error(problem.message)
  const files = archive.files ?? {}
  const entry = connectorArchiveEntry(files)
  if (!entry) throw new Error('A Connector archive must contain one root-level JSON template.')
  return { fileName: entry, contents: Buffer.from(files[entry]).toString('utf8') }
}
