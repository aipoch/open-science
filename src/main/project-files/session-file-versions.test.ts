import { it, expect } from 'vitest'
import { createProvenanceTestFixture, provenanceGraph } from '../artifacts/provenance-test-fixtures'
import { readSessionFileVersions } from './session-file-versions'
it('resolves the branch-pinned scene versions within their visible file lineages', async () => {
  const f = await createProvenanceTestFixture()
  try {
    const origin = { projectId: 'film-project', sessionId: 'film-session' }
    const session = { projectId: origin.projectId, id: origin.sessionId }
    const name = 'scene.html'
    await f.client.fileOriginSession.create({ data: origin })
    await f.client.artifactLineage.create({
      data: { ...origin, id: 'artifact', filename: name, normalizedFilename: name }
    })
    await f.client.uploadFile.create({
      data: { ...origin, id: 'upload', filename: name, originalFilename: name }
    })
    for (const versionNumber of [1, 2]) {
      const fields = {
        versionNumber,
        filename: name,
        checksum: String(versionNumber),
        sizeBytes: 10n
      }
      await f.client.artifactVersion.create({
        data: {
          ...fields,
          id: 'a' + versionNumber,
          artifactId: 'artifact',
          state: 'finalized',
          originKind: 'legacy',
          contentStorageKey: 'artifacts/' + versionNumber
        }
      })
      await f.client.uploadVersion.create({
        data: {
          ...fields,
          id: 'u' + versionNumber,
          uploadFileId: 'upload',
          originalFilename: name,
          state: 'ready',
          contentStorageKey: 'uploads/' + versionNumber
        }
      })
    }
    await f.client.artifactLineage.update({
      where: { id: 'artifact' },
      data: { currentVersionId: 'a2' }
    })
    await f.client.uploadFile.update({ where: { id: 'upload' }, data: { currentVersionId: 'u2' } })
    for (const n of [1, 2]) {
      const files = await readSessionFileVersions(f.client, session, [
        { source: 'artifact', id: 'artifact', versionId: 'a' + n },
        { source: 'upload', id: 'upload', versionId: 'u' + n }
      ])
      expect(files.map((f) => f.storageKey)).toEqual(['artifacts/' + n, 'uploads/' + n])
    }
  } finally {
    await f.dispose()
  }
})

it('follows a unique manual scene edit chain and stays pinned when the history is ambiguous', async () => {
  const f = await createProvenanceTestFixture()
  try {
    const origin = { projectId: 'p', sessionId: 's' }
    const session = { projectId: 'p', id: 's' }
    const filename = 'observatory.html'
    await f.client.fileOriginSession.create({ data: origin })
    await f.client.artifactLineage.create({
      data: { ...origin, id: 'scene', filename, normalizedFilename: filename }
    })
    for (const number of [1, 2, 3, 4]) {
      await f.client.artifactVersion.create({
        data: {
          artifactId: 'scene',
          id: 'v' + number,
          versionNumber: number,
          filename,
          originKind: number === 1 ? 'agent_generated' : 'user_edit',
          basedOnVersionId: number === 1 ? null : 'v' + (number - 1),
          managedVisibleAt: number === 1 ? new Date() : null,
          ...(number === 1
            ? {
                ...provenanceGraph,
                artifactRunId: 'run',
                messageId: 'scene-message',
                evidenceStorageKey: 'evidence',
                evidenceJson: '{}',
                evidenceChecksum: 'proof',
                evidenceSchemaVersion: 1
              }
            : { storageTag: 'edit-' + number, storedFilename: filename }),
          state: 'finalized',
          contentStorageKey: 'scene/' + number,
          sizeBytes: 10n,
          checksum: String(number)
        }
      })
    }
    await f.client.artifactLineage.update({
      where: { id: 'scene' },
      data: { currentVersionId: 'v4' }
    })
    const read = (followSceneEdits: boolean): ReturnType<typeof readSessionFileVersions> =>
      readSessionFileVersions(f.client, session, [
        { id: 'scene', source: 'artifact', versionId: 'v1', followSceneEdits }
      ])
    expect(await read(true)).toMatchObject([
      { versionId: 'v4', editedFromVersionId: 'v1', messageId: 'scene-message' }
    ])
    expect(await read(false)).toMatchObject([{ versionId: 'v1' }])
    for (const change of [
      { originKind: 'legacy', messageBranchId: 'sibling' },
      { basedOnVersionId: 'v4' }
    ]) {
      await f.client.artifactVersion.update({ where: { id: 'v3' }, data: change })
      expect(await read(true)).toMatchObject([{ versionId: 'v1' }])
      await f.client.artifactVersion.update({
        where: { id: 'v3' },
        data: {
          messageBranchId: null,
          originKind: 'user_edit',
          basedOnVersionId: 'v2'
        }
      })
    }
    await f.client.artifactVersion.create({
      data: {
        artifactId: 'scene',
        id: 'sibling',
        storageTag: 'other',
        storedFilename: filename,
        versionNumber: 5,
        filename,
        originKind: 'user_edit',
        basedOnVersionId: 'v2',
        state: 'finalized',
        contentStorageKey: 'scene/5',
        sizeBytes: 10n,
        checksum: '5'
      }
    })
    expect(await read(true)).toMatchObject([{ versionId: 'v1' }])
  } finally {
    await f.dispose()
  }
})
