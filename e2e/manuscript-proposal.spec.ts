import { expect } from '@playwright/test'
import type { Page, Locator } from 'playwright'
import type { ManuscriptProposal } from '../src/shared/manuscript-proposal'
import { test, type ElectronApp } from './fixtures/electron-app'
import { createProject, openRecentSession, sendPrompt } from './certification/helpers'

const FILE_NAME = 'publication-policy.md'
const BASE_CONTENT = '# Publication report\n\nOriginal result.\n'
const PROPOSED_CONTENT = '# Publication report\n\nAgent-corrected result.\n'
const PROPOSAL_ID = 'proposal-electron-1'
const SUMMARY = 'Replace the provisional result with the reviewed manuscript text.'
const PROMPT_PREFIX = 'Create a provenance artifact.'

type Identity = { projectId: string; sessionId: string; artifactId: string; versionId: string }

const seedProposal = async (app: ElectronApp): Promise<{ page: Page; identity: Identity }> => {
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  const projectId = await createProject(page, 'Manuscript proposal review')
  await sendPrompt(
    page,
    `${PROMPT_PREFIX} Markdown publication policy Without execution evidence`,
    'Artifact provenance verified for session',
    90_000
  )
  const receipt = await page.getByText(/^Artifact provenance verified for session /).innerText()
  const match = receipt.match(/session ([^,]+), artifact ([^,]+), version ([^.]+)\./)
  if (!match) throw new Error(`Invalid artifact receipt: ${receipt}`)
  const [, sessionId, artifactId, versionId] = match
  const identity = { projectId, sessionId, artifactId, versionId }
  const session = await page.evaluate(
    async ({ projectId, sessionId }) => window.api.sessions.loadOne({ projectId, sessionId }),
    identity
  )
  const message = session?.messages.find((m) => m.role === 'agent' && m.content.includes(receipt))
  const artifact = session?.artifacts?.find(
    (a) => a.artifactId === artifactId && a.versionId === versionId
  )
  if (!session || !message || !artifact)
    throw new Error('Missing generated manuscript or its Agent message.')
  const proposal: ManuscriptProposal = {
    id: PROPOSAL_ID,
    target: {
      projectId,
      sessionId,
      source: 'artifact',
      fileId: artifactId,
      name: FILE_NAME,
      path: artifact.path
    },
    origin: { kind: 'agent', messageId: message.id },
    base: { content: BASE_CONTENT, versionId },
    proposedContent: PROPOSED_CONTENT,
    summary: SUMMARY,
    createdAt: Date.now()
  }
  // Change only the Agent message payload. Preserve the real graph and artifact bindings;
  // createSessionFile synchronizes a newer message into its existing canonical node.
  const restored = await app.restartWithSessionFixture({
    ...session,
    messages: session.messages.map((m) =>
      m.id === message.id ? { ...m, updatedAt: m.updatedAt + 1, manuscriptProposal: proposal } : m
    )
  })
  await openRecentSession(restored, PROMPT_PREFIX)
  return { page: restored, identity }
}

const openPreview = async (page: Page): Promise<Locator> => {
  const artifact = page.getByRole('button', {
    name: `Preview generated file ${FILE_NAME}`,
    exact: true
  })
  await expect(artifact).toBeVisible()
  // A cold Session may open in read-only paged history. Review edits in the full thread.
  const loadFull = page.getByRole('button', { name: 'Load full conversation', exact: true })
  if (await loadFull.isVisible()) {
    await loadFull.click()
    await expect(loadFull).toHaveCount(0)
  }
  await artifact.click()
  const preview = page.getByRole('tabpanel', { name: FILE_NAME })
  await expect(preview).toBeVisible()
  return preview
}

for (const decision of ['Accept', 'Reject'] as const) {
  test(`${decision} records one manuscript decision and preserves it across restart`, async ({
    app
  }) => {
    test.setTimeout(180_000)
    const { page, identity } = await seedProposal(app)
    const preview = await openPreview(page)
    const card = preview.locator('[data-manuscript-proposal]')
    await expect(card).toContainText(SUMMARY)
    await card.getByRole('button', { name: decision, exact: true }).click()
    await expect(card).toBeHidden()

    const restarted = await app.restart()
    await openRecentSession(restarted, PROMPT_PREFIX)
    const reopened = await openPreview(restarted)
    await expect(reopened.locator('[data-manuscript-proposal]')).toHaveCount(0)
    const { session, inspect } = await restarted.evaluate(
      async ({ projectId, sessionId, artifactId }) => ({
        session: await window.api.sessions.loadOne({ projectId, sessionId }),
        inspect: await window.api.managedFileVersions.inspect({
          projectId,
          source: 'artifact',
          fileId: artifactId
        })
      }),
      identity
    )
    if (!inspect.ok) throw new Error(inspect.error.message)
    const { headVersionId, versions, text } = inspect.value
    if (decision === 'Accept') {
      expect(text).toBe(PROPOSED_CONTENT)
      expect(versions).toHaveLength(2)
      expect(inspect.value.headVersion).toMatchObject({ basedOnVersionId: identity.versionId })
      expect(session?.manuscriptProposalResolutions).toEqual([
        expect.objectContaining({
          proposalId: PROPOSAL_ID,
          outcome: 'accepted',
          versionId: headVersionId
        })
      ])
    } else {
      expect(text).toBe(BASE_CONTENT)
      expect(versions).toHaveLength(1)
      expect(headVersionId).toBe(identity.versionId)
      expect(session?.manuscriptProposalResolutions).toEqual([
        expect.objectContaining({ proposalId: PROPOSAL_ID, outcome: 'rejected' })
      ])
    }
  })
}
