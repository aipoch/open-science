import type { ManagedFileVersionDescriptor, SaveTextEditResult } from './managed-file-versions'

const MAX_MANUSCRIPT_PROPOSAL_MARKDOWN_BYTES = 2 * 1024 * 1024
const MAX_MANUSCRIPT_PROPOSAL_SUMMARY_LENGTH = 2_000
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u

export type ManuscriptProposalTarget = Readonly<{
  projectId?: string
  sessionId: string
  source: 'local' | 'artifact' | 'upload'
  fileId?: string
  path: string
  name: string
}>

export type ManuscriptProposal = Readonly<{
  id: string
  target: ManuscriptProposalTarget
  origin: Readonly<{ kind: 'agent'; messageId: string; activityId?: string }>
  base: Readonly<{ content: string; versionId?: string }>
  proposedContent: string
  summary?: string
  createdAt: number
}>

export type ManuscriptProposalReviewRequest = Readonly<{
  projectId: string
  sessionId: string
  proposalId: string
}>

export type ManuscriptProposalResolvedOutcome = {
  kind: 'resolved'
  proposalId: string
  outcome: 'accepted' | 'rejected'
  versionId?: string
}

export type ManuscriptProposalAcceptOutcome =
  | ManuscriptProposalResolvedOutcome
  | { kind: 'saved'; proposalId: string; result: Exclude<SaveTextEditResult, { kind: 'conflict' }> }
  | { kind: 'missing'; proposalId: string }
  | {
      kind: 'stale'
      proposalId: string
      actualHead: ManagedFileVersionDescriptor
    }
  | { kind: 'invalid-target'; proposalId: string }

export type ManuscriptProposalRejectOutcome =
  | ManuscriptProposalResolvedOutcome
  | { kind: 'rejected'; proposalId: string }
  | { kind: 'missing'; proposalId: string }

const isIdentity = (value: unknown): value is string =>
  typeof value === 'string' && ID_PATTERN.test(value)

const isBoundedText = (value: unknown, maxLength: number): value is string =>
  typeof value === 'string' && value.length <= maxLength && !value.includes('\0')

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const hasOnly = (value: Record<string, unknown>, fields: readonly string[]): boolean =>
  Object.keys(value).every((field) => fields.includes(field))

export const sanitizeManuscriptProposal = (value: unknown): ManuscriptProposal | undefined => {
  if (
    !isRecord(value) ||
    !hasOnly(value, ['id', 'target', 'origin', 'base', 'proposedContent', 'summary', 'createdAt'])
  )
    return undefined
  if (
    !isIdentity(value.id) ||
    !isRecord(value.target) ||
    !isRecord(value.origin) ||
    !isRecord(value.base)
  )
    return undefined
  if (
    !hasOnly(value.target, ['projectId', 'sessionId', 'source', 'fileId', 'path', 'name']) ||
    !hasOnly(value.origin, ['kind', 'messageId', 'activityId']) ||
    !hasOnly(value.base, ['content', 'versionId'])
  )
    return undefined
  const target = value.target
  const origin = value.origin
  const base = value.base
  if (
    !isIdentity(target.sessionId) ||
    (target.projectId !== undefined && !isIdentity(target.projectId)) ||
    (target.fileId !== undefined && !isIdentity(target.fileId)) ||
    !['local', 'artifact', 'upload'].includes(target.source as string) ||
    !isBoundedText(target.path, 4_096) ||
    !target.path.trim() ||
    !isBoundedText(target.name, 255) ||
    !target.name.trim() ||
    origin.kind !== 'agent' ||
    !isIdentity(origin.messageId) ||
    (origin.activityId !== undefined && !isIdentity(origin.activityId)) ||
    !isBoundedText(base.content, MAX_MANUSCRIPT_PROPOSAL_MARKDOWN_BYTES) ||
    !isBoundedText(value.proposedContent, MAX_MANUSCRIPT_PROPOSAL_MARKDOWN_BYTES) ||
    base.content === value.proposedContent ||
    (base.versionId !== undefined && !isIdentity(base.versionId)) ||
    (value.summary !== undefined &&
      (!isBoundedText(value.summary, MAX_MANUSCRIPT_PROPOSAL_SUMMARY_LENGTH) ||
        !value.summary.trim())) ||
    typeof value.createdAt !== 'number' ||
    !Number.isFinite(value.createdAt) ||
    value.createdAt < 0
  )
    return undefined
  if (
    new TextEncoder().encode(base.content).byteLength > MAX_MANUSCRIPT_PROPOSAL_MARKDOWN_BYTES ||
    new TextEncoder().encode(value.proposedContent).byteLength >
      MAX_MANUSCRIPT_PROPOSAL_MARKDOWN_BYTES
  )
    return undefined
  return {
    id: value.id,
    target: {
      ...(target.projectId !== undefined ? { projectId: target.projectId } : {}),
      sessionId: target.sessionId,
      source: target.source as ManuscriptProposalTarget['source'],
      ...(target.fileId !== undefined ? { fileId: target.fileId } : {}),
      path: target.path,
      name: target.name
    },
    origin: {
      kind: 'agent',
      messageId: origin.messageId,
      ...(origin.activityId !== undefined ? { activityId: origin.activityId } : {})
    },
    base: {
      content: base.content,
      ...(base.versionId !== undefined ? { versionId: base.versionId } : {})
    },
    proposedContent: value.proposedContent,
    ...(value.summary !== undefined ? { summary: value.summary } : {}),
    createdAt: value.createdAt
  }
}

export { MAX_MANUSCRIPT_PROPOSAL_MARKDOWN_BYTES }
