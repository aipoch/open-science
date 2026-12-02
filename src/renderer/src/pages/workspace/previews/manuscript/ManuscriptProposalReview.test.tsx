// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { ManuscriptProposal } from './manuscript-proposal'
import { ManuscriptProposalReview } from './ManuscriptProposalReview'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@/components/streamdown/AgentMarkdown', () => ({
  AgentMarkdown: ({ content }: { content: string }) => <div data-agent-markdown="">{content}</div>
}))

vi.mock('@/components/diff-viewer', () => ({
  DiffViewer: ({ patch }: { patch: string }) => <pre data-testid="diff-viewer">{patch}</pre>
}))

const proposal: ManuscriptProposal = {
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
  summary: 'Improve the title',
  createdAt: 1
}

describe('ManuscriptProposalReview', () => {
  it('renders a read-only review and dismisses only the proposal', () => {
    const onDismiss = vi.fn()
    render(<ManuscriptProposalReview proposal={proposal} onDismiss={onDismiss} />)

    expect(screen.getByRole('region', { name: 'Review' })).toBeTruthy()
    expect(screen.getByText('Improve the title')).toBeTruthy()
    expect(screen.getByTestId('diff-viewer')).toBeTruthy()
    expect(document.querySelector('[contenteditable="true"]')).toBeNull()
    expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(onDismiss).toHaveBeenCalledWith('proposal-1')
  })

  it('switches to the proposed Markdown preview without changing the editor', () => {
    render(<ManuscriptProposalReview proposal={proposal} onDismiss={vi.fn()} />)

    fireEvent.click(screen.getAllByRole('button', { name: 'Preview' })[0])
    expect(document.querySelector('[data-agent-markdown]')?.textContent).toContain('# After')
    expect(screen.getAllByRole('button', { name: 'Accept' })[0]).toBeTruthy()
  })
})
