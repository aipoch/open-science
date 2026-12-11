import { scanSpecialistArchive } from '@aipoch/specialists/node'
import { CONNECTOR_TEMPLATE_MAX_BYTES } from '../../shared/settings-runtime'
import { CONNECTOR_TEMPLATE_ZIP_MAX_BYTES } from '../../shared/package-resource-input'

export function readPackageConnectorTemplate(
  fileName: string,
  bytes: Buffer
): { fileName: string; contents: string } {
  if (!/\.zip$/i.test(fileName)) {
    if (bytes.length > CONNECTOR_TEMPLATE_MAX_BYTES)
      throw new Error('Connector template is too large.')
    return { fileName, contents: bytes.toString('utf8') }
  }
  const archive = scanSpecialistArchive(bytes, {
    compressedBytes: CONNECTOR_TEMPLATE_ZIP_MAX_BYTES,
    fileCount: 1,
    fileBytes: CONNECTOR_TEMPLATE_MAX_BYTES,
    uncompressedBytes: CONNECTOR_TEMPLATE_MAX_BYTES,
    pathDepth: 1,
    compressionRatio: 1000
  })
  const problem = archive.diagnostics.find((entry) => entry.severity === 'error')
  if (problem) throw new Error(problem.message)
  const files = Object.entries(archive.files ?? {})
  if (files.length !== 1 || !/^[^/\\:\0]+\.json$/i.test(files[0][0]))
    throw new Error('A Connector archive must contain one root-level JSON template.')
  if (files[0][1].byteLength > CONNECTOR_TEMPLATE_MAX_BYTES)
    throw new Error('Connector template is too large.')
  return { fileName: files[0][0], contents: Buffer.from(files[0][1]).toString('utf8') }
}
