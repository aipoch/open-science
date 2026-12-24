import { z } from 'zod'
import { defineApplicationCommandContract } from './application-command-contract'
import {
  packageAttachmentIndexSchema,
  packageAttachmentPreviewPath,
  packageAttachmentReadSchema
} from './package-attachment'
import { teamCaseIdSchema } from './team-cases'
import { useCaseSourceSchema } from './use-cases'

const requestId = z.uuid()
const digest = packageAttachmentReadSchema.shape.expectedSha256.unwrap()
const identity = z.strictObject({ requestId })
const openRequest = identity.extend({
  source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('official'), slug: useCaseSourceSchema.shape.useCase }),
    z.strictObject({ kind: z.literal('team'), caseId: teamCaseIdSchema })
  ])
})
const fileRequest = identity.extend({
  attachmentId: packageAttachmentReadSchema.shape.attachmentId,
  expectedSha256: digest
})
const readRequest = fileRequest.extend({
  relativePath: packageAttachmentReadSchema.shape.relativePath,
  offset: packageAttachmentReadSchema.shape.offset,
  maxBytes: packageAttachmentReadSchema.shape.maxBytes,
  encoding: packageAttachmentReadSchema.shape.encoding
})
const openResult = z.strictObject({
  hasIntroductionDirectory: z.boolean().optional(),
  index: packageAttachmentIndexSchema.nullable()
})
const readResult = z.strictObject({
  content: z.string(),
  encoding: z.enum(['utf8', 'base64']),
  size: z.number().int().nonnegative(),
  truncated: z.boolean(),
  offset: z.number().int().nonnegative().optional(),
  nextOffset: z.number().int().nonnegative().optional()
})
const progress = z.strictObject({
  completedBytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().positive()
})
export const caseAttachmentCommandContracts = {
  open: defineApplicationCommandContract(z.tuple([openRequest]), openResult),
  read: defineApplicationCommandContract(z.tuple([readRequest]), readResult),
  close: defineApplicationCommandContract(z.tuple([identity]), z.void()),
  progress: defineApplicationCommandContract(z.tuple([identity]), progress.nullable())
}

export type CaseAttachmentIdentity = z.infer<typeof identity>
export type CaseAttachmentOpenRequest = z.infer<typeof openRequest>
export type CaseAttachmentReadRequest = z.infer<typeof readRequest>
export type CaseAttachmentProgress = z.infer<typeof progress>
export type CaseAttachmentApi = {
  open(request: CaseAttachmentOpenRequest): Promise<z.infer<typeof openResult>>
  read(request: CaseAttachmentReadRequest): Promise<z.infer<typeof readResult>>
  close(request: CaseAttachmentIdentity): Promise<void>
  progress(request: CaseAttachmentIdentity): Promise<CaseAttachmentProgress | null>
}

export const caseAttachmentPreviewPath = (requestId: string, id: string, sha256: string): string =>
  `${requestId}/${packageAttachmentPreviewPath(id, sha256)}`
export function parseCaseAttachmentPreviewPath(path: string): z.infer<typeof fileRequest> {
  const match = typeof path === 'string' ? /^([^/]+)\/([^/:]+):([^/:]+)$/.exec(path) : undefined
  return fileRequest.parse({
    requestId: match?.[1],
    attachmentId: match?.[2],
    expectedSha256: match?.[3]
  })
}
