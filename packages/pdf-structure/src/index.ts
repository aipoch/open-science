import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createEngineAt } from './engine.js'
import type { PdfStructureEngine, PdfStructureEngineOptions } from './types.js'

const resources = fileURLToPath(new URL('../resources/', import.meta.url))

export const createPdfStructureEngine = (options: PdfStructureEngineOptions): PdfStructureEngine =>
  createEngineAt(resources, options)

/**
 * Inspects, and optionally removes, the extractor scratch under a job directory's `extractor/`.
 * Only paths the extractor produces are owned; any other entry rejects and stays in place. Removal
 * stops at the first unexpected entry, so validate with `remove = false` first when the whole
 * directory must stay intact. A missing scratch directory counts as zero bytes. Resolves to bytes.
 */
export const inspectPdfStructureJobScratch = async (
  jobDirectory: string,
  remove: boolean
): Promise<number> => {
  const scratch = (await import(pathToFileURL(join(resources, 'scratch.mjs')).href)) as {
    inspectScratch(root: string, remove?: boolean): Promise<number>
  }
  return scratch.inspectScratch(join(jobDirectory, 'extractor'), remove)
}
export { readWorkerResult } from './worker-result.js'
export { isPdfStructureResourceLimitError, PDF_STRUCTURE_RESOURCE_LIMIT_CODE } from './errors.js'
export type { PdfStructureResourceLimitError } from './errors.js'
export type {
  PdfStructureEngine,
  PdfStructureEngineOptions,
  PdfStructureOcr,
  PdfStructureProcessRuntime
} from './types.js'

export { createPdfStructureNodeRuntime } from './node-runtime.js'
