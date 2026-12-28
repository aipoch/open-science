import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import type { ManagedFileReadLease } from '../managed-file-versions/read-port'
import { createLinearConversationGraph } from '../../shared/conversation-graph'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { researchVideoGenerationBlock, researchVideoSessionSource } from './session-source'
import { stageSceneVideoSource } from './scene-source'
import { stageResearchVideoSessionImages } from './session-images'
const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((p) => rm(p, { recursive: true, force: true })))
})
async function fixture(): Promise<{
  root: string
  session: PersistedChatSession
  source: ReturnType<typeof researchVideoSessionSource>
}> {
  const root = await mkdtemp(join(tmpdir(), 'research-images-'))
  roots.push(root)
  await mkdir(join(root, 'artifacts', 'p', 's'), { recursive: true })
  const artifacts = await Promise.all(
    ['v1', 'v2', 'other-branch'].map(async (id) => {
      const path = join(root, 'artifacts', 'p', 's', id)
      await writeFile(path, id)
      return { id, kind: 'managed-file' as const, name: 'plot.png', path }
    })
  )
  const session = {
    id: 's',
    projectId: 'p',
    title: 'Study',
    artifacts,
    messages: ['v1', 'v2'].map((id) => ({
      id,
      role: 'agent',
      content: '![Observed plot](plot.png)',
      artifactIds: [id]
    }))
  } as unknown as PersistedChatSession
  return {
    root,
    session,
    source: researchVideoSessionSource(session, { projectId: 'p', sessionId: 's' })
  }
}
it('pins same-name images to the Version owned by each message without mutating history', async () => {
  const { root, session, source } = await fixture()
  const original = structuredClone(source)
  const staged = await stageResearchVideoSessionImages(
    source,
    session,
    root,
    join(root, 'files'),
    new AbortController().signal
  )
  const paths = staged.messages.map((m) => /\]\(([^)]+)\)/.exec(m.md)![1])
  expect(paths[0]).not.toBe(paths[1])
  expect(await readFile(join(root, paths[0]), 'utf8')).toBe('v1')
  expect(await readFile(join(root, paths[1]), 'utf8')).toBe('v2')
  expect(source).toEqual(original)
})
it('keeps the literal alt text of non-image targets alongside managed images', async () => {
  const { root, session, source } = await fixture()
  const md = 'Before ![Cost $&](/dev/null)![](notes.txt) ![Plot](plot.png) after.'
  source.messages[0].md = md
  const staged = await stageResearchVideoSessionImages(
    source,
    session,
    root,
    join(root, 'files'),
    new AbortController().signal
  )
  expect(staged.messages[0].md).toMatch(
    /^Before Cost \$& !\[Plot\]\(files\/[a-f0-9]{64}\.png\) after\.$/
  )
  expect(source.messages[0].md).toBe(md)
})
it('does not select images from another branch or trust a cross-Project file path', async () => {
  const { root, session, source } = await fixture()
  source.messages[0].artifactIds = []
  await expect(
    stageResearchVideoSessionImages(
      source,
      session,
      root,
      join(root, 'files'),
      new AbortController().signal
    )
  ).rejects.toThrow('available managed Artifact')
  source.messages[0].artifactIds = ['v1']
  await writeFile(join(root, 'outside.png'), 'private')
  session.artifacts![0].path = join(root, 'outside.png')
  await expect(
    stageResearchVideoSessionImages(
      source,
      session,
      root,
      join(root, 'files'),
      new AbortController().signal
    )
  ).rejects.toThrow('Invalid source path')
})
it('fails before publishing a changed immutable image', async () => {
  const { root, session, source } = await fixture()
  session.artifacts![0].sha256 = '0'.repeat(64)
  await expect(
    stageResearchVideoSessionImages(
      source,
      session,
      root,
      join(root, 'files'),
      new AbortController().signal
    )
  ).rejects.toThrow('content changed')
})

it('stages only linked replay images and records missing bytes without substituting another version', async () => {
  const { root, session } = await fixture()
  const source = researchVideoSessionSource(session, {
    projectId: 'p',
    sessionId: 's',
    mode: 'operation-replay'
  })
  const signal = new AbortController().signal
  await rm(session.artifacts![1].path)
  const staged = await stageResearchVideoSessionImages(
    source,
    session,
    root,
    join(root, 'files'),
    signal
  )
  const results = staged.replay!.events.filter((e) => e.kind === 'result')
  expect(results[0].image).toMatch(/^[a-f0-9]{64}\.png$/)
  expect(await readFile(join(root, 'files', results[0].image!), 'utf8')).toBe('v1')
  expect(results[1].image).toBeUndefined()
  expect(staged.replay!.omissions).toEqual(['Image unavailable: plot.png'])
  expect(source.replay!.events.every((e) => !e.image)).toBe(true)
  session.artifacts![0].sha256 = '0'.repeat(64)
  await expect(
    stageResearchVideoSessionImages(source, session, root, undefined, signal)
  ).rejects.toThrow('content changed')
  session.artifacts![0].path = join(root, 'outside.png')
  await expect(
    stageResearchVideoSessionImages(source, session, root, undefined, signal)
  ).rejects.toThrow('Invalid source path')
})

it('freezes linked result text with checksum validation and leaves unlinked files out', async () => {
  const { root, session } = await fixture()
  const { operationReplaySource } = await import('./replay-source')
  session.artifacts![0].name = 'summary.csv'
  await writeFile(session.artifacts![0].path, 'Name,Value\nNVDA,42')
  session.messages[0].artifactIds = ['v1']
  session.messages = [session.messages[0]]
  const source = operationReplaySource(session, {
    projectId: 'p',
    sessionId: 's',
    mode: 'operation-replay'
  })
  const staged = await stageResearchVideoSessionImages(
    source,
    session,
    root,
    undefined,
    new AbortController().signal
  )
  expect(staged.replay!.events.find((e) => e.kind === 'result')?.previewText).toBe(
    'Name,Value\nNVDA,42'
  )
  expect(source.replay!.events.some((e) => e.previewText)).toBe(false)
  session.artifacts![0].sha256 = 'changed'
  await expect(
    stageResearchVideoSessionImages(source, session, root, undefined, new AbortController().signal)
  ).rejects.toThrow('content changed')
})

it('freezes the exact CSV Version attached to a source message, with a portable path', async () => {
  const { root, session } = await fixture()
  const request = { projectId: session.projectId, sessionId: session.id }
  const reply = session.messages[1]
  reply.status = 'complete'
  session.messages = [{ ...session.messages[0], role: 'user', content: '', artifactIds: [] }]
  const bytes = Buffer.from('Group,Value\ncontrol,4\n')
  const checksum = createHash('sha256').update(bytes).digest('hex')
  session.messages[0].uploads = [
    {
      id: 'upload',
      versionId: 'csv-version',
      sessionId: session.id,
      name: 'control.csv',
      originalName: 'control.csv',
      size: bytes.length,
      sha256: checksum
    }
  ]
  expect(researchVideoGenerationBlock(session, request)).toBe('awaiting-reply')
  expect(researchVideoGenerationBlock(session, { ...request, mode: 'scene-video' })).toBe('empty')
  session.messages.push(reply)
  expect(researchVideoGenerationBlock(session, request)).toBeUndefined()
  const source = researchVideoSessionSource(session, request)
  expect(source.messages[0].md).toBe('')
  const close = vi.fn(async () => {})
  const openVersion = vi.fn(
    async () =>
      ({
        logicalFile: { sessionId: session.id },
        size: bytes.length,
        version: { checksum },
        readRange: async () => bytes,
        verifyUnchanged: async () => {},
        close
      }) as unknown as ManagedFileReadLease
  )
  const destination = join(root, 'files')
  const frozen = await stageResearchVideoSessionImages(
    source,
    session,
    root,
    destination,
    new AbortController().signal,
    [],
    { openVersion }
  )
  const attachment = frozen.messages[0].csvAttachments?.[0]
  expect(attachment).toMatchObject({
    name: 'control.csv',
    file: expect.stringMatching(/^[a-f0-9]{64}\.csv$/)
  })
  expect(await readFile(join(destination, attachment!.file!))).toEqual(bytes)
  expect(openVersion).toHaveBeenCalledWith(
    { source: 'upload', projectId: 'p', fileId: 'upload' },
    'csv-version'
  )
  expect(close).toHaveBeenCalledOnce()
  expect(source.messages[0].csvAttachments).toBeUndefined()
})

it('reuses only a linked playable scene and ignores Session packages', async () => {
  const { root, session, source } = await fixture()
  const [archive, unrelated, otherBranch] = session.artifacts!
  archive.name = 'input.science'
  unrelated.name = otherBranch.name = 'scene.html'
  const html =
    '<meta name="open-science-film" content="scene-v1" data-layers="reveal"><canvas></canvas>'
  await writeFile(unrelated.path, '<canvas></canvas><script>function draw(t, pose) {}</script>')
  await writeFile(otherBranch.path, html)
  const signal = new AbortController().signal
  expect(
    (await stageSceneVideoSource(source, session, root, undefined, signal)).scene
  ).toBeUndefined()
  await writeFile(unrelated.path, html)
  const staged = await stageSceneVideoSource(source, session, root, root, signal)
  expect(staged.scene).toMatchObject({ artifactId: unrelated.id, layers: ['reveal'] })
  expect(await readFile(join(root, 'scene.html'), 'utf8')).toBe(html)
})

it.each([
  '',
  'lift invalid!',
  'a'.repeat(65),
  Array.from({ length: 33 }, (_, i) => 'layer' + i).join(' ')
])(
  'skips invalid layer declarations and falls back to a linked camera-only scene',
  async (value) => {
    const { root, session, source } = await fixture()
    const [older, newer] = session.artifacts!
    older.name = newer.name = 'scene.html'
    await writeFile(
      newer.path,
      `<meta name="open-science-film" content="scene-v1" data-layers="${value}">`
    )
    const signal = new AbortController().signal
    expect(
      (await stageSceneVideoSource(source, session, root, undefined, signal)).scene
    ).toBeUndefined()
    const html = '<meta name="open-science-film" content="scene-v1">'
    await writeFile(older.path, html)
    const staged = await stageSceneVideoSource(source, session, root, root, signal)
    expect(staged.scene).toMatchObject({ artifactId: older.id, layers: [] })
    expect(await readFile(join(root, 'scene.html'), 'utf8')).toBe(html)
  }
)

it('uses the catalog head of the most recent scene lineage on the selected branch', async () => {
  const { root, session, source } = await fixture()
  const [older, recent] = session.artifacts!
  older.artifactId = 'older'
  recent.artifactId = 'recent'
  older.name = recent.name = 'scene.html'
  const html = '<meta name="open-science-film" content="scene-v1">'
  const rows = [older, recent].map((artifact) => ({
    id: artifact.artifactId!,
    versionId: artifact.id + '-current',
    versionNumber: 4,
    name: artifact.name!,
    storageKey: 'artifacts/p/s/' + artifact.id + '-current',
    source: 'artifact' as const,
    size: html.length
  }))
  for (const row of rows) await writeFile(join(root, row.storageKey), html + row.id)
  const result = await stageSceneVideoSource(
    source,
    session,
    root,
    root,
    new AbortController().signal,
    async () => rows
  )
  expect(result.scene).toMatchObject({ artifactId: recent.id + '-current', versionNumber: 4 })
  expect(await readFile(join(root, 'scene.html'), 'utf8')).toBe(html + 'recent')
})

it.each(['flat', 'branched'])(
  'stages an upload-only scene message in a %s session',
  async (kind) => {
    const { root, session } = await fixture()
    const html = '<meta name="open-science-film" content="scene-v1"><canvas></canvas>'
    const upload = {
      id: 'lab',
      versionId: 'lab-v1',
      versionNumber: 1,
      name: 'lab.html',
      originalName: 'lab.html',
      size: Buffer.byteLength(html),
      sessionId: session.id
    }
    const message = {
      ...session.messages[0],
      role: 'user' as const,
      content: '',
      uploads: [upload],
      artifactIds: []
    }
    session.messages = [
      message,
      { ...session.messages[1], content: 'The lab is ready.', status: 'complete' }
    ]
    if (kind === 'branched') {
      session.conversationGraph = createLinearConversationGraph({
        sessionId: session.id,
        messages: session.messages,
        createdAt: 0,
        updatedAt: 0
      })
      session.messages = []
    }
    const storageKey = 'uploads/p/s/lab.html'
    await mkdir(join(root, 'uploads/p/s'), { recursive: true })
    await writeFile(join(root, storageKey), html)
    const source = researchVideoSessionSource(session, {
      projectId: 'p',
      sessionId: 's',
      mode: 'scene-video'
    })
    const file = { ...upload, source: 'upload' as const, storageKey, messageId: null }
    const result = await stageSceneVideoSource(
      source,
      session,
      root,
      root,
      new AbortController().signal,
      async (_session, refs) => {
        expect(refs).toContainEqual({ source: 'upload', id: 'lab', versionId: 'lab-v1' })
        return [{ ...file, versionId: 'off-branch' }, file]
      }
    )
    expect(result.scene).toMatchObject({ artifactId: upload.versionId, filename: upload.name })
    expect(await readFile(join(root, 'scene.html'), 'utf8')).toBe(html)
  }
)

it('recognizes an older interactive exhibit without a film declaration and validates any declared layers', async () => {
  const { root, session, source } = await fixture()
  const artifact = session.artifacts![1]
  artifact.name = 'lab.html'
  const native = `<script>
const stations = []
PANELS.ice = {}
renderer.render(scene, camera)
window.__lab.ready = true;
</script>`
  const stage = (): Promise<typeof source> =>
    stageSceneVideoSource(source, session, root, undefined, new AbortController().signal)
  await writeFile(artifact.path, native)
  expect((await stage()).scene).toMatchObject({
    artifactId: artifact.id,
    exhibits: ['ice'],
    layers: []
  })
  await writeFile(
    artifact.path,
    '<meta name="open-science-film" content="scene-v1" data-layers="bad!">' + native
  )
  expect((await stage()).scene).toBeUndefined()
})

it.each(['linear', 'fork', 'branched'])(
  'stages a verified manual edit only for an unambiguous %s history',
  async (kind) => {
    const { root, session } = await fixture()
    const linked = session.artifacts![1]
    Object.assign(linked, { name: 'observatory.html', artifactId: 'scene', versionId: 'pin' })
    session.conversationGraph = createLinearConversationGraph({
      sessionId: session.id,
      messages: session.messages,
      createdAt: 0,
      updatedAt: 0
    })
    if (kind === 'fork') session.forkHeadMessageId = 'v1'
    if (kind === 'branched') {
      const main = session.conversationGraph.branches[0]
      session.conversationGraph.branches.push({ ...main, id: 'sibling' })
    }
    const source = researchVideoSessionSource(session, {
      projectId: 'p',
      sessionId: 's',
      mode: 'scene-video'
    })
    const row = {
      id: 'scene',
      source: 'artifact' as const,
      name: linked.name!,
      storageKey: 'artifacts/p/s/v2',
      size: 50
    }
    await writeFile(linked.path, '<meta name="open-science-film" content="scene-v1">')
    const result = await stageSceneVideoSource(
      source,
      session,
      root,
      undefined,
      new AbortController().signal,
      async (_session, refs) => {
        expect(!!refs.find((ref) => ref.id === 'scene')?.followSceneEdits).toBe(kind === 'linear')
        return [
          { ...row, versionId: 'unrelated', editedFromVersionId: 'other-pin' },
          { ...row, versionId: 'edit', editedFromVersionId: 'pin' },
          { ...row, versionId: 'pin' }
        ]
      }
    )
    expect(result.scene?.artifactId).toBe(kind === 'linear' ? 'edit' : 'pin')
  }
)
