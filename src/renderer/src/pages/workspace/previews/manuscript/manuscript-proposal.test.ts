import { describe, expect, it } from 'vitest'

import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import type { ManagedFileVersionInspectResult } from '../../../../../../shared/managed-file-versions'
import {
  diffManuscriptProposal,
  matchesManuscriptProposal,
  sanitizeManuscriptProposal,
  type ManuscriptProposal
} from './manuscript-proposal'

const item: PreviewFileItem = {
  id: 'file-1',
  projectId: 'project-1',
  sessionId: 'session-1',
  type: 'file',
  source: 'artifact',
  fromThreadArtifact: true,
  managedFileId: 'file-1',
  artifactId: 'file-1',
  title: 'Draft.md',
  name: 'Draft.md',
  path: 'artifact-version:project-1/session-1/file-1/version-1',
  format: 'markdown'
}

const inspect: ManagedFileVersionInspectResult = {
  source: 'artifact',
  projectId: 'project-1',
  fileId: 'file-1',
  sessionId: 'session-1',
  displayName: 'Draft.md',
  headVersionId: 'version-1',
  selectedVersionId: 'version-1',
  versions: [],
  canEdit: true,
  canDiff: true,
  text: '# Source\n'
}

const proposal: ManuscriptProposal = {
  id: 'proposal-1',
  target: {
    projectId: 'project-1',
    sessionId: 'session-1',
    source: 'artifact',
    fileId: 'file-1',
    path: item.path,
    name: item.name
  },
  origin: { kind: 'agent', messageId: 'message-1' },
  base: { content: '# Source\n', versionId: 'version-1' },
  proposedContent: '# Proposed\n',
  summary: 'Improve the title',
  createdAt: Date.now()
}

describe('manuscript proposal model', () => {
  it('validates immutable non-empty proposals', () => {
    expect(sanitizeManuscriptProposal(proposal)).toEqual(proposal)
    expect(sanitizeManuscriptProposal({ ...proposal, id: ' ' })).toBeUndefined()
    expect(
      sanitizeManuscriptProposal({ ...proposal, proposedContent: proposal.base.content })
    ).toBeUndefined()
  })

  it('matches only the same visible file and version', () => {
    expect(matchesManuscriptProposal(proposal, item, inspect)).toBe(true)
    expect(
      matchesManuscriptProposal(
        { ...proposal, target: { ...proposal.target, name: 'Other.md' } },
        item,
        inspect
      )
    ).toBe(false)
    expect(
      matchesManuscriptProposal(
        { ...proposal, base: { ...proposal.base, versionId: 'version-0' } },
        item,
        inspect
      )
    ).toBe(false)
    expect(
      matchesManuscriptProposal(
        { ...proposal, base: { ...proposal.base, content: '# Stale\\n' } },
        item,
        inspect
      )
    ).toBe(false)
  })

  it('produces stable line-level additions, removals, and context', () => {
    expect(diffManuscriptProposal('one\ntwo\n', 'one\nthree\n')).toEqual([
      { kind: 'context', text: 'one\n' },
      { kind: 'removed', text: 'two\n' },
      { kind: 'added', text: 'three\n' }
    ])
  })

  it('preserves empty and Unicode content', () => {
    expect(diffManuscriptProposal('', '界\n')).toEqual([{ kind: 'added', text: '界\n' }])
    expect(diffManuscriptProposal('界\n', '')).toEqual([{ kind: 'removed', text: '界\n' }])
  })
})
