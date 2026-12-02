import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import type { ManagedFileVersionInspectResult } from '../../../../../../shared/managed-file-versions'
import {
  sanitizeManuscriptProposal,
  type ManuscriptProposal
} from '../../../../../../shared/manuscript-proposal'
import { diffLines } from 'diff'

export { sanitizeManuscriptProposal }
export type {
  ManuscriptProposal,
  ManuscriptProposalTarget
} from '../../../../../../shared/manuscript-proposal'

export type ManuscriptProposalDiffLine = Readonly<{
  kind: 'context' | 'added' | 'removed'
  text: string
}>

export const matchesManuscriptProposalTarget = (
  proposal: ManuscriptProposal,
  item: PreviewFileItem
): boolean => {
  if (!sanitizeManuscriptProposal(proposal)) return false
  const targetSource = item.source ?? 'artifact'
  const targetFileId = item.managedFileId ?? item.artifactId
  return (
    proposal.target.sessionId === item.sessionId &&
    (proposal.target.projectId === undefined || proposal.target.projectId === item.projectId) &&
    proposal.target.source === targetSource &&
    (proposal.target.fileId === undefined || proposal.target.fileId === targetFileId) &&
    ((proposal.target.fileId && targetSource !== 'local') || proposal.target.path === item.path) &&
    proposal.target.name === item.name
  )
}

export const matchesManuscriptProposal = (
  proposal: ManuscriptProposal,
  item: PreviewFileItem,
  inspect?: ManagedFileVersionInspectResult
): boolean => {
  if (!matchesManuscriptProposalTarget(proposal, item)) return false
  if (proposal.base.versionId === undefined) return true
  return (
    inspect !== undefined &&
    inspect.selectedVersionId === proposal.base.versionId &&
    inspect.headVersionId === proposal.base.versionId &&
    inspect.text === proposal.base.content
  )
}

const splitLines = (value: string): string[] => value.match(/[^\n]*\n|[^\n]+$/gu) ?? []

export const diffManuscriptProposal = (
  base: string,
  proposed: string
): ManuscriptProposalDiffLine[] =>
  diffLines(base, proposed).flatMap((change) =>
    splitLines(change.value).map((text) => ({
      kind: change.added ? 'added' : change.removed ? 'removed' : 'context',
      text
    }))
  )
