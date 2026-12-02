import { describe, expect, it } from 'vitest'

import { sanitizeManuscriptProposal } from './manuscript-proposal'

const valid = {
  id: 'proposal-1',
  target: {
    projectId: 'project-1',
    sessionId: 'session-1',
    source: 'artifact',
    fileId: 'file-1',
    path: 'artifact-version:project-1/session-1/file-1/version-1',
    name: 'Draft.md'
  },
  origin: { kind: 'agent', messageId: 'message-1' },
  base: { content: '# Before\n', versionId: 'version-1' },
  proposedContent: '# After\n',
  createdAt: 1
}

describe('manuscript proposal sanitizer', () => {
  it('accepts a valid Agent proposal and strips no required fields', () => {
    expect(sanitizeManuscriptProposal(valid)).toEqual(valid)
  })

  it.each([
    ['user origin', { ...valid, origin: { kind: 'user', messageId: 'message-1' } }],
    ['unknown field', { ...valid, extra: true }],
    ['NUL content', { ...valid, proposedContent: '# After\0' }],
    ['same content', { ...valid, proposedContent: valid.base.content }],
    ['invalid id', { ...valid, id: ' proposal' }],
    ['invalid date', { ...valid, createdAt: Number.NaN }]
  ])('rejects %s', (_label, input) => {
    expect(sanitizeManuscriptProposal(input)).toBeUndefined()
  })

  it('rejects content over the byte budget', () => {
    expect(
      sanitizeManuscriptProposal({ ...valid, proposedContent: '界'.repeat(700_000) })
    ).toBeUndefined()
  })

  it('keeps optional project/file/version metadata and summary', () => {
    const result = sanitizeManuscriptProposal({
      ...valid,
      summary: 'Improve the title',
      origin: { kind: 'agent', messageId: 'message-1', activityId: 'activity-1' }
    })
    expect(result).toMatchObject({
      summary: 'Improve the title',
      origin: { activityId: 'activity-1' }
    })
  })
})
