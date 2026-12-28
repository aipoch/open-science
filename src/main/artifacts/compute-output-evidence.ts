import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'

type ComputeOutputEvidenceExpectation = Readonly<{
  activityId: string
  producerRunId: string
  evidenceId: string
  resolveRelativePath: () => Promise<string | undefined>
  checksum: string
  sizeBytes: number
}>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const computeSourceRelativePath = async (
  root: string,
  path: string
): Promise<string | undefined> => {
  const sessionRoot = await realpath(root).catch(() => root)
  const sourcePath = await realpath(path).catch(() => undefined)
  const nested = sourcePath && relative(sessionRoot, sourcePath)
  if (!nested || nested === '..' || nested.startsWith(`..${sep}`) || isAbsolute(nested)) return
  return nested.split(sep).join('/')
}

const computeEvidenceOwnsSource = async (
  evidence: unknown,
  expected: ComputeOutputEvidenceExpectation
): Promise<boolean> => {
  if (
    !isRecord(evidence) ||
    evidence.schemaVersion !== 1 ||
    evidence.activityId !== expected.activityId ||
    evidence.activityKind !== 'compute-job' ||
    evidence.parentActivityId !== expected.producerRunId ||
    evidence.evidenceId !== expected.evidenceId ||
    !Array.isArray(evidence.relations)
  ) {
    return false
  }
  let relativePath: string | undefined
  for (const candidate of evidence.relations) {
    if (
      !isRecord(candidate) ||
      !isRecord(candidate.generation) ||
      candidate.relation !== 'harvested-output' ||
      candidate.pathPortability !== 'relative' ||
      candidate.authority !== 'explicit-transfer' ||
      candidate.generation.checksum !== expected.checksum ||
      candidate.generation.sizeBytes !== expected.sizeBytes ||
      candidate.relativePath !== candidate.generation.relativePath
    )
      continue

    relativePath ??= await expected.resolveRelativePath()
    if (!relativePath) return false
    if (candidate.relativePath === relativePath) return true
  }
  return false
}

export { computeEvidenceOwnsSource, computeSourceRelativePath }
